import {createHash} from 'node:crypto';
import {isFingerprint} from './client-validation.mjs';

export function receiptKey({requestId, step, plan, deviceId, createdAt, expiresAt}) {
  const stored = JSON.parse(plan);
  if (!Object.hasOwn(stored, 'policyVersion')) return {requestId, step};
  if (!isFingerprint(stored.policyVersion)) throw new TypeError('原请求策略版本无效。');
  const parent = stored.parentRequired ? stored.before.projectId : null;
  const approval = JSON.stringify([requestId, deviceId, createdAt, expiresAt, plan, parent]);
  const approvalDigest = createHash('sha256').update(approval).digest('hex');
  return {requestId, step, approvalDigest};
}

export function receiptVersion({policyVersion, source, target, growthAuthorization, growthIncreaseFen, guard}) {
  if (!policyVersion) return 1;
  if (source === 'managed' && (!Object.hasOwn(target, 'enabled') || growthAuthorization || growthIncreaseFen != null)) return 2;
  return guard && ['safety', 'trial'].includes(source) ? 2 : 1;
}

export function officialRecord(value) {
  return typeof value === 'string' && /^[\w.-]{1,128}$/u.test(value) && /[a-z0-9]/iu.test(value);
}

export function validAttribution(receipt) {
  const {state, platform, attribution, manualReview, createdAt, sentAt, transportAt, updatedAt, requestId} = receipt;
  if (transportAt !== undefined && (!Number.isSafeInteger(transportAt) || sentAt == null ||
      transportAt < sentAt || transportAt > updatedAt)) return false;
  if (platform !== undefined && (!officialRecord(platform?.officialRequestId) || typeof platform.accepted !== 'boolean' ||
      Object.keys(platform).length !== 2 || sentAt == null)) return false;
  if (receipt.rejectionConfirmed && platform?.accepted === true) return false;
  if (state === 'resolved') {
    const {reviewId, reviewer, reasonHash, officialRecord: record, disposition, checkedAt, observedAt} = manualReview ?? {};
    return attribution === 'manual' && platform === undefined && Object.keys(manualReview ?? {}).length === 7 &&
      typeof reviewId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(reviewId) &&
      isFingerprint(reviewer) && isFingerprint(reasonHash) && officialRecord(record) && record !== requestId &&
      ['executed', 'notExecuted'].includes(disposition) &&
      [createdAt, sentAt, checkedAt, observedAt, updatedAt].every(Number.isSafeInteger) &&
      sentAt <= checkedAt && checkedAt <= observedAt && observedAt <= updatedAt && updatedAt - checkedAt < 60_000;
  }
  if (manualReview !== undefined) return false;
  return attribution === undefined || attribution === 'unknown' && sentAt != null ||
    attribution === 'official' && state === 'verified' && platform?.accepted === true;
}

export function matchesGateway(row, receipt) {
  const {requestId, step, approvalDigest} = receiptKey(row);
  if (!approvalDigest || !receipt || receipt.requestId !== requestId || receipt.step !== step ||
      receipt.approvalDigest !== approvalDigest || !Number.isSafeInteger(row.sentAt) ||
      row.sentAt < row.createdAt || row.sentAt >= row.expiresAt) return false;
  const {state, createdAt, updatedAt, sentAt, rejectionConfirmed} = receipt;
  if (![createdAt, updatedAt].every(Number.isSafeInteger) || createdAt < row.sentAt || updatedAt < createdAt) return false;
  if (receipt.version === undefined && receiptVersion(JSON.parse(row.plan)) === 1) {
    return state === 'cancelled' && sentAt === undefined && rejectionConfirmed === undefined;
  }
  if (receipt.version !== 2 || typeof rejectionConfirmed !== 'boolean' || rejectionConfirmed && state !== 'rejected' ||
      !validAttribution(receipt)) return false;
  if (state === 'cancelled') return sentAt === null;
  return Number.isSafeInteger(sentAt) && createdAt <= sentAt && sentAt <= updatedAt &&
    sentAt < Math.min(row.reviewAfter, row.expiresAt, row.sentAt + 10_000);
}

