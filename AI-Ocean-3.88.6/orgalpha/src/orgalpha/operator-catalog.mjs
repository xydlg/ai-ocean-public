import {operatorCutoff} from './decision-evidence.mjs';
import {staleMs} from './learning-policy.mjs';
import {createDecisionCapture} from './decision-capture.mjs';
import {createDecisionJournal} from './decision-journal.mjs';
import {isDeepStrictEqual} from 'node:util';
import {buildOperatorEpisodes} from './operator-episodes.mjs';
import {applyClosing} from './operator-closing.mjs';
import {page, personal, strategies} from './operator-results.mjs';
import {createHash} from 'node:crypto';
import {transaction, readTransaction} from '../runtime/transaction.mjs';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {adBasis, adRooms} from './ad-knowledge.mjs';
import {isAccountId} from './server-config.mjs';
import {adReadings, operatorToleranceMs} from './operator-window-ad.mjs';
import {validOperatorReasonCode} from './operator-reader.mjs';
import {buildOperatorSequences} from './operator-sequences.mjs';
import {classifyStrategy} from './operator-strategies.mjs';

const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const keyOf = room => digest(['orgalpha-ad:1', room.roomId, room.startedAt, room.anchorId, room.binding]);
const pauseKey = room => digest(['orgalpha-pause:1', room.roomId, room.startedAt, room.anchorId, room.awemeId, room.accountIds]);
const sealOf = room => digest([keyOf(room), room.endedAt, room.corrected, room.orderAnalysis.count, room.orderAnalysis.spendFen]);
const sameTarget = (a, b) => a.targetCostFen === b.targetCostFen && a.targetCount === b.targetCount;

const booking = ({at, until, fen}) => ({at, until, fen});

function reservationRecords({room, source, facts}, boosts) {
  const rows = source.sequenceMeta?.reservations;
  if (!rows?.length) return source.complete ? [] : null;
  if (!source.complete || source.ownerEvidence || source.sequenceMeta.inferredReservations ||
      !boosts?.length || boosts.some(group => group.status !== 'observed')) return rows;
  const readings = adReadings(room, facts);
  const comparable = !room.corrected && readings.reliable && !readings.corrected && rows.length <= 128;
  return boosts.flatMap(({reservations, before, after}) => reservations.map(row => ({
    ...booking(row), status: 'observed', ...(comparable && reservations.length === 1 && {before, after}),
  })));
}

function checkedSessions(db) {
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS dd_operator_checked (
    roomId TEXT PRIMARY KEY, id TEXT NOT NULL, pause TEXT NOT NULL, capture TEXT, input TEXT NOT NULL,
    checkedAt INTEGER NOT NULL, recheckAt INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS temp.dd_operator_checked_id ON dd_operator_checked(id);
  CREATE INDEX IF NOT EXISTS temp.dd_operator_checked_pause ON dd_operator_checked(pause);
  CREATE INDEX IF NOT EXISTS temp.dd_operator_checked_capture ON dd_operator_checked(capture)`);
  for (const [table, key, fields] of [
    ['dd_operator_points', 'identity', ['id']],
    ['dd_operator_pauses', 'identity', ['id', 'pause']],
    ['knowledge_decision_capture', 'identity', ['capture']],
    ['dd_operator_sessions', 'identity', ['id']],
    ['dd_operator_episodes', 'identity', ['id']],
    ['dd_operator_reservations', 'identity', ['id']],
    ['knowledge_decision_history', 'roomId', ['roomId']],
  ]) {
    for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
      const values = op === 'UPDATE' ? ['old', 'new'] : [op === 'INSERT' ? 'new' : 'old'];
      const targets = values.map(row => row + '.' + key).join(',');
      const changed = fields.map(field => field + ' IN (' + targets + ')').join(' OR ');
      db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS ${table}_checked_${op} AFTER ${op} ON main.${table}
        BEGIN DELETE FROM dd_operator_checked WHERE ${changed}; END`);
    }
  }
  return {
    revision: db.prepare('PRAGMA data_version'),
    current: db.prepare('SELECT input FROM dd_operator_checked WHERE roomId=? AND checkedAt<=? AND recheckAt>?'),
    mark: db.prepare('INSERT OR REPLACE INTO dd_operator_checked VALUES(?,?,?,?,?,?,?)'),
    revoke: db.prepare('DELETE FROM dd_operator_checked WHERE roomId NOT IN (SELECT value FROM json_each(?))'),
  };
}

