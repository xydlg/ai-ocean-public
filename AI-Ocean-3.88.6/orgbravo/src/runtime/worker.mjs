import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as yieldLoop, setTimeout as sleep } from 'node:timers/promises';
import { applyShadowAction, listOpenShadowPlans } from '../delivery/shadow.mjs';
import { evaluateShadow, registerPolicy } from '../delivery/evaluate.mjs';
import { writeOrderEvent, writeSegment } from '../timeline/timeline.mjs';
import { captureOpening, saveReview } from '../knowledge/library.mjs';
import { claimJob, enqueueJob, enqueueSystemJob, failJob, finishJob, releaseStartWaiters, waitForSessionStart } from './jobs.mjs';
import { queueEvaluation, transaction } from './store.mjs';

export const jobKinds = ['session.start','session.close','delivery.launch','delivery.action','policy.evaluate','order.event','transcript.segment'];

function keyFor(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** 立即冻结新的影子投放，关停模拟对象由有界批次恢复执行。 */
export function requestClose(db, {sessionId, key, requestedAtMs}, {clock = Date.now} = {}) {
  if (!Number.isSafeInteger(requestedAtMs) || requestedAtMs < 0 || requestedAtMs > clock()) {
    throw new Error('立即收场需要已发生的请求时间');
  }
  return transaction(db, () => {
    const status = db.prepare('SELECT status FROM sessions WHERE id=?').get(sessionId)?.status;
    if (!status) throw new Error('场次不存在');
    const job = enqueueJob(db,{sessionId,key,kind:'session.close',payload:{},runAtMs:requestedAtMs});
    if (status !== 'closed') db.prepare("UPDATE sessions SET status='closing' WHERE id=?").run(sessionId);
    releaseStartWaiters(db, sessionId, true);
    return job;
  });
}

function launch(db, job, nowMs) {
  const { accountId, edition, planKey, template, budgetFen, bidFen } = job.payload;
  const scope = { sessionId:job.sessionId, accountId, edition, planKey };
  const status = db.prepare('SELECT status FROM sessions WHERE id=?').get(job.sessionId)?.status;
  if (status === 'preparing') return {outcome:'waiting_start'};
  if (status !== 'running') return {outcome:'superseded'};
  const create = applyShadowAction(db,{...scope, action:'create', key:keyFor(['launch-create',job.id]),
    template,budgetFen,bidFen},{nowMs});
  if (create.outcome !== 'simulated') return create;
  const enabled = applyShadowAction(db,{...scope, action:'set_enabled', key:keyFor(['launch-enable',job.id]),
    expected:false,value:true},{nowMs});
  if (enabled.outcome === 'simulated' && job.payload.policy) {
    const {refEntityId,policyVersion,stopLossFen,maxAgeMs} = job.payload.policy;
    const policy = {...scope,refEntityId,policyVersion,stopLossFen,maxAgeMs};
    registerPolicy(db,policy);
    const last = db.prepare('SELECT sample_key,ingested_ms FROM observations WHERE session_id=? AND account_id=? AND edition=? ORDER BY observed_ms DESC,sample_key DESC LIMIT 1')
      .get(scope.sessionId,scope.accountId,scope.edition);
    if (last) queueEvaluation(db,policy,last.sample_key,last.ingested_ms);
  }
  return enabled;
}

function closeBatch(db, job, nowMs) {
  const session = db.prepare('SELECT status,mode FROM sessions WHERE id=?').get(job.sessionId);
  if (session.status === 'closed') return;
  db.prepare("UPDATE sessions SET status='closing' WHERE id=?").run(job.sessionId);
  releaseStartWaiters(db, job.sessionId, true);
  const open = session.mode === 'shadow' ? listOpenShadowPlans(db,{sessionId:job.sessionId,limit:50}) : [];
  for (const plan of open) {
    const receipt = applyShadowAction(db, { sessionId:job.sessionId, ...plan, action:'set_enabled',
      key:keyFor(['close',job.id,plan.accountId,plan.edition,plan.planKey]), expected:true, value:false },{nowMs});
    if (receipt.outcome !== 'simulated' && receipt.outcome !== 'unchanged') throw new Error('模拟计划未能确认关闭');
  }
  if (open.length === 50) {
    enqueueSystemJob(db, { sessionId:job.sessionId, key:'close-'+job.id, kind:'session.close', payload:{}, runAtMs:nowMs });
  } else {
    db.prepare("UPDATE sessions SET status='closed' WHERE id=?").run(job.sessionId);
    const { revision } = saveReview(db,job.sessionId,nowMs);
    return {reviewRevision:revision};
  }
}

function handle(db, job, nowMs) {
  const { payload, sessionId } = job;
  if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('任务需要对象载荷');
  if ('sessionId' in payload && payload.sessionId !== sessionId) throw new Error('任务载荷场次冲突');
  switch (job.kind) {
    case 'session.start': {
      const session = db.prepare('SELECT status FROM sessions WHERE id=?').get(sessionId);
      if (['closing','closed'].includes(session.status)) return {outcome:'superseded'};
      db.prepare("UPDATE sessions SET status='running' WHERE id=? AND status='preparing'").run(sessionId);
      releaseStartWaiters(db, sessionId);
      return {openingReferences:captureOpening(db,sessionId)};
    }
    case 'session.close': return closeBatch(db, job, nowMs);
    case 'knowledge.backfill': return {reviewRevision:saveReview(db,sessionId,nowMs).revision};
    case 'delivery.launch': return launch(db,job,nowMs);
    case 'delivery.action': {
      const result = applyShadowAction(db,{...payload,sessionId,key:keyFor(['delivery-action',job.id])},{nowMs});
      refreshClosedReview(db,sessionId,nowMs);
      return result;
    }
    case 'policy.evaluate': {
      const { status } = db.prepare('SELECT status FROM sessions WHERE id=?').get(sessionId);
      if (['closing','closed'].includes(status)) return {outcome:'superseded'};
      return evaluateShadow(db,{...payload,sessionId,key:keyFor(['policy-request',job.id])},nowMs);
    }
    case 'order.event':
    case 'transcript.segment': {
      const write = job.kind === 'order.event' ? writeOrderEvent : writeSegment;
      const result = write(db,{receivedAtMs:nowMs,...payload,sessionId});
      if (result === 'inserted') refreshClosedReview(db,sessionId,nowMs);
      return result;
    }
    default: throw new Error('不支持的任务类型');
  }
}

function refreshClosedReview(db,sessionId,nowMs) {
  if (db.prepare('SELECT status FROM sessions WHERE id=?').get(sessionId).status === 'closed') {
    saveReview(db,sessionId,nowMs);
  }
}

/** 这里的 handler 都是短小的本地操作。平台和模型 I/O 必须在事务外使用独立收据协议。 */
export function runNext(db, { workerId, clock = Date.now, leaseMs = 30_000 }) {
  // Keep the claim in the same short write transaction so contention or exit
  // before the handler runs cannot spend an attempt on unexecuted work.
  return transaction(db, () => {
    const job = claimJob(db,{workerId,nowMs:clock(),leaseMs});
    return job ? processClaim(db,job,clock) : null;
  });
}

// SQLite extended error codes retain the primary result code in the low byte.
function isSqliteBusy(error) {
  return error?.code === 'ERR_SQLITE_ERROR' && (error.errcode & 255) === 5;
}

function processClaim(db, job, clock) {
  const lease = { id:job.id, sessionId:job.sessionId, leaseToken:job.leaseToken };
  try {
    return transaction(db, () => {
      const value = handle(db,job,clock());
      const awaitingStart = value?.outcome === 'waiting_start';
      const stamp = {...lease,nowMs:clock()};
      if (awaitingStart) waitForSessionStart(db,stamp);
      else finishJob(db,stamp);
      const result = { id:job.id, kind:job.kind, state:awaitingStart ? 'waiting_start' : 'done', outcome:value?.outcome };
      if (value?.openingReferences) result.openingReferences = value.openingReferences;
      if (value?.reviewRevision) result.reviewRevision = value.reviewRevision;
      return result;
    });
  } catch (error) {
    if (isSqliteBusy(error)) throw error;
    let state = 'lease_lost';
    if (error.code !== 'LEASE_LOST') {
      try {
        state = failJob(db,{...lease,nowMs:clock(),error:error.message});
      } catch (failure) {
        if (failure.code !== 'LEASE_LOST') throw failure;
      }
    }
    return { id:job.id, kind:job.kind, state, error:error.message };
  }
}

export async function work(db, {signal, onResult, workerId = randomUUID()}) {
  const originalTimeout = db.prepare('PRAGMA busy_timeout').get().timeout;
  // DatabaseSync blocks the JS event loop while waiting. Longer waits go through
  // the abortable timer so SIGTERM and SIGINT still take effect under contention.
  db.exec(`PRAGMA busy_timeout=${Math.min(originalTimeout,100)}`);
  let processed = 0;
  let busyDelayMs = 50;
  try {
    while (!signal.aborted) {
      let result;
      let delayMs = 250;
      try {
        result = runNext(db,{workerId});
        busyDelayMs = 50;
      } catch (error) {
        if (!isSqliteBusy(error)) throw error;
        delayMs = busyDelayMs;
        if (busyDelayMs === 50 || busyDelayMs === 800) {
          onResult?.({state:'database_busy',error:error.message,retryInMs:delayMs});
        }
        busyDelayMs = Math.min(busyDelayMs * 2,1000);
      }
      if (result) {
        onResult?.(result);
        if (++processed % 32 === 0) await yieldLoop();
        continue;
      }
      try {
        await sleep(delayMs, undefined, {signal});
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  } finally {
    db.exec(`PRAGMA busy_timeout=${originalTimeout}`);
  }
}
