import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {saveUnitCounts} from '../src/dashboard/live-units.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

const minute=60_000;
const config={sampleSource:'api',reportEdition:'both',anchor:'测试直播间',goal:'核对转化',accountId:'90071992547409921',
  timeZone:'America/Los_Angeles',intervalSec:60,mode:'suggest',backgroundConsent:true,
  projectIds:[],allowEnable:false,allowPause:false};

function fixture(t) {
  const directory=mkdtempSync(join(tmpdir(),'dashboard-api-sampling-'));
  const upstream={at:Date.parse('2026-06-22T10:00:00+08:00'),spendFen:120,empty:false,failMaterial:false};
  const totals=()=>({spendFen:upstream.spendFen,impressions:20,clicks:3,conversions:2});
  const client={
    readReportRange:t.mock.fn(async(_id,from)=>({days:upstream.empty?[]:[{date:from,...totals()}],totals:totals()})),
    readReportDetails:t.mock.fn(async({level})=>{
      if (level==='material' && upstream.failMaterial) throw new Error('素材报表暂不可用');
      const rows=upstream.empty?[]:[{id:level==='ad'?'101':'201',name:level,...totals()}];
      return {dataTopic:level==='ad'?'STD_BASIC_DATA':'STD_MATERIAL_DATA',idField:level+'_id',idLabel:level+' ID',
        sortField:'stat_cost',page:1,pageSize:20,total:rows.length,rows};
    }),
  };
  const ai={analyze:t.mock.fn(async()=>({summary:'观察转化回传',decisions:[{edition:'standard',projectId:'101',action:'pause',reason:'供投手复核'}]}))};
  const unexpected=t.mock.fn(()=>{throw new Error('API 场次意外调用了浏览器或执行账本');});
  let owned,engine;
  function reopen() {
    owned?.close();
    owned=openDashboard(directory);
    engine=new Dashboard({db:owned.db,clock:()=>upstream.at,ai,reportClient:client,
      ledger:{configure:unexpected,record:unexpected,end:unexpected,knowledge:unexpected},
      platform:{capture:unexpected,setEnabled:unexpected,verifyStopped:unexpected}});
  }
  reopen();
  engine.setModel('test-model','high');
  t.after(()=>{
    try {assert.equal(unexpected.mock.callCount(),0);} finally {owned.close();rmSync(directory,{recursive:true,force:true});}
  });
  return {get engine(){return engine;},upstream,client,ai,reopen,
    capture:()=>engine.browserStep(engine.shutdown.signal),analyze:()=>engine.analyzeStep(engine.shutdown.signal)};
}

test('定时读取公司 API，重启保留来源、频率和分析授权，启停建议只存入本轮结果',async t=>{
  const f=fixture(t);
  const {sessionId:sid}=f.engine.start(config);
  await f.capture();
  f.reopen();
  const s=f.engine.need(sid);
  assert.equal(s.sampleSource,'api');
  assert.equal(s.reportEdition,'both');
  assert.throws(()=>f.engine.sampleNow(sid),/60 秒/u);
  await f.capture();
  assert.equal(f.client.readReportRange.mock.callCount(),2);
  await f.analyze();
  const first=f.engine.state(sid);
  assert.equal(first.rounds[0].source,'oceanengine-api');
  assert.equal(first.rounds[0].paid,null);
  assert.equal(first.decisions[0].decisions[0].action,'pause');
  assert.deepEqual(first.actions,[]);
  const {instructions,input,model,reasoningEffort}=f.ai.analyze.mock.calls[0].arguments[0];
  assert.equal(model,'test-model');assert.equal(reasoningEffort,'high');
  assert.match(instructions,/API/u);
  assert.equal(JSON.parse(input).current.editionReports.standard.apiReports.material.rows[0].id,'201');
  for (let i=0;i<2;i++) {
    f.upstream.at+=minute;
    await f.capture();await f.analyze();
  }
  assert.equal(f.ai.analyze.mock.callCount(),1);
  assert.deepEqual(f.engine.state(sid).rounds.map(r=>r.analysisStatus),['skipped','skipped','done']);
  f.upstream.at+=minute;f.upstream.spendFen++;
  await f.capture();await f.analyze();
  assert.equal(f.ai.analyze.mock.callCount(),2);
  assert.equal(f.engine.db.prepare('SELECT count(*) AS n FROM samples WHERE packet IS NOT NULL').get().n,0);
});

