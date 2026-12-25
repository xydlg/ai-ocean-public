import assert from 'node:assert/strict';
import test from 'node:test';
import * as browser from '../src/dashboard/platform-page.mjs';
const action={accountId:'00310',projectId:'00071',kind:'budget',edition:'standard',expectedFen:22000,targetFen:25000,effective:'now'};

function pageFixture() {
  let value=22000,edited=null,clicks=0,cancels=0,reads=0;
  const page={evaluate:async(fn,arg)=>fn(arg)};
  const adapter={
    async readCurrent(){return {observed:value};},
    async prepareDraft(_page,act){edited={value:act.targetFen};return {ready:true,observed:value,state:edited,
      preview:{draftFen:edited.value,platformValid:true}};},
    async cancelDraft(_p,_a,prepared){if(edited!==prepared.state)return {cleaned:false};edited=null;cancels++;return {cleaned:true};},
    async commitOnce(_p,_a,prepared,grant){assert.equal(prepared.state,edited);assert.ok(grant.expiresAt>Date.now());clicks++;value=edited.value;edited=null;return {clicked:true};},
    async readBack(){reads++;return {observed:value,verified:true};}
  };
  return {page,adapter,stats:()=>({value,edited,clicks,cancels,reads}),replace:()=>{edited={value:'人工草稿'};}};
}

test('试填和独立回读不申请许可，试填只清理本次弹层',async()=>{
  assert.equal(typeof browser.managedPageOperation,'function');
  const f=pageFixture(),noPermit=()=>assert.fail('试填和回读不应申请提交许可');
  const draft=await browser.managedPageOperation(f.page,'managedDraft',action,f.adapter,noPermit);
  assert.equal(draft.submitted,false);
  assert.equal(draft.status,'draft');
  assert.equal(draft.preview.draftFen,25000);
  assert.deepEqual(f.stats(),{value:22000,edited:null,clicks:0,cancels:1,reads:0});
  assert.equal((await browser.managedPageOperation(f.page,'managedReadback',action,f.adapter,noPermit)).observed,22000);
  assert.equal(f.stats().reads,1);
});

test('浏览器已就绪时撤权、许可过期或弹层易主，不能提交或清理人工草稿',async()=>{
  assert.equal(typeof browser.managedPageOperation,'function');
  for (const reason of ['revoked','expired','replaced']) {
    const f=pageFixture();
    const result=await browser.managedPageOperation(f.page,'managedCommit',action,f.adapter,async ready=>{
      assert.deepEqual(ready,{observed:22000});
      if (reason==='replaced') f.replace();
      return reason==='expired'?{expiresAt:Date.now()-1,validForMs:50}:null;
    });
    assert.equal(result.clicked,false);
    assert.equal(f.stats().clicks,0);
    assert.equal(f.stats().edited?.value,reason==='replaced'?'人工草稿':undefined);
    if(reason==='replaced') assert.equal(result.handoff,true);
  }
});

test('确认流程在同一弹层消费短期许可，执行结果由独立回读取得',async()=>{
  assert.equal(typeof browser.managedPageOperation,'function');
  const f=pageFixture();
  const result=await browser.managedPageOperation(f.page,'managedCommit',action,f.adapter,
    async()=>({expiresAt:Date.now()+1800,validForMs:1800}));
  assert.deepEqual([result.clicked,f.stats().clicks,f.stats().reads],[true,1,0]);
  const settled=await browser.managedPageOperation(f.page,'managedReadback',action,f.adapter);
  assert.equal(settled.observed,25000);
});

test('出价在申请许可时绑定原表单计价口径，变更后不能继续',async()=>{
  const terms={optimizationGoal:'首单',pricingBasis:'目标转化出价',stepFen:5},bid={...action,kind:'bid',bidTerms:terms};
  const f=pageFixture(),prepare=f.adapter.prepareDraft;
  f.adapter.prepareDraft=async(...args)=>({...await prepare(...args),before:{bidTerms:terms}});
  let ready;
  await browser.managedPageOperation(f.page,'managedCommit',bid,f.adapter,r=>{ready=r;return null;});
  assert.deepEqual(ready,{observed:22000,before:{bidTerms:terms}});
  const changed={...bid,bidTerms:{...terms,pricingBasis:'按点击出价'}};
  await browser.managedPageOperation(f.page,'managedCommit',changed,f.adapter,()=>assert.fail('与冻结计价口径不同'));
  assert.equal(f.stats().clicks,0);
});

