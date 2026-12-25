import {randomUUID} from 'node:crypto';
import {positionAmountProject} from '../../support/oceanengine-ad-monitor-egolite-02e/scripts/amount-project-page.mjs';
import {draftProjectAmount,finishOwnedAmount,readAmountFacts,refreshAmountList} from '../../support/oceanengine-ad-monitor-egolite-02e/scripts/project-amount.mjs';
import {ambiguousCentYuan} from '../observation/api-daily.mjs';

const integer=n=>Number.isSafeInteger(n) && n>=0;
const id=s=>typeof s==='string' && /^\d{1,180}$/u.test(s);
const fields=new Set(['budget','bid']);
const requireValue=(condition,note)=>{if(!condition) throw new Error(note);};
const maxFen=BigInt(Number.MAX_SAFE_INTEGER);
const beijingDay=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const identity=['accountId','projectId','edition','kind'];
const beijingMidnightAfter=at=>Date.parse(beijingDay.format(at)+'T00:00:00+08:00')+86400_000;

/** Yuan at Python and browser boundaries is a decimal string. Never round a third decimal. */
export function yuanToFen(raw) {
  const match=typeof raw==='string' && /^(\d{1,14})(?:\.(\d{1,2}))?$/u.exec(raw);
  requireValue(match,'需要精确到分的非负元金额');
  const amount=BigInt(match[1])*100n+BigInt((match[2]??'').padEnd(2,'0'));
  requireValue(amount<=maxFen,'金额超出安全整数分范围');
  return Number(amount);
}
export function fenToYuan(n) {
  requireValue(integer(n),'金额须为非负安全整数分');
  const fen=BigInt(n);
  return String(fen/100n)+'.'+String(fen%100n).padStart(2,'0');
}
export function observedFen(raw) {
  // The browser's project table parser emits a Number only for numeric yuan settings.
  if(typeof raw==='number' && Number.isFinite(raw) && raw>=0 && raw<ambiguousCentYuan)return yuanToFen(String(raw));
  const value=typeof raw==='string' && /^(\d{1,14}|\d{1,3}(?:,\d{3}){1,4})(\.\d{1,2})?\s*元$/u.exec(raw.trim());
  requireValue(value,'项目实测原值或元单位不明');
  return yuanToFen(value[1].replaceAll(',','')+(value[2]??''));
}
function amountScope(action) {
  requireValue(action?.edition==='standard' && fields.has(action.kind) && id(action.accountId) && id(action.projectId),
    '金额操作仅支持完整户号和智擎项目');
}
function amountProposal(action) {
  amountScope(action);
  requireValue(integer(action.expectedFen) && integer(action.targetFen) && action.effective==='now','需要整数分原值、目标值及立即生效的提案');
  const direction=action.targetFen===action.expectedFen?'unchanged':action.targetFen>action.expectedFen?'increase':'decrease';
  requireValue(action.direction===undefined || action.direction===direction,'提案方向与原值目标不符');
  return direction;
}
export function readAmountEvidence(action,round) {
  amountScope(action);
  const group=round?.browserEditions?.standard;
  requireValue(round && round.accountId===action.accountId && (round.source===undefined || round.source==='oceanengine-browser') &&
    (round.edition===undefined || ['standard','zhiqing'].includes(round.edition)) &&
    (round.metricsEdition===undefined || round.metricsEdition==='standard') &&
    (round.reportEdition===undefined || round.reportEdition==='standard' || round.reportEdition==='both' && group),
    '金额原值缺少本户智擎项目证据');
  requireValue(!round.browserEditions || group && (!group.status || ['ok','partial'].includes(group.status)) &&
    (group.accountId===undefined || group.accountId===action.accountId) &&
    (group.statDate===undefined || group.statDate===round.statDate) &&
    (group.edition===undefined || group.edition==='standard'),'缺少该户同日的智擎项目观测');
  const candidates=(group?.projects??round.projects)?.filter(row=>row.id===action.projectId);
  const row=candidates?.length===1 && candidates[0];
  requireValue(row && (row.entityType===undefined || row.entityType==='project') && (row.edition===undefined || row.edition==='standard') &&
    (row.projectId===undefined || row.projectId===action.projectId),'本轮没有唯一的智擎项目金额');
  const expectedFen=observedFen(row[action.kind]);
  let otherTerms;
  if(group && round.projects){
    const same=round.projects.filter(p=>p.id===action.projectId);
    requireValue(same.length<=1 && (!same.length || observedFen(same[0][action.kind])===expectedFen),'同轮智擎项目金额证据冲突');
    otherTerms=same[0]?.bidTerms;
  }
  let terms;
  if(action.kind==='bid' && row.bidTerms){
    try {
      const original=normalizeBidTerms(row.bidTerms);
      if(otherTerms==null || sameTerms(normalizeBidTerms(otherTerms),original))terms=original;
    } catch { /* A trial can still inspect the form. */ }
  }
  return {expectedFen,...(terms && {bidTerms:terms}),...(integer(row.projectPage) && row.projectPage>0 && {projectPage:row.projectPage})};
}
export function validateAmountEvidence(action,current,previous) {
  amountProposal(action);
  requireValue(typeof previous?.id==='string' && previous.id && typeof current?.id==='string' && current.id && current.id!==previous.id &&
    current.company===previous.company && current.planId===previous.planId && current.statDate===previous.statDate &&
    typeof current.statDate==='string' && /^\d{4}-\d{2}-\d{2}$/u.test(current.statDate) &&
    integer(previous.platformAt) && integer(current.platformAt) && current.platformAt>previous.platformAt &&
    beijingDay.format(current.platformAt)===current.statDate && beijingDay.format(previous.platformAt)===current.statDate,
  '金额原值需要同户、同日、两个不同平台时刻的浏览器实测');
  const a=readAmountEvidence(action,previous), b=readAmountEvidence(action,current);
  requireValue(a.expectedFen===b.expectedFen && b.expectedFen===action.expectedFen,'两轮实际金额与提案原值不一致');
  if(action.kind==='bid')requireValue(sameTerms(a.bidTerms,b.bidTerms) &&
    (!Object.hasOwn(action,'bidTerms') || sameTerms(action.bidTerms,b.bidTerms)),'两轮实测的优化目标、出价口径或步长缺失或变化');
  return b;
}
export function validateAmountAction(action,grant,usage,now) {
  const direction=amountProposal(action);
  requireValue(direction!=='unchanged' && grant && identity.every(key=>grant[key]===action[key]) &&
    grant.direction===direction, '金额字段、对象或方向未获授权');
  requireValue(integer(now) && integer(grant.expiresAt) && now<grant.expiresAt &&
    integer(usage?.endsAt) && now<usage.endsAt,'排期或金额授权已到期');
  requireValue(['minFen','maxFen','maxDeltaFen','maxTotalDeltaFen','maxCount','cooldownSec'].every(k=>integer(grant[k])) &&
    grant.minFen<=grant.maxFen,'金额范围、次数、冷却或累计变化授权不完整');
  const deltaFen=Math.abs(action.expectedFen-action.targetFen);
  requireValue(action.targetFen>=grant.minFen && action.targetFen<=grant.maxFen && deltaFen<=grant.maxDeltaFen,
    '目标金额或单次变化超出授权');
  requireValue(integer(usage.count) && integer(usage.totalDeltaFen) &&
    (usage.count===0?usage.lastAt===null && usage.totalDeltaFen===0:integer(usage.lastAt) && usage.lastAt<=now && usage.totalDeltaFen>0),
  '缺少本场次数、累计变化额或最近动作时间');
  requireValue(usage.count<grant.maxCount && deltaFen<=grant.maxTotalDeltaFen-usage.totalDeltaFen,
    '次数或累计变化额超出本场授权');
  requireValue(usage.lastAt===null || BigInt(now-usage.lastAt)>=BigInt(grant.cooldownSec)*1000n,'金额动作仍在冷却期');
  return {direction,deltaFen};
}
function raisedFen(base,rate) {
  const match=typeof rate==='string' && /^(0|[1-9]\d{0,13})(?:\.(\d{0,13}[1-9]))?$/u.exec(rate);
  requireValue(match,'关联任务增幅不是规范的非负百分数');
  const fraction=match[2]??'', unit=10n**BigInt(fraction.length)*100n;
  const amount=BigInt(base)*(unit+BigInt(match[1]+fraction));
  requireValue(amount%unit===0n && amount/unit<=maxFen,'任务价格需分以下舍入或超出精度，不能核清随动影响');
  return Number(amount/unit);
}
export function bidImpact(action,inventory,now) {
  amountScope(action);
  requireValue(action.kind==='bid' && integer(action.expectedFen) && integer(action.targetFen) && integer(now) &&
    inventory?.complete===true && integer(inventory.readAt) && now>=inventory.readAt && now-inventory.readAt<60_000 &&
    Array.isArray(inventory.tasks) && inventory.tasks.length<=20000 &&
    action.accountId===inventory.accountId && action.projectId===inventory.projectId && integer(inventory.startedAt) &&
    inventory.startedAt<=inventory.readAt && now-inventory.startedAt<60_000 && beijingDay.format(inventory.startedAt)===beijingDay.format(now),
    '关联溢价任务的完整范围、所属父项目或时效待核');
  const seen=new Set();
  return inventory.tasks.map(task=>{
    requireValue(id(task?.taskId) && !seen.has(task.taskId) && typeof task.enabled==='boolean' && typeof task.status==='string' &&
      task.status.trim() && (task.projectId==null || task.projectId===action.projectId) && task.parentBidFen===action.expectedFen &&
      integer(task.taskBidFen),'关联任务的 ID、状态、父价或任务价待核');
    seen.add(task.taskId);
    let newTaskFen;
    if(task.pricingMode==='percent') {
      requireValue(raisedFen(action.expectedFen,task.rate)===task.taskBidFen,'关联任务显示的实际出价与百分比及父价不符');
      newTaskFen=raisedFen(action.targetFen,task.rate);
    } else {
      requireValue(task.pricingMode==='absolute' && task.rate==null,'未知或冲突的关联任务计价方式');
      newTaskFen=task.taskBidFen;
    }
    // An off task's configuration can still change with the parent. It cannot
    // supply the active bid. Enabled tasks are conditional on platform eligibility.
    return {taskId:task.taskId,status:task.status,pricingMode:task.pricingMode,enabled:task.enabled,
      oldTaskFen:task.taskBidFen,newTaskFen,
      oldEffectiveFen:task.enabled?Math.max(action.expectedFen,task.taskBidFen):action.expectedFen,
      newEffectiveFen:task.enabled?Math.max(action.targetFen,newTaskFen):action.targetFen,
      premiumApplies:task.enabled && newTaskFen>action.targetFen};
  });
}

