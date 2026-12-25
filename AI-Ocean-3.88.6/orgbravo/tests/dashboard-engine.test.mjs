// Browser, reporting service and model I/O are simulated in these tests.
// The dashboard DB, Python scene ledger, old receipt mutex and recovery code run unmodified.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Dashboard } from '../src/dashboard/engine.mjs';
import { randomUUID } from 'node:crypto';
import { analysisPrompt } from '../src/dashboard/observations.mjs';
import { savePlan } from '../src/dashboard/plans.mjs';
import { openDashboard } from '../src/dashboard/store.mjs';
import { ledger } from '../src/dashboard/ledger.mjs';
import { setEnabled } from '../src/dashboard/platform.mjs';
import { managedReportClient } from './helpers/managed-report-client.mjs';

const minute = 60_000;
const accountId = '500000000000000001';
const projectId = '10002';
const other = '00010003';

function fixture(t, sceneLedger=ledger) {
  const root = mkdtempSync(join(tmpdir(),'dashboard-engine-'));
  const vars = {CODEX_HOME:join(root,'home'),OCEANENGINE_KNOWLEDGE_DB:join(root,'knowledge.sqlite3')};
  for (const [name,value] of Object.entries(vars)) {
    const original = process.env[name];
    process.env[name] = value;
    t.after(() => {if (original === undefined) delete process.env[name]; else process.env[name] = original;});
  }
  const actual=Date.now(),lastMinute=Math.floor(actual/minute)*minute;
  const minutesSinceMidnight=(lastMinute/minute+8*60)%(24*60);
  // The Python action ledger checks the actual current civil day. Just after
  // Beijing midnight, keep the four samples in yesterday's Beijing report
  // and use a show timezone whose current civil day still matches that report.
  const previousDay=minutesSinceMidnight<3;
  const base=lastMinute-(previousDay?minutesSinceMidnight+5:4)*minute;
  const zone=previousDay?'Asia/Bangkok':'Asia/Shanghai';
  const offsetHours=previousDay?7:8;
  const clock = {now:base};
  const reportClient=managedReportClient({accountId,projectId,clock:()=>clock.now});
  const hardware = {enabled:true, changes:[], reads:[], proofs:[], captures:[], inputs:[], hasExtra:false, human:false};
  const phase=Math.min(1000,actual-lastMinute);
  const update = (n,extraSeconds=0) => {clock.now = base+n*minute+phase+extraSeconds*1000;};
  const state = {
    accountId,anchor:'离线直播间',timeZone:zone,goal:'观察新的付费次数',intervalSec:30,mode:'auto',backgroundConsent:true,
    allowEnable:true, allowPause:true,projectIds:[projectId],
  };
  const platform = {
    async capture(input) {
      assert.ok([undefined,'zhiqing','legacy'].includes(input.browserEdition),'一次平台调用只读一个版别');
      hardware.captures.push({handback:input.resumeControl,space:input.spaceId,
        ...(input.browserEdition && {edition:input.browserEdition})});
      const civil = new Date(clock.now + offsetHours*60*minute).toISOString();
      const day = civil.slice(0,10), updated = civil.slice(5,10)+' '+civil.slice(11,16)+'更新';
      if (input.browserEdition==='legacy') {
        if (hardware.legacyError) throw hardware.legacyError;
        const metrics={spend:5000,shows:10000,clicks:100,paid:99};
        const units=hardware.legacyUnit?[{id:projectId,projectId:'7777',name:'标准版同 ID 单元',enabled:!hardware.enabled,
          ...metrics,unitBudget:'8000元',unitBid:99,material:{kind:'empty',totalCount:0,rows:[]}}]:[];
        return {accountId,date:day,updated,edition:'旧版',totalCount:units.length,units,
          summary:units.length?metrics:{spend:0,shows:0,clicks:0,paid:0}};
      }
      if (hardware.human && !input.resumeControl) throw Object.assign(new Error('操作空间已由用户接管'),{code:'EGO_USER_CONTROL',spaceId:8});
      if (input.resumeControl) hardware.human = false;
      if (hardware.zhiqingError) throw hardware.zhiqingError;
      const projectReads=hardware.captures.filter(read=>read.edition!=='legacy').length;
      return {accountId, day, updated, pageUpdates:[{page:1,updated}],workspace:{spaceId:8},
        projects:[{id:projectId,name:'受管项目',switchOn:hardware.enabled,spend:hardware.spend??100+projectReads,impr:80,
          clicks:5,pay:0,materials:[],materialCount:0,budget:'300元',bid:30}]};
    },
    setEnabled(input) {
      hardware.inputs.push(input);
      const call = async (operation, options) => {
        if (hardware.human) throw Object.assign(new Error('请先交回浏览器'),{code:'EGO_USER_CONTROL',spaceId:8});
        assert.equal(options.projectId,projectId);
        if (operation === 'read') {
          hardware.reads.push(hardware.enabled);
          if (hardware.beforeRead) await hardware.beforeRead();
          return {observed:hardware.enabled,disabled:false};
        }
        assert.equal(operation,'click');
        assert.equal(hardware.enabled,options.expected);
        hardware.enabled = !hardware.enabled;
        hardware.changes.push(hardware.enabled);
        if (hardware.dropAck) throw new Error('提交后响应丢失');
        return {clicked:true};
      };
      const whenReady = input.closeGrant ? async ({projectId,expected},commit) => {
        if (hardware.enabled!==expected) return {clicked:false};
        let click;
        await commit((expiresAt,validForMs)=>{
          assert.equal(click,undefined);
          assert.ok(Number.isSafeInteger(validForMs) && validForMs>0);
          assert.ok(Number.isSafeInteger(expiresAt) && expiresAt<=input.expiresAt);
          if (input.permissionSignal.aborted || Date.now()>=expiresAt) return;
          click=call('click',{projectId,expected});
        },input.permissionSignal);
        return click ?? {clicked:false};
      } : undefined;
      const useAccount=async(_request,run)=>run(call,whenReady);
      return setEnabled(input,{useAccount});
    },
    async verifyStopped({accountId:aid,revision,projectIds,otherProjectIds}) {
      assert.equal(aid,accountId); assert.deepEqual(projectIds,[projectId]);
      const unlisted = hardware.hasExtra && !otherProjectIds.includes(other) ? [other] : [];
      hardware.proofs.push({known:otherProjectIds,unlisted});
      return {accountId,revision,complete:!unlisted.length,capturedAt:new Date().toISOString(),
        projects:[{id:projectId,switch:hardware.enabled?'on':'off'}],unlistedProjectIds:unlisted,evidence:'隔离测试页全量回读'};
    },
  };
  const ai = {action:'pause',prompts:[], async analyze({input,instructions,signal}) {
    assert.ok(instructions.includes('只返回一个 JSON 对象'));
    this.signal=signal;
    this.prompts.push(JSON.parse(input.split('\n').at(-1)));
    if (this.work) await this.work();
    return {summary:'本轮建议',decisions:[{projectId,action:this.action,reason:'本轮新增消耗与归因付费对比'}],proposals:this.proposals};
  }};
  let store, service;
  function reopen() {
    store?.close();
    store = openDashboard(join(root,'desk'),{company:'orgbravo'});
    service = new Dashboard({db:store.db,platform,reportClient,ledger:sceneLedger,ai,clock:() => clock.now});
    return service;
  }
  reopen();
  t.after(() => {store?.close();rmSync(root,{recursive:true,force:true});});
  service.setModel('offline-model');
  const browser = () => service.browserStep(service.shutdown.signal);
  const analyze = async () => {
    await service.fusionApiStep(service.shutdown.signal);
    return service.analyzeStep(service.shutdown.signal);
  };
  async function until(check, max = 8) {
    for (let i=0;i<max && !check();i++) await browser();
    assert.ok(check(),'浏览器后台应在有界轮次内达成预期状态');
  }
  async function twoPoints(mode = 'auto') {
    update(0);
    const {sessionId} = service.start({...state, mode});
    await browser(); // synchronize authorized projects and directions
    update(1); await browser(); await analyze();
    assert.equal(service.state().rounds[0].error,undefined);
    assert.equal(service.state().actions.length,0,'基线只能提供建议');
    update(2); await browser();
    assert.equal(service.state().rounds.length,2);
    return sessionId;
  }
  return {get service(){return service;},hardware,ai,reportClient,config:state,update,browser,analyze,until,twoPoints,reopen};
}

