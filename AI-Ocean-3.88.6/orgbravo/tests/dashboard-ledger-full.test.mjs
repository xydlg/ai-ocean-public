import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync,existsSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import test from 'node:test';
import {ledger} from '../src/dashboard/ledger.mjs';

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'book-managed-'));
  const releases='budget.increase,budget.decrease,bid.increase,materialSwitch.pause,premiumSwitch.pause,premiumRate.increase,createPremium.create';
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  for(const [k,v] of Object.entries({CODEX_HOME:dir,OCEANENGINE_KNOWLEDGE_DB:join(dir,'test.sqlite3'),
    AI_OCEAN_DASHBOARD_DIR:join(dir,'desk'),AI_OCEAN_PLAN_SHUTDOWN:'1',AI_OCEAN_MANAGED_CONFIRM:releases,AI_OCEAN_MANAGED_AUTO:releases})) {
    const prev=process.env[k]; process.env[k]=v; t.after(()=>{if(prev==null) delete process.env[k]; else process.env[k]=prev;});
  }
  const id='desk-01',accountId='00201',projectId='00301',materialId='00401',taskId='00501',until=Date.now()+60000;
  const offset=new Date().getUTCHours()<1?8:0;
  const base={accountId,projectId,edition:'standard',expiresAt:until,automatic:false,cooldownSec:0,maxCount:2};
  const budget={...base,kind:'budget',direction:'increase',minFen:1000,maxFen:20000,maxDeltaFen:6000,maxTotalDeltaFen:9000};
  const cfg={id,accountId,anchor:'离线测试',goal:'隔离账本测试',planId:'plan-1',planAiMember:true,timeZone:offset?'Etc/GMT-8':'UTC',
    revision:1,mode:'auto',allowEnable:false,allowPause:false,projectIds:[],automaticProjectIds:[],observedProjectIds:[projectId],policyGeneration:1,
    policyV1:{extraGrants:[budget,{...base,kind:'materialSwitch',materialId,direction:'pause',automatic:true},
      {...base,kind:'premiumRate',taskId,direction:'increase',minRate:'1',maxRate:'20'},
      {...base,kind:'createPremium',direction:'create',templateDigest:'f'.repeat(64)}],
      budgetAllocation:{totalFen:20000,accounts:[{accountId,limitFen:20000}]}}};
  const tick=Math.floor(Date.now()/60000)*60000-60000;
  const packet=(roundId,time,spend,overrides={})=>{
    const local=new Date(time+offset*3600000).toISOString(),updated=local.slice(5,10)+' '+local.slice(11,16)+'更新';
    return {dashboardRevision:1,browserEvidenceDigest:'b'.repeat(64),roundId,reports:[{accountId,day:local.slice(0,10),updated,
      capturedAt:new Date(time+1000).toISOString(),pageUpdates:[{page:1,updated}],projects:[{id:projectId,switchOn:true,spend,pay:1,impr:50,clicks:1,
        budget:100,bid:22,materials:[{id:materialId,switchOn:true}],...overrides}]}],errors:[]};
  };
  const seed=async()=>{await ledger.configure(cfg); await ledger.record(cfg,packet('r1',tick-60000,1));await ledger.record(cfg,packet('r2',tick,2));};
  const req={sessionId:id,key:'original-key',accountId,projectId,kind:'budget',revision:1,roundId:'r2',source:'confirm',
    proposalDigest:'c'.repeat(64),expiresAt:until,expected:10000,target:13000};
  const path=join(dir,'oceanengine-ad-monitor-public','0.2e','sessions.sqlite3');
  const scope={closeId:'batch-key',inventoryRevision:1,revision:2,accountId,projectIds:[projectId],expiresAt:until};
  const s={...cfg,revision:2,closeGrant:scope};const closeReq=(expected=true)=>ledger.closeRequest({sessionId:id,accountId,projectId,
    revision:2,key:'close-op',source:'close',enabled:false,closeGrant:scope},expected);
  return {cfg,budget,seed,req,path,scope,s,closeReq,packet,tick,taskId,materialId};
}
test('关停同步全清单，权限撤销不可复活，非批次旧入口不能扩大权限',async t=>{
  const f=fixture(t);
  assert.equal(typeof ledger.inventory,'function');
  assert.equal(await ledger.inventory(f.cfg),null); assert.equal(existsSync(f.path),false);
  await f.seed(); assert.deepEqual(Object.keys((await ledger.inventory(f.cfg)).projectLimitsFen),[f.req.projectId]);
  await assert.rejects(ledger.closing({...f.s,closeGrant:undefined}));
  await assert.rejects(ledger.closing({...f.s,closeGrant:{...f.scope,projectIds:['00309']}}));
  await ledger.closing(f.s); await ledger.closing(f.s); // restarted worker
  const req=f.closeReq(),ticket=randomUUID();
  await ledger.prepareManaged(req); assert.equal((await ledger.reserveManaged(req,true,ticket)).proceed,true);
  assert.equal(ledger.consumeManaged({...req,closeId:'other-close'},ticket),false);
  await ledger.revokeManaged({id:f.cfg.id,revision:2,closeId:f.scope.closeId});
  assert.equal(ledger.consumeManaged(req,ticket),false); await assert.rejects(ledger.closing(f.s));
  const row=await ledger.inspectManaged(req);assert.equal(row.status,'skipped');assert.equal(row.dispatchedAt,null);
});
test('两种进程共享预算许可与原值，派发只消费一次，撤权仍只读原键核验',async t=>{
  const f=fixture(t); await f.seed();const {req}=f;
  assert.equal(typeof ledger.authorizeManaged,'function');
  for(const bad of [{source:'auto'},{kind:'bid'},{target:20001},{expected:9000},{roundId:'r1'},{accountId:'201'},{projectId:'301'}])
    await assert.rejects(ledger.authorizeManaged({...req,...bad}));
  await ledger.authorizeManaged(req);await ledger.authorizeManaged(req);
  await assert.rejects(ledger.authorizeManaged({...req,target:13100}));
  await ledger.prepareManaged(req); const ticket=randomUUID();
  assert.equal((await ledger.reserveManaged(req,10000,ticket)).proceed,true);
  assert.equal(ledger.consumeManaged({...req,target:13100},ticket),false);
  assert.equal(ledger.consumeManaged(req,ticket),true);assert.equal(ledger.consumeManaged(req,ticket),false);
  await ledger.revokeManaged({id:f.cfg.id,revision:1});
  await ledger.finishManaged(req,{status:'uncertain',note:'离线模拟回执丢失'});
  await ledger.finishManaged(req,{status:'verified',observed:13000,note:'原户原项目独立回读'});
  const row=await ledger.inspectManaged(req);assert.ok(row.dispatchedAt);assert.equal(row.oldValue,'100.00');assert.equal(row.observed,'130.00');
});
test('动作对象和发布开关在最终消费重验，已保留的旧值不因相同轮次写第二次',async t=>{
  const f=fixture(t);await f.seed();
  const r={...f.req,kind:'materialSwitch',expected:true,target:false,materialId:f.materialId,source:'auto',
    assetEvidence:{kind:'materialSwitch',accountId:f.req.accountId,projectId:f.req.projectId,materialId:f.materialId,
      observed:true,enabledCount:null}};
  assert.equal(typeof ledger.authorizeManaged,'function');
  await assert.rejects(ledger.authorizeManaged({...r,materialId:f.taskId}));
  await ledger.authorizeManaged(r); await ledger.prepareManaged(r);
  const ticket=randomUUID();await ledger.reserveManaged(r,true,ticket);
  delete process.env.AI_OCEAN_MANAGED_AUTO;
  assert.equal(ledger.consumeManaged(r,ticket),false);
  process.env.AI_OCEAN_MANAGED_AUTO='materialSwitch.pause';
  assert.equal(ledger.consumeManaged(r,ticket),false,'已拒绝的许可不能在重新放行后复活');
  const old=await ledger.inspectManaged(r);assert.equal(old.status,'skipped');assert.equal(old.dispatchedAt,null);
});
test('预算分配拒绝超额，降低户额度与撤权顺序允许安全收缩',async t=>{
  const f=fixture(t),p=f.cfg.policyV1;
  await assert.rejects(ledger.configure({...f.cfg,policyV1:{...p,budgetAllocation:{totalFen:19999,accounts:p.budgetAllocation.accounts}}}));
  await f.seed();
  const q=await ledger.inventory(f.cfg);
  assert.equal(q.budgetEnvelopeFen,20000);assert.equal(q.allocatedBudgetMaxFen,20000);
  await ledger.configure({...f.cfg,revision:2,policyV1:{extraGrants:[],budgetAllocation:{totalFen:0,accounts:[]}}});
  const limited=await ledger.inventory(f.cfg);assert.deepEqual(limited.projectLimitsFen[f.req.projectId],{});
});

