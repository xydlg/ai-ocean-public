// Optional data supplied by the center workspace.
//
// view.managedSpend = {from, asOf, basis, complete, accounts}
//   from/asOf are the common cumulative interval [from, asOf). Each account
//   is {company, accountId, spendFen}. Include all historical session accounts
//   in view.managedSpendAccounts (defaults to view.accounts). Attest complete
//   only once both editions, all binding periods, and all day boundaries are
//   covered. basis identifies the stable spend source and cutoff semantics.
//   ledger.managedSpend({id, sessionId, asOf: businessOrders.asOf}) reads the
//   ledger observation without exceeding Orgbravo's latest receipt cutoff.
//   For a closed show its last proved prefix can end before the stop time.
//   Local receipt is not a platform watermark. Its coverage {from, to} is
//   the earliest and latest closing read across the covered account editions.
//   When these differ and a flat counter cannot prove a common cutoff, query
//   Orgbravo cumulative windows at both ends to show an order range.
//
// view.managedOrderWindows = [{from, to, asOf, count, status, partial}]
//   Reuse the Orgbravo scan via orders.state(name, {...session, startedAt: from,
//   endedAt: to}). Stamp the requested from/to. Its asOf is the scan's
//   received-time cutoff, independent of the requested business-time cutoff.
//   For follow-up, re-read [from, decision.evidence.asOf) alongside the current
//   cumulative window, under the same scan. The older cutoff corrects late
//   baseline orders without altering the inputs frozen in the decision.
//   view.managedOrderBasis optionally versions the source's order definition.
//   view.managedOrderMaturityMs optionally sets a measured minimum receipt
//   lag. Omit when unavailable. This is a review threshold, not a finality claim.
//   The paired asOf/orders describe the cost and goal evidence. If a separate
//   order cutoff is available, latestOrderProgress describes its order goal.

import {createHash} from 'node:crypto';
import {evidenceLifetimeMs} from '../dashboard/analysis-evidence.mjs';

const dayMs = 86_400_000;
const editions = ['standard', 'marketing'];
const ledgerBasis = 'oceanengine-api-ledger-observation-v1';
const orderBasis = 'orgbravo-two-products-paid-business-time-v1';
const apiSource = 'oceanengine-api';
const safe = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => safe(value) && value > 0;
const text = value => typeof value === 'string' && value.length > 0;
const time = value => safe(value) && value <= 8_640_000_000_000_000;
const accountKey = account => JSON.stringify([account?.company, account?.accountId]);
const validAccount = account => text(account?.company) && text(account?.accountId);
const sessionScope = 'anchor_live_session';
const sum = values => values.reduce((total, value) => total + value, 0);
const roundedCost = (spend, orders) => orders > 0 ? Number((2n * BigInt(spend) + BigInt(orders)) / (2n * BigInt(orders))) : null;

