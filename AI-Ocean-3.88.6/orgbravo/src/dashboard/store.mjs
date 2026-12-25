import {transaction} from '../runtime/transaction.mjs';
import {openPrivateDb, privateDirectory} from '../runtime/private-db.mjs';
export {openPrivateDb, privateDirectory};
import {migrateLiveUnitInventory} from './live-units.mjs';
import {ensureAdAvailability} from './ad-availability.mjs';
import {migrateActivityWindows} from './activity-windows.mjs';
import {ensureScheduledInventory} from './scheduled-inventory.mjs';
import {initManagedPolicy} from './managed-policy.mjs';
import {initActionReviews} from './action-review.mjs';
import {initPlanCloses} from './plan-close.mjs';
import {initPlanShutdown} from './plan-shutdown.mjs';
import {initManagedActions} from './managed-action-store.mjs';
import {initPlanInsights} from './plan-insights.mjs';
import {initDirectoryContinuity} from './directory-continuity.mjs';
import {initCreateIntents} from './create-intent.mjs';
import {initBusinessFeedback} from './business-feedback.mjs';

function migratePlanCapture(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS plan_capture_dimension_retries (
    account_id TEXT NOT NULL, edition TEXT NOT NULL CHECK(edition IN ('standard','marketing')),
    level TEXT NOT NULL CHECK(level IN ('daily','ad','material')), failures INTEGER NOT NULL CHECK(failures BETWEEN 1 AND 4),
    next_at INTEGER NOT NULL, PRIMARY KEY(account_id,edition,level)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS plan_capture_revocations (
    account_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, revoked_at INTEGER NOT NULL
  ) STRICT`);
  const hasColumn=db.prepare("SELECT 1 FROM pragma_table_info('plan_capture_jobs') WHERE name=?");
  if (!hasColumn.get('auth_generation')) db.exec(`
    ALTER TABLE plan_capture_jobs ADD COLUMN auth_generation INTEGER NOT NULL DEFAULT 0;
    CREATE TRIGGER plan_capture_job_grant AFTER INSERT ON plan_capture_jobs
      WHEN EXISTS (SELECT 1 FROM plan_capture_revocations WHERE account_id=NEW.account_id) BEGIN
      UPDATE plan_capture_jobs SET auth_generation=(SELECT generation FROM plan_capture_revocations WHERE account_id=NEW.account_id)
        WHERE rowid=NEW.rowid;
    END`);
  if (hasColumn.get('auth_state')) return;
  // A legacy forbidden receipt could be an expired shared credential. Preserve
  // its audit evidence and enqueue only accounts still present in a visible plan.
  db.exec(`ALTER TABLE plan_capture_jobs ADD COLUMN auth_state TEXT CHECK(auth_state IN ('unverified','revoked'));
    ALTER TABLE plan_capture_jobs ADD COLUMN auth_after INTEGER;
    UPDATE plan_capture_jobs AS j SET auth_state='unverified',auth_after=attempted_at,status='error',next_at=(
      SELECT max(CAST(round(unixepoch(json_extract(p.config,'$.startsAt'),'subsec')*1000) AS INTEGER),coalesce(j.attempted_at,0)+60000)
      FROM delivery_plans p WHERE p.id=j.plan_id AND json_extract(p.config,'$.deletedAt') IS NULL
        AND j.account_id IN (SELECT value FROM json_each(p.config,'$.accountIds'))
    ) WHERE status='forbidden'`);
}

export function openDashboard(directory,{company}={}) {
  privateDirectory(directory,{create:true});
  const owner = openPrivateDb(directory,'worker-owner.sqlite3');
  let db;
  try {
    // One service owns scheduling and recovery even when launched on a second port.
    owner.exec('BEGIN EXCLUSIVE');
    db = openPrivateDb(directory,'dashboard.sqlite3');
    if (![0,1095320644].includes(db.prepare('PRAGMA application_id').get().application_id)) {
      throw new Error('所选数据库属于其他应用');
    }
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      PRAGMA application_id=1095320644;
      CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK(id=1), model TEXT NOT NULL DEFAULT '',
        reasoning_effort TEXT NOT NULL DEFAULT '', shared_connection INTEGER NOT NULL DEFAULT 0 CHECK(shared_connection IN (0,1)));
      INSERT OR IGNORE INTO settings(id) VALUES(1);
      CREATE TABLE IF NOT EXISTS delivery_plans (
        sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, config TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS delivery_plans_visible ON delivery_plans(sequence)
        WHERE json_extract(config,'$.deletedAt') IS NULL;
      CREATE TABLE IF NOT EXISTS workspace_owner (
        id INTEGER PRIMARY KEY CHECK(id=1), company TEXT NOT NULL CHECK(company IN ('orgalpha','orgbravo'))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS plan_capture_jobs (
        plan_id TEXT NOT NULL REFERENCES delivery_plans(id), account_id TEXT NOT NULL,
        next_at INTEGER, ends_at INTEGER NOT NULL, attempted_at INTEGER,
        failures INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending',
        summary TEXT, evidence TEXT, PRIMARY KEY(plan_id,account_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS plan_capture_due ON plan_capture_jobs(next_at) WHERE next_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS plan_capture_end ON plan_capture_jobs(ends_at) WHERE next_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS plan_capture_account ON plan_capture_jobs(account_id,next_at);
      CREATE TABLE IF NOT EXISTS plan_capture_limits (
        scope TEXT PRIMARY KEY, next_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS plan_capture_events (
        plan_id TEXT NOT NULL, account_id TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL,
        FOREIGN KEY(plan_id,account_id) REFERENCES plan_capture_jobs(plan_id,account_id),
        PRIMARY KEY(plan_id,at,account_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS plan_capture_day_metrics (
        plan_id TEXT NOT NULL, account_id TEXT NOT NULL, edition TEXT NOT NULL CHECK(edition IN ('standard','marketing')),
        stat_date TEXT NOT NULL, baseline_at INTEGER NOT NULL, baseline_fen INTEGER NOT NULL,
        latest_at INTEGER NOT NULL, latest_fen INTEGER NOT NULL, prior_days_fen TEXT, measured_from INTEGER NOT NULL,
        rate_from INTEGER, rate_base_fen INTEGER,
        FOREIGN KEY(plan_id,account_id) REFERENCES plan_capture_jobs(plan_id,account_id),
        PRIMARY KEY(plan_id,account_id,edition,stat_date)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS plan_capture_upgrade_baselines (
        plan_id TEXT NOT NULL, account_id TEXT NOT NULL, summary TEXT NOT NULL, evidence TEXT,
        FOREIGN KEY(plan_id,account_id) REFERENCES plan_capture_jobs(plan_id,account_id),
        PRIMARY KEY(plan_id,account_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS plan_daily (
        plan_id TEXT PRIMARY KEY REFERENCES delivery_plans(id),
        enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), next_at INTEGER NOT NULL,
        failures INTEGER NOT NULL DEFAULT 0, snapshot TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS one_daily_reader ON plan_daily(enabled) WHERE enabled=1;
      CREATE TABLE IF NOT EXISTS plan_unit_counts (
        plan_id TEXT NOT NULL REFERENCES delivery_plans(id), account_id TEXT NOT NULL,
        edition TEXT NOT NULL CHECK(edition IN ('legacy','zhiqing')),
        base_count INTEGER NOT NULL CHECK(base_count >= 0), premium_count INTEGER,
        revision INTEGER NOT NULL CHECK(revision > 0),
        PRIMARY KEY(plan_id, account_id),
        CHECK((edition='legacy' AND premium_count IS NULL) OR
              (edition='zhiqing' AND premium_count IS NOT NULL AND premium_count >= 0
               AND (base_count > 0 OR premium_count=0)))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS shows (
        id TEXT PRIMARY KEY, config TEXT NOT NULL, created INTEGER NOT NULL, status TEXT NOT NULL,
        mode TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, applied INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL, blocked TEXT, space_id INTEGER, handback INTEGER NOT NULL DEFAULT 0,
        stop_scope TEXT NOT NULL DEFAULT '[]', unlisted TEXT NOT NULL DEFAULT '[]'
      );
      DROP INDEX IF EXISTS one_open_show;
      CREATE UNIQUE INDEX IF NOT EXISTS one_legacy_show ON shows((1))
        WHERE status IN ('running','closing','ending') AND json_extract(config,'$.planAiMember') IS NOT 1;
      CREATE UNIQUE INDEX IF NOT EXISTS plan_ai_account ON shows(json_extract(config,'$.planId'),json_extract(config,'$.accountId'))
        WHERE status='running' AND json_extract(config,'$.planAiMember')=1;
      CREATE TABLE IF NOT EXISTS live_plan_ai (
        plan_id TEXT PRIMARY KEY REFERENCES delivery_plans(id), generation INTEGER NOT NULL, goal TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS operator_guidance_versions (
        plan_id TEXT NOT NULL REFERENCES delivery_plans(id), account_id TEXT NOT NULL,
        version INTEGER NOT NULL CHECK(version>0), recorded_at INTEGER NOT NULL,
        goal TEXT NOT NULL, card TEXT CHECK(card IS NULL OR json_valid(card)), PRIMARY KEY(plan_id,account_id,version)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS operator_guidance_immutable BEFORE UPDATE ON operator_guidance_versions
        BEGIN SELECT RAISE(ABORT,'投手经验历史版本不可覆盖'); END;
      CREATE INDEX IF NOT EXISTS shows_plan ON shows(json_extract(config,'$.planId'));
      CREATE INDEX IF NOT EXISTS shows_created ON shows(created DESC);
      CREATE INDEX IF NOT EXISTS shows_anchor_created ON shows(json_extract(config,'$.anchor'),created);
      CREATE INDEX IF NOT EXISTS delivery_plans_end ON delivery_plans(json_extract(config,'$.endsAt'));
      CREATE TABLE IF NOT EXISTS ai_reviews (
        sid TEXT PRIMARY KEY REFERENCES shows(id), model TEXT NOT NULL, reasoning_effort TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN ('armed','pending','running','done','cancelled','failed','interrupted')),
        requested_at INTEGER, completed_at INTEGER, evidence TEXT, result TEXT, note TEXT
      );
      CREATE INDEX IF NOT EXISTS ai_reviews_pending ON ai_reviews(status) WHERE status='pending';
      CREATE TABLE IF NOT EXISTS samples (
        id TEXT PRIMARY KEY, sid TEXT NOT NULL REFERENCES shows(id), at INTEGER NOT NULL, rev INTEGER NOT NULL,
        data TEXT NOT NULL, summary TEXT NOT NULL, packet TEXT, analysis TEXT NOT NULL, note TEXT,
        model TEXT NOT NULL DEFAULT '', reasoning_effort TEXT NOT NULL DEFAULT '', result TEXT
      );
      CREATE INDEX IF NOT EXISTS samples_show ON samples(sid,at DESC);
      CREATE INDEX IF NOT EXISTS samples_with_result ON samples(sid,at) WHERE result IS NOT NULL;
      CREATE INDEX IF NOT EXISTS samples_staged ON samples(sid,at) WHERE packet IS NOT NULL;
      CREATE TABLE IF NOT EXISTS conversation (
        sid TEXT NOT NULL REFERENCES shows(id), id TEXT NOT NULL, at INTEGER NOT NULL, model TEXT NOT NULL,
        reasoning_effort TEXT NOT NULL DEFAULT '', question TEXT NOT NULL, answer TEXT, status TEXT NOT NULL CHECK(status IN ('pending','done','failed')),
        round_id TEXT REFERENCES samples(id), PRIMARY KEY(sid,id)
      );
      CREATE INDEX IF NOT EXISTS conversation_show ON conversation(sid,at DESC);
      UPDATE conversation SET status='failed' WHERE status='pending';
      CREATE TABLE IF NOT EXISTS operations (
        id TEXT PRIMARY KEY, sid TEXT NOT NULL REFERENCES shows(id), at INTEGER NOT NULL, rev INTEGER NOT NULL,
        pid TEXT NOT NULL, expected INTEGER, desired INTEGER NOT NULL, source TEXT NOT NULL,
        round_id TEXT REFERENCES samples(id), status TEXT NOT NULL, note TEXT NOT NULL, observed INTEGER,
        recovery INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS operations_show ON operations(sid,at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS pending_operation ON operations(sid,pid)
        WHERE status IN ('queued','running','uncertain');
      CREATE INDEX IF NOT EXISTS samples_analysis ON samples(analysis,at) WHERE analysis='pending';
    `);
    // Existing model choices and queued requests used the provider's default effort.
    transaction(db,()=>{
      const imported=db.prepare("SELECT 1 FROM sqlite_schema WHERE name='company_history_import'").get();
      const historicalCompany=imported && db.prepare('SELECT company FROM company_history_import').get()?.company;
      const ownerCompany=company ?? historicalCompany;
      if (ownerCompany!==undefined) {
        if (imported && historicalCompany!==ownerCompany) {
          throw new Error('公司历史目录归属不一致');
        }
        db.prepare('INSERT INTO workspace_owner(id,company) VALUES(1,?) ON CONFLICT(id) DO NOTHING').run(ownerCompany);
        if (db.prepare('SELECT company FROM workspace_owner WHERE id=1').get().company!==ownerCompany) {
          throw new Error('公司数据目录归属不一致');
        }
      }
      migratePlanCapture(db);
      migrateActivityWindows(db);
      ensureAdAvailability(db);
      ensureScheduledInventory(db);
      migrateLiveUnitInventory(db);
      initManagedPolicy(db);
      initManagedActions(db);
      initActionReviews(db);
      initPlanCloses(db);
      initPlanShutdown(db);
      initPlanInsights(db);
      initDirectoryContinuity(db);
      initCreateIntents(db);
      initBusinessFeedback(db);
      const hasEffort=db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='reasoning_effort'");
      for (const table of ['settings','samples','ai_reviews','conversation']) {
        if (!hasEffort.get(table)) db.exec(`ALTER TABLE ${table} ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT ''`);
      }
      if (!db.prepare("SELECT 1 FROM pragma_table_info('settings') WHERE name='shared_connection'").get()) {
        db.exec("ALTER TABLE settings ADD COLUMN shared_connection INTEGER NOT NULL DEFAULT 0 CHECK(shared_connection IN (0,1))");
      }
    });
    db.exec("UPDATE ai_reviews SET status='interrupted',note='上次请求中断，请在场次问答中主动补做' WHERE status='running'");
    db.exec("UPDATE samples SET analysis='pending' WHERE analysis='running'; UPDATE operations SET recovery=1,status='uncertain',note='服务重启，先按原收据回读' WHERE status='running'");
    return {db, close(){ try { db.close(); } finally { owner.close(); } }};
  } catch (error) {
    db?.close(); owner.close();
    if ((error.errcode & 255) === 5) throw new Error('该数据目录已有看板进程运行');
    throw error;
  }
}

export function show(row) {
  if (!row) return null;
  return {...JSON.parse(row.config), id:row.id,createdAt:row.created,status:row.status,
    mode:row.mode,revision:row.revision,nextAt:row.next_at,blocked:row.blocked,spaceId:row.space_id,
    unlistedProjectIds:JSON.parse(row.unlisted)};
}

export function sample(row, detailed=false) {
  if (!row) return null;
  return {...JSON.parse(detailed ? row.data : row.summary),id:row.id,at:row.at,
    analysisStatus:row.analysis,analysisText:row.note,model:row.model,
    ...(row.reasoning_effort && {reasoningEffort:row.reasoning_effort})};
}

export function operation(row) {
  return {id:row.id,at:row.at,projectId:row.pid,desired:!!row.desired,expected:row.expected == null ? null : !!row.expected,
    source:row.source,roundId:row.round_id,status:row.status,note:row.note,
    observed:row.observed == null ? null : !!row.observed};
}
