// Shared presentation and plan-scoped request lifetime for the live desk.
const labels={actions:'逐笔动作',shutdown:'下播关停',templates:'模板与创建',business:'经营复盘',insights:'整场判断',opening:'开场核验'};
export const kinds={budget:'项目日预算',bid:'项目出价',materialSwitch:'视频素材开关',premiumSwitch:'定向溢价任务开关',premiumRate:'任务溢价比例',createPremium:'创建定向溢价任务'};
export const directions={increase:'上调',decrease:'下调',enable:'开启',pause:'暂停',create:'创建'};
export const stages={queued:'已排队，等待派发',running:'处理中',uncertain:'待核实',verified:'已取得核验结果',unchanged:'原值已符合',skipped:'已跳过',cancelled:'已撤销',failed:'失败',dispatched:'已派发，等待回读',pending:'待处理',expired:'已过期'};
export const e=value=>String(value??'').replace(/[&<>"']/gu,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const encode=id=>encodeURIComponent(id);
export const label=(map,key,fallback='待核')=>Object.hasOwn(map,key)?map[key]:fallback;
export const num=n=>Number.isSafeInteger(n)?String(n):'—';
export const yuan=n=>Number.isSafeInteger(n)?(n<0?'−¥':'¥')+(BigInt(Math.abs(n))/100n).toLocaleString('zh-CN')+'.'+String(BigInt(Math.abs(n))%100n).padStart(2,'0'):'—';
export const zone=Intl.DateTimeFormat().resolvedOptions().timeZone||'本机时区';
export const stamp=t=>Number.isSafeInteger(t)&&t>0?new Date(t).toLocaleString('zh-CN',{hour12:false}):'—';
export const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
export const idString=s=>typeof s==='string' && s.length>0 && s.length<=256;
export const amount=(s,allowZero=false)=>{
  if (typeof s!=='string' || !/^\d+(?:\.\d{1,2})?$/u.test(s)) throw new Error('金额须以元填写，最多两位小数。');
  const [a,b='']=s.split('.'),v=Number(a+b.padEnd(2,'0'));
  if (!Number.isSafeInteger(v) || (!allowZero && v===0)) throw new Error('金额超出范围。');
  return v;
};
export const localTime=(t,ms=false)=>{
  if (!Number.isSafeInteger(t) || t<=0) return '';
  const d=new Date(t);
  return new Date(t-d.getTimezoneOffset()*60000).toISOString().slice(0,ms?23:19);
};
export const val=(f,n)=>String(new FormData(f).get(n)??'').trim();
export const lines=(xs,empty='')=>Array.isArray(xs)&&xs.length?'<ul class="dl-lines">'+xs.map(x=>'<li>'+e(x)+'</li>').join('')+'</ul>':empty;
export const facts=rows=>'<dl class="delivery-facts">'+rows.map(([a,b])=>'<div><dt>'+e(a)+'</dt><dd>'+e(b??'—')+'</dd></div>').join('')+'</dl>';
export const btn=(t,act,extra='',disabled=false)=>`<button type="button" class="btn small" data-dl="${act}" ${extra} ${disabled?'disabled':''}>${e(t)}</button>`;
export const input=(title,name,type='text',attrs='')=>`<label class="field">${e(title)}<input name="${e(name)}" type="${type}" ${attrs}></label>`;
export const opts=(items,sel='')=>items.map(([k,v])=>`<option value="${e(k)}" ${k===sel?'selected':''}>${e(v)}</option>`).join('');
export const select=(t,n,items,sel='',attrs='')=>`<label class="field">${e(t)}<select aria-label="${e(t)}" name="${e(n)}" ${attrs}>${opts(items,sel)}</select></label>`;
export const check=(t,n,attrs='')=>`<label class="check"><input type="checkbox" name="${e(n)}" ${attrs}><span>${e(t)}</span></label>`;
export const form=(act,body,submit,danger=false)=>`<form data-dl-form="${act}" class="form">${body}<div class="dialog-actions"><button type="submit" class="btn ${danger?'danger':'primary'}">${e(submit)}</button></div></form>`;
export function need(ok,msg='回执的对象、范围或版本不符，请重新读取。') {if (!ok) throw new Error(msg);}
export function bound(plan,row) {return plain(row) && (row.company==null||row.company===plan.company) && plan.accountIds.includes(row.accountId) && (row.planId==null||row.planId===plan.id);}
export function boundSet(plan,rows) {return Array.isArray(rows) && rows.length===plan.accountIds.length && rows.every(r=>bound(plan,r)) && new Set(rows.map(r=>r.accountId)).size===rows.length;}
export function query(path,values) {
  const q=new URLSearchParams(Object.entries(values).filter(([,v])=>v!=null&&v!==''));
  return path+(q.size?'?'+q:'');
}
export function objectKey(value) {
  need(idString(value) && value!=='.' && value!=='..' && !/[\\/]/u.test(value),'记录编号无效，请重新读取。');return encode(value);
}
const loaders={opening:()=>import('./delivery-opening.mjs'),shutdown:()=>import('./delivery-shutdown.mjs'),actions:()=>import('./delivery-actions.mjs'),
  templates:()=>import('./delivery-templates.mjs'),business:()=>import('./delivery-business.mjs'),insights:()=>import('./delivery-business.mjs')};
const volatileKeys=new Map();
function clearKey(plan,slot) {
  const key=JSON.stringify(['ai-ocean/delivery',plan.company,plan.id,slot]);volatileKeys.delete(key);try{sessionStorage.removeItem(key);}catch{}
}
function stableKey(plan,slot) {
  // Only opaque operation IDs go into session storage. Never store amounts, grants or a receipt.
  const k=JSON.stringify(['ai-ocean/delivery',plan.company,plan.id,slot]);
  let stored;try {stored=sessionStorage.getItem(k);}catch {}
  if (typeof stored==='string' && /^[a-f0-9-]{36}$/iu.test(stored)) return stored;
  if (volatileKeys.has(k)) return volatileKeys.get(k);
  const key=crypto.randomUUID();if(volatileKeys.size>=256)volatileKeys.delete(volatileKeys.keys().next().value);
  volatileKeys.set(k,key);try {sessionStorage.setItem(k,key);} catch {}
  return key;
}
export async function startDelivery(tool,{plan,companyName,call,openDialog,body,isCurrent}) {
  need(Object.hasOwn(loaders,tool) && plan.managedDeliveryFull===true,'当前服务没有提供此排期能力。');
  const module=await loaders[tool]();if (!isCurrent()) return;
  openDialog(labels[tool],`<section data-delivery-panel aria-label="${e(labels[tool])}"><p class="dl-scope">${e(companyName)} · ${e(plan.anchor)} · ${e(plan.id)} · 时区 ${e(zone)}</p><div data-dl-content aria-live="polite">正在读取本场记录…</div><p class="dialog-error" data-dl-error role="alert" hidden></p></section>`);
  const root=body.querySelector('[data-delivery-panel]'),content=root.querySelector('[data-dl-content]'),err=root.querySelector('[data-dl-error]');
  const modal=root.closest('dialog');
  const alive=()=>isCurrent()&&root.isConnected&&modal?.open;
  let busy=false;
  const ctx={plan,root,tool,key:slot=>stableKey(plan,slot),releaseKey:slot=>clearKey(plan,slot),alive,
    async request(part,payload) {
      if(!alive())throw new DOMException('页面已切换','AbortError');
      const result=await call(part,payload);
      if(!alive())throw new DOMException('页面已切换','AbortError');
      need(result!=null && (result.company==null||result.company===plan.company) && (result.planId==null||result.planId===plan.id));return result;
    },
    show(html) {
      if(!alive())return;
      content.innerHTML=html;
      err.hidden=true;
      // The previous form may have been scrolled to its submit button.
      modal.scrollTop=0;
    },
    async confirm(part,payload,{retryConflict=false}={}) {
      try {return await ctx.request(part,payload);}
      catch(error) {if(error.name==='AbortError')throw error;
        if(error.status===409){if(retryConflict)throw new Error('归档未获回执，请沿原请求键重试。'+error.message);
          throw Object.assign(new Error('版本或清单有变化，请重新打开预览并核对。'+error.message),{status:409,stale:true});}
        if(error.status && error.status<500)throw error;
        throw new Error('未取得回执，保留原请求键。可重试同一笔，或在记录中按原键核对。'+error.message);
      }
    },
  };
  const run=async(work,control)=>{
    if(busy||!alive())return;
    busy=true;err.hidden=true;root.setAttribute('aria-busy','true');const disabled=control?.disabled;
    if(control) control.disabled=true;
    try {await work();} catch(error) {if(alive()&&error.name!=='AbortError'){if(error.stale && control?.type==='submit')control.dataset.stale='true';err.hidden=false;err.textContent=error.message;}}
    finally {busy=false;root.removeAttribute('aria-busy');if(control?.isConnected)control.disabled=Boolean(disabled||control.dataset.stale);}
  };
  const handler=module.createPanel(ctx);
  root.addEventListener('click',event=>{
    const el=event.target.closest('button[data-dl]');if(el&&root.contains(el)){event.stopPropagation();void run(()=>handler(el.dataset.dl,el),el);}
  });
  root.addEventListener('submit',event=>{
    const f=event.target;if(!f.matches('[data-dl-form]'))return;
    event.preventDefault();event.stopPropagation();void run(()=>handler(f.dataset.dlForm,f,event.submitter),event.submitter);
  });
  await run(()=>handler('open'));
}
