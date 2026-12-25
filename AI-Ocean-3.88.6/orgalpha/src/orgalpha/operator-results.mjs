import {gradeDecision} from './decision-grade.mjs';
import {operatorHistory} from './decision-evidence.mjs';
import {episodeQuality, operatorKind, operatorPageSize} from './operator-reader.mjs';
import {buildOperatorStrategies, reviewedStrategy} from './operator-strategies.mjs';
import {buildOperatorLessons} from './operator-lessons.mjs';

function coverage(sessions) {
  const result = {sessions: sessions.length, mature: 0, withLogs: 0, actions: 0, episodes: 0,
    comparable: 0, observed: 0, incomplete: 0, windows: {3: 0, 5: 0, 10: 0, 20: 0, 30: 0}};
  for (const session of sessions) {
    if (session.settled)
      result.mature++;
    if (session.episodes.length) result.withLogs++;
    for (const episode of session.episodes) {
      result.actions += episode.changes.length;
      result.episodes++;
      result[episode.quality]++;
      for (const w of episode.windows) if (w.status === 'ready') result.windows[w.minutes]++;
    }
  }
  return result;
}

export const personal = (row, room) => row.awemeId === room.awemeId && row.anchorId === room.anchorId;
const latest = (a, b) => b.at - a.at || a.id.localeCompare(b.id);
const matches = (row, filter) => (!filter.kind || row.kind === filter.kind) && (!filter.stage || row.stage === filter.stage);
const order = ['stable', 'reference', 'emerging', 'disputed', 'single', 'observation'];

export const strategies = view => view === 'strategies' || view === 'sequences';

function decisionPriority(row) {
  if (['bidUp', 'budgetUp', 'bidDown', 'budgetDown', 'rateUp', 'rateDown'].includes(row.kind)) return 0;
  if (row.strategy === 'scale' || row.strategy === 'switch' || row.jointDirection) return 1;
  return 2;
}

function cards(sessions, reference, at, filter) {
  const build = strategies(filter.view) ? buildOperatorStrategies : buildOperatorLessons;
  return build({sessions, reference, at, personalOnly: filter.scope === 'personal'})
    .filter(row => matches(row, filter) && (!filter.scope || row.scope === filter.scope) &&
      (!filter.tier || row.tier === filter.tier))
    .sort((a, b) => Number(a.scope === 'team') - Number(b.scope === 'team') ||
      order.indexOf(a.tier) - order.indexOf(b.tier) ||
      (reference ? decisionPriority(a) - decisionPriority(b) : 0) || b.lastAt - a.lastAt || a.id.localeCompare(b.id));
}

function cases(sessions, reference, at, filter) {
  const own = new Set(), priority = new Map(), shared = new Set();
  if (reference) {
    const lessons = cards(sessions, reference, at, filter);
    for (const row of lessons) {
      row.evidence.forEach((item, i) => {
        if (row.scope === 'team') shared.add(item.episodeId);
        const rank = item.outcome === 'against' ? 0 : 1 + i;
        priority.set(item.episodeId, Math.min(priority.get(item.episodeId) ?? Infinity, rank));
      });
    }
  }
  const rows = [];
  for (const session of sessions) {
    const {roomId, anchorName} = session;
    const local = !reference || personal(session, reference);
    if (local) own.add(roomId);
    for (const episode of session.episodes) {
      if (!local && !shared.has(episode.id) || filter.quality && episode.quality !== filter.quality) continue;
      const {closing, ambiguousPause, ...details} = episode;
      if (filter.view === 'sequences') Object.assign(details, reviewedStrategy(session, episode));
      if (filter.replay === 32 && filter.view === 'sequences') {
        const study = session.decisionNotes?.get(episode.id);
        if (study) details.study = study;
        else if (reference && details.outcome === 'observed' && details.quality === 'comparable') {
          const {level, reason} = gradeDecision(session, details);
          if (level === 'conflict') details.study = {level, effect: reason};
        }
      }
      const row = {...details, roomId, anchorName: anchorName || '未命名主播', kind: operatorKind(episode)};
      if (matches(row, filter)) rows.push(row);
    }
  }
  if (!reference) return rows.sort(latest);
  return rows.sort((a, b) => Number(own.has(b.roomId)) - Number(own.has(a.roomId)) ||
    (priority.get(a.id) ?? 99) - (priority.get(b.id) ?? 99) || latest(a, b));
}

function usable(row) {
  if (row.corrected) return false;
  return !row.closing && !row.ambiguousPause && row.reason?.code !== 'closing' && row.strategy !== 'closing' &&
    row.changes.every(change => change.source !== 'managed');
}

// 旧版无法核验营销项目的版别，保留操作和原读数，仅降级相关窗口。
function compatibleEpisode(episode) {
  if (!episode.changes.some(c => c.edition === 'marketingProject')) return episode;
  const {baseline, checkpoints, ...copy} = episode;
  const changes = episode.changes.map(c => c.edition === 'marketingProject' ? {...c, edition: 'project'} : c);
  const windows = episode.windows.map(w => w.status === 'corrected' ? w : {...w, status: 'uncertain'});
  return {...copy, changes, windows, ...episodeQuality(windows)};
}

export function page(sessions, reference, asOf, request, admin) {
  if (request.referenceRoomId && request.referenceRoomId !== reference?.roomId) sessions = [];
  if (reference) sessions = operatorHistory(sessions, asOf, reference);
  if (request.replay !== 32) sessions = sessions.map(s => ({...s, episodes: s.episodes.map(compatibleEpisode)}));
  if (reference) sessions = sessions.map(s => ({...s, episodes: s.episodes.filter(usable)}));
  const {view, offset = 0, limit = operatorPageSize} = request;
  const list = view === 'episodes' || view === 'sequences' ? cases : cards;
  const selected = list(sessions.filter(s => s.episodes.length), reference, asOf, request);
  const rows = selected.slice(offset, offset + limit);
  if (request.replay !== 32 && view === 'strategies') for (const row of rows) delete row.contrast;
  const ids = new Set(rows.flatMap(row => row.roomId ? [row.roomId] : row.evidence.map(x => x.roomId)));
  const sources = [];
  for (const room of sessions) {
    if (!ids.delete(room.roomId)) continue;
    const {roomId, awemeId, accountIds, anchorId, startedAt, endedAt, availableAt} = room;
    const {targetCostFen, targetCount} = room.orderAnalysis;
    sources.push({roomId, awemeId, accountIds, anchorId, startedAt, endedAt, availableAt, targetCostFen, targetCount});
  }
  if (ids.size) throw Object.assign(new Error('投手经验来源场次不完整'), {status: 503});
  return {asOf, admin, rows, sources, total: selected.length, truncated: offset + rows.length < selected.length,
    source: 'ad', scope: 'room',
    coverage: coverage(sessions)};
}
