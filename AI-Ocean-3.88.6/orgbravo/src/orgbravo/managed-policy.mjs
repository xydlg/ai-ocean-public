import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {timedCostReadings} from './client-analysis.mjs';
import {ControlError} from './control-evidence.mjs';
import {normalizeGrowth, permitsManagedIncrease} from './growth-authorization.mjs';
import {observeGrant, observationRule} from './managed-observation.mjs';
import {comparableScope, costPerOrderFen} from './cost-basis.mjs';
import {adjustmentLimit, dailyReportsAllowGrowth, isAmountGrant, isRateGrant, managedContext, managedDailyReport,
  managedObject, managedOptions, managedReadings, operationPlan, roomBinding, withinAdjustment,
  zeroSpendWithoutDetail} from './operations-evidence.mjs';
import {hasFields, isAccountId, isAccountList, parseServerJson} from './server-config.mjs';

export const intervalMs = 120_000;
const directoryMs = 300_000;
const startFields = ['action', 'roomId', 'accountId', 'model', 'targetCostFen', 'targetOrders', 'maxActions', 'durationMinutes', 'targets'];
const roomStartFields = ['action', 'roomId', 'accountIds', 'model', 'targetCostFen', 'targetOrders'];
const labels = {standard: '智擎项目', marketing: '标准版单元', task: '定向溢价任务'};
const adjustmentNames = {rate: '增幅', budgetFen: '预算', bidFen: '出价'};
const positive = value => Number.isSafeInteger(value) && value > 0;
const count = value => Number.isSafeInteger(value) && value >= 0;
const fresh = (value, from, at) => positive(value) && value >= from && value <= at && at - value < intervalMs;

export class ManagedError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function managedRequest(body) {
  if (body?.action === 'status' && hasFields(body, ['action'], [])) return {action: 'status'};
  if (body?.action === 'approve') {
    if (!hasFields(body, ['action', 'roomId', 'runId', 'proposalId'], []) ||
        ![body.roomId, body.runId, body.proposalId].every(isAccountId)) {
      throw new ManagedError(400, '请核对本场托管编号及待确认的放量建议。');
    }
    return {...body};
  }
  const roomWide = body?.action === 'start' && Object.hasOwn(body, 'accountIds');
  const validAccounts = roomWide ? isAccountList(body.accountIds) && body.accountIds.length > 0 : isAccountId(body?.accountId);
  if (!isAccountId(body?.roomId) || !validAccounts) {
    throw new ManagedError(400, '请指定完整的房间号和广告户号。');
  }
  if (body.action === 'stop' && hasFields(body, ['action', 'roomId', 'accountId'], [])) return {...body};
  if (body.action !== 'start' || !hasFields(body, roomWide ? roomStartFields : startFields,
      roomWide ? ['growth'] : [])) {
    throw new ManagedError(400, '托管操作或字段无效。');
  }
  const {model, targetCostFen, targetOrders, maxActions, durationMinutes, targets} = body;
  if (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/u.test(model)) {
    throw new ManagedError(400, '请选择本机已连接的 ChatGPT 模型。');
  }
  if (!positive(targetCostFen) || !positive(targetOrders) || !positive(targetCostFen * targetOrders)) {
    throw new ManagedError(400, '目标实单成本须为正整数分，目标订单量须为正整数，合计金额须在安全范围内。');
  }
  if (roomWide) {
    const request = {...body, accountIds: [...body.accountIds]};
    if (Object.hasOwn(body, 'growth')) {
      try { request.growth = normalizeGrowth(body.growth); }
      catch (error) { throw new ManagedError(400, error.message); }
    }
    return request;
  }
  if (!positive(maxActions) || maxActions > 10 || !positive(durationMinutes) || durationMinutes > 120) {
    throw new ManagedError(400, '托管须限定为 1 至 10 次操作，授权时长为 1 至 120 分钟。');
  }
  if (!Array.isArray(targets) || !targets.length || targets.length > 128) {
    throw new ManagedError(400, '请选择 1 至 128 个托管对象。');
  }
  if (targets.some(row => row && (Object.hasOwn(row, 'budgetLimit') || Object.hasOwn(row, 'bidLimit')))) {
    if (targets.length !== 1 || maxActions !== 1 || !isAmountGrant(targets[0])) {
      throw new ManagedError(400, '预算或出价须单独授权一个对象、一次操作，原值和目标值须为不同的正整数分。');
    }
    return {...body, targets: structuredClone(targets)};
  }
  if (targets.some(row => row && Object.hasOwn(row, 'rateLimit'))) {
    if (targets.length !== 1 || maxActions !== 1 || !isRateGrant(targets[0])) {
      throw new ManagedError(400, '单次调幅须单独授权一个任务，原值和目标值须在 5% 至 50% 之间，相差 1 至 5 个百分点。');
    }
    return {...body, targets: structuredClone(targets)};
  }
  const seen = new Set();
  for (const row of targets) {
    if (!hasFields(row, ['edition', 'id', 'enable', 'pause'], []) || typeof row.edition !== 'string' ||
        !Object.hasOwn(labels, row.edition) || !isAccountId(row.id) || typeof row.enable !== 'boolean' ||
        typeof row.pause !== 'boolean' || !(row.enable || row.pause)) {
      throw new ManagedError(400, '请逐项核对托管对象的版本、完整 ID 和允许的启停方向。');
    }
    const key = row.edition + '/' + row.id;
    if (seen.has(key)) throw new ManagedError(400, '同一托管对象只能授权一次。');
    seen.add(key);
  }
  return {...body, targets: targets.map(row => ({...row}))};
}

