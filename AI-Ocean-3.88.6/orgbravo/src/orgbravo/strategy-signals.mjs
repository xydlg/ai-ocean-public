import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {comparableCostBasis} from './cost-basis.mjs';
import {validGoal} from './learning-policy.mjs';
import {observationMs} from './managed-observation.mjs';

const minute = 60_000;
const metric = n => Number.isSafeInteger(n) && n >= 0;
const positive = n => metric(n) && n > 0;
const time = n => positive(n) && n <= 8.64e15;
const fresh = (at, start, now) => time(at) && at >= start && at <= now && now - at < 2 * minute;
const objectKey = row => [row.accountId, row.edition, row.id].join('/');
const stage = elapsed => elapsed < 30 * minute ? 'opening' : elapsed < 120 * minute ? 'steady' : 'late';
const cost = (spendFen, count) => spendFen && count ? Number((BigInt(spendFen) + BigInt(count) / 2n) / BigInt(count)) : null;
const within = (row, target) => BigInt(row.spendFen) <= BigInt(row.count) * BigInt(target);
const progress = (value, target) => Number(BigInt(value) * 10_000n / BigInt(target));

function reading(view, room, now) {
  if (view.company !== 'orgbravo' || view.demo || view.health?.ordersEnabled !== true || room.overlap || room.corrected ||
      room.ordersPartial || room.spendCoverage !== 'confirmed' || !fresh(room.ordersAt, room.startedAt, now) ||
      room.ordersAt > view.asOf) return null;
  const basis = comparableCostBasis(room, now);
  return basis && {firstAt: basis.firstAt, through: basis.through, spendFen: basis.spendFen, count: basis.orderCount,
    latestCount: room.orderCount, latestSpendFen: room.sessionSpendFen};
}

function completeView({view, room, objects}, grant, now) {
  const {health, asOf, controlAccountIds: controls} = view;
  if (health?.directoryReady !== true || health.throttled || health.collectorError || health.detailTruncated ||
      !time(health.directoryAt) || health.directoryAt > asOf || now - health.directoryAt >= 5 * minute ||
      !Array.isArray(controls) || !Array.isArray(view.accounts) || !Array.isArray(grant.accountIds) ||
      !Array.isArray(objects) || !objects.length || room.roomId !== grant.roomId) return false;
  const accounts = new Map(view.accounts.map(a => [a?.accountId, a]));
  const ids = new Set(grant.accountIds), permitted = new Set(controls);
  if (accounts.size !== view.accounts.length || ids.size !== grant.accountIds.length || ids.size !== room.accountIds.length ||
      !room.accountIds.every(id => ids.has(id) && permitted.has(id))) return false;
  const day = beijingDay(now);
  const timely = at => fresh(at, room.startedAt, now) && at <= asOf && beijingDay(at) === day;
  for (const id of ids) {
    const a = accounts.get(id);
    if (a?.stale !== false || a.budgetCoverage !== 'confirmed' || !metric(a.costFen) || !timely(a.costAt) || !timely(a.detailAt) ||
        a.metricsAt !== undefined && (!timely(a.metricsAt) || a.metricsAt < a.detailAt) ||
        a.detailPartial || a.detailOmitted || a.detail?.partial !== false || a.detail.truncated ||
        a.managedObservations !== undefined && !Array.isArray(a.managedObservations) ||
        !['standard', 'marketing', 'tasks', 'materials'].every(key => Array.isArray(a.detail[key]))) return false;
  }
  return objects.every((o, i) => o?.index === i + 1 && ids.has(o.accountId) && o.id && o.projectId &&
    ['standard', 'marketing', 'task'].includes(o.edition) && typeof o.enabled === 'boolean' && (!o.enabled || metric(o.spendFen)) &&
    (o.edition === 'standard' || typeof o.parentEnabled === 'boolean')) &&
    new Set(objects.map(objectKey)).size === objects.length;
}

