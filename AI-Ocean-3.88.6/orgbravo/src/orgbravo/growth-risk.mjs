import {createHash} from 'node:crypto';
import {readTransaction} from '../runtime/transaction.mjs';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {validatedCostBasis} from './cost-basis.mjs';
import {checkGrowth, normalizeGrowth} from './growth-authorization.mjs';
import {managedChange} from './managed-limits.mjs';
import {deductibleSpend, growthBudgetAvailable, isAmountFen, isRateGrant} from './operations-evidence.mjs';
import {chargeAt, countsAsCharge} from './receipt-state.mjs';
import {hasFields, isAccountId, isAccountList, isFingerprint} from './server-config.mjs';

const ageMs = 120_000;
const count = value => Number.isSafeInteger(value) && value >= 0;
const time = value => count(value) && value > 0 && value <= 8.64e15;
const totals = () => ({budgetFen: 0, bidFen: 0});
const valid = row => count(row?.budgetFen) && count(row?.bidFen);
const finiteMode = mode => mode === 'BUDGET_MODE_DAY' || mode === 'BUDGET_MODE_TOTAL';
const unavailable = () => ({receipts: null, usedBudgetIncreases: null});
const key = (accountId, edition, id, projectId) =>
  createHash('sha256').update([accountId, edition, id, projectId].join('/')).digest('hex');
const digest = (...parts) => createHash('sha256').update(JSON.stringify(['orgbravo', ...parts])).digest('hex');
const scopeKey = ({roomId, startedAt, awemeId, accountIds}) => digest(roomId, startedAt, awemeId, accountIds.toSorted());
const limits = ['maxRoomSpendFen', 'maxAccountRiskFen', 'maxIncreaseFen', 'maxRoomIncreaseFen', 'maxAccountIncreaseFen'];

export {deductibleSpend};

export function remainingBudget(row) {
  const spent = deductibleSpend(row);
  return spent !== null && isAmountFen(row.budgetFen) && row.spendFen < row.budgetFen ? row.budgetFen - spent : 0;
}

// 仅抵扣场次或账户采样时点以前已读到的广告消耗，避免广告明细先更新时释放额度。
export function spendAtReport(adAt, spendFen, reportAt, prior, priorCoveredFen) {
  if (adAt <= reportAt) return spendFen;
  const previous = deductibleSpend(prior);
  if (!time(prior?.adAt) || prior.adAt > adAt || previous === null || beijingDay(prior.adAt) !== beijingDay(adAt)) return 0;
  const covered = prior.adAt <= reportAt ? previous : priorCoveredFen;
  return count(covered) ? Math.min(covered, previous, spendFen) : 0;
}

const charges = `SELECT accountId,deviceId,owner,plan,state,step,createdAt,observedAt,
    CASE WHEN owner GLOB 'creation:*' THEN observed END AS creation,${chargeAt} AS chargedAt FROM td_control_receipt
  WHERE (${countsAsCharge} OR (sentAt IS NULL AND state IN ('granted','checking') AND expiresAt>? AND revokedAt IS NULL))
    AND (json_extract(plan,'$.target.roomId')=? OR accountId IN (SELECT value FROM json_each(?))
      AND (sentAt IS NULL OR state='pending' OR ${chargeAt}>=? OR observedAt>=?))`;

