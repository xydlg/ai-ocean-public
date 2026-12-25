import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {openDashboard} from '../src/dashboard/store.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {appendOperationEvent} from '../src/dashboard/operation-events.mjs';
import {analysisPrompt,validateDecision} from '../src/dashboard/observations.mjs';
import {AIReviews} from '../src/dashboard/ai-review.mjs';
import {BusinessFeedback} from '../src/dashboard/business-feedback.mjs';
import {ManagedActions} from '../src/dashboard/managed-actions.mjs';
import * as review from '../src/dashboard/action-review.mjs';
const T=Date.parse('2026-12-07T04:00:00Z'),minute=60_000;
const planId='00000000-0000-4000-8000-000000007002', otherId='00000000-0000-4000-8000-000000007003';
const cfg={planId,accountId:'0001',planAiMember:true,anchor:'甲',goal:'归因付费',sampleSource:'browser',
  policyV1:{review:{windowSec:60,lagSec:30}},projectIds:['001'],timeZone:'Asia/Shanghai'};
const dirDecision={projectId:'001',action:'pause',reason:'增量消耗未见付费',expectedEffect:'观察暂停后消耗',
  reviewWhen:'等待回传',missing:[],evidenceRefs:['round:decision'],permission:{allowed:true,reason:'本户暂停授权有效',policyGeneration:3}};
const encode=JSON.stringify;
function setup(t,config=cfg,otherAccount='0002') {
  const dir=mkdtempSync(join(tmpdir(),'action-review-'));let store,db;
  function reopen(){store?.close();store=openDashboard(dir,{company:'orgalpha'});db=store.db;}
  reopen();
  t.after(()=>{store?.close();rmSync(dir,{recursive:true,force:true});});
  const base={startsAt:new Date(T-10*minute).toISOString(),endsAt:new Date(T+10*minute).toISOString(),anchor:'甲',douyinId:'offline',autoCollect:false};
  const plan=savePlan(db,{...base,id:planId,accountIds:['0001']});
  const other=savePlan(db,{...base,id:otherId,accountIds:[otherAccount]});
  function show(sid,c){db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'running','auto',?)")
    .run(sid,encode(c),T-9*minute,T);}
  show('s',config);show('other',{...config,accountId:otherAccount,planId:otherId});
  function point(id,platformAt,spendFen,paid,{at=platformAt,sid='s',rows,rev=1,extra={},result=null,packet=null}={}){
    const projects=rows??[{id:'001',spendFen,paid,materials:[]}];
    const data={accountId:sid==='s'?'0001':otherAccount,company:'orgalpha',platformAt,statDate:'2026-12-07',metricsEdition:'standard',
      collectionStatus:'ok',projectCount:projects.length,projects,...extra};
    const {projects:_,...summary}=data;
    db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis,result,packet) VALUES(?,?,?,?,?,?,'done',?,?)")
      .run(id,sid,at,rev,encode(data),encode(summary),result===null?null:encode(result),packet);
  }
  function op(id='switch',{sid='s',source='auto',status='verified',at=T,clicked=true,observed=0,pid='001',desired=0,round='decision'}={}){
    db.prepare("INSERT INTO operations(id,sid,at,rev,pid,expected,desired,source,round_id,status,note,observed) VALUES(?,?,?,1,?,1,?,?,?,?,'原收据',?)")
      .run(id,sid,at,pid,desired,source,round,status,observed);
    appendOperationEvent(db,id,at,'dispatched','dispatched');
    if(clicked!==null)appendOperationEvent(db,id,at,'browser',clicked?'clicked':'not_clicked');
    if(observed!==null)appendOperationEvent(db,id,at,'readback','observed',null,observed);
    appendOperationEvent(db,id,at,'result',status,null,observed);
    review.recordActionReview(db,{id},at);
  }
  function decision(extra={},at=T-2*minute){point('decision',at,400,0,{result:{summary:'暂停后复查',decisions:[{...dirDecision,...extra}]}});}
  function samples(){point('before',T-minute,1000,2);point('pivot',T,1600,4);point('after',T+minute,1900,4);}
  const items=(options)=>review.planActivity(db,plan,T+10*minute,options).items;
  return {get db(){return db;},plan,other,reopen,point,op,decision,samples,items,process:at=>review.processActionReviews(db,at)};
}
test('模型结构化说明只能引用本轮真实对象，旧决策和金额草案维持原格式',()=>{
  const current={id:'r1',accountId:'0001',projects:[{id:'001',materials:[]}],at:T};
  const s={...cfg,createdAt:T-2*minute};
  assert.ok(analysisPrompt(s,current,null,[]).includes('round:r1'),'模型须能看到可复制的本轮引用');
  const run=d=>validateDecision({summary:'本轮',decisions:[d]},current);
  const d={projectId:'001',action:'wait',reason:'证据少'};
  assert.deepEqual(run(d).decisions,[d]);
  const extended={...d,evidenceRefs:['round:r1'],expectedEffect:'等回传',reviewWhen:'下一轮',missing:['付费']};
  assert.deepEqual(run(extended).decisions,[extended]);
  for(const extra of [{evidenceRefs:['round:other']},{evidenceRefs:['round:r1','round:r1']},{missing:'x'},{expectedEffect:[]}])
    assert.throws(()=>run({...d,...extra}),/证据|追评|复查/u);
});

test('仅核实点击创建窗口，重启幂等，等长同源读数按分和归因付费计算，零付费成本未知',t=>{
  const f=setup(t);f.decision();f.samples();f.op();
  f.op('unchanged',{status:'unchanged',clicked:false,round:null});
  f.op('unknown',{status:'uncertain',clicked:null,observed:null,pid:'002',round:null});
  f.op('failed',{status:'skipped',clicked:false,pid:'003',round:null});
  f.op('returned',{status:'verified',clicked:null,round:null,pid:'004'});
  f.process(T+minute+29_999);
  const get=()=>f.items().find(x=>x.operation?.id==='switch');
  assert.equal(get().review.status,'waiting');
  assert.deepEqual([get().operation.clicked,get().operation.readbackAt,get().permission.policyGeneration],[true,T,3]);
  f.reopen();review.recordActionReview(f.db,{id:'switch'},T+minute);
  f.process(T+90_000);f.process(T+90_001);
  const {review:r}=get();
  assert.equal(r.status,'comparable');assert.equal(r.timeBasis,'readback');
  assert.deepEqual(r.before,{from:T-minute,to:T,spendFen:600,paid:2,costFen:300,spendFenPerMin:600});
  assert.deepEqual(r.after,{from:T,to:T+minute,spendFen:300,paid:0,costFen:null,spendFenPerMin:300});
  assert.ok(r.evidenceRefs.includes('round:before'));assert.ok(r.evidenceRefs.includes('round:after'));
  assert.ok(f.items().filter(x=>x.operation?.id!=='switch').every(x=>x.review===null));
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM operations').get().n,5);
});

