import {transaction} from '../runtime/store.mjs';
import {evidenceLifetimeMs} from './analysis-evidence.mjs';
import {inventoryLoginMessage} from '../../support/oceanengine-ad-monitor-egolite/scripts/inventory-project-list.mjs';
import {retainedTaskProjects} from './target-inventory.mjs';
import {inventoryWindowsSql,scheduledCapturePolicy,scheduledOwnershipSql} from './activity-windows.mjs';

const timeZone='Asia/Shanghai';
const day=new Intl.DateTimeFormat('sv-SE',{timeZone});
const source='oceanengine-browser', edition='zhiqing';
const interval=10_000, maxReadMs=270_000, concurrency=2;
// Allow one additional poll interval for scheduler jitter. Measure idle time
// from completion so a slow browser or post-read ownership check is not a gap.
const maxTaskIdle=2*interval;
const count=value=>Number.isSafeInteger(value) && value>=0;

export function ensureScheduledInventory(db) {
  const changed=key=>`json_extract(OLD.config,'$.${key}') IS NOT json_extract(NEW.config,'$.${key}')`;
  const scheduleChanged=`(${changed('startsAt')} OR ${changed('endsAt')})`;
  const unbound=`(json_extract(NEW.config,'$.deletedAt') IS NOT NULL OR coalesce(json_extract(NEW.config,'$.autoCollect'),1)<>1
    OR ${changed('anchor')} OR ${changed('douyinId')} OR account_id NOT IN (SELECT value FROM json_each(NEW.config,'$.accountIds')))`;
  const bound=key=>`CAST(round(unixepoch(json_extract(NEW.config,'$.${key}'),'subsec')*1000) AS INTEGER)`;
  db.exec(`CREATE TABLE IF NOT EXISTS plan_browser_accounts (
    account_id TEXT PRIMARY KEY, generation INTEGER NOT NULL, attempted_at INTEGER NOT NULL,
    next_at INTEGER NOT NULL, failures INTEGER NOT NULL, auth_after INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS plan_browser_receipts (
    plan_id TEXT NOT NULL REFERENCES delivery_plans(id), account_id TEXT NOT NULL, generation INTEGER NOT NULL,
    attempted_at INTEGER NOT NULL, completed_at INTEGER, status TEXT NOT NULL, snapshot TEXT CHECK(snapshot IS NULL OR json_valid(snapshot)),
    PRIMARY KEY(plan_id,account_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS plan_browser_reading ON plan_browser_receipts(account_id,attempted_at) WHERE status='reading';
  CREATE TABLE IF NOT EXISTS plan_browser_task_evidence (
    slot_id INTEGER NOT NULL REFERENCES plan_account_slots(slot_id) ON DELETE CASCADE,
    company TEXT NOT NULL, generation INTEGER NOT NULL, attempted_at INTEGER NOT NULL,
    started_at INTEGER NOT NULL, read_at INTEGER NOT NULL, stat_date TEXT NOT NULL,
    projects TEXT NOT NULL CHECK(json_valid(projects) AND length(CAST(projects AS BLOB))<=524288),
    PRIMARY KEY(slot_id,attempted_at)
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS plan_browser_task_gap AFTER UPDATE OF status ON plan_browser_receipts
    WHEN NEW.status NOT IN ('reading','ok') OR (NEW.status='reading' AND
      (OLD.status<>'ok' OR OLD.generation<>NEW.generation OR OLD.completed_at IS NULL OR
       NEW.attempted_at NOT BETWEEN OLD.completed_at AND OLD.completed_at+${maxTaskIdle})) BEGIN
    DELETE FROM plan_browser_task_evidence WHERE slot_id=(SELECT slot_id FROM plan_account_slots
      WHERE plan_id=NEW.plan_id AND account_id=NEW.account_id);
  END;
  CREATE TRIGGER IF NOT EXISTS plan_browser_scope_change AFTER UPDATE OF config ON delivery_plans BEGIN
    UPDATE plan_browser_receipts SET status='cancelled' WHERE plan_id=NEW.id AND status='reading' AND (${unbound} OR ${scheduleChanged});
    UPDATE plan_browser_receipts SET status='outOfScope',snapshot=json_set(snapshot,'$.outOfScope',1)
      WHERE plan_id=NEW.id AND (${unbound} OR (${scheduleChanged} AND (json_extract(snapshot,'$.readAt')<${bound('startsAt')}
        OR json_extract(snapshot,'$.readAt')>=${bound('endsAt')})));
  END`);
}