function closedCreation(row, {source, grantId, target, identity, template, layers, original}, at) {
  const reference = id => typeof id === 'string' && /^[A-Za-z0-9._-]{1,128}$/u.test(id);
  if (source !== 'managed' || !reference(grantId) || !reference(template?.templateId) ||
      !isFingerprint(template.fingerprint) || !isAmountFen(template.budgetFen) ||
      template.bidFen !== null && !isAmountFen(template.bidFen) ||
      !hasFields(target, ['roomId', 'accountId', 'edition'], []) || target.accountId !== row.accountId ||
      !isAccountId(target.roomId) || !['standard', 'marketing'].includes(target.edition) ||
      identity?.company !== 'orgbravo' || !isAccountId(identity.anchorId) || !identity.awemeId ||
      identity.awemeId !== template.awemeId || Object.entries(target).some(([key, value]) => identity[key] !== value) ||
      !Array.isArray(original) || !Array.isArray(layers) || layers[0] !== 'project' ||
      ![identity.startedAt, row.createdAt, row.chargedAt, row.observedAt].every(time) ||
      identity.startedAt > row.createdAt || row.createdAt > row.chargedAt || row.chargedAt > row.observedAt || row.observedAt > at) return false;
  const unit = target.edition === 'marketing';
  if (layers.length !== (unit ? 2 : 1) || unit && layers[1] !== 'promotion') return false;
  const result = JSON.parse(row.creation);
  if (!result || result.enabled != null && result.enabled !== false) return false;
  if (row.state === 'skipped') return row.step === 1 && hasFields(result, ['createStatus'], []) && result.createStatus === 'failed';
  const fresh = id => isAccountId(id) && !original.includes(id);
  if (!fresh(result.projectId)) return false;
  if (row.state === 'partial') return unit && row.step === 1 && result.promotionId === null;
  return row.state === 'verified' && row.step === layers.length &&
    (unit ? fresh(result.promotionId) && result.projectId !== result.promotionId : result.promotionId === null);
}

function increase({target, before, source, guard, growthIncreaseFen}) {
  if (Object.hasOwn(target, 'enabled')) {
    if (target.enabled === false || before?.enabled === true) return {field: 'budgetFen', delta: 0};
    const amount = growthIncreaseFen ?? (source === 'trial' ? guard?.budgetFen : null);
    return {field: 'budgetFen', delta: isAmountFen(amount) ? amount : null};
  }
  const {field, from, to} = managedChange(target, before);
  return {field, delta: isAmountFen(from) && isAmountFen(to) ? Math.max(0, to - from) : null};
}

function commitment({target, before, identity, source, original, guard}, row, at) {
  if (!Object.hasOwn(target, 'enabled') && !Object.hasOwn(target, 'budgetFen')) return;
  const verifiedAt = row.state === 'verified' ? row.observedAt : null;
  if (row.state === 'verified' && (!time(verifiedAt) || verifiedAt > at)) return null;
  if (time(verifiedAt) && verifiedAt <= at - ageMs) return;
  const {edition, id} = target;
  const projectId = identity?.projectId ?? before?.projectId ?? (edition === 'standard' ? id : null);
  if (!isAccountId(projectId) || before?.projectId !== undefined && before.projectId !== projectId ||
      (edition === 'standard') !== (id === projectId)) return null;
  const task = edition === 'task';
  const activation = before?.activation;
  let budgetFen = 0;
  if (task && target.enabled !== false) {
    // 任务与父项目共用一份预算，在途操作按原父项目归集。
    const mode = before?.parentBudgetMode ?? activation?.parentBudgetMode ?? original?.parent?.budgetMode;
    if (!finiteMode(mode)) return null;
    budgetFen = before?.parentBudgetFen ?? activation?.parentBudgetFen ?? original?.parent?.budgetFen;
  } else if (target.enabled === true) {
    if (source !== 'trial' && !finiteMode(activation?.budgetMode)) return null;
    budgetFen = source === 'trial' ? guard?.budgetFen : activation?.budgetFen;
  } else if (Object.hasOwn(target, 'budgetFen')) {
    if (!isAmountFen(target.budgetFen) || !isAmountFen(before?.budgetFen)) return null;
    budgetFen = Math.max(target.budgetFen, before.budgetFen);
  }
  if (target.enabled !== false && !isAmountFen(budgetFen)) return null;
  const owner = task ? key(row.accountId, 'standard', projectId, projectId) : key(row.accountId, edition, id, projectId);
  return {key: owner, verifiedAt, budgetFen};
}

export function growthUsage(db, input) {
  return readTransaction(db, () => readUsage(db, input));
}

