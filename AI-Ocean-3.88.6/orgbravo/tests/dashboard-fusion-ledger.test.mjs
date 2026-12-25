import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {ledger} from '../src/dashboard/ledger.mjs';
import {setEnabled} from '../src/dashboard/platform.mjs';

const minute=60_000;
const companyDigest='9'.repeat(64);
const scene=fileURLToPath(new URL('../support/oceanengine-ad-monitor-egolite-02e/scripts/session.py',import.meta.url));

async function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'dashboard-fusion-ledger-'));
  const env={CODEX_HOME:join(root,'home'),OCEANENGINE_KNOWLEDGE_DB:join(root,'facts.sqlite3'),
    AI_OCEAN_DASHBOARD_DIR:join(root,'desk')};
  for (const [name,value] of Object.entries(env)) {
    const old=process.env[name];
    process.env[name]=value;
    t.after(()=>{if (old===undefined) delete process.env[name]; else process.env[name]=old;});
  }
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  // The decision window and all re-reads are in the recent past on the same local day.
  const now=new Date(),offset=now.getUTCHours()<1?8:0;
  const cfg={id:'desk-fusion-evidence',anchor:'临时账本',goal:'验证项目启停与重复读取',accountId:'810000001',
    projectIds:['0205'],allowEnable:false,allowPause:true,mode:'auto',revision:1,timeZone:offset?'Etc/GMT-8':'UTC'};
  const at=Math.floor(now.valueOf()/minute)*minute-minute;
  await ledger.configure(cfg);
  const signal=new AbortController().signal;
  async function record(id,platformAt,capturedAt,options={}) {
    const local=new Date(platformAt+offset*60*minute).toISOString();
    const updated=local.slice(5,10)+' '+local.slice(11,16)+'更新';
    const project={name:'测试项目',switchOn:true,spend:12+(platformAt-at)/minute,
      pay:0,impr:120,clicks:5,budget:'300元',bid:30,materials:[],materialCount:0,
      materialTiming:{totalMs:Math.max(0,capturedAt-platformAt)},...options.project};
    const projects=(options.projectIds??[cfg.projectIds[0]]).map(id=>({id,...project}));
    const raw={accountId:cfg.accountId,day:local.slice(0,10),updated,pageUpdates:[{page:1,updated}],
      projects,capturedAt:new Date(capturedAt).toISOString(),elapsedSeconds:(capturedAt-platformAt)/1000,
      ...options.raw};
    return ledger.record(cfg,{roundId:id,reports:options.error?[]:[raw],
      errors:options.error?[{accountId:cfg.accountId,error:options.error}]:[],
      ...(options.tag===false?{}:{dashboardRevision:cfg.revision,browserEvidenceDigest:options.digest??companyDigest})},signal);
  }
  async function pair(options={}) {
    const first=await record('first',at-minute,at-minute+1000,options);
    const origin=await record('origin',at,at+1000,options);
    return {first,origin};
  }
  const page={state:true,clicks:0,reads:0};
  const simulated={useAccount:async(_request,run)=>run(async(action,command)=>{
    if (action==='read') {page.reads++;return {observed:page.state,disabled:false};}
    assert.equal(action,'click');
    assert.equal(command.expected,page.state);
    page.clicks++;
    page.state=!page.state;
    return {clicked:true};
  })};
  const dbPath=join(env.CODEX_HOME,'oceanengine-ad-monitor-public','0.2e','sessions.sqlite3');
  function receipt(key='original-key') {
    const db=new DatabaseSync(dbPath,{readOnly:true});
    try {return db.prepare('SELECT * FROM actions WHERE sessionId=? AND actionKey=?').get(cfg.id,key);}
    finally {db.close();}
  }
  const execute=(options={})=>setEnabled({sessionId:cfg.id,accountId:cfg.accountId,anchor:cfg.anchor,
    projectId:cfg.projectIds[0],enabled:false,expected:true,timeZone:cfg.timeZone,key:'original-key',source:'auto',
    roundId:'origin',reason:'本轮付费尚未增加',checkAllowed:()=>true,signal,...options},simulated);
  return {cfg,at,pair,record,page,execute,receipt};
}

