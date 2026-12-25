import {createHash, randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {transaction} from '../runtime/transaction.mjs';
import {matches} from './operations-evidence.mjs';
import {receiptKey, resolveReceipt, reviewOutcome, reviewReceipt, samePending, stoppedOutcome} from './operations-receipts.mjs';
import {matchesGateway, officialRecord} from './receipt-state.mjs';
import {settings} from './risk.mjs';
import {checkRequest, count, denied, earliestReview, fail, independent, invalid, readyForReview} from './safety-common.mjs';

const stale = () => fail(409, '原请求仍在执行、尚未到核查时间或核查证据已变化，请按原请求重新核查。');
const reviewMs = 60_000;
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function observation(json) {
  const saved = JSON.parse(json);
  return saved?.approvalDigest ? saved : {value: saved};
}

export function createRecovery(ctx, objects, reconciliation, projectPolicy) {
  const {db, store, scope, log, now, access, busy, run, label} = ctx;
  db.exec(`CREATE TABLE IF NOT EXISTS td_safety_review (
    requestId TEXT PRIMARY KEY, reviewId TEXT NOT NULL UNIQUE, deviceId TEXT NOT NULL,
    observedAt INTEGER NOT NULL, value TEXT NOT NULL, outcome TEXT, step INTEGER NOT NULL, sentAt INTEGER NOT NULL
  ) STRICT;`);
  const review = db.prepare('SELECT * FROM td_safety_review WHERE requestId=?');
  const takenOver = db.prepare(`SELECT 1 FROM td_control_receipt r JOIN td_safety_block b ON b.accountId=r.accountId
    WHERE r.requestId=? AND r.state='pending' AND r.revokedAt IS NOT NULL AND b.code IN ('takeover','emergency')`);
  const save = db.prepare('INSERT OR REPLACE INTO td_safety_review VALUES(?,?,?,?,?,?,?,?)');
  const unresolved = db.prepare(`SELECT * FROM td_control_receipt WHERE state='pending' AND
    (owner GLOB 'operations:*' OR owner GLOB 'safety:*') ORDER BY sentAt,requestId`);

  async function outcome(row, plan, result, receipt, signal) {
    const {step} = row;
    if (projectPolicy && !reconciliation || result.value.projectId !== plan.before.projectId) return null;
    const stopped = stoppedOutcome(row, receipt?.state, receipt);
    if (stopped) return {state: stopped === 'revoked' ? 'skipped' : stopped, stopped: receipt};
    if (!reconciliation && !Object.hasOwn(plan, 'policyVersion') && matches(plan, step - 1, result.value)) {
      return {state: step === 1 ? 'skipped' : 'partial'};
    }
    return reviewOutcome(row, plan, result, receipt, reconciliation, signal);
  }

  function pending(deviceId, permissions, at) {
    const rows = [];
    for (const row of unresolved.iterate()) {
      const {requestId, accountId, sentAt, observedAt, createdAt, step} = row;
      const admin = permissions.adminAccountIds.includes(accountId);
      const plan = JSON.parse(row.plan);
      const {target, before, source, identity, layers} = plan;
      if (!admin && (row.deviceId !== deviceId || !access(deviceId, accountId, source))) continue;
      const record = review.get(requestId);
      const check = record?.value === 'null' ? null : record;
      const canInspect = admin && readyForReview(row, at) && !busy(requestId);
      const {value, proof, stopped, manual, approvalDigest} = observation(check?.value ?? row.observed);
      const own = check?.deviceId === deviceId && check.observedAt >= sentAt && check.observedAt <= at &&
        at - check.observedAt < reviewMs && approvalDigest === receiptKey(row).approvalDigest &&
        check.step === step && check.sentAt === sentAt;
      const canClose = canInspect && own && !!check.outcome;
      const canResolveManually = canInspect && own && !!manual && manual.reviewer === fingerprint([deviceId, permissions.operatorId]);
      rows.push({requestId, accountId, roomId: identity.roomId, deviceId: label(row.deviceId), source,
        target, before, sentAt, reviewAfter: earliestReview(row, plan),
        createdAt, step, layers, observedAt: check?.observedAt ?? observedAt,
        observed: value, reviewId: own ? check.reviewId : null,
        ...(stopped && {gatewayState: stopped.state}),
        ...(canResolveManually && {canResolveManually, gatewayState: manual.gateway.state,
          permitAt: manual.gateway.sentAt, transportAt: manual.gateway.transportAt ?? null,
          ...(manual.gateway.platform && {officialRequestId: manual.gateway.platform.officialRequestId})}),
        ...(proof && {historical: {observedAt: proof.observedAt, value: proof.value, source: proof.source}}),
        outcome: check?.outcome ?? null, canInspect, canClose});
    }
    return rows;
  }

  function requirePending(deviceId, requestId) {
    const row = store.get(requestId);
    if (!row || !scope(deviceId).adminAccountIds.includes(row.accountId)) denied();
    if (!readyForReview(row, now())) stale();
    const plan = JSON.parse(row.plan);
    if (plan.identity.company !== 'orgalpha' || plan.identity.accountId !== row.accountId ||
        plan.identity.projectId !== plan.before.projectId || !count(row.step) || row.step < 1 ||
        row.step > plan.layers.length || Object.entries(plan.target).some(([key, value]) =>
          plan.identity[key] !== value)) stale();
    return {row, plan};
  }

  function requireReview(deviceId, row, reviewId, manual) {
    const saved = review.get(row.requestId);
    const at = now();
    if (!saved || saved.reviewId !== reviewId || saved.deviceId !== deviceId || saved.sentAt !== row.sentAt ||
        saved.step !== row.step || saved.observedAt < row.sentAt || saved.observedAt > at ||
        at - saved.observedAt >= reviewMs || (manual ? !observation(saved.value).manual : !saved.outcome) ||
        observation(saved.value).approvalDigest !== receiptKey(row).approvalDigest) stale();
    return saved;
  }

  async function recover(deviceId, body, connection) {
    const {action, requestId, reviewId} = body;
    const close = action === 'resolve';
    const manual = close && (Object.hasOwn(body, 'officialRecord') || Object.hasOwn(body, 'disposition'));
    const record = manual ? ['officialRecord','disposition'] : [];
    checkRequest(body, close ? ['requestId', 'reviewId', 'reason', ...record] : ['requestId'], []);
    if (close && typeof reviewId !== 'string') invalid();
    if (manual && (!officialRecord(body.officialRecord) || body.officialRecord === requestId ||
        !['executed', 'notExecuted'].includes(body.disposition))) invalid();
    const {row, plan} = requirePending(deviceId, requestId);
    if (close) requireReview(deviceId, row, reviewId, manual);
    const reviewer = fingerprint([deviceId, scope(deviceId).operatorId]);
    const {accountId, sentAt, step} = row;
    const {approvalDigest} = receiptKey(row);
    const event = {accountId, roomId: plan.identity.roomId, requestId};
    await run(requestId, async controllerSignal => {
      const signal = connection ? AbortSignal.any([controllerSignal, connection.signal]) : controllerSignal;
      const guarded = () => {
        if (signal.aborted || connection && !connection.authorize()) denied();
        const latest = requirePending(deviceId, requestId).row;
        if (!samePending(row, latest) || reviewer !== fingerprint([deviceId, scope(deviceId).operatorId])) stale();
        return latest;
      };
      const prior = transaction(db, () => {
        const current = guarded();
        const prior = close ? requireReview(deviceId, current, reviewId, manual) : null;
        // 网关可能先完成取消。独立回读失败或中心重启时也要保留管理员接管。
        if (!close && approvalDigest) save.run(requestId, randomUUID(), deviceId, 0, 'null', null, step, sentAt);
        else db.prepare("UPDATE td_safety_review SET value='null',outcome=NULL WHERE requestId=?").run(requestId);
        store.revoke(now(), row.deviceId, requestId);
        return prior;
      });
      let receipt, result;
      try {
        receipt = await reviewReceipt(row, reconciliation, signal);
      } catch {
        log(deviceId, 'inspectFailed', event, '中台未能确认原请求状态，保留未决锁。', null);
        fail(409, '中台未能确认原请求状态，请稍后按原请求复核。');
      }
      guarded();
      try {
        result = await independent(ctx, plan.identity, sentAt, signal);
      } catch {
        log(deviceId, 'inspectFailed', event, '原请求独立回读失败，保留未决锁。', null);
        fail(409, '原请求独立回读失败，请核对归属、明细和开关。');
      }
      const {observedAt, value} = result;
      const same = !plan.original || isDeepStrictEqual(settings(result.detail, plan.identity, plan.route === undefined), plan.original);
      let conclusion;
      try {
        if (same || receipt?.state === 'resolved') conclusion = await outcome(row, plan, result, receipt, signal);
      } catch {
        log(deviceId, 'inspectFailed', event, '中台未能核实原请求，保留未决锁。', null);
        fail(409, '中台未能核实原请求，请稍后按原请求复核。');
      }
      let {state = null, stopped} = conclusion ?? {};
      const {proof, gateway} = conclusion ?? {};
      const unresolved = !state && value.projectId === plan.before.projectId && typeof reconciliation?.resolve === 'function' &&
        ['pending','accepted','uncertain'].includes(receipt?.state) && matchesGateway(row, receipt);
      const evidence = {value, ...(approvalDigest && {approvalDigest}), ...(proof && {proof}), ...(stopped && {stopped}),
        ...(gateway && {gateway}), ...(unresolved && {manual: {gateway: receipt, reviewer}})};
      const saved = JSON.stringify(approvalDigest ? evidence : value);
      const matchesPrior = close && prior.outcome === state && observedAt >= prior.observedAt &&
        isDeepStrictEqual(evidence, observation(prior.value));
      if (manual && matchesPrior && unresolved) {
        guarded();
        if (now() - prior.observedAt >= reviewMs || observedAt > now()) stale();
        const review = {reviewId, reviewer, reasonHash: fingerprint(body.reason), checkedAt: prior.observedAt,
          officialRecord: body.officialRecord, disposition: body.disposition};
        try {
          stopped = await resolveReceipt(row, result, review, receipt, reconciliation, signal);
        } catch {
          log(deviceId, 'inspectFailed', event, '核销回执未确认，按原号重新核查。', {reviewId, step, review});
          fail(409, '核销回执未确认，请按原请求重新独立核查。');
        }
        state = step === 2 ? 'partial' : 'skipped';
        evidence.stopped = stopped;
      }
      const changed = transaction(db, () => {
        guarded();
        const at = now();
        if (observedAt > at) stale();
        if (!close) {
          save.run(requestId, randomUUID(), deviceId, observedAt, saved, state, step, sentAt);
          log(deviceId, 'inspect', event, '已按原请求独立核查现值，等待显式结案。', {observedAt, ...evidence, state});
          return;
        }
        if (!matchesPrior || !state || at - prior.observedAt >= reviewMs) {
          save.run(requestId, randomUUID(), deviceId, observedAt, JSON.stringify({value}), null, step, sentAt);
          log(deviceId, 'conflict', event, '当前核查结果与原证据不一致，保留未决锁。', {observedAt, ...evidence});
          return true;
        }
        if (!store.settle(requestId, step, state, result, proof, stopped ?? gateway)) stale();
        objects.observed(plan.identity, result);
        if (plan.source === 'safety') {
          db.prepare('UPDATE td_safety_grant SET status=? WHERE requestId=?').run(state, requestId);
          db.prepare("UPDATE td_safety_block SET detail=? WHERE accountId=? AND detail='pending'").run(state, accountId);
        }
        log(deviceId, 'resolve', event, body.reason, {reviewId, step, observedAt, ...evidence, state});
      });
      if (changed) stale();
    }, true);
  }

  return {pending, recover, underReview: requestId => !!review.get(requestId) || !!takenOver.get(requestId)};
}
