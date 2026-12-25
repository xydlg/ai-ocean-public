import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDashboard} from '../src/dashboard/store.mjs';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {processActionReviews,recordActionReview,recordManagedReview,planActivity,saveDecisionFeedback} from '../src/dashboard/action-review.mjs';
import {appendOperationEvent} from '../src/dashboard/operation-events.mjs';
import {BusinessFeedback,initBusinessFeedback} from '../src/dashboard/business-feedback.mjs';

const T=Date.parse('2026-12-07T03:00:00Z'),M=60_000;
const id=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const iso=t=>new Date(t).toISOString(),json=JSON.stringify;
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'desk-offline-biz-')),store=openDashboard(dir,{company:'orgalpha'}),db=store.db;
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  initBusinessFeedback(db);initBusinessFeedback(db);
  const f={db,now:T+40*M};
  f.biz=new BusinessFeedback({db,clock:()=>f.now});
  f.plan=(n,start=T,accounts=['01'],anchor='林')=>savePlan(db,{id:id(n),anchor,douyinId:'room',accountIds:accounts,
    autoCollect:false,startsAt:iso(start),endsAt:iso(start+10*M)},start-M);
  f.member=(p,sid,accountId='01',share=true,goal='稳定归因')=>{
    const cfg={accountId,planId:p.id,company:p.company,anchor:p.anchor,sampleSource:'browser',goal,planAiMember:true,
      projectIds:['88'],shareHistory:share,policyV1:{review:{windowSec:60,lagSec:0}}};
    db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'running','suggest',?)")
      .run(sid,json(cfg),Date.parse(p.startsAt)-M,Date.parse(p.startsAt));
  };
  f.stop=s=>db.prepare("UPDATE shows SET status='stopped' WHERE id=?").run(s);
  f.point=(p,sid,key,time,paid,spend,opt={})=>{
    const a=opt.account??'01',projects=[{id:'88',entityType:'project',paid,spendFen:spend,materials:[]}];
    const base={accountId:a,company:p.company,planId:p.id,sessionId:sid,statDate:iso(time).slice(0,10),metricsEdition:'standard',
      platformAt:time,visibleAt:opt.visibleAt??time+1000,collectionStatus:'ok',projectCount:1,paid,spendFen:spend,...opt.summary};
    const data=json({...base,projects});
    db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis,result) VALUES(?,?,?,?,?,?,?,?)")
      .run(key,sid,time,opt.rev??1,data,json(base),opt.result?'done':'off',opt.result?json(opt.result):null);
  };
  return f;
}
const decision=(at,action='hold')=>({summary:'复核窗口',completedAt:at,decisions:[{projectId:'88',action,reason:'核对本户'}]});
test('投手采纳和否决按原判断的户、版本、动作和直播阶段进入下场模型，保留开场版本',async t=>{
  const f=fixture(t),source=f.plan(31,T,['01','02']);f.member(source,'alpha');f.member(source,'beta','02');
  const feedback=(key,outcome,reason,feedbackAt)=>{
    const item=planActivity(f.db,source,feedbackAt).items.find(v=>v.roundId===key);
    saveDecisionFeedback(f.db,source,{decisionId:item.decisionId,outcome,reason},feedbackAt);
  };
  const record=(sid,account,key,at,action,outcome,reason,feedbackAt=at+5000,edition='standard',rev=1)=>{
    const result=decision(at+2000,action);result.decisions[0].edition=edition;
    f.point(source,sid,key,at,0,100,{account,result,rev});
    feedback(key,outcome,reason,feedbackAt);
  };
  record('alpha','01','pre',T-30000,'hold','adopted','准备期单独核对');
  record('alpha','01','live-a',T,'pause','adopted','原场内部安排');
  record('alpha','01','live-b',T+M,'pause','rejected','本户私有判断',T+11*M);
  record('alpha','01','legacy',T+2*M,'pause','rejected','原场标准版',T+2*M+5000,'marketing');
  record('beta','02','other',T+3*M,'enable','adopted','另一账户的决定');
  record('alpha','01','private',T+4*M,'enable','adopted','订单退款导致临时调整');
  f.point(source,'alpha','added',T+5*M,0,100,{result:decision(T+5*M+2000,'enable')});
  const changeGoal=f.db.prepare("UPDATE shows SET revision=revision+1,config=json_set(config,'$.goal',?) WHERE id='alpha'");
  changeGoal.run('抢量');
  record('alpha','01','other-goal',T+6*M,'enable','adopted','抢量时的选择',T+6*M+5000,'standard',2);
  changeGoal.run('稳定归因');
  f.stop('alpha');f.stop('beta');f.now=T+12*M;f.biz.archive(source.id,{requestKey:'r1'});
  const next=f.plan(32,T+20*M);f.member(next,'later');
  // An analysis-only browser session uses the normal worker with a local model double.
  f.db.prepare("UPDATE shows SET config=json_set(config,'$.projectIds',json('[]')) WHERE id='later'").run();
  const requests=[];
  const engine=new Dashboard({db:f.db,clock:()=>f.now,platform:{},ledger:{},
    accountCaptureAllowed:(plan,account)=>plan===next.id && account==='01',
    ai:{analyze:async({input})=>{requests.push(JSON.parse(input));return {summary:'审核本户证据',decisions:[]};}}});
  const references=()=>engine.reviews.knowledge(engine.need('later'))?.references??[];
  const experience=()=>references().find(r=>r.sessionId==='plan-'+source.id)?.businessSummary.operatorJudgments;
  f.now=T+20*M-5000;
  assert.deepEqual(experience(),{phase:'prelive',counts:[{edition:'standard',action:'hold',adopted:1,rejected:0}]});
  f.now=T+22*M;
  const live={phase:'live',counts:[
    {edition:'marketing',action:'pause',adopted:0,rejected:1},
    {edition:'standard',action:'pause',adopted:1,rejected:1}]};
  assert.deepEqual(experience(),live);
  assert.doesNotMatch(json(references()),/原场内部|本户私有|另一账户|退款|live-a|live-b/u);
  feedback('added','adopted','开场后的补记',f.now);
  f.biz.archive(source.id,{requestKey:'r2'});
  assert.deepEqual(experience(),live);
  f.point(next,'later','current',f.now,3,600);
  f.db.prepare("UPDATE samples SET analysis='pending' WHERE id='current'").run();
  await engine.analyzeStep(new AbortController().signal,true);
  assert.equal(requests.length,1);
  assert.deepEqual(requests[0].openingReferences.find(r=>r.sessionId==='plan-'+source.id).businessSummary.operatorJudgments,live);
  assert.equal(f.db.prepare("SELECT analysis FROM samples WHERE id='current'").get().analysis,'done');
  f.db.prepare("UPDATE shows SET config=json_set(config,'$.shareHistory',json('false')) WHERE id='later'").run();
  assert.equal(experience(),undefined);
});
test('回放只给截止时间已入账的证据，两端同窗再算归因成本，决策耗时与反馈均不预知',t=>{
  const f=fixture(t),p=f.plan(1);f.member(p,'s');
  f.point(p,'s','r1',T,2,1000);
  f.point(p,'s','r2',T+M,4,1900,{visibleAt:T+2*M,result:decision(T+3*M)});
  f.point(p,'s','bad',T+2*M,999,999999,{account:'09'});
  const d=planActivity(f.db,p,T+5*M).items.find(x=>x.roundId==='r2');
  saveDecisionFeedback(f.db,p,{decisionId:d.decisionId,outcome:'rejected',reason:'主播换品'},T+4*M);
  const read=asOf=>f.biz.replay(p.id,{asOf,phase:'live'});
  assert.deepEqual([read(T+M+500).platformAttributedPaid,read(T+M+500).metrics.decisionCount],[null,0]);
  assert.doesNotMatch(json(read(T+M+500)),/r2|主播换品|999999/);
  let v=read(T+2*M);assert.deepEqual([v.platformAttributedPaid,v.attributedSpendFen,v.attributedCostFen,v.merchantOrders],[2,900,450,null]);
  assert.equal(v.metrics.decisionCount,0);
  v=read(T+3*M);assert.equal(v.metrics.decisionDelayMs,M);assert.equal(v.metrics.decisionCount,1);assert.deepEqual(v.metrics.rejections,[]);
  assert.deepEqual(read(T+4*M).metrics.rejections,[{reason:'主播换品',count:1}]);
  assert.throws(()=>read(f.now+1),e=>e.status===400);assert.throws(()=>f.biz.summary(p.id,{accountId:'09'}),e=>e.status===403);
  assert.equal(f.biz.summary(p.id,{basis:'merchantOrders'}).merchantOrders,null);
});
test('T3 以原收据和当时可见的追评版本统计后续归因，证据不足及模拟操作不算误停',t=>{
  const f=fixture(t),p=f.plan(2);f.member(p,'s');
  f.point(p,'s','r1',T,0,100,{result:decision(T+500,'pause'),visibleAt:T});
  f.point(p,'s','r2',T+M,1,400,{visibleAt:T+M});
  const at=T+M;
  f.db.prepare("INSERT INTO operations(id,sid,at,rev,pid,expected,desired,source,round_id,status,observed,note) VALUES('op','s',?,1,'88',1,0,'auto','r1','verified',0,'已核实')").run(at);
  appendOperationEvent(f.db,'op',at,'dispatched','dispatched');appendOperationEvent(f.db,'op',at,'browser','clicked');
  appendOperationEvent(f.db,'op',at,'readback','observed',null,0);recordActionReview(f.db,{id:'op'},at);
  f.point(p,'s','r3',T+2*M,2,500,{visibleAt:T+2*M});processActionReviews(f.db,T+2*M);
  const read=n=>f.biz.replay(p.id,{asOf:n});
  const a=read(at+1),b=read(T+2*M);assert.equal(a.metrics.verifiedPauses,1);assert.equal(a.metrics.pausesWithLaterPaid,null);
  assert.equal(b.metrics.pausesWithLaterPaid,1);assert.equal(b.metrics.falsePauseCount,null);
  assert.match(json(b.evidence),/review/);assert.doesNotMatch(json(a.evidence),/r3/);
  f.db.prepare("UPDATE action_review_jobs SET next_at=? WHERE op_id='op'").run(f.now+1000);
  assert.equal(f.biz.summary(p.id).metrics.pausesWithLaterPaid,null);
  assert.match(json(f.biz.summary(p.id).gaps),/重算/);
  assert.equal(read(T+2*M).metrics.pausesWithLaterPaid,1,'已发布的时点证据仍可回查');
});
test('按整场留出，开场封存同户同目标版本，晚修订不倒灌，撤回分享立即不再返回',t=>{
  const f=fixture(t),first=f.plan(3,T,['01','02']);f.member(first,'sa');f.member(first,'sb','02');
  f.point(first,'sa','a1',T,1,100);f.point(first,'sa','a2',T+M,3,400);
  f.point(first,'sb','b1',T,0,0,{account:'02'});f.point(first,'sb','b2',T+M,99,99999,{account:'02'});f.stop('sa');f.stop('sb');
  f.now=T+11*M;const r=f.biz.archive(first.id,{requestKey:'archive-1'});assert.equal(r.revision,1);
  assert.deepEqual(f.biz.archive(first.id,{requestKey:'archive-1'}),r);
  const p=f.plan(4,T+20*M);f.member(p,'sc');f.now=T+23*M;
  f.point(p,'sc','c1',T+20*M,0,0);f.point(p,'sc','c2',T+21*M,1,200);
  f.point(first,'sa','late',T+2*M,5,800,{visibleAt:f.now});const revised=f.biz.archive(first.id,{requestKey:'archive-2'});
  assert.equal(revised.revision,2);const history=f.biz.history(p.id,{anchor:'林',goal:'稳定归因',phase:'live',accountId:'01'});
  assert.equal(history.references.length,1);assert.equal(history.references[0].revision,1);
  assert.equal(history.references[0].summary.platformAttributedPaid,2);assert.doesNotMatch(json(history),/99999|"02"/);
  assert.deepEqual(f.biz.history(p.id,{goal:'别的目标'}).references,[]);
  assert.throws(()=>f.biz.evaluate(p.id,{referencePlanId:p.id}),e=>e.status===400);
  const compare=f.biz.evaluate(p.id,{referencePlanId:first.id});
  assert.equal(compare.reference.planId,first.id);assert.equal(compare.holdout.planId,p.id);assert.equal(compare.causalLift,null);
  f.db.prepare("UPDATE shows SET config=json_set(config,'$.shareHistory',json('false')) WHERE id='sc'").run();
  assert.deepEqual(f.biz.history(p.id).references,[]);assert.throws(()=>f.biz.evaluate(p.id,{referencePlanId:first.id}),e=>e.status===403);
});

