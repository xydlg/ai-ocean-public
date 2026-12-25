import {isDeepStrictEqual as equal} from 'node:util';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {comparableScope, validatedCostBasis} from './cost-basis.mjs';
import {noOrderLimitReached, noOrderWindow} from './no-order-risk.mjs';
import {adjustmentLimit, operationPlan, roomBinding} from './operations-evidence.mjs';
import {count, positive} from './safety-common.mjs';

const managementAgeMs = 120_000;

export const messages = {
  roomLimit: '本场合计消耗已达到上限。',
  accountLimit: '本户在本场的消耗已达到上限。',
  stopLoss: '本户消耗已达到独立暂停授权的触发金额。',
  noOrder: '未新增实单，连续消耗时长或累计消耗金额已达上限。',
  cost: '同一核算截止时点的实单成本超过上限。',
  stale: '场次、消耗、订单或广告明细证据过期或不完整。',
  ended: '直播已停止或原场次已变化。',
  manual: '发现人工操作或托管对象的原值发生变化。',
  modelFault: '本机报告模型故障，已停止后续托管操作。',
  heartbeat: '托管设备失联或租约已失效。',
  restart: '中心已重启，原资金策略、托管和独立暂停授权已停用。',
  expired: '本次资金风控策略已到期。',
  revoked: '原操作员的有效授权已变化。',
  takeover: '已由人工接管，本户后续自动操作已停止。',
  emergency: '管理员已紧急停止本户后续自动操作。',
  pending: '提交结果待核实，请按原请求核查，勿重复提交。',
  pendingHandover: '托管请求出现未决回执，已停止本户自动调控。',
  unavailable: '当前没有有效的独立暂停授权，请人工核查平台广告。',
  unverified: '广告暂停结果待核实，请按原请求核查。',
};

export function growth(target) {
  const limit = adjustmentLimit(target);
  return target.enable === true || !!limit && limit.to > limit.from;
}

export function direction({target, before}) {
  if (typeof target.enabled === 'boolean') return target.enabled ? 1 : -1;
  const key = ['rate', 'budgetFen', 'bidFen'].find(field => Object.hasOwn(target, field));
  if (!key || !positive(target[key]) || !positive(before[key])) return 1;
  return Math.sign(target[key] - before[key]);
}

function fingerprint(room) {
  const value = {anchorId: room.anchorId, awemeId: room.awemeId, startedAt: room.startedAt, ids: [...room.accountIds].sort()};
  const binding = roomBinding(room);
  if (binding !== undefined) value.orderBinding = binding;
  return value;
}

function measure(view, roomId, accountId, prior, at) {
  const stale = {code: 'stale'};
  if (view?.company !== 'orgbravo' || view.version !== '2.0' || view.demo ||
      view.health?.directoryReady !== true || view.health.ordersEnabled !== true || view.health.throttled ||
      view.health.collectorError || view.health.detailTruncated || !count(view.health.directoryAt) ||
      view.health.directoryAt > view.asOf || at - view.health.directoryAt >= 300_000 || !count(view.asOf) ||
      view.asOf > at) return stale;
  const rooms = view.rooms.filter(item => item.roomId === roomId);
  if (rooms.length !== 1) return stale;
  const [room] = rooms;
  if (room.status !== 'LIVING' || room.endedAt !== null) return {code: 'ended'};
  const day = beijingDay(at);
  const fresh = value => positive(value) && value <= view.asOf && value >= room.startedAt &&
    at - value < managementAgeMs && beijingDay(value) === day;
  const basis = validatedCostBasis(room, at);
  if (!basis || ![room.observedAt, room.ordersAt, basis.firstAt].every(fresh) ||
      view.rooms.some(row => row !== room && row.status !== 'PREPARING' &&
        (row.anchorId === room.anchorId || row.awemeId === room.awemeId) &&
        (row.endedAt === null || row.endedAt > room.startedAt))) return stale;
  const fingerprintNow = fingerprint(room);
  if (fingerprintNow.orderBinding === null) return stale;
  if (prior && (!equal(prior.identity, fingerprintNow) || prior.day !== day)) return {code: 'ended'};
  const {orderCount: orders, spendFen, through} = basis;
  const counters = {orders, spendFen, through, roomAt: room.observedAt,
    ordersAt: room.ordersAt, totalOrders: room.orderCount, total: room.sessionSpendFen};
  const accounts = new Map();
  for (const row of view.accounts) accounts.set(row.accountId, accounts.has(row.accountId) ? null : row);
  if (accountId !== null) {
    const account = accounts.get(accountId);
    if (!account || !room.accountIds.includes(accountId) || !fresh(account.detailAt) ||
        account.stale !== false || account.detailPartial || account.detailOmitted || account.detail?.partial !== false) return stale;
    counters.detailAt = account.detailAt;
  } else counters.firstAt = basis.firstAt;
  let latest = 0;
  for (const report of room.spendByAccount) {
    const account = accounts.get(report.accountId);
    const links = account?.awemes?.filter(row => row.awemeId === room.awemeId);
    if (links?.length !== 1 || !fresh(report.at) || [account, links[0]].some(row =>
      row.company !== undefined && row.company !== 'orgbravo' ||
      row.accountId !== undefined && row.accountId !== report.accountId)) return stale;
    counters['cost' + report.accountId] = report.fen;
    counters['at' + report.accountId] = report.at;
    latest = Math.max(latest, report.at);
  }
  if (prior && (prior.at > at || Object.keys(prior.counters).some(key => counters[key] < prior.counters[key]))) return stale;
  if (accountId === null) {
    const roomSpendFen = room.sessionSpendFen;
    const unchanged = prior?.roomSpendFen === roomSpendFen &&
      room.accountIds.every(id => prior.counters['cost' + id] === counters['cost' + id]);
    const spendSince = unchanged ? prior.spendSince : latest;
    if (!positive(spendSince) || spendSince < room.startedAt || spendSince > latest || beijingDay(spendSince) !== day) return stale;
    return {state: {at, day, identity: fingerprintNow, counters, roomSpendFen, spendSince, comparable: comparableScope(room)}};
  }
  const window = noOrderWindow(counters, prior, 'orders', managementAgeMs);
  return {state: {at, day, identity: fingerprintNow, counters, ...window,
    roomSpendFen: room.sessionSpendFen, accountSpendFen: counters['cost' + accountId]}};
}