// The public receipt may show the last successful count after a failed read.
// The private action evidence must be contiguous and still belong to this
// exact slot, company and authorization epoch. Slot replacement cascades.
function taskFrames(db,{planId,accountId,projectId=null,now=Date.now()},limit) {
  if (typeof planId!=='string' || !planId || typeof accountId!=='string' || !/^\d{1,180}$/u.test(accountId) ||
      (projectId!==null && (typeof projectId!=='string' || !/^\d{1,180}$/u.test(projectId))) ||
      !count(now) || !Number.isFinite(new Date(now).getTime())) return [];
  const rows=db.prepare(`SELECT e.attempted_at,e.started_at,e.read_at,e.stat_date,r.status,r.attempted_at AS latest_attempt,
      json_extract(r.snapshot,'$.readAt') AS latest_read,
      max(coalesce(j.auth_after,-1),coalesce(g.revoked_at,-1),coalesce(a.auth_after,-1)) AS cutoff,
      CASE WHEN :project IS NULL THEN e.projects ELSE
        (SELECT json_group_array(json(value)) FROM json_each(e.projects) WHERE json_extract(value,'$.id')=:project)
      END AS projects
    FROM plan_account_slots s JOIN plan_browser_task_evidence e USING(slot_id)
    JOIN workspace_owner o ON o.id=1 AND o.company=e.company
    JOIN delivery_plans p ON p.id=s.plan_id
    JOIN plan_capture_jobs j ON (j.plan_id,j.account_id,j.auth_generation)=(s.plan_id,s.account_id,e.generation)
    JOIN plan_browser_receipts r ON (r.plan_id,r.account_id,r.generation)=(s.plan_id,s.account_id,e.generation)
    JOIN plan_browser_accounts a ON (a.account_id,a.generation)=(s.account_id,e.generation)
    LEFT JOIN plan_capture_revocations g ON g.account_id=s.account_id
    WHERE s.plan_id=:plan AND s.account_id=:account AND s.ends_at>:now AND j.ends_at>:now AND j.next_at IS NOT NULL
      AND j.auth_state IS NULL AND j.status<>'forbidden' AND e.generation=coalesce(g.generation,0)
      AND e.attempted_at>max(coalesce(j.auth_after,-1),coalesce(g.revoked_at,-1),coalesce(a.auth_after,-1))
      AND json_extract(p.config,'$.deletedAt') IS NULL AND coalesce(json_extract(p.config,'$.autoCollect'),1)=1
      AND ${scheduledOwnershipSql('s','p',':now')}
      AND e.attempted_at>=coalesce(json_extract(p.config,'$.captureFrom'),s.starts_at)
      AND e.started_at>=max(e.attempted_at,:since) AND e.read_at BETWEEN e.started_at AND :now AND e.stat_date=:today
      AND ((r.status='ok' AND r.completed_at BETWEEN :now-${maxTaskIdle} AND :now)
        OR (r.status='reading' AND r.attempted_at BETWEEN :now-${maxReadMs} AND :now))
      AND json_extract(r.snapshot,'$.outOfScope') IS NULL
    ORDER BY e.attempted_at DESC LIMIT :limit`).all({plan:planId,account:accountId,project:projectId,
      now,since:now-evidenceLifetimeMs,today:day.format(now),limit});
  const latest=rows[0];
  if (!latest || latest.read_at!==latest.latest_read || (latest.status==='ok' && latest.attempted_at!==latest.latest_attempt)) return [];
  if (rows[1]?.read_at>=latest.started_at) rows.pop();
  return rows.reverse().map(r=>{
    const projects=JSON.parse(r.projects);
    for (const p of projects) {
      if (!count(p.continuityFrom) || p.continuityFrom<=r.cutoff || p.continuityFrom>r.read_at) p.continuityFrom=r.read_at;
    }
    return {accountId,statDate:r.stat_date,startedAt:r.started_at,readAt:r.read_at,projects};
  });
}

