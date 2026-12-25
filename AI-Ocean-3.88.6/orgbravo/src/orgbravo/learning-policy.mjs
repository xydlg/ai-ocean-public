import {isDeepStrictEqual} from 'node:util';

import {comparableScope} from './directory-coverage.mjs';
export const halfLife = 30 * 86_400_000;
export const learningHorizonMs = 10 * 60_000;
const maxWindowMs = 12 * 60_000;
export const staleMs = 2 * halfLife;
export const changeFields = Object.freeze(['rateDelta', 'previousFen', 'nextFen']);
const tags = ['binding', 'accountId', 'edition', 'action', 'stage', 'band', 'product', 'promotion', ...changeFields];
const scopeFields = tags.filter(field => field !== 'stage' && !changeFields.includes(field));
const goals = ['targetCostFen', 'targetOrders'];
const goalSources = new Set(['personal', 'manual', 'ad', 'analysis', 'managed', 'creation', 'legacy']);
const stages = ['opening', 'steady', 'late'];
const periods = ['night', 'morning', 'afternoon', 'evening'];
const count = value => Number.isSafeInteger(value) && value >= 0;
const timestamp = value => count(value) && value <= 8_640_000_000_000_000;
const key = value => typeof value === 'string' && value.length > 0;
const percent = fraction => Math.max(0, Math.min(100, Math.round(100 * fraction)));
const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export function validGoal(row) {
  return goals.every(field => count(row?.[field]) && row[field] > 0) &&
    Number.isSafeInteger(row.targetCostFen * row.targetOrders);
}

export function validGoalVersion(row, at) {
  return goalSources.has(row?.goalSource) && count(row.goalVersion) && row.goalVersion > 0 &&
    timestamp(row.goalAt) && row.goalAt > 0 && timestamp(at) && row.goalAt <= at;
}

export const comparableMeasurement = comparableScope;

export const amountAction = action => action === 'budget' || action === 'bid';
export const adoptedExperience = row => row.adopted?.length > 0 || row.operatorReference?.used === true;
export const validationAt = card => card.validationStart?.at ?? card.updatedAt;
export const validatesVersion = (card, version) => version === card.version ||
  !!card.validationStart && count(version) && version >= card.validationStart.version && version < card.version;

export function validAmountChange({edition, previous, next}) {
  return ['standard', 'marketing', 'task'].includes(edition) && count(previous) && previous > 0 &&
    count(next) && next > 0 && previous !== next;
}

export function validChange({action, edition, rateDelta, previousFen, nextFen}) {
  if (amountAction(action)) {
    return rateDelta === undefined && validAmountChange({edition, previous: previousFen, next: nextFen});
  }
  if (previousFen !== undefined || nextFen !== undefined) return false;
  if (action !== 'adjust') return rateDelta === undefined;
  return edition === 'task' && Number.isSafeInteger(rateDelta) && rateDelta !== 0 && Math.abs(rateDelta) <= 5;
}

export function changeValues(row) {
  if (!validChange(row)) return {};
  if (amountAction(row.action)) return {previousFen: row.previousFen, nextFen: row.nextFen};
  return row.action === 'adjust' ? {rateDelta: row.rateDelta} : {};
}

export function changeText({action, rateDelta, previousFen, nextFen}) {
  if (action === 'adjust') return `${rateDelta > 0 ? '上调' : '下调'} ${Math.abs(rateDelta)} 个百分点`;
  if (!amountAction(action)) return null;
  const yuan = fen => `${Math.floor(fen / 100)}.${String(fen % 100).padStart(2, '0')} 元`;
  return `${action === 'budget' ? '预算' : '出价'}从 ${yuan(previousFen)}${nextFen > previousFen ? '上调' : '下调'}至 ${yuan(nextFen)}`;
}

function ownScope(row) {
  if (row.company !== undefined && row.company !== 'orgbravo') return false;
  if ((row.goalVersion !== undefined || row.goalAt !== undefined || row.goalSource !== undefined) &&
      !validGoalVersion(row, row.at)) return false;
  const scoped = row.spendCoverage !== undefined || row.orderScope !== undefined || row.spendScope !== undefined;
  return row.sourceMetric !== 'ad' && (!scoped || comparableMeasurement(row));
}