test('自然到期的本地留出处于已完成态，模型不能继续分享；显式关闭同时撤回本地权限',async t=>{
  const {sharedBusinessReferences}=await import('../src/dashboard/business-feedback.mjs');
  const f=fixture(t),a=f.plan(5);f.member(a,'a');
  f.point(a,'a','ar1',T,0,0);f.point(a,'a','ar2',T+M,1,799);f.stop('a');
  f.now=T+12*M;f.biz.archive(a.id,{requestKey:'published'});
  const b=f.plan(6,T+20*M);f.member(b,'b');
  f.point(b,'b','br1',T+20*M,2,1000);f.point(b,'b','br2',T+21*M,3,1750);
  const session={id:'b',planId:b.id,accountId:'01',goal:'稳定归因',anchor:'林',shareHistory:true};
  f.now=T+22*M;assert.equal(sharedBusinessReferences(f.db,session,f.now)[0].businessSummary.attributedCostFen,799);
  const engine=new Dashboard({db:f.db,clock:()=>f.now,platform:{},ledger:{},ai:{}});
  f.now=T+31*M;
  assert.equal(engine.expireAnalysis(engine.need('b')),true);
  assert.equal(engine.need('b').status,'ending');
  assert.equal(engine.need('b').shareHistory,false);
  engine.recordEnd(engine.need('b'),{outcome:'handed_off'});
  assert.equal(engine.need('b').status,'stopped');
  assert.deepEqual(sharedBusinessReferences(f.db,session,f.now),[]);
  const v=f.biz.evaluate(b.id,{referencePlanId:a.id});assert.equal(v.holdoutComplete,true);assert.equal(v.holdout.attributedCostFen,750);
  assert.equal(f.biz.history(b.id).localOnly,true);
  const info=engine.planAI.detail(engine.planAI.need(b.id));
  engine.planAI.apply(b.id,{expectedRevision:info.revision,mode:'observe'});
  assert.deepEqual(f.biz.history(b.id).references,[]);
  assert.throws(()=>f.biz.evaluate(b.id,{referencePlanId:a.id}),e=>e.status===403);
});
test('以保存后实际采集区间检查相邻预定开播排期，两个排期均不重复计入重叠数据',t=>{
  const f=fixture(t);
  for(const [i,start] of [[7,T+30*M],[8,T+60*M]]) {
    const p=savePlan(f.db,{id:id(i),anchor:'林',douyinId:'room',accountIds:['01'],startsAt:iso(start),
      endsAt:iso(start+20*M),capturePolicy:'enabledAds'},T);
    const sid='s'+i,cfg={planId:p.id,anchor:'林',goal:'归因',company:p.company,accountId:'01',planAiMember:true,shareHistory:true};
    f.db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES(?,?,?,'running','suggest',?)").run(sid,json(cfg),T,T);
  }
  for(const i of [7,8]) {
    const p={id:id(i),company:'orgalpha'};f.point(p,'s'+i,'x'+i,T+M,0,0);f.point(p,'s'+i,'y'+i,T+2*M,1,400);
    const v=f.biz.replay(p.id,{asOf:T+3*M});assert.equal(v.platformAttributedPaid,null);assert.match(json(v.gaps),/重叠/);
  }
});