export function createOperatorCatalog({db, activity, roster, now}) {
  const journal = createDecisionJournal(db);
  const capture = createDecisionCapture(db, 'orgalpha');
  db.exec(`CREATE TABLE IF NOT EXISTS dd_operator_points (
    identity TEXT NOT NULL, through INTEGER NOT NULL, evidenceAt INTEGER NOT NULL,
    spendFen INTEGER NOT NULL, payments INTEGER NOT NULL, corrected INTEGER NOT NULL,
    PRIMARY KEY(identity,through)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS dd_operator_expiry ON dd_operator_points(through);
  CREATE TABLE IF NOT EXISTS dd_operator_sessions (
    identity TEXT PRIMARY KEY, seal TEXT NOT NULL, endedAt INTEGER NOT NULL, availableAt INTEGER NOT NULL, payload TEXT NOT NULL, digest TEXT NOT NULL
  ) STRICT, WITHOUT ROWID`);
  db.exec(`CREATE TABLE IF NOT EXISTS dd_operator_episodes (
    identity TEXT PRIMARY KEY, seal TEXT NOT NULL, endedAt INTEGER NOT NULL, availableAt INTEGER NOT NULL,
    payload TEXT NOT NULL, digest TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS dd_experience_anchors (
    roomId TEXT PRIMARY KEY, startedAt INTEGER NOT NULL, awemeId TEXT NOT NULL, anchorId TEXT NOT NULL
  ) STRICT, WITHOUT ROWID`);
  db.exec(`CREATE TABLE IF NOT EXISTS dd_operator_pauses (
    identity TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(identity, at)
  ) STRICT, WITHOUT ROWID`);
  const savePause = db.prepare('INSERT OR IGNORE INTO dd_operator_pauses VALUES(?,?)');
  const getPauses = db.prepare('SELECT at FROM dd_operator_pauses WHERE identity IN (?,?) ORDER BY at');
  const clearPauses = db.prepare('DELETE FROM dd_operator_pauses WHERE at<?');
  const knownAnchor = db.prepare('SELECT * FROM dd_experience_anchors WHERE roomId=?');
  const rememberAnchor = db.prepare('INSERT OR IGNORE INTO dd_experience_anchors VALUES(?,?,?,?)');

  db.exec(`CREATE TABLE IF NOT EXISTS dd_knowledge_identity (
    identity TEXT PRIMARY KEY, roomId TEXT NOT NULL, endedAt INTEGER NOT NULL
  ) STRICT, WITHOUT ROWID`);
  const preserve = db.prepare('INSERT OR IGNORE INTO dd_knowledge_identity VALUES (?,?,?)');
  const retained = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='dd_knowledge_retained'");
  db.exec('CREATE TABLE IF NOT EXISTS dd_operator_reservations (' +
    'identity TEXT PRIMARY KEY, seal TEXT NOT NULL, endedAt INTEGER NOT NULL, availableAt INTEGER NOT NULL, ' +
    'payload TEXT NOT NULL, digest TEXT NOT NULL) STRICT, WITHOUT ROWID');
  const reservations = db.prepare('SELECT * FROM dd_operator_reservations WHERE identity=?');
  const saveReservations = db.prepare('INSERT OR REPLACE INTO dd_operator_reservations VALUES(?,?,?,?,?,?)');
  const clearReservations = db.prepare('DELETE FROM dd_operator_reservations WHERE identity=?');
  const getEpisodes = db.prepare('SELECT * FROM dd_operator_episodes WHERE identity=?');
  const saveEpisodes = db.prepare('INSERT OR REPLACE INTO dd_operator_episodes VALUES(?,?,?,?,?,?)');
  let checks;

  db.exec(`CREATE TABLE IF NOT EXISTS dd_operator_notes (
    id TEXT PRIMARY KEY, updatedAt INTEGER NOT NULL, payload TEXT NOT NULL, digest TEXT NOT NULL
  ) STRICT, WITHOUT ROWID`);

  const getNote = db.prepare('SELECT * FROM dd_operator_notes WHERE id=?');
  const setNote = db.prepare('INSERT OR REPLACE INTO dd_operator_notes VALUES (?,?,?,?)');

  function reason(id, roomId, at) {
    const row = getNote.get(id);
    if (!row) return null;
    const {updatedAt, payload} = row;
    const damaged = () => Object.assign(new Error('投手复盘标注无法核验'), {status: 503});
    if (updatedAt > at || updatedAt <= 0 || digest([id, updatedAt, payload]) !== row.digest) throw damaged();
    const value = JSON.parse(payload);
    if (value.id !== id || value.roomId !== roomId || !validOperatorReasonCode(value.code)) throw damaged();
    return {code: value.code, updatedAt};
  }

  const recordPoint = db.prepare(`INSERT INTO dd_operator_points VALUES(?,?,?,?,?,0)
    ON CONFLICT(identity,through) DO UPDATE SET corrected=1
    WHERE spendFen<>excluded.spendFen OR payments<>excluded.payments`);
  const conflict = db.prepare(`UPDATE dd_operator_points SET corrected=1 WHERE identity=? AND through=?
    AND evidenceAt<=? AND (spendFen<>? OR payments<>?)`);
  const points = db.prepare('SELECT through,evidenceAt,spendFen,payments,corrected FROM dd_operator_points WHERE identity=? ORDER BY through');
  const purge = db.prepare('DELETE FROM dd_operator_points WHERE through<?');
  const previous = db.prepare('SELECT * FROM dd_operator_sessions WHERE identity=?');
  const save = db.prepare('INSERT OR REPLACE INTO dd_operator_sessions VALUES(?,?,?,?,?,?)');

  const hasLogs = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='td_activity_session'");
  const tail = db.prepare('SELECT * FROM dd_operator_points WHERE identity=? ORDER BY through DESC LIMIT 1');
  let identities, revisions;

  function spendOnlySettlement(room, at) {
    const last = tail.get(keyOf(room)), final = room.orderAnalysis;
    if (!last || last.corrected || last.through >= room.endedAt || last.evidenceAt >= room.endedAt ||
        last.through < room.endedAt - operatorToleranceMs || last.payments !== final.count) return false;
    revisions ??= db.prepare('SELECT revision, active, recordedAt, payload FROM dd_ad_archive WHERE roomId=? ORDER BY revision');
    let spent = last.spendFen, stamp = last.evidenceAt, index = 0, active = false;
    for (const row of revisions.iterate(room.roomId)) {
      const item = JSON.parse(row.payload);
      const a = adBasis({...item, status: 'END'}, at);
      if (!a || item.corrected || active || row.revision !== index || row.recordedAt < item.observedAt || row.recordedAt > at ||
          item.observedAt < stamp || item.startedAt !== room.startedAt || item.endedAt !== room.endedAt ||
          item.roomId !== room.roomId || item.awemeId !== room.awemeId || item.accountIds.toSorted().join() !== room.accountIds.join() ||
          a.mode !== final.mode || !sameTarget(a, final) || a.count !== last.payments || a.spendFen < spent) return false;
      index++;
      spent = a.spendFen;
      stamp = item.observedAt;
      active = !!row.active;
    }
    return active && index > 1 && spent === final.spendFen;
  }

  function anchor(room, current) {
    const known = new Set();
    const prior = knownAnchor.get(room.roomId);
    if (prior) {
      if (prior.startedAt !== room.startedAt || prior.awemeId !== room.awemeId) return null;
      known.add(prior.anchorId);
    }
    if (room.anchorId) known.add(room.anchorId);
    if (current?.anchorId) known.add(current.anchorId);
    if (hasLogs.get()) {
      identities ??= db.prepare('SELECT accountId,identity FROM td_activity_session WHERE roomId=? AND startedAt=?');
      for (const row of identities.iterate(room.roomId, room.startedAt)) {
        if (!room.accountIds.includes(row.accountId)) continue;
        const [accountId, roomId, startedAt, anchorId, awemeId] = JSON.parse(row.identity);
        if (accountId !== row.accountId || roomId !== room.roomId || startedAt !== room.startedAt ||
            awemeId !== room.awemeId || !isAccountId(anchorId)) return null;
        known.add(anchorId);
      }
    }
    return known.size === 1 ? [...known][0] : null;
  }

  function sessions(full, ids, at, includeArchive = false, liveOnly = false) {
    const current = new Map(full.rooms.map(room => [room.roomId, room]));
    const result = [];
    const visible = adRooms(db, full, ids, at, {replay: true, record: includeArchive, liveOnly});
    if (includeArchive && db.prepare("SELECT 1 FROM sqlite_schema WHERE name='dd_ad_archive'").get()) {
      const ended = full.rooms.filter(r => r?.status === 'END' && r.orderAnalysis?.source === 'none' &&
        !visible.has(r.roomId) && r.accountIds?.every(id => ids.includes(id)));
      if (ended.length) {
        const allowed = [...new Set(ended.flatMap(r => r.accountIds))];
        const history = adRooms(db, full, allowed, at, {history: true, record: true});
        for (const item of ended) if (history.has(item.roomId)) visible.set(item.roomId, history.get(item.roomId));
      }
    }
    for (const room of visible.values()) {
      if (includeArchive && room.status !== 'END') continue;
      const anchorId = anchor(room, current.get(room.roomId));
      if (!isAccountId(anchorId)) continue;
      const settled = room.status === 'END' && room.observedAt >= room.endedAt + 900_000;
      const item = {...room, company: 'orgalpha', anchorId, settled,
        anchorName: roster.label({...room, anchorId}) || room.anchorName || '未命名主播'};
      // 下播后的补记仅用于核验，所有窗口仍只能读取下播前封存的同期样本。
      const prior = room.retained && previous.get(keyOf(item));
      const verified = room.retained ? prior && prior.seal === sealOf({...item, corrected: false}) &&
        prior.digest === digest([prior.identity, prior.seal, prior.availableAt, prior.payload]) : false;
      if (settled && room.corrected && !current.get(room.roomId)?.corrected &&
          (room.retained ? verified : spendOnlySettlement(item, at))) {
        item.corrected = false;
        item.mature = true;
      }
      result.push(item);
    }
    return result;
  }

  function interruptions(room, id, facts) {
    const end = room.endedAt;
    const blocks = [];
    let i = 0;
    for (const {at} of getPauses.iterate(id, pauseKey(room))) {
      if (at >= end) break;
      while (i < facts.length && (facts[i].firstAt ?? facts[i].through) <= at) i++;
      const until = facts[i]?.through ?? end;
      if (blocks.at(-1)?.until !== until) blocks.push({at, until});
    }
    return blocks;
  }

  function analyze(room, id, at, source) {
    if (!source.events.length && !source.sequenceMeta?.reservations?.length) {
      return {sequences: [], episodes: [], source, facts: [], evidence: room};
    }
    const facts = journal.windowReadings(room, points.all(id), at);
    const breaks = interruptions(room, id, facts);
    source.interference.push(...breaks);
    const corrected = room.corrected || facts.some(point => point.corrected);
    const input = {room: {...room, corrected, receiptCorrected: room.corrected, evidenceAt: at,
      archivedAccountTotals: room.corrected && room.settled && room.accountIds.length > 1 &&
        facts.some(point => point.firstAt === undefined)}, source, facts, at};
    const result = applyClosing({...input, sequences: buildOperatorSequences(input), episodes: buildOperatorEpisodes(input)});
    return {...result, source, facts, evidence: {...input.room, interruptions: breaks}};
  }

  function store(room, id, at, rows, read, write) {
    const payload = JSON.stringify(rows), seal = sealOf(room);
    const old = read.get(id);
    if (old?.seal === seal && old.availableAt <= at && !rows.length && old.payload !== '[]' &&
        old.digest === digest([id, seal, old.availableAt, old.payload])) return;
    if (old?.seal === seal && old.payload === payload && old.availableAt >= room.endedAt + 900_000 &&
        old.availableAt <= at && old.digest === digest([id, seal, old.availableAt, payload])) return;
    write.run(id, seal, room.endedAt, at, payload, digest([id, seal, at, payload]));
  }

  function sample(full) {
    if (full?.company !== 'orgalpha' || full.demo || full.health?.ordersEnabled !== false ||
        !full.health.directoryReady || full.health.collectorError || !full.rooms?.some(room =>
          room?.status === 'LIVING' || room?.status === 'PAUSE')) return;
    const at = now(), ids = full.accounts.map(row => row.accountId);
    const live = sessions(full, ids, at, false, true);
    if (!live.length) return;
    transaction(db, () => {
      for (const room of live) {
        if (room.status === 'PAUSE' && room.orderAnalysis.source === 'none') {
          savePause.run(pauseKey(room), room.observedAt);
          continue;
        }
        const point = capture.observe(room, at);
        const id = keyOf(room);
        if (!point) {
          const {through, spendFen, count} = room.orderAnalysis;
          if (room.status === 'LIVING') conflict.run(id, through, at, spendFen, count);
          continue;
        }
        rememberAnchor.run(room.roomId, room.startedAt, room.awemeId, room.anchorId);
        if (point.status === 'PAUSE') savePause.run(id, point.observedAt);
        else if (!room.corrected) recordPoint.run(id, point.through, at, point.spendFen, point.total);
      }
    });
  }

  function record(full) {
    if (full?.company !== 'orgalpha' || full.demo || full.health?.ordersEnabled !== false ||
        !full.health.directoryReady || full.health.collectorError) return;
    sample(full);
    const at = now();
    const ids = full.accounts.map(account => account.accountId);
    const checked = checks ?? checkedSessions(db);
    if (!db.isTransaction) checks = checked;
    transaction(db, () => {
      const visible = [];
      const scope = digest([checked.revision.get().data_version, full.monitoredAwemeIds,
        full.accounts.map(row => [row.accountId, row.valid, row.awemes])]);
      for (const room of sessions(full, ids, at, true)) {
        rememberAnchor.run(room.roomId, room.startedAt, room.awemeId, room.anchorId);
        const id = keyOf(room);
        if (room.retained) continue;
        if (!room.settled) {
          journal.defer(room, at);
          continue;
        }
        preserve.run(id, room.roomId, room.endedAt);
        visible.push(room.roomId);
        const source = activity.decisions(room, new Set(room.accountIds), at);
        const meta = source.sequenceMeta;
        const input = digest([scope, room, source, meta, meta && [...meta.byId]]);
        if (checked.current.get(room.roomId, at, at)?.input === input) continue;
        const {sequences, episodes, facts, evidence} = analyze(room, id, at, source);
        store(room, id, at, sequences, previous, save);
        store(room, id, at, episodes, getEpisodes, saveEpisodes);
        const boosts = journal.record({room, evidence, source, facts, sequences, at,
          availableAt: Math.max(previous.get(id).availableAt, source.availableAt ?? 0)});
        const plans = reservationRecords({room: evidence, source, facts}, boosts) ??
          snapshot(room, reservations, at)?.rows.map(booking);
        if (plans?.length) store(room, id, at, plans, reservations, saveReservations);
        else if (plans) clearReservations.run(id);
        const recheckAt = at + 60_000 + parseInt(id.slice(0, 8), 16) % 60_000;
        checked.mark.run(room.roomId, id, pauseKey(room), capture.identity(room), input, at, recheckAt);
      }
      checked.revoke.run(JSON.stringify(visible));
      const cutoff = beijingMidnight(beijingDay(at)) - 29 * 86_400_000;

      if (retained.get()) {
        const expired = db.prepare(`DELETE FROM dd_knowledge_identity WHERE endedAt<? AND NOT EXISTS
          (SELECT 1 FROM dd_knowledge_retained r WHERE r.roomId=dd_knowledge_identity.roomId
            AND r.endedAt=dd_knowledge_identity.endedAt)`);
        expired.run(cutoff);
        for (const name of ['dd_operator_sessions', 'dd_operator_episodes', 'dd_operator_reservations']) {
          db.prepare('DELETE FROM ' + name + ' WHERE endedAt<? AND identity NOT IN (SELECT identity FROM dd_knowledge_identity)').run(cutoff);
        }
        db.prepare(`DELETE FROM dd_experience_anchors WHERE startedAt<? AND roomId NOT IN
          (SELECT roomId FROM dd_knowledge_retained)`).run(cutoff - 86_400_000);
        db.prepare(`DELETE FROM dd_operator_notes WHERE updatedAt<? AND json_valid(payload)
          AND json_extract(payload,'$.roomId') NOT IN (SELECT roomId FROM dd_knowledge_retained)`).run(cutoff);
      }
      clearPauses.run(cutoff);
      purge.run(cutoff);
      capture.expire(cutoff);
    });
  }

  function snapshot(room, statement, at) {
    if (!room.settled) return null;
    const id = keyOf(room), row = statement.get(id);
    if (!row || row.seal !== sealOf(room) || row.endedAt !== room.endedAt || row.availableAt > at ||
        row.availableAt < room.endedAt + 900_000 || row.digest !== digest([id, row.seal, row.availableAt, row.payload])) return null;
    const rows = JSON.parse(row.payload);
    if (statement !== previous) return {availableAt: row.availableAt, rows};
    const sequences = rows.map(episode => ({...episode, ...classifyStrategy({room, episode})}));
    return {availableAt: row.availableAt, rows: sequences};
  }

  function annotate(full, ids, request) {
    const {roomId, episodeId, code, updatedAt} = request;
    return transaction(db, () => {
      const at = now();
      const room = sessions(full, ids, at).find(item => item.roomId === roomId);
      const conflict = () => Object.assign(new Error('案例或标注发生变化，请刷新后核对'), {status: 409});
      if (!room?.mature || !snapshot(room, getEpisodes, at)?.rows.some(item => item.id === episodeId)) throw conflict();
      const prior = reason(episodeId, roomId, at);
      if (prior?.code === code && updatedAt <= prior.updatedAt) return {roomId, episodeId, reason: prior};
      if ((prior?.updatedAt ?? 0) !== updatedAt || updatedAt >= at) throw conflict();
      const payload = JSON.stringify({id: episodeId, roomId, code});
      setNote.run(episodeId, at, payload, digest([episodeId, at, payload]));
      return {roomId, episodeId, reason: {code, updatedAt: at}};
    });
  }

  function readings(room, id, at) {
    const samples = journal.windowReadings(room, points.all(id), at);
    const result = new Map();
    for (const point of samples) {
      const old = result.get(point.through);
      if (old) {
        if (point.corrected || old.spendFen !== point.spendFen || old.payments !== point.payments) old.corrected = 1;
        continue;
      }
      const {through, evidenceAt, spendFen, payments} = point;
      const row = {through, evidenceAt, spendFen, payments, corrected: Number(!!point.corrected)};
      if (room.accountIds.length > 1 && point.firstAt !== undefined) row.firstAt = point.firstAt;
      result.set(row.through, row);
    }
    return [...result.values()];
  }

  function history(full, accountIds, asOf, request, reviews) {
    const visible = [];
    const all = sessions(full, accountIds, asOf);
    const reference = request.referenceRoomId && all.find(r => r.roomId === request.referenceRoomId &&
      r.status === 'LIVING' && !r.corrected);
    if (request.referenceRoomId && !reference) return {visible, reference: null};
    const sequences = strategies(request.view);
    const cutoff = reviews ? asOf : operatorCutoff(reference, asOf);
    for (const room of all) {
      if (room.status !== 'END' || !reviews && (request.roomId && room.roomId !== request.roomId ||
          request.awemeId && room.awemeId !== request.awemeId)) continue;
      if (reference && (!room.mature || room.endedAt >= reference.startedAt ||
          !reviews && reference.startedAt - room.endedAt > staleMs ||
          personal(room, reference) && room.accountIds.join() !== reference.accountIds.join() ||
          !sameTarget(room.orderAnalysis, reference.orderAnalysis))) continue;
      const stored = snapshot(room, sequences ? previous : getEpisodes, cutoff);
      if (reference && (!stored || stored.availableAt >= reference.startedAt)) continue;
      const availableAt = stored?.availableAt ?? room.observedAt;
      const cases = sequences ? snapshot(room, getEpisodes, cutoff) : stored;
      const episodes = cases && (!reference || cases.availableAt < reference.startedAt) ? cases.rows : [];
      let knownAt = availableAt;
      const annotated = episodes.map(episode => {
        const note = reason(episode.id, room.roomId, asOf);
        if (!note || reference && note.updatedAt >= reference.startedAt) return episode;
        knownAt = Math.max(knownAt, note.updatedAt);
        return {...episode, reason: note};
      });
      const marked = annotated.filter(item => item.reason);
      const groups = sequences ? (stored?.rows ?? []).map(group => {
        const identical = marked.find(item => item.complete && group.complete && item.at === group.at &&
          item.until === group.until && isDeepStrictEqual(item.changes, group.changes));
        const closing = marked.some(item => item.reason.code === 'closing' &&
          item.changes.some(a => group.changes.some(b => isDeepStrictEqual(a, b))));
        return {...group, ...(identical && {reason: identical.reason}),
          ...(closing && {closing: true, strategy: 'closing', risk: 'neutral', outcome: 'observed'})};
      }) : annotated;
      const item = {...room, availableAt: knownAt, episodes: groups};
      if (reviews) {
        const id = keyOf(room);
        const plans = snapshot(room, reservations, asOf);
        if (plans && (!reference || plans.availableAt < reference.startedAt)) {
          // 旧缓存的前后读数未核对取消和归属，仅保留预约过程。
          item.reservations = plans.rows.map(row => row.status === 'observed' ? row : booking(row));
          item.availableAt = Math.max(item.availableAt, plans.availableAt);
        }
        item.facts = readings(room, id, asOf);
        item.interruptions = interruptions(room, id, item.facts);
      }
      visible.push(item);
    }
    return {visible, reference};
  }

  function read({full, accountIds, admin, request}) {
    return readTransaction(db, () => {
      const asOf = now();
      const {visible, reference} = history(full, accountIds, asOf, request, false);
      if (request.replay === 32 && request.view === 'sequences') journal.study(visible, operatorCutoff(reference, asOf), reference);
      return page(visible, reference, asOf, request, admin);
    });
  }

  function learning(full, accountIds, at, selected) {
    return sessions(full, accountIds, at).filter(room => room.status === 'END' && !room.corrected &&
      (!selected || selected.has(room.roomId))).map(room => {
      const {roomId, startedAt, observedAt, orderAnalysis: a} = room;
      const id = keyOf(room), binding = digest([room.binding, room.anchorId]);
      const reading = (firstAt, through, spendFen, orderCount) => ({sessionSpendFen: spendFen, orderCount, complete: true,
        paired: {through, firstAt, spendFen, orderCount, unmatchedSpendFen: 0}});
      const samples = readings(room, id, at).filter(point => room.accountIds.length === 1 || point.firstAt !== undefined);
      const breaks = interruptions(room, id, samples);
      const facts = samples.map(({firstAt, through, spendFen, payments, evidenceAt, corrected}) =>
        ({roomId, startedAt, binding, status: 'LIVING', observedAt: through, ordersAt: through, evidenceAt,
          corrected: !!corrected, ...reading(firstAt ?? through, through, spendFen, payments)}));
      const session = {...room, binding, ...reading(a.through, a.through, a.spendFen, a.count), identified: true, partial: false,
        sourceMetric: 'ad', scope: 'room', ordersAt: observedAt, evidenceAt: at};
      return {session, facts, breaks};
    });
  }

  return {record, sample, read, annotate, history, learning, decorate: journal.decorate};
}
