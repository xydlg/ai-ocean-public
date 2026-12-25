import { randomUUID } from 'node:crypto';

// One indexed seek per queue class; completed jobs never enter this index.
export const jobClassIndex = `CREATE INDEX IF NOT EXISTS jobs_due_by_class
  ON jobs((kind='session.close'), available_at_ms, id)
  WHERE state IN ('queued','running') AND attempt < max_attempts`;

const closeBurst = 8;
const consecutiveCloses = new WeakMap();

export const jobsSchema = `
  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    namespace TEXT NOT NULL DEFAULT 'external' CHECK(namespace IN ('external','system')),
    job_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    scheduled_at_ms INTEGER NOT NULL,
    available_at_ms INTEGER NOT NULL,
    max_attempts INTEGER NOT NULL CHECK(max_attempts > 0),
    attempt INTEGER NOT NULL DEFAULT 0 CHECK(attempt BETWEEN 0 AND max_attempts),
    state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','waiting_start','running','done','dead','superseded')),
    worker_id TEXT,
    lease_token TEXT,
    last_error TEXT,
    UNIQUE(session_id, namespace, job_key),
    CHECK((state = 'running' AND worker_id IS NOT NULL AND lease_token IS NOT NULL)
       OR (state <> 'running' AND worker_id IS NULL AND lease_token IS NULL))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS jobs_due ON jobs(available_at_ms, id)
    WHERE state IN ('queued','running') AND attempt < max_attempts;
  ${jobClassIndex};
  CREATE INDEX IF NOT EXISTS jobs_exhausted ON jobs(available_at_ms, id)
    WHERE state = 'running' AND attempt = max_attempts;
  CREATE INDEX IF NOT EXISTS jobs_waiting_start ON jobs(session_id) WHERE state = 'waiting_start';
`;

function textId(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('缺少 ' + label);
  return value;
}

function integer(value, minimum, label) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new RangeError(label + ' 超出有效范围');
  return value;
}

// JSON 对象的键顺序不参与幂等判断。拒绝 JSON 会静默丢弃或改写的非数据值。
function canonicalValue(value, depth = 0) {
  if (depth > 64) throw new RangeError('任务 JSON 嵌套过深或包含循环引用');
  if (value === null || ['string','boolean'].includes(typeof value) || Number.isFinite(value)) return value;
  if (Array.isArray(value)) return Array.from(value, item => canonicalValue(item, depth+1));
  if (typeof value === 'object' && [Object.prototype,null].includes(Object.getPrototypeOf(value))) {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonicalValue(value[k], depth+1)]));
  }
  throw new TypeError('任务载荷必须是 JSON 数据');
}

function insertJob(db, namespace, { sessionId, key, kind, payload, runAtMs, maxAttempts = 3 }) {
  textId(sessionId, 'sessionId');
  textId(key, 'key');
  textId(kind, 'kind');
  integer(runAtMs, 0, 'runAtMs');
  integer(maxAttempts, 1, 'maxAttempts');
  const json = JSON.stringify(canonicalValue(payload));
  if (Buffer.byteLength(json) > 256 * 1024) throw new RangeError('任务载荷超过 256 KiB，请传数据引用');
  const inserted = db.prepare(`INSERT INTO jobs(session_id, namespace, job_key, kind, payload_json,
      scheduled_at_ms, available_at_ms, max_attempts) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(session_id,namespace,job_key) DO NOTHING RETURNING id`)
    .get(sessionId,namespace,key,kind,json,runAtMs,runAtMs,maxAttempts);
  if (inserted) return { id: inserted.id, created: true };
  const old = db.prepare('SELECT * FROM jobs WHERE session_id=? AND namespace=? AND job_key=?').get(sessionId,namespace,key);
  if (!old || old.kind !== kind || old.payload_json !== json ||
      old.scheduled_at_ms !== runAtMs || old.max_attempts !== maxAttempts) {
    throw new Error('同一场次的任务键已绑定不同内容或调度条件');
  }
  return { id: old.id, created: false };
}

/** CLI 和普通调用方的幂等键独立于运行时生成的续作、评估任务。 */
export function enqueueJob(db, request) {
  return insertJob(db, 'external', request);
}

export function enqueueSystemJob(db, request) {
  return insertJob(db, 'system', request);
}

