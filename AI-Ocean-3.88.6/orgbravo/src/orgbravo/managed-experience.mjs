import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {readTransaction} from '../runtime/transaction.mjs';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {dayMs} from './center-store.mjs';
import {gradeDecision} from './decision-grade.mjs';
import {experienceTime} from './experience-reader.mjs';
import {createKnowledgeActivity} from './knowledge-activity.mjs';
import {amountAction, staleMs} from './learning-policy.mjs';
import {knownOperatorChange, validOperatorChange, validOperatorEpisode} from './operator-reader.mjs';
import {countsAsAttributable, countsAsInterference} from './receipt-state.mjs';
import {isAccountId, isAccountList, isCollectionAccountList, isFingerprint} from './server-config.mjs';
import {createArchiveMeasurementReader} from './archive.mjs';
import {comparableScope} from './cost-basis.mjs';

const company = 'orgbravo';
const minute = 60_000;
const hash = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const permitted = (ids, allowed) => isAccountList(ids) && ids.length > 0 && ids.every(id => allowed.has(id));
const positive = n => Number.isSafeInteger(n) && n > 0;
const increase = c => amountAction(c.action) && c.next > c.previous;
const changeFields = ['at', 'source', 'edition', 'action', 'previous', 'next'];
const signature = change => JSON.stringify(changeFields.map(key => change?.[key]));

function decode(payload) {
  try { return JSON.parse(payload); } catch { return null; }
}

const receiptFields = ['awemeId', 'anchorId', 'accountIds', 'startedAt', 'endedAt',
  'observedAt', 'ordersAt', 'sessionSpendFen', 'orderCount', 'seal'];

function operatorSnapshot(query, room, at) {
  const id = hash(['operator-case-v1', room.roomId]);
  const row = query?.get(id, at);
  if (!row || row.digest !== hash([id, row.updatedAt, row.payload])) return;
  const data = decode(row.payload);
  if (data?.id === id && data.roomId === room.roomId && data.seal === room.seal && !data.corrected) return data;
}

function* rooms(db, tables, allowed, from, at, notes) {
  if (!tables.has('td_knowledge_rooms') || !tables.has('td_session_archive')) return;
  const measurement = createArchiveMeasurementReader(db);
  const operator = tables.has('td_knowledge_operator') ?
    db.prepare('SELECT * FROM td_knowledge_operator WHERE id=? AND updatedAt BETWEEN 1 AND ?') : null;
  const settlement = tables.has('td_settlement') ?
    db.prepare('SELECT * FROM td_settlement WHERE roomId=?') : null;
  const reported = tables.has('td_settlement_report') ?
    'AND (SELECT total(peakFen) FROM td_settlement_report r WHERE r.roomId=k.roomId)<=k.sessionSpendFen' : '';
  const overlap = tables.has('td_settlement_overlap') ?
    'AND NOT EXISTS (SELECT 1 FROM td_settlement_overlap s WHERE s.roomId=k.roomId)' : '';
  const correction = tables.has('td_knowledge_pairs') ?
    'AND NOT EXISTS (SELECT 1 FROM td_knowledge_pairs p WHERE p.roomId=k.roomId AND p.corrected=1)' : '';
  const scan = db.prepare(`SELECT k.* FROM td_knowledge_rooms k
    LEFT JOIN td_session_archive a ON a.roomId=k.roomId AND a.active=1
    WHERE k.endedAt BETWEEN ? AND ? AND k.startedAt>0 AND k.startedAt<k.endedAt AND k.corrected=0
      AND k.observedAt BETWEEN k.endedAt AND k.evidenceAt AND k.ordersAt BETWEEN k.endedAt+900000 AND k.evidenceAt
      AND k.evidenceAt<=? AND k.sessionSpendFen BETWEEN 0 AND 9007199254740991 AND k.orderCount BETWEEN 0 AND 9007199254740991
      AND ((a.seal=k.seal AND a.marker=k.marker AND a.accountIds=k.accountIds AND a.anchorId=k.anchorId
        AND a.awemeId=k.awemeId AND a.startedAt=k.startedAt AND a.endedAt=k.endedAt AND a.ordersAt=k.ordersAt
        AND a.observedAt=k.observedAt AND a.sessionSpendFen=k.sessionSpendFen AND a.orderCount=k.orderCount)
        OR (a.roomId IS NULL AND k.archived=1))
      AND EXISTS (SELECT 1 FROM knowledge_decision_history h WHERE h.roomId=k.roomId AND h.status='analyzed')
      ${reported} ${overlap} ${correction}`);
  for (const row of scan.iterate(from, at, at)) {
    const {roomId, anchorId, awemeId, startedAt, endedAt, marker, seal, observedAt, ordersAt, sessionSpendFen, orderCount} = row;
    const accountIds = decode(row.accountIds);
    if (!permitted(accountIds, allowed) || !isAccountId(anchorId) || !isFingerprint(marker) ||
        hash([marker, observedAt, ordersAt, sessionSpendFen, orderCount]) !== seal) continue;
    const receipt = settlement?.get(roomId);
    if (settlement && !receipt && !(row.archived && row.settled)) continue;
    if (receipt && (receipt.status !== 'verified' || receipt.requestedAt !== null ||
        receiptFields.some(field => receipt[field] !== row[field]))) continue;
    const saved = (!receipt || notes.has(roomId)) && operatorSnapshot(operator, row, at);
    const orderBinding = receipt?.stamp;
    if (receipt && (!isFingerprint(orderBinding) ||
        hash(['td-session-archive-v1', roomId, awemeId, anchorId, startedAt, endedAt, accountIds, orderBinding]) !== marker)) continue;
    const binding = receipt ? hash(['td-knowledge-v1', anchorId, awemeId, accountIds, orderBinding]) : saved?.binding;
    if (!isFingerprint(binding)) continue;
    yield {...row, ...measurement(marker, seal, orderCount), accountIds, binding, orderBinding,
      corrected: false, status: 'END', episodes: saved?.episodes};
  }
}

