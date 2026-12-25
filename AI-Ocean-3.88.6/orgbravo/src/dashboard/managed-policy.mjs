import {normalizeExtraGrants,validateAllocation} from './managed-action-policy.mjs';
import {evidenceLifetimeMs} from './analysis-evidence.mjs';

const bad=message=>{throw Object.assign(new Error(message),{status:400});};
const plain=x=>x!==null && typeof x==='object' && !Array.isArray(x) && [Object.prototype,null].includes(Object.getPrototypeOf(x));
const count=x=>Number.isSafeInteger(x) && x>=0;
const id=x=>typeof x==='string' && /^\d{1,64}$/u.test(x);
function keys(input,allowed) {
  if (!plain(input) || Object.keys(input).some(k=>!allowed.includes(k))) bad('策略含未知字段或格式无效，请刷新后核对');
}
function integer(value,min,max,label) {
  if (!Number.isSafeInteger(value) || value<min || value>max) bad(label+'须为范围内的整数');
  return value;
}

export function attributedCostTarget(policy) {
  return policy?.objective==='controlAttributedCost' && count(policy.targetCostFen) && policy.targetCostFen>0?
    policy.targetCostFen:null;
}

export function attributedCostWithinTarget(window,target) {
  const {spendFen,paid}=window;
  if (!count(target) || !target || !count(spendFen) || !spendFen || !count(paid) || !paid) return null;
  return BigInt(spendFen)<=BigInt(paid)*BigInt(target);
}

const legacyObjective=p=>['controlFirstOrderCost','netPayment'].includes(p.objective) || Boolean(p.targetNetPaymentFen);
const unavailableObjective='原经营目标暂不可用，既有放量限制继续生效';
const selectCostTarget='由运营确认本场平台归因付费成本目标';
const confirmLag='确认归因回传延迟并取得成熟的可比窗口';

export function initManagedPolicy(db) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('operations') WHERE name='policy_generation'").get())
    db.exec('ALTER TABLE operations ADD COLUMN policy_generation INTEGER');
  const upgrading=!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='retire_plan_member_authority'").get();
  db.exec(`CREATE TABLE IF NOT EXISTS plan_policy_versions (
    plan_id TEXT NOT NULL REFERENCES delivery_plans(id), generation INTEGER NOT NULL CHECK(generation>0),
    confirmed_at INTEGER NOT NULL, policy TEXT NOT NULL CHECK(json_valid(policy)), digest TEXT NOT NULL,
    PRIMARY KEY(plan_id,generation)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS managed_ledger_revocations (
    sid TEXT PRIMARY KEY REFERENCES shows(id), revision INTEGER NOT NULL, next_at INTEGER NOT NULL DEFAULT 0, issue TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS managed_revocation_due ON managed_ledger_revocations(next_at);
  CREATE TRIGGER IF NOT EXISTS retire_plan_member_authority AFTER UPDATE OF revision ON shows
    WHEN OLD.revision<NEW.revision AND OLD.mode='auto' AND OLD.status='running'
      AND json_extract(OLD.config,'$.planAiMember')=1
      AND (json_array_length(OLD.config,'$.projectIds')>0 OR EXISTS (SELECT 1 FROM json_each(OLD.config,'$.policyV1.extraGrants')
        WHERE value->>'$.accountId'=OLD.config->>'$.accountId'))
    BEGIN INSERT INTO managed_ledger_revocations(sid,revision) VALUES(OLD.id,OLD.revision)
      ON CONFLICT(sid) DO UPDATE SET revision=max(revision,excluded.revision),next_at=0,issue=NULL; END;
  CREATE TRIGGER IF NOT EXISTS plan_policy_immutable BEFORE UPDATE ON plan_policy_versions
    BEGIN SELECT RAISE(ABORT,'托管策略历史不可覆盖'); END`);
  if (upgrading) {
    // M1 can have an active Python scope even after the company transaction that
    // narrowed it. Retire only superseded versions and classify the live version
    // through configure before any more work. No policy or permission is imported.
    db.exec(`INSERT INTO managed_ledger_revocations(sid,revision)
      SELECT id,revision-1 FROM shows WHERE status IN ('running','ending','closing') AND revision>1
        AND config->>'$.planAiMember'=1 AND config->>'$.shutdownId' IS NULL
        AND (json_array_length(config,'$.projectIds')>0 OR config->>'$.heldPlanProjects'=1)
      ON CONFLICT(sid) DO UPDATE SET revision=max(revision,excluded.revision),next_at=0;
      UPDATE shows SET applied=revision-1 WHERE status='running' AND revision=applied AND config->>'$.planAiMember'=1
        AND config->>'$.shutdownId' IS NULL AND json_array_length(config,'$.projectIds')>0`);
  }
}

