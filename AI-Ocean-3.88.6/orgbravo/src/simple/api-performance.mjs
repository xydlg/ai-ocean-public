const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);

// Use integer arithmetic before rounding so half a cent (or half a basis point) rounds up.
function roundedRatio(numerator, denominator, scale = 1n) {
  if (!Number.isSafeInteger(numerator) || numerator < 0 ||
      !Number.isSafeInteger(denominator) || denominator <= 0) return null;
  const divisor = BigInt(denominator);
  const result = (BigInt(numerator) * scale + divisor / 2n) / divisor;
  return result <= maxSafe ? Number(result) : null;
}

export function hasPositiveApiSpend(row) {
  return Number.isSafeInteger(row?.spendFen) && row.spendFen > 0;
}

export function apiPerformanceMetrics(row) {
  const {spendFen, impressions, clicks} = row ?? {};
  const ctrBasisPoints = roundedRatio(clicks, impressions, 10_000n);
  return {
    ctrPercent: ctrBasisPoints === null ? null : ctrBasisPoints / 100,
    cpcFen: roundedRatio(spendFen, clicks),
    cpmFen: roundedRatio(spendFen, impressions, 1_000n),
  };
}

// A derived rate is meaningful only when both operands came from the same source.
export function preferredPerformanceMetrics(api, browser) {
  const valid = value => Number.isSafeInteger(value) && value >= 0;
  const counters = ['spendFen', 'impressions', 'clicks'];
  const apiFields = [...counters, 'conversions'].filter(key => valid(api?.[key]));
  const browserFallback = counters.filter(key => !apiFields.includes(key) && valid(browser?.[key]));
  const values = Object.fromEntries(counters.map(key => [key, apiFields.includes(key) ? api[key] :
    browserFallback.includes(key) ? browser[key] : null]));
  const ratios = apiPerformanceMetrics(values);
  for (const [rate, left, right] of [['ctrPercent', 'clicks', 'impressions'],
    ['cpcFen', 'spendFen', 'clicks'], ['cpmFen', 'spendFen', 'impressions']]) {
    if (browserFallback.includes(left) !== browserFallback.includes(right)) ratios[rate] = null;
  }
  return {...values, conversions: apiFields.includes('conversions') ? api.conversions : null, ...ratios,
    apiFields, ...(browserFallback.length && {browserFallback})};
}

export function withoutApiConversionCost(row) {
  if (row == null || !Object.hasOwn(row, 'costPerConversionFen')) return row;
  const {costPerConversionFen, ...remaining} = row;
  return remaining;
}

export function withApiPerformance(row) {
  return row == null ? row : {...withoutApiConversionCost(row), ...apiPerformanceMetrics(row)};
}