function closingNotes(db, tables, from, at) {
  const table = 'td_knowledge_operator_notes';
  const notes = new Map();
  if (!tables.has(table)) return notes;
  const rows = db.prepare('SELECT * FROM ' + table + ' WHERE updatedAt BETWEEN ? AND ?');
  for (const {id, updatedAt, payload, digest} of rows.iterate(from, at)) {
    const note = decode(payload);
    if (!isAccountId(note?.roomId)) continue;
    const valid = note.id === id && hash([id, updatedAt, payload]) === digest;
    if (valid && note.code !== 'closing') continue;
    const ids = notes.get(note.roomId) ?? new Set();
    ids.add(id);
    notes.set(note.roomId, ids);
  }
  return notes;
}

function records(room, row) {
  if (!row || !isAccountId(room.roomId) || !isFingerprint(row.source) || row.availableAt < room.endedAt + 15 * minute) return [];
  const {roomId, startedAt, endedAt, anchorId, awemeId, accountIds, binding, orderAnalysis: ad} = room;
  const totals = ad ? [ad.count, ad.spendFen, ad.targetCostFen, ad.targetCount] : [room.sessionSpendFen, room.orderCount];
  const seal = hash([company, roomId, startedAt, endedAt, anchorId, awemeId, accountIds.toSorted(),
    binding, room.seal, room.corrected, true, totals]);
  if (seal !== row.seal || hash([company, roomId, seal, row.status, row.source, row.availableAt, row.recordedAt, row.payload]) !== row.digest) return [];
  const data = decode(row.payload);
  if (!Array.isArray(data?.records) || data.records.length > 128 || !Array.isArray(data.holds) ||
      data.company !== undefined && data.company !== company || data.roomId !== undefined && data.roomId !== roomId) return [];
  return data.records;
}

function interferingWindows(query, room) {
  const windows = [];
  if (!query) return windows;
  for (const row of query.iterate(room.startedAt, room.endedAt, JSON.stringify(room.accountIds))) {
    const plan = decode(row.plan);
    const roomId = plan?.identity?.roomId;
    if (plan?.identity?.company && plan.identity.company !== company) continue;
    if (isAccountId(roomId) && plan.target?.roomId === roomId &&
        (roomId !== room.roomId || plan.source === 'manual' && row.attributable)) continue;
    const from = row.step > 1 ? row.createdAt : row.sentAt;
    const through = row.state === 'pending' || row.observedAt == null || row.observedAt < row.sentAt ? room.endedAt : row.observedAt;
    windows.push({from, through});
  }
  return windows;
}

