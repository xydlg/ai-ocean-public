import {createHash} from 'node:crypto';
import {buildExperiencePatterns} from './experience-patterns.mjs';
import {experiencePageSize} from './experience-reader.mjs';
import {staleMs} from './learning-policy.mjs';

const digest = (id, updatedAt, payload) =>
  createHash('sha256').update(JSON.stringify([id, updatedAt, payload])).digest('hex');
const availableAt = row => Math.max(row.ordersAt, row.observedAt, row.recheckedAt ?? 0);
const eligible = row => row.complete && row.identified && row.mature && row.status === 'END' && row.source === 'archive';
const order = ['stable', 'reference', 'emerging', 'disputed', 'single'];

function coverage(sessions) {
  let operators = 0, mature = 0;
  const groups = new Set(), windows = {10: 0, 20: 0, 30: 0};
  for (const session of sessions) {
    if (session.hasOperatorLogs) operators++;
    if (!eligible(session)) continue;
    groups.add(session.binding);
    mature++;
    for (const item of session.actions) windows[item.minutes]++;
  }
  return {sessions: sessions.length, mature, groups: groups.size, operators, windows};
}

function ordered(a, b) {
  return order.indexOf(a.tier) - order.indexOf(b.tier) ||
    Number(a.scope === 'team') - Number(b.scope === 'team') ||
    b.support - a.support || b.lastAt - a.lastAt || a.id.localeCompare(b.id);
}

function sourcesFor(rows, sessions) {
  const ids = new Set(rows.flatMap(row => row.evidence.flatMap(item => item.roomIds)));
  const sources = [];
  for (const row of sessions) {
    if (!ids.delete(row.roomId)) continue;
    const {roomId, accountIds, awemeId, anchorId, startedAt, endedAt} = row;
    sources.push({roomId, accountIds: [...accountIds], awemeId, anchorId, startedAt, endedAt, availableAt: availableAt(row)});
  }
  if (ids.size) throw Object.assign(new Error('归纳经验缺少来源场次'), {status: 503});
  return sources;
}

function projection(sessions, reference, at) {
  const cutoff = (reference?.startedAt ?? at) - staleMs;
  const key = createHash('sha256');
  key.update(JSON.stringify([reference?.roomId, reference?.startedAt, reference?.binding, reference?.awemeId,
    reference?.anchorId, reference?.accountIds]));
  for (const row of sessions) {
    key.update(JSON.stringify([row.roomId, row.binding, row.seal, row.anchorName, row.awemeId, row.anchorId,
      row.accountIds, row.startedAt, row.endedAt, row.endedAt < cutoff, row.recheckedAt, row.mature,
      row.complete, row.corrected, row.receiptCorrected, row.hypothesis?.stages, row.actions]));
  }
  return key.digest('hex');
}

export function createExperienceCatalog(db, cache) {
  db.exec(`CREATE TABLE IF NOT EXISTS td_knowledge_patterns (
    id TEXT PRIMARY KEY, updatedAt INTEGER NOT NULL, payload TEXT NOT NULL, digest TEXT NOT NULL
  ) STRICT, WITHOUT ROWID`);
  const load = db.prepare('SELECT * FROM td_knowledge_patterns');
  const save = db.prepare('INSERT OR REPLACE INTO td_knowledge_patterns VALUES(?,?,?,?)');
  const remove = db.prepare('DELETE FROM td_knowledge_patterns WHERE id=?');

  function collect(sessions, reference, at, kind, scope) {
    const build = () => buildExperiencePatterns({sessions, reference, at, kind, scope});
    return cache ? cache(`patterns/${scope}/${kind}`, projection(sessions, reference, at), build) : build();
  }

  function record(sessions, at) {
    const rows = collect(sessions, null, at);
    const previous = new Map(load.all().map(row => [row.id, row]));
    for (const row of rows) {
      const {id} = row;
      const prior = previous.get(id);
      previous.delete(id);
      const payload = JSON.stringify(row);
      if (prior && prior.updatedAt <= at && prior.payload === payload &&
          prior.digest === digest(id, prior.updatedAt, payload)) continue;
      save.run(id, at, payload, digest(id, at, payload));
    }
    for (const id of previous.keys()) remove.run(id);
  }

  function read({sessions, reference, asOf, request, admin}) {
    const {scope, kind, tier, offset = 0, limit = experiencePageSize} = request;
    const history = reference ? sessions.filter(row => row.endedAt < reference.startedAt).map(row => {
      if (eligible(row) && availableAt(row) < reference.startedAt) return row;
      const {roomId, accountIds, awemeId, startedAt, endedAt} = row;
      return {roomId, accountIds, awemeId, startedAt, endedAt, mature: false};
    }) : sessions;
    const visible = reference ? history.filter(eligible) : history;
    const mature = visible.filter(eligible);
    // 全库汇总不能先计票再隐去未授权的场次，必须由当前可见的证据重新归纳。
    const cards = collect(history, reference, asOf, kind, scope);
    const selected = cards.filter(row => (request.replay === 32 || row.edition !== 'marketingProject') &&
      (!scope || row.scope === scope) && (!kind || row.kind === kind) &&
      (!tier || row.tier === tier)).sort(ordered);
    const rows = selected.slice(offset, offset + limit);
    return {asOf, admin, coverage: coverage(visible), rows, sources: sourcesFor(rows, mature),
      total: selected.length, truncated: offset + rows.length < selected.length};
  }
  return {record, read};
}