function officialSpend(room, timely) {
  const {spendByAccount, accountIds, sessionSpendFen} = room;
  if (!Array.isArray(spendByAccount) || spendByAccount.length !== accountIds.length) return null;
  const missing = new Set(accountIds);
  const rows = new Map();
  let total = 0;
  for (const row of spendByAccount) {
    if (!hasFields(row, ['accountId', 'fen', 'at'], []) || !missing.delete(row.accountId) ||
        !count(row.fen) || !timely(row.at) || row.at > room.observedAt) return null;
    total += row.fen;
    if (!count(total)) return null;
    rows.set(row.accountId, row);
  }
  return total === sessionSpendFen ? rows : null;
}

function linkedEvidence(accounts, room, accountId, {timely, asOf, at}, prior, roomWide) {
  const reports = officialSpend(room, timely);
  const spentAccounts = new Set(prior?.spentAccounts);
  const dailyReports = new Map();
  let spendAt = room.observedAt;
  for (const id of room.accountIds) {
    const row = accounts.get(id);
    const links = Array.isArray(row?.awemes) && row.awemes.filter(handle => handle?.awemeId === room.awemeId);
    if (!links || links.length !== 1 || [row, links[0]].some(item => item.valid === false || item.company !== undefined && item.company !== 'orgbravo' ||
        item.accountId !== undefined && item.accountId !== id)) {
      throw new ManagedError(409, '本场关联广告户的归属或抖音号待核实。');
    }
    const reported = reports?.get(id);
    const daily = row.stale === false && count(row.costFen) && timely(row.costAt) &&
      (row.awemes.length === 1 || timely(row.detailAt));
    const zero = id !== accountId && reported?.fen === 0 && !spentAccounts.has(id) &&
      (row.costFen === null && row.costAt === null || roomWide && zeroSpendWithoutDetail(row, reported.fen) && timely(row.costAt));
    if (!daily && !zero) throw new ManagedError(409, '本场关联广告户的消耗读数不完整。');
    dailyReports.set(id, managedDailyReport(row, daily, reported, room, asOf, at));
    if (positive(row.costFen) || positive(reported?.fen)) spentAccounts.add(id);
    if (!reports) spendAt = Math.max(spendAt, row.awemes.length > 1 ? row.detailAt : row.costAt);
  }
  if (reports) spendAt = Math.max(...room.spendByAccount.map(row => row.at));
  return {spendAt, spentAccounts, reports, dailyReports};
}

