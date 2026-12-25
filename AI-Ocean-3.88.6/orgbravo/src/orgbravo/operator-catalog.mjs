import {operatorCutoff} from './decision-evidence.mjs';
import {staleMs} from './learning-policy.mjs';
import {createDecisionJournal} from './decision-journal.mjs';
import {isDeepStrictEqual} from 'node:util';
import {createHash} from 'node:crypto';
import {operatorReadings} from './learning-operator-windows.mjs';
import {buildOperatorEpisodes} from './operator-episodes.mjs';
import {buildOperatorSequences} from './operator-sequences.mjs';
import {classifyStrategy} from './operator-strategies.mjs';
import {applyClosing} from './operator-closing.mjs';
import {page, strategies} from './operator-results.mjs';
import {operatorBaselineDistance, operatorStage, validOperatorReasonCode} from './operator-reader.mjs';

const minute = 60_000;
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const identity = roomId => digest(['operator-case-v1', roomId]);
const eligible = room => room.complete && room.identified && room.mature && room.status === 'END' && room.source === 'archive';

function operatorRoom(room, facts) {
  if (!room.corrected || !facts) return room;
  const paired = facts.filter(row => row.paired);
  const last = paired.at(-1);
  if (!last) return room.receiptCorrected ? {...room, operatorCorrectionFrom: room.endedAt} : room;
  const correction = paired.findIndex(row => row.corrected);
  if (correction >= 0) {
    const prior = paired[correction - 1]?.paired;
    const from = Math.min(prior?.through ?? room.startedAt, paired[correction].paired.firstAt);
    return {...room, operatorCorrectionFrom: from};
  }
  // 密封的同期记录与最终实单一致时，只在下播结算处截断，禁止用订正终值补足窗口。
  if (!room.receiptCorrected || last.paired.orderCount !== room.orderCount ||
      last.paired.through < room.endedAt - 2 * minute || last.paired.through >= room.endedAt ||
      last.sessionSpendFen > room.sessionSpendFen) return room;
  return {...room, operatorCorrectionFrom: room.endedAt};
}

function segment(a, b) {
  return {from: a.through, through: b.through, spendFen: b.spendFen - a.spendFen, orders: b.orderCount - a.orderCount};
}

// 只比较本场更早、同一阶段、耗速和单速相近且没有操作的时段，不能用随后结果选择参照。
function addBaselines(room, source, facts, episodes) {
  if (!source.complete || !facts?.length || !episodes.length ||
      (room.corrected || room.receiptCorrected) && room.operatorCorrectionFrom !== room.endedAt) return episodes;
  const exclusions = [...source.events, ...source.interference];
  const points = operatorReadings(room, facts, room.evidenceAt, exclusions)?.[0]?.points;
  if (!points?.length) return episodes;
  return episodes.map(episode => {
    const {primary, stage} = episode;
    const ref = episode.windows.find(w => w.minutes === primary)?.before;
    if (episode.quality !== 'comparable' || !ref?.spendFen || !primary) return episode;
    const span = primary * minute;
    let best, score = Infinity;
    for (let i = 0, j = 1, k = 2; k < points.length && i < points.length; i++) {
      const start = points[i];
      if (start.through + 2 * span > ref.from) break;
      if (operatorStage(start.through, room.startedAt) !== stage) continue;
      while (points[j]?.through < start.through + span) j++;
      const mid = points[j];
      if (!mid) break;
      if (mid.through - start.through > span + 2 * minute) continue;
      while (points[k]?.through < mid.through + span) k++;
      const end = points[k];
      if (!end || end.through > ref.from) break;
      if (end.evidenceAt > episode.at || end.through - mid.through > span + 2 * minute ||
          exclusions.some(x => x.at < end.through && x.until > start.firstAt)) continue;
      const before = segment(start, mid), distance = operatorBaselineDistance(before, ref);
      if (distance >= score) continue;
      score = distance;
      best = {minutes: primary, before, after: segment(mid, end)};
    }
    return best ? {...episode, baseline: best} : episode;
  });
}

export function createReviewCache(capacity) {
  const entries = new Map();
  let used = 0;
  return (key, revision, build) => {
    const prior = entries.get(key);
    if (prior) {
      entries.delete(key);
      if (prior.revision === revision) {
        entries.set(key, prior);
        return JSON.parse(prior.payload);
      }
      used -= prior.bytes;
    }
    const value = build(), payload = JSON.stringify(value);
    const bytes = payload.length * 2 + 256;
    if (bytes <= capacity) {
      while (used + bytes > capacity) {
        const [oldest, entry] = entries.entries().next().value;
        entries.delete(oldest);
        used -= entry.bytes;
      }
      used += bytes;
      entries.set(key, {revision, payload, bytes});
    }
    return value;
  };
}

