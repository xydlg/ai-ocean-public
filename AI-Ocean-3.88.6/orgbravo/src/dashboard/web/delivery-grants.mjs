import {kinds,directions,e,num,opts,input,select,check,need,amount,localTime,yuan,stamp,zone,label,facts} from './delivery-ui.mjs';

const ways={budget:['increase','decrease'],bid:['increase','decrease'],materialSwitch:['pause','enable'],premiumSwitch:['pause','enable'],premiumRate:['increase','decrease'],createPremium:['create']};
const enabled=(t,n,values,selected)=>select(t,n,[['','请选择'],...values],selected,'required');
const rawFen=f=>Number.isSafeInteger(f)?(BigInt(f)/100n).toString()+'.'+(BigInt(f)%100n).toString().padStart(2,'0'):'';
const moneyInput=(t,n,v)=>input(t,n,'text',`inputmode="decimal" maxlength="20" required value="${e(rawFen(v))}"`);
const idInput=(t,n,v)=>input(t,n,'text',`inputmode="numeric" pattern="[0-9]{1,64}" maxlength="64" required value="${e(v)}"`);
const get=(row,name)=>row.querySelector('[name="'+name+'"]')?.value.trim() || '';
const accounts=(plan,current)=>current.accounts.filter(a=>plan.accountIds.includes(a.accountId)&&a.supportsManaged);
const projects=(account,row)=>[...new Map([...(account?.managedCandidates || []).map(r=>[r.id,r.name && r.name!==r.id?r.name+' · '+r.id:r.id]),
  ...[...(account?.automaticProjectIds || []),...(account?.observedProjectIds || []),...(row?.projectId && account && row.accountId===account.accountId?[row.projectId]:[])].map(id=>[id,id])])];
