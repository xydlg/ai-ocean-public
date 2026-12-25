import {createHash,randomUUID} from 'node:crypto';
import {transaction} from '../runtime/transaction.mjs';
import {activityWindows} from './activity-windows.mjs';
import {adActivityFreshnessMs} from './ad-activity.mjs';
import {evidenceLifetimeMs} from './analysis-evidence.mjs';

const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const parse=json=>{try {return JSON.parse(json);} catch {return null;}};
const projectId=id=>typeof id==='string' && /^\d{1,64}$/u.test(id);
const time=(at,from,to)=>Number.isSafeInteger(at) && at>=from && at<=to;
const browserSample=`packet IS NULL AND json_valid(summary) AND json_extract(summary,'$.metricsEdition')='standard'
  AND json_extract(summary,'$.source') IS NOT 'oceanengine-api' AND (json_extract(summary,'$.browserEditions.standard.status') IN ('ok','partial')
  OR json_extract(summary,'$.browserEditions.marketing.status') IN ('ok','partial')
  OR (json_extract(summary,'$.projectCount')>0 AND json_extract(summary,'$.error') IS NULL AND json_extract(summary,'$.collectionStatus') IS NOT 'error'))`;
const openStatus="('queued','running','uncertain')";
const planKey="json_extract(s.config,'$.planId')",accountKey="json_extract(s.config,'$.accountId')";
const notice='交接仅撤回本场 AI 权限。项目开关是最近一次观测，下播后仍可能消耗。本机休眠或服务离线时无法保证定时动作。';

// Preserve one visible reference to each nonempty queue if the display is full.
const previewPending=rows=>{
  const shown=rows.slice(0,200);
  if (rows.length>200) {
    const present=new Set(shown.map(row=>row.queue)),other=rows.find(row=>!present.has(row.queue));
    if (other) shown[shown.length-1]=other;
  }
  return shown;
};