test('已有场次升级索引后保留历史，同一毫秒的最近判断与采样顺序一致',t=>{
  const f=fixture(t,{});
  const {sessionId}=f.service.start({...f.config,mode:'observe'});
  const db=f.service.db;
  db.exec('DROP INDEX samples_with_result; DROP INDEX shows_created');
  const insert=db.prepare(`INSERT INTO samples(id,sid,at,rev,data,summary,analysis,result)
    VALUES(?,?,1,1,'{}','{}','done',?)`);
  for (const id of ['first','second']) insert.run(id,sessionId,JSON.stringify({summary:id,decisions:[]}));
  f.reopen();
  const state=f.service.state(sessionId);
  assert.deepEqual(state.decisions.map(r=>r.roundId),['second','first']);
  assert.deepEqual(state.rounds.map(r=>r.id),['second','first']);
  assert.equal(state.sessions[0].id,sessionId);
});

function operationEvents(service,id) {
  return service.db.prepare('SELECT at,phase,status,note,observed FROM operation_events WHERE operation_id=? ORDER BY sequence').all(id);
}

test('开播、采集基线、第二轮AI建议并自动暂停/刷新；收场先逐项目回读、归属核对后结算', async t => {
  const f = fixture(t);
  const sid = await f.twoPoints();
  await f.analyze();
  const state = () => f.service.state(sid);
  assert.equal(state().actions[0]?.status,'queued',JSON.stringify(state()));
  await f.browser();
  assert.equal(state().actions[0].status,'verified',JSON.stringify(state().actions));
  assert.equal(state().actions[0].observed,false);
  assert.deepEqual(f.hardware.changes,[false]);
  const audit=operationEvents(f.service,state().actions[0].id);
  assert.deepEqual(audit.map(e=>e.phase),['queued','precheck','dispatched','browser','readback','result']);
  assert.equal(audit[0].note,state().decisions[0].decisions[0].reason);
  assert.equal(audit[1].observed,1);
  assert.equal(audit[3].status,'clicked');
  assert.equal(audit[4].observed,0);
  assert.equal(audit[5].status,'verified');
  assert.equal(f.ai.prompts.length,2);
  assert.equal(f.ai.prompts[1].current.paid,0);
  assert.equal(f.ai.prompts[1].current.projects[0].budgetRaw,'300元');
  assert.equal(f.ai.prompts[1].current.projects[0].bidRaw,30);
  assert.equal(f.ai.prompts[1].current.recentReady,true);
  assert.equal(f.ai.prompts[1].current.recentSpendFen,100);
  assert.equal(f.ai.prompts[1].previous.recentSpendFen,null);
  assert.equal(f.ai.prompts[1].previous.projects[0].id,projectId);
  // During the show an operator outside the dashboard enabled it again.
  f.hardware.enabled = true;
  f.hardware.hasExtra = true;
  f.service.stop({sessionId:sid,closeProjects:true});
  await f.until(() => !!state().session.blocked);
  assert.equal(state().session.status,'closing');
  assert.deepEqual(state().session.unlistedProjectIds,[other]);
  assert.deepEqual(f.hardware.changes,[false,false]);
  assert.throws(() => f.service.confirmOther({sessionId:sid,otherProjectIds:[projectId]}),/核对/u);
  f.service.confirmOther({sessionId:sid,otherProjectIds:[other]});
  await f.until(() => state().session.status === 'closed');
  assert.deepEqual(f.hardware.proofs.map(x => x.known),[[],[other]]);
});

test('独立场次有开启方向但无平台归因付费成本目标时只记建议，未授权暂停也不派发', async t => {
  const f = fixture(t);
  f.config.allowPause = false;
  f.hardware.enabled = false;
  f.ai.action = 'enable';
  const sid = await f.twoPoints();
  await f.analyze(); await f.browser();
  const state = () => f.service.state(sid);
  const enable=state().decisions[0].decisions[0];
  assert.equal(enable.action,'enable');
  assert.equal(enable.permission.code,'costGoalMissing');
  assert.equal(enable.permission.allowed,false);
  assert.deepEqual(state().actions,[]);
  assert.deepEqual(f.hardware.changes,[]);
  f.hardware.enabled=true; // Operator opened the project outside the dashboard.
  f.update(3); await f.browser(); f.ai.action = 'pause'; await f.analyze();
  assert.equal(state().decisions[0].decisions[0].action,'pause');
  assert.deepEqual(state().actions,[]);
  assert.deepEqual(f.hardware.changes,[]);
});

test('模型按来源和版别接收同 ID 项目与单元，仅已授权的智擎项目取得开关收据',async t=>{
  const f=fixture(t);
  f.hardware.legacyUnit=true;
  const sid=await f.twoPoints();
  assert.equal(f.service.need(sid).browserEdition,'both');
  assert.deepEqual(f.hardware.captures.map(read=>read.edition),['legacy','zhiqing','legacy','zhiqing']);
  const [full]=f.service.latestPair(sid);
  assert.equal(full.source,undefined);
  assert.equal(full.metricsEdition,'standard');
  assert.equal(full.projects[0].id,projectId);
  assert.equal(full.projects[0].enabled,true);
  assert.equal(full.projects[0].paid,0);
  assert.equal(Object.hasOwn(full.browserEditions.standard,'projects'),false);
  const [unit]=full.browserEditions.marketing.projects;
  assert.deepEqual([unit.id,unit.enabled,unit.paid,unit.budget],[projectId,false,99,'8000元']);
  await f.analyze();
  const input=f.ai.prompts.at(-1);
  for (const round of [input.current,input.previous]) {
    assert.deepEqual(round.projects.map(p=>[p.id,p.enabled,p.paid,p.budgetRaw]),[[projectId,true,0,'300元']]);
  }
  const {standard,marketing}=input.fusion.api.editionReports;
  assert.deepEqual([standard.apiReports.ad.idField,standard.apiReports.ad.rows[0].id,standard.totals.conversions],
    ['cdp_project_id',projectId,13]);
  assert.deepEqual([marketing.apiReports.ad.idField,marketing.apiReports.ad.rows[0].id,marketing.totals.conversions],
    ['cdp_promotion_id',projectId,27]);
  const browser=input.fusion.browser.browserEditions;
  assert.deepEqual([browser.standard.paid,browser.marketing.paid],[0,99]);
  assert.equal(browser.marketing.projects[0].id,projectId);
  assert.equal(f.service.state(sid).actions[0]?.status,'queued');
  const remaining=Math.min(Math.min(full.at,full.platformAt)+6*minute,input.fusion.api.sampledAt+minute)-f.service.clock();
  assert.ok(remaining>0 && remaining<=minute);
  const beforeSubmission=Date.now();
  await f.browser();
  assert.deepEqual(f.hardware.changes,[false]);
  assert.equal(f.hardware.inputs[0].expected,true);
  const {expiresAt}=f.hardware.inputs[0];
  assert.ok(expiresAt>=beforeSubmission+remaining && expiresAt<=Date.now()+remaining,
    '交给浏览器的截止时间应使用两份证据剩余时效中的较短者');
  assert.equal(f.service.state(sid).actions[0].status,'verified');
});

