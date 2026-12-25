import assert from 'node:assert/strict';
import test from 'node:test';
import * as platform from '../src/dashboard/platform.mjs';

const accountId='00310', projectId='00071',sessionId='desk-managed-test', key='budget-ticket-1';
const action={accountId,projectId,kind:'budget',edition:'standard',expectedFen:22000,targetFen:25000,effective:'now'};
const req=(options={})=>({accountId,sessionId,key,action,timeZone:'UTC',
  bookRequest:{accountId,sessionId,key,projectId,kind:'budget',source:'confirm',roundId:'round-1',proposalDigest:'a'.repeat(64),
    expected:22000,target:25000,revision:2,expiresAt:Date.now()+30000},
  checkAllowed:()=>true,onBrowserCommit:()=>()=>{},...options});

test('整场成员没有独立关停批次时，在读取账本和工作区之前拒绝，不落入独立场次执行',async()=>{
  const seen=[];
  const result=platform.setEnabled({accountId,projectId,sessionId,key,source:'close',expected:null,enabled:false,
    planAiMember:true,checkAllowed:()=>true},{ledger:{inspect:()=>{seen.push('legacy');return null;}},
    useAccount:()=>{seen.push('browser');throw Error('意外进入旧路径');}});
  await assert.rejects(result,/批次|授权范围/u);
  assert.deepEqual(seen,[]);
});

test('关停原键从公司库恢复的明确未点，首次回读失败、再核及再次重放都保留',async()=>{
  const closeGrant={accountId,projectIds:[projectId],closeId:'close-1',revision:3,inventoryRevision:5,expiresAt:Date.now()-1};
  const r={accountId,projectId,sessionId,key,closeGrant,planAiMember:true,source:'close',enabled:false,expected:null,
    knownDispatched:true,knownClicked:false,reconcileOnly:true};
  let row={accountId,projectId,field:'project-switch',newValue:'off',oldValue:'on',status:'dispatched',clicked:null,dispatchedAt:'x'};
  const book={closeRequest:()=>({}),inspectManaged:async()=>({...row}),finishManaged:async(_q,v)=>{
    row={...row,...v,...(typeof v.observed==='boolean' && {observed:v.observed?'on':'off'})};return {receipt:{...row}};}};
  let readable=false;
  const useAccount=(_r,work)=>work(async op=>{assert.equal(op,'read');if(!readable)throw Error('模拟断开');return {observed:false,disabled:false};});
  const first=await platform.setEnabled(r,{book,useAccount});assert.equal(first.status,'uncertain');assert.equal(first.clicked,false);assert.equal(row.clicked,false);
  readable=true;
  const again={...r,knownClicked:null};
  for(let i=0;i<2;i++){const out=await platform.setEnabled(again,{book,useAccount});assert.equal(out.status,'unchanged');assert.equal(out.clicked,false);}
});

test('金额令牌的原值、目标、父项目及字段须与冻结提案精确一致',async()=>{
  assert.equal(typeof platform.executeManagedAction,'function');
  for (const change of [{target:25001},{expected:22001},{projectId:'00072'},{kind:'bid'},{accountId:'310'},{key:'new-key'}]) {
    const r=req();
    r.bookRequest={...r.bookRequest,...change};
    await assert.rejects(platform.executeManagedAction(r,{useAccount:()=>assert.fail('不应打开工作区')}),/不一致|绑定/u);
  }
});

test('暂停最后可投素材的明确确认只来自本键账本，页面收到的摘要、来源和确认完全匹配',async()=>{
  const digest='a'.repeat(64),materialId='0009';
  const a={accountId,projectId,materialId,kind:'materialSwitch',edition:'standard',expectedEnabled:true,targetEnabled:false};
  const mk=()=>{const r=req({action:{...a}});r.bookRequest={...r.bookRequest,materialId,kind:a.kind,expected:true,target:false};return r;};
  const wrong=mk();wrong.action={...a,lastMaterialConfirmed:true,lastMaterialDigest:digest};
  await assert.rejects(platform.executeManagedAction(wrong,{ledger:{inspectManaged:()=>assert.fail('未绑定摘要不能打开账本')}}),/最后|末条|确认/u);
  const r=mk();r.bookRequest.lastMaterialDigest=digest;
  let observed;
  const f=failedReadFixture(),useAccount=(_r,work)=>work(null,fields=>{observed=fields.action;return {clicked:false};});
  const out=await platform.executeManagedAction(r,{ledger:f.ledger,useAccount});
  assert.equal(out.status,'skipped');assert.equal(observed.source,'confirm');assert.equal(observed.proposalDigest,digest);
  assert.equal(observed.lastMaterialConfirmed,true);assert.equal(observed.lastMaterialDigest,digest);
});

