import {isDeepStrictEqual as equal} from 'node:util';
import {createGrowthExperiment} from './experiment-center.mjs';
import {limitsForAccount, managedAllowed} from './managed-limits.mjs';
import {bindGrowth, checkGrowth} from './growth-authorization.mjs';
import {growthRisk, growthUsage} from './growth-risk.mjs';
import {createOperationObservations} from './operations-observation.mjs';
import {chargeAt, countsAsInterference} from './receipt-state.mjs';
import {fail} from './safety-common.mjs';
import {pauseThreshold} from './safety-guard.mjs';
import {strategyEligible, strategyHistory} from './strategy-windows.mjs';

const stale = () => fail(409, '本场放量授权、金额设置或在播证据已变化，请重新核实。');

function context(row, state, at, project) {
  if (!project || project.collectionPaused || project.current && !project.current()) stale();
  const growth = state.growth ?? row.growth;
  if (growth?.autonomous === true && (!Array.isArray(project.actions) ||
      growth.allowBudget !== false && !project.actions.includes('budgetFen') ||
      growth.allowBid && !project.actions.includes('bidFen'))) stale();
  const {roomId, leaseId} = row;
  const {startedAt, awemeId, anchorId, ids: accountIds} = state.identity;
  const {policyVersion, settingsVersion, managedLimits} = project.fundingSnapshot?.() ?? project;
  return {roomId, startedAt, awemeId, anchorId, accountIds, leaseId, at, policyVersion, settingsVersion, managedLimits};
}

function complete(snapshot, deviceId, accountIds, roomId, base) {
  let view = snapshot(deviceId, accountIds);
  if (!base || !equal(view.rooms.find(item => item.roomId === roomId), base)) return null;
  if (!view.health.detailTruncated) return {...view, controlAccountIds: accountIds};
  const accounts = [];
  for (const id of accountIds) {
    view = snapshot(deviceId, accountIds, id);
    const full = view.accounts.find(item => item.accountId === id);
    if (!full?.detail || view.health.detailTruncated || full.detailOmitted ||
        !equal(view.rooms.find(item => item.roomId === roomId), base)) return null;
    accounts.push(full);
  }
  for (const full of accounts) {
    const row = view.accounts.find(item => item.accountId === full.accountId);
    if (!row || ['detailAt', 'metricsAt', 'costAt', 'costFen', 'stale'].some(key => full[key] !== row[key])) return null;
  }
  return {...view, accounts, controlAccountIds: accountIds};
}