function sameScope(left, right) {
  return key(left?.binding) && (left.accountId === null || key(left.accountId)) &&
    ['standard', 'marketing', 'task', 'mixed', 'room'].includes(left.edition) &&
    ['hold', 'pause', 'enable', 'adjust', 'budget', 'bid', 'create', 'observe'].includes(left.action) &&
    stages.includes(left.stage) && ['unknown', 'zero', 'within', 'over'].includes(left.band) &&
    typeof left.product === 'string' && typeof left.promotion === 'boolean' && validChange(left) && ownScope(left) &&
    (left === right || scopeFields.every(field => left[field] === right?.[field]) && ownScope(right));
}

function sameTags(left, right) {
  return sameScope(left, right) && left.stage === right.stage && changeFields.every(field => left[field] === right[field]);
}

function opening(startedAt) {
  if (!timestamp(startedAt)) return null;
  const time = new Date(startedAt + 8 * 3_600_000);
  const day = time.getUTCDay();
  return {weekGroup: day === 0 || day === 6 ? 'weekend' : 'weekday',
    openingPeriod: periods[Math.floor(time.getUTCHours() / 6)]};
}

export {opening as learningOpening};

export function validOpening({weekGroup, openingPeriod}) {
  return (weekGroup === undefined || ['weekday', 'weekend'].includes(weekGroup)) &&
    (openingPeriod === undefined || periods.includes(openingPeriod));
}

function matchesOpening(condition, context) {
  if (condition.weekGroup === undefined && condition.openingPeriod === undefined) return true;
  const clock = condition === context ? condition : opening(context.startedAt);
  return !!clock && validOpening(condition) && (!condition.weekGroup || condition.weekGroup === clock.weekGroup) &&
    (!condition.openingPeriod || condition.openingPeriod === clock.openingPeriod);
}

function matchesGoals(condition, context) {
  if (!validGoal(condition) || !validGoal(context)) return false;
  return goals.every(field => Math.abs(condition[field] - context[field]) <= Math.floor(condition[field] / 5));
}

export function matchCondition(condition, context) {
  return sameTags(condition, context) && matchesGoals(condition, context) && matchesOpening(condition, context);
}

function similarChange(point, sample) {
  if (point.action === 'adjust') {
    return Math.sign(point.rateDelta) === Math.sign(sample.rateDelta) && Math.abs(point.rateDelta - sample.rateDelta) <= 1;
  }
  if (!amountAction(point.action)) return true;
  const base = BigInt(point.previousFen), prior = BigInt(sample.previousFen);
  const current = (BigInt(point.nextFen) - base) * prior, history = (BigInt(sample.nextFen) - prior) * base;
  if ((current < 0n) !== (history < 0n)) return false;
  const gap = current > history ? current - history : history - current;
  return gap * 5n <= (current < 0n ? -current : current) && gap * 20n <= base * prior;
}

function stageElapsed(row) {
  if (!timestamp(row.startedAt) || !timestamp(row.through) || row.through <= row.startedAt) return null;
  const elapsed = row.through - row.startedAt;
  const stage = elapsed < 30 * 60_000 ? 'opening' : elapsed < 120 * 60_000 ? 'steady' : 'late';
  return row.stage === stage ? elapsed : null;
}

// 放宽幅度或阶段只用于影子对照，经验验证与正式引用始终使用 matchCondition。
export function conditionMatchTier(point, sample) {
  if (!sameScope(point, sample) || !validChange(sample) || !matchesGoals(point, sample) ||
      !matchesOpening(point, sample) || !similarChange(point, sample)) return null;
  if (point.stage !== sample.stage) {
    const current = stageElapsed(point), prior = stageElapsed(sample);
    return current !== null && prior !== null && Math.abs(current - prior) <= learningHorizonMs ? 'stage' : null;
  }
  if (goals.some(field => point[field] !== sample[field])) return 'goal';
  return changeFields.some(field => point[field] !== sample[field]) ? 'ratio' : 'exact';
}