export function readScheduledTaskEvidence(db,scope) {
  return taskFrames(db,scope,2);
}

function sameTaskList(prior,current) {
  if (!prior?.targetTaskComplete || prior.targetTasks.length!==current.targetTasks.length) return false;
  const byId=new Map(prior.targetTasks.map(t=>[t.id,t]));
  return current.targetTasks.every(t=>{
    const old=byId.get(t.id);
    return old?.detail?.budget && t.detail?.budget && old.name===t.name && old.status===t.status &&
      old.enabled===t.enabled && JSON.stringify(old.detail)===JSON.stringify(t.detail);
  });
}

// Compare only the immediately preceding accepted observation. Stable page
// order is unnecessary. A change followed by a restoration starts a new run.
function withContinuity(projects,prior,current) {
  if (!prior || prior.readAt>=current.startedAt || prior.statDate!==current.statDate) return projects;
  const earlier=new Map(prior.projects.map(p=>[p.id,p]));
  return projects.map(p=>{
    const previous=earlier.get(p.id);
    return sameTaskList(previous,p) ? {...p,continuityFrom:previous.continuityFrom} : p;
  });
}

function inventorySample(raw,accountId,company,from,until) {
  if (!raw || raw.outOfScope || raw.accountId!==accountId || (raw.company!==undefined && raw.company!==company) ||
      (raw.advertiserId!==undefined && raw.advertiserId!==accountId) || raw.planId!==undefined ||
      (raw.source!==undefined && raw.source!==source) || (raw.edition!==undefined && raw.edition!==edition) ||
      (raw.timeZone!==undefined && raw.timeZone!==timeZone) || typeof raw.complete!=='boolean' ||
      !count(raw.readAt) || raw.readAt<from || raw.readAt>until || !Number.isFinite(new Date(raw.readAt).getTime()) ||
      raw.statDate!==day.format(raw.readAt)) return null;
  const {startedAt,projectCount=null,targetTaskCount=null,complete}=raw;
  if (startedAt!==undefined && (!count(startedAt) || startedAt<from || startedAt>raw.readAt || day.format(startedAt)!==raw.statDate)) return null;
  const {projectComplete=complete,targetTaskComplete=complete}=raw;
  for (const [value,exact] of [[projectCount,projectComplete],[targetTaskCount,targetTaskComplete]]) {
    if (typeof exact!=='boolean' || (complete && !exact) || (value===null ? exact : !count(value))) return null;
  }
  const known=(projectCount ?? 0)+(targetTaskCount ?? 0);
  const unitCount=complete?known:null, knownUnitCount=known || (complete?0:null);
  if (!count(known) || (targetTaskCount>0 && !(projectCount>0)) || complete!==targetTaskComplete || raw.premiumMaterialCount!=null ||
      (raw.unitCount!==undefined && raw.unitCount!==unitCount) || (raw.knownUnitCount!==undefined && raw.knownUnitCount!==knownUnitCount)) return null;
  return {source,edition,company,accountId,statDate:raw.statDate,...(startedAt!==undefined && {startedAt}),readAt:raw.readAt,
    projectCount,targetTaskCount,projectComplete,targetTaskComplete,complete,unitCount,knownUnitCount,premiumMaterialCount:null};
}

const browserFailures=new Map([['EGO_INVENTORY_LOGIN','loginRequired'],['EGO_INVALID_RECEIPT','receiptInvalid'],
  ['EGO_ACCOUNT_BUSY','accountBusy']]);
