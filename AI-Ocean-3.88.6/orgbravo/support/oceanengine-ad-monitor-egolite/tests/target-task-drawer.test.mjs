import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, test } from 'node:test';
import { closePreviousTargetDrawer, inspectTargetTasks, leaveTargetTasks, openTargetTasks, taskPageBusyBeforeTurn,
  turnTargetTaskPage } from '../scripts/target-task-drawer.mjs';

const require = createRequire(import.meta.url);
let JSDOM;
try { ({JSDOM} = require(process.env.LEGACY_TEST_JSDOM || 'jsdom')); }
catch (error) { if (process.env.LEGACY_TEST_JSDOM || error.code !== 'MODULE_NOT_FOUND') throw error; }

const scope = {accountId:'00123', projectId:'0000000000000000000042', day:'2026-12-04'};
const shellReloadKey = 'ai-ocean.inventory.list-shell-reload';
const taskIds = ['0000000000000000000051', '9007199254740993456789'];
const list = 'https://ad.oceanengine.com/ad/web/std/manage?aadvid=' + scope.accountId;
const dates = day => '<input readonly placeholder="请选择开始日期" value="' + day + '"><input readonly placeholder="请选择结束日期" value="' + day + '">';
const pager = '<div class="ovui-pagination"><span class="ovui-page-total">共 2 条记录</span>' +
  '<div class="ovui-page-select"><input value="1 条/页"></div><ul class="ovui-page-turner">' +
  '<li class="ovui-page-turner__item--active">1</li><li>2</li><li><span class="ovui-page-turner__next-icon">›</span></li></ul></div>';
const header = '<table><thead><tr><th>开关</th><th>任务名称</th><th>任务状态</th><th>操作</th></tr></thead></table>';
const row = index => '<tr><td class="td-switch"><div data-auto-id="oc-switch"><div class="ovui-switch' + (index ? '' : ' ovui-switch--checked') +
  '" data-e2e="switch"><i' + (index ? ' class="ovui-switch__thumb--to-unchecked"' : '') + '></i></div></div></td>' +
  '<td><span>测试任务' + index + '</span>\n<span>任务ID：' + taskIds[index] + '</span></td><td>未生效</td><td>' +
  '<button class="oc-promotion-operation-action-item">编辑</button><button>删除</button></td></tr>';
const extraRow = '<tr class="ovui-t-summary"><td></td><td>共 2 项</td><td></td><td></td></tr>';

