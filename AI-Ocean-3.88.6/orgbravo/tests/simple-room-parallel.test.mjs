import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {inventoryDay} from '../src/dashboard/target-inventory.mjs';
import {createRoomBrowserReader,runRoomBrowserRead} from '../src/simple/room-browser-read.mjs';
import {openRoomBrowser,readRoomBrowserBinding,roomBrowserBindingPath,withRoomBrowser} from '../src/simple/room-browser-space.mjs';

const scope={anchorId:'offline-parallel',anchor:'合成主播',company:'orgalpha',accountId:'9000000000000042'};
const fixedTime=Date.parse('2026-12-09T12:00:00+08:00');
const request={...scope,statDate:inventoryDay(fixedTime),fullData:true,positiveSpendOnly:true,includeFunnel:false,
  includePayments:false,includeMaterialPayments:true,allowApproximateMaterials:true};
const room={spaceId:42,profileId:'synthetic-profile',pageTargets:{smart:'p1-target',legacy:'p2-target'},restoreBeforeLegacy:false};
const clock=()=>fixedTime;
const receipt=(operation,patch={})=>{
  const {accountId,company,statDate}=request;
  const full={fullData:true,spendFilterMinFen:10};
  const data={prepare:{statDate,room},restore:{statDate},inventory:{statDate,complete:true,projects:[]},
    smart:{...full,day:statDate,projects:[]},legacy:{...full,edition:'旧版',date:statDate,totalCount:0,units:[]}};
  return {accountId,company,...data[operation],...patch};
};

test('盘点、智擎和标准并发，智擎等待验权，预览不等待标准版', {timeout:4000},async()=>{
  const authorize=Promise.withResolvers(), preview=Promise.withResolvers();
  const waiting=Object.fromEntries(['inventory','smart','legacy'].map(key=>[key,Promise.withResolvers()]));
  const started=Object.fromEntries(['inventory','smart','legacy'].map(key=>[key,Promise.withResolvers()]));
  const events=[], lease={}, binding={};
  let held=false, roundSignal;
  const reader=createRoomBrowserReader({clock,
    async withBrowser(input,run,options) {
      events.push('lease');
      assert.equal(options.allowIndependentRead,true);
      roundSignal=input.signal;
      held=true;
      try { return await run(binding,lease); }
      finally { held=false; }
    },
    async captureSeparateInventory(input,accountLease,options) {
      const {profileId,inventoryBindingProfileId,signal}=options;
      assert.equal(accountLease,lease);
      assert.equal(profileId,room.profileId);
      assert.equal(Object.hasOwn(options,'inventoryBindingProfileId'),true);
      assert.equal(inventoryBindingProfileId,undefined);
      assert.equal(signal,roundSignal);
      assert.equal(input.readPartialDetails,true);
      assert.equal(input.statDate,request.statDate);
      events.push('inventory');
      started.inventory.resolve();
      await waiting.inventory.promise;
      return receipt('inventory');
    },
    async runProgram(worker,args,signal) {
      assert.equal(worker,binding);
      assert.equal(signal,roundSignal);
      assert.equal(held,true);
      const {operation}=args;
      events.push(operation);
      if (operation==='prepare') return receipt(operation);
      assert.deepEqual(args.room,room);
      for (const key of ['fullData','positiveSpendOnly','includeFunnel','includePayments','includeMaterialPayments','allowApproximateMaterials']) {
        assert.equal(args[key],request[key]);
      }
      started[operation].resolve();
      await waiting[operation].promise;
      return receipt(operation);
    }
  });
  const result=reader.captureRoomRound(request,{beforeSmart:async()=>{
    events.push('verify');
    await authorize.promise;
  },onSmartRead:frame=>{ events.push('preview'); preview.resolve(frame); }});
  await Promise.all([started.inventory.promise,started.legacy.promise]);
  assert.deepEqual(events,['lease','prepare','inventory','verify','legacy']);
  authorize.resolve();
  await started.smart.promise;
  waiting.smart.resolve();
  waiting.inventory.resolve();
  const early=await preview.promise;
  assert.equal(early.inventory.status,'fulfilled');
  assert.equal(early.smart.status,'fulfilled');
  assert.equal(early.smart.value.capturedAt,new Date(fixedTime).toISOString());
  assert.equal(held,true);
  waiting.legacy.resolve();
  assert.deepEqual(await result,{...early,legacy:{status:'fulfilled',value:{...receipt('legacy'),capturedAt:new Date(fixedTime).toISOString()}}});
  assert.equal(held,false);
});

