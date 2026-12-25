import {assetDay,assetRoundScope,checkAssetIdentity,modelMaterialObjects} from './material-actions.mjs';
import {rate,compareRates,isId} from './managed-action-policy.mjs';
import {readScheduledTaskEvidence} from './scheduled-inventory.mjs';
import {evidenceLifetimeMs} from './analysis-evidence.mjs';
import {knownPremiumStatus} from '../../support/oceanengine-ad-monitor-egolite-02e/scripts/premium-action-page.mjs';

const no=text=>{throw Object.assign(new Error(text),{status:409});};
const integer=n=>Number.isSafeInteger(n) && n>=0;
const text=(s,max)=>typeof s==='string' && s.trim()===s && !!s && s.length<=max;
function selectedAudience(v) {
  if (!v || Array.isArray(v) || typeof v!=='object' || Object.keys(v).length!==3) no('任务人群维度不完整');
  let size=0;
  const selected=Object.fromEntries(['regions','genders','ages'].map(k=>{
    const a=v[k];
    if (!Array.isArray(a) || a.length>256 || !a.every(s=>text(s,180)) || new Set(a).size!==a.length)
      no('任务人群选项不清或重复');
    size+=a.reduce((n,s)=>n+s.length,0);
    return [k,[...a].sort()];
  }));
  if (!size || size>4096) no('未取得可核实的完整人群选项');
  return selected;
}

function scopeRows(frame,scope,life) {
  if (!frame || frame.accountId!==scope.accountId || (frame.planId!==undefined && frame.planId!==scope.planId) ||
      !integer(frame.readAt) || !integer(frame.startedAt) || frame.startedAt>frame.readAt || frame.readAt>scope.now ||
      scope.now-frame.startedAt>=life || frame.statDate!==assetDay(scope.now) || assetDay(frame.startedAt)!==frame.statDate)
    no('任务盘点的户号、日期或时效不符');
  const rows=frame.projects?.filter(p=>p.id===scope.projectId);
  if (rows?.length!==1 || rows[0].targetTaskComplete!==true || !Array.isArray(rows[0].targetTasks) ||
      (rows[0].targetTaskCount!==undefined && rows[0].targetTaskCount!==rows[0].targetTasks.length))
    no('目标父项目的任务清单未读全或归属不唯一');
  if (rows[0].continuityFrom!==undefined && (!integer(rows[0].continuityFrom) || rows[0].continuityFrom>frame.readAt))
    no('任务清单连续起点无效');
  const seen=new Set();
  for (const t of rows[0].targetTasks) {
    if (!isId(t.id) || t.projectId!==scope.projectId || seen.has(t.id)) no('任务 ID 重复或未绑定已核实的父项目');
    seen.add(t.id);
  }
  return rows[0];
}

function quotedTaskFen(parentBidFen,percentage) {
  const [whole,fraction='']=rate(percentage).split('.');
  const divisor=100n * 10n**BigInt(fraction.length);
  const exact=BigInt(parentBidFen)*(divisor+BigInt(whole+fraction));
  const fen=(exact+divisor/2n)/divisor;
  if (fen>BigInt(Number.MAX_SAFE_INTEGER)) no('按父价计算的任务出价超出金额安全范围');
  return Number(fen);
}

function taskSettings(task) {
  if (typeof task.enabled!=='boolean' || !knownPremiumStatus(task.status) || !text(task.name,180)) no('任务开关、状态或名称不明');
  const d=task.detail;
  if (!d || !['percent','absolute'].includes(d.pricingMode) || !integer(d.parentBidFen) || !integer(d.taskBidFen) ||
      d.parentBidFen<=0 || d.taskBidFen<=0 || d.enabled!==undefined && d.enabled!==task.enabled ||
      d.status!==undefined && d.status!==task.status) no('任务详情、父项目出价、任务价或任务状态未核实');
  if (d.pricingMode==='percent') {
    if (quotedTaskFen(d.parentBidFen,d.rate)!==d.taskBidFen) no('平台任务价与父价、百分比计算结果不符');
  } else if (d.rate!=null) no('绝对值与百分比单位冲突');
  return {taskId:task.id,name:task.name,status:task.status,enabled:task.enabled,pricingMode:d.pricingMode,
    rate:d.rate??null,parentBidFen:d.parentBidFen,taskBidFen:d.taskBidFen,audience:selectedAudience(d.audience),
    ...(d.budget!==undefined && {budget:d.budget})};
}

