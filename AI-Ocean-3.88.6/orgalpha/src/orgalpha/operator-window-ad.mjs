import {freshMs} from './center-store.mjs';
import {operatorReadingInScope} from './learning-operator-windows.mjs';
import {handle} from './ocean-data.mjs';
import {operatorBaselineDistance, operatorStage} from './operator-reader.mjs';
import {isAccountId, isAccountList} from './server-config.mjs';

const minute = 60_000;
export const operatorToleranceMs = 2 * minute;
const metric = value => Number.isSafeInteger(value) && value >= 0;
const time = value => metric(value) && value > 0 && value <= 8_640_000_000_000_000;
const target = value => value === null || metric(value) && value > 0 && value <= 1_000_000_000;
const knownAt = room => room?.evidenceAt ?? room?.availableAt;

export const intersects = (left, right) => left.at < right.until && right.at < left.until;
export const validInterval = row => time(row?.at) && time(row.until) && row.at < row.until;
export const delayed = row => row.until - 1 - row.at > operatorToleranceMs;

export function validAdRoom(room, at) {
  const a = room?.orderAnalysis;
  const evidenceAt = knownAt(room);
  return room?.company === 'orgalpha' && room.status === 'END' && !room.demo && !room.conflict &&
    !room.mixed && !room.overlap && !room.adConflict && room.adEligible !== false &&
    isAccountId(room.roomId) && isAccountId(room.anchorId) && !!handle(room.awemeId) &&
    isAccountList(room.accountIds) && room.accountIds.length > 0 && typeof room.binding === 'string' && !!room.binding &&
    time(at) && time(room.startedAt) && time(room.endedAt) && room.startedAt < room.endedAt &&
    time(evidenceAt) && room.endedAt <= evidenceAt && evidenceAt <= at &&
    a?.source === 'ad' && a.scope === 'room' && target(a.targetCostFen) && target(a.targetCount);
}

function validPoint(row, room) {
  if (!time(row?.through) || row.through < room.startedAt || row.through > room.endedAt) return false;
  const first = row.firstAt ?? row.through;
  return time(first) && first >= room.startedAt && first <= row.through && row.through - first <= minute &&
    (room.accountIds.length > 1 || first === row.through) && !row.reportRegressed &&
    !row.partial && !row.incomplete && row.complete !== false &&
    (row.roomId === undefined || row.roomId === room.roomId) && (row.binding === undefined || row.binding === room.binding) &&
    (row.startedAt === undefined || row.startedAt === room.startedAt) &&
    time(row.evidenceAt) && row.through <= row.evidenceAt && row.evidenceAt <= knownAt(room) &&
    metric(row.spendFen) && metric(row.payments);
}

export function adReadings(room, facts) {
  const {startedAt, endedAt, orderAnalysis: totals} = room;
  let corrected = !!room.reportRegressed;
  let correctionFrom = Infinity;
  const gaps = [], accounts = new Set(room.accountIds);
  const byAccount = accounts.size > 1 && (room.adAttribution ?? totals.adAttribution)?.scope !== 'room';
  let reliable = knownAt(room) >= endedAt + 15 * minute && !room.incomplete &&
    (totals.count === undefined || metric(totals.count)) && (totals.spendFen === undefined || metric(totals.spendFen)) &&
    (totals.from === undefined || totals.from === startedAt) &&
    (totals.through === undefined || totals.through === endedAt) &&
    (totals.total === undefined || totals.total === room.accountIds.length) &&
    (totals.covered === undefined || totals.covered === room.accountIds.length);
  let points = [];
  const runs = [{from: startedAt, points}];
  for (const row of Array.isArray(facts) ? facts : []) {
    if (!validPoint(row, room) || !operatorReadingInScope(row, accounts)) {
      reliable = false;
      continue;
    }
    const {through, evidenceAt, spendFen, payments} = row;
    const revised = row.corrected === 1 || row.corrected === true;
    if (revised) correctionFrom = Math.min(correctionFrom, row.firstAt ?? through);
    else if (row.corrected !== undefined && row.corrected !== 0 && row.corrected !== false) corrected = true;
    const previous = points.at(-1);
    if (previous) {
      if (evidenceAt < previous.evidenceAt) reliable = false;
      if (through < previous.through) {
        reliable = false;
        continue;
      }
      // 合并逐笔采样时，同截止订正会与首次回传并存。首次读数仍可用于还原过程。
      if (through === previous.through && revised) {
        correctionFrom = Math.min(correctionFrom, previous.firstAt ?? through);
        continue;
      }
      if (through === previous.through && spendFen === previous.spendFen && payments === previous.payments &&
          (row.firstAt ?? through) === (previous.firstAt ?? through)) continue;
      if (through === previous.through || spendFen < previous.spendFen || payments < previous.payments) {
        corrected = true;
        points = [];
        runs.push({from: through, points});
      }
      if (through - previous.through >= freshMs) gaps.push({at: previous.through, until: through + 1});
    }
    if (byAccount && row.firstAt == null) {
      gaps.push({at: Math.max(startedAt, through - minute), until: through + 1});
    }
    if (through !== endedAt && evidenceAt - (row.firstAt ?? through) >= freshMs) reliable = false;
    if (metric(totals.spendFen) && (through === endedAt ? spendFen !== totals.spendFen : spendFen > totals.spendFen) ||
        metric(totals.count) && (through === endedAt ? payments !== totals.count : payments > totals.count)) corrected = true;
    points.push(row);
  }
  const observable = reliable && !corrected && correctionFrom === Infinity;
  reliable &&= room.mature === true && room.settled !== false;
  // 目录会把单点冲突合并进场次标记。未成熟的归档订正、回退和无法定位的冲突仍整场排除。
  if (corrected || room.receiptCorrected || room.corrected && (correctionFrom === Infinity || !reliable ||
      !metric(totals.spendFen) || !metric(totals.count) || totals.through !== endedAt)) correctionFrom = 0;
  return {runs, reliable: reliable && !gaps.length, corrected: correctionFrom !== Infinity,
    correctionFrom, gaps, windowReliable: reliable, observable};
}

