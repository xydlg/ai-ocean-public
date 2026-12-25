import {createHash} from 'node:crypto';
import {transaction} from '../runtime/store.mjs';
import {checkedAdSwitches} from '../observation/ad-switches.mjs';
import {basicReportTopics} from '../observation/api-daily.mjs';
import {getPlan} from './plans.mjs';
import {permittedBusinessText} from './business-privacy.mjs';
import {settleBusinessSharing} from './business-feedback.mjs';
import {show} from './store.mjs';
import {automaticProjects} from './managed-fusion.mjs';
import {appendOperationEvent} from './operation-events.mjs';
import {allowAction,validatePolicy} from './managed-policy.mjs';
import {OperatorGuidance} from './operator-guidance.mjs';

import {grantIdentity,compareRates,normalizeExtraGrants} from './managed-action-policy.mjs';
import {usesSavedAdProbe} from './activity-windows.mjs';

const bad=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const validId=id=>typeof id==='string' && /^\d{1,64}$/u.test(id);
const apiId=id=>typeof id==='string' && /^[1-9]\d{0,19}$/u.test(id);
const emptyScope={projectIds:[],allowEnable:false,allowPause:false};
const scopeOf=s=>s?{projectIds:automaticProjects(s),allowEnable:s.allowEnable,allowPause:s.allowPause}:emptyScope;
function legacyTargetField(objective) {
  if (objective==='netPayment') return 'targetNetPaymentFen';
  return objective==='controlFirstOrderCost'?'targetCostFen':null;
}
export function planAiStartsAt(plan,member=true) {
  return member && usesSavedAdProbe(plan.capturePolicy) ? plan.captureFrom : Date.parse(plan.startsAt);
}
const within=(plan,now)=>planAiStartsAt(plan)<=now && now<Date.parse(plan.endsAt);
const consent=value=>value===undefined || typeof value==='boolean';

function grantList(data,plan) {
  if (data.mode!=='auto') {
    if (data.grants!==undefined) bad('只有托管模式可以授权项目启停');
    return new Map();
  }
  if (!Array.isArray(data.grants) || data.grants.length!==plan.accountIds.length) bad('请逐户确认本场全部投放户的托管范围');
  const extra=data.policyV1?.extraGrants===undefined?[]:normalizeExtraGrants(data.policyV1.extraGrants,plan);
  const result=new Map();
  for (const grant of data.grants) {
    if (!grant || !plan.accountIds.includes(grant.accountId) || result.has(grant.accountId) ||
        typeof grant.allowEnable!=='boolean' || typeof grant.allowPause!=='boolean' || !Array.isArray(grant.projectIds) ||
        grant.projectIds.length>100 || !grant.projectIds.every(validId) || new Set(grant.projectIds).size!==grant.projectIds.length ||
        Boolean(grant.projectIds.length)!==(grant.allowEnable || grant.allowPause)) bad('每户须确认互异的智擎项目及允许方向，无授权项目的户请清空方向');
    const {accountId,projectIds,allowEnable,allowPause}=grant;
    result.set(accountId,{accountId,projectIds,allowEnable,allowPause,actionGrants:extra.filter(g=>g.accountId===accountId)});
  }
  if (!extra.length && !data.grants.some(grant=>grant.projectIds.length)) bad('首次托管至少需要一个可核实的本户智擎项目及允许的启停方向');
  return result;
}

function approvalNeeded(grant,s) {
  const prior=scopeOf(s);
  const addsDirection=grant.allowEnable && !prior.allowEnable || grant.allowPause && !prior.allowPause;
  const old=s?.mode==='auto' && s.planAiMember?s.policyV1?.extraGrants??[]:[];
  const more=(grant.actionGrants??[]).filter(g=>!old.some(p=>grantIncludes(p,g)));
  return [...new Set([...grant.projectIds.filter(id=>addsDirection || !prior.projectIds.includes(id)),...more.map(g=>g.projectId)])];
}

