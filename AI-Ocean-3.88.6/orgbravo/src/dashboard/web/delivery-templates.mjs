import {e,stamp,label,need,bound,idString,plain,num,yuan,stages,facts,lines,form,btn,check,input,select,val,query,objectKey} from './delivery-ui.mjs';
const states={...stages,preview:'已冻结，尚未提交',previewed:'已冻结，尚未提交',prepared:'已准备'};
const differences={matched:'一致',different:'不一致',differences:'有差异',unknown:'证据不足',unverified:'待核实',missing:'缺失',extra:'额外项',duplicate:'重复',not_applicable:'不适用'};
const fields={name:'任务名称',regions:'地域',genders:'性别',ages:'年龄',bidMode:'出价方式',rate:'溢价百分比',bidFen:'任务出价',budgetMode:'预算方式',budgetFen:'任务日预算',parentBidFen:'项目基价',parentBudgetFen:'项目预算'};
const choice=plan=>[['','请选择'],...plan.accountIds.map(id=>[id,id])];
const tree=(v,depth=0)=>Array.isArray(v)?v.slice(0,30).map(x=>tree(x,depth+1)).join('、'):plain(v)?depth>2?'…':Object.entries(v).slice(0,25).map(([k,x])=>k+' '+tree(x,depth+1)).join('，'):String(v??'—').slice(0,450);
const area=(title,name,required=false)=>`<label class="field">${e(title)}<textarea name="${name}" rows="4" maxlength="900000" spellcheck="false" ${required?'required':''}></textarea></label>`;
function readJSON(f,name) {
  const raw=val(f,name);if(!raw)return undefined;
  need(new TextEncoder().encode(raw).length<=900000,'表单记录过大，请分次导入。');
  let v;try {v=JSON.parse(raw);}catch {throw new Error('无法解析 JSON，请核对读取记录或覆盖项。');}
  if(name==='captures'){v=Array.isArray(v)?v:Array.isArray(v?.captures)?v.captures:[v];need(v.length>0&&v.length<=16&&v.every(plain),'每次需一至十六份表单读取记录。');}
  else need(plain(v),'覆盖项须为按模板层和字段组织的 JSON 对象。');
  return v;
}
const back=()=>btn('返回模板列表','open');
const prettyFields=data=>Object.entries(data||{}).map(([k,v])=>[fields[k]??k,k.endsWith('Fen')?yuan(v):k==='rate'&&typeof v==='string'?v+'%':tree(v)]);
function reportView(r) {
  const rec=r.legacyRecovery;
  return `<h3>模板差异核对</h3>${facts([['结论',label(differences,r.status??r.verdict)],['模板版本摘要',r.templateDigest],['比较范围',r.mode==='content_only'?'仅内容':'表单与范围']])}
    ${lines(r.missing)}${(r.layers||[]).map(l=>`<article class="delivery-record"><h4>${e(l.key)} · ${e(label(differences,l.status))}</h4>
      ${(l.fields||[]).map(f=>`<p><strong>${e(f.field??f.key)}</strong> · ${e(label(differences,f.status))}<br>模板 ${e(tree(f.expected))} · 目标页 ${e(tree(f.actual))}</p>`).join('')}
      ${Object.entries(l.collections||{}).map(([n,v])=>'<p>'+e(n)+' · '+e(tree(v.items||v))+'</p>').join('')}
      ${l.noComparableItems?'<p>没有可比字段。</p>':''}${l.coverageIssues?'<p>覆盖缺口 · '+e(tree(l.coverageIssues))+'</p>':''}</article>`).join('')}
    ${r.parentLinks?.length?'<p>父子归属 · '+e(tree(r.parentLinks))+'</p>':''}
    ${rec?.next==='childDraftOnly'&&rec.parentCreationAllowed===false&&rec.platformWrite===false&&idString(rec.parentProjectId)?'<p class="note">既有父项目 '+e(rec.parentProjectId)+' 已绑定本业务意图，仅继续核对子单元草稿，不会重建父项目。</p>':''}${back()}`;
}
export function createPanel(c) {
  const {plan}=c;let library,intents,template,intent,listCursors={},formIntent=null,creationReleased=false,modeInfo;
  const base=()=> 'create-intents/'+objectKey(intent.intentId);
  async function open(which,cursor) {
    if(!which)listCursors={};else listCursors[which]=cursor;
    const [t,i,caps,mode]=await Promise.allSettled([c.request(query('templates',{cursor:listCursors.templates})),
      c.request(query('create-intents',{cursor:listCursors.intents})),c.request('actions?limit=1'),c.request('mode?mode=suggest')]);
    // Recovery remains available if template learning or capability discovery is unavailable.
    const get=result=>result.status==='fulfilled'?result.value:null;
    library=get(t);intents=get(i);modeInfo=get(mode);
    if(library)need(Array.isArray(library.templates)&&library.templates.every(v=>bound(plan,v)));
    if(intents)need(Array.isArray(intents.intents)&&intents.intents.every(v=>bound(plan,v)));
    creationReleased=get(caps)?.capabilities?.some?.(v=>v.kind==='createPremium' && v.direction==='create' && v.confirmed===true)===true;
    const issue=[t,i,caps,mode].filter(v=>v.status==='rejected').map(v=>v.reason.message);
    c.show(`<p class="note">模板保存可复用的设置。创建先核对已有父项目和完整任务清单，新对象不会继承托管授权。</p>${lines(issue)}
      <div class="dl-section"><h3>模板版本</h3>${btn('学习模板','learn-view')}${(library?.templates||[]).map((v,i)=>`<article class="delivery-record"><strong>${e(v.name)} · 版本 ${e(v.version)}</strong>${facts([['来源户号',v.accountId],['模板摘要',v.templateDigest],['模板层',(v.layers||[]).join('、')],['记录时间',stamp(v.createdAt)]])}
        ${lines(v.missing)}<div class="tools">${btn('核对模板差异','diff-view','data-index="'+i+'"')}${(v.layers||[]).some(k=>k==='premium'||String(k).endsWith('.premium')||String(k).endsWith('/premium'))?btn('预览创建意图','intent-view','data-index="'+i+'"'):''}</div></article>`).join('')||(library?'<p>暂无已学习版本。</p>':'')}
      ${library?.nextCursor?btn('下一页模板','more-templates'):''}</div>
      <h3>创建意图与原回执</h3>${(intents?.intents||[]).map((v,i)=>`<article class="delivery-record"><strong>${e(label(states,v.status))}</strong><p>户号 ${e(v.accountId)} · 项目 ${e(v.projectId)} · 业务意图 ${e(v.intentKey)}</p>
      ${btn('查看创建清单','detail','data-index="'+i+'"')}</article>`).join('')||(intents?'<p>暂无已登记的创建意图。</p>':'')}
      ${intents?.nextCursor?btn('下一页意图','more-intents'):''}${btn('刷新模板与意图','open')}`);
  }
  function present(r,expected={}) {
    need(bound(plan,r)&&idString(r.intentId)&&idString(r.digest)&&idString(r.expectedRevision)&&r.authorityInherited===false&&
      ['intentId','intentKey','accountId','projectId','templateDigest'].every(k=>expected[k]==null||r[k]===expected[k]));
    intent=r;
    const a=r.action,done=r.status==='verified'&&idString(r.createdId),preview=['preview','previewed'].includes(r.status);
    const active=modeInfo?.accounts?.some(a=>a.accountId===r.accountId && a.mode==='auto' && a.aiOff===false && !a.blocked);
    const grant=active && modeInfo?.policyV1?.extraGrants?.some(g=>g.kind==='createPremium' && g.edition==='standard' && g.direction==='create' && g.accountId===r.accountId && g.projectId===r.projectId && g.templateDigest===r.templateDigest && g.expiresAt>Date.now());
    const allowed=preview&&creationReleased&&grant&&modeInfo?.revision===r.expectedRevision&&r.before?.complete===true&&Array.isArray(r.before?.ids);
    const reason=!creationReleased?'服务端未独立放行创建。':!grant?'本场缺少该户、父项目和模板版本的创建授权。':modeInfo?.revision!==r.expectedRevision?'授权版本已变化，请核对原意图。':'创建前清单证据不足。';
    c.show(`<h3>冻结的创建清单</h3>${facts([['状态',r.status==='verified'&&!done?'创建 ID 待核实':label(states,r.status)],['业务意图键',r.intentKey],['创建意图编号',r.intentId],
      ['户号',r.accountId],['智擎父项目',r.projectId],['模板摘要',r.templateDigest],['冻结摘要',r.digest],['排期版本',r.expectedRevision],['创建前全量清单',r.before?.complete?'已读取':'不完整'],
      ['读取时刻',stamp(r.before?.readAt)],['创建前任务 ID',r.before?.ids?.join('、') || (r.before?.complete===true&&r.before.ids?.length===0?'已核实为零':'—')],['提交请求键',r.requestKey],
      ['新任务 ID',done?r.createdId:'尚未核实'],['实际点击',a?.clicked===true?'已点击':a?.clicked===false?'未点击':'待核实']])}
      <h4>本次生效设置</h4>${facts(prettyFields(r.params))}${r.overrides&&Object.keys(r.overrides).length?'<p>覆盖项 · '+e(tree(r.overrides))+'</p>':''}
      ${lines(r.checklist)}${r.note||a?.note?'<p class="alert">'+e(r.note||a.note)+'</p>':''}<p>新任务不会继承原托管权限。</p>
      ${preview?(allowed?form('confirm',check('已核对目标、模板和创建范围','ack','required'),'确认本次创建',true):'<p class="alert">'+e(reason)+'</p>'):''}
      <div class="tools">${back()}${btn('按原意图刷新','refresh')}
        ${r.status==='uncertain'?btn('只读核对创建结果','recheck'):''}${preview||['queued','running','uncertain'].includes(r.status)?btn('撤销创建意图','revoke-view'):''}</div>`);
  }
  return async function handle(op,el) {
    if(op==='open')return open();
    if(op==='more-templates'||op==='more-intents'){const t=op==='more-templates';return open(t?'templates':'intents',t?library.nextCursor:intents.nextCursor);}
    if(op==='learn-view') {
      c.show(form('learn',select('来源户号','accountId',choice(plan),'','required')+input('模板名称','name','text','required maxlength="100"')+
        '<p class="meta">粘贴已有只读表单工具导出的 JSON。支持单份记录或最多十六份记录的数组。</p>'+area('读取记录 JSON','captures',true),'保存模板版本')+back());return;
    }
    if(op==='learn'){
      const accountId=val(el,'accountId');need(plan.accountIds.includes(accountId));
      const r=await c.request('templates/learn',{accountId,name:val(el,'name'),captures:readJSON(el,'captures')});
      need(bound(plan,r)&&r.accountId===accountId&&idString(r.templateDigest));return open();
    }
    if(op==='diff-view'||op==='intent-view'){
      template=library.templates[Number(el.dataset.index)];need(bound(plan,template));
      const stamp=facts([['模板',template.name],['版本',template.version],['来源户号',template.accountId],['模板摘要',template.templateDigest]]);
      if(op==='diff-view'){
        const legacy=template.editions?.includes('legacy')||template.layers?.some(k=>String(k).includes('legacy'));
        c.show(stamp+form('diff',area('目标页读取记录 JSON','captures',true)+area('分层覆盖项 JSON（可选）','overrides')+check('仅比较内容','contentOnly')+
          (legacy?input('旧版业务意图键（可选）','legacyIntentKey','text','maxlength="128"')+input('已核实的旧版父项目 ID（可选）','targetParentId','text','inputmode="numeric" pattern="[0-9]{1,64}"'):''),
          '读取差异')+back());return;
      }
      formIntent=null;
      c.show(stamp+form('freeze',select('目标户号','accountId',choice(plan),'','required')+input('父项目 ID','projectId','text','inputmode="numeric" pattern="[0-9]{1,64}" required')+
        input('本次业务意图键','intentKey','text','required maxlength="128" value="'+e(crypto.randomUUID())+'"')+
        '<p class="meta">保留此业务键可核对同一次创建。如有明确变更，仅填写需要替换的模板字段。</p>'+area('创建覆盖项 JSON（可选）','overrides')+
        '<p class="meta">覆盖项使用 premium 层。地域、年龄和性别沿用实际标签，金额填整数分，下发前再确认逐项设置。</p>','冻结本次清单')+back());return;
    }
    if(op==='diff'){
      const r=await c.request('templates/diff',{templateDigest:template.templateDigest,captures:readJSON(el,'captures'),overrides:readJSON(el,'overrides'),
        contentOnly:el.elements.contentOnly.checked,legacyIntentKey:val(el,'legacyIntentKey')||undefined,targetParentId:val(el,'targetParentId')||undefined});
      need(r.templateDigest===template.templateDigest);c.show(reportView(r));return;
    }
    if(op==='freeze'){
      if(!formIntent){
        const accountId=val(el,'accountId');need(plan.accountIds.includes(accountId));
        formIntent={accountId,projectId:val(el,'projectId'),templateDigest:template.templateDigest,intentKey:val(el,'intentKey'),overrides:readJSON(el,'overrides')};
      }
      const fields=[...el.querySelectorAll('input,textarea,select')];fields.forEach(f=>{f.disabled=true;});
      try{const r=await c.confirm('create-intents/preview',formIntent);return present(r,formIntent);}
      catch(error){if(error.status>=400 && error.status<500 && !error.stale){formIntent=null;fields.forEach(f=>{f.disabled=false;});}throw error;}
    }
    if(op==='detail'||op==='refresh'){
      const previous=op==='refresh'?intent:intents.intents[Number(el.dataset.index)];need(bound(plan,previous));
      return present(await c.request('create-intents/'+objectKey(previous.intentId)),previous);
    }
    if(op==='confirm'){
      need(el.elements.ack.checked && ['preview','previewed'].includes(intent.status));
      const requestKey=c.key('create/'+intent.intentId+'/'+intent.digest);
      const r=await c.confirm(base()+'/confirm',{requestKey,digest:intent.digest,expectedRevision:intent.expectedRevision});
      need(r.requestKey===requestKey);return present(r,intent);
    }
    if(op==='revoke-view'){
      c.show(facts([['创建意图',intent.intentId],['户号',intent.accountId],['父项目',intent.projectId]])+
        form('revoke','<p>停止后续派发，保留已发生操作和原键回执。</p>','确认撤销创建意图')+btn('返回意图','refresh'));return;
    }
    if(op==='revoke'||op==='recheck')return present(await c.request(base()+'/'+op,{}),intent);
    throw new Error('未知模板或创建操作');
  };
}
