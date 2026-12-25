import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {ledger} from '../src/dashboard/ledger.mjs';
import {setEnabled} from '../src/dashboard/platform.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {evidencePage,getReview} from '../src/knowledge/library.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const single=fileURLToPath(new URL('../skills/oceanengine-ad-control-01/scripts/single_action.py',import.meta.url));
const accountId='980000000000123',projectId='820000000000456',anchor='单笔恢复测试';
const manualKey='recovery-proof-01',receiptKey='manual-'+manualKey;

// Without a dashboard owner argument the CLI writes the original, independent
// control-once receipt, using the same ledger schema as a pre-upgrade action.
function oldReceipt(command,...args) {
  const fields=command==='inspect'?[]:['--account',accountId,'--project',projectId,'--field','project-switch'];
  const output=execFileSync('python3',['-B',single,command,'--key',receiptKey,...fields,...args],
    {cwd:root,encoding:'utf8',timeout:12_000,maxBuffer:64*1024});
  return JSON.parse(output).receipt;
}

async function fixture(t) {
  const scratch=mkdtempSync(join(tmpdir(),'manual-origin-recovery-'));
  const directory=join(scratch,'dashboard'),workspace=join(directory,'companies','orgalpha');
  const knowledgePath=join(scratch,'knowledge.sqlite3');
  // The active company workspace is authoritative even when the process default differs.
  const isolated={CODEX_HOME:join(scratch,'codex'),AI_OCEAN_DASHBOARD_DIR:join(scratch,'other-dashboard'),
    OCEANENGINE_PROJECT_DIR:root,OCEANENGINE_KNOWLEDGE_DB:knowledgePath};
  const priorEnv={};
  for (const [name,value] of Object.entries(isolated)) {
    priorEnv[name]=process.env[name];
    process.env[name]=value;
  }
  let store,desk;
  t.after(()=>{
    store?.close();
    for (const [name,value] of Object.entries(priorEnv)) {
      if (value===undefined) delete process.env[name]; else process.env[name]=value;
    }
    rmSync(scratch,{recursive:true,force:true});
  });
  const requests=[],pageCalls=[],modelFacts=[];
  const ai={status:async()=>({connected:true,sharing:true}),analyze:async({input})=>{
    modelFacts.push(JSON.parse(input));
    return {summary:'离线归档',findings:[],gaps:[],nextPlan:[]};
  }};
  const platform={setEnabled(request) {
    requests.push(request);
    return setEnabled(request,{useAccount:async(scope,run)=>{
      assert.equal(scope.accountId,accountId);
      return run(async(operation,options)=>{
        pageCalls.push(operation);
        assert.equal(options.projectId,projectId);
        assert.equal(operation,'read','恢复原收据时只应向本地模拟页查询开关');
        return {observed:false,disabled:false};
      });
    }});
  }};
  function reopen() {
    store?.close();
    store=openDashboard(workspace,{company:'orgalpha'});
    desk=new Dashboard({db:store.db,ledger,platform,ai});
  }
  reopen();
  desk.setModel('offline-model');
  const {sessionId:sid}=desk.start({anchor,accountId,goal:'复核本场已回读操作',timeZone:'UTC',
    projectIds:[projectId],mode:'suggest',intervalSec:3600,backgroundConsent:true,reviewConsent:true,allowEnable:false,allowPause:false});
  const tick=()=>desk.browserStep(desk.shutdown.signal);
  await tick(); // Register the actual show, account and project with the Python ledger.
  const action=()=>store.db.prepare('SELECT * FROM operations WHERE sid=? AND id=?').get(sid,receiptKey);
  return {
    sid,requests,pageCalls,modelFacts,get desk(){return desk;},action,reopen,tick,
    enqueue() {
      const operation=desk.manual({sessionId:sid,key:manualKey,projectId,expected:true,enabled:false});
      assert.deepEqual(operation,{id:receiptKey,status:'queued'});
      return action();
    },
    async stop() {
      desk.stop({sessionId:sid,closeProjects:false});
      for (let i=0;i<4 && desk.need(sid).status==='ending';i++) await tick();
      assert.equal(desk.need(sid).status,'stopped');
    },
    archive() {
      const db=new DatabaseSync(knowledgePath,{readOnly:true});
      try {
        const sessionId='live-'+sid;
        return {review:getReview(db,sessionId),receipts:evidencePage(db,{sessionId,kind:'live-actions',actionKey:receiptKey}).rows};
      } finally {db.close();}
    },
    async review() {
      await desk.reviews.step(desk.shutdown.signal);
      assert.equal(desk.reviews.state(sid).status,'done',desk.reviews.state(sid).note);
      assert.equal(modelFacts.length,1);
      return modelFacts[0];
    },
  };
}

