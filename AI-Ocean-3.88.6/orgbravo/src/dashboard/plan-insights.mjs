// Plan-wide advice is computed locally. Only a bounded, separately authorized
// projection can join an existing member request. No platform actions live here.
import {createHash} from 'node:crypto';
import {getPlan} from './plans.mjs';
import {budgetAvailability} from './managed-action-store.mjs';
import {readAmountEvidence} from './amount-actions.mjs';
import {directoryEvidenceAfter,storedDirectoryScope} from './directory-continuity.mjs';
import {buildPlanEvidence} from './plan-evidence.mjs';
import {sampleInScope} from './live-activity.mjs';
import {evidenceLifetimeMs} from './analysis-evidence.mjs';
import {assessProjectLimits,attributedCostTarget,attributedCostWithinTarget,projectPolicyWindows} from './managed-policy.mjs';
import {transaction} from '../runtime/transaction.mjs';

const minute=60_000, editions=['standard','marketing'];
const planSummaryVersion=2;
const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const count=n=>Number.isSafeInteger(n) && n>=0;
const id=n=>typeof n==='string' && /^\d{1,64}$/u.test(n);
const unique=x=>[...new Set(x)];
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail=(message,status)=>{throw Object.assign(new Error(message),{status});};
const limited=(rows,n)=>unique(rows).slice(0,n);
const rateFields=['进房率','商品曝光率','商品点击率','点击支付率'];
const peopleFields=['直播间曝光人数','进入直播间人数','商品曝光人数','商品点击人数','付款成交人数'];
const sum=values=>values.length && values.every(count) && count(values.reduce((a,b)=>a+b,0))?values.reduce((a,b)=>a+b,0):null;
const cost=(spend,paid)=>count(spend) && spend>0 && count(paid) && paid>0?Math.round(spend/paid):null;
function costWindowExpiresAt(to,lagSec) {
  if (!count(to) || !count(lagSec)) return null;
  const deadline=to+lagSec*1000+evidenceLifetimeMs;
  return count(deadline)?deadline:null;
}
const queryCache=new WeakMap();
function sql(db,query) {
  let map=queryCache.get(db);
  if (!map) queryCache.set(db,map=new Map());
  if (!map.has(query)) map.set(query,db.prepare(query));
  return map.get(query);
}

