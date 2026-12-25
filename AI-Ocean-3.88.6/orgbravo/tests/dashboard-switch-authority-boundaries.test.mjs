import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {managedReportClient} from './helpers/managed-report-client.mjs';

const accountId='510001', projectId='201';
const settings={accountId,projectIds:[projectId],anchor:'离线测试',goal:'核对授权撤回',timeZone:'UTC',
  intervalSec:60,allowEnable:false,allowPause:true,mode:'auto',backgroundConsent:true};

async function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'desk-switch-authority-'));
  const directory=join(root,'desk');
  const paths={CODEX_HOME:join(root,'home'),OCEANENGINE_KNOWLEDGE_DB:join(root,'knowledge.sqlite3'),AI_OCEAN_DASHBOARD_DIR:directory};
  for (const [key,value] of Object.entries(paths)) {
    const old=process.env[key];
    process.env[key]=value;
    t.after(()=>{if (old===undefined) delete process.env[key]; else process.env[key]=old;});
  }
  let store, engine, now=Date.parse('2026-12-04T04:00:00Z');
  const reportClient=managedReportClient({accountId,projectId,clock:()=>now});
  const page={enabled:true,submitted:[],reread:[]};
  const platform={
    async capture({browserEdition}) {
      const iso=new Date(now).toISOString(),day=iso.slice(0,10),updated=iso.slice(5,10)+' '+iso.slice(11,16)+'更新';
      if (browserEdition==='legacy') return {accountId,edition:'旧版',date:day,updated,totalCount:0,units:[],
        summary:{spend:0,shows:0,clicks:0,paid:0}};
      return {accountId,day,updated,pageUpdates:[{page:1,updated}],projects:[{id:projectId,name:'测试项目',
        switchOn:page.enabled,spend:200+Number(iso.slice(14,16)),impr:120,clicks:5,pay:0,materials:[],materialCount:0}]};
    },
    async setEnabled(request) {
      if (request.reconcileOnly) {
        request.signal.throwIfAborted();
        page.reread.push(request.key);
        if (page.readError) throw page.readError;
        return {status:'verified',observed:page.enabled};
      }
      await page.beforeSubmit?.(request);
      if (page.prepareFailure) return page.prepareFailure;
      if (request.permissionSignal?.aborted || !request.checkAllowed()) return {status:'skipped'};
      if (request.expected!=null) assert.equal(page.enabled,request.expected);
      const validForMs=page.deliveryMs??100;
      const delivered=request.onBrowserCommit(page.wallDeadline??Date.now()+validForMs,validForMs);
      page.submitted.push(request.key);
      if (!page.noClick) page.enabled=request.enabled;
      await page.afterSubmit?.(request);
      if (page.loseAck) throw new Error('模拟点击回执丢失');
      delivered();
      await page.beforeReadback?.(request);
      return {status:page.noClick?'skipped':'verified',observed:page.enabled};
    },
  };
  const ledger={configure:async()=>{},record:async()=>({accounts:[{status:'ok'}],recentDecisionReady:true}),
    closing:async()=>({revision:1}),end:async()=>({outcome:'handed_off'})};
  const ai={analyze:async()=>({summary:'核对消耗后暂停',decisions:[{projectId,action:'pause',reason:'新增消耗、未产生付费'}]})};
  function reopen() {
    store?.close();
    store=openDashboard(directory,{company:'orgbravo'});
    engine=new Dashboard({db:store.db,clock:()=>now,platform,reportClient,ai,ledger});
  }
  reopen();
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  engine.setModel('offline');
  const {sessionId}=engine.start(settings);
  const step=()=>engine.browserStep(engine.shutdown.signal);
  const action=id=>store.db.prepare('SELECT * FROM operations WHERE id=?').get(id);
  const mode=(value,patch={})=>engine.mode({sessionId,mode:value,backgroundConsent:true,...patch});
  const stop=closeProjects=>engine.stop({sessionId,closeProjects});
  const manual=(key='operator-0001',enabled=false)=>engine.manual({sessionId,projectId,expected:!enabled,enabled,key}).id;
  function handback() {
    engine.block(engine.need(sessionId),Object.assign(new Error('用户接管测试页'),{spaceId:3}));
    engine.resume({sessionId,spaceId:3});
  }
  async function capturePair() {
    await step();
    now+=60_000;
    await step();
    return engine.latestPair(sessionId)[0];
  }
  async function queueAuto() {
    await capturePair();
    await engine.fusionApiStep(engine.shutdown.signal);
    await engine.analyzeStep(engine.shutdown.signal);
    const rows=store.db.prepare("SELECT id FROM operations WHERE source='auto' AND status='queued'").all();
    assert.equal(rows.length,1,'两轮模拟读数应生成一笔已授权的自动动作');
    return rows[0].id;
  }
  async function queueClose() {
    stop(true);
    await step();
    await step();
    const row=store.db.prepare("SELECT id FROM operations WHERE source='close' AND status='queued'").get();
    assert.ok(row,'下播关停应为本场项目生成一笔关停动作');
    return row.id;
  }
  await step(); // Apply the opening configuration before running a browser action.
  return {sessionId,page,step,action,mode,stop,manual,handback,capturePair,queueAuto,queueClose,reopen,get engine(){return engine;}};
}

