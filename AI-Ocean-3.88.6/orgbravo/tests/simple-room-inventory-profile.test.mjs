import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {captureInventoryWithLease} from '../src/dashboard/platform.mjs';
import {inventoryDay,readInventorySpace} from '../src/dashboard/target-inventory.mjs';
import {browserWorkspaceReceiptPath} from '../src/simple/browser-workspaces.mjs';
import {closePreviousTargetDrawer} from '../support/oceanengine-ad-monitor-egolite/scripts/target-task-drawer.mjs';

const accountId='9001001';
const company='orgalpha';
const anchor='合成主播';
const actualDefault='fixture-default';
const listUrl='https://ad.oceanengine.com/ad/web/std/manage?aadvid='+accountId;
const label='合成主播-智擎版（定向盘点）';
const keyFor=profileId=>createHash('sha256')
  .update(profileId===undefined?accountId:JSON.stringify([accountId,profileId])).digest('hex');

async function fixture(t) {
  const state=await mkdtemp(join(tmpdir(),'room-inventory-profile-'));
  const previous=process.env.CODEX_HOME;
  process.env.CODEX_HOME=state;
  t.after(async()=>{
    if (previous===undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME=previous;
    await rm(state,{recursive:true,force:true});
  });
  const bindings=join(state,'oceanengine-ad-monitor-public','ego-spaces');
  await mkdir(bindings,{recursive:true});
  const workspaceReceiptPath=browserWorkspaceReceiptPath({company,accountId,role:'inventory'});
  const bindingPath=profileId=>join(bindings,keyFor(profileId)+'.target-inventory-id.binding.json');
  const entries=new Map(), calls=[], requests=[];
  let nextId=30, leaseCount=0;
  const lease={async reserveName(name) {
    assert.equal(name,label);
    leaseCount++;
    return {async release(){ leaseCount--; }};
  }};
  const api={
    async listTaskSpaces(){ return [...entries.values()].map(({entry})=>entry); },
    async taskSpace(key,options) {
      calls.push([key,options]);
      if (typeof key==='number') return entries.get(key).task;
      const id=++nextId;
      const entry={id,name:key,profileId:options?.profileId??actualDefault,ownership:'agent',createdBy:'agent',pinned:false};
      const page={address:'about:blank',
        url(){return this.address;},
        evaluate(_check,{url,listOnly}){ return listOnly && url===this.address; }};
      const tab={label:'p1',targetId:'synthetic-target-'+id,openedBy:'agent',get url(){return page.address;}};
      const task={spaceId:id,name:entry.name,profileId:entry.profileId,ownership:'agent',tabs:async()=>[tab],
        page(label){ assert.equal(label,'p1'); return page; }};
      entries.set(id,{entry,task});
      return task;
    },
  };
  const read=worker=>{
    assert.equal(leaseCount,1);
    requests.push(worker);
    return readInventorySpace(api,worker,async(page,request)=>{
      page.address=listUrl;
      return {accountId,statDate:request.statDate,startedAt:request.startedAt,readAt:Date.now(),projects:[],issue:null,
        projectEvidence:{total:0,pageSize:null,pagesRead:1,complete:true,issue:null}};
    });
  };
  const capture=(options={},profileId)=>captureInventoryWithLease(
    {accountId,anchor,statDate:inventoryDay(Date.now()),...options},lease,profileId,read);
  const receipt=async()=>JSON.parse(await readFile(workspaceReceiptPath,'utf8'));
  return {capture,receipt,workspaceReceiptPath,bindingPath,calls,requests,entries};
}

test('默认 profile 的在播盘点复用旧命名，并为原工作区补回收证明',async t=>{
  const f=await fixture(t);
  assert.equal((await f.capture()).complete,true);
  const oldBinding=JSON.parse(await readFile(f.bindingPath(),'utf8'));
  await assert.rejects(readFile(f.workspaceReceiptPath),{code:'ENOENT'});

  const result=await f.capture({roomInventory:true,workspaceReceiptPath:f.workspaceReceiptPath},actualDefault);
  assert.equal(result.complete,true);
  assert.deepEqual(f.calls,[[label,undefined],[oldBinding.spaceId,undefined]]);
  assert.equal(f.requests[1].profileId,actualDefault);
  assert.equal(f.requests[1].spaceBinding.bindingProfileId,null);
  assert.equal(f.requests[1].spaceName,oldBinding.fingerprint);
  assert.equal((await f.receipt()).spaceId,oldBinding.spaceId);
  await assert.rejects(readFile(f.bindingPath(actualDefault)),{code:'ENOENT'});
});

test('显式指定的 profile 继续使用原来的专用绑定',async t=>{
  const f=await fixture(t);
  const explicit='fixture-explicit';
  await f.capture({},explicit);
  const oldBinding=JSON.parse(await readFile(f.bindingPath(explicit),'utf8'));
  const result=await f.capture({roomInventory:true,inventoryBindingProfileId:explicit,
    workspaceReceiptPath:f.workspaceReceiptPath},explicit);
  assert.equal(result.complete,true);
  assert.deepEqual(f.calls,[[label,{profileId:explicit}],[oldBinding.spaceId,undefined]]);
  assert.equal(f.requests[1].spaceName,oldBinding.fingerprint);
  assert.equal(f.requests[1].spaceBinding.bindingProfileId,undefined);
  assert.equal((await f.receipt()).profileId,explicit);
});

test('原默认绑定与房间实际 profile 不同则保留旧登记与回收证明',async t=>{
  const f=await fixture(t);
  const workspaceReceiptPath=f.workspaceReceiptPath;
  await f.capture({workspaceReceiptPath});
  const priorBinding=await readFile(f.bindingPath(),'utf8');
  const priorReceipt=await readFile(workspaceReceiptPath,'utf8');

  await assert.rejects(f.capture({roomInventory:true,workspaceReceiptPath},'other-profile'),
    {code:'EGO_SPACE_STATE_INVALID'});
  assert.deepEqual(f.calls,[[label,undefined]]);
  assert.equal(await readFile(f.bindingPath(),'utf8'),priorBinding);
  assert.equal(await readFile(workspaceReceiptPath,'utf8'),priorReceipt);
});

test('创建新 profile 的空间前保留另一仍存在的空间的回收证明',async t=>{
  const f=await fixture(t);
  const workspaceReceiptPath=f.workspaceReceiptPath;
  await f.capture({workspaceReceiptPath},actualDefault);
  const priorReceipt=await readFile(workspaceReceiptPath,'utf8');

  await assert.rejects(f.capture({roomInventory:true,workspaceReceiptPath},actualDefault),
    {code:'EGO_SPACE_RETIREMENT_PENDING'});
  assert.equal(await readFile(workspaceReceiptPath,'utf8'),priorReceipt);
  assert.deepEqual(f.calls,[[label,{profileId:actualDefault}]]);
  await assert.rejects(readFile(f.bindingPath()),{code:'ENOENT'});
});

test('已确认原空间离开目录后按房间实际 profile 创建并登记新空间',async t=>{
  const f=await fixture(t);
  const workspaceReceiptPath=f.workspaceReceiptPath;
  await f.capture({workspaceReceiptPath});
  const previous=await f.receipt();
  f.entries.delete(previous.spaceId);
  const result=await f.capture({roomInventory:true,workspaceReceiptPath},actualDefault);
  assert.equal(result.complete,true);
  assert.deepEqual(f.calls,[[label,undefined],[label,{profileId:actualDefault}]]);
  const current=await f.receipt();
  assert.notEqual(current.spaceId,previous.spaceId);
  assert.equal(current.profileId,actualDefault);
  assert.equal(JSON.parse(await readFile(f.bindingPath(),'utf8')).spaceId,current.spaceId);
});

test('拒绝与房间实际 profile 不同的显式绑定参数',async t=>{
  const f=await fixture(t);
  await assert.rejects(f.capture({roomInventory:true,inventoryBindingProfileId:'fixture-explicit',
    workspaceReceiptPath:f.workspaceReceiptPath},actualDefault),{code:'EGO_ROOM_PROFILE_MISMATCH'});
  assert.deepEqual(f.calls,[]);
  assert.deepEqual(f.requests,[]);
  await assert.rejects(readFile(f.bindingPath()),{code:'ENOENT'});
});

const require=createRequire(import.meta.url);
let JSDOM;
try { ({JSDOM}=require(process.env.LEGACY_TEST_JSDOM || 'jsdom')); }
catch (error) { if (process.env.LEGACY_TEST_JSDOM || error.code!=='MODULE_NOT_FOUND') throw error; }
const withDom={skip:!JSDOM && '设置 LEGACY_TEST_JSDOM 运行跨日盘点 DOM 回归'};

function datedList(t,{route='',queryFilter='{}',draft='',search='',roomInventory=true,foreign=false}={}) {
  const now=Date.now(), statDate=inventoryDay(now), previousDay=inventoryDay(now-24*60*60*1000);
  const previous=new URL(listUrl);
  previous.pathname+=route;
  previous.searchParams.set('filter',queryFilter);
  previous.searchParams.set('st','%22'+previousDay+'%22');
  previous.searchParams.set('et','%22'+previousDay+'%22');
  const originalAddress=previous.href;
  const expected=new URL(listUrl);
  expected.searchParams.set('filter','{}');
  const dom=new JSDOM('<title>巨量引擎广告投放平台</title>',{url:originalAddress,runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const {window}=dom, {document}=window;
  Object.defineProperty(document,'readyState',{value:'complete'});
  Object.defineProperty(window.HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
  window.HTMLElement.prototype.getBoundingClientRect=function() {
    const size=this.closest('[hidden]')?0:20;
    return {width:size,height:size};
  };
  function render(day,search,draft,foreign) {
    const dates='<input placeholder="请选择开始日期" value="'+day+'"><input placeholder="请选择结束日期" value="'+day+'">';
    document.body.innerHTML='<header class="navigator-ocean-navigator-user-account-info-description-default">ID：'+
      (foreign?'9001002':accountId)+'</header><div class="oc-promotion-tool-bar">'+dates+'</div>'+
      '<div class="common-table-root"><input placeholder="输入项目ID或名称后回车搜索" value="'+search+'">'+
      '<div class="oc-row-cascader"><input readonly value="不限"></div>'+
      '<div data-e2e="project_more_filter__promotionMoreFilter"><button>更多筛选</button></div>'+
      '<div class="ovui-table__head-wrapper"><table><thead><tr><th class="ovui-th">项目名称</th></tr></thead></table></div>\n'+
      '<div class="ovui-table__body-wrapper"><table><tbody><tr><td>暂无项目</td></tr></tbody></table></div>\n'+
      '<div class="ovui-pagination"><span class="ovui-page-total">共 0 条记录</span>'+
      '<ul><li class="ovui-page-turner__item--active">1</li>'+
      '<li class="ovui-page-turner__item--disabled"><i class="ovui-page-turner__next-icon"></i></li></ul>'+
      '<label class="ovui-page-select"><input readonly value="10 条/页"></label></div>'+draft+'</div>';
  }
  render(previousDay,search,draft,foreign);
  const navigations=[];
  const page={
    async url(){return window.location.href;},
    async evaluate(fn,args){return window.eval('('+fn.toString()+')')(args);},
    async goto(address){navigations.push(address); dom.reconfigure({url:address}); render(statDate,'','',false);},
  };
  const entry={id:41,name:'固定的合成盘点工作区',profileId:actualDefault,ownership:'agent',createdBy:'agent',pinned:false};
  const api={listTaskSpaces:async()=>[entry],async taskSpace(id) {
    assert.equal(id,entry.id);
    return {spaceId:id,name:entry.name,ownership:entry.ownership,profileId:actualDefault,
      tabs:async()=>[{label:'p1',targetId:'original-inventory',openedBy:'agent',url:await page.url()}],
      page:()=>page};
  }};
  return {page,originalAddress,expected:expected.href,navigations,statDate,
    run:()=>readInventorySpace(api,{spaceName:entry.name,profileId:actualDefault,accountId,statDate,roomInventory})};
}

test('仅在播专用盘点从旧日干净列表进到当前当天并完整回读',withDom,async t=>{
  const f=datedList(t);
  const result=await f.run();
  assert.equal(result.statDate,f.statDate);
  assert.deepEqual(result.projectEvidence,{complete:true,total:0,pageSize:10,pagesRead:1,issue:null,platformUpdated:null});
  assert.deepEqual(f.navigations,[f.expected]);
  assert.equal(await f.page.url(),f.expected);
});

for (const [name,options,message] of [
  ['列表有人工搜索',{search:'待提交的关键词'},/日期、搜索、状态或消耗等筛选/u],
  ['列表有可见筛选条件',{draft:'<span class="oc-filter-echo-item">人工筛选</span>'},/日期、搜索、状态或消耗等筛选/u],
  ['列表有人工作业选中项',{draft:'<span role="checkbox" aria-checked="true">选中</span>'},/已勾选/u],
  ['列表有隐藏的未保存标记',{draft:'<div hidden data-unsaved="true"></div>'},/未保存编辑/u],
  ['列表挂着人工编辑抽屉',{draft:'<div class="ovui-drawer"><textarea>人工草稿</textarea></div>'},/抽屉、弹窗或未保存编辑/u],
  ['页面顶栏不是本户',{foreign:true},/户号不符/u],
]) {
  test('跨日恢复保留'+name,withDom,async t=>{
    const f=datedList(t,options);
    const result=await f.run();
    assert.equal(result.projectEvidence.complete,false);
    assert.match(result.issue,message);
    assert.deepEqual(f.navigations,[]);
    assert.equal(await f.page.url(),f.originalAddress);
  });
}

for (const [name,options] of [
  ['旧日抽屉',{route:'/std-drawer/control/71001/8001/audience'}],
  ['旧日带查询筛选地址',{queryFilter:'{"stat_cost":{"type":4,"value":["0.1"]}}'}],
  ['既有非直播间盘点入口',{roomInventory:false}],
]) {
  test('跨日恢复不移动'+name,withDom,async t=>{
    const f=datedList(t,options);
    await assert.rejects(f.run,/专用标签地址与本户智擎管理页不符/u);
    assert.deepEqual(f.navigations,[]);
    assert.equal(await f.page.url(),f.originalAddress);
  });
}

function sameDayTaskDrawer(t,{search='',lateSearch='',extra=''}={}) {
  const projectId='71001', day=inventoryDay(Date.now());
  const address=new URL(listUrl);
  address.pathname+='/std-drawer/control/'+projectId+'/8001/audience';
  address.searchParams.set('filter','{}');
  const html='<header class="navigator-ocean-navigator-user-account-info-description-default">ID：'+accountId+'</header>'+
    '<section class="common-table-root"><input placeholder="输入项目ID或名称后回车搜索"></section>'+
    '<aside class="ovui-drawer" role="dialog"><span class="tag-text-info__text">项目 ID：'+projectId+'</span>'+
    '<div class="ovui-tabs__tab--active"><span data-e2e="project_detail_tab_control">调控</span></div>'+
    '<div class="adjustTask"><input placeholder="输入任务名称或ID" value="'+search+'">'+extra+'</div>'+
    '<button data-auto-id="drawer-close-btn">关闭</button></aside>';
  const dom=new JSDOM(html,{url:address.href,runScripts:'outside-only'});
  t.after(()=>dom.window.close());
  const {window}=dom, {document}=window;
  Object.defineProperty(window.HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
  window.HTMLElement.prototype.getBoundingClientRect=()=>({width:20,height:20});
  const taskSearch=document.querySelector('input[placeholder="输入任务名称或ID"]');
  const actions=[], observations=[];
  document.querySelector('[data-auto-id="drawer-close-btn"]').onclick=()=>{
    actions.push('close');
    document.querySelector('aside').remove();
    dom.reconfigure({url:listUrl});
  };
  const page={
    async evaluate(fn,args) {
      observations.push(args.operation);
      if (lateSearch && args.operation==='leave') taskSearch.value=lateSearch;
      return window.eval('('+fn.toString()+')')(args);
    },
  };
  return {actions,observations,taskSearch,document,run:()=>closePreviousTargetDrawer(page,{accountId,day})};
}

test('同日纯只读盘点抽屉仍能退出到已核实本户列表',withDom,async t=>{
  const f=sameDayTaskDrawer(t);
  await f.run();
  assert.deepEqual(f.actions,['close']);
  assert.equal(f.document.querySelector('aside'),null);
});

test('同日抽屉恢复保留未提交的任务搜索输入',withDom,async t=>{
  const search='待提交的同日任务搜索';
  const f=sameDayTaskDrawer(t,{search});
  await assert.rejects(f.run,/尚未提交的搜索/u);
  assert.deepEqual(f.actions,[]);
  assert.equal(f.taskSearch.value,search);
  assert.equal(f.taskSearch.isConnected,true);
});

test('初次核实后出现的输入在准备点击关闭时仍受保护',withDom,async t=>{
  const lateSearch='准备关闭时人工输入';
  const f=sameDayTaskDrawer(t,{lateSearch});
  await assert.rejects(f.run,/尚未提交的搜索/u);
  assert.deepEqual(f.observations,['previous','leave']);
  assert.deepEqual(f.actions,[]);
  assert.equal(f.taskSearch.value,lateSearch);
  assert.equal(f.taskSearch.isConnected,true);
});

for (const [name,extra,message] of [
  ['已选任务','<span role="checkbox" aria-checked="true">已选</span>',/选中项/u],
  ['待跳转页码','<div class="ovui-pagination"><span class="ovui-page-turner__item--active">1</span>'+
    '<label class="ovui-page-jumper"><input value="2"></label></div>',/尚未提交的搜索、页码/u],
]) {
  test('同日抽屉恢复保留'+name,withDom,async t=>{
    const f=sameDayTaskDrawer(t,{extra});
    await assert.rejects(f.run,message);
    assert.deepEqual(f.actions,[]);
    assert.equal(f.taskSearch.isConnected,true);
  });
}