test('溢价任务回读可找回本户定向抽屉，无关父项目、其他字段和错误来源始终拒绝',()=>{
  assert.equal(typeof browser.matchesManagedTab,'function');
  const base='https://ad.oceanengine.com/ad/web/std/manage/std-drawer/control/00071/00310/target?aadvid=00310';
  const scope={accountId:'00310',operation:'managedReadback',action:{accountId:'00310',projectId:'00071',kind:'premiumRate'}};
  assert.equal(browser.matchesManagedTab(base,scope),true);
  for(const addr of [base.replace('00071','71'),base.replace('aadvid=00310','aadvid=310'),base+'&aadvid=00310',base+'#else',
    base.replace('ad.oceanengine.com','example.invalid'),base.replace('control/00071','control/unrelated'),base+'&next=elsewhere']){
    assert.equal(browser.matchesManagedTab(addr,scope),false,addr);
  }
  assert.equal(browser.matchesManagedTab(base,{...scope,action:{...scope.action,kind:'budget'}}),false);
});

test('读数数值达到目标但平台未核实生效方式时，不可当作已达目标',async()=>{
  const f=pageFixture();
  f.adapter.readCurrent=()=>({observed:25000,verified:false,note:'平台次日才生效'});
  const res=await browser.managedPageOperation(f.page,'managedCommit',action,f.adapter,()=>assert.fail('不可获准'));
  assert.equal(res.clicked,false);assert.equal(Object.hasOwn(res,'observed'),false);
});

test('创建回读保留已确认的判重对象编号，不能把它作为新建 ID',async()=>{
  const f=pageFixture();
  f.adapter.readBack=async()=>({observed:null,verified:false,duplicateId:'007'});
  const b=await browser.managedPageOperation(f.page,'managedReadback',{kind:'createPremium',before:{ids:['007']}},f.adapter);
  assert.equal(b.duplicateId,'007');assert.equal(b.createdId,undefined);
});

test('确认次日生效的预算把平台回报带入原键只读恢复，其他动作不得借用该标记',async()=>{
  const f=pageFixture();
  f.adapter.readBack=()=>({observed:22000,verified:false,deferred:'nextBeijingDay'});
  assert.equal((await browser.managedPageOperation(f.page,'managedReadback',action,f.adapter)).deferred,'nextBeijingDay');
  assert.equal((await browser.managedPageOperation(f.page,'managedReadback',{...action,kind:'bid'},f.adapter)).deferred,undefined);
});

test('就绪时才首次见到出价口径，不得根据这次页面给自己发提交许可',async()=>{
  const f=pageFixture(),actionBid={...action,kind:'bid'};
  const terms={optimizationGoal:'首次付费',pricingBasis:'目标转化成本',stepFen:5},prep=f.adapter.prepareDraft;
  f.adapter.prepareDraft=async(...a)=>({...await prep(...a),before:{bidTerms:terms}});
  let issued=false;
  const actual=await browser.managedPageOperation(f.page,'managedCommit',actionBid,f.adapter,async()=>{
    issued=true;return {expiresAt:Date.now()+2000,validForMs:2000};
  });
  assert.equal(issued,false);assert.equal(actual.clicked,false);assert.equal(f.stats().clicks,0);
});

test('bidSupplement 在同户原标签只请求定位及项目列表取数，不能打开编辑或取得提交权限',async()=>{
  const a={...action,kind:'bid',statDate:'2026-12-07',platformUpdated:'12-07 09:03更新'},url='https://ad.oceanengine.com/ad/web/std/manage?aadvid='+a.accountId;
  const ops=[],terms={optimizationGoal:'首次付费',pricingBasis:'按转化出价',stepYuan:'0.05'};
  const page={evaluate:async(fn,args)=>{
    if(fn.name==='readProjectPosition'){ops.push('position');assert.equal(args.projectId,a.projectId);return {url,account:a.accountId,ready:true,found:true,pageNumber:1};}
    assert.equal(args.managed?.op,'read');assert.equal(args.managed?.needRound,true);ops.push('read');
    return {ok:true,facts:{round:{start:a.statDate,end:a.statDate,updated:a.platformUpdated},oldYuan:'220.00',terms}};
  }};
  const sdk={listTaskSpaces:async()=>[{id:9,name:'受控测试空间',ownership:'agent'}],taskSpace:async()=>({tabs:async()=>[{label:'p1',url,openedBy:'agent'}],page:()=>page})};
  const base={operation:'bidSupplement',action:a,accountId:a.accountId,timeZone:'Asia/Shanghai',spaceId:9,spaceName:'受控测试空间'};
  const result=await browser.browserStep(sdk,base);
  assert.deepEqual(result,{accountId:a.accountId,projectId:a.projectId,edition:'standard',field:'bid',observedFen:22000,
    bidTerms:{optimizationGoal:'首次付费',pricingBasis:'按转化出价',stepFen:5}});
  await assert.rejects(browser.browserStep(sdk,{...base,action:{...a,kind:'budget'}}),/补证/u);
  assert.deepEqual(ops,['position','read']);
});
