import {isDeepStrictEqual} from 'node:util';
import {readTransaction} from '../runtime/transaction.mjs';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {growthUsage} from './growth-risk.mjs';
import {increaseUsage, limitsForAccount, limitsForSource, managedAllowed, managedChange} from './managed-limits.mjs';
import {chargeAt, countsAsCharge, initializeReceiptState} from './receipt-state.mjs';

export class ManagedLimitError extends Error {
  status = 422;
  constructor() {
    super('操作超出项目允许的动作、金额或累计上调额度，本次未提交。');
  }
}

const adjustment = `json_extract(plan,'$.source') IN ('manual','managed') AND (
  json_extract(plan,'$.target.rate') IS NOT NULL OR json_extract(plan,'$.target.budgetFen') IS NOT NULL OR
  json_extract(plan,'$.target.bidFen') IS NOT NULL)`;

function sameAdjustment(target, before, except) {
  if (!isDeepStrictEqual(target, except.target)) return false;
  if (Object.hasOwn(target, 'rate') && before.rate !== except.before.rate) return false;
  return isDeepStrictEqual(managedChange(target, before), managedChange(target, except.before));
}

export function managedAmounts(db, policy, canWrite) {
  initializeReceiptState(db);
  const separate = Object.hasOwn(policy, 'manualLimits');
  const manual = limitsForSource(policy, 'manual');
  const selected = source => source === 'manual' ? manual : policy;
  db.exec(`CREATE INDEX IF NOT EXISTS td_growth_account ON td_control_receipt(accountId);
    CREATE INDEX IF NOT EXISTS td_growth_room ON td_control_receipt(json_extract(plan,'$.target.roomId'));`);
  const reservations = db.prepare(`WITH charges AS (
    SELECT requestId,deviceId,accountId,plan,sentAt,
      sentAt IS NULL OR state='pending' OR (${chargeAt})>=? AS today
    FROM td_control_receipt WHERE ${adjustment}
      AND ((${countsAsCharge}) OR state IN ('granted','checking') AND expiresAt>? AND revokedAt IS NULL)
    ) SELECT * FROM charges WHERE today AND accountId IN (SELECT value FROM json_each(?))
      OR json_extract(plan,'$.target.roomId') IN (SELECT value FROM json_each(?))`);

  function usage(at, accountIds, roomIds, except, principal) {
    const used = {managed: increaseUsage()};
    used.manual = separate ? increaseUsage() : used.managed;
    const owned = new Map();
    const midnight = beijingMidnight(beijingDay(at));
    for (const row of reservations.iterate(midnight, at, JSON.stringify(accountIds), JSON.stringify(roomIds))) {
      const {target, before, identity, source} = JSON.parse(row.plan);
      if (row.sentAt === null) {
        if (row.requestId === except?.requestId && (!separate || source === except.source) &&
            sameAdjustment(target, before, except)) continue;
        if (row.deviceId === principal) owned.set(row.accountId, {source, target, before, identity});
      }
      used[source].add(target.roomId, row.accountId, target, before, row.today);
    }
    return {used, owned};
  }

  function checkAccess(target) {
    if (policy.current && !policy.current() || canWrite && !canWrite(target.accountId, target)) throw new ManagedLimitError();
  }

  function checkTrial(target, guard) {
    checkAccess(target);
    const {coldTrial, actions, collectionPaused} = policy;
    if (target.enabled !== true || collectionPaused || !actions.includes('enable') || !actions.includes('disable') ||
        !coldTrial?.accountIds.includes(target.accountId) || guard?.roomId !== target.roomId ||
        !Number.isSafeInteger(guard.budgetFen) || guard.budgetFen <= 0 || !Number.isSafeInteger(guard.limitFen) ||
        guard.budgetFen > guard.limitFen || guard.limitFen > coldTrial.maxBudgetFen ||
        policy.maxBudgetFen > 0 && guard.limitFen > policy.maxBudgetFen) throw new ManagedLimitError();
  }

  function verify(plan, at, except, bound) {
    const {target, before, source} = plan;
    if (!['manual', 'managed'].includes(source)) throw new ManagedLimitError();
    const {roomId, accountId} = target;
    checkAccess(target);
    const {actions, maxBudgetFen, maxBidFen, collectionPaused, fundAccountMode,
      managedLimits: caps, accountLimits} = selected(source);
    if (bound && (plan.policyVersion !== policy.policyVersion ||
        plan.settingsVersion && plan.settingsVersion !== policy.settingsVersion ||
        declaresAmounts(plan) && (plan.managedRoomId !== roomId || !isDeepStrictEqual(plan.managedLimits, caps)))) {
      throw new ManagedLimitError();
    }
    const managedLimits = limitsForAccount(caps, accountLimits?.[accountId], fundAccountMode);
    let remaining;
    if (managedLimits && !Object.hasOwn(target, 'enabled')) {
      const {used} = usage(at, [accountId], [roomId], {requestId: except, target, before, source}, null);
      remaining = used[source].remaining(managedLimits, roomId, accountId);
    }
    const current = {actions, maxBudgetFen, maxBidFen, collectionPaused, managedLimits};
    if (!managedAllowed(current, target, before, remaining)) throw new ManagedLimitError();
  }

  function check(target, before, at, except, source = 'managed') {
    verify({target, before, source}, at, except, false);
  }

  function checkPlan(plan, at, except) {
    verify(plan, at, except, true);
  }

  function declaresAmounts({target, source, growth}) {
    return !Object.hasOwn(target, 'enabled') && (source === 'manual' || growth);
  }

  function bind(plan) {
    const {target, source} = plan;
    plan.policyVersion = policy.policyVersion;
    if (plan.before.activation && !(separate && source === 'manual')) {
      const version = policy.settingsVersion;
      if (version) plan.settingsVersion = version;
    }
    if (declaresAmounts(plan)) {
      plan.managedRoomId = target.roomId;
      plan.managedLimits = selected(source).managedLimits;
    }
  }

  function snapshot(view, principal, allowsPair) {
    const {actions, maxBudgetFen, maxBidFen, fundAccountMode} = policy;
    const {policyVersion, managedLimits, settingsVersion} = policy.fundingSnapshot?.() ?? policy;
    const authorized = new Set(view.controlAccountIds);
    const active = view.rooms.filter(room => room.status === 'LIVING' && room.endedAt === null);
    const charges = active.length && authorized.size && (managedLimits || separate)
      ? usage(view.asOf, [...authorized], active.map(room => room.roomId), null, principal) : null;
    const rooms = {};
    for (const {roomId, accountIds, startedAt, awemeId, dataIssue} of active) {
      const accounts = {}, accountLimits = {}, manualAccounts = {}, manualAccountLimits = {};
      function projectAccount(id, source, caps, balances, overrides, except) {
        const override = selected(source).accountLimits?.[id];
        const limits = limitsForAccount(caps, override, fundAccountMode);
        if (limits && (override || fundAccountMode === 'listed')) overrides[id] = limits;
        balances[id] = limits ? charges.used[source].remaining(limits, roomId, id, except) : {};
      }
      for (const id of accountIds) {
        if (!authorized.has(id) || allowsPair && !allowsPair(id, awemeId)) continue;
        // 仅原设备核对同户同场的未发预备时还原该笔额度。
        const own = charges?.owned.get(id);
        const sameRoom = own && own.target.roomId === roomId &&
          own.identity?.startedAt === startedAt && own.identity?.awemeId === awemeId;
        const except = sameRoom ? managedChange(own.target, own.before) : undefined;
        projectAccount(id, 'managed', managedLimits, accounts, accountLimits,
          !separate || own?.source === 'managed' ? except : undefined);
        if (separate) projectAccount(id, 'manual', manual.managedLimits, manualAccounts, manualAccountLimits,
          own?.source === 'manual' ? except : undefined);
      }
      const count = Object.keys(accounts).length;
      if (!count) continue;
      rooms[roomId] = {startedAt, accounts, ...(Object.keys(accountLimits).length && {accountLimits}),
        ...(separate && {manualAccounts}), ...(Object.keys(manualAccountLimits).length && {manualAccountLimits})};
      if (count === accountIds.length && dataIssue !== 'coverage') {
        rooms[roomId].growthUsage = growthUsage(db, {roomId, startedAt, awemeId, accountIds,
          at: view.asOf, principal, leaseId: null});
      }
    }
    return {actions, maxBudgetFen, maxBidFen, ...(managedLimits && {managedLimits}),
      ...(separate && {manualLimits: manual.managedLimits}), ...(fundAccountMode && {fundAccountMode}),
      policyVersion, ...(settingsVersion && {settingsVersion}), rooms};
  }

  function project(view, principal, allowsPair) {
    return readTransaction(db, () => snapshot(view, principal, allowsPair));
  }
  return {bind, check, checkPlan, checkTrial, project, supportsGrowth: Object.hasOwn(policy, 'settingsVersion')};
}
