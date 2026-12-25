import {createHash} from 'node:crypto';

export const createInventoryLifetimeMs=60_000;
export const createId = value => typeof value === 'string' && /^\d{1,64}$/u.test(value);
export const check = (condition,message,status=400) => {
  if (!condition) throw Object.assign(new Error(message),{status});
};
export const plain = v => v!==null && typeof v==='object' && [Object.prototype,null].includes(Object.getPrototypeOf(v));
export function exact(value,allowed) {
  check(plain(value) && Object.keys(value).every(k=>allowed.includes(k)), '包含未知字段或缺少有效对象');
}
export function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (plain(value)) return Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])]));
  return value;
}
export const digestOf = v=>createHash('sha256').update(JSON.stringify(stable(v))).digest('hex');
export const same=(a,b)=>JSON.stringify(stable(a))===JSON.stringify(stable(b));
export const paramKeys=['name','regions','genders','ages','bidMode','rate','bidFen','budgetMode','budgetFen','parentBidFen','parentBudgetFen'];
const pos=v=>Number.isSafeInteger(v) && v>0;
const label=(v,n)=>typeof v==='string' && v===v.trim() && v.length>0 && Array.from(v).length<=n && !/[\p{Cc}\p{Cf}]/u.test(v);
export const knownTaskStatus=v=>label(v,180) && !/^(?:[-—–…/.]+|(?:未知|状态未知|未知状态|未核实|未记录|待核|加载中|获取中|暂无)[.。…]*)$/u.test(v);
function selected(raw,key) {
  check(Array.isArray(raw) && raw.length<=300 && raw.every(v=>label(v,60)) && new Set(raw).size===raw.length,'人群选项未知、重复或过多：'+key);
  return [...raw].sort();
}
export function premiumParams(raw) {
  exact(raw,paramKeys);
  const {name,bidMode,budgetMode,parentBidFen,parentBudgetFen}=raw;
  check(label(name,50),'需提供 1 至 50 字的任务名称');
  const params={name,regions:selected(raw.regions,'地域'),genders:selected(raw.genders,'性别'),ages:selected(raw.ages,'年龄'),
    bidMode,budgetMode,parentBidFen,parentBudgetFen};
  check(params.regions.length+params.genders.length+params.ages.length>0,'未核实任何调控人群');
  check(pos(parentBidFen) && pos(parentBudgetFen),'须核实父项目数值基价与日预算（整数分）');
  if(bidMode==='percent') {
    check(typeof raw.rate==='string' && /^(?:0|[1-9]\d{0,5})(?:\.\d{0,3}[1-9])?$/u.test(raw.rate) && raw.rate!=='0' && !Object.hasOwn(raw,'bidFen'),
      '增幅须为大于零的规范十进制百分数字符串，不能混入固定出价');
    params.rate=raw.rate;
  } else {
    check(bidMode==='absolute' && pos(raw.bidFen) && raw.bidFen>parentBidFen && !Object.hasOwn(raw,'rate'),'固定任务价须高于父项目基价，不能混入百分比');
    params.bidFen=raw.bidFen;
  }
  if (budgetMode==='limited') {
    check(pos(raw.budgetFen) && raw.budgetFen<=parentBudgetFen,'任务预算超出父项目日预算或单位错误');
    params.budgetFen=raw.budgetFen;
  } else check(budgetMode==='unlimited' && !Object.hasOwn(raw,'budgetFen'),'任务日预算方式或金额未知');
  // The platform owns rounding. Validate both the exact quoted cost and the final displayed fen.
  const [int,frac='']=(params.rate??'0').split('.'),den=10n**BigInt(frac.length)*100n;
  const cost=bidMode==='absolute'?BigInt(params.bidFen)*den:BigInt(parentBidFen)*(den+BigInt(int+frac));
  check(cost<=BigInt(params.budgetFen??parentBudgetFen)*den,'任务出价超过本任务或父项目日预算');
  return params;
}

// Require a platform cent amount consistent with the exact decimal formula (nearest cent).
// A half-cent may round in either direction; both wire events still compare the actual displayed value.
export function quotedPriceMatches(params,taskBidFen) {
  if(!pos(taskBidFen)) return false;
  if(params.bidMode==='absolute') return params.bidFen===taskBidFen;
  const [int,frac='']=params.rate.split('.'),den=100n*10n**BigInt(frac.length);
  const want=BigInt(params.parentBidFen)*(den+BigInt(int+frac)),actual=BigInt(taskBidFen)*den;
  return (want>actual?want-actual:actual-want)*2n<=den;
}

