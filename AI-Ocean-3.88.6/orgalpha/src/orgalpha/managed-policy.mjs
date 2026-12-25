import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {adBinding, adGrowthAllowed, adManagementBasis, managementAgeMs} from './ad-management.mjs';
import {ControlError} from './control-evidence.mjs';
import {normalizeGrowth, permitsManagedIncrease} from './growth-authorization.mjs';
import {observeGrant, observationRule} from './managed-observation.mjs';
import {adjustmentLimit, dailyReportsAllowGrowth, isAmountGrant, isRateGrant, managedContext, managedDailyReport,
  managedObject, managedOptions, managedReadings, operationPlan, withinAdjustment, zeroSpendWithoutDetail} from './operations-evidence.mjs';
import {hasFields, isAccountId, isAccountList, parseServerJson} from './client-validation.mjs';

export const intervalMs = managementAgeMs;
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
      roomWide ? ['history', 'crossAccount', 'growth'] : ['history', 'crossAccount']) ||
      ['history', 'crossAccount'].some(key => Object.hasOwn(body, key) && typeof body[key] !== 'boolean') ||
      body.crossAccount && !body.history) {
    throw new ManagedError(400, '托管操作或字段无效。');
  }
  const {model, targetCostFen, targetOrders, maxActions, durationMinutes, targets} = body;
  if (typeof model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/u.test(model)) {
    throw new ManagedError(400, '请选择本机已连接的 ChatGPT 模型。');
  }
  if (!positive(targetCostFen) || !positive(targetOrders) || !positive(targetCostFen * targetOrders)) {
    throw new ManagedError(400, '目标付费成本须为正整数分，目标付费次数须为正整数，合计金额须在安全范围内。');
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

function linkedEvidence(accounts, room, accountId, {timely, asOf, at}, prior, roomWide, reports) {
  const spentAccounts = new Set(prior?.spentAccounts);
  const dailyReports = new Map();
  for (const id of room.accountIds) {
    const row = accounts.get(id);
    const reported = reports.get(id);
    const daily = row.stale === false && count(row.costFen) && timely(row.costAt) &&
      (row.awemes.length === 1 || timely(row.detailAt));
    const zero = id !== accountId && reported.fen === 0 && !spentAccounts.has(id) &&
      (row.costFen === null && row.costAt === null || roomWide && zeroSpendWithoutDetail(row, reported.fen) && timely(row.costAt));
    if (!daily && !zero) throw new ManagedError(409, '本场关联广告户的消耗读数不完整。');
    dailyReports.set(id, managedDailyReport(row, daily, reported, room, asOf, at));
    if (positive(row.costFen) || positive(reported.fen)) spentAccounts.add(id);
  }
  return {spentAccounts, dailyReports};
}

function checkProgress(prior, basis, reports) {
  if (!prior) return;
  const previous = prior.basis;
  if (!previous || previous.roomOnly !== basis.roomOnly ||
      ['firstAt', 'through', 'spendFen', 'count'].some(key => basis[key] < previous[key]) ||
      basis.through === previous.through && (basis.spendFen !== previous.spendFen || basis.count !== previous.count) ||
      [...reports].some(([id, row]) => {
        const before = prior.reports.get(id);
        return !before || row.at < before.at || row.fen < before.fen || row.at === before.at && row.fen !== before.fen;
      })) {
    throw new ManagedError(409, '本场付费、消耗或采样时间回退，或同一时点的读数不一致，请先核实数据。');
  }
}

function roomEvidence(view, grant, at, prior) {
  const {accountId, roomId, targetCostFen, targetOrders} = grant;
  if (view?.company !== 'orgalpha' || view.version !== '2.0' || view.demo ||
      !isAccountList(view.controlAccountIds) || !view.controlAccountIds.includes(accountId)) {
    throw new ManagedError(403, '当前设备没有所选企业甲广告户的调控权限。');
  }
  const room = Array.isArray(view.rooms) && view.rooms.find(row => row?.roomId === roomId);
  const paired = adManagementBasis(view, room, at);
  if (!paired || view.health.detailTruncated || !room.accountIds.includes(accountId)) {
    throw new ManagedError(409, '本场归因付费与消耗未同期核实，或在播状态、广告明细、授权目录已失效。');
  }
  const {reports, ...basis} = paired;
  checkProgress(prior, basis, reports);
  const accounts = new Map(view.accounts.map(row => [row.accountId, row]));
  const day = beijingDay(at);
  const timely = value => fresh(value, room.startedAt, at) && value <= view.asOf && beijingDay(value) === day;
  const account = accounts.get(accountId);
  const roomWide = grant.accountIds !== undefined || isAccountId(grant.roomLeaseId);
  if (grant.accountIds !== undefined && (!isAccountList(grant.accountIds) || grant.accountIds.length !== room.accountIds.length ||
      !room.accountIds.every(id => grant.accountIds.includes(id)))) {
    throw new ManagedError(409, '本场关联广告户与托管授权不一致。');
  }
  const controlled = new Set(view.controlAccountIds);
  const fullControl = room.accountIds.every(id => controlled.has(id));
  if (roomWide && !fullControl) throw new ManagedError(403, '请核实本场全部关联广告户的调控权限。');
  const survey = grant.accountIds !== undefined && !grant.targets.length && (!account.detail || account.costFen === null);
  const linked = linkedEvidence(accounts, room, survey ? null : accountId, {timely, asOf: view.asOf, at}, prior, roomWide, reports);
  if (!survey && (!timely(account.detailAt) || account.detailOmitted || account.detailPartial || account.detail?.partial !== false ||
      account.detail.truncated || !['standard', 'marketing', 'tasks', 'materials'].every(key => Array.isArray(account.detail[key])))) {
    throw new ManagedError(409, '所选广告户的当日广告明细不完整或已过期。');
  }
  const spent = basis.spendFen >= targetCostFen * targetOrders;
  const achieved = basis.count >= targetOrders;
  if (!roomWide && spent) throw new ManagedError(409, '本场消耗已达到目标付费成本与目标付费次数的乘积。');
  if (!roomWide && achieved) throw new ManagedError(409, '本场归因付费已达到目标次数。');
  return {room, account, day, ...linked, reports, basis, reached: spent || achieved, fullControl};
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
  const {room, account, day, spentAccounts, reports, dailyReports, basis, reached, fullControl} = roomEvidence(view, grant, at, prior);
  const groups = new Map();
  const rows = grant.targets.map(row => inspectObject(view, account, grant, row, at, groups));
  const identity = JSON.stringify([day, room.roomId, room.anchorId, room.awemeId, room.startedAt,
    adBinding(room), rows.map(row => row.projectId)]);
  const {count: paidCount, spendFen: sessionSpendFen, through: paidAt} = basis;
  const spendAt = paidAt;
  const unchanged = prior?.identity === identity && prior.sessionSpendFen === sessionSpendFen;
  const spendSince = unchanged ? prior.spendSince : spendAt;
  const canIncrease = fullControl && adGrowthAllowed(basis, grant) && dailyReportsAllowGrowth(dailyReports, prior, view.asOf);
  const objects = rows.map((row, offset) => {
    const target = grant.targets[offset];
    const values = {序号: offset + 1, 类型: labels[target.edition], 已开启: row.enabled, 父项目开启: row.parentEnabled,
      当日消耗分: row.spendFen};
    const limit = adjustmentLimit(target);
    if (limit) {
      const increasing = limit.to > limit.from;
      const name = adjustmentNames[limit.field];
      if (increasing && !permitsManagedIncrease(grant, limit.field, at)) {
        throw new ManagedError(409, '上调' + name + '须先取得整场放量授权并核实剩余额度。');
      }
      if (increasing && !canIncrease) {
        if (!fullControl) throw new ManagedError(409, '上调' + name + '须核实本场全部关联广告户的调控权限。');
        throw new ManagedError(409, '上调' + name + '须有同期核实的正消耗和归因付费，且付费成本不超过目标。');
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
    目标付费成本分: grant.targetCostFen, 目标付费次数: grant.targetOrders, 本场关联广告户数: room.accountIds.length,
    本场消耗分: sessionSpendFen, 本场归因付费次数: paidCount, 本场付费成本分: basis.costFen,
    核算起始时间毫秒: basis.from, 核算截止时间毫秒: paidAt, 最早采样时间毫秒: basis.firstAt,
    采样距今毫秒: at - paidAt, 当前消耗首次观测距今毫秒: at - spendSince, 当日授权对象: objects,
  });
  const baseline = {identity, context: managedContext(view, room), rows, canIncrease, paidAt, paidCount, sessionSpendFen, spendAt, spendSince, spentAccounts, reports, basis,
    observedAt: room.observedAt, detailAt: account.detailAt, asOf: view.asOf, directoryAt: view.health.directoryAt, dailyReports};
  const totals = [sessionSpendFen, paidCount];
  const readings = JSON.stringify([totals, waiting,
    objects.map(row => row.调控观察 && [row.允许开启, row.允许暂停, row.允许单次调整金额, row.允许单次调幅,
      row.调控观察.map(item => [item.操作, item.观察截止毫秒, item.已覆盖, item.同期干扰])]),
    rows.map(row => [row.enabled, row.parentEnabled, row.spendFen, row.paid, row.budgetReached, row.growth.settings])]);
  return {room, baseline, groups, objects, input, readings, totals, canIncrease, reached, waiting};
}

const context = '根据目标付费成本与目标付费次数判断，金额单位为分。本场消耗和归因付费次数按同一时段核算，覆盖全部关联广告户。'
  + '本场付费成本四舍五入到分，消耗或付费次数为零时不推算均价。禁止把本场归因付费分摊到单个广告或单个户。'
  + '对象数据为北京时间当日累计，只供核对广告状态，不得替代本场指标。任务与父项目指标重叠，禁止相加。证据不足时维持。禁止提出其他操作。'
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