test('受控场次拒绝模型把同 ID 的标准版单元判断作为智擎项目启停',async t=>{
  const f=fixture(t);
  f.hardware.legacyUnit=true;
  const sid=await f.twoPoints();
  f.ai.analyze=async()=>({summary:'建议暂停标准版单元',
    decisions:[{edition:'marketing',projectId,action:'pause',reason:'针对标准版单元'}]});
  await f.analyze();await f.browser();
  assert.equal(f.service.state(sid).rounds[0].analysisStatus,'failed');
  assert.deepEqual(f.service.state(sid).actions,[]);
  assert.deepEqual(f.hardware.changes,[]);
});

test('受管场次标准版读取失败保留智擎账本和增量，本分钟缺完整浏览器数据时没有操作',async t=>{
  const f=fixture(t);
  f.hardware.legacyError=new Error('旧版列表暂时不可用');
  const sid=await f.twoPoints();
  await f.analyze();
  const [latest]=f.service.latestPair(sid);
  assert.equal(latest.browserCollectionStatus,'partial');
  assert.equal(latest.collectionStatus,'ok');
  assert.equal(latest.browserEditions.marketing.status,'error');
  assert.equal(latest.browserEditions.standard.status,'ok');
  assert.equal(latest.recentSpendFen,100);
  assert.equal(f.ai.prompts.length,0);
  assert.deepEqual(f.service.state(sid).actions,[]);
  await f.browser();
  assert.deepEqual(f.hardware.changes,[]);
  f.hardware.legacyError=null;
  f.update(3);await f.browser();await f.analyze();
  assert.equal(f.ai.prompts.length,1);
});

test('智擎读取失败或被人工接管时，已有的同 ID 标准版单元读数不能继续分析或授权操作',async t=>{
  for (const human of [false,true]) await t.test(human?'人工接管':'读取失败',async t=>{
    const f=fixture(t);
    f.hardware.legacyUnit=true;
    const sid=await f.twoPoints();
    const before=f.ai.prompts.length;
    if (human) f.hardware.human=true;
    else f.hardware.zhiqingError=new Error('智擎列表暂时不可用');
    f.update(3);await f.browser();await f.analyze();await f.browser();
    const [failed]=f.service.latestPair(sid);
    assert.ok(failed.error);
    assert.equal(failed.browserCollectionStatus,'partial');
    assert.equal(failed.browserEditions.marketing.projects[0].id,projectId);
    assert.equal(failed.browserEditions.standard.status,'error');
    assert.deepEqual(failed.projects,[]);
    if (human) {
      assert.ok(f.service.need(sid).blocked);
      assert.throws(()=>f.service.manual({sessionId:sid,key:'no-manual-while-blocked',projectId,expected:true,enabled:false}),/场次暂停/u);
    }
    assert.deepEqual(f.service.state(sid).actions,[]);
    assert.deepEqual(f.hardware.changes,[]);
    assert.equal(f.ai.prompts.length,before);
  });
});

test('重启恢复已保存的单版浏览器场次，续采保留历史版别范围和项目原值',async t=>{
  const f=fixture(t);
  const {sessionId:sid}=f.service.start({...f.config,mode:'observe'});
  f.service.db.prepare("UPDATE shows SET config=json_remove(config,'$.browserEdition') WHERE id=?").run(sid);
  f.reopen();
  assert.equal(f.service.need(sid).browserEdition,undefined);
  await f.browser();
  f.update(1);await f.browser();
  assert.equal(f.hardware.captures.length,1);
  assert.equal(f.hardware.captures[0].edition,undefined);
  const [old]=f.service.latestPair(sid);
  assert.equal(old.browserEditions,undefined);
  assert.equal(old.projects[0].paid,0);
  assert.equal(old.projects[0].budget,'300元');
});

test('后台模型返回之前撤回授权，保留带轮次的建议；交回监控不改投放状态', async t => {
  const f = fixture(t);
  const sid = await f.twoPoints();
  const pending = Promise.withResolvers(), entered = Promise.withResolvers();
  f.ai.work = () => { entered.resolve(); return pending.promise; };
  const analysis = f.analyze();
  await entered.promise;
  f.service.pauseAnalysis();
  assert.equal(f.ai.signal.aborted,true);
  pending.resolve(); await analysis;
  assert.equal(f.service.state(sid).decisions.length,2);
  assert.equal(f.service.state(sid).actions.length,0);
  assert.equal(f.hardware.changes.length,0);
  f.service.stop({sessionId:sid,closeProjects:false});
  await f.until(() => f.service.need(sid).status === 'stopped');
  assert.equal(f.hardware.enabled,true);
  assert.equal(f.hardware.proofs.length,0);
});

test('单笔请求幂等，提交回执丢失、服务重启后用原键回读；不同请求不能越过未决动作', async t => {
  const f = fixture(t);
  const {sessionId} = f.service.start({...f.config,mode:'observe'});
  await f.browser();
  const manual = {sessionId,projectId,enabled:false,expected:true,key:'manual-0001'};
  const first = f.service.manual(manual);
  assert.equal(f.service.manual(manual).id,first.id);
  assert.throws(() => f.service.manual({...manual,enabled:true}),/绑定/u);
  f.hardware.dropAck = true;
  await f.browser();
  assert.equal(f.service.state().actions[0].status,'uncertain');
  assert.throws(() => f.service.manual({...manual,key:'new-0001'}),/待核实/u);
  // Persist the exact interrupted window after platform dispatch but before the dashboard's local outcome write.
  f.service.db.prepare("UPDATE operations SET status='running',recovery=0 WHERE id=?").run(first.id);
  f.reopen();
  assert.equal(f.service.state().actions[0].status,'uncertain');
  await f.browser();
  assert.equal(f.service.state().actions[0].status,'verified');
  assert.deepEqual(f.hardware.changes,[false]);
  assert.equal(f.hardware.inputs.at(-1).reconcileOnly,true);
  assert.equal(f.service.manual(manual).status,'verified');
  assert.deepEqual(operationEvents(f.service,first.id).map(e=>[e.phase,e.status,e.observed]),[
    ['queued','queued',null],['precheck','observed',1],['dispatched','dispatched',null],['result','uncertain',null],
    ['recheck','running',null],['readback','observed',0],['recheck','verified',0],
  ]);
});

test('人工指令发现实页已为目标值，只记录原值核对和收据',async t=>{
  const f=fixture(t),{sessionId}=f.service.start({...f.config,mode:'observe'});
  await f.browser();
  f.hardware.enabled=false;
  const {id}=f.service.manual({sessionId,projectId,enabled:false,expected:true,key:'manual-nochange'});
  await f.browser();
  assert.deepEqual(operationEvents(f.service,id).map(e=>[e.phase,e.status,e.observed]),[
    ['queued','queued',null],['precheck','observed',0],['result','unchanged',0],
  ]);
  assert.deepEqual(f.hardware.changes,[]);
});

