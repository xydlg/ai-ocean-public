import {adBasis} from './ad-knowledge.mjs';
import {validatedCostBasis} from './cost-basis.mjs';
import {learningHorizonMs} from './learning-policy.mjs';

const minute = 60_000;
const tolerance = 2 * minute;
const maxWindow = learningHorizonMs + tolerance;
const count = value => Number.isSafeInteger(value) && value >= 0;
const time = value => count(value) && value > 0 && value <= 8_640_000_000_000_000;
const unavailable = status => ({status, through: null, spendFen: null, orders: null, costPerOrderFen: null});

function issue(room, event) {
  if (!room || room.roomId !== event?.roomId) return 'unknown';
  if (room.reportRegressed || room.corrected) return 'corrected';
  if (room.status === 'PAUSE' || room.dataIssue === 'overlap' || room.dataIssue === 'mixed') return 'confounded';
  return room.dataIssue || room.ordersPartial ? 'unknown' : null;
}

function costBand(spendFen, orders, targetCostFen) {
  if (!orders) return 'zero';
  if (!spendFen || !count(targetCostFen) || !targetCostFen) return 'unknown';
  return BigInt(spendFen) <= BigInt(targetCostFen) * BigInt(orders) ? 'within' : 'over';
}

export function agentBaseline(room, event, now) {
  if (room?.status !== 'LIVING' || room.roomId !== event?.roomId || room.corrected) return null;
  if (room.orderAnalysis?.source === 'ad') {
    const basis = adBasis(room, now);
    if (!basis || now - basis.through > tolerance || event.targetOrders !== undefined || event.expectedOrders !== undefined ||
        event.targetCostFen !== undefined && event.targetCostFen !== basis.targetCostFen) return null;
    const {source, scope, from, through, spendFen, count, targetCostFen, targetCount} = basis;
    const elapsed = through - from;
    const stage = elapsed < 30 * minute ? 'opening' : elapsed < 120 * minute ? 'steady' : 'late';
    return {source, scope, from, through, spendFen, count, targetCostFen, targetCount, stage,
      band: costBand(spendFen, count, targetCostFen)};
  }
  if (room.orderAnalysis && room.orderAnalysis.source !== 'crm' || issue(room, event)) return null;
  const basis = validatedCostBasis(room, now);
  if (!basis || now - basis.through > tolerance) return null;
  const {through, spendFen, orderCount: orders} = basis;
  const elapsed = through - room.startedAt;
  const stage = elapsed < 30 * minute ? 'opening' : elapsed < 120 * minute ? 'steady' : 'late';
  return {stage, band: costBand(spendFen, orders, event.targetCostFen), through, spendFen, orders};
}

export function unconfirmedEnd(row, room, now) {
  const problem = issue(room, row);
  if (problem === 'confounded' || problem === 'corrected') return unavailable(problem);
  const {through} = row.baseline;
  const end = room.endedAt ?? through + maxWindow;
  return time(end) && end - through >= learningHorizonMs && end - through <= maxWindow && now - end <= tolerance
    ? null : unavailable('unknown');
}

function adOutcome(row, room, now) {
  const b = row.baseline;
  const empty = status => ({source: 'ad', scope: 'window', status, from: b.through, through: null,
    count: null, spendFen: null, costFen: null});
  if (room?.corrected || room?.reportRegressed) return empty('corrected');
  if (room?.status === 'PAUSE') return empty('confounded');
  const a = adBasis(room, now);
  if (!a || room.roomId !== row.roomId || b.scope !== 'room' || b.from !== a.from ||
      b.targetCostFen !== a.targetCostFen || b.targetCount !== a.targetCount ||
      !time(row.receivedAt) || row.receivedAt > now || !time(b.through) || b.through < b.from ||
      b.through > row.receivedAt || row.receivedAt - b.through > tolerance ||
      !count(b.spendFen) || !count(b.count)) return empty('unknown');
  const duration = a.through - b.through, spendFen = a.spendFen - b.spendFen, paid = a.count - b.count;
  if (duration < 0 || spendFen < 0 || paid < 0 || !duration && (spendFen || paid)) return empty('corrected');
  if (duration < learningHorizonMs) return room.status === 'LIVING' && now - b.through < maxWindow ? null : empty('unknown');
  if (duration > maxWindow || now - a.through > tolerance) return empty('unknown');
  const n = BigInt(paid);
  const costFen = n && spendFen ? Number((BigInt(spendFen) + n / 2n) / n) : null;
  return {source: 'ad', scope: 'window', from: b.through, through: a.through, count: paid, spendFen, costFen,
    targetCostFen: b.targetCostFen, targetCount: b.targetCount, status: costBand(spendFen, paid, b.targetCostFen)};
}

export function agentOutcome(row, room, now) {
  if (row.baseline?.source === 'ad') return adOutcome(row, room, now);
  if (room?.orderAnalysis && room.orderAnalysis.source !== 'crm') return unavailable('unknown');
  const {baseline, receivedAt, targetCostFen} = row;
  if (!time(now) || !time(receivedAt) || receivedAt > now || !time(baseline?.through) ||
      baseline.through > receivedAt || receivedAt - baseline.through > tolerance ||
      !count(baseline.spendFen) || !count(baseline.orders)) return unavailable('unknown');
  const elapsed = now - baseline.through;
  if (elapsed < learningHorizonMs && room?.status !== 'END') return null;
  const problem = issue(room, row);
  if (problem) return unavailable(problem);
  const basis = validatedCostBasis(room, now);
  if (!basis || baseline.through < room.startedAt) return unavailable('unknown');
  const {through} = basis;
  const duration = through - baseline.through;
  const spendFen = basis.spendFen - baseline.spendFen, orders = basis.orderCount - baseline.orders;
  if (duration < 0 || spendFen < 0 || orders < 0 || duration === 0 && (spendFen || orders)) return unavailable('corrected');
  if (duration < learningHorizonMs) {
    return room.status === 'LIVING' && elapsed < maxWindow ? null : unavailable('unknown');
  }
  if (duration > maxWindow || now - through > tolerance) return unavailable('unknown');
  const status = costBand(spendFen, orders, targetCostFen);
  const costPerOrderFen = spendFen && orders ? Number((BigInt(spendFen) + BigInt(orders) / 2n) / BigInt(orders)) : null;
  return {status, through, spendFen, orders, costPerOrderFen};
}