export function initPlanCloses(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS plan_closes (
    id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES delivery_plans(id), request_key TEXT NOT NULL,
    expected_revision TEXT NOT NULL, generation INTEGER NOT NULL, at INTEGER NOT NULL,
    keep_review INTEGER NOT NULL CHECK(keep_review IN (0,1)), finished_at INTEGER,
    UNIQUE(plan_id,request_key)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS plan_closes_recent ON plan_closes(plan_id,at DESC);
  CREATE UNIQUE INDEX IF NOT EXISTS one_open_plan_close ON plan_closes(plan_id) WHERE finished_at IS NULL;
  CREATE TABLE IF NOT EXISTS plan_close_members (
    close_id TEXT NOT NULL REFERENCES plan_closes(id), account_id TEXT NOT NULL, sid TEXT,
    snapshot TEXT NOT NULL CHECK(json_valid(snapshot)), PRIMARY KEY(close_id,account_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS plan_handoff_pending_archive(
    close_id TEXT NOT NULL REFERENCES plan_closes(id),account_id TEXT NOT NULL,items TEXT NOT NULL CHECK(json_valid(items)),
    PRIMARY KEY(close_id,account_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS plan_handoff_releases(
    close_id TEXT NOT NULL REFERENCES plan_closes(id),account_id TEXT NOT NULL,confirmed_at INTEGER,
    next_at INTEGER NOT NULL DEFAULT 0,issue TEXT,PRIMARY KEY(close_id,account_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS handoff_release_due ON plan_handoff_releases(next_at,close_id) WHERE confirmed_at IS NULL;
  CREATE TABLE IF NOT EXISTS plan_close_sample_edits(sid TEXT PRIMARY KEY,version INTEGER NOT NULL) STRICT;
  CREATE INDEX IF NOT EXISTS handoff_sample_cursor ON samples(sid) WHERE packet IS NULL;
  CREATE TRIGGER IF NOT EXISTS handoff_sample_change AFTER UPDATE OF data,summary,packet,sid,at ON samples
    WHEN OLD.packet IS NULL OR (NEW.packet IS NULL AND NEW.rowid<(SELECT max(rowid) FROM samples WHERE sid=NEW.sid AND packet IS NULL))
    BEGIN
      INSERT INTO plan_close_sample_edits VALUES(OLD.sid,1) ON CONFLICT(sid) DO UPDATE SET version=version+1;
      INSERT INTO plan_close_sample_edits SELECT NEW.sid,1 WHERE NEW.sid<>OLD.sid ON CONFLICT(sid) DO UPDATE SET version=version+1;
    END;
  CREATE TRIGGER IF NOT EXISTS handoff_sample_remove AFTER DELETE ON samples WHEN OLD.packet IS NULL BEGIN
    INSERT INTO plan_close_sample_edits VALUES(OLD.sid,1) ON CONFLICT(sid) DO UPDATE SET version=version+1;
  END;
  CREATE TRIGGER IF NOT EXISTS handoff_sample_backfill AFTER INSERT ON samples WHEN NEW.packet IS NULL AND
    NEW.rowid<(SELECT max(rowid) FROM samples WHERE sid=NEW.sid AND packet IS NULL) BEGIN
    INSERT INTO plan_close_sample_edits VALUES(NEW.sid,1) ON CONFLICT(sid) DO UPDATE SET version=version+1;
  END;
  CREATE TABLE IF NOT EXISTS plan_close_alert_reads (
    plan_id TEXT NOT NULL REFERENCES delivery_plans(id), alert_key TEXT NOT NULL, read_at INTEGER NOT NULL,
    PRIMARY KEY(plan_id,alert_key)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS shows_plan_account_created ON shows(json_extract(config,'$.planId'),json_extract(config,'$.accountId'),created DESC);
  CREATE INDEX IF NOT EXISTS samples_last_analysis_outcome ON samples(sid,at DESC) WHERE analysis IN ('done','failed');
  CREATE INDEX IF NOT EXISTS samples_last_switch_round ON samples(sid,json_extract(summary,'$.accountId'),json_extract(summary,'$.company'),at DESC) WHERE ${browserSample}`);
}

const projections=new WeakMap();
function switchProjection(db) {
  if (projections.has(db)) return projections.get(db);
  const cache=new Map();
  let retained=0;
  const state=db.prepare("SELECT (SELECT max(rowid) FROM samples WHERE sid=? AND packet IS NULL) AS cursor,(SELECT version FROM plan_close_sample_edits WHERE sid=?) AS version");
  const source=`SELECT at,data FROM samples WHERE sid=? AND packet IS NULL AND rowid BETWEEN ? AND ?
    AND at BETWEEN ? AND ? AND json_valid(summary) AND json_extract(summary,'$.accountId')=? AND json_extract(summary,'$.company')=?
    AND ${browserSample}`;
  const since=db.prepare(source.replace('FROM samples WHERE','FROM samples INDEXED BY handoff_sample_cursor WHERE')),
    due=db.prepare(source.replace('FROM samples WHERE','FROM samples INDEXED BY samples_last_switch_round WHERE'));
  const drop=sid=>{const old=cache.get(sid);if(old){retained-=old.standard.size+old.marketing.size;cache.delete(sid);}};
  function read(s,plan,from,end,auth) {
    const sid=s.id,key=JSON.stringify([plan.company,plan.id,s.accountId,from,auth]),v=state.get(sid,sid);
    let c=cache.get(sid);
    if (!c || c.key!==key || c.version!==v.version || end<c.end || (v.cursor??0)<c.cursor) {
      drop(sid);c={standard:new Map(),marketing:new Map(),key,version:v.version,cursor:0,end:from-1};
    } else drop(sid);
    const append=rows=>{for (const row of rows) {
      const p=parse(row.data);
      if (!p || p.accountId!==s.accountId || p.company!==plan.company || (p.planId!==undefined && p.planId!==plan.id) ||
          p.metricsEdition!=='standard' || p.source==='oceanengine-api') continue;
      for (const edition of ['standard','marketing']) {
        const g=p.browserEditions?.[edition]??(!p.browserEditions && edition==='standard'?p:null),
          at=g?.capturedAt??row.at,items=g?.projects??(edition==='standard'?p.projects:null);
        if (!g || g.error || g.ledgerStatus==='error' || g.collectionStatus==='error' ||
            ![undefined,'ok','partial','empty'].includes(g.status) || !time(at,from,row.at) ||
            (g.accountId!==undefined && g.accountId!==s.accountId) || !Array.isArray(items) || items.length!==g.projectCount) continue;
        for (const item of items) {
          if (!projectId(item?.id) || typeof item.enabled!=='boolean') continue;
          const old=c[edition].get(item.id);
          if (!old || at>old.asOf) c[edition].set(item.id,{id:item.id,enabled:item.enabled,asOf:at,sampleAt:row.at});
          else if (at===old.asOf) {
            if (old.enabled!==item.enabled) old.enabled=null;
            old.sampleAt=Math.max(old.sampleAt,row.at);
          }
        }
      }
    }};
    const upper=v.cursor??0;
    // Future-dated fixture/import rows can become eligible even without a new rowid.
    if (c.cursor && end>c.end) append(due.iterate(sid,1,c.cursor,Math.max(from,c.end+1),end,s.accountId,plan.company));
    if (upper>c.cursor) append(since.iterate(sid,c.cursor+1,upper,from,end,s.accountId,plan.company));
    c.end=end;c.cursor=upper;
    const n=c.standard.size+c.marketing.size;
    // Eviction only costs a later rebuild. It never truncates the evidence sent
    // for this member. This cache contains switch tuples only, not sample blobs.
    if (n<=50000) {
      while (cache.size>=128 || retained+n>50000) drop(cache.keys().next().value);
      cache.set(sid,c);retained+=n;
    }
    return c;
  }
  const api={read,drop};projections.set(db,api);return api;
}

// A switch sweep can prove that both lists were off at its read time. Inventory counts,
// performance rows and absence from either list cannot provide that proof.
function switchSnapshot({plan,accountId,now,slot,from,end,candidates,samples,latestAttemptAt,readbacks}) {
  const state=new Map(),units=new Map(),gaps=[];
  const permitted=slot?.auth_state==null && (slot?.generation??0)===(slot?.auth_generation??0);
  let allOffAt=null,asOf=null;
  function observe(map,id,enabled,at,source,historical=false) {
    if (!projectId(id) || typeof enabled!=='boolean') return;
    asOf=Math.max(asOf??at,at);
    const prior=map.get(id);
    if (!prior || at>prior.asOf) map.set(id,{id,enabled,asOf:at,source,...(historical && {historical:true})});
    else if (at===prior.asOf && enabled!==prior.enabled) map.set(id,{id,enabled:null,asOf:at,source});
  }
  if (permitted && slot?.ad_check && slot.check_generation===slot.auth_generation && time(slot.checked_at,from,end)) {
    const check=parse(slot.ad_check);
    if (check?.accountId===accountId && (check.company===undefined || check.company===plan.company) &&
        ['oceanengine-browser','oceanengine-api'].includes(check.source)) {
      if (time(check.readAt,from,slot.checked_at)) {
        if (check.source==='oceanengine-browser' && check.status==='disabled') asOf=allOffAt=check.readAt;
        if (check.status==='enabled' && ['standard','marketing'].includes(check.edition)) {
          observe(check.edition==='standard'?state:units,check.id,true,check.readAt,check.source);
        }
      }
      const last=check.lastEnabled;
      if (check.status==='unknown' && ['standard','marketing'].includes(last?.edition) && time(last.readAt,from,slot.checked_at)) {
        observe(last.edition==='standard'?state:units,last.id,true,last.readAt,'availability-history',true);
      }
      if (candidates && time(candidates.read_at,from,end)) {
        const rows=parse(candidates.candidates);
        if (Array.isArray(rows)) for (const item of rows) observe(state,item?.id,item?.enabled,candidates.read_at,'oceanengine-browser',
          check.status==='unknown' && candidates.read_at<slot.checked_at);
      }
    }
  }
  if (permitted) {
    for (const points of samples()) {
      for (const [edition,map] of [['standard',state],['marketing',units]]) for (const item of points[edition].values()) {
        const historical=item.sampleAt<latestAttemptAt;
        if (item.enabled===null) {
          observe(map,item.id,true,item.asOf,'oceanengine-browser',historical);
          observe(map,item.id,false,item.asOf,'oceanengine-browser',historical);
        } else observe(map,item.id,item.enabled,item.asOf,'oceanengine-browser',historical);
      }
    }
  }
  // Explicit operation readbacks may arrive after the plan ends. They always belong to
  // this account and original session and have their own observed time.
  if (permitted) for (const row of readbacks) if (time(row.at,from,now)) observe(state,row.pid,!!row.observed,row.at,'operation-readback');
  if (allOffAt!==null) for (const map of [state,units]) for (const [id,row] of map) {
    if (row.asOf<allOffAt) map.set(id,{id,enabled:false,asOf:allOffAt,source:'oceanengine-browser'});
    else if (row.asOf===allOffAt && row.enabled!==false) map.set(id,{...row,enabled:null});
  }
  const projects=[...state.values()],unitRows=[...units.values()];
  for (const item of [...projects,...unitRows]) if (now-item.asOf>evidenceLifetimeMs) item.historical=true;
  if (!permitted) gaps.push('账户取数归属待核，请人工确认当前投放状态。');
  if (asOf===null) gaps.push('未取得本户项目开关数据，广告可能仍在投放。');
  else if (allOffAt===null || now-allOffAt>=adActivityFreshnessMs || asOf!==allOffAt || [...projects,...unitRows].some(p=>p.enabled!==false)) {
    gaps.push('未取得覆盖两版全部广告的当前开关核对，清单外仍可能投放。');
  }
  if (asOf!==null && (now-asOf>evidenceLifetimeMs || projects.some(p=>now-p.asOf>evidenceLifetimeMs))) gaps.push('开关观测已过期，请核对平台现值。');
  if (projects.some(p=>p.enabled===null) || unitRows.some(p=>p.enabled===null)) gaps.push('同一时间的开关证据不一致，需人工核实。');
  if ([...projects,...unitRows].some(p=>p.enabled && p.historical)) gaps.push('最近一次有效观测曾见开启，后续采集未核清当前状态。');
  return {asOf,projects,units:unitRows,enabledProjectIds:projects.filter(p=>p.enabled).map(p=>p.id),enabledUnitIds:unitRows.filter(p=>p.enabled).map(p=>p.id),gaps};
}

export class PlanClose {
  constructor(engine) {
    this.engine=engine;this.ai=engine.planAI;const db=this.db=engine.db;
    this.windows=activityWindows(db);
    const q=sql=>db.prepare(sql);
    this.recentShow=q(`SELECT s.id FROM shows s WHERE ${planKey}=? AND ${accountKey}=? ORDER BY created DESC,rowid DESC LIMIT 1`);
    this.evidenceShows=q(`SELECT s.id,s.created FROM shows s WHERE ${planKey}=? AND ${accountKey}=? AND s.created<=?
      AND (json_extract(s.config,'$.company') IS NULL OR json_extract(s.config,'$.company')=?)
      ORDER BY s.created DESC,s.rowid DESC`);
    this.review=q('SELECT status FROM ai_reviews WHERE sid=?');
    this.projection=switchProjection(db);
    this.revocation=q('SELECT revoked_at FROM plan_capture_revocations WHERE account_id=?');
    this.latestAttempt=q('SELECT at FROM samples WHERE sid=? ORDER BY at DESC LIMIT 1');
    this.analysis=q("SELECT id,at,analysis,note FROM samples WHERE sid=? AND analysis IN ('done','failed') ORDER BY at DESC,rowid DESC LIMIT 1");
    this.bookings=q(`SELECT ${accountKey} AS accountId,s.id AS sid,r.status FROM shows s JOIN ai_reviews r ON r.sid=s.id
      WHERE ${planKey}=? AND r.status IN ('armed','pending','running') ORDER BY s.created DESC,s.id`);
    this.pendingAccounts=q(`SELECT DISTINCT ${accountKey} AS accountId FROM shows s WHERE ${planKey}=?
      AND EXISTS(SELECT 1 FROM operations o WHERE o.sid=s.id AND o.status IN ${openStatus})`);
    this.candidates=q('SELECT read_at,candidates FROM plan_ad_candidates WHERE slot_id=? AND auth_generation=?');
    this.readbacks=q(`WITH recent AS (SELECT id,pid FROM operations WHERE sid=? AND activity_at IS NOT NULL ORDER BY activity_at DESC LIMIT 100)
      SELECT o.pid,e.at,e.observed FROM recent o JOIN operation_events e ON e.sequence=(SELECT sequence FROM operation_events
        WHERE operation_id=o.id AND phase='readback' AND status='observed' AND observed IS NOT NULL AND at BETWEEN ? AND ?
        ORDER BY at DESC,sequence DESC LIMIT 1)`);
    const switches=q(`SELECT o.id AS operationKey,o.sid,o.pid AS projectId,o.status,o.source,o.at,'switch' AS queue,'projectSwitch' AS kind,${planKey} AS planId FROM shows s JOIN operations o ON o.sid=s.id
      WHERE ${planKey}=? AND ${accountKey}=? AND o.status IN ${openStatus} ORDER BY o.at DESC,o.id LIMIT ?`);
    const typed=q(`SELECT request_key AS operationKey,sid,project_id AS projectId,status,source,at,'managed' AS queue,kind,plan_id AS planId
      FROM managed_actions WHERE plan_id=? AND account_id=? AND status IN ${openStatus} ORDER BY at DESC,request_key LIMIT ?`);
    const pending=(id,account,limit)=>[...switches.all(id,account,limit),...typed.all(id,account,limit)].sort((a,b)=>b.at-a.at);
    this.pending={all:(id,account)=>pending(id,account,201),freeze:(id,account)=>pending(id,account,-1)};
    this.pendingCount=q(`SELECT (SELECT count(*) FROM shows s JOIN operations o ON o.sid=s.id WHERE ${planKey}=? AND ${accountKey}=? AND o.status IN ${openStatus})+
      (SELECT count(*) FROM managed_actions WHERE plan_id=? AND account_id=? AND status IN ${openStatus}) AS n`);
    this.archivedPending=q('SELECT items FROM plan_handoff_pending_archive WHERE close_id=? AND account_id=?');
    this.typedAccounts=q(`SELECT DISTINCT account_id AS accountId FROM managed_actions WHERE plan_id=? AND status IN ${openStatus}`);
    this.latest=q('SELECT * FROM plan_closes WHERE plan_id=? ORDER BY at DESC,rowid DESC LIMIT 1');
    this.byKey=q('SELECT * FROM plan_closes WHERE plan_id=? AND request_key=?');
    this.snapshot=q('SELECT snapshot FROM plan_close_members WHERE close_id=? ORDER BY rowid');
    this.read=q('SELECT read_at FROM plan_close_alert_reads WHERE plan_id=? AND alert_key=?');
    this.unfinished=q(`SELECT c.id FROM plan_closes c WHERE c.finished_at IS NULL AND (
      NOT EXISTS(SELECT 1 FROM plan_handoff_releases r WHERE r.close_id=c.id AND r.confirmed_at IS NULL) OR
      EXISTS(SELECT 1 FROM plan_handoff_releases r WHERE r.close_id=c.id AND r.confirmed_at IS NULL AND r.next_at<=?)) ORDER BY c.at LIMIT 16`);
    this.draining=new Map();
    this.releasing=q('SELECT 1 FROM plan_closes WHERE plan_id=? AND finished_at IS NULL');
    this.finish=q('UPDATE plan_closes SET finished_at=max(at,?) WHERE id=? AND finished_at IS NULL');
    this.summary=q(`SELECT p.id,(SELECT c.at FROM plan_closes c WHERE c.plan_id=p.id ORDER BY c.at DESC LIMIT 1) AS latestAt,
      (SELECT count(*) FROM shows s JOIN operations o ON o.sid=s.id WHERE ${planKey}=p.id AND o.status IN ${openStatus})+
      (SELECT count(*) FROM managed_actions a WHERE a.plan_id=p.id AND a.status IN ${openStatus}) AS pendingCount,
      (SELECT count(*) FROM shows s WHERE ${planKey}=p.id AND ${accountKey} IN (SELECT value FROM json_each(p.config,'$.accountIds'))
        AND s.status IN ('running','ending','closing') AND s.blocked IS NOT NULL) AS blockedCount
      FROM delivery_plans p WHERE id IN (SELECT value FROM json_each(?))`);
  }
  summaries(plans) {return new Map(this.summary.all(JSON.stringify(plans.map(p=>p.id))).map(({id,...summary})=>[id,summary]));}
  receipt(row,fullPending=false) {
    return row?{id:row.id,requestKey:row.request_key,expectedRevision:row.expected_revision,at:row.at,keepReview:!!row.keep_review,generation:row.generation,
      status:row.finished_at===null?'releasing':'handedOff',finishedAt:row.finished_at,members:this.snapshot.all(row.id).map(r=>{
        const m=JSON.parse(r.snapshot),state=this.db.prepare('SELECT confirmed_at,next_at,issue FROM plan_handoff_releases WHERE close_id=? AND account_id=?').get(row.id,m.accountId);
        if (fullPending && m.pendingTruncated) {
          const archive=this.archivedPending.get(row.id,m.accountId);
          if (archive) {m.pending=JSON.parse(archive.items);m.pendingTruncated=false;}
        }
        return {...m,releaseStatus:row.finished_at!==null || state?.confirmed_at!=null?'confirmed':'pending',releaseIssue:state?.issue??null,nextRetryAt:state?.next_at||null};
      })}:null;
  }
  members(plan,context,now) {
    const bookings=Map.groupBy(this.bookings.all(plan.id),r=>r.accountId);
    const affected=new Set([...context.shows.values()].map(s=>s.id).concat(context.reviews.map(r=>r.id)));
    const ids=new Set([...plan.accountIds,...bookings.keys(),...this.pendingAccounts.all(plan.id).map(row=>row.accountId),...this.typedAccounts.all(plan.id).map(row=>row.accountId)]);
    return [...ids].map(accountId=>{
      // Ended members can still own pending operations and previously armed reviews.
      const s=context.shows.get(accountId);
      const row=s?null:this.recentShow.get(plan.id,accountId);
      const member=s??(row?this.engine.need(row.id):null),sid=member?.id??null;
      const slot=this.windows.forPlan(plan.id,accountId),bound=plan.accountIds.includes(accountId);
      const revokedAt=this.revocation.get(accountId)?.revoked_at??-1;
      const from=Math.max(plan.captureFrom??Date.parse(plan.startsAt),(slot?.auth_after??-1)+1,revokedAt+1),end=Math.min(now,Date.parse(plan.endsAt)-1);
      const allowed=slot?.auth_state==null && (slot?.generation??0)===(slot?.auth_generation??0);
      if (sid && (!bound || !allowed)) this.projection.drop(sid);
      // A fresh session does not establish the state of projects last seen in
      // a previous session of this plan. Store-level account revocation, time
      // bounds and the observed object timestamp still apply to every session.
      const sources=bound && allowed?this.evidenceShows.all(plan.id,accountId,now,plan.company):[];
      const projection=this.projection,readbackQuery=this.readbacks;
      function* samples() {
        for (const {id,created} of sources) {
          if (created<=end) yield projection.read({id,accountId},plan,Math.max(created,from),end,[slot?.slot_id,slot?.auth_generation,revokedAt]);
        }
      }
      function* readbacks() {
        for (const {id,created} of sources) yield* readbackQuery.iterate(id,Math.max(created,from),now);
      }
      const latestAttemptAt=sources.reduce((latest,{id})=>Math.max(latest,this.latestAttempt.get(id)?.at??-1),-1);
      const analysis=sid?this.analysis.get(sid):null;
      const reviews=(bookings.get(accountId)??[]).map(({sid,status})=>({sid,status,inScope:affected.has(sid)}));
      const observed=switchSnapshot({plan,accountId,now,slot,from,end,samples,latestAttemptAt,
        candidates:slot?.auth_generation!=null?this.candidates.get(slot.slot_id,slot.auth_generation):null,readbacks:readbacks()});
      const grantedProjectIds=member?.automaticProjectIds??member?.projectIds??[];
      const locked=(context.policyV1??member?.policyV1)?.lockedProjects??[];
      const recent=this.pending.all(plan.id,accountId),pendingTruncated=recent.length>200,pending=previewPending(recent);
      const pendingCount=pendingTruncated?this.pendingCount.get(plan.id,accountId,plan.id,accountId).n:recent.length;
      if (pendingTruncated) observed.gaps.push('未决指令超过 200 条，预览最多展示 200 条并保留两队列入口。原交接收据保存全部未决键。');
      const modelIssue=analysis?.analysis==='failed'?{roundId:analysis.id,at:analysis.at,reason:analysis.note??'本轮分析失败，需核实模型权限。'}:null;
      const blocked=member?.blocked || modelIssue?.reason || null;
      if (member?.blocked) observed.gaps.push(member.blocked);
      if (modelIssue && modelIssue.reason!==member?.blocked) observed.gaps.push(modelIssue.reason);
      if (!bound) observed.gaps.push('此户已移出当前排期，仅核对此前的预约和原指令。');
      if (!grantedProjectIds.length) observed.gaps.push('本户没有已授权的智擎项目，需由人工核实。');
      return {accountId,sid,bound,reviews,modelIssue,...observed,grantedProjectIds,lockedProjectIds:locked.filter(x=>x.accountId===accountId).map(x=>x.projectId),
        outOfScopeProjectIds:[...new Set([...observed.projects.map(p=>p.id),...(member?.unlistedProjectIds??[])])].filter(id=>!grantedProjectIds.includes(id)),
        pending,pendingCount,pendingTruncated,uncovered:observed.gaps.length>0,blocked,reviewStatus:sid?this.review.get(sid)?.status??null:null,
        sessionStatus:member?.status??null,sessionRevision:member?.revision??null};
    });
  }
  view(id) {
    const plan=this.ai.need(id),context=this.ai.contexts([plan]).get(plan.id),asOf=this.engine.clock();
    const members=this.members(plan,context,asOf),latest=this.receipt(this.latest.get(plan.id)),alerts=[];
    const add=(m,kind,detail,message)=>{
      const key=createHash('sha256').update(JSON.stringify([plan.id,m.accountId,m.sid,kind,detail])).digest('base64url');
      alerts.push({key,accountId:m.accountId,message,readAt:this.read.get(plan.id,key)?.read_at??null});
    };
    for (const m of members) {
      for (const p of m.pending) add(m,'operation',p.queue==='managed'?['managed',p.operationKey,p.status]:[p.operationKey,p.status],`项目 ${p.projectId} 的原指令 ${p.operationKey} 仍须核对。`);
      for (const gap of m.gaps) {
        if (gap===m.modelIssue?.reason) add(m,'model',m.modelIssue.roundId,gap);
        else add(m,'gap',gap,gap);
      }
      const prior=latest?.members.find(old=>old.accountId===m.accountId);
      if (prior?.blocked && prior.blocked!==m.blocked) add(m,'handoff',[latest.id,prior.blocked],`交接时需人工处理：${prior.blocked}`);
    }
    return {planId:plan.id,revision:context.summary.revision,asOf,members,latest,alerts,notice};
  }
  acknowledge(id,data) {
    return transaction(this.db,()=>{
      const view=this.view(id),alert=view.alerts.find(row=>row.key===data.alertKey);
      if (!alert) fail(404,'本排期没有该条交接提醒');
      this.db.prepare('INSERT OR IGNORE INTO plan_close_alert_reads VALUES(?,?,?)').run(view.planId,alert.key,view.asOf);
      alert.readAt??=view.asOf;
      return view;
    });
  }
  async drain(ids,force=false) {
    const pending=[];
    for (const id of ids) {
      this.db.prepare(`INSERT OR IGNORE INTO plan_handoff_releases(close_id,account_id)
        SELECT close_id,account_id FROM plan_close_members WHERE close_id=?`).run(id);
      pending.push(...this.db.prepare(`SELECT close_id,account_id FROM plan_handoff_releases WHERE close_id=? AND confirmed_at IS NULL
        AND next_at<=?`).all(id,force?Number.MAX_SAFE_INTEGER:this.engine.clock()));
    }
    const queue=pending.values();
    const drain=async()=>{for (const row of queue) {
      const k=row.close_id+'/'+row.account_id;
      let job=this.draining.get(k);
      if (!job) {
        job=(async()=>{
          try {
            await this.engine.waitForRevokedSubmission(row.account_id);
            this.db.prepare('UPDATE plan_handoff_releases SET confirmed_at=?,next_at=0,issue=NULL WHERE close_id=? AND account_id=? AND confirmed_at IS NULL')
              .run(this.engine.clock(),row.close_id,row.account_id);
          } catch(e) {
            this.db.prepare('UPDATE plan_handoff_releases SET next_at=?,issue=? WHERE close_id=? AND account_id=? AND confirmed_at IS NULL')
              .run(this.engine.clock()+10000,'本户撤权或在途交付仍待核。'+String(e?.message??e).slice(0,320),row.close_id,row.account_id);
          }
        })().finally(()=>this.draining.delete(k));
        this.draining.set(k,job);
      }
      await job;
    }};
    await Promise.all(Array.from({length:Math.min(3,pending.length)},drain));
    transaction(this.db,()=>{for (const id of ids) if (!this.db.prepare('SELECT 1 FROM plan_handoff_releases WHERE close_id=? AND confirmed_at IS NULL').get(id)) this.finish.run(this.engine.clock(),id);});
  }
  async recover() {
    if (!this.recovery) this.recovery=this.drain(this.unfinished.all(this.engine.clock()).map(r=>r.id)).finally(()=>{this.recovery=null;});
    await this.recovery;
  }
  async handoff(id,data) {
    if (Object.keys(data).some(k=>!['expectedRevision','requestKey','keepReview','company'].includes(k)) ||
        typeof data.keepReview!=='boolean' || typeof data.expectedRevision!=='string' || !data.expectedRevision.length ||
        typeof data.requestKey!=='string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(data.requestKey)) {
      fail(400,'请提交交接请求编号、预览版本，并明确是否保留已有复盘预约。交接不能提交关停或新增授权。');
    }
    let affected=[];
    const row=transaction(this.db,()=>{
      const plan=this.ai.need(id),same=this.byKey.get(plan.id,data.requestKey);
      if (same) {
        if (same.expected_revision!==data.expectedRevision || !!same.keep_review!==data.keepReview) fail(409,'该交接编号已绑定其他确认内容');
        return same;
      }
      const context=this.ai.contexts([plan]).get(plan.id);
      this.ai.assertRevision(context,data);
      if (this.releasing.get(plan.id)) fail(409,'本场交接正在等待在途许可结束，请稍后刷新');
      if (this.engine.shutdownPlans?.byKey.get(plan.id,data.requestKey)) fail(409,'该编号已用于独立关停确认');
      if (this.engine.shutdownPlans?.scheduled.byKey.get(plan.id,data.requestKey)) fail(409,'该编号已用于预约关停，请按原预约键查询');
      if (this.engine.shutdownPlans?.active(plan.id)) fail(409,'本场关停正在进行，请在原批次查看或交接指定户');
      const now=this.engine.clock(),closeId=randomUUID(),members=this.members(plan,context,now);
      this.db.prepare(`INSERT INTO plan_closes(id,plan_id,request_key,expected_revision,generation,at,keep_review) VALUES(?,?,?,?,?,?,?)`)
        .run(closeId,plan.id,data.requestKey,data.expectedRevision,context.generation,now,Number(data.keepReview));
      affected=this.ai.handoffMembers(context,{keepReview:data.keepReview});
      const save=this.db.prepare('INSERT INTO plan_close_members VALUES(?,?,?,?)');
      for (const m of members) {
        const active=context.shows.has(m.accountId),wasLimited=m.blocked || m.uncovered;
        const all=this.pending.freeze(plan.id,m.accountId),pendingTruncated=all.length>200;
        if (pendingTruncated) this.db.prepare('INSERT INTO plan_handoff_pending_archive VALUES(?,?,?)').run(closeId,m.accountId,JSON.stringify(all));
        const saved={...m,authorityUntil:Math.min(now,Date.parse(plan.endsAt)),outcome:active?'本场 AI 已撤权': '无运行中的本场 AI 权限',
          reviewStatus:m.sid?this.review.get(m.sid)?.status??null:null,
          reviews:m.reviews.map(r=>({...r,status:this.review.get(r.sid)?.status??r.status})),
          ...(wasLimited && {followUp:'有未覆盖或异常项，请人工核对'}),pending:previewPending(all),pendingCount:all.length,pendingTruncated};
        save.run(closeId,m.accountId,m.sid,JSON.stringify(saved));
      }
      return this.byKey.get(plan.id,data.requestKey);
    });
    if (affected.length) this.ai.invalidate(affected);
    if (row.finished_at===null) await this.drain([row.id],true);
    return {...this.view(id),close:this.receipt(this.byKey.get(row.plan_id,data.requestKey),true)};
  }
}
