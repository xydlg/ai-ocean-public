import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'desk-review-'));
  let store,engine,now=Date.now();
  const response={summary:'归因付费仍不足以判断调整效果',findings:[{text:'已记录本场轮次',evidenceIds:['round:sample']}],
    gaps:['缺少退款数据'],nextPlan:[{action:'复核归因',condition:'下次取得同口径更新',metric:'增量付费和成本'}]};
  const ai={calls:[],status:async()=>({connected:true,sharing:true}),async analyze(req){this.calls.push(req);return response;}};
  const ledger={knowledge:()=>({status:'ready',references:[],review:null}),end:async()=>({outcome:'handed_off'})};
  function reopen() {
    store?.close();store=openDashboard(dir);
    engine=new Dashboard({db:store.db,ai,ledger,platform:{},clock:()=>now});
    engine.setModel('offline');
  }
  reopen();
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const cfg={mode:'suggest',anchor:'主播甲',accountId:'01',goal:'归因付费',timeZone:'UTC',projectIds:['1'],intervalSec:180,
    allowEnable:false,allowPause:false,backgroundConsent:true};
  function start(extra) {return engine.start({...cfg,...extra}).sessionId;}
  function sample(sid, key='sample') {
    const data=JSON.stringify({statDate:'2026-12-01',collectionStatus:'ok',deltaPaid:2,deltaSpendFen:5000,operatorSecret:'SECRET'});
    store.db.prepare("INSERT INTO samples(id,sid,at,rev,data,summary,analysis) VALUES(?,?,10,1,?,?,'off')").run(key,sid,data,data);
  }
  function end(sid) {
    engine.stop({sessionId:sid,closeProjects:false});
    engine.recordEnd(engine.need(sid),{outcome:'handed_off'});
  }
  return {get engine(){return engine;},get db(){return store.db;},ai,ledger,cfg,start,end,sample,reopen,
    advance:ms=>{now+=ms;},step:()=>engine.reviews.step(engine.shutdown.signal)};
}

