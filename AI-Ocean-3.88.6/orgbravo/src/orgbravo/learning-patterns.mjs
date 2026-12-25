import {isDeepStrictEqual} from 'node:util';

import {comparableScope} from './directory-coverage.mjs';
const minute = 60_000;
const hour = 60 * minute;
const tolerance = 2 * minute;
const maturityDelay = 15 * minute;
const stages = [
  {stage: 'opening', left: 0, right: 30 * minute},
  {stage: 'steady', left: 30 * minute, right: 120 * minute},
  {stage: 'late', left: 120 * minute, right: Infinity},
];
const metric = value => Number.isSafeInteger(value) && value >= 0;
const named = value => typeof value === 'string' && value.length > 0;

function paired(row) {
  const {paired: basis, startedAt, observedAt, ordersAt, evidenceAt} = row;
  if (!comparableScope(row)) return false;
  return row.complete === true && basis?.unmatchedSpendFen === 0 &&
    [startedAt, basis.firstAt, basis.through, observedAt, ordersAt, evidenceAt, basis.spendFen, basis.orderCount].every(metric) &&
    startedAt > 0 && startedAt <= basis.firstAt && basis.firstAt <= basis.through && basis.through - basis.firstAt <= minute &&
    basis.through <= Math.min(observedAt, ordersAt) && Math.max(observedAt, ordersAt) <= evidenceAt &&
    row.sessionSpendFen === basis.spendFen && row.orderCount === basis.orderCount;
}

function latest(sessions) {
  const rooms = new Map();
  for (const row of sessions) {
    if (!named(row?.roomId) || !metric(row.evidenceAt)) continue;
    const prior = rooms.get(row.roomId);
    if (!prior || prior.evidenceAt < row.evidenceAt) rooms.set(row.roomId, row);
    else if (prior.evidenceAt === row.evidenceAt && !isDeepStrictEqual(prior, row)) {
      rooms.set(row.roomId, {evidenceAt: row.evidenceAt});
    }
  }
  return [...rooms.values()].filter(row => row.identified === true && named(row.binding) && named(row.awemeId));
}

function readings(session, facts) {
  if (session.corrected || session.interruptedAt) return [];
  const rows = facts.filter(paired).sort((a, b) => a.evidenceAt - b.evidenceAt);
  const samples = [];
  let previous;
  for (const row of rows) {
    const {through, orderCount, spendFen} = row.paired;
    if (row.interruptedAt || row.corrected || through > session.endedAt ||
        orderCount > session.orderCount || spendFen > session.sessionSpendFen) return [];
    if (row.status === 'END' || through === session.endedAt) {
      if (through !== session.endedAt || spendFen !== session.sessionSpendFen || orderCount !== session.orderCount) return [];
      continue;
    }
    if (!['LIVING', 'PAUSE'].includes(row.status)) continue;
    const prior = previous?.paired;
    if (prior && (through < prior.through || orderCount < prior.orderCount || spendFen < prior.spendFen ||
        row.evidenceAt === previous.evidenceAt && !isDeepStrictEqual(prior, row.paired) ||
        through === prior.through && (orderCount !== prior.orderCount || spendFen !== prior.spendFen))) return [];
    previous = row;
    samples.push(row.paired);
  }
  return samples;
}

function totals() {
  return {rooms: 0, zeroOrderRooms: 0, orders: 0, spendFen: 0, durationMs: 0};
}

function add(group, start, end) {
  group.rooms++;
  group.zeroOrderRooms += Number(start.orderCount === end.orderCount);
  group.orders += end.orderCount - start.orderCount;
  group.spendFen += end.spendFen - start.spendFen;
  group.durationMs += end.through - start.through;
}

function summarize(group) {
  const valid = value => group.rooms && metric(value) ? value : null;
  const orders = valid(group.orders), spendFen = valid(group.spendFen), durationMs = valid(group.durationMs);
  const costFen = orders && spendFen ? Number((BigInt(spendFen) + BigInt(orders) / 2n) / BigInt(orders)) : null;
  const ordersPerHour = durationMs && orders !== null ? orders * hour / durationMs : null;
  const spendFenPerHour = durationMs && spendFen !== null ? valid(Math.round(spendFen * hour / durationMs)) : null;
  return {...group, orders, spendFen, durationMs, costFen, ordersPerHour, spendFenPerHour};
}

function include(group, session, facts) {
  if (session.status === 'LIVING' || session.status === 'PAUSE') {
    group.pendingRooms++;
    return;
  }
  const {startedAt, endedAt, paired: end} = session;
  if (session.status !== 'END' || !paired(session) || startedAt >= endedAt ||
      end.firstAt !== endedAt || end.through !== endedAt) {
    group.incompleteRooms++;
    return;
  }
  if (session.mature !== true || session.ordersAt < endedAt + maturityDelay) {
    group.pendingRooms++;
    return;
  }
  const start = {through: startedAt, orderCount: 0, spendFen: 0};
  add(group, start, end);
  group.manualRooms += Number(session.manual === true);
  group.correctedRooms += Number(session.corrected === true);
  const visible = facts.filter(row => row.binding === session.binding && row.startedAt === startedAt &&
    metric(row.evidenceAt) && row.evidenceAt <= session.evidenceAt);
  const pauses = visible.filter(row => row.status === 'PAUSE' && metric(row.observedAt) && row.observedAt <= row.evidenceAt);
  const samples = endedAt - startedAt > stages[0].right ? readings(session, visible) : [];
  for (const [i, {left, right}] of stages.entries()) {
    const from = startedAt + left, to = Math.min(startedAt + right, endedAt);
    if (from >= to) break;
    const item = group.stages[i];
    item.eligibleRooms++;
    const first = from === startedAt ? start : samples.find(row => row.firstAt >= from && row.through <= from + tolerance);
    const last = to === endedAt ? end : samples.findLast(row => row.through <= to && row.through >= to - tolerance);
    if (!first || !last || first.through >= last.through) continue;
    if (pauses.some(row => row.observedAt > first.through && row.observedAt < last.through)) continue;
    add(item, first, last);
    item.provisional ||= first !== start || last !== end;
  }
}

export function learningPatterns(sessions, facts) {
  const history = Map.groupBy(facts, row => row.roomId);
  const groups = Map.groupBy(latest(sessions), row => row.binding);
  return [...groups].map(([binding, rows]) => {
    const {awemeId, anchorName} = rows.reduce((a, b) => a.startedAt > b.startedAt ? a : b);
    const group = {binding, awemeId, anchorName: anchorName ?? null, totalRooms: rows.length, pendingRooms: 0,
      incompleteRooms: 0, manualRooms: 0, correctedRooms: 0, ...totals(),
      stages: stages.map(({stage}) => ({stage, eligibleRooms: 0, provisional: false, ...totals()}))};
    for (const row of rows) include(group, row, history.get(row.roomId) ?? []);
    return {...summarize(group), stages: group.stages.map(summarize)};
  });
}