export function createOperatorCatalog({db, library, activity, roster, hasActivity}) {
  const cached = createReviewCache(8 * 1024 * 1024);

  const journal = createDecisionJournal(db);
  const decisions = db.prepare("SELECT roomId FROM knowledge_decision_history WHERE status IN ('pending','analyzed')");
  db.exec(`CREATE TABLE IF NOT EXISTS td_knowledge_operator (
    id TEXT PRIMARY KEY, updatedAt INTEGER NOT NULL, payload TEXT NOT NULL, digest TEXT NOT NULL
  ) STRICT, WITHOUT ROWID`);
  const previous = db.prepare('SELECT * FROM td_knowledge_operator WHERE id=?');
  const save = db.prepare('INSERT OR REPLACE INTO td_knowledge_operator VALUES (?,?,?,?)');
  db.exec(`CREATE TABLE IF NOT EXISTS td_knowledge_operator_notes (
    id TEXT PRIMARY KEY, updatedAt INTEGER NOT NULL, payload TEXT NOT NULL, digest TEXT NOT NULL
  ) STRICT, WITHOUT ROWID`);
  const hasNotes = db.prepare('SELECT 1 FROM td_knowledge_operator_notes LIMIT 1');
  const getNote = db.prepare('SELECT * FROM td_knowledge_operator_notes WHERE id=?');
  const setNote = db.prepare('INSERT OR REPLACE INTO td_knowledge_operator_notes VALUES (?,?,?,?)');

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

  function inspect(room, at, capture) {
    const id = identity(room.roomId);
    const {roomId, binding, seal} = room;
    const base = {id, roomId, binding, seal, availableAt: Math.max(room.ordersAt ?? 0, room.observedAt ?? 0, room.recheckedAt ?? 0), episodes: []};
    if (!eligible(room)) return base;
    if (room.retained) {
      const old = previous.get(id);
      if (!old || old.updatedAt > at || old.digest !== digest([id, old.updatedAt, old.payload])) return base;
      const stored = JSON.parse(old.payload);
      if (stored.roomId !== roomId || stored.seal !== seal || stored.binding !== binding ||
          stored.corrected !== room.corrected) return base;
      const sequences = (stored.sequences ?? []).map(episode => ({...episode, ...classifyStrategy({room, episode})}));
      return {...stored, ...applyClosing({room, sequences, episodes: stored.episodes})};
    }
    const source = hasActivity && !hasActivity(room.roomId) ? {complete: false, events: [], interference: []} :
      activity.decisions({...room, orderBinding: roster.orderBinding(room)}, new Set(room.accountIds), at);
    const availableAt = Math.max(base.availableAt, source.availableAt ?? 0);
    if (availableAt > at) return base;
    if (!source.events.length) {
      capture?.({room, evidence: room, source, facts: [], sequences: [], at, availableAt});
      return base;
    }
    const original = room;
    const facts = journal.windowReadings(room, library.history(room), at);
    room = operatorRoom(room, facts);
    const input = {room, source, facts, at};
    const value = {...base, availableAt, corrected: room.corrected,
      ...(room.operatorCorrectionFrom !== undefined && {operatorCorrectionFrom: room.operatorCorrectionFrom})};
    const revision = digest([value, room.startedAt, room.endedAt, room.evidenceAt, room.receiptCorrected,
      room.orderCount, room.sessionSpendFen, source, [...source.sequenceMeta.byId], source.sequenceMeta.blocks, facts]);
    const result = cached(roomId, revision, () => {
      const episodes = addBaselines(room, source, facts, buildOperatorEpisodes(input));
      const sequences = addBaselines(room, source, facts, buildOperatorSequences(input));
      return {...value, ...applyClosing({...input, episodes, sequences})};
    });
    capture?.({room: original, evidence: room, source, facts, sequences: result.sequences, at, availableAt});
    return result;
  }

  function record(sessions, at) {
    for (const session of sessions) {
      if (session.retained) continue;
      if (!eligible(session)) {
        journal.defer(session, at);
        continue;
      }
      const value = inspect(session, at, journal.record), {id} = value;
      const prior = previous.get(id);
      const payload = JSON.stringify(value);
      if (prior?.payload === payload && prior.updatedAt <= at && prior.digest === digest([id, prior.updatedAt, payload])) continue;
      save.run(id, at, payload, digest([id, at, payload]));
    }
  }

  function annotate(room, {roomId, episodeId, code, updatedAt}, at) {
    const conflict = () => Object.assign(new Error('案例或标注发生变化，请刷新后核对'), {status: 409});
    if (!room || !eligible(room) || room.roomId !== roomId ||
        !inspect(room, at).episodes.some(x => x.id === episodeId)) throw conflict();
    const prior = reason(episodeId, roomId, at);
    if (prior?.code === code && updatedAt <= prior.updatedAt) return {roomId, episodeId, reason: prior};
    if ((prior?.updatedAt ?? 0) !== updatedAt || updatedAt >= at) throw conflict();
    const payload = JSON.stringify({id: episodeId, roomId, code});
    setNote.run(episodeId, at, payload, digest([episodeId, at, payload]));
    return {roomId, episodeId, reason: {code, updatedAt: at}};
  }

  function read({sessions, reference, asOf, request, admin}) {
    const visible = [];
    const sequences = strategies(request.view);
    const notes = sequences && !!hasNotes.get();
    const cutoff = operatorCutoff(reference, asOf);
    for (const room of sessions) {
      if (request.roomId && request.roomId !== room.roomId || request.awemeId && request.awemeId !== room.awemeId) continue;
      if (reference && (!eligible(room) || room.roomId === reference.roomId || room.endedAt > cutoff ||
          reference.startedAt - room.endedAt > staleMs)) continue;
      if (!room.retained && hasActivity && !hasActivity(room.roomId)) {
        visible.push({...room, availableAt: Math.max(room.ordersAt ?? 0, room.observedAt ?? 0, room.recheckedAt ?? 0), episodes: []});
        continue;
      }
      const result = inspect(room, cutoff);
      const {availableAt, operatorCorrectionFrom} = result;
      const scene = operatorCorrectionFrom === undefined ? room : {...room, operatorCorrectionFrom};
      if (reference && availableAt >= reference.startedAt) continue;
      if (sequences && !notes) {
        visible.push({...scene, availableAt, episodes: result.sequences ?? []});
        continue;
      }
      const {episodes} = result;
      let knownAt = availableAt;
      const annotated = episodes.map(episode => {
        const note = reason(episode.id, room.roomId, asOf);
        if (!note || reference && note.updatedAt >= reference.startedAt) return episode;
        knownAt = Math.max(knownAt, note.updatedAt);
        return {...episode, reason: note};
      });
      const marked = annotated.filter(item => item.reason);
      const groups = sequences ? (result.sequences ?? []).map(group => {
        const identical = marked.find(item => item.complete && group.complete && item.at === group.at &&
          item.until === group.until && isDeepStrictEqual(item.changes, group.changes));
        const closing = marked.some(item => item.reason.code === 'closing' &&
          item.changes.some(a => group.changes.some(b => isDeepStrictEqual(a, b))));
        return {...group, ...(identical && {reason: identical.reason}),
          ...(closing && {closing: true, strategy: 'closing', risk: 'neutral', outcome: 'observed'})};
      }) : annotated;
      visible.push({...scene, availableAt: knownAt, episodes: groups});
    }
    if (request.replay === 32 && request.view === 'sequences') journal.study(visible, cutoff, reference);
    return page(visible, reference, asOf, request, admin);
  }
  function reviewEpisodes(room, at, cutoff) {
    return inspect(room, at).episodes.map(row => {
      const note = reason(row.id, room.roomId, at);
      return note && note.updatedAt < cutoff ? {...row, reason: note} : row;
    });
  }

  const noteRoom = "CASE WHEN json_valid(payload) THEN json_extract(payload,'$.roomId') END";
  db.exec(`CREATE INDEX IF NOT EXISTS td_notes_room ON td_knowledge_operator_notes(${noteRoom},updatedAt)`);
  const changes = db.prepare(`SELECT id,updatedAt,digest,payload FROM td_knowledge_operator_notes
    WHERE ${noteRoom}=? AND updatedAt<? ORDER BY id`);
  const changed = db.prepare('SELECT max(updatedAt) AS at FROM td_knowledge_operator_notes WHERE updatedAt<?');
  function notes(cutoff) {
    const latest = changed.get(cutoff).at;
    return {latest, room: roomId => latest === null ? [] : changes.all(roomId, cutoff)};
  }
  function decorate(sessions, asOf, reference, targets) {
    const recorded = new Set(Array.from(decisions.iterate(), row => row.roomId));
    if (!recorded.size) return;
    const notes = hasNotes.get() && (room => reviewEpisodes(room, asOf, reference?.startedAt ?? asOf + 1));
    journal.decorate(sessions.filter(row => recorded.has(row.roomId)), asOf, reference, notes, targets);
  }
  return {record, read, annotate, decorate, reviewEpisodes, notes};
}