test('正在复核时重启保留中断结果，原键只读核验不会产生第二次派发',async t=>{
  const f=fixture(t),{sessionId}=f.service.start({...f.config,mode:'observe'});
  await f.browser();
  const {id}=f.service.manual({sessionId,projectId,enabled:false,expected:true,key:'manual-recheck'});
  f.hardware.dropAck=true;
  await f.browser();
  assert.equal(f.service.state().actions[0].status,'uncertain');
  const db=f.service.db;
  db.prepare("UPDATE operations SET status='running',recovery=0 WHERE id=?").run(id);
  db.prepare("INSERT INTO operation_events(operation_id,at,phase,status) VALUES(?,?,'recheck','running')")
    .run(id,f.service.clock());
  f.reopen();
  await f.browser();
  const events=operationEvents(f.service,id);
  assert.equal(events.filter(e=>e.phase==='dispatched').length,1);
  assert.deepEqual(events.filter(e=>e.phase==='recheck').map(e=>e.status),['running','uncertain','running','verified']);
  const interrupted=events.find(e=>e.phase==='recheck' && e.status==='uncertain');
  assert.equal(interrupted.at,null);
  assert.equal(interrupted.observed,null);
  assert.match(interrupted.note,/重启/u);
  assert.deepEqual(f.hardware.changes,[false]);
});

test('人工控制阻止采集；只有运营明确交回后才恢复，收场的交回同样可用', async t => {
  const f = fixture(t);
  const {sessionId} = f.service.start({...f.config,mode:'observe'});
  await f.browser();
  f.hardware.human = true;
  await f.browser(); await f.browser();
  const smartReads=()=>f.hardware.captures.filter(read=>read.edition==='zhiqing');
  assert.equal(smartReads().length,1);
  assert.ok(f.service.need(sessionId).blocked);
  f.service.resume({sessionId,spaceId:8});
  await f.until(() => smartReads().length===2);
  assert.deepEqual(smartReads().at(-1),{edition:'zhiqing',handback:true,space:8});
  f.service.stop({sessionId,closeProjects:true});
  f.hardware.human = true;
  await f.until(() => !!f.service.need(sessionId).blocked);
  const before = f.hardware.captures.length;
  f.service.resume({sessionId,spaceId:8});
  await f.until(() => f.service.need(sessionId).status==='closed',12);
  assert.equal(f.hardware.captures.length,before+1);
  assert.deepEqual(f.hardware.captures.at(-1),{edition:'zhiqing',handback:true,space:8});
  assert.deepEqual(f.hardware.changes,[false]);
});

test('已经排队的 AI 动作在浏览器读数等待期间撤权，实际派发前再次核验', async t => {
  const f = fixture(t);
  const sessionId = await f.twoPoints();
  await f.analyze();
  assert.equal(f.service.state().actions[0].status,'queued');
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  f.hardware.beforeRead = () => { started.resolve(); return release.promise; };
  const processing = f.browser();
  await started.promise;
  f.service.mode({sessionId,mode:'suggest',backgroundConsent:true});
  release.resolve();
  await processing;
  assert.equal(f.service.state().actions[0].status,'skipped');
  assert.deepEqual(f.hardware.changes,[]);
});

test('下一分钟模型拒绝授权时，正在核对原值的上一分钟自动键立即撤回',async t=>{
  const f=fixture(t);
  f.hardware.spend=100;
  const sid=await f.twoPoints();
  const entered=Promise.withResolvers(),releaseModel=Promise.withResolvers();
  f.ai.work=()=>{entered.resolve();return releaseModel.promise;};
  const analyzing=f.analyze();
  try {
    await Promise.race([entered.promise,analyzing.then(()=>assert.fail('上一分钟模型未收到双源数据'))]);
    // This full physical read finishes while the model is working. The same
    // platform clock and unchanged business values keep the original key valid.
    f.update(2,20);
    await f.browser();
  } finally {
    f.ai.work=undefined;
    releaseModel.resolve();
    await analyzing;
  }
  const [op]=f.service.state(sid).actions;
  assert.equal(op?.status,'queued');
  const reading=Promise.withResolvers(),releaseRead=Promise.withResolvers();
  f.hardware.beforeRead=()=>{reading.resolve();return releaseRead.promise;};
  const switchRequest=f.browser();
  try {
    await Promise.race([reading.promise,switchRequest.then(()=>assert.fail('自动键未能进入执行前原值核对'))]);
    const request=f.hardware.inputs.at(-1);
    assert.equal(request.key,op.id);
    assert.equal(request.checkAllowed(),true);
    f.update(3);
    f.ai.work=async()=>{throw Object.assign(new Error('模型拒绝本次授权'),{status:401});};
    await f.analyze();
    assert.equal(f.service.need(sid).mode,'observe');
    assert.equal(f.ai.prompts.length,3);
    assert.equal(request.permissionSignal.aborted,true);
    assert.equal(request.checkAllowed(),false);
  } finally {
    f.hardware.beforeRead=undefined;
    releaseRead.resolve();
    await switchRequest;
  }
  assert.deepEqual(f.service.state(sid).actions.map(a=>[a.id,a.status]),[[op.id,'skipped']]);
  assert.deepEqual(f.hardware.changes,[]);
});

test('结算已提交、本地终态未写回时，重启采纳账本结果；重复下播和交接不重复关闭', async t => {
  const f = fixture(t);
  const {sessionId} = f.service.start({...f.config,mode:'observe'});
  await f.browser();
  const close = {sessionId,closeProjects:true};
  f.service.stop(close);
  const original = f.service.ledger;
  const startCommit = Promise.withResolvers(), returnFromCommit = Promise.withResolvers();
  f.service.ledger = {...original, async end(s,verified,signal) {
    const result = await original.end(s,verified,signal);
    assert.equal(result.outcome,'verified_stopped');
    startCommit.resolve();
    await returnFromCommit.promise;
    throw new Error('模拟结算提交后进程中断');
  }};
  await f.until(() => f.hardware.changes.length === 1);
  f.service.stop(close);
  const terminal = f.browser();
  await startCommit.promise;
  f.service.stop({sessionId,closeProjects:false});
  returnFromCommit.resolve();
  await assert.rejects(terminal,/进程中断/u);
  f.reopen();
  await f.until(() => f.service.need(sessionId).status === 'closed');
  assert.deepEqual(f.hardware.changes,[false]);
  assert.equal(f.hardware.proofs.length,1);
  assert.equal(f.service.state().actions.length,1);
  f.service.stop(close);
  await f.browser();
  assert.equal(f.hardware.inputs.length,1);
});

test('纯关停写回前中断，已结算场次在重启时直接恢复，毋须重新取得平台控制权', async t => {
  const f = fixture(t);
  const {sessionId} = f.service.start({...f.config,mode:'observe'});
  await f.browser();
  f.service.stop({sessionId,closeProjects:true});
  const original = f.service.ledger;
  f.service.ledger = {...original,async end(s,m,signal) {
    await original.end(s,m,signal); throw new Error('中断');
  }};
  await f.until(() => f.hardware.changes.length===1);
  await assert.rejects(f.browser(),/中断/u);
  f.reopen();
  f.service.platform.verifyStopped = () => assert.fail('已结算场次应恢复既有证据');
  await f.until(() => f.service.need(sessionId).status==='closed');
  assert.equal(f.hardware.inputs.length,1);
});

test('收场读取期间用户交接：从旧核验返回的错误不能阻塞更新后的交接', async t => {
  const f = fixture(t);
  const {sessionId} = f.service.start({...f.config,mode:'observe'});
  await f.browser();
  f.service.stop({sessionId,closeProjects:true});
  await f.until(() => f.hardware.changes.length===1);
  const startRead = Promise.withResolvers(), wait = Promise.withResolvers();
  f.service.platform.verifyStopped = async () => {startRead.resolve();await wait.promise;throw new Error('旧浏览器读取已结束');};
  f.service.tick();
  const job = f.service.tasks.get('browser');
  await startRead.promise;
  f.service.stop({sessionId,closeProjects:false});
  wait.resolve(); await job;
  assert.equal(f.service.need(sessionId).blocked,null);
  await f.until(() => f.service.need(sessionId).status==='stopped');
});