const formScopes=new WeakMap();
const pageRequest=action=>({accountId:action.accountId,projectId:action.projectId,projectPage:action.projectPage,
  field:action.kind,expectedOld:fenToYuan(action.expectedFen),value:fenToYuan(action.targetFen)});
export function normalizeBidTerms(value) {
  requireValue(value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).length===3 && ['optimizationGoal','pricingBasis','stepFen'].every(k=>Object.hasOwn(value,k)) &&
    typeof value.optimizationGoal==='string' && value.optimizationGoal.trim()===value.optimizationGoal && value.optimizationGoal.length>=1 &&
    value.optimizationGoal.length<=80 && !/[\x00-\x1f\x7f]/u.test(value.optimizationGoal) &&
    !/^(?:-|—|未知|待核|未设置|不限)$/u.test(value.optimizationGoal) &&
    typeof value.pricingBasis==='string' && /^(?:目标转化出价|目标转化成本|按转化出价|按点击出价|按千次展[现示]出价|o?CP[ACM])$/iu.test(value.pricingBasis) &&
    integer(value.stepFen) && value.stepFen>0,'此项目出价的优化目标、计价口径或平台步长待核');
  return {optimizationGoal:value.optimizationGoal,pricingBasis:value.pricingBasis,stepFen:value.stepFen};
}
function bidTerms(raw) {
  return normalizeBidTerms({optimizationGoal:raw?.optimizationGoal,pricingBasis:raw?.pricingBasis,stepFen:yuanToFen(raw?.stepYuan)});
}
const sameTerms=(a,b)=>a && b && ['optimizationGoal','pricingBasis','stepFen'].every(key=>a[key]===b[key]);
const scoped=(page,action,prepared)=>{
  const s=formScopes.get(prepared?.state);
  return s && s.page===page && s.binding===JSON.stringify(action)?s:null;
};