for (const step of ['beforeSmart','onSmartRead']) test(`权限复核 ${step} 失败后等待中止的读取退出再释放租约`,{timeout:4000},async()=>{
  const denied=Object.assign(new Error('本户访问已撤回'),{status:403,fatalAuth:true});
  const legacyStarted=Promise.withResolvers(), legacyAborted=Promise.withResolvers(), legacyExited=Promise.withResolvers();
  const inventoryAborted=Promise.withResolvers(), inventoryExited=Promise.withResolvers();
  const permission=Promise.withResolvers();
  let held=false, openedSmart=false;
  async function canceled(signal,aborted,exited) {
    if (!signal.aborted) await once(signal,'abort');
    aborted.resolve();
    await exited.promise;
    throw signal.reason;
  }
  const reader=createRoomBrowserReader({clock,
    async withBrowser(_,run) {
      held=true;
      try { return await run({}); }
      finally { held=false; }
    },
    async captureSeparateInventory(_,__,{signal}) {
      if (step==='beforeSmart') return canceled(signal,inventoryAborted,inventoryExited);
      return receipt('inventory');
    },
    async runProgram(_,{operation},signal) {
      if (operation==='legacy') {
        legacyStarted.resolve();
        return canceled(signal,legacyAborted,legacyExited);
      }
      if (operation==='smart') openedSmart=true;
      return receipt(operation);
    }
  });
  const finished=assert.rejects(reader.captureRoomRound(request,{[step]:()=>permission.promise}),error=>error===denied);
  await legacyStarted.promise;
  permission.reject(denied);
  await legacyAborted.promise;
  assert.equal(held,true);
  assert.equal(openedSmart,step==='onSmartRead');
  legacyExited.resolve();
  if (step==='beforeSmart') {
    await inventoryAborted.promise;
    assert.equal(held,true);
    inventoryExited.resolve();
  }
  await finished;
  assert.equal(held,false);
});

test('每路独立核实户号与统计日，超时和坏回执不影响其他路',async()=>{
  const legacyTimeout=new Error('标准版只读采集超过 900 秒。');
  for (const issue of ['legacy','smart','inventory']) {
    const reader=createRoomBrowserReader({clock,withBrowser:(_request,run)=>run({}),
      captureSeparateInventory:async()=>receipt('inventory',issue==='inventory'?{company:'orgbravo'}:{}),
      async runProgram(_,{operation}) {
        if (operation==='legacy' && issue==='legacy') throw legacyTimeout;
        return receipt(operation,operation==='smart' && issue==='smart'?{day:'2000-01-01'}:{});
      }
    });
    const result=await reader.captureRoomRound(request);
    assert.deepEqual(Object.entries(result).filter(([,part])=>part.status==='rejected').map(([name])=>name),[issue]);
    if (issue==='legacy') assert.equal(result.legacy.reason,legacyTimeout);
    else assert.equal(result[issue].reason.code,'EGO_ROOM_READ_SCOPE');
  }
});

test('切户前若有智擎页借位待恢复，独立盘点先启动，两版等待原页恢复', {timeout:4000},async()=>{
  const recovering=Promise.withResolvers(), restored=Promise.withResolvers(), events=[];
  const reader=createRoomBrowserReader({clock,withBrowser:(_request,run)=>run({}),
    async captureSeparateInventory() { events.push('inventory'); return receipt('inventory'); },
    async runProgram(_,{operation},_signal,limits) {
      events.push(operation);
      if (operation==='prepare') return receipt(operation,{room:{...room,restoreBeforeLegacy:true}});
      if (operation==='restore') { recovering.resolve(); await restored.promise; }
      if (operation==='smart') assert.ok(limits.timeout>0 && limits.timeout<900_000);
      return receipt(operation);
    }
  });
  const active=reader.captureRoomRound(request,{beforeSmart:()=>events.push('verify')});
  await recovering.promise;
  assert.deepEqual(events,['prepare','inventory','restore']);
  restored.resolve();
  assert.ok(Object.values(await active).every(receipt=>receipt.status==='fulfilled'));
  assert.deepEqual(new Set(events.slice(3)),new Set(['verify','smart','legacy']));
  assert.ok(events.indexOf('verify')<events.indexOf('smart'));
});