test('迟到的冲突平台时刻不留下已经失真的经营增量；同一轮模拟或缺回读不计真实干预',t=>{
  const f=fixture(t),p=f.plan(10);f.member(p,'s');f.point(p,'s','a',T,0,0);f.point(p,'s','b',T+M,1,600);
  f.point(p,'s','c',T+2*M,2,800);
  f.point(p,'s','disputed',T+3*M,9,2561,{summary:{platformAt:T+M}});
  const early=f.biz.replay(p.id,{asOf:T+2*M+2000}),late=f.biz.replay(p.id,{asOf:T+3*M+2000});
  assert.equal(early.platformAttributedPaid,2);assert.equal(late.platformAttributedPaid,null);
  assert.match(late.gaps.join(' '),/回退|乱序|冲突/u);
});

test('冲突按平台窗口判，晚收到旧平台读数仍排除，相邻已结束的窗口可继续计数',t=>{
  const f=fixture(t),p=f.plan(11);
  const other=savePlan(f.db,{id:id(12),anchor:'林',douyinId:'room',accountIds:['01'],capturePolicy:'enabledAds',
    startsAt:iso(T),endsAt:iso(T+M+15000)},T);
  f.member(p,'s');
  f.point(p,'s','a',T+2*M,0,0,{summary:{platformAt:T}});
  f.point(p,'s','b',T+3*M,1,400,{summary:{platformAt:T+M}});
  f.point(p,'s','c',T+4*M,2,700,{summary:{platformAt:T+2*M}});
  f.point(p,'s','d',T+5*M,3,800,{summary:{platformAt:T+3*M}});
  assert.equal(f.biz.replay(p.id,{asOf:T+3*M+1000}).platformAttributedPaid,null);
  assert.equal(f.biz.replay(p.id,{asOf:T+5*M+1000}).attributedSpendFen,100);
  // Mutating the other schedule afterwards must not remove previously frozen interval evidence.
  f.db.prepare("UPDATE delivery_plans SET config=json_set(config,'$.deletedAt',?) WHERE id=?").run(T+6*M,other.id);
  assert.equal(f.biz.replay(p.id,{asOf:T+5*M+1000}).platformAttributedPaid,1);
});