async function readCurrent(page,action) {
  amountProposal(action);
  const which=pageRequest(action);
  await positionAmountProject(page,which);
  const facts=await readAmountFacts(page,which);
  const observed=yuanToFen(facts.oldYuan);
  let verified=true;
  if(observed===action.targetFen) {
    verified=!facts.restricted;
    if(action.kind==='bid'){
      try {verified=verified && !!sameTerms(action.bidTerms,bidTerms(facts.terms));}catch{verified=false;}
    }
  }
  return {observed,...facts,verified,...(!verified && {note:'目标金额的生效状态或计价口径待核。'})};
}
async function prepareDraft(page,action,{mode,current}) {
  const direction=amountProposal(action);
  requireValue(['draft','commit'].includes(mode) && direction!=='unchanged' && current?.observed===action.expectedFen,
    '本户金额原值或草稿请求不符');
  const which=pageRequest(action);
  // Recheck immediately before opening, even if the caller already positioned the page.
  await positionAmountProject(page,which);
  const r=await draftProjectAmount(page,which,{token:randomUUID(),mode,bidTerms:action.bidTerms??null});
  let terms=null,impact=null,message=r.validationMessage,impactExpiresAt;
  if(action.kind==='bid'){
    try {
      terms=bidTerms(r.terms);
      if(mode==='commit' || action.bidTerms)requireValue(sameTerms(action.bidTerms,terms),'项目出价计价口径、优化目标或平台步长已变化');
      const delta=Math.abs(action.targetFen-action.expectedFen), stepBaseFen=yuanToFen(r.terms.baseYuan);
      requireValue(action.targetFen>=stepBaseFen && delta%terms.stepFen===0 &&
        (action.targetFen-stepBaseFen)%terms.stepFen===0,'出价目标与平台步长不符');
      impact=bidImpact(action,action.premiumImpact,Date.now());
      impactExpiresAt=Math.min(action.premiumImpact.startedAt+60_000,beijingMidnightAfter(action.premiumImpact.startedAt));
    } catch(error){message??=error.message;}
  }
  const preview={kind:action.kind,fieldLabel:r.fieldLabel,unit:'fen',editorUnit:r.editorUnit,oldFen:action.expectedFen,targetFen:action.targetFen,
    draftFen:yuanToFen(r.draftValue),submitted:false,platformValid:r.confirmEnabled,validationMessage:message,budgetMode:r.budgetMode,
    effectiveMode:r.effectiveMode,...(action.kind==='bid' && {bidTerms:terms,stepFen:terms?.stepFen??null,
      impactCount:impact?.length??null,impact:impact?.slice(0,100)??null,...(impact?.length>100 && {impactTruncated:true})})};
  const ready=r.confirmEnabled && !message;
  formScopes.set(r.handle,{page,mode,ready,binding:JSON.stringify(action),impactExpiresAt});
  return {ready,observed:action.expectedFen,preview,state:r.handle,...(terms && {before:{bidTerms:terms}})};
}
async function cancelDraft(page,action,prepared) {
  const s=scoped(page,action,prepared);
  const cleaned=!!s && await finishOwnedAmount(page,prepared.state,'cancel');
  if(cleaned)formScopes.delete(prepared.state);
  return {cleaned,...(!cleaned && {note:'无法证明仍为本次原弹层或原值已变化，已保留现场，请人工接手。'})};
}
async function commitOnce(page,action,prepared,grant) {
  const s=scoped(page,action,prepared);
  if(!s || !s.ready || s.mode!=='commit' || !grant || s.attempted)return {clicked:false};
  s.attempted=true;
  const clicked=await finishOwnedAmount(page,prepared.state,'commit',grant,s.impactExpiresAt);
  if(clicked)formScopes.delete(prepared.state);
  return {clicked};
}
async function readBack(page,action) {
  amountProposal(action);
  const which=pageRequest(action);
  await positionAmountProject(page,which);
  await refreshAmountList(page,which,randomUUID());
  const facts=await readCurrent(page,action);
  let note=null;
  if(facts.restricted)note='项目设置显示共享或延后生效，继续按原键复核。';
  if(action.kind==='bid'){
    try {
      if(!sameTerms(action.bidTerms,bidTerms(facts.terms)))note='无法核对原键出价的优化目标、计价口径及步长，保留待核。';
    }catch(error){note=error.message;}
  }
  return {observed:facts.observed,verified:!note && facts.observed===action.targetFen,
    ...(facts.deferred && {deferred:facts.deferred}),...(note?{note}:facts.observed!==action.targetFen?{note:'独立刷新所见金额仍与目标不符。'}:{})};
}
export const amountPageAdapter=Object.freeze({readCurrent,prepareDraft,cancelDraft,commitOnce,readBack});

