import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { normalizeSnapshot, withoutFunnel } from '../observation/normalize-snapshot.mjs';
import { shadowSchema } from '../delivery/shadow.mjs';
import { policiesForAccount, policySchema } from '../delivery/evaluate.mjs';
import { timelineSchema } from '../timeline/timeline.mjs';
import { knowledgeSchema, saveReview } from '../knowledge/library.mjs';
import { bridgeSchema } from '../knowledge/bridge-evidence.mjs';
import { enqueueSystemJob, jobClassIndex, jobsSchema } from './jobs.mjs';
import { transaction } from './transaction.mjs';
export { transaction };

const applicationId = 0x41444f50;
const schemaVersion = 2;
const sessionSchema = `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, room_id TEXT NOT NULL, anchor TEXT NOT NULL, time_zone TEXT NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('readonly','shadow')),
    status TEXT NOT NULL CHECK(status IN ('preparing','running','closing','closed')),
    started_at_ms INTEGER NOT NULL, budget_limit_fen INTEGER NOT NULL CHECK(budget_limit_fen >= 0)
  ) STRICT;
  CREATE TABLE session_accounts (
    session_id TEXT NOT NULL REFERENCES sessions(id), account_id TEXT NOT NULL,
    edition TEXT NOT NULL CHECK(edition IN ('legacy','zhiqing')),
    PRIMARY KEY(session_id,account_id), UNIQUE(session_id,account_id,edition)
  ) STRICT;
  CREATE TABLE observations (
    session_id TEXT NOT NULL, account_id TEXT NOT NULL, edition TEXT NOT NULL, sample_key TEXT NOT NULL,
    observed_ms INTEGER NOT NULL, ingested_ms INTEGER NOT NULL, digest TEXT NOT NULL, snapshot_json TEXT NOT NULL,
    stat_date TEXT NOT NULL, platform_updated TEXT, platform_updates_json TEXT NOT NULL,
    reconciliation TEXT NOT NULL, time_zone TEXT NOT NULL,
    PRIMARY KEY(session_id,account_id,edition,sample_key),
    FOREIGN KEY(session_id,account_id,edition) REFERENCES session_accounts(session_id,account_id,edition)
  ) STRICT;
  CREATE INDEX observations_by_time ON observations(session_id,account_id,edition,observed_ms DESC,sample_key DESC);
  CREATE TABLE observation_entities (
    session_id TEXT NOT NULL, account_id TEXT NOT NULL, edition TEXT NOT NULL, sample_key TEXT NOT NULL,
    entity_id TEXT NOT NULL, entity_type TEXT NOT NULL, spend_fen INTEGER, paid_count INTEGER, enabled INTEGER,
    PRIMARY KEY(session_id,account_id,edition,sample_key,entity_id),
    FOREIGN KEY(session_id,account_id,edition,sample_key) REFERENCES observations(session_id,account_id,edition,sample_key)
  ) STRICT;
`;

