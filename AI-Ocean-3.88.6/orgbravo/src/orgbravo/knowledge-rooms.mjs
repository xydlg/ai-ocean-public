import {createArchiveMeasurementReader} from './archive.mjs';
import {comparableScope} from './directory-coverage.mjs';
import {createDecisionCapture} from './decision-capture.mjs';
import {knowledgeRechecks} from './knowledge-recheck.mjs';
import {createHash} from 'node:crypto';
import {validReportId} from '../observation/api-daily.mjs';
import {readTransaction, transaction} from '../runtime/transaction.mjs';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {inspectArchive, visibleArchive} from './archive.mjs';
import {count, recent} from './center-reports.mjs';
import {dayMs, freshMs} from './center-store.mjs';
import {validatedCostBasis} from './cost-basis.mjs';
import {hasAwemes} from './center-rooms.mjs';
import {handle} from './ocean-data.mjs';
import {isAccountList, isCollectionAccountList, isFingerprint} from './server-config.mjs';

const minute = 60_000;
const boundaryMs = [30 * minute, 120 * minute];
const tolerance = 2 * minute;
const backfillLimit = 256;
const historyLimit = 4096;
const linkLimit = 65_536;
const pairInterval = 30_000;
const pairLimit = 4096;
const storedBinding = Symbol.for('orgbravo.orderBinding');
const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const unavailable = () => Object.assign(new Error('知识库场次暂不可用'), {status: 503});
const receiptFields = ['roomId', 'awemeId', 'anchorId', 'accountIds', 'startedAt', 'endedAt', 'observedAt',
  'ordersAt', 'sessionSpendFen', 'orderCount', 'seal'];
const sameReceipt = (a, b) => receiptFields.map(field => a + field + '=' + b + field).join(' AND ');
const validRange = table => `${table}.startedAt>0 AND ${table}.startedAt<${table}.endedAt
    AND ${table}.observedAt BETWEEN ${table}.endedAt AND $at AND ${table}.ordersAt BETWEEN ${table}.endedAt AND $at
    AND ${table}.orderCount BETWEEN 0 AND 9007199254740991 AND ${table}.sessionSpendFen BETWEEN 0 AND 9007199254740991`;
const stageFields = ['roomId', 'binding', 'startedAt', 'status', 'observedAt', 'ordersAt', 'evidenceAt',
  'firstAt', 'through', 'spendFen', 'orderCount', 'corrected'];
