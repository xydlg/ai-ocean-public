// Local observations and receipts only. Reviews never queue platform or model work.
import {transaction} from '../runtime/transaction.mjs';
import {initOperationEvents} from './operation-events.mjs';
import {getPlan} from './plans.mjs';
import {sampleInScope} from './live-activity.mjs';
import {maxClickWindowMs} from './platform-page.mjs';
import {observedFen} from './amount-actions.mjs';

const minute=60_000, batchSize=12;
const count=n=>Number.isSafeInteger(n) && n>=0;
const parse=(s,fallback=null)=>{try{return JSON.parse(s)??fallback;}catch{return fallback;}};
const regularClock=prefix=>`CASE WHEN json_valid(${prefix}summary) THEN json_extract(${prefix}summary,'$.platformAt') END`;
const captureClock=p=>`coalesce(CASE WHEN json_valid(${p}summary) THEN json_extract(${p}summary,'$.browserEditions.standard.capturedAt') END,${p}at)`;
const stamp=regularClock(''), captured=captureClock('');
const scanning=Symbol('review in progress');
const cached=new WeakMap();
function sql(db,query) {
  let cache=cached.get(db);
  if (!cache) cached.set(db,cache=new Map());
  if (!cache.has(query)) cache.set(query,db.prepare(query));
  return cache.get(query);
}
const error=(message,status=400)=>Object.assign(new Error(message),{status});

export function initActionReviews(db) {
  // The oldest dashboard queues have receipt keys but no sampling round. Add the
  // nullable relationship before installing either the old or the new round indexes.
  if (!sql(db,"SELECT 1 FROM pragma_table_info('operations') WHERE name='round_id'").get()) {
    db.exec('ALTER TABLE operations ADD COLUMN round_id TEXT REFERENCES samples(id)');
  }
  if (!sql(db,"SELECT 1 FROM pragma_table_info('samples') WHERE name='review_committed_after_seal'").get()) {
    db.exec('ALTER TABLE samples ADD COLUMN review_committed_after_seal INTEGER NOT NULL DEFAULT 0');
  }
  initOperationEvents(db);
  db.exec(`CREATE TABLE IF NOT EXISTS action_review_grants (
    op_id TEXT PRIMARY KEY REFERENCES operations(id), review TEXT
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS review_grant_on_queue AFTER INSERT ON operations WHEN NEW.status='queued'
    BEGIN INSERT INTO action_review_grants(op_id,review)
      SELECT NEW.id,config->'$.policyV1.review' FROM shows WHERE id=NEW.sid AND revision=NEW.rev
        AND json_type(config,'$.policyV1.review')='object'; END;
  CREATE TABLE IF NOT EXISTS action_review_scope_ends (
    sid TEXT NOT NULL REFERENCES shows(id), rev INTEGER NOT NULL, sealed_seq INTEGER NOT NULL, sealed_at INTEGER,
    PRIMARY KEY(sid,rev)
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS review_mark_late_packet AFTER UPDATE OF packet ON samples
    WHEN OLD.packet IS NOT NULL AND NEW.packet IS NULL
      AND EXISTS(SELECT 1 FROM action_review_scope_ends WHERE sid=NEW.sid AND rev=NEW.rev)
    BEGIN UPDATE samples SET review_committed_after_seal=1 WHERE id=NEW.id; END;
  CREATE INDEX IF NOT EXISTS samples_action_capture ON samples(sid,rev,${captured})
    WHERE packet IS NULL;
  CREATE INDEX IF NOT EXISTS samples_action_boundary ON samples(sid,rev,${stamp},at DESC)
    WHERE packet IS NULL AND ${stamp} IS NOT NULL;
  CREATE INDEX IF NOT EXISTS review_events_at ON operation_events(at,operation_id)
    WHERE phase IN ('dispatched','browser');
  CREATE INDEX IF NOT EXISTS review_independent_ops ON operations(sid,at)
    WHERE source<>'auto' OR round_id IS NULL;
  CREATE TABLE IF NOT EXISTS decision_feedback (
    decision_id TEXT PRIMARY KEY, sid TEXT NOT NULL REFERENCES shows(id), round_id TEXT NOT NULL REFERENCES samples(id),
    outcome TEXT NOT NULL CHECK(outcome IN ('adopted','rejected')), reason TEXT NOT NULL, at INTEGER NOT NULL
  ) STRICT;`);
  initWindows(db,'action');
  const enabled=sql(db,`SELECT count(*) AS n FROM sqlite_schema WHERE type='table'
    AND name IN ('managed_actions','managed_action_events')`).get().n===2;
  if (enabled) {
    initWindows(db,'managed');
    initManagedInterference(db);
  } else {
    db.exec('DROP TRIGGER IF EXISTS review_import_managed; DROP TRIGGER IF EXISTS managed_import_managed');
  }
  managedStores.set(db,enabled);
}

// Separate foreign keys keep managed receipts out of the switch ledger, old
// archives and pause counts. Both families use the same clocks and scheduler.
function initWindows(db,family) {
  const managed=family==='managed';
  db.exec(`CREATE TABLE IF NOT EXISTS ${family}_review_jobs (
    operation_key TEXT PRIMARY KEY, op_id TEXT NOT NULL UNIQUE REFERENCES ${managed?"managed_actions":"operations"}(id), sid TEXT NOT NULL REFERENCES shows(id),
    account_id TEXT NOT NULL, pid TEXT NOT NULL, rev INTEGER NOT NULL, window_sec INTEGER NOT NULL, lag_sec INTEGER,
    effective_at INTEGER NOT NULL, earliest_at INTEGER NOT NULL, before_to INTEGER NOT NULL, after_from INTEGER NOT NULL, begins_at INTEGER NOT NULL,
    observed_until INTEGER NOT NULL, due_at INTEGER, deadline INTEGER, next_at INTEGER, sealed_seq INTEGER, sealed_at INTEGER, matured_at INTEGER, scan TEXT, revision INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX IF NOT EXISTS ${family}_review_due ON ${family}_review_jobs(next_at) WHERE next_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS ${family}_review_pending_session ON ${family}_review_jobs(sid,next_at) WHERE next_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS ${family}_review_settled ON ${family}_review_jobs(account_id,pid,observed_until,begins_at)
    WHERE due_at IS NOT NULL AND next_at IS NULL;
  CREATE INDEX IF NOT EXISTS ${family}_review_target ON ${family}_review_jobs(account_id,pid,effective_at);
  CREATE INDEX IF NOT EXISTS ${family}_review_session ON ${family}_review_jobs(sid,effective_at DESC);
  CREATE TABLE IF NOT EXISTS ${family}_reviews (
    operation_key TEXT NOT NULL REFERENCES ${family}_review_jobs(operation_key), window_sec INTEGER NOT NULL, revision INTEGER NOT NULL,
    evidence_id TEXT NOT NULL UNIQUE, at INTEGER NOT NULL, status TEXT NOT NULL, result TEXT NOT NULL,
    PRIMARY KEY(operation_key,window_sec,revision)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS ${family}_review_ranges (
    sid TEXT NOT NULL REFERENCES shows(id), rev INTEGER NOT NULL, clock TEXT NOT NULL, starts INTEGER NOT NULL,
    ends INTEGER NOT NULL, operation_key TEXT NOT NULL REFERENCES ${family}_review_jobs(operation_key),
    PRIMARY KEY(sid,rev,clock,starts,ends,operation_key)
  ) WITHOUT ROWID, STRICT;
  CREATE TRIGGER IF NOT EXISTS ${managed?"managed_review_session_ends":"review_session_ends"} AFTER UPDATE OF status,revision ON shows
    WHEN OLD.status='running' AND (OLD.status<>NEW.status OR OLD.revision<>NEW.revision) BEGIN
      INSERT OR IGNORE INTO action_review_scope_ends SELECT OLD.id,OLD.revision,(SELECT coalesce(max(rowid),0) FROM samples),
        (SELECT max(at) FROM samples WHERE sid=OLD.id AND rev=OLD.revision AND packet IS NULL);
      UPDATE ${family}_review_jobs SET sealed_seq=(SELECT coalesce(max(rowid),0) FROM samples),
        sealed_at=(SELECT max(at) FROM samples WHERE sid=OLD.id AND rev=OLD.revision AND packet IS NULL),
        scan=NULL,next_at=CASE WHEN next_at IS NOT NULL THEN 0 END
        WHERE sid=OLD.id AND rev=OLD.revision AND sealed_seq IS NULL AND due_at IS NOT NULL;
    END;`);
  // Wake only this account revision's overlapping windows. Later daily totals are
  // never pushed back into an earlier minute. Setting observations use their own clock.
  const hits=(kind,time)=>`SELECT operation_key FROM ${family}_review_ranges WHERE sid=NEW.sid AND rev=NEW.rev
    AND clock='${kind}' AND starts BETWEEN (${time})-86460000 AND (${time}) AND ends>=(${time})`;
  for (const [name,event] of [['insert','INSERT'],['commit','UPDATE OF packet']]) db.exec(`
    CREATE TRIGGER IF NOT EXISTS ${family}_review_sample_${name} AFTER ${event} ON samples
    WHEN NEW.packet IS NULL ${name==='commit'?'AND OLD.packet IS NOT NULL':''} BEGIN
      UPDATE ${family}_review_jobs SET next_at=coalesce(next_at,NEW.at),scan=NULL WHERE due_at IS NOT NULL AND sealed_seq IS NULL
        AND (deadline IS NULL OR NEW.at<=deadline) AND operation_key IN
        (${hits('platform',regularClock('NEW.'))} UNION ${hits('capture',captureClock('NEW.'))});
    END;`);
}