/** 本地专用数据库。旧技能和 OAuth 回调的数据目录有各自的生命周期。 */
export function openStore(path, { readOnly = false } = {}) {
  const db = new DatabaseSync(path, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON');
    // A competing first opener can initialize the file between separate PRAGMA reads.
    const identity = db.prepare(`SELECT
      (SELECT application_id FROM pragma_application_id) AS app,
      (SELECT user_version FROM pragma_user_version) AS version,
      EXISTS(SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*') AS hasSchema`);
    function currentVersion() {
      const {app,version,hasSchema} = identity.get();
      if (app === applicationId && (version === 1 || version === schemaVersion)) return version;
      if (readOnly || app || version || hasSchema) {
        throw new Error('请选择本项目兼容版本的数据库或新库');
      }
      return 0;
    }
    if (readOnly) {
      currentVersion();
      return db;
    }
    // Current WAL databases can open while another connection holds a writer lock.
    const hasClassIndex = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='jobs_due_by_class'");
    if (currentVersion() !== schemaVersion || !hasClassIndex.get()) {
      transaction(db, () => {
        const version = currentVersion();
        if (version === 0) db.exec([sessionSchema, jobsSchema, shadowSchema, timelineSchema, policySchema].join('\n'));
        if (version < schemaVersion) {
          db.exec(knowledgeSchema);
          db.exec(bridgeSchema);
          if (version === 1) {
            db.exec(`INSERT INTO jobs(session_id,namespace,job_key,kind,payload_json,scheduled_at_ms,available_at_ms,max_attempts)
              SELECT id,'system','knowledge-backfill-v2','knowledge.backfill','{}',0,0,3
              FROM sessions WHERE status='closed'`);
          }
          db.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=${schemaVersion}`);
        }
        db.exec(jobClassIndex);
      });
    }
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function text(value, label) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > 240) throw new Error(label + '无效');
  return value;
}

export function createSession(db, { id, roomId, anchor, goal = null, timeZone, mode, startedAtMs, budgetLimitFen = 0, accounts }) {
  for (const [value,label] of [[id,'场次'],[roomId,'直播间'],[anchor,'主播'],[timeZone,'时区']]) text(value,label);
  if (goal !== null) text(goal,'投放目标');
  new Intl.DateTimeFormat('zh-CN', { timeZone });
  if (!['readonly','shadow'].includes(mode) || !Number.isSafeInteger(startedAtMs) || startedAtMs < 0 ||
      !Number.isSafeInteger(budgetLimitFen) || budgetLimitFen < 0) throw new Error('场次模式、起点或额度无效');
  if (!Array.isArray(accounts) || !accounts.length) throw new Error('场次需要明确绑定的账户');
  const bindings = accounts.map(({ accountId, edition }) => {
    if (typeof accountId !== 'string' || !/^\d{1,64}$/u.test(accountId) || !['legacy','zhiqing'].includes(edition)) {
      throw new Error('账户绑定无效');
    }
    return [accountId,edition];
  }).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
  if (new Set(bindings.map(row=>row[0])).size !== bindings.length) throw new Error('场内账户重复');
  return transaction(db, () => {
    const fields = [id,roomId,anchor,timeZone,mode,startedAtMs,budgetLimitFen,goal];
    const existing = db.prepare('SELECT id,room_id,anchor,time_zone,mode,started_at_ms,budget_limit_fen,goal FROM sessions WHERE id=?').get(id);
    if (existing) {
      const stored = db.prepare('SELECT account_id,edition FROM session_accounts WHERE session_id=? ORDER BY account_id').all(id);
      if (JSON.stringify(Object.values(existing)) !== JSON.stringify(fields) ||
          JSON.stringify(stored.map(row=>[row.account_id,row.edition])) !== JSON.stringify(bindings)) throw new Error('同一场次 ID 的配置冲突');
      return { id, created: false };
    }
    db.prepare("INSERT INTO sessions(id,room_id,anchor,time_zone,mode,started_at_ms,budget_limit_fen,goal,status) VALUES (?,?,?,?,?,?,?,?,'preparing')").run(...fields);
    const insert = db.prepare('INSERT INTO session_accounts(session_id,account_id,edition) VALUES (?,?,?)');
    for (const pair of bindings) insert.run(id,...pair);
    return { id, created: true };
  });
}

export function queueEvaluation(db, policy, sampleKey, ingestedMs) {
  const fingerprint = JSON.stringify([policy.sessionId,policy.accountId,policy.edition,policy.planKey,sampleKey]);
  return enqueueSystemJob(db,{sessionId:policy.sessionId,key:'evaluate-'+createHash('sha256').update(fingerprint).digest('hex'),
    kind:'policy.evaluate',payload:{...policy,sampleKey},runAtMs:ingestedMs});
}

export function recordObservation(db, { sessionId, accountId, edition, sampleKey, observedAt, raw },
    { clock = Date.now, deferClosedReview = false } = {}) {
  text(sampleKey,'采样键');
  const session = db.prepare('SELECT s.time_zone FROM sessions s JOIN session_accounts a ON a.session_id=s.id WHERE s.id=? AND a.account_id=? AND a.edition=?').get(sessionId,accountId,edition);
  if (!session) throw new Error('该账户和版本不在本场范围');
  const snapshot = normalizeSnapshot(raw, { accountId, edition, timeZone:session.time_zone, observedAt });
  const json = JSON.stringify(snapshot);
  const digest = createHash('sha256').update(json).digest('hex');
  const key = [sessionId,accountId,edition,sampleKey];
  const ingestedMs = clock();
  return transaction(db, () => {
    const existing = db.prepare('SELECT digest FROM observations WHERE session_id=? AND account_id=? AND edition=? AND sample_key=?').get(...key);
    let enriched = false;
    if (existing && existing.digest !== digest) {
      const legacyDigest = createHash('sha256').update(JSON.stringify(withoutFunnel(snapshot))).digest('hex');
      if (existing.digest !== legacyDigest) throw new Error('同一轮次的观测内容冲突');
      // v1 omitted the funnel. An identical replay without it stays eligible for later recovery.
      if (snapshot.funnelRecorded) {
        db.prepare('UPDATE observations SET digest=?,snapshot_json=?,has_funnel=1 WHERE session_id=? AND account_id=? AND edition=? AND sample_key=?')
          .run(digest,json,...key);
        enriched = true;
      }
    }
    if (!existing) {
      db.prepare('INSERT INTO observations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...key,Date.parse(observedAt),
        ingestedMs,digest,json,snapshot.statDate,snapshot.platformUpdatedAt,JSON.stringify(snapshot.platformUpdates),
        snapshot.listReconciliation,snapshot.timeZone,Number(Boolean(snapshot.funnelRecorded)));
      const insert = db.prepare('INSERT INTO observation_entities VALUES(?,?,?,?,?,?,?,?,?)');
      for (const entity of snapshot.entities) insert.run(...key,entity.id,entity.type,entity.metrics.spendFen,
        entity.metrics.paidCount,entity.enabled === null ? null : Number(entity.enabled));
    }
    if (!existing || enriched) {
      const state = db.prepare('SELECT mode,status FROM sessions WHERE id=?').get(sessionId);
      if (!existing && state.mode === 'shadow' && state.status === 'running') {
        for (const policy of policiesForAccount(db,{sessionId,accountId,edition})) queueEvaluation(db,policy,sampleKey,ingestedMs);
      }
      // The live ledger bridge publishes once after importing its full batch, including receipts.
      if (state.status === 'closed' && !deferClosedReview) saveReview(db,sessionId,ingestedMs);
    }
    return { sampleKey, created: !existing, ...(enriched && {enriched:true}), listReconciliation:snapshot.listReconciliation };
  });
}