function fixture(t, {fromList = false, day = scope.day, materialLag = 0} = {}) {
  const materialUrl = list.replace('manage?', 'manage/std-drawer/material/' + scope.projectId + '/2/video?');
  // This arbitrary suffix proves that navigation uses the observed DOM, not
  // a hardcoded targeting URL. No HTTP requests are made.
  const selectedUrl = list.replace('manage?', 'manage/std-drawer/sample-view/' + scope.projectId + '/2/sample?');
  const html = '<header class="navigator-ocean-navigator-user-account-info-description-default">ID：' + scope.accountId + '</header>' +
    '<div class="oc-promotion-tool-bar">' + dates(scope.day) + '</div><section class="common-table-root">' +
    '<input placeholder="输入项目ID或名称后回车搜索"><table><tbody>' +
    [scope.projectId + '9',scope.projectId].map(id => '<tr data-id="' + id + '"><td><div class="oc-promotion-product-adinfo-id-wrap">ID：' +
      id + '</div><span class="oc-promotion-product-adinfo-more-info-text">素材</span></td></tr>').join('') +
    '</tbody></table>' + pager + '</section><aside class="ovui-drawer" role="dialog"><button data-auto-id="drawer-close-btn">×</button>' +
    '<div class="tag-text-info__text">项目ID：' + scope.projectId + '</div><div class="oc-promotion-data-overview-control-bar">' + dates(scope.day) + '</div>' +
    ['material','control'].map((kind,i) => '<div class="ovui-tabs__tab"><div data-e2e="project_detail_tab_' + kind +
      '"><div class="drawer-tab">' + ['素材','调控'][i] + '</div></div></div>').join('') +
    '<div class="tab-content"><div id="material"><button id="std-drawer-add-material-btn">添加素材</button></div>' +
    '<section id="control"><div role="radiogroup"><span class="ovui-radio-item">素材起量</span><span class="ovui-radio-item">定向溢价</span></div>' +
    '<div class="adjustTask"><div class="task-dates">' + dates(day) + '</div><input placeholder="请输入任务名称或ID">' +
    '<div><span>任务状态：</span><label data-auto-id="oc-select"><input readonly value="全部"></label></div>' +
    '<div class="ovui-table__head-wrapper">' + header + '</div><div class="ovui-table__body-wrapper"><table><tbody>' +
    row(0) + extraRow + '</tbody></table></div>' + pager + '</div></section></div></aside>' +
    '<button hidden class="oc-range-picker-shortcut-item">今天</button>';
  const dom = new JSDOM(html, {url:fromList ? list : selectedUrl, runScripts:'outside-only'});
  t.after(() => dom.window.close());
  const w = dom.window, doc = w.document, select = selector => doc.querySelector(selector);
  const clicks = [];
  Object.defineProperty(w.HTMLElement.prototype,'innerText',{get() { return this.textContent.trim(); }});
  w.HTMLElement.prototype.getBoundingClientRect = () => ({width:10,height:10});
  const drawer = select('.ovui-drawer');
  const mode = (material, targeted) => {
    const tableBody = select('.adjustTask tbody'), lastHead = select('.adjustTask th:last-child');
    const oldMaterial = lastHead.textContent === '调控素材';
    select('#material').hidden = !material;
    select('#control').hidden = material;
    [...doc.querySelectorAll('.ovui-tabs__tab')].forEach((tab, i) =>
      tab.classList.toggle('ovui-tabs__tab--active', material === (i === 0)));
    [...doc.querySelectorAll('.ovui-radio-item')].forEach((radio, i) =>
      radio.classList.toggle('ovui-radio-item--checked', targeted === (i === 1)));
    lastHead.textContent = targeted ? '操作' : '调控素材';
    if (targeted && oldMaterial && materialLag) w.setTimeout(() => { tableBody.innerHTML = row(0) + extraRow; }, materialLag);
    else tableBody.innerHTML = (targeted ? row(0) : row(0).replace(taskIds[0], '0000000000000000765432')) + extraRow;
    w.history.replaceState({},'',material ? materialUrl : selectedUrl);
  };
  const pageNumber = number => {
    const root = select('.adjustTask'), items = [...root.querySelectorAll('.ovui-pagination li')];
    items[0].classList.toggle('ovui-page-turner__item--active', number === 1);
    items[1].classList.toggle('ovui-page-turner__item--active', number === 2);
    items[2].classList.toggle('ovui-page-turner__item--disabled', number === 2);
    root.querySelector('tbody').innerHTML = row(number - 1) + extraRow;
  };
  if (fromList) drawer.hidden = true; else mode(false,true);
  doc.addEventListener('click', ({target:el}) => {
    if (el.matches('.oc-promotion-product-adinfo-more-info-text')) {
      clicks.push('素材 ' + el.closest('tr').dataset.id);
      drawer.hidden = false; mode(true,false);
    } else if (el.matches('[data-e2e="project_detail_tab_control"] .drawer-tab')) {
      clicks.push('调控'); mode(false,false);
    } else if (el.matches('.ovui-radio-item') && el.textContent === '定向溢价') {
      clicks.push('定向溢价'); mode(false,true);
    } else if (el.matches('.adjustTask .ovui-pagination li')) {
      clicks.push('分页 ' + el.textContent); pageNumber(el.textContent === '1' ? 1 : 2);
    } else if (el.matches('[data-auto-id="drawer-close-btn"]')) {
      clicks.push('关闭'); drawer.hidden = true; w.history.replaceState({},'',list);
    } else if (el.matches('.task-dates [placeholder="请选择开始日期"]')) {
      clicks.push('任务日期'); select('.oc-range-picker-shortcut-item').hidden = false;
    } else if (el.matches('.oc-range-picker-shortcut-item')) {
      clicks.push('今天'); el.hidden = true;
      for (const input of doc.querySelectorAll('.task-dates input')) input.value = scope.day;
    } else clicks.push('非读取操作 ' + el.textContent);
  });
  const page = {
    async evaluate(fn,args) { return structuredClone(await w.eval('(' + fn.toString() + ')')(args)); },
    reload() { clicks.push('刷新'); mode(false,false); },
  };
  const setEmpty = () => {
    select('.adjustTask .ovui-page-total').textContent = '共 0 条记录';
    select('.adjustTask tbody').innerHTML = '<tr><td colspan="4"><div class="ovui-empty">暂无任务</div></td></tr>';
    select('.adjustTask .ovui-page-turner').remove();
    select('.adjustTask .ovui-page-select').remove();
  };
  return {page, select, clicks, setEmpty, doc, w, mode};
}

