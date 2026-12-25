const names = {enable: '开启', pause: '暂停', bid: '出价', adjust: '调幅', budget: '预算'};
const metric = n => Number.isSafeInteger(n) && n >= 0;
const value = n => metric(n) ? n : null;

export const observationMs = (action, growth) => action === 'budget' && !growth ? 300_000 : 600_000;

export function observationIndex(view, room, since) {
  const byObject = new Map(), blocked = new Set();
  let roomBlocked = false;
  const key = (accountId, edition, id) => accountId + '/' + edition + '/' + id;
  for (const account of view.accounts) {
    if (!account?.managedObservations?.length) continue;
    const accountId = account.accountId;
    for (const row of account.managedObservations) {
      const sameRoom = row.roomId === room.roomId && row.startedAt === room.startedAt;
      if (row.pending || row.sentAt > since) {
        blocked.add(accountId);
        roomBlocked ||= sameRoom;
      }
      if (!sameRoom) continue;
      const index = key(accountId, row.edition, row.id);
      if (!byObject.has(index)) byObject.set(index, []);
      byObject.get(index).push(row);
    }
  }
  return {blocked: accountId => roomBlocked || blocked.has(accountId),
    history: (accountId, edition, id) => byObject.get(key(accountId, edition, id)) ?? []};
}

function moneyRisk(room, goal, ad) {
  if (ad?.budgetReached === true || metric(ad?.budgetFen) && ad.budgetFen > 0 &&
      metric(ad.spendFen) && ad.spendFen >= ad.budgetFen) return true;
  const {targetCostFen, targetOrders} = goal ?? {};
  if (![targetCostFen, targetOrders, targetCostFen * targetOrders].every(n => metric(n) && n > 0)) return false;
  const {spendFen, orderCount: count} = room.costBasis ?? {};
  const total = room.sessionSpendFen;
  return metric(total) && total >= Math.min(targetCostFen * targetOrders, goal.growth?.maxRoomSpendFen ?? Infinity) ||
    metric(spendFen) && metric(count) &&
    count > 0 && BigInt(spendFen) > BigInt(count) * BigInt(targetCostFen);
}

function currentSample(row, account, room, grant, asOf, at, intervalMs) {
  const {action, after, observedAt, sentAt, until, edition, id, projectId} = row;
  if (row.missing !== false || row.interference !== false || row.pending !== false || !after ||
      !Object.hasOwn(names, action) || ![sentAt, observedAt, until].every(metric) ||
      sentAt < room.startedAt || observedAt < sentAt || observedAt > asOf || at >= until ||
      ![observationMs(action, false), observationMs(action, true)].includes(until - observedAt)) return false;
  if (![after.firstAt, after.through, after.reportedAt, after.adAt, after.settingsAt].every(stamp =>
    metric(stamp) && stamp > observedAt && stamp <= asOf && at - stamp < intervalMs)) return false;
  const ads = account.detail?.[edition === 'task' ? 'tasks' : edition];
  const ad = Array.isArray(ads) && ads.find(item => item.id === id && item.projectId === projectId);
  return !!ad && after.adSpendFen === ad.spendFen && after.settingsAt === account.detailAt &&
    after.adAt === (account.metricsAt ?? account.detailAt) && !moneyRisk(room, grant, ad);
}

export function reviewObservation({view, room}, grant, at, intervalMs) {
  const ids = new Set(grant.accountIds ?? [grant.accountId]);
  let until = Infinity, verified = true;
  for (const account of view.accounts) {
    if (!ids.has(account.accountId)) continue;
    for (const row of account.managedObservations ?? []) {
      if (row.pending) return {pending: true, verified: false};
      if (row.covered || row.roomId !== room.roomId || row.startedAt !== room.startedAt ||
          grant.targets && !grant.targets.some(target => target.id === row.id && target.edition === row.edition)) continue;
      verified &&= currentSample(row, account, room, grant, view.asOf, at, intervalMs);
      until = Math.min(until, row.until);
    }
  }
  return {verified: verified && Number.isFinite(until), until: Number.isFinite(until) ? until : null};
}