// The suspended adapter lets the operator change settings in another turn of the event loop.
async function atBrowserBoundary(f,stage,inspect) {
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  f.page[stage]=async request=>{entered.resolve(request);await release.promise;};
  const work=f.step();
  try {
    const request=await Promise.race([entered.promise,work.then(()=>{throw new Error('指令未到达模拟浏览器');})]);
    await inspect(request);
  } finally {
    delete f.page[stage];
    release.resolve();
    await work;
  }
}

function returnedByNextTurn(waiting) {
  return Promise.race([waiting.then(()=>true),nextTurn(false)]);
}

test('自动启停在提交前随原场次授权撤回，立即恢复模式或模型也不会复活旧动作',async t=>{
  const changes={
    '断开后台分析':f=>f.engine.pauseAnalysis(),
    '切为观察再恢复':f=>{f.mode('observe');f.mode('auto');},
    '切换模型再切回':f=>{f.engine.setModel('offline-new');f.engine.setModel('offline');},
    '单独更改推理强度':f=>f.engine.setModel('offline','high'),
    '同模式调整本场历史授权':f=>f.mode('auto',{shareHistory:true}),
    '收场并关停':f=>f.stop(true),
  };
  for (const [label,change] of Object.entries(changes)) await t.test(label,async t=>{
    const f=await fixture(t), id=await f.queueAuto();
    await atBrowserBoundary(f,'beforeSubmit',async request=>{
      assert.equal(request.checkAllowed(),true);
      change(f);
      assert.equal(request.permissionSignal?.aborted,true,'撤权应立即通知等待提交的适配器');
      assert.equal(request.signal.aborted,false,'服务仍能读取已提交动作的结果');
      assert.equal(request.checkAllowed(),false);
      assert.equal(await returnedByNextTurn(f.engine.waitForRevokedSubmission()),true,'尚未交付的许可不应拖住撤权响应');
    });
    assert.equal(f.action(id).status,'skipped');
    assert.deepEqual(f.page.submitted,[]);
  });
});

test('撤权后立即重新授权，仍在队列的旧自动键不能恢复执行',async t=>{
  const f=await fixture(t), id=await f.queueAuto();
  f.mode('observe');f.mode('auto');
  for (let step=0;step<3 && f.action(id).status==='queued';step++) await f.step();
  assert.equal(f.action(id).status,'skipped');
  assert.deepEqual(f.page.submitted,[]);
});

test('模型与后台分析变更保留排队和在途的独立人工单笔',async t=>{
  const f=await fixture(t), key='operator-enable';
  f.page.enabled=false;
  const id=f.manual(key,true); // Only the operator authorized enabling this project.
  f.engine.setModel('offline-new');
  await f.step(); // Apply the new model revision before picking up the queued manual action.
  await atBrowserBoundary(f,'beforeSubmit',request=>{
    assert.equal(request.source,'manual');
    assert.equal(f.manual(key,true),id);
    assert.throws(()=>f.manual('operator-duplicate',true),/待处理或待核实/u);
    f.mode('observe');f.mode('auto');f.engine.pauseAnalysis();
    assert.equal(request.permissionSignal?.aborted,false);
    assert.equal(request.checkAllowed(),true);
  });
  assert.equal(f.action(id).status,'verified');
  assert.equal(f.manual(key,true),id);
  assert.deepEqual(f.page.submitted,[id]);
});

test('模型授权失败时本场切为观察、停止自动派发，在途独立人工指令仍按原键完成',async t=>{
  const f=await fixture(t),round=await f.capturePair();
  const op=f.manual();
  f.engine.ai.analyze=async()=>{throw Object.assign(new Error('模拟模型授权失败'),{status:401});};
  await atBrowserBoundary(f,'beforeSubmit',async request=>{
    assert.equal(request.checkAllowed(),true);
    await f.engine.fusionApiStep(f.engine.shutdown.signal);
    await f.engine.analyzeStep(f.engine.shutdown.signal);
    assert.equal(f.engine.detail(f.sessionId,round.id).analysisStatus,'failed');
    assert.equal(f.engine.need(f.sessionId).mode,'observe');
    assert.equal(request.permissionSignal.aborted,false);
    assert.equal(request.checkAllowed(),true);
  });
  await f.engine.analyzeStep(f.engine.shutdown.signal);
  const actions=f.engine.state(f.sessionId).actions;
  assert.deepEqual(actions.map(row=>[row.id,row.source,row.status]),[[op,'manual','verified']]);
  assert.deepEqual(f.page.submitted,[op]);
});

