import {isDeepStrictEqual} from 'node:util';
import {learningOpening, staleMs} from './learning-policy.mjs';
import {matureAdSession} from './ad-knowledge.mjs';
import {isAccountId} from './server-config.mjs';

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
  let spend = 0, payments = 0;
  for (const sample of samples) {
    const interval = stages.get(sample?.stage);
    if (!interval || indexed.has(sample.stage) || !count(sample.payments) || !count(sample.spendFen) ||
        !count(sample.durationMs) || !sample.durationMs) return null;
    const [from, to] = interval;
    const span = Math.min(row.durationMs, to) - from;
    const tolerance = (from > 0 ? 2 * minute : 0) + (to < row.durationMs ? 2 * minute : 0);
    if (sample.durationMs > span || sample.durationMs < span - tolerance) return null;
    spend += sample.spendFen;
    payments += sample.payments;
    indexed.set(sample.stage, sample);
  }
  return spend <= row.spendFen && payments <= row.payments ? indexed : null;
}

function session(row, at) {
  if (!matureAdSession(row, at) || !row.orderAnalysis.spendFen) return null;
  const {roomId, binding, awemeId, anchorId, accountIds, startedAt, endedAt, availableAt, corrected, hypothesis} = row;
  const {spendFen, count: payments, targetCostFen, targetCount} = row.orderAnalysis;
  const scope = JSON.stringify([binding, awemeId, anchorId, accountIds.toSorted(), targetCostFen, targetCount]);
  const current = {roomId, scope, startedAt, endedAt, availableAt, corrected, hypothesis,
    spendFen, payments, durationMs: endedAt - startedAt};
  return {...current, readings: readings(current)};
}

function latest(rows, at) {
  const observedAt = Math.max(...rows.map(row => row.observedAt));
  const versions = rows.filter(row => row.observedAt === observedAt).map(row => session(row, at));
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
    if (metric === 'zero' && direction === 'zero') return row.payments === 0;
    if (metric === 'cost' && direction === 'atMost' && source.payments) {
      return row.payments > 0 && BigInt(row.spendFen) * BigInt(source.payments) <= BigInt(source.spendFen) * BigInt(row.payments);
    }
    if (metric === 'paymentsPerHour' && direction === 'atLeast' && source.payments) {
      return BigInt(row.payments) * BigInt(source.durationMs) >= BigInt(source.payments) * BigInt(row.durationMs);
    }
    return null;
  }
  if (!(from === 'opening' && to === 'steady' || from === 'steady' && to === 'late') ||
      !['cost', 'paymentsPerHour'].includes(metric)) return null;
  const start = row.readings?.get(from), end = row.readings?.get(to);
  if (!start?.spendFen || !end?.spendFen) return null;
  if (metric === 'cost' && (!start.payments || !end.payments)) return false;
  const delta = metric === 'cost'
    ? BigInt(end.spendFen) * BigInt(start.payments) - BigInt(start.spendFen) * BigInt(end.payments)
    : BigInt(end.payments) * BigInt(start.durationMs) - BigInt(start.payments) * BigInt(end.durationMs);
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

function validate(source, later, at) {
  const supportRoomIds = [], againstRoomIds = [];
  let weight = 0, hits = 0, latestEnd = 0, run = 0, maxMisses = 0, recentMisses = 0;
  for (const row of later) {
    if (row.startedAt <= source.availableAt) break;
    const result = vote(source, row);
    if (result === null) continue;
    latestEnd ||= row.endedAt;
    const w = 2 ** (-(at - row.endedAt) / halfLife);
    weight += w;
    if (result) {
      supportRoomIds.push(row.roomId);
      hits += w;
      run = 0;
    } else {
      againstRoomIds.push(row.roomId);
      if (!supportRoomIds.length) recentMisses++;
      maxMisses = Math.max(maxMisses, ++run);
    }
  }
  const support = supportRoomIds.length, against = againstRoomIds.length;
  const [status, reason] = assess({support, against, latestEnd, hits, weight, recentMisses, maxMisses}, at);
  return {status, claim: source.hypothesis.text, reason, support, against, supportRoomIds, againstRoomIds};
}

export function validateSessionReviews(rows, at) {
  const validation = new Map();
  if (!Array.isArray(rows) || !time(at)) return validation;
  const visible = rows.filter(row => isAccountId(row?.roomId) && !(row.startedAt > at || row.endedAt > at ||
    row.availableAt > at || row.observedAt > at));
  const sessions = [];
  for (const [id, versions] of Map.groupBy(visible, row => row.roomId)) {
    validation.set(id, observation());
    const current = latest(versions, at);
    if (current) sessions.push(current);
  }
  sessions.sort((a, b) => a.startedAt - b.startedAt);
  for (const scope of Map.groupBy(sessions, row => row.scope).values()) {
    const periods = Map.groupBy(independent(scope), row => JSON.stringify(learningOpening(row.startedAt)));
    for (const group of periods.values()) {
      group.reverse();
      for (const source of group) {
        if (!named(source.hypothesis?.text) || vote(source, source) !== true) continue;
        validation.set(source.roomId, validate(source, group, at));
      }
    }
  }
  return validation;
}