test('升级前缺少开场范围的旧读数不倒推，仍在采集的旧场从有证据的新首轮开始',t=>{
  const f=fixture(t),p=f.plan(13);f.member(p,'s');f.point(p,'s','old1',T,0,0);f.point(p,'s','old2',T+M,7,9900);
  f.db.prepare("DELETE FROM business_openings WHERE sid='s'").run();
  assert.equal(f.biz.summary(p.id).platformAttributedPaid,null);
  f.point(p,'s','after1',T+2*M,9,11100);f.point(p,'s','after2',T+3*M,10,11200);
  assert.equal(f.biz.summary(p.id).platformAttributedPaid,1);assert.equal(f.biz.summary(p.id).attributedSpendFen,100);
  assert.equal(f.biz.replay(p.id,{asOf:T+M+2000}).anchor,null);
  assert.equal(f.db.prepare("SELECT max_seq FROM business_openings WHERE sid='s'").get().max_seq,0);
});

test('回放只使用该时点已由本场采集核对的目标版本',t=>{
  const f=fixture(t),p=f.plan(14);f.member(p,'s','01',true,'初始归因');f.point(p,'s','v1',T,0,0);
  f.db.prepare("UPDATE shows SET revision=revision+1,config=json_set(config,'$.goal','本场成本') WHERE id='s'").run();
  f.point(p,'s','v2',T+2*M,1,500,{rev:2});
  assert.equal(f.biz.replay(p.id,{asOf:T+M}).goal,'初始归因');
  assert.equal(f.biz.replay(p.id,{asOf:T+3*M}).goal,'本场成本');
});