test('订阅限流或授权失效后场次继续采集并停止模型请求，显式恢复模式后重新分析', async t => {
  for (const upstream of [{status:429},{status:401},{status:403},{status:400,oauth:'invalid_grant'}]) {
    await t.test(JSON.stringify(upstream),async t => {
      const f = fixture(t);
      const sid = await f.twoPoints();
      f.ai.work = async () => { throw Object.assign(new Error('上游拒绝'),upstream); };
      await f.analyze();
      const halted = f.service.state(sid);
      assert.equal(halted.session.mode,'observe');
      assert.equal(halted.session.blocked,null);
      assert.match(halted.rounds[0].analysisText,/恢复|模式/u);
      const count = f.ai.prompts.length;
      await f.browser();
      f.update(3); await f.browser(); await f.analyze();
      assert.equal(f.service.state(sid).rounds.length,3);
      assert.equal(f.ai.prompts.length,count);
      f.ai.work = null;
      f.service.mode({sessionId:sid,mode:'suggest',backgroundConsent:true});
      await f.browser(); f.update(4); await f.browser(); await f.analyze();
      assert.equal(f.ai.prompts.length,count+1);
    });
  }
});

test('采集快于模型时，旧决策不能执行，积压只向模型发送最新轮次', async t => {
  const f=fixture(t);
  const sid=await f.twoPoints();
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  f.ai.work=()=>{started.resolve();return release.promise;};
  const analyzing=f.analyze();
  await started.promise;
  f.update(3);await f.browser();
  f.update(4);await f.browser();
  release.resolve();await analyzing;
  assert.equal(f.service.state(sid).actions.length,0);
  await f.analyze();await f.analyze();
  const view=f.service.state(sid);
  assert.deepEqual(view.rounds.map(r=>r.analysisStatus),['done','skipped','done','done']);
  assert.equal(f.ai.prompts.length,3);
  assert.equal(f.ai.prompts.at(-1).current.at,view.rounds[0].at);
  assert.equal(f.ai.prompts.at(-1).previous.at,view.rounds[1].at);
});

test('采集期间人工接管后即使立即交回，旧模型结果仍不能派发', async t => {
  const f=fixture(t);
  const sid=await f.twoPoints();
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  f.ai.work=()=>{started.resolve();return release.promise;};
  const analyzing=f.analyze();
  await started.promise;
  const rev=f.service.need(sid).revision;
  f.service.block(f.service.need(sid),Object.assign(new Error('人工接管'),{spaceId:8}));
  assert.ok(f.ai.signal.aborted);
  f.service.resume({sessionId:sid,spaceId:8});
  release.resolve(); await analyzing;
  assert.ok(f.service.need(sid).revision>rev);
  assert.equal(f.service.state(sid).actions.length,0);
});

test('排期到点撤回后台 AI 及排队动作，继续只读且不自动关停广告', async t => {
  const f=fixture(t);
  f.update(0);
  const start=f.service.clock(), end=start+3*minute;
  const {id}=savePlan(f.service.db,{id:randomUUID(),anchor:f.config.anchor,douyinId:'tester',autoCollect:false,
    accountIds:[accountId],startsAt:new Date(start).toISOString(),endsAt:new Date(end).toISOString()});
  f.config.planId=id;
  const sid=await f.twoPoints();
  await f.analyze();
  assert.equal(f.service.state(sid).actions[0].status,'queued');
  f.update(3);
  assert.equal(f.service.clock(),end);
  const op=f.service.db.prepare('SELECT * FROM operations LIMIT 1').get();
  assert.equal(f.service.canExecute(op),false);
  await f.until(()=>f.service.state(sid).actions[0].status==='skipped');
  assert.equal(f.service.need(sid).mode,'observe');
  assert.throws(()=>f.service.mode({sessionId:sid,mode:'auto',backgroundConsent:true}),/排期/u);
  await f.browser(); await f.analyze();
  assert.equal(f.service.state(sid).rounds.length,3);
  assert.equal(f.ai.prompts.length,2);
  assert.deepEqual(f.hardware.changes,[]);
});

test('相同运行模式下单独授权或撤回跨场摘要；超长和多行经营目标在开场前拒绝', async t => {
  const refs=[{sessionId:'prior',revision:1,lessons:[]}];
  const f=fixture(t,{...ledger,knowledge:()=>({references:refs})});
  assert.throws(()=>f.service.start({...f.config,timeZone:'+08:00'}),/命名时区/u);
  for (const goal of ['超'.repeat(181),'多\n行']) assert.throws(()=>f.service.start({...f.config,goal}),/单行/u);
  const sid=await f.twoPoints('suggest');
  assert.equal('openingReferences' in f.ai.prompts[0],false);
  const rev=f.service.need(sid).revision;
  f.service.mode({sessionId:sid,mode:'suggest',backgroundConsent:true,shareHistory:true});
  assert.equal(f.service.need(sid).revision,rev+1);
  f.update(3); await f.browser();await f.browser();await f.analyze();
  assert.deepEqual(f.ai.prompts.at(-1).openingReferences,refs);
  f.service.mode({sessionId:sid,mode:'suggest',backgroundConsent:true,shareHistory:false});
  f.update(4); await f.browser();await f.browser();await f.analyze();
  assert.equal('openingReferences' in f.ai.prompts.at(-1),false);
  assert.deepEqual(f.service.state(sid).knowledge.references,refs);
});

test('预算、出价和建投为建议草案，永不进入项目开关执行队列，拒收越界和不完整草案', async t => {
  const f=fixture(t);
  f.ai.action='hold';
  const sid=await f.twoPoints();
  f.ai.proposals=['budget','bid','create'].map(kind=>({kind,projectId:kind==='create'?null:projectId,
    target:kind==='create'?'使用待确认模板建投':'建议 300 元',reason:'需要复查',reviewWhen:'平台下一次更新'}));
  await f.analyze();
  assert.deepEqual(f.service.state(sid).decisions[0].proposals,f.ai.proposals);
  assert.equal(f.service.state(sid).actions.length,0);
  f.ai.proposals=[{...f.ai.proposals[0],projectId:'999'}];
  f.update(3);await f.browser();await f.analyze();
  assert.equal(f.service.state(sid).rounds[0].analysisStatus,'failed');
  f.ai.proposals=[{...f.ai.proposals[0],projectId,reviewWhen:''}];
  f.update(4);await f.browser();await f.analyze();
  assert.equal(f.service.state(sid).rounds[0].analysisStatus,'failed');
  assert.equal(f.service.state(sid).actions.length,0);
});

test('一分钟四次浏览器读数均上屏，原值变化也只在下一分钟进入新的双源建议', async t => {
  const f=fixture(t);
  f.hardware.spend=100;
  const sid=await f.twoPoints('suggest');
  await f.analyze();
  for (const second of [10,20,30]) {
    f.update(2,second);
    if (second===30) f.hardware.enabled=false;
    await f.browser();await f.analyze();
  }
  assert.equal(f.ai.prompts.length,2);
  const rounds=f.service.state(sid).rounds;
  assert.equal(rounds.length,5);
  assert.equal(rounds[0].projects[0].enabled,false);
  assert.deepEqual(rounds.slice(0,4).map(row=>row.at-rounds[3].at),[30_000,20_000,10_000,0]);
  assert.equal(f.service.state(sid).decisions.length,2);
  const reports=f.reportClient.calls.filter(call=>call.at>=rounds[3].at && call.level==='daily');
  assert.deepEqual(reports.map(call=>call.edition).sort(),['marketing','standard']);
  assert.deepEqual(f.hardware.changes,[]);
  assert.deepEqual(f.service.state(sid).actions,[]);
  f.update(3);await f.browser();await f.analyze();
  assert.equal(f.ai.prompts.length,3);
  assert.equal(f.ai.prompts.at(-1).current.projects[0].enabled,false);
});

