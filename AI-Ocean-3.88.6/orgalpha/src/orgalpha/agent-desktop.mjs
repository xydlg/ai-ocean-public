import {validOrderView} from './client-order.mjs';
import {yuan} from './advice.mjs';
import {normalizeEvent} from './agent-event.mjs';
import {amountAction, validAmountChange, validGoal} from './learning-policy.mjs';
import {isRateGrant} from './operations-evidence.mjs';
import {isAccountId, isFingerprint} from './client-validation.mjs';

const publicReasons = new Set([
  '主要依据同一核算时段的广告归因付费成本。', '主要依据本场广告归因付费次数与目标次数的差距。', '优先考虑后续消耗风险。',
  '现有证据不足，需继续核实。', '优先保持当前投放节奏。', '主要考虑后续备单需求。',
]);
const count = value => Number.isSafeInteger(value) && value >= 0;

function validSuggestion(row) {
  const {kind, action, initialAction, phase, accountId, edition, requestId, targetId, previous, next} = row;
  const unchanged = targetId === null && previous === null && next === null;
  if (kind === 'analysis') return action === 'observe' && initialAction === action && phase === 'observed' &&
    edition === 'room' && unchanged && requestId === null;
  if (!['managed', 'creation'].includes(kind) || !['standard', 'marketing', 'task', 'mixed'].includes(edition)) return false;
  if (kind === 'creation' && (!accountId || !['standard', 'marketing'].includes(edition))) return false;
  if (action === 'hold') return phase === 'hold' && unchanged && (initialAction === 'hold' ||
    row.forecastSource === 'comparison' && ['create', 'enable', 'adjust', 'budget', 'bid'].includes(initialAction));
  if (!['decided', 'verified'].includes(phase) || !accountId || !requestId || initialAction !== action) return false;
  if (kind === 'creation') return action === 'create' && previous === null && next === false &&
    (phase === 'decided' ? targetId === null : isAccountId(targetId));
  if (!isAccountId(targetId) || !['standard', 'marketing', 'task'].includes(edition)) return false;
  if (action === 'adjust') return isRateGrant({edition, id: targetId, rateLimit: {from: previous, to: next}});
  if (amountAction(action)) return row.route === 'api' && validAmountChange(row);
  return action === 'enable' && previous === false && next === true || action === 'pause' && previous === true && next === false;
}

export function desktopEvent(decision, session) {
  if (!decision || session?.identified !== true || session.complete !== true || session.ordersPartial || session.manual !== false ||
      session.manualMark || session.demo || decision.sourceUnknown || !isFingerprint(session.binding) ||
      session.binding !== decision.binding || session.roomId !== decision.roomId || !Array.isArray(session.accountIds)) return null;
  const {id, roomId, model, action, accountId, decidedAt, judgedAt, targetId, requestId, targetCostFen, targetOrders} = decision;
  const {accountIds, paired, startedAt} = session;
  if (session.status !== 'LIVING' && !(decision.kind === 'analysis' && ['PAUSE', 'END'].includes(session.status))) return null;
  if (!count(startedAt) || !startedAt || !count(decision.at) || decision.at < startedAt || !count(judgedAt) ||
      judgedAt < decision.at || !count(decidedAt) || decidedAt < judgedAt || decision.recordedAt !== decidedAt ||
      accountId !== null && !accountIds.includes(accountId) || requestId !== null && !isAccountId(requestId) ||
      !validSuggestion(decision) || typeof decision.reason !== 'string' || !decision.reason.trim()) return null;
  const a = session.orderAnalysis;
  if (session.company !== 'orgalpha' || session.sourceMetric !== 'ad' || session.scope !== 'room' ||
      session.corrected || session.conflict || session.mixed || session.incomplete || session.overlap ||
      a?.source !== 'ad' || a.scope !== 'room' || !validOrderView({adEligible: true, ...session}, decision.at) ||
      a.through !== paired?.through || a.count !== paired.orderCount || a.spendFen !== paired.spendFen ||
      paired.unmatchedSpendFen !== 0 || targetCostFen !== null &&
        (a.targetCostFen !== targetCostFen || a.targetCount !== targetOrders)) return null;
  if (!count(paired?.through) || paired.through < startedAt || paired.through > decision.at ||
      !count(paired.spendFen) || !count(paired.orderCount)) return null;
  if (!validGoal(decision) && !(decision.kind === 'analysis' && targetCostFen === null && targetOrders === null)) return null;

  let reason = decision.initialReason;
  if (reason === null) reason = `整场同期消耗 ${yuan(paired.spendFen)}，本场广告归因付费 ${paired.orderCount} 次。`;
  else if (!publicReasons.has(reason)) return null;
  if (action !== decision.initialAction) reason += '历史复核后建议维持当前投放。';
  const expected = ['model', 'comparison'].includes(decision.forecastSource)
    ? decision.forecast?.[action === 'hold' ? 'hold' : 'chosen'] : null;
  if (expected !== null && (!count(expected?.spendFen) || !count(expected.orders))) return null;
  try {
    return normalizeEvent({id, kind: 'decision', roomId, accountIds, at: decidedAt, model, action, reason,
      ...(targetCostFen !== null && {targetCostFen}),
      ...(expected && {expectedSpendFen: expected.spendFen}),
      ...(targetId !== null && {subjectId: targetId}), ...(requestId !== null && {requestId}), source: 'desktop'});
  } catch { return null; }
}