function costStance(sample, targetCostFen) {
  return sample.orders > 0 && sample.spendFen <= targetCostFen * sample.orders ? 'within' : 'over';
}

export function validLearningPoint(point) {
  return key(point?.id) && key(point.roomId) && matchCondition(point, point)
    && [point.startedAt, point.through, point.at, point.spendFen, point.orders].every(count)
    && point.startedAt < point.through
    && point.through <= point.at && point.at < point.through + learningHorizonMs;
}

export function usableLearningSample(sample) {
  return sample?.mature === true && sample.confounded === false && validLearningPoint(sample)
    && count(sample.durationMs) && sample.durationMs >= learningHorizonMs && sample.durationMs <= maxWindowMs
    && count(sample.endedAt) && sample.through + sample.durationMs <= sample.endedAt
    && count(sample.availableAt) && sample.endedAt <= sample.availableAt;
}

export function separateWindows(rows) {
  const windows = [];
  let end = 0;
  for (const row of rows.toSorted((a, b) => a.through + a.durationMs - b.through - b.durationMs ||
      a.through - b.through || a.at - b.at || byId(a, b))) {
    if (row.through < end) continue;
    windows.push(row);
    end = row.through + row.durationMs;
  }
  return windows;
}

export function sampleStance(sample) {
  if (sample?.mature !== true || sample.confounded !== false || !validGoal(sample) ||
      !count(sample.spendFen) || sample.spendFen === 0 || !count(sample.orders)) return null;
  return costStance(sample, sample.targetCostFen);
}

export const sampleKey = row => JSON.stringify([row.binding, row.roomId, row.id]);
export const conditionKey = row => JSON.stringify(tags.map(field => row[field]));
export const similarScopeKey = row => JSON.stringify(scopeFields.map(field => row[field]));

function sampleSequence(row) {
  if (row.availableSequence === undefined) return 0;
  return count(row.availableSequence) ? row.availableSequence : null;
}

export function latestSamples(samples, cutoff, binding) {
  const seen = new Map();
  for (const row of samples) {
    if (!timestamp(row?.availableAt) || row.availableAt > cutoff || binding && row.binding !== binding) continue;
    const id = sampleKey(row), prior = seen.get(id);
    if (prior?.availableAt > row.availableAt) continue;
    const next = sampleSequence(row), previous = prior?.availableAt === row.availableAt ? sampleSequence(prior) : -1;
    if (next === null || previous === null) {
      seen.set(id, {availableAt: row.availableAt, availableSequence: null, conflict: true});
    } else if (next > previous) seen.set(id, row);
    else if (next === previous && !isDeepStrictEqual(prior, row)) {
      seen.set(id, {availableAt: row.availableAt, availableSequence: next, conflict: true});
    }
  }
  return seen;
}

function latestWindows(card, visible, context) {
  const rooms = new Map();
  for (const row of visible.values()) {
    if (!key(row.id) || !key(row.roomId) || row.roomId === card.sourceRoomId || row.roomId === context?.roomId ||
        !!row.operator !== !!card.operator ||
        !timestamp(row.startedAt) || row.startedAt <= validationAt(card) || !timestamp(row.at) || row.at < row.startedAt ||
        !timestamp(row.endedAt) || row.endedAt < row.at || row.endedAt > row.availableAt ||
        !matchCondition(card.condition, row) || context && !matchCondition(context, row) || !sampleStance(row) ||
        (row.operator || row.through !== undefined || row.durationMs !== undefined) && !usableLearningSample(row)) continue;
    if (!rooms.has(row.roomId)) rooms.set(row.roomId, new Map());
    const windows = rooms.get(row.roomId);
    const prior = windows.get(row.at);
    if (!prior || prior.availableAt < row.availableAt) windows.set(row.at, row);
    else if (prior.availableAt === row.availableAt && ['startedAt', 'endedAt', 'through', 'durationMs', 'spendFen', 'orders', ...goals]
      .some(field => row[field] !== prior[field])) {
      windows.set(row.at, {availableAt: row.availableAt, conflict: true});
    } else if (prior.availableAt === row.availableAt && byId(row, prior) < 0) windows.set(row.at, row);
  }
  return rooms;
}