test('迟到平台边界样本追加可回查的修订，后一个平台时点的整日累计不能分回窗口',t=>{
  const f=setup(t);f.decision();f.samples();f.op();f.process(T+90_000);
  const get=()=>f.items().find(x=>x.operation?.id==='switch').review, first=get();
  f.point('later-cumulative',T+2*minute,2500,9);f.process(T+2*minute);
  assert.equal(get().revision,first.revision);assert.equal(get().after.paid,0);
  f.point('late-boundary',T+minute,1900,5,{at:T+2*minute+10});f.process(T+2*minute+10);
  const last=get();assert.equal(last.revision,first.revision+1);assert.equal(last.after.paid,1);
  assert.equal(last.after.costFen,300);assert.ok(last.evidenceRefs.includes('round:late-boundary'));
  f.reopen();f.process(T+3*minute);assert.equal(get().revision,last.revision);
  assert.equal(f.items({evidenceId:first.evidenceId})[0].review.after.paid,0);
  assert.equal(review.planActivity(f.db,f.other,T+3*minute,{evidenceId:first.evidenceId}).items.length,0);
});

test('窗口重叠或人工改动单列干扰，未提交的人工请求不造成干扰',t=>{
  const f=setup(t);f.decision();f.samples();f.op();f.process(T+90_000);
  f.op('skip',{source:'manual',round:null,at:T+25_000,status:'skipped',clicked:false,observed:null});
  f.process(T+90_001);assert.equal(f.items().find(x=>x.operation?.id==='switch').review.status,'comparable');
  f.op('manual',{source:'manual',round:null,at:T+35_000,desired:1,observed:1});
  f.process(T+4*minute);
  const rows=f.items();assert.equal(rows.find(x=>x.operation?.id==='switch').review.status,'confounded');
  assert.match(rows.find(x=>x.operation?.id==='switch').review.reason,/人工/u);
  assert.equal(rows.find(x=>x.operation?.id==='manual').review.status,'confounded');
});

test('实际观察到的错户、缺项目、计数回退及跨日均不生成零业绩，下播未成熟保留缺口',t=>{
  const f=setup(t);f.decision();f.point('b',T-minute,1000,3);f.point('p',T,1300,4);f.op();
  const r=()=>f.items().find(x=>x.operation?.id==='switch').review;
  f.point('absent',T+minute,0,0,{rows:[]});f.process(T+90_000);assert.equal(r().status,'insufficient');assert.equal(r().after,null);
  for(const [id,spend,paid,extra] of [['wrong',1700,6,{accountId:'0002'}],['decrease',900,2,{}],
      ['laterDay',2100,7,{statDate:'2026-12-08'}]]){
    f.point(id,T+minute,spend,paid,{at:T+90_001+id.length,extra});f.process(T+2*minute);assert.equal(r().status,'insufficient');
  }
  f.op('end',{pid:'007',round:null,at:T+2*minute});f.db.prepare("UPDATE shows SET status='closed' WHERE id='s'").run();
  f.process(T+2*minute+1);
  assert.equal(f.items().find(x=>x.operation?.id==='end').review.status,'insufficient');
});
test('未知回传延迟、未设置窗口或非整分钟的旧快照保留缺口',t=>{
  for(const [i,p] of [null,{review:{windowSec:60,lagSec:null}},{review:{windowSec:61,lagSec:0}}].entries()){
    const f=setup(t,{...cfg,policyV1:p});f.decision();f.samples();f.op('a'+i);f.process(T+9*minute);
    const r=f.items().find(x=>x.operation).review;assert.equal(r.status,'insufficient');
    if(i===2){assert.equal(r.windowSec,null);assert.match(r.reason,/整分钟/u);}
  }
});
test('意见按公司排期、本户、本轮未执行建议绑定，同键重试幂等，冲突保留原意见',t=>{
  const f=setup(t);f.decision({permission:{allowed:false,reason:'没有暂停授权',policyGeneration:4}});
  f.point('proposal',T-minute,600,0,{result:{summary:'草案',decisions:[],proposals:[{kind:'budget',projectId:'001',target:'5 元',reason:'试算',reviewWhen:'复核'}]}});
  const {items,nextCursor}=review.planActivity(f.db,f.plan,T,{limit:1});
  assert.equal(items[0].action,'budget');assert.ok(nextCursor);
  const [d]=review.planActivity(f.db,f.plan,T,{limit:1,cursor:nextCursor}).items;
  assert.equal(d.canFeedback,true);assert.equal(d.permission.allowed,false);
  const payload={decisionId:d.decisionId,outcome:'rejected',reason:'人工继续观察'};
  const first=review.saveDecisionFeedback(f.db,f.plan,payload,T);
  assert.deepEqual(review.saveDecisionFeedback(f.db,f.plan,payload,T+1),first);
  assert.throws(()=>review.saveDecisionFeedback(f.db,f.plan,{...payload,reason:'不同意见'},T+2),e=>e.status===409);
  assert.throws(()=>review.saveDecisionFeedback(f.db,f.other,payload,T),e=>e.status===404);
  assert.equal(f.items().find(x=>x.decisionId===d.decisionId).feedback.reason,'人工继续观察');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
  f.op();
  assert.equal(f.items().find(x=>x.operation?.id==='switch').canFeedback,false);
});

test('已授权收场复盘可引用冻结追评；撤回不发模型，分享仅同户且按本场授权',async t=>{
  const f=setup(t);f.decision();f.samples();f.op();f.process(T+90_000);
  const original=f.items().find(x=>x.operation?.id==='switch').review.evidenceId;
  const calls=[];
  const ai={status:async()=>({connected:true,sharing:true}),async analyze(req){calls.push(JSON.parse(req.input));
    return {summary:'本场已回读',findings:[{text:'后窗缺乏归因付费',evidenceIds:[original]}],gaps:[],
      nextPlan:[{action:'核对回传',condition:'同目标',metric:'归因付费'}]};}};
  const archived={...cfg,id:'s',status:'closed',createdAt:T-9*minute};
  const reviews=new AIReviews({db:f.db,need:()=>archived,ai,clock:()=>T+3*minute,
    readKnowledge:()=>({references:[{sessionId:'live-s',revision:1,startedAtMs:T-9*minute}],review:null})});
  f.db.prepare("UPDATE shows SET status='closed' WHERE id='s'").run();
  reviews.authorize('s','offline');reviews.settled('s');reviews.cancel('s');
  await reviews.step(new AbortController().signal);assert.equal(calls.length,0);
  reviews.authorize('s','offline');reviews.settled('s');await reviews.step(new AbortController().signal);
  const saved=reviews.state('s');assert.equal(saved.status,'done');assert.ok(calls[0].evidence.some(x=>x.evidenceId===original && x.after.paid===0));
  assert.ok(saved.actionReviews.some(x=>x.evidenceId===original));
  managed(f.db,'late-bid',{kind:'bid'});f.process(T+3*minute+1);
  assert.equal(head(f).status,'confounded');
  assert.deepEqual(reviews.state('s').actionReviews,saved.actionReviews);
  const later={...archived,id:'new',createdAt:T+4*minute};
  const refs=extra=>reviews.knowledge({...later,...extra}).references;
  assert.ok(JSON.stringify(refs({shareHistory:true})).includes(original));
  for(const fields of [{shareHistory:false},{shareHistory:true,accountId:'0002'},{shareHistory:true,createdAt:T}])
    assert.ok(!JSON.stringify(refs(fields)).includes(original));
});


