const minute = 60_000;
export const checkpoints = [5, 15, 30, 60];
export const maturityMs = 15 * minute;

export function checkpointAt(elapsed) {
  return checkpoints.findLast(minutes => elapsed >= minutes * minute) ?? 0;
}

function percentiles(delays) {
  delays.sort((a, b) => a - b);
  const percentile = p => delays[Math.ceil(p * delays.length) - 1] ?? null;
  return {p50Ms: percentile(0.5), p90Ms: percentile(0.9)};
}

function totals() {
  return {comparableRooms: 0, lateRooms: 0, paidDelta: 0, spendDeltaFen: 0};
}

function compare(result, first, last) {
  if (!first || !last || last.firstAt <= first.observedAt) return;
  result.comparableRooms++;
  result.lateRooms += Number(last.paid > first.paid);
  result.paidDelta += last.paid - first.paid;
  result.spendDeltaFen += last.spendFen - first.spendFen;
}

// 平台只返回累计数。时间差表示首次观测到变化的时长，无法还原单笔转化的发生时刻。
export function adClosureStats(rows, at) {
  const live = {rooms: 0, readings: 0, ...totals()};
  const result = {rooms: rows.length, mature: 0, noReadings: 0, once: 0, correctedRooms: 0,
    spendCorrectedRooms: 0, initialZeroRooms: 0, zeroFlips: 0, riskRooms: 0, riskFlips: 0, ...totals(), live};
  const delays = [];
  const buckets = checkpoints.map(minutes => ({minutes, due: 0, observed: 0, ...totals(), delays: []}));
  for (const row of rows) {
    const {initial: first, latest: last, endedAt} = row;
    const mature = !row.conflictAt && last?.firstAt >= endedAt + maturityMs;
    const initial = first && first.observedAt < endedAt + maturityMs;
    result.mature += Number(mature);
    result.noReadings += Number(!first);
    result.once += Number(row.readings === 1);
    result.correctedRooms += Number(row.revision > 0);
    result.spendCorrectedRooms += Number(first?.spendFen !== last?.spendFen);
    live.rooms += Number(!!row.live);
    live.readings += row.liveReadings;
    if (initial) compare(live, row.live, first);
    for (const bucket of buckets) {
      const dueAt = endedAt + bucket.minutes * minute;
      if (at < dueAt) continue;
      bucket.due++;
      const point = row.points[bucket.minutes];
      if (!point) continue;
      bucket.observed++;
      bucket.delays.push(point.observedAt - dueAt);
      if (first.observedAt < dueAt) compare(bucket, first, point);
    }
    if (!mature || !initial || last.firstAt <= first.observedAt) continue;
    compare(result, first, last);
    const zero = first.paid === 0;
    const risk = row.targetCostFen > 0 && first.spendFen > first.paid * row.targetCostFen;
    result.initialZeroRooms += Number(zero);
    result.riskRooms += Number(risk);
    if (last.paid <= first.paid) continue;
    result.zeroFlips += Number(zero);
    result.riskFlips += Number(risk && last.spendFen <= last.paid * row.targetCostFen);
    delays.push(row.firstIncreaseAt - endedAt);
  }
  const points = buckets.map(({delays, ...bucket}) =>
    ({...bucket, missing: bucket.due - bucket.observed, ...percentiles(delays)}));
  return {...result, pending: result.rooms - result.mature, ...percentiles(delays), checkpoints: points};
}