async function isolatedHome(t) {
  const directory=await mkdtemp(join(tmpdir(),'room-parallel-'));
  const variables=['CODEX_HOME','AI_OCEAN_READ_PROFILE_BINDINGS','AI_OCEAN_MANAGED_PROFILE_BINDINGS'];
  const previous=Object.fromEntries(variables.map(key=>[key,process.env[key]]));
  process.env.CODEX_HOME=directory;
  for (const key of variables.slice(1)) delete process.env[key];
  t.after(async()=>{
    for (const key of variables) {
      if (previous[key]===undefined) delete process.env[key];
      else process.env[key]=previous[key];
    }
    await rm(directory,{recursive:true,force:true});
  });
}

test('主房登记受保护时独立盘点保留自己的结果，原开播前路径仍拒绝该房间',async t=>{
  await isolatedHome(t);
  const path=roomBrowserBindingPath(scope);
  await mkdir(dirname(path),{recursive:true,mode:0o700});
  await writeFile(path,'{"version":0}',{mode:0o600});
  let independent=0;
  const reader=createRoomBrowserReader({clock,
    async captureSeparateInventory(_,lease,{profileId,inventoryBindingProfileId}) {
      ++independent;
      assert.equal(typeof lease.reserveName,'function');
      assert.equal(profileId,'configured-profile');
      assert.equal(inventoryBindingProfileId,'configured-profile');
      return receipt('inventory');
    },
    runProgram:()=>assert.fail('登记无效的主房不应发起浏览器调用')
  });
  const result=await reader.captureRoomRound({...request,profileId:'configured-profile'});
  assert.equal(result.inventory.status,'fulfilled');
  assert.equal(result.smart.reason.code,'EGO_ROOM_STATE_INVALID');
  assert.equal(result.legacy.reason.code,'EGO_ROOM_STATE_INVALID');
  await assert.rejects(reader.captureRoomInventory({...request,openingOnly:true}),{code:'EGO_ROOM_STATE_INVALID'});
  assert.equal(independent,1);
});

test('同房另一户持调控租约时，三路浏览器读取都不启动',async t=>{
  await isolatedHome(t);
  const reader=createRoomBrowserReader({clock,
    captureSeparateInventory:()=>assert.fail('与调控互斥，不能启动独立盘点'),
    runProgram:()=>assert.fail('与调控互斥，不能启动主房读取')
  });
  await withRoomBrowser(scope,async()=>{
    await assert.rejects(reader.captureRoomRound({...request,accountId:'9000000000000043'}),{code:'EGO_ROOM_BUSY'});
  },{write:true,create:false});
});

test('主房核对中租约失效时，同轮独立盘点也不启动',async()=>{
  const lockError=Object.assign(new Error('本轮直播间浏览器操作已结束'),{code:'EGO_ROOM_LOCK_LOST'});
  const reader=createRoomBrowserReader({clock,withBrowser:(_request,run)=>run({}),
    captureSeparateInventory:()=>assert.fail('租约失效后不能启动独立盘点'),
    runProgram:async()=>{throw lockError;}
  });
  await assert.rejects(reader.captureRoomRound(request),error=>error===lockError);
});

test('完成一页回执时发现房间租约已丢失，中止在途盘点并等待它退出', {timeout:4000},async()=>{
  const lockError=Object.assign(new Error('直播间工作区锁已释放'),{code:'EGO_SPACE_LOCK_LOST'});
  const legacyStarted=Promise.withResolvers(), legacyFinished=Promise.withResolvers();
  const inventoryAborted=Promise.withResolvers(), inventoryExited=Promise.withResolvers();
  let lost=false, held=false;
  const reader=createRoomBrowserReader({clock,
    async withBrowser(_request,run) {
      held=true;
      try { return await run({},null,{checkRoomLease(){ if (lost) throw lockError; }}); }
      finally { held=false; }
    },
    async captureSeparateInventory(_request,_lease,{signal}) {
      await once(signal,'abort');
      inventoryAborted.resolve();
      await inventoryExited.promise;
      throw signal.reason;
    },
    async runProgram(_binding,{operation}) {
      if (operation==='legacy') { legacyStarted.resolve(); await legacyFinished.promise; }
      return receipt(operation);
    }
  });
  const failed=assert.rejects(reader.captureRoomRound(request),error=>error===lockError);
  await legacyStarted.promise;
  lost=true;
  legacyFinished.resolve();
  await inventoryAborted.promise;
  assert.equal(held,true);
  inventoryExited.resolve();
  await failed;
  assert.equal(held,false);
});