test('收场推理默认关闭，单独同意后仅发一次，有据归档，历史参考排除开场之后才返回的下一场草案',async t=>{
  const f=fixture(t), original=f.start({});
  f.end(original);await f.step();
  assert.equal(f.engine.reviews.state(original),null);assert.equal(f.ai.calls.length,0);
  const sid=f.start({reviewConsent:true});
  f.sample(sid);
  await f.step();assert.equal(f.ai.calls.length,0);
  f.end(sid);await Promise.all([f.step(),f.step()]);
  f.engine.recordEnd(f.engine.need(sid),{outcome:'handed_off'});await f.step();
  assert.equal(f.ai.calls.length,1);
  assert.equal(f.ai.calls[0].model,'offline');
  assert.doesNotMatch(f.ai.calls[0].input,/SECRET/);
  const state=f.engine.state(sid).aiReview;
  assert.equal(state.status,'done');assert.equal(state.result.nextPlan.length,1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM delivery_plans').get().n,0);
  f.ledger.knowledge=()=>({references:[{sessionId:'live-'+sid,revision:1}],review:null});
  const at=f.db.prepare('SELECT completed_at AS at FROM ai_reviews WHERE sid=?').get(sid).at;
  const context={...f.cfg,createdAt:at+1};
  assert.equal(f.engine.reviews.knowledge(context).references[0].aiPlanDraft.nextPlan.length,1);
  assert.equal(f.engine.reviews.knowledge({...context,createdAt:at-1}).references[0].aiPlanDraft,undefined);
  assert.equal(f.engine.reviews.knowledge({...context,accountId:'02'}).references[0].aiPlanDraft,undefined);
});

test('人工只读、断连和在途撤回阻止归档，重启不重发已派出的请求',async t=>{
  const f=fixture(t);
  const sid=f.start({reviewConsent:true});
  f.engine.mode({sessionId:sid,mode:'observe'});
  assert.equal(f.engine.reviews.state(sid).status,'cancelled');
  f.engine.mode({sessionId:sid,mode:'suggest',backgroundConsent:true,reviewConsent:true});
  assert.equal(f.engine.reviews.state(sid).status,'armed');
  f.engine.pauseAnalysis();
  assert.equal(f.engine.reviews.state(sid).status,'cancelled');
  f.engine.mode({sessionId:sid,mode:'suggest',backgroundConsent:true,reviewConsent:true});
  f.sample(sid);f.end(sid);
  let dispatch,release;
  const reached=new Promise(r=>{dispatch=r;});
  f.ai.analyze=async({signal})=>{dispatch(signal);return new Promise(r=>{release=r;});};
  const inFlight=f.step(),signal=await reached;
  f.engine.reviews.cancel(sid);assert.ok(signal.aborted);release({});await inFlight;
  assert.equal(f.engine.reviews.state(sid).status,'cancelled');assert.equal(f.engine.reviews.state(sid).result,null);
  f.db.prepare("UPDATE ai_reviews SET status='running' WHERE sid=?").run(sid);
  f.reopen();await f.step();
  assert.equal(f.engine.reviews.state(sid).status,'interrupted');
});

test('排期自然结束保留单独收场授权，已取消的场次不会在结算时恢复',async t=>{
  const f=fixture(t),now=f.engine.clock();
  const plan=savePlan(f.db,{id:'00000000-0000-4000-8000-000000007004',startsAt:new Date(now-60000).toISOString(),
    endsAt:new Date(now+60000).toISOString(),anchor:f.cfg.anchor,douyinId:'live',accountIds:[f.cfg.accountId]});
  const sid=f.start({planId:plan.id,reviewConsent:true});
  f.advance(61000);
  assert.ok(f.engine.expireAnalysis(f.engine.need(sid)));
  assert.equal(f.engine.need(sid).mode,'observe');
  assert.equal(f.engine.reviews.state(sid).status,'armed');
  f.engine.reviews.cancel(sid);f.end(sid);await f.step();
  assert.equal(f.ai.calls.length,0);assert.equal(f.engine.reviews.state(sid).status,'cancelled');
});

test('无依据、引用虚构的编号或权限无效时，记录失败且后续 tick 不再发送',async t=>{
  const f=fixture(t);
  const none=f.start({reviewConsent:true});f.end(none);await f.step();
  assert.equal(f.engine.reviews.state(none).status,'failed');assert.equal(f.ai.calls.length,0);
  const sid=f.start({reviewConsent:true});f.sample(sid);f.end(sid);
  f.ai.analyze=async req=>{f.ai.calls.push(req);return {summary:'结论',findings:[{text:'成交',evidenceIds:['made-up']}],gaps:[],nextPlan:[]};};
  await f.step();await f.step();
  assert.equal(f.engine.reviews.state(sid).status,'failed');assert.equal(f.ai.calls.length,1);
  const denied=f.start({reviewConsent:true});f.sample(denied,'another');f.end(denied);
  f.ai.status=async()=>({connected:true,sharing:false});
  await f.step();await f.step();
  assert.equal(f.engine.reviews.state(denied).status,'failed');assert.equal(f.ai.calls.length,1);

});

test('收场复盘在授权时固定模型和强度，排队后更改设置及重启仍按原授权调用',async t=>{
  const f=fixture(t);
  f.engine.setModel('review-A','medium');
  const sid=f.start({reviewConsent:true});
  const original=f.engine.reviews.state(sid);
  assert.equal(original.model,'review-A');
  assert.equal(original.reasoningEffort,'medium');
  f.engine.setModel('review-B','high');
  f.engine.mode({sessionId:sid,mode:'suggest',reviewConsent:true,backgroundConsent:true});
  assert.equal(f.engine.reviews.state(sid).reasoningEffort,'high');
  f.sample(sid);f.end(sid);
  assert.equal(f.engine.reviews.state(sid).status,'pending');
  f.engine.setModel('later-model','low');
  f.reopen();
  assert.equal(f.engine.reasoningEffort(),'');
  await f.step();
  assert.equal(f.ai.calls.length,1);
  assert.equal(f.ai.calls[0].model,'review-B');
  assert.equal(f.ai.calls[0].reasoningEffort,'high');
  assert.equal(f.engine.state(sid).aiReview.reasoningEffort,'high');
});

test('API 复盘按每轮的版本使用日报和失败项，保留旧日报真实主题',async t=>{
  const f=fixture(t), sid=f.start({reviewConsent:true});
  f.db.prepare("UPDATE shows SET config=json_set(config,'$.sampleSource','api','$.reportEdition','both') WHERE id=?").run(sid);
  const totals={spendFen:1200,impressions:30,clicks:2,conversions:0};
  const editionReports={standard:{status:'partial',totals,apiReports:{ad:{total:1}},errors:{material:'读取失败'}},
    marketing:{status:'empty',totals:null,apiReports:{},errors:{}}};
  f.sample(sid);
  f.sample(sid,'old');
  const update=f.db.prepare('UPDATE samples SET summary=? WHERE id=?');
  update.run(JSON.stringify({reportEdition:'both',collectionStatus:'partial',editionReports}),'sample');
  update.run(JSON.stringify({reportEdition:'standard',collectionStatus:'ok',...totals}),'old');
  f.end(sid);await f.step();
  assert.equal(f.engine.reviews.state(sid).status,'done');
  const {evidence}=JSON.parse(f.ai.calls[0].input);
  assert.deepEqual(evidence.find(r=>r.id==='sample').editionReports,editionReports);
  assert.equal(evidence.find(r=>r.id==='old').legacyDailyDataTopic,'BASIC_DATA');
});

test('收场推理及再次分享不带旧账务、退单理由或跨户模型判断',async t=>{
  const f=fixture(t),sid=f.start({reviewConsent:true});
  f.ledger.knowledge=()=>({status:'ready',references:[],review:{sessionId:'live-'+sid,revision:1,rawOrders:[{id:'BANK-SECRET'}],
    lessons:[{topic:'order_coverage',finding:'退款流水 SECRET-VALUE'},{topic:'live_result',finding:'本户归因付费 2 次',evidence:[]}] }});
  f.sample(sid);const db=f.db;
  const plan=savePlan(db,{id:'00000000-0000-4000-8000-000000007005',startsAt:new Date(0).toISOString(),
    endsAt:new Date(f.engine.clock()+60000).toISOString(),anchor:f.cfg.anchor,douyinId:'offline',accountIds:[f.cfg.accountId]});
  db.prepare("INSERT INTO plan_frames(id,plan_id,generation,minute,digest,at,scope_hash,refs,gaps,summary) VALUES('joint',?,1,0,'d',1,'h','[]','[]','{}')").run(plan.id);
  db.prepare('INSERT INTO plan_frame_uses(round_id,sid,frame_id) VALUES(?,?,?)').run('sample',sid,'joint');
  db.prepare("UPDATE samples SET analysis='done',result=? WHERE id='sample'").run(JSON.stringify({summary:'OTHER-HOUSEHOLD',decisions:[]}));
  f.end(sid);await f.step();assert.equal(f.ai.calls.length,1);
  assert.doesNotMatch(f.ai.calls[0].input,/BANK-SECRET|SECRET-VALUE|rawOrders|退款|OTHER-HOUSEHOLD/);
  assert.doesNotMatch(JSON.stringify(f.engine.reviews.state(sid).result),/退款/);
});

test('旧模型自由文本与未证明输入范围的旧草案不能借数字或改写措辞回流',async t=>{
  const f=fixture(t),s=f.start({reviewConsent:true});f.sample(s);
  f.db.prepare("UPDATE samples SET analysis='done',result=? WHERE id='sample'")
    .run(JSON.stringify({summary:'金额异常 995072',decisions:[{projectId:'1',action:'wait',reason:'按旧结果计算 995072'}]}));
  f.end(s);await f.step();assert.doesNotMatch(f.ai.calls[0].input,/995072/);
  const ev=JSON.parse(f.db.prepare('SELECT evidence FROM ai_reviews WHERE sid=?').get(s).evidence);
  delete ev.businessFactsVersion;
  const r={summary:'上场建议',findings:[],gaps:[],nextPlan:[{action:'暂停旧目标',condition:'异常 995072',metric:'旧业绩'}]};
  f.db.prepare("UPDATE ai_reviews SET evidence=?,result=? WHERE sid=?").run(JSON.stringify(ev),JSON.stringify(r),s);
  f.ledger.knowledge=()=>({references:[{sessionId:'live-'+s,revision:1}],review:null});
  assert.doesNotMatch(JSON.stringify(f.engine.reviews.knowledge({...f.cfg,createdAt:f.engine.clock()+1})),/995072/);
});

test('收场模型若用受限经营口径给出判断，保持失败不发布下场建议',async t=>{
  const f=fixture(t),s=f.start({reviewConsent:true});f.sample(s);f.end(s);
  f.ai.analyze=async()=>({summary:'已退 8 单，安排暂停',findings:[],gaps:[],nextPlan:[{action:'暂停',metric:'扣退后净单量',condition:'低于目标'}]});
  await f.step();assert.equal(f.engine.reviews.state(s).status,'failed');assert.equal(f.engine.reviews.state(s).result,null);
});

test('来源不明的旧本场知识正文不进入评论，本户受控复盘标记只随已验证存档返回',async t=>{
  const f=fixture(t),s=f.start({reviewConsent:true});f.sample(s);
  f.ledger.knowledge=()=>({status:'ready',references:[],review:{sessionId:'live-'+s,revision:4,
    lessons:[{topic:'live_result',finding:'旧指标曾达到 992815'}]}});
  f.end(s);await f.step();
  assert.doesNotMatch(f.ai.calls[0].input,/992815/);
  assert.doesNotMatch(JSON.stringify(f.engine.reviews.knowledge(f.engine.need(s))),/992815/);
  assert.equal(f.engine.reviews.state(s).result.businessFactsVersion,1);
  f.db.prepare("UPDATE ai_reviews SET result=json_remove(result,'$.businessFactsVersion') WHERE sid=?").run(s);
  assert.equal(f.engine.reviews.state(s).result,null);
});

test('旧 API 报表只按真实归因与投放字段重建，未知嵌套私有指标和报错原文不会发给收场模型',async t=>{
  const f=fixture(t),s=f.start({reviewConsent:true});f.sample(s);
  f.db.prepare("UPDATE shows SET config=json_set(config,'$.sampleSource','api','$.reportEdition','both') WHERE id=?").run(s);
  const raw={accountId:'01',reportEdition:'both',statDate:'2026-12-01',collectionStatus:'partial',editionReports:{
    standard:{status:'partial',totals:{spendFen:210,clicks:3,unknownMetric:880431},
      apiReports:{ad:{total:1,privateScore:880431}},errors:{material:'旧营业指标 880431'},opaque:{custom:880431}},
    marketing:{status:'ok',totals:{accountId:'02',spendFen:774521},apiReports:{},errors:{}}}};
  f.db.prepare("UPDATE samples SET summary=? WHERE id='sample'").run(JSON.stringify(raw));f.end(s);await f.step();
  assert.doesNotMatch(f.ai.calls[0].input,/880431|774521|unknownMetric|privateScore/);
  assert.match(f.ai.calls[0].input,/"spendFen":210/);
});
