import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, test } from 'node:test';
import { inspectInventoryProjects, prepareInventoryProjects, turnInventoryProjectPage } from '../scripts/inventory-project-list.mjs';

const require = createRequire(import.meta.url);
let JSDOM;
try { ({JSDOM} = require(process.env.LEGACY_TEST_JSDOM || 'jsdom')); }
catch (error) { if (process.env.LEGACY_TEST_JSDOM || error.code !== 'MODULE_NOT_FOUND') throw error; }
const scope = {accountId:'001100', day:'2026-12-04'};
const manage = 'https://ad.oceanengine.com/ad/web/std/manage';
const clean = manage + '?aadvid=' + scope.accountId + '&filter=%7B%7D';
const filtered = manage + '?aadvid=' + scope.accountId + '&filter=%7B%22stat_cost%22%3A1%7D';
const dayBefore = '2026-12-03';
const search = '输入项目ID或名称后回车搜索';
const projects = [{id:'0001234567890123456789', name:'加载失败复盘', spend:'0.00'}, {id:'0002', name:'第二个项目', spend:'8.00'}];

// All HTML and navigation live in memory. No resources, browser profiles or
// external handlers are installed. Only a unique query/pagination target clicks.
function fixture(t, initial = {}) {
  const state = {address:clean, account:scope.accountId, date:scope.day, status:'不限', query:'', chips:[],
    projects, page:1, size:1, emptyLabel:'暂无项目', ...initial};
  const calls = [];
  let dom;
  function render() {
    dom?.window.close();
    const target = state.projects.slice((state.page - 1) * state.size, state.page * state.size);
    const records = target.map(row => '<tr><td>' + row.name + '\n<div class="oc-promotion-product-adinfo-id-wrap">ID：' +
      row.id + '</div></td><td>' + row.spend + '</td></tr>').join('');
    const total = state.total ?? state.projects.length;
    const pages = Math.max(1, Math.ceil(total / state.size));
    const pageButtons = Array.from({length:pages}, (_, i) => '<li class="ovui-page-turner__item' +
      (i + 1 === state.page ? ' ovui-page-turner__item--active' : '') + '" data-page="' + (i + 1) + '">' + (i + 1) + '</li>').join('');
    const html = '<!doctype html><div class="navigator-ocean-navigator-user-account-info-description-default">ID：' + state.account + '</div>' +
      '<div class="oc-promotion-tool-bar">12-04 09:35更新<input placeholder="请选择开始日期" value="' + state.date +
      '"><input placeholder="请选择结束日期" value="' + state.date + '"></div>' +
      '<div class="common-table-root"><input placeholder="' + search + '" value="' + state.query +
      '"><div class="oc-row-cascader"><input readonly value="' + state.status + '"></div>' +
      '<div data-e2e="project_more_filter__promotionMoreFilter"><button>更多筛选</button></div>' +
      state.chips.map(chip => '<b class="oc-filter-echo-item">' + chip + '</b>').join('') +
      '<div class="ovui-table__head-wrapper"><table><thead><tr><th class="ovui-th">项目名称</th><th>消耗(元)</th></tr></thead></table></div>' +
      '<div class="ovui-table__body-wrapper"><table><tbody>' + (records || '<tr><td>\n' + state.emptyLabel + '\n</td></tr>') +
      (state.summary || '') + '</tbody></table></div>' +
      '<div class="ovui-pagination"><span class="ovui-page-total">共 ' + total + ' 条记录</span>' +
      '<div class="ovui-page-select"><input readonly value="' + state.size + ' 条/页"></div><ul class="ovui-page-turner">' + pageButtons +
      '<li class="next ' + (state.page < pages ? '' : 'ovui-page-turner__item--disabled') + '"><i class="ovui-page-turner__next-icon"></i></li></ul></div></div>' +
      '<aside><div class="ovui-pagination"><ul class="ovui-page-turner"><li class="other">1</li><li class="other"><i class="ovui-page-turner__next-icon"></i></li></ul></div></aside>' +
      (state.extra || '');
    dom = new JSDOM(html, {url:state.address, runScripts:'outside-only'});
    const {document, HTMLElement} = dom.window;
    Object.defineProperty(HTMLElement.prototype, 'innerText', {get() { return this.textContent; }});
    HTMLElement.prototype.getBoundingClientRect = function () {
      return this.closest('[hidden]') ? {width:0, height:0} : {width:120, height:20};
    };
    for (const button of document.querySelectorAll('[data-page],li.next')) button.onclick = () => {
      state.page = button.dataset.page ? Number(button.dataset.page) : state.page + 1;
      calls.push('项目页 ' + state.page);
      render();
    };
    document.querySelector('input[placeholder="请选择开始日期"]').onclick = () => {
      const today = document.createElement('button');
      today.className = 'oc-range-picker-shortcut-item';
      today.textContent = '今天';
      today.onclick = () => { calls.push('今天'); state.date = scope.day; render(); };
      document.body.append(today);
    };
    document.querySelector('.oc-row-cascader input').onclick = () => {
      const all = document.createElement('div');
      all.setAttribute('role', 'option');
      all.textContent = '不限';
      all.onclick = () => { calls.push('全部项目状态'); state.status = '不限'; render(); };
      document.body.append(all);
    };
    document.querySelector('[data-e2e="project_more_filter__promotionMoreFilter"] button').onclick = () => {
      const modal = document.createElement('div');
      modal.className = 'ovui-modal';
      modal.innerHTML = '<h2>项目消耗</h2><button>重置筛选项</button><button>确定</button>';
      document.body.append(modal);
      let reset = false;
      modal.querySelector('button').onclick = () => { reset = true; };
      modal.querySelector('button:last-child').onclick = () => {
        assert.equal(reset, true); calls.push('重置项目筛选'); state.chips = []; render();
      };
    };
  }
  function locate(selector) {
    const filter = '.ovui-modal:has-text("项目消耗"):has-text("重置筛选项")';
    let root = dom.window.document;
    if (selector.startsWith(filter + ' ')) {
      const matches = [...root.querySelectorAll('.ovui-modal')].filter(el => el.innerText.includes('项目消耗') && el.innerText.includes('重置筛选项'));
      assert.equal(matches.length, 1);
      root = matches[0];
      selector = selector.slice(filter.length).trim();
    }
    const exact = /:text-is\("([^"]+)"\)$/u.exec(selector);
    const query = exact ? selector.slice(0, exact.index) || '*' : selector;
    const nodes = [...root.querySelectorAll(query)].filter(el => !exact || el.innerText.trim() === exact[1]);
    assert.equal(nodes.length, 1, '页面动作必须指向唯一控件 ' + selector);
    return nodes[0];
  }
  render();
  t.after(() => dom.window.close());
  const page = {
    url:async () => state.address,
    evaluate:async (fn, args) => structuredClone(dom.window.eval('(' + fn.toString() + ')')(args)),
    goto:async url => { calls.push('进入 ' + url); state.address = url; render(); },
    reload:async () => { calls.push('刷新项目表'); render(); },
    click:async selector => locate(selector).click(),
    fill:async (selector, value) => { assert.equal(locate(selector).placeholder, search); state.query = value; },
    press:async (selector, key) => {
      assert.equal(locate(selector).placeholder, search); assert.equal(key, 'Enter'); calls.push('清空项目搜索'); render();
    },
  };
  return {page, state, calls, render, document:() => dom.window.document};
}