function readUsage(db, {roomId, startedAt, accountIds, awemeId, at, principal, leaseId}) {
  if (!isAccountId(roomId) || !time(startedAt) || !time(at) || startedAt > at ||
      !isAccountList(accountIds) || !accountIds.length) return unavailable();
  const day = beijingDay(at), midnight = beijingMidnight(day);
  const today = new Map(accountIds.map(id => [id, totals()]));
  const accounts = Object.fromEntries(accountIds.map(id => [id, {...totals(), commitments: []}]));
  const room = totals();
  let usedBudgetIncreases = 0;
  for (const row of db.prepare(charges).iterate(at, roomId, JSON.stringify(accountIds), midnight, at - ageMs)) {
    const {accountId, chargedAt} = row;
    const plan = JSON.parse(row.plan);
    if (row.owner.startsWith('creation:')) {
      if (!closedCreation(row, plan, at)) return unavailable();
      continue;
    }
    const {source, target, identity} = plan;
    if (target?.accountId !== accountId || !isAccountId(target.id) || !['standard','marketing','task'].includes(target.edition) ||
        identity?.company !== undefined && identity.company !== 'orgbravo' ||
        identity && Object.entries(target).some(([field, value]) => Object.hasOwn(identity, field) && identity[field] !== value)) {
      return unavailable();
    }
    const sameRoom = target.roomId === roomId && (identity?.startedAt == null || identity.startedAt === startedAt);
    const visible = sameRoom && identity?.company === 'orgbravo' && identity.accountId === accountId &&
      identity.startedAt === startedAt && awemeId && identity.awemeId === awemeId;
    const daily = chargedAt === null || chargedAt >= midnight || row.state === 'pending';
    const account = accounts[accountId];
    if (chargedAt === null && account && visible && source === 'managed' &&
        (leaseId != null ? plan.leaseId === leaseId : principal && row.deviceId === principal)) continue;
    const held = commitment(plan, row, at);
    if (sameRoom && !account && (held !== undefined || chargedAt === null || row.state === 'pending')) return unavailable();
    if (account) {
      if (held === null || held && !visible) account.unconfirmed = true;
      else if (held) account.commitments.push(held);
      if ((chargedAt === null || row.state === 'pending') &&
          (Object.hasOwn(target, 'bidFen') || Object.hasOwn(target, 'rate'))) account.pendingBid = true;
    }
    if (!sameRoom && !daily || !['managed', 'trial'].includes(source)) continue;
    let change;
    try { change = increase(plan); }
    catch { return unavailable(); }
    const {field, delta} = change;
    if (!count(delta)) return unavailable();
    if (sameRoom) {
      room[field] += delta;
      if (account) account[field] += delta;
      if (delta && Object.hasOwn(target, 'budgetFen')) usedBudgetIncreases++;
    }
    if (account && daily) today.get(accountId)[field] += delta;
  }
  const latest = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='td_center_point'").get() &&
    db.prepare("SELECT lastAt,fen,peak FROM td_center_point WHERE accountId=? AND scope='' AND day=? ORDER BY at DESC LIMIT 1");
  for (const [id, daily] of today) {
    const cost = latest?.get(id, day);
    if (latest && (!cost || cost.lastAt > at || !count(cost.fen) || cost.fen !== cost.peak)) accounts[id].unconfirmed = true;
    else if (cost) accounts[id].costSample = digest(id, cost.lastAt, cost.fen);
    for (const field of ['budgetFen', 'bidFen']) accounts[id][field] = Math.max(accounts[id][field], daily[field]);
    if (!valid(accounts[id])) return unavailable();
  }
  if (!valid(room)) return unavailable();
  const receipts = {roomId, startedAt, at, room, accounts};
  if (awemeId) receipts.scope = scopeKey({roomId, startedAt, awemeId, accountIds});
  return {receipts, usedBudgetIncreases};
}