test('旧单笔在看板请求之后实际发放许可，重启只回读一次并补绑原场知识',async t=>{
  for (const status of ['dispatched','uncertain']) await t.test(status,async t=>{
    const f=await fixture(t),queued=f.enqueue();
    const created=oldReceipt('prepare','--anchor',anchor,'--old','on','--new','off','--reason','原始单笔指令');
    assert.equal(created.dashboardSessionId??null,null);
    assert.ok(Date.parse(created.createdAt)>=queued.at);
    const dispatched=oldReceipt('dispatch','--observed','on');
    assert.equal(dispatched.status,'dispatched');
    let previous;
    if (status==='uncertain') {
      const pending=oldReceipt('finish','--status','uncertain','--note','原浏览器回执中断');
      assert.equal(pending.status,'uncertain');
      f.desk.db.prepare("UPDATE operations SET status='uncertain',recovery=0 WHERE id=?").run(receiptKey);
      await f.stop();
      previous=f.archive().review;
      assert.deepEqual(previous.summary.liveLedger.actionsByStatus,{uncertain:1});
      f.desk.reconcile({sessionId:f.sid,key:receiptKey});
    } else {
      // The old worker exited after dispatch and before writing its local result.
      f.desk.db.prepare("UPDATE operations SET status='running',recovery=0 WHERE id=?").run(receiptKey);
    }
    f.reopen();
    assert.equal(f.action().recovery,1);
    assert.equal(f.action().status,'uncertain');
    await f.tick();
    assert.deepEqual(f.pageCalls,['read']);
    assert.equal(f.requests.length,1);
    assert.equal(f.requests[0].reconcileOnly,true);
    assert.equal(f.requests[0].dashboardDatabasePath,f.desk.db.location());
    assert.equal(f.requests[0].operationQueuedAt,queued.at);
    assert.deepEqual([f.action().status,f.action().observed],['verified',0],f.action().note);
    const after=oldReceipt('inspect');
    assert.deepEqual([after.status,after.observed,after.dashboardSessionId,after.sessionId,after.dispatchedAt],
      ['verified','off',f.sid,created.sessionId,dispatched.dispatchedAt]);
    if (!previous) await f.stop();
    const {review,receipts}=f.archive();
    if (previous) assert.ok(review.revision>previous.revision,'收场后才核实的旧单笔应更新原场复盘');
    assert.deepEqual(review.summary.liveLedger.actionsByStatus,{verified:1});
    assert.equal(receipts.length,1);
    assert.deepEqual([receipts[0].sessionId,receipts[0].dashboardSessionId,receipts[0].authorizationSource,receipts[0].status],
      [created.sessionId,f.sid,'manual','verified']);
    const lesson=review.lessons.find(row=>row.topic==='live_action');
    assert.deepEqual(lesson?.evidence[0],{kind:'live-actions',actionKey:receiptKey,receiptSessionId:created.sessionId});
    const facts=await f.review();
    const sent=facts.evidence.filter(row=>row.evidenceId==='receipt:'+receiptKey);
    assert.equal(sent.length,1);
    assert.deepEqual([sent[0].receiptSessionId,sent[0].source,sent[0].projectId,sent[0].status,sent[0].observed],
      [created.sessionId,'manual',projectId,'verified',0]);
    assert.equal(f.desk.manual({sessionId:f.sid,key:manualKey,projectId,expected:true,enabled:false}).status,'verified');
    f.reopen();
    await f.tick();
    assert.deepEqual(f.pageCalls,['read']);
    assert.equal(f.archive().review.revision,review.revision);
  });
});

test('场内独立 CLI 已完成后看板才排入同键同户同项目同值，原收据不能充当本场已执行的证据',async t=>{
  const f=await fixture(t);
  oldReceipt('prepare','--anchor',anchor,'--old','on','--new','off','--reason','独立 CLI 指令');
  oldReceipt('dispatch','--observed','on');
  const original=oldReceipt('finish','--status','verified','--observed','off','--note','CLI 模拟页面回读');
  assert.equal(original.status,'verified');
  assert.equal(original.dashboardSessionId??null,null);
  const queued=f.enqueue();
  assert.ok(Date.parse(original.updatedAt)<queued.at);
  await f.tick();
  const action=f.action();
  assert.equal(action.status,'skipped','独立 CLI 的原收据不能占用本场项目的待核实操作');
  assert.match(action.note,/归属|绑定/u);
  assert.equal(action.observed,null);
  assert.equal(f.pageCalls.includes('click'),false);
  assert.deepEqual(oldReceipt('inspect'),original);
  await f.stop();
  const {review,receipts}=f.archive();
  assert.deepEqual(receipts,[]);
  assert.equal(review.summary.liveLedger.actionCount,0);
  assert.equal(review.lessons.some(lesson=>lesson.topic==='live_action'),false);
  const facts=await f.review();
  assert.ok(!facts.evidence.some(row=>row.evidenceId==='receipt:'+receiptKey));
  assert.ok(!JSON.stringify(facts).includes(original.sessionId));
});