describe('无消耗筛选的智擎项目盘点（离线 DOM）', {skip:!JSDOM && '可设置 LEGACY_TEST_JSDOM 启用内存 DOM 测试'}, () => {
  test('从空白专用标签进入全量列表，保留零消耗、前导零 ID 和同一行名称，只翻本表', async t => {
    const {page, calls} = fixture(t, {address:'about:blank'});
    await prepareInventoryProjects(page, scope);
    const first = await inspectInventoryProjects(page, scope);
    assert.equal(first.scopeKnown, true);
    assert.equal(first.pagerKnown, true);
    assert.equal(first.updated, '12-04 09:35更新');
    assert.equal(first.total, 2);
    assert.deepEqual(first.rows, [{id:projects[0].id, name:projects[0].name}]);
    await turnInventoryProjectPage(page, scope, 2);
    const next = await inspectInventoryProjects(page, scope);
    assert.equal(next.page, 2);
    assert.equal(next.hasNext, false);
    assert.deepEqual(next.rows, [{id:projects[1].id, name:projects[1].name}]);
    await assert.rejects(turnInventoryProjectPage(page, scope, 3), /分页/u);
    await turnInventoryProjectPage(page, scope, 1);
    assert.equal((await inspectInventoryProjects(page, scope)).page, 1);
    assert.deepEqual(calls, ['进入 ' + clean, '项目页 2', '项目页 1']);
  });

  test('进入列表后动态追加 UUID 时重新核实整条地址，期间切换户号不能继续取数', async t => {
    const uuid='12345678-1234-4567-8123-123456789abc';
    const dayQuery='&st=%2522'+scope.day+'%2522&et=%2522'+scope.day+'%2522';
    for (const changed of [clean+'&uuid='+uuid,clean+dayQuery,clean.replace('aadvid='+scope.accountId,'aadvid=99')+'&uuid='+uuid]) {
      const f=fixture(t,{address:'about:blank'});
      const readUrl=f.page.url;
      let updated=false;
      f.page.url=async()=>{
        const address=await readUrl();
        if (!updated && address===clean) {
          updated=true;
          f.state.address=changed;f.render();
        }
        return address;
      };
      if (changed.startsWith(clean)) {
        await prepareInventoryProjects(f.page,scope);
        assert.equal((await inspectInventoryProjects(f.page,scope)).total,2);
      } else {
        await assert.rejects(prepareInventoryProjects(f.page,scope),/本户/u);
        assert.equal((await inspectInventoryProjects(f.page,scope)).scopeKnown,false);
      }
      assert.equal(updated,true);
    }
  });

  test('专用项目列表残留业绩消耗、搜索、日期或状态时只调整查询条件并在刷新后核实', async t => {
    const {page, calls} = fixture(t, {address:filtered, date:dayBefore, query:'旧搜索', status:'已暂停', chips:['项目消耗：大于等于0.1元']});
    assert.equal((await inspectInventoryProjects(page, scope)).scopeKnown, false);
    await prepareInventoryProjects(page, scope);
    const view = await inspectInventoryProjects(page, scope);
    assert.equal(view.pagerKnown, true);
    assert.equal(view.total, 2);
    assert.deepEqual(calls, ['进入 ' + clean, '今天', '清空项目搜索', '全部项目状态', '重置项目筛选', '刷新项目表']);
  });

  test('已绑定同户列表的首帧尚未显示顶栏时，纯读复核后才刷新', async t => {
    const f=fixture(t);
    f.document().querySelector('.navigator-ocean-navigator-user-account-info-description-default').remove();
    const evaluate=f.page.evaluate;
    let probes=0;
    f.page.evaluate=async (fn,args)=>{
      const view=await evaluate(fn,args);
      if (fn.name==='projectSurface' && ++probes===1) {
        assert.equal(view.reason,'尚未显示投放户号。');
        assert.deepEqual(f.calls,[]);
        f.render();
      }
      return view;
    };
    await prepareInventoryProjects(f.page,scope);
    assert.equal((await inspectInventoryProjects(f.page,scope)).total,2);
    assert.ok(probes>=2);
    assert.deepEqual(f.calls,['刷新项目表']);
  });

  test('盘点复核时遇到错户、权限提示、未保存编辑或多个项目表即停止', async t => {
    const header='.navigator-ocean-navigator-user-account-info-description-default';
    for (const [change,expected] of [
      [f=>{f.state.account='123';f.render();}, /顶栏完整户号不符/u],
      [f=>{f.state.extra='<p>您没有查看此账户的权限</p>';f.render();f.document().querySelector(header).remove();}, /权限/u],
      [f=>{f.state.extra='<div class="edit-budget">未保存的表单</div>';f.render();f.document().querySelector(header).remove();}, /未保存编辑/u],
      [f=>{const root=f.document().querySelector('.common-table-root');root.after(root.cloneNode(true));}, /唯一的通投项目表/u],
    ]) {
      const f=fixture(t);
      f.document().querySelector(header).remove();
      const evaluate=f.page.evaluate;
      let probes=0;
      f.page.evaluate=async (fn,args)=>{
        const view=await evaluate(fn,args);
        if (++probes===1) change(f);
        return view;
      };
      await assert.rejects(prepareInventoryProjects(f.page,scope),expected);
      assert.equal(probes,2);
      assert.deepEqual(f.calls,[]);
    }
  });

  test('盘点核验中发生未知路径或改户时，在第一次读回不一致地址后停止', async t => {
    for (const changed of [clean.replace('aadvid='+scope.accountId,'aadvid=99'),manage+'/editor?aadvid='+scope.accountId]) {
      const f=fixture(t);
      const evaluate=f.page.evaluate;
      let probes=0;
      f.page.evaluate=async (fn,args)=>{
        if (++probes===1) {f.state.address=changed;f.render();}
        return evaluate(fn,args);
      };
      await assert.rejects(prepareInventoryProjects(f.page,scope),/不是本户智擎通投项目列表/u);
      assert.equal(probes,1);
      assert.deepEqual(f.calls,[]);
    }
  });

  test('盘点原列表一直未出现顶栏时，在读取时限内返回原缺口', async t => {
    const f=fixture(t);
    f.document().querySelector('.navigator-ocean-navigator-user-account-info-description-default').remove();
    const evaluate=f.page.evaluate;
    let now=Date.now(), probes=0;
    t.mock.method(Date,'now',()=>now);
    f.page.evaluate=async (fn,args)=>{
      const view=await evaluate(fn,args);
      if (++probes===2) now+=8000;
      return view;
    };
    await assert.rejects(prepareInventoryProjects(f.page,scope),/尚未显示投放户号/u);
    assert.equal(probes,2);
    assert.deepEqual(f.calls,[]);
  });

  test('已核实的项目空表回报零，汇总矛盾、缺少本表空态或无权时不能确认为零', async t => {
    const {page, state, render} = fixture(t, {projects:[]});
    const read = () => inspectInventoryProjects(page, scope);
    assert.deepEqual(await read(), {scopeKnown:true, pagerKnown:true, busy:false, page:1, size:1,
      total:0, hasNext:false, empty:true, rows:[], sortKey:'[]', updated:'12-04 09:35更新'});
    for (const patch of [
      {emptyLabel:'暂无素材'},
      {emptyLabel:'', extra:'<aside>暂无项目</aside>'},
      {summary:'<tr class="ovui-t-summary"><td>共 3 项</td></tr>'},
      {extra:'<p>您没有查看此账户的权限</p>'},
      {extra:'<strong role="alert">网络异常</strong>'},
    ]) {
      Object.assign(state, {emptyLabel:'暂无项目', extra:'', summary:''}, patch); render();
      const view = await read();
      assert.equal(view.empty, false);
      assert.equal(view.pagerKnown, false);
    }
  });

  test('地址、户号、统计日、筛选或表范围未核实均不返回其他对象，也不翻页', async t => {
    const {page, state, calls, render} = fixture(t);
    const defaults = {...state};
    for (const patch of [
      {address:clean + '&aadvid=001100'}, {address:manage + '?aadvid=' + scope.accountId + '&other=1'}, {address:filtered},
      {address:clean.replace('ad.oceanengine.com', 'example.invalid')}, {account:'0011000'}, {account:'001100abc'},
      {date:dayBefore}, {status:'已关闭'}, {query:'0002'}, {chips:['项目消耗：大于等于0.1元']},
      {extra:'<div class="navigator-ocean-navigator-user-account-info-description-default">ID：001100</div>'},
      {extra:'<textarea>已有草稿</textarea>'}, {extra:'<div role="dialog">预算草稿</div>'},
    ]) {
      Object.assign(state, defaults, patch); render();
      const read = await inspectInventoryProjects(page, scope);
      assert.equal(read.scopeKnown, false);
      assert.equal(read.total, null);
      assert.deepEqual(read.rows, []);
      await assert.rejects(turnInventoryProjectPage(page, scope, 2));
    }
    assert.deepEqual(calls, []);
  });

  test('不离开未经核实的标签、权限提示或已有编辑', async t => {
    const {page, state, calls, render} = fixture(t);
    const defaults = {...state};
    for (const patch of [{account:'7'}, {address:manage + '/editor?aadvid=001100'}, {extra:'<div class="edit-budget">编辑预算</div>'},
      {extra:'<p>项目列表加载失败</p>'}, {extra:'<div class="ovui-drawer"><button>保存</button></div>'}]) {
      Object.assign(state, defaults, patch); render();
      await assert.rejects(prepareInventoryProjects(page, scope));
    }
    assert.deepEqual(calls, []);
  });
});
