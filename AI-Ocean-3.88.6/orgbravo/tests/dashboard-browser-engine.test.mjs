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

const accountId='99999999999999991',objectId='8833',day='2026-11-24';
const config={accountId,sampleSource:'browser',anchor:'离线开播',goal:'核对两个版本消耗',timeZone:'Asia/Shanghai',
  intervalSec:60,mode:'suggest',backgroundConsent:true,allowEnable:false,allowPause:false,projectIds:[]};
const zhiqing={accountId,day,projects:[{id:objectId,name:'智擎项目',spend:2,impr:124,clicks:4,pay:1,
  budget:'不限',bid:'2.00',switchOn:true,materials:[],materialCount:0}]};
const counts={spend:3.50,shows:230,clicks:5,paid:2};
const legacy={accountId,date:day,edition:'旧版',totalCount:1,summary:counts,
  units:[{...counts,id:objectId,projectId:'9912',name:'标准版单元',projectBudget:'项目预算',unitBudget:'单元预算',
    projectBid:'项目出价',unitBid:'单元出价',material:{kind:'live',totalCount:null,rows:[]}}]};

function fixture(t) {
  const directory=mkdtempSync(join(tmpdir(),'dashboard-browser-editions-'));
  const owned=openDashboard(directory);
  const clock={now:Date.parse(day+'T12:00:00+08:00')};
  const capture=t.mock.fn(async({accountId:id,browserEdition})=>{
    assert.equal(id,accountId);
    assert.ok(['zhiqing','legacy'].includes(browserEdition));
    return browserEdition==='legacy'?legacy:zhiqing;
  });
  const forbidden=t.mock.fn(()=>{throw new Error('只读场次尝试执行投放操作');});
  const record=t.mock.fn(async(_s,packet)=>({accounts:[{status:packet.reports.length?'ok':'error'}],issues:packet.errors.map(row=>row.error)}));
  const ai=t.mock.fn(async()=>({summary:'继续观察',
    decisions:[{edition:'marketing',projectId:objectId,action:'hold',reason:'等下一轮单元读数'}]}));
  const engine=new Dashboard({db:owned.db,clock:()=>clock.now,ai:{analyze:ai},
    platform:{capture,verifyStopped:forbidden,setEnabled:forbidden},ledger:{record,configure:async()=>{},end:async()=>({outcome:'handed_off'})}});
  engine.setModel('offline');
  t.after(()=>{owned.close();rmSync(directory,{force:true,recursive:true});assert.equal(forbidden.mock.callCount(),0);});
  const tick=()=>engine.browserStep(engine.shutdown.signal);
  async function start(patch={}) {
    const {sessionId}=engine.start({...config,...patch});
    await tick(); // Apply this session to the local project ledger.
    return sessionId;
  }
  const last=sid=>{
    const [summary]=engine.state(sid).rounds;
    return engine.detail(sid,summary.id);
  };
  return {engine,capture,record,ai,start,tick,last,clock,analyze:()=>engine.analyzeStep(engine.shutdown.signal)};
}

test('旧计划可默认开启双版只读监控，单元与智擎项目同 ID 时账本、AI 和权限仍隔离',async t=>{
  const f=fixture(t);
  const {id:planId}=savePlan(f.engine.db,{id:randomUUID(),anchor:config.anchor,douyinId:'host',accountIds:[accountId],
    startsAt:new Date(f.clock.now-60_000).toISOString(),endsAt:new Date(f.clock.now+180_000).toISOString()});
  saveUnitCounts(f.engine.db,planId,{accountId,edition:'legacy',unitCount:1});
  assert.throws(()=>f.engine.start({...config,planId,projectIds:[objectId],allowPause:true}),/标准版/u);
  const sid=await f.start({planId});
  assert.equal(f.engine.need(sid).browserEdition,'both');
  await f.tick();
  assert.deepEqual(f.capture.mock.calls.map(c=>c.arguments[0].browserEdition),['zhiqing','legacy']);
  const full=f.last(sid), {standard,marketing}=full.browserEditions;
  assert.equal(full.source,'oceanengine-browser');
  assert.deepEqual([standard.projects[0].id,marketing.projects[0].id],[objectId,objectId]);
  assert.deepEqual([standard.spendFen,marketing.spendFen],[200,350]);
  assert.deepEqual([marketing.projects[0].budget,marketing.projects[0].projectBudget,
    marketing.projects[0].bid,marketing.projects[0].projectBid],['单元预算','项目预算','单元出价','项目出价']);
  assert.equal(full.metricsEdition,'standard');
  assert.equal(full.spendFen,standard.spendFen);
  assert.deepEqual(full.projects,[]);
  const summary=JSON.parse(f.engine.db.prepare('SELECT summary FROM samples WHERE sid=? AND id=?').get(sid,full.id).summary);
  for (const group of Object.values(summary.browserEditions)) assert.equal(Object.hasOwn(group,'projects'),false);
  const {reports}=f.record.mock.calls[0].arguments[1];
  assert.equal(reports.length,1);
  assert.equal(reports[0].projects[0].id,objectId);
  assert.equal(Object.hasOwn(reports[0],'units'),false);
  await f.analyze();
  assert.equal(f.engine.state(sid).decisions[0].decisions[0].edition,'marketing');
  const evidence=JSON.parse(f.ai.mock.calls[0].arguments[0].input).current;
  assert.equal(evidence.browserEditions.marketing.projects[0].entityType,'unit');
  assert.equal(Object.hasOwn(evidence,'spendFen'),false);
  assert.throws(()=>f.engine.manual({sessionId:sid,key:'drop-action',projectId:objectId,enabled:false,expected:true}),/管理清单|只读/u);
  assert.throws(()=>f.engine.mode({sessionId:sid,mode:'auto',backgroundConsent:true}),/自动执行|只读/u);
  assert.throws(()=>f.engine.stop({sessionId:sid,closeProjects:true}),/关停|只读/u);
  f.ai.mock.mockImplementationOnce(async()=>({summary:'请求关停',decisions:[{edition:'standard',projectId:objectId,action:'pause',reason:'停投'}]}));
  f.clock.now+=60_000;
  f.capture.mock.mockImplementationOnce(async()=>({...zhiqing,projects:[{...zhiqing.projects[0],spend:3}]}));
  await f.tick();await f.analyze();
  assert.equal(f.last(sid).analysisStatus,'failed');
  assert.deepEqual(f.engine.state(sid).actions,[]);
});

