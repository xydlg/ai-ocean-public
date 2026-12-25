import {matureAdSession} from './ad-knowledge.mjs';
import {buildExperiencePatterns} from './experience-patterns.mjs';
import {experiencePageSize} from './experience-reader.mjs';

const order = ['stable', 'reference', 'emerging', 'disputed', 'single'];

function coverage(sessions, asOf) {
  let operators = 0, mature = 0;
  const groups = new Set(), windows = {10: 0, 20: 0, 30: 0};
  for (const session of sessions) {
    if (session.hasOperatorLogs) operators++;
    if (!matureAdSession(session, asOf)) continue;
    groups.add(JSON.stringify([session.binding, session.anchorId]));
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
    sources.push({roomId, accountIds, awemeId, anchorId, startedAt, endedAt, availableAt: row.availableAt,
      targetCostFen: row.orderAnalysis.targetCostFen, targetCount: row.orderAnalysis.targetCount});
  }
  if (ids.size) throw Object.assign(new Error('归纳经验缺少来源场次'), {status: 503});
  return sources;
}

export function experiencePage({sessions, reference, asOf, request, admin}) {
  const {scope, kind, tier, offset = 0, limit = experiencePageSize} = request;
  const mature = sessions.filter(row => matureAdSession(row, asOf));
  const cards = buildExperiencePatterns({sessions, reference, at: asOf});
  const selected = cards.filter(row => (request.replay === 32 || row.edition !== 'marketingProject') &&
    (!scope || row.scope === scope) && (!kind || row.kind === kind) &&
    (!tier || row.tier === tier)).sort(ordered);
  const rows = selected.slice(offset, offset + limit);
  return {source: 'ad', scope: 'room', asOf, admin, coverage: coverage(reference ? mature : sessions, asOf),
    rows, sources: sourcesFor(rows, mature), total: selected.length, truncated: offset + rows.length < selected.length};
}
