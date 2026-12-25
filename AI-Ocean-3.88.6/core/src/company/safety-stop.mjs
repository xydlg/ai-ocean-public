import {randomBytes, randomUUID} from 'node:crypto';
import {isDeepStrictEqual as equal} from 'node:util';
import {transaction} from '../runtime/transaction.mjs';
import {controlCapacityMessage} from './control-capacity.mjs';
import {ControlCapacityError} from './control-evidence.mjs';
import {checkGrowth} from './growth-authorization.mjs';
import {growthUsage} from './growth-risk.mjs';
import {isAmountFen, operationPlan} from './operations-evidence.mjs';
import {cancelPending} from './operations-receipts.mjs';
import {matchesGateway, receiptKey} from './receipt-state.mjs';
import {direction, settings, messages} from './risk.mjs';
import {checkRequest, count, denied, fail, invalid, positive} from './safety-common.mjs';
import {executeSwitch, submitWindowMs, switchWindowMs} from './safety-execution.mjs';
import {budgetRisk, budgetSample, finiteBudget, followedSettings, growthScope, pauseThreshold} from './safety-guard.mjs';
import {isFingerprint} from './server-config.mjs';

const blocked = () => fail(409, '独立暂停的授权、原值、预算、归属或执行条件已变化，请人工核查。');
const eligible = new Set(['accountLimit', 'roomLimit', 'noOrder', 'cost', 'stopLoss']);
export const isRiskLimit = code => eligible.has(code);
const layers = new Map([['standard', 'project'], ['marketing', 'promotion'], ['task', 'task']]);
const active = new Set(['armed', 'checking', 'pending']);
const monitoringMs = 60_000;
const canTrigger = (row, at) => !!row && row.createdAt <= at && row.expiresAt - at >= submitWindowMs;

function planFor(view, limits, at, project, {grantId, createdAt, expiresAt}) {
  const {accountId, roomId, edition, id, projectId, budgetFen} = limits;
  const target = {accountId, roomId, edition, id, enabled: false};
  const plan = operationPlan(view, target, 'safety', at);
  const {detail} = view.accounts.find(item => item.accountId === accountId);
  const original = settings(detail, plan.identity);
  if (plan.before.projectId !== projectId || plan.before.enabled !== true ||
      edition !== 'standard' && plan.before.parentEnabled !== true ||
      original.ad.budgetFen !== budgetFen || original.ad.budgetMode === 'BUDGET_MODE_INFINITE' ||
      original.parent && (!positive(original.parent.budgetFen) || original.parent.budgetMode === 'BUDGET_MODE_INFINITE') ||
      !equal(plan.layers, [layers.get(edition)])) blocked();
  if (!project) return {...plan, original};
  if (edition === 'task' ? original.ad.budgetMode !== 'BUDGET_MODE_SET' || !finiteBudget(original.parent) :
      !finiteBudget(original.ad)) blocked();
  if (project.tenant !== view.company || project.collectionPaused || project.current && !project.current() ||
      !isFingerprint(project.policyVersion) || !project.actions?.includes('disable') ||
      !project.stopLossAccountIds?.includes(accountId) || !project.controlAccountIds?.includes(accountId)) denied();
  const guard = {grantId, createdAt, expiresAt, budgetFen, limitFen: limits.limitFen, roomId};
  return {...plan, original, guard, policyVersion: project.policyVersion};
}

