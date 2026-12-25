import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {clickWhenReady,withMarketingPairSpace} from '../src/dashboard/platform.mjs';
import {browserStep} from '../src/dashboard/platform-page.mjs';
import {createMarketingPairBrowser,runMarketingPairBrowser} from '../src/simple/marketing-pair-browser.mjs';
import {openRoomSwitchPage,withRoomControlSpace,withRoomMarketingPages} from '../src/simple/room-browser-control.mjs';
import {openRoomBrowser,readRoomBrowserBinding,withRoomBrowser} from '../src/simple/room-browser-space.mjs';
import {prepareRoomList} from '../src/simple/room-browser-read-page.mjs';

const require = createRequire(import.meta.url);
let JSDOM;
try { ({JSDOM} = require(process.env.LEGACY_TEST_JSDOM || 'jsdom')); }
catch (error) { if (error.code !== 'MODULE_NOT_FOUND' || process.env.LEGACY_TEST_JSDOM) throw error; }
const domTest = {skip:!JSDOM && '设置 LEGACY_TEST_JSDOM 运行离线 DOM 夹具'};

const scope = {company:'orgalpha',accountId:'1234500000000000123',edition:'marketing',
  projectId:'7700000000000000041',promotionId:'7700000000000000042'};
const parentOfOther = '7700000000000000043', otherUnit = '7700000000000000044', otherChild = '7700000000000000045';
const bothOff = {projectEnabled:false,promotionEnabled:false};
const childOn = {projectEnabled:false,promotionEnabled:true};
const bothOn = {projectEnabled:true,promotionEnabled:true};
const scopeName = '标准版新广告调控 · 合成夹具';
const fields = {project:'/promotion/promote-manage/project',promotion:'/promotion/promote-manage/ad'};
const cleanUrl = layer => 'https://ad.oceanengine.com'+fields[layer]+'?aadvid='+scope.accountId;
const roomBrowser = {anchorId:'fixture-anchor',anchor:'合成主播',company:scope.company,accountId:scope.accountId};
const roomLists = {smart:'https://ad.oceanengine.com/ad/web/std/manage?aadvid='+scope.accountId+'&filter=%7B%7D',
  legacy:cleanUrl('promotion')+'&filter_stat_cost=%257B%2522lower%2522%253A%25220.1%2522%257D'};
const day = () => new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date());
const minute = 60_000;
function stamp(offset) {
  const firstMinute = Date.parse(`${day()}T00:00:00+08:00`);
  const at = Math.max(firstMinute,Date.now()+offset*minute);
  const civil = new Date(at+8*60*minute).toISOString();
  return `${civil.slice(5,10)} ${civil.slice(11,16)} 更新`;
}