export function premiumImpactFromFrame(frame,scope,expectedParentBidFen) {
  try {
    if (!isId(scope.projectId) || !isId(scope.accountId) || !integer(scope.now) || !integer(expectedParentBidFen) ||
        expectedParentBidFen<=0) no('父项目或预期出价无效');
    const project=scopeRows(frame,scope,60000);
    const tasks=project.targetTasks.map(taskSettings);
    if (tasks.some(t=>t.parentBidFen!==expectedParentBidFen)) no('关联任务详情中的父出价已变化，须重新核验');
    return {complete:true,accountId:scope.accountId,projectId:scope.projectId,startedAt:frame.startedAt,readAt:frame.readAt,continuityFrom:project.continuityFrom??frame.readAt,tasks};
  } catch(error) {
    return {complete:false,accountId:scope.accountId,projectId:scope.projectId,readAt:null,tasks:[],issue:error.message};
  }
}

export function readPremiumImpact(db,scope,expectedParentBidFen) {
  const frames=readScheduledTaskEvidence(db,scope);
  return premiumImpactFromFrame(frames.at(-1),scope,expectedParentBidFen);
}

export function premiumEvidenceFromFrames(frames,scope,a) {
  checkAssetIdentity(scope,a,['premiumSwitch','premiumRate']);
  if (a.kind==='premiumRate' && !compareRates(a.expectedRate,a.targetRate)) no('须明确不同的溢价百分比原值、目标值');
  if (!Array.isArray(frames) || frames.length!==2) no('缺少本排期内两次连续的已核实任务盘点');
  const [left,right]=frames;
  if (!(left.readAt<right.readAt && left.readAt<=right.startedAt)) no('两次任务盘点的时间重复或重叠');
  const readings=frames.map(frame=>{
    const p=scopeRows(frame,{...scope,projectId:a.projectId},evidenceLifetimeMs);
    const row=p.targetTasks.find(item=>item.id===a.taskId);
    if (!row) no('原任务未在该父项目的两轮盘点中唯一命中');
    if (frame.projects.some(other=>other.id!==p.id && other.targetTasks?.some(t=>t.id===row.id)))
      no('同一任务 ID 出现在多个父项目，归属待核');
    return {...taskSettings(row),projectPage:p.page,taskPage:row.page,continuityFrom:p.continuityFrom??frame.readAt};
  });
  const same=(x,y)=>JSON.stringify(x)===JSON.stringify(y);
  for (const key of ['name','status','enabled','pricingMode','rate','parentBidFen','taskBidFen','audience','budget'])
    if (!same(readings[0][key],readings[1][key])) no('任务状态、人群、父价、任务价或计价方式在两轮间变化');
  const current=readings[1], observed=a.kind==='premiumRate'?current.rate:current.enabled;
  if (a.kind==='premiumRate' && current.pricingMode!=='percent') no('仅支持已选百分比方式的溢价调整');
  if (observed!==(a.kind==='premiumRate'?a.expectedRate:a.expectedEnabled)) no('任务实测原值与提案不符');
  // This is the price at the proposed rate with the frozen parent bid. The
  // page separately reads its own calculated quote and the post-submit value.
  const projectedTaskBidFen=a.kind==='premiumRate'?quotedTaskFen(current.parentBidFen,a.targetRate):null;
  return {kind:a.kind,accountId:a.accountId,projectId:a.projectId,...current,observed,
    ...(projectedTaskBidFen!==null && {projectedTaskBidFen,deltaTaskBidFen:projectedTaskBidFen-current.taskBidFen}),
    refs:frames.map(f=>({source:'oceanengine-browser',accountId:f.accountId,projectId:a.projectId,taskId:a.taskId,startedAt:f.startedAt,readAt:f.readAt}))};
}

export function readPremiumEvidence(db,scope,a) {
  checkAssetIdentity(scope,a,['premiumSwitch','premiumRate']);
  const {cfg}=assetRoundScope(db,scope);
  const frames=readScheduledTaskEvidence(db,{...scope,projectId:a.projectId});
  if (Number.isSafeInteger(cfg.policyConfirmedAt) && frames.some(f=>f.startedAt<cfg.policyConfirmedAt))
    no('任务盘点早于本轮授权，请等候两次新观测');
  return premiumEvidenceFromFrames(frames,scope,a);
}

export {premiumPageAdapter} from '../../support/oceanengine-ad-monitor-egolite-02e/scripts/premium-action-page.mjs';