function recent(windows, basis, room, objects, now) {
  if (!Array.isArray(windows) || windows.length !== 2) return null;
  const [a, b] = windows;
  const maps = [];
  for (const w of windows) {
    if (!time(w?.from) || !time(w.through) || w.from < room.startedAt || w.through - w.from < 5 * minute ||
        w.through - w.from > 6 * minute || !fresh(w.firstAt, w.from, w.through) || w.interference || w.missing ||
        !metric(w.spendFen) || !metric(w.count) || !Array.isArray(w.objects) || w.objects.length !== objects.length ||
        !w.objects.every(row => metric(row?.spendFen) && metric(row.elapsed) &&
          row.elapsed >= 4 * minute && row.elapsed <= 7 * minute)) return null;
    maps.push(new Map(w.objects.map(row => [objectKey(row), row])));
  }
  const spendFen = a.spendFen + b.spendFen, count = a.count + b.count;
  if (a.through !== b.from || b.through !== basis.through || b.firstAt !== basis.firstAt ||
      !fresh(b.firstAt, room.startedAt, now) || beijingDay(a.from) !== beijingDay(now) ||
      spendFen > basis.spendFen || count > basis.count) return null;
  const [before, after] = maps;
  for (const object of objects) {
    const key = objectKey(object);
    if (!before.has(key) || !after.has(key) || before.get(key).spendFen + after.get(key).spendFen > object.spendFen) return null;
  }
  const delta = BigInt(b.spendFen) * BigInt(a.count) - BigInt(a.spendFen) * BigInt(b.count);
  const trend = !a.count || !b.count || !a.spendFen || !b.spendFen ? 'unknown' : delta > 0n ? 'up' : delta < 0n ? 'down' : 'flat';
  return {a, b, spendFen, count, trend, before, after};
}

function minutesLeft(o, pair) {
  if (!pair || o.budgetMode !== 'BUDGET_MODE_DAY' || !positive(o.budgetFen) || o.spendFen >= o.budgetFen) return null;
  const key = objectKey(o);
  const a = pair.before.get(key), b = pair.after.get(key);
  if (!a?.spendFen || !b?.spendFen) return null;
  const duration = BigInt(a.elapsed + b.elapsed);
  const denominator = BigInt(a.spendFen + b.spendFen) * BigInt(minute);
  const minutes = Number((BigInt(o.budgetFen - o.spendFen) * duration + denominator - 1n) / denominator);
  return positive(minutes) ? minutes : null;
}

function slowing(o, pair) {
  const a = pair.before.get(objectKey(o)), b = pair.after.get(objectKey(o));
  return ['spendFen', 'shows'].every(key => positive(a[key]) && positive(b[key]) &&
    BigInt(b[key]) * BigInt(a.elapsed) < BigInt(a[key]) * BigInt(b.elapsed));
}

export function validGrowthObservation(row, now) {
  if (!time(now) || row?.attribution !== 'official' || row.pending !== false || row.covered !== true ||
      row.missing !== false || row.interference !== false ||
      !time(row.sentAt) || !time(row.observedAt) || row.observedAt < row.sentAt || row.observedAt - row.sentAt >= 2 * minute ||
      row.until !== row.observedAt + observationMs(row.action, true) || row.until > now) return false;
  const latest = Math.min(now, row.until + 2 * minute);
  return ['firstAt', 'through', 'reportedAt', 'adAt', 'settingsAt'].every(key => {
    const value = row.after?.[key];
    return time(value) && value >= row.until && value <= latest;
  });
}

function operationHistory(view, room) {
  const ids = new Set(room.accountIds);
  const observations = [];
  for (const account of view.accounts) {
    if (!ids.has(account?.accountId)) continue;
    for (const row of account.managedObservations ?? []) {
      if (row?.roomId === room.roomId && row.startedAt === room.startedAt) {
        observations.push({...row, accountId: account.accountId});
      }
    }
  }
  return observations.sort((a, b) => b.sentAt - a.sentAt);
}