function pairedCost(view, room, at, timely, reports, prior) {
  const basis = timedCostReadings(room, at);
  const previous = prior?.basis;
  if (!basis && room.costBasis == null && !previous) {
    if (view.health.safetyEnabled === true) {
      throw new ManagedError(409, '本场消耗与实单尚未按同一时段核算，请等核算数据更新后再申请托管。');
    }
    return null;
  }
  const {directoryAt} = view.health;
  const overlap = view.rooms.some(other => other && other !== room && other.status !== 'PREPARING' &&
    (other.awemeId === room.awemeId || other.anchorId === room.anchorId) && (other.endedAt == null || other.endedAt > room.startedAt));
  if (!basis || !reports || !timely(basis.最早采样时间毫秒) || overlap || view.health.collectorError ||
      room.observedAt > view.asOf || room.ordersAt > view.asOf ||
      directoryAt !== undefined && (!positive(directoryAt) || directoryAt > view.asOf || at - directoryAt >= directoryMs)) {
    throw new ManagedError(409, '本场实单成本的核算证据缺失、已过期或与分户消耗不符。');
  }
  if (previous && (['最早采样时间毫秒', '核算截止时间毫秒', '核算消耗分', '核算实单数'].some(key => basis[key] < previous[key]) ||
      room.accountIds.some(id => {
        const before = prior.reports.get(id);
        const latest = reports.get(id);
        return !before || latest.at < before.at || latest.fen < before.fen;
      }))) {
    throw new ManagedError(409, '本场核算读数、分户消耗或采样时间回退，请先核实数据。');
  }
  return basis;
}

function roomEvidence(view, grant, at, prior) {
  const {accountId, roomId, targetCostFen, targetOrders} = grant;
  const health = view?.health;
  if (view?.company !== 'orgbravo' || view.version !== '2.0' || view.demo ||
      !isAccountList(view.controlAccountIds) || !view.controlAccountIds.includes(accountId)) {
    throw new ManagedError(403, '当前设备没有所选企业乙广告户的调控权限。');
  }
  if (health?.directoryReady !== true || health.ordersEnabled !== true || health.throttled || health.detailTruncated ||
      !Array.isArray(view.accounts) || !Array.isArray(view.rooms)) {
    throw new ManagedError(409, '授权目录、订单服务或广告明细暂不可用。');
  }
  const rooms = view.rooms.filter(room => room?.roomId === roomId);
  const room = rooms[0];
  if (rooms.length !== 1 || !isAccountList(room.accountIds) || !room.accountIds.includes(accountId) ||
      room.status !== 'LIVING' || room.endedAt !== null || !positive(room.startedAt) || roomBinding(room) === null) {
    throw new ManagedError(409, '本场直播状态或广告户绑定已变化，请重新核实。');
  }
  if (Object.hasOwn(room, 'anchorName') && (typeof room.anchorName !== 'string' || !room.anchorName.trim()) ||
      room.partial !== false || !count(room.sessionSpendFen) || !count(room.orderCount) ||
      !fresh(room.ordersAt, room.startedAt, at) || !fresh(room.observedAt, room.startedAt, at)) {
    throw new ManagedError(409, '本场消耗、实单或在播证据不完整或已过期。');
  }
  const accounts = new Map();
  for (const row of view.accounts) {
    if (row) accounts.set(row.accountId, accounts.has(row.accountId) ? null : row);
  }
  const day = beijingDay(at);
  const timely = value => fresh(value, room.startedAt, at) && beijingDay(value) === day;
  const account = accounts.get(accountId);
  const roomWide = grant.accountIds !== undefined || isAccountId(grant.roomLeaseId);
  if (grant.accountIds !== undefined && (!isAccountList(grant.accountIds) || grant.accountIds.length !== room.accountIds.length ||
      !room.accountIds.every(id => grant.accountIds.includes(id)))) {
    throw new ManagedError(409, '本场关联广告户与托管授权不一致。');
  }
  const controlled = new Set(view.controlAccountIds);
  const fullControl = room.accountIds.every(id => controlled.has(id));
  if (roomWide && !fullControl) throw new ManagedError(403, '请核实本场全部关联广告户的调控权限。');
  const survey = grant.accountIds !== undefined && !grant.targets.length && (!account?.detail || account.costFen === null);
  const linked = linkedEvidence(accounts, room, survey ? null : accountId, {timely, asOf: view.asOf, at}, prior, roomWide);
  if (!survey && (!timely(account.detailAt) ||
      !['standard', 'marketing', 'tasks'].every(key => Array.isArray(account.detail?.[key])))) {
    throw new ManagedError(409, '所选广告户的当日广告明细不完整或已过期。');
  }
  const spent = room.sessionSpendFen >= targetCostFen * targetOrders;
  const achieved = room.orderCount >= targetOrders;
  if (!roomWide && spent) throw new ManagedError(409, '本场消耗已达到目标实单成本与目标订单量的乘积。');
  if (!roomWide && achieved) throw new ManagedError(409, '本场实单已达到目标订单量。');
  const basis = pairedCost(view, room, at, timely, linked.reports, prior);
  if (roomWide && !basis) throw new ManagedError(409, '本场消耗与企业乙实单尚未按同一时段核算。');
  return {room, account, day, ...linked, basis, reached: spent || achieved, fullControl: fullControl && positive(health.directoryAt)};
}