// Called only by the existing single-account fusion projection. A missing
// second observation can explain a gap, but cannot justify a typed action.
export function managedAssetObjects(db,s,current,now,readFrames=readScheduledTaskEvidence) {
  const max=12;
  if (!s?.planAiMember || s.aiOff || s.blocked || s.status!=='running' || !['suggest','auto'].includes(s.mode) ||
      !current || current.accountId!==s.accountId || current.source==='oceanengine-api' ||
      current.planId!=null && current.planId!==s.planId || s.company!=null && current.company!==s.company) return [];
  const scope={sessionId:s.id,accountId:s.accountId,planId:s.planId,revision:s.revision,roundId:current.id,now};
  let bound;
  try {bound=assetRoundScope(db,scope);} catch {return [];}
  if (bound.owner!==current.company) return [];
  const cfg=bound.cfg, observed=cfg.observedProjectIds??cfg.projectIds??[];
  if (!Array.isArray(observed) || !observed.every(isId)) return [];
  const allowed=new Set(observed), extras=(cfg.policyV1?.extraGrants??[]).filter(g=>g.accountId===scope.accountId &&
    g.edition==='standard' && integer(g.expiresAt) && g.expiresAt>now && allowed.has(g.projectId));
  const configured=new Set(extras.filter(g=>['premiumSwitch','premiumRate'].includes(g.kind))
    .map(g=>g.projectId+'/'+g.taskId));
  let materials=[];
  try {materials=modelMaterialObjects(db,scope,bound,max).filter(x=>allowed.has(x.projectId));} catch {/* no material proof */}
  if (!allowed.size) return materials;
  let frames;
  try {frames=readFrames(db,scope);} catch {return materials;}
  if (!Array.isArray(frames) || !frames.length || frames.length>2 || frames.some(f=>f.accountId!==scope.accountId ||
      (f.company!==undefined && f.company!==bound.owner) || !Array.isArray(f.projects))) return materials;
  const last=frames.at(-1),previous=frames.length===2?frames[0]:null,byParent=frames.map(f=>{
    const map=new Map();
    for(const p of f.projects) if(allowed.has(p.id)) map.set(p.id,map.has(p.id)?null:p);
    return map;
  });
  const selected=[],others=[];
  // Avoid charging the per-call cost of snapshot projection to every observed
  // task. The private store already bounded these two snapshots at ingestion.
  for(const pid of allowed) {
    const p=byParent.at(-1).get(pid);
    if(!p) continue;
    let stableList, priorTasks=new Map();
    try {
      scopeRows({...last,projects:[p]},{...scope,projectId:pid},evidenceLifetimeMs);
      const pp=previous && byParent[0].get(pid);
      if (pp && previous.readAt<last.readAt && previous.readAt<=last.startedAt &&
          (!integer(cfg.policyConfirmedAt) || previous.startedAt>=cfg.policyConfirmedAt)) {
        scopeRows({...previous,projects:[pp]},{...scope,projectId:pid},evidenceLifetimeMs);
        priorTasks=new Map(pp.targetTasks.map(t=>[t.id,t]));stableList=true;
      }
    } catch {continue;}
    for(const t of p.targetTasks) {
      const dst=configured.has(pid+'/'+t.id)?selected:others;
      if (dst.length>=max || !isId(t.id) || typeof t.enabled!=='boolean') continue;
      let old,details;
      try {details=taskSettings(t);} catch {/* possible read-only row */}
      try {if(stableList && priorTasks.has(t.id)) old=taskSettings(priorTasks.get(t.id));} catch {/* one detail missing */}
      const stable=!!(details && old && JSON.stringify(details)===JSON.stringify(old));
      // The few established status labels convey platform state separately
      // from the switch. Unknown annotation text is not sent to the model.
      const state=['进行中','未生效','已生效','未开始','已暂停','已结束','投放中','已关闭','待生效'].includes(t.status)?t.status:null;
      const refs=(stable?[previous,last]:[last]).map(f=>({source:'oceanengine-browser',accountId:scope.accountId,
        projectId:pid,taskId:t.id,startedAt:f.startedAt,readAt:f.readAt}));
      dst.push({kind:'premium',projectId:pid,taskId:t.id,enabled:t.enabled,status:state,stable,readOnly:!stable,refs,
        ...(details && {pricingMode:details.pricingMode,rate:details.rate,parentBidFen:details.parentBidFen,taskBidFen:details.taskBidFen})});
    }
  }
  return [...selected,...materials,...others].slice(0,max);
}