export function validatePolicy(input,plan) {
  keys(input,['objective','targetCostFen','targetNetPaymentFen','spendAlertFen','allowFrom','review','sharePlanSummary',
    'extraGrants','budgetAllocation','zeroPaidSpendFen','minSamples','consecutiveWindows','enableCooldownSec','lockedProjects']);
  const out={allowFrom:Object.hasOwn(input,'allowFrom')?input.allowFrom:'scheduledStart'};
  if (!['scheduledStart','confirmation'].includes(out.allowFrom)) bad('请明确允许启停的起始条件');
  if (Object.hasOwn(input,'objective')) {
    if (!['controlFirstOrderCost','controlAttributedCost','netPayment'].includes(input.objective)) bad('经营目标类型无效');
    out.objective=input.objective;
  }
  for (const key of ['targetCostFen','targetNetPaymentFen','spendAlertFen','zeroPaidSpendFen']) {
    if (Object.hasOwn(input,key)) out[key]=integer(input[key],1,Number.MAX_SAFE_INTEGER,'策略金额（分）');
  }
  if (out.targetCostFen && !['controlFirstOrderCost','controlAttributedCost'].includes(out.objective) ||
      out.targetNetPaymentFen && out.objective!=='netPayment') bad('目标金额的经营口径与所选目标不符');
  for (const [key,min,max] of [['minSamples',2,20],['consecutiveWindows',1,19],['enableCooldownSec',0,86400]]) {
    if (Object.hasOwn(input,key)) out[key]=integer(input[key],min,max,key);
  }
  if (Object.hasOwn(input,'review')) {
    keys(input.review,['windowSec','lagSec']);
    out.review={windowSec:integer(input.review.windowSec,60,86400,'复查窗口（秒）'),
      lagSec:input.review.lagSec===null || !Object.hasOwn(input.review,'lagSec')?null:integer(input.review.lagSec,0,604800,'回传延迟（秒）')};
    if (out.review.windowSec%60) bad('复查窗口须为整分钟，与平台更新时间精度一致');
  }
  if (Object.hasOwn(input,'sharePlanSummary')) {
    if (typeof input.sharePlanSummary!=='boolean' || input.sharePlanSummary &&
        (!['orgalpha','orgbravo'].includes(plan.company) || !plan.id)) bad('请在已核实公司的本排期内明确选择是否分享跨户摘要');
    out.sharePlanSummary=input.sharePlanSummary;
  }
  if (Object.hasOwn(input,'extraGrants')) out.extraGrants=normalizeExtraGrants(input.extraGrants,plan);
  const allocation=validateAllocation(input.budgetAllocation,out.extraGrants??[],plan);
  if (allocation!==undefined) out.budgetAllocation=allocation;
  if (Object.hasOwn(input,'lockedProjects')) {
    if (!Array.isArray(input.lockedProjects) || input.lockedProjects.length>100*plan.accountIds.length) bad('人工锁定项目清单无效');
    const seen=new Set();
    out.lockedProjects=input.lockedProjects.map(row=>{
      keys(row,['accountId','projectId']);
      const {accountId,projectId}=row,key=accountId+'/'+projectId;
      if (!plan.accountIds.includes(accountId) || !id(projectId) || seen.has(key)) bad('人工锁定需要本场户号和互异的完整智擎项目 ID');
      seen.add(key);
      return {accountId,projectId};
    });
  }
  return out;
}

