import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openDashboard} from '../src/dashboard/store.mjs';
import {Dashboard} from '../src/dashboard/engine.mjs';
import {ledger} from '../src/dashboard/ledger.mjs';
import {setEnabled} from '../src/dashboard/platform.mjs';
import {savePlan} from '../src/dashboard/plans.mjs';
import {PlanShutdown,initPlanShutdown} from '../src/dashboard/plan-shutdown.mjs';

const A='555000100000000000001',B='555000100000000000002',Z='555000100000000000003';
const a=['771','772'],b=['881'];
function fixture(t,{released=true}={}) {
  const root=mkdtempSync(join(tmpdir(),'plan-shutdown-')),id=randomUUID(),at=Date.now(),timer={now:at};
  const old=process.env.AI_OCEAN_PLAN_SHUTDOWN;
  if (released) process.env.AI_OCEAN_PLAN_SHUTDOWN='1';else delete process.env.AI_OCEAN_PLAN_SHUTDOWN;
  const history=new Map([[A,[...a]],[B,[...b]],[Z,[]]]),checks=[],revokes=[];
  let store,engine,shutdown;
  function open() {
    store?.close();store=openDashboard(root,{company:'orgalpha'});initPlanShutdown(store.db);
    engine=new Dashboard({db:store.db,ledger:{
      async inventory(s){return {accountId:s.accountId,revision:7,projectLimitsFen:Object.fromEntries(history.get(s.accountId).map(p=>[p,{}]))};},
      async revokeManaged(r){revokes.push({...r});return {revokedThrough:r.revision};}
    },platform:{},clock:()=>timer.now});
    engine.checkAccounts=async ids=>{checks.push([...ids]);assert.ok(ids.every(x=>[A,B,Z].includes(x)));};
    shutdown=engine.shutdownPlans??=new PlanShutdown(engine);
  }
  open();
  const {db}=store;
  savePlan(db,{id,anchor:'批次夹具',douyinId:'测试',accountIds:[A,B,Z],startsAt:new Date(at-60000).toISOString(),
    endsAt:new Date(at+600000).toISOString(),capturePolicy:'enabledAds'},at-60000);
  for (const [accountId,sid,ids] of [[A,'sa',a],[B,'sb',b],[Z,'sz',[]]]) {
    db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at,applied) VALUES(?,?,?,'running','auto',?,1)").run(sid,JSON.stringify({
      anchor:'批次夹具',goal:'经营目标',planId:id,accountId,company:'orgalpha',planAiMember:true,dualSource:true,stopAtPlanEnd:true,
      sampleSource:'browser',intervalSec:10,timeZone:'Asia/Shanghai',projectIds:ids,allowPause:!!ids.length,allowEnable:false
    }),at-30000,at+30000);
  }
  t.after(()=>{store.close();if (old===undefined) delete process.env.AI_OCEAN_PLAN_SHUTDOWN;else process.env.AI_OCEAN_PLAN_SHUTDOWN=old;
    rmSync(root,{recursive:true,force:true});});
  const form=p=>({expectedRevision:p.revision,digest:p.digest,requestKey:randomUUID(),expiresAt:timer.now+60000,keepReview:false,
    members:[{accountId:A,intent:'close',projectIds:[...a]},{accountId:B,intent:'handoff',projectIds:[]},{accountId:Z,intent:'handoff',projectIds:[]}]});
  return {id,timer,history,checks,revokes,form,open,get db(){return store.db;},get engine(){return engine;},get d(){return shutdown;}};
}