test('原始回读迟于派发时略去中间分钟，两侧实测区间与时间误差可回查',t=>{
  const f=setup(t);f.decision();
  f.point('before',T-minute,100,0);f.point('before-end',T,300,2);
  f.point('after-start',T+minute,800,4);f.point('after-end',T+2*minute,850,5);
  const db=f.db,op='delayed';
  db.prepare("INSERT INTO operations(id,sid,at,rev,pid,expected,desired,source,round_id,status,note,observed) VALUES(?,'s',?,1,'001',1,0,'auto','decision','verified','原键',0)").run(op,T+1000);
  appendOperationEvent(db,op,T+2000,'dispatched','dispatched');appendOperationEvent(db,op,T+2500,'browser','clicked');
  appendOperationEvent(db,op,T+15_000,'readback','observed',null,0);
  review.recordActionReview(db,{id:op},T+15_000);f.process(T+150_000);
  const r=f.items().find(x=>x.operation?.id===op).review;
  assert.equal(r.status,'comparable');assert.equal(r.timeUncertaintyMs,13_000);
  assert.deepEqual([r.before.to,r.after.from,r.before.spendFen,r.after.spendFen],[T,T+minute,200,50]);
});

test('窗口边界拒绝冲突的同刻观测；未知的原授权版本不得借用新版本样本',t=>{
  const f=setup(t);f.decision();f.samples();f.op();
  f.point('conflict',T+minute,5200,9);f.process(T+90_000);
  const r=()=>f.items().find(x=>x.operation?.id==='switch').review;
  assert.equal(r().status,'insufficient');
  f.point('different-rev',T+minute,9999,10,{rev:2,at:T+91_000});f.process(T+91_000);
  assert.equal(r().status,'insufficient');
  f.point('unambiguous',T+minute,2000,6,{at:T+91_001});f.process(T+91_001);
  assert.equal(r().after.paid,2);assert.equal(r().after.spendFen,400);
});
test('到期积压分批处理，重启后续扫不重新计数；清单外的手工操作不污染本场',t=>{
  const f=setup(t);f.decision();f.samples();
  for(let i=0;i<45;i++) f.op('backlog-'+i,{pid:String(10+i),round:null});
  f.op('another-account',{sid:'other',source:'manual',round:null});
  const count=()=>f.items({limit:100}).filter(x=>x.review?.status==='waiting').length;
  assert.equal(count(),45);
  f.process(T+90_000);
  assert.ok(count()>0 && count()<45);
  f.reopen();for(let i=0;i<45;i++) f.process(T+90_000+i);
  assert.equal(count(),0);
  assert.ok(!f.items({limit:100}).some(x=>x.operation?.id==='another-account'));
});
test('既有授权结束后新采样不能把已归档的早退窗口改写为可比较',t=>{
  const f=setup(t);f.decision();f.point('begin',T-minute,0,0);f.point('at',T,50,0);f.op();
  f.db.prepare("UPDATE shows SET status='closed',revision=revision+1 WHERE id='s'").run();f.process(T+10_000);
  f.point('late-after-close',T+minute,500,4,{at:T+95_000});f.process(T+95_000);
  assert.equal(f.items().find(x=>x.operation?.id==='switch').review.status,'insufficient');
});
test('本轮采样户与场次不一致时不能向模型提供本轮引用',()=>{
  assert.throws(()=>analysisPrompt(cfg,{id:'foreign',at:T,accountId:'0002',projects:[{id:'001',materials:[]}]},null,[]),/本户|户号/u);
});

test('累计数按平台时间检查整窗；迟到的窗内回退追加缺口，不能被后续回升掩盖',t=>{
  const f=setup(t,{...cfg,policyV1:{review:{windowSec:180,lagSec:0}}});f.decision({},T-4*minute);
  f.point('begin',T-3*minute,100,2);f.point('pivot',T,200,3);
  f.point('middle1',T+minute,210,3);f.point('end',T+3*minute,250,4);f.op();f.process(T+3*minute);
  const get=()=>f.items().find(x=>x.operation?.id==='switch').review, original=get();
  assert.equal(original.status,'comparable');
  f.point('late-reset',T+2*minute,50,1,{at:T+4*minute});f.process(T+4*minute);
  const r=get();assert.equal(r.status,'insufficient');assert.ok(r.evidenceRefs.includes('round:late-reset'));assert.equal(r.revision,original.revision+1);
});
test('开关和金额按真实采集时刻核对，短暂调整恢复原值仍是干扰',t=>{
  function audit(t,change) {
    const f=setup(t,{...cfg,policyV1:{review:{windowSec:120,lagSec:0}}});f.decision({},T-4*minute);
    const sample=(id,p,at,spendFen,en,budget)=>f.point(id,p,spendFen,1,{at,rows:[{id:'001',spendFen,paid:1,enabled:en,budget,bid:'10'}]});
    sample('b',T-2*minute,T-2*minute,100,true,'100');sample('b1',T,T+1000,150,true,'100');
    f.op('switch',{at:T+23_000});
    // Platform cumulative clock still 12:00. The 12:00:40 setting is a real post-pause observation.
    sample('paused',T,T+40_000,150,false,'100');sample('a1',T+minute,T+minute,160,false,'100');
    sample('mid',T+2*minute,T+2*minute,165,change==='switch',change==='budget'?'500':'100');
    sample('finish',T+3*minute,T+3*minute,170,false,'100');f.process(T+3*minute);
    return f.items().find(x=>x.operation?.id==='switch').review;
  }
  assert.equal(audit(t,null).status,'comparable');
  for(const change of ['switch','budget']){const r=audit(t,change);assert.equal(r.status,'confounded');assert.ok(r.evidenceRefs.includes('round:mid'));}
});
test('原指令晚回读按原托管版本追评；不调用新策略或使用新授权的采样',t=>{
  const f=setup(t);f.decision({permission:{allowed:true,revision:1,policyGeneration:3,reason:'原版本'}});f.samples();
  f.db.prepare('INSERT INTO plan_policy_versions(plan_id,generation,confirmed_at,policy,digest) VALUES(?,3,?,?,?)')
    .run(planId,T-8*minute,encode(cfg.policyV1),'fixture');
  f.db.prepare("UPDATE shows SET revision=2,config=json_set(config,'$.policyV1.review.windowSec',600) WHERE id='s'").run();
  f.op();f.process(T+3*minute);
  const r=f.items().find(x=>x.operation?.id==='switch').review;
  assert.equal(r.windowSec,60);assert.equal(r.lagSec,30);
  f.point('new-policy',T+minute,5555,8,{rev:2,at:T+3*minute});f.process(T+3*minute+1);
  assert.ok(!f.items().find(x=>x.operation?.id==='switch').review.evidenceRefs.includes('round:new-policy'));
});
test('收场模型不会在本户到期积压处理前把等待误归档',async t=>{
  const f=setup(t);f.decision();f.samples();
  for (let i=0;i<18;i++) f.op('pending-'+i,{pid:String(i+2),round:null});
  f.db.prepare("UPDATE shows SET status='closed' WHERE id='s'").run();
  let calls=0;const reviews=new AIReviews({db:f.db,ai:{status:async()=>({connected:true,sharing:true}),async analyze(req){
    calls++;assert.ok(!JSON.parse(req.input).evidence.some(x=>x.evidenceId.startsWith('action-review:') && x.status==='waiting'));
    return {summary:'逐笔结论',findings:[],gaps:['项目缺数'],nextPlan:[]};}},
    need:()=>({...cfg,status:'closed',id:'s'}),readKnowledge:()=>null,clock:()=>T+4*minute});
  reviews.authorize('s','offline');reviews.settled('s');
  f.process(T+4*minute);await reviews.step(new AbortController().signal);
  assert.equal(calls,0);assert.equal(reviews.state('s').status,'pending');
  for(let i=0;i<5;i++)f.process(T+4*minute+i);
  await reviews.step(new AbortController().signal);
  assert.equal(calls,1);assert.equal(reviews.state('s').status,'done');
});
test('长窗口分段核对并在重启后续扫，末段临时调价仍可见',t=>{
  const f=setup(t,{...cfg,policyV1:{review:{windowSec:120,lagSec:0}}});f.decision({},T-3*minute);
  function write(id,p,at,spend,budget){f.point(id,p,spend,0,{at,rows:[{id:'001',spendFen:spend,paid:0,budget}]});}
  write('before',T-2*minute,T-2*minute,100,'100');write('pivot',T,T,120,'100');
  for(let i=1;i<=220;i++) write('in-'+i,T,T+i,120,i===215?'500':'100');
  write('after',T+2*minute,T+2*minute,180,'100');f.op();f.process(T+2*minute);
  const get=()=>f.items().find(x=>x.operation?.id==='switch').review;
  assert.equal(get().status,'waiting');
  f.reopen();for(let i=1;i<=16;i++) f.process(T+2*minute+i);
  assert.equal(get().status,'confounded');assert.ok(get().evidenceRefs.includes('round:in-215'));
});
test('旧单版 API 判断保留 marketing 的反馈身份；双版不明列为待核且不能关联自动操作',t=>{
  const f=setup(t);const d={projectId:'001',action:'pause',reason:'API 建议',
    permission:{allowed:false,reason:'仅建议',revision:1,warnings:['项目阈值告警']}};
  const policyStatus={allowed:false,warnings:['本户没有暂停权限'],revision:1};
  for(const [key,edition,at] of [['legacy','marketing',T],['both','both',T+1]]){
    f.point(key,at,0,0,{extra:{source:'oceanengine-api',reportEdition:edition},result:{summary:'建议',decisions:[d],policyStatus}});
    f.op('wrong-'+key,{round:key,at:at+1,status:'skipped',clicked:false,observed:null});
  }
  const rows=f.items();
  const legacy=rows.find(x=>x.roundId==='legacy' && !x.operation);
  assert.equal(legacy?.edition,'marketing');assert.deepEqual(legacy.policyStatus.warnings,['本户没有暂停权限']);
  assert.deepEqual(legacy.permission.warnings,['项目阈值告警']);
  const unknown=rows.find(x=>x.roundId==='both' && !x.operation);
  assert.equal(unknown?.edition,null);
  assert.equal(review.saveDecisionFeedback(f.db,f.plan,{decisionId:legacy.decisionId,outcome:'rejected',reason:'API 需人工'},T+2).feedback.outcome,'rejected');
});

