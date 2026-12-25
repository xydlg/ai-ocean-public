import test from 'node:test';
import assert from 'node:assert/strict';

import * as money from '../src/dashboard/amount-actions.mjs';
const at=Date.UTC(2026,11,7,8);
const action={accountId:'0009',edition:'standard',projectId:'073',kind:'budget',expectedFen:16415,targetFen:17115,effective:'now'};
const grant={...Object.fromEntries(['accountId','edition','projectId','kind'].map(k=>[k,action[k]])),direction:'increase',expiresAt:at+100000,
  minFen:10000,maxFen:17700,maxDeltaFen:1000,maxTotalDeltaFen:2000,cooldownSec:30,maxCount:3};
const usage={count:1,totalDeltaFen:1100,lastAt:at-30000,endsAt:at+120000};

test('金额边界严格用十进制元与安全整数分互换',()=>{
  for(const [yuan,fen] of [['0.01',1],['0.29',29],['35',3500],['90071992547409.91',Number.MAX_SAFE_INTEGER]]){
    assert.equal(money.yuanToFen(yuan),fen);
    assert.equal(money.fenToYuan(fen),yuan==='35'?'35.00':yuan);
  }
  for(const value of [null,undefined,0,true,{},'1e2','9.990','-2','0,000','90071992547409.92','20元'])assert.throws(()=>money.yuanToFen(value));
  for(const value of [null,true,'100',1.5,-1,Number.MAX_SAFE_INTEGER+1])assert.throws(()=>money.fenToYuan(value));
});

test('两轮从本户智擎项目读取原值，拒绝文本推断、错版、近似值及跨日',()=>{
  const point=(id,platformAt,raw)=>({id,company:'orgalpha',accountId:'0009',statDate:'2026-12-07',platformAt,projects:[
    {id:'073',budget:raw,bid:'21.10 元',projectPage:2}
  ]});
  const a=point('old',at-60000,'164.15 元'), b=point('new',at,164.15);
  assert.deepEqual(money.validateAmountEvidence(action,b,a),{expectedFen:16415,projectPage:2});
  for(const bad of [
    {...b,projects:[{id:'073',budget:'164.15 分'}]}, {...b,projects:[{id:'073',budget:'1,64.15 元'}]},
    {...b,projects:[{id:'073',budget:''}]},{...b,projects:[{id:'073',budget:'不限预算'}]},
    {...b,projects:[{...b.projects[0],entityType:'unit'}]}, {...b,accountId:'9'},
    {...b,source:'oceanengine-api'}, {...b,projects:[...b.projects,...b.projects]}, {...b,platformAt:a.platformAt},
    {...b,statDate:'2026-12-08'}, {...b,company:'orgbravo'}, {...b,id:a.id},
    {...b,projects:[],browserEditions:{marketing:{projects:b.projects}}},
    {...b,projects:[{id:'073',budget:'164.16 元'}]},
  ])assert.throws(()=>money.validateAmountEvidence(action,bad,a));
});

test('金额动作独立核对版别、方向、绝对累计、次数、冷却和有效期',()=>{
  assert.deepEqual(money.validateAmountAction(action,grant,usage,at),{direction:'increase',deltaFen:700});
  for(const patch of [{kind:'bid'},{edition:'marketing'},{projectId:'73'},{accountId:'9'},{direction:'decrease'},
    {expiresAt:at},{minFen:17200},{maxFen:17114},{maxDeltaFen:699},{maxTotalDeltaFen:1799},{maxCount:1},{cooldownSec:31}]){
    assert.throws(()=>money.validateAmountAction(action,{...grant,...patch},usage,at));
  }
  for(const patch of [{endsAt:at},{count:null},{totalDeltaFen:-700},{lastAt:null},{lastAt:at+1}])
    assert.throws(()=>money.validateAmountAction(action,grant,{...usage,...patch},at));
  for(const patch of [{effective:'tomorrow'},{targetFen:null},{targetFen:17115.01},{targetFen:'17115'},
    {targetFen:16415},{targetFen:16414},{direction:'decrease'}])
    assert.throws(()=>money.validateAmountAction({...action,...patch},grant,usage,at));
  // A reversal consumes the absolute distance as a new, separately authorized action.
  const cut={...action,expectedFen:17115,targetFen:16415};
  assert.deepEqual(money.validateAmountAction(cut,{...grant,direction:'decrease'},usage,at),{direction:'decrease',deltaFen:700});
  assert.throws(()=>money.validateAmountAction(cut,{...grant,direction:'decrease',maxTotalDeltaFen:1700},usage,at));
});