const stageValues = row => stageFields.map(key => row[key]);
const verifiedScope = Object.freeze({orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed'});
const stageSeal = values => digest([verifiedScope, ...values]);
const midnight = at => beijingMidnight(beijingDay(at));
const cutoff = at => midnight(at) - 29 * dayMs;

function prepareHistory(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS td_knowledge_rooms (
      roomId TEXT PRIMARY KEY, awemeId TEXT NOT NULL, anchorId TEXT NOT NULL, accountIds TEXT NOT NULL,
      startedAt INTEGER NOT NULL, endedAt INTEGER NOT NULL, observedAt INTEGER NOT NULL, ordersAt INTEGER NOT NULL,
      sessionSpendFen INTEGER NOT NULL, orderCount INTEGER NOT NULL, seal TEXT NOT NULL, marker TEXT NOT NULL,
      evidenceAt INTEGER NOT NULL, corrected INTEGER NOT NULL, archived INTEGER NOT NULL, settled INTEGER NOT NULL
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS td_knowledge_end ON td_knowledge_rooms(endedAt DESC,roomId);
    CREATE TABLE IF NOT EXISTS td_knowledge_measurement (
      marker TEXT PRIMARY KEY, seal TEXT NOT NULL, payload TEXT NOT NULL, digest TEXT NOT NULL
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS td_knowledge_stages (
      roomId TEXT NOT NULL, binding TEXT NOT NULL, startedAt INTEGER NOT NULL, status TEXT NOT NULL,
      observedAt INTEGER NOT NULL, ordersAt INTEGER NOT NULL, evidenceAt INTEGER NOT NULL, firstAt INTEGER NOT NULL,
      through INTEGER NOT NULL, spendFen INTEGER NOT NULL, orderCount INTEGER NOT NULL, corrected INTEGER NOT NULL,
      slot INTEGER NOT NULL CHECK(slot BETWEEN 0 AND 4), seal TEXT NOT NULL, expiresAt INTEGER,
      PRIMARY KEY(roomId,slot)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS td_knowledge_expiry ON td_knowledge_stages(expiresAt) WHERE expiresAt IS NOT NULL;
    CREATE TABLE IF NOT EXISTS td_knowledge_pairs (
      roomId TEXT NOT NULL, slot INTEGER NOT NULL, status TEXT NOT NULL,
      observedAt INTEGER NOT NULL, ordersAt INTEGER NOT NULL, evidenceAt INTEGER NOT NULL, firstAt INTEGER NOT NULL,
      through INTEGER NOT NULL, spendFen INTEGER NOT NULL, orderCount INTEGER NOT NULL, unmatchedSpendFen INTEGER NOT NULL,
      latestOrders INTEGER NOT NULL, corrected INTEGER NOT NULL, seal TEXT NOT NULL, PRIMARY KEY(roomId,slot)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS td_knowledge_pair_time ON td_knowledge_pairs(slot);
    CREATE INDEX IF NOT EXISTS td_knowledge_pair_correction ON td_knowledge_pairs(roomId) WHERE corrected=1;
    CREATE TABLE IF NOT EXISTS td_knowledge_transitions (
      roomId TEXT NOT NULL, observedAt INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('LIVING','PAUSE')),
      evidenceAt INTEGER NOT NULL, seal TEXT NOT NULL, PRIMARY KEY(roomId,observedAt)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS td_knowledge_transition_time ON td_knowledge_transitions(observedAt);
  `);
}

const validSettlement = prefix => `${prefix}status='verified' AND ${prefix}requestedAt IS NULL
  AND NOT EXISTS(SELECT 1 FROM td_settlement_overlap WHERE roomId=${prefix}roomId)
  AND (SELECT total(peakFen) FROM td_settlement_report WHERE roomId=${prefix}roomId) <= ${prefix}sessionSpendFen`;

function settlementMarker(roomId, awemeId, anchorId, startedAt, endedAt, accountIds, stamp) {
  if (!isFingerprint(stamp)) return null;
  let ids;
  try { ids = JSON.parse(accountIds); } catch { return null; }
  return digest(['td-session-archive-v1', roomId, awemeId, anchorId, startedAt, endedAt, ids, stamp]);
}
function retainOnExpiry(db, now, settlement) {
  // 两张来源表的清理顺序可变。仅在三十日到期且原凭据仍有效、逐项一致时长期保留。
  db.function('td_knowledge_cutoff', () => cutoff(now()));
  db.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS td_knowledge_archive_expiry BEFORE DELETE ON main.td_session_archive
    WHEN OLD.active=1 AND OLD.endedAt<td_knowledge_cutoff() BEGIN
      INSERT OR REPLACE INTO td_knowledge_measurement
        SELECT m.* FROM td_session_measurement m WHERE m.marker=OLD.marker AND m.seal=OLD.seal
        AND EXISTS(SELECT 1 FROM td_knowledge_rooms k WHERE k.marker=OLD.marker AND ${sameReceipt('k.', 'OLD.')});
      UPDATE td_knowledge_rooms SET archived=1 WHERE marker=OLD.marker AND ${sameReceipt('', 'OLD.')};
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS td_knowledge_pair_expiry BEFORE DELETE ON main.td_knowledge_pairs
    WHEN OLD.corrected=1 BEGIN
      UPDATE td_knowledge_rooms SET corrected=1 WHERE roomId=OLD.roomId AND corrected=0;
    END;
  `);
  if (settlement) {
    db.function('td_knowledge_settlement_marker', settlementMarker);
    db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS td_knowledge_recheck_expiry BEFORE DELETE ON main.td_settlement
      BEGIN
        DELETE FROM td_knowledge_rechecks WHERE roomId=OLD.roomId AND NOT (
          OLD.endedAt<td_knowledge_cutoff() AND OLD.status IN ('verified','pending') AND OLD.requestedAt IS NULL
          AND OLD.seal IS NOT NULL AND OLD.seal=td_knowledge_rechecks.seal
          AND NOT EXISTS(SELECT 1 FROM td_settlement_overlap WHERE roomId=OLD.roomId)
          AND EXISTS(SELECT 1 FROM td_knowledge_rooms k WHERE ${sameReceipt('k.', 'OLD.')}
            AND k.marker=td_knowledge_settlement_marker(OLD.roomId,OLD.awemeId,OLD.anchorId,OLD.startedAt,
              OLD.endedAt,OLD.accountIds,OLD.stamp)));
      END`);
  }
  if (settlement) db.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS td_knowledge_settlement_expiry BEFORE DELETE ON main.td_settlement
    BEGIN
      UPDATE td_knowledge_rooms SET settled=CASE WHEN OLD.endedAt<td_knowledge_cutoff()
        AND ${validSettlement('OLD.')} AND ${sameReceipt('', 'OLD.')}
        AND marker=td_knowledge_settlement_marker(OLD.roomId,OLD.awemeId,OLD.anchorId,OLD.startedAt,
          OLD.endedAt,OLD.accountIds,OLD.stamp) THEN 1 ELSE 0 END WHERE roomId=OLD.roomId;
    END;
  `);
}

function stageSlots({startedAt, firstAt, through}) {
  const slots = [0];
  for (const [i, offset] of boundaryMs.entries()) {
    const at = startedAt + offset;
    if (through <= at && through >= at - tolerance) slots.push(i * 2 + 1);
    if (firstAt >= at && through <= at + tolerance) slots.push(i * 2 + 2);
  }
  return slots;
}

function regressed(previous, point) {
  return point.through < previous.through || point.spendFen < previous.spendFen || point.orderCount < previous.orderCount ||
    point.through === previous.through && (point.spendFen !== previous.spendFen || point.orderCount !== previous.orderCount);
}

function revised(previous, point) {
  return previous && (previous.corrected || stageSeal(stageValues(previous)) !== previous.seal || regressed(previous, point));
}

function reading(row) {
  const {roomId, binding, startedAt, status, observedAt, ordersAt, evidenceAt, firstAt, through, spendFen, orderCount} = row;
  const unmatchedSpendFen = row.unmatchedSpendFen ?? 0;
  return {roomId, binding, startedAt, status, observedAt, ordersAt, evidenceAt,
    ...verifiedScope,
    sessionSpendFen: spendFen + unmatchedSpendFen, orderCount: row.latestOrders ?? orderCount,
    corrected: !!row.corrected, complete: true, paired: {firstAt, through, spendFen, orderCount, unmatchedSpendFen}};
}

function createPairedReadings(db) {
  const latest = db.prepare('SELECT * FROM td_knowledge_pairs WHERE roomId=? ORDER BY slot DESC LIMIT 1');
  const save = db.prepare('INSERT OR REPLACE INTO td_knowledge_pairs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const scan = db.prepare('SELECT * FROM td_knowledge_pairs WHERE roomId=? ORDER BY slot LIMIT ?');
  const status = db.prepare('SELECT observedAt,status FROM td_knowledge_transitions WHERE roomId=? ORDER BY observedAt DESC LIMIT 1');
  const mark = db.prepare('INSERT OR REPLACE INTO td_knowledge_transitions VALUES(?,?,?,?,?)');
  const transitions = db.prepare('SELECT * FROM td_knowledge_transitions WHERE roomId=? ORDER BY observedAt LIMIT ?');
  const remove = (table, field) => db.prepare(`DELETE FROM ${table} WHERE (roomId,${field}) IN (
    SELECT p.roomId,p.${field} FROM ${table} p WHERE p.${field}<? AND NOT EXISTS (
      SELECT 1 FROM td_knowledge_rooms k WHERE k.roomId=p.roomId AND k.endedAt>=?
    ) ORDER BY p.${field} LIMIT 512)`);
  const drop = remove('td_knowledge_pairs', 'slot');
  const clear = remove('td_knowledge_transitions', 'observedAt');
  // 归属和开播时间纳入每个读数的校验，读取时从已复核的整场凭据还原。
  const seal = row => stageSeal([...stageValues(row), row.unmatchedSpendFen, row.latestOrders]);
  const stamp = row => digest([row.roomId, row.binding, row.startedAt, row.status, row.observedAt, row.evidenceAt]);
  // 截止时间自身也会回退，订正按实际发现时刻留存，后续采样不能覆盖断点。
  const slotOf = row => Math.floor((row.corrected ? row.evidenceAt : row.through) / pairInterval);

  function changed(room) {
    const prior = status.get(room.roomId);
    if (!prior) return room.status === 'PAUSE';
    return prior.status !== room.status && (room.observedAt > prior.observedAt ||
      room.observedAt === prior.observedAt && room.status === 'PAUSE');
  }

  function transition(point) {
    mark.run(point.roomId, point.observedAt, point.status, point.evidenceAt, stamp(point));
  }

  function observe(point) {
    const {roomId, status, observedAt, ordersAt, evidenceAt, firstAt, through,
      spendFen, orderCount, unmatchedSpendFen, latestOrders} = point;
    const previous = latest.get(roomId);
    if (previous && (previous.observedAt > observedAt || previous.ordersAt > ordersAt || previous.evidenceAt > evidenceAt)) return;
    const corrected = Number(!!previous && (regressed(previous, point) || previous.latestOrders > latestOrders ||
      previous.spendFen + previous.unmatchedSpendFen > spendFen + unmatchedSpendFen ||
      previous.through === through && previous.firstAt !== firstAt));
    const current = {...point, corrected}, slot = slotOf(current);
    if (previous && previous.slot > slot) return;
    if (previous?.slot === slot) {
      if (previous.seal !== seal({...previous, binding: point.binding, startedAt: point.startedAt})) return;
      if (!corrected && (previous.corrected || previous.status === 'PAUSE' ||
          previous.through === through && status !== 'PAUSE')) return;
    }
    save.run(roomId, slot, status, observedAt, ordersAt, evidenceAt, firstAt, through,
      spendFen, orderCount, unmatchedSpendFen, latestOrders, corrected, seal(current));
  }

  function load(session, historical) {
    const {roomId, binding, startedAt, endedAt, evidenceAt, sessionSpendFen, orderCount} = session;
    const facts = [];
    for (const row of scan.iterate(roomId, pairLimit + 1)) {
      const point = {...row, binding, startedAt};
      if (row.corrected && (!historical || row.corrected !== 1 || !session.corrected)) return null;
      if (facts.length === pairLimit || row.seal !== seal(point) || row.slot !== slotOf(row) ||
          row.through > endedAt || row.evidenceAt > evidenceAt || row.spendFen + row.unmatchedSpendFen > sessionSpendFen ||
          row.latestOrders > orderCount) return null;
      const fact = reading(point);
      if (row.corrected) fact.revisedAt = row.evidenceAt;
      facts.push(fact);
    }
    const limit = facts.length + 2 * pairLimit;
    for (const row of transitions.iterate(roomId, 2 * pairLimit + 1)) {
      const {status, observedAt} = row;
      const point = {roomId, binding, startedAt, status, observedAt, evidenceAt: row.evidenceAt, paired: null};
      if (facts.length === limit || row.seal !== stamp(point) || observedAt < startedAt || row.evidenceAt > evidenceAt ||
          !recent(observedAt, row.evidenceAt, freshMs)) return null;
      facts.push(point);
    }
    return facts;
  }

  function expire(at) {
    return drop.run(Math.floor(at / pairInterval), at).changes < 512 && clear.run(at, at).changes < 512;
  }
  return {changed, transition, observe, read: session => load(session, false), history: session => load(session, true), expire};
}

function historicalReceipts(db, orderBinding, selection) {
  const recheck = knowledgeRechecks(db);
  const saved = db.prepare(`SELECT s.*, ${validSettlement('s.')} AS valid,
    NOT EXISTS(SELECT 1 FROM td_settlement_overlap WHERE roomId=s.roomId) AS independent,
    (SELECT total(peakFen) FROM td_settlement_report WHERE roomId=s.roomId) AS peak
    FROM td_settlement s WHERE roomId=?`);
  const directory = selection && db.prepare("SELECT 1 FROM sqlite_schema WHERE name='td_center_account'").get() &&
    db.prepare("SELECT addedAt,json_extract(data,'$.awemes') AS value FROM td_center_account WHERE accountId=? AND json_valid(data)");
  return (full, context, allowed, at, today, retainedBinding) => {
    const excluded = new Set(full.accounts.filter(row => row.collectionStatus === 'excluded' &&
      !row.awemes.length && allowed.has(row.accountId)).map(row => row.accountId));
    const present = new Map(), previous = new Map(), accounts = new Map(context.accounts);
    for (const room of full.rooms) if (room) present.set(room.roomId, present.has(room.roomId) ? null : room);
    const archive = {...context, accounts, rooms: new Map(), independent: room =>
      context.independent({...room, accountIds: room.accountIds.filter(id => !previous.has(id))})};

    function originalLink(id, row) {
      if (context.accounts.get(id)?.has(row.awemeId)) return true;
      if (!directory || context.completeScope || !excluded.has(id)) return false;
      if (!previous.has(id)) {
        const prior = directory.get(id);
        const source = prior?.value && JSON.parse(prior.value);
        if (!source || !count(source.at) || source.at < prior.addedAt || source.at > at || source.failures ||
            source.limited || hasAwemes({awemes: source}, at) || !Array.isArray(source.rows) || source.rows.length > 1200 ||
            source.rows.some(item => !handle(item?.awemeId) || item.valid === false)) return false;
        const names = new Map(source.rows.map(item => [item.awemeId, item.name]));
        if (names.size !== source.rows.length) return false;
        previous.set(id, prior.addedAt);
        accounts.set(id, names);
      }
      return previous.get(id) <= row.observedAt && accounts.get(id).has(row.awemeId);
    }

    return (row, retained) => {
      const proof = saved.get(row.roomId);
      let stamp = proof?.stamp;
      if (!proof && retained) {
        let ids;
        try { ids = JSON.parse(row.accountIds); } catch { return null; }
        if (!isAccountList(ids)) return null;
        stamp = orderBinding({...row, accountIds: ids});
      }
      const confirmedAt = recheck({...row, stamp}, at);
      if (confirmedAt === false || !proof && !retained) return null;
      const recovered = !!confirmedAt && proof?.status === 'pending' && !proof.requestedAt &&
        proof.independent && proof.peak > row.sessionSpendFen && receiptFields.every(field => proof[field] === row[field]);
      if (proof && !recovered && (!proof.valid || retained && !orderBinding.verified(row))) return null;
      const binding = retained || recovered ? retainedBinding : orderBinding;
      const group = selection?.get(row.awemeId);
      const changed = selection && (!group?.enabled || group.accountIds !== row.accountIds);
      if (changed && row.corrected && !confirmedAt) return null;
      let ids = visibleArchive(row, context, allowed, today, binding, false);
      if (!ids && confirmedAt && !present.has(row.roomId)) {
        ids = visibleArchive(row, context, allowed, at, binding, false);
      }
      if (!ids && changed) {
        let original;
        try { original = JSON.parse(row.accountIds); } catch { return null; }
        if (!isAccountList(original) || !original.length || !original.every(id => allowed.has(id) && originalLink(id, row))) return null;
        const current = present.get(row.roomId);
        if (current !== undefined && (!current || current.status !== 'END' || !current.partial ||
            current.dataIssue !== 'closedMismatch' || current.orderCount !== null || current.ordersAt !== null ||
            current.demo || current.conflict || current.mixed || current.ordersPartial ||
            current.company !== undefined && current.company !== 'orgbravo' || !count(current.observedAt) ||
            current.observedAt > full.asOf || !count(current.sessionSpendFen) ||
            !isAccountList(current.accountIds) || !Array.isArray(current.spendByAccount) || !group?.enabled ||
            current.spendByAccount.some(part => !count(part?.fen) || !count(part.at) || part.at > current.observedAt) ||
            current.spendByAccount.reduce((sum, part) => sum + part.fen, 0) !== current.sessionSpendFen ||
            JSON.stringify(current.accountIds.toSorted()) !== group.accountIds ||
            !orderBinding.matchesSubset({...row, accountIds: original}, current))) return null;
        // 缩户后的同场回执只核对原分户金额。核算仍取完整归档，且历史读取不触发停采户补采。
        ids = visibleArchive(row, archive, allowed, at, binding, false);
      }
      if (!ids) return null;
      const names = new Set(ids.map(id => accounts.get(id)?.get(row.awemeId)));
      const live = context.rooms.get(row.roomId);
      const name = live ? live.room.name : names.size === 1 ? [...names][0] : null;
      const item = {...row, name, accountIds: ids};
      const key = orderBinding(item);
      if (orderBinding.resolve && !orderBinding.resolve(item, at) || !isFingerprint(key) || proof && proof.stamp !== key) return null;
      return {binding: digest(['td-knowledge-v1', row.anchorId, row.awemeId, ids, key]), accountIds: ids,
        ...(confirmedAt && {recheckedAt: confirmedAt})};
    };
  };
}
export function createKnowledgeRooms({db, now, orderBinding, label}) {
  const settlement = typeof orderBinding.verified === 'function';
  prepareHistory(db);
  const pairs = createPairedReadings(db);
  const measurement = createArchiveMeasurementReader(db);
  const capture = createDecisionCapture(db, 'orgbravo');
  const selection = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='td_selection'").get() &&
    db.prepare('SELECT accountIds,enabled FROM td_selection WHERE awemeId=?');
  const historicalReceiptsFor = settlement && historicalReceipts(db, orderBinding, selection);
  const verifiedAgain = settlement && db.prepare('SELECT 1 FROM td_knowledge_rechecks WHERE roomId=? AND seal=?');
  const retainedBinding = Object.assign(room => orderBinding(room), {authorized: orderBinding.authorized});
  const source = `SELECT a.*,k.seal AS priorSeal,k.marker AS priorMarker,k.orderCount AS priorOrders,
    k.sessionSpendFen AS priorSpend,k.corrected FROM td_session_archive a
    LEFT JOIN td_knowledge_rooms k ON k.roomId=a.roomId
    WHERE a.active=1 AND ${validRange('a')}`;
  const scan = db.prepare(source + ' AND a.roomId>$cursor ORDER BY a.roomId LIMIT $limit');
  const recentSessions = db.prepare(source + ' AND a.roomId IN (SELECT value FROM json_each($ids))');
  const store = db.prepare(`INSERT OR REPLACE INTO td_knowledge_rooms VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,0)`);
  const receipts = `SELECT k.*,CASE WHEN a.roomId IS NULL THEN 0
    WHEN k.marker=a.marker AND ${sameReceipt('k.', 'a.')} THEN 1 ELSE -1 END AS linked
    FROM td_knowledge_rooms k LEFT JOIN td_session_archive a ON a.roomId=k.roomId AND a.active=1
    WHERE k.endedAt<=$at AND ${validRange('k')} AND k.evidenceAt BETWEEN max(k.observedAt,k.ordersAt) AND $at`;
  const history = db.prepare(receipts + ' ORDER BY k.endedAt DESC,k.roomId LIMIT $limit');
  db.exec('CREATE INDEX IF NOT EXISTS td_knowledge_aweme_end ON td_knowledge_rooms(awemeId,endedAt DESC,roomId)');
  const filtered = new Map();
  const version = db.prepare(`SELECT total_changes() AS local, data_version AS external, schema_version AS schema
    FROM pragma_data_version, pragma_schema_version`);
  let snapshot;
  function verifiedSessions(full, current, accountIds, at) {
    if (!current.completeScope || !orderBinding.nextChange || !orderBinding.version) return;
    const key = digest([version.get(), orderBinding.version(), current.cutoff, accountIds, full.accounts,
      full.health.directory]);
    if (snapshot?.key !== key || at < snapshot.at || at >= snapshot.until || full.asOf < snapshot.asOf) {
      snapshot = {key, until: orderBinding.nextChange(at), sessions: new Map(), links: 0};
    }
    snapshot.at = at;
    snapshot.asOf = full.asOf;
    return snapshot;
  }

  function reviewHistory(at, accountIds, filters) {
    const params = {at, allowed: JSON.stringify(accountIds), earliest: filters?.earliest ?? 0, latest: filters?.latest ?? at};
    const clauses = ['k.endedAt BETWEEN $earliest AND $latest', `NOT EXISTS (
      SELECT 1 FROM json_each(CASE WHEN json_valid(k.accountIds) THEN k.accountIds ELSE '[null]' END)
      WHERE type<>'text' OR value NOT IN (SELECT value FROM json_each($allowed)))`];
    if (filters?.roomId) {
      params.roomId = filters.roomId;
      clauses.push(filters.group ? 'k.awemeId=(SELECT awemeId FROM td_knowledge_rooms WHERE roomId=$roomId)' : 'k.roomId=$roomId');
    }
    if (filters?.awemeId) {
      params.awemeId = filters.awemeId;
      clauses.push('k.awemeId=$awemeId');
    }
    if (filters?.mature) clauses.push(`k.ordersAt>=k.endedAt+${15 * minute} AND max(k.ordersAt,k.observedAt)<=$latest`);
    const where = clauses.join(' AND ');
    if (!filtered.has(where)) filtered.set(where, db.prepare(receipts + ' AND ' + where + ' ORDER BY k.endedAt DESC,k.roomId'));
    return filtered.get(where).iterate(params);
  }
  const requested = db.prepare(receipts + ' AND k.roomId=$roomId');
  const pairCorrection = db.prepare('SELECT 1 FROM td_knowledge_pairs WHERE roomId=? AND corrected=1 LIMIT 1');
  const isCorrected = room => !!room.corrected || !!pairCorrection.get(room.roomId);
  const latest = db.prepare('SELECT * FROM td_knowledge_stages WHERE roomId=? AND slot=0');
  const stages = db.prepare('SELECT * FROM td_knowledge_stages WHERE roomId=? AND slot>0 ORDER BY slot');
  const savePoint = db.prepare(`INSERT OR REPLACE INTO td_knowledge_stages VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const drop = db.prepare('DELETE FROM td_knowledge_stages WHERE roomId=?');
  const retain = db.prepare('UPDATE td_knowledge_stages SET expiresAt=NULL WHERE roomId=? AND slot>0');
  const finish = db.prepare('DELETE FROM td_knowledge_stages WHERE roomId=? AND slot=0');
  const expire = db.prepare(`DELETE FROM td_knowledge_stages WHERE (roomId,slot) IN
    (SELECT roomId,slot FROM td_knowledge_stages WHERE expiresAt<? ORDER BY expiresAt LIMIT 512)`);
  transaction(db, () => retainOnExpiry(db, now, settlement));
  let cursor = '', nextLive = 0, cleanedThrough = null;

  function scope(full, at, accountIds, historical) {
    if (!count(at) || at > 8_640_000_000_000_000 || full?.health?.ordersEnabled !== true) return null;
    const context = inspectArchive(full, at, orderBinding);
    if (!context || !selection && full.accounts.some(account => account.collectionStatus !== undefined)) return null;
    const allowed = new Set(accountIds ?? context.accounts.keys());
    const directory = new Map(full.accounts.map(account => [account.accountId, account]));
    function bound(id, room) {
      const account = directory.get(id);
      if (!account || account.demo || account.valid === false || account.company !== undefined && account.company !== 'orgbravo') return false;
      const link = account.awemes.find(row => row.awemeId === room.awemeId);
      return link && !link.demo && (link.company === undefined || link.company === 'orgbravo') &&
        (link.accountId === undefined || link.accountId === id) && (link.anchorId == null || link.anchorId === room.anchorId);
    }
    const today = midnight(at);
    const groups = new Map();
    const replay = historical && historicalReceiptsFor &&
      historicalReceiptsFor(full, context, allowed, at, today, retainedBinding);
    function matchesSelection(room, ids, live) {
      if (!groups.has(room.awemeId)) {
        let group = selection?.get(room.awemeId);
        if (!group) {
          if (selection && !context.completeScope) return null;
          const linked = [];
          for (const [id, handles] of context.accounts) if (handles.has(room.awemeId)) linked.push(id);
          group = {accountIds: JSON.stringify(linked.sort()), enabled: !selection};
        }
        groups.set(room.awemeId, group);
      }
      const group = groups.get(room.awemeId);
      return (!live || group.enabled) && group.accountIds === JSON.stringify(ids);
    }
    function identity(room, ids, live) {
      if ((live || !historical) && !matchesSelection(room, ids, live)) return null;
      const present = live ? room : context.rooms.get(room.roomId)?.room;
      const names = new Set(ids.map(id => context.accounts.get(id)?.get(room.awemeId)));
      const name = present ? present.name : names.size === 1 ? [...names][0] : null;
      const item = {...room, accountIds: ids, name};
      if (orderBinding.resolve && !orderBinding.resolve(item, at)) return null;
      const key = orderBinding(item);
      if (!isFingerprint(key) || Object.hasOwn(room, storedBinding) && room[storedBinding] !== key) return null;
      return digest(['td-knowledge-v1', room.anchorId, room.awemeId, ids, key]);
    }
    function receipt(row, retained) {
      if (Math.max(row.observedAt, row.ordersAt) > full.asOf && !orderBinding.repaired?.(row)) return null;
      if (replay) return replay(row, retained);
      const ids = visibleArchive(row, context, allowed, today, retained ? retainedBinding : orderBinding, !!accountIds);
      const binding = ids && identity(row, ids, false);
      return binding && {binding, accountIds: ids};
    }
    function point(room) {
      if (!validReportId(room.roomId) || !validReportId(room.anchorId) || !context.consistent(room) ||
          !context.independent(room) || room.observedAt > full.asOf) return null;
      const paired = room.ordersAt > full.asOf || !comparableScope(room) ? null : validatedCostBasis(room, at);
      const transition = pairs.changed(room);
      if (!paired && (!transition || room.demo || room.conflict || room.mixed || room.endedAt !== null ||
          room.company !== undefined && room.company !== 'orgbravo' || !count(room.startedAt) || !room.startedAt ||
          !recent(room.observedAt, at, freshMs) || room.observedAt < room.startedAt ||
          !isAccountList(room.accountIds) || !room.accountIds.length)) return null;
      if (room.accountIds.length > full.health.directory.rooms ||
          !room.accountIds.every(id => bound(id, room)) ||
          orderBinding.authorized?.(room, context.accounts) === false) return null;
      const binding = identity(room, room.accountIds.toSorted(), true);
      if (!binding) return null;
      const {roomId, startedAt, status, observedAt, ordersAt} = room;
      return {roomId, binding, startedAt, status, observedAt, ordersAt, evidenceAt: at, ...paired,
        latestOrders: room.orderCount, transition};
    }
    function activeBinding(room) {
      if (!['LIVING', 'PAUSE'].includes(room.status) || !validReportId(room.roomId) || !validReportId(room.anchorId) ||
          !context.consistent(room) || !context.independent(room) || room.demo || room.conflict || room.mixed ||
          !isAccountList(room.accountIds) || !room.accountIds.length || room.observedAt > full.asOf ||
          !recent(room.observedAt, at, freshMs) || orderBinding.authorized?.(room, context.accounts) === false ||
          !room.accountIds.every(id => allowed.has(id) && context.accounts.get(id)?.has(room.awemeId))) return null;
      return identity(room, room.accountIds.toSorted(), true);
    }
    return {receipt, point, rooms: context.rooms, cutoff: cutoff(at), activeBinding,
      completeScope: context.completeScope, consistent: context.consistent};
  }

  function observe(point) {
    let previous = latest.get(point.roomId);
    if (previous) {
      if (previous.observedAt > point.observedAt || previous.ordersAt > point.ordersAt) return;
      if (previous.binding !== point.binding || previous.startedAt !== point.startedAt) {
        drop.run(point.roomId);
        previous = null;
      } else if (previous.through === point.through && previous.firstAt === point.firstAt &&
          previous.spendFen === point.spendFen && previous.orderCount === point.orderCount) return;
    }
    point.corrected = Number(!!revised(previous, point));
    const values = stageValues(point), seal = stageSeal(values);
    const slots = stageSlots(point);
    const captured = slots.length > 1 && stages.all(point.roomId);
    for (const slot of slots) {
      if (slot && slot % 2 === 0 && captured.some(row => row.slot === slot && row.through < point.through)) continue;
      savePoint.run(...values, slot, seal, point.evidenceAt + 30 * dayMs);
    }
  }

  function save(row, binding, at) {
    const {roomId, priorSeal, priorMarker, priorOrders, priorSpend} = row;
    const last = latest.get(roomId);
    const changed = priorSeal && (row.marker !== priorMarker || row.orderCount !== priorOrders ||
      row.sessionSpendFen !== priorSpend);
    const corrected = row.corrected || changed || last && (last.binding !== binding || last.startedAt !== row.startedAt ||
      revised(last, {through: row.endedAt, spendFen: row.sessionSpendFen, orderCount: row.orderCount}));
    store.run(...receiptFields.map(key => row[key]), row.marker, at, Number(!!corrected));
    if (corrected) drop.run(roomId);
    else if (last) {
      finish.run(roomId);
      retain.run(roomId);
    }
  }

  function recordLive(full, current, at) {
    const live = new Map(), seen = new Set();
    for (const room of full.rooms) {
      if (!room) continue;
      if (seen.has(room.roomId)) live.delete(room.roomId);
      else if (['LIVING', 'PAUSE'].includes(room.status)) live.set(room.roomId, room);
      seen.add(room.roomId);
    }
    const active = [...live.values()];
    const n = active.length;
    if (n) transaction(db, () => {
      for (let i = 0; i < n; i++) {
        const room = active[(nextLive + i) % active.length];
        const point = current.point(room);
        if (!point) continue;
        if (point.status === 'PAUSE' || point.through !== undefined && !room.ordersPartial) {
          capture.observe({...room, binding: point.binding}, at);
        }
        if (point.transition) pairs.transition(point);
        if (point.through === undefined) continue;
        if (!room.ordersPartial) pairs.observe(point);
        if (point.unmatchedSpendFen === 0 && point.latestOrders === point.orderCount) observe(point);
      }
    });
    nextLive = n < active.length ? (nextLive + n) % active.length : 0;
  }
  function sample(full) {
    const at = now(), current = scope(full, at, null, false);
    if (current) recordLive(full, current, at);
  }

  function record(full) {
    const at = now(), current = scope(full, at, null, true);
    if (!current) return;
    recordLive(full, current, at);
    const rows = scan.all({at, cursor, limit: backfillLimit});
    const next = rows.length === backfillLimit ? rows.at(-1).roomId : '';
    if (cursor || next) {
      const present = new Set(rows.map(row => row.roomId));
      const ids = [];
      for (const [id, candidate] of current.rooms) {
        if (candidate && !present.has(id)) ids.push(id);
        if (ids.length === backfillLimit) break;
      }
      if (ids.length) rows.push(...recentSessions.all({at, ids: JSON.stringify(ids)}));
    }
    const changes = [];
    for (const row of rows) {
      if (row.seal === row.priorSeal || row.endedAt < current.cutoff) continue;
      const proof = current.receipt(row, false);
      if (proof) changes.push([row, proof.binding]);
    }
    if (changes.length || cleanedThrough !== current.cutoff) transaction(db, () => {
      for (const [row, binding] of changes) save(row, binding, at);
      if (cleanedThrough !== current.cutoff && expire.run(at).changes < 512 && pairs.expire(current.cutoff)) {
        if (capture.expire(current.cutoff)) cleanedThrough = current.cutoff;
      }
    });
    cursor = next;
    return changes.length;
  }

  function confirmed(row, current, retained) {
    const proof = current.receipt(row, retained);
    if (!proof) return;
    const {roomId, anchorId, awemeId, startedAt, endedAt, observedAt, ordersAt, evidenceAt, sessionSpendFen, orderCount} = row;
    const scope = measurement(row.marker, row.seal, orderCount);
    const live = current.rooms.get(roomId)?.room;
    if (live && !comparableScope(live)) scope.spendCoverage = live.spendCoverage === 'incomplete' ? 'incomplete' : 'unknown';
    const paired = {firstAt: endedAt, through: endedAt, spendFen: sessionSpendFen, orderCount, unmatchedSpendFen: 0};
    return {roomId, anchorId, awemeId, ...proof, anchorName: label({...row, accountIds: proof.accountIds}),
      startedAt, endedAt, observedAt, ordersAt, evidenceAt, sessionSpendFen, orderCount, paired,
      status: 'END', source: 'archive', corrected: isCorrected(row), identified: true,
      complete: comparableScope(scope),
      ...scope, mature: comparableScope(scope) && ordersAt >= endedAt + 15 * minute};
  }

  function evidence(full, accountIds, roomIds, summarize) {
    return readTransaction(db, () => {
      const asOf = now();
      const current = isAccountList(accountIds) && scope(full, asOf, accountIds);
      if (!current) throw unavailable();
      const rooms = [];
      for (const roomId of roomIds) {
        const row = requested.get({roomId, at: asOf});
        if (row?.linked !== 1 || row.endedAt < current.cutoff) continue;
        const session = confirmed(row, current, false);
        if (!session) continue;
        const result = summarize(session, () => pairs.read(session), asOf);
        if (result) rooms.push(result);
      }
      return {asOf, rooms};
    });
  }

  function appendStages(session, facts) {
    const {roomId, startedAt, endedAt, evidenceAt} = session;
    if (session.corrected || !session.mature || endedAt - startedAt <= boundaryMs[0]) return;
    let last;
    for (const sample of stages.iterate(roomId)) {
      if (sample.binding !== session.binding || sample.startedAt !== startedAt || sample.evidenceAt > evidenceAt ||
          stageSeal(stageValues(sample)) !== sample.seal || sample.through === last) continue;
      facts.push(reading(sample));
      last = sample.through;
    }
  }

  function reviewStages(session) {
    const facts = [];
    appendStages(session, facts);
    return facts;
  }

  function collect(full, accountIds, historical, filters) {
    return readTransaction(db, () => {
      const at = now();
      const valid = historical ? isCollectionAccountList(accountIds) : isAccountList(accountIds);
      const current = valid && scope(full, at, accountIds, historical);
      if (!current) throw unavailable();
      const sessions = [], facts = [];
      if (!accountIds.length) return {sessions, facts};
      let links = 0;
      const cache = historical && filters?.reuse ? verifiedSessions(full, current, accountIds, at) : null;
      const rows = historical ? reviewHistory(at, accountIds, filters) : history.iterate({at, limit: historyLimit});
      for (const row of rows) {
        const retained = row.linked === 0 && row.endedAt < current.cutoff && row.archived === 1 &&
          (!settlement || row.settled === 1 || orderBinding.verified(row) || historical && !!verifiedAgain.get(row.roomId, row.seal));
        if (row.linked !== 1 && !retained) continue;
        const reusable = cache && !current.rooms.has(row.roomId) && current.consistent(row);
        const saved = reusable && cache.sessions.get(row.roomId);
        const session = saved ? structuredClone(saved) : confirmed(row, current, retained);
        if (!session) continue;
        links += session.accountIds.length;
        if (!historical && links > linkLimit) break;
        if (historical && !saved) {
          Object.assign(session, {seal: row.seal, receiptCorrected: !!row.corrected, retained});
          if (reusable && cache.sessions.size < 16_384 && cache.links + session.accountIds.length <= linkLimit) {
            cache.links += session.accountIds.length;
            cache.sessions.set(row.roomId, structuredClone(session));
          }
        }
        if (filters?.mature && (!session.mature || session.recheckedAt > filters.latest)) continue;
        if (filters?.binding && session.binding !== filters.binding) continue;
        sessions.push(session);
        if (filters?.stages === false) continue;
        appendStages(session, facts);
      }
      return {sessions, facts};
    });
  }

  function activeRooms(full, accountIds) {
    const current = scope(full, now(), accountIds);
    if (!current) throw unavailable();
    const rooms = new Map(), seen = new Set();
    for (const room of full.rooms) {
      if (!room) continue;
      if (seen.has(room.roomId)) {
        rooms.delete(room.roomId);
        continue;
      }
      seen.add(room.roomId);
      const binding = current.activeBinding(room);
      if (binding) rooms.set(room.roomId, {...room, binding, corrected: isCorrected(room)});
    }
    return rooms;
  }
  return {record, sample, evidence, activeRooms, read: (full, ids) => collect(full, ids, false),
    reviewSessions: (full, ids, filters) => collect(full, ids, true, filters), reviewStages, history: pairs.history};
}
