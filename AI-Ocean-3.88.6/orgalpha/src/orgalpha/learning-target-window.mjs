const count = value => Number.isSafeInteger(value) && value >= 0;

export const windowReasons = Object.freeze({
  coverageGap: '窗口内的广告户消耗覆盖不完整或尚未核实。',
  missingGoal: '窗口终点缺少同一版本的托管目标。',
  corrected: '窗口涉及已订正的读数。',
  manual: '本场存在人工干预。',
  changedContext: '窗口内的目标、商品、促销或干预标记发生变化。',
  unverified: '操作回执、调幅或执行时间与预测不符。',
  affected: '窗口内有其他投放操作。',
  paused: '窗口内直播暂停或采样中断。',
  missingStart: '缺少窗口起点读数。',
  revisedStart: '窗口起点读数已变化。',
  rollback: '窗口内累计读数回退或无效。',
  excess: '窗口结束读数超过整场终值。',
  logGap: '同期操作记录不完整，无法排除其他调整。',
  operation: '同期操作记录显示还有其他调整。',
  costBand: '预测时累计消耗为零，原成本区间无效。',
  interrupted: '复核发现窗口跨越停播或实际调整与预测不符。',
  conflict: '同一预测点核实了多次调整，或实际调整与预测不符。',
});

export function windowExclusion({session, point, from, end, valid, affected, paused, corrected, changedContext,
  coverageGap, spendFen, orders}) {
  if (coverageGap) return windowReasons.coverageGap;
  if (corrected) return windowReasons.corrected;
  if (session.manual) return windowReasons.manual;
  if (changedContext) return windowReasons.changedContext;
  if (point.goalSource === 'managed') {
    const goal = end.goalAtObservation;
    if (!goal) return windowReasons.missingGoal;
    if (goal.goalSource !== point.goalSource || goal.goalVersion !== point.goalVersion || goal.goalAt !== point.goalAt ||
        goal.targetCostFen !== point.targetCostFen || goal.targetOrders !== point.targetOrders) return windowReasons.changedContext;
  }
  if (!valid) return windowReasons.unverified;
  if (affected) return windowReasons.affected;
  if (paused) return windowReasons.paused;
  if (!from) return windowReasons.missingStart;
  if (from.paired.spendFen !== point.spendFen || from.paired.orderCount !== point.orders) return windowReasons.revisedStart;
  if (!count(spendFen) || !count(orders)) return windowReasons.rollback;
  if (session.endedAt !== null && (end.paired.spendFen > session.sessionSpendFen ||
      end.paired.orderCount > session.orderCount)) return windowReasons.excess;
  return null;
}
