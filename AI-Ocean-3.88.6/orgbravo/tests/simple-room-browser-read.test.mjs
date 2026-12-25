import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {inventoryDay} from '../src/dashboard/target-inventory.mjs';
import {createRoomBrowserReader,runRoomBrowserRead} from '../src/simple/room-browser-read.mjs';
import {openRoomBrowser,withRoomBrowser} from '../src/simple/room-browser-space.mjs';

const require=createRequire(import.meta.url);
let JSDOM;
try { ({JSDOM}=require(process.env.LEGACY_TEST_JSDOM || 'jsdom')); }
catch (error) { if (process.env.LEGACY_TEST_JSDOM || error.code!=='MODULE_NOT_FOUND') throw error; }

const origin='https://ad.oceanengine.com';
const projectList='/ad/web/std/manage';
const promotionList='/promotion/promote-manage/ad';
const previousPromotionList='/promotion/promote-manage/project';
const first='9000000000000001', second='9000000000000002';
const projectIds=['71001','71002'];
const filter=encodeURIComponent(JSON.stringify({stat_cost:{type:4,value:['0.1']}}));
const booking={anchorId:'room-offline',anchor:'合成主播',company:'orgalpha'};
const metrics={fullData:true,positiveSpendOnly:true,includeFunnel:false,includePayments:false,includeMaterialPayments:true,
  allowApproximateMaterials:true,timeZone:'Asia/Shanghai'};
const statDate=()=>inventoryDay(Date.now());
const day=statDate();
const list=(path,accountId)=>`${origin}${path}?aadvid=${accountId}`;
const listingName='输入项目ID或名称后回车搜索';
const tracking='11111111-2222-4333-a444-555555555555';