test('人工暂停仅在同场同本户收据已经可见并核对操作号、父项目及方向后进入经营汇总',async t=>{
  const {createHash}=await import('node:crypto');
  const f=fixture(t),p=f.plan(15);f.member(p,'s');f.point(p,'s','a',T,0,0,{visibleAt:T});
  f.point(p,'s','b',T+M,1,300,{visibleAt:T+M});const op='manual-good';
  f.db.prepare("INSERT INTO operations(id,sid,at,rev,pid,expected,desired,source,status,observed,note) VALUES(?,'s',?,1,'88',1,0,'manual','verified',0,'已核实')").run(op,T+M);
  appendOperationEvent(f.db,op,T+M,'dispatched','dispatched');appendOperationEvent(f.db,op,T+M,'browser','clicked');
  appendOperationEvent(f.db,op,T+M,'readback','observed',null,0);recordActionReview(f.db,{id:op},T+M);
  f.point(p,'s','c',T+2*M,2,500,{visibleAt:T+2*M});processActionReviews(f.db,T+2*M);
  const when=T+3*M,proof={id:op,source:'manual',status:'verified',at:T+M,receiptSessionId:'control-once-'+createHash('sha256').update(op).digest('hex'),
    projectId:'88',desired:0,observed:0,evidenceId:'receipt:'+op};
  f.db.prepare("INSERT INTO ai_reviews(sid,status,model,completed_at,evidence) VALUES('s','done','offline',?,?)").run(when,json({businessFactsVersion:1,sessionId:'s',evidence:[proof]}));
  const check=asOf=>f.biz.replay(p.id,{asOf}).metrics.pausesWithLaterPaid;
  assert.equal(check(when-1),null);assert.equal(check(when),1);
  f.db.prepare("UPDATE ai_reviews SET evidence=json_set(evidence,'$.evidence[0].projectId','89') WHERE sid='s'").run();
  assert.equal(check(when),null);
});

