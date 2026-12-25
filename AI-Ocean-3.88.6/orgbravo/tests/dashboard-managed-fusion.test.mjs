import assert from 'node:assert/strict';
import {chmodSync, mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {ledger} from '../src/dashboard/ledger.mjs';
import {setEnabled} from '../src/dashboard/platform.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';
import {managedReportClient} from './helpers/managed-report-client.mjs';

const accountId='500000000000000101', projectId='810001', company='orgbravo';
const minute=60_000;
const legacyReadMs=1000, projectReadMs=3000, recordMs=2000;
const lastCaptureOffset=2*minute+legacyReadMs+projectReadMs+recordMs;
const beijingDay=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});

function sceneClock(real=Date.now()) {
  // All simulated captures must already be in the past on Python's wall clock.
  // Fit the entire scenario inside one Beijing API reporting day.
  let base=Math.floor((real-lastCaptureOffset)/minute)*minute;
  while (beijingDay.format(base)!==beijingDay.format(base+lastCaptureOffset)) base-=minute;
  const reportDay=beijingDay.format(base);
  // A receipt also checks "today" in the show's zone at dispatch. At Beijing
  // midnight UTC can still attest the same reporting day throughout the test.
  const timeZone=['Asia/Shanghai','UTC'].find(zone=>{
    const localDay=new Intl.DateTimeFormat('sv-SE',{timeZone:zone});
    return [base,base+lastCaptureOffset,real,real+minute].every(at=>localDay.format(at)===reportDay);
  });
  assert.ok(timeZone,'收据和 API 统计日应覆盖整个模拟场景');
  const civil=new Intl.DateTimeFormat('sv-SE',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',
    hourCycle:'h23',hour:'2-digit',minute:'2-digit'});
  return {base,now:base,timeZone,civil};
}