test('拒绝无授权分析、自动启停、单笔指令和高频取数，旧版排期可只读采样并按期结束',async t=>{
  const f=fixture(t),engine=f.engine;
  for (const patch of [{intervalSec:59},{sampleSource:'test'},{reportEdition:'other'},{allowEnable:true},
    {projectIds:['101']},{mode:'auto'},{backgroundConsent:false}]) assert.throws(()=>engine.start({...config,...patch}));
  const {id:planId}=savePlan(engine.db,{id:randomUUID(),anchor:config.anchor,douyinId:'tester',accountIds:[config.accountId],
    startsAt:new Date(f.upstream.at-minute).toISOString(),endsAt:new Date(f.upstream.at+minute).toISOString()});
  saveUnitCounts(engine.db,planId,{accountId:config.accountId,edition:'legacy',unitCount:1});
  const {sessionId:sid}=engine.start({...config,mode:'observe',reportEdition:'marketing',planId,stopAtPlanEnd:true});
  assert.throws(()=>engine.mode({sessionId:sid,mode:'auto',backgroundConsent:true}),/API/u);
  assert.throws(()=>engine.manual({sessionId:sid,projectId:'101',enabled:false,expected:true,key:'manual-test'}),/只读/u);
  assert.throws(()=>engine.stop({sessionId:sid,closeProjects:true}),/只读/u);
  await f.capture();await f.analyze();
  assert.equal(f.ai.analyze.mock.callCount(),0);
  assert.deepEqual(f.client.readReportDetails.mock.calls.map(call=>call.arguments[0].edition),['marketing','marketing']);
  f.upstream.at+=minute;
  await f.capture();await f.capture();
  assert.equal(engine.need(sid).status,'stopped');
  assert.equal(engine.state(sid).actions.length,0);
});

test('空报表和明细部分失败分别记录，跨北京时间日期后使用新自然日重新分析',async t=>{
  const f=fixture(t);
  f.upstream.at=Date.parse('2026-06-22T23:57:00+08:00');
  const {sessionId:sid}=f.engine.start(config);
  f.upstream.empty=true;
  await f.capture();await f.analyze();
  assert.equal(f.engine.state(sid).rounds[0].empty,true);
  f.upstream.at+=minute;f.upstream.empty=false;f.upstream.failMaterial=true;
  await f.capture();await f.analyze();
  const failed=f.engine.state(sid).rounds[0];
  assert.equal(failed.collectionStatus,'partial');assert.equal(failed.spendFen,null);
  assert.match(failed.editionReports.standard.errors.material,/素材/u);
  assert.equal(failed.editionReports.standard.totals.spendFen,120);
  assert.equal(f.ai.analyze.mock.callCount(),1);
  f.upstream.at+=minute;f.upstream.failMaterial=false;
  await f.capture();await f.analyze();
  f.upstream.at+=minute;
  await f.capture();await f.analyze();
  assert.equal(f.ai.analyze.mock.callCount(),3);
  const last=JSON.parse(f.ai.analyze.mock.calls.at(-1).arguments[0].input);
  assert.equal(last.previous,null);assert.equal(last.current.statDate,'2026-06-23');
});

test('取得账户日报前停止场次，丢弃在途读取，下一场可以启动',async t=>{
  const f=fixture(t);
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  f.client.readReportRange.mock.mockImplementation(async(...args)=>{
    started.resolve(args.at(-1).signal);
    await release.promise;
    return {days:[],totals:{}};
  });
  const {sessionId}=f.engine.start(config);
  const pending=f.capture(), signal=await started.promise;
  f.engine.stop({sessionId,closeProjects:false});
  assert.equal(signal.aborted,true);
  release.resolve();
  await pending;await f.capture();
  assert.equal(f.engine.state(sessionId).rounds.length,0);
  assert.equal(f.client.readReportDetails.mock.callCount(),0);
  assert.equal(f.engine.need(sessionId).status,'stopped');
  assert.ok(f.engine.start({...config,mode:'observe'}).sessionId);
});

test('后台 API 分析在模型响应前撤权，只读采样仍运行，迟到建议不会写入',async t=>{
  const f=fixture(t),started=Promise.withResolvers(),release=Promise.withResolvers();
  f.ai.analyze.mock.mockImplementationOnce(async({signal})=>{
    started.resolve(signal);await release.promise;
    return {summary:'迟到的模型结果',decisions:[]};
  });
  const {sessionId}=f.engine.start(config);
  await f.capture();
  const pending=f.analyze(), signal=await started.promise;
  f.engine.mode({sessionId,mode:'observe'});
  assert.equal(signal.aborted,true);
  release.resolve();await pending;
  const state=f.engine.state(sessionId);
  assert.equal(state.rounds[0].analysisStatus,'skipped');
  assert.deepEqual(state.decisions,[]);
  f.upstream.at+=minute;
  await f.capture();await f.analyze();
  assert.equal(f.engine.state(sessionId).rounds.length,2);
  assert.equal(f.ai.analyze.mock.callCount(),1);
});