function exposure(account, room, usage, fresh, roomOnly, prior) {
  const {accountId, detail, detailAt, costFen} = account;
  if (account.budgetCoverage !== 'confirmed') return {reason: '尚未确认广告户的全部在投预算，无法核对账户总风险。'};
  if (usage?.unconfirmed) return {reason: '关联广告户的当日消耗或在途操作未核实。'};
  if (!valid(usage) || !Array.isArray(usage.commitments) ||
      [account, detail].some(row => row?.company !== undefined && row.company !== 'orgbravo' ||
        row?.accountId !== undefined && row.accountId !== accountId) ||
      account.stale !== false || account.detailOmitted ||
      account.detailPartial || detail?.partial !== false || detail.truncated || !count(costFen) ||
      usage.costSample !== undefined && usage.costSample !== digest(accountId, account.costAt, costFen) ||
      !fresh(detailAt) || !fresh(account.costAt) || !fresh(account.metricsAt ?? detailAt) ||
      (account.metricsAt ?? detailAt) < detailAt) return null;
  const held = new Map();
  for (const entry of usage.commitments) {
    if (!isFingerprint(entry?.key) || !count(entry.budgetFen) || entry.verifiedAt !== null && !time(entry.verifiedAt)) return null;
    if (entry.verifiedAt !== null && entry.verifiedAt < detailAt) continue;
    held.set(entry.key, Math.max(entry.budgetFen, held.get(entry.key) ?? 0));
  }
  const ads = new Map(), parents = new Map();
  const report = room.spendByAccount.find(row => row.accountId === accountId);
  const adAt = account.metricsAt ?? detailAt;
  let dailySpend = 0, accountHeld = 0, costHeld = 0, roomHeld = 0, otherRisk = 0;
  for (const edition of ['standard','marketing','task']) {
    const rows = detail[edition === 'task' ? 'tasks' : edition];
    if (!Array.isArray(rows)) return null;
    for (const row of rows) {
      if (!isAccountId(row?.id) || !isAccountId(row.projectId) || ads.has(edition + '/' + row.id) ||
          typeof row.enabled !== 'boolean' || (edition === 'standard') !== (row.id === row.projectId) ||
          row.accountId !== undefined && row.accountId !== accountId ||
          row.company !== undefined && row.company !== 'orgbravo') return null;
      ads.set(edition + '/' + row.id, row);
      const spent = deductibleSpend(row);
      if (spent === null && (edition !== 'task' || Object.hasOwn(row, 'deductibleSpendFen'))) return null;
      if (edition === 'task') {
        const parent = ads.get('standard/' + row.projectId);
        if (row.enabled && (!parent || row.awemeId != null && row.awemeId !== parent.awemeId)) return null;
        continue;
      }
      if (edition === 'marketing') {
        if (typeof row.parentEnabled !== 'boolean' || parents.has(row.projectId) &&
            parents.get(row.projectId) !== row.parentEnabled) return null;
        parents.set(row.projectId, row.parentEnabled);
      }
      // 调账后各对象的历史峰值可能来自不同轮次。明细按本轮实报汇总，整户峰值由日报单独兜底。
      dailySpend += spent;
      if (row.awemeId && row.awemeId !== room.awemeId) otherRisk += spent;
      const hash = held.size ? key(accountId, edition, row.id, row.projectId) : null;
      const reserved = held.get(hash);
      held.delete(hash);
      if (reserved === undefined && (!row.enabled || row.parentEnabled === false)) continue;
      if (!row.awemeId || reserved !== undefined && row.awemeId !== room.awemeId) return null;
      if (row.budgetMode === 'BUDGET_MODE_INFINITE') return {reason: '在投或在途广告设为不限预算，无法核实剩余可消耗金额。'};
      if (!finiteMode(row.budgetMode)) return {reason: '在投或在途广告的预算模式缺失或无效。'};
      if (!isAmountFen(row.budgetFen)) return {reason: '在投或在途广告的预算金额缺失或无效。'};
      const budget = Math.max(row.budgetFen, reserved ?? 0);
      const amount = Math.max(0, budget - spent);
      accountHeld += amount;
      const previous = prior.find(item => item?.accountId === accountId && item.edition === edition && item.id === row.id);
      if (previous && (!time(previous.adAt) || previous.adAt < room.startedAt || previous.adAt > adAt || deductibleSpend(previous) === null ||
          previous.spendFen > row.spendFen || previous.adAt === adAt &&
          (previous.spendFen !== row.spendFen || deductibleSpend(previous) !== spent))) return null;
      const costSpend = spendAtReport(adAt, spent, account.costAt, previous, previous?.costSpendFen);
      costHeld += Math.max(0, budget - costSpend);
      if (row.awemeId !== room.awemeId) {
        otherRisk += amount;
        continue;
      }
      const roomSpend = spendAtReport(adAt, spent, report.at, previous, previous?.coveredSpendFen);
      roomHeld += Math.max(0, budget - roomSpend);
    }
  }
  const risk = Math.max(dailySpend + accountHeld, costFen + costHeld, roomOnly ? 0 : report.fen + roomHeld + otherRisk);
  if (held.size) return {reason: '在途操作未能匹配本户本场的广告或父项目，暂不释放预算。'};
  if (!count(risk) || !count(roomHeld)) return null;
  return {ads, risk, roomHeld};
}