function inspectObject(view, account, grant, row, at, groups) {
  const {roomId, accountId} = grant;
  const {edition, id} = row;
  const limit = adjustmentLimit(row);
  const setting = limit ? {[limit.field]: limit.to} : {enabled: false};
  let plan;
  try {
    plan = operationPlan(view, {roomId, accountId, edition, id, ...setting}, 'managed', at);
  } catch (error) {
    if (error instanceof ControlError) throw new ManagedError(409, error.message);
    throw error;
  }
  const {projectId, parentEnabled, enabled, related} = plan.before;
  const group = edition + '/' + projectId;
  if (!groups.has(group)) groups.set(group, related);
  const object = managedObject(account.detail, plan.identity);
  const {row: ad, parent} = object;
  if (!count(ad.spendFen) || !count(ad.paid)) throw new ManagedError(409, '托管对象的当日消耗或平台付费读数缺失。');
  const {actions = [], options} = managedOptions(object, true);
  const budgetReached = count(ad.budgetFen) && ad.spendFen >= ad.budgetFen;
  const data = {projectId, enabled, parentEnabled, spendFen: ad.spendFen, paid: ad.paid, budgetReached,
    growth: managedReadings(object), canPause: actions.includes('pause')};
  if (!limit) return data;
  if (!data.canPause || parentEnabled === false || ad.parentDeliveryType === 'DURATION' || plan.before[limit.field] !== limit.from) {
    throw new ManagedError(409, '原设置或广告开关与本次授权不一致。');
  }
  if (!options || limit.field === 'budgetFen' && limit.to <= ad.spendFen) {
    throw new ManagedError(409, '对象或父项目的预算、消耗待核实，或当前消耗已达到原预算或目标预算。');
  }
  if ((grant.roomLeaseId || grant.accountIds) && !withinAdjustment(options, limit.field, limit.to)) {
    throw new ManagedError(409, '目标数值超出整场托管当前可执行范围。');
  }
  return {...data, parentSpendFen: parent?.spendFen ?? null, pricing: plan.before};
}