test('父价变化时逐项计算百分比与绝对价，不能从未知任务清单推断零影响',()=>{
  const action={accountId:'001',projectId:'009',edition:'standard',kind:'bid',expectedFen:1000,targetFen:1200};
  const task={taskId:'003',enabled:true,status:'投放中',pricingMode:'percent',rate:'12.5',parentBidFen:1000,taskBidFen:1125};
  const inventory={accountId:'001',projectId:'009',complete:true,startedAt:at-50,readAt:at,tasks:[task,{taskId:'004',enabled:false,status:'已暂停',pricingMode:'absolute',parentBidFen:1000,taskBidFen:1100}]};
  const view=money.bidImpact(action,inventory,at+1000);
  assert.deepEqual(view.map(r=>[r.taskId,r.enabled,r.oldEffectiveFen,r.newEffectiveFen,r.premiumApplies]),[
    ['003',true,1125,1350,true],['004',false,1000,1200,false],
  ]);
  assert.deepEqual(money.bidImpact(action,{...inventory,tasks:[]},at),[]);
  for(const bad of [null,{...inventory,complete:false},{...inventory,readAt:at+1},{...inventory,readAt:at-86400000},
    {...inventory,tasks:[task,task]}, {...inventory,tasks:[{...task,parentBidFen:910}]},
    {...inventory,tasks:[{...task,taskBidFen:1150}]},{...inventory,tasks:[{...task,rate:'12.51'}]},
    {...inventory,tasks:[{...task,enabled:null}]},{...inventory,tasks:[{...task,pricingMode:'unknown'}]}])
    assert.throws(()=>money.bidImpact(action,bad,at));
});

test('显式双版采样只采用智擎同项目行；来源或日期相冲突不能作旧值',()=>{
  const p={id:'073',budget:'164.15 元'};
  const r={source:'oceanengine-browser',accountId:'0009',reportEdition:'both',metricsEdition:'standard',statDate:'2026-12-07',
    projects:[],browserEditions:{standard:{status:'ok',statDate:'2026-12-07',projects:[p]},marketing:{status:'ok',projects:[{...p,budget:'820.04 元'}]}}};
  assert.equal(money.readAmountEvidence(action,r).expectedFen,16415);
  for(const bad of [{...r,source:'model'},{...r,browserEditions:{standard:{status:'ok',statDate:'2026-12-06',projects:[p]}}},
    {...r,browserEditions:{standard:{status:'ok',edition:'marketing',projects:[p]}}},
    {...r,source:null,reportEdition:'standard',metricsEdition:'marketing'}])assert.throws(()=>money.readAmountEvidence(action,bad));
});

test('父项目及任务盘点须在同户同日的整个有效时段内，真零也不能借用别户读数',()=>{
  const a={...action,kind:'bid'},end=Date.UTC(2026,11,7,16),f={accountId:a.accountId,projectId:a.projectId,complete:true,startedAt:end-100,readAt:end-3,tasks:[]};
  assert.deepEqual(money.bidImpact(a,f,end-1),[]);
  for(const [e,ts] of [[{...f,accountId:undefined},end-1],[{...f,projectId:'73'},end-1],[{...f,startedAt:end-60001},end-1],
    [{...f,startedAt:end-2},end-1],[f,end]])assert.throws(()=>money.bidImpact(a,e,ts));
});

test('停用任务保留配置随动信息，当前有效价跟随父项目，不把「未生效」等同投放中',()=>{
  const a={accountId:'001',projectId:'155',edition:'standard',kind:'bid',expectedFen:2000,targetFen:2500};
  const task={taskId:'991',pricingMode:'percent',rate:'10',parentBidFen:2000,taskBidFen:2200,status:'已暂停',enabled:false};
  const f={accountId:a.accountId,projectId:a.projectId,complete:true,startedAt:at-1000,readAt:at,tasks:[task]};
  const [v]=money.bidImpact(a,f,at);
  assert.deepEqual([v.oldTaskFen,v.newTaskFen,v.oldEffectiveFen,v.newEffectiveFen,v.premiumApplies,v.status],
    [2200,2750,2000,2500,false,'已暂停']);
  const [waiting]=money.bidImpact(a,{...f,tasks:[{...task,enabled:true,status:'未生效'}]},at);
  assert.equal(waiting.status,'未生效');
  assert.equal(waiting.newTaskFen,2750);
});