// An old client can always narrow a live grant locally. Only explicit withdrawals
// survive this comparison. Other policy edits need the normal authority checks.
function policyForRequest(context,data) {
  const p=context.policyV1;
  if (Object.hasOwn(data,'policyV1')) {
    let policy=data.policyV1;
    const existingTarget=legacyTargetField(p?.objective);
    if (existingTarget) {
      if (policy===null) bad('原经营目标暂不可用，清空策略会解除既有限制，请先明确选择平台归因付费成本',409);
      if (policy && typeof policy==='object' && [Object.prototype,null].includes(Object.getPrototypeOf(policy)) &&
          (!Object.hasOwn(policy,'objective') || policy.objective===p.objective)) {
        policy={objective:p.objective,...(Object.hasOwn(p,existingTarget) && {[existingTarget]:p[existingTarget]}),...policy};
      }
    }
    if (policy===null) return null;
    const next=validatePolicy(policy,context.plan),requestedTarget=legacyTargetField(next.objective);
    if (requestedTarget && (next.objective!==p?.objective || next[requestedTarget]!==p?.[requestedTarget])) {
      bad(next.objective==='netPayment'?'商户数据尚未接入，无法新增或调整净成交目标':'新设经营目标仅支持平台归因付费成本，旧首单成本金额保持原值');
    }
    return next;
  }
  if (p?.sharePlanSummary && !context.plan.accountIds.every(id=>{
    const s=context.shows.get(id);
    return s?.planAiMember && !s.aiOff && s.mode!=='observe' && s.policyV1?.sharePlanSummary===true;
  })) return {...p,sharePlanSummary:false};
  return p;
}
function grantIncludes(previous,next) {
  if (grantIdentity(previous)!==grantIdentity(next) || next.automatic && !previous.automatic) return false;
  if (next.expiresAt>previous.expiresAt || next.maxCount>previous.maxCount || next.cooldownSec<previous.cooldownSec) return false;
  if (next.kind==='premiumRate') return compareRates(next.minRate,previous.minRate)>=0 && compareRates(next.maxRate,previous.maxRate)<=0;
  return !['budget','bid'].includes(next.kind) || next.minFen>=previous.minFen && next.maxFen<=previous.maxFen &&
    next.maxDeltaFen<=previous.maxDeltaFen && next.maxTotalDeltaFen<=previous.maxTotalDeltaFen;
}
function policyWithdrawalsOnly(prior,next) {
  if (JSON.stringify(prior)===JSON.stringify(next)) return true;
  if (!prior || !next || next.sharePlanSummary && !prior.sharePlanSummary) return false;
  const {sharePlanSummary:_prior,extraGrants:old=[],budgetAllocation:a,...before}=prior;
  const {sharePlanSummary:_next,extraGrants:grants=[],budgetAllocation:b,...after}=next;
  if (b && (!a || b.totalFen>a.totalFen || b.accounts.some(r=>r.limitFen>(a.accounts.find(old=>old.accountId===r.accountId)?.limitFen??0)))) return false;
  return JSON.stringify(before)===JSON.stringify(after) &&
    grants.every(g=>old.some(r=>grantIncludes(r,g)));
}

