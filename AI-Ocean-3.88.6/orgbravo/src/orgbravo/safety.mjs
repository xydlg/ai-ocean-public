import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {transaction} from '../runtime/transaction.mjs';
import {createColdTrial} from './cold-trial.mjs';
import {controlCapacityMessage} from './control-capacity.mjs';
import {ControlCapacityError} from './control-evidence.mjs';
import {roomBinding} from './operations-evidence.mjs';
import {createLeaseRetirement} from './operations-leases.mjs';
import {cancelPending} from './operations-receipts.mjs';
import {createRecovery} from './recovery.mjs';
import {breach, changes, direction, growth, messages, roomSample as measureRoom, sample as measureAccount, settings, watched} from './risk.mjs';
import {checkRequest, denied, duration, fail, invalid, pairAccess, positive} from './safety-common.mjs';
import {budgetSample} from './safety-guard.mjs';
import {createObjectChecks} from './safety-objects.mjs';
import {createRoomMandates} from './safety-room.mjs';
import {createStops, isRiskLimit} from './safety-stop.mjs';
import {safetyStore} from './safety-store.mjs';

function withValidLinks(measure) {
  return (view, key, prior, at) => {
    const result = measure(view, key, prior, at);
    if (!result.state) return result;
    const {awemeId, ids} = result.state.identity;
    const linked = new Set(ids);
    if (view.accounts.some(row => linked.has(row.accountId) && (row.valid === false ||
        row.awemes.some(link => link.awemeId === awemeId && link.valid === false)))) return {code: 'revoked'};
    return result;
  };
}
const sample = withValidLinks(measureAccount);
const roomSample = withValidLinks(measureRoom);

const amount = ['roomLimitFen', 'accountLimitFen', 'maxCostFen'];
const unavailable = () => fail(503, '中心安全核查暂不可用。');
const blocked = () => fail(409, '本户已停止后续托管操作，请核查告警并由管理员处理。');
const missing = () => fail(409, '请先为本设备、本场及本户设置有效的资金风控策略。');
const continuing = new Set(['protected', 'deferred']);
const monitoring = row => !row || continuing.has(row.detail);
const alertMessage = code => code === 'capacity' ? controlCapacityMessage : messages[code];