export function inventoryList(inventory,{accountId,projectId,company,planId},from,until) {
  const scoped=r=>!!r && !r.outOfScope && (r.accountId===undefined || r.accountId===accountId) &&
    (r.advertiserId===undefined || r.advertiserId===accountId) && (r.company===undefined || r.company===company) &&
    (r.planId===undefined || r.planId===planId) && (r.timeZone===undefined || r.timeZone==='Asia/Shanghai') &&
    (r.source===undefined || r.source==='oceanengine-browser') && (r.edition===undefined || r.edition==='zhiqing');
  check(scoped(inventory) && inventory.source==='oceanengine-browser' && inventory.edition==='zhiqing' && inventory.accountId===accountId &&
    inventory.projectComplete===true && Number.isSafeInteger(inventory.readAt) && inventory.readAt>=from && inventory.readAt<=until &&
    (inventory.startedAt===undefined || Number.isSafeInteger(inventory.startedAt) && inventory.startedAt>=from && inventory.startedAt<=inventory.readAt) &&
    Array.isArray(inventory.projects),'创建前清单的来源、户号、时间或项目覆盖未核实',409);
  const matches=inventory.projects.filter(p=>p.id===projectId),p=matches[0];
  check(matches.length===1 && scoped(p) && (p.projectId===undefined || p.projectId===projectId) &&
    p.targetTaskComplete===true && p.targetTaskEvidence?.complete===true &&
    Array.isArray(p.targetTasks) && p.targetTaskEvidence.total===p.targetTasks.length && p.targetTasks.length<=5000 &&
    !inventory.evidence?.taskParentConflicts?.some(v=>v.projectIds?.includes(projectId)),'父项目或全部定向任务未唯一核实',409);
  const ids=p.targetTasks.map(task=>{
    check(scoped(task) && createId(task.id) && task.projectId===projectId,'任务 ID、户号或父项目不符',409);return task.id;
  });
  check(new Set(ids).size===ids.length,'任务清单有重复 ID',409);
  return {accountId,projectId,ids:ids.sort(),readAt:inventory.readAt,complete:true,...(pos(p.page)?{projectPage:p.page}:{})};
}
export function newPremiumId(action,after) {
  const {before}=action;
  for(const snap of [before,after]) check(snap?.complete===true && snap.accountId===action.accountId && snap.projectId===action.projectId &&
    Array.isArray(snap.ids) && snap.ids.length<=20000 && snap.ids.every(createId) && new Set(snap.ids).size===snap.ids.length &&
    Number.isSafeInteger(snap.readAt),'前后清单不完整或归属不一致',409);
  check(after.readAt>before.readAt,'缺少晚于原意图清单的回读',409);
  const old=new Set(before.ids),now=new Set(after.ids);
  check(before.ids.every(id=>now.has(id)),'任务清单有旧 ID 消失，需人工核对并发变更',409);
  const added=[...now].filter(id=>!old.has(id));
  check(added.length===1,'未唯一定位新增任务 ID，保留原意图并人工核对',409);
  return added[0];
}
export function matchCreatedPremium(action,after,detail) {
  try {
    check(action.duplicateDetected!==true && action.duplicateId==null,'该原键已获平台判重，不能认领新任务',409);
    const id=newPremiumId(action,after),params=premiumParams(action.params);
    check(detail?.id===id && detail.projectId===action.projectId && detail.accountId===action.accountId && typeof detail.enabled==='boolean' &&
      knownTaskStatus(detail.status) && same(params,premiumParams(detail.params)) && quotedPriceMatches(params,detail.taskBidFen),'新任务的身份、开关、状态或设置回读不完整或不一致',409);
    return {observed:id,createdId:id,verified:true,enabled:detail.enabled,status:detail.status,taskBidFen:detail.taskBidFen,
      note:'完整前后清单唯一新增任务 '+id+'。已回读其人群、出价和日预算，实际任务出价 '+detail.taskBidFen+' 分，开关'+
        (detail.enabled?'开启':'关闭')+'，平台状态“'+detail.status+'”。新对象没有自动授权。'};
  } catch(error) {
    return {observed:null,verified:false,note:error.message};
  }
}
