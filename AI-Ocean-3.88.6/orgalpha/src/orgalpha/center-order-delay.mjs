const percentiles = [['p50Ms', 50], ['p90Ms', 90], ['p95Ms', 95]];
const thresholds = [['atLeast5m', 300_000], ['atLeast10m', 600_000], ['atLeast15m', 900_000]];
const fields = ['orders', 'samples', 'clockErrors', 'afterEnd', ...percentiles.map(([key]) => key),
  ...thresholds.map(([key]) => key)];
const count = value => Number.isSafeInteger(value) && value >= 0;

export function validOrderDelay(delay, orders, closed) {
  if (!delay || typeof delay !== 'object' || Array.isArray(delay) || Reflect.ownKeys(delay).length !== fields.length ||
      !fields.every(key => Object.hasOwn(delay, key)) || typeof closed !== 'boolean' ||
      !count(orders) || orders > 100_000 || delay.orders !== orders) return false;
  const {samples, clockErrors, afterEnd} = delay;
  if (!count(samples) || !count(clockErrors) || samples + clockErrors !== orders ||
      (closed ? !count(afterEnd) || afterEnd > samples : afterEnd !== null)) return false;
  let previous = samples;
  for (const [key] of thresholds) {
    if (!count(delay[key]) || delay[key] > previous) return false;
    previous = delay[key];
  }
  if (!samples) return percentiles.every(([key]) => delay[key] === null);
  let lastRank = 0, lastValue = 0;
  for (const [key, percent] of percentiles) {
    const value = delay[key], rank = Math.ceil(samples * percent / 100);
    if (!count(value) || value > 64 * 31 * 86_400_000 || value < lastValue ||
        rank === lastRank && value !== lastValue || closed && !value && afterEnd > samples - rank) return false;
    for (const [bucket, minimum] of thresholds) {
      if ((value >= minimum) !== (rank > samples - delay[bucket])) return false;
    }
    lastRank = rank;
    lastValue = value;
  }
  return true;
}
