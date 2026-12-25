import {isDeepStrictEqual as equal} from 'node:util';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {ControlError} from './control-evidence.mjs';
import {isAmountFen, managedObject, managedOptions, managedReadings, matches, operationPlan, readEvidence} from './operations-evidence.mjs';
import {requireControlDirectory} from './operations-evidence.mjs';
import {breach, messages, settings} from './risk.mjs';
import {checkRequest, count, denied, fail, invalid} from './safety-common.mjs';
import {finiteBudget} from './safety-guard.mjs';
import {growthUsage, remainingBudget, roomExposure} from './growth-risk.mjs';
import {switchWindowMs} from './safety-execution.mjs';
import {isFingerprint} from './server-config.mjs';

export const stopLeadMs = switchWindowMs + 15_000;
const blocked = () => fail(409, '试投对象、额度、授权或核算依据已变化，请刷新后重新确认。');
const requestFields = ['roomId', 'accountId', 'edition', 'id', 'projectId', 'budgetFen', 'limitFen', 'durationMinutes', 'enabled'];

export function trialTerms(body, trialId, createdAt) {
  checkRequest(body, requestFields, []);
  const {roomId, accountId, id, projectId, edition, budgetFen, limitFen, durationMinutes} = body;
  if (!['standard', 'marketing', 'task'].includes(edition) || (edition === 'standard') !== (id === projectId) ||
      [accountId, id, projectId].some(value => BigInt(value) > 9223372036854775807n) ||
      body.enabled !== true || durationMinutes < 2 || !isAmountFen(budgetFen) || !isAmountFen(limitFen) ||
      budgetFen > limitFen) invalid();
  const expiresAt = createdAt + durationMinutes * 60_000;
  if (beijingDay(createdAt) !== beijingDay(expiresAt)) fail(409, '试投授权不能跨越北京时间零点。');
  return {grantId: trialId, createdAt, expiresAt, budgetFen, limitFen, roomId};
}

export function checkTrialRights(ctx, deviceId, accountId, guard, at) {
  ctx.permission(deviceId, accountId, 'trial');
  const rights = ctx.scope(deviceId);
  const {createdAt, expiresAt, limitFen} = guard;
  if (at < createdAt || at >= expiresAt || ctx.projectPolicy?.tenant !== 'orgalpha' ||
      !isFingerprint(ctx.projectPolicy.policyVersion) || !ctx.projectPolicy.controlAccountIds?.includes(accountId) ||
      !rights.trialEnabled || limitFen > rights.coldTrial.maxBudgetFen ||
      expiresAt - createdAt > rights.coldTrial.maxDurationMinutes * 60_000 ||
      expiresAt > (rights.expiresAt ?? Infinity)) denied();
  return rights;
}

function noOrderRemaining(limit, state) {
  if (limit === undefined) return Infinity;
  if (!count(limit) || !count(state?.baseFen) || state.baseFen > state.roomSpendFen) blocked();
  return limit - (state.roomSpendFen - state.baseFen);
}

function linkedRemaining(ctx, view, roomId, accountId, at) {
  const policy = ctx.policy(accountId);
  if (!policy || policy.roomId !== roomId || policy.createdAt > at || policy.expiresAt <= at) return Infinity;
  const {noOrderSpendFen} = JSON.parse(policy.limits);
  if (noOrderSpendFen === undefined) return Infinity;
  const {state} = ctx.sample(view, policy, JSON.parse(policy.sample), at);
  return noOrderRemaining(noOrderSpendFen, state);
}