export function createStops(ctx, objects, rooms) {
  const {db, now, scope, permission, log, store, snapshot, write, run, interrupt, policy, block, sample,
    projectPolicy, reconciliation, underReview} = ctx;
  const owner = 'safety:' + randomUUID();
  const cancellations = new Map();
  const byId = db.prepare('SELECT * FROM td_safety_grant WHERE grantId=?');
  const updateBlock = db.prepare(`UPDATE td_safety_block SET detail=? WHERE accountId=? AND detail=?
    AND EXISTS (SELECT 1 FROM td_safety_block_version v WHERE v.accountId=td_safety_block.accountId AND v.eventId=?)`);
  const mark = db.prepare('UPDATE td_safety_grant SET status=? WHERE grantId=?');
  const begin = db.prepare("UPDATE td_safety_grant SET requestId=?,status='checking' WHERE grantId=? AND status='armed'");
  const add = db.prepare("INSERT INTO td_safety_grant VALUES(?,?,?,?,?,?,?,?,'armed',NULL)");
  const occupied = db.prepare(`SELECT 1 FROM td_safety_grant WHERE accountId=? AND status IN ('armed','checking','pending')`);
  const protectedRows = db.prepare(`SELECT * FROM td_safety_grant WHERE (accountId=? OR roomId=?)
    AND status IN ('armed','checking','pending')`);
  const follow = db.prepare(`UPDATE td_safety_grant SET plan=?
    WHERE grantId=? AND plan=? AND status='armed' AND requestId IS NULL`);
  const growthRecords = db.prepare(`SELECT r.*,s.approvalDigest,s.dispatchedAt,s.gatewayCreatedAt,s.gatewayUpdatedAt,
      s.gatewaySentAt,s.rejectionConfirmed,s.state AS stepState,e.evidence AS authorization
    FROM td_control_receipt r LEFT JOIN td_control_step s ON s.requestId=r.requestId AND s.step=r.step
      AND s.observedAt=r.observedAt AND s.observed=r.observed
    LEFT JOIN td_safety_event e ON e.action='startRoom' AND e.actor=r.deviceId AND e.accountId=r.accountId
      AND e.roomId=? AND json_extract(e.evidence,'$.leaseId')=json_extract(r.plan,'$.growthAuthorization.leaseId')
    WHERE r.state='verified' AND r.accountId=? AND r.createdAt>=? AND r.observedAt<=?
      AND json_extract(r.plan,'$.target.edition')=? AND json_extract(r.plan,'$.target.id')=?
      AND r.rowid>CASE WHEN ? IS NULL THEN 0 ELSE (SELECT rowid FROM td_control_receipt WHERE requestId=?) END
    ORDER BY r.rowid DESC`);
  const attempts = db.prepare(`SELECT * FROM td_safety_grant WHERE accountId=? AND roomId=? AND requestId IS NOT NULL
    AND json_extract(plan,'$.target.edition')=? AND json_extract(plan,'$.target.id')=?`);
  const step = db.prepare('SELECT * FROM td_control_step WHERE requestId=? AND step=1');
  const inFlight = db.prepare(`SELECT plan FROM td_control_receipt WHERE state IN ('granted','checking','pending')
    AND (accountId=? OR json_extract(plan,'$.identity.roomId')=?) AND requestId<>?`);

  function growing({accountId, roomId, requestId}) {
    for (const row of inFlight.iterate(accountId, roomId, requestId ?? '')) {
      const plan = JSON.parse(row.plan);
      if (!plan.target || !plan.before || direction(plan) > 0) return true;
    }
    return false;
  }

  function unsent(row) {
    if (!['skipped', 'revoked', 'expired'].includes(row.status)) return false;
    if (!row.requestId) return true;
    const receipt = store.get(row.requestId), proof = step.get(row.requestId);
    if (!proof || !receipt?.owner.startsWith('safety:') || receipt.deviceId !== row.deviceId ||
        receipt.accountId !== row.accountId || receipt.plan !== row.plan ||
        !['skipped', 'revoked', 'expired'].includes(receipt.state) ||
        proof.approvalDigest !== (receiptKey(receipt).approvalDigest ?? null) || proof.gatewaySentAt !== null) return false;
    if (receipt.step === 0) return receipt.sentAt === null && proof.state === 'unused' &&
      proof.dispatchedAt === null && proof.gatewayCreatedAt === null && proof.gatewayUpdatedAt === null;
    return receipt.step === 1 && proof.state === 'cancelled' && proof.dispatchedAt === receipt.sentAt &&
      matchesGateway(receipt, {version: 2, requestId: row.requestId, step: 1, state: proof.state,
        approvalDigest: proof.approvalDigest, createdAt: proof.gatewayCreatedAt, updatedAt: proof.gatewayUpdatedAt,
        sentAt: proof.gatewaySentAt, rejectionConfirmed: !!proof.rejectionConfirmed});
  }

  function summary(row) {
    const limits = JSON.parse(row.limits);
    return {thresholdFen: pauseThreshold(limits), currentBudgetFen: JSON.parse(row.plan).guard?.budgetFen ?? limits.budgetFen,
      fullWindowUntil: row.expiresAt - switchWindowMs, triggerUntil: row.expiresAt - submitWindowMs, unsent: unsent(row)};
  }

  function hit(row, state) {
    const thresholdFen = pauseThreshold(JSON.parse(row.limits));
    return thresholdFen !== null && count(state.accountSpendFen) && state.accountSpendFen >= thresholdFen;
  }

  function commitment(row, at, roomLimitFen, view) {
    if (!view) return budgetRisk(null);
    try {
      const {accountId} = row;
      const prior = JSON.parse(row.sample);
      const {state} = sample(view, row, prior, at);
      if (!state || !ctx.permitted(accountId, state.identity.awemeId) || !positive(roomLimitFen)) return budgetRisk(null);
      const headroom = Math.min(JSON.parse(row.limits).accountLimitFen - state.accountSpendFen, roomLimitFen - state.roomSpendFen);
      const account = view.accounts.find(item => item.accountId === accountId);
      if (projectPolicy && account.budgetCoverage !== 'confirmed') return budgetRisk(null);
      return budgetRisk(budgetSample(account, state, prior.budget), Math.max(0, headroom));
    } catch {
      return budgetRisk(null);
    }
  }

  function authorizedRoom(deviceId, plan, room, growth) {
    const at = now(), {accountId, roomId} = plan.identity;
    if (!projectPolicy || room?.deviceId !== deviceId || room.roomId !== roomId || room.leaseUntil <= at ||
        !growth || growth.mode === 'shadow' || growth.trial === 'aa' || growth.plannedEndAt <= at ||
        !growth.accountIds.includes(accountId)) return false;
    const state = JSON.parse(room.sample);
    if (!equal(state.growth, growth) || state.growthTrial && !state.growthTrial.allowIncrease) return false;
    checkGrowth(growth, {...growthScope(plan, projectPolicy, state.identity.ids), leaseId: room.leaseId, at});
    return true;
  }

  function compatible(deviceId, target, growth, preparing) {
    const {roomId, accountId, edition, id, enable, enabled} = target;
    if (enable || enabled || !growth) return false;
    const rows = protectedRows.all(accountId, roomId), at = now();
    if (rows.some(row => row.status !== 'armed' || row.requestId !== null || row.deviceId !== deviceId ||
        row.roomId !== roomId || row.expiresAt <= at || row.createdAt > at ||
        preparing && row.expiresAt - at < switchWindowMs)) return false;
    const matches = rows.filter(item => item.accountId === accountId);
    if (matches.length !== 1) return false;
    const [row] = matches;
    const plan = JSON.parse(row.plan);
    return plan.target.edition === edition && plan.target.id === id && plan.policyVersion === projectPolicy?.policyVersion &&
      authorizedRoom(deviceId, plan, rooms.get(target), growth);
  }

  function grant(deviceId, body) {
    checkRequest(body, ['accountId', 'roomId', 'edition', 'id', 'projectId', 'budgetFen', 'limitFen',
      'durationMinutes', 'enabled'], ['leadFen']);
    const {action, ...limits} = body;
    const {accountId, roomId, edition, id, limitFen, durationMinutes} = limits;
    permission(deviceId, accountId, 'manual');
    if (durationMinutes < 2 || !layers.has(edition) || (edition === 'standard') !== (id === limits.projectId) ||
        limits.enabled !== false || !isAmountFen(limits.budgetFen) ||
        pauseThreshold(limits) === null || [accountId, id, limits.projectId].some(key => BigInt(key) > 9223372036854775807n)) invalid();
    permission(deviceId, accountId, 'safety');
    permission(deviceId, accountId, 'managed');
    transaction(db, () => {
      const at = now(), current = policy(accountId);
      if (!current || current.roomId !== roomId || current.deviceId !== deviceId || current.createdAt > at || current.expiresAt <= at ||
          block(accountId) || occupied.get(accountId) || attempts.all(accountId, roomId, edition, id).some(row => !unsent(row)) ||
          store.active(accountId) || growing(body) || ctx.trials?.busy({roomId, accountId}) ||
          limitFen > JSON.parse(current.limits).accountLimitFen) blocked();
      const rights = scope(deviceId);
      const view = snapshot(deviceId, rights.accountIds, accountId);
      const {state} = sample(view, current, JSON.parse(current.sample), at);
      if (!count(state?.accountSpendFen) || state.accountSpendFen >= pauseThreshold(limits)) blocked();
      if (!ctx.permitted(accountId, state.identity.awemeId)) denied();
      const expiresAt = Math.min(at + durationMinutes * 60_000, current.expiresAt, rights.expiresAt ?? Infinity);
      if (!positive(expiresAt) || expiresAt - at < monitoringMs + switchWindowMs ||
          projectPolicy && !['lookup', 'cancel', 'verify'].every(key => typeof reconciliation?.[key] === 'function')) blocked();
      const grantId = randomUUID();
      const plan = planFor(view, limits, at, projectPolicy, {grantId, createdAt: at, expiresAt});
      const room = rooms.get(body);
      if (room && !authorizedRoom(deviceId, plan, room, JSON.parse(room.sample).growth)) blocked();
      add.run(grantId, deviceId, accountId, roomId, at, expiresAt, JSON.stringify(limits), JSON.stringify(plan));
      log(deviceId, action, limits, '已限定单个对象、金额、时效和仅暂停方向。', {grantId, expiresAt, plan, limits});
    });
  }

  function revoke(deviceId, body) {
    checkRequest(body, ['grantId'], []);
    if (typeof body.grantId !== 'string') invalid();
    const row = byId.get(body.grantId);
    if (!row || row.deviceId !== deviceId && !ctx.access(deviceId, row.accountId, 'admin')) denied();
    if (row.deviceId === deviceId && !ctx.access(deviceId, row.accountId, 'admin')) permission(deviceId, row.accountId, 'manual');
    if (!active.has(row.status)) blocked();
    cancel(row, 'revoked');
    log(deviceId, 'revoke', row, '已撤销独立暂停授权，已发出的请求仍按原请求核查。', {grantId: row.grantId});
  }

  function cancel(row, status) {
    const revoked = row.requestId && store.revoke(now(), row.deviceId, row.requestId);
    if (row.requestId) interrupt(row.requestId);
    const next = row.requestId && store.get(row.requestId)?.state === 'pending' ? 'pending' : status;
    if (row.status !== next) mark.run(next, row.grantId);
    if (row.status === 'armed') db.prepare(`UPDATE td_safety_block SET detail='unavailable'
      WHERE accountId=? AND detail IN ('protected','deferred')`).run(row.accountId);
    if (next !== 'pending' || !reconciliation || cancellations.has(row.requestId) ||
        !revoked && row.expiresAt <= now() && store.get(row.requestId).reviewAfter <= now()) return;
    const eventId = block(row.accountId)?.eventId;
    const job = Promise.resolve().then(async () => {
      const receipt = store.get(row.requestId);
      if (!receipt?.revokedAt) return;
      await cancelPending(store, receipt, reconciliation, underReview);
      const {state} = store.get(row.requestId);
      if (state === 'pending') return;
      transaction(db, () => {
        mark.run(state, row.grantId);
        if (eventId) updateBlock.run(state, row.accountId, 'pending', eventId);
      });
    }).catch(() => undefined);
    cancellations.set(row.requestId, job);
    job.finally(() => cancellations.delete(row.requestId));
  }

  function followGrowth(row, plan, state, view, limits, at) {
    const {deviceId, accountId, roomId, grantId} = row;
    if (growing(row) || store.active(accountId)) blocked();
    const {detail, detailAt} = view.accounts.find(item => item.accountId === accountId);
    const {growthRequestId, ...prior} = plan;
    const rows = growthRecords.all(roomId, accountId, row.createdAt, detailAt, limits.edition, limits.id,
      growthRequestId ?? null, growthRequestId ?? null);
    if (!rows.length || rows.some(item => item.deviceId !== deviceId || item.stepState !== 'verified' ||
        !item.owner.startsWith('operations:') || !item.authorization)) blocked();
    const scope = growthScope(plan, projectPolicy, state.identity.ids);
    const {usedBudgetIncreases} = growthUsage(db, {...scope, at});
    if (!followedSettings(plan, detail, rows, scope, usedBudgetIncreases)) blocked();
    const budgetFen = settings(detail, plan.identity).ad.budgetFen;
    const next = planFor(view, {...limits, budgetFen}, at, projectPolicy, row);
    if (!equal({...next, original: plan.original, guard: {...next.guard, budgetFen: plan.guard.budgetFen}}, prior)) blocked();
    next.growthRequestId = rows[0].requestId;
    transaction(db, () => {
      if (!follow.run(JSON.stringify(next), grantId, row.plan).changes) blocked();
      log(deviceId, 'followGrowth', {...row, requestId: next.growthRequestId}, '已按本场核实的放量回执更新广告原值，独立暂停条件保持不变。',
        {grantId, originalBudgetFen: limits.budgetFen, before: plan.original, after: next.original,
          requestIds: rows.map(item => item.requestId)});
    });
  }

  function valid(row, plan, at, executing, priorView) {
    const {deviceId, accountId, roomId, grantId, requestId, expiresAt} = row;
    permission(deviceId, accountId, 'safety');
    permission(deviceId, accountId, 'managed');
    if (!ctx.permitted(accountId, plan.identity.awemeId)) denied();
    const current = policy(accountId);
    const rights = scope(deviceId);
    const stored = byId.get(grantId);
    if (!write || row.createdAt > at || expiresAt <= at || current?.deviceId !== deviceId || current.roomId !== roomId ||
        current.createdAt > row.createdAt || current.expiresAt < expiresAt || (rights.expiresAt ?? Infinity) < expiresAt ||
        stored?.status !== (executing ? 'checking' : 'armed') || stored.requestId !== requestId ||
        stored.limits !== row.limits || stored.plan !== row.plan || stored.expiresAt !== expiresAt ||
        stored.deviceId !== deviceId || stored.accountId !== accountId || stored.roomId !== roomId) blocked();
    const view = executing || !priorView ? snapshot(deviceId, rights.accountIds, accountId, {monitoring: true}) : priorView;
    const limits = JSON.parse(row.limits);
    const {state} = sample(view, current, JSON.parse(current.sample), at);
    if (!state) blocked();
    const {growthRequestId, ...prior} = plan;
    const {detail} = view.accounts.find(item => item.accountId === accountId);
    if (!executing && projectPolicy && !equal(settings(detail, plan.identity), plan.original)) {
      followGrowth(stored, plan, state, view, limits, at);
    } else {
      const budgetFen = growthRequestId ? plan.guard.budgetFen : limits.budgetFen;
      if (!equal(planFor(view, {...limits, budgetFen}, at, projectPolicy, stored), prior)) blocked();
    }
    if (executing && (!isRiskLimit(block(accountId)?.code) || store.active(accountId)?.requestId !== requestId ||
        !hit(row, state) || ctx.active(accountId) || growing(row))) blocked();
    return state;
  }

  function pause(row, plan, signal) {
    return executeSwitch(ctx, row, plan, {
      owner, signal,
      authorize(first) {
        const state = valid(row, plan, now(), true);
        mark.run('pending', row.grantId);
        log(row.deviceId, 'pause', row, '已记录独立暂停请求，等待平台回执。',
          {before: first.value, grantId: row.grantId, accountSpendFen: state.accountSpendFen, ...summary(row)});
      },
      observe(read) {
        permission(row.deviceId, row.accountId, 'safety');
        objects.observed(plan.identity, read);
      },
    });
  }

  function start(row, eventId) {
    const plan = JSON.parse(row.plan);
    const requestId = (BigInt('0x' + randomBytes(13).toString('hex')) + 1n).toString();
    const request = {...row, requestId};
    transaction(db, () => {
      const at = now();
      if (store.active(row.accountId) || !begin.run(requestId, row.grantId).changes) blocked();
      store.reserve(requestId, row.deviceId, owner, plan, at, row.expiresAt);
      if (!store.claim(requestId, owner, at)) blocked();
    });
    const finish = outcome => transaction(db, () => {
      store.settle(requestId, 0, 'skipped', null);
      const {state, observed, observedAt} = store.get(requestId);
      const capacity = state === 'skipped' && (outcome instanceof ControlCapacityError || outcome?.kind === 'capacity');
      mark.run(state, row.grantId);
      log(row.deviceId, state, request, state === 'verified' ? '中心独立回读已核实目标对象暂停。' :
        state === 'pending' ? messages.unverified : capacity ? controlCapacityMessage : '未核实广告暂停，请人工接管。',
      {grantId: row.grantId, observedAt, value: JSON.parse(observed)});
      updateBlock.run(capacity ? 'capacity' : state, row.accountId, 'checking', eventId);
    });
    return run(requestId, signal => pause(request, plan, signal), false).then(finish, finish);
  }

  return {grant, revoke, valid, cancel, start, summary, compatible, commitment, hit, canTrigger,
    idle: () => Promise.all(cancellations.values())};
}