// Avoid scanning schema metadata on every worker tick. A separate connection
// may read an initialized database without owning its schema initialization.
const managedStores=new WeakMap();
const hasManaged=db=>managedStores.get(db)??!!sql(db,
  "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='managed_review_jobs'").get();
const managedLabels=new Map([['budget','日预算'],['bid','出价'],['materialSwitch','素材开关'],
  ['premiumSwitch','溢价开关'],['premiumRate','溢价比例'],['createPremium','创建溢价任务']]);

// A click can occur only during its permit. An acknowledgement can shorten
// that interval or serve as a fallback when the dispatch time is missing.
// A delayed acknowledgement cannot extend a known permit.
const managedMarks=`SELECT id,account_id,project_id,kind,clicked,dispatched_at AS at,0 AS ack
    FROM managed_actions WHERE dispatched_at IS NOT NULL
  UNION ALL SELECT e.action_id,a.account_id,a.project_id,a.kind,a.clicked,e.at,e.phase='clicked'
    FROM managed_action_events e CROSS JOIN managed_actions a ON a.id=e.action_id
    WHERE e.phase IN ('dispatched','clicked')
      AND (e.phase='dispatched' OR (a.dispatched_at IS NULL AND NOT EXISTS(
        SELECT 1 FROM managed_action_events x WHERE x.action_id=e.action_id AND x.phase='dispatched')))`;
const missingDispatch='a.dispatched_at IS NULL AND a.clicked=1';
function managedOverlap(account,pid,begin,end,except) {
  return `SELECT m.kind,(m.clicked IS 1 OR EXISTS(
        SELECT 1 FROM managed_action_events x WHERE x.action_id=m.id AND x.phase='clicked')) AS confirmed
    FROM (${managedMarks}) m
    WHERE m.id IS NOT ${except} AND m.account_id=${account} AND m.project_id=${pid}
      AND m.at BETWEEN ${begin}-${maxClickWindowMs} AND ${end}
      AND ((m.ack AND m.at>=${begin}) OR (NOT m.ack
        AND (confirmed OR (m.clicked IS NULL AND NOT EXISTS(
          SELECT 1 FROM managed_action_events x WHERE x.action_id=m.id AND x.phase='not_clicked')))
        AND NOT EXISTS(SELECT 1 FROM managed_action_events x WHERE x.action_id=m.id AND x.phase='clicked'
          AND x.at>=m.at AND x.at<${begin})))
    UNION ALL
    SELECT a.kind,1 FROM managed_actions a WHERE ${missingDispatch} AND a.id IS NOT ${except}
      AND a.account_id=${account} AND a.project_id=${pid} AND a.updated_at>=${begin} AND a.at<=${end}
      AND NOT EXISTS(SELECT 1 FROM managed_action_events x WHERE x.action_id=a.id AND x.phase IN ('dispatched','clicked'))
    LIMIT 1`;
}
const managedCheck=managedOverlap(':account',':pid',':begin',':end',':except');

function initManagedInterference(db) {
  db.exec(`CREATE INDEX IF NOT EXISTS review_managed_dispatch ON managed_actions(account_id,project_id,dispatched_at)
      WHERE dispatched_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS review_managed_missing ON managed_actions(account_id,project_id,updated_at,at)
      WHERE dispatched_at IS NULL AND clicked=1;
    CREATE INDEX IF NOT EXISTS review_managed_time ON managed_action_events(at,action_id,phase)
      WHERE phase IN ('dispatched','clicked');
    CREATE INDEX IF NOT EXISTS review_managed_receipt ON managed_action_events(action_id,phase,at);`);
  for (const family of ['action','managed']) installWakeups(db,family);
}
function installWakeups(db,family) {
  const managed=family==='managed',prefix=managed?'managed':'review',jobs=family+'_review_jobs';
  const first=!sql(db,"SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name=?").get(prefix+'_managed_event');
  // Wake by the original key even when the new fact proves *no* click. Do
  // not unseal samples or rewrite published evidence. Jobs already scheduled
  // recheck interference on every page, including the page that publishes.
  const wake=id=>`UPDATE ${jobs} SET next_at=0 WHERE operation_key IN (
    SELECT j.operation_key FROM (
      SELECT id,account_id,project_id,at AS lo,at+${maxClickWindowMs} AS hi FROM (${managedMarks})
      UNION ALL SELECT a.id,a.account_id,a.project_id,a.at,a.updated_at FROM managed_actions a WHERE ${missingDispatch}
    ) m CROSS JOIN ${jobs} j
    WHERE ${id?'m.id='+id+' AND ':''}${managed?'j.op_id<>m.id AND ':''}j.account_id=m.account_id AND j.pid=m.project_id
      AND j.observed_until>=m.lo AND j.begins_at<=m.hi AND j.due_at IS NOT NULL AND j.next_at IS NULL
  );`;
  if (first && sql(db,`SELECT 1 FROM ${jobs} WHERE due_at IS NOT NULL AND next_at IS NULL LIMIT 1`).get()) db.exec(wake(null));
  db.exec(`CREATE TRIGGER IF NOT EXISTS ${prefix}_managed_insert AFTER INSERT ON managed_actions
      WHEN NEW.clicked=1 OR (NEW.dispatched_at IS NOT NULL AND NEW.clicked IS NULL) BEGIN ${wake('NEW.id')} END;
    CREATE TRIGGER IF NOT EXISTS ${prefix}_managed_change AFTER UPDATE OF dispatched_at,clicked ON managed_actions
      WHEN OLD.dispatched_at IS NOT NEW.dispatched_at OR OLD.clicked IS NOT NEW.clicked BEGIN ${wake('NEW.id')} END;
    CREATE TRIGGER IF NOT EXISTS ${prefix}_managed_event AFTER INSERT ON managed_action_events
      WHEN NEW.phase='clicked' OR (NEW.phase IN ('dispatched','not_clicked')
        AND EXISTS(SELECT 1 FROM managed_actions WHERE id=NEW.action_id AND clicked IS NOT 0))
      BEGIN ${wake('NEW.action_id')} END;
    CREATE TRIGGER IF NOT EXISTS ${prefix}_import_managed AFTER INSERT ON ${jobs}
      WHEN NEW.due_at IS NOT NULL AND NEW.next_at IS NULL
        AND EXISTS(${managedOverlap('NEW.account_id','NEW.pid','NEW.begins_at','NEW.observed_until',managed?'NEW.op_id':'NULL')})
      BEGIN UPDATE ${jobs} SET next_at=0 WHERE operation_key=NEW.operation_key; END;
    CREATE TRIGGER IF NOT EXISTS ${prefix}_switch_event AFTER INSERT ON operation_events
      WHEN NEW.phase IN ('dispatched','browser') BEGIN
      UPDATE ${jobs} SET next_at=0 WHERE operation_key IN (
        SELECT j.operation_key FROM operations o JOIN shows s ON s.id=o.sid
        JOIN operation_events e ON e.operation_id=o.id CROSS JOIN ${jobs} j
        WHERE o.id=NEW.operation_id AND e.phase IN ('dispatched','browser')
          AND j.account_id=s.config->>'$.accountId' AND j.pid=o.pid ${managed?'':'AND j.op_id<>o.id'}
          AND j.observed_until>=e.at AND j.begins_at<=e.at AND j.due_at IS NOT NULL AND j.next_at IS NULL);
    END;`);
}