test('未独立放行时保留清单预览，关停不撤权也不入队',async t=>{
  const f=fixture(t,{released:false}),p=await f.d.preview(f.id);
  assert.equal(p.enabled,false);assert.equal(p.members.find(m=>m.accountId===Z).canClose,false);
  await assert.rejects(f.d.submit(f.id,f.form(p)),{status:409});
  assert.equal(f.engine.need('sa').status,'running');assert.equal(f.db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
});

test('新批次只向目录实核关停户一次，明确拒绝不能冻结批次或撤回旧权限',async t=>{
  const f=fixture(t),form=f.form(await f.d.preview(f.id)),calls=[];
  f.engine.checkAccounts=async(ids,options)=>{calls.push([ids,options.fresh]);return options.fresh!==true;};
  await assert.rejects(f.d.submit(f.id,form),{status:403});
  assert.deepEqual(calls,[[[A],true]]);
  assert.equal(f.engine.need('sa').status,'running');assert.equal(f.db.prepare('SELECT count(*) AS n FROM plan_shutdowns').get().n,0);
});

test('当前清单、历史登记和本次确认全量相等才接收；若版本相同但历史新增也必须刷新',async t=>{
  const f=fixture(t),p=await f.d.preview(f.id),form=f.form(p);
  assert.equal(p.members.find(m=>m.accountId===A).canClose,true);
  await assert.rejects(f.d.submit(f.id,{...form,members:[{...form.members[0],projectIds:['771']},...form.members.slice(1)]}),{status:409});
  f.history.get(A).push('779');const next=await f.d.preview(f.id);
  assert.notEqual(next.digest,p.digest);assert.equal(next.members.find(m=>m.accountId===A).canClose,false);
  await assert.rejects(f.d.submit(f.id,form),{status:409});await assert.rejects(f.d.submit(f.id,f.form(next)),{status:409});
  assert.equal(f.engine.need('sa').status,'running');
});

test('原子分流与跨重启同键重放；已交接和零项目户不会取得关停许可',async t=>{
  const f=fixture(t),form=f.form(await f.d.preview(f.id));
  const write=f.db.prepare("INSERT INTO operations(id,sid,at,rev,pid,expected,desired,source,status,note) VALUES(?,'sb',?,1,'881',1,0,'auto',?,?)");
  write.run('old-queued',f.timer.now,'queued','原常规指令');
  const [one,two]=await Promise.all([f.d.submit(f.id,form),f.d.submit(f.id,form)]);
  assert.equal(one.id,two.id);assert.equal(one.status,'processing');assert.equal(one.verifiedStopped,false);
  assert.deepEqual(['sa','sb','sz'].map(id=>f.engine.need(id).status),['closing','ending','ending']);
  assert.equal(f.db.prepare("SELECT status FROM operations WHERE id='old-queued'").get().status,'skipped');
  const rev=f.engine.need('sa').revision;f.open();f.engine.checkAccounts=async()=>{throw Error('目录离线');};
  assert.equal((await f.d.submit(f.id,{...form,members:[...form.members].reverse()})).id,one.id);
  await assert.rejects(f.d.submit(f.id,{...form,expiresAt:form.expiresAt+1}),{status:409});
  assert.equal(f.engine.need('sa').revision,rev);assert.equal(f.d.closeGrant(f.engine.need('sb')),null);
  assert.equal(f.d.active(f.id),true);
});

const prepared=async f=>{
  const form=f.form(await f.d.preview(f.id)),batch=await f.d.submit(f.id,form),s=f.engine.need('sa');
  await f.d.beforeWorker(s,f.engine.shutdown.signal);
  return {form,batch,s,op:{sid:'sa',source:'close',rev:s.revision,pid:'771',desired:0}};
};
const settled=(accountId,projects,at)=>({outcome:'verified_stopped',platformStopVerified:true,pendingActions:[],accounts:[{
  accountId,revision:7,projectCount:projects.length,completeReadback:true,verified:true,freshReadback:true,readbackAfterActions:true,
  readbackAt:new Date(at).toISOString(),pendingProjectIds:[],unlistedProjectIds:[],projectSwitches:Object.fromEntries(projects.map(p=>[p,'off']))
}]});

test('新回读不能抹掉尚未确认归属的旧场外对象，分批看到的对象须一起核对',async t=>{
  const f=fixture(t),{batch,s}=await prepared(f);
  const pack=unlisted=>({accountId:A,revision:7,capturedAt:new Date(f.timer.now).toISOString(),complete:!unlisted.length,
    projects:a.map(id=>({id,switch:'off'})),unlistedProjectIds:unlisted});
  f.d.recordReadback(s,pack(['990']));
  f.timer.now+=1;
  assert.throws(()=>f.d.recordReadback(s,pack(['991'])),/归属/);
  f.timer.now+=1;
  assert.throws(()=>f.d.recordReadback(s,pack([])),/归属/);
  const member=f.d.detail(f.id,batch.requestKey).members[0];
  assert.deepEqual(member.lastReadback.unlistedProjectIds,[]);
  assert.deepEqual(member.unlistedProjectIds,['990','991']);
  assert.throws(()=>f.engine.recordEnd(s,settled(A,a,f.timer.now)),/场外|归属/);
  assert.throws(()=>f.d.scope(f.id,batch.requestKey,{accountId:A,otherProjectIds:['991']}),{status:409});
  f.d.scope(f.id,batch.requestKey,{accountId:A,otherProjectIds:['991','990']});
  f.d.recordReadback(s,pack([]));
  const corrected=f.d.detail(f.id,batch.requestKey).members[0];
  assert.deepEqual(corrected.unlistedProjectIds,[]);assert.deepEqual(corrected.excludedProjectIds,['990','991']);
});

test('已存在的关停批次表补齐归属与未决历史列，重复开库保留冻结批次',async t=>{
  const f=fixture(t),{batch}=await prepared(f);
  for(const column of ['pending_at_end','last_readback','last_unlisted','excluded']) f.db.exec('ALTER TABLE plan_shutdown_members DROP COLUMN '+column);
  f.open();f.open();
  const detail=f.d.detail(f.id,batch.requestKey);assert.equal(detail.id,batch.id);
  assert.deepEqual(detail.members[0].unlistedProjectIds,[]);assert.equal(detail.members[0].pendingAtEnd,null);
});

test('冻结许可逐次复核时限、户、项目与仅关方向；先拿许可后到期、重启都不能新派发',async t=>{
  const f=fixture(t),{form,s,op}=await prepared(f);
  assert.equal(f.d.permission(s,op,f.timer.now).allowed,true);
  for (const change of [{pid:'881'},{desired:1},{rev:1},{sid:'sb'}]) assert.equal(f.d.permission(s,{...op,...change},f.timer.now).allowed,false);
  f.timer.now=form.expiresAt;assert.equal(f.d.permission(s,op,f.timer.now).allowed,false);
  await f.d.beforeWorker(s,f.engine.shutdown.signal);
  f.open();assert.equal(f.engine.need('sa').status,'ending');assert.equal(f.d.permission(s,op,f.timer.now).allowed,false);
  assert.equal(f.d.detail(f.id,form.requestKey).members[0].revocation,'expired');
});

test('撤销先阻止新点击；在途许可未交回时持久化阻断，重启按原键只读核验',async t=>{
  const f=fixture(t),{s,op,batch}=await prepared(f),{promise,resolve}=Promise.withResolvers();
  const sync=Promise.withResolvers();
  f.engine.ledger.revokeManaged=async r=>{sync.resolve();await promise;return {revokedThrough:r.revision};};
  f.db.prepare("INSERT INTO operations(id,sid,at,rev,pid,desired,source,status,note) VALUES('old-key','sa',?,?,'771',0,'close','uncertain','收据中断')").run(f.timer.now,s.revision);
  const withdrawing=f.d.revoke(f.id,batch.requestKey,{accountId:A});await sync.promise;
  assert.equal(f.d.permission(s,op,f.timer.now).allowed,false);
  assert.equal(f.engine.need('sa').status,'ending');resolve();await withdrawing;
  f.open();const recovered=await f.d.recheck(f.id,batch.requestKey,{accountId:A,operationKey:'old-key'});
  assert.equal(recovered.members[0].pending[0].operationKey,'old-key');
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM operations").get().n,1);
  assert.deepEqual(f.d.closeGrant(f.engine.need('sa')).projectIds,a);
});

test('只接受同一冻结户晚于派发的全量证明，另一户交接或登录中断不冒充已关',async t=>{
  const f=fixture(t),form=f.form(await f.d.preview(f.id));form.members[1]={accountId:B,intent:'close',projectIds:b};
  const batch=await f.d.submit(f.id,form);
  const sa=f.engine.need('sa'),sb=f.engine.need('sb');
  await f.d.beforeWorker(sa,f.engine.shutdown.signal);await f.d.beforeWorker(sb,f.engine.shutdown.signal);
  const proof=settled(A,a,f.timer.now);
  for (const invalid of [{...proof,pendingActions:[{}]},settled(B,a,f.timer.now),
    {...proof,accounts:[{...proof.accounts[0],freshReadback:false}]},settled(A,['771'],f.timer.now)]) {
    assert.throws(()=>f.engine.recordEnd(sa,invalid));
  }
  f.db.prepare("INSERT INTO operations(id,sid,at,rev,pid,desired,source,status,note) VALUES('clicked-key','sa',?,?,'771',0,'close','verified','原键已回读')").run(f.timer.now-1,sa.revision);
  f.db.prepare("INSERT INTO operation_events(operation_id,at,phase,status) VALUES('clicked-key',?,'dispatched','dispatched')").run(f.timer.now);
  assert.throws(()=>f.engine.recordEnd(sa,proof));
  f.timer.now+=1000;f.engine.recordEnd(sa,settled(A,a,f.timer.now));
  f.db.prepare("UPDATE shows SET blocked='本户登录失效' WHERE id='sb'").run();f.open();
  let result=f.d.detail(f.id,batch.requestKey);
  assert.equal(result.verifiedStopped,false);assert.equal(result.members[0].verifiedAt,f.timer.now);assert.equal(result.members[1].status,'blocked');
  await f.d.handoff(f.id,batch.requestKey,{accountId:B});
  f.engine.recordEnd(f.engine.need('sb'),{outcome:'handed_off',platformStopVerified:false});
  await f.d.beforeWorker(f.engine.need('sz'),f.engine.shutdown.signal);
  f.engine.recordEnd(f.engine.need('sz'),{outcome:'handed_off',platformStopVerified:false});
  result=f.d.detail(f.id,batch.requestKey);assert.equal(result.status,'partial');assert.equal(result.currentAllOff,null);assert.equal(f.d.active(f.id),false);
});

test('零消耗场外项目必须与本次全量回读完全一致，确认只能排除场外且仅继续核验',async t=>{
  const f=fixture(t),{batch,s}=await prepared(f);
  f.db.prepare("UPDATE shows SET blocked='场外归属待核',unlisted=? WHERE id=?").run('["901","902"]',s.id);
  assert.throws(()=>f.d.scope(f.id,batch.requestKey,{accountId:A,otherProjectIds:['901']}));
  assert.throws(()=>f.d.scope(f.id,batch.requestKey,{accountId:A,otherProjectIds:['771','902']}));
  const view=f.d.scope(f.id,batch.requestKey,{accountId:A,otherProjectIds:['902','901']});
  assert.deepEqual(view.members[0].excludedProjectIds,['901','902']);assert.deepEqual(view.members[0].projectIds,a);assert.equal(view.members[0].readOnly,true);
});

test('交接与撤销户结算临时故障可单户只读重试；B 仍未撤权不阻断 A 的在途屏障',async t=>{
  const f=fixture(t),{batch,s,op}=await prepared(f),signal=f.engine.shutdown.signal,waited=[];
  f.engine.waitForRevokedSubmission=async aid=>{waited.push(aid);if (aid!==A) throw new Error('B 账本离线');};
  const sb=f.engine.need('sb');await f.d.beforeWorker(sb,signal);
  assert.equal(f.d.permission(s,op,f.timer.now).allowed,true);
  assert.ok(waited.includes(B),'应按 B 户独立等待并记录失败');
  f.engine.waitForRevokedSubmission=async()=>{};
  await f.d.beforeWorker(f.engine.need('sz'),signal);
  for (const aid of [B,A]) {
    if (aid===A) await f.d.revoke(f.id,batch.requestKey,{accountId:aid});
    const sid=aid===B?'sb':'sa';
    f.db.prepare("UPDATE shows SET blocked='账本结算临时失败' WHERE id=?").run(sid);
    await f.d.recheck(f.id,batch.requestKey,{accountId:aid});
    assert.equal(f.engine.need(sid).status,'ending');assert.equal(f.engine.need(sid).blocked,null);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
  }
});

test('上报清单版本进入冻结许可；ID 相同的盘点修订不能获得新的本批点击',async t=>{
  const f=fixture(t),{s,op}=await prepared(f);
  assert.equal(f.d.closeGrant(s).inventoryRevision,7);
  const original=f.engine.ledger.inventory;f.engine.ledger.inventory=async x=>({...await original(x),revision:8});
  await f.d.beforeWorker(s,f.engine.shutdown.signal);
  assert.equal(f.d.permission(s,op,f.timer.now).allowed,false);
  assert.match(f.engine.need(s.id).blocked,/清单|版本/);
});

test('旧场次超过预览上限的原键仍完整冻结，按键恢复不必重新发起授权',async t=>{
  const f=fixture(t);
  f.db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES('older',?,?,'stopped','observe',?)")
    .run(JSON.stringify({planId:f.id,accountId:A,projectIds:['777']}),f.timer.now-2000,f.timer.now);
  f.db.prepare("UPDATE shows SET blocked='历史场次有未决原键' WHERE id='older'").run();
  const add=f.db.prepare("INSERT INTO operations(id,sid,at,rev,pid,desired,source,status,note) VALUES(?,'older',?,1,?,0,'manual','uncertain','历史操作')");
  for(let i=0;i<205;i++) add.run('historical-'+i,f.timer.now-1000+i,String(4000+i));
  const p=await f.d.preview(f.id),form=f.form(p),batch=await f.d.submit(f.id,form);
  assert.equal(batch.members[0].pendingAtSubmit.length,205);
  await f.d.recheck(f.id,batch.requestKey,{accountId:A,queue:'switch',operationKey:'historical-0'});
  assert.equal(f.db.prepare("SELECT recovery FROM operations WHERE id='historical-0'").get().recovery,2);
  await f.d.handoff(f.id,batch.requestKey,{accountId:A});f.engine.recordEnd(f.engine.need('sa'),{outcome:'handed_off'});
  assert.equal(f.d.detail(f.id,batch.requestKey).members[0].pendingAtEnd.length,205);
});

test('未决的历史场次与类型化原键可见且仍调度只读恢复',async t=>{
  const f=fixture(t),{s,batch}=await prepared(f);
  f.db.prepare("INSERT INTO shows(id,config,created,status,mode,next_at) VALUES('older',?,?,'stopped','observe',?)")
    .run(JSON.stringify({planId:f.id,accountId:A,projectIds:['777']}),f.timer.now-1000,f.timer.now);
  f.db.prepare("INSERT INTO operations(id,sid,at,rev,pid,desired,source,status,note,recovery) VALUES('old-elsewhere','older',?,1,'777',0,'manual','uncertain','待核',1)").run(f.timer.now);
  const view=f.d.detail(f.id,batch.requestKey).members[0];assert.ok(view.blockers.some(x=>x.operationKey==='old-elsewhere' && x.sid==='older'));
  let read;
  f.engine.platform={async setEnabled(r){read=r;return {status:'verified',observed:false};}};
  await f.d.beforeWorker(s,f.engine.shutdown.signal);
  assert.equal(read.key,'old-elsewhere');assert.equal(read.reconcileOnly,true);
  let options;
  f.engine.managedActions={accountConflict:()=>true,workerStep:async (_signal,opts)=>{options=opts;return false;}};
  await f.d.beforeWorker(s,f.engine.shutdown.signal);assert.deepEqual(options,{accountId:A,reconcileOnly:true});
});

test('最后全量回读及场外归属在转人工、结算和重启后仍跟随原批次',async t=>{
  const f=fixture(t),{batch,s}=await prepared(f),at=f.timer.now;
  const proof={accountId:A,revision:7,capturedAt:new Date(at).toISOString(),complete:false,
    projects:[{id:'771',switch:'off'},{id:'772',switch:'unknown'}],unlistedProjectIds:['996'],evidence:'隔离平台全量回读'};
  f.d.recordReadback(s,proof);
  f.db.prepare("UPDATE shows SET stop_scope='[\"995\"]',unlisted='[\"996\"]',blocked='有场外项目' WHERE id='sa'").run();
  await f.d.handoff(f.id,batch.requestKey,{accountId:A});
  f.engine.recordEnd(f.engine.need('sa'),{outcome:'handed_off',platformStopVerified:false});f.open();
  const m=f.d.detail(f.id,batch.requestKey).members[0];assert.deepEqual(m.lastReadback.projects,proof.projects);
  assert.deepEqual(m.unlistedProjectIds,['996']);assert.deepEqual(m.excludedProjectIds,['995']);assert.equal(m.verifiedAt,null);
});

test('只读全量复核必须明确同意停止后续点击；已结算/交接重试不会增加许可',async t=>{
  const f=fixture(t),{batch,s,op}=await prepared(f);
  await assert.rejects(f.d.recheck(f.id,batch.requestKey,{accountId:A}),{status:409});
  assert.equal(f.d.permission(s,op,f.timer.now).allowed,true);
  await f.d.recheck(f.id,batch.requestKey,{accountId:A,stopDispatch:true});
  assert.equal(f.d.permission(s,op,f.timer.now).allowed,false);assert.equal(f.d.readOnly(s),true);
  assert.deepEqual(f.revokes.at(-1),{id:s.id,revision:s.revision,closeId:batch.id});
});

async function realScene(t,f,{on=true}={}) {
  const sandbox=mkdtempSync(join(tmpdir(),'shutdown-book-')),vars={CODEX_HOME:join(sandbox,'home'),OCEANENGINE_KNOWLEDGE_DB:join(sandbox,'knowledge.sqlite3')};
  for (const [k,v] of Object.entries(vars)) {
    const old=process.env[k];process.env[k]=v;t.after(()=>{if(old===undefined)delete process.env[k];else process.env[k]=old;});
  }
  t.after(()=>rmSync(sandbox,{recursive:true,force:true}));
  const hardware={states:new Map(a.map(id=>[id,on])),clicks:[],proofs:[],unlisted:[],inputs:[]};
  function attach() {
    f.engine.clock=Date.now;f.engine.ledger=ledger.forDashboard(f.db.location());
    f.engine.platform={
      async setEnabled(r) {
        hardware.inputs.push(r);
        const book=f.engine.ledger;
        return setEnabled(r,{book:{...book,async reserveManaged(...args){const reservation=await book.reserveManaged(...args);if (reservation.proceed) await hardware.onReserve?.(r);return reservation;}},useAccount:async(_s,run)=>run(async (action,{projectId})=>{
          assert.equal(r.accountId,A);assert.ok(hardware.states.has(projectId));assert.equal(action,'read');
          await hardware.onRead?.(r);
          return {observed:hardware.states.get(projectId),disabled:false};
        },async({projectId,expected},commit)=>{
          assert.equal(r.accountId,A);assert.equal(expected,true);assert.equal(r.enabled,false);
          if (hardware.states.get(projectId)!==expected) return {clicked:false};
          let clicked=false;
          await commit((expiresAt,validForMs)=>{
            assert.equal(clicked,false);assert.ok(Number.isSafeInteger(expiresAt) && expiresAt<=r.expiresAt);
            assert.ok(Number.isSafeInteger(validForMs) && validForMs>0);
            if (Date.now()>=expiresAt || r.permissionSignal.aborted) return;
            hardware.states.set(projectId,false);hardware.clicks.push([r.key,projectId]);clicked=true;
          },r.permissionSignal);
          return {clicked};
        })});
      },
      async verifyStopped(r) {
        assert.equal(r.accountId,A);assert.equal(r.browserEdition,'zhiqing');const extra=hardware.unlisted.filter(p=>!r.otherProjectIds.includes(p));hardware.proofs.push([...extra]);
        const proof={accountId:A,revision:r.revision,complete:!extra.length,capturedAt:new Date().toISOString(),unlistedProjectIds:extra,
          projects:r.projectIds.map(id=>({id,switch:hardware.states.get(id)?'on':'off'})),evidence:'离线夹具两次全量遍历，包括零消耗项目'};
        await hardware.onVerify?.(r);
        return proof;
      }
    };
  }
  attach();for(const sid of ['sa','sb','sz']) await f.engine.ledger.configure(f.engine.need(sid),f.engine.shutdown.signal);
  return {hardware,attach,async until(check,limit=50) {
    for(let i=0;i<limit&&!check();i++) await f.engine.browserStep(f.engine.shutdown.signal);
    assert.ok(check(),'未达到预期逐户状态：'+JSON.stringify(f.db.prepare('SELECT id,status,blocked FROM shows').all()));
  }};
}

test('真实 Python 最终许可、两个逐项收据、零消耗场外确认和全量核验；重启保留历史成功时刻',async t=>{
  const f=fixture(t),{hardware,attach,until}=await realScene(t,f);hardware.unlisted=['998'];
  const form={...f.form(await f.d.preview(f.id)),expiresAt:Date.now()+300000},one=await f.d.submit(f.id,form);
  await until(()=>f.engine.need('sa').unlistedProjectIds.includes('998'));
  assert.deepEqual(hardware.clicks.map(x=>x[1]).sort(),a,JSON.stringify(f.db.prepare('SELECT pid,status,note FROM operations').all()));
  const grant=f.d.closeGrant(f.engine.need('sa'));assert.equal(grant.inventoryRevision,1);
  for(const r of hardware.inputs) {
    const receipt=await ledger.inspectManaged(ledger.closeRequest(r,true));assert.equal(receipt.status,'verified');assert.ok(receipt.dispatchedAt);
  }
  f.d.scope(f.id,form.requestKey,{accountId:A,otherProjectIds:['998']});
  await until(()=>!f.d.active(f.id));let result=f.d.detail(f.id,form.requestKey);
  assert.equal(result.id,one.id);assert.equal(result.verifiedStopped,true);assert.equal(result.currentAllOff,null);
  const verified=result.members[0];assert.ok(verified.verifiedAt>=result.at);
  assert.deepEqual(verified.excludedProjectIds,['998']);assert.deepEqual(verified.proof.projectSwitches,{'771':'off','772':'off'});
  hardware.states.set('771',true);f.open();attach();
  result=await f.d.submit(f.id,form);assert.equal(result.members[0].verifiedAt,verified.verifiedAt);assert.equal(result.currentAllOff,null);assert.equal(hardware.clicks.length,2);
});

test('同户一项已点击但失去回读，转只读后重启可全量查看剩余开启项目，仍须原键结算',async t=>{
  const f=fixture(t),{hardware,attach,until}=await realScene(t,f);
  const form={...f.form(await f.d.preview(f.id)),expiresAt:Date.now()+300000};
  await f.d.submit(f.id,form);
  hardware.onRead=r=>{
    if (r.projectId===a[0] && hardware.clicks.length>0 && !r.reconcileOnly) throw Error('模拟点击后原指令页面断开');
  };
  const first=()=>f.db.prepare("SELECT id,status FROM operations WHERE sid='sa' AND pid=?").get(a[0]);
  await until(()=>first()?.status==='uncertain');
  const original=first().id;
  await f.d.recheck(f.id,form.requestKey,{accountId:A,stopDispatch:true});
  f.open();attach();
  const book=f.engine.ledger,proofs=[];
  f.engine.ledger={...book,proof(...args){proofs.push(args[1]);return book.proof(...args);}};

  const detail=()=>f.d.detail(f.id,form.requestKey),member=()=>detail().members[0];
  await until(()=>member().lastReadback!==null,18);
  assert.equal(detail().verifiedStopped,false);
  assert.equal(member().pending.find(p=>p.operationKey===original)?.status,'uncertain');
  assert.deepEqual(member().lastReadback.projects,[{id:a[0],switch:'off'},{id:a[1],switch:'on'}]);
  assert.deepEqual(hardware.clicks,[[original,a[0]]]);
  assert.equal(f.db.prepare("SELECT status FROM operations WHERE sid='sa' AND pid=?").get(a[1]).status,'skipped');

  hardware.states.set(a[1],false);
  await f.d.recheck(f.id,form.requestKey,{accountId:A,stopDispatch:true});
  await until(()=>member().lastReadback?.projects.every(p=>p.switch==='off'));
  assert.equal(detail().verifiedStopped,false);
  assert.equal(first().status,'uncertain');
  assert.equal(proofs.length,0,'有未决收据时只保存本地实读，未送账本作为终态证明');

  await f.d.recheck(f.id,form.requestKey,{accountId:A,operationKey:original,queue:'switch'});
  await until(()=>!f.d.active(f.id));
  assert.equal(first().status,'verified');
  assert.equal(proofs.length,1);
  assert.equal(detail().verifiedStopped,true);
  assert.deepEqual(member().proof.projectSwitches,{[a[0]]:'off',[a[1]]:'off'});
  assert.deepEqual(hardware.clicks,[[original,a[0]]]);
});

test('全量回读送达前投放户转归，原关停批次不接收新读数或结案',async t=>{
  const f=fixture(t),{hardware}=await realScene(t,f,{on:false});
  let owned=true;
  f.engine.checkAccounts=async(ids,{fresh})=>{
    assert.deepEqual(ids,[A]);assert.equal(fresh,true);return owned;
  };
  const form={...f.form(await f.d.preview(f.id)),expiresAt:Date.now()+300000};
  await f.d.submit(f.id,form);
  await f.d.recheck(f.id,form.requestKey,{accountId:A,stopDispatch:true});
  const signal=f.engine.shutdown.signal,step=()=>f.engine.browserStep(signal,f.engine.row('sa'));
  await step();
  const entered=Promise.withResolvers(),released=Promise.withResolvers();
  hardware.onVerify=async()=>{entered.resolve();await released.promise;};
  const rejected=assert.rejects(step(),/归属/u);
  await entered.promise;
  owned=false;released.resolve();
  await rejected;
  const result=f.d.detail(f.id,form.requestKey);
  assert.equal(result.verifiedStopped,false);
  assert.equal(result.members[0].lastReadback,null);
  assert.equal(result.members[0].proof,null);
  assert.equal(f.engine.need('sa').status,'closing');
  assert.equal(hardware.clicks.length,0);
});

test('全量回读返回时只读撤权仍在同步，本轮不结算，确认后复查原批次',async t=>{
  const f=fixture(t),{hardware,until}=await realScene(t,f,{on:false});
  const form={...f.form(await f.d.preview(f.id)),expiresAt:Date.now()+300000};
  await f.d.submit(f.id,form);
  const reading=Promise.withResolvers(),reply=Promise.withResolvers(),revoking=Promise.withResolvers(),ack=Promise.withResolvers();
  let entered=false;
  hardware.onVerify=async()=>{
    entered=true;reading.resolve();
    await reply.promise;
  };
  const sweep=until(()=>entered);
  await Promise.race([reading.promise,sweep]);
  const book=f.engine.ledger;
  f.engine.ledger={...book,async revokeManaged(scope,...args){
    if (scope.closeId) {revoking.resolve();await ack.promise;}
    return book.revokeManaged(scope,...args);
  }};
  const stopping=f.d.recheck(f.id,form.requestKey,{accountId:A,stopDispatch:true});
  try {
    await Promise.race([revoking.promise,stopping]);
    reply.resolve();await sweep;
    const member=f.d.detail(f.id,form.requestKey).members[0];
    assert.equal(member.readOnly,true);
    assert.equal(member.lastReadback,null);
    assert.equal(member.verifiedAt,null);
    assert.equal(f.engine.need('sa').status,'closing');
  } finally {
    reply.resolve();ack.resolve();
    await Promise.all([sweep,stopping]);
  }
  hardware.onVerify=null;
  await until(()=>!f.d.active(f.id));
  assert.equal(f.d.detail(f.id,form.requestKey).verifiedStopped,true);
  assert.equal(hardware.proofs.length,2);
  assert.deepEqual(hardware.clicks,[]);
});

test('首次同步就改为只读：账本先结算而公司库中断，重启采纳不可变结算且无新许可',async t=>{
  const f=fixture(t),{hardware,attach,until}=await realScene(t,f,{on:false});
  const form={...f.form(await f.d.preview(f.id)),expiresAt:Date.now()+300000};await f.d.submit(f.id,form);
  await f.d.recheck(f.id,form.requestKey,{accountId:A,stopDispatch:true});
  const real=f.engine.ledger;let crashed=false;
  f.engine.ledger={...real,async end(s,verified,...args) {
    const result=await real.end(s,verified,...args);
    if (verified && !crashed) {crashed=true;throw Error('模拟账本已结算时断电');}return result;
  }};
  await assert.rejects(until(()=>crashed),/模拟账本已结算时断电/);
  assert.equal(f.engine.need('sa').status,'closing');assert.equal(f.db.prepare('SELECT count(*) AS n FROM operations').get().n,0);
  f.open();attach();await until(()=>!f.d.active(f.id));const result=f.d.detail(f.id,form.requestKey);
  assert.equal(result.verifiedStopped,true);assert.equal(hardware.proofs.length,1);assert.equal(hardware.clicks.length,0);
});

test('页面就绪拿到 Python 单次许可后失去户归属仍不得点击；账本及公司库均无已派发事实',async t=>{
  const f=fixture(t),{hardware,until}=await realScene(t,f);
  let owned=true,reserved=0;f.engine.checkAccounts=async()=>{if (!owned) throw new Error('本户归属已撤');};
  const form={...f.form(await f.d.preview(f.id)),expiresAt:Date.now()+300000};await f.d.submit(f.id,form);
  hardware.onReserve=async()=>{reserved++;owned=false;};
  await until(()=>f.db.prepare("SELECT 1 FROM operations WHERE sid='sa' AND status='skipped'").get());
  assert.equal(reserved,1,JSON.stringify(f.db.prepare('SELECT pid,status,note FROM operations').all()));assert.deepEqual(hardware.clicks,[]);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM operation_events WHERE phase='dispatched'").get().n,0);
  const req=hardware.inputs[0],receipt=await ledger.inspectManaged(ledger.closeRequest(req,true));
  assert.ok(receipt);assert.equal(receipt.dispatchedAt,null);assert.equal(receipt.status,'skipped');
  assert.equal(f.d.detail(f.id,form.requestKey).verifiedStopped,false);
});

test('账本拒收含场外对象的回读，随后交接也保留尚未完成归属确认的对象',async t=>{
  const f=fixture(t),{batch,s}=await prepared(f);
  const proof={accountId:A,revision:7,capturedAt:new Date(f.timer.now).toISOString(),complete:false,
    projects:a.map(id=>({id,switch:'off'})),unlistedProjectIds:['990']};
  f.d.recordReadback(s,proof);
  // Python rejected the packet before engine could set shows.unlisted.
  await f.d.handoff(f.id,batch.requestKey,{accountId:A});f.engine.recordEnd(f.engine.need('sa'),{outcome:'handed_off',platformStopVerified:false});
  assert.deepEqual(f.d.detail(f.id,batch.requestKey).members[0].unlistedProjectIds,['990']);
});

test('后户快照写入失败时整批原子回滚；相同确认重新提交只出现一个批次',async t=>{
  const f=fixture(t),p=await f.d.preview(f.id),form=f.form(p);
  f.db.exec(`CREATE TRIGGER reject_shutdown_member BEFORE INSERT ON plan_shutdown_members WHEN NEW.account_id='${B}'
    BEGIN SELECT RAISE(ABORT,'离线模拟磁盘拒绝');END`);
  await assert.rejects(f.d.submit(f.id,form),/离线模拟磁盘拒绝/);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM plan_shutdowns').get().n,0);
  assert.deepEqual(['sa','sb','sz'].map(id=>[f.engine.need(id).status,f.engine.need(id).revision]),[['running',1],['running',1],['running',1]]);
  const after=await f.d.preview(f.id);assert.equal(after.digest,p.digest);assert.equal(after.revision,p.revision);
  f.db.exec('DROP TRIGGER reject_shutdown_member');
  assert.ok((await f.d.submit(f.id,form)).id);assert.equal(f.db.prepare('SELECT count(*) AS n FROM plan_shutdowns').get().n,1);
});