export function cardEvidence({card, visible, at, context = null}) {
  if (!validVersion(card, at) || card.supersededBy || card.sourceInvalid || !matchesContext(card, context)) return [];
  const rooms = [];
  const goal = context ?? card.condition;
  for (const [roomId, windows] of latestWindows(card, visible, context)) {
    const valid = [...windows.values()].filter(row => !row.conflict);
    const first = valid[0];
    if (!first || valid.some(row => row.startedAt !== first.startedAt || row.endedAt !== first.endedAt)) continue;
    const timed = valid.filter(row => row.through !== undefined);
    const selected = timed.length ? separateWindows(timed) : valid;
    const hits = [], misses = [];
    let risk = 0, availableAt = 0, sameTarget = true;
    for (const row of selected) {
      (costStance(row, goal.targetCostFen) === card.stance ? hits : misses).push(row);
      sameTarget &&= goals.every(field => row[field] === goal[field]);
      risk = Math.max(risk, 1 - goal.targetCostFen * row.orders / row.spendFen);
      availableAt = Math.max(availableAt, row.availableAt);
    }
    const support = hits.length > misses.length;
    const latest = (support ? hits : misses).reduce((a, b) => a.at > b.at ? a : b);
    const example = {roomId, at: latest.at, support, spendFen: latest.spendFen, orders: latest.orders,
      ...(latest.targetCostFen !== goal.targetCostFen && {originalTargetCostFen: latest.targetCostFen, originalStance: sampleStance(latest)}),
      ...(latest.targetOrders !== goal.targetOrders && {originalTargetOrders: latest.targetOrders})};
    rooms.push({id: roomId, startedAt: first.startedAt, endedAt: first.endedAt, availableAt,
      risk, support, example, sameTarget, hits, misses});
  }
  return rooms;
}

function heldOut(card, rooms, utilities, cutoff) {
  const valid = new Map(rooms.map(row => [row.id, row]));
  const deltas = new Map();
  for (const row of utilities) {
    const room = valid.get(row?.roomId);
    if (!room?.sameTarget || card.operator || row.cardId !== card.id || !validatesVersion(card, row.version) ||
        !timestamp(row.availableAt) || row.availableAt < room.availableAt || row.availableAt > cutoff ||
        !Number.isFinite(row.delta) || Math.abs(row.delta) > 1) continue;
    const prior = deltas.get(row.roomId);
    if (!prior || row.availableAt > prior.availableAt) deltas.set(row.roomId, row);
    else if (row.availableAt === prior.availableAt && row.delta !== prior.delta) {
      deltas.set(row.roomId, {availableAt: row.availableAt, delta: null});
    }
  }
  const recent = [];
  let weight = 0, sum = 0, utilitySamples = 0;
  for (const room of rooms) {
    const delta = deltas.get(room.id)?.delta;
    if (delta == null) continue;
    weight += room.weight;
    sum += room.weight * delta;
    utilitySamples++;
    if (recent.length < 3) recent.push(delta);
  }
  const utilityDeclined = recent.length === 3 && recent.every(delta => delta < 0) &&
    recent.reduce((a, b) => a + b) <= -0.15;
  return {utility: weight ? percent((1 + sum / weight) / 2) : null, utilitySamples, utilityDeclined,
    adjustment: 10 * sum / (weight + 3)};
}

