import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {deletePlan,getPlan,savePlan,updatePlan} from '../src/dashboard/plans.mjs';
import {ensureScheduledInventory,readScheduledTaskEvidence,scheduledInventory} from '../src/dashboard/scheduled-inventory.mjs';
import {readPremiumImpact} from '../src/dashboard/premium-actions.mjs';
import {normalizeTargetInventory} from '../src/dashboard/target-inventory.mjs';
import {openDashboard} from '../src/dashboard/store.mjs';

const company='orgbravo',interval=10_000;
const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
function packet(accountId,startedAt,readAt,patch={}) {
  return {source:'oceanengine-browser',edition:'zhiqing',accountId,startedAt,readAt,statDate:day.format(readAt),
    projectCount:2,targetTaskCount:3,projectComplete:true,targetTaskComplete:true,complete:true,...patch};
}
function gate() {
  const entered=Promise.withResolvers(),held=Promise.withResolvers();
  return {entered:entered.promise,release:held.resolve,async wait(signal) {
    entered.resolve(signal);
    const abort=()=>held.reject(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    try {signal.throwIfAborted();await held.promise;} finally {signal.removeEventListener('abort',abort);}
  }};
}
function fixture(t,{windowsSql,setup}={}) {
  const dir=mkdtempSync(join(tmpdir(),'browser-inventory-'));
  const f={now:Date.parse('2026-12-04T02:00:00Z'),calls:[],checks:[],check(){},
    capture:({accountId},start)=>packet(accountId,start,f.now)};
  function open() {
    f.store=openDashboard(dir,{company}); f.db=f.store.db;
    ensureScheduledInventory(f.db); setup?.(f.db);
    f.worker=scheduledInventory(f.db,{clock:()=>f.now,windowsSql,
      checkAccounts(ids,{signal}) {f.checks.push([...ids]);signal.throwIfAborted();return f.check(ids,signal);},
      captureInventory(request) {
        assert.equal(request.timeZone,'Asia/Shanghai');
        f.calls.push(request.accountId);return f.capture(request,f.now);
      },
      confirmedRevocation:async error=>error?.code==='ACCOUNT_NOT_AUTHORIZED',
      onRevoke(id,at) {
        f.db.prepare(`INSERT INTO plan_capture_revocations(account_id,generation,revoked_at) VALUES(?,1,?)
          ON CONFLICT(account_id) DO UPDATE SET generation=generation+1,revoked_at=excluded.revoked_at`).run(id,at);
      },
    });
  }
  open();
  f.reopen=async()=>{await f.worker.close();f.store.close();open();};
  f.add=(ids,start=f.now,end=f.now+86_400_000,autoCollect=true)=>savePlan(f.db,{id:randomUUID(),company,
    anchor:'离线测试',douyinId:'fixture',accountIds:ids,startsAt:new Date(start).toISOString(),endsAt:new Date(end).toISOString(),autoCollect});
  f.view=(p,id=p.accountIds[0])=>{
    const plan=getPlan(f.db,p.id);
    return f.worker.enrich([{...plan,scheduledCapture:{enabled:plan.autoCollect,
      accounts:plan.autoCollect?plan.accountIds.map(accountId=>({accountId})):[]}}])[0].scheduledCapture.accounts.find(a=>a.accountId===id)?.browserInventory;
  };
  t.after(async()=>{await f.worker.close();f.store.close();rmSync(dir,{recursive:true,force:true});});
  return f;
}

const taskSettings={pricingMode:'percent',rate:'5',parentBidFen:10000,taskBidFen:10500,
  audience:{regions:[],genders:['女'],ages:[]},budget:{mode:'unlimited',amountFen:null}};
function detailed({accountId},at) {
  const list=total=>({total,pageSize:10,pagesRead:1,complete:true,issue:null});
  const scope={accountId,startedAt:at,statDate:day.format(at)};
  const row={id:'0007',projectId:'001',name:'零消耗任务',status:'未生效',enabled:false,page:1};
  const detail={accountId,projectId:'001',taskId:'0007',name:row.name,enabled:false,status:row.status,...taskSettings};
  return normalizeTargetInventory({...scope,readAt:at,projectEvidence:list(2),projects:[
    {id:'001',page:1,targetTaskEvidence:list(1),targetTasks:[{...row,detail}]},
    {id:'002',page:1,targetTaskEvidence:list(0),targetTasks:[]},
  ]},scope,at);
}
const evidence=(f,p,options={})=>readScheduledTaskEvidence(f.db,{planId:p.id,accountId:'11',now:f.now,...options});

test('排期跨重启只保留最近两次连续明细，真实零任务可证，聚合盘点和 GET 不携带详情',async t=>{
  const f=fixture(t),begin=f.now,p=f.add(['11']);
  f.capture=(r,at)=>{
    const point=detailed(r,at);
    point.projects[0].targetTasks[0].detail.debug='secret-detail';
    return point;
  };
  for (let i=0;i<3;i++) {f.now=begin+i*interval;await f.worker.tick();}
  await f.reopen();
  const snapshots=evidence(f,p);
  assert.deepEqual(snapshots.map(s=>s.readAt),[begin+interval,begin+2*interval]);
  assert.deepEqual(snapshots[1].projects,[{id:'001',page:1,continuityFrom:begin,targetTaskComplete:true,targetTaskCount:1,targetTasks:[
    {id:'0007',projectId:'001',page:1,enabled:false,status:'未生效',name:'零消耗任务',detail:taskSettings}]},
    {id:'002',page:1,continuityFrom:begin,targetTaskComplete:true,targetTaskCount:0,targetTasks:[]}]);
  assert.deepEqual(evidence(f,p,{projectId:'002'})[1].projects,[snapshots[1].projects[1]]);
  const impact=projectId=>readPremiumImpact(f.db,{planId:p.id,accountId:'11',projectId,now:f.now},10000);
  assert.equal(impact('001').tasks[0].rate,'5');assert.equal(impact('001').tasks[0].enabled,false);
  assert.equal(impact('002').complete,true);assert.deepEqual(impact('002').tasks,[]);
  assert.equal(impact('003').complete,false);
  for (const options of [{accountId:'22'},{planId:randomUUID()},{now:begin-1},{now:f.now+360001}]) {
    assert.deepEqual(evidence(f,p,options),[]);
  }
  assert.equal(f.view(p).unitCount,3);
  assert.doesNotMatch(JSON.stringify(f.view(p)),/projects|零消耗任务|secret-detail/u);
  const summary=f.db.prepare('SELECT snapshot FROM plan_browser_receipts').get().snapshot;
  assert.doesNotMatch(summary,/projects|零消耗任务|secret-detail/u);
  const retained=f.db.prepare('SELECT * FROM plan_browser_task_evidence').all();
  assert.ok(retained.length<=2);
  assert.doesNotMatch(JSON.stringify(retained),/secret-detail/u);
});

test('失败、中断、缺页、重复归属和纯计数都打断详情连续性，不能借旧回执或把缺明细冒充零任务',async t=>{
  const f=fixture(t),p=f.add(['11']);
  const next=async capture=>{f.capture=capture;f.now=f.view(p).nextAt;await f.worker.tick();};
  await next(detailed);await next(detailed);
  for (const bad of [
    ()=>{throw Error('网络异常');},
    (r,at)=>packet(r.accountId,at,at,{projectCount:1,targetTaskCount:0}),
    (r,at)=>({...detailed(r,at),complete:false,targetTaskComplete:false,unitCount:null}),
    (r,at)=>{const v=detailed(r,at);v.projects[1].targetTaskEvidence.complete=false;return v;},
    (r,at)=>{const v=detailed(r,at);v.projects[0].targetTasks=[];return v;},
    (r,at)=>{const v=detailed(r,at);v.evidence.detailScopeIssue='清单变化';return v;},
    (r,at)=>{const v=detailed(r,at);v.projects[1].targetTaskEvidence.total=1;v.projects[1].targetTaskCount=1;
      v.projects[1].targetTasks=[{...v.projects[0].targetTasks[0],projectId:'002'}];
      return {...v,targetTaskCount:2,knownUnitCount:4,unitCount:4};},
  ]) {
    await next(bad);assert.deepEqual(evidence(f,p),[]);
    await next(detailed);assert.deepEqual(evidence(f,p).map(s=>s.readAt),[f.now]);
    assert.deepEqual(evidence(f,p)[0].projects.map(x=>x.continuityFrom),[f.now,f.now]);
    await next(detailed);assert.equal(evidence(f,p).length,2);
  }
  f.db.exec("UPDATE plan_browser_receipts SET status='reading'");
  await f.reopen();assert.deepEqual(evidence(f,p),[]);
  await next(detailed);assert.equal(evidence(f,p).length,1);
});

test('按父项目延续完整清单的实测起点，换页不重置，改回、缺详情、超期都从本轮重新起算',async t=>{
  const f=fixture(t),begin=f.now,p=f.add(['11']);
  const next=async mutate=>{
    f.capture=(r,at)=>{
      const v=detailed(r,at),project=v.projects[0],a=project.targetTasks[0];
      project.targetTasks.push({...a,id:'0008',page:2});project.targetTaskCount=2;
      project.targetTaskEvidence={total:2,pageSize:1,pagesRead:2,complete:true};
      v.targetTaskCount=2;v.knownUnitCount=v.unitCount=4;
      mutate?.(project,a);
      return v;
    };
    await f.worker.tick();
    return evidence(f,p).at(-1).projects.map(x=>x.continuityFrom);
  };
  assert.deepEqual(await next(),[begin,begin]);
  f.now+=interval;
  assert.deepEqual(await next((project,a)=>{project.targetTasks.reverse();project.targetTasks[0].page=1;a.page=2;}),[begin,begin]);
  for (const change of [
    t=>{t.enabled=true;},t=>{t.status='进行中';},t=>{t.name='改名';},
    t=>{t.detail={...taskSettings,parentBidFen:12000,taskBidFen:12600};},
    t=>{t.detail={...taskSettings,rate:'6',taskBidFen:10600};},
    t=>{t.detail={...taskSettings,pricingMode:'absolute',rate:null};},
    t=>{t.detail={...taskSettings,audience:{regions:['江苏'],genders:[],ages:[]}};},
    t=>{t.detail={...taskSettings,budget:{mode:'limited',amountFen:20000}};},
    t=>{t.detail=null;},t=>{t.id='009';},
  ]) {
    f.now+=interval;assert.deepEqual(await next((_p,a)=>change(a)),[f.now,begin]);
    f.now+=interval;assert.deepEqual(await next(),[f.now,begin]);
    const restored=f.now;
    f.now+=interval;assert.deepEqual(await next(),[restored,begin]);
  }
  f.now+=360001;
  assert.deepEqual(await next(),[f.now,f.now]);
});

test('从真实完成时刻计算调度间隔，容许正常唤醒抖动；漏掉多轮后同值恢复也要重新取证',async t=>{
  const f=fixture(t),begin=f.now,p=f.add(['11']);
  f.capture=detailed;await f.worker.tick();
  f.now+=interval+1300;
  f.capture=(r,at)=>{
    const point=detailed(r,at);
    f.now+=45_000; // Completion includes the post-read account check.
    return point;
  };
  await f.worker.tick();
  f.now+=interval+2100;f.capture=detailed;await f.worker.tick();
  assert.deepEqual(evidence(f,p).at(-1).projects.map(x=>x.continuityFrom),[begin,begin]);
  f.now+=120_000;
  assert.deepEqual(evidence(f,p),[],'漏读发生后、下一轮尚未领取时，旧回执也不能用于签发动作');
  const held=gate();
  f.capture=async(r,at)=>{await held.wait(r.signal);return detailed(r,at);};
  const collecting=f.worker.tick();
  await held.entered;
  const whileReading=evidence(f,p);
  held.release();await collecting;
  assert.deepEqual(whileReading,[]);
  const restored=f.now;
  assert.deepEqual(evidence(f,p).map(x=>x.readAt),[restored]);
  assert.deepEqual(evidence(f,p)[0].projects.map(x=>x.continuityFrom),[restored,restored]);
  f.now+=interval;f.capture=detailed;await f.worker.tick();
  assert.equal(evidence(f,p).length,2);
  assert.deepEqual(evidence(f,p)[1].projects.map(x=>x.continuityFrom),[restored,restored]);
});

test('来源冲突或超出存储上限的任务数据不能截成可用于出价的完整清单',async t=>{
  const f=fixture(t),p=f.add(['11']);
  f.capture=(r,at)=>{
    const v=detailed(r,at);Object.assign(v.projects[0].targetTasks[0].detail,{accountId:'22',materialId:'0007'});
    return v;
  };
  await f.worker.tick();
  assert.equal(evidence(f,p)[0].projects[0].targetTasks[0].detail,null);
  f.now+=interval;
  f.capture=(r,at)=>{
    const v=detailed(r,at),project=v.projects[0],row=project.targetTasks[0];
    project.targetTasks=Array.from({length:3000},(_,i)=>({...row,id:String(i+1)}));
    project.targetTaskCount=3000;project.targetTaskEvidence={total:3000,pageSize:3000,pagesRead:1,complete:true};
    return {...v,targetTaskCount:3000,unitCount:3002,knownUnitCount:3002};
  };
  await f.worker.tick();
  assert.equal(f.view(p).unitCount,3002);assert.deepEqual(evidence(f,p),[]);
});

test('仅某条详情未核实时保留该条未知，连续两次不会跨过缺失详情取更旧值',async t=>{
  const f=fixture(t),p=f.add(['11']);
  f.capture=detailed;await f.worker.tick();
  f.now+=interval;
  f.capture=(r,at)=>{const v=detailed(r,at);v.projects[0].targetTasks[0].detail={...taskSettings,rate:'5%'};return v;};
  await f.worker.tick();
  assert.equal(f.view(p).complete,true);assert.equal(evidence(f,p).at(-1).projects[0].targetTasks[0].detail,null);
  f.now+=interval;f.capture=detailed;await f.worker.tick();
  assert.deepEqual(evidence(f,p).map(s=>s.projects[0].targetTasks[0].detail),[null,taskSettings]);
});

test('更换排期绑定、目录失联、撤权或跨日后旧任务证据立即失效，其他未变排期独立保留',async t=>{
  const f=fixture(t),p=f.add(['11']),other=f.add(['11']);
  f.capture=detailed;await f.worker.tick();f.now+=interval;await f.worker.tick();
  let edited=updatePlan(f.db,p.id,{...p,accountIds:['22']});
  edited=updatePlan(f.db,p.id,{...edited,accountIds:['11']});
  assert.deepEqual(evidence(f,edited),[]);assert.equal(evidence(f,other).length,2);
  f.now+=interval;await f.worker.tick();assert.equal(evidence(f,edited).length,1);
  f.db.prepare("UPDATE plan_capture_jobs SET auth_state='unverified',auth_after=? WHERE plan_id=?").run(f.now,other.id);
  assert.deepEqual(evidence(f,other),[]);
  f.db.prepare('UPDATE plan_capture_jobs SET auth_state=NULL WHERE plan_id=?').run(other.id);
  assert.deepEqual(evidence(f,other),[]);
  f.now+=interval;await f.worker.tick();assert.equal(evidence(f,other).length,1);
  f.db.prepare('INSERT INTO plan_capture_revocations VALUES(?,?,?)').run('11',1,f.now);
  assert.deepEqual(evidence(f,other),[]);assert.deepEqual(evidence(f,edited),[]);
  const afterMidnight=Date.parse('2026-12-04T16:00:01Z');
  f.now=afterMidnight-2*interval;
  const fresh=f.add(['11']);
  await f.worker.tick();f.now+=interval;await f.worker.tick();
  assert.equal(evidence(f,fresh).length,2);
  f.now=afterMidnight;assert.deepEqual(evidence(f,fresh),[]);
  await f.worker.tick();assert.equal(evidence(f,fresh).length,1);
});

test('同户重叠排期共享一轮盘点，按完成后十秒再次读取；重启保留盘点和下一次读取时间',async t=>{
  const f=fixture(t),begin=f.now, a=f.add(['11']), b=f.add(['11']), short=f.add(['11'],begin,begin+5000);
  const optOut=f.add(['22'],begin,begin+60_000,false),past=f.add(['33'],begin-60_000,begin),future=f.add(['44'],begin+60_000);
  const held=gate();
  f.capture=async({accountId,signal},startedAt)=>{await held.wait(signal);return packet(accountId,startedAt,f.now);};
  const collecting=f.worker.tick();
  const signal=await held.entered;
  assert.equal(f.view(a).status,'reading');assert.equal(f.view(a).nextAt,null);
  f.now+=15_000;
  const secondTick=f.worker.tick();
  assert.equal(signal.aborted,false);assert.deepEqual(f.calls,['11']);
  held.release();await Promise.all([collecting,secondTick]);
  const receivedAt=f.now;
  for (const plan of [a,b]) {
    const r=f.view(plan);
    assert.deepEqual([r.source,r.edition,r.planId,r.accountId,r.startedAt,r.readAt,r.statDate,r.completedAt,r.nextAt],
      ['oceanengine-browser','zhiqing',plan.id,'11',begin,receivedAt,day.format(receivedAt),receivedAt,receivedAt+interval]);
    assert.deepEqual([r.status,r.projectCount,r.targetTaskCount,r.unitCount,r.knownUnitCount,r.complete],['ok',2,3,5,5,true]);
  }
  assert.equal(f.view(short).readAt,null);assert.equal(f.view(optOut),undefined);
  assert.equal(f.view(past).nextAt,null);assert.equal(f.view(future).nextAt,begin+60_000);
  assert.deepEqual(f.checks,[['11'],['11']]);
  await f.reopen();f.now=receivedAt+interval-1;await f.worker.tick();
  assert.equal(f.view(a).readAt,receivedAt);assert.equal(f.calls.length,1);
  f.capture=({accountId},start)=>packet(accountId,start,f.now,{projectCount:0,targetTaskCount:0});
  f.now++;await f.worker.tick();
  assert.deepEqual(f.calls,['11','11']);assert.equal(f.view(a).unitCount,0);assert.equal(f.view(a).readAt,f.now);
});

test('不完整盘点给出分项下限；无效、缺项或失败的后续回执保留真实证据时间',async t=>{
  const f=fixture(t), p=f.add(['11']);
  f.capture=(r,start)=>packet(r.accountId,start,f.now,{targetTaskCount:null,targetTaskComplete:false,complete:false});
  await f.worker.tick();const saved=f.view(p);
  assert.deepEqual([saved.status,saved.projectComplete,saved.targetTaskComplete,saved.projectCount,saved.targetTaskCount,
    saved.unitCount,saved.knownUnitCount],['partial',true,false,2,null,null,2]);
  const wrong=[{source:'oceanengine-api'},{edition:'marketing'},{accountId:'22'},{company:'orgalpha'},
    {statDate:'2026-12-03'},{startedAt:1},{readAt:Number.MAX_SAFE_INTEGER},{projectCount:1.5},{targetTaskCount:-1},
    {complete:true,targetTaskCount:null},{projectCount:0},{knownUnitCount:999},{premiumMaterialCount:1}];
  for (const patch of wrong) {
    f.now=f.view(p).nextAt;
    f.capture=(r,start)=>packet(r.accountId,start,f.now,patch);
    await f.worker.tick();const view=f.view(p);
    assert.equal(view.errorCode,'invalid',JSON.stringify(patch));assert.equal(view.status,'error');
    assert.equal(view.readAt,saved.readAt);assert.equal(view.projectCount,saved.projectCount);assert.equal(view.attemptedAt,f.now);
    assert.ok(view.nextAt>=f.now+2*interval);
  }
  f.now=f.view(p).nextAt;
  f.capture=(r,start)=>packet(r.accountId,start,f.now,{complete:false,projectComplete:false,targetTaskComplete:false,
    projectCount:null,targetTaskCount:null});
  await f.worker.tick();assert.equal(f.view(p).errorCode,'error');assert.equal(f.view(p).readAt,saved.readAt);
  f.now=f.view(p).nextAt;f.capture=()=>{throw Error('sensitive-upstream-detail');};
  await f.worker.tick();assert.equal(f.view(p).readAt,saved.readAt);assert.doesNotMatch(f.view(p).error,/sensitive/u);
});

test('在途撤权同时隔离本户历史盘点，目录故障待重新核实，获新授权的排期重新实测',async t=>{
  const f=fixture(t),p=f.add(['11']), archived=f.add(['11'],f.now,f.now+12_000);
  await f.worker.tick();assert.equal(f.view(archived).unitCount,5);
  f.now+=interval;let n=0;
  f.check=()=>{if (++n===2) throw Object.assign(Error('目录未能核实'),{status:503});};
  await f.worker.tick();assert.equal(f.view(p).status,'authUnavailable');assert.equal(f.view(p).readAt,null);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM plan_capture_revocations').get().n,0);
  f.now=f.view(p).nextAt;f.check=()=>{};
  await f.worker.tick();assert.equal(f.view(p).unitCount,5);assert.equal(f.view(archived).readAt,null);
  const held=gate();
  f.capture=async(r,start)=>{await held.wait(r.signal);return packet(r.accountId,start,f.now);};
  f.now+=interval;const read=f.worker.tick();await held.entered;
  f.check=()=>{throw Object.assign(Error('已转移公司'),{status:403,code:'ACCOUNT_NOT_AUTHORIZED'});};
  held.release();await read;
  for (const plan of [archived,p]) {
    const view=f.view(plan);assert.equal(view.status,'forbidden');assert.equal(view.readAt,null);assert.equal(view.nextAt,null);
  }
  const grant=f.db.prepare("SELECT generation FROM plan_capture_revocations WHERE account_id='11'");
  assert.equal(grant.get().generation,1);
  const previous=f.calls.length;
  await f.reopen();f.now+=interval;await f.worker.tick();assert.equal(f.calls.length,previous);
  const fresh=f.add(['11']);f.check=()=>{};f.capture=(r,start)=>packet(r.accountId,start,f.now);
  await f.worker.tick();assert.equal(f.view(fresh).unitCount,5);assert.equal(f.view(p).readAt,null);
  assert.equal(f.db.prepare("SELECT generation FROM plan_capture_revocations WHERE account_id='11'").get().generation,1);
  f.db.prepare("UPDATE plan_capture_jobs SET auth_state='unverified',auth_after=? WHERE plan_id=?").run(f.now,fresh.id);
  f.now+=interval;await f.worker.tick();assert.equal(f.view(fresh).readAt,null);assert.equal(f.calls.length,previous+1);
});

test('编辑移除又加回的户不会收到旧在途回执；最后一个订阅取消后停止浏览器',async t=>{
  const f=fixture(t),a=f.add(['11']),shared=f.add(['11']);
  f.db.prepare('UPDATE plan_capture_jobs SET attempted_at=? WHERE plan_id=?').run(f.now-1,a.id);
  const hold=gate();
  f.capture=async(r,start)=>{await hold.wait(r.signal);return packet(r.accountId,start,f.now);};
  const first=f.worker.tick(),signal=await hold.entered;
  let edited=updatePlan(f.db,a.id,{...a,accountIds:['22']});f.worker.cancelUnusedRead();
  assert.equal(signal.aborted,false);
  edited=updatePlan(f.db,a.id,{...edited,accountIds:['11']});f.worker.cancelUnusedRead();
  hold.release();await first;
  assert.equal(f.view(edited).readAt,null);assert.equal(f.view(shared).unitCount,5);
  const last=gate();f.capture=async(r,start)=>{await last.wait(r.signal);return packet(r.accountId,start,f.now);};
  f.now+=interval;const second=f.worker.tick(),lastSignal=await last.entered;
  deletePlan(f.db,a.id,{revision:edited.revision});f.worker.cancelUnusedRead();assert.equal(lastSignal.aborted,false);
  deletePlan(f.db,shared.id,{revision:shared.revision});f.worker.cancelUnusedRead();assert.equal(lastSignal.aborted,true);
  await second;f.now+=interval;await f.worker.tick();assert.deepEqual(f.calls,['11','11']);
});

test('多个时窗重叠仍只投递一次，明确 opt-out 和其他户的过期窗口不触发后台读取',async t=>{
  const f=fixture(t,{windowsSql:'SELECT plan_id,account_id,starts_at,ends_at FROM fixture_windows',
    setup:db=>db.exec('CREATE TABLE IF NOT EXISTS fixture_windows(plan_id TEXT,account_id TEXT,starts_at INTEGER,ends_at INTEGER)')});
  const p=f.add(['11'],f.now+60_000), off=f.add(['22'],f.now,f.now+60_000,false), ended=f.add(['33'],f.now-60_000,f.now-1000);
  const window=f.db.prepare('INSERT INTO fixture_windows VALUES(?,?,?,?)');
  for (let i=0;i<2;i++) window.run(p.id,'11',f.now-1000*i,f.now+20_000+i);
  window.run(p.id,'99',f.now,f.now+20_000);window.run(off.id,'22',f.now,f.now+20_000);window.run(ended.id,'33',f.now-60_000,f.now-1000);
  await f.worker.tick();assert.deepEqual(f.calls,['11']);assert.equal(f.view(p).readAt,f.now);
  const measured=f.now;f.now+=30_000;await f.worker.tick();
  assert.equal(f.view(p).nextAt,null);assert.equal(f.view(p).readAt,measured);assert.deepEqual(f.calls,['11']);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM plan_browser_receipts').get().n,1);
});

test('慢户盘点占用独立槽位，浏览器限频只限制其 worker，并跨重启保留',async t=>{
  const f=fixture(t),p=f.add(['11','22','33']);
  const held=gate();f.capture=async(r,start)=>{
    if (r.accountId==='11') await held.wait(r.signal);
    if (r.accountId==='33') throw Object.assign(Error('限频'),{status:429,retryAfter:75});
    return packet(r.accountId,start,f.now);
  };
  const slow=f.worker.tick();await held.entered;await nextTurn();assert.equal(f.view(p,'22').unitCount,5);
  const peer=f.worker.tick();await nextTurn();assert.equal(f.view(p,'33').errorCode,'limited');
  held.release();await Promise.all([peer,slow]);assert.equal(f.view(p).nextAt,f.now+75_000);
  assert.equal(f.db.prepare("SELECT next_at FROM plan_capture_limits WHERE scope='*'").get(),undefined);
  await f.reopen();f.now+=74_999;await f.worker.tick();assert.deepEqual(f.calls,['11','22','33']);
  f.now++;await f.worker.tick();assert.equal(f.calls.length,5);
});