// The actual executor and page-ready protocol run against a deterministic external page.
// This small receipt double also models a dashboard restarting with no in-memory click state.
function failedReadFixture() {
  let row=null,failRead=true,visible=22000,deny=false,clicks=0;
  const acks=[],ops=[];
  const ledger={
    inspectManaged:async()=>row && {...row},
    prepareManaged:async()=>({receipt:{...(row={status:'prepared',dispatchedAt:null,browserPermit:null})}}),
    reserveManaged:async(q,_observed,ticket)=>({proceed:true,receipt:{...(row={...row,browserPermit:ticket})},expiresAt:q.expiresAt}),
    consumeManaged:(_q,ticket)=>{if(row.browserPermit!==ticket||deny)return false;row={...row,browserPermit:null,dispatchedAt:new Date().toISOString(),status:'dispatched'};return true;},
    finishManaged:async(_q,{status,note,observed,clicked})=>{
      row={...row,status,note,...(observed!=null&&{observed:(observed/100).toFixed(2)}),...(typeof clicked==='boolean'&&{clicked})};
      return {receipt:{...row}};
    }
  };
  const f={useAccount:async(r,run)=>run(async operation=>{
    ops.push(operation);
    if(operation!=='managedReadback') throw Error('恢复不得试填或提交');
    if(failRead)throw Error('离线模拟刷新失败');
    return {observed:visible,verified:visible===25000};
  },async(_fields,commit)=>{
    ops.push('managedCommit');
    let sent=false;
    await commit(()=>{sent=true;},new AbortController().signal,{observed:22000});
    if(!sent)return {clicked:false};
    if(f.loseBefore) throw Error('模拟进程在返回点击结果前中断');
    if(!f.external){clicks++;visible=25000;} else visible=25000;
    return {clicked:!f.external};
  }),ledger,acks,ops,readable:()=>{failRead=false;},clicks:()=>clicks,row:()=>row,
    revoke:()=>{deny=true;},ack:()=>clicked=>acks.push(clicked)};
  return f;
}
test('明确已点和明确未点分别在首次回读失败时入账，同键重启不重复且保留原证据',async()=>{
  for(const external of [false,true]) {
    const f=failedReadFixture();f.external=external;
    const r=req({onBrowserCommit:f.ack});
    const lost=await platform.executeManagedAction(r,f);
    assert.equal(lost.status,'uncertain');assert.deepEqual(f.acks,[!external]);
    assert.equal(f.row().clicked,!external,'首次独立回读前后的原键都要保留确切回执');
    f.readable();f.revoke();
    const recovered=await platform.executeManagedAction({...r,reconcileOnly:true,checkAllowed:()=>false},f);
    assert.equal(recovered.clicked,!external);
    assert.equal(recovered.status,external?'unchanged':'verified');
    assert.equal(f.clicks(),external?0:1);
    const original=await platform.executeManagedAction(r,f);
    assert.deepEqual([original.status,original.clicked],[recovered.status,!external]);
    assert.equal(f.ops.filter(x=>x==='managedCommit').length,1);
  }
});
test('同步消费与登记占用的时间须从交给浏览器的剩余许可中扣除',async()=>{
  const f=failedReadFixture(),consume=f.ledger.consumeManaged,delay=()=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,40);
  f.ledger.consumeManaged=(...args)=>{delay();return consume(...args);};
  let registered,sent;
  const r=req({onBrowserCommit:(deadline,ms)=>{registered={ms,left:deadline-Date.now()};delay();return ()=>{};}});
  const useAccount=(_r,work)=>work(async()=>({observed:25000,verified:true}),async(_fields,commit)=>{
    await commit((end,ms)=>{sent={ms,left:end-Date.now()};},new AbortController().signal,{observed:22000});return {clicked:true};
  });
  assert.equal((await platform.executeManagedAction(r,{ledger:f.ledger,useAccount})).status,'verified');
  assert.ok(registered.ms<=registered.left+2);assert.ok(sent.ms<=sent.left+2);assert.ok(sent.ms<registered.ms);
});
test('单调钟比整毫秒墙钟先走时，缩短绝对截止使公司登记与实际发放的双时限一致',async t=>{
  const now=Date.now(),f=failedReadFixture(),consume=f.ledger.consumeManaged;
  t.mock.method(Date,'now',()=>now);
  f.ledger.consumeManaged=(...args)=>{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);return consume(...args);};
  const check=(end,ms)=>assert.ok(end-Date.now()>0 && end-Date.now()<=ms);
  const useAccount=(_r,work)=>work(async()=>({observed:25000,verified:true}),async(_fields,commit)=>{
    await commit(check,new AbortController().signal,{observed:22000});return {clicked:true};});
  const out=await platform.executeManagedAction(req({onBrowserCommit:(end,ms)=>{check(end,ms);return ()=>{};}}),{ledger:f.ledger,useAccount});
  assert.equal(out.status,'verified',out.note);
});
test('公司登记后墙钟回拨，即使仍高于消费前时刻，也不能给页面更长的许可',async t=>{
  let wall=Date.now(),sent=false,registered=0;
  t.mock.method(Date,'now',()=>wall);
  const f=failedReadFixture(),consume=f.ledger.consumeManaged;
  f.ledger.consumeManaged=(...args)=>{wall+=20;return consume(...args);};
  const useAccount=(_r,work)=>work(()=>assert.fail('未交付不能报告已核实'),async(_fields,commit)=>{
    await commit(()=>{sent=true;},new AbortController().signal,{observed:22000});return {clicked:false};});
  const out=await platform.executeManagedAction(req({onBrowserCommit:()=>{registered++;wall--;return ()=>{};}}),{ledger:f.ledger,useAccount});
  assert.equal(registered,1);assert.equal(sent,false);assert.equal(out.status,'uncertain');assert.match(out.note,/过期|撤回/u);
});
test('新进程丢失页面点击回执后，原键只能回读，待核不能补写点击事实',async()=>{
  const f=failedReadFixture();f.loseBefore=true;
  const r=req({onBrowserCommit:f.ack});
  assert.equal((await platform.executeManagedAction(r,f)).status,'uncertain');
  f.readable();
  const next=await platform.executeManagedAction({...r,reconcileOnly:true},f);
  assert.equal(next.status,'uncertain');assert.equal(next.clicked,null);assert.equal(f.acks.length,0);
  assert.deepEqual(f.ops,['managedCommit','managedReadback']);
});
test('已生效或未申请许可的原键不得跨动作类型、申请键或创建前清单恢复',async()=>{
  const r=req(),f=failedReadFixture();
  const create={...action,expectedFen:undefined,targetFen:undefined,kind:'createPremium',paramsDigest:'c'.repeat(64),
    templateDigest:'d'.repeat(64),intentId:'intent-1',params:{name:'本地任务'},
    before:{complete:true,ids:['001','001'],projectId,accountId}};
  await assert.rejects(platform.executeManagedAction({...r,action:create,reconcileOnly:true},f),/前清单/u);
  assert.deepEqual(f.ops,[]);
});