test('重复读取只更新时间时跳过模型，标准版单元指标更新后重新分析',async t=>{
  const f=fixture(t);
  let clicks=counts.clicks;
  f.capture.mock.mockImplementation(async({browserEdition})=>{
    if (browserEdition==='zhiqing') return zhiqing;
    const unit=legacy.units[0];
    return {...legacy,summary:{...counts,clicks},units:[{...unit,clicks,
      material:{...unit.material,readAt:new Date(f.clock.now).toISOString()}}]};
  });
  const sid=await f.start();
  await f.tick();await f.analyze();
  f.clock.now+=60_000;
  await f.tick();await f.analyze();
  assert.equal(f.last(sid).analysisStatus,'skipped');
  assert.equal(f.ai.mock.callCount(),1);
  f.clock.now+=60_000;
  clicks++;
  await f.tick();await f.analyze();
  assert.equal(f.last(sid).analysisStatus,'done');
  assert.equal(f.ai.mock.callCount(),2);
});

test('普通读取失败仅影响对应分组，两个方向都保留成功数据并可用于只读分析',async t=>{
  for (const failed of ['zhiqing','legacy']) await t.test(failed,async t=>{
    const f=fixture(t);
    f.capture.mock.mockImplementation(async({browserEdition})=>{
      if (browserEdition===failed) throw new Error(failed+'列表未返回');
      return browserEdition==='legacy'?legacy:zhiqing;
    });
    f.ai.mock.mockImplementation(async()=>({summary:'一版成功',decisions:[]}));
    const sid=await f.start();
    await f.tick();await f.analyze();
    const full=f.last(sid);
    const bad=failed==='legacy'?'marketing':'standard',good=failed==='legacy'?'standard':'marketing';
    assert.equal(full.collectionStatus,'partial');
    assert.equal(full.error,undefined);
    assert.equal(full.empty,false);
    assert.equal(full.browserEditions[bad].status,'error');
    assert.equal(full.browserEditions[bad].spendFen,null);
    assert.match(full.browserEditions[bad].error,/列表未返回/u);
    assert.equal(full.browserEditions[good].projects[0].id,objectId);
    assert.equal(full.analysisStatus,'done');
    const packet=f.record.mock.calls[0].arguments[1];
    assert.equal(packet.reports.length,failed==='zhiqing'?0:1);
  });
});

test('旧版空表保留为空，智擎读数仍有效；第二版读取出现 403 时整轮撤销',async t=>{
  const f=fixture(t);
  const sid=await f.start();
  f.capture.mock.mockImplementation(async({browserEdition})=>browserEdition==='zhiqing'?zhiqing:
    {...legacy,units:[],totalCount:0,summary:{spend:0,shows:0,paid:0,clicks:0}});
  await f.tick();
  const first=f.last(sid);
  assert.equal(first.empty,false);
  assert.equal(first.browserEditions.marketing.status,'empty');
  assert.equal(first.browserEditions.marketing.spendFen,null);
  assert.equal(first.browserEditions.standard.spendFen,200);
  f.capture.mock.mockImplementation(async({browserEdition})=>{
    if (browserEdition==='legacy') throw Object.assign(new Error('该户已移出本公司'),{status:403});
    return zhiqing;
  });
  f.clock.now+=60_000;
  await f.tick();await f.analyze();
  const revoked=f.last(sid);
  assert.equal(revoked.collectionStatus,'error');
  assert.equal(revoked.empty,true);
  assert.equal(revoked.spendFen,null);
  assert.ok(revoked.error);
  for (const group of Object.values(revoked.browserEditions)) {
    assert.equal(group.status,'error');assert.deepEqual(group.projects,[]);assert.equal(group.spendFen,null);
    assert.match(group.error,/本公司/u);
  }
  assert.deepEqual(f.record.mock.calls[1].arguments[1].reports,[]);
  assert.equal(f.ai.mock.callCount(),0);
  assert.equal(f.engine.state(sid).rounds.length,2);
});

test('第二版读取期间停止场次，即使读数迟到也不落入采样、账本或 AI',async t=>{
  const f=fixture(t),started=Promise.withResolvers(),release=Promise.withResolvers();
  f.capture.mock.mockImplementation(async({browserEdition,signal})=>{
    if (browserEdition==='zhiqing') return zhiqing;
    started.resolve(signal);
    await release.promise;
    return legacy;
  });
  const sid=await f.start();
  const outstanding=f.tick(), signal=await started.promise;
  f.engine.stop({sessionId:sid,closeProjects:false});
  release.resolve();
  await outstanding;
  for (let i=0;i<3 && f.engine.need(sid).status==='ending';i++) await f.tick();
  await f.analyze();
  assert.equal(signal.aborted,true);
  assert.equal(f.engine.need(sid).status,'stopped');
  assert.deepEqual(f.engine.state(sid).rounds,[]);
  assert.equal(f.record.mock.callCount(),0);assert.equal(f.ai.mock.callCount(),0);
});
