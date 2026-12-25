import {e,stamp,localTime,lines,facts,btn,input,check,form,val,boundSet,need,objectKey,idString} from './delivery-ui.mjs';

const states={processing:'处理中',verified:'指定范围已有核验记录',partial:'部分完成或待核',queued:'已排队',pending:'待处理',closing:'正在关停',handedOff:'已交接人工',handoff:'已交接人工',ending:'正在交接',revoked:'已撤权',expired:'授权已过期',blocked:'受阻',uncertain:'需核实',failed:'失败',cancelled:'已撤销',releasing:'等待在途许可及结算',draining:'正在核对在途与结算',handed_off:'已交接人工',waiting:'等待回读'};
const state=k=>Object.hasOwn(states,k)?states[k]:k?'待核（'+k+'）':'状态待核';
const scheduledStates={scheduled:'等待预约时刻',launched:'已转入关停批次',revoked:'预约已撤回',expired:'预约授权已过期',invalidated:'预约条件已失效'};
const ed=x=>x==='marketing'?'标准版':x==='standard'?'智擎版':x;
const ids=x=>Array.isArray(x)&&x.every(v=>typeof v==='string'&&/^\d{1,64}$/u.test(v))&&new Set(x).size===x.length;
const available=m=>m.canClose===true&&ids(m.projectIds)&&m.projectIds.length>0&&idString(m.sid)&&ids(m.ledgerProjectIds)&&
  m.projectIds.length===m.ledgerProjectIds.length && m.projectIds.every(id=>m.ledgerProjectIds.includes(id));
const frozenMembers=(plan,members)=>Array.isArray(members)&&members.length>0&&members.length<=100&&new Set(members.map(m=>m?.accountId)).size===members.length&&
  members.every(m=>m&&typeof m.accountId==='string'&&/^\d{1,64}$/u.test(m.accountId)&&(m.planId==null||m.planId===plan.id)&&['handoff','close'].includes(m.intent)&&ids(m.projectIds));