async function fixture(t,mode) {
  const root=mkdtempSync(join(tmpdir(),'managed-fusion-'));
  const home=join(root,'codex'), directory=join(root,'dashboard');
  for (const [key,value] of Object.entries({CODEX_HOME:home,AI_OCEAN_DASHBOARD_DIR:directory,
    OCEANENGINE_KNOWLEDGE_DB:join(root,'knowledge.sqlite3')})) {
    const prior=process.env[key];
    process.env[key]=value;
    t.after(()=>{if (prior===undefined) delete process.env[key]; else process.env[key]=prior;});
  }
  const clock=sceneClock(), model={requests:[]}, page={enabled:true,reads:[],actions:[]};
  const client=managedReportClient({accountId,projectId,clock:()=>clock.now});
  const platform={
    async capture({accountId:requested,browserEdition}) {
      assert.equal(requested,accountId);
      assert.ok(['legacy','zhiqing'].includes(browserEdition));
      page.reads.push({edition:browserEdition,at:clock.now});
      // The two version reads complete at different times. A four-second
      // physical round is long enough to distinguish start and completion.
      clock.now+=browserEdition==='legacy'?legacyReadMs:projectReadMs;
      const d=Object.fromEntries(clock.civil.formatToParts(clock.now).map(({type,value})=>[type,value]));
      const day=d.year+'-'+d.month+'-'+d.day, updated=d.month+'-'+d.day+' '+d.hour+':'+d.minute+'更新';
      if (browserEdition==='legacy') {
        const values={spend:52,shows:340,clicks:21,paid:3};
        return {accountId,date:day,edition:'旧版',updated,totalCount:1,summary:values,
          units:[{id:projectId,projectId:'940001',name:'同 ID 标准版单元',enabled:false,...values,
            unitBudget:'400元',unitBid:35,material:{kind:'empty',totalCount:0,rows:[]}}]};
      }
      const spend=100+Math.floor((clock.now-clock.base)/minute);
      return {accountId,day,updated,pageUpdates:[{page:1,updated}],
        projects:[{id:projectId,name:'本场智擎项目',switchOn:page.enabled,spend,impr:160,
          clicks:16,pay:0,budget:'300元',bid:30,materialCount:0,materials:[]}]};
    },
    async setEnabled(request) {
      assert.equal(request.accountId,accountId);
      assert.equal(request.browserEdition,'zhiqing');
      return setEnabled(request,{useAccount:async(_req,run)=>run(async (method,options)=>{
        assert.equal(options.projectId,projectId);
        page.actions.push({method,key:request.key,roundId:request.roundId,observed:page.enabled});
        if (method==='read') return {observed:page.enabled,disabled:false};
        assert.equal(method,'click');
        assert.equal(page.enabled,options.expected);
        page.enabled=!page.enabled;
        return {clicked:true};
      })});
    },
  };
  const ai={async analyze({input,signal}) {
    signal.throwIfAborted();
    model.requests.push(JSON.parse(input));
    await model.pause?.();
    return {summary:'建议核实本场项目暂停',decisions:[{edition:'standard',projectId,action:'pause',
      reason:'本轮平台转化与浏览器归因分别核实，项目新增消耗且没有归因付费'}]};
  }};
  const timedLedger={...ledger,async record(s,packet,signal) {
    const result=await ledger.record.call(this,s,packet,signal);
    clock.now+=recordMs; // The packet has to finish recording before this round is complete.
    return result;
  }};
  let store, desk;
  function open(directory) {
    store=openDashboard(directory,{company});
    desk=new Dashboard({db:store.db,platform,ledger:timedLedger,ai,reportClient:client,clock:()=>clock.now});
  }
  open(join(directory,'companies',company));
  t.after(async()=>{await desk.stopWorker();store.close();rmSync(root,{recursive:true,force:true});});
  desk.setModel('offline-with-real-receipt');
  const {sessionId}=desk.start({anchor:'双源离线直播间',goal:'观察本户智擎项目新增消耗',accountId,timeZone:clock.timeZone,
    projectIds:[projectId],allowEnable:false,allowPause:true,mode,backgroundConsent:true,intervalSec:180});
  const browser=()=>desk.browserStep(desk.shutdown.signal);
  const reports=()=>desk.fusionApiStep(desk.shutdown.signal);
  const analyze=()=>desk.analyzeStep(desk.shutdown.signal);
  const state=()=>desk.state(sessionId);
  await browser(); // Apply the actual target list and direction to the Python ledger.
  function receipts() {
    const db=new DatabaseSync(join(home,'oceanengine-ad-monitor-public','0.2e','sessions.sqlite3'),{readOnly:true});
    try {
      return db.prepare('SELECT actionKey,roundId,accountId,projectId,oldValue,newValue,status,observed,dispatchedAt FROM actions WHERE sessionId=?')
        .all(sessionId);
    } finally {db.close();}
  }
  function crashSnapshot() {
    const path=join(root,'snapshot','companies',company);
    mkdirSync(path,{recursive:true,mode:0o700});
    const copy=join(path,'dashboard.sqlite3');
    store.db.prepare('VACUUM INTO ?').run(copy);
    chmodSync(copy,0o600);
    return async()=>{
      await desk.stopWorker();
      store.close();
      open(path);
    };
  }
  return {clock,model,page,client,browser,reports,analyze,state,receipts,crashSnapshot,get desk(){return desk;}};
}

async function baseline(f) {
  await f.reports();
  await f.browser();
  await f.analyze();
  const state=f.state();
  assert.equal(state.rounds.length,1);
  assert.equal(state.rounds[0].collectionStatus,'baseline');
  assert.equal(f.model.requests.length,1,state.rounds[0].analysisText);
  assert.deepEqual(state.actions,[]);
  f.clock.now=f.clock.base+minute;
  await f.reports();
  await f.browser();
  assert.equal(f.state().rounds[0].recentReady,true,'第二个推进的平台时点有真实连续项目证据');
}

async function nextBrowserRound(f) {
  const due=f.state().session.nextAt;
  assert.equal(due,f.clock.now+10_000,'后台须从本轮两版实际读取完成起等待 10 秒');
  const n=f.page.reads.length;
  f.clock.now=due-1;
  await f.browser();
  assert.equal(f.page.reads.length,n);
  f.clock.now=due;
  await f.browser();
  assert.deepEqual(f.page.reads.slice(n).map(read=>read.edition),['legacy','zhiqing']);
}

async function duringModel(f,observe) {
  const arrived=Promise.withResolvers(), release=Promise.withResolvers();
  f.model.pause=()=>{arrived.resolve();return release.promise;};
  const pending=f.analyze();
  try {
    await Promise.race([arrived.promise,pending.then(()=>assert.fail('模型没有收到本分钟两源证据：'+f.state().rounds[0].analysisText))]);
    await observe();
  } finally {
    delete f.model.pause;
    release.resolve();
    await pending;
  }
}