export function inspectManaged(view, grant, at, prior) {
  const {room, account, day, spendAt, spentAccounts, reports, dailyReports, basis, reached, fullControl} = roomEvidence(view, grant, at, prior);
  const groups = new Map();
  const rows = grant.targets.map(row => inspectObject(view, account, grant, row, at, groups));
  const identity = JSON.stringify([day, room.roomId, room.anchorId, room.anchorName, room.awemeId, room.startedAt,
    room.learningKey, roomBinding(room), [...room.accountIds].sort(), grant.accountId, grant.roomLeaseId,
    rows.map(row => row.projectId)]);
  const {orderCount, sessionSpendFen, ordersAt} = room;
  const unchanged = prior?.identity === identity && prior.sessionSpendFen === sessionSpendFen &&
    positive(prior.spendSince) && prior.spendSince >= room.startedAt && prior.spendSince <= prior.spendAt &&
    prior.spendAt <= spendAt && beijingDay(prior.spendSince) === day &&
    room.accountIds.every(id => prior.reports?.get(id)?.fen === reports?.get(id)?.fen);
  const spendSince = unchanged ? prior.spendSince : spendAt;
  const comparable = !!basis && comparableScope(room);
  const cost = comparable ? costPerOrderFen(basis.核算消耗分, basis.核算实单数) : null;
  const canIncrease = !reached && fullControl && cost !== null && basis.核算后新增消耗分 === 0 &&
    account.detailAt <= view.asOf && dailyReportsAllowGrowth(dailyReports, prior, view.asOf) &&
    orderCount > 0 && ordersAt >= spendSince && sessionSpendFen <= grant.targetCostFen * orderCount &&
    basis.核算消耗分 <= grant.targetCostFen * basis.核算实单数;
  const objects = rows.map((row, offset) => {
    const target = grant.targets[offset];
    const values = {序号: offset + 1, 类型: labels[target.edition], 已开启: row.enabled, 父项目开启: row.parentEnabled,
      当日消耗分: row.spendFen, 当日平台归因付费数: row.paid};
    const limit = adjustmentLimit(target);
    if (limit) {
      const increasing = limit.to > limit.from;
      const name = adjustmentNames[limit.field];
      if (increasing && !permitsManagedIncrease(grant, limit.field, at)) {
        throw new ManagedError(409, '上调' + name + '须先取得整场放量授权并核实剩余额度。');
      }
      if (increasing && !canIncrease) {
        if (!fullControl) throw new ManagedError(409, '上调' + name + '须核实本场全部关联广告户的调控权限。');
        throw new ManagedError(409, '上调' + name + '须有覆盖当前消耗的同一时段实单，核算消耗须大于零，且核算成本和最新实单成本均不超过目标。');
      }
      if (limit.field !== 'rate') {
        return {...values, 允许单次调整金额: true, 调整项: name, 原值分: limit.from, 目标值分: limit.to};
      }
      return {...values, 允许单次调幅: true, 调幅方向: increasing ? '上调' : '下调'};
    }
    return {...values, 允许开启: false, 允许暂停: target.pause && row.canPause};
  });
  const waiting = observeGrant(objects, {view, room, grant, rows, since: at - intervalMs});
  const input = JSON.stringify({
    目标实单成本分: grant.targetCostFen, 目标订单量: grant.targetOrders, 本场关联广告户数: room.accountIds.length,
    本场消耗分: sessionSpendFen, 本场实单数: orderCount, 消耗观测距今毫秒: at - spendAt, 当前消耗首次观测距今毫秒: at - spendSince, 实单观测距今毫秒: at - ordersAt,
    ...(comparable ? {...basis, 核算实单成本分: cost} : {覆盖状态: '消耗覆盖待核实，禁止计算实单成本、判断达标或放量'}),
    当日授权对象: objects,
  });
  const baseline = {identity, context: managedContext(view, room), rows, ordersAt, orderCount, sessionSpendFen, spendAt, spendSince, spentAccounts, reports, basis, comparable,
    observedAt: room.observedAt, detailAt: account.detailAt, asOf: view.asOf, directoryAt: view.health.directoryAt, dailyReports};
  const totals = [sessionSpendFen, orderCount, basis?.核算消耗分, basis?.核算实单数, basis?.核算后新增消耗分];
  const readings = JSON.stringify([totals, comparable, waiting,
    objects.map(row => row.调控观察 && [row.允许开启, row.允许暂停, row.允许单次调整金额, row.允许单次调幅,
      row.调控观察.map(item => [item.操作, item.观察截止毫秒, item.已覆盖, item.同期干扰])]),
    rows.map(row => [row.enabled, row.parentEnabled, row.spendFen, row.paid, row.budgetReached, row.growth.settings])]);
  return {room, baseline, groups, objects, input, readings, totals, canIncrease, reached, waiting};
}