test('本地已登记派发或点击，Python 原键丢失或回滚到准备态时保留待核，不能释放',async()=>{
  for(const saved of [null,{status:'prepared',dispatchedAt:null},{status:'skipped',dispatchedAt:null}]){
    for(const known of [{knownDispatchedAt:Date.now()},{knownClicked:true}]){
      const r=req({reconcileOnly:true,...known});
      let writes=0;
      const deps={ledger:{inspectManaged:async()=>saved,finishManaged:async()=>{writes++;return {receipt:saved};}},
        useAccount:(_r,run)=>run(()=>assert.fail('账本冲突不得按新请求开浏览器'))};
      const res=await platform.executeManagedAction(r,deps);
      assert.equal(res.status,'uncertain');assert.equal(writes,0);
    }
  }
});

test('创建判重在关闭原表单前按原键落账，即使人工另建同名同配置也不能核实为本笔创建',async()=>{
  const {digestOf}=await import('../src/dashboard/create-premium-model.mjs');
  const params={name:'合成任务'},before={complete:true,accountId,projectId,ids:['001'],readAt:Date.now()-2000};
  const a={kind:'createPremium',edition:'standard',accountId,projectId,params,before,paramsDigest:digestOf(params),
    intentId:'intent',templateDigest:'d'.repeat(64)};
  const r=req({action:a,reconcileOnly:true,knownClicked:true}),q={...r.bookRequest,kind:'createPremium',before,
    expected:null,target:a.paramsDigest,intentId:a.intentId,templateDigest:a.templateDigest};r.bookRequest=q;
  let row={dispatchedAt:'already',status:'uncertain',clicked:true},same=false,looksLikeTarget=true;
  const steps=[];
  const deps={ledger:{inspectManaged:async()=>({...row}),finishManaged:async(_q,v)=>{
    if(v.duplicateId)steps.push('record:'+v.duplicateId);
    row={...row,...v};return {receipt:{...row}};
  }},useAccount:async(_r,run)=>run(async(op,{action})=>{
    assert.equal(op,'managedReadback');
    if (!action.duplicateId) {steps.push('observed');return {verified:false,observed:null,duplicateId:'001'};}
    assert.equal(row.duplicateId,'001');steps.push('reread');
    if(same)return {observed:null,verified:false,duplicateId:'001',absenceVerified:true};
    return looksLikeTarget ? {verified:true,observed:'094',createdId:'094'} : {verified:false,observed:null};
  })};
  const conflict=await platform.executeManagedAction(r,deps);
  assert.equal(conflict.status,'uncertain');
  assert.equal(Object.hasOwn(conflict,'createdId'),false);
  assert.deepEqual(steps.slice(0,3),['observed','record:001','reread']);
  looksLikeTarget=false;same=true;
  const settled=await platform.executeManagedAction(r,deps);
  assert.equal(settled.status,'skipped');assert.equal(settled.duplicateId,'001');assert.equal(settled.createdId,undefined);
});