export function sample(view, {roomId, accountId}, prior, at) {
  if (accountId === null) return {code: 'stale'};
  return measure(view, roomId, accountId, prior, at);
}

export function roomSample(view, roomId, prior, at) {
  return measure(view, roomId, null, prior, at);
}

export function roomGrowthAllowed({counters, roomSpendFen, spendSince, comparable}, {targetCostFen, targetOrders}) {
  const {orders, spendFen, totalOrders, ordersAt} = counters;
  return comparable === true && totalOrders < targetOrders && roomSpendFen < targetCostFen * targetOrders &&
    spendFen > 0 && orders > 0 && ordersAt >= spendSince && spendFen === roomSpendFen &&
    BigInt(spendFen) <= BigInt(orders) * BigInt(targetCostFen);
}

export function breach(state, limits) {
  const {roomSpendFen, accountSpendFen, counters} = state;
  if (roomSpendFen >= limits.roomLimitFen) return 'roomLimit';
  if (accountSpendFen >= limits.accountLimitFen) return 'accountLimit';
  const {orders, spendFen} = counters;
  if (orders > 0 && BigInt(spendFen) > BigInt(orders) * BigInt(limits.maxCostFen)) return 'cost';
  return noOrderLimitReached(state, limits) ? 'noOrder' : null;
}

export function settings(detail, {edition, id, projectId}, legacy) {
  const fields = ['budgetFen', 'budgetMode', 'bidFen', 'rate', 'settingType', 'cpaBidRate', 'deepBidRate', 'cpaRateOnly'];
  if (!legacy) fields.push('bidField');
  const values = row => Object.fromEntries(fields.map(key => [key, row[key] ?? null]));
  const item = detail[edition === 'task' ? 'tasks' : edition].find(row => row.id === id);
  const parent = edition === 'task' ? detail.standard.find(row => row.id === projectId) : null;
  return {ad: values(item), parent: parent ? values(parent) : null};
}

export function watched(view, {roomId, accountId, targets}, at) {
  const account = view.accounts.find(item => item.accountId === accountId);
  const rows = targets.map(({edition, id}) => {
    const target = {roomId, accountId, edition, id, enabled: false};
    const {identity, before} = operationPlan(view, target, 'managed', at);
    return {edition, id, before, settings: settings(account.detail, identity)};
  });
  return {detailAt: account.detailAt, rows};
}

function applyProject(rows, {id, enabled}) {
  for (const row of rows) {
    if (row.edition === 'standard' && row.id === id) row.before.enabled = enabled;
    if (row.edition === 'task' && row.before.projectId === id) row.before.parentEnabled = enabled;
  }
}

export function changes(before, current, receipts) {
  if (before.detailAt > current.detailAt) return true;
  if (!receipts.length) return !equal(current.rows, before.rows);
  const allowed = structuredClone(before.rows);
  for (const receipt of receipts) {
    const {target} = JSON.parse(receipt.plan);
    const {id, edition, enabled, rate} = target;
    if (edition === 'standard' && typeof enabled === 'boolean') {
      applyProject(allowed, target);
      continue;
    }
    const value = JSON.parse(receipt.observed);
    for (const row of allowed) {
      if (row.edition === edition && row.id === id) {
        if (rate !== undefined) Object.assign(row.settings.ad, {rate, cpaBidRate: rate, bidFen: value.bidFen});
        else if (target.budgetFen !== undefined) row.settings.ad.budgetFen = target.budgetFen;
        else if (target.bidFen !== undefined) row.settings.ad.bidFen = target.bidFen;
        else row.before.enabled = enabled;
      }
      if (enabled !== undefined && (edition === 'marketing') === (row.edition === 'marketing')) {
        for (const related of row.before.related) if (related[0] === id) related[1] = enabled;
      }
    }
  }
  return !equal(allowed, current.rows);
}