// Build an accounting observation from the lightweight historical session stats.
// A prior Beijing day needs both editions to cover its own day end. Use its
// closing day total instead of differencing cumulative counters across midnight.
export function managedLedgerSpend(session, at, flatThrough) {
  const from = session.startedAt;
  const right = Math.min(at, session.endedAt ?? at);
  const closing = [];
  const statDay = instant => Math.floor((instant + 28_800_000) / dayMs) * dayMs - 28_800_000;
  const midnightCutoff = right > from && right === statDay(right);
  const endDay = right === session.endedAt || midnightCutoff ? Math.max(from, right - 1) : right;
  const lastDay = statDay(endDay);
  const accountRows = session.accounts;
  const accounts = new Map();
  let covered = time(from) && from < right && accountRows.length > 0 && session.metrics.sessionPartial === false;
  for (const account of accountRows) {
    const key = accountKey(account);
    const values = account.editions;
    // Binding changes that produce repeated account/day streams cannot be
    // certified by an observation using the current cohort.
    if (accounts.has(key) || !validAccount(account) ||
        values.length !== editions.length * (1 + (lastDay - statDay(from)) / dayMs)) covered = false;
    const seen = new Set();
    for (const row of values) {
      const day = Date.parse(`${row.statDate}T00:00:00+08:00`);
      const group = JSON.stringify([day, row.edition]);
      if (!editions.includes(row.edition) || seen.has(group) || !time(day) || day < statDay(from) || day > lastDay ||
          !safe(row.spendFen) || row.spendSource !== apiSource || row.issues.length ||
          row.measuredFrom !== Math.max(from, day) || !time(row.measuredTo) || row.measuredTo <= row.measuredFrom ||
          row.measuredTo > Math.min(right, day + dayMs - 1) ||
          (day !== lastDay && row.measuredTo !== day + dayMs - 1)) covered = false;
      seen.add(group);
      if (day === lastDay) closing.push({account, edition: row.edition, at: row.measuredTo});
    }
    const prior = accounts.get(key);
    const total = (prior?.spendFen ?? 0) + sum(values.map(row => row.spendFen ?? 0));
    const spendFen = values.length && values.every(row => safe(row.spendFen)) && safe(total) ? total : null;
    accounts.set(key, {company: account.company, accountId: account.accountId, spendFen: prior?.spendFen === null ? null : spendFen});
  }
  const common = closing.length && closing.every(point => time(point.at)) ? Math.min(...closing.map(point => point.at)) : null;
  const last = common === null ? null : Math.max(...closing.map(point => point.at));
  // The common clock can move back through a recorded zero-spend interval.
  // Never move the total at the end of a positive step to the middle of it.
  const aligned = covered && common !== null && closing.every(point => point.at === common ||
    flatThrough?.(point.account, point.edition, common, point.at) === true);
  const asOf = midnightCutoff && common === right - 1 ? right : common;
  return {from, asOf: aligned ? asOf : null, complete: aligned, basis: ledgerBasis, accounts: [...accounts.values()],
    coverage: covered && common !== null && last - common <= evidenceLifetimeMs ? {from: common, to: last} : null};
}

function orderWindows(view, from, limit, at) {
  const current = view.businessOrders;
  const currentTo = time(current?.asOf) ? Math.min(current.asOf, limit) : null;
  const defaultFrom = (view.activeSession ?? view.session)?.orderFrom ?? from;
  const input = Array.isArray(view.managedOrderWindows) ? view.managedOrderWindows : [];
  const windows = new Map();
  // Only the annotated windows can overrule the ambient count. For example,
  // the ambient scan may count from a confirmed earlier orderFrom.
  const rows = currentTo === null ? input : [{...current, from: defaultFrom, to: currentTo}, ...input];
  for (const row of rows) {
    if (row?.from !== from || !time(row.to) || row.to <= from || row.to > limit ||
        !time(row.asOf) || row.asOf < row.to || row.asOf > at) continue;
    const previous = windows.get(row.to);
    if (previous && previous.asOf > row.asOf) continue;
    const count = row.status === 'ready' && row.partial === false && safe(row.count) ? row.count : null;
    const sameScan = previous?.asOf === row.asOf;
    if (sameScan && (previous.conflict || count === null && previous.count !== null)) continue;
    const conflict = sameScan && previous.count !== null && count !== null && previous.count !== count;
    windows.set(row.to, {asOf: row.asOf, count: conflict ? null : count, conflict});
  }
  return windows;
}

function progress(policy, spend, orders) {
  const targetCostFen = positive(policy?.targetCostFen) ? policy.targetCostFen : null;
  const targetOrderCount = positive(policy?.targetOrderCount) ? policy.targetOrderCount : null;
  const costPerOrderFen = spend !== null && orders !== null ? roundedCost(spend, orders) : null;
  const costStatus = targetCostFen === null || costPerOrderFen === null ? 'unknown'
    : BigInt(spend) <= BigInt(orders) * BigInt(targetCostFen) ? 'met' : 'above';
  const orderStatus = targetOrderCount === null || orders === null ? 'unknown'
    : orders < targetOrderCount ? 'below' : orders === targetOrderCount ? 'met' : 'above';
  return {targetCostFen, targetOrderCount, costPerOrderFen, costStatus, orderStatus,
    remainingOrders: orderStatus === 'unknown' ? null : Math.max(0, targetOrderCount - orders)};
}