test('同一户同一窗口两版均有付费时分别保留，不跨两个平台口径叠加成本或出单',t=>{
  const f=fixture(t),p=f.plan(16);f.member(p,'s');
  for (const [key,at,n,unit] of [['first',T,0,0],['next',T+M,1,9]]) {
    f.point(p,'s',key,at,n,n*300);
    const row=f.db.prepare('SELECT data,summary FROM samples WHERE id=?').get(key),base=JSON.parse(row.summary),d=JSON.parse(row.data);
    const group={status:'ok',statDate:base.statDate,platformAt:at,projectCount:1};
    const standard={...group,paid:n,spendFen:n*300},marketing={...group,paid:unit,spendFen:unit*500};
    f.db.prepare('UPDATE samples SET data=?,summary=? WHERE id=?').run(json({...d,browserEditions:{standard:{...standard,projects:d.projects},
      marketing:{...marketing,projects:[{id:'88',entityType:'unit',paid:unit,spendFen:unit*500}]}}}),
      json({...base,reportEdition:'both',browserEditions:{standard,marketing}}),key);
  }
  const r=f.biz.summary(p.id);assert.equal(r.platformAttributedPaid,1);assert.equal(r.attributedCostFen,300);assert.equal(r.metricsEdition,'standard');
  assert.equal(r.accounts[0].byEdition.marketing.platformAttributedPaid,9);assert.equal(r.accounts[0].byEdition.marketing.attributedCostFen,500);
});

test('本场逐笔追评在原轮可见后单列父项目，待重算时回放仍使用已发布的旧版本',t=>{
  const f=fixture(t),p=f.plan(17);
  f.member(p,'s');
  f.point(p,'s','begin',T,0,100,{visibleAt:T});
  f.point(p,'s','basis',T+1000,0,100,{visibleAt:T+3*M,summary:{platformAt:T}});
  f.point(p,'s','read',T+M,1,400,{visibleAt:T+M});
  f.point(p,'s','end',T+2*M,2,600,{visibleAt:T+2*M});
  const db=f.db,op='typed-material',when=T+M;
  db.prepare('INSERT INTO plan_policy_versions VALUES(?,1,?,?,?)')
    .run(p.id,T,json({review:{windowSec:60,lagSec:0}}),'policy-digest');
  db.prepare(`INSERT INTO managed_action_proposals(id,plan_id,sid,account_id,project_id,kind,direction,round_id,rev,generation,at,expires_at,
    expected_revision,digest,action,evidence) VALUES('proposal',?,'s','01','88','materialSwitch','off','basis',1,1,?,?,'original','digest','{}','{}')`)
    .run(p.id,T+1000,when);
  const book={key:op,sessionId:'s',accountId:'01',projectId:'88',edition:'standard',revision:1,kind:'materialSwitch',target:false};
  db.prepare(`INSERT INTO managed_actions(id,plan_id,sid,account_id,project_id,kind,direction,child_id,proposal_id,request_key,request_digest,
    source,at,updated_at,status,book,delta_fen,dispatched_at,clicked,observed)
    VALUES(?,?,'s','01','88','materialSwitch','off','3','proposal','key','digest','confirmed',?,?,'verified',?,0,?,1,'false')`)
    .run(op,p.id,when,when,json(book),when);
  for(const phase of ['dispatched','clicked','result'])db.prepare('INSERT INTO managed_action_events(action_id,at,phase) VALUES(?,?,?)').run(op,when,phase);
  recordManagedReview(db,op,when);
  processActionReviews(db,T+2*M);
  const actual=db.prepare('SELECT status FROM managed_reviews ORDER BY revision DESC LIMIT 1').get();
  assert.equal(actual.status,'comparable');
  const replay=asOf=>f.biz.replay(p.id,{asOf}),read=v=>v.evidence.find(x=>x.kind==='parentReview');
  assert.equal(replay(T+2*M).metrics.parentProjectReviewCount,0);
  const known=replay(T+3*M),v=read(known);
  assert.equal(known.metrics.parentProjectReviewCount,1);
  assert.equal(known.metrics.verifiedPauses,0);
  assert.deepEqual([v.scope,v.action,v.projectId,v.status,v.at],['parentProject','materialSwitch','88','comparable',T+3*M]);
  assert.equal(f.biz.summary(p.id).metrics.parentProjectReviewCount,1);
  db.prepare('UPDATE managed_review_jobs SET next_at=? WHERE op_id=?').run(f.now+1000,op);
  assert.equal(read(f.biz.summary(p.id)),undefined);
  assert.match(f.biz.summary(p.id).gaps.join(' '),/父项目.*重新/u);
  assert.deepEqual(read(replay(T+3*M)),v);
});