function operatorSegment(left, right, span) {
  if (!left || !right) return null;
  const duration = right.through - left.through;
  if (duration <= 0 || duration < span || duration > span + operatorToleranceMs) return null;
  return {from: left.through, through: right.through,
    spendFen: right.spendFen - left.spendFen, payments: right.payments - left.payments};
}

export function comparison(group, room, points, span) {
  const {at, until} = group;
  let before = null, after = null, late = false;
  let left = 0, right = 0;
  for (const point of points) {
    if (point.through < at - operatorToleranceMs) continue;
    if (point.through > until + operatorToleranceMs) break;
    if (point.evidenceAt <= at) {
      while (points[left + 1]?.through <= point.through - span) left++;
      before = operatorSegment(points[left], point, span) ?? before;
    }
    if ((point.firstAt ?? point.through) < until) continue;
    while (points[right]?.through < point.through + span) right++;
    after = operatorSegment(point, points[right], span);
    if (after) break;
  }
  if (!after) {
    const start = points.find(point => (point.firstAt ?? point.through) >= until);
    const end = points.at(-1);
    const lag = start?.through - until;
    if (lag <= operatorToleranceMs && room.endedAt - until < span && end?.through === room.endedAt) {
      after = operatorSegment(start, end, end.through - start.through);
    } else if (lag > operatorToleranceMs && lag <= 3 * minute) {
      after = operatorSegment(start, points.find(point => point.through >= start.through + span), span);
      late = !!after;
    }
  }
  const origin = before && points.find(point => point.through === before.through);
  const finish = after && points.find(point => point.through === after.from);
  const during = origin && finish && operatorSegment(origin, finish, finish.through - origin.through);
  const first = before && points.find(point => point.through === before.from);
  return {at: first?.firstAt ?? before?.from ?? at, until: after?.through ?? until, before, during, after, late};
}

export function earlierBaseline(episode, room, points, exclusions) {
  if (episode.quality !== 'comparable') return;
  const {primary, stage} = episode;
  const reference = episode.windows.find(w => w.minutes === primary).before;
  if (!reference.spendFen) return;
  const span = primary * minute;
  let best, score = Infinity;
  let middle = 1, last = 2, blocked = 0, blockedUntil = 0;
  for (const start of points) {
    if (start.through + 2 * span > reference.from) break;
    if (operatorStage(start.through, room.startedAt) !== stage) continue;
    while (points[middle]?.through < start.through + span) middle++;
    const mid = points[middle];
    const before = operatorSegment(start, mid, span);
    if (!before) continue;
    while (points[last]?.through < mid.through + span) last++;
    const end = points[last];
    if (!end || end.through > reference.from) break;
    while (exclusions[blocked]?.at < end.through) {
      blockedUntil = Math.max(blockedUntil, exclusions[blocked].until);
      blocked++;
    }
    if (blockedUntil > (start.firstAt ?? start.through) || end.evidenceAt > episode.at) continue;
    const after = operatorSegment(mid, end, span);
    if (!after) continue;
    const distance = operatorBaselineDistance(before, reference);
    if (distance >= score) continue;
    score = distance;
    best = {minutes: primary, before, after};
    if (!score) break;
  }
  return best;
}