const fmtDirection=g=>label(kinds,g.kind)+' · '+label(directions,g.direction);
export function grantSummary(policy,current) {
  const rows=policy?.extraGrants||[],alloc=policy?.budgetAllocation;
  return `<section class="mode-authorization"><h3>逐动作权限</h3><p class="meta">同场脱敏摘要分享${current?.sharePlanSummaryActive===true?'已授权':'当前未授权'}。以下是保存的策略。仅在对应户本轮托管权限有效、服务端按动作放行且未到截止时刻时可用。</p>
    ${rows.map(g=>`<div class="item"><strong>${e(fmtDirection(g))}</strong>${facts([['户号',g.accountId],['父项目',g.projectId],
      ...(g.materialId?[['素材',g.materialId]]:[]),...(g.taskId?[['任务',g.taskId]]:[]),...(g.templateDigest?[['模板摘要',g.templateDigest]]:[]),
      ['方式',g.automatic?'允许自动及逐笔':'仅逐笔确认'],['许可截至',stamp(g.expiresAt)],['次数 / 冷却秒数',num(g.maxCount)+' / '+num(g.cooldownSec)],
      ...(g.minFen!=null?[['范围',yuan(g.minFen)+' 至 '+yuan(g.maxFen)],['单次 / 累计变化上限',yuan(g.maxDeltaFen)+' / '+yuan(g.maxTotalDeltaFen)]]:[]),
      ...(g.minRate!=null?[['比例范围',g.minRate+'% 至 '+g.maxRate+'%']]:[])])}</div>`).join('')||'<p class="meta">无逐动作权限。</p>'}
    ${alloc?facts([['全场可配置日预算上限',yuan(alloc.totalFen)],...(alloc.accounts||[]).map(a=>['户号 '+a.accountId,yuan(a.limitFen)])]):''}</section>`;
}
function grantRow(plan,current,g={}) {
  const ac=accounts(plan,current),account=ac.find(a=>a.accountId===g.accountId);
  return `<fieldset data-extra-grant class="mode-authorization"><legend>动作授权</legend><div class="policy-grid">
    ${enabled('户号','extraAccount',ac.map(a=>[a.accountId,a.accountId]),g.accountId)}
    ${enabled('智擎项目','extraProject',projects(account,g),g.projectId)}
    ${enabled('动作','extraKind',Object.entries(kinds),g.kind)}
    <label class="field">方向<select aria-label="方向" name="extraDirection" required>${opts([['','请选择'],...(ways[g.kind]||[]).map(k=>[k,directions[k]])],g.direction)}</select></label>
    </div><div class="policy-grid" data-extra-params>${params(g.kind,g)}</div>
    <div class="policy-grid">${input('授权截止','extraUntil','datetime-local',`step="0.001" required value="${e(localTime(g.expiresAt,true))}"`)}
    ${input('最多次数','extraCount','number',`min="1" max="10000" step="1" required value="${e(g.maxCount)}"`)}
    ${input('冷却秒数','extraCooldown','number',`min="0" max="86400" step="1" required value="${e(g.cooldownSec)}"`)}</div>
    ${check('允许自动执行','extraAutomatic',g.kind==='createPremium'?'disabled':g.automatic===true?'checked':'')}<p class="meta">未勾选时只允许逐笔确认。两种方式均受独立发布开关、当前证据和实际版本约束。</p>
    <button type="button" class="btn small" data-grant-remove>移除此项授权</button></fieldset>`;
}
function params(kind,g={}) {
  if (kind==='budget'||kind==='bid') return [['最低金额（元）','minFen'],['最高金额（元）','maxFen'],['单次变化上限（元）','maxDeltaFen'],['累计变化上限（元）','maxTotalDeltaFen']].map(([t,n])=>moneyInput(t,n,g[n])).join('');
  if(kind==='materialSwitch') return idInput('素材 ID','materialId',g.materialId);
  if(kind==='premiumSwitch'||kind==='premiumRate') return idInput('任务 ID','taskId',g.taskId)+(kind==='premiumRate'?['minRate','maxRate'].map((n,i)=>input(i?'最高溢价比例（%）':'最低溢价比例（%）',n,'text',`inputmode="decimal" required maxlength="20" value="${e(g[n])}"`)).join(''):'');
  if(kind==='createPremium')return input('模板版本摘要','templateDigest','text',`required pattern="[a-f0-9]{64}" maxlength="64" value="${e(g.templateDigest)}"`);
  return '';
}
export function grantFields(plan,current) {
  const p=current.policyV1??{},all=p.extraGrants??[],grants=all.filter(g=>current.accounts.some(a=>a.accountId===g.accountId && a.mode==='auto' && a.aiOff===false && !a.blocked) && Number.isSafeInteger(g.expiresAt) && g.expiresAt>Date.now()),alloc=grants.some(g=>g.kind==='budget')?p.budgetAllocation:null;
  return `<section data-full-grants><h3>跨户分析与逐动作授权</h3>
    ${check('允许本场已核实的同主体户分享脱敏摘要','sharePlanSummary',current.sharePlanSummaryActive===true?'checked':'')}
    <p class="meta">每项绑定一户、一个智擎父项目、一个方向和一个截止时刻。截止按设备时区 ${e(zone)} 填写。留空继续按原项目开关授权运行。</p>
    ${all.length>grants.length?'<p class="alert">上轮已经结束的动作授权未预选。需要继续使用时，请重新指定对象、方向与截止时刻。</p>':''}<div data-grant-rows>${grants.map(g=>grantRow(plan,current,g)).join('')}</div><button type="button" class="btn small" data-grant-add>添加动作授权</button>
    <fieldset data-budget-allocation class="mode-authorization" ${alloc||grants.some(g=>g.kind==='budget')?'':'disabled hidden'}><legend>本场可配置日预算</legend>
    <p class="meta">项目授权上限合计不得超过该户额度，各户额度合计不得超过本场上限。这里分配的是配置额度，实际消耗另行核对。</p>
    ${moneyInput('本场额度（元）','allocationTotal',alloc?.totalFen)}<div class="policy-grid">${plan.accountIds.map(id=>input('户号 '+id+' 额度（元）','allocationAccount','text',`data-account="${e(id)}" inputmode="decimal" maxlength="20" placeholder="未分配" value="${e(rawFen(alloc?.accounts?.find(a=>a.accountId===id)?.limitFen))}"`)).join('')}</div></fieldset></section>`;
}
function allocationVisibility(f) {
  const a=f.querySelector('[data-budget-allocation]');if(a)a.hidden=a.disabled=![...f.querySelectorAll('[name=extraKind]')].some(el=>el.value==='budget');
}
export function bindGrantFields(f,plan,current) {
  const base=f.querySelector('[data-full-grants]');if(!base)return;
  base.addEventListener('click',ev=>{
    if(f.dataset.stale)return;
    if(ev.target.closest('[data-grant-add]')){
      const rows=base.querySelector('[data-grant-rows]');if(rows.children.length>=200)return;
      rows.insertAdjacentHTML('beforeend',grantRow(plan,current));rows.lastElementChild.querySelector('select')?.focus();
    }
    if(ev.target.closest('[data-grant-remove]')) {ev.target.closest('[data-extra-grant]').remove();allocationVisibility(f);}
  });
  base.addEventListener('change',ev=>{
    const row=ev.target.closest('[data-extra-grant]');if(!row||f.dataset.stale)return;
    if(ev.target.name==='extraAccount'){
      const account=accounts(plan,current).find(a=>a.accountId===ev.target.value);
      row.querySelector('[name=extraProject]').innerHTML=opts([['','请选择'],...projects(account)]);
    }
    if(ev.target.name==='extraKind'){
      row.querySelector('[name=extraDirection]').innerHTML=opts([['','请选择'],...(ways[ev.target.value]||[]).map(k=>[k,directions[k]])]);
      row.querySelector('[data-extra-params]').innerHTML=params(ev.target.value);
      const automatic=row.querySelector('[name=extraAutomatic]');automatic.checked=false;automatic.disabled=ev.target.value==='createPremium';allocationVisibility(f);
    }
  });
}
export function readGrantFields(f,plan,p) {
  const box=f.querySelector('[data-full-grants]');if(!box)return;
  p.sharePlanSummary=f.elements.sharePlanSummary.checked;
  const keys=new Set();
  p.extraGrants=[...box.querySelectorAll('[data-extra-grant]')].map(row=>{
    const accountId=get(row,'extraAccount'),projectId=get(row,'extraProject'),kind=get(row,'extraKind'),direction=get(row,'extraDirection');
    need(plan.accountIds.includes(accountId)&&/^\d{1,64}$/u.test(projectId)&&ways[kind]?.includes(direction),'请为每项授权选择本场户号、智擎项目和明确方向。');
    const expiresAt=Date.parse(get(row,'extraUntil')),maxCount=Number(get(row,'extraCount')),cooldownSec=Number(get(row,'extraCooldown'));
    need(Number.isSafeInteger(expiresAt)&&Date.now()<expiresAt&&expiresAt<=Date.parse(plan.endsAt),'授权截止须在当前时刻之后，且不能晚于排期结束。');
    const g={accountId,edition:'standard',projectId,kind,direction,expiresAt,maxCount,cooldownSec,automatic:row.querySelector('[name=extraAutomatic]').checked};
    if(kind==='budget'||kind==='bid')for(const k of ['minFen','maxFen','maxDeltaFen','maxTotalDeltaFen'])g[k]=amount(get(row,k),k==='minFen');
    if(kind==='materialSwitch')g.materialId=get(row,'materialId');
    if(kind==='premiumSwitch'||kind==='premiumRate')g.taskId=get(row,'taskId');
    if(kind==='premiumRate'){g.minRate=get(row,'minRate');g.maxRate=get(row,'maxRate');}
    if(kind==='createPremium')g.templateDigest=get(row,'templateDigest');
    const k=[accountId,projectId,kind,direction,g.materialId,g.taskId,g.templateDigest].join('/');
    need(!keys.has(k),'同一动作、对象和方向的授权重复。');keys.add(k);return g;
  });
  if(p.extraGrants.some(g=>g.kind==='budget')) {
    p.budgetAllocation={totalFen:amount(f.elements.allocationTotal.value.trim()),
      accounts:[...box.querySelectorAll('[name=allocationAccount]')].filter(el=>el.value.trim()).map(el=>({accountId:el.dataset.account,limitFen:amount(el.value.trim(),true)}))};
  }
}