test('同 sid 的错户、错公司、错排期或错版归属不展示判断、反馈及复盘证据；游标仍能向前',t=>{
  const f=setup(t);f.decision();f.samples();f.op();f.process(T+90_000);
  const first=f.items().find(x=>x.operation?.id==='switch'),id=first.decisionId,ref=first.review.evidenceId;
  const value={summary:'错域文本',decisions:[{projectId:'001',action:'wait',reason:'不应显示'}]};
  for(let i=0;i<120;i++){
    const extra=[{accountId:'0002'},{company:'orgbravo'},{planId:otherId},{browserEditions:{marketing:{advertiserId:'0002'}}}][i%4];
    f.point('bad-'+i,T+120_000+i,12,1,{extra,result:value});
  }
  let cursor,rows=[];
  for(let page=0;page<200;page++){
    const r=review.planActivity(f.db,f.plan,T+10*minute,{limit:1,cursor});rows.push(...r.items);
    cursor=r.nextCursor;if(!cursor)break;
  }
  assert.ok(rows.some(r=>r.decisionId===id));assert.ok(!rows.some(r=>r.roundId?.startsWith('bad-')));
  f.db.prepare("UPDATE samples SET summary=json_set(summary,'$.planId',?) WHERE id='decision'").run(otherId);
  assert.equal(f.items({evidenceId:ref}).length,0);
  assert.throws(()=>review.saveDecisionFeedback(f.db,f.plan,{decisionId:id,outcome:'adopted',reason:'意见'},T+minute),e=>e.status===404);
});
test('旧 verified 收据缺少或回读相反时按未决展示，不计成功干预',t=>{
  const f=setup(t);f.decision();
  f.op('missing',{observed:null,round:null});f.op('opposite',{observed:1,round:null});
  for (const name of ['missing','opposite']){
    const row=f.items().find(x=>x.operation?.id===name);
    assert.equal(row.operation.status,'uncertain');assert.equal(row.review,null);assert.equal(row.canFeedback,false);
  }
});

