import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {attributionDigest} from './ad-attribution.mjs';
import {consistentRoomSpend, rawSpendFen} from './center-ad-samples.mjs';
import {freshMs} from './center-store.mjs';
import {validatedCostBasis} from './cost-basis.mjs';
import {handle} from './ocean-data.mjs';
import {hasFields, isAccountId, isAccountList} from './server-config.mjs';

const metric = value => Number.isSafeInteger(value) && value >= 0;
const timestamp = value => metric(value) && value > 0 && value <= 8_640_000_000_000_000;
const target = value => metric(value) && value > 0 && value <= 1_000_000_000 ? value : null;
const sampleFields = ['accountId', 'at', 'fen', 'paid'];
const windowFields = ['from', 'through', 'spendFen', 'count', 'covered', 'total'];
const maxSampleSpanMs = 60_000;
const roomOnly = (room, settings) => room.accountIds.length > 1 && settings?.adScope === 'room';

function averageCost(spendFen, count) {
  if (!count || !spendFen) return null;
  const n = BigInt(count);
  return Number((BigInt(spendFen) + n / 2n) / n);
}

function roomIssue(room, now) {
  if (room.company !== undefined && room.company !== 'orgalpha' || room.demo ||
      !isAccountId(room.roomId) || !isAccountId(room.anchorId) || !handle(room.awemeId)) return '场次归属待核实';
  if (room.conflict || room.mixed || room.incomplete || room.overlap ||
      room.dataIssue && room.dataIssue !== 'binding') return '场次冲突或关联户未全部核实';
  if (room.reportRegressed) return '本场报表数据回退，待核实';
  const {status, startedAt, endedAt, observedAt} = room;
  if (!timestamp(now) || !timestamp(startedAt) || !timestamp(observedAt) ||
      observedAt < startedAt || observedAt > now) return '场次时间或采集时间无效';
  if (status === 'END') {
    if (!timestamp(endedAt) || endedAt <= startedAt || endedAt > observedAt) return '下播时间未核实';
  } else if (!['LIVING', 'PAUSE'].includes(status) || endedAt !== null) return '未确认开播状态';
  if (now - observedAt >= freshMs) return '场次采集数据已过期';
  return null;
}

function roomAd(room, scope, now, stable) {
  const {accountIds, adSamples, startedAt, endedAt, observedAt} = room;
  const missing = new Set(accountIds);
  const gap = reason => ({reason, covered: accountIds.length - missing.size});
  if (!Array.isArray(adSamples) || !adSamples.length) return gap('暂无本场广告归因数据');
  if (adSamples.length > accountIds.length) return gap('广告户采样重复或超出本场范围');
  if (scope === 'room' && !consistentRoomSpend(adSamples)) return gap('各户返回的整场原始消耗不一致或无效');
  let firstAt = Infinity, latest = 0, count = 0, spendFen = 0, adjusted = false;
  for (const row of adSamples) {
    if (!hasFields(row, sampleFields, ['rawFen']) || !missing.has(row.accountId)) return gap('广告户采样缺项、重复或归属不符');
    if (!metric(row.fen) || rawSpendFen(row) === null || !metric(row.paid)) return gap('本场消耗或归因付费次数缺失或无效');
    adjusted ||= row.rawFen < row.fen;
    if (!timestamp(row.at) || row.at < (endedAt ?? startedAt) || row.at > observedAt ||
        now - row.at >= freshMs) return gap('本场广告采样已过期或时间不符');
    missing.delete(row.accountId);
    firstAt = Math.min(firstAt, row.at);
    latest = Math.max(latest, row.at);
    if (scope !== 'room' || row === adSamples[0]) {
      count += row.paid;
      spendFen += row.fen;
    } else if (row.paid !== count || row.fen !== spendFen) {
      return gap('各户返回的整场消耗或归因付费次数不一致');
    }
  }
  if (missing.size) return gap('本场广告采样未覆盖全部关联户');
  if (accountIds.length > 1 && !['account', 'room'].includes(scope)) return gap('多户广告归因口径尚未核实');
  const dispersed = latest - firstAt > maxSampleSpanMs;
  const overlap = endedAt && stable?.(firstAt);
  if (dispersed && !overlap) return gap('关联户广告采样相差超过一分钟');
  if (!endedAt && beijingDay(firstAt) !== beijingDay(now)) return gap('等待北京时间跨日后的本场采样');
  if (!metric(count) || !metric(spendFen)) return gap('广告归因合计超出安全整数范围');
  let reason = accountIds.length === 1 ? '采用本场广告归因付费次数' :
    scope === 'room' ? '各户整场数据一致，采用一份整场汇总' : '按关联户汇总本场广告归因付费次数';
  if (adjusted) reason += '，原始累计消耗回落，沿用同户同场的已核实峰值';
  return {scope: 'room', from: startedAt, through: endedAt ?? latest, count, spendFen,
    reason: dispersed ? '下播后逐户复采一致，核验时段重叠，' + reason : reason};
}

