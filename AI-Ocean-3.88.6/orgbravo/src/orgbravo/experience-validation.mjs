import {isDeepStrictEqual} from 'node:util';
import {learningOpening, staleMs} from './learning-policy.mjs';
import {handle} from './ocean-data.mjs';
import {isAccountId, isAccountList} from './server-config.mjs';

const minute = 60_000;
const halfLife = 30 * 86_400_000;
const stages = new Map([['opening', [0, 30 * minute]], ['steady', [30 * minute, 120 * minute]], ['late', [120 * minute, Infinity]]]);
const count = value => Number.isSafeInteger(value) && value >= 0;
const time = value => count(value) && value > 0 && value <= 8_640_000_000_000_000;
const named = value => typeof value === 'string' && value.trim().length > 0;
const percent = fraction => Math.round(fraction * 100);
const observation = () => ({status: 'observation', claim: '', reason: '暂缺可比较的成熟证据，仅保留本场观察。',
  support: 0, against: 0, supportRoomIds: [], againstRoomIds: []});

function readings(row) {
  const samples = row.hypothesis?.stages;
  if (row.corrected !== false || !Array.isArray(samples) || samples.length < 2) return null;
  const indexed = new Map();
  let spend = 0, orders = 0;
  for (const sample of samples) {
    const interval = stages.get(sample?.stage);
    if (!interval || indexed.has(sample.stage) || !count(sample.orders) || !count(sample.spendFen) ||
        !count(sample.durationMs) || !sample.durationMs) return null;
    const [from, to] = interval;
    const span = Math.min(row.durationMs, to) - from;
    const tolerance = (from > 0 ? 2 * minute : 0) + (to < row.durationMs ? 2 * minute : 0);
    if (sample.durationMs > span || sample.durationMs < span - tolerance) return null;
    spend += sample.spendFen;
    orders += sample.orders;
    indexed.set(sample.stage, sample);
  }
  return spend <= row.spendFen && orders <= row.orders ? indexed : null;
}

export function validReviewRecheck({recheckedAt, ordersAt, observedAt}) {
  return recheckedAt == null || time(recheckedAt) && recheckedAt >= Math.max(ordersAt, observedAt);
}

function session(row) {
  const {roomId, binding, awemeId, anchorId, accountIds, startedAt, endedAt, ordersAt, observedAt, paired,
    sessionSpendFen: spendFen, orderCount: orders, corrected, hypothesis} = row;
  if (row.identified !== true || !named(binding) || !handle(awemeId) ||
      anchorId !== undefined && !isAccountId(anchorId) || !isAccountList(accountIds) || !accountIds.length ||
      row.company !== undefined && row.company !== 'orgbravo' || row.status !== undefined && row.status !== 'END' ||
      row.source !== undefined && row.source !== 'archive' || row.demo || row.conflict || row.mixed ||
      row.partial || row.ordersPartial || row.incomplete || row.reportRegressed || row.dataIssue ||
      row.complete !== true || row.mature !== true || ![startedAt, endedAt, ordersAt, observedAt].every(time) ||
      !validReviewRecheck(row) ||
      startedAt >= endedAt || observedAt < endedAt || ordersAt < endedAt + 15 * minute ||
      !count(spendFen) || !spendFen || !count(orders)) return null;
  if (paired !== undefined && (paired?.firstAt !== endedAt || paired.through !== endedAt ||
      paired.spendFen !== spendFen || paired.orderCount !== orders || paired.unmatchedSpendFen !== 0)) return null;
  const scope = JSON.stringify([binding, awemeId, anchorId, accountIds.toSorted()]);
  const availableAt = row.recheckedAt ?? Math.max(ordersAt, observedAt);
  const current = {roomId, scope, startedAt, endedAt, availableAt, corrected, hypothesis,
    spendFen, orders, durationMs: endedAt - startedAt};
  return {...current, readings: readings(current)};
}