test('AI 换版后，人工单笔返回的接管结果仍须按当前人工授权处理',async t=>{
  for (const handedBack of [false,true]) await t.test(handedBack?'交回前的迟到回执':'当前操作遇到接管',async t=>{
    const f=await fixture(t), id=f.manual();
    await atBrowserBoundary(f,'beforeSubmit',request=>{
      f.engine.setModel('offline-new');
      assert.equal(request.checkAllowed(),true);
      if (handedBack) f.handback();
      f.page.prepareFailure={status:'skipped',code:'EGO_USER_CONTROL',spaceId:3,note:'用户接管测试页'};
    });
    assert.equal(f.action(id).status,'skipped');
    assert.deepEqual(f.page.submitted,[]);
    const scene=f.engine.need(f.sessionId);
    if (handedBack) assert.equal(scene.blocked,null);
    else {
      assert.match(scene.blocked,/用户接管测试页/u);
      assert.equal(scene.spaceId,3);
      assert.throws(()=>f.manual('operator-0002'),/场次暂停/u);
    }
  });
});

test('停场或人工接管可撤回尚未提交的人工键，立即交回也保留撤回结果',async t=>{
  for (const [label,change] of [['结束监控',f=>f.stop(false)],['人工接管再交回',f=>f.handback()]]) {
    await t.test(label,async t=>{
      const f=await fixture(t), id=f.manual();
      await atBrowserBoundary(f,'beforeSubmit',request=>{
        change(f);
        assert.equal(request.permissionSignal?.aborted,true);
        assert.equal(request.checkAllowed(),false);
      });
      assert.equal(f.action(id).status,'skipped');
      assert.deepEqual(f.page.submitted,[]);
    });
  }
  await t.test('接管时仍在队列的人工键',async t=>{
    const f=await fixture(t), previous=f.manual();
    f.handback();
    await f.step();
    if (f.action(previous).status==='queued') await f.step();
    assert.equal(f.action(previous).status,'skipped');
    assert.deepEqual(f.page.submitted,[]);
    assert.equal(f.manual(),previous);
    const next=f.manual('operator-0002');
    await f.step();
    assert.equal(f.action(next).status,'verified');
    assert.deepEqual(f.page.submitted,[next]);
  });
});

test('在途收场关停仅随该场交接而失效',async t=>{
  for (const handover of [false,true]) await t.test(handover?'改为交接':'仅断开 AI',async t=>{
    const f=await fixture(t), id=await f.queueClose();
    await atBrowserBoundary(f,'beforeSubmit',request=>{
      assert.equal(request.source,'close');
      f.stop(true);
      f.engine.setModel('offline-new');f.engine.pauseAnalysis();
      assert.equal(request.permissionSignal?.aborted,false);
      assert.equal(request.checkAllowed(),true);
      if (handover) {
        f.stop(false);
        assert.equal(request.permissionSignal.aborted,true);
        assert.equal(request.checkAllowed(),false);
      }
    });
    assert.equal(f.action(id).status,handover?'skipped':'verified');
    assert.deepEqual(f.page.submitted,handover?[]:[id]);
  });
});

test('模拟提交回执丢失后撤权并结束场次，重启只按原键回读',async t=>{
  const f=await fixture(t), id=await f.queueAuto();
  await atBrowserBoundary(f,'afterSubmit',request=>{
    assert.deepEqual(f.page.submitted,[id]);
    f.page.loseAck=true;
    f.engine.pauseAnalysis();f.stop(false);
    assert.equal(request.signal.aborted,false);
  });
  assert.equal(f.action(id).status,'uncertain');
  f.engine.reconcile({sessionId:f.sessionId,key:id});
  f.reopen();
  for (let steps=0;steps<5 && f.action(id).status==='uncertain';steps++) await f.step();
  assert.equal(f.action(id).status,'verified');
  assert.deepEqual(f.page.reread,[id]);
  assert.deepEqual(f.page.submitted,[id]);
});