function evidenceStats(rooms) {
  let weight = 0, hits = 0, support = 0, risk = 0, lowStreak = 0, run = 0, maxLowStreak = 0;
  const segments = new Map();
  for (const row of rooms) {
    const {weekGroup, openingPeriod} = opening(row.startedAt);
    const key = weekGroup + openingPeriod;
    if (!segments.has(key)) segments.set(key, {weekGroup, openingPeriod, support: 0, against: 0});
    segments.get(key)[row.support ? 'support' : 'against']++;
    weight += row.weight;
    risk += row.weight * row.risk;
    if (row.support) {
      support++;
      hits += row.weight;
      run = 0;
    } else {
      if (!support) lowStreak++;
      run++;
      maxLowStreak = Math.max(maxLowStreak, run);
    }
  }
  const examples = rooms.slice(0, 4).map(row => row.example);
  if (examples.length && examples.every(row => row.support === examples[0].support)) {
    const opposite = rooms.find(row => row.support !== examples[0].support);
    if (opposite) examples[examples.length - 1] = opposite.example;
  }
  return {weight, hits, risk: weight ? percent(risk / weight) : null, support, against: rooms.length - support,
    independent: rooms.length, lowStreak, maxLowStreak, lastValidatedAt: rooms[0]?.endedAt ?? null, examples,
    segments: [...segments.values()]};
}

function maturity(card, result, at) {
  const {axes, support, independent, lowStreak, maxLowStreak, lastValidatedAt} = result;
  if (card.supersededBy) return ['archived', card.changeReason];
  if (card.sourceInvalid) return ['paused', card.changeReason];
  if (card.mode === 'archived') return ['archived', '已人工归档。'];
  if (card.mode === 'paused' && card.awaitingEvidence) return ['paused', '来源操作记录待补齐，核实后将按新版本验证。'];
  if (card.mode !== 'auto') return ['paused', card.origin === 'auto' ? '已暂停引用。' : '已人工暂停。'];
  if (maxLowStreak >= 5) return ['archived', '同一版本连续五场预测失准，已归档。恢复后须重新验证。'];
  if (maxLowStreak >= 3) return ['paused', '同一版本连续三场预测失准，已暂停。恢复后须重新验证。'];
  if (lowStreak >= 2) return ['watch', '最近两场预测失准，暂不引用。'];
  if (at - (lastValidatedAt ?? validationAt(card)) > staleMs) return ['watch', '超过六十天未验证，等待近期独立场次。'];
  if (!independent) return ['candidate', '暂无版本生效后可用于验证的其他场次。'];
  if (independent < 3) return ['validating', '至少需要三个独立场次支持本版本。'];
  if (support < 3 || axes.effectiveness < 60 || axes.confidence < 30) {
    return ['watch', '近期独立场次的支持不足，暂不引用。'];
  }
  if (result.utilityDeclined) {
    return ['watch', '最近三场留出对照均为负增益，加入本卡后平均归一化误差至少增加 0.05。'];
  }
  if (independent >= 8 && axes.confidence >= 65 && axes.effectiveness >= 75) {
    return ['trusted', '至少八场独立验证，近期有效性和可信度均达到高可信标准。'];
  }
  return ['active', '已有至少三个独立场次支持，近期有效性和可信度达标。'];
}

function pendingCostStatus(card) {
  if (card.mode === 'paused' || card.mode === 'archived') return [card.mode, card.changeReason];
  return ['candidate', '判断时累计成本待核，仅保留复盘，不计入验证或引用。'];
}

function validVersion(card, at) {
  return key(card?.id) && count(card.version) && card.version > 0 && timestamp(at) &&
    timestamp(card.createdAt) && timestamp(card.updatedAt) && card.createdAt <= card.updatedAt && card.updatedAt <= at &&
    (!card.validationStart || card.origin === 'auto' && count(card.validationStart.version) && card.validationStart.version > 0 &&
      card.validationStart.version < card.version && timestamp(card.validationStart.at) &&
      card.createdAt <= card.validationStart.at && card.validationStart.at <= card.updatedAt) &&
    ['within', 'over'].includes(card.stance) && ['auto', 'manual'].includes(card.origin) &&
    card.condition?.band !== 'unknown' &&
    matchCondition(card.condition, card.condition);
}

export function scoreCard({card, samples, context = null, at, utilities = []}) {
  const cutoff = context ? Math.min(at, context.startedAt - 1) : at;
  const visible = latestSamples(samples, cutoff, card?.condition?.binding);
  return scoreVisible({card, visible, context, at, utilities, cutoff});
}