/** An authorized read of the exact same list/round. Never opens an editor; the
 * post-confirmation form can corroborate this evidence, but cannot create it. */
export async function readBidSupplement(page,action) {
  amountScope(action);
  requireValue(action.kind==='bid' && integer(action.expectedFen) && /^\d{4}-\d\d-\d\d$/u.test(action.statDate) &&
    /^\d\d-\d\d\s+\d\d:\d\d更新$/u.test(action.platformUpdated),'出价补证缺少原轮次标识');
  const which={accountId:action.accountId,projectId:action.projectId,field:'bid',projectPage:action.projectPage,needRound:true};
  await positionAmountProject(page,which);
  const f=await readAmountFacts(page,which),observedFen=yuanToFen(f.oldYuan);
  requireValue(f.round.start===action.statDate && f.round.end===action.statDate && f.round.updated===action.platformUpdated &&
    observedFen===action.expectedFen && !f.restricted,'补证页面的日期、更新时间、出价或生效状态已变化');
  return {accountId:which.accountId,projectId:which.projectId,edition:'standard',field:'bid',observedFen,bidTerms:bidTerms(f.terms)};
}

export async function collectBidRoundSupplement(raw,request,read,clock=Date.now) {
  const sig=request.signal, now=clock();
  sig?.throwIfAborted();
  if(!Array.isArray(raw?.projects))return raw;
  const projects=raw.projects.map(row=>{
    if(!row || !Object.hasOwn(row,'bidTerms'))return row;
    const {bidTerms:discarded,...clean}=row;return clean;
  });
  const clean={...raw,projects}, grants=request.policyV1?.extraGrants;
  if(request.planAiMember!==true || request.aiOff===true || request.mode!=='auto' || request.status!=='running' || request.blocked ||
     !id(request.accountId) || raw.accountId!==request.accountId || raw.units!==undefined ||
     raw.edition!==undefined && !['智擎版','standard','zhiqing'].includes(raw.edition) || typeof read!=='function' ||
     !Array.isArray(grants) || grants.length>2000 || projects.length>5000 || raw.day!==beijingDay.format(now) ||
     typeof raw.updated!=='string' || !/^\d\d-\d\d\s+\d\d:\d\d更新$/u.test(raw.updated) || !raw.updated.startsWith(raw.day.slice(5)) ||
     !Array.isArray(raw.listUpdates) || raw.listUpdates.length!==1 || raw.listUpdates[0]!==raw.updated ||
     !Array.isArray(raw.pageUpdates) || !raw.pageUpdates.length || raw.pageUpdates.length>1000 ||
     !raw.pageUpdates.every((p,i)=>p?.page===i+1 && p.updated===raw.updated))return clean;
  const byId=new Map(), candidates=new Map();
  for(const [i,p] of projects.entries())if(id(p?.id))byId.set(p.id,byId.has(p.id)?-1:i);
  for(const g of grants){
    const index=byId.get(g?.projectId);
    if(g?.kind!=='bid' || g.edition!=='standard' || g.accountId!==request.accountId || index===undefined || index<0 ||
      !['increase','decrease'].includes(g.direction) || !integer(g.expiresAt) || g.expiresAt<=now ||
      candidates.get(index)?.expiresAt>=g.expiresAt)continue;
    const row=projects[index], pg=row.projectPage;
    if(pg!==undefined && (!integer(pg) || pg<1 || pg>raw.pageUpdates.length))continue;
    try {candidates.set(index,{index,expiresAt:g.expiresAt,action:{kind:'bid',accountId:request.accountId,edition:'standard',
      projectId:g.projectId,expectedFen:observedFen(row.bid),statDate:raw.day,platformUpdated:raw.updated,...(pg && {projectPage:pg})}});}
    catch { /* The observed price is not a numeric yuan amount. */ }
  }
  // Keep the same small group through successive platform minutes so two
  // independent observations can be collected. A slow page defers other reads.
  const ordered=[...candidates.values()].sort((a,b)=>a.action.projectId.localeCompare(b.action.projectId,'en'));
  if(!ordered.length)return clean;
  const batch=4,start=(Math.floor(now/180_000)%Math.ceil(ordered.length/batch))*batch;
  const timeout=AbortSignal.timeout(12_000), signal=sig?AbortSignal.any([sig,timeout]):timeout;
  for(const {index,expiresAt,action} of ordered.slice(start,start+batch)){
    if(signal.aborted || clock()>=now+12_000 || beijingDay.format(clock())!==raw.day)break;
    if(clock()>=expiresAt)continue;
    try{
      const data=await read(action,signal);
      if(signal.aborted || clock()>=Math.min(expiresAt,now+12_000) || beijingDay.format(clock())!==raw.day ||
        data?.accountId!==action.accountId || data.projectId!==action.projectId || data.edition!=='standard' ||
        data.field!=='bid' || data.observedFen!==action.expectedFen)continue;
      projects[index]={...projects[index],bidTerms:normalizeBidTerms(data.bidTerms)};
    }catch{ /* A partial supplement cannot erase or fabricate the ordinary sample. */ }
  }
  sig?.throwIfAborted();
  return clean;
}
