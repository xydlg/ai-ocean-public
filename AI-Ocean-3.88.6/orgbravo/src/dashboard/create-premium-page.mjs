import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {positionAmountProject} from '../../support/oceanengine-ad-monitor-egolite-02e/scripts/amount-project-page.mjs';
import {prepareInventoryProjects} from '../../support/oceanengine-ad-monitor-egolite/scripts/inventory-project-list.mjs';
import {openTargetTasks,inspectTargetTasks,leaveTargetTasks,turnTargetTaskPage} from '../../support/oceanengine-ad-monitor-egolite/scripts/target-task-drawer.mjs';
import {premiumFormUI} from '../../support/oceanengine-ad-replicate-egolite/scripts/create-premium-form.mjs';
import {inventoryDay,readVerifiedInventoryPage} from './target-inventory.mjs';
import {check,createId,digestOf,knownTaskStatus,matchCreatedPremium,newPremiumId,premiumParams,quotedPriceMatches,same} from './create-premium-model.mjs';

const scope=a=>({accountId:a.accountId,projectId:a.projectId,day:inventoryDay(Date.now())});
function valid(a){
  check(a?.kind==='createPremium' && a.edition==='standard' && createId(a.accountId) && createId(a.projectId) &&
    typeof a.intentId==='string' && a.intentId.length>0 && /^[0-9a-f]{64}$/u.test(a.templateDigest),'创建意图与当前动作不符');
  const params=premiumParams(a.params);check(same(params,a.params) && digestOf(params)===a.paramsDigest,'创建参数与冻结摘要不符');
  const b=a.before;check(b?.accountId===a.accountId && b.projectId===a.projectId && b.complete===true && Array.isArray(b.ids) && b.ids.length<=5000 &&
    b.ids.every(createId) && new Set(b.ids).size===b.ids.length && Number.isSafeInteger(b.readAt),'创建前清单不可核实');
}
const ui=(page,a,op,extra={})=>page.evaluate(premiumFormUI,{op,accountId:a.accountId,projectId:a.projectId,intentId:a.intentId,params:a.params,...extra});
async function stablePage(inspect,pageNo,seen,end) {
  // A delayed read-only page RPC can expire under load. Retry only inspection, inside
  // the original scan deadline. Opening, turning, cancelling and submitting never retry here.
  for(let attempt=0;;attempt++){
    try{return await readVerifiedInventoryPage(inspect,pageNo,seen,end);}
    catch(error){if(attempt || error.message!=='页面读取超时。' || Date.now()>=end)throw error;}
  }
}
async function position(page,a,{refresh=false}={}) {
  const current=await ui(page,a,'readScope');
  if(!current.isList)await leaveTargetTasks(page,scope(a));
  const address=new URL(await page.url());
  const filtered=address.searchParams.has('filter') && !['{}','%7B%7D'].includes(address.searchParams.get('filter'));
  if(filtered)await prepareInventoryProjects(page,scope(a));
  else if(refresh){await ui(page,a,'readScope');await page.reload();}
  await positionAmountProject(page,{accountId:a.accountId,projectId:a.projectId,projectPage:a.before.projectPage});
}
async function inventory(page,a,{keepOpen=false,refresh=false}={}) {
  await position(page,a,{refresh});const where=scope(a),prices=await ui(page,a,'prices');
  await openTargetTasks(page,where);
  const end=Date.now()+45_000,ids=new Set(),rows=[];
  const inspect=()=>inspectTargetTasks(page,where);
  const get=async(pageNo,seen)=>{const v=await stablePage(inspect,pageNo,seen,end);
    check(!v.issue && v.view,'任务全清单未核实：'+(v.issue??'缺少稳定页'),409);return v.view;};
  let v=await get(null,null);if(v.page>1){const was=new Set(v.rows.map(r=>r.id));await turnTargetTaskPage(page,where,1);v=await get(1,was);}
  const first=v;check(first.total<=5000,'任务清单超过本次创建的回查容量');
  for(;;){
    check(inventoryDay(Date.now())===where.day && v.size===first.size && v.total===first.total && v.sortKey===first.sortKey && v.updated===first.updated,
      '盘点期间日期、排序、更新标记或项目总数改变');
    for(const t of v.rows){check(createId(t.id) && !ids.has(t.id),'任务 ID 重复或缺失');ids.add(t.id);rows.push({...t,page:v.page});}
    if(!v.hasNext)break;
    check(v.page<250 && Date.now()<end,'达到任务分页或时间上限');
    await turnTargetTaskPage(page,where,v.page+1);v=await get(v.page+1,ids);
  }
  check(first.total===ids.size,'任务全量明细数与平台不一致');
  const before={accountId:a.accountId,projectId:a.projectId,ids:[...ids].sort(),complete:true,readAt:Date.now()};
  if(!keepOpen)await leaveTargetTasks(page,where);
  return {before,prices,rows,page:v.page,where};
}
async function attach(page,a,token,task) {
  const end=Date.now()+2000;let issue;
  do {try{return await ui(page,a,'attach',{token,task});}catch(e){issue=e;}await delay(50);}while(Date.now()<end);
  throw issue;
}
async function cancel(page,a,token){
  try{
    await ui(page,a,'cancel',{token});
    const view=()=>page.evaluate(()=>{
      const showing=s=>[...document.querySelectorAll(s)].filter(el=>el.getClientRects().length && getComputedStyle(el).visibility!=='hidden');
      const forms=showing('.oriented-control'),modals=showing('.ovui-modal,[role=alertdialog]');
      return {form:forms.length,modal:modals.length,discard:modals.some(el=>!forms.some(f=>el.contains(f)) &&
        /关闭后未保存的设置将不会保留|放弃未保存的设置|确定要放弃(?:本次)?(?:修改|设置)/u.test(el.innerText))};
    });
    const end=Date.now()+1800;let seen=false,clear=false;
    do {const v=await view();if(!v.form && !v.modal && clear){await ui(page,a,'closed',{token});return {cleaned:true};}
      clear=!v.form && !v.modal;
      if(v.discard && !seen){seen=true;await ui(page,a,'discard',{token});}await delay(45);
    }while(Date.now()<end);
    throw Error('取消后的页面状态未核实');
  }catch(e){return {cleaned:false,note:e.message};}
}