function lessonKind(card) {
  const action = card?.condition?.action;
  if (action === 'observe' || action === 'hold') return action;
  return card?.stance === 'over' ? 'failure' : 'action';
}

function matchesContext(card, context) {
  if (context?.spendFen === 0) return false;
  return !context || matchCondition(card.condition, context) && key(context.roomId) &&
    timestamp(context.startedAt) && context.roomId !== card.sourceRoomId;
}

export function scoreCardRooms({card, rooms: evidence, at, utilities, context = null, cutoff = at}) {
  const valid = validVersion(card, at);
  const matches = valid && matchesContext(card, context);
  const rooms = matches ? evidence.map(row => ({...row, weight: 2 ** (-(at - row.endedAt) / halfLife)}))
    .sort((a, b) => b.endedAt - a.endedAt || byId(a, b)) : [];
  const {weight, hits, risk, ...stats} = evidenceStats(rooms);
  const {utility, utilitySamples, utilityDeclined, adjustment} = heldOut(card, rooms, utilities, cutoff);
  const relevance = !context ? null : matches ? percent(1 - Math.max(...goals.map(field =>
    Math.abs(card.condition[field] - context[field]) / card.condition[field]))) : 0;
  const axes = {
    effectiveness: weight ? percent((hits + 1) / (weight + 2)) : null,
    confidence: stats.independent ? percent(weight / (weight + 3)) : null,
    relevance, recency: rooms.length ? percent(rooms[0].weight) : null, risk, utility,
  };
  const base = 0.55 * axes.effectiveness + 0.20 * axes.confidence + 0.15 * axes.recency + 0.10 * (100 - risk);
  const score = weight ? percent((base + adjustment) / 100 * ((relevance ?? 100) / 100)) : null;
  const scoreBreakdown = weight ? {base, adjustment} : {base: null, adjustment: null};
  const result = {score, scoreBreakdown, axes, ...stats, utilitySamples, utilityDeclined};
  const [status, reason] = card?.condition && !validChange(card.condition)
    ? [card.mode === 'archived' ? 'archived' : 'paused', amountAction(card.condition.action)
      ? '调整前后金额无效，补齐后须重新验证。' : '缺少有效的调幅方向和幅度，补齐后须重新验证。']
    : card?.condition?.band === 'unknown' && card.updatedAt <= at ? pendingCostStatus(card)
    : !valid ? ['candidate', '当前时点没有可核实的经验版本。']
    : !matches ? ['candidate', '本场条件不符，或经验来自本场。'] : maturity(card, result, at);
  return {...result, lessonKind: lessonKind(card), status, reason, eligible: status === 'active' || status === 'trusted'};
}

export function cardRelation(left, right) {
  const a = left.condition, b = right.condition;
  if (!sameTags(a, b) || !validGoal(a) || !validGoal(b)) return null;
  const timing = ['weekGroup', 'openingPeriod'];
  if (timing.some(field => a[field] && b[field] && a[field] !== b[field])) return null;
  if (left.stance === right.stance) {
    if (!!left.operator !== !!right.operator) return null;
    return [...goals, ...timing].every(field => a[field] === b[field]) ? 'duplicates' : null;
  }
  return goals.every(field => {
    const high = Math.max(a[field], b[field]), low = Math.min(a[field], b[field]);
    return high - Math.floor(high / 5) <= low + Math.floor(low / 5);
  }) ? 'conflicts' : null;
}

export function cardRelations(cards) {
  const result = new Map(cards.map(card => [card.id, {conflicts: [], duplicates: []}]));
  const groups = new Map();
  for (const right of cards) {
    const key = conditionKey(right.condition);
    if (!groups.has(key)) groups.set(key, []);
    const peers = groups.get(key);
    for (const left of peers) {
      if (left.id === right.id) continue;
      const kind = cardRelation(left, right);
      if (!kind) continue;
      result.get(left.id)[kind].push(right.id);
      result.get(right.id)[kind].push(left.id);
    }
    peers.push(right);
  }
  return result;
}