export function observationLimits(rows, room, goal, ad, direct, blocked) {
  if (blocked || rows.some(row => row.pending)) return {increase: false, enable: false, reduce: false};
  const active = rows.filter(row => !row.covered);
  if (!active.length) return {increase: true, enable: true, reduce: true};
  // 仅两次均为逐对象双向启停授权时沿用其原有规则，整场委托不能借切换授权重开。
  const enable = direct?.enable === true && direct.pause === true &&
    active.every(row => row.action === 'pause' && row.directSwitch === true);
  const limit = direct?.bidLimit ?? direct?.rateLimit ?? direct?.budgetLimit;
  const authorizedReduction = direct?.pause === true || limit?.to < limit?.from;
  const reduce = authorizedReduction || active.every(row => row.to < row.from) || moneyRisk(room, goal, ad);
  return {increase: false, enable, reduce};
}

function reading(sample, times) {
  if (!sample) return null;
  return {...(times && {广告采样毫秒: value(sample.adAt), 设置采样毫秒: value(sample.settingsAt),
    最早采样毫秒: value(sample.firstAt), 核算截止毫秒: value(sample.through)}), 广告消耗分: value(sample.adSpendFen),
    展示数: value(sample.shows), 点击数: value(sample.clicks),
    广告归因付费数: value(sample.paid), 本场核算实单数: value(sample.count),
    本场核算消耗分: value(sample.spendFen)};
}

function evidence(row) {
  return {操作: names[row.action], 原值: row.from, 目标值: row.to, 回读核实毫秒: row.observedAt,
    观察截止毫秒: row.until, 已覆盖: row.covered, 未决: row.pending, 同期干扰: row.interference,
    原请求归因已核实: row.attribution === 'official',
    缺数: row.missing, 回读用时毫秒: value(row.readDelayMs), 数据滞后毫秒: value(row.delayMs),
    覆盖延迟毫秒: value(row.coverageDelayMs), 操作前: reading(row.before, true),
    操作后: reading(row.after, true), 增量: reading(row.delta, false)};
}

export function observationInput(rows) {
  if (!rows.length) return {};
  const active = rows.filter(row => !row.covered);
  return {调控观察: (active.length ? active : rows.slice(0, 1)).map(evidence)};
}

export function observeGrant(objects, {view, room, grant, rows, since}) {
  if (!objects.length) return false;
  const observations = observationIndex(view, room, since);
  const blocked = observations.blocked(grant.accountId);
  let waiting = false;
  for (const [index, object] of objects.entries()) {
    const target = grant.targets[index];
    const history = observations.history(grant.accountId, target.edition, target.id);
    if (!blocked && !history.length) continue;
    const direct = grant.roomLeaseId || grant.accountIds ? null : target;
    const {enable, increase, reduce} = observationLimits(history, room, grant, rows[index], direct, blocked);
    Object.assign(object, observationInput(history));
    if ('允许开启' in object) {
      object.允许开启 &&= enable;
      object.允许暂停 &&= reduce;
    } else {
      const key = '允许单次调幅' in object ? '允许单次调幅' : '允许单次调整金额';
      const raising = key === '允许单次调幅' ? object.调幅方向 === '上调' : object.目标值分 > object.原值分;
      object[key] &&= raising ? increase : reduce;
    }
    waiting ||= !increase;
  }
  return waiting && !objects.some(row => row.允许开启 || row.允许暂停 || row.允许单次调幅 || row.允许单次调整金额);
}

export const observationRule = '调控观察按回读核实时间起算，预算5分钟，本场放量授权下的上调及其他操作10分钟。未覆盖、缺数或有同期干扰时不能判定效果。'
  + '原值与目标值中，预算和出价单位为分，调幅单位为百分比。仅允许减量时不可开启或上调。'
  + '只按列出的允许操作判断，观察期内仅在明确资金风险或原授权允许减量时优先减量。整场变化不能归因于单个广告。';