function interrupted(observations, history, from) {
  if (history != null && (!Array.isArray(history) || history.some(row =>
    !time(row?.through) || row.through >= from && (row.interference || row.missing)))) return true;
  return observations.some(row => row.pending || !row.covered || row.sentAt >= from || row.observedAt >= from ||
    (row.attribution !== 'official' || row.interference || row.missing) &&
      Math.max(row.until, row.after?.through ?? 0, row.after?.adAt ?? 0) >= from);
}

function previousResult(o, observations, now, target) {
  const last = observations.find(row => objectKey(row) === objectKey(o));
  return validGrowthObservation(last, now) && last.projectId === o.projectId &&
    positive(last.delta?.adSpendFen) && positive(last.delta.spendFen) && positive(last.delta.count) &&
    within(last.delta, target);
}

function bidReview(active, tasks, pair, observations, grant, now) {
  const indexes = {bidIndexes: [], rateIndexes: []};
  const {growth, targetCostFen} = grant;
  const sufficient = (o, mode) => o.budgetMode === mode && positive(o.budgetFen) && positive(o.spendFen) &&
    BigInt(o.spendFen) * 5n < BigInt(o.budgetFen) * 4n;
  const eligible = o => slowing(o, pair) && previousResult(o, observations, now, targetCostFen);
  const [parent] = active;
  if (!['manual', 'continuous'].includes(growth?.mode) || active.length !== 1 ||
      !sufficient(parent, 'BUDGET_MODE_DAY') || pair.trend === 'up') return indexes;
  if (!tasks.length && !parent.activeTask && growth.allowBid === true && eligible(parent)) {
    indexes.bidIndexes.push(parent.index);
  }
  const [task] = tasks;
  if (tasks.length === 1 && parent.edition === 'standard' && parent.activeTask && growth.allowRate === true &&
      task.accountId === parent.accountId && task.projectId === parent.id && sufficient(task, 'BUDGET_MODE_SET') &&
      eligible(task)) indexes.rateIndexes.push(task.index);
  return indexes;
}

function autonomousReview(signals, active, tasks, pair, observations, growth, now) {
  const review = {autonomous: true, nearBudgetIndexes: [], bidIndexes: [], rateIndexes: [], opportunities: []};
  if (!pair || !active.length || active.length > 8 || tasks.length || !['continuous', 'shadow'].includes(growth.mode) ||
      growth.allowRate !== false || growth.allowEnable !== false || !time(growth.plannedEndAt) ||
      growth.expiresAt > growth.plannedEndAt || now >= growth.expiresAt) return review;
  const timely = signals.pace === 'behind' && ['flat', 'down'].includes(pair.trend);
  for (const ad of active) {
    if (ad.budgetMode !== 'BUDGET_MODE_DAY' || !positive(ad.budgetFen) || !positive(ad.spendFen) ||
        ad.activeTask || ad.spendFen >= ad.budgetFen) continue;
    const key = objectKey(ad), a = pair.before.get(key), b = pair.after.get(key);
    if (!positive(a?.spendFen) || !positive(b?.spendFen)) continue;
    // 多广告只用各自的归因增量确认有产出，不把整场实单拆分到广告。
    if (active.length > 1 && (!positive(a.paid) || !positive(b.paid) ||
        BigInt(b.spendFen) * BigInt(a.paid) > BigInt(a.spendFen) * BigInt(b.paid))) continue;
    const minutes = minutesLeft(ad, pair);
    const used = BigInt(ad.spendFen) * 10n, budget = BigInt(ad.budgetFen);
    const urgent = minutes !== null && minutes <= 10 && used >= 9n * budget;
    const early = timely && minutes !== null && minutes <= 15 && used >= 8n * budget;
    const {index} = ad;
    if (urgent || early) {
      if (growth.allowBudget === false) continue;
      review.nearBudgetIndexes.push(index);
    } else {
      if (growth.allowBid !== true || !timely || used >= 8n * budget || !positive(ad.bidFen) || !slowing(ad, pair)) continue;
      const prior = observations.some(row => objectKey(row) === key);
      if (prior && !previousResult(ad, observations, now, signals.targetCostFen)) continue;
      review.bidIndexes.push(index);
    }
    const summary = ({spendFen, shows, paid, elapsed}) => ({spendFen, shows, paid, elapsed});
    review.opportunities.push({index, action: urgent || early ? 'budget' : 'bid', minutes,
      previous: summary(a), current: summary(b)});
  }
  return review;
}