test('未点创建仅在完整前后清单相同才能跳过，列表失败或多项变化保持待核',async()=>{
  const {digestOf}=await import('../src/dashboard/create-premium-model.mjs');
  const params={name:'合成任务'},before={complete:true,accountId,projectId,ids:[],readAt:Date.now()-2000};
  const a={kind:'createPremium',edition:'standard',accountId,projectId,params,before,paramsDigest:digestOf(params),
    intentId:'intent',templateDigest:'c'.repeat(64)};
  for(const [back,want] of [[{observed:null,verified:false},'uncertain'],[{observed:null,verified:false,absenceVerified:true},'skipped'],
      [{observed:'0099',createdId:'0099',verified:true},'uncertain']]){
    const r=req({action:a,reconcileOnly:true,knownClicked:false});r.bookRequest={...r.bookRequest,kind:a.kind,before,
      expected:null,target:a.paramsDigest,intentId:a.intentId,templateDigest:a.templateDigest};
    let result;
    const got=await platform.executeManagedAction(r,{ledger:{inspectManaged:async()=>({status:'dispatched',dispatchedAt:'yes',clicked:false}),
      finishManaged:async(_q,v)=>{result=v;return {receipt:{...v}};}},useAccount:(_r,run)=>run(async()=>back)});
    assert.equal(got.status,want);assert.equal(result.createdId,undefined);
  }
});

test('只有平台明确次日生效的预算，才以原派发北京时间的次日零点安排一次只读复核',async()=>{
  const r=req({reconcileOnly:true}),today=new Date(),fmt=dt=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(dt);
  const midnight=Date.parse(fmt(today)+'T00:00:00+08:00');
  for(const [stamp,deferred,want] of [[midnight,'nextBeijingDay',midnight+86400000],[midnight-2,'nextBeijingDay',undefined],
      [midnight,undefined,undefined]]){
    const row={status:'uncertain',dispatchedAt:new Date(stamp).toISOString(),clicked:true};
    const res=await platform.executeManagedAction(r,{ledger:{inspectManaged:async()=>row,
      finishManaged:async(_q,v)=>({receipt:{...row,...v}})},useAccount:(_r,run)=>run(async()=>({observed:22000,verified:false,deferred}))});
    assert.equal(res.status,'uncertain');assert.equal(res.recheckAt,want);
  }
});

test('受托素材补证在常规采集释放账户后读取，只写入本轮同父对象的补证列',async()=>{
  let leased=false;const order=[];
  const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(Date.now());
  const updated=day.slice(5)+' 09:03更新',materialId='00095';
  const makeReader=()=>({readRound:async()=>{leased=true;order.push('read');return {accountId,projects:[{id:projectId,materials:[]}],
    day,updated,listUpdates:[updated],pageUpdates:[{updated}]};},releaseScheduled:async()=>{leased=false;order.push('release');}});
  const raw=await platform.capture({accountId,planAiMember:true,mode:'auto',status:'running',browserEdition:'zhiqing',
    policyV1:{extraGrants:[{accountId,projectId,kind:'materialSwitch',materialId,direction:'pause',edition:'standard',expiresAt:Date.now()+30000}]}},
    makeReader,undefined,async(_request,a,sig)=>{
      assert.equal(leased,false);assert.equal(sig.aborted,false);order.push('supplement');
      return {...a,day,platformTime:updated,name:'低消耗视频',observed:true,enabledCount:2,status:'投放中'};
    });
  assert.deepEqual(order,['read','release','supplement']);assert.deepEqual(raw.projects[0].materials,[]);
  assert.equal(raw.projects[0].controlMaterials[0].materialId,materialId);
});