test('窗口干扰核查以操作时间和项目定位，避免扫描全库操作记录',t=>{
  const f=setup(t);f.decision();f.samples();f.op();
  const plans=[],managedPlans=[];
  const tracer={
    get isTransaction(){return f.db.isTransaction;},
    exec(q){return f.db.exec(q);},
    prepare(q){
      const statement=f.db.prepare(q);
      const managed=q.includes('FROM managed_actions') && q.includes('FROM managed_action_events');
      if(!managed && !q.includes('FROM operation_events e JOIN operations o') && !q.includes('FROM action_review_jobs a JOIN operations o')) return statement;
      return {get(...args){
        (managed?managedPlans:plans).push(...f.db.prepare('EXPLAIN QUERY PLAN '+q).all(...args).map(p=>p.detail));
        return statement.get(...args);
      }};
    }
  };
  review.processActionReviews(tracer,T+90_000);
  assert.ok(plans.length>=3);
  assert.ok(!plans.some(p=>/SCAN (?:o|e|a)(?: |$)/u.test(p)),plans.join('\n'));
  assert.ok(plans.some(p=>/SEARCH e .*at>\? AND at<\?/u.test(p)),plans.join('\n'));
  t.diagnostic(plans.join(' | '));
  assert.ok(managedPlans.some(p=>/SEARCH .*dispatched_at>\? AND dispatched_at<\?/u.test(p)),managedPlans.join('\n'));
  assert.ok(managedPlans.some(p=>/SEARCH .*\bat>\? AND at<\?/u.test(p)),managedPlans.join('\n'));
  assert.ok(!managedPlans.some(p=>/SCAN (?:a|e|managed_actions|managed_action_events)(?: |$)/u.test(p)),managedPlans.join('\n'));
  t.diagnostic(managedPlans.join(' | '));
});
test('同户当轮风险项目没有模型判断时仍可分页看到人工提醒，不附操作或反馈，不重复已有判断',t=>{
  const f=setup(t), refs=['round:risk','round:foreign'];
  f.point('foreign',T-minute,100,1,{sid:'other'});
  const warn=pid=>({projectId:pid,edition:'standard',reason:'已达警戒线',requiresHuman:true,resumeWhen:'补齐授权与样本',
    revision:1,policyGeneration:7,evidenceRefs:refs});
  f.point('risk',T,100,1,{result:{summary:'保持观察',decisions:[{projectId:'001',action:'hold',reason:'保持',
    permission:{allowed:false,reason:'观察',warnings:['已达警戒线；本户此项目需人工处置']}}],
    projectWarnings:[warn('001'),warn('002'),warn('002')],policyStatus:{allowed:false,warnings:['本场限制放量']}}});
  const first=review.planActivity(f.db,f.plan,T+1,{limit:1});assert.equal(first.items[0].action,'hold');assert.ok(first.nextCursor);
  const second=review.planActivity(f.db,f.plan,T+1,{limit:1,cursor:first.nextCursor});
  const [r]=second.items;assert.equal(r.action,'warning');assert.equal(r.projectId,'002');assert.match(r.reason,/人工/u);
  assert.equal(r.permission.resumeWhen,'补齐授权与样本');assert.deepEqual(r.policyStatus.warnings,['本场限制放量']);
  assert.equal(r.operation,null);assert.equal(r.canFeedback,false);assert.equal(second.nextCursor,null);
  assert.deepEqual(r.evidenceRefs,['round:risk']);
  assert.throws(()=>review.saveDecisionFeedback(f.db,f.plan,{decisionId:r.decisionId,outcome:'adopted',reason:'意见'},T+1),e=>e.status===404);
});
test('原键保有的不可变策略号适用于人工单笔跨版本回读',t=>{
  const f=setup(t);f.samples();
  f.db.prepare('INSERT INTO plan_policy_versions(plan_id,generation,confirmed_at,policy,digest) VALUES(?,3,?,?,?)')
    .run(planId,T-8*minute,encode(cfg.policyV1),'fixture');
  f.db.prepare("INSERT INTO operations(id,sid,at,rev,pid,expected,desired,source,status,note,policy_generation) VALUES('manual','s',?,1,'001',1,0,'manual','running','单笔',3)").run(T);
  f.db.prepare("UPDATE shows SET revision=2,config=json_set(config,'$.policyV1.review.windowSec',600) WHERE id='s'").run();
  f.db.prepare("UPDATE operations SET status='verified',observed=0 WHERE id='manual'").run();
  appendOperationEvent(f.db,'manual',T,'browser','clicked');appendOperationEvent(f.db,'manual',T+1,'readback','observed',null,0);
  review.recordActionReview(f.db,{id:'manual'},T+2);assert.equal(f.items().find(x=>x.operation?.id==='manual').review.windowSec,60);
});
test('原范围的回传期未走完时结缺口，后续无点击的回执不能让缺口变成熟',t=>{
  const f=setup(t);f.decision();f.samples();f.op();
  f.db.prepare("UPDATE shows SET status='closed',revision=revision+1 WHERE id='s'").run();f.process(T+minute+500);
  const get=()=>f.items().find(r=>r.operation?.id==='switch').review;
  assert.equal(get().status,'insufficient');
  f.op('old-no-click',{source:'manual',round:null,clicked:false,status:'skipped',at:T+1000});
  f.process(T+2*minute);
  assert.equal(get().status,'insufficient');assert.equal(get().after,null);
});
test('错域的历史原判断与其追评都不能进入已授权的本户收场模型',async t=>{
  const f=setup(t);f.decision();f.samples();f.op();f.process(T+90_000);
  const evidence=f.items().find(x=>x.operation?.id==='switch').review.evidenceId;
  f.db.prepare("UPDATE samples SET summary=json_set(summary,'$.company','orgbravo'),result=json_set(result,'$.summary','FOREIGN-SUMMARY') WHERE id='decision'").run();
  f.db.prepare("UPDATE shows SET status='closed' WHERE id='s'").run();
  let input;const r=new AIReviews({db:f.db,ai:{status:async()=>({connected:true,sharing:true}),async analyze(req){input=req.input;
    return {summary:'其余合法采样',findings:[],gaps:[],nextPlan:[]};}},need:()=>({...cfg,id:'s',status:'closed'}),
    readKnowledge:()=>null,clock:()=>T+3*minute});
  r.authorize('s','offline');r.settled('s');await r.step(new AbortController().signal);
  assert.equal(r.state('s').status,'done');
  assert.ok(!input.includes(evidence));assert.ok(!input.includes('FOREIGN-SUMMARY'));assert.ok(!input.includes('round:decision'));
});

function event(db,id,at,phase) {
  db.prepare("INSERT INTO managed_action_events(action_id,at,phase,note) VALUES(?,?,?,'退款备注不得带出')").run(id,at,phase);
}
function managed(db,id,{kind='budget',pid='001',sid='s',round='decision',source='confirmed',at=T-5000,
  dispatch=T+5000,clicked=1,status='verified',updated=dispatch??at,proposal={}}={}) {
  const {planId:plan,accountId:account}=JSON.parse(db.prepare('SELECT config FROM shows WHERE id=?').get(sid).config);
  const direction=kind==='createPremium'?'create':kind.endsWith('Switch')?'pause':'increase';
  const child=['budget','bid'].includes(kind)?'':'901';
  db.prepare(`INSERT INTO managed_action_proposals(id,plan_id,sid,account_id,project_id,kind,direction,round_id,
    rev,generation,at,expires_at,expected_revision,digest,action,evidence) VALUES(?,?,?,?,?,?,?,?,1,?,?,?,'v','d',?,?)`)
    .run(id,plan,sid,account,pid,kind,direction,round,proposal.generation??null,at,at+minute,encode(proposal.action??{}),encode(proposal.evidence??{}));
  db.prepare(`INSERT INTO managed_actions(id,plan_id,sid,account_id,project_id,kind,direction,child_id,proposal_id,
    request_key,request_digest,source,at,updated_at,status,book,delta_fen,dispatched_at,clicked)
    VALUES(?,?,?,?,?,?,?,?,?,?,'d',?,?,?,?,'{}',0,?,?)`)
    .run(id,plan,sid,account,pid,kind,direction,child,id,id,source,at,updated,status,dispatch,clicked);
}
const head=f=>f.items().find(x=>x.operation?.id==='switch').review;
function windowFixture(t,otherAccount) {
  const f=setup(t,cfg,otherAccount);f.decision();f.samples();f.op();return f;
}

test('同户同父的六种动作只要有点击，即使读回失败或素材另有子 ID，项目启停窗口也不可单独归因',t=>{
  for(const [kind,label] of Object.entries({budget:'预算',bid:'出价',materialSwitch:'素材',premiumSwitch:'溢价',premiumRate:'溢价',createPremium:'创建'})) {
    const f=windowFixture(t);
    managed(f.db,kind,{kind,source:kind==='bid'?'auto':'confirmed',status:'skipped'});
    event(f.db,kind,T+5000,'dispatched');event(f.db,kind,T+5100,'clicked');
    f.process(T+90_000);
    const r=head(f);
    assert.equal(r.status,'confounded',kind);assert.ok(r.reason.includes(label),r.reason);
    assert.equal(r.before,null);assert.equal(r.after,null);
    const facts=review.actionReviewFacts(f.db,'s');
    assert.equal(facts.length,1);assert.equal(facts[0].status,'confounded');
    assert.doesNotMatch(encode(facts),/退款/u);
  }
});

test('同号异户、另一个父项目、未派发、已知未点和窗外点击均不影响追评，迟到复核时间不算点击',t=>{
  const f=windowFixture(t);
  f.point('foreign',T-2*minute,1,0,{sid:'other'});
  managed(f.db,'other',{sid:'other',round:'foreign'});
  managed(f.db,'child-match-only',{pid:'002',kind:'materialSwitch'});
  managed(f.db,'queued',{status:'queued',dispatch:null,clicked:null});
  managed(f.db,'cancelled',{status:'cancelled',dispatch:null,clicked:null});
  managed(f.db,'no',{clicked:0,status:'unchanged'});event(f.db,'no',T+5000,'dispatched');
  managed(f.db,'no-event',{clicked:null,status:'skipped'});event(f.db,'no-event',T+5001,'not_clicked');
  managed(f.db,'before',{at:T-2*minute,dispatch:T-minute-2,updated:T+3000});
  event(f.db,'before',T-minute-1,'clicked');event(f.db,'before',T+3000,'readback');
  managed(f.db,'after',{at:T+1000,dispatch:T+minute+1});event(f.db,'after',T+minute+2,'clicked');
  f.process(T+90_000);assert.equal(head(f).status,'comparable');
});

