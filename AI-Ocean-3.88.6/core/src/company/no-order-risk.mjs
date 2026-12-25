export function noOrderWindow(counters, prior, conversionKey, maxGapMs) {
  const {through, spendFen} = counters;
  const conversions = counters[conversionKey];
  if (!prior) return {since: null, baseFen: conversions ? spendFen : 0, lastConversionAt: null};
  const before = prior.counters;
  if (conversions > before[conversionKey]) return {since: null, baseFen: spendFen, lastConversionAt: through};
  const elapsed = through - before.through;
  let since = null;
  if (elapsed === 0 && spendFen === before.spendFen) since = prior.since;
  if (elapsed > 0 && elapsed < maxGapMs && spendFen > before.spendFen) since = prior.since ?? before.through;
  return {since, baseFen: prior.baseFen, lastConversionAt: prior.lastConversionAt};
}

export function noOrderLimitReached({counters, since, baseFen}, {noOrderSpendFen, noOrderMinutes}) {
  if (noOrderSpendFen !== undefined && counters.spendFen - baseFen >= noOrderSpendFen) return true;
  return since !== null && counters.through - since >= noOrderMinutes * 60_000;
}
