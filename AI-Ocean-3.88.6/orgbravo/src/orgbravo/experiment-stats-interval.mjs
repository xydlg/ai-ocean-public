const cutoffs = [null, 12.707, 4.303, 3.183, 2.777, 2.571, 2.447, 2.365, 2.307, 2.263, 2.229,
  2.202, 2.179, 2.161, 2.145, 2.132, 2.120, 2.110, 2.101, 2.094, 2.086, 2.080, 2.074, 2.069,
  2.064, 2.060, 2.056, 2.052, 2.049, 2.046, 2.043];
const critical95 = df => df >= 120 ? 1.980 : df >= 60 ? 2.001 : df >= 40 ? 2.022 : cutoffs[Math.min(df, 30)];
const fields = ['orders', 'spendFen', 'overTargetRate'];
const totals = () => ({orders: 0, spendFen: 0, overTargetRate: 0});
const empty = estimate => ({estimate, standardError: null, lower: null, upper: null});
const ratio = ({orders, spendFen}) => orders > 0 && spendFen > 0 ? spendFen / orders : null;

function sum(rows) {
  const result = totals();
  for (const row of rows) {
    for (const key of fields) result[key] += row[key];
  }
  return result;
}

function standardize(strata, arm, assigned) {
  const means = totals(), changes = new Map();
  let df = Infinity;
  for (const stratum of strata) {
    const weight = stratum.length / assigned;
    const rows = stratum.filter(row => row.arm === arm);
    const total = sum(rows);
    const clusters = Map.groupBy(rows, row => row.clusterId);
    df = Math.min(df, clusters.size - 1);
    for (const key of fields) means[key] += weight * total[key] / rows.length;
    if (clusters.size < 2) continue;
    // 同一预算簇跨层出现时固定原始层权重，整簇同时剔除。
    for (const [id, group] of clusters) {
      const part = sum(group);
      if (!changes.has(id)) changes.set(id, totals());
      const delta = changes.get(id);
      for (const key of fields) {
        const after = (total[key] - part[key]) / (rows.length - group.length);
        delta[key] += weight * (after - total[key] / rows.length);
      }
    }
  }
  means.costFen = ratio(means);
  for (const delta of changes.values()) {
    const orders = means.orders + delta.orders, spendFen = means.spendFen + delta.spendFen;
    const stable = orders > means.orders * Number.EPSILON * 8 && spendFen > means.spendFen * Number.EPSILON * 8;
    delta.costFen = stable ? spendFen / orders - means.costFen : null;
  }
  return {means, changes, df};
}

function interval(key, control, treatment, critical) {
  if (control.means[key] === null || treatment.means[key] === null) return empty(null);
  const estimate = treatment.means[key] - control.means[key];
  if (!critical) return empty(estimate);
  let squared = 0;
  for (const group of [control, treatment]) {
    for (const delta of group.changes.values()) {
      if (delta[key] === null) return empty(estimate);
      squared += delta[key] ** 2;
    }
  }
  const clusters = control.changes.size + treatment.changes.size;
  const standardError = Math.sqrt((clusters - 1) / clusters * squared);
  const scale = Math.max(control.means[key], treatment.means[key], 1);
  if (!(standardError > Number.EPSILON * scale * 8)) return empty(estimate);
  const span = critical * standardError;
  const bound = key === 'overTargetRate' ? 1 : Infinity;
  return {estimate, standardError, lower: Math.max(-bound, estimate - span), upper: Math.min(bound, estimate + span)};
}

export function compareExperiments({rows, phase, clusters, conflict, minimumEffect}) {
  const strata = [...Map.groupBy(rows, row => row.stratum).values()];
  const matchedStrata = strata.filter(group => group.some(row => row.arm === 'control') &&
    group.some(row => row.arm === 'treatment')).length;
  const sampleSize = {minimumEffect, alpha: 0.05, power: 0.8, requiredClusters: null, observedClusters: clusters};
  const comparison = {strata: strata.length, matchedStrata, clusters, degreesOfFreedom: null,
    orders: empty(null), spendFen: empty(null), costFen: empty(null), overTargetRate: empty(null), sampleSize};
  if (conflict) return {...comparison, status: 'conflict'};
  if (rows.some(row => row.status !== 'mature')) return {...comparison, status: 'incomplete'};
  if (!matchedStrata || matchedStrata !== strata.length) return {...comparison, status: 'unmatched'};
  const control = standardize(strata, 'control', rows.length);
  const treatment = standardize(strata, 'treatment', rows.length);
  const df = Math.min(control.df, treatment.df);
  const critical = critical95(df);
  comparison.degreesOfFreedom = df;
  for (const key of [...fields, 'costFen']) {
    if (key === 'overTargetRate' && rows.some(row => row.overTargetRate === null)) continue;
    comparison[key] = interval(key, control, treatment, critical);
  }
  const {standardError} = comparison.orders;
  if (standardError !== null) {
    const powerQuantile = phase === 'aa' ? 1.281552 : 0.841622;
    const needed = Math.ceil(clusters * ((critical + powerQuantile) * standardError / minimumEffect) ** 2);
    if (Number.isSafeInteger(needed)) sampleSize.requiredClusters = Math.max(4, needed);
  }
  const enough = sampleSize.requiredClusters !== null && clusters >= sampleSize.requiredClusters;
  return {...comparison, status: enough ? 'estimated' : 'insufficient'};
}