// Project switches and managed submissions share this verdict. It narrows the
// independent grants and two-source checks at enqueue and final permission.
export function allowAction(policy,evidence,action,now) {
  const e=evidence??{},warnings=[];
  const asOf=count(e.asOf)?e.asOf:null,enable=action.kind==='enable';
  let expiresAt=count(action.endsAt)?action.endsAt:null;
  const result=(allowed,code,reason,resumeWhen=null)=>({allowed,code,reason,resumeWhen,asOf,expiresAt,warnings});
  if (!['enable','pause'].includes(action.kind)) return result(false,'unsupported','只允许已授权智擎项目启停','使用已支持的操作');
  const missingTarget=()=>result(false,'costGoalMissing','尚未确认本场平台归因付费成本目标，禁止放量',selectCostTarget);
  if (!policy) return enable?missingTarget():result(true,'legacy','沿用原有暂停与证据检查');
  const alert=policy.spendAlertFen!==undefined && count(e.observedSpendFen) && e.observedSpendFen>=policy.spendAlertFen;
  if (alert) warnings.push('本场可比观测消耗已触及警戒线，仍在投放的项目需核对暂停权限或交接人工');
  if (!e.complete || !e.fresh) warnings.push('整场数据覆盖或时效不足，请核对缺口');
  if (legacyObjective(policy)) warnings.push(unavailableObjective);
  if (!count(now) || !count(action.confirmedAt) || !count(action.startsAt) || expiresAt===null || now>=expiresAt)
    return result(false,'expired','托管策略时间无效或授权已到期','重新确认有效排期与权限');
  if (now<action.confirmedAt || policy.allowFrom==='scheduledStart' && now<action.startsAt)
    return result(false,'beforeStart','尚未到达策略确认或排期开播时刻','到达允许时刻后使用新的有效证据');
  if (policy.lockedProjects?.some(row=>row.accountId===action.accountId && row.projectId===action.projectId))
    return result(false,'locked','项目已被人工锁定','人工解除本户项目锁定并重新确认');
  if (!enable) return result(true,'pause','仍须本户暂停权限、AI 暂停建议及有效项目证据');
  if (count(e.expiresAt)) expiresAt=Math.min(expiresAt,e.expiresAt);
  if (e.complete!==true || !count(e.observedSpendFen)) return result(false,'coverage','本场消耗基线或归属不全，禁止放量','补齐各户两版可比数据并核实归属');
  if (e.fresh!==true || asOf===null || asOf>now || !count(e.expiresAt) || now>=expiresAt)
    return result(false,'stale','整场观测已过期或有效时间待核，禁止放量','等待新的完整有效读数');
  if (alert) return result(false,'spendAlert',warnings[0],'人工复核本场实耗及警戒线');
  if (action.pending) return result(false,'pending','本场有未决指令，禁止新增放量','按原键核实在途操作');
  if (legacyObjective(policy)) return result(false,'objectiveEvidence',unavailableObjective,selectCostTarget);
  const target=attributedCostTarget(policy);
  if (action.summaryOnly) {
    if (target===null) return missingTarget();
    if (!count(policy.review?.lagSec)) return result(false,'lagUnknown','归因付费回传延迟待确认，禁止放量',confirmLag);
    return result(true,'plan','整场可进入逐户校验，各项目仍须通过授权、限制和归因付费成本检查');
  }
  if (policy.enableCooldownSec && count(action.lastChangeAt) && now-action.lastChangeAt<policy.enableCooldownSec*1000)
    return result(false,'cooldown','项目仍在开启冷却期','最近已核实的操作经过开启冷却期');
  const limits=assessProjectLimits(policy,action,now);
  if (limits.expiresAt!==null) expiresAt=Math.min(expiresAt,limits.expiresAt);
  if (limits.code!=='ok') return result(false,limits.code,limits.reason,limits.resumeWhen);
  if (target===null) return missingTarget();
  return result(true,'allowed','本户项目的成熟归因付费成本达标，仍须核实授权和原始证据');
}