function analysisFixture(t) {
  t.mock.method(Date,'now',()=>Date.UTC(2026,11,1,12,4));
  const f=fixture(t,{
    async configure() {},
    async record(_s,packet) {
      assert.equal(packet.reports.length,1);
      assert.deepEqual(packet.errors,[]);
      return {accounts:[{status:'ok'}]};
    },
  });
  const capture=f.service.platform.capture;
  t.mock.method(f.service.platform,'capture',async request=>{
    const raw=await capture(request);
    return f.hardware.emptyProjects && request.browserEdition==='zhiqing' ? {...raw,projects:[]} : raw;
  });
  const write=t.mock.method(f.service.platform,'setEnabled',()=>assert.fail('分析用例尝试执行项目开关'));
  t.after(()=>assert.equal(write.mock.callCount(),0));
  return f;
}

test('带管理清单的建议场次连续两次空表仅登记采样，新入选项目的零付费仍进入分析',async t=>{
  const f=analysisFixture(t);
  f.hardware.emptyProjects=true;
  f.ai.action='hold';
  const {sessionId}=f.service.start({...f.config,mode:'suggest'});
  await f.browser();
  for (const when of [1,2]) {
    f.update(when);
    await f.browser();
    await f.analyze();
  }
  const {rounds}=f.service.state(sessionId);
  assert.equal(rounds.length,2);
  assert.ok(rounds[0].platformAt>rounds[1].platformAt);
  for (const round of rounds) {
    assert.equal(round.error,undefined);
    assert.deepEqual([round.browserEditions.standard.projectCount,round.browserEditions.marketing.projectCount],[0,0]);
    assert.deepEqual([round.spendFen,round.paid],[null,null]);
    assert.ok(['skipped','off'].includes(round.analysisStatus));
  }
  assert.equal(f.ai.prompts.length,0);
  f.hardware.emptyProjects=false;
  f.hardware.spend=0.1;
  f.update(3);
  await f.browser();await f.analyze();
  assert.equal(f.ai.prompts.length,1);
  const [project]=f.ai.prompts[0].current.projects;
  assert.deepEqual([project.id,project.spendFen,project.paid],[projectId,10,0]);
  assert.deepEqual(f.service.state(sessionId).actions,[]);
});

test('新读取的受管智擎项目仍使用其平台时间判断六分钟有效期',async t=>{
  const f=analysisFixture(t);
  f.hardware.spend=1;
  f.ai.action='hold';
  const {sessionId}=f.service.start({...f.config,mode:'suggest'});
  await f.browser();
  f.update(1);await f.browser();
  const [original]=f.service.state(sessionId).rounds;
  assert.ok(Number.isSafeInteger(original.platformAt));
  const capture=f.service.platform.capture;
  f.service.platform.capture=async request=>{
    const raw=await capture(request);
    return request.browserEdition==='zhiqing'
      ? {...raw,updated:original.platformTime,pageUpdates:[{page:1,updated:original.platformTime}]}
      : raw;
  };
  f.update(8);await f.browser();await f.analyze();
  const [stale]=f.service.state(sessionId).rounds;
  assert.equal(stale.at,f.service.clock());
  assert.equal(stale.platformAt,original.platformAt);
  assert.ok(stale.at-stale.platformAt>6*minute);
  assert.ok(['skipped','off'].includes(stale.analysisStatus));
  assert.equal(f.ai.prompts.length,0);
  f.service.platform.capture=capture;
  f.update(9);await f.browser();await f.analyze();
  assert.equal(f.ai.prompts.length,1);
  assert.equal(f.ai.prompts[0].current.platformAt,f.service.state(sessionId).rounds[0].platformAt);
  assert.deepEqual(f.service.state(sessionId).actions,[]);
});

test('只授权双版建议时仅标准版有对象仍能分析并保留版别',async t=>{
  const f=analysisFixture(t);
  f.hardware.emptyProjects=true;
  f.hardware.legacyUnit=true;
  const ai=t.mock.method(f.ai,'analyze',async()=>({summary:'本轮观察标准版单元',
    decisions:[{edition:'marketing',projectId,action:'hold',reason:'等下一轮同口径读数'}]}));
  const {sessionId}=f.service.start({...f.config,mode:'suggest',projectIds:[],allowEnable:false,allowPause:false});
  await f.browser();await f.browser();await f.analyze();
  assert.equal(ai.mock.callCount(),1);
  const {browserEditions}=JSON.parse(ai.mock.calls[0].arguments[0].input).current;
  assert.deepEqual([browserEditions.standard.projects.length,browserEditions.marketing.projects[0].id],[0,projectId]);
  const state=f.service.state(sessionId);
  assert.equal(state.decisions[0].decisions[0].edition,'marketing');
  assert.deepEqual(state.actions,[]);
});

test('API 有账户日报与零消耗广告行时记录建议，相同的下一轮只记录采样',async t=>{
  const f=analysisFixture(t);
  const totals={spendFen:0,impressions:0,clicks:0,conversions:0};
  f.service.reportClient={
    readReportRange:async(_id,date)=>({days:[{date,...totals}],totals}),
    readReportDetails:async({level})=>({
      dataTopic:level==='ad'?'STD_BASIC_DATA':'STD_MATERIAL_DATA',idField:level==='ad'?'cdp_project_id':'material_id',
      idLabel:level==='ad'?'项目 ID':'素材 ID',sortField:'stat_cost',page:1,pageSize:20,
      total:level==='ad'?1:0,rows:level==='ad'?[{id:projectId,...totals}]:[],
    }),
  };
  const ai=t.mock.method(f.ai,'analyze',async()=>({summary:'日报与项目均为零',
    decisions:[{edition:'standard',projectId,action:'wait',reason:'等待新增消耗'}]}));
  const {sessionId}=f.service.start({...f.config,sampleSource:'api',reportEdition:'standard',intervalSec:60,
    mode:'suggest',projectIds:[],allowEnable:false,allowPause:false});
  await f.browser();await f.analyze();
  f.update(1);
  await f.browser();await f.analyze();
  assert.equal(ai.mock.callCount(),1);
  const {standard}=JSON.parse(ai.mock.calls[0].arguments[0].input).current.editionReports;
  assert.deepEqual(standard.totals,totals);
  assert.deepEqual(standard.apiReports.ad.rows[0],{id:projectId,...totals});
  const state=f.service.state(sessionId);
  assert.deepEqual(state.rounds.map(r=>r.analysisStatus),['skipped','done']);
  assert.deepEqual(state.actions,[]);
});