function roomBudget(ctx, {view, read, previous}, {accountId, roomId, edition, id}, at) {
  const room = view.rooms.find(item => item.roomId === roomId);
  const {accountIds, startedAt, awemeId} = room;
  const budgetTimes = {};
  let noOrderLeft = Infinity;
  const accounts = accountIds.map(key => {
    const current = key === accountId ? view : read(key);
    if (current.company !== view.company || current.asOf !== view.asOf || current.health.detailTruncated ||
        !equal(current.rooms.find(item => item.roomId === roomId), room)) blocked();
    const account = current.accounts.find(item => item.accountId === key);
    if (account?.budgetCoverage !== 'confirmed' || !account.detail || account.detailOmitted) {
      fail(409, '无法核实本场所有关联户的在投广告预算覆盖情况。');
    }
    const {detailAt, costAt} = account;
    const metricsAt = account.metricsAt ?? detailAt;
    const prior = previous?.budgetTimes?.[key];
    if (prior && (detailAt < prior.detailAt || metricsAt < prior.metricsAt || costAt < prior.costAt)) blocked();
    budgetTimes[key] = {detailAt, metricsAt, costAt};
    if (key !== accountId) {
      noOrderLeft = Math.min(noOrderLeft, linkedRemaining(ctx, current, roomId, key, at));
      return account;
    }
    if (edition === 'task') return account;
    // 把拟开启对象和在途回执按同一对象合并，任务仍由已开启的父项目覆盖。
    const {detail} = account;
    const rows = detail[edition].map(row => row.id === id ? {...row, enabled: true} : row);
    return {...account, detail: {...detail, [edition]: rows}};
  });
  const {receipts} = growthUsage(ctx.db, {roomId, accountIds, startedAt, awemeId, at});
  const risk = roomExposure({...view, accounts}, room, receipts, [], at, false);
  if (!risk) fail(409, '本场关联广告户的预算、消耗或在途操作无法核实，不能继续试投。');
  const roomHeldFen = risk.roomRiskFen - risk.roomSpendFen;
  return {budgetTimes, noOrderLeft, commitments: {roomHeldFen, accountHeldFen: risk.active.get(accountId).roomHeld}};
}

function checkCapacity(ctx, roomLimit, inspection, target, at, guard) {
  const {policy, state} = inspection;
  const roomCap = roomLimit.get(target.roomId, at, at).amount;
  const limits = policy && JSON.parse(policy.limits);
  const {roomSpendFen, accountSpendFen, since} = state;
  if (!count(accountSpendFen) || !count(roomSpendFen)) blocked();
  const issue = limits && breach(state, limits);
  if (issue) fail(409, messages[issue]);
  if (roomCap != null && roomSpendFen >= roomCap) fail(409, messages.roomLimit);
  if (guard && limits && guard.expiresAt > (since ?? at) + limits.noOrderMinutes * 60_000) {
    fail(409, '剩余无单观察时长不足以覆盖试投授权。');
  }
  const {budgetTimes, noOrderLeft, commitments} = roomBudget(ctx, inspection, target, at);
  const roomLeft = Math.min((roomCap ?? Infinity) - roomSpendFen, noOrderLeft, noOrderRemaining(limits?.noOrderSpendFen, state));
  const accountLeft = (limits?.accountLimitFen ?? Infinity) - accountSpendFen;
  if (guard && guard.limitFen > Math.min(roomLeft, accountLeft) ||
      commitments.roomHeldFen > roomLeft || commitments.accountHeldFen > accountLeft) {
    fail(409, '本场现有在投广告、在途操作和本次试投的预算超过剩余风控额度。');
  }
  Object.assign(state, {budgetTimes, commitments});
}

function inspect(ctx, key, guard, prior, at) {
  const {deviceId, accountId, roomId} = key;
  const rights = checkTrialRights(ctx, deviceId, accountId, guard, at);
  const policy = ctx.policy(accountId);
  if (policy && (policy.deviceId !== deviceId || policy.roomId !== roomId || policy.createdAt > at ||
      policy.expiresAt < guard.expiresAt) || !policy && rights.requiresPolicy) blocked();
  const batch = ctx.monitoringSnapshot?.(deviceId, rights.accountIds);
  const read = id => batch ? batch(id, true) : ctx.snapshot(deviceId, rights.accountIds, id, {monitoring: true});
  const view = read(accountId);
  requireControlDirectory(view, roomId, at);
  const previous = prior ?? (policy && JSON.parse(policy.sample));
  const {state, code} = ctx.sample(view, key, previous, at);
  if (!state) fail(409, messages[code] ?? messages.stale);
  if (!ctx.permitted(accountId, state.identity.awemeId)) denied();
  if (state.counters.paidCount !== 0) fail(409, '本场已有归因付费，停止试投并核查原广告，不自动加量。');
  if (state.counters.spendFen !== state.roomSpendFen) blocked();
  const account = view.accounts.find(item => item.accountId === accountId);
  if (account?.budgetCoverage !== 'confirmed') fail(409, '无法核实本户全部在投广告的预算覆盖情况。');
  return {view, read, state, previous, policy, detail: account.detail};
}