const context = '根据目标实单成本与目标订单量判断，金额单位为分。本场消耗覆盖所选广告户，实单来自主播整场，禁止归因到单个广告或单个户。'
  + '对象数据为北京时间当日累计，任务与父项目指标重叠，禁止相加。平台归因付费不得作为实单。'
  + '本场消耗分和本场实单数是各自最新累计，禁止直接相除。实单成本仅使用同一核算截止时间的核算消耗分和核算实单数，核算实单成本分四舍五入到分。'
  + '核算消耗为零时，无论实单多少，成本待核，禁止判定成本达标或放量。有消耗零单时须核对无单风险。'
  + '核算后新增消耗已计入本场消耗，禁止重复相加或计入该段成本。核算零单或缺少配对数据时禁止推算均价。证据不足时维持。禁止提出其他操作。'
  + '只返回 JSON 对象，唯一字段 text 为 JSON 字符串。维持返回 {"text":"{\\"action\\":\\"hold\\"}"}，';

export function managedInstructions(grant) {
  const limit = adjustmentLimit(grant.targets[0]);
  if (limit) {
    const proposal = limit.field === 'rate' ? '单次调幅方案。禁止选择比例' : '单次预算或出价方案。禁止选择金额';
    return observationRule + context + '本轮只可维持或采用已由投手指定的' + proposal + '、启停或返回其他字段。'
      + '采用该方案时返回 ' + JSON.stringify({text: JSON.stringify({action: 'adjust', index: 1})});
  }
  return observationRule + context + '仅对本场授权对象提出一个判断。允许暂停时可选 pause，其余维持 hold。'
    + '操作返回 ' + JSON.stringify({text: JSON.stringify({action: 'pause', index: 1})}) + '，index 为当日授权对象的整数序号。';
}

export function allowsAdjustment(object, {field, from, to}) {
  if (field === 'rate') return object.允许单次调幅 === true && object.调幅方向 === (to > from ? '上调' : '下调');
  return object.允许单次调整金额 === true && object.调整项 === adjustmentNames[field] && object.原值分 === from && object.目标值分 === to;
}

export function managedDecision(result, grant, previous, current) {
  const invalid = () => new ManagedError(409, '模型返回的判断不符合本场托管授权，已停止托管。');
  if (!hasFields(result, ['text'], []) || typeof result.text !== 'string' || result.text.length > 256) throw invalid();
  let choice;
  try { choice = parseServerJson(Buffer.from(result.text)); }
  catch { throw invalid(); }
  if (choice?.action === 'hold' && hasFields(choice, ['action'], [])) return null;
  if (!hasFields(choice, ['action', 'index'], []) || !positive(choice.index) || choice.index > grant.targets.length) throw invalid();
  const offset = choice.index - 1;
  const entry = grant.targets[offset];
  const limit = adjustmentLimit(entry);
  if (limit) {
    if (choice.action !== 'adjust' || offset !== 0 || grant.targets.length !== 1 || grant.maxActions !== 1 ||
        limit.to > limit.from && (!isAccountId(grant.roomLeaseId) ||
          !permitsManagedIncrease(grant, limit.field, current.baseline?.asOf)) ||
        !(isRateGrant(entry) || isAmountGrant(entry)) || !allowsAdjustment(previous.objects[0], limit) ||
        !allowsAdjustment(current.objects[0], limit)) throw invalid();
    return {offset, target: {accountId: grant.accountId, roomId: grant.roomId, edition: entry.edition, id: entry.id,
      [limit.field]: limit.to}};
  }
  if (choice.action !== 'pause' || !entry.pause || !previous.objects[offset].允许暂停 || !current.objects[offset].允许暂停) throw invalid();
  const {edition, id} = grant.targets[offset];
  return {offset, target: {accountId: grant.accountId, roomId: grant.roomId, edition, id, enabled: false}};
}