function accountTotals(spend, expected, policy) {
  const accounts = spend?.accounts;
  if (!Array.isArray(accounts) || !accounts.length || !Array.isArray(expected) ||
      expected.some(account => !validAccount(account))) return null;
  const keys = expected.map(accountKey).sort();
  const supplied = new Map(accounts.map(account => [accountKey(account), account]));
  if (new Set(keys).size !== keys.length || supplied.size !== keys.length || supplied.size !== accounts.length ||
      keys.some(key => !safe(supplied.get(key)?.spendFen))) return null;
  const spendFen = sum(accounts.map(account => account.spendFen));
  if (!safe(spendFen)) return null;
  const selected = supplied.get(accountKey(policy));
  const controlledSpendFen = selected?.spendFen ?? null;
  return {keys, spendFen, controlledSpendFen, otherSpendFen: selected ? spendFen - controlledSpendFen : null};
}

export function managedEvidence(view, at) {
  const session = view?.activeSession ?? view?.session;
  const spend = view?.managedSpend;
  const policy = view?.managedPolicy;
  const anchorId = text(view?.id) ? view.id : null;
  const sessionId = text(session?.id) ? session.id : null;
  const from = time(session?.startedAt) ? session.startedAt : null;
  const limit = Math.min(at, session?.endedAt ?? at);
  const validSession = sessionId !== null && from !== null && time(at) && time(limit) && from < limit;
  const commonStart = validSession && (session.orderFrom ?? from) === from;
  const accounts = accountTotals(spend, view?.managedSpendAccounts ?? view?.accounts, policy);
  const spendBasis = text(spend?.basis) ? spend.basis : null;
  const orderDefinition = text(view?.managedOrderBasis) ? view.managedOrderBasis : orderBasis;
  const alignedSpend = commonStart && accounts && spendBasis && spend.from === from && spend.complete === true &&
    time(spend.asOf) && spend.asOf > from && spend.asOf <= limit;
  const asOf = alignedSpend ? spend.asOf : null;
  const query = commonStart ? orderWindows(view, from, limit, at) : new Map();
  const alignedOrders = query.get(asOf);
  const minLag = positive(view?.managedOrderMaturityMs) ? view.managedOrderMaturityMs : null;
  const ready = alignedOrders?.count != null;
  const mature = ready && (minLag === null || alignedOrders.asOf - asOf >= minLag);
  const complete = Boolean(alignedSpend && mature);
  const scopeKey = accounts && spendBasis && sessionId
    ? createHash('sha256').update(JSON.stringify([anchorId, sessionId, from,
      session.orderFrom ?? from, session.orderAnchorName ?? view.name ?? null,
      accounts.keys, accountKey(policy), spendBasis, orderDefinition])).digest('hex') : null;
  const bounds = spend?.coverage;
  let coverage = null;
  if (commonStart && !alignedSpend && scopeKey && spend.from === from &&
      time(bounds?.from) && time(bounds.to) && from < bounds.from && bounds.from < bounds.to && bounds.to <= limit &&
      bounds.to - bounds.from <= evidenceLifetimeMs) {
    const low = query.get(bounds.from), high = query.get(bounds.to);
    const sameScan = low?.count != null && high?.count != null && low.asOf === high.asOf && low.count <= high.count;
    coverage = {from: bounds.from, to: bounds.to, ordersFrom: sameScan ? low.count : null, ordersTo: sameScan ? high.count : null,
      orderScanAsOf: sameScan ? high.asOf : null};
  }
  const rawSpend = view?.metrics?.sessionSpendFen;
  const rawOrders = view?.businessOrders;
  const rawOrdersReady = validSession && rawOrders?.status === 'ready' && rawOrders?.partial === false && safe(rawOrders.count) &&
    time(rawOrders.asOf) && rawOrders.asOf >= from && rawOrders.asOf <= at;
  const windows = [...query].sort(([left], [right]) => left - right).map(([to, {asOf, count}]) => ({to, asOf, count}));
  const latestWindow = windows.findLast(window => window.count !== null);
  const latestOrders = rawOrdersReady ? {count: rawOrders.count, to: Math.min(limit, rawOrders.asOf)} : latestWindow;
  const orders = ready ? alignedOrders.count : latestOrders?.count ?? null;
  const latestProgress = latestOrders && (!ready || latestOrders.to > asOf) ? progress(policy, null, latestOrders.count) : null;
  const maturity = !ready ? 'unknown' : minLag === null ? 'provisional' : mature ? 'lag_elapsed' : 'pending';
  const finding = !validSession ? '主播场次区间待核'
    : !commonStart ? '主播整场消耗与企业乙订单起点不同，整场成本待核'
    : coverage ? '主播整场消耗取自不同时间的日报回读，' +
      (coverage.orderScanAsOf === null ? '采集区间两端的企业乙订单待核' : '企业乙实单仅可按采集区间列出范围') + '，整场成本待核'
    : !alignedSpend ? session.firstDaySpendConfirmed ? '首场日报补计已登记，开播后可比消耗的范围待核'
      : '主播整场消耗的起止、双版覆盖或共同截止待核'
    : !ready ? '企业乙订单待回传，或主播整场业务区间的查询口径待核'
    : !mature ? '主播整场订单尚在回传观察期'
    : spendBasis === ledgerBasis ? '主播整场订单配对至账本共同观测截止，平台业务截止未提供；订单仍可能回补'
    : '主播整场消耗与企业乙订单使用相同业务区间，订单仍可能回补';
  const coveredThrough = asOf ?? coverage?.to;
  const endedPrefix = time(coveredThrough) && time(session.endedAt) && coveredThrough < session.endedAt;
  const note = endedPrefix ? finding + '；已收场，证据覆盖至所列截止' : finding;
  return {scope: sessionScope, anchorId, sessionId, from, asOf, scopeKey, spendBasis, orderBasis: orderDefinition,
    spendFen: accounts?.spendFen ?? (safe(rawSpend) ? rawSpend : null), orders, complete, note, coverage,
    controlledSpendFen: accounts?.controlledSpendFen ?? null, otherSpendFen: accounts?.otherSpendFen ?? null,
    ...(!ready && latestOrders && {orderAsOf: latestOrders.to}),
    ...(latestProgress && {latestOrderProgress: {asOf: latestOrders.to, orders: latestOrders.count,
      orderStatus: latestProgress.orderStatus, remainingOrders: latestProgress.remainingOrders}}),
    orderScanAsOf: alignedOrders?.asOf ?? null, orderMaturity: maturity,
    orderWindows: windows,
    ...progress(policy, complete ? accounts.spendFen : null, orders)};
}

