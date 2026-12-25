import { handle } from './ocean-data.mjs';
import { hasFields, isAccountId, isAccountList } from './server-config.mjs';
import {comparableScope} from './directory-coverage.mjs';
export {comparableScope};
import { validOrderDelay } from './center-order-delay.mjs';

const freshnessMs = 5 * 60_000;
const orderFreshnessMs = 10 * 60_000;
const metric = value => Number.isSafeInteger(value) && value >= 0;
const fresh = (value, startedAt, now, maxAgeMs) => Number.isSafeInteger(value)
  && value >= startedAt && value <= now && now - value < maxAgeMs;
const basisKeys = ['firstAt', 'through', 'spendFen', 'orderCount', 'unmatchedSpendFen'];
const maxSampleSpanMs = 60_000;

export function validArchiveMeasurement(row, fields) {
  return hasFields(row, fields, []) ||
    hasFields(row, [...fields, 'spendScope', 'spendCoverage', 'orderScope'], ['orderDelay']) &&
    row.orderScope === 'anchorRoom' && row.spendScope === 'selectedAccounts' &&
    ['confirmed', 'incomplete', 'unknown'].includes(row.spendCoverage) &&
    (!Object.hasOwn(row, 'orderDelay') || validOrderDelay(row.orderDelay, row.orderCount, true));
}

export function costBand(spendFen, orders, targetCostFen) {
  if (!metric(spendFen) || !spendFen || !metric(orders)) return 'unknown';
  if (!orders) return 'zero';
  if (!metric(targetCostFen) || !targetCostFen) return 'unknown';
  return BigInt(spendFen) <= BigInt(targetCostFen) * BigInt(orders) ? 'within' : 'over';
}

export function costPerOrderFen(spendFen, orders) {
  if (!metric(spendFen) || !spendFen || !metric(orders) || !orders) return null;
  const quantity = BigInt(orders);
  return Number((BigInt(spendFen) + quantity / 2n) / quantity);
}

export function officialSamples(room, now) {
  const { accountIds, spendByAccount, startedAt, observedAt } = room;
  if (room.partial !== false || !fresh(observedAt, startedAt, now, freshnessMs)
      || !Array.isArray(spendByAccount) || spendByAccount.length !== accountIds.length) return null;
  const missing = new Set(accountIds);
  let total = 0, firstAt = Infinity, through = 0;
  for (const row of spendByAccount) {
    if (!hasFields(row, ['accountId', 'fen', 'at'], []) || !missing.delete(row.accountId) || !metric(row.fen)
        || !fresh(row.at, startedAt, now, freshnessMs) || row.at > observedAt) return null;
    firstAt = Math.min(firstAt, row.at);
    through = Math.max(through, row.at);
    total += row.fen;
    if (!metric(total)) return null;
  }
  return total === room.sessionSpendFen ? { firstAt, through } : null;
}

export function comparableCostBasis(room, now) {
  return comparableScope(room) ? validatedCostBasis(room, now) : null;
}

export function validatedCostBasis(room, now) {
  const basis = room?.costBasis;
  if (!hasFields(basis, basisKeys, []) || !basisKeys.every(key => metric(basis[key]))
      || !metric(now) || now > 8_640_000_000_000_000 || !metric(room.startedAt) || !room.startedAt
      || !isAccountId(room.roomId) || !isAccountId(room.anchorId) || !handle(room.awemeId)
      || !isAccountList(room.accountIds) || !room.accountIds.length || room.mixed || room.conflict || room.incomplete
      || room.demo || room.reportRegressed
      || room.company !== undefined && room.company !== 'orgbravo' || !metric(room.orderCount)
      || !fresh(room.ordersAt, room.startedAt, now, orderFreshnessMs)) return null;
  const { firstAt, through, spendFen, orderCount, unmatchedSpendFen } = basis;
  const latest = officialSamples(room, now);
  if (!latest || firstAt < room.startedAt || firstAt > through || through > room.ordersAt
      || firstAt > latest.firstAt || through > latest.through || orderCount > room.orderCount
      || room.sessionSpendFen - spendFen !== unmatchedSpendFen) return null;
  if (room.status === 'END') {
    if (firstAt !== room.endedAt || through !== room.endedAt || room.endedAt <= room.startedAt
        || orderCount !== room.orderCount || unmatchedSpendFen !== 0) return null;
  } else {
    if (!['LIVING', 'PAUSE'].includes(room.status) || room.endedAt !== null
        || !fresh(firstAt, room.startedAt, now, freshnessMs) || through - firstAt > maxSampleSpanMs
        || latest.through - latest.firstAt > maxSampleSpanMs || room.accountIds.length === 1 && firstAt !== through
        || through === room.startedAt && orderCount !== 0 || through === room.ordersAt && orderCount !== room.orderCount
        || through === latest.through && firstAt !== latest.firstAt) return null;
    const sampledThroughCutoff = room.spendByAccount.reduce((sum, row) => sum + (row.at <= through ? row.fen : 0), 0);
    if (sampledThroughCutoff > spendFen) return null;
  }
  return { firstAt, through, spendFen, orderCount, unmatchedSpendFen };
}