function assessment(room, record, interference) {
  const {episode: e, steps} = record;
  if (e.strategy === 'managed' || e.changes.some(c => c?.source === 'managed')) return 'managed';
  if (e.closing || e.strategy === 'closing' || e.reason?.code === 'closing') return 'closing';
  if (!comparableScope(room)) return 'coverage';
  if (!e.complete || e.corrected || e.ambiguousPause || e.ownerEvidence !== undefined || e.created ||
      e.roomId !== undefined && e.roomId !== room.roomId || e.company !== undefined && e.company !== company ||
      !validOperatorEpisode(e, room, true) || e.changes.some(c => !knownOperatorChange(c) || c.compound)) return 'invalid';
  const main = e.windows.find(w => w.minutes === e.primary);
  if (main?.status === 'interference') return 'interference';
  if (main?.status !== 'ready' || !main.during) return 'invalid';
  if (interference.some(w => w.from < main.after.through && w.through >= main.before.from)) return 'interference';
  if (main.minutes < 10) return 'short';
  if (e.quality !== 'comparable') return 'watch';
  const metric = company === 'orgbravo' ? 'orders' : 'payments';
  if (!Array.isArray(steps) || steps.length !== e.changes.length ||
      steps.some((step, i) => step?.step !== i + 1 || step.at !== e.changes[i].at || step.metric !== metric ||
        step.recovered || step.basis === 'preSettlement' || !['observed', 'window', 'checkpoint'].includes(step.status))) return 'invalid';
  const grade = gradeDecision(room, e);
  if (!isDeepStrictEqual(grade, record.grade) || grade.signals.basis === 'preSettlement') return 'invalid';
  if (grade.level === 'negative' || grade.level === 'conflict' || grade.signals.shortReversal ||
      grade.signals.windows.some(w => w.minutes > main.minutes && w.level === 'negative')) return 'adverse';
  if (!['positive', 'neutral'].includes(grade.level) || e.outcome === 'observed' ||
      ![main.before, main.after].every(part => part.spendFen > 0 && part[metric] > 0)) return 'watch';
  return grade.level;
}

// 复盘只保留场内对象序号。多户场必须用同一组原始事件的编号和顺序核实所属广告户。
function accountOf(room, episode, events) {
  if (room.accountIds.length === 1) return room.accountIds[0];
  if (!Array.isArray(events)) return;
  const group = events.filter(event => event.at >= episode.at && event.at < episode.until);
  if (group.length !== episode.changes.length) return;
  const {accountId} = group[0];
  if (!group.every((event, i) => event.accountId === accountId &&
      changeFields.every(key => event[key] === episode.changes[i]?.[key]))) return;
  const ids = group.map(event => event.id);
  const id = hash(['sequence-v1', room.roomId, ids]);
  if (id === episode.id) return accountId;
}

function sampleGroup() {
  const excluded = {short: 0, watch: 0, adverse: 0, interference: 0, closing: 0, managed: 0, coverage: 0, invalid: 0};
  return {changes: [], revisions: [], evidence: {manual: 0, platform: 0, positive: 0, neutral: 0, excluded}};
}

function addChanges(row, accountId, episode, verdict, used, from, result) {
  for (const [i, c] of episode.changes.entries()) {
    if (!validOperatorChange(c) || c.at < from || !increase(c)) continue;
    const key = JSON.stringify([accountId, episode.objects?.[i], c.at, c.action, c.previous, c.next]);
    if (used.has(key)) continue;
    used.add(key);
    const {changes, revisions, evidence} = result[c.action + 'Fen'];
    revisions.push([row.digest, episode.id, i, verdict].join('/'));
    if (Object.hasOwn(evidence.excluded, verdict)) {
      evidence.excluded[verdict]++;
      continue;
    }
    evidence[c.source]++;
    evidence[verdict]++;
    const delta = c.next - c.previous;
    const bps = delta >= c.previous ? 10000 : Math.max(1, Number(BigInt(delta) * 10000n / BigInt(c.previous)));
    changes.push({roomId: row.roomId, accountDay: accountId + '/' + beijingDay(c.at), value: c.next, delta, bps});
  }
}

