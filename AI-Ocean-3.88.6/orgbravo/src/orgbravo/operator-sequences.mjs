import {observedStatus, unresolvedPause} from './decision-local.mjs';
import {operatorBarriers} from './operator-barriers.mjs';
import {createHash} from 'node:crypto';
import {delayed, intersects, operatorSegment, operatorToleranceMs} from './learning-operator-windows.mjs';
import {comparison, horizons, operatorEvidenceBase, segment, statusOf} from './operator-episodes.mjs';
import {episodeQuality, knownOperatorChange, operatorKind, operatorStage} from './operator-reader.mjs';
import {classifyStrategy} from './operator-strategies.mjs';

const minute = 60_000;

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

function measure(group, room, points, span) {
  const item = comparison(group, room, points, span);
  const {row} = item;
  // 采样稍晚时只展示实测区间，不将额外的一分钟作为可投票证据。
  if (!row.after) {
    const start = points.find(p => p.firstAt >= group.until);
    if (start && start.through - group.until > operatorToleranceMs && start.through - group.until <= 3 * minute) {
      const after = operatorSegment(start, points.find(p => p.through >= start.through + span), span);
      if (after) {
        row.after = after;
        item.until = after.through;
        item.late = true;
      }
    }
  }
  const left = row.before && points.find(p => p.through === row.before.through);
  const right = row.after && points.find(p => p.through === row.after.from);
  const during = left && right && operatorSegment(left, right, right.through - left.through);
  item.during = segment(during || null);
  return item;
}

function windowsFor(groups, base, room, metadata) {
  const {blocks, runs, from, reliable} = base;
  const windows = groups.map(() => []);
  const contexts = groups.map(group => {
    const points = runs?.findLast(run => run.after < group.at)?.points ?? [];
    const barriers = operatorBarriers(group, blocks, metadata, points, true);
    return {points, blocks: barriers.concat(groups.filter(other => other !== group))};
  });
  for (const minutes of horizons) {
    const span = minutes * minute, used = [];
    for (const [i, group] of groups.entries()) {
      const context = contexts[i];
      const item = measure(group, room, context.points, span);
      const {before, after} = item.row;
      let status = statusOf(item, group, [], context.blocks, from, reliable && !item.late, span);
      if (status === 'ready') {
        if (used.some(other => intersects(item, other))) status = 'interference';
        else used.push(item);
      }
      windows[i].push({minutes, before: segment(before), during: item.during, after: segment(after),
        status: observedStatus(status, base.local)});
    }
  }
  return windows;
}

function checkpoints(episode, runs) {
  const segment = episode.windows.find(w => w.minutes === episode.primary);
  if (episode.changes.length < 2 || !episode.complete || !segment?.during || segment.status === 'corrected') return [];
  const points = runs?.findLast(run => run.after < episode.at)?.points;
  const origin = points?.find(point => point.through === segment.during.from);
  if (!origin) return [];
  const result = [];
  for (const [i, change] of episode.changes.entries()) {
    if (!i || change.at === episode.changes[i - 1].at) continue;
    const point = points.findLast(row => row.evidenceAt <= change.at);
    if (!point || point.firstAt < episode.at || point.through <= origin.through ||
        point.through === result.at(-1)?.through || change.at - point.through > operatorToleranceMs) continue;
    result.push({step: i + 1, through: point.through, spendFen: point.spendFen - origin.spendFen,
      orders: point.orderCount - origin.orderCount});
  }
  return result;
}

export function buildOperatorSequences(input) {
  const base = operatorEvidenceBase(input);
  if (!base) return [];
  const {room, source} = input;
  const groups = groupActions(base.entries, source.sequenceMeta);
  const readings = windowsFor(groups, base, room, source.sequenceMeta);
  return groups.map(({ids, at, until, objects, changes, linked, created}, i) => {
    const windows = readings[i];
    const episode = {
      id: createHash('sha256').update(JSON.stringify(['sequence-v1', room.roomId, [...ids]])).digest('hex'),
      at, until, stage: operatorStage(at, room.startedAt), kind: operatorKind({changes}),
      objects, changes, linked, created, windows, complete: base.complete,
      corrected: windows.some(w => w.status === 'corrected'), ...episodeQuality(windows),
      ...unresolvedPause(changes, base.local), ...(source.ownerEvidence && {ownerEvidence: source.ownerEvidence}),
    };
    const feedback = checkpoints(episode, base.runs);
    if (feedback.length) episode.checkpoints = feedback;
    return {...episode, ...classifyStrategy({room, episode})};
  });
}
