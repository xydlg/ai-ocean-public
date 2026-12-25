import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {appendFileSync,existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setImmediate as nextTurn,setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

const thisFile=fileURLToPath(import.meta.url);
const projectId='00201', key='operator-crash-01', validForMs=1500;
const settings={accountId:'510001',projectIds:[projectId],anchor:'离线重启',goal:'核对停场回执',timeZone:'UTC',
  intervalSec:60,allowEnable:false,allowPause:true,mode:'auto',backgroundConsent:true};
const ledger={configure:async()=>{},end:async()=>({outcome:'handed_off'})};

async function untilFile(path,timeoutMs) {
  const until=performance.now()+timeoutMs;
  while (!existsSync(path) && performance.now()<until) await delay(5);
  assert.ok(existsSync(path),'等待读写握手超时 '+path);
}

// This process is detached from the dashboard. Its only platform effect is appending one local event.
async function independentBrowser(root,actionKey,deadline,expiresNs) {
  process.send('ready');
  process.disconnect();
  const release=join(root,'run-browser');
  try {
    await untilFile(release,validForMs+2500);
    if (readFileSync(release,'utf8')==='click' && Date.now()<Number(deadline) && process.hrtime.bigint()<BigInt(expiresNs)) {
      appendFileSync(join(root,'events'),'click '+actionKey+'\n');
    }
  } finally {
    writeFileSync(join(root,'browser-finished'),'done');
  }
}

async function firstDashboard(root,stage) {
  const store=openDashboard(process.env.AI_OCEAN_DASHBOARD_DIR);
  const platform={async setEnabled(request) {
    assert.equal(request.checkAllowed(),true);
    let expiresNs;
    if (stage==='committed') {
      const deadline=Date.now()+validForMs;
      expiresNs=process.hrtime.bigint()+BigInt(validForMs)*1_000_000n;
      request.onBrowserCommit(deadline,validForMs);
      const page=fork(thisFile,['browser',root,request.key,String(deadline),String(expiresNs)],{
        execArgv:[],detached:true,stdio:['ignore','ignore','inherit','ipc'],
      });
      const [ready]=await once(page,'message',{signal:AbortSignal.timeout(4000)});
      assert.equal(ready,'ready');
      page.unref();
    }
    process.send({sessionId:request.sessionId,actionKey:request.key,expiresNs:expiresNs?.toString()});
    // Keep the dashboard alive with an outstanding adapter call until the harness kills it.
    process.on('message',()=>{});
    await new Promise(()=>{});
  }};
  const engine=new Dashboard({db:store.db,platform,ledger,ai:{}});
  engine.setModel('offline');
  const {sessionId}=engine.start(settings);
  const step=()=>engine.browserStep(engine.shutdown.signal);
  await step();
  engine.manual({sessionId,projectId,expected:true,enabled:false,key});
  try {
    await step();
    assert.fail('原看板应在模拟浏览器握手后被终止');
  } finally {store.close();}
}

async function crashAt(root,stage) {
  const env={...process.env};
  delete env.NODE_TEST_CONTEXT;
  const child=fork(thisFile,['dashboard',root,stage],{execArgv:[],env,stdio:['ignore','ignore','pipe','ipc']});
  const exit=once(child,'exit');
  let errors='';
  child.stderr.setEncoding('utf8').on('data',chunk=>{errors=(errors+chunk).slice(-2000);});
  try {
    const [receipt]=await Promise.race([once(child,'message',{signal:AbortSignal.timeout(6000)}),
      exit.then(()=>{throw new Error('原看板在握手前退出 '+errors);})]);
    child.kill('SIGKILL');
    assert.deepEqual(await exit,[null,'SIGKILL']);
    return receipt;
  } finally {
    if (child.exitCode===null && child.signalCode===null) child.kill('SIGKILL');
    await exit;
  }
}

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'desk-crash-fence-')), directory=join(root,'desk');
  const paths={CODEX_HOME:join(root,'home'),AI_OCEAN_DASHBOARD_DIR:directory,OCEANENGINE_KNOWLEDGE_DB:join(root,'knowledge.sqlite3')};
  for (const [name,path] of Object.entries(paths)) {
    const old=process.env[name];process.env[name]=path;
    t.after(()=>{if (old===undefined) delete process.env[name];else process.env[name]=old;});
  }
  let store;
  const reads=[], replayWrites=[];
  const events=()=>existsSync(join(root,'events'))?readFileSync(join(root,'events'),'utf8').trim().split('\n'):[];
  const releasePage=value=>writeFileSync(join(root,'run-browser'),value);
  t.after(()=>{store?.close();rmSync(root,{recursive:true,force:true});});
  function reopen() {
    store=openDashboard(directory);
    return new Dashboard({db:store.db,ledger,ai:{},platform:{async setEnabled(request) {
      if (!request.reconcileOnly) replayWrites.push(request.key);
      else reads.push(request.key);
      const clicked=events().includes('click '+request.key);
      return clicked?{status:'verified',observed:false}:{status:'skipped'};
    }}});
  }
  return {root,reads,replayWrites,reopen,releasePage,events};
}