function risks(view, room, receipts, history, at, autonomous) {
  if (!time(at) || !time(view?.asOf) || view.asOf > at || view.company !== 'orgbravo' || view.demo ||
      room?.status !== 'LIVING' || room.endedAt !== null || !isAccountList(room.accountIds) ||
      room.corrected || room.reportRegressed || room.dataIssue === 'coverage' || room.overlap ||
      !Array.isArray(view.accounts) || !valid(receipts?.room) || !receipts.accounts ||
      receipts.roomId !== room.roomId || receipts.startedAt !== room.startedAt ||
      (autonomous || receipts.scope !== undefined) && receipts.scope !== scopeKey(room) ||
      !hasFields(receipts.accounts, room.accountIds, []) ||
      !time(receipts.at) || receipts.at > at || at - receipts.at >= ageMs) return null;
  const day = beijingDay(at);
  const fresh = value => time(value) && value >= room.startedAt && value <= view.asOf && at - value < ageMs && beijingDay(value) === day;
  if (!fresh(room.observedAt) || beijingDay(receipts.at) !== day) return null;
  if (room.spendCoverage !== 'confirmed' || !validatedCostBasis(room, at) ||
      !room.spendByAccount.every(report => fresh(report.at))) return null;
  const roomSpendFen = room.sessionSpendFen, roomOnly = false;
  const accounts = new Map(view.accounts.map(row => [row?.accountId, row]));
  if (accounts.size !== view.accounts.length) return null;
  const active = new Map();
  const latest = Array.isArray(history) && history.at(-1);
  if (latest && (!count(latest.spendFen) || latest.spendFen > roomSpendFen)) return null;
  const prior = Array.isArray(latest?.objects) ? latest.objects : [];
  let roomRiskFen = roomSpendFen, highest = 0;
  for (const id of room.accountIds) {
    const account = accounts.get(id);
    if (autonomous && receipts.accounts[id]?.pendingBid) return {reason: '关联广告户仍有在途出价或溢价调整，待回读后再核对。'};
    const reading = account && exposure(account, room, receipts.accounts[id], fresh, roomOnly, prior);
    if (!reading || reading.reason) return reading ?? null;
    roomRiskFen += reading.roomHeld;
    highest = Math.max(highest, reading.risk);
    active.set(id, reading);
  }
  return count(roomRiskFen) ? {roomSpendFen, roomRiskFen, active, highest} : null;
}

export function roomExposure(view, room, receipts, history, at, autonomous) {
  const state = risks(view, room, receipts, history, at, autonomous);
  return state?.reason ? null : state;
}