export function createSafety({db, now, snapshot, monitoringSnapshot, readDetail, scopeFor, write, trialWrite, projectPolicy, reconciliation,
  allowsPair, amounts, experimentRooms}) {
  if (![now, snapshot, readDetail, scopeFor].every(fn => typeof fn === 'function') ||
      write != null && typeof write !== 'function' || trialWrite != null && typeof trialWrite !== 'function') unavailable();
  const permitted = pairAccess(allowsPair);
  const ctx = {db, now, snapshot, monitoringSnapshot, readDetail, write, trialWrite, permitted, sample, roomSample, projectPolicy,
    reconciliation, amounts, experimentRooms, trip,
    ...safetyStore({db, now, scopeFor, write, trialWrite, projectPolicy, reconciliation})};
  const {scope, permission, access, active, log, policy, block, armed, store} = ctx;
  const objects = createObjectChecks(ctx);
  const {pending, recover, underReview} = createRecovery(ctx, objects, reconciliation, projectPolicy);
  ctx.underReview = underReview;
  db.exec(`CREATE TABLE IF NOT EXISTS td_safety_room_block (
    roomId TEXT PRIMARY KEY, at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS td_safety_room_limits ON td_safety_policy(roomId,expiresAt);`);
  const roomBlock = db.prepare('SELECT 1 FROM td_safety_room_block WHERE roomId=?');
  const roomLimit = db.prepare(`SELECT min(json_extract(limits,'$.roomLimitFen')) AS amount FROM td_safety_policy
    WHERE roomId=? AND expiresAt>? AND createdAt<=?`);
  const rooms = createRoomMandates(ctx, {roomBlock, roomLimit});
  const trials = createColdTrial(ctx, {rooms, roomBlock, roomLimit, objects});
  ctx.trials = trials;
  function roomGoal(deviceId, target, leaseId) {
    const row = rooms.get(target);
    if (!row || row.leaseId !== leaseId || row.deviceId !== deviceId || row.roomId !== target.roomId ||
        row.renewedAt > now() || row.leaseUntil <= now()) blocked();
    return {targetCostFen: row.targetCostFen, targetOrders: row.targetOrders};
  }
  const stops = createStops(ctx, objects, rooms);
  const retire = createLeaseRetirement(ctx);
  const capped = (roomId, state, at) => {
    const limit = roomLimit.get(roomId, at, at).amount;
    return roomBlock.get(roomId) || limit !== null && state.roomSpendFen >= limit;
  };
  const activeLeases = db.prepare('SELECT * FROM td_managed_lease WHERE leaseUntil IS NOT NULL');
  const activeGrants = db.prepare("SELECT * FROM td_safety_grant WHERE accountId=? AND status IN ('armed','checking','pending')");
  const guardedRoom = db.prepare("SELECT 1 FROM td_safety_grant WHERE (roomId=? OR accountId=?) AND status IN ('armed','checking','pending')");
  const guarded = db.prepare("SELECT 1 FROM td_safety_grant WHERE status IN ('armed','checking','pending') LIMIT 1");
  const listPolicies = db.prepare('SELECT * FROM td_safety_policy');
  const listBlocks = db.prepare('SELECT * FROM td_safety_block LEFT JOIN td_safety_block_version USING(accountId)');
  const nextBlock = db.prepare(`INSERT INTO td_safety_block_version VALUES(?,lower(hex(randomblob(16))),1,?)
    ON CONFLICT(accountId) DO UPDATE SET eventId=excluded.eventId,version=version+1,batchId=excluded.batchId
    RETURNING eventId,version,batchId`);
  const releaseBlock = db.prepare(`DELETE FROM td_safety_block WHERE accountId=? AND roomId IS ?
    AND EXISTS (SELECT 1 FROM td_safety_block_version v WHERE v.accountId=td_safety_block.accountId
      AND v.eventId=? AND v.version=?)`);
  const creations = db.prepare(`SELECT accountId,deviceId,requestId,sentAt,observedAt,observed,
    json_extract(plan,'$.identity.roomId') AS roomId,json_extract(plan,'$.identity.edition') AS edition
    FROM td_control_receipt WHERE state='pending' AND owner GLOB 'creation:*'`);
  const saveBlock = db.prepare('INSERT OR REPLACE INTO td_safety_block VALUES(?,?,?,?,?)');
  const savePolicy = db.prepare('INSERT OR REPLACE INTO td_safety_policy VALUES(?,?,?,?,?,?,?)');
  const updateSample = db.prepare('UPDATE td_safety_policy SET sample=? WHERE accountId=? AND sample=?');
  const watch = db.prepare('SELECT baseline FROM td_safety_watch WHERE leaseId=?');
  const saveWatch = db.prepare('INSERT OR REPLACE INTO td_safety_watch VALUES(?,?)');
  const verified = db.prepare(`SELECT plan,observed FROM td_control_receipt WHERE state='verified'
    AND json_extract(plan,'$.leaseId')=? AND observedAt>=? AND observedAt<=? ORDER BY observedAt,rowid`);
  const jobs = new Set();
  const strict = deviceId => scope(deviceId).requiresPolicy;
  const accountIds = deviceId => scope(deviceId).accountIds;
  const supervised = row => !!policy(row.accountId) || !!watch.get(row.leaseId);

  function monitoringViews() {
    const devices = new Map();
    return (deviceId, accountId, monitoring) => {
      let read = devices.get(deviceId);
      if (!read) {
        const ids = accountIds(deviceId);
        read = monitoringSnapshot ? monitoringSnapshot(deviceId, ids) :
          (id, monitoring) => snapshot(deviceId, ids, id, {monitoring});
        devices.set(deviceId, read);
      }
      return read(accountId, monitoring);
    };
  }

  function monitoredAccounts(at) {
    const ids = new Set(trials.accounts(at));
    for (const row of listPolicies.all()) {
      if (row.createdAt <= at && at < row.expiresAt && monitoring(block(row.accountId)) &&
          access(row.deviceId, row.accountId, 'managed') && permitted(row.accountId, JSON.parse(row.sample).identity?.awemeId)) {
        ids.add(row.accountId);
      }
    }
    return ids;
  }

  function trip(key, code, actor, reason, pause, batchId) {
    const {accountId, roomId} = key;
    let job;
    transaction(db, () => {
      const lease = active(accountId);
      const grant = activeGrants.get(accountId);
      const receipt = store.active(accountId);
      if (code === 'takeover' || code === 'emergency') trials.interrupt(key, reason);
      if (grant?.status === 'armed' && (code === 'heartbeat' || code === 'modelFault')) {
        if (lease) retire(lease, now());
        log(actor, code, key, reason + '独立暂停授权仍在原范围和期限内生效。', {grantId: grant.grantId});
        return;
      }
      if (grant) objects.include(grant);
      else if (receipt && !receipt.owner.startsWith('creation:')) objects.include(receipt);
      if (code === 'roomLimit') {
        db.prepare('INSERT OR IGNORE INTO td_safety_room_block VALUES(?,?)').run(roomId, now());
      }
      if (lease) db.prepare('UPDATE td_managed_lease SET leaseUntil=NULL WHERE leaseId=?').run(lease.leaseId);
      const plan = receipt && JSON.parse(receipt.plan);
      const reducing = plan?.source === 'manual' && direction(plan) < 0;
      if (receipt && (!reducing || code === 'takeover' || code === 'emergency' || pause && receipt.sentAt === null)) {
        store.revoke(now(), receipt.deviceId, receipt.requestId);
        ctx.interrupt(receipt.requestId);
      }
      const keep = grant?.status === 'armed' && isRiskLimit(code);
      const detail = !keep ? 'unavailable' : !pause ? 'protected' : !stops.canTrigger(grant, now()) ? 'skipped' :
        store.active(accountId) ? 'deferred' : 'checking';
      saveBlock.run(accountId, roomId, code, now(), detail);
      const event = nextBlock.get(accountId, batchId ?? null);
      log(actor, code, {accountId, roomId, requestId: receipt?.requestId}, reason,
        {...event, leaseId: lease?.leaseId, detail, sample: JSON.parse(policy(accountId)?.sample ?? 'null')});
      rooms.stop(rooms.get({accountId}), reason);
      if (detail === 'checking') job = stops.start(grant, event.eventId);
      else if (grant && !continuing.has(detail)) stops.cancel(grant, detail === 'skipped' ? 'skipped' : 'revoked');
    });
    if (job) {
      jobs.add(job);
      job.then(() => jobs.delete(job), () => jobs.delete(job));
    }
  }

  function recoverStartup() {
    if (ctx.closed() || jobs.size || db.isTransaction) unavailable();
    transaction(db, () => {
      db.exec(`DELETE FROM td_safety_flight;
        DELETE FROM td_safety_review WHERE requestId NOT IN (SELECT requestId FROM td_control_receipt WHERE state='pending');
        UPDATE td_safety_review SET outcome=NULL;`);
      rooms.close();
      trials.recoverStartup();
      for (const row of activeLeases.all()) {
        if (!JSON.parse(row.scope).roomLeaseId) continue;
        db.prepare('UPDATE td_managed_lease SET leaseUntil=NULL WHERE leaseId=?').run(row.leaseId);
        const receipt = store.active(row.accountId);
        if (receipt && JSON.parse(receipt.plan).leaseId === row.leaseId) store.revoke(now(), row.deviceId, receipt.requestId);
      }
      const rows = [...listPolicies.all(), ...activeLeases.all().filter(supervised)];
      for (const row of rows) {
        if (!block(row.accountId)) trip(row, 'restart', null, messages.restart, false);
      }
      for (const row of db.prepare("SELECT * FROM td_safety_grant WHERE status IN ('armed','checking','pending')").all()) {
        stops.cancel(row, 'revoked');
        if (!block(row.accountId)) trip(row, 'restart', null, messages.restart, false);
        if (row.requestId) {
          const status = store.get(row.requestId)?.state;
          db.prepare('UPDATE td_safety_grant SET status=? WHERE grantId=?').run(status ?? 'revoked', row.grantId);
          db.prepare("UPDATE td_safety_block SET detail=? WHERE accountId=? AND detail='checking'")
            .run(status ?? 'unavailable', row.accountId);
        }
      }
      db.exec('DELETE FROM td_safety_watch;');
    });
    if (!reconciliation) return;
    const interrupted = db.prepare(`SELECT * FROM td_control_receipt WHERE state='pending'
      AND (owner GLOB 'operations:*' OR owner GLOB 'safety:*' AND
        NOT EXISTS (SELECT 1 FROM td_safety_grant g WHERE g.requestId=td_control_receipt.requestId))
      AND json_type(plan,'$.policyVersion')='text' AND reviewAfter>?`).all(now());
    for (const row of interrupted) {
      store.revoke(now(), row.deviceId, row.requestId);
      const job = cancelPending(store, store.get(row.requestId), reconciliation, underReview).catch(() => undefined);
      jobs.add(job);
      job.finally(() => jobs.delete(job));
    }
  }

  function expire() {
    const at = now();
    store.expire(at);
    rooms.expire();
    for (const row of activeLeases.all()) {
      const expired = row.leaseUntil <= at || row.expiresAt <= at || row.renewedAt > at;
      if (!supervised(row)) {
        if (expired || !access(row.deviceId, row.accountId, 'managed')) retire(row, at);
        continue;
      }
      if (!access(row.deviceId, row.accountId, 'managed') || !permitted(row.accountId, JSON.parse(row.scope).awemeId)) {
        trip(row, 'revoked', null, messages.revoked, false);
      } else if (expired) {
        trip(row, 'heartbeat', null, messages.heartbeat, false);
      } else {
        const receipt = store.active(row.accountId);
        if (receipt?.state !== 'pending' || receipt.reviewAfter > at || ctx.busy(receipt.requestId)) continue;
        trip(row, 'pendingHandover', null, messages.pendingHandover, false);
      }
    }
  }

  function checkWatch(lease, view, at) {
    const record = watch.get(lease.leaseId);
    if (!record) return null;
    const prior = JSON.parse(record.baseline);
    const {targets, orderBinding} = JSON.parse(lease.scope);
    if (roomBinding(view.rooms.find(room => room.roomId === lease.roomId)) !== orderBinding) return 'ended';
    const current = watched(view, {...lease, targets}, at);
    if (current.detailAt === prior.detailAt && isDeepStrictEqual(current.rows, prior.rows)) return null;
    const receipts = verified.all(lease.leaseId, prior.detailAt, current.detailAt);
    if (changes(prior, current, receipts)) return 'manual';
    saveWatch.run(lease.leaseId, JSON.stringify(current));
    return null;
  }

  function awaitingGrowth(grant, at) {
    if (!grant || at >= grant.expiresAt || at < grant.createdAt || !access(grant.deviceId, grant.accountId, 'safety')) return false;
    const row = store.active(grant.accountId);
    if (row?.state !== 'pending' || row.deviceId !== grant.deviceId || row.revokedAt !== null || row.sentAt < grant.createdAt ||
        !ctx.busy(row.requestId) || underReview(row.requestId)) return false;
    const plan = JSON.parse(row.plan);
    return plan.source === 'managed' && plan.policyVersion === projectPolicy?.policyVersion &&
      stops.compatible(grant.deviceId, plan.target, plan.growthAuthorization, false);
  }

  function assess(row, views) {
    const {deviceId, accountId} = row;
    const at = now();
    if (row.expiresAt <= at || row.createdAt > at) return {code: 'expired'};
    const prior = JSON.parse(row.sample);
    if (!access(deviceId, accountId, 'managed') || !permitted(accountId, prior.identity?.awemeId)) return {code: 'revoked'};
    const view = views(deviceId, accountId, true);
    const {state, code} = sample(view, row, prior, at);
    if (code) return {code};
    if (!isDeepStrictEqual(state.counters, prior.counters)) {
      state.budget = budgetSample(view.accounts.find(item => item.accountId === accountId), state, prior.budget);
      if (!updateSample.run(JSON.stringify(state), accountId, row.sample).changes) return {code: 'stale'};
    }
    const grant = armed(accountId);
    if (awaitingGrowth(grant, at)) return {};
    const lease = active(accountId);
    const change = lease && checkWatch(lease, view, at);
    if (change) return {code: change};
    const issue = capped(row.roomId, state, at) ? 'roomLimit' : breach(state, JSON.parse(row.limits));
    if (!grant) return {code: issue};
    if (!access(grant.deviceId, accountId, 'safety')) return {code: 'revoked'};
    if (grant.expiresAt <= at || grant.createdAt > at) return {code: 'expired'};
    try { stops.valid(grant, JSON.parse(grant.plan), at, false, view); }
    catch (error) { return {code: error instanceof ControlCapacityError ? 'capacity' : 'manual'}; }
    const pause = stops.hit(grant, state);
    return {code: issue ?? (pause ? 'stopLoss' : null), pause};
  }

  function monitor(accountId, views) {
    const current = block(accountId);
    if (!monitoring(current) || trials.busy({accountId})) return;
    const row = policy(accountId);
    const lease = active(accountId);
    if (!row && (!lease || !watch.get(lease.leaseId))) return;
    let result;
    try {
      if (row) result = assess(row, views ?? monitoringViews());
      else {
        const view = snapshot(lease.deviceId, scope(lease.deviceId).accountIds, accountId);
        const {code, state} = sample(view, lease, null, now());
        result = {code: code ?? (capped(lease.roomId, state, now()) ? 'roomLimit' : checkWatch(lease, view, now()))};
      }
    } catch {
      result = {code: 'stale'};
    }
    if (!result.code) return;
    if (current && isRiskLimit(result.code) && (!result.pause || current.detail === 'deferred' &&
        store.active(accountId)?.state === 'pending' && stops.canTrigger(armed(accountId), now()))) return;
    trip(row ?? lease, result.code, null, alertMessage(result.code), result.pause === true);
  }

  function tick() {
    if (ctx.closed()) return;
    if (db.isTransaction) unavailable();
    expire();
    trials.tick();
    const ids = new Set(listPolicies.all().map(row => row.accountId));
    for (const lease of activeLeases.all()) ids.add(lease.accountId);
    const views = monitoringViews();
    for (const id of ids) monitor(id, views);
    objects.tick();
    const grants = db.prepare("SELECT * FROM td_safety_grant WHERE status='checking' OR status='pending'").all();
    for (const row of grants) {
      if (row.expiresAt <= now() || !access(row.deviceId, row.accountId, 'safety') ||
          !access(row.deviceId, row.accountId, 'managed') || !permitted(row.accountId, JSON.parse(row.plan).identity?.awemeId)) {
        stops.cancel(row, 'revoked');
      }
    }
  }

  function patrol() {
    if (ctx.closed()) return;
    if (guarded.get()) tick();
    else trials.tick();
  }

  function requirePolicy(deviceId, target, increasing, roomLeaseId, increase) {
    const {accountId, roomId} = target;
    if (block(accountId) || roomBlock.get(roomId) || trials.busy(target)) blocked();
    const room = rooms.check(deviceId, target, roomLeaseId, increasing);
    if (room && (increase?.rateLimit !== undefined || increase?.rate !== undefined) &&
        JSON.parse(room.sample).growth?.autonomous === true) fail(409, '自主托管未授权调幅。');
    if (increasing && guardedRoom.get(roomId, accountId) &&
        (!room || !increase || !stops.compatible(deviceId, {...increase, accountId, roomId}, JSON.parse(room.sample).growth, true))) blocked();
    const row = policy(accountId);
    if (row && !permitted(accountId, JSON.parse(row.sample).identity?.awemeId)) denied();
    if (row && (row.roomId !== roomId || row.deviceId !== deviceId || row.createdAt > now() || row.expiresAt <= now()) ||
        !row && !room && increasing && strict(deviceId)) missing();
    return {row, room};
  }

  function checkLease(deviceId, request) {
    const {accountId, roomId, leaseId} = request;
    const lease = active(accountId);
    if (!request.targets && (lease?.leaseId !== leaseId || lease.deviceId !== deviceId || lease.roomId !== roomId)) {
      fail(409, '托管授权已失效。');
    }
    monitor(accountId);
    const {targets, roomLeaseId} = request.targets ? request : JSON.parse(lease.scope);
    const {row, room} = requirePolicy(deviceId, request, targets.some(growth), roomLeaseId, targets[0]);
    if (!row && (room || strict(deviceId))) {
      const view = snapshot(deviceId, scope(deviceId).accountIds, accountId);
      const {state} = sample(view, request, null, now());
      if (!state) fail(409, messages.stale);
      if (!permitted(accountId, state.identity.awemeId)) denied();
      if (capped(roomId, state, now())) blocked();
    }
    if (room && request.action === 'claimManaged' && targets.some(growth)) {
      return (view, at) => {
        if (at < room.at || at >= Math.min(room.leaseUntil, room.deadline)) fail(409, messages.heartbeat);
        const {state} = roomSample(view, roomId, room.state, at);
        if (!state || !isDeepStrictEqual(state.counters, room.state.counters)) fail(409, messages.stale);
        return state.spendSince;
      };
    }
  }

  function checkCreation(deviceId, target) {
    const {accountId, roomId} = target;
    permission(deviceId, accountId, 'managed');
    const {row, room} = requirePolicy(deviceId, target, true, target.roomLeaseId);
    if (!row && !room) missing();
    const at = now();
    const view = snapshot(deviceId, accountIds(deviceId), accountId);
    const {state} = sample(view, target, row ? JSON.parse(row.sample) : null, at);
    if (state && !permitted(accountId, state.identity.awemeId)) denied();
    const limits = row && JSON.parse(row.limits);
    if (!state || capped(roomId, state, at) || limits && breach(state, limits) || !state.roomSpendFen || state.counters.orders < 1 ||
        state.counters.spendFen !== state.roomSpendFen || armed(accountId)) blocked();
    if (room) state.identity.roomLeaseId = room.leaseId;
    const roomRemaining = (room?.roomLimitFen ?? roomLimit.get(roomId, at, at).amount) - state.roomSpendFen;
    const accountRemaining = (limits?.accountLimitFen ?? room.roomLimitFen) - state.accountSpendFen;
    const account = view.accounts.find(item => item.accountId === accountId);
    const expiresAt = room ? Math.min(room.leaseUntil, room.deadline) : row.expiresAt;
    return {state, detail: account.detail, roomRemaining, accountRemaining, expiresAt};
  }

  function recordCreation(deviceId, receipt, reviewing) {
    const {state, edition, projectId, promotionId, enabled, observedAt} = receipt;
    log(deviceId, reviewing ? 'reviewCreation' : 'creation', receipt, receipt.message,
      {state, edition, projectId, promotionId, enabled, observedAt});
  }

  function claimed(deviceId, request) {
    const {accountId, targets, leaseId} = request;
    permission(deviceId, accountId, 'managed');
    const {row, room} = requirePolicy(deviceId, request, targets.some(growth), request.roomLeaseId, targets[0]);
    if (!row && !room && !strict(deviceId)) return;
    const view = snapshot(deviceId, scope(deviceId).accountIds, accountId);
    saveWatch.run(leaseId, JSON.stringify(watched(view, request, now())));
    objects.remember(active(accountId));
    log(deviceId, 'claimManaged', request, '已核实本场托管对象和原值。', {leaseId});
  }

  function guard(deviceId, plan) {
    const {target, source} = plan;
    permission(deviceId, target.accountId, source);
    if (!permitted(target.accountId, plan.identity?.awemeId)) denied();
    const manual = source === 'manual';
    const increasing = direction(plan) > 0;
    if (trials.busy(target) || manual && increasing && guardedRoom.get(target.roomId, target.accountId)) blocked();
    if (manual && increasing && (block(target.accountId) || roomBlock.get(target.roomId))) blocked();
    if (manual && increasing && plan.layers.length && policy(target.accountId)) blocked();
    if (manual && rooms.get(target)) fail(409, '请先停止本场托管，或由管理员接管。');
    const lease = !manual && active(target.accountId);
    if (!manual && (lease?.leaseId !== plan.leaseId || lease.leaseUntil <= now() || lease.deviceId !== deviceId)) blocked();
    const {row, room} = manual ? {} : requirePolicy(deviceId, target, increasing, JSON.parse(lease.scope).roomLeaseId, target);
    const deadline = Math.min(lease?.leaseUntil ?? Infinity, lease?.expiresAt ?? Infinity,
      row?.expiresAt ?? Infinity, room?.leaseUntil ?? Infinity, room?.deadline ?? Infinity);
    if (!db.isTransaction) return deadline;
    const at = now();
    const assessSpend = !!row || !!room || !manual && strict(deviceId) ||
      increasing && roomLimit.get(target.roomId, at, at).amount !== null;
    if (!assessSpend && plan.orderBinding === undefined) return deadline;
    const view = snapshot(deviceId, accountIds(deviceId), assessSpend ? target.accountId : 'summary');
    if (roomBinding(view.rooms.find(room => room.roomId === target.roomId)) !== plan.orderBinding) blocked();
    if (!assessSpend) return deadline;
    const {state} = sample(view, target, row ? JSON.parse(row.sample) : null, at);
    if (!state || capped(target.roomId, state, at) || row && breach(state, JSON.parse(row.limits))) blocked();
    const grant = armed(target.accountId);
    if (grant && stops.hit(grant, state)) blocked();
    return deadline;
  }

  function check(deviceId, plan) {
    const {accountId} = plan.target;
    monitor(accountId);
    guard(deviceId, plan);
  }

  function manualCommit(deviceId, plan) {
    if (!db.isTransaction || plan.source !== 'manual') unavailable();
    const {target} = plan;
    const current = policy(target.accountId);
    if (!current || !monitoring(block(target.accountId)) || !plan.layers.length) return;
    const grant = armed(target.accountId);
    if (grant) {
      const object = JSON.parse(grant.limits);
      if (object.roomId !== target.roomId || !(object.edition === target.edition && object.id === target.id ||
          object.edition === 'task' && target.edition === 'standard' && object.projectId === target.id)) return;
    }
    trip(current, 'manual', deviceId, messages.manual, false);
  }

  function checkOriginal(deviceId, plan, detail, unchanged) {
    const {edition, id} = plan.target;
    if (plan.source !== 'managed') return;
    const record = watch.get(plan.leaseId);
    if (!record) return;
    const original = JSON.parse(record.baseline).rows.find(row => row.edition === edition && row.id === id);
    if (unchanged && original && isDeepStrictEqual(original.settings, settings(detail, plan.identity))) return;
    trip(plan.target, 'manual', deviceId, messages.manual, false);
    blocked();
  }

  function configure(deviceId, body, views) {
    checkRequest(body, ['accountId', 'roomId', ...amount, 'noOrderMinutes', 'durationMinutes'], ['noOrderSpendFen']);
    const {action, accountId, roomId, ...limits} = body;
    if (amount.some(key => !positive(body[key])) ||
        !duration(body.noOrderMinutes) || Object.hasOwn(body, 'noOrderSpendFen') && !positive(body.noOrderSpendFen)) invalid();
    permission(deviceId, accountId, 'managed');
    if (block(accountId) || roomBlock.get(roomId)) blocked();
    if (rooms.get(body) || active(accountId) || store.active(accountId) || armed(accountId) || trials.busy(body) ||
        policy(accountId) && policy(accountId).deviceId !== deviceId) fail(409, '请先处理原有授权或未决请求。');
    const view = views(deviceId, accountId, false);
    const at = now();
    const {state, code} = sample(view, body, null, at);
    if (!state) fail(409, messages[code]);
    if (!permitted(accountId, state.identity.awemeId)) denied();
    const expiresAt = at + limits.durationMinutes * 60_000;
    state.budget = budgetSample(view.accounts.find(item => item.accountId === accountId), state, null);
    savePolicy.run(accountId, roomId, deviceId, at, expiresAt, JSON.stringify(limits), JSON.stringify(state));
    log(deviceId, action, body, '已设置本场及本户资金风控策略。', {limits, expiresAt});
  }

  function reportFault(deviceId, body) {
    checkRequest(body, ['accountId', 'roomId', 'leaseId'], []);
    permission(deviceId, body.accountId, 'managed');
    const lease = active(body.accountId);
    if (lease?.deviceId !== deviceId || lease.leaseId !== body.leaseId || lease.roomId !== body.roomId ||
        lease.leaseUntil <= now()) denied();
    trip(body, 'modelFault', deviceId, messages.modelFault, false);
  }

  function manual(deviceId, body) {
    const {action, accountId, roomId, reason} = body;
    if (action === 'emergency') {
      checkRequest(body, ['reason'], []);
      const ids = scope(deviceId).adminAccountIds;
      if (!ids.length) denied();
      const batchId = randomUUID();
      for (const id of ids) {
        const current = store.active(id);
        const room = trials.roomId(id) ?? active(id)?.roomId ?? rooms.get({accountId: id})?.roomId ?? policy(id)?.roomId ?? block(id)?.roomId ??
          (current ? JSON.parse(current.plan).identity.roomId : null);
        trip({accountId: id, roomId: room}, action, deviceId, reason, false, batchId);
      }
      return;
    }
    checkRequest(body, ['accountId', 'roomId', 'reason'], action === 'resume' ? ['eventId', 'version'] : []);
    permission(deviceId, accountId, 'admin');
    const current = block(accountId);
    if (action === 'resume') {
      if (!current?.eventId || current.eventId !== body.eventId || current.version !== body.version ||
          current.roomId !== null && current.roomId !== roomId) {
        fail(409, '接管记录已变化，请刷新后重新核对接管场次和事件编号。');
      }
      if (activeGrants.get(accountId)) fail(409, '请先核查并处理原独立暂停授权。');
      if (store.active(accountId) || trials.busy(body) || current.roomId === null &&
          !snapshot(deviceId, accountIds(deviceId), 'summary').rooms.some(room =>
            room.roomId === roomId && room.status === 'LIVING' && room.accountIds.includes(accountId))) {
        fail(409, '请先核查接管场次和未决请求。');
      }
      if (!releaseBlock.run(accountId, current.roomId, body.eventId, body.version).changes) blocked();
      db.prepare('DELETE FROM td_safety_policy WHERE accountId=?').run(accountId);
      db.prepare(`DELETE FROM td_safety_room_block WHERE roomId=?
        AND NOT EXISTS (SELECT 1 FROM td_safety_block WHERE roomId=?)`).run(roomId, roomId);
      objects.clear(accountId);
      const {eventId, version, batchId} = current;
      log(deviceId, action, body, reason, {eventId, version, batchId});
      return;
    }
    const row = store.active(accountId);
    const expected = trials.roomId(accountId) ?? active(accountId)?.roomId ?? rooms.get({accountId})?.roomId ?? policy(accountId)?.roomId ??
      (row ? JSON.parse(row.plan).target.roomId : null);
    if (expected && roomId !== expected) fail(409, '指定场次与本户当前操作不一致。');
    trip(body, 'takeover', deviceId, reason, false);
  }

  function list(deviceId, views) {
    const permissions = scope(deviceId);
    const visible = new Set([...permissions.adminAccountIds, ...permissions.controlAccountIds]);
    const admin = new Set(permissions.adminAccountIds);
    const own = row => admin.has(row.accountId) || row.deviceId === deviceId && visible.has(row.accountId);
    const asOf = now();
    const rows = pending(deviceId, permissions, asOf);
    const alerts = rows.map(({accountId, roomId, requestId, sentAt}) =>
      ({accountId, roomId, requestId, at: sentAt, code: 'pending', message: messages.pending}));
    for (const row of creations.iterate()) {
      const {accountId, roomId, requestId, edition, sentAt, observedAt} = row;
      if (!admin.has(accountId) && (row.deviceId !== deviceId || !permissions.managedAccountIds.includes(accountId))) continue;
      const {projectId = null, promotionId = null, enabled = null} = JSON.parse(row.observed) ?? {};
      const message = enabled ? '高风险，回读发现新广告开启，请立即按完整 ID 人工核查并暂停，勿重复提交。' :
        '新建广告结果待核实，请按原请求复核，勿重复提交。';
      alerts.push({accountId, roomId, requestId, edition, projectId, promotionId, enabled, message,
        code: 'pending', creation: true, at: observedAt ?? sentAt});
    }
    for (const row of listBlocks.all()) {
      if (!visible.has(row.accountId)) continue;
      const extra = row.code === 'capacity' ? '' : row.detail === 'verified' ? '中心已独立核实授权对象暂停。' :
        row.detail === 'protected' ? '托管已停止，原独立止损仍按本户触发金额和期限执行。' :
        row.detail === 'deferred' ? '原请求待核实，独立暂停暂不能发出，请立即人工核查广告。' :
        row.detail === 'skipped' ? '未核实暂停，请立即人工核查平台广告。' :
        row.detail === 'checking' ? '独立暂停请求正在核查。' :
        row.detail === 'pending' ? messages.unverified : alertMessage(row.detail) ?? '请人工核查平台广告。';
      const result = objects.summary(row, deviceId, admin.has(row.accountId));
      alerts.push({...row, objects: result.objects, message: alertMessage(row.code) + extra + result.text});
    }
    const read = views ?? monitoringViews();
    const policies = listPolicies.all().filter(own).map(row => {
      const {accountId, roomId, createdAt, expiresAt} = row;
      const {roomSpendFen, accountSpendFen, since, lastConversionAt, counters, baseFen} = JSON.parse(row.sample);
      const effectiveRoomLimitFen = roomLimit.get(roomId, asOf, asOf).amount;
      let view;
      try { view = read(row.deviceId, accountId, true); }
      catch { view = null; }
      return {accountId, roomId, deviceId: ctx.label(row.deviceId), createdAt, expiresAt, roomSpendFen, accountSpendFen,
        ...JSON.parse(row.limits), noOrderSince: since ?? null, effectiveRoomLimitFen,
        lastConversionAt: lastConversionAt ?? null, noOrderThrough: counters.through,
        noOrderAccruedFen: Number.isSafeInteger(baseFen) ? counters.spendFen - baseFen : null,
        commitment: stops.commitment(row, asOf, effectiveRoomLimitFen, view),
        status: block(accountId) ? 'blocked' : 'active'};
    });
    const ids = JSON.stringify([...visible]), admins = JSON.stringify([...admin]);
    const grants = db.prepare(`SELECT g.*,(SELECT observedAt FROM td_control_receipt WHERE requestId=g.requestId) AS observedAt
      FROM td_safety_grant g WHERE accountId IN (SELECT value FROM json_each(?))
      AND (deviceId=? OR accountId IN (SELECT value FROM json_each(?)))
      ORDER BY status IN ('checking','pending','armed') DESC,createdAt DESC,rowid DESC LIMIT 1024`).all(ids, deviceId, admins)
      .map(row => {
        const {grantId, limits, createdAt, expiresAt, deviceId, requestId, status, observedAt} = row;
        return {grantId, ...JSON.parse(limits), createdAt, expiresAt, deviceId: ctx.label(deviceId), requestId, status, observedAt,
          ...stops.summary(row)};
      });
    const audit = db.prepare(`SELECT at,action,deviceId,accountId,roomId,requestId,reason,
      CASE WHEN json_valid(evidence) AND (action='resolve' OR json_type(evidence,'$.eventId')='text')
        THEN evidence END AS resolution FROM td_safety_event
      WHERE accountId IN (SELECT value FROM json_each(?)) AND (actor=? OR accountId IN (SELECT value FROM json_each(?)))
      ORDER BY seq DESC LIMIT 100`).all(ids, deviceId, admins).map(({resolution, ...event}) => {
        if (!resolution || !admin.has(event.accountId)) return event;
        const {step, value, stopped, eventId, version, batchId} = JSON.parse(resolution) ?? {};
        if (eventId) return {...event, eventId, version, batchId};
        if (!stopped?.manualReview) return event;
        const {officialRecord, disposition} = stopped.manualReview;
        return {...event, step, officialRecord, disposition, observed: value};
      });
    return {asOf, permissions, pending: rows, alerts, policies, grants, trials: trials.list(deviceId, permissions), audit};
  }

  async function dispatch(deviceId, body, connection) {
    if (ctx.closed() || db.isTransaction) unavailable();
    scope(deviceId);
    const action = body?.action;
    if (rooms.handles(action)) {
      if (action !== 'stopRoom') expire();
      return rooms.dispatch(deviceId, body);
    }
    if (action === 'list') {
      checkRequest(body, [], []);
      return list(deviceId);
    }
    if (trials.handles(action)) {
      await trials.dispatch(deviceId, body, connection);
      return list(deviceId);
    }
    const views = action === 'configure' ? monitoringViews() : null;
    if (action === 'inspect' || action === 'resolve') {
      await recover(deviceId, body, connection);
      if (action === 'resolve') trials.resolved(body.requestId);
    } else transaction(db, () => {
      if (action === 'configure') configure(deviceId, body, views);
      else if (action === 'grant') stops.grant(deviceId, body);
      else if (action === 'revoke') stops.revoke(deviceId, body);
      else if (action === 'modelFault') reportFault(deviceId, body);
      else if (['takeover', 'emergency', 'resume'].includes(action)) manual(deviceId, body);
      else invalid();
    });
    if (action === 'configure') {
      for (const row of listPolicies.all()) if (row.roomId === body.roomId) monitor(row.accountId, views);
    }
    return list(deviceId, views);
  }

  async function idle() {
    await Promise.all([...jobs]);
    await Promise.all([trials.idle(), stops.idle()]);
    await ctx.idle();
    await objects.idle();
  }

  async function close() {
    rooms.close();
    await Promise.all([trials.close(), ctx.close(), objects.close()]);
    await idle();
  }

  return {dispatch, tick, patrol, recoverStartup, expire, close, idle, strict, accountIds, access, permission, check, checkLease, checkOriginal, underReview,
    claimed, guard, manualCommit, roomGoal, growthAuthorization: rooms.growthAuthorization, checkCreation, recordCreation, monitoredAccounts,
    roomAccounts: rooms.accounts, enter: ctx.enter, busy: ctx.busy};
}