const beforeNextTurn=promise=>Promise.race([promise.then(()=>true),nextTurn(false)]);

if (process.argv[2]==='dashboard') {
  await firstDashboard(process.argv[3],process.argv[4]);
} else if (process.argv[2]==='browser') {
  await independentBrowser(...process.argv.slice(3));
} else {
  test('原看板被杀后，重开停场仍保护已交付给独立浏览器的首次点击',async t=>{
    const f=fixture(t);
    const {sessionId,actionKey,expiresNs}=await crashAt(f.root,'committed');
    const finished=join(f.root,'browser-finished');
    try {
      assert.deepEqual(f.events(),[],'重开时独立进程尚未点击');
      const engine=f.reopen();
      engine.stop({sessionId,closeProjects:false});
      const stopped=engine.waitForRevokedSubmission().then(()=>{
        const confirmedAt=process.hrtime.bigint();
        appendFileSync(join(f.root,'events'),'confirmed\n');
        return confirmedAt;
      });
      // Give an incorrectly early confirmation a turn to be recorded before the independent process may click.
      await nextTurn();
      f.releasePage('click');
      const [confirmedAt]=await Promise.all([stopped,untilFile(finished,validForMs+1500)]);
      assert.deepEqual(f.events(),['click '+actionKey,'confirmed'],'停场回执必须排在原许可的首次点击之后');
      assert.ok(confirmedAt>=BigInt(expiresNs),'原进程没有送回浏览器回执，重启应等待原许可有效期结束');
      for (let i=0;i<5 && !f.reads.length;i++) await engine.browserStep(engine.shutdown.signal);
      assert.deepEqual(f.reads,[actionKey]);
      assert.deepEqual(f.replayWrites,[]);
      assert.equal(engine.manual({sessionId,projectId,expected:true,enabled:false,key}).status,'verified');
      assert.deepEqual(f.events(),['click '+actionKey,'confirmed']);
    } finally {
      if (!existsSync(finished)) {
        f.releasePage('discard');
        await untilFile(finished,validForMs+1500);
      }
    }
  });

  test('干净启动、尚未交付许可或撤权涉及其他作用域时可直接应答',async t=>{
    await t.test('干净启动',async t=>{
      const f=fixture(t),engine=f.reopen();
      engine.setModel('offline');
      const {sessionId}=engine.start(settings);
      engine.stop({sessionId,closeProjects:false});
      assert.equal(await beforeNextTurn(engine.waitForRevokedSubmission()),true);
    });
    await t.test('准备阶段崩溃',async t=>{
      const f=fixture(t),{sessionId,actionKey}=await crashAt(f.root,'prepared');
      const engine=f.reopen();
      engine.stop({sessionId,closeProjects:false});
      assert.equal(await beforeNextTurn(engine.waitForRevokedSubmission()),true);
      for (let i=0;i<5 && !f.reads.length;i++) await engine.browserStep(engine.shutdown.signal);
      assert.deepEqual(f.reads,[actionKey]);
      assert.deepEqual(f.replayWrites,[]);
      assert.deepEqual(f.events(),[]);
      assert.equal(engine.manual({sessionId,projectId,expected:true,enabled:false,key}).status,'skipped');
    });
    await t.test('重开只撤回 AI，独立的人工许可仍有效',async t=>{
      const f=fixture(t),{actionKey}=await crashAt(f.root,'committed');
      try {
        const engine=f.reopen();
        engine.pauseAnalysis();
        assert.equal(await beforeNextTurn(engine.waitForRevokedSubmission()),true);
        assert.deepEqual(f.events(),[]);
      } finally {
        f.releasePage('click');
        await untilFile(join(f.root,'browser-finished'),validForMs+1500);
      }
      assert.deepEqual(f.events(),['click '+actionKey]);
    });
  });
}