function action(target, before, ads, room, growth) {
  const {edition, id} = target;
  const ad = ads.get(edition + '/' + id);
  const parent = edition === 'task' && ad && ads.get('standard/' + ad.projectId);
  const fields = ['enabled','budgetFen','bidFen','rate'].filter(name => Object.hasOwn(target, name));
  const [field] = fields;
  if (!ad || fields.length !== 1 || !hasFields(target, ['roomId', 'accountId', 'edition', 'id', field], []) ||
      !isAccountId(id) || !before || before[field] !== ad[field] || target.roomId !== room.roomId ||
      (ad.awemeId ?? parent?.awemeId) !== room.awemeId || !growthBudgetAvailable({row: ad, parent, edition}) ||
      edition === 'task' && (!parent?.enabled || parent.awemeId !== room.awemeId) || ad.parentEnabled === false) return null;
  if (field === 'enabled') {
    if (growth.allowEnable !== true || target.enabled !== true || ad.enabled !== false) return null;
    const left = remainingBudget(ad);
    const delta = parent ? Math.min(left, remainingBudget(parent)) : left;
    return isAmountFen(delta) ? {field: 'budgetFen', delta} : null;
  }
  if (ad.enabled !== true || field === 'bidFen' && growth.allowBid !== true ||
      field === 'rate' && (growth.allowRate !== true || !parent || parent.bidFen !== before.parentBidFen ||
        before.bidFen !== ad.bidFen || target.rate <= ad.rate ||
        !isRateGrant({edition, id, rateLimit: {from: ad.rate, to: target.rate}}))) return null;
  const {field: amount, from, to} = managedChange(target, before);
  return isAmountFen(from) && isAmountFen(to) && to > from ? {field: amount, delta: to - from} : null;
}

const blocked = reason => ({allowed: false, remainingFen: 0, reason, roomSpendFen: null, roomRiskFen: null,
  accountRiskFen: null, roomIncreaseFen: null, accountIncreaseFen: null, increaseFen: null});

function autonomousTerms(growth, room, at) {
  if (growth.autonomous !== true || !time(at)) return false;
  try {
    if (Object.hasOwn(growth, 'issuedAt')) {
      const {roomId, startedAt, anchorId, awemeId, accountIds} = room;
      checkGrowth(growth, {...growth, roomId, startedAt, anchorId, awemeId, accountIds, at});
    } else {
      normalizeGrowth(growth);
      if (growth.expiresAt - at > 12 * 3_600_000 || beijingDay(growth.expiresAt - 1) !== beijingDay(at)) return false;
    }
    return true;
  } catch { return false; }
}

function yuan(fen) {
  const amount = Math.max(0, fen);
  return Math.floor(amount / 100) + '.' + String(amount % 100).padStart(2, '0') + ' 元';
}

const unavailableRisk = reason => ({reason, assess: () => blocked(reason)});

function roomShortage({roomSpendFen, roomRiskFen}, limit, required) {
  const afterSpend = limit - roomSpendFen;
  if (afterSpend < required) {
    return '本场总额 ' + yuan(limit) + '，已消耗 ' + yuan(roomSpendFen) + '，余额 ' + yuan(afterSpend) + '，不足以放量。';
  }
  if (limit - roomRiskFen < required) {
    return '本场总额 ' + yuan(limit) + '，已消耗 ' + yuan(roomSpendFen) + '，在投和在途剩余预算占用 ' +
      yuan(roomRiskFen - roomSpendFen) + '，可用余额 ' + yuan(limit - roomRiskFen) + '。';
  }
  return null;
}