test('迟到的派发会唤醒已结窗口，重启后未决仍是干扰，核实未点才恢复，历史证据按原版本回查',t=>{
  const f=windowFixture(t);f.process(T+90_000);
  const first=head(f);assert.equal(first.status,'comparable');
  managed(f.db,'late',{dispatch:null,status:'running',clicked:null});
  assert.deepEqual(head(f),first);
  f.db.prepare("UPDATE managed_actions SET dispatched_at=?,updated_at=? WHERE id='late'").run(T+minute,T+minute);
  assert.notEqual(head(f).status,'comparable','重算前不能继续显示可比结论');
  assert.ok(!review.actionReviewFacts(f.db,'s').some(r=>r.status==='comparable'));
  f.reopen();f.process(T+2*minute);
  const pending=head(f);
  assert.equal(pending.status,'confounded');assert.equal(pending.revision,first.revision+1);
  f.db.exec("UPDATE managed_actions SET status='uncertain',revoked=1 WHERE id='late'");
  event(f.db,'late',T+2*minute+1,'recheck');f.process(T+2*minute+2);
  assert.deepEqual(head(f),pending);
  f.db.prepare("UPDATE managed_actions SET status='unchanged',clicked=0,updated_at=? WHERE id='late'").run(T+3*minute);
  f.process(T+3*minute);
  const resolved=head(f);
  assert.equal(resolved.revision,pending.revision+1);assert.equal(resolved.status,'comparable');
  event(f.db,'late',T+3*minute,'not_clicked');f.reopen();f.process(T+4*minute);
  assert.deepEqual(head(f),resolved);
  for(const old of [first,pending])assert.deepEqual(f.items({evidenceId:old.evidenceId})[0].review,old);
});

test('迟到事件按原时刻跨场关联，封存后仅修订干扰，新增采样不能改写旧观察边界',t=>{
  const f=windowFixture(t,'0001');f.process(T+90_000);
  const first=head(f);
  f.db.prepare("UPDATE shows SET status='closed' WHERE id='s'").run();
  f.point('too-late',T+minute,9900,99,{at:T+2*minute});
  f.point('another-round',T-2*minute,1,0,{sid:'other'});
  managed(f.db,'cross',{kind:'createPremium',sid:'other',round:'another-round',dispatch:null,clicked:null,status:'uncertain'});
  event(f.db,'cross',T-minute,'dispatched');f.process(T+2*minute);
  assert.equal(head(f).status,'confounded');
  event(f.db,'cross',T+3*minute,'not_clicked');f.process(T+3*minute);
  assert.equal(head(f).status,'comparable');assert.deepEqual(head(f).after,first.after);
  event(f.db,'cross',T-minute,'clicked');f.process(T+4*minute);
  assert.equal(head(f).status,'confounded','存在实际点击证据时，矛盾的未点记录不能放行');
  assert.deepEqual(f.items({evidenceId:first.evidenceId})[0].review,first);
});

test('许可跨过观察起点且点击未知时保守排除，回读达标无法证明未点',t=>{
  const f=windowFixture(t);
  managed(f.db,'straddle',{at:T-2*minute,dispatch:T-minute-1,clicked:null,status:'verified',updated:T+3*minute});
  f.process(T+90_000);assert.equal(head(f).status,'confounded');
});

test('历史库没有逐笔动作表仍能追评，正常升级后原证据保持可查',t=>{
  const f=setup(t);
  f.db.exec('DROP TABLE managed_action_events; DROP TABLE managed_actions; DROP TABLE managed_action_proposals');
  review.initActionReviews(f.db);
  f.decision();f.samples();f.op();f.process(T+90_000);
  const old=head(f);assert.equal(old.status,'comparable');
  f.reopen();managed(f.db,'new-action');f.process(T+2*minute);
  assert.equal(head(f).status,'confounded');assert.deepEqual(f.items({evidenceId:old.evidenceId})[0].review,old);
});

test('未点收据不会让已结的可比窗口等待，派发后补齐点击证据会单独修订待核说明',t=>{
  const f=windowFixture(t);f.process(T+90_000);
  const original=head(f);
  managed(f.db,'never',{clicked:0,status:'skipped'});event(f.db,'never',T+5100,'not_clicked');
  assert.deepEqual(head(f),original);assert.equal(f.process(T+95_000),0);
  managed(f.db,'lost',{kind:'premiumRate',clicked:null,status:'uncertain'});
  f.process(T+2*minute);
  const unknown=head(f);
  assert.equal(unknown.status,'confounded');assert.match(unknown.reason,/待核/u);
  event(f.db,'lost',T+5300,'clicked');f.process(T+3*minute);
  const clicked=head(f);
  assert.equal(clicked.status,'confounded');assert.match(clicked.reason,/已点击/u);assert.doesNotMatch(clicked.reason,/待核/u);
  assert.equal(clicked.revision,unknown.revision+1);
  assert.deepEqual(f.items({evidenceId:unknown.evidenceId})[0].review,unknown);
});

test('经营汇总剔除待重算、已干扰的暂停，历史回放仍按当时发布版本统计',t=>{
  const f=windowFixture(t);
  f.db.exec("UPDATE samples SET summary=json_set(summary,'$.visibleAt',at)");
  f.process(T+90_000);
  const biz=new BusinessFeedback({db:f.db,clock:()=>T+5*minute});
  const current=()=>biz.summary(planId).metrics.comparablePauses;
  const replay=asOf=>biz.replay(planId,{asOf}).metrics.comparablePauses;
  assert.equal(current(),1);assert.equal(replay(T+90_000),1);
  managed(f.db,'late-material',{kind:'materialSwitch'});
  assert.equal(current(),0);assert.equal(replay(T+90_000),1);
  f.process(T+3*minute);
  assert.equal(current(),0);assert.equal(replay(T+90_000),1);assert.equal(replay(T+3*minute),0);
});

test('历史收据只有点击结论时保留时间不确定性，补到窗外点击时恢复原窗口',t=>{
  const f=windowFixture(t);f.process(T+90_000);
  managed(f.db,'orphan',{at:T-2*minute,dispatch:null,updated:T+2*minute});
  f.process(T+3*minute);assert.equal(head(f).status,'confounded');
  event(f.db,'orphan',T-minute-5,'clicked');
  f.process(T+4*minute);assert.equal(head(f).status,'comparable');
});

test('已知派发时段在观察窗外，迟到的浏览器点击回执不会扩大实际点击的时间范围',t=>{
  for(const savedDispatch of [true,false]) {
    const f=windowFixture(t);
    const dispatch=T-minute-10_000;
    managed(f.db,'slow-ack',{at:T-2*minute,dispatch:savedDispatch?dispatch:null,updated:T+minute,clicked:null,status:'skipped'});
    event(f.db,'slow-ack',dispatch,'dispatched');
    f.process(T+90_000);
    const original=head(f);assert.equal(original.status,'comparable');
    event(f.db,'slow-ack',T-minute+1000,'clicked');
    f.process(T+2*minute);
    assert.deepEqual(head(f),original);
  }
});

