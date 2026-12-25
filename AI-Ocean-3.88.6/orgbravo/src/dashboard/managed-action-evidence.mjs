import {readAmountEvidence,validateAmountEvidence,validateAmountAction,bidImpact} from './amount-actions.mjs';
import {readMaterialEvidence} from './material-actions.mjs';
import {readPremiumEvidence,readPremiumImpact} from './premium-actions.mjs';
import {evidenceLifetimeMs} from './analysis-evidence.mjs';
import {createInventoryLifetimeMs} from './create-premium-model.mjs';
import {compareRates,fail,grantIdentity,isCount,targetOf} from './managed-action-policy.mjs';
import {hash,checkHeldAllocation,pending} from './managed-action-store.mjs';

const no=(text)=>fail(text,409);
const beijing=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const sample=r=>r && {...JSON.parse(r.data),id:r.id,at:r.at};
export function modelRound(db,s,id) {
  const r=db.prepare('SELECT * FROM samples WHERE sid=? AND id=? AND rev=? AND packet IS NULL').get(s.id,id,s.revision);
  if (!r) no('本场该轮尚未完成，或已被更新的授权取代');
  const p=sample(r);
  if (p.accountId!==s.accountId || p.planId!=null && p.planId!==s.planId || p.source==='oceanengine-api' ||
      p.metricsEdition!==undefined && p.metricsEdition!=='standard') no('原轮次的账户、排期、版别或数据来源不符');
  return p;
}
const isMoney=k=>k==='budget' || k==='bid';
function project(p,pid) {
  const rows=(p.source==='oceanengine-browser'?p.browserEditions?.standard?.projects:p.projects)??[];
  const found=rows.filter(r=>r.id===pid && r.entityType!=='unit' && (!r.edition || r.edition==='standard'));
  if (found.length!==1) no('本户实测没有唯一匹配的智擎项目');
  return found[0];
}
function standard(p) {
  if (p?.reportEdition==='both' && p.metricsEdition==='standard' && p.browserEditions?.standard)
    return {...p,reportEdition:'standard'};
  return p;
}
export function draftEvidence(engine,s,proposal,plan,now) {
  if (s.status!=='running' || s.aiOff || s.blocked || !['suggest','auto'].includes(s.mode) ||
      !s.planAiMember || s.planId!==plan.id || !plan.accountIds.includes(s.accountId) || !engine.captureAllowed(s)) no('本场当前无法试填');
  const p=modelRound(engine.db,s,proposal.round_id),row=engine.db.prepare(
    'SELECT * FROM samples WHERE sid=? ORDER BY at DESC,rowid DESC LIMIT 1').get(s.id),last=sample(row);
  const platformAt=last?.browserEditions?.standard?.platformAt??last?.platformAt;
  if (!last || row.packet!==null || row.rev!==s.revision || p.company!==plan.company || last.company!==p.company || last.accountId!==s.accountId ||
      last.planId!=null && last.planId!==plan.id || last.statDate!==beijing.format(now) ||
      !isCount(platformAt) || platformAt>now || now-platformAt>evidenceLifetimeMs ||
      !isCount(last.at) || now<last.at || now-last.at>=60_000 || p.statDate!==last.statDate ||
      (last.id!==p.id && (!p.evidenceRoundId || last.evidenceRoundId!==p.evidenceRoundId ||
        !p.browserEvidenceDigest || p.browserEvidenceDigest!==last.browserEvidenceDigest))) no('用于试填的户号、日期、原值证据已更新或过期');
  const a=JSON.parse(proposal.action);
  if (!isMoney(a.kind)) no('此提案没有金额试填入口');
  const measured=readAmountEvidence(a,standard(last));
  if (readAmountEvidence(a,standard(p)).expectedFen!==a.expectedFen || measured.expectedFen!==a.expectedFen) no('实测原金额与提案不一致');
  return measured;
}
export function collectEvidence(engine,s,roundId,a,plan,now) {
  const current=modelRound(engine.db,s,roundId);
  if (current.company!==plan.company) no('原始浏览器读取不属于当前公司');
  const parent=project(current,a.projectId);
  if (typeof parent.enabled!=='boolean' || !engine.fusion.canAct(s,{round_id:roundId,pid:a.projectId,expected:Number(parent.enabled),
      desired:Number(['increase','enable','create'].includes(a.direction))}))
    no('缺少本户本项目的新鲜双源与两个连续的原始浏览器观测');
  const {basis,previous}=engine.fusion.pair(s,current);
  if (!basis || !previous || !basis.id || !previous.id || basis.company!==current.company || previous.company!==current.company)
    no('原始比较窗口与本场主体不符');
  const claim=engine.fusion.claims.get(roundId);
  if (!isCount(claim?.api_at) || now<claim.api_at || now>=claim.api_at+60000) no('本轮 API 证据已过期');
  const scope={planId:plan.id,accountId:s.accountId,sessionId:s.id,revision:s.revision,roundId,now};
  const evidence={roundId,evidenceRoundId:current.evidenceRoundId??basis.id,previousId:previous.id,apiAt:claim.api_at,
    expectedEnabled:parent.enabled,expiresAt:Math.min(Date.parse(plan.endsAt),claim.api_at+60000,current.at+60000)};
  if (isMoney(a.kind)) {
    Object.assign(evidence,validateAmountEvidence(a,standard(basis),standard(previous)));
    if (a.kind==='bid') {
      if (!evidence.bidTerms) no('缺少本户两轮一致的出价优化目标、计价口径及步长，当前仅可草稿');
      const impact=readPremiumImpact(engine.db,{...scope,projectId:a.projectId},a.expectedFen);
      evidence.premiumImpact=impact;
      evidence.bidEffects=bidImpact(a,impact,now);
      evidence.expiresAt=Math.min(evidence.expiresAt,impact.startedAt+60000);
    }
  } else if (a.kind!=='createPremium') {
    const asset=a.kind==='materialSwitch'?readMaterialEvidence(engine.db,scope,a):readPremiumEvidence(engine.db,scope,a);
    if (asset?.accountId!==s.accountId || asset.projectId!==a.projectId || asset.observed!==targetOf(a).expected ||
        (a.kind==='materialSwitch'?asset.materialId!==a.materialId:asset.taskId!==a.taskId)) no('子对象实测原值或归属不符');
    if (a.kind==='materialSwitch' && a.direction==='enable' && !asset.stopReason) no('素材停投原因待核，不能恢复');
    evidence.assetEvidence=asset;
    if (a.kind!=='materialSwitch') evidence.expiresAt=Math.min(evidence.expiresAt,...asset.refs.map(r=>r.startedAt+evidenceLifetimeMs));
  } else {
    if (a.before?.complete!==true || a.before.accountId!==s.accountId || a.before.projectId!==a.projectId ||
        !isCount(a.before.readAt) || a.before.readAt>now || now-a.before.readAt>=createInventoryLifetimeMs) no('创建前的完整父项目任务清单已过期或待补');
    evidence.expiresAt=Math.min(evidence.expiresAt,a.before.readAt+createInventoryLifetimeMs);
  }
  if (now>=evidence.expiresAt) no('提案证据已到期，须按新观测重提');
  return evidence;
}
export function grantAndLimits(db,s,a,plan,now,exceptId) {
  const {extraGrants=[],budgetAllocation}=s.policyV1??{};
  const identity=grantIdentity({...a,...targetOf(a)}),g=extraGrants.find(row=>grantIdentity(row)===identity);
  if (!g || g.edition!=='standard' || g.expiresAt<=now) no('本场未授权此动作、对象、方向或授权已到期');
  const child=a.materialId??a.taskId??a.templateDigest??'';
  const {n,last,delta}=db.prepare(`SELECT count(*) AS n,max(coalesce(dispatched_at,at)) AS last,coalesce(sum(delta_fen),0) AS delta
    FROM managed_actions WHERE plan_id=? AND account_id=? AND project_id=? AND kind=? AND child_id=? AND id IS NOT ? AND
    (status IN ${pending} OR dispatched_at IS NOT NULL OR status='verified')`).get(plan.id,s.accountId,a.projectId,a.kind,child,exceptId??null);
  if (!isCount(n) || !isCount(delta) || n>=g.maxCount || last!==null && (last>now || now-last<g.cooldownSec*1000))
    no('本场动作累计次数、变化额或冷却尚不允许本次操作');
  if (isMoney(a.kind)) {
    validateAmountAction(a,g,{count:n,lastAt:last,totalDeltaFen:delta,endsAt:Date.parse(plan.endsAt)},now);
    if (a.kind==='budget') {
      if (!budgetAllocation) no('缺少本户及整场预算分配');
      checkHeldAllocation(db,plan.id,s.policyV1);
    }
  } else if (a.kind==='premiumRate' && (compareRates(a.targetRate,g.minRate)<0 || compareRates(a.targetRate,g.maxRate)>0))
    no('目标溢价不在本次授权范围');
  return g;
}
// A successful inventory read every ten seconds advances its reference time. The
// originating observation and its deadline stay frozen. Require positive proof
// that the settings stayed identical across *every* intervening accepted read.
export function sameEvidence(before,now) {
  if (hash(before)===hash(now)) return true;
  const key=before.premiumImpact?'premiumImpact':['premiumRate','premiumSwitch'].includes(before.assetEvidence?.kind)?'assetEvidence':null;
  if (!key || !now[key]) return false;
  const {expiresAt:oldEnd,[key]:old,...oldFrame}=before,{expiresAt:newEnd,[key]:fresh,...newFrame}=now;
  const sorted=items=>items.toSorted((a,b)=>a.taskId.localeCompare(b.taskId,'en'));
  if (key==='premiumImpact') for(const frame of [oldFrame,newFrame]) if(Array.isArray(frame.bidEffects)) frame.bidEffects=sorted(frame.bidEffects);
  if (newEnd<oldEnd || hash(oldFrame)!==hash(newFrame)) return false;
  // Page numbers are navigation hints. The authoritative complete parent and
  // child IDs, settings and coverage must still match and remain continuous.
  const {readAt:oldAt,refs:oldRefs,startedAt:_os,continuityFrom:_oc,projectPage:_op,taskPage:_ot,...oldValues}=old;
  const {readAt:newAt,refs:newRefs,startedAt:_ns,continuityFrom:since,projectPage:_np,taskPage:_nt,...newValues}=fresh;
  if (key==='premiumImpact') for(const values of [oldValues,newValues]) if(Array.isArray(values.tasks)) values.tasks=sorted(values.tasks);
  if (Array.isArray(oldRefs)!==Array.isArray(newRefs)) return false;
  if(hash(oldValues)!==hash(newValues)) return false;
  const at=oldAt??oldRefs?.at(-1)?.readAt,next=newAt??newRefs?.at(-1)?.readAt;
  if(!isCount(at) || !isCount(next) || next<at) return false;
  if(newRefs && (!Array.isArray(newRefs) || newRefs.length!==2 || !newRefs.every(x=>x?.source==='oceanengine-browser' &&
    x.accountId===fresh.accountId && x.projectId===fresh.projectId && x.taskId===fresh.taskId && isCount(x.readAt) && isCount(x.startedAt) &&
    x.startedAt<=x.readAt) || newRefs[0].readAt>newRefs[1].startedAt || newRefs[0].readAt===newRefs[1].readAt)) return false;
  if (isCount(since)) return since<=at;
  return !!oldRefs?.length && !!newRefs?.some(ref=>hash(ref)===hash(oldRefs.at(-1)));
}