test('运行中切换版本保持场次和历史，扩展 AI 分享范围时确认，重选幂等并按下一轮生效',async t=>{
  const f=fixture(t);
  const {sessionId}=f.engine.start({...config,reportEdition:'standard'});
  await f.capture();await f.analyze();
  const old=f.engine.need(sessionId),nextAt=old.nextAt;
  assert.throws(()=>f.engine.changeReportEdition({sessionId,reportEdition:'both'}),/同意/u);
  f.engine.changeReportEdition({sessionId,reportEdition:'both',backgroundConsent:true});
  f.engine.changeReportEdition({sessionId,reportEdition:'both'});
  assert.equal(f.engine.need(sessionId).revision,old.revision+1);
  assert.equal(f.engine.need(sessionId).nextAt,nextAt);
  f.reopen();assert.equal(f.engine.need(sessionId).reportEdition,'both');
  f.upstream.at+=minute;await f.capture();await f.analyze();
  assert.deepEqual(f.engine.state(sessionId).rounds.map(r=>r.reportEdition),['both','standard']);
  f.engine.changeReportEdition({sessionId,reportEdition:'marketing'});
  assert.equal(f.engine.need(sessionId).mode,'suggest');
  f.engine.mode({sessionId,mode:'observe'});
  f.engine.changeReportEdition({sessionId,reportEdition:'both'});
  assert.throws(()=>f.engine.changeReportEdition({sessionId,reportEdition:'bad'}),/版本/u);
  f.engine.stop({sessionId,closeProjects:false});await f.capture();
  assert.throws(()=>f.engine.changeReportEdition({sessionId,reportEdition:'marketing'}),/运行中/u);
});

test('切换版本取消旧读和在途模型，不会写回旧数据或旧版建议',async t=>{
  const f=fixture(t);
  const {sessionId}=f.engine.start(config);
  const read=Promise.withResolvers(),readReleased=Promise.withResolvers();
  f.client.readReportRange.mock.mockImplementationOnce(async(_id,_from,_to,{signal})=>{
    read.resolve(signal);await readReleased.promise;return {days:[],totals:{}};
  });
  const sampling=f.capture(),signal=await read.promise;
  f.engine.changeReportEdition({sessionId,reportEdition:'standard'});
  assert.equal(signal.aborted,true);readReleased.resolve();await sampling;
  assert.equal(f.engine.state(sessionId).rounds.length,0);
  f.upstream.at+=minute;await f.capture();
  const analyzing=Promise.withResolvers(),aiReleased=Promise.withResolvers();
  f.ai.analyze.mock.mockImplementationOnce(async({signal})=>{
    analyzing.resolve(signal);await aiReleased.promise;return {summary:'旧版建议',decisions:[]};
  });
  const pending=f.analyze(),aiSignal=await analyzing.promise;
  f.engine.changeReportEdition({sessionId,reportEdition:'marketing',backgroundConsent:true});
  assert.equal(aiSignal.aborted,true);aiReleased.resolve();await pending;
  const state=f.engine.state(sessionId);
  assert.equal(state.rounds[0].reportEdition,'standard');assert.equal(state.rounds[0].analysisStatus,'skipped');
  assert.deepEqual(state.decisions,[]);assert.deepEqual(state.actions,[]);
});

test('双版任一来源的致命授权失败不入账成功读数，模型不会接收这一轮',async t=>{
  const f=fixture(t);
  f.client.readReportRange.mock.mockImplementation(async(_id,from,_to,{edition})=>{
    if (edition==='marketing') throw Object.assign(new Error('需要重新核对服务授权'),{status:503,fatalAuth:true});
    return {days:[{date:from}],totals:{spendFen:123,impressions:10,clicks:1,conversions:0}};
  });
  const {sessionId}=f.engine.start(config);
  await f.capture();await f.analyze();
  const round=f.engine.state(sessionId).rounds[0];
  assert.equal(round.collectionStatus,'error');assert.equal(round.empty,true);assert.equal(round.spendFen,null);
  for (const group of Object.values(round.editionReports)) {
    assert.equal(group.status,'error');assert.equal(group.totals,null);assert.deepEqual(group.apiReports,{});
  }
  assert.equal(f.client.readReportDetails.mock.callCount(),0);assert.equal(f.ai.analyze.mock.callCount(),0);
});

test('新 API 场次省略版本时读取双版并按版分享证据',async t=>{
  const f=fixture(t);
  const {reportEdition,...legacy}=config;
  const {sessionId}=f.engine.start(legacy);
  assert.equal(f.engine.need(sessionId).reportEdition,'both');
  await f.capture();await f.analyze();
  assert.deepEqual(f.client.readReportRange.mock.calls.map(call=>call.arguments[3].edition),['standard','marketing']);
  assert.deepEqual(f.client.readReportDetails.mock.calls.map(call=>call.arguments[0].edition).sort(),
    ['marketing','marketing','standard','standard']);
  const evidence=JSON.parse(f.ai.analyze.mock.calls[0].arguments[0].input);
  assert.deepEqual(Object.keys(evidence.current.editionReports),['standard','marketing']);
});
