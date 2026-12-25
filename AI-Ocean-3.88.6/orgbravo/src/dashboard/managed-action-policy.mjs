// Operator grants and structured model proposals use distinct, closed schemas.
// Object identity, versions and evidence on an executable action come from the server.
export const actionDirections=Object.freeze({
  budget:['increase','decrease'],bid:['increase','decrease'],materialSwitch:['pause','enable'],
  premiumSwitch:['pause','enable'],premiumRate:['increase','decrease'],createPremium:['create'],
});
export const isId=value=>typeof value==='string' && /^\d{1,64}$/u.test(value);
export const isCount=value=>Number.isSafeInteger(value) && value>=0;
export const isKey=value=>typeof value==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/u.test(value);
export const isDigest=value=>typeof value==='string' && /^[a-f0-9]{64}$/u.test(value);
export const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status});};
export function fields(value,allowed) {
  if (!value || typeof value!=='object' || ![Object.prototype,null].includes(Object.getPrototypeOf(value)) ||
      Object.keys(value).some(key=>!allowed.includes(key))) fail('含未知字段或字段格式无效');
}
const integer=(value,min,max,label)=>{
  if (!Number.isSafeInteger(value) || value<min || value>max) fail(label+'须为范围内的整数');
  return value;
};
const bound=(x)=>integer(x,0,Number.MAX_SAFE_INTEGER,'金额（分）');
const text=(s,max)=>{if (typeof s!=='string' || !s.trim() || s.length>max) fail('说明无效或过长');return s.trim();};
const hex=x=>{if(!isDigest(x)) fail('模板摘要无效');return x;};
// Compare decimal percentages exactly. Bound both parts before padding.
export function rate(x) {
  if (typeof x!=='string' || !/^(?:0|[1-9]\d{0,13})(?:\.\d{0,13}[1-9])?$/u.test(x)) fail('溢价须为规范的非负十进制百分数字符串');
  return x;
}
export function compareRates(a,b) {
  const [aw,af='']=rate(a).split('.'),[bw,bf='']=rate(b).split('.');
  const x=BigInt(aw+af.padEnd(14,'0')),y=BigInt(bw+bf.padEnd(14,'0'));
  return x>y?1:x<y?-1:0;
}
const amountKind=k=>k==='budget' || k==='bid';
const switchKind=k=>k==='materialSwitch' || k==='premiumSwitch';
export const grantIdentity=g=>[g.accountId,g.projectId,g.kind,g.materialId??g.taskId??g.templateDigest??'',g.direction].join('/');
export function normalizeExtraGrants(input,plan) {
  if (!Array.isArray(input) || input.length>Math.min(2000,100*plan.accountIds.length)) fail('额外授权须逐项登记，超出本场上限');
  const seen=new Set(),ranges=new Map();
  return input.map(g=>{
    const {kind}=g??{},money=amountKind(kind),switcher=switchKind(kind);
    if (!Object.hasOwn(actionDirections,kind)) fail('新增动作类型无效');
    fields(g,['accountId','projectId','edition','kind','direction','automatic','expiresAt','maxCount','cooldownSec',
      ...(money?['minFen','maxFen','maxDeltaFen','maxTotalDeltaFen']:[]),...(kind==='materialSwitch'?['materialId']:[]),
      ...(['premiumSwitch','premiumRate'].includes(kind)?['taskId']:[]),...(kind==='premiumRate'?['minRate','maxRate']:[]),
      ...(kind==='createPremium'?['templateDigest']:[])]);
    if (!isId(g.accountId) || !plan.accountIds.includes(g.accountId) || !isId(g.projectId) || g.edition!=='standard' ||
        !actionDirections[kind].includes(g.direction) || typeof g.automatic!=='boolean') fail('须逐项指定本户智擎项目、操作、方向及自动权限');
    const end=Date.parse(plan.endsAt);
    const out={accountId:g.accountId,edition:'standard',projectId:g.projectId,kind,direction:g.direction,
      expiresAt:integer(g.expiresAt,1,Number.isSafeInteger(end)?end:Number.MAX_SAFE_INTEGER,'授权截止时间'),automatic:g.automatic,
      maxCount:integer(g.maxCount,1,10000,'动作次数'),cooldownSec:integer(g.cooldownSec,0,86400,'动作冷却')};
    if (money) {
      for (const key of ['minFen','maxFen','maxDeltaFen','maxTotalDeltaFen']) out[key]=bound(g[key]);
      if (out.minFen>out.maxFen || !out.maxDeltaFen || !out.maxTotalDeltaFen || out.maxDeltaFen>out.maxTotalDeltaFen) fail('金额授权边界无效');
      if (kind==='budget') {
        const key=g.accountId+'/'+g.projectId,signature=out.minFen+'/'+out.maxFen;
        if (ranges.has(key) && ranges.get(key)!==signature) fail('同项目各方向的日预算上下限须一致');
        ranges.set(key,signature);
      }
    } else if (switcher || kind==='premiumRate') {
      const key=kind==='materialSwitch'?'materialId':'taskId';
      if (!isId(g[key])) fail('须绑定父项目下唯一的素材或任务 ID');
      out[key]=g[key];
      if (kind==='premiumRate') {
        if (compareRates(g.minRate,g.maxRate)>0) fail('溢价授权范围无效');
        Object.assign(out,{minRate:g.minRate,maxRate:g.maxRate});
      }
    } else {
      if (out.automatic) fail('创建任务须按不可变意图逐笔确认');
      out.templateDigest=hex(g.templateDigest);
    }
    const key=grantIdentity(out);
    if (seen.has(key)) fail('本场存在重复的对象和方向授权');
    seen.add(key);
    return out;
  }).sort((a,b)=>grantIdentity(a).localeCompare(grantIdentity(b),'en'));
}
export function projectBudgetCaps(grants=[]) {
  const caps=new Map();
  for(const g of grants) if(g.kind==='budget') {
    const key=g.accountId+'/'+g.projectId;
    if (caps.has(key) && caps.get(key)!==g.maxFen) fail('同一项目的日预算授权上限不一致');
    caps.set(key,bound(g.maxFen));
  }
  return caps;
}
export function validateAllocation(input,grants,plan) {
  const caps=projectBudgetCaps(grants);
  if (input===undefined && !caps.size) return undefined;
  if (input===undefined) fail('必须逐户固定分配本场日预算额度');
  fields(input,['totalFen','accounts']);
  const total=bound(input.totalFen),byAccount=new Map();
  if(!Array.isArray(input.accounts) || input.accounts.length>plan.accountIds.length) fail('本场日预算户级分配无效');
  const accounts=input.accounts.map(row=>{
    fields(row,['accountId','limitFen']);
    if (!isId(row.accountId) || !plan.accountIds.includes(row.accountId) || byAccount.has(row.accountId)) fail('预算分配含重复或非本场账户');
    const limitFen=bound(row.limitFen);
    byAccount.set(row.accountId,BigInt(limitFen));
    return {accountId:row.accountId,limitFen};
  }).sort((a,b)=>a.accountId.localeCompare(b.accountId,'en'));
  if ([...byAccount.values()].reduce((n,x)=>n+x,0n)>BigInt(total)) fail('各户日预算额度之和超出整场授权');
  for (const [key,max] of caps) {
    const [aid]=key.split('/');
    if (!byAccount.has(aid) || byAccount.get(aid)<BigInt(max)) fail('项目日预算上限之和超出本户静态分配');
    byAccount.set(aid,byAccount.get(aid)-BigInt(max));
  }
  return {totalFen:total,accounts};
}
export function typedProposal(input,{allowCreate=false}={}) {
  const kind=input?.kind;
  if (!Object.hasOwn(actionDirections,kind) || kind==='createPremium' && !allowCreate) fail('模型不能创建或授权此动作');
  const keys=['kind','projectId','reason','reviewWhen'];
  if (amountKind(kind)) keys.push('expectedFen','targetFen','effective');
  else if (switchKind(kind)) keys.push(kind==='materialSwitch'?'materialId':'taskId','expectedEnabled','targetEnabled');
  else if (kind==='premiumRate') keys.push('taskId','expectedRate','targetRate');
  else keys.push('templateDigest','intentId','paramsDigest');
  fields(input,keys);
  if (!isId(input.projectId)) fail('提案须绑定完整的智擎项目 ID');
  const out={kind,projectId:input.projectId,reason:text(input.reason,1000),reviewWhen:text(input.reviewWhen,600)};
  if (amountKind(kind)) {
    if (input.effective!=='now') fail('金额提案仅接受明确立即生效的数字元设置');
    Object.assign(out,{expectedFen:bound(input.expectedFen),targetFen:bound(input.targetFen),effective:'now'});
    if (out.expectedFen===out.targetFen) fail('原值与目标金额相同');
  } else if (switchKind(kind) || kind==='premiumRate') {
    const key=kind==='materialSwitch'?'materialId':'taskId';
    if (!isId(input[key])) fail('须绑定同一父项目的子对象 ID');
    out[key]=input[key];
    if (kind==='premiumRate') {
      if (!compareRates(input.targetRate,input.expectedRate)) fail('原值与目标溢价相同');
      Object.assign(out,{expectedRate:input.expectedRate,targetRate:input.targetRate});
    } else {
      if (typeof input.expectedEnabled!=='boolean' || typeof input.targetEnabled!=='boolean' || input.expectedEnabled===input.targetEnabled)
        fail('开关提案须给出不同的原值和目标布尔值');
      Object.assign(out,{expectedEnabled:input.expectedEnabled,targetEnabled:input.targetEnabled});
    }
  } else {
    if (!isKey(input.intentId)) fail('缺少冻结的创建意图');
    Object.assign(out,{templateDigest:hex(input.templateDigest),paramsDigest:hex(input.paramsDigest),intentId:input.intentId});
  }
  return out;
}
export function targetOf(p) {
  if (amountKind(p.kind)) return {expected:p.expectedFen,target:p.targetFen,direction:p.targetFen>p.expectedFen?'increase':'decrease'};
  if (switchKind(p.kind)) return {expected:p.expectedEnabled,target:p.targetEnabled,direction:p.targetEnabled?'enable':'pause'};
  if (p.kind==='premiumRate') return {expected:p.expectedRate,target:p.targetRate,direction:compareRates(p.targetRate,p.expectedRate)>0?'increase':'decrease'};
  if (p.kind==='createPremium') return {expected:null,target:p.paramsDigest,direction:'create'};
  fail('未知动作类型');
}
export function actionCapabilities(env=process.env) {
  const allow=new Set((env.AI_OCEAN_MANAGED_CONFIRM??'').split(',').map(x=>x.trim()));
  const auto=new Set((env.AI_OCEAN_MANAGED_AUTO??'').split(',').map(x=>x.trim()));
  return Object.entries(actionDirections).flatMap(([kind,dirs])=>dirs.map(direction=>{
    const key=kind+'.'+direction,confirmed=allow.has(key);
    return {kind,direction,confirmed,automatic:kind!=='createPremium' && confirmed && auto.has(key)};
  }));
}