function latest(rows) {
  let observedAt = 0, ordersAt = 0;
  for (const row of rows) {
    if (!time(row.observedAt) || !time(row.ordersAt)) return null;
    observedAt = Math.max(observedAt, row.observedAt);
    ordersAt = Math.max(ordersAt, row.ordersAt);
  }
  const versions = rows.filter(row => row.observedAt === observedAt && row.ordersAt === ordersAt).map(session);
  const [current] = versions;
  return current && versions.every(row => isDeepStrictEqual(row, current)) ? current : null;
}

function independent(rows) {
  const overlaps = new Set();
  let last;
  for (const row of rows) {
    if (last && last.endedAt > row.startedAt) {
      overlaps.add(last);
      overlaps.add(row);
    }
    if (!last || row.endedAt > last.endedAt) last = row;
  }
  return rows.filter(row => !overlaps.has(row));
}

function vote(source, row) {
  const {metric, from, to, direction} = source.hypothesis;
  if (from === 'session' && to === 'session') {
    if (metric === 'zero' && direction === 'zero') return row.orders === 0;
    if (metric === 'cost' && direction === 'atMost' && source.orders) {
      return row.orders > 0 && BigInt(row.spendFen) * BigInt(source.orders) <= BigInt(source.spendFen) * BigInt(row.orders);
    }
    if (metric === 'ordersPerHour' && direction === 'atLeast' && source.orders) {
      return BigInt(row.orders) * BigInt(source.durationMs) >= BigInt(source.orders) * BigInt(row.durationMs);
    }
    return null;
  }
  if (!(from === 'opening' && to === 'steady' || from === 'steady' && to === 'late') ||
      !['cost', 'ordersPerHour'].includes(metric)) return null;
  const start = row.readings?.get(from), end = row.readings?.get(to);
  if (!start?.spendFen || !end?.spendFen) return null;
  if (metric === 'cost' && (!start.orders || !end.orders)) return false;
  const delta = metric === 'cost'
    ? BigInt(end.spendFen) * BigInt(start.orders) - BigInt(start.spendFen) * BigInt(end.orders)
    : BigInt(end.orders) * BigInt(start.durationMs) - BigInt(start.orders) * BigInt(end.durationMs);
  return direction === (delta > 0n ? 'higher' : delta < 0n ? 'lower' : 'equal');
}

function assess({support, against, latestEnd, hits, weight, recentMisses, maxMisses}, at) {
  if (!support && !against) return ['candidate', '尚无同条件的后续成熟场次。'];
  if (maxMisses >= 3) return ['disputed', '曾有至少三场连续反例，暂停引用本条经验。'];
  if (recentMisses >= 2) return ['disputed', '最近两场均为反例，暂缓引用。'];
  if (against >= support) return ['disputed', '反例数达到或超过支持场数，尚不能确认该判断。'];
  if (support < 3) return ['preliminary', '已有后续场次支持，仍需至少三场独立支持并通过质量检查。'];
  if (at - latestEnd > staleMs) return ['preliminary', '最近六十天内没有新的同条件验证。'];
  if (percent(weight / (weight + 3)) < 30) return ['preliminary', '近期可比场次的证据不足，等待更多独立场次。'];
  if (percent((hits + 1) / (weight + 2)) < 60) return ['disputed', '按时间加权后，近期反例较多，暂缓引用。'];
  return ['validated', '至少三场独立支持，时效和反例检查通过。仅反映历史关联。'];
}

function ranks(rows, source) {
  const {from, metric} = source.hypothesis;
  if (from !== 'session' || metric === 'zero') {
    return new Map(rows.map(row => {
      const result = vote(source, row);
      return [row, result === null ? 0 : result ? 1 : 2];
    }));
  }
  const field = metric === 'cost' ? 'spendFen' : 'durationMs';
  const ratio = rows.map(row => ({row, orders: BigInt(row.orders), base: BigInt(row[field])}));
  const compare = (a, b) => Number(b.orders * a.base - a.orders * b.base);
  ratio.sort(compare);
  const result = new Map();
  let rank = 1;
  for (const [index, item] of ratio.entries()) {
    if (index && compare(ratio[index - 1], item)) rank++;
    result.set(item.row, rank);
  }
  return result;
}