function goalPace(reading, grant, plannedEndAt, startedAt) {
  if (!reading || !validGoal(grant)) return 'unknown';
  if (reading.latestCount >= grant.targetOrders) return 'reached';
  if (!time(plannedEndAt) || plannedEndAt <= startedAt) return 'unknown';
  const elapsed = BigInt(reading.through - startedAt);
  return BigInt(reading.count) * BigInt(plannedEndAt - startedAt) < BigInt(grant.targetOrders) * elapsed ? 'behind' : 'onTrack';
}

function diagnose(s, pair, available, view, room) {
  if (!s.live) return ['data', '在播状态待核实。'];
  if (room.spendCoverage !== 'confirmed') return ['data', '尚未确认关联广告户覆盖本场全部消耗。'];
  if (!s.complete && Array.isArray(view.accounts) && Array.isArray(room.accountIds) &&
      view.accounts.some(account => room.accountIds.includes(account?.accountId) && account.budgetCoverage !== 'confirmed')) {
    return ['data', '尚未确认广告户的全部在投预算，无法核对账户总风险。'];
  }
  if (!s.complete || s.remainingSpendFen === null) return ['data', '核算、明细或关联户授权不完整。'];
  if (!s.remaining || !s.remainingSpendFen) return ['target', '目标已达或本场消耗已到上限。'];
  if (!s.spendFen) return ['traffic', '本场暂无同期消耗。'];
  if (!s.count) return ['conversion', '本场已有消耗，尚无同期转化。'];
  if (!within(s, s.targetCostFen)) return ['cost', '本场同期成本超过目标。'];
  if (!available) return ['data', '放量条件未满足，需核对授权、操作观察或同期干扰。'];
  if (!pair) return ['data', '缺少两段相邻且完整的约 5 分钟读数。'];
  if (!pair.a.spendFen || !pair.b.spendFen) return ['traffic', '近期至少一段未产生消耗。'];
  if (!pair.a.count || !pair.b.count || pair.count < 3) return ['conversion', '近期每段至少需 1 次转化，合计至少 3 次。'];
  if (!within(pair.a, s.targetCostFen) || !within(pair.b, s.targetCostFen) ||
      BigInt(pair.spendFen) * 10n > BigInt(pair.count) * BigInt(s.targetCostFen) * 9n) {
    return ['cost', '近期分段成本超标，或两段合计成本高于目标的 90%。'];
  }
  if (s.nearBudgetIndexes.length) return ['budget', '日预算已用至少 90%，按该广告近期消耗速度预计 10 分钟内用尽。', true];
  if (s.pace === 'behind') return ['pace', '按已知计划时长计算，转化进度低于时间进度。', true];
  return ['none', '近期成本和转化达标，暂无增加投放的依据。', true];
}