export function compareManagedEvidence(before, after) {
  const result = (status, note, fields = {}) => ({status, deltaSpendFen: null, deltaOrders: null, note, ...fields});
  if (!before?.scopeKey || !after?.scopeKey) return result('pending', '主播整场消耗、订单或共同截止待核');
  if (before.scopeKey !== after.scopeKey) return result('incomparable', '主播场次、广告户覆盖或经营数据口径已变化');

  const beforeEnd = before.asOf ?? before.coverage?.to;
  const afterEnd = after.asOf ?? after.coverage?.to;
  if (time(beforeEnd) && time(afterEnd) && afterEnd < beforeEnd) {
    return result('incomparable', '主播场次观测截止早于原观测');
  }
  if (time(before.asOf) && before.asOf === after.asOf) {
    const revision = before.complete && after.complete && safe(before.orders) && safe(after.orders) &&
      after.orderScanAsOf > before.orderScanAsOf;
    return result('pending', revision ? '原截止的主播整场订单已有新扫描，等待业务窗口推进'
      : '主播整场业务截止尚未推进', revision ? {revisedBaselineOrders: after.orders, baselineOrderRevision: after.orders - before.orders} : {});
  }

  if (!before.complete || !after.complete) {
    const left = before.asOf ?? before.coverage?.from;
    const right = after.asOf ?? after.coverage?.from;
    if ((!before.coverage && !after.coverage) || !time(left) || !time(beforeEnd) || !time(right) || !time(afterEnd) ||
        right <= beforeEnd || !safe(before.spendFen) || !safe(after.spendFen) || after.spendFen < before.spendFen) {
      return result('pending', '主播整场可比消耗或成熟实单待核');
    }
    const reads = new Map((after.orderWindows ?? []).map(row => [row.to, row]));
    const windows = [left, beforeEnd, right, afterEnd].map(cutoff => reads.get(cutoff));
    const scan = windows[0]?.asOf;
    const orderRange = windows.every((row, i) => safe(row?.count) && row.asOf === scan &&
      (i === 0 || row.count >= windows[i - 1].count))
      ? [windows[2].count - windows[1].count, windows[3].count - windows[0].count] : null;
    return result('incomparable', '两次主播整场累计读数的采集区间不同，以下为同期参考范围，归因待核', {
      approximate: {before: {from: left, to: beforeEnd}, after: {from: right, to: afterEnd},
        readbackSpendChangeFen: after.spendFen - before.spendFen, orderRange},
    });
  }

  if (!time(before.asOf) || !time(after.asOf) || !safe(before.spendFen) || !safe(after.spendFen) ||
      !safe(before.orders) || !safe(after.orders) || !time(before.orderScanAsOf) || !time(after.orderScanAsOf) ||
      before.orderScanAsOf < before.asOf || after.orderScanAsOf < after.asOf ||
      after.orderScanAsOf < before.orderScanAsOf || after.spendFen < before.spendFen ||
      (before.controlledSpendFen !== null && after.controlledSpendFen < before.controlledSpendFen) ||
      (before.otherSpendFen !== null && after.otherSpendFen < before.otherSpendFen)) {
    return result('incomparable', '主播整场消耗口径或累计读数已修订，窗口差值待核');
  }
  const baseline = before.orderScanAsOf === after.orderScanAsOf ? before.orders
    : after.orderWindows?.find(window => window.to === before.asOf && window.asOf === after.orderScanAsOf)?.count;
  if (!safe(baseline)) return result('pending', '等待用同一次企业乙扫描重算主播整场原截止订单');
  if (baseline > after.orders) return result('incomparable', '同次扫描的企业乙订单累计发生冲突');
  const baselineOrderRevision = baseline - before.orders;
  const deltaSpendFen = after.spendFen - before.spendFen, deltaOrders = after.orders - baseline;
  const note = [after.spendBasis === ledgerBasis ? '以账本共同观测截止核算主播整场窗口增量'
    : '以相同业务区间核算主播整场窗口增量', '实单仅归属主播场次，动作贡献待核',
    baselineOrderRevision !== 0 && '原截止前的企业乙订单已按同次扫描修订'].filter(Boolean).join('；');
  return result('observed', note, {deltaSpendFen, deltaOrders, deltaCostFen: roundedCost(deltaSpendFen, deltaOrders),
    baselineOrderRevision, revisedBaselineOrders: baseline,
    deltaControlledSpendFen: before.controlledSpendFen != null && after.controlledSpendFen != null
      ? after.controlledSpendFen - before.controlledSpendFen : null,
    deltaOtherSpendFen: before.otherSpendFen != null && after.otherSpendFen != null
      ? after.otherSpendFen - before.otherSpendFen : null});
}