async function fixture(t) {
  const folder=await mkdtemp(join(tmpdir(),'room-read-'));
  const variables=['CODEX_HOME','AI_OCEAN_READ_PROFILE_BINDINGS','AI_OCEAN_MANAGED_PROFILE_BINDINGS'];
  const prior=Object.fromEntries(variables.map(key=>[key,process.env[key]]));
  process.env.CODEX_HOME=folder;
  for (const key of variables.slice(1)) delete process.env[key];
  t.after(async()=>{
    for (const key of variables) {
      if (prior[key]===undefined) delete process.env[key];
      else process.env[key]=prior[key];
    }
    await rm(folder,{recursive:true,force:true});
  });

  const events=[], pages={}, tabs=[];
  let created=0, entry, task;
  const api={
    async listTaskSpaces() { return entry?[entry]:[]; },
    async taskSpace(id,options) {
      if (typeof id==='number') { assert.equal(id,entry.id); return task; }
      assert.equal(entry,undefined,'工作区只能创建一次');
      entry={id:31,name:id,profileId:options?.profileId??'offline',ownership:'agent',createdBy:'agent'};
      created++;
      createTab('smart');
      task={spaceId:entry.id,name:id,profileId:entry.profileId,ownership:'agent',tabs:async()=>tabs.map(page=>({
        page,label:page.label,targetId:page.targetId,openedBy:page.openedBy,url:page.state.address,
      })),newPage:async()=>createTab('legacy'),
      page(){ throw new Error('应使用 tabs[].page'); },handOff(){ throw new Error('计划采集不得交回房间'); }};
      return task;
    },
  };

  function createTab(role) {
    const smart=role==='smart';
    const state={address:'chrome://new-tab-page/',loads:0,modal:false,dirty:false,id:null,overrideHeader:undefined,
      dropHeaderOnce:false,error:false,missingClose:false,pendingMaterialError:false};
    const account=()=>new URL(state.address).searchParams.get('aadvid');
    const header=()=>state.overrideHeader === undefined ? account() : state.overrideHeader;
    const filtered=()=>new URL(state.address).searchParams.get('filter')===filter;
    const spend=()=>27+state.loads;
    const drawer=()=>Boolean(state.id);
    const restore=()=>{ state.address=state.returnUrl; state.id=null; };
    function load(url) {
      const address=new URL(url);
      address.searchParams.set('uuid',tracking);
      state.address=address.href;
      state.loads++;
      state.id=null;
      if (state.loadError==='once') state.loadError=null;
      if (state.dropHeaderOnce) state.overrideHeader=null;
      else if (state.overrideHeader===null) state.overrideHeader=undefined;
      state.dropHeaderOnce=false;
    }

    function surface(fn,args) {
      const closing=fn.name==='cleanDocument' && state.closingChecks>0;
      if (closing) state.closingChecks--;
      if (!JSDOM) {
        if (fn.name==='cleanDocument') return !state.dirty && !drawer() && !closing;
        if (drawer() && args.legacyUnitId && state.legacyDetail && !state.dirty && !state.error) {
          if (header()!==args.accountId || state.id!==args.legacyUnitId || state.wrongDrawerDay) return {blocked:'单元详情户号、ID 或日期不符。'};
          if (args.close) { events.push([role,'close',state.id]); restore(); }
          return {verified:true,detail:true};
        }
        if (state.error || state.dirty || drawer() && !args.projectId) return {blocked:'测试页面有未核实的抽屉、编辑或加载异常。'};
        if (!header()) return {accountPending:true};
        if (header()!==args.accountId || drawer() && state.id!==args.projectId) return {blocked:'测试顶栏或抽屉完整户号不符。'};
        if (state.loadError && !args.allowFailedSource) return {blocked:'平台项目列表加载失败，等待下一轮重新读取。'};
        if (args.projectId && args.statDate && (!state.materialParent || state.materialParent!==args.projectId ||
            state.wrongDrawerDay || state.smartTabInactive)) return {blocked:'素材抽屉的父项目行、当前页签或统计日尚未核实。'};
        if (args.close && !state.missingClose) { events.push([role,'close',state.id]); restore(); return {verified:true,closed:true}; }
        return {verified:true};
      }
      const path=new URL(state.address).pathname;
      const project=path===previousPromotionList;
      const showingSmart=path.startsWith(projectList);
      const loadError=state.loadError?'<div role="alert"><p>项目列表加载失败，请重试</p><button>重试</button></div>':'';
      const smartList=`<div class="common-table-root"><input placeholder="${listingName}">`+
        loadError+(state.materialParent?`<span class="oc-promotion-product-adinfo-id-wrap">ID：${state.materialParent}</span>`:'')+'</div>';
      const oldList=`<table><thead><tr><th>${project?'项目名称':'单元名称'}</th></tr></thead></table>`;
      const top=showingSmart?`<div class="navigator-ocean-navigator-user-account-info-description-default">ID：${header()??''}</div>`:
        `<div data-e2e="ad__navigatorUser_dropdown_button_container"><span class="navigator-ocean-oc-typography-value-int">ID: ${header()??''}</span></div>`;
      const panel=drawer()?`<aside class="ovui-drawer" role="dialog"><span class="tag-text-info__text">项目 ID: ${state.id}</span>`+
        '<button id="std-drawer-add-material-btn">添加素材</button>'+
        '<div data-e2e="project_detail_tab_material" class="'+(state.smartTabInactive?'':'tab--active')+'">素材</div>'+
        '<input placeholder="请选择开始日期" value="'+(state.wrongDrawerDay?'2001-01-01':day)+'"><input placeholder="请选择结束日期" value="'+day+'">'+
        (state.missingClose?'':'<button data-auto-id="drawer-close-btn">关闭</button>')+'</aside>':'';
      const legacyPanel=drawer() && state.legacyDetail ? '<aside class="ovui-drawer" role="dialog"><div class="oc-drawer-body-wrap">'+
        '<button class="oc-drawer-close" data-e2e="sidekick_change_close">关闭</button>'+
        '<div class="info-drawer" data-e2e="ad_detail_drawer"> 单元ID: '+state.id+' 素材详情 '+
        '<input placeholder="请选择开始日期" value="'+(state.wrongDrawerDay?'2001-01-01':day)+'">'+
        '<input placeholder="请选择结束日期" value="'+day+'"></div></div></aside>' : null;
      const dirty=state.dirty?'<div role="dialog"><textarea>人工编辑</textarea></div>':closing?'<aside class="ovui-drawer"></aside>':'';
      const notice=state.error?'<p role="alert">加载失败</p>':'';
      const html=`<!doctype html><title>巨量引擎广告投放平台</title>${top}${showingSmart?smartList:oldList}${legacyPanel??panel}${dirty}${notice}`;
      const dom=new JSDOM(html,{url:state.address,runScripts:'outside-only'});
      try {
        const {window}=dom;
        Object.defineProperty(window.document,'readyState',{value:'complete'});
        Object.defineProperty(window.HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
        window.HTMLElement.prototype.getBoundingClientRect=()=>({width:80,height:20});
        const close=window.document.querySelector('[data-auto-id="drawer-close-btn"],.oc-drawer-close');
        window.document.elementFromPoint=()=>close;
        close?.addEventListener('click',()=>{ events.push([role,'close',state.id]); restore(); });
        return window.eval(`(${fn.toString()})`)(args);
      } finally { dom.window.close(); }
    }

    function table(args) {
      const base={url:state.address,account:account(),start:day,end:day,page:1,size:10,busy:false,empty:false,
        hasNext:false,updated:'12-09 11:30更新',status:'不限',search:'',items:filtered()?['项目消耗:大于等于0.1元']:[]};
      if (args.kind==='projects') return {...base,total:projectIds.length,scopeKnown:true,pagerKnown:true,
        rows:projectIds.map(id=>({id,switchOn:true})),rowKeys:projectIds.join(','),signature:'projects',
        heads:['项目名称','投放设置','项目状态','消耗(元)','展示数','点击数'],
        records:projectIds.map(id=>({cells:[['项目'+id,'ID: '+id],['预算 500 元','出价 10 元'],['投放中'],[String(spend())],['3'],['1']],switchOn:true}))};
      assert.equal(args.includePayments,true);
      if (state.pendingMaterialError) throw new Error('模拟素材查询中断');
      return {...base,id:state.id,total:2,firstRowReady:true,sort:'消耗(元)',rowKeys:'81001,81002',signature:'materials:'+state.id,
        heads:['素材名称和ID','消耗(元)','展示数','点击数','付费次数'],summary:[['共2项'],[String(spend()+1)],['3'],['1'],['2']],
        records:[{cells:[['素材甲','素材ID: 81001'],[String(spend())],['2'],['0'],['0']]},
          {cells:[['素材乙','素材ID: 81002'],['1'],['1'],['1'],['2']]}]};
    }

    const page={state,label:smart?'p1':'p2',targetId:smart?'target-smart':'target-legacy',spaceId:entry.id,openedBy:'agent',
      async url() { return state.address==='chrome://new-tab-page/'?'ego://newtab/':state.address; },
      async goto(url) { events.push([role,'goto',url]); load(url); },
      async reload() { events.push([role,'reload',state.address]); load(state.address); },
      async waitForTimeout() {},
      async waitForFunction() { assert.equal(new URL(state.address).searchParams.get('uuid'),tracking); },
      async evaluate(fn,args) {
        if (['cleanDocument','inspectRoomSurface'].includes(fn.name)) return surface(fn,args);
        if (fn.name==='projectSurface') return {ready:true,busy:false,names:projectIds.map(id=>[id,'项目'+id]),total:projectIds.length,hasPager:true};
        if (fn.name==='tableSnapshot') return table(args);
        if (fn.name==='recognizeLogin') return {url:state.address,needsLogin:false};
        if (fn.name==='readDate') return [day,day];
        if (fn.name==='readFilter') return {status:'不限',search:'',items:filtered()?['项目消耗:大于等于0.1元']:[]};
        if (fn.name==='' && args?.endsWith?.('oc-select"] input')) return '大于等于';
        if (fn.name==='' && args?.endsWith?.('input[placeholder="请输入"]')) return true;
        if (fn.name==='' && (typeof args==='string' || Array.isArray(args))) return null;
        if (fn.name==='taskDrawer') {
          if (args.operation==='open' && !state.id) {
            state.returnUrl=state.address;
            state.id=args.projectId;
            const url=new URL(state.address);
            url.pathname=projectList+`/std-drawer/control/${args.projectId}`;
            state.address=url.href;
            return {step:'project'};
          }
          if (args.operation==='leave') { restore(); return {listed:true}; }
          const pending=args.operation==='open'?state.taskOpen?.(args):undefined;
          if (pending) return pending;
          return {scopeKnown:true,busy:false,empty:true,total:0,page:1,size:null,hasNext:false,pagerKnown:true,rows:[]};
        }
        if (fn.name==='readListDom') {
          if (!args.scopeOnly) assert.equal(args.includePayments,false);
          return {url:state.address,account:account(),drawer:drawer(),dates:[day,day],statuses:['不限','不限'],filter:true,
            clear:true,onlySpendFilter:true,updated:'12-09 11:31更新',page:1,pageSize:10,footerCount:1,
            heads:['单元名称','项目ID','单元状态','项目预算','单元预算','项目出价','单元出价','消耗(元)','展示数','点击数'],
            summary:['总计 1 项','','','','','','',String(spend()),'3','1'],
            rows:[{cells:['单元甲\nID: 73001','72001','投放中','—','—','—','—',String(spend()),'3','1'],enabled:true}]};
        }
        if (fn.name==='centerNameEntry') return args.includes('73001');
        if (fn.name==='inspectMaterial') {
          assert.equal(args.includeMaterialPayments,true);
          assert.equal(args.unitId,'73001');
          if (!drawer()) return {state:'list'};
          if (!args.table) return {state:'drawer',canClose:true};
          return {state:'table',headers:['素材名称和ID','素材状态','消耗(元)','展示数','点击数','付费次数'],count:1,
            summary:['总计 1 条','',String(spend()),'3','1','2'],pageNumber:1,hasNext:false,
            records:[{cells:['素材\nID: 83001','投放中',String(spend()),'3','1','2'],enabled:true}]};
        }
        throw new Error('未建模的页面读取 '+fn.name);
      },
      async click(selector) {
        if (!smart && selector==='.oc-drawer-close') {
          if (state.animateClose) state.closingChecks=2;
          return restore();
        }
        if (smart && selector.includes('promotionMoreFilter')) { state.modal=true; return; }
        if (smart && selector.includes('title-item-text')) return;
        if (smart && selector.includes('ovui-modal button')) {
          assert.equal(state.modal,true);
          const url=new URL(state.address);
          url.searchParams.set('filter',filter);
          state.address=url.href;
          state.modal=false;
          return;
        }
        const id=smart?projectIds.find(id=>selector.includes(id)):'73001';
        assert.ok(id && selector.includes(id));
        state.returnUrl=state.address;
        state.id=id;
        const url=new URL(state.address);
        if (smart) url.pathname=projectList+`/std-drawer/material/${id}/1/video`;
        else url.hash='?drawer_type=ad&drawer_tab=detail&drawer_target_id='+id;
        state.address=url.href;
        events.push([role,'open',id]);
      },
      async fill(selector,value) { assert.ok(state.modal && selector.includes('请输入') && value==='0.1'); },
    };
    tabs.push(page);
    pages[role]=page;
    return page;
  }

  const reader=createRoomBrowserReader({withBrowser:withRoomBrowser,
    runProgram:(binding,request)=>runRoomBrowserRead(api,binding,request)});
  const options=(accountId=first)=>({...booking,accountId,statDate:statDate(),...metrics});
  const inventory=(accountId=first,openingOnly=false)=>reader.captureRoomInventory({...options(accountId),openingOnly,readPartialDetails:!openingOnly});
  const edition=(browserEdition,accountId=first)=>reader.captureRoomEdition({...options(accountId),browserEdition});
  return {inventory,edition,events,pages,tabs,options,api,get created(){return created;}};
}

test('连续两轮沿固定双页读完两版素材与盘点，列表只按本轮需要加载',async t=>{
  const f=await fixture(t);
  const found=[];
  for (let round=0;round<2;round++) {
    const inventory=await f.inventory();
    assert.equal(inventory.complete,true);
    assert.deepEqual(inventory.projects.map(project=>project.id),projectIds);
    assert.equal(inventory.targetTaskCount,0);
    const legacy=await f.edition('legacy');
    const smart=await f.edition('zhiqing');
    assert.deepEqual(legacy.units.map(unit=>unit.material.allRows.map(row=>[row.id,row.paid])),[[['83001',2]]]);
    assert.deepEqual(smart.projects.map(project=>[project.id,project.materials.map(row=>[row.id,row.pay])]),
      projectIds.map(id=>[id,[['81001',0],['81002',2]]]));
    assert.equal(new URL(f.pages.smart.state.address).pathname,projectList);
    assert.equal(f.pages.smart.state.id,null);
    found.push([legacy.units[0].spend,smart.projects[0].spend]);
  }
  assert.equal(f.created,1);
  assert.deepEqual(f.tabs.map(tab=>tab.label),['p1','p2']);
  assert.ok(found[1].every((spend,i)=>spend>found[0][i]));
  assert.deepEqual(f.events.filter(([role,op])=>role==='legacy' && ['goto','reload'].includes(op)).map(event=>event[1]),['goto','reload']);
  assert.deepEqual(f.events.filter(([role,op])=>role==='smart' && ['goto','reload'].includes(op)).map(event=>event[1]),
    ['goto','goto','reload','goto','goto']);
  assert.deepEqual(f.events.filter(([role,op])=>role==='smart' && op==='close').map(event=>event[2]),[...projectIds,...projectIds]);
});

test('切户前核回原户，拒绝过渡错户，且跨户不会复用上一户的筛选 URL',async t=>{
  const f=await fixture(t);
  assert.equal((await f.inventory(first,true)).projectComplete,true);
  await f.edition('zhiqing');
  await f.edition('legacy');
  f.pages.smart.state.overrideHeader=second;
  const before=f.events.length;
  await assert.rejects(f.inventory(second,true),/顶栏/u);
  assert.equal(f.events.length,before);
  f.pages.smart.state.overrideHeader=undefined;
  assert.equal((await f.inventory(second,true)).accountId,second);
  const smart=await f.edition('zhiqing',second);
  assert.equal(smart.accountId,second);
  assert.equal((await f.edition('legacy',second)).accountId,second);
  assert.equal((await f.edition('zhiqing',first)).accountId,first);
  // The same account can be on the legacy parent list after a manual list change.
  f.pages.legacy.state.address=list(previousPromotionList,second);
  assert.equal((await f.edition('legacy',second)).accountId,second);
  const smartGotos=f.events.filter(([role,op])=>role==='smart' && op==='goto').map(event=>new URL(event[2]));
  assert.equal(smartGotos.find(url=>url.searchParams.get('aadvid')===second).searchParams.get('filter'),'{}');
  assert.equal(smartGotos.at(-1).searchParams.get('aadvid'),first);
  assert.equal(smartGotos.at(-1).searchParams.get('filter'),filter);
  assert.equal(f.created,1);
});

test('切回智擎前只恢复登记的原户借位，标准版可独立读取',async t=>{
  const f=await fixture(t);
  await f.edition('zhiqing');
  await f.edition('legacy');
  await withRoomBrowser(f.options(),async binding=>{
    const room=await openRoomBrowser(f.api,binding);
    await room.pages.legacy.goto(list(promotionList,first));
    await room.beginLegacyProject();
    await room.pages.smart.goto(list(previousPromotionList,first));
  });
  assert.equal((await f.edition('legacy')).units.length,1);
  const before=f.events.length;
  const inventory=await f.inventory(second,true);
  assert.equal(inventory.accountId,second);
  const restored=f.events.slice(before).filter(([role,op])=>role==='smart' && op==='goto').map(event=>new URL(event[2]));
  assert.deepEqual(restored.map(url=>url.searchParams.get('aadvid')),[first,second]);
  assert.equal(restored[0].searchParams.get('filter'),filter);
});

test('人工编辑和未知抽屉保留原现场，同房另一版仍可采集',async t=>{
  const f=await fixture(t);
  await f.edition('zhiqing');
  await f.edition('legacy');
  const page=f.pages.smart.state, original=page.address;
  page.dirty=true;
  const before=f.events.length;
  await assert.rejects(f.inventory(first,true),/编辑/u);
  assert.equal(f.events.length,before);
  assert.equal(page.address,original);
  assert.equal((await f.edition('legacy')).units.length,1);
  page.dirty=false;
  page.error=true;
  await assert.rejects(f.inventory(first,true),/异常/u);
  assert.equal(page.address,original);
  page.error=false;
  const url=new URL(page.address);
  url.pathname=projectList+'/std-drawer/material/71001/1/video';
  page.address=url.href;
  page.id='71001';
  await assert.rejects(f.edition('zhiqing'),/抽屉/u);
  assert.equal(page.address,url.href);
  assert.equal(page.id,'71001');
  page.address=list('/ad/web/std/ad/update/71001',first);
  await assert.rejects(f.inventory(first,true),/版本|户号/u);
  assert.equal((await f.edition('legacy')).units.length,1);
  await assert.rejects(withRoomBrowser(f.options(),binding=>openRoomBrowser(f.api,binding)),{code:'EGO_ROOM_PAGE_SCOPE'});
  assert.equal(f.created,1);
});

test('遗留智擎素材抽屉仅在原户、项目、统计日及原列表一致时退出，恢复广告和盘点',async t=>{
  const f=await fixture(t);
  await f.edition('zhiqing');
  const page=f.pages.smart.state;
  page.returnUrl=page.address;
  const url=new URL(page.address);
  url.pathname=projectList+'/std-drawer/material/'+projectIds[0]+'/1/video';
  url.searchParams.set('uuid','55555555-6666-4777-a888-999999999999');
  page.address=url.href;
  page.id=projectIds[0];
  page.materialParent=projectIds[0];
  for (const [key,value,pattern] of [
    ['dirty',true,/编辑/u],['wrongDrawerDay',true,/统计日/u],['smartTabInactive',true,/页签/u],
    ['materialParent',projectIds[1],/父项目/u],['id',projectIds[1],/不符/u],['overrideHeader',second,/户号/u],
    ['missingClose',true,/关闭/u],
  ]) {
    const prior=page[key], before=f.events.length;
    page[key]=value;
    await assert.rejects(f.inventory(first,true),pattern);
    assert.equal(f.events.length,before);
    assert.equal(page.address,url.href);
    page[key]=prior;
  }
  const other=new URL(url);
  other.searchParams.delete('filter');
  page.address=other.href;
  const start=f.events.length;
  await assert.rejects(f.inventory(first,true),/原|登记/u);
  assert.equal(f.events.length,start);
  page.address=url.href;
  assert.equal((await f.inventory(first)).complete,true);
  assert.deepEqual(f.events[start],['smart','close',projectIds[0]]);
  assert.equal((await f.edition('zhiqing')).projects.length,2);
  assert.equal(page.id,null);
});

test('已核实的本户项目列表提示可重试时仅允许预定刷新，持续失败或夹有其他错误时保留缺口',async t=>{
  const f=await fixture(t);
  await f.inventory();
  const page=f.pages.smart.state;
  page.loadError='once';
  const before=f.events.length;
  assert.equal((await f.inventory()).complete,true);
  assert.ok(f.events.slice(before).some(([role,op])=>role==='smart' && op==='reload'));
  page.loadError='persistent';
  let start=f.events.length;
  await assert.rejects(f.inventory(),/项目列表加载失败/u);
  assert.deepEqual(f.events.slice(start).map(e=>e[1]),['reload']);
  start=f.events.length;
  page.error=true;
  await assert.rejects(f.inventory(),/异常/u);
  assert.equal(f.events.length,start);
  page.error=false;
  page.overrideHeader=second;
  await assert.rejects(f.inventory(),/户号/u);
  assert.equal(f.events.length,start);
  page.overrideHeader=undefined;
  await assert.rejects(f.inventory(second),/加载失败/u);
  assert.equal(f.events.length,start);
});

test('实际标准版详情片段仅在已登记的干净单元列表上恢复，未知页面不阻断智擎',async t=>{
  const f=await fixture(t);
  await f.edition('legacy');
  const page=f.pages.legacy.state;
  const saved=page.address;
  const hash='#?drawer_type=ad&drawer_tab=detail&drawer_target_id=73001';
  page.address=saved+hash;
  for (const override of [{dirty:true},{id:'73001'},{overrideHeader:second},{error:true}]) {
    Object.assign(page,override);
    const before=f.events.length;
    await assert.rejects(f.edition('legacy'),/抽屉|编辑|顶栏|异常/u);
    assert.equal(f.events.length,before);
    assert.equal(page.address,saved+hash);
    Object.assign(page,{dirty:false,id:null,overrideHeader:undefined,error:false});
  }
  for (const changed of [hash+'&drawer_tab=detail',hash.replace('detail','edit'),hash.replace('73001','abc')]) {
    page.address=saved+changed;
    await assert.rejects(f.edition('legacy'),{code:'EGO_ROOM_PAGE_SCOPE'});
    assert.equal(page.address,saved+changed);
  }
  assert.equal((await f.inventory()).complete,true);
  assert.equal((await f.edition('zhiqing')).projects.length,2);
  assert.ok(page.address.endsWith('drawer_target_id=abc'));
  page.address=saved.replace(first,second)+hash;
  await assert.rejects(f.edition('legacy'),{code:'EGO_ROOM_PAGE_SCOPE'});
  page.address=saved+'&filter_extra=custom'+hash;
  await assert.rejects(f.edition('legacy'),/已核实的本户单元列表不符/u);
  page.address=saved+hash;
  const before=f.events.length;
  assert.equal((await f.edition('legacy')).units.length,1);
  assert.deepEqual(f.events[before],['legacy','goto',saved]);
  assert.equal(new URL(page.address).hash,'');
});

test('迟到的标准版真实详情只在同户同日同单元且无编辑时关闭，再取该版数据',async t=>{
  const f=await fixture(t);
  await f.edition('legacy');
  const page=f.pages.legacy.state;
  const saved=page.address, hash='#?drawer_type=ad&drawer_tab=detail&drawer_target_id=73001';
  Object.assign(page,{address:saved+hash,id:'73001',legacyDetail:true});
  for (const override of [{dirty:true},{id:'73002'},{wrongDrawerDay:true},{overrideHeader:second}]) {
    Object.assign(page,override);
    const before=f.events.length;
    await assert.rejects(f.edition('legacy'),/编辑|详情|顶栏/u);
    assert.equal(f.events.length,before);
    assert.equal(page.address,saved+hash);
    Object.assign(page,{dirty:false,id:'73001',wrongDrawerDay:false,overrideHeader:undefined});
  }
  const before=f.events.length;
  assert.equal((await f.edition('legacy')).units.length,1);
  assert.deepEqual(f.events[before],['legacy','close','73001']);
  assert.equal(new URL(page.address).hash,'');
});

test('无片段列表已回显但外层抽屉尚在退场，收尾等待后保留整轮素材',async t=>{
  const f=await fixture(t);
  await f.inventory(first,true);
  const page=f.pages.legacy.state;
  page.animateClose=true;
  const result=await f.edition('legacy');
  assert.equal(page.closingChecks,0);
  assert.equal(new URL(page.address).hash,'');
  assert.deepEqual(result.units.map(unit=>unit.material.allRows.map(row=>row.id)),[['83001']]);
  assert.equal(f.events.filter(([role,op])=>role==='legacy' && op==='open').length,1);
});

test('素材查询失败只收尾本轮已确认抽屉，关闭控件缺失时恢复原筛选',async t=>{
  const f=await fixture(t);
  await f.edition('zhiqing');
  const page=f.pages.smart.state;
  page.pendingMaterialError=true;
  page.missingClose=true;
  const before=f.events.length;
  await assert.rejects(f.edition('zhiqing'),/模拟素材查询中断/u);
  assert.equal(new URL(page.address).searchParams.get('filter'),filter);
  assert.equal(page.id,null);
  assert.deepEqual(f.events.slice(before).map(event=>event[1]),['reload','open','goto']);
  page.pendingMaterialError=false;
  assert.equal((await f.edition('zhiqing')).projects.length,2);
});

test('仅新建标准版空白页遇到空顶栏时重载一次',async t=>{
  const f=await fixture(t);
  await f.inventory(first,true);
  const page=f.pages.legacy.state;
  page.dropHeaderOnce=true;
  // Advance only the wait deadline and preserve the current Beijing day.
  let time=Date.parse(day+'T02:00:00+08:00');
  t.mock.method(Date,'now',()=>time+=650);
  assert.equal((await f.edition('legacy')).units.length,1);
  assert.deepEqual(f.events.filter(([role,op])=>role==='legacy' && ['goto','reload'].includes(op)).map(event=>event[1]),['goto','reload']);
  page.overrideHeader=null;
  const before=f.events.length;
  await assert.rejects(f.edition('legacy'),/顶栏/u);
  assert.equal(f.events.length,before);
});

test('任务报表短时忙碌延后核实，盘点总时限耗尽则只收尾本轮已打开抽屉',async t=>{
  const realNow=Date.now;
  let extra=0;
  t.mock.method(Date,'now',()=>realNow()+extra);
  const f=await fixture(t);
  await f.inventory(first,true);
  let checks=0;
  f.pages.smart.state.taskOpen=({projectId})=>{
    if (projectId!==projectIds[0] || ++checks>2) return;
    extra+=4100;
    return {scopeKnown:false,busy:true,reason:'任务报表正在加载'};
  };
  assert.equal((await f.inventory()).complete,true);
  assert.equal(checks,3);
  f.pages.smart.state.taskOpen=()=>{ extra+=120_001; };
  const partial=await f.inventory();
  assert.equal(partial.projectComplete,true);
  assert.equal(partial.complete,false);
  assert.equal(partial.targetTaskCount,null);
  assert.equal(new URL(f.pages.smart.state.address).pathname,projectList);
  assert.equal(f.pages.smart.state.id,null);
});

test('宿主拒绝错户、范围及统计日期不符的回执',async()=>{
  const args={...booking,accountId:first,statDate:statDate(),...metrics,browserEdition:'legacy'};
  let raw={accountId:first,edition:'旧版',date:args.statDate,fullData:true,spendFilterMinFen:10,units:[],totalCount:0};
  const reader=createRoomBrowserReader({withBrowser:(_request,run)=>run({accountId:first}),runProgram:async()=>raw});
  assert.equal((await reader.captureRoomEdition(args)).totalCount,0);
  for (const patch of [{accountId:second},{company:'orgbravo'},{fullData:false},{spendFilterMinFen:2},{date:'2000-01-01'},{totalCount:1}]) {
    const original=raw;
    raw={...raw,...patch};
    await assert.rejects(reader.captureRoomEdition(args),/不符/u);
    raw=original;
  }
  await assert.rejects(reader.captureRoomEdition({...args,statDate:'2000-01-01'}),/北京时间/u);
});
