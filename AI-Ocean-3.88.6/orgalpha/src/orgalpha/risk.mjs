import {isDeepStrictEqual as equal} from 'node:util';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {adGrowthAllowed, adManagementBasis, managementAgeMs} from './ad-management.mjs';
import {noOrderLimitReached, noOrderWindow} from './no-order-risk.mjs';
import {adjustmentLimit, operationPlan, roomBinding} from './operations-evidence.mjs';
import {count, positive} from './safety-common.mjs';

export const messages = {
  roomLimit: '本场合计消耗已达到上限。',
  accountLimit: '本户在本场的消耗已达到上限。',
  stopLoss: '本户消耗已达到独立暂停授权的触发金额。',
  noOrder: '未新增归因付费，连续消耗时长或累计消耗金额已达上限。',
  cost: '本场同期归因付费成本超过上限。',
  stale: '场次、消耗、归因付费或广告明细证据过期或不完整。',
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
  return {roomId: room.roomId, anchorId: room.anchorId, awemeId: room.awemeId, startedAt: room.startedAt,
    ids: room.accountIds.toSorted(), orderBinding: roomBinding(room)};
}

function measure(view, roomId, accountId, prior, at, requiresAccountSpend) {
  const stale = {code: 'stale'};
  if (!Array.isArray(view?.rooms) || view.health?.detailTruncated) return stale;
  const rooms = view.rooms.filter(item => item?.roomId === roomId);
  if (rooms.length !== 1) return stale;
  const [room] = rooms;
  if (room.status !== 'LIVING' || room.endedAt !== null) return {code: 'ended'};
  const basis = adManagementBasis(view, room, at);
  if (!basis || requiresAccountSpend && basis.roomOnly) return stale;
  const day = beijingDay(at);
  const identity = fingerprint(room);
  if (prior && (!equal(prior.identity, identity) || prior.day !== day)) return {code: 'ended'};
  const {count: paidCount, spendFen, through, firstAt, reports} = basis;
  const counters = {paidCount, spendFen, through, firstAt, roomAt: room.observedAt};
  if (accountId !== null) {
    const account = view.accounts.find(row => row.accountId === accountId);
    if (!account || !reports.has(accountId) || !positive(account.detailAt) || account.detailAt < room.startedAt ||
        account.detailAt > view.asOf || at - account.detailAt >= managementAgeMs || beijingDay(account.detailAt) !== day ||
        account.stale !== false || account.detailPartial || account.detailOmitted || account.detail?.partial !== false ||
        account.detail.truncated || account.detail.company !== undefined && account.detail.company !== 'orgalpha' ||
        account.detail.accountId !== undefined && account.detail.accountId !== accountId) return stale;
    counters.detailAt = account.detailAt;
  }
  const before = prior?.counters;
  for (const [id, report] of reports) {
    counters['cost' + id] = report.fen;
    counters['at' + id] = report.at;
    if (before && report.at === before['at' + id] && report.fen !== before['cost' + id]) return stale;
  }
  if (prior && (prior.at > at || !before || !count(before.paidCount) ||
      through === before.through && (paidCount !== before.paidCount || spendFen !== before.spendFen) ||
      Object.keys(before).some(key => !count(counters[key]) || counters[key] < before[key]))) return stale;
  const state = {at, day, identity, counters, roomSpendFen: spendFen};
  if (accountId === null) {
    state.spendSince = prior?.roomSpendFen === spendFen ? prior.spendSince : through;
    return {state};
  }
  if (basis.roomOnly) return {state: {...state, accountSpendFen: null}};
  const window = noOrderWindow(counters, prior, 'paidCount', managementAgeMs);
  return {state: {...state, ...window, accountSpendFen: reports.get(accountId).fen}};
}

export function sample(view, {roomId, accountId}, prior, at) {
  if (accountId === null) return {code: 'stale'};
  return measure(view, roomId, accountId, prior, at, true);
}

export function roomSample(view, roomId, prior, at) {
  return measure(view, roomId, null, prior, at, false);
}

export function roomTargetSample(view, {roomId, accountId}, at) {
  if (!accountId) return {code: 'stale'};
  return measure(view, roomId, accountId, null, at, false);
}

export function roomGrowthAllowed({counters, roomSpendFen, spendSince}, grant) {
  const {paidCount, spendFen, through} = counters;
  return through >= spendSince && spendFen === roomSpendFen && adGrowthAllowed({count: paidCount, spendFen}, grant);
}

export function breach(state, limits) {
  const {roomSpendFen, accountSpendFen, counters} = state;
  if (roomSpendFen >= limits.roomLimitFen) return 'roomLimit';
  if (accountSpendFen >= limits.accountLimitFen) return 'accountLimit';
  const {paidCount, spendFen} = counters;
  if (paidCount > 0 && BigInt(spendFen) > BigInt(paidCount) * BigInt(limits.maxCostFen)) return 'cost';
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
