import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {captureInventory,readAdAvailability} from '../src/dashboard/platform.mjs';
import {openAccountSpace} from '../support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs';

const request = {accountId:'0008100', timeZone:'Pacific/Honolulu'};
const beijing = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
let domModule;
try { domModule = createRequire(import.meta.url).resolve(process.env.LEGACY_TEST_JSDOM || 'jsdom'); }
catch (error) { if (process.env.LEGACY_TEST_JSDOM || error.code !== 'MODULE_NOT_FOUND') throw error; }
const withDom = {skip:!domModule && '设置 LEGACY_TEST_JSDOM 可启用离线盘点 DOM 验证', timeout:40_000};

// Executed as the fixture's ego-browser binary. Only the SDK and displayed
// pages are simulated. The stdin program and its imported collectors run as shipped.
async function localCli() {
  const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
  const file = name => path.join(process.env.INVENTORY_CLI_FIXTURE,name);
  const mode = fs.readFileSync(file('mode'),'utf8');
  const record = event => fs.appendFileSync(file('events'),event+'\n');
  assert.deepEqual(process.argv.slice(2),['nodejs']);
  const program = fs.readFileSync(0,'utf8');
  const availability=mode.startsWith('availability');
  const legacy=availability && program.includes('"edition":"marketing"');
  const spaceFile=legacy?'space-legacy':'space';
  record('start');
  if (mode === 'hold') {
    fs.writeFileSync(file('holding'),String(process.pid));
    await new Promise(() => setInterval(()=>{},1000));
  }
  if (mode.startsWith('stream-')) {
    const out='OE_RESULT '+JSON.stringify({ok:false,message:'模拟登录诊断',code:'EGO_INVENTORY_LOGIN'});
    if (mode==='stream-stderr') {console.log('CLI ready'); console.error(out);}
    if (mode==='stream-both') {console.log(out); console.error(out);}
    if (mode==='stream-pieces') {process.stdout.write('OE_RES'); console.error(out.slice(6));}
    if (mode==='stream-malformed') console.error('OE_RESULT {secret-debug-info');
    if (mode==='stream-full') process.stderr.write(Buffer.alloc(16*1024*1024+1,65));
    if (mode==='stream-exit') {console.error(out); process.exitCode=1;}
    return;
  }
  const accountId = '0008100';
  const transfer='https://business.oceanengine.com/bp/api/common/transfer?appKey=test&scene=test';
  let savedName = fs.existsSync(file(spaceFile)) ? fs.readFileSync(file(spaceFile),'utf8') : null;
  const ownership = mode==='human' || mode==='availability-human' && !legacy ? 'user' : 'agent';
  let checks=0;
  const listTaskSpaces = async () => {
    checks++;
    return savedName ? [{id:7,name:savedName,ownership:mode==='transfer-takeover' && checks>=3?'user':ownership}] : [];
  };
  const taskSpace = async key => {
    record('space');
    assert.equal(ownership,'agent');
    assert.equal(typeof key,savedName ? 'number' : 'string');
    if (savedName) assert.equal(key,7);
    const name = savedName ?? key;
    savedName = name;
    fs.writeFileSync(file(spaceFile),name);
    const page = makePage();
    return {spaceId:7,name,ownership, tabs:async()=>[{label:'p1',openedBy:'agent',url:await page.url()}],
      page:label=>{assert.equal(label,'p1');return page;}};
  };

  function makePage() {
    const {JSDOM} = require(process.env.INVENTORY_CLI_DOM);
    const initial = mode==='transfer-unsafe'?transfer+'&redirect=external':mode.startsWith('transfer-')?transfer:mode === 'wrong-tab' ? 'https://ad.oceanengine.com/ad/web/std/manage?aadvid=0000999' : 'about:blank';
    const dom = new JSDOM('<body></body>',{url:initial,runScripts:'outside-only'});
    const {window} = dom;
    // jsdom supplies selectors and event propagation, but has no layout engine.
    window.HTMLElement.prototype.getBoundingClientRect = function () {
      const size = this.closest('[hidden]') ? 0 : 20;
      return {height:size,width:size};
    };
    Object.defineProperty(window.HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
    const day = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(Date.now());
    const dates = '<input placeholder="请选择开始日期" value="'+day+'"><input placeholder="请选择结束日期" value="'+day+'">';
    const leadingZeroProject='00012345678901234567';
    const details=mode==='task-details';
    const projects = availability?['101',leadingZeroProject]:mode === 'tasks' || details ? ['0001001','0001002'] : [];
    const projectTasks = {'0001001':['00091','00092'],'0001002':['00093']};
    let projectPage = 1, taskPage = 1, parent = null, tab = null, radio = null, listUrl;

    function pager(count, current, level) {
      const entry = n => '<li data-action="'+level+'-'+n+'" class="ovui-page-turner__item'+
        (n === current?' ovui-page-turner__item--active':'')+'">'+n+'</li>';
      return '<div class="ovui-pagination"><span class="ovui-page-total">共 '+count+' 条记录</span>'+
        '<ul class="ovui-page-turner">'+Array.from({length:Math.max(1,count)},(_,i)=>entry(i+1)).join('')+
        '<li data-action="'+level+'-next" class="'+(current>=count?'ovui-page-turner__item--disabled':'')+
        '"><i class="ovui-page-turner__next-icon"></i></li></ul>'+
        '<label class="ovui-page-select"><input readonly value="1 条/页"></label></div>';
    }
    function list() {
      const id = projects[projectPage-1];
      const row = id ? '<tr>'+(availability?'<td class="td-switch"><span data-auto-id="oc-switch">'+switchControl(mode==='availability-positive' && id===leadingZeroProject)+'</span></td>':'')+
        '<td><div data-e2e="std-table-project-name-dom"><b>零消耗项目 '+id+'</b>\n'+
        '<div class="oc-promotion-product-adinfo-id-wrap">ID：'+id+'</div>\n'+
        '<span class="oc-promotion-product-adinfo-more-info-text" data-action="project">素材</span></div></td></tr>' :
        '<tr><td>暂无项目</td></tr>';
      return '<div class="oc-promotion-tool-bar">'+day.slice(5)+' 09:35更新'+dates+'</div><div class="common-table-root">'+
        '<input placeholder="输入项目ID或名称后回车搜索"><div class="oc-row-cascader"><input readonly value="不限"></div>'+
        '<div data-e2e="project_more_filter__promotionMoreFilter"><button>更多筛选</button></div>'+
        '<div class="ovui-table__head-wrapper"><table><thead><tr><th class="ovui-th">项目名称</th></tr></thead></table></div>\n'+
        '<div class="ovui-table__body-wrapper"><table><tbody>'+row+'</tbody></table></div>\n'+
        pager(projects.length,projectPage,'projects')+'</div>';
    }
    function switchControl(enabled) {
      if (enabled===null) return '<i data-e2e="switch" class="ovui-switch"></i>';
      return enabled?'<i data-e2e="switch" class="ovui-switch ovui-switch--checked"></i>':
        '<i data-e2e="switch" class="ovui-switch"><b class="ovui-switch__thumb--to-unchecked"></b></i>';
    }
    function units() {
      const id=String(200+projectPage),enabled=mode==='availability-unknown' && projectPage===2?null:mode==='availability-legacy-on';
      return '<div>ID：'+accountId+'</div><div>日消耗(元) 0.00</div><div>'+day.slice(5)+' 09:35更新</div><main>'+dates+
        '<label>项目状态<input readonly value="不限"></label><label>单元状态<input readonly value="不限"></label>'+
        '<input placeholder="输入单元ID或名称后回车搜索"><button>更多筛选</button>'+
        '<div class="oc-table-wrapper"><table><thead><tr><th>开关</th><th>单元名称</th></tr>'+
        '<tr><td></td><td>总计 2 项</td></tr></thead><tbody><tr><td>'+switchControl(enabled)+'</td>'+
        '<td>零消耗单元 '+id+'\nID：'+id+'</td></tr></tbody></table>'+pager(2,projectPage,'projects')+'</div></main>';
    }
    function drawer() {
      const control = tab==='control', target = radio === 'target';
      const active = enabled => enabled ? 'ovui-tabs__tab--active' : '';
      const marker = enabled => 'ovui-radio-item'+(enabled?' ovui-radio-item--checked':'');
      const id = projectTasks[parent][taskPage-1];
      const toggle = id === '00092' ? '<i data-e2e="switch" class="ovui-switch"><b class="ovui-switch__thumb--to-unchecked"></b></i>' :
        '<i data-e2e="switch" class="ovui-switch ovui-switch--checked"></i>';
      const actions=details && parent==='0001001';
      const taskTable = target ? '<thead><tr><th>开关</th><th>任务名称</th><th>任务ID</th><th>任务状态</th>'+
        (actions?'<th>操作</th>':'')+'</tr></thead>'+
        '<tbody><tr><td class="td-switch"><span data-auto-id="oc-switch">'+toggle+'</span></td>'+
        '<td>'+(actions?'同名任务':'定向人群 '+id)+'</td><td>'+id+'</td><td>未生效</td>'+
        (actions?'<td><button class="oc-promotion-operation-action-item" data-action="edit">编辑</button>'+
          '<button class="oc-promotion-operation-action-item" data-action="delete">删除</button></td>':'')+'</tr></tbody>' :
        '<thead><tr><th>调控素材</th><th>调控时长</th></tr></thead><tbody><tr><td>视频 1</td><td>1 天</td></tr></tbody>';
      return '<aside class="ovui-drawer"><button data-auto-id="drawer-close-btn" data-action="close">关闭</button>'+
        '<span class="tag-text-info__text">项目 ID：'+parent+'</span>'+
        '<div class="'+active(!control)+'" data-e2e="project_detail_tab_material">素材</div>'+
        '<div class="'+active(control)+'" data-e2e="project_detail_tab_control" data-action="control">调控</div>'+
        (control ? '<div class="'+marker(!target)+'">素材起量</div><div class="'+marker(target)+'" data-action="target">定向溢价</div>'+
          '<section class="tab-content"><div class="adjustTask">'+dates+
          '<input placeholder="输入任务名称或ID"><input aria-label="任务状态" readonly value="不限"><table>'+taskTable+'</table>'+
          pager(target?projectTasks[parent].length:4,taskPage,'tasks')+'</div></section>' :
          '<button id="std-drawer-add-material-btn">添加素材</button>')+'</aside>';
    }
    function render() {
      window.document.body.innerHTML = legacy?units():'<header class="navigator-ocean-navigator-user-account-info-description-default">ID：'+
        (mode==='wrong-header'?'0000999':accountId)+'</header>'+(parent ? drawer() : list());
    }
    function editor() {
      const id=projectTasks[parent][taskPage-1],first=id==='00091';
      record('edit '+parent+'/'+id);
      const choice=(name,selected)=>'<span class="ovui-radio-item'+(selected?' ovui-radio-item--checked':'')+'">'+name+'</span>';
      window.document.body.insertAdjacentHTML('beforeend',
        '<section class="oriented-control"><h2>编辑定向溢价调控任务</h2><b>项目 ID：'+parent+'</b><b>任务 ID：'+id+'</b>'+
        '<div><h3>调控定向</h3><label><input type="checkbox" checked>地域</label><label><input type="checkbox">性别</label>'+
        '<label><input type="checkbox">年龄</label><div><h4>项目已选地域</h4><ul><li>江苏</li><li>浙江</li></ul></div>'+
        '<div><h4>调控地域列表</h4><ul><li>'+(first?'江苏':'浙江')+'</li></ul></div></div>'+
        '<div><h3>调控出价</h3>'+choice('按百分比',true)+choice('按绝对值',false)+
        '<div class="table-row"><div>字段</div><div>当前项目设置</div><div>调控修改规则</div><div>调控任务设置</div></div>'+
        '<div class="table-row"><div>出价(元)</div><div>20.00 元</div><div>增幅<div class="oc-row-input-number">'+
        '<input value="'+(first?'5.00':'7.5')+'"><span>%</span></div></div><div>'+(first?'21.00':'21.50')+' 元</div></div></div>'+
        '<div><h3>调控日预算</h3>'+choice('不限',true)+choice('设置预算',false)+'</div>'+
        '<div><h3>任务名称</h3><textarea>同名任务</textarea></div>'+
        '<footer><button data-action="cancel">取消</button><button data-action="save">确定</button></footer></section>');
    }
    window.document.addEventListener('input',()=>record('input'));
    window.document.addEventListener('click',event=>{
      const action = event.target.closest('[data-action]')?.dataset.action;
      record('click '+(action ?? 'unexpected'));
      if (action==='edit') return editor();
      if (action==='cancel') return event.target.closest('.oriented-control').remove();
      if (action === 'project') {parent=projects[projectPage-1];tab='material';radio='material';taskPage=1;}
      else if (action === 'control') tab='control';
      else if (action === 'target') radio='target';
      else if (action === 'close') {parent=null;tab=null;radio=null;}
      else if (action === 'projects-next') projectPage++;
      else if (action === 'tasks-next') taskPage++;
      else if (/^projects-\d+$/u.test(action)) projectPage=Number(action.slice(9));
      else if (/^tasks-\d+$/u.test(action)) taskPage=Number(action.slice(6));
      else return;
      if (parent && tab==='material') {
        const address = new URL(listUrl);
        address.pathname += '/std-drawer/material/'+parent+'/1/video';
        dom.reconfigure({url:address.href});
      } else dom.reconfigure({url:listUrl});
      render();
    });
    return {url:async()=>window.location.href,
      goto:async address=>{
        const url = new URL(address);
        assert.equal(url.origin,'https://ad.oceanengine.com');
        assert.equal(url.pathname,legacy?'/promotion/promote-manage/ad':'/ad/web/std/manage');
        assert.deepEqual(url.searchParams.getAll('aadvid'),[accountId]);
        assert.ok([...url.searchParams.keys()].every(key=>(legacy?['aadvid','filter_project_status','filter_promotion_status']:['aadvid','filter']).includes(key)));
        assert.ok([null,'{}','%7B%7D'].includes(url.searchParams.get('filter')));
        record('goto');
        listUrl = mode==='transfer-login'?transfer:url.href; dom.reconfigure({url:listUrl}); parent=null; projectPage=1; render();
      },
      reload:async()=>{record('reload');render();},
      click:async selector=>{
        if (legacy) {
          assert.match(selector,/^xpath=.*单元名称.*ovui-page-turner__next-icon/u);
          return window.document.querySelector('[data-action="projects-next"] i').click();
        }
        const exact=/:text-is\("(\d+)"\)$/u.exec(selector);
        const css=exact ? selector.slice(0,exact.index) : selector;
        const matches=[...window.document.querySelectorAll(css)].filter(el=>!exact || el.innerText.trim()===exact[1]);
        assert.equal(matches.length,1);
        assert.match(matches[0].dataset.action,/^projects-(?:\d+|next)$/u);
        matches[0].click();
      },
      evaluate:async(fn,args)=>{
        try {return await window.eval('('+fn.toString()+')')(args);}
        catch (error) {if (details) record('page error '+error.message);throw error;}
      },
    };
  }
  const AsyncFunction = Object.getPrototypeOf(async()=>{}).constructor;
  await new AsyncFunction('listTaskSpaces','taskSpace',program)(listTaskSpaces,taskSpace);
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'target-inventory-cli-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const python = execFileSync('python3',['-I','-c','import sys;print(sys.executable)'],{encoding:'utf8'}).trim();
  symlinkSync(python,join(dir,'python3'));
  symlinkSync(process.execPath,join(dir,'node'));
  writeFileSync(join(dir,'ego-browser'),'#!/usr/bin/env node\n('+localCli.toString()+')().catch(error=>{console.error(error);process.exitCode=1;});',
    {mode:0o700});
  for (const [key,value] of Object.entries({CODEX_HOME:join(dir,'home'),AI_OCEAN_DASHBOARD_DIR:join(dir,'dashboard'),
    INVENTORY_CLI_FIXTURE:dir,INVENTORY_CLI_DOM:domModule??'',PATH:dir})) {
    const old=process.env[key]; process.env[key]=value;
    t.after(()=>{if (old===undefined) delete process.env[key]; else process.env[key]=old;});
  }
  return {dir,mode:value=>writeFileSync(join(dir,'mode'),value),
    events:()=>readFileSync(join(dir,'events'),'utf8').trim().split('\n')};
}

test('本机只读 CLI 核实零消耗广告、保留智擎项目 ID 前导零，只翻列表页',withDom,async t=>{
  const f=fixture(t);
  f.mode('availability-positive');
  const result=await readAdAvailability(request);
  assert.equal(result.source,'oceanengine-browser');
  assert.equal(result.statDate,beijing.format(Date.now()));
  assert.equal(result.status,'enabled');
  assert.equal(result.complete,true);
  const observedId='00012345678901234567';
  assert.deepEqual([result.edition,result.id],['standard',observedId]);
  assert.deepEqual(result.managedCandidates,[{id:'101',name:'零消耗项目 101',enabled:false},
    {id:observedId,name:'零消耗项目 '+observedId,enabled:true}]);
  assert.deepEqual(f.events().filter(e=>e.startsWith('click')),['click projects-next','click projects-next']);

  f.mode('availability-disabled');
  assert.equal((await readAdAvailability(request)).status,'disabled');
  f.mode('availability-unknown');
  const unknown=await readAdAvailability(request);
  assert.equal(unknown.status,'unknown');
  assert.equal(unknown.complete,false);
  assert.equal(unknown.managedCandidates.length,2);

  f.mode('availability-legacy-on');
  const legacy=await readAdAvailability(request);
  assert.deepEqual([legacy.status,legacy.edition,legacy.id],['enabled','marketing','201']);
  f.mode('availability-human');
  const occupied=await readAdAvailability(request);
  assert.equal(occupied.status,'unknown');
  assert.deepEqual(occupied.managedCandidates,[]);
  assert.ok(f.events().filter(e=>e.startsWith('click')).every(e=>e==='click projects-next'));
});

test('标准版先证明存在开启广告时仍保留稍后完成的全部智擎候选',async t=>{
  fixture(t);
  const earlier=Promise.withResolvers();
  let marketingReadAt;
  const result=await readAdAvailability(request,async ({accountId,statDate,edition})=>{
    if (edition==='marketing') {
      marketingReadAt=Date.now();
      earlier.resolve();
      return {accountId,statDate,edition,complete:true,readAt:marketingReadAt,rows:[{id:'201',name:'标准版广告',enabled:true,readAt:marketingReadAt}]};
    }
    await earlier.promise;
    await delay(5);
    const readAt=Date.now();
    const rows=Array.from({length:100},(_,index)=>({id:String(1000+index),name:'智擎项目 '+index,enabled:false,readAt}));
    rows.push({id:'0'.repeat(63)+'1',name:'64 位 ID 项目',enabled:false,readAt},
      {id:'0'.repeat(64)+'1',name:'65 位 ID 项目',enabled:false,readAt});
    return {accountId,statDate,edition,complete:true,readAt,rows};
  });
  assert.equal(result.edition,'marketing');
  assert.equal(result.readAt,marketingReadAt);
  assert.ok(result.managedReadAt>result.readAt && result.completedAt>=result.managedReadAt);
  assert.equal(result.managedCandidates.length,101);
  assert.equal(result.managedCandidates.at(-1).id,'0'.repeat(63)+'1');
});

test('浏览器续页与原开启对象按户按版分别传入，确认末页清空与单版失败保留可区分',async t=>{
  fixture(t);
  const at=Date.now(),statDate=beijing.format(at);
  const cursor={accountId:request.accountId,statDate,edition:'standard',at,page:13,total:1201,size:100,
    sortKey:'A'.repeat(43),previousIdsKey:'B'.repeat(43)};
  const prior={edition:'standard',id:'0001201',page:13,readAt:at};
  const result=await readAdAvailability({...request,previousEnabled:prior,cursors:{standard:cursor,
    marketing:{...cursor,edition:'marketing',accountId:'90099'}}},async scope=>{
    if (scope.edition==='marketing') {
      assert.equal(scope.cursor,undefined);
      assert.equal(scope.previousEnabled,undefined);
      throw new Error('标准版页面由用户控制');
    }
    assert.deepEqual(scope.cursor,cursor);
    assert.deepEqual(scope.previousEnabled,prior);
    const readAt=Date.now();
    return {accountId:scope.accountId,statDate,edition:'standard',complete:false,readAt,cursor:null,
      rows:[{id:prior.id,name:'带前导零的尾页广告',enabled:false,readAt,page:13}]};
  });
  assert.deepEqual(result.cursors,{standard:null});
  assert.deepEqual(result.previousEnabledObservation,{id:prior.id,edition:'standard',page:13,enabled:false,
    readAt:result.managedReadAt});
  assert.equal(result.status,'unknown');
});

test('取消两版只读检查会释放本户浏览器租约并拒绝返回过期结果',async t=>{
  fixture(t);
  const controller=new AbortController(),entered=Promise.withResolvers();
  let reading=0;
  const pending=readAdAvailability({...request,signal:controller.signal},async (_request,signal)=>{
    if (++reading===2) entered.resolve();
    return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  });
  await entered.promise;
  await assert.rejects(openAccountSpace(request.accountId),error=>error.code==='EGO_ACCOUNT_BUSY');
  controller.abort();
  await assert.rejects(pending,error=>error.name==='AbortError');
  const lease=await openAccountSpace(request.accountId);
  await lease.release();
});

test('两条 CLI 输出流独立识别唯一回执，拒绝重复、跨流拼接、超限及非零退出',async t=>{
  const f=fixture(t);
  for (const [mode,expected] of [
    ['stderr',{code:'EGO_INVENTORY_LOGIN',message:'模拟登录诊断'}],
    ['both',{code:'EGO_INVALID_RECEIPT'}],['pieces',{code:'EGO_INVALID_RECEIPT'}],
    ['malformed',{code:'EGO_INVALID_RECEIPT',message:'浏览器未返回唯一可核实的操作回执。'}],
    ['full',/容量上限/u],['exit',/进程未能完成/u],
  ]) {
    f.mode('stream-'+mode);
    await assert.rejects(captureInventory(request),expected);
  }
});

test('专用任务盘点从官方中转页只重访一次本户，提示重复登录，保留人控页和无关地址',withDom,async t=>{
  const f=fixture(t);
  f.mode('transfer-recover');
  await assert.rejects(captureInventory(request),/新盘点空间/u);
  for (const mode of ['transfer-recover','transfer-login','transfer-unsafe','transfer-takeover']) {
    f.mode(mode);
    const before=f.events().length;
    if (mode==='transfer-login') {
      await assert.rejects(captureInventory(request),{code:'EGO_INVENTORY_LOGIN'});
    } else if (mode==='transfer-unsafe') {
      await assert.rejects(captureInventory(request),/专用标签地址/u);
    } else {
      const point=await captureInventory(request);
      if (mode==='transfer-takeover') {
        assert.equal(point.projectCount,null);assert.match(point.evidence.issue,/归属已变化/u);
      } else assert.deepEqual([point.projectCount,point.targetTaskCount],[0,0]);
    }
    const events=f.events().slice(before);
    assert.equal(events.filter(value=>value==='goto').length,['transfer-recover','transfer-login'].includes(mode)?1:0);
    assert.ok(!events.some(value=>value.startsWith('click ')));
  }
});

test('正式 CLI 从本户无筛选空表取得实测零和北京日期',withDom,async t=>{
  const f=fixture(t); f.mode('empty');
  const begin=Date.now(), result=await captureInventory(request);
  assert.equal(result.accountId,request.accountId);
  assert.equal(result.source,'oceanengine-browser');
  assert.equal(result.edition,'zhiqing');
  assert.ok(Number.isSafeInteger(result.readAt) && result.readAt >= begin && result.readAt <= Date.now());
  assert.equal(result.statDate,beijing.format(result.readAt));
  assert.equal(result.complete,true);
  assert.equal(result.projectComplete,true);
  assert.equal(result.targetTaskComplete,true);
  assert.deepEqual([result.projectCount,result.targetTaskCount,result.unitCount,result.premiumMaterialCount],[0,0,0,null]);
  assert.ok(f.events().includes('goto'));
});

test('正式 CLI 逐项目核对定向任务，2 个项目和 3 个定向任务构成 5 个单元',withDom,async t=>{
  const f=fixture(t); f.mode('tasks');
  const result=await captureInventory(request);
  assert.equal(result.complete,true,JSON.stringify(result));
  assert.deepEqual([result.projectCount,result.targetTaskCount,result.unitCount,result.premiumMaterialCount],[2,3,5,null]);
  assert.equal(result.evidence.projectList.pagesRead,2);
  const firstProject=result.projects.find(project=>project.id==='0001001');
  assert.equal(firstProject.name,'零消耗项目 0001001');
  assert.equal(firstProject.targetTaskEvidence.pagesRead,2);
  const secondTask=firstProject.targetTasks.find(task=>task.id==='00092');
  assert.equal(secondTask.enabled,false);
  assert.equal(secondTask.status,'未生效');
  assert.equal(secondTask.projectId,'0001001');
  const clicks=f.events().filter(event=>event.startsWith('click '));
  assert.equal(clicks.filter(event=>event==='click target').length,2);
  assert.ok(clicks.includes('click tasks-next'));
  assert.ok(clicks.includes('click projects-next'));
  assert.ok(!clicks.includes('click unexpected'));
});

test('正式 CLI 补读跨页同名任务，分开记录开关和任务状态，只退出原编辑，保留无详情任务',withDom,async t=>{
  const f=fixture(t);f.mode('task-details');
  const point=await captureInventory(request);
  assert.equal(point.complete,true);assert.equal(point.unitCount,5);
  const [first,second]=point.projects[0].targetTasks;
  assert.deepEqual([first.id,first.name,first.enabled,first.status],['00091','同名任务',true,'未生效']);
  assert.deepEqual([second.id,second.name,second.enabled,second.status],['00092','同名任务',false,'未生效']);
  assert.deepEqual(first.detail,{pricingMode:'percent',rate:'5',parentBidFen:2000,taskBidFen:2100,
    audience:{regions:['江苏'],genders:[],ages:[]},budget:{mode:'unlimited',amountFen:null}},f.events().join('\n'));
  assert.deepEqual(second.detail,{...first.detail,rate:'7.5',taskBidFen:2150,audience:{regions:['浙江'],genders:[],ages:[]}});
  assert.equal(point.projects[1].targetTasks[0].detail,null);
  assert.deepEqual(f.events().filter(e=>e.startsWith('edit ') || e==='click cancel'),
    ['edit 0001001/00091','click cancel','edit 0001001/00092','click cancel']);
  assert.ok(!f.events().some(e=>['input','click save','click delete','click unexpected'].includes(e)));
});

test('其他户的顶栏、地址和由用户接管的专用空间均保留未知',withDom,async t=>{
  const f=fixture(t); f.mode('wrong-header');
  async function unavailable(pattern) {
    let result;
    try { result=await captureInventory(request); }
    catch (error) {assert.match(error.message,pattern);return;}
    assert.equal(result.complete,false);
    assert.match(result.evidence.issue,pattern);
    assert.equal(result.projectCount,null);
    assert.equal(result.targetTaskCount,null);
    assert.equal(result.unitCount,null);
  }
  await unavailable(/户号|账户|身份/u);
  assert.ok(f.events().includes('goto'));
  let before=f.events().length;
  f.mode('wrong-tab');
  await unavailable(/本户|户号|账户|地址/u);
  assert.deepEqual(f.events().slice(before),['start','space']);
  before=f.events().length;
  f.mode('human');
  await unavailable(/用户|控制权|人控/u);
  assert.deepEqual(f.events().slice(before),['start']);
});

test('取消正在执行的模拟 CLI 后终止进程并释放跨进程账户锁', {timeout:12_000},async t=>{
  const f=fixture(t); f.mode('hold');
  const controller=new AbortController(), reason=new Error('测试取消盘点');
  const pending=captureInventory({...request,signal:controller.signal});
  const stopped=assert.rejects(pending,error=>error===reason);
  const holding=join(f.dir,'holding'), deadline=Date.now()+5000;
  let pid;
  try {
    while (!existsSync(holding) && Date.now()<deadline) await delay(20);
    assert.ok(existsSync(holding),'模拟 CLI 应在持有本户锁时启动');
    pid=Number(readFileSync(holding,'utf8'));
    await assert.rejects(openAccountSpace(request.accountId),{code:'EGO_ACCOUNT_BUSY'});
  } finally {
    controller.abort(reason);
    await stopped;
  }
  assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
  const lease=await openAccountSpace(request.accountId);
  await lease.release();
});