function fixture(t, {room = false} = {}) {
  const operations = [], states = {...bothOff};
  const pageTurns = {project:0,promotion:0};
  const issues = {extraChild:false,headerId:scope.accountId,duplicateHeaderId:false,budget:'300.00 元\n按日预算',unitBudget:'-',confirm:false,
    loseReceipt:false,temporaryOnly:false,hideBudget:false,foreignParent:false,takeover:false,clockChanges:false,driftAcrossPages:false,bodyLag:false,
    smartEnabled:false};
  const fake = {};
  for (const [index,layer] of ['project','promotion'].entries()) {
    const promotion = layer === 'promotion';
    const label = 'p'+(index+1);
    const name = promotion ? '单元' : '项目';
    const idMarker = promotion ? 'promotion_ad_name__ocItemGroup_desc' : 'promotion_project_name_click__ocItemGroup_desc';
    const switchMarker = promotion ? 'promotion_promotion_on-off' : 'promotion_project_on-off';
    const dom = new JSDOM('<html><body></body></html>',{url:room?'about:blank':cleanUrl(layer),runScripts:'outside-only'});
    const {window} = dom;
    t.after(() => window.close());
    Object.defineProperty(window.HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
    window.HTMLElement.prototype.getBoundingClientRect = () => ({width:12,height:10});
    let current = 1, bodyPage = 1, turned = 0, refreshBodyAfter = 0;
    let overlay = '', temporary = null;
    function render() {
      if (window.location.pathname === '/ad/web/std/manage') {
        window.document.body.innerHTML = '<header class="navigator-ocean-navigator-user-account-info-description-default">ID: '+
          issues.headerId+'</header><div class="oc-promotion-tool-bar"><input placeholder="请选择开始日期" value="'+day()+'"/>' +
          '<input placeholder="请选择结束日期" value="'+day()+'"/></div><main class="common-table-root">' +
          '<input placeholder="输入项目ID或名称后回车搜索"/><div class="oc-row-cascader"><input readonly value="不限"/></div><table><tr>' +
          '<td><span class="oc-promotion-product-adinfo-id-wrap">ID: '+scope.projectId+'</span></td><td class="td-switch">' +
          '<div data-auto-id="oc-switch"><div data-e2e="switch" class="ovui-switch'+(issues.smartEnabled?' ovui-switch--checked':'')+'">' +
          (issues.smartEnabled?'':'<span class="ovui-switch__thumb--to-unchecked"></span>')+'</div></div></td></tr></table></main>';
        window.document.querySelector('[data-e2e="switch"]').addEventListener('click',() => {
          issues.smartEnabled = !issues.smartEnabled;
          operations.push(['smartSwitch',label,scope.projectId,issues.smartEnabled]);
          render();
        });
        return;
      }
      const budget = issues.hideBudget ? '300.00' : issues.budget;
      const key = `${layer}Enabled`;
      const drifted = promotion && issues.driftAcrossPages && turned >= 2;
      const all = promotion ? [{id:otherUnit,enabled:true,project:drifted ? scope.projectId : parentOfOther},...(issues.extraChild ? [{id:otherChild,enabled:issues.siblingEnabled === true,project:scope.projectId}] : []),
        {id:scope.promotionId,enabled:temporary ?? states[key],project:issues.foreignParent?parentOfOther:scope.projectId}] :
        [{id:scope.projectId,enabled:temporary ?? states[key]}, {id:parentOfOther,enabled:false}];
      const row = all[bodyPage-1];
      const switchHtml = row && `<div class="oc-switch" data-e2e="${switchMarker}"><div data-e2e="switch" class="ovui-switch${row.enabled ? ' ovui-switch--checked' : ''}"><span${row.enabled?'':' class="ovui-switch__thumb--to-unchecked"'}></span></div></div>`;
      const number = /^\d+$/u.test(issues.headerId) ? issues.headerId : '0';
      const accountIdLabel = `<span class="navigator-ocean-oc-typography-value-int">ID: ${number}</span>`;
      window.document.body.innerHTML =
        '<header data-e2e="ad__navigatorUser_dropdown_button_container"><span class="navigator-ocean-oc-typography-value-int">合成商户</span>'+
        accountIdLabel+(issues.duplicateHeaderId?accountIdLabel:'')+'</header>'+
        `<div class="oc-promotion-tool-bar" data-e2e="account_wallet__promotionToolBar"><div><span>${stamp(issues.clockChanges?Math.min(0,turned-3):0)}</span></div></div>`+
        `<main><div><div data-e2e="account_wallet__promotionToolBar"><input placeholder="请选择开始日期" value="${day()}"/><input placeholder="请选择结束日期" value="${day()}"/></div>`+
        `<input placeholder="输入${name}ID或名称后回车搜索"/>`+
        '<div><span>项目状态：</span><input readonly value="不限"/></div>'+
        (promotion?'<div><span>单元状态：</span><input readonly value="不限"/></div>':'')+
        '<button data-e2e="morefilter__promotionMoreFilter">更多筛选</button></div>'+
        '<section><div class="oc-table-wrapper">'+
        `<table><thead><tr><th>开关</th><th>${name}名称</th><th>项目预算</th>${promotion?'<th>单元预算</th><th>项目 ID</th>':''}</tr>`+
        `<tr><th></th><th>总计 ${all.length} 项</th></tr></thead></table><table><tbody class="ovui-tbody"><tr class="ovui-tr"><td>${switchHtml ?? ''}</td>`+
        `<td>${name}名称<div data-e2e="${idMarker}"><span class="oc-typography-value-int">ID: ${row?.id ?? ''}</span></div></td><td>${budget}</td>`+
        `${promotion ? `<td>${issues.unitBudget}</td><td>${row?.project ?? ''}</td>` : ''}</tr></tbody></table>`+
        `</div><div data-e2e="oc_emptyKey_${fields[layer].slice(1)}_pagination_group" class="oc-pagination-wrapper ovui-pagination" disabled="false">`+
        '<span class="ovui-page-total">共 '+all.length+' 条记录</span><input value="1 条/页"/>'+
        '<ul>'+all.map((_,i)=>`<li class="ovui-page-turner__item${i===current-1?' ovui-page-turner__item--active':''}">${i+1}</li>`).join('')+
        `<li${current===all.length?' class="ovui-page-turner__item--disabled"':''}><i class="ovui-page-turner__next-icon"></i></li></ul></div></section>${overlay}</main>`;
      window.document.querySelectorAll('.ovui-page-turner__item').forEach(element => element.addEventListener('click',() => {
        clickPage(Number(element.textContent));
      }));
      window.document.querySelector('li:has(.ovui-page-turner__next-icon)').addEventListener('click',() => {
        if (current < all.length) clickPage(current+1);
      });
      window.document.querySelector('.ovui-switch')?.addEventListener('click',() => {
        operations.push(['switch',layer,row.id,!row.enabled]);
        if (issues.confirm) overlay = '<div role="dialog" aria-modal="true"><button>确定</button></div>';
        else if (issues.temporaryOnly) temporary = !row.enabled;
        else if (row.id === (promotion?scope.promotionId:scope.projectId)) states[key] = !row.enabled;
        render();
        window.document.querySelector('[role="dialog"] button')?.addEventListener('click',() => operations.push(['confirm',layer]));
      });
    }
    function clickPage(number) {
      current = number;
      if (issues.bodyLag) refreshBodyAfter = 2;
      else bodyPage = number;
      turned++;
      pageTurns[layer]++;
      render();
    }
    fake[layer] = {label,openedBy:'agent',targetId:'isolated-'+label,render,
      async url(){return window.location.href;},
      async goto(url){operations.push(['goto',label,url]);dom.reconfigure({url});await this.reload(false);},
      async reload(record = true){if(record) operations.push(['reload',layer]);current=1;bodyPage=1;turned=0;refreshBodyAfter=0;temporary=null;render();},
      async evaluate(fn, args){
        const view = window.eval(`(${fn.toString()})`)(args);
        if (!args.act && refreshBodyAfter > 0 && --refreshBodyAfter === 0) {bodyPage=current;render();}
        return view;
      }};
    render();
  }
  let secondPage = !room;
  const task = {spaceId:1, name:room?null:scopeName, ownership:'agent', profileId:'fixture-profile',
    page:label=>label==='p1'?fake.project:fake.promotion,
    async newPage() {assert.equal(secondPage,false);secondPage=true;operations.push(['newPage']);return fake.promotion;},
    tabs:async () => Promise.all(Object.values(fake).slice(0,secondPage?2:1).map(async page => ({label:page.label, targetId:page.targetId,
      openedBy:page.openedBy,url:await page.url(),page})))};
  const api = {taskSpace:async id => {
    if (room && typeof id === 'string') {assert.equal(task.name,null);task.name=id;operations.push(['createSpace',id]);}
    else assert.equal(id,1);
    return task;
  },listTaskSpaces:async () => task.name ? [{name:task.name,id:1,ownership:issues.takeover?'user':'agent',profileId:task.profileId,
    createdBy:'agent',pinned:false}] : []};
  async function prepareRoom() {
    await withRoomBrowser(roomBrowser, async binding => {
      const opened = await openRoomBrowser(api,binding);
      for (const role of ['smart','legacy']) await prepareRoomList(opened,role,scope,{destination:roomLists[role]});
    });
  }
  const browser = createMarketingPairBrowser({useBrowser(request, run) {
    const connect = binding => {
      const call = async (operation, arguments_) => {
        const value = await runMarketingPairBrowser(api,{...request.scope,...binding,operation,...arguments_});
        if (issues.loseReceipt && operation === 'managedCommit') throw new Error('合成浏览器收据丢失');
        return value;
      };
      return run(call,(fields,commit)=>clickWhenReady(call,fields,commit,request,{operation:'managedCommit'}));
    };
    return room ? withRoomControlSpace(request,roomBinding=>connect({roomBinding}),{write:request.write}) :
      connect({spaceName:scopeName,profileId:task.profileId});
  }});
  function act(layer,enabled,expected,extra = {}) {
    return browser.setPairLayerEnabled({...scope,...(room && {roomBrowser}),layer,enabled,expected,budgetFen:30_000,remainingFen:45_000,checkAllowed:()=>true,
      beforeClick:snapshot=>{operations.push(['claim',layer,snapshot.projectEnabled,snapshot.promotionEnabled]);return true;},...extra});
  }
  const attempts = () => operations.filter(([kind]) => kind === 'switch' || kind === 'confirm' || kind === 'claim');
  return {...browser,readPair:input=>browser.readPair({...input,...(room && {roomBrowser})}),api,task,
    operations,act,attempts,issues,states,pageTurns,prepareRoom,repaint:() => Object.values(fake).forEach(page=>page.render())};
}

test('拒绝错版、重复父子 ID、未知原值及缺少业务权限回调', async () => {
  const adapter = createMarketingPairBrowser({useBrowser:()=>assert.fail('非法范围不能连接浏览器')});
  await assert.rejects(adapter.readPair({...scope,edition:'standard'}), /需要已登记/);
  await assert.rejects(adapter.readPair({...scope,promotionId:scope.projectId}), /完整户号/);
  await assert.rejects(adapter.setPairLayerEnabled({...scope,layer:'project',enabled:true,budgetFen:1,expected:bothOff}), /逐笔提交许可/);
});

test('已配置只读登录的户必须另有显式调控登录，其余户沿用默认登录', async t => {
  const dir = await mkdtemp(join(tmpdir(),'pair-profile-'));
  const keys = ['CODEX_HOME','AI_OCEAN_MANAGED_PROFILE_BINDINGS','AI_OCEAN_READ_PROFILE_BINDINGS'];
  const previous = keys.map(key => process.env[key]);
  t.after(async () => {
    keys.forEach((key,index) => previous[index] === undefined ? delete process.env[key] : (process.env[key] = previous[index]));
    await rm(dir,{force:true,recursive:true});
  });
  process.env.CODEX_HOME = dir;
  delete process.env.AI_OCEAN_MANAGED_PROFILE_BINDINGS;
  process.env.AI_OCEAN_READ_PROFILE_BINDINGS = JSON.stringify({[scope.accountId]:'只读夹具'});
  const pick = (write, accountId = scope.accountId) => withMarketingPairSpace({accountId,write},binding => binding);
  const preview = await pick(false);
  assert.equal(preview.profileId,'只读夹具');
  assert.match(preview.spaceName,/标准版新广告只读/);
  await assert.rejects(pick(true), /AI_OCEAN_MANAGED_PROFILE_BINDINGS/);
  assert.equal((await pick(true,'1234500000000000124')).profileId,undefined);
  process.env.AI_OCEAN_MANAGED_PROFILE_BINDINGS = JSON.stringify({[scope.accountId]:'调控夹具'});
  const managed = await pick(true);
  assert.equal(managed.profileId,'调控夹具');
  assert.match(managed.spaceName,/标准版新广告调控/);
  assert.deepEqual(await pick(false),managed);
});

test('浏览器独立刷新两表，完整翻页并按原精度核对父子、两层开关和预算', domTest, async t => {
  const f = fixture(t);
  f.issues.clockChanges = true;
  f.issues.bodyLag = true;
  const value = await f.readPair(scope);
  assert.deepEqual({...value,observedAt:0},{...scope,...bothOff,projectBudgetFen:30_000,projectBudgetKind:'daily',
    promotionBudgetFen:null,promotionBudgetKind:'unknown',childIds:[scope.promotionId],childrenComplete:true,observedAt:0});
  assert.deepEqual(f.operations.sort(),[['reload','project'],['reload','promotion']]);
  assert.deepEqual(f.pageTurns,{project:4,promotion:3});
  f.issues.unitBudget = '不限';
  assert.equal((await f.readPair(scope)).promotionBudgetKind,'unlimited');
});

test('同日更新时间前进时二次核完整分页，发现同总数的跨页换父时拒绝', domTest, async t => {
  const f = fixture(t);
  f.issues.clockChanges = true;
  f.issues.driftAcrossPages = true;
  await assert.rejects(f.readPair(scope), /二次核对发现.*归属.*不符/);
  assert.deepEqual(f.attempts(),[]);
});

test('先启子后启父、先停父后停子，每层都先领取许可并独立刷新回读', domTest, async t => {
  const f = fixture(t);
  for (const [layer,enabled,expected] of [['promotion',true,bothOff],['project',true,childOn],['project',false,bothOn],['promotion',false,childOn]]) {
    f.operations.length = 0;
    const result = await f.act(layer,enabled,expected);
    assert.equal(result.status,'verified',result.note);
    assert.deepEqual(f.attempts(),[['claim',layer,expected.projectEnabled,expected.promotionEnabled],
      ['switch',layer,scope[layer === 'project'?'projectId':'promotionId'],enabled]]);
    const sent = f.operations.findIndex(([kind])=>kind==='switch');
    assert.deepEqual(f.operations.slice(sent+1).sort(),[['reload','project'],['reload','promotion']]);
  }
  assert.deepEqual(f.states,bothOff);
});

test('错误顺序、错原值、超预算及发现分页上的其他单元时不发许可', domTest, async t => {
  const f = fixture(t);
  assert.match((await f.act('project',true,bothOff)).note,/顺序/);
  assert.match((await f.act('promotion',true,childOn)).note,/原值/);
  assert.match((await f.act('promotion',true,bothOff,{remainingFen:29_999})).note,/剩余额度/);
  f.issues.hideBudget = true;
  const noDaily = await f.act('promotion',true,bothOff);
  assert.equal(noDaily.status,'skipped');
  assert.equal(noDaily.snapshot.projectBudgetFen,null);
  f.issues.hideBudget = false;
  f.issues.extraChild = true;
  assert.match((await f.act('promotion',true,bothOff)).note,/仅有指定单元/);
  assert.deepEqual(f.attempts(),[]);
});

test('错户与错父对象无法通过浏览器校验', domTest, async t => {
  const f = fixture(t);
  f.issues.headerId = '1234500000000000199';
  await assert.rejects(f.readPair(scope), /顶栏广告户不符/);
  f.issues.headerId = scope.accountId;
  f.issues.duplicateHeaderId = true;
  f.repaint();
  await assert.rejects(f.readPair(scope), /多个完整户号/);
  f.issues.duplicateHeaderId = false;
  f.repaint();
  f.issues.foreignParent = true;
  await assert.rejects(f.readPair(scope), /父子关系/);
  assert.deepEqual(f.attempts(),[]);
});

test('写账本时权限撤销、预算漂移或用户接手浏览器，均不触发开关', domTest, async t => {
  const f = fixture(t);
  let active = true;
  const revoked = await f.act('promotion',true,bothOff,{checkAllowed:()=>active,beforeClick:()=>{active=false;return true;}});
  assert.equal(revoked.status,'skipped');
  const changed = await f.act('promotion',true,bothOff,{beforeClick:()=>{f.issues.budget='日预算 500.00元';f.repaint();return true;}});
  assert.equal(changed.status,'skipped',changed.note);
  assert.match(changed.note,/预算或日期已变化/);
  f.issues.budget = '300.00 元\n按日预算';
  f.repaint();
  const handoff = await f.act('promotion',true,bothOff,{beforeClick:()=>{f.issues.takeover=true;return true;}});
  assert.equal(handoff.status,'skipped',handoff.note);
  assert.match(handoff.note,/工作区或标签归属已变化/);
  assert.deepEqual(f.attempts(),[]);
});

test('未知确认、仅本地显示改变及丢失回执均不会发送第二次点击', domTest, async t => {
  const confirmation = fixture(t);
  confirmation.issues.confirm = true;
  const pending = await confirmation.act('promotion',true,bothOff);
  assert.equal(pending.status,'uncertain');
  assert.match(pending.note,/待核实的确认/);
  assert.deepEqual(confirmation.attempts().map(([kind])=>kind),['claim','switch']);

  const transient = fixture(t);
  transient.issues.temporaryOnly = true;
  const visual = await transient.act('promotion',true,bothOff);
  assert.equal(visual.status,'uncertain');
  assert.equal(visual.snapshot.promotionEnabled,false);
  assert.deepEqual(transient.attempts().map(([kind])=>kind),['claim','switch']);

  const lost = fixture(t);
  lost.issues.loseReceipt = true;
  assert.equal((await lost.act('promotion',true,bothOff)).status,'uncertain');
  assert.equal((await lost.readPair(scope)).promotionEnabled,true);
  assert.deepEqual(lost.attempts().map(([kind])=>kind),['claim','switch']);
});

async function isolateRoom(t) {
  const directory = await mkdtemp(join(tmpdir(),'room-controls-'));
  const keys = ['CODEX_HOME','AI_OCEAN_READ_PROFILE_BINDINGS','AI_OCEAN_MANAGED_PROFILE_BINDINGS'];
  const before = keys.map(key => process.env[key]);
  t.after(async () => {
    keys.forEach((key,index) => before[index]===undefined ? delete process.env[key] : (process.env[key]=before[index]));
    await rm(directory,{force:true,recursive:true});
  });
  process.env.CODEX_HOME = directory;
  for (const key of keys.slice(1)) delete process.env[key];
}

test('标准版父子开关借用原双页，每层独立获许可并回读，然后恢复两页的采集地址', domTest, async t => {
  await isolateRoom(t);
  const f = fixture(t,{room:true});
  await assert.rejects(f.readPair(scope), /尚无已核实的双页工作区/);
  assert.deepEqual(f.operations,[]);
  await f.prepareRoom();
  const original = (await f.task.tabs()).map(({targetId,url}) => ({targetId,url}));
  assert.deepEqual(original.map(tab=>tab.url),[roomLists.smart,roomLists.legacy]);

  for (const [layer,enabled,expected] of [['promotion',true,bothOff],['project',true,childOn],['project',false,bothOn],['promotion',false,childOn]]) {
    const reply = await f.act(layer,enabled,expected);
    assert.equal(reply.status,'verified',reply.note);
    assert.deepEqual((await f.task.tabs()).map(({targetId,url}) => ({targetId,url})),original);
    assert.equal((await readRoomBrowserBinding(roomBrowser)).temporary,null);
  }
  assert.deepEqual(f.attempts().map(([kind,layer])=>[kind,layer]),[
    ['claim','promotion'],['switch','promotion'],['claim','project'],['switch','project'],
    ['claim','project'],['switch','project'],['claim','promotion'],['switch','promotion']]);
  assert.deepEqual(f.operations.filter(([kind])=>kind==='createSpace' || kind==='newPage').map(([kind])=>kind),['createSpace','newPage']);
  assert.deepEqual(f.states,bothOff);
});

test('用户在标准版逐笔许可期间取得房间控制时保留借位登记，交回后的智擎采集核实归位', domTest, async t => {
  await isolateRoom(t);
  const f = fixture(t,{room:true});
  await f.prepareRoom();
  const reply = await f.act('promotion',true,bothOff,{beforeClick:()=>{f.issues.takeover=true;return true;}});
  assert.equal(reply.status,'uncertain');
  assert.deepEqual(f.states,bothOff);
  assert.equal((await readRoomBrowserBinding(roomBrowser)).temporary.restoreUrl,roomLists.smart);
  assert.equal((await f.task.tabs())[0].url,cleanUrl('project'));
  await assert.rejects(f.readPair(scope), /控制权/);
  f.issues.takeover=false;
  await f.prepareRoom();
  assert.deepEqual((await f.task.tabs()).map(tab=>tab.url),[roomLists.smart,roomLists.legacy]);
  assert.equal((await readRoomBrowserBinding(roomBrowser)).temporary,null);
  assert.deepEqual(f.attempts(),[]);
});

test('标准版借页的原操作异常和恢复失败同时保留，原标签仍留待核实', domTest, async t => {
  await isolateRoom(t);
  const f = fixture(t,{room:true});
  await f.prepareRoom();
  const original = new Error('合成开关回执缺失');
  const destinations = {project:cleanUrl('project'),promotion:cleanUrl('promotion')};
  await assert.rejects(withRoomControlSpace({...scope,roomBrowser},binding =>
    withRoomMarketingPages(f.api,binding,scope,destinations,() => {
      f.issues.takeover = true;
      throw original;
    })), error => {
    assert.equal(error.code,'EGO_ROOM_CONTROL_UNAVAILABLE');
    assert.equal(error.errors[0],original);
    assert.match(error.message,/合成开关回执缺失.*恢复失败.*控制权/);
    return true;
  });
  assert.equal((await readRoomBrowserBinding(roomBrowser)).temporary.restoreUrl,roomLists.smart);
  assert.deepEqual((await f.task.tabs()).map(tab=>tab.url),[destinations.project,destinations.promotion]);
});

test('智擎点击仅在已核实的 p1 派发，调控登录冲突及许可后接手均拦截', domTest, async t => {
  await isolateRoom(t);
  const f = fixture(t,{room:true});
  const request = {...scope,roomBrowser};
  process.env.AI_OCEAN_READ_PROFILE_BINDINGS = JSON.stringify({[scope.accountId]:f.task.profileId});
  await f.prepareRoom();

  const submit = (expected, beforeClick=()=>{}) => withRoomControlSpace(request, roomBinding => {
    const call = (operation, fields) => browserStep(f.api,{accountId:scope.accountId,roomBinding,operation,timeZone:'Asia/Shanghai',...fields});
    return clickWhenReady(call,{projectId:scope.projectId,expected},issue=>{
      beforeClick();
      issue(Date.now()+3000,3000);
    },{});
  },{write:true});
  await assert.rejects(submit(false),{code:'EGO_ROOM_PROFILE_MISMATCH'});
  process.env.AI_OCEAN_MANAGED_PROFILE_BINDINGS = JSON.stringify({[scope.accountId]:'其他登录'});
  await assert.rejects(submit(false),{code:'EGO_ROOM_PROFILE_MISMATCH'});
  assert.equal(f.issues.smartEnabled,false);

  process.env.AI_OCEAN_MANAGED_PROFILE_BINDINGS = JSON.stringify({[scope.accountId]:f.task.profileId});
  await assert.rejects(withRoomControlSpace({...request,roomBrowser:{...roomBrowser,profileId:'其他明确配置'}},
    () => assert.fail('profile 不符时不能连接房间')),{code:'EGO_ROOM_PROFILE_MISMATCH'});
  await withRoomControlSpace({...request,roomBrowser:{...roomBrowser,profileId:f.task.profileId}},
    binding => assert.equal(binding.profileId,f.task.profileId));
  await assert.rejects(withRoomControlSpace(request, roomBinding=>openRoomSwitchPage(f.api,{...request,operation:'click',roomBinding})),
    /控制许可不一致/);
  await assert.rejects(submit(false,()=>{f.issues.takeover=true;}),/控制权/);
  assert.equal(f.issues.smartEnabled,false);
  f.issues.takeover=false;
  assert.equal((await submit(false)).clicked,true);
  assert.equal(f.issues.smartEnabled,true);
  assert.deepEqual(f.operations.filter(([kind])=>kind==='smartSwitch'),[['smartSwitch','p1',scope.projectId,true]]);
  assert.deepEqual((await f.task.tabs()).map(tab=>tab.url),[roomLists.smart,roomLists.legacy]);
});

test('自主托管盘点关闭单元、按父子有效状态展示，暂停仅点击目标单元', domTest, async t => {
  const f = fixture(t);
  f.issues.extraChild = true;
  f.issues.siblingEnabled = true;
  f.states.projectEnabled = true;
  f.repaint();
  const list = await f.listAutonomous(scope);
  assert.equal(list.complete,true);
  assert.deepEqual(list.ads.find(ad => ad.id === scope.promotionId),{id:scope.promotionId,projectId:scope.projectId,enabled:false});
  assert.deepEqual(list.ads.find(ad => ad.id === otherChild),{id:otherChild,projectId:scope.projectId,enabled:true});
  assert.equal(list.ads.find(ad => ad.id === otherUnit).enabled,false);
  let snapshot = await f.readAutonomous(scope);
  const switchUnit = (layer,enabled) => f.setAutonomousLayer({...scope,layer,enabled,expected:snapshot,
    checkAllowed:() => true,beforeClick:() => true});
  assert.equal((await switchUnit('promotion',true)).status,'verified');
  snapshot = await f.readAutonomous(scope);
  assert.equal((await switchUnit('promotion',false)).status,'verified');
  assert.deepEqual(f.attempts().map(row => row.slice(0,3)),[
    ['switch','promotion',scope.promotionId],['switch','promotion',scope.promotionId]]);
  f.states.projectEnabled = false;
  f.states.promotionEnabled = true;
  f.repaint();
  snapshot = await f.readAutonomous(scope);
  assert.equal((await switchUnit('project',true)).status,'skipped');
  f.issues.siblingEnabled = false;
  f.repaint();
  snapshot = await f.readAutonomous(scope);
  const changed = await f.setAutonomousLayer({...scope,layer:'project',enabled:true,expected:snapshot,
    checkAllowed:() => true,beforeClick:() => { f.issues.siblingEnabled = true; f.repaint(); return true; }});
  assert.equal(changed.status,'skipped');
  assert.equal(f.states.projectEnabled,false);
  f.issues.siblingEnabled = false;
  f.repaint();
  snapshot = await f.readAutonomous(scope);
  assert.equal((await switchUnit('project',true)).status,'verified');
});