test('逐笔及自动的父项目出价必须在签摘要前用同户两轮原始现值绑定计价口径',()=>{
  const terms={optimizationGoal:'本户平台付费',pricingBasis:'按转化出价',stepFen:1};
  const b={...action,kind:'bid',expectedFen:1000,targetFen:1200};
  const point=(key,ts,t)=>({accountId:'0009',company:'orgalpha',statDate:'2026-12-07',id:key,platformAt:ts,
    projects:[{id:'073',bid:10,projectPage:3,...(t && {bidTerms:t})}]});
  const left=point('a',at-60000,terms), right=point('b',at,terms);
  assert.deepEqual(money.validateAmountEvidence(b,right,left),{expectedFen:1000,projectPage:3,bidTerms:terms});
  for(const other of [null,{...terms,pricingBasis:'按点击出价'},{...terms,optimizationGoal:'点击'},{...terms,stepFen:10},
    {...terms,stepFen:0},{...terms,optimizationGoal:'空\n值'},{...terms,pricingBasis:'ROI系数'}]){
    assert.throws(()=>money.validateAmountEvidence(b,point('b',at,other),left));
  }
  const changed={optimizationGoal:'点击',pricingBasis:'按点击出价',stepFen:10};
  const disagreement={...right,source:'oceanengine-browser',metricsEdition:'standard',reportEdition:'both',
    projects:[{...right.projects[0],bidTerms:changed}],browserEditions:{standard:{status:'ok',projects:right.projects}}};
  assert.deepEqual(money.readAmountEvidence(b,disagreement),{expectedFen:1000,projectPage:3},'冲突口径不用于书面授权，仍能读取当前金额试填');
  assert.throws(()=>money.validateAmountEvidence(b,disagreement,left),'两种原始视图显示不同口径时不可冻结');
  assert.throws(()=>money.validateAmountEvidence({...b,bidTerms:terms},point('b',at,changed),point('a',at-60000,changed)));
});

test('普通浏览器读取后按户/父项目补证一次，未授权、伪造、换价和过期的采样不带出价口径',async()=>{
  const terms={optimizationGoal:'目标A',pricingBasis:'按转化出价',stepFen:5};
  const updated='12-07 16:00更新',raw={accountId:action.accountId,day:'2026-12-07',updated,listUpdates:[updated],
    pageUpdates:[1,2,3].map(page=>({page,updated})),projects:[{id:'073',bid:10,projectPage:3,bidTerms:{bad:true}},{id:'73',bid:10,bidTerms:terms}]};
  const allowed={...grant,kind:'bid',automatic:false},req={accountId:action.accountId,planAiMember:true,mode:'auto',status:'running',
    policyV1:{extraGrants:[allowed,{...allowed,direction:'decrease'}]}};
  let reads=0;
  const read=async a=>{reads++;assert.deepEqual([a.projectId,a.projectPage,a.expectedFen,a.statDate,a.platformUpdated],['073',3,1000,'2026-12-07',updated]);
    return {accountId:a.accountId,projectId:a.projectId,edition:'standard',field:'bid',observedFen:1000,bidTerms:terms};};
  assert.equal(typeof money.collectBidRoundSupplement,'function');
  const result=await money.collectBidRoundSupplement(raw,req,read,()=>at);
  assert.deepEqual(result.projects.map(p=>p.bidTerms),[terms,undefined]);assert.equal(reads,1);
  for(const changed of [{...req,mode:'suggest'},{...req,aiOff:true},{...req,status:'ended'},{...req,blocked:'交接'},
    {...req,accountId:'09'},{...req,policyV1:{extraGrants:[{...allowed,expiresAt:at}]}}]){
    const r=await money.collectBidRoundSupplement(raw,changed,read,()=>at);
    assert.ok(r.projects.every(p=>p.bidTerms===undefined));
  }
  assert.equal(reads,1);
  for(const patch of [{projectId:'73'},{accountId:'09'},{observedFen:1001},{edition:'marketing'},{field:'budget'},{bidTerms:{...terms,unit:'unknown'}}]){
    const r=await money.collectBidRoundSupplement(raw,req,async a=>({...await read(a),...patch}),()=>at);
    assert.ok(r.projects.every(p=>p.bidTerms===undefined));
  }
});