test('无管理清单的双版建议在重启后只恢复六分钟内仍获授权的轮次',async t=>{
  for (const [name,minutesAfterStart,revoked,expectedCalls] of [
    ['新鲜',6,false,1],['过时',8,false,0],['已撤权',2,true,0],
  ]) {
    await t.test(name,async t=>{
      const f=analysisFixture(t);
      f.ai.analyze=async({input})=>{
        f.ai.prompts.push(JSON.parse(input));
        return {summary:'保留本次只读观察',decisions:[]};
      };
      const {sessionId}=f.service.start({...f.config,mode:'suggest',projectIds:[],allowEnable:false,allowPause:false});
      await f.browser();
      f.update(1);await f.browser();
      const [interrupted]=f.service.state(sessionId).rounds;
      // Reproduce the persisted boundary between claiming a round and storing its response.
      const claimed=f.service.db.prepare("UPDATE samples SET analysis='running' WHERE id=? AND analysis='pending'").run(interrupted.id);
      assert.equal(claimed.changes,1);
      if (revoked) f.service.pauseAnalysis();
      f.update(minutesAfterStart);
      f.reopen();
      await f.analyze();await f.analyze();
      const restored=f.service.detail(sessionId,interrupted.id);
      assert.equal(f.ai.prompts.length,expectedCalls);
      assert.equal(restored.analysisStatus,expectedCalls?'done':'skipped');
      if (!expectedCalls) assert.ok(restored.analysisText?.trim());
      f.reopen();await f.analyze();
      assert.equal(f.ai.prompts.length,expectedCalls,'已结算的分析不能重复恢复');
      if (revoked) {
        f.service.mode({sessionId,mode:'suggest',backgroundConsent:true});
        await f.browser();
      }
      f.update(10);
      await f.browser();await f.analyze();
      assert.equal(f.ai.prompts.length,expectedCalls+1);
      assert.equal(f.ai.prompts.at(-1).current.at,f.service.clock());
      assert.deepEqual(f.service.state(sessionId).actions,[]);
    });
  }
});

test('切换场次分析模型后旧模型的队列失效，下一轮使用已选新模型', async t => {
  const f=fixture(t);
  const sid=await f.twoPoints();
  await f.analyze();
  const prior=f.service.need(sid).revision;
  f.service.setModel('offline-model');
  assert.equal(f.service.need(sid).revision,prior);
  f.service.setModel('offline-new-model');
  await f.until(()=>f.service.state(sid).actions[0].status==='skipped');
  assert.deepEqual(f.hardware.changes,[]);
  f.update(3);await f.browser();await f.analyze();
  assert.equal(f.service.state(sid).rounds[0].model,'offline-new-model');
});

test('大户分析按本场清单缩小明细范围，同时保持原始整户指标及覆盖说明', () => {
  const projects=Array.from({length:350},(_,i)=>({id:String(i),enabled:true,spendFen:i,
    materialCount:12,materials:Array.from({length:12},(_,n)=>({id:String(n),paid:0,clicks:10,impressions:20}))}));
  const frame={projects,projectCount:350,spendFen:61075};
  const cfg={goal:'控制消耗',projectIds:['1','2']};
  const input=JSON.parse(analysisPrompt(cfg,frame,frame,[]));
  assert.deepEqual(input.current.projects.map(p=>p.id),['1','2']);
  assert.deepEqual(input.previous.projects.map(p=>p.id),['1','2']);
  assert.equal(input.current.projectCount,350);
  assert.equal(input.current.spendFen,frame.spendFen);
  assert.match(input.detailScope,/整户/u);
  assert.equal(frame.projects.length,350);
  assert.throws(()=>analysisPrompt({...cfg,projectIds:[]},frame,frame,[]),/上限/u);
});

test('旧版已保存但账本未能建立的场次可以明确交还人工，避免卡住下一场', async t => {
  const f=fixture(t);
  const {sessionId:sid}=f.service.start({...f.config,mode:'observe'});
  f.service.db.prepare("UPDATE shows SET config=json_set(config,'$.goal',?) WHERE id=?").run('旧'.repeat(181),sid);
  await assert.rejects(f.browser(),/经营目标/u);
  f.service.stop({sessionId:sid,closeProjects:false});
  await f.until(()=>f.service.need(sid).status==='stopped');
  assert.deepEqual(f.hardware.changes,[]);
  assert.equal(f.service.state(sid).actions.length,0);
  assert.ok(f.service.start({...f.config,mode:'observe'}).sessionId);
});

test('每轮固定模型和推理强度，设置重启后保留；单独更改强度使旧队列失效', async t=>{
  const f=fixture(t),requests=[];
  const analyze=f.ai.analyze.bind(f.ai);
  f.ai.analyze=async options=>{requests.push(options);return analyze(options);};
  f.service.setModel('offline-model','high');
  const sid=await f.twoPoints('suggest');
  const old=f.service.state(sid).rounds[0];
  assert.equal(old.reasoningEffort,'high');
  assert.equal(requests[0].reasoningEffort,'high');
  const revision=f.service.need(sid).revision;
  f.service.setModel('offline-model','high');
  assert.equal(f.service.need(sid).revision,revision);
  f.reopen();
  assert.equal(f.service.reasoningEffort(),'high');
  await f.analyze();
  assert.equal(requests.at(-1).reasoningEffort,'high');
  assert.equal(requests.at(-1).model,old.model);
  assert.equal(f.service.state(sid).decisions[0].reasoningEffort,'high');

  f.update(3);
  await f.browser();
  const waiting=f.service.state(sid).rounds[0];
  f.service.setModel('offline-model','low');
  assert.equal(f.service.need(sid).revision,revision+1);
  await f.analyze();
  assert.equal(requests.length,2);
  assert.equal(f.service.detail(sid,waiting.id).analysisStatus,'skipped');
  assert.equal(f.service.detail(sid,waiting.id).reasoningEffort,'high');
  assert.throws(()=>f.service.setModel('other-model',{}),/强度/u);
  assert.equal(f.service.model(),'offline-model');
  assert.equal(f.service.reasoningEffort(),'low');
  await f.browser(); // synchronize the changed revision
  f.update(4); await f.browser(); await f.analyze();
  assert.equal(requests[2].reasoningEffort,'low');
  assert.equal(f.service.state(sid).rounds[0].reasoningEffort,'low');
  f.service.setModel('offline-model');
  assert.equal(f.service.reasoningEffort(),'');
});

test('旧看板迁移保留模型、轮次、已授权复盘与问答；历史请求沿用提供方默认强度', async t=>{
  const f=fixture(t);
  const sid=await f.twoPoints('suggest');
  f.service.reviews.authorize(sid,'old-review-model');
  f.service.db.prepare("INSERT INTO conversation(sid,id,at,model,question,answer,status) VALUES(?,'q',1,'old-chat-model','本场情况','已采样','done')").run(sid);
  const tables=['settings','samples','ai_reviews','conversation'];
  // Reproduce the previous release's complete schema with real stored rows.
  for (const table of tables) f.service.db.exec(`ALTER TABLE ${table} DROP COLUMN reasoning_effort`);
  f.reopen();
  assert.equal(f.service.model(),'offline-model');
  for (const table of tables) {
    const column=f.service.db.prepare("SELECT dflt_value,[notnull] AS required FROM pragma_table_info(?) WHERE name='reasoning_effort'").get(table);
    assert.equal(column.required,1);
    assert.equal(column.dflt_value,"''");
    assert.equal(f.service.db.prepare(`SELECT count(*) AS count FROM ${table} WHERE reasoning_effort<>''`).get().count,0);
  }
  const state=f.service.state(sid);
  assert.equal(state.rounds.length,2);
  assert.equal(state.aiReview.status,'armed');
  assert.equal(state.aiReview.model,'old-review-model');
  assert.equal(f.service.db.prepare("SELECT answer FROM conversation WHERE id='q'").get().answer,'已采样');
  let request;
  const analyze=f.ai.analyze.bind(f.ai);
  f.ai.analyze=async input=>{request=input;return analyze(input);};
  await f.analyze();
  assert.equal(request.model,'offline-model');
  assert.equal(Object.hasOwn(request,'reasoningEffort'),false);
  assert.equal(Object.hasOwn(f.service.state(sid).rounds[0],'reasoningEffort'),false);
  f.service.setModel('offline-model','medium');
  f.service.db.exec('ALTER TABLE conversation DROP COLUMN reasoning_effort');
  f.reopen();
  f.reopen();
  assert.equal(f.service.reasoningEffort(),'medium');
  assert.equal(f.service.db.prepare("SELECT count(*) AS n FROM conversation WHERE answer='已采样' AND reasoning_effort=''").get().n,1);
});