// Operates on a single project's same-source differences. A risk reading can
// also be reported for a running project with no switch proposal or authority.
export function assessProjectLimits(policy,action,now) {
  let deadline=null,used=[];
  const issue=(code,reason,resumeWhen)=>({code,reason,resumeWhen,expiresAt:deadline,windows:used});
  if (legacyObjective(policy)) return issue('objectiveEvidence',unavailableObjective,selectCostTarget);
  const target=attributedCostTarget(policy),threshold=target!==null || policy.zeroPaidSpendFen;
  if (threshold && !count(policy.review?.lagSec))
    return issue('lagUnknown','归因付费回传延迟待确认，无法核实成本或预警线',confirmLag);
  if (threshold || policy.minSamples || policy.consecutiveWindows) {
    const n=policy.consecutiveWindows??1,need=Math.max(n,(policy.minSamples??2)-1);
    const windows=action.windows??[],lag=threshold?policy.review.lagSec*1000:0;
    const index=windows.findIndex(w=>count(w.to) && w.to+lag<=now);
    const mature=index<0?[]:windows.slice(index,index+need);
    if (mature.length<need || windows.slice(0,index).some(w=>!count(w.to)) ||
        now-lag-mature[0].to>=evidenceLifetimeMs || mature.some((w,i)=>
      ![w.from,w.to,w.spendFen,w.paid].every(count) || w.to<=w.from || w.to-w.from>evidenceLifetimeMs ||
      w.to+lag>now || (i>0 && w.to!==mature[i-1].from) || count(action.confirmedAt) && w.from<action.confirmedAt ||
      count(action.lastChangeAt) && w.from<=action.lastChangeAt))
      return issue('samples','已成熟且连续可比的有效项目样本不足','等待同一项目的平台时间推进、回传成熟并补齐证据');
    deadline=Math.min(index>0?windows[index-1].to+lag:Infinity,mature[0].to+lag+evidenceLifetimeMs);
    used=mature;
    const recent=mature.slice(0,n);
    let unpaidSpend=0n;
    for (const w of recent) {if (w.paid>0) break;unpaidSpend+=BigInt(w.spendFen);}
    if (policy.zeroPaidSpendFen && unpaidSpend>=BigInt(policy.zeroPaidSpendFen))
      return issue('zeroPaid','可比窗口内零归因付费，消耗已达预警线','检查回传及后续可比窗口');
    if (target!==null) {
      const matches=recent.map(w=>attributedCostWithinTarget(w,target));
      if (matches.includes(null))
        return issue('costUnknown','尚无可比成本，所需窗口缺少正消耗增量或新增归因付费','等待同户同项目的成熟消耗与归因付费增量');
      if (matches.includes(false))
        return issue('costTarget','所需窗口中有归因每单成本超过目标','等待所需连续窗口的归因每单成本均达标');
    }
  }
  return {code:'ok',expiresAt:deadline,windows:used};
}