function validateGroup(sources, rows, validation, at, limit) {
  const ranking = ranks(rows, sources[0]);
  const counts = new Uint32Array(rows.length + 2), weights = new Float64Array(counts.length);
  const samples = [];
  let cursor = 0, weight = 0, triple = 0;
  for (const source of sources.sort((a, b) => b.availableAt - a.availableAt)) {
    while (cursor < rows.length && rows[cursor].startedAt > source.availableAt) {
      const row = rows[cursor++], rank = ranking.get(row);
      if (!rank) continue;
      const w = 2 ** (-(at - row.endedAt) / halfLife);
      weight += w;
      for (let i = rank; i < counts.length; i += i & -i) {
        counts[i]++;
        weights[i] += w;
      }
      samples.push({rank, row, w});
      // 排名越小越好。连续三场的最佳名次仍低于门槛时，三场均为反例。
      if (samples.length >= 3) triple = Math.max(triple, Math.min(rank, samples.at(-2).rank, samples.at(-3).rank));
    }
    const threshold = ranking.get(source);
    let support = 0, hits = 0;
    for (let i = threshold; i; i -= i & -i) {
      support += counts[i];
      hits += weights[i];
    }
    const against = samples.length - support;
    const recentMisses = samples[0]?.rank > threshold && samples[1]?.rank > threshold ? 2 : 0;
    const maxMisses = triple > threshold ? 3 : 0;
    const latestEnd = samples[0]?.row.endedAt;
    // 树状数组的求和顺序不同，四舍五入边界按原先由近至远的顺序复核。
    if (Math.abs((hits + 1) / (weight + 2) - 0.595) < Number.EPSILON * (samples.length + 1) * 4) {
      hits = 0;
      for (const item of samples) if (item.rank <= threshold) hits += item.w;
    }
    const [status, reason] = assess({support, against, latestEnd, hits, weight, recentMisses, maxMisses}, at);
    const supportRoomIds = [], againstRoomIds = [];
    const yes = Math.min(limit, support), no = Math.min(limit, against);
    for (const {row, rank} of samples) {
      if (supportRoomIds.length === yes && againstRoomIds.length === no) break;
      const ids = rank <= threshold ? supportRoomIds : againstRoomIds;
      if (ids.length < limit) ids.push(row.roomId);
    }
    validation.set(source.roomId, {status, claim: source.hypothesis.text, reason, support, against,
      supportRoomIds, againstRoomIds});
  }
}

export function validateSessionReviews(rows, at, {targets, limit = Infinity} = {}) {
  const validation = new Map();
  if (!Array.isArray(rows) || !time(at)) return validation;
  const visible = rows.filter(row => isAccountId(row?.roomId) && !(row.startedAt > at || row.endedAt > at ||
    row.ordersAt > at || row.observedAt > at || row.recheckedAt > at));
  const sessions = [];
  for (const [id, versions] of Map.groupBy(visible, row => row.roomId)) {
    if (!targets || targets.has(id)) validation.set(id, observation());
    const current = latest(versions);
    if (current) sessions.push(current);
  }
  sessions.sort((a, b) => a.startedAt - b.startedAt);
  for (const scope of Map.groupBy(sessions, row => row.scope).values()) {
    const periods = Map.groupBy(independent(scope), row => JSON.stringify(learningOpening(row.startedAt)));
    for (const group of periods.values()) {
      group.reverse();
      const sources = group.filter(row => validation.has(row.roomId) &&
        named(row.hypothesis?.text) && vote(row, row) === true);
      const family = ({hypothesis: {from, to, metric, direction}}) => [from, to, metric, direction].join('/');
      for (const batch of Map.groupBy(sources, family).values()) validateGroup(batch, group, validation, at, limit);
    }
  }
  return validation;
}