test('临时场次时钟在北京时间跨日和整分前后保有同统计日、六分钟内的真实收据窗口',()=>{
  const midnight=Date.parse('2026-12-05T00:00:00+08:00');
  for (let m=-3;m<=4;m++) for (const ms of [0,1,1000,5999,6000,59_999]) {
    const real=midnight+m*minute+ms;
    const {base,timeZone}=sceneClock(real);
    const localDay=new Intl.DateTimeFormat('sv-SE',{timeZone});
    assert.ok(base+lastCaptureOffset<=real,'每一轮的完成时点均不能在 Python 未来');
    assert.ok(real+minute-(base+minute)<6*minute,'提交原决策时，推进的第二个平台点仍在六分钟内');
    const day=beijingDay.format(base);
    for (const at of [base,base+lastCaptureOffset]) {
      assert.equal(beijingDay.format(at),day);
      assert.equal(localDay.format(at),day);
    }
    assert.equal(localDay.format(real+minute),day,'实际 Python 调度跨过午夜仍能回读本场同日证据');
  }
});

test('受管建议一分钟完成四个浏览器物理轮，分版 API 只采一套、模型只收一轮、页面零点击',async t=>{
  const f=await fixture(t,'suggest');
  await baseline(f);
  const firstInMinute=f.state().rounds[0];
  await f.analyze();
  for (let n=0;n<3;n++) {
    await nextBrowserRound(f);
    await f.reports();
    await f.analyze();
  }
  const {rounds,actions,decisions}=f.state();
  const since=f.clock.base+minute;
  assert.equal(rounds.filter(round=>round.at>=since && round.at<since+minute).length,4);
  assert.equal(new Set(rounds.map(round=>round.id)).size,5);
  const calls=f.client.calls.filter(call=>call.at>=since && ['daily','ad','material'].includes(call.level));
  assert.deepEqual(calls.map(call=>call.edition+'/'+call.level).sort(),
    ['marketing/ad','marketing/daily','marketing/material','standard/ad','standard/daily','standard/material']);
  assert.equal(f.model.requests.length,2,'一轮基线，随后一分钟只有一轮融合分析');
  const prompt=f.model.requests.at(-1);
  assert.equal(prompt.fusion.browserRoundId,firstInMinute.id);
  assert.deepEqual(prompt.current.projects.map(p=>[p.id,p.enabled,p.paid]),[[projectId,true,0]]);
  assert.equal(prompt.fusion.api.editionReports.standard.totals.conversions,13);
  assert.equal(prompt.fusion.api.editionReports.marketing.totals.conversions,27);
  const groups=prompt.fusion.browser.browserEditions;
  assert.deepEqual([groups.standard.entityType,groups.standard.paid,groups.marketing.entityType,groups.marketing.paid],['project',0,'unit',3]);
  assert.equal(groups.marketing.projects[0].id,projectId);
  assert.ok(groups.marketing.capturedAt<groups.standard.capturedAt);
  assert.ok(groups.standard.platformAt<=groups.standard.capturedAt);
  assert.deepEqual(rounds[0].browserEditions.marketing.projects.map(p=>[p.id,p.enabled,p.paid]),[[projectId,false,3]]);
  assert.equal(decisions[0].roundId,firstInMinute.id);
  assert.deepEqual(actions,[]);
  assert.deepEqual(f.page.actions,[]);
  assert.deepEqual(f.receipts(),[]);
});

test('慢模型返回前又有三个完全等价的物理轮，原决策只领取一次真实 Python 许可，页面点击后同键回读',async t=>{
  const f=await fixture(t,'auto');
  await baseline(f);
  const decisionRound=f.state().rounds[0].id;
  const repeats=[];
  await duringModel(f,async()=>{
    for (let n=0;n<3;n++) {
      await nextBrowserRound(f);
      assert.equal(f.state().rounds[0].analysisStatus,'off','模型在途时，已上屏的新浏览器轮次无需排队分析');
      await f.reports();
      repeats.push(f.analyze());
    }
  });
  await Promise.all(repeats);
  assert.notEqual(f.state().rounds[0].id,decisionRound);
  const [queued]=f.state().actions;
  assert.equal(queued?.status,'queued',JSON.stringify(f.state().decisions[0]));
  assert.equal(queued.roundId,decisionRound);
  await f.browser();
  await f.analyze();
  await f.browser();
  const {actions}=f.state();
  assert.equal(f.model.requests.length,2);
  assert.equal(actions.length,1);
  assert.deepEqual([actions[0].id,actions[0].status,actions[0].observed],[queued.id,'verified',false],actions[0].note);
  assert.deepEqual(f.page.actions.map(call=>[call.method,call.observed]),[['read',true],['click',true],['read',false]]);
  assert.ok(f.page.actions.every(call=>call.key===queued.id && call.roundId===decisionRound));
  const rows=f.receipts();
  assert.equal(rows.length,1);
  const {dispatchedAt,...receipt}=rows[0];
  assert.ok(dispatchedAt);
  assert.deepEqual(receipt,{actionKey:queued.id,roundId:decisionRound,accountId,projectId,
    oldValue:'on',newValue:'off',status:'verified',observed:'off'});
  const audit=f.desk.db.prepare('SELECT phase,status,observed FROM operation_events WHERE operation_id=? ORDER BY sequence').all(queued.id);
  assert.deepEqual(audit.map(event=>event.phase),['queued','precheck','dispatched','browser','readback','result']);
  assert.deepEqual(audit.slice(-3).map(event=>[event.status,event.observed]),[['clicked',null],['observed',0],['verified',0]]);
});