function verifiedManaged(f,id,{kind='budget',dispatch=T,read=T,generation=7,clicked=1,status='verified',observed,policy=cfg.policyV1}={}) {
  const [expected,target]=['budget','bid'].includes(kind)?[10000,12000]:
    kind==='premiumRate'?['5','8']:kind==='createPremium'?[null,'a'.repeat(64)]:[true,false];
  const db=f.db;
  db.prepare('INSERT OR IGNORE INTO plan_policy_versions VALUES(?,?,?,?,?)')
    .run(planId,generation,T-5*minute,encode(policy),'frozen');
  // Install the same immutable proposal metadata as the real queue before insertion.
  const p={generation,evidence:{expectedEnabled:true},action:{kind,projectId:'001',accountId:'0001',edition:'standard'}};
  managed(db,id,{kind,dispatch,clicked,status,updated:read,proposal:p});
  const book={key:id,sessionId:'s',accountId:'0001',projectId:'001',edition:'standard',revision:1,kind,expected,target};
  db.prepare('UPDATE managed_actions SET book=?,observed=? WHERE id=?')
    .run(encode(book),encode(observed===undefined?(kind==='createPremium'?'9901':target):observed),id);
  event(db,id,dispatch,'dispatched');
  if(clicked!==null)event(db,id,dispatch,clicked?'clicked':'not_clicked');
  event(db,id,read,'result');
  review.recordManagedReview(db,id,read);
}
const parent=(f,id='change',at=T+10*minute)=>review.managedReviews(f.db,planId,[id],at).get(id);
test('新增六类动作仅观察同户父项目，使用原授权，重启幂等，不创建项目开关或误计暂停',t=>{
  for(const kind of ['budget','bid','materialSwitch','premiumSwitch','premiumRate','createPremium']) {
    const f=setup(t);f.decision();f.samples();verifiedManaged(f,'change',{kind});
    const waiting=parent(f);assert.equal(waiting.status,'waiting',kind);
    assert.equal(review.managedReviews(f.db,otherId,['change']).size,0);
    f.reopen();review.recordManagedReview(f.db,'change',T+10_000);f.process(T+90_000);
    const r=parent(f);assert.equal(r.status,'comparable',kind);assert.equal(r.scope,'parentProject');
    assert.equal(r.kind,kind);assert.equal(r.projectId,'001');assert.match(r.reason,/父项目/u);
    assert.deepEqual([r.before.spendFen,r.before.paid,r.after.spendFen,r.after.paid,r.after.costFen],[600,2,300,0,null]);
    assert.equal(r.revision,waiting.revision+1);assert.deepEqual(parent(f,'change',T),waiting);
    assert.equal(f.db.prepare('SELECT count(*) n FROM operations').get().n,0);
    assert.deepEqual(review.actionReviewFacts(f.db,'s'),[]);
    const summary=new BusinessFeedback({db:f.db,clock:()=>T+2*minute}).summary(planId);
    assert.equal(summary.metrics.parentProjectReviewCount,1,kind);
    assert.equal(summary.metrics.verifiedPauses,0);
    const observed=summary.evidence.filter(x=>x.kind==='parentReview');
    assert.deepEqual(observed.map(x=>[x.evidenceId,x.scope,x.action,x.projectId,x.status]),
      [[r.evidenceId,'parentProject',kind,'001','comparable']]);
  }
});

test('未点、点击未知、未核实、回读不符和原授权无窗口均不建立逐笔观察',t=>{
  const f=setup(t);f.decision();f.samples();
  for (const [i,opt] of [{clicked:0},{clicked:null},{status:'uncertain'},{observed:11999},{observed:null},{policy:{},generation:8}].entries())
    verifiedManaged(f,'excluded-'+i,opt);
  f.process(T+2*minute);
  assert.equal(review.managedReviews(f.db,planId,Array.from({length:6},(_,i)=>'excluded-'+i)).size,0);
});

test('金额追评只豁免本次原值到目标值，其他调价、项目启停与同父逐笔动作仍会干扰',t=>{
  for(const kind of ['budget','bid']) {
    const f=setup(t);f.decision();
    const point=(id,p,at,x,amount)=>f.point(id,p,x,1,{at,rows:[{id:'001',spendFen:x,paid:1,enabled:true,[kind]:amount}]});
    point('begin',T-minute,T-minute,100,'100 元');point('prior',T,T,200,100);
    point('post',T+minute,T+minute,300,'120.00 元');point('end',T+2*minute,T+2*minute,400,120);
    verifiedManaged(f,'change',{kind,dispatch:T+1000,read:T+3000});
    f.process(T+150_000);const first=parent(f);
    assert.equal(first.status,'comparable');assert.equal(first.timeUncertaintyMs,2000);
    point('another',T+minute,T+minute+5,300,'135 元');f.process(T+3*minute);
    assert.equal(parent(f).status,'confounded');assert.deepEqual(parent(f,'change',T+150_000),first);
  }
  for(const another of ['switch','managed']) {
    const f=setup(t);f.decision();f.samples();verifiedManaged(f,'change',{kind:'materialSwitch'});f.process(T+90_000);
    assert.equal(parent(f).status,'comparable');
    if(another==='switch')f.op();
    else verifiedManaged(f,'another',{kind:'premiumSwitch'});
    f.process(T+2*minute);
    assert.equal(parent(f).status,'confounded');
    assert.equal((another==='switch'?head(f):parent(f,'another')).status,'confounded');
  }
});

test('逐笔窗口缺边界给缺口，迟到样本追加修订，授权结束后不借新样本',t=>{
  const f=setup(t);f.decision();verifiedManaged(f,'change',{kind:'createPremium'});f.process(T+90_000);
  const gap=parent(f);assert.equal(gap.status,'insufficient');assert.equal(gap.after,null);
  f.samples();f.reopen();f.process(T+2*minute);const updated=parent(f);
  assert.equal(updated.status,'comparable');assert.equal(updated.revision,gap.revision+1);
  f.db.exec("UPDATE shows SET revision=revision+1 WHERE id='s'");
  f.point('outside',T+minute,9999,55,{at:T+3*minute});f.process(T+3*minute);
  assert.deepEqual(parent(f),updated);
});

test('封存时仍未确认的报表不参与之后的干扰重算，即使采样时刻和行号在原窗口内',t=>{
  for(const family of ['switch','managed']) {
    const f=setup(t);f.decision();f.samples();
    if(family==='switch')f.op();else verifiedManaged(f,'change');
    f.point('staged',T+minute,9900,9,{at:T+minute+11_000,packet:'{}'});
    f.point('later',T+2*minute,10100,11);
    f.process(T+2*minute);
    const current=()=>family==='switch'?head(f):parent(f);
    const original=current();assert.equal(original.status,'comparable');
    f.db.exec("UPDATE shows SET status='closed' WHERE id='s'");
    f.db.prepare("UPDATE samples SET packet=NULL,summary=json_set(summary,'$.visibleAt',?) WHERE id='staged'").run(T+3*minute);
    f.reopen();
    managed(f.db,'late-interference',{kind:'premiumRate',clicked:null,status:'uncertain'});
    f.process(T+3*minute);assert.equal(current().status,'confounded');
    f.db.prepare("UPDATE managed_actions SET clicked=0,status='skipped',updated_at=? WHERE id='late-interference'").run(T+4*minute);
    f.process(T+4*minute);
    assert.equal(current().status,'comparable');
    assert.deepEqual(current().after,original.after,family);
    assert.ok(!current().evidenceRefs.includes('round:staged'));
  }
});