function observation(room, now) {
  const {adWindow, accountIds, startedAt, endedAt} = room;
  if (!hasFields(adWindow, windowFields, [])) return null;
  const {from, through, spendFen, count, covered, total} = adWindow;
  if (total !== accountIds.length || covered !== total || !metric(spendFen) || !metric(count) ||
      !timestamp(from) || !timestamp(through) || from < startedAt || through <= from || through > (endedAt ?? now) ||
      beijingDay(from) !== beijingDay(through) ||
      !endedAt && (now - through >= freshMs || beijingDay(through) !== beijingDay(now))) return null;
  return {scope: 'window', from, through, spendFen, count};
}

function crmGap(room, settings) {
  if (settings?.ordersEnabled === false) return settings.mode === 'crm' ? '未接入企业订单接口，暂无本场企业实单回执' : '未接入企业订单接口';
  if (roomOnly(room, settings)) return '各户返回整场消耗，无法按户汇总核算企业实单成本';
  if (room.ordersPartial) return '企业实单回执不完整';
  if (room.dataIssue === 'binding') return '企业实单的主播绑定待核实';
  if (room.orderCount == null) return '暂无本场企业实单回执';
  return '企业实单与消耗缺少有效的同期记录';
}

export function resolveOrderAnalysis(room, settings, now) {
  return resolve(room, settings, now);
}

export function createOrderResolver() {
  const closed = new Map();
  function retain(current) {
    for (const id of closed.keys()) if (!current.has(id)) closed.delete(id);
  }
  function read(room, settings, now, sampling) {
    const previous = closed.get(room.roomId);
    let recorded;
    function stable(firstAt) {
      const binding = JSON.stringify([room.anchorId, room.awemeId, room.startedAt, room.endedAt,
        room.accountIds.toSorted(), settings.adScope, settings.mode, settings.targetCostFen, settings.targetCount]);
      const prior = previous?.binding === binding ? previous.rows : null;
      const rows = new Map();
      let common = sampling || previous?.confirmed === true;
      for (const {accountId, at, fen, paid, rawFen} of room.adSamples) {
        const old = prior?.get(accountId);
        const matches = old && old.at <= at && at - old.at < freshMs &&
          old.fen === fen && old.paid === paid && old.rawFen === rawFen;
        const since = matches ? old.since : at;
        if (since >= at || since > firstAt) common = false;
        rows.set(accountId, {at, fen, paid, rawFen, since});
      }
      recorded = {binding, rows, confirmed: common};
      return common;
    }
    const result = resolve(room, settings, now, stable);
    if (sampling) {
      if (recorded) closed.set(room.roomId, recorded);
      else closed.delete(room.roomId);
    }
    return result;
  }
  function apply(room, settings, now, sampling) {
    const analysis = read(room, settings, now, sampling);
    room.orderAnalysis = analysis;
    if (analysis.adAttribution) room.adAttribution = analysis.adAttribution;
    else delete room.adAttribution;
    const shared = roomOnly(room, settings);
    if (settings.ordersEnabled === false) {
      room.orderCount = null;
      room.ordersAt = null;
      delete room.ordersPartial;
    }
    if (settings.ordersEnabled === false || shared) room.costBasis = null;
    if (room.accountIds.length < 2 || settings.adScope === 'account' || settings.ordersEnabled && !shared) return;
    room.sessionSpendFen = analysis.source === 'ad' && analysis.scope === 'room' ? analysis.spendFen : null;
    if (room.sessionSpendFen === null) delete room.spendComplete;
    delete room.editionSpendByAccount;
  }
  return {retain, read, apply, clear: () => closed.clear()};
}