function replayEvidence(card, groups, context, at, votes) {
  const prior = votes.get(card.id);
  const reusable = prior?.card === card && [...goals, 'weekGroup', 'openingPeriod'].every(key => context[key] === prior.context[key]);
  const current = new Map(), rooms = [];
  for (const [id, rows] of groups) {
    if (!id || id === context.roomId || id === card.sourceRoomId) continue;
    const previous = reusable && prior.rooms.get(id);
    const same = previous && previous.rows.length === rows.length && rows.every((row, i) => row === previous.rows[i]);
    const entry = same ? previous : {rows, room: cardEvidence({card, visible: rows, at, context})[0]};
    current.set(id, entry);
    if (entry.room) rooms.push(entry.room);
  }
  votes.set(card.id, {card, context, rooms: current});
  return rooms;
}

function scoreVisible({card, visible, context, at, utilities, cutoff, groups, replayVotes}) {
  const rooms = groups ? replayEvidence(card, groups, context, at, replayVotes) : cardEvidence({card, visible, at, context});
  const result = scoreCardRooms({card, rooms, context, at, utilities, cutoff});
  if (!context || card?.mode !== 'auto' || result.status === 'archived' || !matchesContext(card, context) ||
      goals.every(field => card.condition[field] === context[field])) return result;
  // 相近目标可重算本场适用性，但不能通过缩小证据范围恢复已停用的版本。
  const original = {...card.condition, roomId: context.roomId, startedAt: context.startedAt};
  const prior = cardEvidence({card, visible, at, context: original});
  const version = scoreCardRooms({card, rooms: prior, at, utilities, cutoff});
  if (['paused', 'archived'].includes(version.status) || result.eligible && !version.eligible) {
    return {...result, eligible: false, status: version.status, reason: '按经验原目标复核，' + version.reason};
  }
  return result;
}

export function rankCards({cards, samples, context, at, utilities = [], limit = 4, shadow = false,
  operatorOnly = false, replayVotes}) {
  if (!key(context?.roomId) || !timestamp(context.startedAt) || !count(limit) || !limit) return [];
  const versions = new Map();
  for (const card of cards) {
    if (!key(card?.id) || !count(card.version) || !timestamp(card.updatedAt) || card.updatedAt > at) continue;
    const current = versions.get(card.id);
    if (!current || current.version < card.version) versions.set(card.id, card);
    else if (card.version === current.version && !isDeepStrictEqual(card, current)) {
      versions.set(card.id, {version: card.version});
    }
  }
  const cutoff = Math.min(at, context.startedAt - 1);
  const visible = latestSamples(samples, cutoff, context.binding);
  const groups = replayVotes && Map.groupBy(visible.values(), row => row.roomId);
  const rows = [];
  for (const card of versions.values()) {
    if (card.mode !== 'auto' || !validVersion(card, at) || card.sourceRoomId === context.roomId || card.updatedAt >= context.startedAt ||
        !matchCondition(card.condition, context)) continue;
    const result = scoreVisible({card, visible, context, at, utilities, cutoff, groups, replayVotes});
    if (result.eligible || shadow === true && ['candidate', 'validating', 'watch'].includes(result.status)) {
      rows.push({...card, ...result});
    }
  }
  const supported = new Set(rows.filter(row => row.eligible).map(row => row.stance));
  if (supported.size > 1 && !shadow) return [];
  rows.sort((a, b) => Number(b.eligible) - Number(a.eligible) || (b.score ?? -1) - (a.score ?? -1) ||
    b.independent - a.independent || b.updatedAt - a.updatedAt || byId(a, b));
  const selected = [];
  for (const row of rows) {
    if (operatorOnly && !row.operator) continue;
    if (selected.some(other => row.stance === other.stance &&
      goals.every(field => row.condition[field] === other.condition[field]))) continue;
    selected.push(supported.size > 1 ? {...row, eligible: false, reason: '相同适用条件下存在已验证的相反预测。'} : row);
    if (selected.length === Math.min(limit, 5)) break;
  }
  return selected;
}
