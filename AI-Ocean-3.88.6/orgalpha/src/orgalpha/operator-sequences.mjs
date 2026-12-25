import {createHash} from 'node:crypto';
import {observedStatus, unresolvedPause} from './decision-local.mjs';
import {operatorBarriers} from './operator-barriers.mjs';
import {operatorEvidenceBase, windowStatus} from './operator-episodes.mjs';
import {episodeQuality, knownOperatorChange, operatorKind, operatorStage} from './operator-reader.mjs';
import {classifyStrategy} from './operator-strategies.mjs';
import {comparison, delayed, earlierBaseline, intersects, operatorToleranceMs} from './operator-window-ad.mjs';

const minute = 60_000;
const horizons = [3, 5, 10, 20, 30];

function continues(group, event, meta) {
  if (!group || group.source !== event.source || event.accountId !== group.account ||
      !meta?.operator || group.operator !== meta.operator) return false;
  const related = group.parent && meta.parent === group.parent;
  const gap = event.at - group.changes.at(-1).at;
  return gap <= (related ? 15 : 10) * minute && event.at - group.at <= (related ? 45 : 20) * minute;
}

function groupActions(entries, metadata) {
  const groups = [], objects = new Map();
  for (const {event, change} of entries) {
    const meta = metadata?.byId.get(event.id);
    let group = groups.at(-1);
    if (!continues(group, event, meta)) {
      group = {at: event.at, until: event.until, source: event.source, account: event.accountId,
        parent: meta?.parent, operator: meta?.operator, ids: new Set(), changes: [], objects: [],
        linked: 0, created: 0, uncertain: false};
      groups.push(group);
    }
    if (meta?.parent !== group.parent) group.parent = null;
    const key = JSON.stringify([event.accountId, event.edition, event.targetId]);
    if (!objects.has(key)) objects.set(key, objects.size + 1);
    group.objects.push(objects.get(key));
    group.until = Math.max(group.until, event.until);
    group.ids.add(event.id);
    group.changes.push(change);
    group.linked += meta?.linked ?? 0;
    group.uncertain ||= delayed(event) || !knownOperatorChange(change);
  }
  return groups;
}

function checkpoints(episode, points) {
  const window = episode.windows.find(w => w.minutes === episode.primary);
  if (episode.changes.length < 2 || !episode.complete || !window?.during || window.status === 'corrected') return [];
  const origin = points.find(point => point.through === window.during.from);
  const result = [];
  for (const [i, change] of episode.changes.entries()) {
    if (!i || change.at === episode.changes[i - 1].at) continue;
    const point = points.findLast(row => row.evidenceAt <= change.at);
    if (!point || (point.firstAt ?? point.through) < episode.at || point.through <= origin.through ||
        point.through === result.at(-1)?.through || change.at - point.through > operatorToleranceMs) continue;
    result.push({step: i + 1, through: point.through, spendFen: point.spendFen - origin.spendFen,
      payments: point.payments - origin.payments});
  }
  return result;
}

export function buildOperatorSequences(input) {
  const base = operatorEvidenceBase(input);
  if (!base) return [];
  const {room, source} = input;
  const groups = groupActions(base.entries, source.sequenceMeta);
  const exclusions = base.complete ? [...source.events, ...base.blocks, ...base.gaps].sort((a, b) => a.at - b.at) : [];
  const used = new Map(horizons.map(minutes => [minutes, []]));
  return groups.map(group => {
    const points = base.runs.findLast(run => run.from <= group.at).points;
    const barriers = operatorBarriers(group, base.blocks, source.sequenceMeta, points, true);
    const blocks = barriers.concat(groups.filter(other => other !== group));
    const windows = horizons.map(minutes => {
      const span = minutes * minute;
      const item = comparison(group, room, points, span);
      let status = windowStatus(item, base, group, blocks, [], span);
      if (status === 'ready') {
        const prior = used.get(minutes);
        if (prior.some(other => intersects(item, other))) status = 'interference';
        else prior.push(item);
      }
      return {minutes, before: item.before, during: item.during, after: item.after, status: observedStatus(status, base.local)};
    });
    const {ids, at, until, objects, changes, linked, created} = group;
    const key = ['orgalpha', 'ad', 'room', 'sequence-v1', room.roomId, [...ids]];
    const episode = {
      id: createHash('sha256').update(JSON.stringify(key)).digest('hex'),
      at, until, stage: operatorStage(at, room.startedAt), kind: operatorKind({changes}),
      objects, changes, linked, created, windows, complete: base.complete, corrected: windows.some(w => w.status === 'corrected'),
      ...episodeQuality(windows), ...unresolvedPause(changes, base.local),
      ...(source.ownerEvidence && {ownerEvidence: source.ownerEvidence}),
    };
    const feedback = checkpoints(episode, points);
    if (feedback.length) episode.checkpoints = feedback;
    const baseline = earlierBaseline(episode, room, points, exclusions);
    if (baseline) episode.baseline = baseline;
    return {...episode, ...classifyStrategy({room, episode})};
  });
}