async function taskDetail(page,a,after,task){
  check(task && typeof task.name==='string' && typeof task.enabled==='boolean' && knownTaskStatus(task.status),'任务名称、开关或状态不明');
  let n=after.page;const end=Date.now()+30_000;
  if(n!==task.page){await turnTargetTaskPage(page,after.where,1);n=1;}
  while(n<=task.page) {
    const v=await stablePage(()=>inspectTargetTasks(page,after.where),n,null,end);
    check(!v.issue && same(v.view.rows.map(r=>r.id),after.rows.filter(r=>r.page===n).map(r=>r.id)),'定位详情时任务清单已变化');
    if(n===task.page)break;await turnTargetTaskPage(page,after.where,++n);
  }
  const token=randomUUID();
  await ui(page,a,'edit',{token,task});await attach(page,a,token,task);
  let view;
  try{view=await ui(page,a,'read',{token});}finally{
    const cleanup=await cancel(page,a,token);check(cleanup.cleaned,'读取设置后未能安全关闭原详情，转人工核对');
  }
  check(!view.errors.length,'目标任务的平台回读含校验提示');
  return {id:task.id,accountId:a.accountId,projectId:a.projectId,enabled:task.enabled,status:task.status,
    params:view.params,taskBidFen:view.taskBidFen};
}

// A read-form capture never passes through prepareDraft/commitOnce. It opens only the
// identified existing task's edit detail and leaves without writing any fields.
export async function readPremiumTemplate(page,{accountId,projectId,taskId,projectPage}){
  check([accountId,projectId,taskId].every(createId) && (projectPage===undefined || Number.isSafeInteger(projectPage) && projectPage>0),'读取模板需要完整的户号、父项目和任务 ID');
  const a={accountId,projectId,intentId:'template-'+randomUUID(),before:{projectPage},params:{}};
  const after=await inventory(page,a,{keepOpen:true,refresh:true});
  try {
    const task=after.rows.find(r=>r.id===taskId);check(task,'完整清单中没有指定的任务 ID');
    a.params=after.prices;
    const details=await taskDetail(page,a,after,task),params=premiumParams(details.params);
    check(quotedPriceMatches(params,details.taskBidFen),'任务实际出价与显示的基价、调控规则不一致');
    return {source:{version:'zhiqing',level:'premium',formMode:'edit',accountId,visibleAccountId:accountId,accountIdVerified:true,
        projectId,taskId,capturedAt:new Date().toISOString()},
      fields:Object.entries(params).map(([key,value])=>({key,field:key,value,role:'config',state:'known'})),
      coverage:{fields:'complete',videos:'not_applicable',titles:'not_applicable'},
      evidence:{taskId,enabled:task.enabled,status:task.status,taskBidFen:details.taskBidFen}};
  }finally{await ui(page,a,'readScope');await leaveTargetTasks(page,after.where);}
}