const opQueue=op=>op.queue===undefined?'switch':op.queue; // M1 switch-only records predate the queue field.
const sameOperation=(a,b)=>a.operationKey===b.operationKey && a.planId===b.planId && a.sid===b.sid && opQueue(a)===opQueue(b);
function inBatch(op,m,id) {
  if(op.planId===id) return op.sid===m.sid || (m.pendingAtSubmit||[]).some(old=>sameOperation(op,old));
  return !Object.hasOwn(op,'planId') && opQueue(op)==='switch' && (m.pending||[]).includes(op);
}
function verified(m) {
  const proof=m.proof;
  const switches=proof?.projectSwitches??{};
  return m.status==='verified' && Number.isSafeInteger(m.verifiedAt) && m.verifiedAt>0 &&
    !m.pending?.length && !m.blockers?.length && !m.unlistedProjectIds?.length &&
    proof?.accountId===m.accountId && proof.completeReadback===true && proof.readbackAfterActions===true &&
    Date.parse(proof.readbackAt)===m.verifiedAt && m.projectIds.length>0 &&
    m.projectIds.length===Object.keys(switches).length && m.projectIds.every(id=>switches[id]==='off');
}
const pendingItems=m=>[...(m.pending||[]),...(m.blockers||[]).filter(x=>!(m.pending||[]).some(p=>sameOperation(p,x)))];
const operationLabel=op=>opQueue(op)==='managed'?'逐笔动作':opQueue(op)==='switch'?'项目开关':'来源待核';
function pendingSnapshot(title,rows) {
  if(!rows?.length) return '';
  return `<details><summary>${e(title)}</summary>${lines(rows.map(op=>
    [operationLabel(op),op.operationKey,op.projectId?'项目 '+op.projectId:null,op.sid?'场次 '+op.sid:null,state(op.status)].filter(Boolean).join(' · ')))}</details>`;
}
function account(m,{preview=false,enabled=false,index=0,active=false,historical=false,planId,scheduled=false}={}) {
  const projects=Array.isArray(m.projectIds)?m.projectIds.join('、'):'',other=m.uncoveredEditions;
  const record=facts([['本场 SID',m.sid],[preview?'指定智擎项目':'本批指定关停项目',projects||(m.intent==='handoff'?'本户交接人工':'没有已核实项目')],
    ...(preview?[['账本项目',(m.ledgerProjectIds||[]).join('、')||'没有已核实项目']]:[]),
    ...(!preview && m.intent==='handoff' && ids(m.registeredProjectIds)?[['交接时登记的智擎项目',m.registeredProjectIds.join('、')||'无已登记项目']]:[]),
    ['未覆盖版别',Array.isArray(other)?other.map(ed).join('、')||'未列出':'待核实'],['原因',typeof m.reason==='string'?m.reason:m.reason?.message??'—'],
    ...(!preview?[['逐户意图',m.intent==='close'?'按清单关停':'交接人工'],['逐户结果',state(m.status)],['最后核实时刻',stamp(m.verifiedAt)],
      ...(m.excludedProjectIds?.length?[['已核实为场外项目',m.excludedProjectIds.join('、')]]:[])]:[])]);
  if(preview)return `<fieldset data-close-account="${e(m.accountId)}" class="mode-authorization"><legend>户号 ${e(m.accountId)}</legend>${record}
    <div class="dl-choices"><label class="check"><input type="radio" name="member_${index}" value="handoff" checked>交接人工</label>
    <label class="check"><input type="radio" name="member_${index}" value="close" ${enabled&&available(m)&&(!scheduled||!m.blocked)?'':'disabled'}>关停本户清单</label></div></fieldset>`;
  active=active && !['verified','revoked','handedOff','handed_off','cancelled','failed'].includes(m.status);
  const a='data-account="'+e(m.accountId)+'"';
  return `<article class="delivery-record"><h4>户号 ${e(m.accountId)}${historical?' · 已移出当前排期，本批冻结成员':''}</h4>${record}
    ${pendingItems(m).map(op=>`<p>${operationLabel(op)} · 当前待核指令 ${e(op.operationKey)} · 项目 ${e(op.projectId)} · ${e(state(op.status))}
      ${!inBatch(op,m,planId)?(/^[a-f0-9-]{36}$/iu.test(op.planId)?'<a href="#live-plans/'+encodeURIComponent(op.planId)+'">到原排期核对</a>':idString(op.sid)?'<a href="?sessionId='+encodeURIComponent(op.sid)+'#activity">到原场次核对</a>':'原归属待核'):
        op.status==='uncertain' && ['managed','switch'].includes(opQueue(op))?btn('按原指令复核','recheck',a+' data-key="'+e(op.operationKey)+'" data-queue="'+e(opQueue(op))+'"'):''}</p>`).join('')}
    ${m.lastReadback && m.lastReadback.accountId===m.accountId?facts([['最近一次回读',stamp(Date.parse(m.lastReadback.capturedAt))],['清单完整',m.lastReadback.complete===true?'完整':'不完整'],['盘点版本',m.lastReadback.revision],['逐项目回读',(m.lastReadback.projects||[]).map(p=>p.id+' · '+({on:'开启',off:'关闭',unknown:'待核实'}[p.switch]||'待核实')).join('，')||'未返回项目']]):''}
    ${m.proof?.accountId===m.accountId?facts([['最终关停证明',stamp(Date.parse(m.proof.readbackAt))],['证明版本',m.proof.revision],['回读依据',m.proof.evidence],['确认关闭的项目',Object.entries(m.proof.projectSwitches||{}).filter(([,v])=>v==='off').map(([id])=>id).join('、')||'—']]):''}
    ${m.unlistedProjectIds?.length?'<p>清单外项目 '+e(m.unlistedProjectIds.join('、'))+'</p>':''}
    ${pendingSnapshot('提交时待核快照',m.pendingAtSubmit)}${pendingSnapshot('本户结算时待核快照',m.pendingAtEnd)}
    <div class="tools">${active&&['ending','releasing'].includes(m.status)?btn('重试结算','settle-view',a):active && m.intent==='close'?btn('只读核验本户',m.readOnly?'recheck':'readonly-view',a):''}${active&&m.intent==='close'?btn('本户交接人工','handoff-view',a)+btn('撤回本户关停授权','revoke-view',a):''}
      ${active&&m.unlistedProjectIds?.length?btn('核对场外归属','scope-view',a):''}</div></article>`;
}
export function createPanel(c) {
  let preview,batch,schedule,pending,member;const {plan}=c;
  const storeKey=scheduled=>'ai-ocean/'+(scheduled?'last-close-schedule/':'last-close/')+plan.company+'/'+plan.id;
  const last=(scheduled=false)=>{try{return sessionStorage.getItem(storeKey(scheduled));}catch{return null;}};
  const save=(key,scheduled=false)=>{try{sessionStorage.setItem(storeKey(scheduled),key);}catch {}};
  const endpoint=s=>'closes/'+objectKey(batch.requestKey)+(s?'/'+s:'');
  const schedulePath=key=>'close-schedules/'+objectKey(key);
  const lookup=(key,scheduled=false)=>form(scheduled?'schedule-lookup':'lookup',input(scheduled?'原预约请求键':'原关停请求键','key','text',
    'maxlength="128" required value="'+e(key||'')+'"'),scheduled?'查询原预约':'查询原批次');
  function showBatch(r,key) {
    need(r.planId===plan.id && r.requestKey===key && idString(r.id) && frozenMembers(plan,r.members) &&
      (Number.isSafeInteger(r.finishedAt)&&r.finishedAt>0 || boundSet(plan,r.members)),'未取得此排期逐户批次回执，请按原请求键查询。');
    batch=r;save(key);const complete=r.status==='verified' && r.verifiedStopped===true && r.members.some(m=>m.intent==='close') && r.members.filter(m=>m.intent==='close').every(verified);
    c.show(`<h3>关停批次 · ${e(state(r.status))}</h3>${facts([['原请求键',r.requestKey],['批次编号',r.id],['登记时刻',stamp(r.at)],['关停授权截止',stamp(r.expiresAt)]])}
      <p class="${complete?'note':'alert'}">${complete?'指定范围已逐户核实关停。请对照各户核实时刻。':'尚不能确认指定范围全部关停。已完成的户和待核的户分别列示。'} 本批记录不证明广告此刻仍全部关闭。</p>
      ${r.notice?'<p>'+e(r.notice)+'</p>':''}${r.members.map(m=>account(m,{active:!r.finishedAt,historical:!plan.accountIds.includes(m.accountId),planId:plan.id})).join('')}
      <div class="tools">${btn('刷新本批回执','refresh')}${!r.finishedAt?btn('撤回整个批次的关停授权','revoke-all-view'):''}${btn('返回关停预览','open')}</div>`);
  }
  function showSchedule(r,key) {
    need(r.planId===plan.id && r.requestKey===key && Object.hasOwn(scheduledStates,r.status) && frozenMembers(plan,r.members) &&
      r.members.some(m=>m.intent==='close' && m.projectIds.length) && r.members.every(m=>(m.intent==='close')===Boolean(m.projectIds.length)) &&
      [r.at,r.runAt,r.expiresAt].every(Number.isSafeInteger) && r.at<r.runAt && r.runAt<r.expiresAt &&
      (!r.batch || r.status==='launched' && r.batch.planId===plan.id && r.batch.requestKey===key),'未取得此排期的冻结预约，请按原请求键查询。');
    schedule=r;save(key,true);
    const retrying=r.status==='scheduled' && Number.isSafeInteger(r.retryAt);
    const message=r.batch?'请打开原关停批次逐户查看核验结果。':r.status==='launched'?'原批次回执待核实。':
      retrying?'上次核对未完成。到达授权截止后，系统会结束这次预约。':
      r.status==='scheduled'?'到点会重新核对托管状态和原清单。请按原预约键查看进度。':'请根据预约状态核实后续投放。';
    c.show(`<h3>预约关停 · ${e(retrying?'等待重新核对':scheduledStates[r.status])}</h3>
      ${facts([['原预约请求键',key],['登记时刻',stamp(r.at)],['预约执行',stamp(r.runAt)],['关停授权截止',stamp(r.expiresAt)],
        ['原有复盘预约',r.keepReview?'保留':'撤回'],...(r.retryAt?[['下次核对',stamp(r.retryAt)]]:[]),...(r.reason?[['原因',r.reason]]:[])])}
      <p class="note">${e(message)}</p>
      ${lines(r.members.map(m=>'户号 '+m.accountId+' · '+(m.intent==='close'?'关停智擎项目 '+m.projectIds.join('、'):'交接人工')))}
      <div class="tools">${btn('刷新原预约','schedule-refresh')}${r.status==='scheduled'?btn('撤回预约关停','schedule-revoke-view'):''}${r.batch?btn('查看关停批次与回读','schedule-batch'):''}${btn('返回关停预览','open')}</div>`);
  }
  function showPreview(scheduled=false) {
    const r=preview,key=r.latest?.requestKey||last(),s=r.scheduling;
    const enabled=r.enabled===true && r.members.some(m=>available(m)&&(!scheduled||!m.blocked));
    const max=scheduled?' max="'+e(localTime(s.expiresBy))+'"':'';
    const firstSecond=scheduled?Math.ceil(s.earliestAt/1000)*1000:null;
    const timeFields=scheduled?input('预约执行时刻','runAt','datetime-local','step="1" required min="'+e(localTime(firstSecond))+'"'+max):'';
    const reviews='<fieldset><legend>原有复盘预约</legend><label class="check"><input type="radio" name="reviews" value="keep" required>保留已有预约复盘</label><label class="check"><input type="radio" name="reviews" value="cancel" required>撤回已有预约复盘</label></fieldset>';
    c.show(`<p class="note">${scheduled?'请提前留出核对清单和逐项目提交、回读的时间。到达授权截止、关闭 AI、改为分析或交接后，停止新的预约关停点击。':'即时关停使用独立的批次授权。要停止已经确认的即时关停，请在原批次撤回。'} 交接户可能继续消耗，标准版单元须另行核实。</p>
      ${facts([['清单生成',stamp(r.asOf)],['排期版本',r.revision],['冻结摘要',r.digest],
        ...(scheduled?[['最早可执行',stamp(firstSecond)],['本场托管窗口截止',stamp(s.expiresBy)]]:[])])}
      ${form(scheduled?'schedule-submit':'submit',r.members.map((m,index)=>account(m,{preview:true,enabled,index,scheduled})).join('')+
      (enabled?timeFields+input('关停授权截止','expiresAt','datetime-local','step="1" required'+max)+reviews+
        check(scheduled?'已逐户核对完整清单并授权按预约时刻关停':'已逐户核对完整项目清单及未覆盖范围','ack','required'):
        '<p class="alert">'+(r.enabled===true?'没有具备完整关停条件的户。':'服务端尚未放行整场关停。')+'仍可查询已有批次，或在大屏使用人工交接。</p>'),scheduled?'确认预约关停':'按清单关停',true)}
      ${scheduled?btn('返回即时关停','open'):s?.available===true?btn('预约到点关停','schedule-view'):
        r.enabled&&s?.reason?'<p class="note">'+e(s.reason)+'</p>':''}
      ${lookup(key)}${s?lookup(s.latest?.requestKey||last(true),true):''}`);
    if(!enabled)c.root.querySelector('[data-dl-form='+ (scheduled?'schedule-submit':'submit') +'] button[type=submit]').disabled=true;
  }
  return async function handle(act,el) {
    if(act==='open') {
      let r;try{r=await c.request('close-preview');need(r.planId===plan.id&&idString(r.revision)&&idString(r.digest)&&boundSet(plan,r.members));}
      catch(error){if(error.name==='AbortError')throw error;preview=null;pending=null;c.show('<p class="alert">未取得可操作的当前清单。可以按原请求键查询已有批次或预约。</p>'+lookup(last())+lookup(last(true),true)+btn('重读当前清单','open'));throw error;}
      preview=r;pending=null;return showPreview();
    }
    if(act==='schedule-view') {
      const window=preview?.scheduling;
      need(window?.available===true && Number.isSafeInteger(window.earliestAt) && Number.isSafeInteger(window.expiresBy) && window.earliestAt<window.expiresBy);
      pending=null;return showPreview(true);
    }
    if(act==='submit'||act==='schedule-submit') {
      const scheduled=act==='schedule-submit';
      if(!pending) {
        need(preview?.enabled===true && el.elements.ack.checked && (!scheduled||preview.scheduling?.available===true));
        const members=preview.members.map((m,i)=>{
          const intent=val(el,'member_'+i);need(intent==='handoff'||(intent==='close'&&available(m)&&(!scheduled||!m.blocked)),'清单未核实完整，本户只可交接。');
          return {accountId:m.accountId,intent,projectIds:intent==='close'?[...m.projectIds]:[]};
        });
        need(members.some(m=>m.intent==='close'),'请至少选择一户明确关停。全部交接可使用「结束托管」。');
        const expiresAt=Date.parse(val(el,'expiresAt'));need(Number.isSafeInteger(expiresAt)&&expiresAt>Date.now(),'请明确选择尚未到期的关停授权截止时刻。');
        const runAt=scheduled?Date.parse(val(el,'runAt')):null;
        if(scheduled)need(Number.isSafeInteger(runAt) && runAt>Date.now() && runAt>=preview.scheduling.earliestAt && runAt<expiresAt && expiresAt<=preview.scheduling.expiresBy,
          '请选择不早于授权起点的未来时刻。关停授权截止须晚于预约时刻，且在本场托管窗口内。');
        const keepReview=val(el,'reviews')==='keep';
        pending={expectedRevision:preview.revision,digest:preview.digest,expiresAt,keepReview,members,requestKey:crypto.randomUUID(),...(scheduled&&{runAt})};
        save(pending.requestKey,scheduled);
        for(const x of el.querySelectorAll('input,select'))x.disabled=true;
        const field=c.root.querySelector(scheduled?'[data-dl-form=schedule-lookup] input':'[data-dl-form=lookup] input');if(field)field.value=pending.requestKey;
      }
      return scheduled?showSchedule(await c.confirm('close-schedule',pending),pending.requestKey):showBatch(await c.confirm('close',pending),pending.requestKey);
    }
    if(act==='schedule-lookup'||act==='schedule-refresh') {
      const key=act==='schedule-lookup'?val(el,'key'):schedule.requestKey;
      return showSchedule(await c.request(schedulePath(key)),key);
    }
    if(act==='schedule-batch') return showBatch(schedule.batch,schedule.requestKey);
    if(act==='schedule-revoke-view') {
      need(schedule?.status==='scheduled');
      c.show(facts([['原预约请求键',schedule.requestKey],['预约执行',stamp(schedule.runAt)]])+
        form('schedule-revoke',check('确认停止原预约的后续关停','ack','required'),'确认撤回预约',true)+btn('返回预约记录','schedule-refresh'));
      return;
    }
    if(act==='schedule-revoke') {
      need(schedule?.status==='scheduled' && el.elements.ack.checked);
      const key=schedule.requestKey;
      return showSchedule(await c.request(schedulePath(key)+'/revoke',{}),key);
    }
    if(act==='lookup'||act==='refresh') {
      const key=act==='lookup'?val(el,'key'):batch.requestKey;
      return showBatch(await c.request('closes/'+objectKey(key)),key);
    }
    if(act==='readonly-view'||act==='settle-view'){
      member=batch.members.find(m=>m.accountId===el.dataset.account);need(member&&!batch.finishedAt);
      const readonly=act==='readonly-view';
      c.show(facts([['原请求键',batch.requestKey],['户号',member.accountId]])+
        form(readonly?'readonly':'settle',readonly?'<p class="alert">确认后会停止本批本户尚未派发的关停点击，仅回读清单。已提交操作不能撤回，可能仍有广告开启。</p>'+check('停止本批本户后续点击并只读核验','ack','required'):
          '<p>仅重试本户账本结算，不会新派发关停点击。</p>',readonly?'确认只读核验':'确认重试结算')+btn('返回批次详情','refresh'));return;
    }
    if(act==='readonly'||act==='settle'){
      need(member&&!batch.finishedAt&&(act==='settle'||el.elements.ack.checked));
      return showBatch(await c.request(endpoint('recheck'),{accountId:member.accountId,...(act==='readonly'&&{stopDispatch:true})}),batch.requestKey);
    }
    if(act.endsWith('-view')) {
      const op=act.slice(0,-5);
      member=op==='revoke-all'?null:batch.members.find(m=>m.accountId===el.dataset.account);
      need(member||op==='revoke-all');const msg=op==='scope'?'确认列为场外的每个项目。这些项目仍可能消耗，且不会加入本批权限。':
        op==='handoff'?'将本户后续核对交给人工。已在途操作继续按原键核对。':'停止后续关停派发。已发生的操作和在途回读会保留。';
      const list=op==='scope'?member.unlistedProjectIds.map(id=>check('确认属于场外 '+id,'other','value="'+e(id)+'" required')).join(''):'';
      c.show(facts([['原请求键',batch.requestKey],['范围',member?.accountId||'本批全部尚未完成的关停户']])+form(op,'<p>'+e(msg)+'</p>'+list+check('已核对本次处理范围','ack','required'),'确认本次处理')+btn('返回批次详情','refresh'));return;
    }
    if(['recheck','scope','revoke','handoff','revoke-all'].includes(act)){
      const m=act==='recheck'?batch.members.find(v=>v.accountId===el.dataset.account):member;
      need(act==='revoke-all'||m);
      if(act!=='recheck')need(el.elements.ack.checked);
      const payload=m?{accountId:m.accountId}:{};
      if(act==='recheck'&&el.dataset.key){
        const item=pendingItems(m).find(p=>p.operationKey===el.dataset.key && opQueue(p)===el.dataset.queue && inBatch(p,m,plan.id));
        need(item&&item.status==='uncertain' && ['switch','managed'].includes(el.dataset.queue));
        payload.operationKey=item.operationKey;payload.queue=el.dataset.queue;
      }else if(act==='recheck')need(m.readOnly===true,'请先明确确认是否停止后续点击。');
      if(act==='scope'){
        const selected=new FormData(el).getAll('other');need(ids(selected)&&selected.length===m.unlistedProjectIds.length && m.unlistedProjectIds.every(id=>selected.includes(id)));
        payload.otherProjectIds=selected;
      }
      return showBatch(await c.request(endpoint(act==='revoke-all'?'revoke':act),payload),batch.requestKey);
    }
    throw new Error('未知关停操作');
  };
}