test('交还人工后原键首次回读遇浏览器故障，重启后显式复核只开放该键的只读回查',async t=>{
  const f=await fixture(t),id=await f.queueAuto();
  f.page.loseAck=true;
  await f.step();
  assert.equal(f.action(id).status,'uncertain');
  f.stop(false);
  for (let i=0;i<5 && f.engine.need(f.sessionId).status!=='stopped';i++) await f.step();
  assert.equal(f.engine.need(f.sessionId).status,'stopped');
  f.page.readError=Object.assign(Error('原键回读遇浏览器故障'),{code:'EGO_USER_CONTROL',spaceId:3});
  f.engine.reconcile({sessionId:f.sessionId,key:id});
  await f.step();
  assert.match(f.engine.need(f.sessionId).blocked,/浏览器故障/);
  assert.equal(f.action(id).status,'uncertain');
  delete f.page.readError;
  f.reopen();await f.step();
  assert.deepEqual(f.page.reread,[id],'重启不应自行清除接管状态');
  assert.throws(()=>f.engine.reconcile({sessionId:f.sessionId,key:'other-key'}));
  f.engine.reconcile({sessionId:f.sessionId,key:id});
  await f.step();
  assert.equal(f.action(id).status,'verified');
  assert.deepEqual(f.page.reread,[id,id]);
  assert.deepEqual(f.page.submitted,[id]);
  assert.equal(f.engine.need(f.sessionId).status,'stopped');
  assert.equal(f.engine.canExecute(f.action(id)),false);
});

test('撤权应答等待已交付的浏览器许可取得明确回执，早于独立回读结束',async t=>{
  for (const noClick of [false,true]) await t.test(noClick?'浏览器明确未点击':'浏览器确认已点击',async t=>{
    const f=await fixture(t), id=await f.queueAuto();
    t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
    f.page.noClick=noClick;
    let waiting, respondedDuringRead;
    f.page.beforeReadback=async()=>{
      respondedDuringRead=await returnedByNextTurn(waiting);
      assert.equal(f.action(id).status,'running');
    };
    await atBrowserBoundary(f,'afterSubmit',async request=>{
      f.engine.pauseAnalysis();
      assert.equal(request.permissionSignal.aborted,true);
      waiting=f.engine.waitForRevokedSubmission();
      assert.equal(await returnedByNextTurn(waiting),false,'浏览器回执前应暂缓撤权应答');
    });
    assert.equal(respondedDuringRead,true,'收到点击或明确未点击的回执即可应答');
    assert.equal(f.action(id).status,noClick?'skipped':'verified');
  });
});

test('AI 撤权应答可越过仍在等待点击回执的人工及收场指令',async t=>{
  for (const source of ['manual','close']) await t.test(source,async t=>{
    const f=await fixture(t), id=source==='manual'?f.manual():await f.queueClose();
    t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
    await atBrowserBoundary(f,'afterSubmit',async request=>{
      f.engine.pauseAnalysis();
      assert.equal(request.permissionSignal.aborted,false);
      assert.equal(await returnedByNextTurn(f.engine.waitForRevokedSubmission()),true);
      assert.equal(f.action(id).status,'running');
    });
    assert.equal(f.action(id).status,'verified');
  });
});

test('浏览器回执丢失时，撤权应答等待已交付许可到期',async t=>{
  for (const failedFirst of [false,true]) await t.test(failedFirst?'执行异常返回后才撤权':'提交仍在途中时撤权',async t=>{
    const f=await fixture(t), id=await f.queueAuto();
    t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
    f.page.loseAck=true;
    f.page.deliveryMs=40;
    async function revoke() {
      f.mode('observe');
      const waiting=f.engine.waitForRevokedSubmission();
      assert.equal(await returnedByNextTurn(waiting),false);
      t.mock.timers.tick(39);
      assert.equal(await returnedByNextTurn(waiting),false);
      t.mock.timers.tick(1);
      assert.equal(await returnedByNextTurn(waiting),true,'只能等到截止，无需收到丢失的回执');
    }
    if (failedFirst) {
      await f.step();
      assert.equal(f.action(id).status,'uncertain');
      await revoke();
    } else {
      await atBrowserBoundary(f,'afterSubmit',revoke);
    }
    assert.deepEqual(f.page.submitted,[id]);
    assert.equal(f.action(id).status,'uncertain');
  });
});

test('系统时钟回拨仍在单调窗口到期前等待，到达硬上限即释放撤权应答',async t=>{
  const f=await fixture(t), id=await f.queueAuto();
  let wall=Date.now();
  t.mock.method(Date,'now',()=>wall);
  t.mock.timers.enable({apis:['setTimeout']});
  f.page.deliveryMs=40;
  // The permit carries both values selected by the adapter. Simulate a correction between selection and registration.
  f.page.wallDeadline=wall+f.page.deliveryMs;
  wall-=2000;
  f.page.loseAck=true;
  await f.step();
  assert.equal(f.action(id).status,'uncertain');
  f.engine.pauseAnalysis();
  const waiting=f.engine.waitForRevokedSubmission();
  wall-=1000;
  t.mock.timers.tick(39);
  assert.equal(await returnedByNextTurn(waiting),false);
  t.mock.timers.tick(1);
  assert.ok(wall<f.page.wallDeadline);
  assert.equal(await returnedByNextTurn(waiting),true);
});
