import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {captureInventory, captureLegacy, readAdAvailability, readLegacySpace} from '../src/dashboard/platform.mjs';
import {readInventorySpace} from '../src/dashboard/target-inventory.mjs';

const profileId='Profile 4';
const request={accountId:'000123',profileId,spaceName:'本户只读 · Profile 4'};

test('绑定账户仅创建指定配置的新专用空间，复用前后核实目录配置与控制权', async () => {
  for (const readSpace of [readLegacySpace,readInventorySpace]) {
    const owned={id:23,name:request.spaceName,ownership:'agent',profileId};
    let before=[],after=[owned],handle={};
    let calls=[],pageReads=0,lookups=0;
    const api={
      listTaskSpaces:async()=>++lookups===1?before:after,
      taskSpace:async(...args)=>{
        calls.push(args);
        return {spaceId:23,...handle,tabs:async()=>[{label:'p1',openedBy:'agent',url:'about:blank'}],page:()=>{pageReads++;return {};}};
      },
    };
    const run=()=>{lookups=0;return readSpace(api,request,async()=>'read');};
    assert.equal(await run(),'read');
    assert.deepEqual(calls,[[request.spaceName,{profileId}]]);
    before=[owned];
    assert.equal(await run(),'read');
    assert.deepEqual(calls[1],[23]);
    for (const stale of [{profileId:'Default'},{profileId:undefined},{ownership:'user'},{ownership:'agentDelegatedToUser'}]) {
      before=[{...owned,...stale}];
      await assert.rejects(run);
    }
    assert.equal(calls.length,2);
    before=[];
    for (const changed of [[{...owned,profileId:'Default'}],[{...owned,profileId:undefined}],[{...owned,ownership:'user'}],[]]) {
      after=changed;
      await assert.rejects(run);
    }
    after=[owned];
    handle={profileId:'Default'};
    await assert.rejects(run);
    assert.equal(pageReads,2);
  }
});