test('限时采样必须关联排期且没有项目权限，到点交回人工并保持广告原状', async t => {
  const f=fixture(t);
  f.update(0);
  const start=f.service.clock(), end=start+3*minute;
  const {id:planId}=savePlan(f.service.db,{id:randomUUID(),anchor:f.config.anchor,douyinId:'tester',
    accountIds:[accountId],startsAt:new Date(start).toISOString(),endsAt:new Date(end).toISOString()});
  Object.assign(f.config,{planId,stopAtPlanEnd:true,mode:'observe',allowEnable:false,allowPause:false,projectIds:[]});
  for (const invalid of [{planId:undefined},{projectIds:[projectId]},{allowPause:true},{allowEnable:true},
    {mode:'suggest'},{stopAtPlanEnd:'true'}]) {
    assert.throws(()=>f.service.start({...f.config,...invalid}),/限时采样/u);
  }
  const sid=await f.twoPoints('observe');
  assert.throws(()=>f.service.manual({sessionId:sid,projectId,key:'timed-reader',expected:true,enabled:false}),/管理清单/u);
  assert.throws(()=>f.service.stop({sessionId:sid,closeProjects:true}),/可关停/u);
  f.reopen();
  assert.equal(f.service.need(sid).stopAtPlanEnd,true);
  assert.equal(f.service.need(sid).status,'running');
  f.update(3);
  assert.equal(f.service.clock(),end);
  await f.browser();
  assert.equal(f.service.need(sid).status,'ending');
  await f.until(()=>f.service.need(sid).status==='stopped');
  f.update(4);
  await f.browser(); await f.analyze();
  const result=f.service.state(sid);
  assert.equal(result.rounds.length,2);
  assert.deepEqual(f.hardware.captures.map(read=>read.edition),['zhiqing','legacy','zhiqing','legacy']);
  assert.ok(result.rounds.every(round=>round.browserEditions.standard.status==='ok' && round.browserEditions.marketing.status==='empty'));
  assert.equal(f.hardware.enabled,true);
  assert.deepEqual(result.actions,[]);
  assert.deepEqual(f.hardware.inputs,[]);
  assert.deepEqual(f.hardware.proofs,[]);
  assert.deepEqual(f.ai.prompts,[]);
});

test('旧知识含退款或净成交时最终模型包保留获准的归因读数，排除敏感自由文本及账务字段',async t=>{
  const f=fixture(t);
  f.config.shareHistory=true;
  f.service.reviews.knowledge=()=>({references:[{evidence:['归因付费已实测','退款记录 92837，净成交 01991'],
    unitCostFen:200,refundFen:92837,netPaymentFen:1991}]});
  const sid=await f.twoPoints('suggest');await f.analyze();
  const payload=JSON.stringify(f.ai.prompts.at(-1));
  assert.ok(payload.includes('归因付费已实测'));
  assert.equal(/退款|净成交|refundFen|netPaymentFen|92837|01991/u.test(payload),false);
  const d=f.service.state(sid).decisions[0];
  assert.equal(d.completedAt,f.service.clock());
  assert.equal(d.businessFactsVersion,1);
  assert.equal(d.usedOpeningHistory,true);
});

test('整场关闭 AI 可撤回已预约复盘，独立关停继续；丢失点击回执后交接并重启仍只按冻结版本核实原键',async t=>{
  const before=process.env.AI_OCEAN_PLAN_SHUTDOWN;
  process.env.AI_OCEAN_PLAN_SHUTDOWN='1';
  t.after(()=>{if(before===undefined) delete process.env.AI_OCEAN_PLAN_SHUTDOWN;else process.env.AI_OCEAN_PLAN_SHUTDOWN=before;});
  const f=fixture(t);
  const service=f.service,db=service.db,ai=service.planAI;
  // Close proof timestamps come from the page clock and are also checked by Python.
  // Drive the company worker in that same time domain for this end-to-end check.
  service.clock=Date.now;
  const now=service.clock();
  const plan=savePlan(db,{id:randomUUID(),anchor:f.config.anchor,douyinId:'整场离线',accountIds:[accountId],capturePolicy:'enabledAds',
    startsAt:new Date(now-60000).toISOString(),endsAt:new Date(now+600000).toISOString()},now-60000);
  service.accountCaptureAllowed=()=>true;service.planCandidateReader=()=>[{id:projectId,enabled:true}];
  service.checkAccounts=async ids=>{assert.deepEqual(ids,[accountId]);};
  ai.apply(plan.id,{mode:'auto',expectedRevision:ai.detail(plan).revision,goal:f.config.goal,backgroundConsent:true,reviewConsent:true,
    grants:[{accountId,projectIds:[projectId],allowEnable:false,allowPause:true}]},new Map([[accountId,[{id:projectId}]]]));
  await f.browser();
  const preview=await service.shutdownPlans.preview(plan.id),key=randomUUID(),sid=preview.members[0].sid;
  assert.deepEqual(preview.members[0].ledgerProjectIds,[projectId]);
  const close=await service.shutdownPlans.submit(plan.id,{requestKey:key,expectedRevision:preview.revision,digest:preview.digest,
    keepReview:true,expiresAt:Date.now()+120000,members:[{accountId,intent:'close',projectIds:[projectId]}]});
  const original=service.need(sid),gen=ai.contexts([plan]).get(plan.id).generation;
  assert.equal(original.shutdownId,close.id);
  assert.throws(()=>service.stop({sessionId:sid,closeProjects:false}),{status:409});
  assert.equal(service.reviews.state(sid).status,'armed');
  ai.apply(plan.id,{mode:'observe',expectedRevision:ai.detail(plan).revision});
  assert.equal(service.reviews.state(sid).status,'cancelled');
  assert.equal(service.need(sid).aiOff,true);
  assert.equal(service.need(sid).revision,original.revision);
  assert.equal(ai.contexts([plan]).get(plan.id).generation,gen);
  f.hardware.dropAck=true;
  const action=()=>f.service.state(sid).actions.find(a=>a.source==='close');
  await f.until(()=>action()?.status==='uncertain',12);
  assert.deepEqual(f.hardware.changes,[false]);
  const op=action();assert.ok(op.id);
  await service.shutdownPlans.handoff(plan.id,key,{accountId});
  await f.until(()=>service.need(sid).status==='stopped',10);
  assert.ok(service.need(sid).revision>original.revision);
  f.reopen().clock=Date.now;
  f.hardware.dropAck=false;
  await f.service.shutdownPlans.recheck(plan.id,key,{accountId,operationKey:op.id});
  await f.until(()=>action()?.status==='verified',10);
  const request=f.hardware.inputs.at(-1);
  assert.equal(request.key,op.id);
  assert.equal(request.reconcileOnly,true);
  assert.equal(request.revision,original.revision);
  assert.equal(request.closeGrant.closeId,close.id);
  assert.equal(request.closeGrant.inventoryRevision,preview.members[0].inventoryRevision);
  assert.equal(request.knownDispatched,true);
  assert.equal(request.knownClicked,null);
  assert.deepEqual(f.hardware.changes,[false]);
  const recorded=await ledger.inspectManaged(ledger.closeRequest(request,true));
  assert.equal(recorded.status,'verified');
  assert.ok(recorded.dispatchedAt);
});