const shanghaiDay=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const historyQueries=new WeakMap();
// Read a bounded slice around the maturity cutoff using the existing (sid, at)
// index. In particular, a long lag does not walk all newer ten-second reads.
export function readPolicyPoints(db,s,roundId,company,since,now) {
  const p=s.policyV1,need=Math.max(p.consecutiveWindows??1,(p.minSamples??2)-1);
  const threshold=p.targetCostFen || p.zeroPaidSpendFen,lag=threshold?p.review?.lagSec:null;
  if (threshold && !count(lag)) return [];
  const cutoff=now-(lag??0)*1000;
  const floor=Math.max(since,cutoff-(need+1)*evidenceLifetimeMs),ceiling=Math.min(now,cutoff+evidenceLifetimeMs);
  if (floor>ceiling) return [];
  let query=historyQueries.get(db);
  if (!query) {
    query=db.prepare(`SELECT r.id,r.at,r.rev,r.packet IS NULL AS settled,r.summary,
      (SELECT json_group_array(json_object('id',v.value->>'$.id',
        'paid',CASE WHEN json_type(v.value,'$.paid')='integer' THEN v.value->>'$.paid' END,
        'spendFen',CASE WHEN json_type(v.value,'$.spendFen')='integer' THEN v.value->>'$.spendFen' END,
        'enabled',json_type(v.value,'$.enabled'),'accountId',v.value->>'$.accountId','advertiserId',v.value->>'$.advertiserId',
        'company',v.value->>'$.company','planId',v.value->>'$.planId','source',v.value->>'$.source',
        'edition',v.value->>'$.edition','entityType',v.value->>'$.entityType','statDate',v.value->>'$.statDate'))
        FROM json_each(r.data,CASE WHEN r.summary->>'$.source'='oceanengine-browser'
          THEN '$.browserEditions.standard.projects' ELSE '$.projects' END) v WHERE v.type='object') AS projects
      FROM samples r WHERE r.sid=? AND r.at BETWEEN ? AND ? AND (r.at,r.rowid)<=(
        SELECT at,rowid FROM samples WHERE sid=r.sid AND id=?)
      ORDER BY r.at DESC,r.rowid DESC LIMIT 256`);
    historyQueries.set(db,query);
  }
  const points=[],date=shanghaiDay.format(now);
  const identity=Object.entries({accountId:s.accountId,advertiserId:s.accountId,company,planId:s.planId,statDate:date,
    source:'oceanengine-browser',edition:'standard',entityType:'project'});
  const inScope=v=>identity.every(([key,value])=>v[key]==null || v[key]===value);
  for (const row of query.iterate(s.id,floor,ceiling,roundId??null)) {
    const q=JSON.parse(row.summary),group=q.browserEditions?.standard,readOnly=q.source==='oceanengine-browser' &&
      !(s.observedProjectIds??s.projectIds??[]).length;
    const at=group?.platformAt;
    if (!row.settled || row.rev!==s.revision || q.error || (q.source!==undefined && !readOnly) || q.company!==company || q.accountId!==s.accountId ||
        q.reportEdition!=='both' || q.metricsEdition!=='standard' || q.statDate!==date || q.planId!=null && q.planId!==s.planId ||
        group?.status!=='ok' || group.error || !inScope(group) || (!readOnly && at!==q.platformAt) || group.statDate!==date ||
        ['incomplete','mismatch'].includes(group.listReconciliation) || q.visibleAt!=null && (!count(q.visibleAt) || q.visibleAt<row.at || q.visibleAt>now) ||
        !['baseline','ok','unchanged'].includes(q.collectionStatus) || !count(at) || at<since ||
        at>row.at || row.at-at>evidenceLifetimeMs || shanghaiDay.format(at)!==date ||
        group.capturedAt!=null && (!count(group.capturedAt) || group.capturedAt<at || group.capturedAt>row.at)) break;
    const projects=new Map();
    for (const v of JSON.parse(row.projects)) {
      projects.set(v.id,projects.has(v.id) || !inScope(v)?null:{...v,enabled:{true:true,false:false}[v.enabled]});
    }
    points.push({roundId:row.id,platformAt:at,certified:readOnly || q.recentReady===true,projects});
  }
  return points;
}

export function projectPolicyWindows(points,projectId,expected) {
  const chain=[];
  for (const p of points) {
    const v=p.projects.get(projectId),last=chain.at(-1);
    if (!v || !count(v.paid) || !count(v.spendFen) || typeof v.enabled!=='boolean' ||
        v.enabled!==Boolean(expected) || (last && p.platformAt>last.at)) break;
    if (last && last.at===p.platformAt) {
      if (last.paid!==v.paid || last.spendFen!==v.spendFen) {chain.pop();break;}
      last.certified ||= p.certified;
      continue;
    }
    chain.push({at:p.platformAt,roundId:p.roundId,certified:p.certified,paid:v.paid,spendFen:v.spendFen});
  }
  const windows=[];
  for (let i=1;i<chain.length;i++) {
    const newer=chain[i-1],older=chain[i];
    if (!newer.certified || newer.at-older.at>evidenceLifetimeMs || newer.paid<older.paid || newer.spendFen<older.spendFen) break;
    windows.push({from:older.at,to:newer.at,paid:newer.paid-older.paid,spendFen:newer.spendFen-older.spendFen,
      fromRoundId:older.roundId,toRoundId:newer.roundId});
  }
  return windows;
}