export function createGrowthChecks({db, now, snapshot, projectPolicy, permitted, policy, armed, experimentRooms}) {
  const experiments = createGrowthExperiment(db, experimentRooms);
  const observed = createOperationObservations(db);
  const recorded = db.prepare(`SELECT actor,roomId,accountId,evidence FROM td_safety_event WHERE action='startRoom'
    AND json_extract(evidence,'$.leaseId')=? ORDER BY accountId`);
  const latestChange = db.prepare(`SELECT max(${chargeAt}) AS at FROM td_control_receipt
    WHERE json_extract(plan,'$.target.roomId')=? AND ${countsAsInterference} AND ${chargeAt}>=?`);
  const inFlight = db.prepare(`SELECT 1 FROM td_control_receipt WHERE state IN ('granted','checking','pending')
    AND json_extract(plan,'$.identity.roomId')=? AND json_extract(plan,'$.leaseId') IS NOT ? LIMIT 1`);
  const activity = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='td_activity_record'");
  let manual;

  function uninterrupted(room, history) {
    if (!history.length) return history;
    if (!manual && activity.get()) {
      manual = db.prepare(`SELECT max(r.at) AS at FROM td_activity_record r JOIN td_activity_session s ON s.id=r.session
        WHERE s.roomId=? AND s.startedAt=? AND r.at>=? AND json_extract(r.value,'$.source')='operator'
        AND json_extract(r.value,'$.scope')='room'`);
    }
    const {roomId, startedAt} = room;
    const after = Math.max(latestChange.get(roomId, startedAt).at ?? 0, manual?.get(roomId, startedAt, startedAt).at ?? 0);
    return history.filter(row => row.firstAt > after && row.objects.every(item => item.adAt > after));
  }

  function start(row, state, at) {
    const {roomId, targetCostFen, targetOrders, growth} = row;
    const {ids: accountIds, startedAt} = state.identity;
    if (Object.hasOwn(row, 'growth')) {
      const binding = bindGrowth(growth, context(row, state, at, projectPolicy));
      const {managedLimits, allowBid, allowRate, mode} = binding;
      const allowed = projectPolicy.actions;
      if (mode !== 'shadow' && (!managedLimits?.budgetFen && !allowBid && !allowRate ||
          allowBid && (!managedLimits?.bidFen || !allowed.includes('bidFen')) ||
          allowRate && (!managedLimits?.bidFen || !allowed.includes('rate')))) stale();
      state.growth = binding;
    }
    const trial = experiments.enroll({roomId, accountIds, startedAt, at, targetCostFen, targetOrders, growth});
    if (trial) state.growthTrial = trial;
  }

  function collect(row, state, prior, summary, at) {
    if (!prior) start(row, state, at);
    if (prior?.growthTrial) state.growthTrial = prior.growthTrial;
    if (prior?.growth) state.growth = prior.growth;
    if (!state.growth && (!prior?.dataHold || state.dataHold)) return null;
    const {deviceId, roomId} = row;
    const base = summary.rooms.find(item => item.roomId === roomId);
    const view = complete(snapshot, deviceId, state.identity.ids, roomId, base);
    if (!state.growth) return view;
    const room = view?.rooms.find(item => item.roomId === roomId);
    const observedAt = now();
    if (observedAt < at) stale();
    state.strategyHistory = room ? uninterrupted(room, strategyHistory({view, room,
      history: prior?.strategyHistory ?? [], at: observedAt, autonomous: state.growth.autonomous === true})) : [];
    return view;
  }

  function authorize(current, {target, before, leaseId, approval}) {
    if (!current?.view || !current.state.growth) stale();
    const {state, view, deviceId, targetCostFen, targetOrders, roomId, manualLimit} = current;
    const at = now();
    if (at < current.at || at >= current.leaseUntil || at >= current.deadline || inFlight.get(roomId, leaseId)) stale();
    const {growth, growthTrial, strategyHistory: history} = state;
    const input = context(current, state, at, projectPolicy);
    const room = view.rooms.find(item => item.roomId === roomId);
    const rows = recorded.all(current.leaseId);
    if (!room || growth.issuedAt !== current.createdAt || rows.length !== input.accountIds.length ||
        rows.some((row, i) => {
          const evidence = JSON.parse(row.evidence);
          return row.actor !== deviceId || row.roomId !== roomId || row.accountId !== input.accountIds[i] ||
            targetCostFen !== evidence.targetCostFen || targetOrders !== evidence.targetOrders ||
            !equal(evidence.growth, growth) || !equal(evidence.growthTrial, growthTrial);
        })) stale();
    if ((growthTrial || growth.trial) && growthTrial?.allowIncrease !== true) {
      fail(409, '本场试验分组仅允许观察和降险。');
    }
    const {receipts, usedBudgetIncreases} = growthUsage(db, {...input, principal: null, leaseId});
    checkGrowth(growth, {...input, target, before, approval, usedBudgetIncreases});
    if (projectPolicy.fundAccountMode === 'listed') {
      const {actions, maxBudgetFen, maxBidFen, accountLimits, fundAccountMode} = projectPolicy;
      const managedLimits = limitsForAccount(input.managedLimits, accountLimits?.[target.accountId], fundAccountMode);
      if (!managedAllowed({actions, maxBudgetFen, maxBidFen, managedLimits}, target, before)) stale();
    }
    const existing = policy(target.accountId);
    const stop = armed(target.accountId);
    let accountRoomRemainingFen;
    if (existing || stop) {
      const spend = state.counters['cost' + target.accountId];
      const threshold = stop ? pauseThreshold(JSON.parse(stop.limits)) : Infinity;
      if (!existing || !Number.isSafeInteger(spend) || spend < 0 || threshold === null || stop &&
          (stop.deviceId !== deviceId || stop.roomId !== roomId || stop.createdAt > at || stop.expiresAt <= at)) stale();
      accountRoomRemainingFen = Math.min(JSON.parse(existing.limits).accountLimitFen, threshold) - spend;
    }
    const bounds = {...growth, maxRoomSpendFen: Math.min(growth.maxRoomSpendFen, manualLimit ?? Infinity)};
    const risk = growthRisk({view, room, growth: bounds, receipts, history, target, before, at, accountRoomRemainingFen});
    if (!risk.allowed) fail(409, risk.reason);
    observed.attach(view, new Set(input.accountIds), permitted, at);
    if (strategyEligible({view, room, history, at, target, targetCostFen, targetOrders, growth, usedBudgetIncreases, approved: !!approval}) !== true) {
      fail(409, '本场连续观察、预算或出价受限证据不足，不能放量。');
    }
    const until = Math.min(current.deadline, current.leaseUntil, growth.expiresAt, growth.plannedEndAt ?? Infinity,
      approval?.expiresAt ?? Infinity, stop?.expiresAt ?? Infinity);
    const verifiedAt = now();
    if (!Number.isSafeInteger(until) || at > verifiedAt || verifiedAt >= until) stale();
    return {growthAuthorization: growth, growthRisk: risk, growthIncreaseFen: risk.increaseFen,
      ...(growthTrial && {growthTrial}), ...(approval && {growthApproval: approval}), until};
  }

  return {collect, authorize};
}