async function parkedList(t) {
  const f=fixture(t,{fromList:true});
  if (f.doc.readyState!=='complete') await new Promise(resolve=>f.w.addEventListener('load',resolve,{once:true}));
  const projectList=f.doc.body.innerHTML;
  const park=()=>{
    f.doc.title='巨量引擎广告投放平台';
    f.doc.body.innerHTML='<div id="root-common-header" class="common-navigator"></div><div id="app" class="ocean-bg"></div>';
  };
  park();
  f.page.url=async()=>f.w.location.href;
  f.page.reload=async()=>{f.clicks.push('刷新空壳');f.doc.body.innerHTML=projectList;};
  const recover=()=>closePreviousTargetDrawer(f.page,{accountId:scope.accountId,day:scope.day});
  return {...f,park,recover};
}

describe('智擎定向溢价任务的内存 DOM', {skip:!JSDOM && '请用离线测试入口提供 jsdom'}, () => {
  test('按本任务报表的唯一消耗列读分，出价、无效金额、重复列及错日不计；金额更新仍可翻页', async t => {
    const {page,select} = fixture(t);
    const head = select('.adjustTask thead tr'), row = select('.adjustTask tbody tr');
    head.insertAdjacentHTML('beforeend','<th>任务出价(元)</th><th>消耗（元）</th>');
    row.insertAdjacentHTML('beforeend','<td>300.00</td><td>0.10</td>');
    const read = () => inspectTargetTasks(page,scope);
    const first = await read();
    assert.equal(first.rows.length,1);
    assert.equal(first.rows[0].spendFen,10);
    for (const [amount,fen] of [['0.00',0],['0.11',11],['￥1,234.56',123456],['--',undefined],
      ['0.115',undefined],['1.2万',undefined],['12,34',undefined],['9007199254740992.00',undefined]]) {
      row.lastElementChild.textContent = amount;
      assert.equal((await read()).rows[0].spendFen,fen);
    }
    row.lastElementChild.textContent = '0.12';
    head.lastElementChild.textContent = '消耗合计(元)';
    assert.equal((await read()).rows[0].spendFen,undefined);
    head.lastElementChild.textContent = '消耗（元）';
    head.insertAdjacentHTML('beforeend','<th>消耗</th>');
    row.insertAdjacentHTML('beforeend','<td>5.25</td>');
    assert.equal((await read()).rows[0].spendFen,undefined);
    head.lastElementChild.remove(); row.lastElementChild.remove();
    const date = select('.task-dates input');
    date.value = '2026-12-03';
    assert.deepEqual((await read()).rows,[]);
    date.value = scope.day;
    await turnTargetTaskPage(page,scope,2,first);
  });

  test('加载帧证明任务翻页尚未发送，重试前若原页变化则禁止点击', async t => {
    const {page, select, clicks} = fixture(t);
    const before = await inspectTargetTasks(page, scope);
    const report = select('.adjustTask');
    report.setAttribute('aria-busy', 'true');
    await assert.rejects(turnTargetTaskPage(page, scope, 2), {code:taskPageBusyBeforeTurn, message:'任务报表正在加载'});
    assert.deepEqual(clicks, []);
    report.removeAttribute('aria-busy');
    const status = select('.adjustTask tbody tr td:nth-child(3)');
    status.textContent = '已暂停';
    await assert.rejects(turnTargetTaskPage(page, scope, 2, before), /翻页前任务清单或原页归属已变化/u);
    assert.deepEqual(clicks, []);
    status.textContent = '未生效';
    await turnTargetTaskPage(page, scope, 2, before);
    assert.deepEqual(clicks, ['分页 ›']);
  });

  test('从列表仅进入完整 ID 匹配的父项目，读取任务开关、状态并使用任务自己的分页', async t => {
    const {page, clicks} = fixture(t,{fromList:true});
    await openTargetTasks(page, scope);
    const first = await inspectTargetTasks(page,scope);
    assert.deepEqual(first.rows,[{id:taskIds[0],name:'测试任务0',status:'未生效',enabled:true}]);
    assert.deepEqual([first.scopeKnown,first.pagerKnown,first.total,first.page,first.size,first.hasNext],[true,true,2,1,1,true]);
    await assert.rejects(turnTargetTaskPage(page,scope,3));
    await turnTargetTaskPage(page,scope,2);
    const second = await inspectTargetTasks(page,scope);
    assert.deepEqual(second.rows,[{id:taskIds[1],name:'测试任务1',status:'未生效',enabled:false}]);
    assert.deepEqual([second.pagerKnown,second.page,second.hasNext],[true,2,false]);
    await turnTargetTaskPage(page,scope,1);
    assert.equal((await inspectTargetTasks(page,scope)).page,1);
    await leaveTargetTasks(page,scope);
    await leaveTargetTasks(page,scope);
    assert.deepEqual(clicks,['素材 ' + scope.projectId,'调控','定向溢价','分页 ›','分页 1','关闭']);
  });

  test('使用任务报表自己的日期，改为今天后刷新并重新核对选中的任务类型', async t => {
    const {page,clicks} = fixture(t,{day:'2026-12-03'});
    assert.equal((await inspectTargetTasks(page,scope)).scopeKnown,false);
    await openTargetTasks(page,scope);
    assert.deepEqual(clicks,['任务日期','今天','刷新','定向溢价']);
    assert.equal((await inspectTargetTasks(page,scope)).scopeKnown,true);
  });

  test('同一父项目的控件卡提供当天范围，平台追加 UUID 时仍按原户完整核对任务', async t => {
    const {page,select,w,clicks}=fixture(t);
    const drawer=select('.ovui-drawer'), report=select('.tab-content');
    select('.task-dates').remove();
    const card='<div class="promotion-data-overview"><div class="oc-promotion-data-overview" data-e2e="indicator_card">'+
      '<div class="custom-std-control-bar">'+dates(scope.day)+'</div></div></div>';
    drawer.insertAdjacentHTML('beforeend','<div class="drawer-content-inner">'+card+'<div class="drawer-tabs"></div></div>');
    select('.drawer-tabs').appendChild(report);
    const date='%2522'+scope.day+'%2522';
    w.history.replaceState({},'',w.location.href+'&uuid=12345678-1234-4567-8123-123456789abc&st='+date+'&et='+date);
    const view=await inspectTargetTasks(page,scope);
    assert.deepEqual([view.scopeKnown,view.total,view.rows[0]?.id],[true,2,taskIds[0]]);
    const input=select('.custom-std-control-bar input');
    input.value='2026-12-03';
    assert.equal((await inspectTargetTasks(page,scope)).scopeKnown,false);
    input.value=scope.day;
    select('.drawer-content-inner').insertAdjacentHTML('afterbegin',card);
    assert.equal((await inspectTargetTasks(page,scope)).scopeKnown,false);
    for (const candidate of drawer.querySelectorAll('.promotion-data-overview')) drawer.before(candidate);
    assert.equal((await inspectTargetTasks(page,scope)).scopeKnown,false);
    assert.deepEqual(clicks,[]);
  });

  test('定向单选项和表头先切换时等待上一张素材表的任务 ID 真正退出', async t => {
    const {page,mode} = fixture(t,{materialLag:450});
    mode(false,false);
    await openTargetTasks(page,scope);
    assert.equal((await inspectTargetTasks(page,scope)).rows[0].id,taskIds[0]);
  });

  test('原素材表是空表时，等调控任务自己的空态重新加载再报零', async t => {
    const {page,doc,mode,setEmpty,select,w} = fixture(t);
    mode(false,false);
    setEmpty();
    let refreshed = false;
    doc.addEventListener('click', event => {
      if (event.target.textContent !== '定向溢价') return;
      event.stopImmediatePropagation();
      for (const radio of doc.querySelectorAll('.ovui-radio-item')) {
        radio.classList.toggle('ovui-radio-item--checked', radio === event.target);
      }
      select('.adjustTask th:last-child').textContent = '操作';
      w.setTimeout(() => {
        const body = select('.adjustTask tbody');
        body.replaceWith(body.cloneNode(true));
        refreshed = true;
      }, 450);
    },true);
    await openTargetTasks(page,scope);
    assert.equal(refreshed,true);
    const view = await inspectTargetTasks(page,scope);
    assert.deepEqual([view.scopeKnown,view.empty,view.pagerKnown,view.total],[true,true,true,0]);
  });

  test('只有明确空表和任务分页的零记录相符才构成实测零', async t => {
    const {page,select,setEmpty} = fixture(t);
    setEmpty();
    const zero = await inspectTargetTasks(page,scope);
    assert.deepEqual([zero.scopeKnown,zero.pagerKnown,zero.empty,zero.total,zero.page,zero.size,zero.rows],[true,true,true,0,1,null,[]]);
    select('.adjustTask tbody').insertAdjacentHTML('beforeend','<tr class="ovui-t-summary"><td>共 4 项</td></tr>');
    const disputed = await inspectTargetTasks(page,scope);
    assert.equal(disputed.empty,false);
    assert.equal(disputed.pagerKnown,false);
    select('.adjustTask tbody').replaceChildren();
    assert.equal((await inspectTargetTasks(page,scope)).pagerKnown,false);
  });

  test('智擎零任务不渲染分页时，要求同一分体表自己的空态、空表体与完整范围', async t => {
    const {page,doc,select} = fixture(t);
    const root=select('.adjustTask'), body=select('.adjustTask tbody');
    root.querySelector('.ovui-pagination').remove();
    body.replaceChildren();
    const wrap=select('.adjustTask .ovui-table__body-wrapper');
    const container=doc.createElement('div');
    container.className='ovui-table__container';
    root.append(container);
    container.append(root.querySelector('.ovui-table__head-wrapper'),wrap);
    wrap.getBoundingClientRect=()=>({width:1005,height:0});
    wrap.insertAdjacentHTML('afterend','<div class="ovui-table__empty-wrapper"><div class="oc-empty" data-auto-id="oc-empty">'+
      '<span data-auto-id="oc-msg-single">暂无数据</span></div></div>');
    const component=select('.ovui-table__empty-wrapper');
    const zero=await inspectTargetTasks(page,scope);
    assert.deepEqual([zero.scopeKnown,zero.empty,zero.pagerKnown,zero.total,zero.page],[true,true,true,0,1]);
    root.append(doc.createTextNode('\n加载中...'));
    assert.equal((await inspectTargetTasks(page,scope)).scopeKnown,false);
    root.lastChild.remove();
    const hiddenRow=body.insertRow(); hiddenRow.hidden=true;
    assert.equal((await inspectTargetTasks(page,scope)).pagerKnown,false);
    hiddenRow.remove();
    root.insertAdjacentHTML('beforeend','<div class="ovui-pagination"><span class="ovui-page-total">共 5 条记录</span></div>');
    assert.equal((await inspectTargetTasks(page,scope)).pagerKnown,false);
    root.querySelector('.ovui-pagination').remove();
    root.append(component);
    assert.equal((await inspectTargetTasks(page,scope)).pagerKnown,false);
  });

  const unknown = [
    ['素材起量已选中', f => f.mode(false,false)],
    ['切换后旧素材表仍在', f => f.select('.adjustTask thead tr').insertAdjacentHTML('beforeend','<th>调控素材</th>')],
    ['错误抽屉父项目', f => { f.select('.tag-text-info__text').textContent = '项目ID：999'; }],
    ['网址与抽屉父项目不符', f => f.w.history.replaceState({},'',list.replace('manage?', 'manage/std-drawer/示例/99/2/示例?'))],
    ['网址缺结束日期', f => f.w.history.replaceState({},'',f.w.location.href+'&st=%25222026-12-04%2522')],
    ['网址日期与本日不符', f => f.w.history.replaceState({},'',f.w.location.href+'&st=%25222026-12-03%2522&et=%25222026-12-03%2522')],
    ['网址有重复户号', f => f.w.history.replaceState({},'',f.w.location.href + '&aadvid=' + scope.accountId)],
    ['网址有未核实筛选', f => f.w.history.replaceState({},'',f.w.location.href + '&filter=spend')],
    ['顶栏户号错误', f => { f.select('header').textContent = 'ID：001234'; }],
    ['任务表自己的日期缺失', f => f.select('.task-dates').remove()],
    ['任务搜索已填', f => { f.select('.adjustTask input[placeholder*="任务名称"]').value = '一条'; }],
    ['任务状态已筛选', f => { f.select('.adjustTask label input').value = '未生效'; }],
    ['任务状态没有明确回显', f => { f.select('.adjustTask label input').value = ''; }],
    ['另有筛选项', f => f.select('.adjustTask').insertAdjacentHTML('afterbegin','<input aria-label="未知筛选" value="指定项">')],
    ['任务表提示无权限', f => f.select('.adjustTask').insertAdjacentHTML('afterbegin','<p role="alert">暂无查看权限，无法访问</p>')],
    ['任务表显示零记录时页外有权限提示', f => {
      f.setEmpty();
      f.select('body').insertAdjacentHTML('beforeend','<p aria-live="assertive">没有查看权限</p>');
    }],
    ['任务根尚在加载', f => f.select('.adjustTask').insertAdjacentHTML('afterbegin','<i aria-busy="true"></i>')],
    ['另有编辑草稿', f => f.select('.ovui-drawer').insertAdjacentHTML('beforeend','<textarea>未保存草稿</textarea>')],
  ];
  for (const [title, mutate] of unknown) test(title + '时不能作为任务完整数据', async t => {
    const f = fixture(t);
    mutate(f);
    const view = await inspectTargetTasks(f.page,scope);
    assert.equal(view.scopeKnown,false,view.reason);
    assert.deepEqual(view.rows,[]);
    assert.equal(view.total,null);
    await assert.rejects(turnTargetTaskPage(f.page,scope,2));
    assert.deepEqual(f.clicks,[]);
  });

  test('任务分页缺失时不能借用项目或其他表的分页', async t => {
    const {page,select} = fixture(t);
    const taskPager = select('.adjustTask .ovui-pagination');
    const report = select('.tab-content');
    report.appendChild(taskPager);
    assert.equal((await inspectTargetTasks(page,scope)).pagerKnown,true);
    report.insertAdjacentHTML('beforeend','<table><thead><tr><th>其他表</th></tr></thead></table>');
    const ambiguous = await inspectTargetTasks(page,scope);
    assert.equal(ambiguous.scopeKnown,true);
    assert.equal(ambiguous.pagerKnown,false);
    assert.equal(ambiguous.total,null);
    taskPager.remove();
    await assert.rejects(turnTargetTaskPage(page,scope,2));
  });

  test('显示列决定 ID 归属，任务名称中的数字与不明开关不冒充实测字段', async t => {
    const {page,select} = fixture(t);
    const tr = select('.adjustTask tbody tr'), name = tr.cells[1];
    name.textContent = '品牌 ID: 123456';
    assert.equal((await inspectTargetTasks(page,scope)).rows[0].id,null);
    select('.adjustTask thead tr').insertAdjacentHTML('afterbegin','<th>任务ID</th>');
    tr.insertCell(0).textContent = taskIds[0];
    select('.adjustTask .ovui-switch').insertAdjacentHTML('afterbegin','<span class="ovui-switch__thumb--to-unchecked"></span>');
    assert.deepEqual((await inspectTargetTasks(page,scope)).rows[0],{id:taskIds[0],name:'品牌 ID: 123456',status:'未生效',enabled:null});
    name.insertAdjacentHTML('beforeend','<small>ID：998</small>');
    assert.equal((await inspectTargetTasks(page,scope)).rows[0].id,null);
  });

  test('没有证据能安全关闭当前抽屉时保留现场', async t => {
    const {page,select,clicks} = fixture(t);
    select('.ovui-drawer').insertAdjacentHTML('beforeend','<div data-dirty="true">有更改</div>');
    await assert.rejects(leaveTargetTasks(page,scope),/编辑/u);
    assert.deepEqual(clicks,[]);
  });

  test('中断恢复从唯一抽屉标签识别父项目，编辑或项目标签不明确时保留现场', async t => {
    const {page,select,clicks} = fixture(t);
    const resume = () => closePreviousTargetDrawer(page,{accountId:scope.accountId,day:scope.day});
    const drawer = select('.ovui-drawer');
    drawer.insertAdjacentHTML('beforeend','<div class="tag-text-info__text">项目ID：222</div>');
    await assert.rejects(resume());
    drawer.lastElementChild.remove();
    drawer.insertAdjacentHTML('beforeend','<textarea>草稿</textarea>');
    await assert.rejects(resume(),/编辑/u);
    drawer.lastElementChild.remove();
    await resume();
    await resume();
    assert.deepEqual(clicks,['关闭']);
  });

  test('核实同户列表恢复后清除标记，下一次独立空壳可再次恢复',async t=>{
    const f=await parkedList(t);
    const remount=f.page.reload;
    f.page.reload=async()=>{f.w.setTimeout(remount,30);};
    await f.recover();
    assert.deepEqual(f.clicks,['刷新空壳']);
    assert.equal(f.w.sessionStorage.getItem(shellReloadKey),null);
    // A healthy round also clears a marker left by an older browser worker.
    f.w.sessionStorage.setItem(shellReloadKey,'1');
    await f.recover();
    assert.equal(f.w.sessionStorage.getItem(shellReloadKey),null);
    f.park();
    await f.recover();
    assert.deepEqual(f.clicks,['刷新空壳','刷新空壳']);
    assert.equal(f.w.sessionStorage.getItem(shellReloadKey),null);
  });

  test('空壳恢复拒绝另一户、多户查询、编辑草稿和登录页面',async t=>{
    const f=await parkedList(t);
    for (const query of ['?aadvid=123','?aadvid=00123&aadvid=123','?aadvid=00123&filter=%7B%22state%22%3A1%7D']) {
      f.w.history.replaceState({},'',list.replace(/\?.*$/u,query));
      await assert.rejects(f.recover(),/户号|筛选/u);
    }
    f.w.history.replaceState({},'',list);
    f.doc.title='巨量引擎登录';
    await assert.rejects(f.recover(),/顶栏户号/u);
    f.park();
    f.doc.body.insertAdjacentHTML('beforeend','<form hidden><textarea data-unsaved="true"></textarea></form>');
    await assert.rejects(f.recover(),/顶栏户号/u);
    f.park();
    f.page.url=async()=>list+'9';
    await assert.rejects(f.recover(),/地址已变化/u);
    assert.deepEqual(f.clicks,[]);
  });

  test('空壳恢复后仍要求唯一完整的顶栏户号，拒绝另一户的已载入列表',async t=>{
    const f=await parkedList(t);
    const remount=f.page.reload;
    f.page.reload=async()=>{
      await remount();
      f.select('.navigator-ocean-navigator-user-account-info-description-default').textContent='ID：123';
    };
    await assert.rejects(f.recover(),/不能核实管理页顶栏户号/u);
    assert.deepEqual(f.clicks,['刷新空壳']);
    assert.equal(f.w.sessionStorage.getItem(shellReloadKey),'1');
    f.select('.navigator-ocean-navigator-user-account-info-description-default').textContent='ID：'+scope.accountId;
    const root=f.select('.common-table-root');
    root.hidden=true;
    await assert.rejects(f.recover(),/尚未核实本户项目列表/u);
    assert.equal(f.w.sessionStorage.getItem(shellReloadKey),'1');
    root.hidden=false;
    root.setAttribute('aria-busy','true');
    await f.recover();
    assert.equal(f.w.sessionStorage.getItem(shellReloadKey),'1');
    root.removeAttribute('aria-busy');
    await f.recover();
    assert.equal(f.w.sessionStorage.getItem(shellReloadKey),null);
  });

  test('空壳永久未完成时即使跨盘点轮也只尝试一次',async t=>{
    const f=await parkedList(t);
    f.page.reload=async()=>{f.clicks.push('刷新空壳');};
    await assert.rejects(f.recover(),/重新加载后尚未显示本户项目列表/u);
    await assert.rejects(f.recover(),/空壳已尝试重新加载/u);
    assert.deepEqual(f.clicks,['刷新空壳']);
    assert.equal(f.w.sessionStorage.getItem(shellReloadKey),'1');
  });
});