export function openingPlan(ctx, roomLimit, key, guard, prior, at) {
  const {accountId, roomId, edition, id, projectId} = key;
  if (at >= guard.expiresAt - stopLeadMs) blocked();
  const inspection = inspect(ctx, key, guard, prior, at);
  const {view, detail, state} = inspection;
  const target = {accountId, roomId, edition, id, enabled: true};
  let operation;
  try { operation = operationPlan(view, target, 'trial', at); }
  catch (error) {
    if (error instanceof ControlError && error.status === 400) fail(409, error.message);
    throw error;
  }
  const {identity, before, layers} = operation;
  const object = managedObject(detail, identity);
  const {row, parent} = object;
  if (identity.projectId !== projectId || before.enabled || before.parentEnabled === false ||
      layers.length !== 1 || row.budgetFen !== guard.budgetFen ||
      (edition === 'task' ? row.budgetMode !== 'BUDGET_MODE_SET' || !finiteBudget(parent) : !finiteBudget(row)) ||
      !managedOptions(object, true).actions?.includes('enable')) blocked();
  const original = settings(detail, identity);
  const growthIncreaseFen = Math.min(remainingBudget(row), parent ? remainingBudget(parent) : Infinity);
  if (!isAmountFen(growthIncreaseFen)) blocked();
  checkCapacity(ctx, roomLimit, inspection, target, at, guard);
  ctx.amounts?.()?.checkTrial(target, guard);
  const plan = {...operation, original, guard, growthIncreaseFen, policyVersion: ctx.projectPolicy.policyVersion};
  return {plan, state, spendFen: row.spendFen, configuration: managedReadings(object).settings};
}

export function verifyTrialOpening(first, plan, configuration) {
  const current = managedReadings(managedObject(first.detail, plan.identity));
  if (current.settings !== configuration) blocked();
}

export function checkRunning(ctx, roomLimit, row, plan, at) {
  const {guard, identity, original} = plan;
  const inspection = inspect(ctx, row, guard, JSON.parse(row.sample), at);
  const {state, detail} = inspection;
  const {spendFen} = managedObject(detail, identity).row;
  if (!count(spendFen) || spendFen < row.lastSpendFen || !equal(settings(detail, identity), original)) blocked();
  if (Math.max(spendFen - row.startSpendFen, state.roomSpendFen - row.startRoomFen) >= guard.limitFen ||
      spendFen >= guard.budgetFen) fail(409, '试投消耗已达限额，正在核查原广告。');
  if (state.counters.detailAt > row.observedAt && !matches(plan, 1, readEvidence(detail, identity))) blocked();
  checkCapacity(ctx, roomLimit, inspection, identity, at, null);
  return {state, spendFen, previous: inspection.previous};
}

export function checkPauseRoom(ctx, deviceId, identity) {
  const {accountId, roomId, anchorId, startedAt, awemeId} = identity;
  const view = ctx.snapshot(deviceId, ctx.scope(deviceId).accountIds, 'summary');
  if (view.company !== 'orgalpha' || !Array.isArray(view.rooms)) blocked();
  for (const room of view.rooms) {
    if (room.roomId === roomId) {
      if (room.anchorId !== anchorId || room.startedAt !== startedAt || room.awemeId !== awemeId ||
          !room.accountIds?.includes(accountId)) blocked();
    } else if (room.status === 'LIVING' && room.awemeId === awemeId && room.accountIds?.includes(accountId)) blocked();
  }
}

export function pausePlan({growthIncreaseFen, ...opening}) {
  const {identity, target, before} = opening;
  return {...opening, source: 'safety', identity: {...identity, enabled: false}, target: {...target, enabled: false},
    before: {...before, enabled: true}};
}