function temporaryBindings(t) {
  const dir=mkdtempSync(join(tmpdir(),'dashboard-read-profile-'));
  const oldHome=process.env.CODEX_HOME, oldRules=process.env.AI_OCEAN_READ_PROFILE_BINDINGS;
  process.env.CODEX_HOME=dir;
  delete process.env.AI_OCEAN_READ_PROFILE_BINDINGS;
  t.after(()=>{
    if (oldHome===undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME=oldHome;
    if (oldRules===undefined) delete process.env.AI_OCEAN_READ_PROFILE_BINDINGS; else process.env.AI_OCEAN_READ_PROFILE_BINDINGS=oldRules;
    rmSync(dir,{recursive:true,force:true});
  });
}

test('配置按完整户号分配；盘点和两版开关使用各自持久指纹，移除映射可用旧指纹', async t => {
  temporaryBindings(t);
  async function names(accountId) {
    const scopes={};
    await assert.rejects(captureInventory({accountId},async req=>{
      scopes.inventory={name:req.spaceName,profile:req.profileId};throw new Error('模拟跳过页面');
    }),/模拟跳过页面/);
    const result=await readAdAvailability({accountId},async req=>{
      scopes[req.edition]={name:req.spaceName,profile:req.profileId};
      return {accountId,statDate:req.statDate,edition:req.edition,complete:true,rows:[],readAt:Date.now()};
    });
    assert.equal(result.status,'disabled');return scopes;
  }
  const old=await names('000123'),other=await names('123');
  process.env.AI_OCEAN_READ_PROFILE_BINDINGS=JSON.stringify({'000123':profileId});
  const selected=await names('000123');
  assert.deepEqual(await names('123'),other);
  assert.deepEqual(await names('000123'),selected);
  assert.equal(new Set(Object.values(selected).map(row=>row.name)).size,3);
  for (const key of ['inventory','standard','marketing']) {
    assert.equal(selected[key].profile,profileId);
    assert.notEqual(selected[key].name,old[key].name);
    assert.equal(old[key].profile,undefined);
  }
  delete process.env.AI_OCEAN_READ_PROFILE_BINDINGS;
  assert.deepEqual(await names('000123'),old);
});

function fakeSpaces() {
  const spaces=new Map(),calls=[];
  let nextId=100;
  const add=(name,props={})=>{
    const id=nextId++;
    const entry={id,name,profileId:'Default',ownership:'agent',url:'about:blank',openedBy:'agent',...props};
    spaces.set(id,entry);
    return entry;
  };
  const api={
    listTaskSpaces:async()=>[...spaces.values()].map(({id,name,ownership,profileId})=>({id,name,ownership,profileId})),
    async taskSpace(ref,options) {
      calls.push([ref,options]);
      const entry=typeof ref==='number' ? spaces.get(ref) :
        [...spaces.values()].find(space=>space.name===ref) ?? add(ref,options);
      assert.equal(entry.ownership,'agent','不能打开用户空间');
      return {spaceId:entry.id, name:entry.name, ownership:entry.ownership, profileId:entry.profileId,
        tabs:async()=>[{label:'p1',openedBy:entry.openedBy,url:entry.url}],page:()=>entry};
    },
  };
  const legacy=({accountId,anchor},onPage=()=>{})=>captureLegacy({accountId,anchor},scope=>readLegacySpace(api,scope,async(entry,options)=>{
    assert.deepEqual(options,{accountId,timeZone:undefined});
    await onPage(entry);
    entry.url='https://ad.oceanengine.com/promotion/promote-manage/ad?aadvid='+accountId;
    return {edition:'旧版',units:[],totalCount:0,accountId};
  }));
  return {api,add,legacy,calls,spaces};
}

test('标准版新名、同名用户空间、多户和三套登录配置隔离，重试用已确认的数字编号',async t=>{
  temporaryBindings(t);
  const f=fakeSpaces(), accountId='000123', anchor='同名主播';
  const base=`${anchor}-标准版`, qualified=`${base}（${accountId}）`;
  const human=f.add(base,{ownership:'user',openedBy:'user'});
  await assert.rejects(f.legacy({accountId,anchor},()=>{throw new Error('模拟列表读取失败');}),/模拟列表读取失败/u);
  const initial=[...f.spaces.values()].at(-1);
  assert.equal(initial.name,qualified);
  await f.legacy({accountId,anchor});
  await f.legacy({accountId,anchor:'主播改名'});
  await f.legacy({accountId});
  assert.deepEqual(f.calls,[ [qualified,undefined], ...Array.from({length:3},()=>[initial.id,undefined]) ]);

  await f.legacy({accountId:'123',anchor},entry=>assert.equal(entry.name,`${base}（123）`));
  for (const profile of ['Login A','Login B']) {
    process.env.AI_OCEAN_READ_PROFILE_BINDINGS=JSON.stringify({[accountId]:profile});
    await f.legacy({accountId,anchor},entry=>{
      assert.match(entry.name,/^同名主播-标准版（000123 · [a-f0-9]{8}）$/u);
      assert.equal(entry.profileId,profile);
    });
  }
  assert.equal(new Set([...f.spaces.values()].map(entry=>entry.name)).size,5);
  delete process.env.AI_OCEAN_READ_PROFILE_BINDINGS;
  await f.legacy({accountId,anchor},entry=>assert.equal(entry.id,initial.id));
  initial.profileId='其他登录配置';
  const before=f.calls.length;
  await assert.rejects(f.legacy({accountId,anchor}),/配置不符/u);
  assert.equal(f.calls.length,before);
  initial.profileId='Default';
  initial.url='https://ad.oceanengine.com/promotion/promote-manage/ad?aadvid=123';
  await assert.rejects(f.legacy({accountId,anchor},()=>assert.fail('禁止读取另一户')),/未显示本户旧版/u);
  assert.equal(f.spaces.get(human.id).url,'about:blank');
  assert.ok(f.calls.every(([ref])=>ref!==human.id && ref!==human.name));
});

test('旧盘点指纹只复用原户只读页，关闭后才按最新主播名称建独立盘点空间',async t=>{
  temporaryBindings(t);
  const f=fakeSpaces(), accountId='000123';
  let historicName;
  await assert.rejects(captureInventory({accountId},scope=>{
    historicName=scope.spaceName;
    throw new Error('离线读旧指纹');
  }),/离线读旧指纹/u);
  const url='https://ad.oceanengine.com/ad/web/std/manage?aadvid='+accountId;
  const historic=f.add(historicName,{url});
  const collect=anchor=>captureInventory({accountId,anchor},scope=>readInventorySpace(f.api,scope,async(entry,request)=>{
    entry.url=url;
    return {accountId,statDate:request.statDate,startedAt:request.startedAt,readAt:Date.now(),projects:[],
      projectEvidence:{complete:true,pagesRead:1,total:0,pageSize:10}};
  }));
  assert.equal((await collect('旧主播')).projectCount,0);
  assert.equal((await collect('新主播')).projectCount,0);
  assert.deepEqual(f.calls.map(([ref])=>ref),[historic.id,historic.id]);
  f.spaces.delete(historic.id);
  const control=f.add('新主播-智擎版',{url});
  assert.equal((await collect('新主播')).projectCount,0);
  assert.equal(f.calls.at(-1)[0],'新主播-智擎版（定向盘点）');
  assert.ok(f.calls.every(([ref])=>ref!==control.id && ref!==control.name));
});

test('并发的同名标准版采集在远程创建前就隔离命名，同户并行由账户锁拒绝',async t=>{
  temporaryBindings(t);
  const f=fakeSpaces(), anchor='并发主播';
  const original=f.api.taskSpace;
  const entered=Promise.withResolvers(),proceed=Promise.withResolvers();
  f.api.taskSpace=async(ref,options)=>{
    if (ref===`${anchor}-标准版`) {entered.resolve();await proceed.promise;}
    return original(ref,options);
  };
  const first=f.legacy({anchor,accountId:'000123'});
  try {
    await entered.promise;
    await assert.rejects(f.legacy({anchor,accountId:'000123'}),{code:'EGO_ACCOUNT_BUSY'});
    await f.legacy({anchor,accountId:'123'},entry=>assert.equal(entry.name,`${anchor}-标准版（123）`));
  } finally { proceed.resolve();await first; }
  assert.deepEqual(f.calls.map(([ref])=>ref),[`${anchor}-标准版（123）`,`${anchor}-标准版`]);
});

test('首建回执归属变化时，普通展示名无法在下轮冒领空间',async t=>{
  temporaryBindings(t);
  const f=fakeSpaces(), request={accountId:'000123',anchor:'回执待核'};
  f.api.taskSpace=async name=>{
    const entry=f.add(name,{ownership:'user'});
    return {spaceId:entry.id,tabs:async()=>assert.fail('未经核实不得访问标签')};
  };
  await assert.rejects(f.legacy(request),{code:'EGO_SPACE_NAME_CONFLICT'});
  f.api.taskSpace=()=>assert.fail('下轮不能按同名取得控制');
  await assert.rejects(f.legacy(request),{code:'EGO_SPACE_REBIND_REQUIRED'});
});

const oldList = 'https://ad.oceanengine.com/promotion/promote-manage/ad?aadvid='+request.accountId;
const fullRound = {...request,fullData:true,positiveSpendOnly:true,includeFunnel:false};
const hung = (fields={}) => Object.assign(new Error('renderer unavailable'),{
  code:'EGO_PAGE_EVALUATION_TIMED_OUT',executionStopped:false,pageResponsive:false,...fields,
});

function stalledLegacy() {
  const entry={id:23,name:request.spaceName,ownership:'agent',profileId};
  const tab={label:'p1',url:oldList,openedBy:'agent',targetId:'first'};
  const state={tabs:[tab],entry}, navigations=[];
  const page={async goto(...args){navigations.push(args);}};
  const task={
    spaceId:entry.id,name:entry.name,ownership:entry.ownership,profileId,
    tabs:async()=>state.tabs.map(item=>({...item})),
    page:label=>{assert.equal(label,'p1');return page;},
  };
  const api={listTaskSpaces:async()=>[state.entry],taskSpace:async id=>{assert.equal(id,23);return task;}};
  return {api,state,page,navigations};
}

test('标准版整轮读取在已确认挂死的原代理页恢复一次，再完整复读', async () => {
  const f=stalledLegacy();
  let reads=0;
  const read=async (page, scope)=>{
    assert.equal(page,f.page);
    assert.deepEqual(scope,{accountId:request.accountId,timeZone:undefined,positiveSpendOnly:true,
      fullData:true,includeAllMaterials:true,includeFunnel:false});
    if (++reads===1) throw new Error('单元素材读取失败',{cause:hung()});
    return 'verified';
  };
  assert.equal(await readLegacySpace(f.api,fullRound,read),'verified');
  assert.equal(await readLegacySpace(f.api,fullRound,read),'verified');
  assert.equal(reads,3);
  assert.deepEqual(f.navigations,[[oldList,{timeout:20_000}]]);
});

test('标准版恢复接受明确的 Ego 挂死提示，连续两次失败时返回复读错误', async () => {
  const f=stalledLegacy();
  const first=new Error('page.evaluate on Page p1 timed out after 15000ms and the Page is still unresponsive, even after Page.stopLoading, so its renderer is probably hung. Execution could not be confirmed stopped; continue on a new Page from task.newPage(), or close this Page and open it again.');
  const retry=hung();
  let reads=0;
  await assert.rejects(readLegacySpace(f.api,fullRound,async()=>{throw ++reads===1 ? first : retry;}), error=>error===retry);
  assert.equal(reads,2);
  assert.deepEqual(f.navigations,[[oldList,{timeout:20_000}]]);
});

test('标准版普通超时、其他户、用户页、增页和工作区归属变化时禁止恢复导航', async () => {
  for (const [change, error] of [
    [()=>{}, hung({executionStopped:true})],
    [()=>{}, hung({pageResponsive:true})],
    [()=>{}, new Error('等待单元列表超时')],
    [f=>{f.state.tabs[0].url=oldList+'&aadvid=999';}, hung()],
    [f=>{f.state.tabs[0].openedBy='unknown';}, hung()],
    [f=>{f.state.tabs=[{...f.state.tabs[0],targetId:'changed'}];}, hung()],
    [f=>{f.state.tabs.push({label:'p3',openedBy:'user',url:'about:blank'});}, hung()],
    [f=>{f.state.entry={...f.state.entry,ownership:'user'};}, hung()],
    [f=>{f.state.entry={...f.state.entry,profileId:'other'};}, hung()],
  ]) {
    const f=stalledLegacy();
    await assert.rejects(readLegacySpace(f.api,fullRound,async()=>{change(f);throw error;}));
    assert.deepEqual(f.navigations,[]);
  }
  const f=stalledLegacy();
  await assert.rejects(readLegacySpace(f.api,request,async()=>{throw hung();}));
  assert.deepEqual(f.navigations,[]);
  const missing=stalledLegacy();
  delete missing.state.tabs[0].targetId;
  await assert.rejects(readLegacySpace(missing.api,fullRound,async()=>{throw hung();}));
  assert.deepEqual(missing.navigations,[]);
});

test('标准版恢复导航失败或改变账户、标签身份时止于原错误或边界核验', async () => {
  for (const change of [
    ()=>{throw new Error('模拟导航超时');},
    f=>{f.state.tabs[0].url='https://ad.oceanengine.com/promotion/promote-manage/ad?aadvid=999';},
    f=>{f.state.tabs[0].targetId='changed';},
    f=>{f.state.entry={...f.state.entry,ownership:'user'};},
  ]) {
    const f=stalledLegacy();
    f.page.goto=async()=>change(f);
    let reads=0;
    await assert.rejects(readLegacySpace(f.api,fullRound,async()=>{reads++;throw hung();}),/模拟导航超时|专用标签已变化/u);
    assert.equal(reads,1);
  }
});