test('待重算时当前逐笔结果暂缓引用，指定时点仍可回放已发布父项目观察',t=>{
  const f=setup(t);f.decision();f.samples();
  f.db.exec("UPDATE samples SET summary=json_set(summary,'$.visibleAt',at)");
  verifiedManaged(f,'change');f.process(T+90_000);
  const old=parent(f);assert.equal(old.status,'comparable');
  const biz=new BusinessFeedback({db:f.db,clock:()=>T+3*minute});
  const observation=view=>view.evidence.find(e=>e.kind==='parentReview');
  const oldFact=observation(biz.replay(planId,{asOf:T+90_000}));
  assert.ok(oldFact);assert.equal(oldFact.evidenceId,old.evidenceId);
  assert.equal(oldFact.status,'comparable');
  managed(f.db,'other-change',{kind:'premiumSwitch'});
  assert.equal(parent(f).status,'waiting');
  assert.notEqual(observation(biz.summary(planId))?.status,'comparable');
  const replay=()=>review.managedReviews(f.db,planId,['change'],T+90_000,{replay:true}).get('change');
  assert.deepEqual(replay(),old);
  assert.deepEqual(observation(biz.replay(planId,{asOf:T+90_000})),oldFact);
  f.process(T+2*minute);assert.equal(parent(f).status,'confounded');assert.deepEqual(replay(),old);
  assert.equal(observation(biz.summary(planId))?.status,'confounded');
  assert.deepEqual(observation(biz.replay(planId,{asOf:T+90_000})),oldFact);
});

test('只按同一指令判断自干扰，旧开关与新增动作即使编号相同也须互相排除可比性',t=>{
  const f=windowFixture(t);verifiedManaged(f,'switch');f.process(T+90_000);
  assert.equal(head(f).status,'confounded');assert.equal(parent(f,'switch').status,'confounded');
});

test('没有原授权版本不能借本场新窗口，迟到原键回读核实后才建立追评',t=>{
  const f=setup(t);f.decision();f.samples();
  managed(f.db,'no-version');
  const book={key:'no-version',sessionId:'s',accountId:'0001',projectId:'001',edition:'standard',revision:1,kind:'budget',expected:10000,target:12000};
  f.db.prepare("UPDATE managed_actions SET book=?,observed='12000' WHERE id='no-version'").run(encode(book));
  review.recordManagedReview(f.db,'no-version',T+5000);assert.equal(parent(f,'no-version'),undefined);
  verifiedManaged(f,'change',{status:'uncertain'});assert.equal(parent(f),undefined);
  f.reopen();
  f.db.prepare("UPDATE managed_actions SET status='verified',updated_at=? WHERE id='change'").run(T+31_000);
  event(f.db,'change',T+31_000,'readback');review.recordManagedReview(f.db,'change',T+31_001);
  assert.equal(parent(f).effectiveAt,T+31_000);assert.equal(parent(f).earliestEffectiveAt,T);
  assert.equal(parent(f).observedUntil,T+2*minute);
});

test('动作列表与详情使用同一父项目结果，原轮次错户或样本归属改变时不再展示',t=>{
  const f=setup(t);f.decision();f.samples();verifiedManaged(f,'change');f.process(T+90_000);
  const actions=new ManagedActions({db:f.db,clock:()=>T+3*minute,planAI:{need:()=>f.plan}});
  const listed=()=>actions.list(planId).actions[0].review, detail=()=>actions.detail(planId,'change').review;
  assert.equal(listed().status,'comparable');assert.deepEqual(detail(),listed());
  f.db.exec("UPDATE samples SET summary=json_set(summary,'$.company','orgbravo') WHERE id='after'");
  assert.equal(listed(),undefined);
  f.db.exec("UPDATE samples SET summary=json_set(summary,'$.company','orgalpha') WHERE id='after'");
  f.db.exec("UPDATE samples SET summary=json_set(summary,'$.accountId','0002') WHERE id='decision'");
  assert.equal(detail(),undefined);
});

test('逐笔延后核实沿用原版本，不借用新授权，未知延迟或早退结为缺口',t=>{
  const f=setup(t);f.decision();f.samples();
  f.db.exec("UPDATE shows SET revision=2,config=json_set(config,'$.policyV1.review.windowSec',300) WHERE id='s'");
  verifiedManaged(f,'late',{read:T+1000});
  verifiedManaged(f,'lag',{generation:8,policy:{review:{windowSec:120,lagSec:null}}});
  f.process(T+5*minute);
  assert.equal(parent(f,'late').windowSec,60);assert.equal(parent(f,'late').status,'insufficient');
  assert.equal(parent(f,'lag').windowSec,120);assert.equal(parent(f,'lag').status,'insufficient');
  assert.match(parent(f,'lag').reason,/延迟/u);
});

test('两类追评共用每轮十二笔上限，重启后继续，不重复发布已结版本',t=>{
  const f=setup(t);f.decision();f.samples();
  for(let i=0;i<14;i++)verifiedManaged(f,'change-'+i);
  f.op();
  assert.equal(f.process(T+90_000),12);
  f.reopen();assert.equal(f.process(T+90_001),3);assert.equal(f.process(T+90_002),0);
  assert.equal(head(f).status,'confounded');
  for(let i=0;i<14;i++) {
    const r=parent(f,'change-'+i);
    assert.equal(r.status,'confounded');assert.equal(r.revision,2);
  }
});

test('逐笔列表按传入键批量读取，迟到事件只查原键和对应父项目窗口',t=>{
  const f=setup(t);f.decision();f.samples();verifiedManaged(f,'change');f.process(T+90_000);
  const plans=[],tracer={prepare(q){
    const s=f.db.prepare(q);
    if(!q.includes('managed_reviews'))return s;
    return {all(...args){plans.push(...f.db.prepare('EXPLAIN QUERY PLAN '+q).all(...args).map(x=>x.detail));return s.all(...args);}};
  }};
  assert.equal(review.managedReviews(tracer,planId,['change'],T+2*minute).get('change').status,'comparable');
  assert.ok(plans.some(p=>p.startsWith('SEARCH j ')),plans.join('\n'));
  assert.ok(!plans.some(p=>/^SCAN (?:j|r|a|x)\b/u.test(p)),plans.join('\n'));
  // SQLite omits trigger bodies from EXPLAIN on INSERT. Explain the installed
  // update using the same key to catch a materialized scan of either history.
  const triggers=f.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='managed_action_events'").all();
  const updates=triggers.flatMap(({sql})=>[...sql.matchAll(/UPDATE (?:action|managed)_review_jobs\b[^;]+/gu)].map(m=>m[0]));
  assert.ok(updates.length>=2);
  for(const update of updates) {
    const p=f.db.prepare('EXPLAIN QUERY PLAN '+update.replaceAll('NEW.action_id',':id')).all({id:'change'}).map(x=>x.detail);
    assert.ok(!p.some(line=>/^SCAN (?:j|a|e|managed_actions|managed_action_events)\b/u.test(line)),p.join('\n'));
    assert.ok(p.some(line=>line.includes('account_id=? AND pid=? AND observed_until>?')),p.join('\n'));
  }
});
