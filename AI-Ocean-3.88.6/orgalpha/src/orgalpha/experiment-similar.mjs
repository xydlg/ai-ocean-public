import {changeValues, conditionMatchTier, similarScopeKey, validLearningPoint} from './learning-policy.mjs';
import {comparableCases, createLearningHistory, maxLearningCases} from './learning-replay.mjs';

const excluded = row => row.operator || row.manual || row.conflict || row.invalidCostBand || row.withdrawn;

function example(row) {
  const {action, edition, stage, startedAt, through, durationMs, targetCostFen, targetOrders, spendFen, orders} = row;
  return {action, edition, stage, startedAt, through, durationMs, targetCostFen, targetOrders, spendFen, orders,
    ...changeValues(row)};
}

export function createSimilarLookup({samples}) {
  const history = createLearningHistory(samples, similarScopeKey);
  return point => {
    const result = {cases: [], tiers: [], counts: {exact: 0, ratio: 0, goal: 0, stage: 0}};
    if (!validLearningPoint(point) || excluded(point)) return result;
    const groups = {exact: [], ratio: [], goal: [], stage: []};
    for (const row of history(point)) {
      if (excluded(row)) continue;
      const tier = conditionMatchTier(point, row);
      if (tier) groups[tier].push(row);
    }
    const selected = new Set();
    for (const [tier, rows] of Object.entries(groups)) {
      const candidates = rows.filter(row => !selected.has(row.roomId));
      for (const row of comparableCases(point, candidates)) {
        selected.add(row.roomId);
        result.cases.push(example(row));
        result.tiers.push(tier);
        result.counts[tier]++;
        if (selected.size === maxLearningCases) return result;
      }
    }
    return result;
  };
}