export class LivePlanAI {
  constructor(engine) {
    this.engine=engine;
    this.db=engine.db;
    this.guidance=new OperatorGuidance(this.db);
    this.latestPolicy=this.db.prepare('SELECT policy,generation,confirmed_at FROM plan_policy_versions WHERE plan_id=? ORDER BY generation DESC LIMIT 1');
    this.members=this.db.prepare(`SELECT s.*,r.status AS reviewStatus FROM shows s LEFT JOIN ai_reviews r ON r.sid=s.id
      WHERE json_extract(config,'$.planId') IN (SELECT value FROM json_each(?)) AND s.status='running' ORDER BY s.id`);
    this.unfinishedReviews=this.db.prepare(`SELECT s.id,j.status,json_extract(s.config,'$.planId') AS plan_id FROM shows s
      JOIN ai_reviews j ON j.sid=s.id WHERE json_extract(s.config,'$.planId') IN (SELECT value FROM json_each(?))
        AND json_extract(s.config,'$.planAiMember')=1 AND s.status<>'running' AND j.status IN ('armed','pending','running') ORDER BY s.id`);
    this.generations=this.db.prepare(`SELECT a.*,p.policy,p.generation AS policyGeneration,p.confirmed_at AS policyConfirmedAt
      FROM live_plan_ai a LEFT JOIN plan_policy_versions p ON p.plan_id=a.plan_id AND p.generation=(
        SELECT max(v.generation) FROM plan_policy_versions v WHERE v.plan_id=a.plan_id)
      WHERE a.plan_id IN (SELECT value FROM json_each(?))`);
    this.bump=this.db.prepare(`INSERT INTO live_plan_ai(plan_id,generation,goal) VALUES(?,1,?)
      ON CONFLICT(plan_id) DO UPDATE SET generation=generation+1,goal=excluded.goal`);
  }
  need(id) {
    const plan=getPlan(this.db,id);
    if (!plan) bad('直播场次不存在',404);
    return plan;
  }
  contexts(plans) {
    const ids=JSON.stringify(plans.map(plan=>plan.id)),now=this.engine.clock();
    const contexts=new Map(plans.map(plan=>[plan.id,{plan,shows:new Map(),reviews:[],generation:0,goal:'',
      policyV1:null,policyGeneration:null,policyConfirmedAt:null}]));
    for (const row of this.generations.all(ids)) Object.assign(contexts.get(row.plan_id),{generation:row.generation,goal:row.goal,
      policyV1:JSON.parse(row.policy),policyGeneration:row.policyGeneration,policyConfirmedAt:row.policyConfirmedAt});
    for (const row of this.members.all(ids)) {
      const s={...show(row),reviewConsent:row.reviewStatus==='armed'};
      contexts.get(s.planId).shows.set(s.accountId,s);
    }
    for (const row of this.unfinishedReviews.all(ids)) contexts.get(row.plan_id).reviews.push(row);
    for (const context of contexts.values()) {
      const {plan,shows,generation}=context,live=[...shows.values()];
      const version=JSON.stringify([plan.company,plan.id,plan.revision,generation,context.reviews.map(r=>r.id),live.map(s=>[s.id,s.revision,s.mode,s.reviewConsent])]);
      const revision=createHash('sha256').update(version).digest('base64url');
      const canConfigure=within(plan,now);
      const unanimous=live.length===plan.accountIds.length && live.every(s=>s.mode===live[0].mode);
      const partial=context.reviews.length>0 || live.some(s=>s.mode!=='observe') && (!unanimous || !canConfigure);
      const blockedAccountIds=live.filter(s=>s.blocked && s.mode!=='observe').map(s=>s.accountId);
      context.summary={...(context.reviews.length && {pendingReviews:context.reviews.length}),...(blockedAccountIds.length && {blockedAccountIds}),mode:canConfigure && unanimous?live[0].mode:'observe',revision,canConfigure,
        ...(partial && {partial:true})};
      context.goal ||= live[0]?.goal??'';
    }
    return contexts;
  }
  visibleMode(id,summary) {
    return this.engine.shutdownPlans.scheduled.active(id)
      ? {...summary,partial:true,canConfigure:false,scheduledClosing:true}
      : summary;
  }
  detail(plan,context=this.contexts([plan]).get(plan.id),candidates=new Map()) {
    const {goal,shows,summary,policyV1,policyGeneration,policyConfirmedAt}=context,members=[...shows.values()];
    const accounts=plan.accountIds.map(accountId=>{
      const s=shows.get(accountId),grant=scopeOf(s);
      return {accountId,mode:s?.mode??null,aiOff:s?.aiOff===true,operatorGuidance:this.guidance.current(s),...(s?.blocked && {blocked:s.blocked}),supportsManaged:s?.sampleSource!=='api',
        managedCandidates:candidates.get(accountId)??[],automaticProjectIds:grant.projectIds,allowEnable:grant.allowEnable,allowPause:grant.allowPause};
    });
    const now=this.engine.clock(),policyStatus=policyV1?{...allowAction(policyV1,this.engine.planEvidence(plan,now),{
      kind:'enable',summaryOnly:true,confirmedAt:policyConfirmedAt,startsAt:Date.parse(plan.startsAt),endsAt:Date.parse(plan.endsAt),
      pending:this.hasPending(plan.id)},now),policyGeneration}:null;
    if (policyStatus && summary.mode!=='auto') Object.assign(policyStatus,{allowed:false,code:'readOnly',reason:'本场未全部启用托管，逐户核对权限'});
    if (policyStatus?.warnings.length && accounts.some(a=>!a.allowPause)) policyStatus.warnings.push('部分投放户无暂停授权，仍在投放的项目请人工复核');
    const sharePlanSummaryActive=summary.canConfigure && policyV1?.sharePlanSummary===true && plan.company===this.engine.fusion.company &&
      plan.accountIds.every(id=>{
        const s=shows.get(id);
        return s?.planAiMember===true && !s.aiOff && !s.blocked && ['suggest','auto'].includes(s.mode) &&
          s.policyGeneration===policyGeneration && s.policyV1?.sharePlanSummary===true;
      });
    return {planId:plan.id,...summary,goal,accounts,policyV1,policyGeneration,policyConfirmedAt,policyStatus,sharePlanSummaryActive,
      shareHistory:members.length>0 && members.every(s=>s.shareHistory===true),
      reviewConsent:members.length>0 && members.every(s=>s.reviewConsent)};
  }
  candidateRows(plan,accountId,s,now) {
    const result=new Map((s?this.engine.managedCandidates(s):[]).map(item=>[item.id,item]));
    // This internal reader only returns scoped current-company receipts with a known switch.
    for (const row of this.engine.planCandidateReader?.(plan.id,accountId,now)??[]) {
      if (validId(row?.id) && typeof row.enabled==='boolean') {
        result.set(row.id,{id:row.id,name:typeof row.name==='string' && row.name.trim()?row.name.slice(0,180):row.id,verifiedSwitch:true});
      }
    }
    const scope={company:plan.company,planId:plan.id,accountId};
    const frame=this.engine.fusion.latestApi?.(scope,now);
    if (!frame || frame.company!==scope.company || frame.planId!==plan.id || frame.accountId!==accountId ||
        frame.source!=='oceanengine-api' || frame.reportEdition!=='both' || !Number.isSafeInteger(frame.sampledAt) ||
        frame.sampledAt<planAiStartsAt(plan) || frame.sampledAt>=Date.parse(plan.endsAt) || frame.sampledAt>now ||
        now-frame.sampledAt>=60_000 || frame.statDate!==day.format(now) || frame.statDate!==day.format(frame.sampledAt) ||
        (frame.completedAt!==undefined && (!Number.isSafeInteger(frame.completedAt) || frame.completedAt<frame.sampledAt || frame.completedAt>now))) return result;
    const group=frame.editionReports?.standard,ad=group?.apiReports?.ad;
    const identity={...scope,advertiserId:accountId,source:'oceanengine-api',edition:'standard',statDate:frame.statDate,
      startDate:frame.statDate,endDate:frame.statDate};
    const matches=row=>row && Object.entries(identity).every(([key,value])=>row[key]===undefined || row[key]===value);
    if (!matches(group) || !matches(ad) || group.errors?.ad || !['ok','partial'].includes(group.status) ||
        ad.dataTopic!==basicReportTopics.standard || ad.idField!=='cdp_project_id' ||
        (ad.level!==undefined && ad.level!=='ad') || !Array.isArray(ad.rows) || ad.rows.length>100) return result;
    const seen=new Set(),ambiguous=new Set(ad.ambiguousIds??[]);
    for (const row of ad.rows) {
      if (!matches(row) || !apiId(row.id) || seen.has(row.id)) {if (row?.id) ambiguous.add(row.id);continue;}
      seen.add(row.id);
      if (!result.has(row.id)) result.set(row.id,{id:row.id,name:typeof row.name==='string' && row.name.trim()?row.name.slice(0,180):row.id});
    }
    for (const id of ambiguous) result.delete(id);
    return result;
  }
  async candidates(plan,context,grants) {
    const result=new Map(),stop=new AbortController();
    const signal=AbortSignal.any([stop.signal,this.engine.shutdown.signal,AbortSignal.timeout(15_000)]);
    const queue=plan.accountIds.values();
    const worker=async()=>{
      for (const accountId of queue) {
        if (signal.aborted) break;
        const s=context.shows.get(accountId);
        if (s?.sampleSource==='api') continue;
        const selected=grants?approvalNeeded(grants.get(accountId),s):null;
        if (selected && !selected.length) continue;
        const rows=this.candidateRows(plan,accountId,s,this.engine.clock());
        const desired=(selected??[...rows.keys()]).filter(id=>rows.has(id) && validId(id));
        const verified=desired.filter(id=>rows.get(id).verifiedSwitch).map(id=>({id,name:rows.get(id).name}));
        result.set(accountId,verified);
        const ids=desired.filter(id=>apiId(id) && !rows.get(id).verifiedSwitch).slice(0,100);
        if (!ids.length || !apiId(accountId) || !this.engine.reportClient?.readAdSwitches) continue;
        const query={advertiserId:accountId,edition:'standard',ids};
        try {
          const receipt=await this.engine.reportClient.readAdSwitches(query,{signal});
          signal.throwIfAborted();
          const checked=checkedAdSwitches(receipt,query);
          verified.push(...checked.rows.map(item=>rows.get(item.id)));
        } catch (error) {
          if (error.fatalAuth || [401,403].includes(error.status)) throw error;
          if (grants) bad('无法核实户 '+accountId+' 的智擎项目开关，请刷新后重试',409);
        }
      }
    };
    const jobs=Array.from({length:Math.min(3,plan.accountIds.length)},()=>worker().catch(error=>{stop.abort(error);throw error;}));
    const outcome=await Promise.allSettled(jobs);
    const failed=outcome.find(r=>r.status==='rejected');
    if (failed) throw stop.signal.reason??failed.reason;
    return result;
  }
  isLocalDowngrade(context,data) {
    const {plan,shows,goal}=context,requestedGoal=data.goal??goal;
    if (!['suggest','auto'].includes(data.mode) || data.backgroundConsent!==true || typeof requestedGoal!=='string' ||
        plan.accountIds.length!==shows.size || !plan.accountIds.every(accountId=>{
        const s=shows.get(accountId);
        return (s?.mode==='auto' || data.mode==='suggest' && s?.mode==='suggest') && !s.aiOff && s.goal===requestedGoal.trim() &&
          (!data.shareHistory || s.shareHistory===true) && (!data.reviewConsent || s.reviewConsent);
      })) return false;
    const next=policyForRequest(context,data);
    if (!policyWithdrawalsOnly(context.policyV1,next)) return false;
    const guidance=this.guidance.changes(context,data);
    if ([...guidance.values()].some(card=>card!==null)) return false;
    let reduced=guidance.size>0 || JSON.stringify(next)!==JSON.stringify(context.policyV1);
    if (data.mode==='suggest') return reduced || [...shows.values()].some(s=>s.mode==='auto' ||
      s.shareHistory && !data.shareHistory || s.reviewConsent && !data.reviewConsent);
    const grants=grantList(data,plan);
    for (const [account,grant] of grants) {
      const s=shows.get(account),old=scopeOf(s);
      if (approvalNeeded(grant,s).length) return false;
      if (old.projectIds.length!==grant.projectIds.length || old.allowEnable!==grant.allowEnable || old.allowPause!==grant.allowPause ||
          s.shareHistory && !data.shareHistory || s.reviewConsent && !data.reviewConsent) reduced=true;
    }
    return reduced;
  }
  assertRevision(context,data) {
    if (data.expectedRevision!==context.summary.revision) bad('排期或本场 AI 权限已更新，请刷新后重新确认',409);
    if (context.policyV1 && data.mode==='auto' && !Object.hasOwn(data,'policyV1') && !this.isLocalDowngrade(context,data))
      bad('当前托管已配置整场策略，请刷新并重新确认完整策略',409);
  }
  hasPending(planId,except=null) {
    return this.engine.managedActions?.hasPending(planId,except) || !!this.db.prepare(`SELECT 1 FROM shows s JOIN operations o ON o.sid=s.id
      WHERE json_extract(s.config,'$.planId')=? AND o.status IN ('queued','running','uncertain') AND o.id IS NOT ? LIMIT 1`).get(planId,except);
  }
  assertIndependentAuto(planId) {
    if (typeof planId!=='string') return;
    if (this.engine.shutdownPlans?.active(planId)) bad('本排期正在逐户关停，请在完成后重新核实授权',409);
    const saved=this.latestPolicy.get(planId.toLowerCase());
    if (saved && saved.policy!=='null') bad('本排期已配置整场托管策略，请在直播投流台按整场确认授权',409);
  }
  policyMatches(s) {
    if (!s.planId) return !s.policyV1;
    const saved=this.latestPolicy.get(s.planId.toLowerCase());
    if (!saved || saved.policy==='null') return !s.policyV1;
    return s.planAiMember===true && s.policyGeneration===saved.generation && s.policyConfirmedAt===saved.confirmed_at &&
      JSON.stringify(s.policyV1)===saved.policy;
  }
  checkWriters(planId,grants,exceptId=null) {
    const writes=[...grants.values()].filter(grant=>grant.projectIds.length || grant.actionGrants?.length).map(grant=>grant.accountId);
    if (!writes.length) return;
    for (const id of writes) if (this.engine.managedActions?.accountConflict(id) || this.engine.shutdownPlans?.accountActive(id))
      bad('投放户 '+id+' 已有未决调控或正在整场关停，请核实后重试',409);
    const stale=this.db.prepare(`SELECT s.config->>'$.accountId' AS accountId FROM managed_ledger_revocations q JOIN shows s ON s.id=q.sid
      WHERE s.config->>'$.accountId' IN (SELECT value FROM json_each(?)) AND s.id IS NOT ?
        AND (? IS NULL OR s.config->>'$.planId' IS NOT ? OR s.status<>'running') LIMIT 1`).get(JSON.stringify(writes),exceptId,planId,planId);
    if (stale) bad('户 '+stale.accountId+' 上一场账本撤权未完成，请先核实原版本',409);
    const conflict=this.db.prepare(`SELECT json_extract(s.config,'$.accountId') AS accountId FROM shows s
      WHERE json_extract(s.config,'$.accountId') IN (SELECT value FROM json_each(?))
        AND s.id IS NOT ? AND (? IS NULL OR json_extract(s.config,'$.planId') IS NOT ? OR s.status<>'running')
        AND ((s.status IN ('running','closing','ending') AND
           (json_array_length(s.config,'$.projectIds')>0 OR json_array_length(s.config,'$.observedProjectIds')>0 OR json_extract(s.config,'$.heldPlanProjects')=1))
           OR EXISTS(SELECT 1 FROM operations o WHERE o.sid=s.id AND o.status IN ('queued','running','uncertain')))
      LIMIT 1`).get(JSON.stringify(writes),exceptId,planId,planId);
    if (conflict) bad('投放户 '+conflict.accountId+' 已由其他场次管理或仍有待核指令，请交接后再授权托管',409);
  }
  apply(id,data,candidates=new Map()) {
    let affected=[];
    transaction(this.db,()=>{
      const plan=this.need(id),context=this.contexts([plan]).get(plan.id);
      this.assertRevision(context,data);
      const {mode}=data;
      if (!['observe','suggest','auto'].includes(mode) || !consent(data.shareHistory) || !consent(data.reviewConsent)) bad('本场模式或分析授权格式无效');
      const grants=grantList(data,plan);
      const guidance=this.guidance.changes(context,data);
      if (mode==='observe') {
        affected=this.releaseMembers(context,{reason:'本场已关闭 AI',preserveShutdown:this.engine.shutdownPlans.active(plan.id)});
        return;
      }
      if (this.engine.shutdownPlans?.active(plan.id)) bad('本场正在逐户核验关停，暂不能重新授权',409);
      const downgrade=this.isLocalDowngrade(context,data),now=this.engine.clock();
      if (!downgrade && !context.summary.canConfigure) bad('本场 AI 授权尚未开放或已到排期结束时间',409);
      if (data.backgroundConsent!==true || (!downgrade && !this.engine.model())) bad('请先连接模型并授权本场全部投放户后台分析');
      const goal=data.goal??context.goal;
      if (goal!==context.goal && !permittedBusinessText(goal)) bad('经营目标不能使用未获准的账务口径');
      if (typeof goal!=='string' || !goal.trim() || goal.length>180 || /[\p{C}\p{Z}]/u.test(goal.trim().replaceAll(' ',''))) bad('请填写单行经营目标（最多 180 个可打印字符）');
      const policyV1=policyForRequest(context,data);
      if (policyV1?.sharePlanSummary && plan.company!==this.engine.fusion.company)
        bad('本排期与工作区的公司归属不一致，无法授予跨户分享',403);
      const changed=JSON.stringify(policyV1)!==JSON.stringify(context.policyV1);
      const policyGeneration=changed?context.generation+1:context.policyGeneration;
      const policyConfirmedAt=changed?now:context.policyConfirmedAt;
      const snapshot={policyV1,policyGeneration,policyConfirmedAt};
      if (changed) {
        this.engine.managedActions?.assertPolicyChange(plan.id,context.policyV1,policyV1);
        const encoded=JSON.stringify(policyV1),digest=createHash('sha256').update(encoded).digest('hex');
        this.db.prepare('INSERT INTO plan_policy_versions(plan_id,generation,confirmed_at,policy,digest) VALUES(?,?,?,?,?)')
          .run(plan.id,policyGeneration,now,encoded,digest);
      }
      if (!downgrade) this.checkWriters(plan.id,grants);
      for (const accountId of plan.accountIds) {
        const s=context.shows.get(accountId),grant=grants.get(accountId);
        if (s?.sampleSource==='api' && mode==='auto') bad('投放户 '+accountId+' 已有纯 API 监控，请先交接原监控，再启用全场托管',409);
        if (!downgrade && s && !s.planAiMember && !s.dualSource) bad('投放户 '+accountId+' 已有旧版独立监控，请先交接原监控再启用全场 AI',409);
        if (!grant || downgrade) continue;
        const current=this.candidateRows(plan,accountId,s,this.engine.clock());
        const verified=new Set((candidates.get(accountId)??[]).map(item=>item.id));
        if (approvalNeeded(grant,s).some(pid=>!current.has(pid) || !verified.has(pid))) bad('户 '+accountId+' 的可托管项目已变化，请等待最新采样后重新选择',409);
      }
      for (const accountId of plan.accountIds) {
        const s=context.shows.get(accountId),grant=grants.get(accountId)??scopeOf(s);
        const guidanceUpdate={};
        if (guidance.has(accountId)) {
          const version=context.generation+1,card=guidance.get(accountId);
          this.guidance.record(plan.id,accountId,version,now,goal.trim(),card);
          guidanceUpdate.guidanceVersion=card===null?null:version;
        }
        const options={mode,backgroundConsent:true,shareHistory:data.shareHistory===true,reviewConsent:data.reviewConsent===true,
          goal:goal.trim(),allowEnable:grant.allowEnable,allowPause:grant.allowPause,projectIds:grant.projectIds};
        const extra=mode==='auto'?(policyV1?.extraGrants??[]).filter(g=>g.accountId===accountId):[];
        if (!downgrade && extra.some(g=>g.expiresAt<=now)) bad('户 '+accountId+' 有已过期的细粒度许可，请移除后重新确认');
        const observed=[...new Set([...(downgrade && s && !s.planAiMember?s.projectIds:grant.projectIds),...extra.map(g=>g.projectId)])];
        if (observed.length>100) bad('每户观测与动作合计最多绑定 100 个智擎项目');
        if (!s) {
          this.engine.start({...options,anchor:plan.anchor,accountId,planId:plan.id,timeZone:'Asia/Shanghai',
            sampleSource:'browser',dualSource:true,intervalSec:10,stopAtPlanEnd:true},{planAiMember:true,snapshot:{...snapshot,...guidanceUpdate,...(extra.length && {observedProjectIds:observed})}});
          continue;
        }
        // A local downgrade only withdraws permissions. Preserve the exact previously
        // armed review model and old manual/standalone session configuration.
        const config=downgrade?{shareHistory:options.shareHistory,manualRevision:s.manualRevision??s.revision,
          ...(mode==='auto' && {...(s.planAiMember && {projectIds:grant.projectIds}),automaticProjectIds:grant.projectIds,allowPause:grant.allowPause,allowEnable:grant.allowEnable})}:
          {...options,planAiMember:true,stopAtPlanEnd:true,automaticProjectIds:grant.projectIds,aiOff:false,
          heldPlanProjects:Boolean(s.heldPlanProjects || s.projectIds.length || grant.projectIds.length)};
        if (extra.length || s.observedProjectIds) config.observedProjectIds=extra.length?observed:null;
        delete config.mode;delete config.backgroundConsent;delete config.reviewConsent;
        if (mode==='auto' && s.mode!=='auto') config.managedFrom=now;
        Object.assign(config,guidanceUpdate);
        if (policyGeneration!==null) Object.assign(config,{policyGeneration,policyConfirmedAt});
        // JSON merge patch would keep omitted old thresholds and drop an explicit null lag.
        this.db.prepare("UPDATE shows SET mode=?,config=json_set(json_patch(config,?),'$.policyV1',json(?)),revision=revision+1 WHERE id=?")
          .run(mode,JSON.stringify(config),JSON.stringify(policyV1),s.id);
        if (!options.reviewConsent) this.engine.reviews.cancel(s.id);
        else if (!downgrade) this.engine.reviews.authorize(s.id,this.engine.model(),this.engine.reasoningEffort());
        this.skipQueued(s.id,mode==='suggest'?'本场已转为监控':'本场托管授权版本已更新');
        this.engine.fusion.grant(this.engine.need(s.id));
        affected.push(s.id);
      }
      this.bump.run(plan.id,goal.trim());
    });
    this.invalidate(affected);
    return this.detail(this.need(id),undefined,candidates);
  }
  skipQueued(id,reason) {
    for (const op of this.db.prepare("SELECT id FROM operations WHERE sid=? AND source='auto' AND status='queued'").all(id)) {
      this.db.prepare("UPDATE operations SET status='skipped',note=? WHERE id=?").run(reason,op.id);
      appendOperationEvent(this.db,op.id,this.engine.clock(),'result','skipped',reason);
    }
  }
  handoffMembers(context,{keepReview}) {
    if (!this.db.isTransaction || typeof keepReview!=='boolean') bad('人工交接需在事务中明确是否保留原预约');
    return this.releaseMembers(context,{keepReview,reason:'本场已转交人工，普通托管权限已撤回'});
  }
  releaseMembers(context,{expired=false,keepReview=expired,preserveShutdown=false,reason='本场 AI 授权已结束'}={}) {
    const {plan,shows,goal}=context;
    settleBusinessSharing(this.db,plan.id,expired===true,this.engine.clock());
    if (!preserveShutdown) this.bump.run(plan.id,goal);
    for (const s of shows.values()) {
      // Existing sessions can keep their manual monitoring and handback.
      const status=s.planAiMember?'ending':'running';
      this.db.prepare(`UPDATE shows SET status=?,mode='observe',revision=revision+1,
        config=json_patch(json_set(config,'$.manualRevision',coalesce(json_extract(config,'$.manualRevision'),revision)),?),
        blocked=CASE WHEN ?='ending' THEN NULL ELSE blocked END WHERE id=?`)
        .run(status,JSON.stringify({aiOff:!expired && !(keepReview && s.reviewConsent),aiOffRevision:s.revision+1,shareHistory:false}),status,s.id);
      if (!keepReview) this.engine.reviews.cancel(s.id);
      this.db.prepare("UPDATE samples SET analysis='skipped',note=? WHERE sid=? AND analysis IN ('pending','running')").run(reason,s.id);
      this.skipQueued(s.id,reason);
    }
    const ids=[...shows.values()].map(s=>s.id);
    if (!keepReview) {
      const frozen=new Set(preserveShutdown?this.db.prepare(`SELECT m.sid FROM plan_shutdowns b JOIN plan_shutdown_members m ON b.id=m.close_id
        JOIN shows s ON s.id=m.sid WHERE b.plan_id=? AND b.finished_at IS NULL AND m.close_id=s.config->>'$.shutdownId'`).all(plan.id).map(r=>r.sid):[]);
      for (const sid of new Set([...context.reviews.map(r=>r.id),...frozen])) {
        this.engine.reviews.cancel(sid);
        if (frozen.has(sid)) {
          // Ordinary AI consent can end while a separately confirmed close still holds its original version.
          this.db.prepare("UPDATE shows SET config=json_set(config,'$.aiOff',json('true'),'$.shareHistory',json('false'),'$.aiOffRevision',revision) WHERE id=?").run(sid);
        } else {
          this.db.prepare("UPDATE shows SET config=json_set(config,'$.aiOff',json('true'),'$.aiOffRevision',revision+1),revision=revision+1 WHERE id=?").run(sid);
        }
        ids.push(sid);
      }
    }
    return ids;
  }
  invalidate(ids) {
    for (const sessionId of ids) {
      this.engine.abortAnalysis({sessionId});
      this.engine.onPlanAiChange?.(sessionId);
    }
    this.engine.invalidateSwitches();
  }
  release(id,options) {
    const release=()=>{
      const plan=this.need(id),context=this.contexts([plan]).get(plan.id),preserveShutdown=this.engine.shutdownPlans.active(id);
      if (![...context.shows.values()].some(s=>s.planAiMember) && (!preserveShutdown || options?.expired)) return [];
      return this.releaseMembers(context,{...options,preserveShutdown});
    };
    const ids=this.db.isTransaction?release():transaction(this.db,release);
    if (ids.length) this.invalidate(ids);
  }
}

export {grantList as planGrants};