export const createPremiumPageAdapter={
  async readCurrent(page,a){
    valid(a);const evidence=await inventory(page,a);
    const matches=same(evidence.before.ids,[...a.before.ids].sort()) && evidence.prices.parentBidFen===a.params.parentBidFen && evidence.prices.parentBudgetFen===a.params.parentBudgetFen;
    return {observed:null,before:evidence.before,verified:matches,...(!matches && {note:'前清单、父项目基价或预算已变化，停止本意图。'})};
  },
  async prepareDraft(page,a,{mode,current}){
    valid(a);check(['draft','commit'].includes(mode) && current?.verified===true && same(current.before.ids,[...a.before.ids].sort()) &&
      current.before.accountId===a.accountId && current.before.projectId===a.projectId,'当前页面未取得同户、同父项目全量前清单');
    const token=randomUUID(),state={token,intentId:a.intentId,mode};
    await ui(page,a,'row',{token});await page.hover('[data-oe-premium-hover="'+token+'"]');
    await ui(page,a,'menu',{token});await page.hover('[data-oe-premium-hover="'+token+'-menu"]');
    // A portal may appear a render after mouseenter. No clicks while locating;
    // this call may act once, and is never retried if its response is lost.
    await delay(100);await ui(page,a,'open',{token});await attach(page,a,token);
    const end=Date.now()+18_000;let steps=0;
    try {
      for(const stage of ['dimensions','regions','genders','ages','bidMode','budgetMode','price','budget','name']){
        for(;;){
          check(Date.now()<end && ++steps<=640,'试填超过时间或人群项上限');
          const {done,changed}=await ui(page,a,'fill',{token,stage});
          if(changed)await delay(30);
          if(done)break;
        }
      }
      const preview=await ui(page,a,'seal',{token});
      const ready=same(a.params,preview.params) && quotedPriceMatches(a.params,preview.taskBidFen) && !preview.errors.length;
      return {ready,observed:null,state:{...state,taskBidFen:preview.taskBidFen},before:current.before,
        preview:{...preview,submitted:false,platformValid:ready,validationMessage:preview.errors.join('、')||(!ready?'回读数值或预览价未匹配':'字段已回读，未提交')},
        note:ready?'仅完成草稿核对':'平台草稿设置、预览出价或校验未通过'};
    } catch(e){return {ready:false,observed:null,state,preview:{submitted:false,platformValid:false,validationMessage:e.message},note:e.message};}
  },
  async cancelDraft(page,a,p){if(!p?.state?.token)return {cleaned:false,note:'无当前草稿归属，已保留现场'};
    return cancel(page,a,p.state.token);},
  async commitOnce(page,a,p,grant){
    valid(a);if(!p?.ready || p.state?.mode!=='commit' || p.state?.intentId!==a.intentId)return {clicked:false,note:'该草稿不具备提交许可'};
    // Only guard failures occurring before the click may be reported as not clicked. Transport
    // failures after DOM evaluation begins must propagate to the ledger as an unknown result.
    const result=await ui(page,a,'commit',{token:p.state.token,prior:p.state.taskBidFen,grant});
    check(typeof result?.clicked==='boolean','提交回执缺失，必须沿原键核对');
    return result;
  },
  async readBack(page,a){
    valid(a);
    const recorded=a.duplicateDetected===true || a.duplicateId!=null;
    let facts=recorded?{duplicateDetected:true,...(createId(a.duplicateId) && {duplicateId:a.duplicateId})}:{};
    const pending=note=>({verified:false,observed:null,...facts,note});
    try {
      const prior=await ui(page,a,'duplicate');
      if(prior){
        if(!prior.duplicateDetected)return pending('原创建表单仍在且结果未明，保留现场请人工复核。');
        if(!recorded || !a.duplicateId && prior.duplicateId){
          facts={duplicateDetected:true,...(prior.duplicateId && {duplicateId:prior.duplicateId})};
          return pending('原表单返回平台判重'+(prior.duplicateId?'，原任务 '+prior.duplicateId:'，原任务 ID 不明确')+'。保留原表单，须先在原键账本保存判重事实。');
        }
        if(!prior.duplicateId || prior.duplicateId!==a.duplicateId)return pending('原表单显示的判重 ID 缺失或与原键收据不一致，保留现场请人工核对。');
        if(prior.formPresent){
          check(prior.canDismiss && prior.token,'已核实原键判重，但当前表单已被接手、替换或提示已变，保留现场请人工核对');
          const closed=await cancel(page,a,prior.token);check(closed.cleaned,'平台判重，原任务 '+prior.duplicateId+'，表单未安全退出，请人工核对');
        }
      }
      const after=await inventory(page,a,{keepOpen:true,refresh:true});
      try {
        const completeSame=after.before.readAt>a.before.readAt && same([...a.before.ids].sort(),after.before.ids);
        const absence={absenceVerified:true,noCreationVerified:true};
        if(recorded){
          const id=facts.duplicateId,task=after.rows.find(r=>r.id===id);
          if(!task || !a.before.ids.includes(id))return pending('已记录平台判重，但原任务 ID 无法在本户父项目的前后清单中同时定位，须人工复核。');
          const original=await taskDetail(page,{...a,params:after.prices},after,task);
          return {...pending('平台判重，已回读原任务 '+id+' 的配置、开关和状态。'+
            (completeSame?'本户父项目前后完整清单无新增。':'前后清单已变化，须人工复核。')+'原意图不得归入其他新任务。'),
            duplicateTask:original,...(completeSame && absence)};
        }
        if(completeSame)return {...pending('独立刷新后的本户父项目全量清单没有新增任务，点击事实须按原收据核对。'),...absence};
        const id=newPremiumId(a,after.before),task=after.rows.find(t=>t.id===id);
        check(task?.name===a.params.name && typeof task.enabled==='boolean' && !!task.status,'唯一新任务的名称、开关或状态不符');
        return matchCreatedPremium(a,after.before,await taskDetail(page,a,after,task));
      } finally {await ui(page,a,'readScope');await leaveTargetTasks(page,after.where);}
    }catch(error){return pending((facts.duplicateDetected?'平台已判重。':'')+error.message);}
  },
};