// available_at_ms 在排队期间表示可领取时间，在运行期间表示租约截止时间。
export function claimJob(db, { workerId, nowMs, leaseMs }) {
  textId(workerId, 'workerId');
  integer(nowMs, 0, 'nowMs');
  integer(leaseMs, 1, 'leaseMs');
  const until = integer(nowMs + leaseMs, 1, 'leaseUntilMs');
  // 最后一次尝试中崩溃的任务需要显式终结。索引和批量上限避免空闲领取时扫描历史任务。
  db.prepare(`UPDATE jobs SET state='dead', worker_id=NULL, lease_token=NULL,
      last_error='最后一次尝试租约到期'
    WHERE id IN (SELECT id FROM jobs WHERE state='running' AND attempt=max_attempts
      AND available_at_ms<=? ORDER BY available_at_ms,id LIMIT 64)`).run(nowMs);
  const streak = consecutiveCloses.get(db) ?? 0;
  const preferClose = Number(streak < closeBurst);
  const row = db.prepare(`UPDATE jobs SET state='running', worker_id=?, lease_token=?,
      available_at_ms=?, attempt=attempt+1
    WHERE id = COALESCE(
      (SELECT id FROM jobs WHERE (kind='session.close')=?
        AND state IN ('queued','running') AND attempt<max_attempts AND available_at_ms<=?
        ORDER BY available_at_ms,id LIMIT 1),
      (SELECT id FROM jobs WHERE state IN ('queued','running') AND attempt<max_attempts
        AND available_at_ms<=? ORDER BY available_at_ms,id LIMIT 1))
    RETURNING id, session_id, job_key, kind, payload_json, attempt, max_attempts, lease_token`)
    .get(workerId,randomUUID(),until,preferClose,nowMs,nowMs);
  consecutiveCloses.set(db,row?.kind === 'session.close' ? Math.min(streak + 1,closeBurst) : 0);
  if (!row) return null;
  return {
    id: row.id, sessionId: row.session_id, key: row.job_key, kind: row.kind,
    payload: JSON.parse(row.payload_json), attempt: row.attempt, maxAttempts: row.max_attempts,
    leaseToken: row.lease_token, leaseUntilMs: until,
  };
}

const currentLease = "id=? AND session_id=? AND lease_token=? AND state='running' AND available_at_ms>?";

function leaseArgs({ id, sessionId, leaseToken, nowMs }) {
  return [integer(id, 1, 'id'), textId(sessionId, 'sessionId'), textId(leaseToken, 'leaseToken'),
    integer(nowMs, 0, 'nowMs')];
}

function requireLease(updated) {
  if (!updated) throw Object.assign(new Error('任务租约已失效'), { code:'LEASE_LOST' });
}

// A lock prevented local work from committing. Refund this claim only if no other
// worker has since taken ownership; the transaction has already rolled back.
export function releaseBusyClaim(db, job) {
  db.prepare(`UPDATE jobs SET state='queued', attempt=attempt-1, available_at_ms=scheduled_at_ms,
    worker_id=NULL, lease_token=NULL WHERE id=? AND session_id=? AND state='running' AND lease_token=?`)
    .run(job.id,job.sessionId,job.leaseToken);
}

/** 调用方须在检查本场仍为 preparing 的同一写事务中挂起任务。 */
export function waitForSessionStart(db, lease) {
  const updated = db.prepare(`UPDATE jobs SET state='waiting_start', attempt=attempt-1,
    available_at_ms=scheduled_at_ms, worker_id=NULL, lease_token=NULL, last_error=NULL
    WHERE ${currentLease}`).run(...leaseArgs(lease));
  requireLease(updated.changes);
}

/** 随场次启停事务同步更新，避免在检查状态和进入等待之间丢失通知。 */
export function releaseStartWaiters(db, sessionId, superseded = false) {
  return db.prepare(`UPDATE jobs SET state=?,available_at_ms=scheduled_at_ms
    WHERE session_id=? AND state='waiting_start'`)
    .run(superseded ? 'superseded' : 'queued', textId(sessionId,'sessionId')).changes;
}

/** 在调用方的短事务内，与本次处理产生的本地业务变更一同提交。 */
export function finishJob(db, lease) {
  const result = db.prepare(`UPDATE jobs SET state='done', worker_id=NULL, lease_token=NULL,
    last_error=NULL WHERE ${currentLease}`).run(...leaseArgs(lease));
  requireLease(result.changes);
  return true;
}

export function failJob(db, { error, backoffMs = 1000, ...lease }) {
  if (typeof error !== 'string' || !error.trim()) throw new TypeError('需要简短错误原因');
  integer(backoffMs, 1, 'backoffMs');
  integer(lease.nowMs + 60_000, 0, 'retryAtMs');
  const updated = db.prepare(`UPDATE jobs SET
      state=CASE WHEN attempt=max_attempts THEN 'dead' ELSE 'queued' END,
      available_at_ms=? + MIN(60000, ? * (1 << MIN(attempt-1,16))),
      worker_id=NULL, lease_token=NULL, last_error=?
    WHERE ${currentLease} RETURNING state`)
    .get(lease.nowMs, Math.min(backoffMs,60_000), error.slice(0,1024), ...leaseArgs(lease));
  requireLease(updated);
  return updated.state;
}
