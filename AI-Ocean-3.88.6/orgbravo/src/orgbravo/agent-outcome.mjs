import {costBand, costPerOrderFen, comparableCostBasis as validatedCostBasis} from './cost-basis.mjs';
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

export function agentBaseline(room, event, now) {
  if (room?.status !== 'LIVING' || issue(room, event)) return null;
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

export function agentOutcome(row, room, now) {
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
  return {status, through, spendFen, orders, costPerOrderFen: costPerOrderFen(spendFen, orders)};
}