export function initPlanInsights(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS plan_frames (
    id TEXT PRIMARY KEY,plan_id TEXT NOT NULL REFERENCES delivery_plans(id),generation INTEGER NOT NULL,minute INTEGER NOT NULL,
    digest TEXT NOT NULL,at INTEGER NOT NULL,scope_hash TEXT NOT NULL,refs TEXT NOT NULL CHECK(json_valid(refs)),
    gaps TEXT NOT NULL CHECK(json_valid(gaps)),summary TEXT NOT NULL CHECK(json_valid(summary)),
    UNIQUE(plan_id,generation,minute,digest)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS plan_frames_recent ON plan_frames(plan_id,at DESC);
  CREATE INDEX IF NOT EXISTS plan_frames_scope ON plan_frames(scope_hash);
  CREATE TABLE IF NOT EXISTS plan_sharing_epochs (
    plan_id TEXT PRIMARY KEY REFERENCES delivery_plans(id),epoch INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS plan_frame_uses (
    round_id TEXT PRIMARY KEY REFERENCES samples(id),sid TEXT NOT NULL REFERENCES shows(id),frame_id TEXT NOT NULL REFERENCES plan_frames(id),
    invalidated_at INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS plan_model_objects (
    round_id TEXT PRIMARY KEY REFERENCES samples(id),sid TEXT NOT NULL REFERENCES shows(id),rev INTEGER NOT NULL,
    projection TEXT NOT NULL CHECK(json_valid(projection) AND length(CAST(projection AS BLOB))<=20000)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS conversation_model_inputs (
    sid TEXT NOT NULL,turn_id TEXT NOT NULL,business_version INTEGER NOT NULL,used_history INTEGER NOT NULL CHECK(used_history IN (0,1)),
    PRIMARY KEY(sid,turn_id),FOREIGN KEY(sid,turn_id) REFERENCES conversation(sid,id)
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS frozen_plan_model_objects BEFORE UPDATE ON plan_model_objects
    BEGIN SELECT RAISE(ABORT,'本轮模型对象已冻结'); END;
  CREATE INDEX IF NOT EXISTS plan_frame_sessions ON plan_frame_uses(sid,round_id);
  CREATE TRIGGER IF NOT EXISTS frozen_plan_frame_use BEFORE UPDATE ON plan_frame_uses
    WHEN NEW.frame_id<>OLD.frame_id OR NEW.round_id<>OLD.round_id OR NEW.sid<>OLD.sid OR
      (OLD.invalidated_at IS NOT NULL AND NEW.invalidated_at IS NOT OLD.invalidated_at)
    BEGIN SELECT RAISE(ABORT,'共享轮引用及撤回记录不可改写'); END;
  CREATE TRIGGER IF NOT EXISTS frozen_plan_frame BEFORE UPDATE ON plan_frames
    BEGIN SELECT RAISE(ABORT,'整场摘要已冻结'); END`);
}

function policyFor(db,plan,at) {
  const v=sql(db,`SELECT generation,confirmed_at,policy FROM plan_policy_versions
    WHERE plan_id=? AND confirmed_at<=? ORDER BY generation DESC LIMIT 1`).get(plan.id,at);
  return v?{...v,policy:JSON.parse(v.policy)}:null;
}

const objectBound=400,materialBound=200;
function scopedObject(x,scope,ed) {
  return x && (x.accountId==null || x.accountId===scope.accountId) && (x.advertiserId==null || x.advertiserId===scope.accountId) &&
    (x.company==null || x.company===scope.company) && (x.planId==null || x.planId===scope.planId) && (x.edition==null || x.edition===ed) &&
    (x.source==null || x.source==='oceanengine-browser');
}
function projectSnapshot(rows,scope,ed,group) {
  if (!Array.isArray(rows) || !rows.length || rows.length>objectBound || group.projectCount!==rows.length) return null;
  const result=new Map();
  for (const p of rows) {
    if (!scopedObject(p,scope,ed) || p.entityType!=null && p.entityType!==(ed==='standard'?'project':'unit') ||
        !id(p.id) || result.has(p.id) || !count(p.spendFen) || !count(p.paid)) return null;
    const materials=new Map();
    if (Array.isArray(p.materials) && p.materials.length<=materialBound) for (const m of p.materials) {
      if (!id(m?.id)) continue; // E.g. fixed live image.
      if (!scopedObject(m,scope,ed) || m.projectId!=null && m.projectId!==(ed==='standard'?p.id:p.projectId) ||
          m.unitId!=null && (ed!=='marketing' || m.unitId!==p.id) || materials.has(m.id) ||
          !count(m.spendFen) || !count(m.paid)) {materials.clear();break;}
      materials.set(m.id,{spendFen:m.spendFen,paid:m.paid});
    }
    const funnel=Object.fromEntries([...rateFields,...peopleFields].filter(k=>rateFields.includes(k)
      ? Number.isFinite(p.funnel?.[k]) && p.funnel[k]>=0 && p.funnel[k]<=1 : count(p.funnel?.[k])).map(k=>[k,p.funnel[k]]));
    result.set(p.id,{id:p.id,parent:ed==='marketing'?p.projectId??null:null,enabled:p.enabled,
      spendFen:p.spendFen,paid:p.paid,budget:p.budget??null,materials,funnel});
  }
  return result;
}
function compatible(newer,older) {
  if (newer.at<=older.at || newer.at-older.at>evidenceLifetimeMs || newer.projects.size!==older.projects.size) return false;
  for (const [id,n] of newer.projects) {
    const o=older.projects.get(id);
    if (!o || o.parent!==n.parent || o.enabled!==n.enabled || n.spendFen<o.spendFen || n.paid<o.paid) return false;
  }
  return true;
}
const stampOf=p=>digest([...p.projects].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,{...v,
  materials:[...v.materials].sort(([a],[b])=>a.localeCompare(b))}]));
function localMember(db,plan,accountId,at) {
  return sql(db,`SELECT m.id,m.created,m.mode,m.status,m.revision,m.blocked,m.config->>'$.company' AS company,
      max(coalesce(j.auth_after,-1),coalesce(r.revoked_at,-1),coalesce(dg.changed_at,-1)) AS cutoff,j.auth_state,
      dg.missing AS directoryMissing,
      j.status AS jobStatus,j.auth_generation,coalesce(r.generation,0) AS directoryGeneration
    FROM shows m LEFT JOIN plan_capture_jobs j ON j.plan_id=m.config->>'$.planId' AND j.account_id=m.config->>'$.accountId'
    LEFT JOIN plan_capture_revocations r ON r.account_id=m.config->>'$.accountId'
    LEFT JOIN plan_account_slots ds ON ds.plan_id=m.config->>'$.planId' AND ds.account_id=m.config->>'$.accountId'
    LEFT JOIN plan_directory_gaps dg ON dg.slot_id=ds.slot_id
    WHERE json_extract(m.config,'$.planId')=? AND json_extract(m.config,'$.accountId')=?
    AND m.config->>'$.planAiMember'=1 AND m.created<=?
    ORDER BY (m.status='running') DESC,m.created DESC,m.rowid DESC LIMIT 1`).get(plan.id,accountId,at);
}

// Read only a bounded slice near the maturity cutoff. Repeated ten-second
// reads of one platform minute never become two endpoints. A bad point breaks
// the chain and an oversized row becomes a gap, never a silent truncation.
function browserSeries(db,plan,account,at,policy,resources,{latestOnly=false}={}) {
  const series={standard:[],marketing:[]};
  const member=localMember(db,plan,account.accountId,at);
  if (!member || member.company!=null && member.company!==plan.company || member.blocked || member.auth_state ||
      member.jobStatus==='forbidden' || member.auth_generation!==member.directoryGeneration || member.directoryMissing) return series;
  const since=Math.max(member.created,plan.captureFrom??Date.parse(plan.startsAt),member.cutoff+1);
  const need=Math.max(policy?.consecutiveWindows??1,(policy?.minSamples??2)-1);
  const cutoff=latestOnly?at:at-(policy?.review?.lagSec??0)*1000;
  const start=Math.max(since,cutoff-(latestOnly?1:Math.max(3,need+1))*evidenceLifetimeMs);
  const end=Math.min(at,cutoff+evidenceLifetimeMs,Date.parse(plan.endsAt)-1);
  if (start>end || !Number.isSafeInteger(cutoff) || day.format(cutoff)!==day.format(at)) return series;
  const scope={planId:plan.id,accountId:account.accountId,sessionId:member.id,company:plan.company};
  const previous=new Map(),stopped=new Set();
  const rows=sql(db,`SELECT id,at,rev,packet IS NULL AS settled,length(CAST(data AS BLOB)) AS bytes,
    CASE WHEN length(CAST(data AS BLOB))<=524288 THEN data END AS body FROM samples
    WHERE sid=? AND at BETWEEN ? AND ? ORDER BY at DESC,rowid DESC LIMIT ?`);
  for (const row of rows.iterate(member.id,start,end,latestOnly?1:256)) {
    if (stopped.size===2 || !row.settled || row.rev!==member.revision || !row.body || row.bytes>resources.bytes) break;
    resources.bytes-=row.bytes;
    const q=JSON.parse(row.body);
    if (q.error || q.accountId!==scope.accountId || q.company!==scope.company || !sampleInScope(q,scope) ||
        (q.source!=null && q.source!=='oceanengine-browser') || q.metricsEdition!=='standard' ||
        !['ok','empty','baseline','unchanged'].includes(q.collectionStatus) || q.statDate!==day.format(at) ||
        q.completedAt!=null && (!count(q.completedAt) || q.completedAt>at) ||
        q.visibleAt!=null && (!count(q.visibleAt) || q.visibleAt<row.at || q.visibleAt>at)) break;
    for (const ed of editions) {
      if (stopped.has(ed)) continue;
      const g=q.browserEditions?.[ed],stamp=g?.platformAt;
      if (g?.status!=='ok' || g.error || !scopedObject(g,scope,ed) || ['incomplete','mismatch'].includes(g.listReconciliation) ||
          !count(stamp) || !count(g.capturedAt) || stamp>g.capturedAt || g.capturedAt>row.at ||
          row.at-stamp>evidenceLifetimeMs || stamp<since || g.statDate!==q.statDate || day.format(stamp)!==q.statDate) {stopped.add(ed);continue;}
      if (stamp>cutoff) continue;
      const list=series[ed],last=list.at(-1);
      if (!last && cutoff-stamp>=evidenceLifetimeMs) {stopped.add(ed);continue;}
      const projects=projectSnapshot(g.projects??(ed==='standard'?q.projects:null),scope,ed,g);
      if (!projects) {stopped.add(ed);continue;}
      const point={at:stamp,ref:'round:'+row.id,projects,certified:q.source==='oceanengine-browser' || q.recentReady===true};
      if (last?.at===stamp) {
        if (stampOf(point)!==previous.get(ed)) {list.pop();stopped.add(ed);}
        else last.certified ||= point.certified;
      } else if (last && !compatible(last,point)) stopped.add(ed);
      else {list.push(point);previous.set(ed,stampOf(point));}
    }
  }
  return series;
}
function pairWindow(older,newer,ed) {
  if (!older || !newer) return null;
  const rows=[...newer.projects.values()];
  const spendFen=sum(rows.map(v=>v.spendFen-older.projects.get(v.id).spendFen));
  const paid=sum(rows.map(v=>v.paid-older.projects.get(v.id).paid));
  if (!count(spendFen) || !count(paid)) return null;
  return {from:older.at,to:newer.at,source:'oceanengine-browser',edition:ed,scope:ed==='standard'?'selected-projects':'selected-units',
    spendFen,paid,costFen:cost(spendFen,paid),refs:[older.ref,newer.ref]};
}
function commonTimes(chains) {
  if (!chains.length) return [];
  const sets=chains.slice(1).map(l=>new Set(l.map(v=>v.at)));
  return chains[0].map(v=>v.at).filter(k=>sets.every(s=>s.has(k)));
}
function worse(old,now) {
  if (!old || !now || ![old.paid,now.paid,old.spendFen,now.spendFen].every(count) || !old.paid || !old.spendFen || !now.spendFen)
    return false;
  return now.paid===0 || BigInt(now.spendFen)*BigInt(old.paid)>BigInt(old.spendFen)*BigInt(now.paid);
}
function matChange(a,b,c,materialId) {
  const points=[a,b,c].map(p=>p.materials.get(materialId));
  if (points.some(v=>!v)) return null;
  const delta=(a,b)=>({spendFen:b.spendFen-a.spendFen,paid:b.paid-a.paid});
  const one=delta(points[0],points[1]),two=delta(points[1],points[2]);
  if (![one.spendFen,one.paid,two.spendFen,two.paid].every(count) || !one.paid || !one.spendFen || !two.spendFen) return null;
  return worse(one,two);
}
function diagnostic(chains,aligned,ed,accounts,common,mature) {
  const notes=[],used=[],worseCosts=[],declines=new Map(rateFields.map(k=>[k,[]]));
  for (const [idx,list] of chains.entries()) {
    const ordered=common?aligned.slice(0,3).map(at=>list.find(x=>x.at===at)):list.slice(0,3);
    const [c,b,a]=ordered;
    if (!b || !c) continue;
    for (const key of rateFields) {
      // All selected projects with known platform-reported rates must agree.
      // Comparing cumulative rates at the same dates/times is descriptive; a
      // difference between deduplicated counts is not an interval audience.
      if ([...c.projects].every(([id,n])=>Number.isFinite(n.funnel[key]) && Number.isFinite(b.projects.get(id).funnel[key]) &&
          n.funnel[key]<b.projects.get(id).funnel[key])) {
        declines.get(key).push(idx);used.push(b.ref,c.ref);
      }
    }
    if (!a || b.at-a.at!==c.at-b.at) continue;
    const refs=[a.ref,b.ref,c.ref];
    if (worse(pairWindow(a,b,ed),pairWindow(b,c,ed))) {worseCosts.push(idx);used.push(...refs);}
    for (const [id,n] of c.projects) {
      const p=b.projects.get(id),q=a.projects.get(id),changes=[];
      if (q.materials.size!==p.materials.size || p.materials.size!==n.materials.size) continue;
      for (const mid of n.materials.keys()) changes.push([mid,matChange(q,p,n,mid)]);
      const falling=changes.filter(x=>x[1]===true);
      if (falling.length===1 && changes.every(x=>x[1]!==null) && changes.some(x=>x[1]===false) && notes.length<12) notes.push({kind:'material',accountId:accounts[idx].accountId,
        edition:ed,projectId:ed==='standard'?id:n.parent,...(ed==='marketing' && {unitId:id}),materialId:falling[0][0],
        reason:'同父广告的已观测素材中，仅这条素材的观测归因成本走高或有消耗无新增归因付费。请核对素材与回传。'+(mature?'':'回传延迟未知，暂不能判定成熟效果。'),refs});
    }
  }
  const fields=[...declines].filter(([,rows])=>rows.length>=2).map(([k])=>k);
  if (common && (worseCosts.length>=2 || fields.length)) notes.unshift({kind:'common',edition:ed,
    reason:(worseCosts.length>=2?'至少两户同窗观测归因成本走高。':'')+(fields.length?'多户同一统计日的平台累计'+fields.join('、')+'同步下降。':'')+
      '共同因素待查，请核对直播节奏、流量结构和回传延迟，尚不能归因。',refs:limited(used,30),rates:fields});
  return notes;
}

function accountSpendWindow(db,plan,account,at) {
  const points=[];
  for (const ed of editions) {
    const v=account.versions[ed];
    if (!v.complete || !v.fresh || !v.comparable || v.source!=='oceanengine-api') return null;
    const r=sql(db,`SELECT rate_from,rate_base_fen,latest_at,latest_fen FROM plan_capture_day_metrics
      WHERE plan_id=? AND account_id=? AND edition=? AND stat_date=?`).get(plan.id,account.accountId,ed,day.format(at));
    if (!r || !count(r.rate_from) || !count(r.rate_base_fen) || !count(r.latest_fen) || r.latest_at!==v.asOf ||
        r.rate_from<v.from || r.rate_from>=r.latest_at || r.latest_at-r.rate_from>evidenceLifetimeMs || r.latest_fen<r.rate_base_fen) return null;
    points.push({from:r.rate_from,to:r.latest_at,spendFen:r.latest_fen-r.rate_base_fen});
  }
  if (points[0].from!==points[1].from || points[0].to!==points[1].to) return null;
  const amount=sum(points.map(p=>p.spendFen));
  return amount===null?null:{from:points[0].from,to:points[0].to,source:'oceanengine-api',spendFen:amount};
}
function moneyScope(db,plan,at,policyVersion,series,accounts,qualifiedWindow,resources) {
  const p=policyVersion?.policy,base=budgetAvailability(db,plan.id,p),result={...base,availableFen:null,bottleneck:false};
  if (!count(base.authorizedFen) || !count(base.reservedDeltaFen) || base.reservedDeltaFen>0 || at>=Date.parse(plan.endsAt)) return result;
  if (p.allowFrom==='scheduledStart' && at<Date.parse(plan.startsAt)) return {...result,availableFen:0};
  // "available" is the sum of this round's grant-specific possible increments,
  // after counts/cooldowns/cumulative limits. Other accounts' unallocated
  // caps cannot be borrowed. Physical preflight still has to prove the form.
  const amounts=[],grants=p.extraGrants?.filter(g=>g.kind==='budget' && g.edition==='standard' && g.direction==='increase' && g.expiresAt>at)??[];
  const seen=new Set(),latest=new Map();
  for (const g of grants) {
    const key=g.accountId+'/'+g.projectId,index=accounts.findIndex(a=>a.accountId===g.accountId);
    if (seen.has(key) || index<0 || !accounts[index].complete || !accounts[index].fresh) return result;
    seen.add(key);
    if (p.lockedProjects?.some(l=>l.accountId===g.accountId && l.projectId===g.projectId)) {amounts.push(0);continue;}
    // Attribution lag applies to cost. Budget and the switch state need a current read.
    if (!latest.has(index)) latest.set(index,p.review?.lagSec?
      browserSeries(db,plan,accounts[index],at,p,resources,{latestOnly:true}).standard[0]:series[index].standard[0]);
    const point=latest.get(index),project=point?.projects.get(g.projectId);
    if (!project || at-point.at>=evidenceLifetimeMs || point.at<policyVersion.confirmed_at) return result;
    const m=localMember(db,plan,g.accountId,at);
    const active=m && sql(db,"SELECT config->>'$.policyGeneration' AS generation,config->>'$.aiOff' AS off FROM shows WHERE id=?").get(m.id);
    if (m?.status!=='running' || m.mode!=='auto' || active?.off || active?.generation!==policyVersion.generation) return result;
    let value;
    try {value=readAmountEvidence(g,{accountId:g.accountId,projects:[project]}).expectedFen;}
    catch {return result;}
    const usage=sql(db,`SELECT delta_fen,coalesce(dispatched_at,at) AS used_at,status FROM managed_actions
      WHERE plan_id=? AND account_id=? AND project_id=? AND kind='budget' AND child_id=''
      AND (status IN ('verified','queued','running','uncertain') OR dispatched_at IS NOT NULL) ORDER BY used_at DESC LIMIT 1001`).all(plan.id,g.accountId,g.projectId);
    if (usage.some(a=>!count(a.delta_fen) || ['queued','running','uncertain'].includes(a.status)) || usage.length>1000) return result;
    if (usage.length>=g.maxCount || usage.length && at-usage[0].used_at<g.cooldownSec*1000) {amounts.push(0);continue;}
    const used=usage.length?sum(usage.map(r=>r.delta_fen)):0;
    if (!count(used) || ![g.maxFen,g.minFen,g.maxDeltaFen,g.maxTotalDeltaFen].every(count)) return result;
    const room=value<g.minFen?0:Math.max(0,Math.min(g.maxFen-value,g.maxDeltaFen,g.maxTotalDeltaFen-used));
    amounts.push(room);
    if (qualifiedWindow && room>0 && value>0 && project.enabled===true && project.spendFen>=value) {
      const points=series[index].standard.filter(v=>v.at>=policyVersion.confirmed_at)
        .map(({at,ref,projects,certified})=>({platformAt:at,roundId:ref.slice(6),projects,certified}));
      const windows=projectPolicyWindows(points,g.projectId,true);
      const limits=assessProjectLimits(p,{windows},at);
      if (limits.code==='ok' && windows[0]?.from===qualifiedWindow.from && windows[0]?.to===qualifiedWindow.to) result.bottleneck=true;
    }
  }
  result.availableFen=grants.length?sum(amounts):0;
  return result;
}

export function buildPlanInsights(db,input,at=Date.now()) {return projectInsights(db,input,at,false);}
function projectInsights(db,input,at,sharing) {
  if (!count(at) || !Number.isFinite(new Date(at).getTime())) fail('整场分析时间无效',400);
  const plan=getPlan(db,input?.id);
  if (!plan || !plan.company || input.company!==plan.company) fail('本主体没有该排期',404);
  // Reload the plan. An enriched UI object can contain an unrelated or legacy
  // monitor. Cross-account facts use only the bound scheduler and plan members.
  const evidence=buildPlanEvidence(db,sharing?{...plan,accounts:[]}:plan,at);
  const pv=policyFor(db,plan,at),p=pv?.policy??{},end=Date.parse(plan.endsAt),remainingSec=Math.max(0,Math.ceil((end-at)/1000));
  const resources={bytes:24*1024*1024};
  const rows=evidence.accounts;
  const lagConfirmed=count(p.review?.lagSec);
  const all=rows.map(a=>browserSeries(db,plan,a,at,p,resources));
  const cutoff=at-(p.review?.lagSec??0)*1000;
  const windowsFor=ed=>{
    const times=commonTimes(all.map(l=>l[ed]));
    return times.length>=2 && cutoff-times[0]<evidenceLifetimeMs && times[0]-times[1]<=evidenceLifetimeMs?times:[];
  };
  const primary=windowsFor('standard'),secondary=windowsFor('marketing');
  const ed=primary.length>=2?'standard':secondary.length>=2?'marketing':all.some(x=>x.standard.length>=2)?'standard':'marketing';
  const aligned=ed==='standard'?primary:secondary,chains=all.map(s=>s[ed]);
  const common=evidence.complete && evidence.fresh && rows.length===plan.accountIds.length && aligned.length>=2;
  const commonWindow=common?{from:aligned[1],to:aligned[0],source:'oceanengine-browser',edition:ed,
    scope:ed==='standard'?'selected-projects':'selected-units'}:null;
  const mature=lagConfirmed && commonWindow!==null;
  const lo=chains.map(c=>c.at(-1)?.at),hi=chains.map(c=>c[0]?.at);
  const overlapWindow=lo.length && lo.every(count) && hi.every(count) && Math.max(...lo)<Math.min(...hi)?
    {from:Math.max(...lo),to:Math.min(...hi)}:null;
  const accounts=rows.map((a,i)=>{
    const localEdition=common?ed:all[i][ed].length>=2?ed:editions.find(k=>all[i][k].length>=2)??ed;
    const list=all[i][localEdition],pair=common?aligned.slice(0,2).map(at=>list.find(q=>q.at===at)):list.slice(0,2);
    const window=pairWindow(pair[1],pair[0],localEdition),gaps=[...a.gaps];
    if (!window) gaps.push('缺少同版、同对象且平台时间推进的两个有效实测点');
    if (!lagConfirmed) gaps.push('归因回传延迟未知，每单成本仅作已观察读数');
    const funnel=window && !sharing?{basis:'sameDayCumulative',intervalPeople:null,edition:localEdition,refs:window.refs,
      from:window.from,to:window.to,projects:[...pair[0].projects].slice(0,12).map(([id,v])=>({id,
        current:v.funnel,previous:pair[1].projects.get(id)?.funnel??{}})),observedProjects:pair[0].projects.size}:null;
    return {accountId:a.accountId,...(!sharing && {versions:a.versions,funnel}),todaySpendFen:a.todaySpendFen,observedSpendFen:a.observedSpendFen,managedSpendFen:a.managedSpendFen,
      from:a.from,asOf:a.asOf,complete:a.complete,fresh:a.fresh,contributionBps:null,window,
      accountSpendWindow:accountSpendWindow(db,plan,a,at),gaps:limited(gaps,12)};
  });
  const total=common?sum(accounts.map(a=>a.window?.spendFen)):null,paid=common?sum(accounts.map(a=>a.window?.paid)):null;
  if (count(total) && total>0) for (const a of accounts) a.contributionBps=Number((BigInt(a.window.spendFen)*10000n+BigInt(total)/2n)/BigInt(total));
  const details=common?diagnostic(chains,aligned,ed,accounts,true,lagConfirmed):
    accounts.flatMap((a,i)=>{const e=a.window?.edition;return e?diagnostic([all[i][e]],[],e,[a],false,lagConfirmed):[];}).slice(0,12);
  const target=attributedCostTarget(p);
  const attributedCostMeetsTarget=commonWindow?.edition==='standard' && mature && commonWindow.from>=pv?.confirmed_at?
    attributedCostWithinTarget({spendFen:total,paid},target):null;
  const budget=moneyScope(db,plan,at,pv,all,accounts,attributedCostMeetsTarget===true?commonWindow:null,resources);
  const alert=count(p.spendAlertFen)?p.spendAlertFen:null,observed=evidence.observedSpendFen;
  const remaining=evidence.complete && count(observed) && alert!==null?Math.max(0,alert-observed):null;
  const rates=accounts.map(a=>a.accountSpendWindow);
  const wholeRateWindow=rates.length && rates.every(r=>r && r.from===rates[0].from && r.to===rates[0].to)?
    {from:rates[0].from,to:rates[0].to,spendFen:sum(rates.map(r=>r.spendFen))}:null;
  const msToAlert=remaining!==null && evidence.fresh && wholeRateWindow?.spendFen>0?
    Math.ceil(remaining/wholeRateWindow.spendFen*(wholeRateWindow.to-wholeRateWindow.from)):null;
  const predicted=msToAlert===null?null:wholeRateWindow.to+msToAlert;
  const risk={spendAlertFen:alert,remainingAlertFen:remaining,projectedExhaustionAt:count(predicted)?predicted:null,rateWindow:wholeRateWindow};
  const gaps=[...evidence.gaps];
  if (!common) gaps.push('各户当前没有覆盖完整且两端均有实测的共同窗口，仅展示分户读数');
  if (!lagConfirmed) gaps.push('归因付费回传延迟待确认');
  if (budget.availableFen===null) gaps.push('可用日预算配置额度缺少已授权分配、最新原值或未决预占核对');
  const reasons=[];
  let disposition='maintain';
  const ended=at>=end,hit=alert!==null && count(observed) && observed>=alert;
  if (hit) {disposition='limit';reasons.push('已观测消耗触及本场警戒线，限制新增放量，仍在投放的对象请按户核对。');}
  else if (!common || ended) {disposition='investigate';reasons.push(ended?'排期已结束，本场不新增投放。':'分户覆盖或共同比较窗口不足，待补证。');}
  else if (attributedCostMeetsTarget===false) {disposition='limit';reasons.push('成熟的智擎共同窗口归因付费成本高于本场目标，限制新增放量。');}
  else if (['netPayment','controlFirstOrderCost'].includes(p.objective)) {
    disposition='investigate';reasons.push('该经营目标目前缺少同口径的商户实测，既有放量约束仍有效。');
  } else if (target===null) {
    disposition='investigate';reasons.push('尚未确认本场平台归因付费成本目标，可继续观察和分析。');
  } else if (attributedCostMeetsTarget===null) {
    disposition='investigate';reasons.push('尚无可比成本，等待策略确认后的成熟智擎窗口同时具备消耗和归因付费增量。');
  } else if (details.some(d=>d.kind==='common')) {disposition='investigate';reasons.push('多户共同变化的原因尚待核对。');}
  else if (budget.availableFen>0 && budget.bottleneck &&
           (alert===null || predicted!==null && predicted>=end)) {
    disposition='expand';reasons.push('智擎共同窗口归因成本达标，达到日预算的项目本身也达标且有已分配的调高余量，可逐项核对预算提案。');
  } else reasons.push('维持当前投放，等待足以改变判断的同窗成本、预算或漏斗证据。');
  if (predicted!==null && predicted<end && !hit) reasons.push('按标注的整户可比窗口速率，预计在排期结束前触及警戒线，请关注下一轮实测。');
  const refs=unique([...rows.flatMap(a=>Object.values(a.versions).flatMap(v=>v.refs)),
    ...accounts.flatMap(a=>a.window?.refs??[]),...details.flatMap(d=>d.refs)]);
  const costDeadline=costWindowExpiresAt(commonWindow?.to,p.review?.lagSec??0);
  const expiresAt=costDeadline===null?evidence.expiresAt:Math.min(evidence.expiresAt,costDeadline);
  return {planId:plan.id,asOf:at,expiresAt,remainingSec,complete:Boolean(common && count(total) && count(paid)),commonWindow,overlapWindow,
    disposition,reasons,gaps:limited(gaps,32),accounts,risk,budget,diagnostics:details,refs,
    coverage:{totalAccounts:rows.length,coveredAccounts:evidence.coveredAccounts},attributedSpendFen:total,platformAttributedPaid:paid,
    attributedCostFen:cost(total,paid),attributedCostMeetsTarget,lagConfirmed,mature,merchantOrders:null};
}

// Hold a capability in memory across the directory check; callers cannot
// acquire it by inserting similarly named fields in API evidence or a model
// response. Persist only the immutable projection and its per-round use.
const proofs=new WeakMap(),frames=new WeakMap();
function sharingScope(db,s,now) {
  if (s?.planAiMember!==true || s.policyV1?.sharePlanSummary!==true || s.aiOff===true || !['auto','suggest'].includes(s.mode)) return null;
  const plan=getPlan(db,s.planId);
  if (!plan?.company || !plan.accountIds.includes(s.accountId) || plan.accountIds.length<2 ||
      (s.company!=null && s.company!==plan.company) || now>=Date.parse(plan.endsAt)) return null;
  const {blocked,restoredAt}=storedDirectoryScope(db,plan.id);
  if (blocked) return null;
  const ai=sql(db,'SELECT generation FROM live_plan_ai WHERE plan_id=?').get(plan.id);
  const policy=policyFor(db,plan,now);
  if (policy?.confirmed_at>now || !ai || policy?.policy?.sharePlanSummary!==true || policy.generation!==s.policyGeneration || policy.confirmed_at!==s.policyConfirmedAt) return null;
  const ms=sql(db,`SELECT m.id,m.config,m.revision,m.mode,m.blocked,j.auth_generation,j.auth_after,j.auth_state,j.status AS jobStatus,
      coalesce(r.generation,0) AS revokedGeneration,coalesce(r.revoked_at,-1) AS revokedAt,fs.invalid_at AS fusionInvalid
    FROM shows m LEFT JOIN plan_capture_jobs j ON j.plan_id=m.config->>'$.planId' AND j.account_id=m.config->>'$.accountId'
    LEFT JOIN plan_capture_revocations r ON r.account_id=m.config->>'$.accountId'
    LEFT JOIN managed_fusion_sources fs ON fs.sid=m.id AND fs.rev=m.revision
    WHERE json_extract(m.config,'$.planId')=? AND m.status='running' AND m.config->>'$.planAiMember'=1 ORDER BY m.id`).all(plan.id);
  const accounts=new Set(),versions=[];
  for (const m of ms) {
    const c=JSON.parse(m.config);
    if (m.auth_generation!==m.revokedGeneration || m.auth_state || m.jobStatus==='forbidden' || m.blocked ||
        c.company!=null && c.company!==plan.company || !['auto','suggest'].includes(m.mode) || c.aiOff===true ||
        c.policyGeneration!==policy.generation || c.policyConfirmedAt!==policy.confirmed_at || c.policyV1?.sharePlanSummary!==true ||
        !plan.accountIds.includes(c.accountId) || accounts.has(c.accountId) || (c.accountId===s.accountId &&
        (m.id!==s.id || m.revision!==s.revision || m.blocked || m.mode!==s.mode))) return null;
    accounts.add(c.accountId);
    versions.push([c.accountId,m.id,m.revision,m.mode,m.auth_generation,m.revokedAt,m.auth_after,m.fusionInvalid]);
  }
  if (accounts.size!==plan.accountIds.length) return null;
  const epoch=sql(db,'SELECT epoch FROM plan_sharing_epochs WHERE plan_id=?').get(plan.id)?.epoch??0;
  return {plan,accounts:[...plan.accountIds],generation:ai.generation,epoch,restoredAt,
    hash:digest([plan.company,plan.id,plan.revision,plan.accountIds,ai.generation,policy.generation,policy.confirmed_at,versions,epoch])};
}

async function directoryAccess(scope,client,signal) {
  try {
    signal?.throwIfAborted();
    if (client?.company!=null && client.company!==scope.plan.company) return false;
    if (typeof client?.checkSharedAccounts==='function') {
      const permitted=await client.checkSharedAccounts([...scope.accounts],{signal});
      return permitted===true && !signal?.aborted;
    }
    if (typeof client?.accountAccess==='function') {
      // Injected or legacy clients may expose only an individual classified lookup.
      for (const account of scope.accounts) {
        if (await client.accountAccess(account,{signal})!=='authorized') return false;
        signal?.throwIfAborted();
      }
      return true;
    }
    if (typeof client?.listReportAccounts==='function') {
      const {advertisers}=await client.listReportAccounts({signal});signal?.throwIfAborted();
      return Array.isArray(advertisers) && scope.accounts.every(id=>{
        const matches=advertisers.filter(a=>a.advertiserId===id);
        // A flat unclassified token directory cannot establish company ownership.
        return matches.length===1 && matches[0].company===scope.plan.company;
      });
    }
  } catch {/* Failing to establish current ownership also invalidates a shared result. */}
  return false;
}

function invalidateScope(db,hash,at) {
  sql(db,`UPDATE plan_frame_uses SET invalidated_at=? WHERE invalidated_at IS NULL AND frame_id IN
    (SELECT id FROM plan_frames WHERE scope_hash=?)`).run(at,hash);
}
function revokeDirectoryScope(db,scope,at) {
  // A proof may still be in flight with no saved frame_use. Advance a durable
  // generation as well so that restoring ownership cannot validate that proof.
  transaction(db,()=>{
    sql(db,`INSERT INTO plan_sharing_epochs(plan_id,epoch) VALUES(?,?) ON CONFLICT(plan_id)
      DO UPDATE SET epoch=excluded.epoch WHERE plan_sharing_epochs.epoch=?`)
      .run(scope.plan.id,scope.epoch+1,scope.epoch);
    invalidateScope(db,scope.hash,at);
  });
}
export async function sharingProof(db,s,client,signal,clock) {
  const scope=sharingScope(db,s,clock());
  if (!scope) return null;
  if (!await directoryAccess(scope,client,signal)) {revokeDirectoryScope(db,scope,clock());return null;}
  if (sharingScope(db,s,clock())?.hash!==scope.hash) return null;
  const proof=Object.freeze({});proofs.set(proof,{db,sid:s.id,scope,at:clock()});return proof;
}
function publicProjection(view) {
  // No strings derived from ad names, user prose, receipt notes or IDs. Slot
  // numbers are local to this frame. Full evidence keys stay in the company DB.
  const slots=view.accounts.map((a,i)=>({slot:i+1,complete:a.complete,fresh:a.fresh,
    ...(a.window && {from:a.window.from,to:a.window.to,observedScope:a.window.scope,edition:a.window.edition,
      spendFen:a.window.spendFen,attributedPaid:a.window.paid,attributedCostFen:a.window.costFen,contributionBps:a.contributionBps})}));
  const missing=slots.filter(s=>!s.complete || !s.fresh || s.from==null).map(s=>s.slot);
  const common=view.diagnostics.find(d=>d.kind==='common');
  const result={version:planSummaryVersion,asOf:view.asOf,expiresAt:view.expiresAt,remainingSec:view.remainingSec,complete:view.complete,disposition:view.disposition,
    commonWindow:view.commonWindow,attributedCostFen:view.attributedCostFen,lagConfirmed:view.lagConfirmed,
    attributedCostMeetsTarget:view.attributedCostMeetsTarget,
    spendAlertRemainingFen:view.risk.remainingAlertFen,budgetAvailableFen:view.budget.availableFen,
    commonFactorsToCheck:Boolean(common),decliningPlatformRates:common?.rates??[],accountCount:slots.length,missingAccounts:missing,accounts:[]};
  for (const slot of slots) {
    result.accounts.push(slot);
    if (Buffer.byteLength(JSON.stringify(result))>7800) {result.accounts.pop();break;}
  }
  result.omittedAccounts=slots.length-result.accounts.length;
  return result;
}
export function currentSharedFrame(db,s,current,api,proof,now) {
  const grant=proofs.get(proof);
  if (!grant || grant.db!==db || grant.sid!==s.id || grant.at>now || now-grant.at>=minute ||
      !api?.planId || api.planId!==s.planId || api.accountId!==s.accountId || api.company!==grant.scope.plan.company ||
      current?.company!==api.company || current?.accountId!==s.accountId ||
      (current.planId!=null && current.planId!==s.planId) || typeof current?.id!=='string') return null;
  const scope=sharingScope(db,s,now);
  if (scope?.hash!==grant.scope.hash) return null;
  const rr=sql(db,'SELECT id FROM samples WHERE id=? AND sid=? AND rev=? AND at=? AND packet IS NULL').get(current.id,s.id,s.revision,current.at);
  if (!rr) return null;
  const view=projectInsights(db,scope.plan,now,true);
  if (!directoryEvidenceAfter(view,scope.restoredAt)) return null;
  const summary=publicProjection(view);
  const refs=view.refs,gaps=view.accounts.filter(a=>!a.complete || !a.fresh || !a.window).map(a=>({accountId:a.accountId,reasons:a.gaps}));
  const minuteBucket=Math.floor(now/minute),hash=digest([scope.hash,refs,gaps,summary]),key=digest([scope.plan.id,scope.generation,minuteBucket,hash]);
  const token=Object.freeze({});
  frames.set(token,{db,sid:s.id,rev:s.revision,roundId:current.id,apiAt:api.sampledAt,now,minute:minuteBucket,
    scope,hash,key,refs,gaps,summary});return token;
}
export function sharedSummaryFor(s,current,api,token,now) {
  const f=frames.get(token);
  if (!f || f.sid!==s.id || f.rev!==s.revision || f.roundId!==current.id || f.apiAt!==api.sampledAt ||
      s.policyV1?.sharePlanSummary!==true || s.planId!==f.scope.plan.id || api.planId!==s.planId ||
      api.accountId!==s.accountId || api.company!==f.scope.plan.company || f.minute!==Math.floor(now/minute) ||
      sharingScope(f.db,s,now)?.hash!==f.scope.hash) return null;
  return structuredClone(f.summary);
}
export function stillShared(db,s,token,now) {
  if (token==null) return true;
  const f=frames.get(token);
  if (!f || f.db!==db || f.sid!==s.id || f.rev!==s.revision || f.scope.hash!==sharingScope(db,s,now)?.hash) return false;
  const use=frameUse(db,f.roundId);
  return use?.sid===s.id && use.frame_id===f.key && use.invalidated_at===null;
}
function frameUse(db,roundId) {
  return sql(db,`SELECT u.sid,u.frame_id,u.invalidated_at,f.plan_id,f.scope_hash FROM plan_frame_uses u
    LEFT JOIN plan_frames f ON f.id=u.frame_id WHERE u.round_id=?`).get(roundId);
}
// The process that dispatches a queued result need not be the one that
// claimed its prompt. Identify the frozen scope by its persisted round.
export async function recheckRoundAccess(db,s,roundId,client,signal,clock) {
  if (roundId==null) return true;
  const use=frameUse(db,roundId);
  if (!use) return true;
  if (use.sid!==s?.id || use.invalidated_at!==null) return false;
  const scope=sharingScope(db,s,clock());
  if (scope && scope.hash===use.scope_hash && scope.plan.id===use.plan_id) {
    if (!await directoryAccess(scope,client,signal)) {revokeDirectoryScope(db,scope,clock());return false;}
    if (sharingScope(db,s,clock())?.hash===scope.hash && frameUse(db,roundId)?.invalidated_at===null) return true;
  }
  if (use.scope_hash) invalidateScope(db,use.scope_hash,clock());
  return false;
}
export async function recheckSharing(db,s,token,client,signal,clock) {
  if (token==null) return true;
  const f=frames.get(token);
  if (!f || f.db!==db || f.sid!==s.id || frameUse(db,f.roundId)?.frame_id!==f.key) return false;
  return recheckRoundAccess(db,s,f.roundId,client,signal,clock);
}
export function saveFrameUse(db,s,row,api,token,now) {
  if (token==null) return;
  const f=frames.get(token);
  if (!db.isTransaction || f?.db!==db || !sharedSummaryFor(s,row,api,token,now)) fail('跨户分享授权已变化，请等待下一轮',409);
  sql(db,`INSERT INTO plan_frames(id,plan_id,generation,minute,digest,at,scope_hash,refs,gaps,summary)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(plan_id,generation,minute,digest) DO NOTHING`)
    .run(f.key,f.scope.plan.id,f.scope.generation,f.minute,f.hash,f.now,f.scope.hash,JSON.stringify(f.refs),JSON.stringify(f.gaps),JSON.stringify(f.summary));
  sql(db,'INSERT INTO plan_frame_uses(round_id,sid,frame_id) VALUES(?,?,?)').run(row.id,s.id,f.key);
}
export function planInsightDeadline(db,s,roundId,increase,now) {
  if (roundId==null) return Infinity;
  const f=sql(db,`SELECT u.sid,u.invalidated_at,f.plan_id,f.scope_hash,f.summary,f.at FROM plan_frame_uses u JOIN plan_frames f ON f.id=u.frame_id
    WHERE u.round_id=?`).get(roundId);
  if (!f) return Infinity;  // Local evidence, policy and account checks still apply.
  if (f.sid!==s.id || f.invalidated_at!==null || f.plan_id!==s.planId || f.scope_hash!==sharingScope(db,s,now)?.hash) return null;
  if (!increase) return Infinity;
  const summary=JSON.parse(f.summary);
  // Earlier frames stored the API/browser receipt expiry without the cost window's deadline.
  const costDeadline=costWindowExpiresAt(summary.commonWindow?.to,s.policyV1?.review?.lagSec);
  if (!count(summary.expiresAt) || costDeadline===null || !summary.complete || summary.version!==planSummaryVersion ||
      summary.attributedCostMeetsTarget!==true || !['maintain','expand'].includes(summary.disposition)) return null;
  const deadline=Math.min(f.at+minute,summary.expiresAt,costDeadline);
  return now>=f.at && now<deadline?deadline:null;
}
export function planInsightPermission(db,s,roundId,increase,now) {
  return planInsightDeadline(db,s,roundId,increase,now)!==null;
}