function syntheticBrowser() {
  const tabs=[];
  let entry;
  function add(label) {
    const targetId=`${label}-target`;
    const page={targetId,label,address:'about:blank',url(){ return this.address; },
      goto(address){ this.address=address; },evaluate:()=>true};
    tabs.push({label,targetId,openedBy:'agent',get url(){ return page.address; },page});
    return {label,targetId};
  }
  const task={get spaceId(){ return entry.id; },get name(){ return entry.name; },ownership:'agent',
    tabs:()=>tabs,newPage:()=>add('p2')};
  const api={listTaskSpaces:()=>entry?[entry]:[],taskSpace(key){
    if (typeof key==='string') {
      assert.equal(entry,undefined);
      entry={id:room.spaceId,name:key,profileId:room.profileId,ownership:'agent',createdBy:'agent'};
      add('p1');
    } else assert.equal(key,entry.id);
    return task;
  }};
  return {api,tabs};
}

test('两版合并各自登记，进程退出释放登记锁，坏业务页和替换标签分别隔离', {timeout:7000},async t=>{
  await isolatedHome(t);
  const {api,tabs}=syntheticBrowser();
  await withRoomBrowser(scope,async binding=>{
    const statDate=inventoryDay(Date.now());
    const prepared=(await runRoomBrowserRead(api,binding,{...scope,statDate,operation:'prepare'})).room;
    assert.deepEqual(prepared,room);
    await assert.rejects(openRoomBrowser(api,binding,{readRole:'smart',prepared:{...room,profileId:'other-profile'}}),
      {code:'EGO_ROOM_PROTECTED'});
    const [smart,legacy]=await Promise.all(['smart','legacy'].map(readRole=>openRoomBrowser(api,binding,{readRole,prepared})));
    await assert.rejects(smart.checkPage('legacy'),{code:'EGO_ROOM_PROTECTED'});

    const child=spawn(process.execPath,['--input-type=module','-e',
      String.raw`import {DatabaseSync} from 'node:sqlite';
      process.umask(0o077);
      const db=new DatabaseSync(process.argv[1]);
      db.exec('BEGIN IMMEDIATE');
      process.stdout.write('locked\n');
      setInterval(()=>{},60_000);`,`${binding.path}.state.lock`],{stdio:['ignore','pipe','pipe']});
    t.after(()=>child.kill('SIGKILL'));
    const childExit=once(child,'close');
    const [ready]=await Promise.race([once(child.stdout,'data'),childExit.then(([code])=>{
      throw new Error(`登记锁夹具启动失败 (${code})`);
    })]);
    assert.equal(String(ready),'locked\n');
    const updates=Promise.all([smart.beginAccountNavigation('smart'),legacy.beginAccountNavigation('legacy')]);
    await delay(65);
    assert.deepEqual(Object.values((await readRoomBrowserBinding(scope)).pages).map(page=>page.pending),[null,null]);
    child.kill('SIGKILL');
    await childExit;
    const [smartNav,legacyNav]=await updates;
    assert.ok(Object.values((await readRoomBrowserBinding(scope)).pages).every(page=>page.pending.accountId===scope.accountId));

    const smartUrl=`https://ad.oceanengine.com/ad/web/std/manage?aadvid=${scope.accountId}`;
    const legacyUrl=`https://ad.oceanengine.com/promotion/promote-manage/ad?aadvid=${scope.accountId}`;
    await Promise.all([smartNav.page.goto(smartUrl),legacyNav.page.goto(legacyUrl)]);
    await Promise.all([smart.commitPageAccount('smart',{listUrl:smartUrl}),legacy.commitPageAccount('legacy',{listUrl:legacyUrl})]);
    const saved=await readRoomBrowserBinding(scope);
    assert.equal(saved.pages.smart.verified[0].listUrl,smartUrl);
    assert.equal(saved.pages.legacy.verified[0].listUrl,legacyUrl);

    tabs[1].page.address='https://ad.oceanengine.com/login';
    assert.deepEqual(await openRoomBrowser(api,binding,{prepareOnly:true}),room);
    await assert.rejects(openRoomBrowser(api,binding,{readRole:'legacy',prepared}),{code:'EGO_ROOM_PAGE_SCOPE'});
    assert.equal((await smart.checkPage('smart')).accountId,scope.accountId);
    tabs[1].targetId=tabs[1].page.targetId='changed-target';
    await assert.rejects(openRoomBrowser(api,binding,{readRole:'smart',prepared}),{code:'EGO_ROOM_PROTECTED'});
  });
});