test('多次同平台时点刷新沿用原窗口，通过真实准备、派发和原键回读一次',async t=>{
  const f=await fixture(t);
  const {first,origin}=await f.pair();
  assert.equal(first.dashboardEvidenceRoundId,null);
  assert.equal(origin.recentDecisionReady,true);
  assert.equal(origin.dashboardEvidenceRoundId,'origin');
  const replay=await f.record('origin',f.at,f.at+1000);
  assert.equal(replay.replayed,true);
  assert.equal(replay.dashboardEvidenceRoundId,'origin');
  for (const [i,delay] of [12_000,24_000].entries()) {
    const echo=await f.record('echo-'+i,f.at,f.at+delay);
    assert.equal(echo.accounts[0].status,'unchanged');
    assert.equal(echo.recentDecisionReady,false);
    assert.equal(echo.dashboardEvidenceRoundId,'origin');
  }
  const past=await f.record('origin',f.at,f.at+1000);
  assert.equal(past.replayed,true);
  assert.equal(past.dashboardEvidenceRoundId,null);
  let rechecked=false;
  const confirmed=await f.execute({checkAllowed:async()=>{
    if (!rechecked && f.receipt()?.browserPermit) {
      rechecked=true;
      const echo=await f.record('during-permit',f.at,f.at+36_000);
      assert.equal(echo.dashboardEvidenceRoundId,'origin');
    }
    return true;
  }});
  assert.equal(confirmed.status,'verified',confirmed.note);
  assert.equal(confirmed.observed,false);
  assert.equal(rechecked,true);
  assert.deepEqual([f.page.clicks,f.page.reads],[1,2]);
  const row=f.receipt();
  assert.deepEqual([row.roundId,row.actionKey,row.oldValue,row.newValue,row.observed],
    ['origin','original-key','on','off','off']);
  assert.ok(row.dispatchedAt);
  assert.equal((await f.execute()).status,'verified');
  assert.equal((await f.execute({key:'second-key'})).status,'skipped');
  assert.equal(f.page.clicks,1);
  assert.equal(f.receipt('second-key'),undefined);
});

test('中间证据变化后又恢复原值，原链仍在准备收据前失效',async t=>{
  for (const [name,change] of [
    ['实测项目旧值变化',{project:{switchOn:false}}],
    ['实测预算变化',{project:{budget:'290元'}}],
    ['实测项目数回拨',{project:{spend:1}}],
    ['另一版业务读数变化',{digest:'a'.repeat(64)}],
    ['该户读取失败',{error:'测试页错误'}],
    ['缺少页面时钟',{raw:{pageUpdates:[]}}],
    ['无本场标记',{tag:false}],
  ]) await t.test(name,async t=>{
    const f=await fixture(t);
    await f.pair();
    const changed=await f.record('changed',f.at,f.at+10_000,change);
    assert.ok(!changed.dashboardEvidenceRoundId);
    const restored=await f.record('restored',f.at,f.at+20_000);
    assert.equal(restored.dashboardEvidenceRoundId,null);
    assert.equal((await f.execute()).status,'skipped');
    assert.equal(f.page.clicks,0);
    assert.equal(f.receipt(),undefined);
  });
});

test('提交许可最终消费时再次核对证据和本场授权修订',async t=>{
  for (const which of ['预算已变','授权修订已变']) await t.test(which,async t=>{
    const f=await fixture(t);
    await f.pair();
    let duringPermit=false;
    const outcome=await f.execute({checkAllowed:async()=>{
      if (!duringPermit && f.receipt()?.browserPermit) {
        duringPermit=true;
        if (which==='预算已变') await f.record('changed',f.at,f.at+10_000,{project:{budget:'310元'}});
        else await ledger.configure({...f.cfg,revision:2});
      }
      return true;
    }});
    assert.equal(duringPermit,true);
    assert.equal(outcome.status,'skipped');
    assert.equal(f.page.clicks,0);
    assert.equal(f.receipt().dispatchedAt,null);
  });
});