export function strategySignals({context, grant, settings, now, windows, history}) {
  const {view, room, objects, canIncrease} = context;
  const live = time(now) && time(room?.startedAt) && room.status === 'LIVING' && room.endedAt === null &&
    fresh(room.observedAt, room.startedAt, now) && fresh(view?.asOf, room.observedAt, now);
  const basis = live && reading(view, room, now);
  const goal = validGoal(grant);
  const complete = !!basis && goal && fresh(basis.firstAt, room.startedAt, now) &&
    basis.spendFen === basis.latestSpendFen && basis.count === basis.latestCount && completeView(context, grant, now);
  const active = complete ? objects.filter(o => o.enabled && (o.edition === 'standard' ||
    o.edition === 'marketing' && o.parentEnabled)) : [];
  const tasks = complete ? objects.filter(o => o.edition === 'task' && o.enabled && o.parentEnabled) : [];
  const autonomous = grant?.growth?.autonomous === true;
  const tracked = (autonomous ? active.length + tasks.length <= 8 : active.length === 1 && tasks.length <= 1)
    ? [...active, ...tasks] : [];
  const pair = complete && recent(windows, basis, room, tracked, now);
  const [ad] = active;
  const budgetMinutes = active.length === 1 && !tasks.length && !ad.activeTask ? minutesLeft(ad, pair) : null;
  const nearBudgetIndexes = budgetMinutes !== null && budgetMinutes <= 10 &&
    BigInt(ad.spendFen) * 10n >= BigInt(ad.budgetFen) * 9n ? [ad.index] : [];
  const target = goal ? grant.targetCostFen * grant.targetOrders : null;
  const growth = grant?.growth ?? settings;
  const ceiling = positive(growth?.maxRoomSpendFen) ? Math.min(target, growth.maxRoomSpendFen) : null;
  const end = growth?.plannedEndAt;
  const observations = pair ? operationHistory(view, room) : [];
  const signals = {live, complete, stage: live ? stage(now - room.startedAt) : 'unknown',
    targetCostFen: goal ? grant.targetCostFen : null, spendFen: basis ? basis.spendFen : null, count: basis ? basis.count : null,
    costFen: basis ? cost(basis.spendFen, basis.count) : null, pace: goalPace(basis, grant, end, room?.startedAt),
    remaining: basis && goal ? Math.max(0, grant.targetOrders - basis.latestCount) : null,
    remainingSpendFen: basis && positive(ceiling) ? Math.max(0, ceiling - basis.latestSpendFen) : null,
    conversionProgressBps: basis && goal ? progress(basis.latestCount, grant.targetOrders) : null,
    spendProgressBps: basis && goal ? progress(basis.latestSpendFen, target) : null,
    activeIndexes: active.map(o => o.index), nearBudgetIndexes, budgetMinutes,
    costTrend: pair?.trend ?? 'unknown', windowReady: !!pair, windowCount: pair?.count ?? null,
    windowSpendFen: pair?.spendFen ?? null, windowCostFen: pair ? cost(pair.spendFen, pair.count) : null};
  const available = canIncrease === true && time(growth?.expiresAt) && growth.expiresAt > now &&
    (end == null || time(end) && end > now) &&
    (!pair || !interrupted(observations, history, pair.a.from));
  const [bottleneck, reason, eligible] = diagnose(signals, pair, available, view, room);
  if (autonomous) {
    const review = autonomousReview(signals, active, tasks, eligible ? pair : null, observations, growth, now);
    const budget = review.nearBudgetIndexes.length > 0, bid = review.bidIndexes.length > 0;
    const explanation = budget && bid ? '不同对象分别接近日预算和出现流量减速，请对照各自增量选择一项。' :
      budget ? '日预算正在接近耗尽，核对各档增量和剩余额度。' :
      bid ? '进度落后，展示与消耗速度同时下降，近期成本未升。核对是否应小幅提价。' :
      eligible ? '缺少可安全上调的对象级证据。' : reason;
    return {...signals, ...review, bottleneck: budget ? 'budget' : bid ? 'traffic' : eligible ? 'none' : bottleneck,
      canIncrease: budget || bid, reason: explanation};
  }
  const review = eligible ? bidReview(active, tasks, pair, observations, grant, now) : {bidIndexes: [], rateIndexes: []};
  if (review.bidIndexes.length || review.rateIndexes.length) {
    return {...signals, ...review, bottleneck: 'traffic', canIncrease: true,
      reason: '同一广告的展示和消耗速度均下降，整场近期成本未升。请人工核对流量变化原因。'};
  }
  return {...signals, ...review, bottleneck, reason, canIncrease: bottleneck === 'budget'};
}