// 缺少步骤凭证的旧账保留占用，第二步封存也不能抹去已核实的首步。
const currentStep = `s.requestId=td_control_receipt.requestId AND s.step=td_control_receipt.step
  AND s.dispatchedAt=td_control_receipt.sentAt AND s.approvalDigest IS NOT NULL`;
const counted = excluded => `(sentAt IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM td_control_step s WHERE ${currentStep} AND s.step=1
    AND td_control_receipt.state IN ('skipped','revoked') AND (${excluded})))`;
export const countsAsSent = counted("s.state='cancelled'");
export const countsAsCharge = counted("s.state='cancelled' OR s.state='rejected' AND s.rejectionConfirmed=1");
export const countsAsInterference = countsAsCharge;
export const countsAsAttributable = `(td_control_receipt.state='verified' AND td_control_receipt.step>0 AND
  td_control_receipt.step=(SELECT count(*) FROM td_control_attribution a
    WHERE a.requestId=td_control_receipt.requestId AND a.step<=td_control_receipt.step AND a.attribution='official'))`;
export const chargeAt = `coalesce((SELECT s.gatewaySentAt FROM td_control_step s WHERE ${currentStep}),sentAt)`;

export function initializeReceiptState(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS td_control_step (
    requestId TEXT NOT NULL REFERENCES td_control_receipt(requestId), step INTEGER NOT NULL CHECK(step IN (1,2)),
    state TEXT NOT NULL CHECK(state IN ('prepared','pending','verified','cancelled','rejected','unknown','unused')),
    approvalDigest TEXT, dispatchedAt INTEGER, gatewayCreatedAt INTEGER, gatewayUpdatedAt INTEGER, gatewaySentAt INTEGER,
    rejectionConfirmed INTEGER NOT NULL DEFAULT 0 CHECK(rejectionConfirmed IN (0,1)),
    observedAt INTEGER, observed TEXT, PRIMARY KEY(requestId,step)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS td_control_step_prepared ON td_control_step(requestId) WHERE state='prepared';
  CREATE TABLE IF NOT EXISTS td_control_attribution (
    requestId TEXT NOT NULL REFERENCES td_control_receipt(requestId), step INTEGER NOT NULL CHECK(step IN (1,2)),
    attribution TEXT NOT NULL CHECK(attribution IN ('unknown','official','manual')), evidence TEXT NOT NULL,
    PRIMARY KEY(requestId,step)
  ) STRICT, WITHOUT ROWID;`);
}

export function retireUnusedSteps(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='td_control_step'").get()) return;
  db.exec(`UPDATE td_control_step SET state='unused' WHERE state='prepared' AND EXISTS (
    SELECT 1 FROM td_control_receipt r WHERE r.requestId=td_control_step.requestId
      AND r.state NOT IN ('granted','checking','pending'))`);
}

const mismatch = () => new Error('步骤回执与原请求的审批或派发记录不一致。');
const tracked = row => /^(?:operations|safety|trial):/u.test(row.owner);

export function receiptState(db) {
  initializeReceiptState(db);
  retireUnusedSteps(db);
  const prepare = db.prepare(`INSERT INTO td_control_step(requestId,step,state,approvalDigest)
    VALUES(?,?,'prepared',?)`);
  const recorded = db.prepare('SELECT 1 FROM td_control_step WHERE requestId=? LIMIT 1');
  const attribution = db.prepare('INSERT OR REPLACE INTO td_control_attribution VALUES(?,?,?,?)');
  const dispatch = db.prepare(`INSERT INTO td_control_step(requestId,step,state,approvalDigest,dispatchedAt)
    VALUES(?,?,'pending',?,?) ON CONFLICT(requestId,step) DO UPDATE
    SET state='pending',dispatchedAt=excluded.dispatchedAt
    WHERE state='prepared' AND approvalDigest IS excluded.approvalDigest`);
  const first = db.prepare(`UPDATE td_control_step SET state='verified',observedAt=?,observed=?
    WHERE requestId=? AND step=1 AND state='pending' AND approvalDigest IS ? AND dispatchedAt<=?`);
  const finish = db.prepare(`INSERT INTO td_control_step(requestId,step,state,approvalDigest,dispatchedAt,
      gatewayCreatedAt,gatewayUpdatedAt,gatewaySentAt,rejectionConfirmed,observedAt,observed)
    VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(requestId,step) DO UPDATE SET state=excluded.state,
      dispatchedAt=excluded.dispatchedAt,gatewayCreatedAt=excluded.gatewayCreatedAt,gatewayUpdatedAt=excluded.gatewayUpdatedAt,
      gatewaySentAt=excluded.gatewaySentAt,rejectionConfirmed=excluded.rejectionConfirmed,
      observedAt=excluded.observedAt,observed=excluded.observed
    WHERE approvalDigest IS excluded.approvalDigest AND (
      state='pending' AND dispatchedAt=excluded.dispatchedAt OR
      state='prepared' AND approvalDigest IS NULL AND dispatchedAt IS NULL)`);

  function reserve(row) {
    if (!tracked(row)) return;
    const {layers} = JSON.parse(row.plan);
    if (!Array.isArray(layers)) return;
    const digest = receiptKey(row).approvalDigest ?? null;
    for (let step = 1; step <= layers.length; step++) prepare.run(row.requestId, step, digest);
  }

  function canRestore(row) {
    if (row.step !== 1 || !row.owner.startsWith('operations:') || !['skipped', 'revoked'].includes(row.state) ||
        !Number.isSafeInteger(row.sentAt) || recorded.get(row.requestId)) return false;
    const plan = JSON.parse(row.plan);
    return plan.source === 'managed' && receiptVersion(plan) === 2 && !!receiptKey(row).approvalDigest;
  }

  function send(row, previous, gateway) {
    if (!tracked(row)) return;
    const {requestId, step, sentAt, observedAt, observed} = row;
    const digest = receiptKey(row).approvalDigest ?? null;
    if (step === 2) {
      if (!Number.isSafeInteger(observedAt) || observedAt > sentAt || observed === null) throw mismatch();
      if (digest || gateway) {
        if (gateway?.attribution !== 'official') throw mismatch();
        settle({...previous, state: 'verified'}, gateway);
      } else if (!first.run(observedAt, observed, requestId, digest, observedAt).changes) throw mismatch();
    }
    if (!dispatch.run(requestId, step, digest, sentAt).changes) throw mismatch();
  }

  function settle(row, gateway) {
    if (!row.step || !tracked(row)) return;
    const {requestId, step, state, sentAt, observedAt, observed} = row;
    const digest = receiptKey(row).approvalDigest ?? null;
    const verified = state === 'verified' || state === 'partial' && step === 1;
    if (verified && digest && (!Number.isSafeInteger(observedAt) || observedAt < sentAt || observed === null)) throw mismatch();
    if (!verified && digest && !gateway) throw mismatch();
    let outcome = verified ? 'verified' : 'unknown';
    if (gateway) {
      if (!matchesGateway(row, gateway)) throw mismatch();
      if (verified) {
        if (gateway.state !== 'verified' || gateway.sentAt > observedAt) throw mismatch();
      } else {
        if (!['cancelled', 'rejected', 'resolved'].includes(gateway.state) ||
            gateway.version === 2 && gateway.state === 'rejected' && !gateway.rejectionConfirmed ||
            !(step === 2 ? state === 'partial' : ['skipped', 'revoked'].includes(state))) throw mismatch();
        outcome = gateway.state === 'resolved' ? 'unknown' : gateway.state;
      }
    }
    const saved = finish.run(requestId, step, outcome, digest, sentAt, gateway?.createdAt ?? null,
      gateway?.updatedAt ?? null, gateway?.sentAt ?? null, Number(gateway?.rejectionConfirmed === true),
      observedAt, observed);
    if (!saved.changes) throw mismatch();
    if (gateway || verified) {
      attribution.run(requestId, step, gateway?.attribution ?? 'unknown', JSON.stringify(gateway ?? {}));
    }
  }

  return {reserve, send, settle, canRestore};
}