function collect(db, tables, allowed, at, result) {
  const from = at - staleMs;
  const activityStart = beijingMidnight(beijingDay(at)) - 29 * dayMs;
  const notes = closingNotes(db, tables, from, at);
  const activity = createKnowledgeActivity({db});
  const history = db.prepare(`SELECT * FROM knowledge_decision_history WHERE roomId=? AND status='analyzed'
    AND availableAt BETWEEN 1 AND recordedAt AND recordedAt<=? AND octet_length(payload)<=2097152`);
  const attributable = tables.has('td_control_attribution') ? countsAsAttributable : '0';
  const controls = tables.has('td_control_receipt') ? db.prepare(`SELECT plan,createdAt,sentAt,observedAt,state,step,
    ${attributable} AS attributable
    FROM td_control_receipt WHERE sentAt>=? AND sentAt<? AND accountId IN (SELECT value FROM json_each(?))
    ${tables.has('td_control_step') ? 'AND (' + countsAsInterference + ')' : ''}`) : null;
  const seen = new Set();
  for (const room of rooms(db, tables, allowed, from, at, notes)) {
    if (seen.has(room.roomId)) continue;
    seen.add(room.roomId);
    const row = history.get(room.roomId, at);
    const entries = records(room, row);
    if (!entries.length) continue;
    const interference = interferingWindows(controls, room);
    const marked = notes.get(room.roomId);
    if (marked && !Array.isArray(room.episodes)) continue;
    const closing = new Set(marked && room.episodes.filter(e => marked.has(e?.id) && Array.isArray(e.changes))
      .flatMap(e => e.changes.map(signature)));
    // 日志接口只读所给时点近三十个自然日。更早的复盘须能在原入库时点还原出同一组事件。
    const asOf = room.endedAt < activityStart ? row.recordedAt : at;
    const source = room.accountIds.length > 1 ? activity.decisions(room, allowed, asOf) : null;
    const events = source?.complete && !source.ownerEvidence ? source.events : null;
    const used = new Set();
    for (const record of entries) {
      const episode = record?.episode;
      if (!isFingerprint(episode?.id) || used.has(episode.id) || !Array.isArray(episode.changes) ||
          !episode.changes.length || episode.changes.length > 128) continue;
      used.add(episode.id);
      const noted = marked?.has(episode.id) || marked && episode.changes.some(c => closing.has(signature(c)));
      let verdict = noted ? 'closing' : assessment(room, record, interference);
      const accountId = verdict === 'invalid' ? undefined : accountOf(room, episode, events);
      if (!accountId || !allowed.has(accountId)) verdict = 'invalid';
      addChanges(row, accountId, episode, verdict, used, from, result);
    }
  }
}

const ascending = (a, b) => a - b;
const middle = ordered => ordered[Math.floor((ordered.length - 1) / 2)];
const median = values => middle(values.sort(ascending));
const total = rows => rows.reduce((sum, row) => sum + row.delta, 0);

function upper(values) {
  const ordered = values.sort(ascending);
  const p75 = ordered[Math.ceil(ordered.length * 0.75) - 1];
  return p75 > 2 * middle(ordered) ? middle(ordered) : p75;
}

function summarize({changes, revisions, evidence}, field, result) {
  const groups = [...Map.groupBy(changes, c => c.roomId).values()];
  const daily = Map.groupBy(changes, c => c.accountDay);
  const version = hash(['managed-experience-v2', company, field, revisions.sort()]);
  result.evidence[field] = {...evidence, accountDays: daily.size, version};
  result.samples[field] = {rooms: groups.length, changes: changes.length};
  if (groups.length < 5 || changes.length < 10) return;
  // 先按场汇总，避免一场密集操作主导单次限额。账户日按每笔实际发生日跨场合计。
  const maxValueFen = upper(groups.map(rows => upper(rows.map(c => c.value))));
  const maxIncreaseFen = median(groups.map(rows => median(rows.map(c => c.delta))));
  const maxIncreaseBps = median(groups.map(rows => median(rows.map(c => c.bps))));
  const maxRoomIncreaseFen = upper(groups.map(total));
  const amounts = [...daily.values()].map(rows => Math.min(total(rows), maxRoomIncreaseFen * new Set(rows.map(c => c.roomId)).size));
  const maxAccountIncreaseFen = amounts.length < 5 ? median(amounts) : upper(amounts);
  const limits = {maxValueFen, maxIncreaseBps, maxIncreaseFen, maxRoomIncreaseFen, maxAccountIncreaseFen};
  if (Object.values(limits).every(positive)) result.defaults[field] = limits;
}

export function managedExperienceReport(db, at, allowedIds) {
  const result = {defaults: {}, samples: {budgetFen: {rooms: 0, changes: 0}, bidFen: {rooms: 0, changes: 0}}};
  if (!experienceTime(at) || !isCollectionAccountList(allowedIds) || !allowedIds.length) return result;
  return readTransaction(db, () => {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
    if (!tables.has('knowledge_decision_history')) return result;
    const samples = {budgetFen: sampleGroup(), bidFen: sampleGroup()};
    collect(db, tables, new Set(allowedIds), at, samples);
    if (!samples.budgetFen.revisions.length && !samples.bidFen.revisions.length) return result;
    result.evidence = {};
    for (const [field, sample] of Object.entries(samples)) summarize(sample, field, result);
    return result;
  });
}

export function managedExperience(db, at, allowedIds) {
  const {defaults, samples} = managedExperienceReport(db, at, allowedIds);
  return {defaults, samples};
}