test('较长运行的预留进程与新启动的消费进程使用同一单调时钟',async t=>{
  const {execFile}=await import('node:child_process');
  const {promisify}=await import('node:util');
  const {fileURLToPath}=await import('node:url');
  const f=fixture(t);await f.seed();const q=f.req,ticket=randomUUID();
  await ledger.authorizeManaged(q);await ledger.prepareManaged(q);
  // On older macOS Python the convenience monotonic() clock is process-relative.
  // Make the reserving process older than the fresh consumer before it issues the grant.
  const script="import time,sys,json;time.monotonic_ns();sys.path.insert(0,sys.argv[1]);import ledger;"+
    "time.sleep(1.5);print(json.dumps(ledger.run('reserve',json.loads(sys.argv[2]))))";
  const dir=fileURLToPath(new URL('../src/dashboard/',import.meta.url));
  const result=await promisify(execFile)('python3',['-B','-c',script,dir,JSON.stringify({request:q,ticket,observed:q.expected})]);
  assert.equal(JSON.parse(result.stdout).proceed,true);
  assert.equal(ledger.consumeManaged(q,ticket),true);
});

test('消费进程冷启动超过一秒但仍在原窗口内时，实际校验并永久注销已撤回的许可',async t=>{
  const f=fixture(t);await f.seed();const q=f.req,ticket=randomUUID();
  await ledger.authorizeManaged(q);await ledger.prepareManaged(q);
  const native=execFileSync('python3',['-c','import shutil;print(shutil.which("python3"))'],{encoding:'utf8'}).trim();
  const dir=mkdtempSync(join(tmpdir(),'book-python-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  // Reuse the harness interpreter. No host utilities or external executables are needed.
  writeFileSync(join(dir,'python3'),'#!'+native+'\nimport os,sys,time\ntime.sleep(1.25)\n'+
    'exe='+JSON.stringify(native)+'\nos.execv(exe,[exe,*sys.argv[1:]])\n',{mode:0o700});
  const orig=process.env.PATH,release=process.env.AI_OCEAN_MANAGED_CONFIRM;
  const reserved=await ledger.reserveManaged(q,q.expected,ticket);
  assert.equal(reserved.proceed,true);
  try {
    process.env.PATH=dir+':'+orig;
    delete process.env.AI_OCEAN_MANAGED_CONFIRM;
    assert.equal(ledger.consumeManaged(q,ticket),false);
  } finally {process.env.PATH=orig;process.env.AI_OCEAN_MANAGED_CONFIRM=release;}
  const saved=await ledger.inspectManaged(q);
  assert.equal(saved.status,'skipped');assert.equal(saved.dispatchedAt,null);
  assert.equal(ledger.consumeManaged(q,ticket),false);
});