const notes={loginRequired:inventoryLoginMessage,receiptInvalid:'浏览器未返回唯一可核实的盘点回执，等待重试。',
  accountBusy:'该户的浏览器正在处理其他操作，盘点将在稍后重试。',error:'浏览器盘点失败，等待重试',invalid:'盘点回执中的范围、日期、时间或计数无法核实',
  limited:'浏览器盘点遇到限频，等待重试',authUnavailable:'当前账户归属暂时无法核实',
  interrupted:'上次浏览器盘点已中断',unavailable:'尚未配置浏览器盘点'};

// windowsSql is a trusted internal query with epoch-ms bounds. An extra live window
// can overlap the nominal one. Every candidate still needs a current, authorized job.
export function scheduledInventory(db,{captureInventory,checkAccounts,clock=Date.now,windowsSql=inventoryWindowsSql,
    confirmedRevocation,onRevoke}={}) {
  const company=db.prepare('SELECT company FROM workspace_owner WHERE id=1').get()?.company;
  const available=!!company && typeof captureInventory==='function' && typeof checkAccounts==='function';
  const shutdown=new AbortController(), workers=new Map();
  const eligible=`WITH windows AS (${windowsSql}), eligible AS (
    SELECT w.plan_id,w.account_id,w.starts_at,w.ends_at,j.auth_generation AS generation,
      json_extract(p.config,'$.capturePolicy') IS '${scheduledCapturePolicy}' AS scheduled,
      max(coalesce(j.auth_after,-1),coalesce(g.revoked_at,-1)) AS auth_after
    FROM windows w JOIN plan_capture_jobs j USING(plan_id,account_id) JOIN plan_account_slots s USING(plan_id,account_id)
    JOIN delivery_plans p ON p.id=j.plan_id
    LEFT JOIN plan_capture_revocations g ON g.account_id=j.account_id
    WHERE j.auth_generation=coalesce(g.generation,0) AND j.auth_state IS NULL AND j.status<>'forbidden'
      AND json_extract(p.config,'$.deletedAt') IS NULL AND coalesce(json_extract(p.config,'$.autoCollect'),1)=1
      AND ${scheduledOwnershipSql('s','p',':now')}
      AND j.account_id IN (SELECT value FROM json_each(p.config,'$.accountIds')))`;
  const due=db.prepare(eligible+` SELECT e.account_id,e.generation FROM eligible e
    LEFT JOIN plan_browser_accounts a ON a.account_id=e.account_id
    WHERE e.starts_at<=:at AND e.ends_at>:now AND e.auth_after<:at AND coalesce(a.next_at,0)<=:at
      AND e.account_id NOT IN (SELECT value FROM json_each(:busy))
    GROUP BY e.account_id,e.generation ORDER BY coalesce(a.next_at,0),min(e.starts_at),e.account_id LIMIT :slots`);
  const recipients=db.prepare(eligible+` SELECT e.plan_id,max(e.ends_at) AS ends_at,e.scheduled FROM eligible e
    WHERE e.account_id=:id AND e.generation=:generation AND e.starts_at<=:at AND e.auth_after<:at AND e.ends_at>:now
      AND (:claimed=0 OR EXISTS (SELECT 1 FROM plan_browser_receipts r WHERE (r.plan_id,r.account_id)=(e.plan_id,e.account_id)
        AND r.generation=e.generation AND r.attempted_at=:at AND r.status='reading')) GROUP BY e.plan_id`);
  const reserve=db.prepare(`INSERT INTO plan_browser_accounts(account_id,generation,attempted_at,next_at,failures) VALUES(?,?,?,?,0)
    ON CONFLICT(account_id) DO UPDATE SET attempted_at=excluded.attempted_at,next_at=excluded.next_at,
      generation=excluded.generation,failures=CASE WHEN generation=excluded.generation THEN failures ELSE 0 END,
      auth_after=CASE WHEN generation=excluded.generation THEN auth_after ELSE NULL END RETURNING failures`);
  const claim=db.prepare(`INSERT INTO plan_browser_receipts(plan_id,account_id,generation,attempted_at,status) VALUES(?,?,?,?,'reading')
    ON CONFLICT(plan_id,account_id) DO UPDATE SET status='reading',completed_at=NULL,attempted_at=excluded.attempted_at,
      generation=excluded.generation,snapshot=CASE WHEN generation=excluded.generation THEN snapshot ELSE NULL END`);
  const release=db.prepare(`UPDATE plan_browser_accounts SET next_at=?,failures=?,auth_after=max(coalesce(auth_after,-1),?)
    WHERE account_id=? AND generation=? AND attempted_at=?`);
  const finish=db.prepare(`UPDATE plan_browser_receipts SET status=?,completed_at=?,snapshot=coalesce(?,snapshot)
    WHERE plan_id=? AND account_id=? AND generation=? AND attempted_at=? AND status='reading'`);
  const forgetTasks=db.prepare(`DELETE FROM plan_browser_task_evidence WHERE slot_id=(
    SELECT slot_id FROM plan_account_slots WHERE plan_id=? AND account_id=?)`);
  const saveTasks=db.prepare(`INSERT INTO plan_browser_task_evidence
    (slot_id,company,generation,attempted_at,started_at,read_at,stat_date,projects)
    SELECT slot_id,?,?,?,?,?,?,? FROM plan_account_slots WHERE plan_id=? AND account_id=? RETURNING slot_id`);
  const trimTasks=db.prepare(`DELETE FROM plan_browser_task_evidence WHERE slot_id=? AND attempted_at NOT IN
    (SELECT attempted_at FROM plan_browser_task_evidence WHERE slot_id=? ORDER BY attempted_at DESC LIMIT 2)`);
  const interrupt=db.prepare(`UPDATE plan_browser_receipts SET status='interrupted',completed_at=?
    WHERE account_id=? AND generation=? AND attempted_at=? AND status='reading'`);
  const gate=db.prepare("SELECT next_at FROM plan_capture_limits WHERE scope='browser:*'");
  const throttle=db.prepare(`INSERT INTO plan_capture_limits(scope,next_at) VALUES('browser:*',?)
    ON CONFLICT(scope) DO UPDATE SET next_at=max(next_at,excluded.next_at)`);
  const views=db.prepare(`SELECT j.plan_id,j.account_id,j.auth_generation,r.attempted_at,r.completed_at,r.status,r.snapshot,
    CASE WHEN j.auth_generation<g.generation THEN 'revoked' ELSE j.auth_state END AS auth_state,
    max(coalesce(j.auth_after,-1),coalesce(g.revoked_at,-1),coalesce(a.auth_after,-1)) AS auth_after
    FROM plan_capture_jobs j JOIN delivery_plans p ON p.id=j.plan_id LEFT JOIN plan_capture_revocations g ON g.account_id=j.account_id
    LEFT JOIN plan_browser_accounts a ON a.account_id=j.account_id AND a.generation=j.auth_generation
    LEFT JOIN plan_browser_receipts r ON (r.plan_id,r.account_id,r.generation)=(j.plan_id,j.account_id,j.auth_generation)
    WHERE j.plan_id IN (SELECT value FROM json_each(?)) AND json_extract(p.config,'$.deletedAt') IS NULL
      AND coalesce(json_extract(p.config,'$.autoCollect'),1)=1 AND j.account_id IN (SELECT value FROM json_each(p.config,'$.accountIds'))`);
  const nextWindows=db.prepare(eligible+` SELECT e.plan_id,e.account_id,min(max(e.starts_at,coalesce(a.next_at,0),:gate)) AS next_at
    FROM eligible e LEFT JOIN plan_browser_accounts a ON a.account_id=e.account_id
    WHERE e.plan_id IN (SELECT value FROM json_each(:ids)) AND e.ends_at>:now AND max(e.starts_at,coalesce(a.next_at,0),:gate)<e.ends_at
    GROUP BY e.plan_id,e.account_id`);
  // An unclean stop has no verified completion time. Keep the durable reservation
  // through the original read deadline and cooldown before reclaiming that account.
  db.exec("UPDATE plan_browser_receipts SET status='interrupted' WHERE status='reading'");

  function start(id,generation,at) {
    const original=recipients.all({id,generation,at,now:at,claimed:0});
    if (!original.length) return;
    const ends=new Map(original.map(row=>[row.plan_id,row.ends_at]));
    const duration=Math.min(maxReadMs,original.reduce((last,row)=>Math.max(last,row.ends_at),at)-at);
    const failures=transaction(db,()=>{
      const row=reserve.get(id,generation,at,at+duration+interval);
      for (const planId of ends.keys()) claim.run(planId,id,generation,at);
      return row.failures;
    });
    const cancelled=new AbortController(), deadline=AbortSignal.timeout(duration);
    const signal=AbortSignal.any([shutdown.signal,cancelled.signal,deadline]);
    const current=now=>recipients.all({id,generation,at,now,claimed:1}).filter(row=>now<ends.get(row.plan_id));
    const fresh=original.some(row=>row.scheduled);
    function checkScope() {
      if (!signal.aborted && !current(clock()).length) cancelled.abort();
      signal.throwIfAborted();
    }
    async function collect() {
      let stage='access',status,snapshot,projects=null,retryAfter=0;
      try {
        checkScope();
        await checkAccounts([id],{signal,...(fresh && {fresh:true})});
        checkScope();
        stage='capture';
        const raw=await captureInventory({accountId:id,timeZone,signal});
        checkScope();
        stage='access';
        await checkAccounts([id],{signal,...(fresh && {fresh:true})});
        checkScope();
        snapshot=inventorySample(raw,id,company,at,clock());
        if (!snapshot) status='invalid';
        else if (snapshot.projectCount===null && snapshot.targetTaskCount===null) {snapshot=null;status='error';}
        else status=snapshot.complete?'ok':'partial';
        if (status==='ok') {
          try {
            const verified=retainedTaskProjects(raw);
            if (verified) projects=verified;
          } catch {
            // A malformed or oversize detail packet breaks the chain below.
            // The independent aggregate receipt remains usable for display.
          }
        }
      } catch (error) {
        if (error?.status===429) retryAfter=count(error.retryAfter) && error.retryAfter>0 ? Math.min(error.retryAfter,99_999)*1000 : 60_000;
        status=retryAfter?'limited':browserFailures.get(error?.code) ?? 'error';
        if (!signal.aborted && (stage==='access' || [401,403].includes(error?.status) || error?.fatalAuth===true)) {
          let revoked=error?.code==='ACCOUNT_NOT_AUTHORIZED';
          if (confirmedRevocation) {
            try {revoked=await confirmedRevocation(error,id,signal);} catch {revoked=false;}
          }
          status=revoked && onRevoke?'forbidden':'authUnavailable';
        }
      }
      const now=clock();
      transaction(db,()=>{
        const remaining=current(now);
        if (cancelled.signal.aborted || shutdown.signal.aborted || !remaining.length) status='interrupted';
        const failed=!snapshot && !['interrupted','forbidden'].includes(status);
        const errors=failed ? Math.min(failures+1,5) : 0;
        if (retryAfter) throttle.run(now+retryAfter);
        release.run(now+interval*2**errors,errors,status==='authUnavailable'?now:-1,id,generation,at);
        if (status==='forbidden') onRevoke(id,now);
        const json=snapshot && !signal.aborted?JSON.stringify(snapshot):null;
        for (const {plan_id} of remaining) {
          // While status is still reading, r.snapshot identifies the last
          // accepted attempt. The same scope fences apply on write and read.
          const prior=projects && json ? taskFrames(db,{planId:plan_id,accountId:id,now},1)[0] : null;
          if (!finish.run(status,now,json,plan_id,id,generation,at).changes || status!=='ok') continue;
          if (!json || !projects) {
            forgetTasks.run(plan_id,id);
            continue;
          }
          const payload=JSON.stringify(withContinuity(projects,prior,snapshot));
          const slot=saveTasks.get(company,generation,at,snapshot.startedAt,snapshot.readAt,snapshot.statDate,payload,plan_id,id);
          if (slot) trimTasks.run(slot.slot_id,slot.slot_id);
        }
        // Rows removed, expired or revoked during a shared account read never receive its data.
        interrupt.run(now,id,generation,at);
      });
    }
    const promise=Promise.resolve().then(collect).finally(()=>workers.delete(id));
    workers.set(id,{promise,cancelUnused(){if (!current(clock()).length) cancelled.abort();}});
  }
  function tick() {
    // API activity or company access can end an inferred window while a browser is inside it.
    for (const worker of workers.values()) worker.cancelUnused();
    if (available && !shutdown.signal.aborted && workers.size<concurrency) {
      const at=clock();
      if ((gate.get()?.next_at ?? 0)<=at) {
        const accounts=due.all({at,now:at,busy:JSON.stringify([...workers.keys()]),slots:concurrency-workers.size});
        for (const {account_id,generation} of accounts) start(account_id,generation,at);
      }
    }
    return Promise.all([...workers.values()].map(worker=>worker.promise));
  }
  function enrich(plans,now=clock()) {
    if (!plans.length || !company) return plans;
    const ids=JSON.stringify(plans.filter(p=>!p.company || p.company===company).map(p=>p.id));
    const windows=new Map(nextWindows.all({ids,now,gate:gate.get()?.next_at ?? 0}).map(r=>[r.plan_id+'/'+r.account_id,r.next_at]));
    const inventory=new Map();
    for (const r of views.all(ids)) {
      const id=r.account_id, key=r.plan_id+'/'+id;
      const hidden=r.auth_state || r.status==='authUnavailable';
      const snapshot=!hidden && r.snapshot && inventorySample(JSON.parse(r.snapshot),id,company,r.auth_after+1,now);
      let status=r.status==='outOfScope' || !r.status ? (available?'pending':'unavailable') : r.status;
      if (r.auth_state) status=r.auth_state==='revoked'?'forbidden':'authUnavailable';
      else if (!snapshot && ['ok','partial'].includes(status)) status='pending';
      inventory.set(key,{source,edition,company,planId:r.plan_id,accountId:id,readAt:null,statDate:null,projectCount:null,targetTaskCount:null,
        projectComplete:false,targetTaskComplete:false,complete:false,unitCount:null,knownUnitCount:null,premiumMaterialCount:null,...snapshot,
        status:['invalid','limited','interrupted','receiptInvalid','loginRequired','accountBusy'].includes(status)?'error':status,
        attemptedAt:r.auth_state || r.status==='outOfScope'?null:r.attempted_at,completedAt:r.auth_state || r.status==='outOfScope'?null:r.completed_at,
        nextAt:available && status!=='reading' && !r.auth_state ? windows.get(key) ?? null : null,
        ...(notes[status] && {error:notes[status],errorCode:status})});
    }
    return plans.map(p=>!p.scheduledCapture || (p.company && p.company!==company)?p:{...p,scheduledCapture:{...p.scheduledCapture,
      accounts:p.scheduledCapture.accounts.map(row=>{
        const value=inventory.get(p.id+'/'+row.accountId);
        return value ? {...row,browserInventory:value} : row;
      })}});
  }
  return {tick,enrich,cancelUnusedRead(){for (const worker of workers.values()) worker.cancelUnused();},
    async close(){shutdown.abort();await Promise.allSettled([...workers.values()].map(worker=>worker.promise));}};
}
