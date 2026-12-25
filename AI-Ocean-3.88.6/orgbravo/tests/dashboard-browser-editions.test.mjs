import assert from 'node:assert/strict';
import test from 'node:test';
import {analysisPrompt, eligibleEvidence, roundEvidence, summarize, summaryOnly, validateDecision} from '../src/dashboard/observations.mjs';

const session={accountId:'99999999999999999',timeZone:'Asia/Shanghai',projectIds:[],goal:'跟进归因付费'};
const day='2026-11-29',at=Date.parse(day+'T01:00:00Z');
const counts={spend:0.89,shows:9,clicks:2,paid:0};
const material={id:'31',name:'素材',enabled:true,...counts};
const unit={id:'22',projectId:'11',name:'单元',enabled:false,projectBudget:'总预算',projectBid:'项目出价',
  unitBudget:'单元预算',unitBid:'单元出价',...counts,material:{kind:'table',totalCount:1,rows:[material]}};
const legacy={accountId:session.accountId,date:day,edition:'旧版',totalCount:1,units:[unit],summary:counts};
const smart={accountId:session.accountId,day,projects:[{id:'22',switchOn:true,budget:'不限',bid:'9',
  spend:1.25,impr:15,clicks:1,pay:1,materialCount:0,materials:[]}]};
function frame() {
  const standard={status:'ok',...summarize(smart,session,at)};
  return {source:'oceanengine-browser',at,collectionStatus:'ok',statDate:day,reportEdition:'both',empty:false,
    projects:[],metricsEdition:'standard',spendFen:standard.spendFen,
    browserEditions:{standard,marketing:summarize(legacy,session,at,'legacy')}};
}

test('同 ID 的智擎项目、标准版单元和所属项目预算分开，素材仅挂在本行',()=>{
  const round=frame(),{standard,marketing}=round.browserEditions;
  assert.equal(standard.spendFen,125);
  assert.equal(marketing.spendFen,89);
  assert.equal(marketing.status,'ok');
  assert.equal(marketing.paid,0);
  const {id,entityType,projectId,bid,budget,projectBid,projectBudget,materialCoverage,materials}=marketing.projects[0];
  assert.deepEqual({id,entityType,projectId,bid,budget,projectBid,projectBudget,materialCoverage},
    {id:'22',entityType:'unit',projectId:'11',bid:'单元出价',budget:'单元预算',projectBid:'项目出价',projectBudget:'总预算',materialCoverage:'selected'});
  assert.equal(materials[0].impressions,9);
  assert.equal(standard.projects[0].materials.length,0);
  const summary=summaryOnly(round);
  for (const group of Object.values(summary.browserEditions)) {
    assert.ok(!Object.hasOwn(group,'projects'));
    assert.equal(group.projectCount,1);
  }
  const evidence=roundEvidence(round);
  assert.ok(!Object.hasOwn(evidence,'spendFen'));
  assert.equal(evidence.browserEditions.marketing.versionLabel,'标准版');
  assert.equal(evidence.browserEditions.standard.entityType,'project');
  assert.equal(evidence.browserEditions.marketing.projects[0].projectBudgetRaw,'总预算');
  assert.equal(evidence.browserEditions.marketing.projects[0].budgetRaw,'单元预算');
  assert.equal(evidence.browserEditions.marketing.projects[0].materials[0].id,'31');
  assert.equal(JSON.parse(analysisPrompt(session,round,{},[])).previous,null);
  const fresh={...round,recentReady:true,platformAt:at};
  assert.equal(eligibleEvidence({createdAt:0},fresh,{...fresh,platformAt:at-60_000},at),false);
  assert.throws(()=>summarize({...legacy,accountId:'9'},session,at,'legacy'),/户号/u);
  assert.throws(()=>summarize(legacy,session,at,'zhiqing'),/层级/u);
});

test('拒绝跨版本猜测对象、引用父项目或素材、同版重复与所有写操作',()=>{
  const round=frame();
  const item={edition:'marketing',projectId:'22',action:'wait',reason:'等下一轮'};
  const validate=(...decisions)=>validateDecision({summary:'等待下一轮',decisions},round);
  assert.deepEqual(validate(item,{...item,edition:'standard'}).decisions,[item,{...item,edition:'standard'}]);
  assert.throws(()=>validate(item,item));
  for (const patch of [{edition:undefined},{edition:'legacy'},{projectId:'11'},{projectId:'31'},{action:'pause'},{action:'enable'}]) {
    assert.throws(()=>validate({...item,...patch}));
  }
  assert.throws(()=>validateDecision({summary:'草案',decisions:[],proposals:[{kind:'create'}]},round),/只读/u);
});

test('空列表、校验差异和部分失败保留原始含义，成功版的资料保持可分析',()=>{
  const emptySmart=summarize({...smart,projects:[]},session,at);
  const emptyLegacy=summarize({...legacy,totalCount:0,units:[],summary:{spend:0,paid:0,clicks:0,shows:0}},session,at,'legacy');
  for (const group of [emptySmart,emptyLegacy]) {
    assert.equal(group.projectCount,0);
    assert.equal(group.spendFen,null);
    assert.equal(group.paid,null);
  }
  assert.equal(emptyLegacy.status,'empty');
  const disputed=summarize({...legacy,summary:{...counts,spend:2.00}},session,at,'legacy');
  assert.equal(disputed.status,'partial');
  assert.equal(disputed.listReconciliation,'mismatch');
  assert.equal(disputed.projects[0].spendFen,89);
  const round=frame();
  round.collectionStatus='partial';
  round.browserEditions.marketing={status:'error',error:'旧版列表未返回',projectCount:null};
  const view=JSON.parse(analysisPrompt(session,round,null,[])).current;
  assert.equal(view.collectionStatus,'partial');
  assert.equal(view.browserEditions.marketing.error,'旧版列表未返回');
  assert.equal(view.browserEditions.standard.spendFen,125);
});

test('两次大样本可纳入模型输入，各版注明实传明细数并保留全量观测',()=>{
  const round=frame();
  for (const g of Object.values(round.browserEditions)) {
    const [row]=g.projects;
    g.projects=Array.from({length:900},(_,id)=>({...row,id:String(id)}));
    g.projectCount=g.projects.length;
  }
  const input=analysisPrompt(session,round,round,[]);
  assert.ok(Buffer.byteLength(input)<220_000);
  const {current,previous}=JSON.parse(input);
  for (const point of [current,previous]) for (const group of Object.values(point.browserEditions)) {
    assert.equal(group.projectCount,900);
    assert.equal(group.projects.length,group.entitiesSampled);
    assert.ok(group.entitiesSampled>0 && group.entitiesSampled<900);
  }
  assert.throws(()=>validateDecision({summary:'分析',decisions:[{edition:'standard',projectId:'899',action:'hold',reason:'观察'}]},round));
  assert.equal(round.browserEditions.marketing.projects.length,900);
});