test('派发分析前浏览器已完成等价刷新，模型及操作引用最新物理轮，Python 收据核对原有效平台轮',async t=>{
  const f=await fixture(t,'auto');
  await baseline(f);
  const [basis,previous]=f.state().rounds;
  await nextBrowserRound(f);
  const [latest]=f.state().rounds;
  assert.notEqual(latest.id,basis.id);
  assert.equal(latest.collectionStatus,'unchanged');
  assert.equal(latest.platformAt,basis.platformAt);
  assert.equal(latest.evidenceRoundId,basis.id);
  await f.analyze();
  const prompt=f.model.requests.at(-1);
  assert.equal(prompt.fusion.browserRoundId,latest.id);
  assert.deepEqual(prompt.fusion.comparisonWindow,{fromRoundId:previous.id,toRoundId:basis.id,
    fromPlatformAt:previous.platformAt,toPlatformAt:basis.platformAt,recentSpendFen:basis.recentSpendFen,recentPaid:basis.recentPaid});
  assert.equal(prompt.current.platformAt,basis.platformAt);
  assert.equal(prompt.previous.platformAt,previous.platformAt);
  const {actions:[queued],decisions:[decision]}=f.state();
  assert.equal(decision.roundId,latest.id);
  assert.equal(queued?.status,'queued',f.state().rounds[0].analysisText);
  assert.equal(queued.roundId,latest.id);
  await f.browser();
  const [settled]=f.state().actions;
  assert.equal(settled.status,'verified',settled.note);
  assert.equal(settled.observed,false);
  const [receipt]=f.receipts();
  assert.deepEqual([receipt.actionKey,receipt.roundId,receipt.observed],[queued.id,basis.id,'off']);
  assert.deepEqual(f.page.actions.map(call=>[call.method,call.roundId,call.key]),
    ['read','click','read'].map(method=>[method,basis.id,queued.id]));
});

test('模型等待期间同分钟智擎开关变化又恢复，即使最终页面仍为原值，旧建议也不得取得提交许可',async t=>{
  const f=await fixture(t,'auto');
  await baseline(f);
  await duringModel(f,async()=>{
    f.page.enabled=false;
    await nextBrowserRound(f);
    assert.equal(f.state().rounds[0].projects[0].enabled,false);
    f.page.enabled=true;
    await nextBrowserRound(f);
    assert.equal(f.state().rounds[0].projects[0].enabled,true);
  });
  await f.browser();
  assert.equal(f.model.requests.length,2);
  assert.equal(f.page.enabled,true);
  assert.ok(f.state().actions.every(action=>action.status==='skipped'));
  assert.equal(f.page.actions.filter(call=>call.method==='click').length,0);
  assert.ok(f.receipts().every(row=>row.dispatchedAt==null));
});

test('从模型已接收请求、尚无返回的 SQLite 快照重启，本分钟刷新仍只上屏，下个 API 分钟可再分析',async t=>{
  const f=await fixture(t,'suggest');
  await baseline(f);
  let recover;
  await duringModel(f,async()=>{recover=f.crashSnapshot();});
  await recover();
  await f.reports();
  await f.analyze();
  await nextBrowserRound(f);
  await f.analyze();
  assert.equal(f.model.requests.length,2,'恢复后不能重发已送达模型的一分钟');
  f.clock.now=f.clock.base+2*minute;
  await f.reports();
  await f.browser();
  await f.analyze();
  assert.equal(f.model.requests.length,3);
  assert.deepEqual(f.page.actions,[]);
  assert.deepEqual(f.receipts(),[]);
});