test('原始两轮须有同一授权修订、实测项目旧值和有效平台时间',async t=>{
  for (const scenario of ['旧权限基线','开关旧值已变','两轮过时','跨版本']) await t.test(scenario,async t=>{
    const f=await fixture(t),at=f.at-(scenario==='两轮过时'?7*minute:0);
    const baseline=scenario==='开关旧值已变'?{project:{switchOn:false}}:{};
    await f.record('first',at-minute,at-minute+1000,baseline);
    if (scenario==='旧权限基线') {f.cfg.revision=2;await ledger.configure(f.cfg);}
    const evidence=await f.record('origin',at,at+1000,scenario==='跨版本'?{raw:{edition:'旧版'}}:{});
    assert.equal(evidence.dashboardEvidenceRoundId,null);
    assert.equal((await f.execute()).status,'skipped');
    assert.equal(f.page.clicks,0);
    assert.equal(f.receipt(),undefined);
  });
});

test('重新授权后同平台分钟的回读不能把旧权限下的原始读数带入新决策窗口',async t=>{
  const f=await fixture(t),firstAt=f.at-2*minute;
  await f.record('old-grant',firstAt,firstAt+1000);
  f.cfg.revision=2;
  await ledger.configure(f.cfg);
  const echo=await f.record('new-grant-same-minute',firstAt,firstAt+12_000);
  assert.equal(echo.accounts[0].status,'unchanged');
  assert.equal(echo.dashboardEvidenceRoundId,null);
  const next=await f.record('first-new-clock',firstAt+minute,firstAt+minute+1000);
  assert.equal(next.recentDecisionReady,true);
  assert.equal(next.dashboardEvidenceRoundId,null);
  assert.equal((await f.execute({roundId:'first-new-clock'})).status,'skipped');
  assert.equal(f.page.clicks,0);
  const ready=await f.record('origin',f.at,f.at+1000);
  assert.equal(ready.dashboardEvidenceRoundId,'origin');
  assert.equal((await f.execute()).status,'verified');
  assert.equal(f.page.clicks,1);
});

test('缩小自动授权后，清单外项目不能自动提交，原限额和历史收据仍可回查',async t=>{
  const f=await fixture(t),[previous]=f.cfg.projectIds,selected='0206',ledgerOnly='0207';
  const inventory=(update)=>JSON.parse(execFileSync('python3',['-B',scene,'inventory','--session',f.cfg.id,
    '--account',f.cfg.accountId,...(update?[]:['--show'])],{encoding:'utf8',timeout:10_000,
    ...(update && {input:JSON.stringify(update)})}));
  const evidence='人工盘点及金额授权';
  inventory({expectedRevision:inventory().revision,evidence,projects:[
    {id:previous,budget:{min:'199.01',max:'699.35'},bid:{min:'19.28',max:'39.49'}},{id:ledgerOnly},
  ]});
  const previousAt=f.at-2*minute;
  await f.record('previous-first',previousAt-minute,previousAt-minute+1000);
  const oldWindow=await f.record('previous-origin',previousAt,previousAt+1000);
  assert.equal(oldWindow.dashboardEvidenceRoundId,'previous-origin');
  const previousAction={key:'previous-action',roundId:'previous-origin',projectId:previous};
  assert.equal((await f.execute(previousAction)).status,'verified');
  const previousReceipt=f.receipt(previousAction.key);
  assert.ok(previousReceipt.dispatchedAt);

  Object.assign(f.cfg,{revision:2,projectIds:[previous,selected],automaticProjectIds:[selected]});
  await ledger.configure(f.cfg);
  const owned=inventory();
  assert.equal(owned.evidence,evidence);
  assert.deepEqual(owned.projectLimitsFen,{
    [previous]:{budget:{min:19901,max:69935},bid:{min:1928,max:3949}},[selected]:{},[ledgerOnly]:{},
  });
  f.page.state=true;
  const {origin}=await f.pair({projectIds:[previous,selected]});
  assert.equal(origin.dashboardEvidenceRoundId,'origin');
  const denied=await f.execute({key:'previous-outside-scope',projectId:previous});
  assert.equal(denied.status,'skipped',denied.note);
  assert.match(denied.note,/目标项目未在本场看板自动授权范围内/u);
  assert.equal(f.receipt('previous-outside-scope'),undefined);
  assert.equal(f.page.clicks,1);

  const allowed=await f.execute({key:'selected-in-scope',projectId:selected});
  assert.equal(allowed.status,'verified',allowed.note);
  assert.equal(f.receipt('selected-in-scope').projectId,selected);
  assert.equal((await f.execute(previousAction)).status,'verified');
  assert.deepEqual(f.receipt(previousAction.key),previousReceipt);
  assert.equal(f.page.clicks,2);
});
