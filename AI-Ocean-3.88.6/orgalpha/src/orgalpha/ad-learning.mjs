import {validOrderView, verifiedRoomAnalysis} from './client-order.mjs';
import {isAccountId} from './client-validation.mjs';
import {validGoal} from './learning-policy.mjs';

const stamp = value => Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;
const keys = ['mode', 'source', 'scope', 'count', 'spendFen', 'costFen', 'from', 'through', 'covered', 'total', 'targetCostFen', 'targetCount'];
export const sameAdReading = (a, b) => a?.source === 'ad' && a.scope === 'room' && keys.every(k => a[k] === b?.[k]);

export function adLearningGoal(analysis) {
  const goal = {targetCostFen: analysis?.targetCostFen, targetOrders: analysis?.targetCount};
  return validGoal(goal) ? goal : null;
}

export function adLearningBasis(room, at, archived = false) {
  const a = room?.orderAnalysis;
  if (a?.source !== 'ad' || a.scope !== 'room') return null;
  if (!archived && !verifiedRoomAnalysis(room, at, at)) return null;
  if (archived && (!validOrderView(room, at, true) || !isAccountId(room.roomId) || room.demo ||
      room.status !== undefined && room.status !== 'END' || room.mixed || room.conflict || room.incomplete ||
      room.overlap || room.adConflict || room.reportRegressed || room.adEligible === false ||
      room.dataIssue && room.dataIssue !== 'binding' || !stamp(room.observedAt) ||
      room.observedAt < a.through || room.observedAt > at)) return null;
  return {firstAt: a.through, through: a.through, spendFen: a.spendFen, orderCount: a.count, unmatchedSpendFen: 0};
}

export function learningAnalysis(analysis) {
  const {mode, source, scope, count, spendFen, costFen, from, through, covered, total, targetCostFen, targetCount} = analysis;
  return {mode, source, scope, count, spendFen, costFen, from, through, covered, total, targetCostFen, targetCount,
    reason: '整场广告归因付费次数，按同期消耗核算。'};
}