function browserEvents(db,id) {
  const dispatch=sql(db,"SELECT at FROM operation_events WHERE operation_id=? AND phase='dispatched' ORDER BY sequence LIMIT 1").get(id);
  const click=sql(db,`SELECT sequence,at,status FROM operation_events WHERE operation_id=? AND phase='browser'
    AND status IN ('clicked','not_clicked') ORDER BY sequence DESC LIMIT 1`).get(id);
  const read=sql(db,`SELECT at,observed FROM operation_events WHERE operation_id=? AND phase='readback'
    AND status='observed' AND observed IN (0,1) AND sequence>? ORDER BY sequence DESC LIMIT 1`).get(id,click?.sequence??0);
  return {clicked:click?click.status==='clicked':null,clickAt:click?.at??null,dispatchAt:dispatch?.at??null,
    readbackAt:read?.at??null,readbackValue:read?.observed??null};
}
const bounds=(family,key,window,rev)=>family+'-review:'+encodeURIComponent(key)+':'+window+':r'+rev;
function publish(db,job,at,observation) {
  const family=job.kind?'managed':'action';
  const previous=sql(db,`SELECT result FROM ${family}_reviews WHERE operation_key=? AND window_sec=? AND revision=?`)
    .get(job.operation_key,job.window_sec,job.revision);
  const base={...observation,...(job.kind && {scope:'parentProject',kind:job.kind,projectId:job.pid}),windowSec:job.window_sec||null,lagSec:job.lag_sec,effectiveAt:job.effective_at,
    timeBasis:'readback',earliestEffectiveAt:job.earliest_at,timeUncertaintyMs:job.effective_at-job.earliest_at,observedUntil:job.window_sec?job.observed_until:null,dueAt:job.due_at};
  if (previous) {
    // Re-reading unchanged counters at the same platform clock is not a new revision.
    const {evidenceId,revision,recordedAt,evidenceRefs,...old}=parse(previous.result);
    const {evidenceRefs:_,...fresh}=base;
    if (JSON.stringify(old)===JSON.stringify(fresh)) return;
  }
  const revision=job.revision+1,evidenceId=bounds(family,job.operation_key,job.window_sec,revision);
  const view={...base,revision,evidenceId,recordedAt:at};
  sql(db,`INSERT INTO ${family}_reviews(operation_key,window_sec,revision,evidence_id,at,status,result) VALUES(?,?,?,?,?,?,?)`)
    .run(job.operation_key,job.window_sec,revision,evidenceId,at,view.status,JSON.stringify(view));
  sql(db,`UPDATE ${family}_review_jobs SET revision=? WHERE operation_key=?`).run(revision,job.operation_key);
}
const result=(status,reason,evidenceRefs=[],before=null,after=null)=>({status,reason,before,after,evidenceRefs});
function grantedReview(db,op,session) {
  if (op.policy_generation!=null && session.planId) {
    const version=sql(db,'SELECT policy FROM plan_policy_versions WHERE plan_id=? AND generation=? AND confirmed_at<=?')
      .get(session.planId,op.policy_generation,op.at);
    return parse(version?.policy)?.review;
  }
  const frozen=sql(db,'SELECT review FROM action_review_grants WHERE op_id=?').get(op.id);
  if (frozen) return parse(frozen.review);
  if (op.rev===op.activeRev) return session.policyV1?.review;
  if (op.source!=='auto' || !op.round_id || !session.planId) return null;
  const original=sql(db,`SELECT v.policy FROM samples r CROSS JOIN json_each(r.result,'$.decisions') d
    JOIN plan_policy_versions v ON v.plan_id=? AND v.generation=d.value->>'$.permission.policyGeneration'
    WHERE r.sid=? AND r.rev=? AND r.id=? AND d.value->>'$.projectId'=? AND d.value->>'$.action'=?
      AND coalesce(d.value->>'$.edition','standard')='standard' AND d.value->>'$.permission.allowed'=1
      AND d.value->>'$.permission.revision'=? AND v.confirmed_at<=? LIMIT 1`)
    .get(session.planId,op.sid,op.rev,op.round_id,op.pid,op.desired?'enable':'pause',op.rev,op.at);
  return parse(original?.policy)?.review;
}
function createReview(db,op,at) {
  const row=sql(db,`SELECT o.*,s.config,s.revision AS activeRev,s.status AS showStatus,p.config AS planConfig
    FROM operations o JOIN shows s ON s.id=o.sid LEFT JOIN delivery_plans p ON p.id=json_extract(s.config,'$.planId')
    WHERE o.id=?`).get(op.id);
  if (!row || !['auto','manual','close'].includes(row.source)) return;
  const session=parse(row.config,{}), plan=parse(row.planConfig);
  const e=browserEvents(db,row.id);
  // A second intervention or an unresolved delivered permit can change a prior comparison.
  // Keep original receipts separate, including manual clicks that have no decision round.
  if (e.dispatchAt!==null || e.clicked===true) {
    const effect=e.clickAt??e.dispatchAt;
    if (count(effect)) sql(db,`UPDATE action_review_jobs SET next_at=coalesce(next_at,?) WHERE account_id=? AND pid=?
      AND effective_at BETWEEN ? AND ? AND ? BETWEEN begins_at AND observed_until AND op_id<>? AND due_at IS NOT NULL`)
      .run(at,session.accountId,row.pid,effect-86_400_000-minute,effect+86_400_000+minute,effect,row.id);
  }
  if (row.status!=='verified' || row.desired!==row.observed || e.clicked!==true || e.readbackValue!==row.desired ||
      !count(e.readbackAt) || !count(e.clickAt) || e.readbackAt<e.clickAt || e.readbackAt>at ||
      typeof session.accountId!=='string' || (plan && !plan.accountIds?.includes(session.accountId))) return;
  const oldBound=count(e.dispatchAt) && e.dispatchAt<=e.clickAt?e.dispatchAt:Math.min(row.at,e.clickAt);
  schedule(db,row,session,plan,grantedReview(db,row,session),oldBound,e.readbackAt,at);
}
function schedule(db,row,session,plan,config,oldBound,readbackAt,at) {
  const family=row.kind?'managed':'action';
  if (sql(db,`SELECT 1 FROM ${family}_review_jobs WHERE op_id=?`).get(row.id)) return;
  const win=count(config?.windowSec) && config.windowSec>=60 && config.windowSec<=86400 && config.windowSec%60===0?config.windowSec:0;
  const lag=count(config?.lagSec) && config.lagSec<=604800?config.lagSec:null;
  // The platform clock in the project list has minute precision. Exclude the
  // unassignable interval from permit delivery through confirmation of the target.
  if (row.kind && !win) return;
  const beforeTo=Math.floor(oldBound/minute)*minute, afterFrom=Math.ceil(readbackAt/minute)*minute;
  const beginsAt=beforeTo-win*1000, until=afterFrom+win*1000;
  const due=win && lag!==null?until+lag*1000:null;
  const end=Date.parse(plan?.endsAt),deadline=Number.isFinite(end)?end:null;
  const next=due===null?null:row.showStatus!=='running'?at:Math.min(due,deadline??due);
  const key=(row.kind?'managed':row.source)+':'+row.id;
  sql(db,`INSERT INTO ${family}_review_jobs(operation_key,op_id,sid,account_id,pid,rev,window_sec,lag_sec,effective_at,
    earliest_at,before_to,after_from,begins_at,observed_until,due_at,deadline,next_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(key,row.id,row.sid,session.accountId,row.pid,row.rev,win,lag,readbackAt,oldBound,beforeTo,afterFrom,beginsAt,until,due,deadline,next);
  if (due!==null) {
    if (row.showStatus!=='running' || row.rev!==row.activeRev) {
      const seal=sql(db,'SELECT sealed_seq,sealed_at FROM action_review_scope_ends WHERE sid=? AND rev=?').get(row.sid,row.rev);
      sql(db,`UPDATE ${family}_review_jobs SET sealed_seq=?,sealed_at=?,next_at=? WHERE operation_key=?`)
        .run(seal?.sealed_seq??0,seal?.sealed_at??null,at,key);
    }
    const add=sql(db,`INSERT OR IGNORE INTO ${family}_review_ranges VALUES(?,?,?,?,?,?)`);
    for(const [clock,from,to] of [['platform',beginsAt,beforeTo],['platform',afterFrom,until],
        ['capture',beginsAt,oldBound],['capture',readbackAt,until]]) add.run(row.sid,row.rev,clock,from,to,key);
    for (const target of hasManaged(db)?['action','managed']:['action']) {
      sql(db,`UPDATE ${target}_review_jobs SET next_at=? WHERE account_id=? AND pid=? AND operation_key<>?
        AND due_at IS NOT NULL AND next_at IS NULL AND begins_at<? AND observed_until>?`)
        .run(at,session.accountId,row.pid,key,until,beginsAt);
    }
  }
  const job=sql(db,`SELECT * FROM ${family}_review_jobs WHERE operation_key=?`).get(key);
  publish(db,{...job,kind:row.kind},at,due===null?result('insufficient',win?'回传延迟未知，无法确认成熟。':'操作授权版本缺少 1 至 1440 整分钟的有效追评窗口。'):
    result('waiting','等待前后同长窗口和已配置的回传延迟结束。'));
}
export function recordActionReview(db,op,at) {
  if (typeof op?.id!=='string' || !count(at)) return;
  return db.isTransaction?createReview(db,op,at):transaction(db,()=>createReview(db,op,at));
}

// The worker calls this in the final receipt transaction. A verified target
// alone does not establish a click, and a new grant cannot supply an old window.
export function recordManagedReview(db,id,at) {
  if (typeof id!=='string' || !count(at) || !hasManaged(db)) return;
  const register=()=>{
    const row=sql(db,`SELECT a.id,a.kind,a.sid,a.plan_id,a.account_id,a.project_id AS pid,a.at,a.dispatched_at,a.updated_at,
      a.observed,a.book,p.rev,p.round_id,s.config,s.revision AS activeRev,s.status AS showStatus,d.config AS planConfig,
      v.policy,r.summary FROM managed_actions a JOIN managed_action_proposals p ON p.id=a.proposal_id
        AND p.plan_id=a.plan_id AND p.sid=a.sid AND p.account_id=a.account_id AND p.project_id=a.project_id AND p.kind=a.kind
      JOIN shows s ON s.id=a.sid JOIN delivery_plans d ON d.id=a.plan_id
      JOIN plan_policy_versions v ON v.plan_id=a.plan_id AND v.generation=p.generation AND v.confirmed_at<=a.at
      JOIN samples r ON r.id=p.round_id AND r.sid=a.sid AND r.rev=p.rev AND r.packet IS NULL
      WHERE a.id=? AND a.status='verified' AND a.clicked=1
        AND NOT EXISTS(SELECT 1 FROM managed_action_events e WHERE e.action_id=a.id AND e.phase='not_clicked')`).get(id);
    if (!row || !managedLabels.has(row.kind) || !count(row.dispatched_at) || row.at>row.dispatched_at ||
        row.dispatched_at>row.updated_at || row.updated_at>at) return;
    const session=parse(row.config,{}),plan=parse(row.planConfig),book=parse(row.book,{}),observed=parse(row.observed),origin=parse(row.summary);
    if (session.accountId!==row.account_id || session.planId!==row.plan_id || !plan?.accountIds?.includes(row.account_id) ||
        book.key!==id || book.sessionId!==row.sid || book.accountId!==row.account_id || book.projectId!==row.pid ||
        book.edition!=='standard' || book.kind!==row.kind || book.revision!==row.rev ||
        origin?.accountId!==row.account_id || !sampleInScope(origin,{company:sql(db,'SELECT company FROM workspace_owner WHERE id=1').get()?.company,
          sessionId:row.sid,accountId:row.account_id,planId:row.plan_id})) return;
    if (row.kind==='createPremium'?typeof observed!=='string' || !/^\d{1,64}$/u.test(observed):
        observed==null || observed!==book.target) return;
    schedule(db,row,session,plan,parse(row.policy)?.review,row.dispatched_at,row.updated_at,at);
  };
  return db.isTransaction?register():transaction(db,register);
}
export function managedReviews(db,planId,actionIds,now=Date.now(),{replay=false}={}) {
  if (!Array.isArray(actionIds) || actionIds.length>100 || !count(now)) throw error('逐笔追评查询范围无效');
  if (!actionIds.length || !hasManaged(db)) return new Map();
  const rows=sql(db,`SELECT j.op_id,j.sid,j.rev,j.account_id,j.pid,a.kind,p.round_id,j.next_at,j.revision,r.revision AS selected,r.result,
      (SELECT company FROM workspace_owner WHERE id=1) AS company
    FROM json_each(?) ids CROSS JOIN managed_actions a ON a.id=ids.value AND a.plan_id=? AND ids.type='text'
    CROSS JOIN managed_review_jobs j ON j.op_id=a.id AND j.sid=a.sid AND j.account_id=a.account_id AND j.pid=a.project_id
    JOIN managed_action_proposals p ON p.id=a.proposal_id AND p.plan_id=a.plan_id AND p.sid=j.sid AND p.rev=j.rev
      AND p.account_id=j.account_id AND p.project_id=j.pid AND p.kind=a.kind
    JOIN shows s ON s.id=j.sid AND s.config->>'$.planId'=a.plan_id AND s.config->>'$.accountId'=j.account_id
    CROSS JOIN managed_reviews r ON r.operation_key=j.operation_key AND r.window_sec=j.window_sec AND r.revision=(
      SELECT x.revision FROM managed_reviews x WHERE x.operation_key=j.operation_key AND x.window_sec=j.window_sec
        AND x.at<=? ORDER BY x.revision DESC LIMIT 1)
    WHERE a.status='verified' AND a.clicked=1`).all(JSON.stringify(actionIds),planId,now);
  // Recheck both the source and the frozen boundary references when serving
  // imported evidence. Resolve all requested IDs in one bounded batch.
  const ids=new Set(),views=[];
  for (const row of rows) {
    const view=parse(row.result);
    if (view?.scope!=='parentProject' || view.projectId!==row.pid || view.kind!==row.kind ||
        !Array.isArray(view.evidenceRefs) || view.evidenceRefs.length>10 ||
        !view.evidenceRefs.every(ref=>typeof ref==='string' && ref.startsWith('round:'))) continue;
    const refs=[row.round_id,...view.evidenceRefs.map(ref=>ref.slice(6))];
    for (const id of refs) ids.add(id);
    views.push({row,view,refs});
  }
  if (!views.length) return new Map();
  const points=new Map(sql(db,`SELECT s.id,s.sid,s.rev,s.summary FROM json_each(?) ids CROSS JOIN samples s
    ON s.id=ids.value AND s.packet IS NULL AND s.at<=?`).all(JSON.stringify([...ids]),now).map(r=>[r.id,r]));
  const found=new Map();
  for (const {row,view,refs} of views) {
    const scope={company:row.company,planId,sessionId:row.sid,accountId:row.account_id};
    if (refs.every(id=>{
      const p=points.get(id),summary=parse(p?.summary);
      return p?.sid===row.sid && p.rev===row.rev && summary?.accountId===row.account_id && sampleInScope(summary,scope);
    })) found.set(row.op_id,liveView(view,!replay && row.selected===row.revision?row.next_at:null));
  }
  return found;
}

function point(db,j,platformAt,cutoff) {
  // Select the actual adjacent observation first. Filtering by project here
  // would silently skip an intervening empty list or a contradictory correction.
  const [row,second]=sql(db,`SELECT id,at,summary FROM samples WHERE sid=? AND rev=? AND packet IS NULL AND ${stamp}=?
    AND review_committed_after_seal=0 AND at BETWEEN ? AND ? AND rowid<=? ORDER BY at DESC,rowid DESC LIMIT 2`)
    .all(j.sid,j.rev,platformAt,platformAt,cutoff,j.sealed_seq??Number.MAX_SAFE_INTEGER);
  if (!row) return null;
  if (second?.at===row.at) return {ref:'round:'+row.id};
  const target=projectAt(db,j,row);
  if (target.platformAt!==platformAt || !target.day || !count(target.spendFen) || !count(target.paid)) return {ref:target.ref};
  return target;
}
function projectAt(db,j,row) {
  const snap=parse(row.summary,{}), group=snap.browserEditions?.standard??snap,ref='round:'+row.id;
  if (!sampleInScope(snap,{company:j.company,planId:j.planId,sessionId:j.sid,accountId:j.account_id})) return {};
  if ((snap.source!=null && snap.source!=='oceanengine-browser') || snap.error || group.error || snap.accountId!==j.account_id ||
      (snap.reportEdition!=null && !['standard','both'].includes(snap.reportEdition)) ||
      (snap.metricsEdition!=null && snap.metricsEdition!=='standard') || (snap.browserEditions && !snap.browserEditions.standard) ||
      ['partial','empty','error'].includes(group.status??group.collectionStatus) ||
      ['mismatch','incomplete'].includes(group.listReconciliation)) return {ref};
  // Extract just the target; no raw projects or materials leave the database.
  const matches=sql(db,`SELECT p.value->>'$.spendFen' AS spendFen,p.value->>'$.paid' AS paid,p.value->>'$.budget' AS budget,
    p.value->>'$.bid' AS bid,CASE json_type(p.value,'$.enabled') WHEN 'true' THEN 1 WHEN 'false' THEN 0 END AS enabled
    FROM samples s CROSS JOIN json_each(s.data,CASE WHEN json_type(s.data,'$.browserEditions.standard.projects')='array'
      THEN '$.browserEditions.standard.projects' ELSE '$.projects' END) p WHERE s.id=? AND p.type='object'
      AND p.value->>'$.id'=? AND coalesce(p.value->>'$.entityType','project')='project'
      AND coalesce(p.value->>'$.accountId',?)=? LIMIT 2`).all(row.id,j.pid,j.account_id,j.account_id);
  if (matches.length!==1) return {ref};
  return {ref,...matches[0],day:/^\d{4}-\d{2}-\d{2}$/u.test(group.statDate)?group.statDate:null,platformAt:group.platformAt};
}
function interval(start,end) {
  if (!start?.day || !end?.day || start.day!==end.day || start.platformAt>=end.platformAt ||
      start.spendFen>end.spendFen || start.paid>end.paid) return null;
  const spendFen=end.spendFen-start.spendFen,paid=end.paid-start.paid;
  return {from:start.platformAt,to:end.platformAt,spendFen,paid,costFen:paid?Math.round(spendFen/paid):null,
    spendFenPerMin:spendFen/((end.platformAt-start.platformAt)/minute)};
}
function interference(db,j) {
  const switchId=j.kind?null:j.op_id, managedId=j.kind?j.op_id:null;
  const max=86_400_000+minute;
  const other=sql(db,`SELECT o.source FROM action_review_jobs a JOIN operations o ON o.id=a.op_id WHERE a.account_id=?
    AND a.pid=? AND a.op_id IS NOT ? AND a.effective_at BETWEEN ? AND ? AND a.begins_at<? AND a.observed_until>?
    ORDER BY (o.source='manual') DESC LIMIT 1`).get(j.account_id,j.pid,switchId,j.begins_at-max,j.observed_until+max,j.observed_until,j.begins_at);
  if (other) return other.source==='manual'?'窗口与本户同项目的人工调整重叠。':'窗口与本户同项目的另一笔调整重叠。';
  const contender=sql(db,`SELECT o.id,o.source,o.status FROM operation_events e JOIN operations o ON o.id=e.operation_id
    JOIN shows s ON s.id=o.sid WHERE e.phase IN ('dispatched','browser') AND e.at BETWEEN ? AND ? AND o.pid=? AND json_extract(s.config,'$.accountId')=?
    AND o.id IS NOT ? AND ((e.phase='browser' AND e.status='clicked') OR
      (e.phase='dispatched' AND o.status IN ('running','uncertain') AND NOT EXISTS (SELECT 1 FROM operation_events x
        WHERE x.operation_id=o.id AND x.phase='browser' AND x.status='not_clicked'))) LIMIT 1`)
    .get(j.begins_at,j.observed_until,j.pid,j.account_id,switchId);
  if (contender) return contender.source==='manual'?'窗口内另有人工操作，无法单独归因。':'窗口内另有已点击或待核的操作。';
  if (!hasManaged(db)) return null;
  const managed=sql(db,managedCheck).get({account:j.account_id,pid:j.pid,begin:j.begins_at,end:j.observed_until,except:managedId});
  if (managed) return `窗口内本户同项目另有${managedLabels.get(managed.kind)??'调控'}操作，${managed.confirmed?'已点击':'点击情况待核'}，无法单独归因。`;
  const overlap=sql(db,`SELECT 1 FROM managed_review_jobs WHERE account_id=? AND pid=? AND op_id IS NOT ?
    AND due_at IS NOT NULL AND effective_at BETWEEN ? AND ? AND begins_at<? AND observed_until>? LIMIT 1`)
    .get(j.account_id,j.pid,managedId,j.begins_at-max,j.observed_until+max,j.observed_until,j.begins_at);
  return overlap?'窗口与本户同项目的另一笔逐笔观察重叠。':null;
}
// Inspect interior points in bounded pages. The cursor survives a restart. A late
// observation inside either clock range invalidates the cursor in the same write.
function inspectWindow(db,j,cutoff,day,refs,known) {
  const state=parse(j.scan)??{minutes:0,side:0,at:-1,seq:0};
  const n=j.window_sec/60+1, total=2*n;
  for (let budget=32;state.minutes<total && budget>0;state.minutes++,budget--) {
    const i=state.minutes, t=(i<n?j.begins_at:j.after_from)+(i%n)*minute;
    const p=known.has(t)?known.get(t):point(db,j,t,cutoff);
    if (!p) continue;
    if (p.day!==day || (state.last && (p.spendFen<state.last.spendFen || p.paid<state.last.paid))) {
      return result('insufficient','窗内同项目的累计值回退、归属不明或读数缺失。',[...new Set([...refs,state.last?.ref,p.ref].filter(Boolean))]);
    }
    state.last={ref:p.ref,spendFen:p.spendFen,paid:p.paid};
  }
  let remaining=48;
  while (state.minutes===total && state.side<2 && remaining>0) {
    const [begin,end]=state.side?[j.effective_at,j.observed_until]:[j.begins_at,j.earliest_at];
    const rows=sql(db,`SELECT id,rowid AS seq,summary,${captured} AS captured FROM samples WHERE sid=? AND rev=?
      AND packet IS NULL AND review_committed_after_seal=0 AND ${captured} BETWEEN ? AND ? AND (${captured},rowid)>(?,?)
      AND at BETWEEN ${captured} AND ? AND rowid<=? ORDER BY ${captured},rowid LIMIT ?`)
      .all(j.sid,j.rev,begin,end,state.at,state.seq,cutoff,j.sealed_seq??Number.MAX_SAFE_INTEGER,remaining);
    for (const row of rows) {
      const p=projectAt(db,j,row);
      // The platform clock describes the cumulative counters. Switches, bids and
      // budgets are current settings as observed when the browser captured the row.
      const expected=state.side?j.desired:j.expected;
      const ambiguous=row.captured===j.earliest_at || row.captured===j.effective_at;
      let conflict=p.enabled!=null && expected!=null && (j.kind || !ambiguous) && p.enabled!==expected;
      for (const key of ['budget','bid']) if (p[key]!=null && p[key]!=='') {
        if (key===j.kind) {
          // Only the frozen amount change is expected. A second value, even
          // one restored before the last observation, still confounds the window.
          let value;
          try {value=observedFen(p[key]);} catch {
            return result('insufficient','父项目金额或单位无法核实。',[...new Set([...refs,p.ref])]);
          }
          const allowed=ambiguous?[j.oldFen,j.newFen]:[state.side?j.newFen:j.oldFen];
          if (!allowed.includes(value)) conflict=true;
          continue;
        }
        if (state[key] && state[key].value!==p[key]) conflict=true;
        else state[key]??={value:p[key],ref:p.ref};
      }
      if (conflict) return result('confounded','按项目实测时刻，窗口内另有开关、日预算或出价变化。',
        [...new Set([...refs,state.budget?.ref,state.bid?.ref,p.ref].filter(Boolean))]);
      state.at=row.captured;state.seq=row.seq;
    }
    if (rows.length<remaining) {state.side++;state.at=-1;state.seq=0;}
    remaining-=rows.length;
  }
  if (state.minutes<total || state.side<2) {
    sql(db,`UPDATE ${j.jobs} SET scan=? WHERE operation_key=?`).run(JSON.stringify(state),j.operation_key);
    return scanning;
  }
  return null;
}
function assess(db,j,now) {
  const ended=j.showStatus!=='running' || j.activeRev!==j.rev || (j.deadline!==null && now>=j.deadline);
  if (now<j.due_at || (j.deadline!==null && j.deadline<j.due_at) ||
      (j.sealed_seq!==null && (j.sealed_at??-1)<j.due_at && j.matured_at===null)) {
    if (!ended) return null;
    return result('insufficient','原授权范围内的观察窗口或回传延迟未结束，已结为数据缺口。');
  }
  if (j.matured_at===null) sql(db,`UPDATE ${j.jobs} SET matured_at=? WHERE operation_key=?`).run(now,j.operation_key);
  const conflict=interference(db,j);
  if (conflict) return result('confounded',conflict);
  const cutoff=Math.min(now,j.deadline??now,j.sealed_seq===null?now:j.sealed_at??-1);
  const clocks=[j.begins_at,j.before_to,j.after_from,j.observed_until];
  const points=new Map([...new Set(clocks)].map(time=>[time,point(db,j,time,cutoff)]));
  const [a,b,c,d]=clocks.map(time=>points.get(time)),refs=[...new Set([...points.values()].map(p=>p?.ref).filter(Boolean))];
  if (!a?.day || !b?.day || !c?.day || !d?.day || new Set([a.day,b.day,c.day,d.day]).size!==1 ||
      c.spendFen<b.spendFen || c.paid<b.paid)
    return result('insufficient','缺少同户、同项目、同日的完整边界读数，或累计值已回退。未列出项目的消耗未知。',refs);
  const before=interval(a,b),after=interval(c,d);
  if (!before || !after) return result('insufficient','前后窗口内的累计读数不可比较。',refs);
  const issue=inspectWindow(db,j,cutoff,a.day,refs,points);
  if (issue) return issue;
  if (j.kind) return result('comparable','仅比较父项目的消耗和平台归因付费。差额不能证明本次操作的效果，也不能代表单个素材或任务的收益。',refs,before,after);
  return result('comparable',j.desired?'开启后可核对获量和归因付费；窗口差额不能证明因果。':
    '暂停后可核对新增消耗及归因付费；缺少订单发生时间，不能把回传归为本次暂停的效果。',refs,before,after);
}
export function processActionReviews(db,now) {
  if (!count(now)) return 0;
  const pending=family=>`SELECT '${family}' AS family,operation_key,next_at FROM ${family}_review_jobs
    WHERE next_at IS NOT NULL AND next_at<=:now`;
  const extra=hasManaged(db)?' UNION ALL '+pending('managed'):'';
  const due=sql(db,pending('action')+extra+' ORDER BY next_at LIMIT :limit').all({now,limit:batchSize});
  for (const {family,operation_key:key} of due) transaction(db,()=>{
    const jobs=family+'_review_jobs',managed=family==='managed';
    const fields=managed?`o.kind,p.evidence->>'$.expectedEnabled' AS expected,p.evidence->>'$.expectedEnabled' AS desired,
      o.book->>'$.expected' AS oldFen,o.book->>'$.target' AS newFen`:'o.desired,o.expected';
    const receipt=managed?'managed_actions o ON o.id=j.op_id JOIN managed_action_proposals p ON p.id=o.proposal_id':'operations o ON o.id=j.op_id';
    const j=sql(db,`SELECT j.*,s.status AS showStatus,s.revision AS activeRev,${fields},json_extract(s.config,'$.planId') AS planId,
      (SELECT company FROM workspace_owner WHERE id=1) AS company FROM ${jobs} j
      JOIN shows s ON s.id=j.sid JOIN ${receipt} WHERE j.operation_key=? AND j.next_at<=?`).get(key,now);
    if (!j) return;
    j.jobs=jobs;
    const update=assess(db,j,now);
    if (update===scanning) {
      sql(db,`UPDATE ${jobs} SET next_at=? WHERE operation_key=?`).run(now+1,key);
      return;
    }
    if (update) publish(db,j,now,update);
    sql(db,`UPDATE ${jobs} SET scan=NULL,next_at=? WHERE operation_key=?`).run(update?null:Math.min(j.due_at,j.deadline??j.due_at),key);
  });
  return due.length;
}

function scoped(db,plan) {
  const saved=getPlan(db,plan?.id);
  if (!saved || (plan.company!=null && saved.company!==plan.company)) throw error('直播场次不存在',404);
  const allowed=new Set(plan.accountIds??plan.accounts?.map(a=>a.accountId)??[]);
  const ids=saved.accountIds.filter(id=>allowed.has(id));
  const members=sql(db,`SELECT id,created,json_extract(config,'$.accountId') AS accountId FROM shows
    WHERE json_extract(config,'$.planId')=? AND json_extract(config,'$.accountId') IN (SELECT value FROM json_each(?))`)
    .all(saved.id,JSON.stringify(ids));
  return {id:saved.id,company:saved.company??null,members:new Map(members.map(m=>[m.id,m.accountId])),starts:new Map(members.map(m=>[m.id,m.created]))};
}
const pack=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
function unpack(value) {
  if (typeof value!=='string' || !value.length || value.length>2200 || !/^[a-zA-Z0-9_-]+$/u.test(value)) return null;
  const item=parse(Buffer.from(value,'base64url').toString('utf8'));
  return Array.isArray(item) && pack(item)===value?item:null;
}
function roundRow(db,scope,sid,id) {
  const r=sql(db,`SELECT r.id,r.sid,r.at,r.rev,r.result,r.note,r.summary,json_extract(s.config,'$.sampleSource') AS collection
    FROM samples r JOIN shows s ON s.id=r.sid WHERE r.id=? AND r.sid=? AND r.analysis='done' AND r.result IS NOT NULL AND r.packet IS NULL`).get(id,sid);
  if (!r || r.at<scope.starts.get(sid)) return null;
  const identity={accountId:scope.members.get(sid),planId:scope.id,company:scope.company,sessionId:sid};
  const point=parse(r.summary),model=parse(r.result);
  if (!sampleInScope(point,identity) || !model || !Array.isArray(model.decisions) || model.decisions.length>200 ||
      typeof model.summary!=='string' || (model.proposals!==undefined && (!Array.isArray(model.proposals) || model.proposals.length>10))) return null;
  return {...r,point,model};
}
function editionFor(row,d,kind) {
  if (kind==='operation') return 'standard';
  if (d.edition!=null) return ['standard','marketing'].includes(d.edition)?d.edition:null;
  if (kind==='proposal') return 'standard';
  if (row.collection!=='api' && !['oceanengine-api','oceanengine-browser'].includes(row.point?.source)) return 'standard';
  return ['standard','marketing'].includes(row.point?.reportEdition)?row.point.reportEdition:null;
}
function decisionParts(row) {
  const parts=[...row.model.decisions.map((d,index)=>({d,index,kind:'decision'})),
    ...(row.model.proposals??[]).map((d,index)=>({d,index,kind:'proposal'}))].filter(p=>p.d && typeof p.d==='object');
  const shown=new Set(parts.filter(p=>p.kind==='decision' && editionFor(row,p.d,p.kind)==='standard').map(p=>p.d.projectId));
  const warnings=row.model.projectWarnings;
  if (Array.isArray(warnings)) warnings.forEach((w,index)=>{
    if (!w || w.edition!=='standard' || typeof w.projectId!=='string' || typeof w.reason!=='string' || shown.has(w.projectId)) return;
    shown.add(w.projectId);
    const reason=w.reason+(w.requiresHuman?'；本户此项目需人工处置':'');
    const permission={allowed:false,reason,code:w.code??'warning',resumeWhen:w.resumeWhen,revision:w.revision??row.rev,
      policyGeneration:w.policyGeneration??null,asOf:w.asOf??null,warnings:[reason]};
    parts.push({kind:'warning',index,d:{projectId:w.projectId,edition:'standard',action:'warning',reason,permission,
      reviewWhen:w.resumeWhen??null,evidenceRefs:w.evidenceRefs}});
  });
  return parts;
}
function decisionId(scope,row,{d,index,kind}) {
  return pack([scope.company,scope.id,row.sid,row.id,kind,index,editionFor(row,d,kind),d.projectId??null,d.action??d.kind??null]);
}
function executableRound(row,d,kind) {
  return kind==='decision' && row.collection!=='api' && !['oceanengine-api','oceanengine-browser'].includes(row.point?.source) &&
    ['enable','pause'].includes(d.action) && editionFor(row,d,kind)==='standard';
}
function automatic(db,row,d,kind) {
  if (!executableRound(row,d,kind)) return null;
  return sql(db,`SELECT * FROM operations WHERE round_id=? AND sid=? AND rev=? AND pid=? AND desired=? AND source='auto'
    ORDER BY at,id LIMIT 1`).get(row.id,row.sid,row.rev,d.projectId,Number(d.action==='enable'));
}
function latest(db,id) {
  const row=sql(db,`SELECT r.result,j.next_at FROM action_review_jobs j JOIN action_reviews r
    USING(operation_key,window_sec,revision) WHERE j.op_id=?`).get(id);
  return liveView(parse(row?.result),row?.next_at);
}
function liveView(view,next) {
  if (view?.status!=='comparable' || next==null) return view;
  // Only the live view waits for reassessment. An explicit evidence ID always
  // resolves to its original revision, even while a later receipt is pending.
  const {evidenceId,revision,recordedAt,...window}=view;
  return {...window,...result('waiting','收到补充证据，正在重新核对窗口。')};
}
function receiptView(db,op) {
  if (!op) return null;
  const e=browserEvents(db,op.id);
  const obs=e.readbackValue??op.observed,confirmed=op.observed!=null && op.observed===op.desired && obs===op.desired;
  const status=['verified','unchanged'].includes(op.status) && !confirmed?'uncertain':op.status;
  return {id:op.id,at:op.at,source:op.source,status,desired:!!op.desired,expected:op.expected==null?null:!!op.expected,
    observed:obs==null?null:!!obs,clicked:e.clicked,clickedAt:e.clickAt,readbackAt:e.readbackAt,
    note:op.note,revision:op.rev};
}
const feedbackView=(db,id)=>sql(db,'SELECT outcome,reason,at FROM decision_feedback WHERE decision_id=?').get(id)??null;
function item(db,scope,row,part,explicit,archived) {
  const {kind,d}=part,alone=kind==='operation',edition=editionFor(row,d,kind),suggestion=edition!==null && (kind==='decision' || kind==='proposal');
  const op=explicit??automatic(db,row,d,kind), operation=receiptView(db,op);
  const key=decisionId(scope,row,part), p=d.permission;
  const permission={allowed:typeof p?.allowed==='boolean'?p.allowed:null,reason:p?.reason??
    (alone?'见原操作收据。':kind==='proposal'?'草案仅供人工核对。':operation?'已有对应操作，原判断未单列许可原因。':
      ['wait','hold'].includes(d.action)?'本轮判断继续观察。':row.note??'该轮未记录放行原因。'),
    revision:p?.revision??row.rev,policyGeneration:p?.policyGeneration??null,warnings:p?.warnings??[],asOf:p?.asOf??null,
    ...(p?.code && {code:p.code}),...(p?.resumeWhen && {resumeWhen:p.resumeWhen}),...(p?.expiresAt!=null && {expiresAt:p.expiresAt})};
  const ref=row.round_id??(!alone?row.id:null);
  const version=row.model?.operatorGuidanceVersion;
  const guidance=Number.isSafeInteger(version) && version>0 && !alone ? parse(sql(db,
    'SELECT card FROM operator_guidance_versions WHERE plan_id=? AND account_id=? AND version=?').get(scope.id,scope.members.get(row.sid),version)?.card) : null;
  let refs=ref?['round:'+ref]:[];
  if(kind==='warning' && Array.isArray(d.evidenceRefs)) {
    const read=sql(db,'SELECT summary FROM samples WHERE id=? AND sid=? AND rev=? AND at<=? AND packet IS NULL');
    const own={company:scope.company,planId:scope.id,sessionId:row.sid,accountId:scope.members.get(row.sid)};
    const verified=d.evidenceRefs.slice(0,40).filter(k=>typeof k==='string' && k.startsWith('round:') &&
      sampleInScope(parse(read.get(k.slice(6),row.sid,row.rev,row.at)?.summary),own));
    refs=[...new Set([...refs,...verified])];
  }
  return {decisionId:key,sid:row.sid,roundId:ref,accountId:scope.members.get(row.sid),projectId:d.projectId??null,
    edition,action:d.action??d.kind??'summary',reason:d.reason??'',
    ...(guidance && {operatorGuidance:{version,...guidance}}),
    ...(kind==='proposal' && {target:d.target}),at:row.at,evidenceRefs:refs,
    expectedEffect:d.expectedEffect??null,reviewWhen:d.reviewWhen??null,missing:d.missing??[],
    permission,policyStatus:row.model?.policyStatus??null,operation,review:archived??(op?latest(db,op.id):null),
    feedback:suggestion?feedbackView(db,key):null,canFeedback:suggestion && (!op ||
      (operation.clicked!==true && ['unchanged','skipped'].includes(operation.status)))};
}
const direct=op=>({kind:'operation',d:{projectId:op.pid,action:op.desired?'enable':'pause',reason:op.note},index:0});
function origin(db,scope,op,archived) {
  if (!op || !scope.members.has(op.sid) || !Array.isArray(archived?.evidenceRefs)) return null;
  const round=op.source==='auto' && op.round_id && roundRow(db,scope,op.sid,op.round_id);
  const part=round && round.rev===op.rev && decisionParts(round).find(p=>executableRound(round,p.d,p.kind) &&
    p.d.projectId===op.pid && p.d.action===(op.desired?'enable':'pause'));
  if (op.source==='auto' && op.round_id && !part) return null;
  const sample=sql(db,'SELECT summary FROM samples WHERE sid=? AND id=? AND packet IS NULL');
  const identity={accountId:scope.members.get(op.sid),company:scope.company,planId:scope.id,sessionId:op.sid};
  if (archived.evidenceRefs.some(ref=>typeof ref!=='string' || !ref.startsWith('round:') ||
      !sampleInScope(parse(sample.get(op.sid,ref.slice(6))?.summary),identity))) return null;
  return {round,part};
}
function forEvidence(db,scope,id,now) {
  if (typeof id!=='string' || id.length>1200) throw error('追评引用无效');
  const r=sql(db,`SELECT r.result,j.op_id,j.sid,j.account_id FROM action_reviews r JOIN action_review_jobs j USING(operation_key)
    WHERE r.evidence_id=? AND r.at<=?`).get(id,now);
  if (!r || scope.members.get(r.sid)!==r.account_id) return [];
  const op=sql(db,'SELECT * FROM operations WHERE id=?').get(r.op_id), archived=parse(r.result),linked=origin(db,scope,op,archived);
  if (!linked) return [];
  return [linked.part?item(db,scope,linked.round,linked.part,op,archived):item(db,scope,op,direct(op),op,archived)];
}
const standalone="(source<>'auto' OR round_id IS NULL)";
export function planActivity(db,plan,now=Date.now(),{limit=30,cursor,evidenceId}={}) {
  if (!count(now) || !Number.isInteger(limit) || limit<1 || limit>100) throw error('活动记录分页范围无效');
  const scope=scoped(db,plan);
  if (evidenceId!==undefined) return {items:forEvidence(db,scope,evidenceId,now),nextCursor:null};
  const page=cursor!=null?unpack(cursor):null;
  if (cursor!=null && (!page || page.length!==6 || page[0]!==scope.company || page[1]!==scope.id ||
      !page.slice(2).every(count) || page[3]>1)) throw error('活动记录游标无效');
  const sources=[],probe=Math.max(32,2*limit)+2;
  const compare=(a,b)=>b.at-a.at || b.kind-a.kind || b.seq-a.seq;
  for (const sid of scope.members.keys()) for (const kind of [0,1]) {
    const at=Math.min(now,page?page[2]-(kind>page[3]?1:0):now);
    if (at<0) continue;
    const seq=page && at===page[2] && kind===page[3]?page[4]:Number.MAX_SAFE_INTEGER;
    const table=kind?'samples':'operations',predicate=kind?'result IS NOT NULL AND packet IS NULL':standalone;
    const rows=sql(db,`SELECT id,sid,at,rowid AS seq FROM ${table} WHERE sid=? AND ${predicate} AND (at,rowid)<=(?,?)
      ORDER BY at DESC,rowid DESC LIMIT ?`).all(sid,at,seq,probe+1);
    for (const r of rows) sources.push({...r,kind});
    sources.sort(compare);if(sources.length>probe+1)sources.length=probe+1;
  }
  const records=[];let scanned;
  outer:for (const s of sources.slice(0,probe)) {
    scanned=[scope.company,scope.id,s.at,s.kind,s.seq,Number.MAX_SAFE_INTEGER];
    const row=s.kind?roundRow(db,scope,s.sid,s.id):sql(db,'SELECT * FROM operations WHERE id=?').get(s.id);
    if (!row || row.at<scope.starts.get(s.sid)) continue;
    const parts=s.kind?decisionParts(row):[direct(row)];
    if (!parts.length) parts.push({kind:'summary',d:{reason:parse(row.result)?.summary??row.note},index:0});
    let start=0;
    if (page && s.at===page[2] && s.kind===page[3] && s.seq===page[4]) start=page[5]+1;
    for (let index=start;index<parts.length;index++) {
      records.push({row,part:parts[index],op:s.kind?null:row,token:[scope.company,scope.id,s.at,s.kind,s.seq,index]});
      if (records.length>limit) break outer;
    }
  }
  return {items:records.slice(0,limit).map(r=>item(db,scope,r.row,r.part,r.op)),
    nextCursor:records.length>limit?pack(records[limit-1].token):sources.length>probe?pack(scanned):null};
}
export function saveDecisionFeedback(db,plan,data,now=Date.now()) {
  if (!count(now) || !data || !['adopted','rejected'].includes(data.outcome) ||
      typeof data.reason!=='string' || !data.reason.trim() || data.reason.length>600 ||
      /[\u0000-\u001f\u007f]/u.test(data.reason)) throw error('请填写采纳或否决，以及 1 至 600 字的单行原因');
  const identity=unpack(data.decisionId);
  if (!identity || identity.length!==9) throw error('判断编号无效');
  return transaction(db,()=>{
    const scope=scoped(db,plan),[company,planId,sid,id,kind,index]=identity;
    if (company!==scope.company || planId!==scope.id || !scope.members.has(sid) || typeof id!=='string' ||
        !['decision','proposal'].includes(kind) || !count(index)) throw error('未找到本场该项建议',404);
    const row=roundRow(db,scope,sid,id);
    const part=row && row.at<=now && decisionParts(row).find(p=>p.kind===kind && p.index===index);
    if (!part || decisionId(scope,row,part)!==data.decisionId) throw error('未找到本场该项建议',404);
    const reason=data.reason.trim(), saved=feedbackView(db,data.decisionId);
    if (saved) {
      if (saved.outcome!==data.outcome || saved.reason!==reason) throw error('该建议已有不同的人工意见',409);
      return {decisionId:data.decisionId,feedback:{...saved}};
    }
    if (!item(db,scope,row,part).canFeedback) throw error('该建议已进入执行，不能补录为未执行意见',409);
    sql(db,'INSERT INTO decision_feedback VALUES(?,?,?,?,?,?)').run(data.decisionId,sid,id,data.outcome,reason,now);
    return {decisionId:data.decisionId,feedback:{outcome:data.outcome,reason,at:now}};
  });
}

export function scopedActionReviewFacts(db,sid,rows) {
  const session=sql(db,`SELECT created,config->>'$.accountId' AS accountId,config->>'$.planId' AS planId,
    (SELECT company FROM workspace_owner WHERE id=1) AS company FROM shows WHERE id=?`).get(sid);
  if (!session) return [];
  const scope={id:session.planId,company:session.company,members:new Map([[sid,session.accountId]]),starts:new Map([[sid,session.created]])};
  return rows.flatMap(row=>{
    const fact=parse(row.result);
    if (row.account_id!==session.accountId || !origin(db,scope,row,fact)) return [];
    return [{...fact,operationKey:row.id,source:row.source,accountId:row.account_id,projectId:row.pid,
      edition:'standard',action:row.desired?'enable':'pause'}];
  });
}
export function actionReviewFacts(db,sid,manualReceipts=[]) {
  const rows=sql(db,`SELECT o.id,o.sid,o.rev,o.round_id,o.source,o.desired,j.pid,j.account_id,r.result
    FROM action_review_jobs j JOIN action_reviews r USING(operation_key,window_sec,revision) JOIN operations o ON o.id=j.op_id
    WHERE j.sid=? AND (j.next_at IS NULL OR r.status<>'comparable') ORDER BY j.effective_at DESC,j.op_id LIMIT 12`).all(sid);
  const permitted=rows.filter(row=>row.source!=='manual' || manualReceipts.some(m=>m.id===row.id &&
    m.projectId===row.pid && m.status==='verified' && m.desired!=null && m.observed!=null && Number(m.desired)===row.desired && Number(m.observed)===row.desired &&
    typeof m.receiptSessionId==='string' && m.receiptSessionId.length));
  return scopedActionReviewFacts(db,sid,permitted);
}