export function growthRiskReview({view, room, growth, receipts, history, at}) {
  if (!growth || !limits.every(name => isAmountFen(growth[name])) || !time(growth.expiresAt) || growth.expiresAt <= at ||
      (Object.hasOwn(growth, 'autonomous') || Object.hasOwn(growth, 'allowBudget')) && !autonomousTerms(growth, room, at) ||
      growth.plannedEndAt !== undefined && (!time(growth.plannedEndAt) || growth.plannedEndAt <= at)) {
    return unavailableRisk('本场放量授权或金额上限无效。');
  }
  const state = risks(view, room, receipts, history, at, growth.autonomous === true);
  if (!state || state.reason) return unavailableRisk(state?.reason ?? '本场消耗、关联广告户预算或在途额度未核实。');
  const {roomSpendFen, roomRiskFen, active, highest} = state;
  const roomLeft = growth.maxRoomSpendFen - roomRiskFen;
  const exceeded = highest > growth.maxAccountRiskFen ?
    '关联广告户总风险最高为 ' + yuan(highest) + '，超出单户上限 ' + yuan(growth.maxAccountRiskFen) + '。' : null;
  function assess({target, before, accountRoomRemainingFen}) {
    if (growth.allowBudget === false && target && Object.hasOwn(target, 'budgetFen')) {
      return blocked('本场仅授权提价，不能增加预算。');
    }
    const account = active.get(target?.accountId);
    let change;
    try { change = account && action(target, before, account.ads, room, growth); }
    catch { change = null; }
    if (!change) return blocked('放量对象、原值或动作额度未核实。');
    const {field, delta: increaseFen} = change;
    const roomIncreaseFen = receipts.room[field], accountIncreaseFen = receipts.accounts[target.accountId][field];
    const riskLeft = growth.maxAccountRiskFen - account.risk;
    const accountRoomLeft = accountRoomRemainingFen === undefined ? Infinity :
      count(accountRoomRemainingFen) ? accountRoomRemainingFen - account.roomHeld : 0;
    const expands = growth.autonomous === true || field === 'budgetFen' && target.edition !== 'task';
    const balance = Math.min(roomLeft, riskLeft, accountRoomLeft);
    const capacity = highest > growth.maxAccountRiskFen || balance <= 0 ? 0 : expands ? balance : Infinity;
    const roomIncreaseLeft = growth.maxRoomIncreaseFen - roomIncreaseFen;
    const accountIncreaseLeft = growth.maxAccountIncreaseFen - accountIncreaseFen;
    const remainingFen = Math.max(0, Math.min(capacity, growth.maxIncreaseFen, roomIncreaseLeft, accountIncreaseLeft));
    const required = expands ? increaseFen : 1;
    let reason = roomShortage(state, growth.maxRoomSpendFen, required);
    if (!reason && riskLeft < required) {
      reason = '本户总风险 ' + yuan(account.risk) + '，单户上限 ' + yuan(growth.maxAccountRiskFen) + '，余额 ' + yuan(riskLeft) + '。';
    }
    if (!reason && accountRoomLeft < required) {
      reason = '本户本场限额扣除在投和在途剩余预算 ' + yuan(account.roomHeld) + ' 后，余额 ' + yuan(accountRoomLeft) + '。';
    }
    reason ??= exceeded;
    if (!reason && increaseFen > remainingFen) {
      const label = remainingFen === growth.maxIncreaseFen ? '单次上调上限' :
        roomIncreaseLeft <= accountIncreaseLeft ? '本场累计上调余额' : '本户累计上调余额';
      reason = label + '为 ' + yuan(remainingFen) + '，本次需上调 ' + yuan(increaseFen) + '。';
    }
    const unit = target.edition === 'marketing' && Object.hasOwn(target, 'budgetFen');
    const allowed = increaseFen <= remainingFen && (!unit || increaseFen >= 10_000);
    if (unit && Math.min(increaseFen, remainingFen) < 10_000) {
      reason = (reason ?? '') + '标准版单元单次上调预算至少需要 100 元。';
    }
    return {allowed, remainingFen, reason, roomSpendFen, roomRiskFen, accountRiskFen: account.risk,
      roomIncreaseFen, accountIncreaseFen, increaseFen};
  }
  return {assess, reason: roomShortage(state, growth.maxRoomSpendFen, 1) ?? exceeded};
}

export function growthRiskEvaluator(input) {
  return growthRiskReview(input).assess;
}

export function growthRisk({view, room, growth, receipts, history, target, before, at, accountRoomRemainingFen}) {
  return growthRiskEvaluator({view, room, growth, receipts, history, at})({target, before, accountRoomRemainingFen});
}