test('出价确认时的旧目标、计价口径、分步长须与账本绑定，后来从编辑页取值不得扩大许可',async()=>{
  const frozen={optimizationGoal:'首次付费',pricingBasis:'目标转化成本',stepFen:5};
  const changed={optimizationGoal:'点击',pricingBasis:'按点击出价',stepFen:10};
  for(const [terms,grantTerms] of [[undefined,undefined],[undefined,frozen],[frozen,undefined],[changed,frozen]]) {
    const r=req({action:{...action,kind:'bid',bidTerms:terms}});
    r.bookRequest={...r.bookRequest,kind:'bid',bidTerms:grantTerms};
    let queried=false;
    await assert.rejects(platform.executeManagedAction(r,{ledger:{inspectManaged:async()=>{queried=true;throw Error('不应查询收据');}}}),/计价|步长|口径/u);
    assert.equal(queried,false);
  }
});

test('同一轮素材与出价先后只读补证，忽略未获授权项目的口径并清除旧样本',async()=>{
  const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(Date.now()),updated=day.slice(5)+' 09:03更新';
  const materialId='00095', otherId='71', old={optimizationGoal:'未知',pricingBasis:'未知',stepFen:1};
  const terms={optimizationGoal:'本户平台付费',pricingBasis:'按转化出价',stepFen:1},calls=[];
  const base={accountId,day,updated,listUpdates:[updated],pageUpdates:[{page:1,updated}],projects:[
    {id:projectId,bid:10,projectPage:1,materials:[],bidTerms:old},{id:otherId,bid:10,bidTerms:old}]};
  const makeReader=()=>({readRound:async()=>base,releaseScheduled:async()=>{calls.push('release');}});
  const grant={accountId,projectId,edition:'standard',expiresAt:Date.now()+60000};
  const r={accountId,planAiMember:true,mode:'auto',status:'running',browserEdition:'zhiqing',policyV1:{extraGrants:[
    {...grant,kind:'materialSwitch',materialId,direction:'pause'},{...grant,kind:'bid',direction:'increase'}]}};
  const readMaterial=async(_r,a)=>{calls.push('material');return {...a,day,platformTime:updated,name:'低消耗素材',observed:true,enabledCount:2,status:'投放中'};};
  const readBid=async(_r,a,signal)=>{calls.push('bid');assert.equal(a.expectedFen,1000);assert.equal(a.projectId,projectId);assert.equal(signal.aborted,false);
    return {accountId,projectId,edition:'standard',field:'bid',observedFen:1000,bidTerms:terms};};
  const result=await platform.capture(r,makeReader,undefined,readMaterial,readBid);
  assert.deepEqual(calls,['release','material','bid']);assert.equal(result.projects[0].controlMaterials[0].materialId,materialId);
  assert.deepEqual(result.projects.map(p=>p.bidTerms),[terms,undefined]);
  const clean=await platform.capture({...r,mode:'suggest'},makeReader,undefined,readMaterial,readBid);
  assert.deepEqual(clean.projects.map(p=>p.bidTerms),[undefined,undefined]);
  assert.deepEqual(calls,['release','material','bid','release']);
});

test('历史出价缺冻结口径或最终页面口径，只能凭原键只读核对，即使金额相同也不能核实',async()=>{
  const frozen={optimizationGoal:'首次付费',pricingBasis:'目标转化成本',stepFen:5};
  for (const [authorized,before] of [[undefined,{bidTerms:frozen}],[frozen,undefined]]) {
    const r=req({reconcileOnly:true,action:{...action,kind:'bid',bidTerms:authorized}});
    r.bookRequest={...r.bookRequest,kind:'bid',bidTerms:authorized};
    const row={status:'uncertain',clicked:true,dispatchedAt:new Date().toISOString(),before},ops=[];
    const out=await platform.executeManagedAction(r,{ledger:{inspectManaged:async()=>row,finishManaged:async(_q,x)=>({receipt:{...row,...x}})},
      useAccount:(_r,run)=>run(async op=>{ops.push(op);return {observed:25000,verified:true};})});
    assert.deepEqual(ops,['managedReadback']);assert.equal(out.status,'uncertain');assert.equal(out.clicked,true);
  }
});