function resolve(room, settings, now, stable) {
  const mode = settings?.mode ?? 'auto';
  const validMode = ['auto', 'crm', 'ad'].includes(mode);
  const total = isAccountList(room?.accountIds) ? room.accountIds.length : 0;
  const empty = {mode: validMode ? mode : 'auto', source: 'none', scope: 'none', count: null, spendFen: null,
    costFen: null, from: null, through: null, reason: '', covered: 0, total, targetCostFen: null, targetCount: null};
  if (!validMode) return {...empty, reason: '订单数据源设置无效'};
  if (!total) return {...empty, reason: '本场关联户列表缺失或无效'};
  const issue = roomIssue(room, now);
  if (issue) return {...empty, reason: issue};

  if (mode !== 'ad') {
    const basis = settings?.ordersEnabled !== false && !roomOnly(room, settings) &&
      !room.ordersPartial && !room.dataIssue && validatedCostBasis(room, now);
    if (basis) {
      const {orderCount: count, spendFen, through} = basis;
      let reason = through < room.observedAt && !room.endedAt ?
        '沿用最近一次有效的同期企业实单与消耗，等待更新' : '企业实单与消耗已同期核实';
      if (!count) reason += '，实单为零，暂不计算平均成本';
      else if (!spendFen) reason += '，同期消耗为零，暂不比较成本';
      return {...empty, source: 'crm', scope: 'room', count, spendFen, costFen: averageCost(spendFen, count),
        from: room.startedAt, through, reason, covered: total};
    }
    if (mode === 'crm') return {...empty, reason: crmGap(room, settings)};
  }

  const prefix = mode === 'auto' ? crmGap(room, settings) + '，' : '';
  if (room.adEligible !== true || room.adConflict) return {...empty, reason: prefix + '本场广告户覆盖或归属待核实'};
  const native = roomAd(room, settings?.adScope, now, stable);
  const evidence = native.scope ? native : observation(room, now);
  if (!evidence) return {...empty, reason: prefix + native.reason + '，暂无同期消耗和付费增量', covered: native.covered};
  const {count, spendFen, scope} = evidence;
  let reason = prefix + native.reason;
  if (scope === 'window') reason += '，仅统计观测期新增归因付费，不判断整场达标情况';
  if (!count) reason += '，归因付费为零，可能存在回传延迟';
  else if (!spendFen) reason += '，同期消耗为零，暂不比较成本';
  const result = {...empty, ...evidence, source: 'ad', costFen: averageCost(spendFen, count), reason, covered: total,
    targetCostFen: scope === 'room' ? target(settings?.targetCostFen) : null,
    targetCount: scope === 'room' ? target(settings?.targetCount) : null};
  if (total > 1 && scope === 'room') {
    const {adScope} = settings;
    const digest = attributionDigest(room, adScope, result, room.adSamples);
    // 旧客户端严格校验 orderAnalysis 的字段，快照在场次上单独传递口径和摘要。
    Object.defineProperty(result, 'adAttribution', {value: {scope: adScope, digest}});
  }
  return result;
}
