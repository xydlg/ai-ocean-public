import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import * as mod from '../support/oceanengine-ad-monitor-egolite-02e/scripts/premium-action-page.mjs';
import {premiumDOM} from '../support/oceanengine-ad-monitor-egolite-02e/scripts/premium-form-page.mjs';
import { managedPageAdapter, managedPageOperation } from '../src/dashboard/platform-managed-page.mjs';

let JSDOM;
try {
  ({ JSDOM } = createRequire(import.meta.url)(process.env.LEGACY_TEST_JSDOM || 'jsdom')); } catch (error) { if (process.env
    .LEGACY_TEST_JSDOM || error.code !== 'MODULE_NOT_FOUND') throw error; }
const test = (title, fn) => nodeTest(title, { skip: !JSDOM && '请用仓库的离线入口提供 jsdom' }, fn);
const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(
  new Date());
const scope = { accountId: '00019', projectId: '000800000000000000009', day };
const task = { id: '000800000000000000051', name: '同名任务', status: '未生效', enabled: false, page: 1 };
const otherId = task.id + '9';
const audience = { regions: ['浙江'], genders: ['女'], ages: [] };
const detail = {
  accountId: scope.accountId,
  projectId: scope.projectId,
  taskId: task.id,
  name: task.name,
  enabled: false,
  status: task.status,
  pricingMode: 'percent',
  rate: '5',
  parentBidFen: 2000,
  taskBidFen: 2100,
  audience
};

function action(kind = 'premiumRate', evidence = {}) {
  return {
    kind,
    edition: 'standard',
    accountId: scope.accountId,
    projectId: scope.projectId,
    taskId: task.id,
    ...(kind === 'premiumRate' ? { expectedRate: '5', targetRate: '7.5', direction: 'increase' } : { expectedEnabled: false,
      targetEnabled: true, direction: 'enable' }),
    assetEvidence: { kind, ...detail, ...evidence }
  };
}

function fixture(t, options = {}) {
  const { absolute = false, confirmCancel = false, readbackRate, pages = false, shared, slow = false } = options;
  const url = 'https://ad.oceanengine.com/ad/web/std/manage/std-drawer/adjust/' + scope.projectId + '/2/tasks?aadvid=' + scope
  .accountId;
  const listURL = 'https://ad.oceanengine.com/ad/web/std/manage?aadvid=' + scope.accountId + '&filter=%7B%7D';
  const dom = new JSDOM('<body></body>', { url: options.fromList || options.inlineDrawer ? listURL : url, runScripts: 'outside-only' }),
    w = dom.window,
    d = w.document;
  t.after(() => w.close());
  Object.defineProperty(w.HTMLElement.prototype, 'innerText', { get() { return this.textContent.trim(); } });
  w.HTMLElement.prototype.getBoundingClientRect = () => ({ width: 10, height: 10 });
  const s = selector => d.querySelector(selector);
  const events = shared?.events ?? [],
    outcomes = shared?.outcomes ?? { rate: '5', enabled: false, parent: '20.00', status: task.status };
  let pageNo = 1;
  const row = (id, enabled) => '<tr><td class="td-switch"><div data-auto-id="oc-switch"><div class="ovui-switch' + (enabled ?
      ' ovui-switch--checked' : '') +
    '" data-e2e="switch"><i' + (enabled ? '' : ' class="ovui-switch__thumb--to-unchecked"') + '></i></div></div></td>' +
    '<td><span>' + task.name + '</span>\n<span>任务ID：' + id + '</span></td><td>' + outcomes.status +
    '</td><td><button class="oc-promotion-operation-action-item">编辑</button>' +
    '<button class="oc-promotion-operation-action-item">删除</button></td></tr>';
  const paintRows = () => {
    const body = s('.adjustTask tbody');
    body.innerHTML = pages ? (pageNo === 1 ? row(otherId, true) : row(task.id, outcomes.enabled)) : row(otherId, true) + row(task.id,
      outcomes.enabled);
    const pag = s('.ovui-pagination ul');
    pag.innerHTML = pages ? '<li ' + (pageNo === 1 ? 'class="ovui-page-turner__item--active"' : '') + '>1</li><li ' + (pageNo === 2 ?
      'class="ovui-page-turner__item--active"' : '') + '>2</li><li ' + (pageNo === 2 ? 'class="ovui-page-turner__item--disabled"' :
      '') + '><span class="ovui-page-turner__next-icon">›</span></li>' : '<li class="ovui-page-turner__item--active">1</li>';
  };
  const render = () => {
    d.body.innerHTML = '<header class="navigator-ocean-navigator-user-account-info-description-default">ID：' + scope.accountId +
      '</header>' +
      '<div class="common-table-root"><input placeholder="输入项目ID或名称后回车搜索"><table><tbody><tr><td><span class="oc-promotion-product-adinfo-id-wrap">ID：' +
      scope.projectId + '</span></td><td><div class="setting-item"><span>出价</span><span>' + outcomes.parent +
      ' 元</span></div></td></tr></tbody></table></div>' +
      '<aside class="ovui-drawer" role="dialog"><span class="tag-text-info__text">项目ID：' + scope.projectId + '</span>' +
      '<div class="ovui-tabs__tab--active"><div data-e2e="project_detail_tab_control">调控</div></div>' +
      '<div class="tab-content"><div role="radiogroup"><span class="ovui-radio-item">素材起量</span><span class="ovui-radio-item ovui-radio-item--checked">定向溢价</span></div>' +
      '<div class="adjustTask"><input readonly placeholder="请选择开始日期" value="' + day +
      '"><input readonly placeholder="请选择结束日期" value="' + day + '">' +
      '<input placeholder="请输入任务名称或ID"><div><span>任务状态：</span><label data-auto-id="oc-select"><input readonly value="全部"></label></div>' +
      '<div class="ovui-table__head-wrapper"><table><thead><tr><th>开关</th><th>任务名称</th><th>任务状态</th><th>操作</th></tr></thead></table></div>' +
      '<div class="ovui-table__body-wrapper"><table><tbody></tbody></table></div><div class="ovui-pagination"><span class="ovui-page-total">共 2 条记录</span>' +
      '<div class="ovui-page-select"><input value="' + (pages ? '1' : '10') +
      ' 条/页"></div><ul class="ovui-page-turner"></ul></div></div></div></aside>';
    if (options.closeable !== false) s('.ovui-drawer').insertAdjacentHTML('afterbegin',
      '<button data-auto-id="drawer-close-btn">关闭</button>');
    paintRows();
  };
  const list = () => {
    d.body.innerHTML = '<header class="navigator-ocean-navigator-user-account-info-description-default">ID：' + scope.accountId +
      '</header>' +
      '<div class="oc-promotion-tool-bar"><input readonly placeholder="请选择开始日期" value="' + day +
      '"><input readonly placeholder="请选择结束日期" value="' + day + '"></div>' +
      '<section class="common-table-root"><input placeholder="输入项目ID或名称后回车搜索"><div class="oc-row-cascader"><input readonly value="不限"></div>' +
      '<div data-e2e="project_more_filter__promotionMoreFilter"><button>更多筛选</button></div>' +
      '<div class="ovui-table__head-wrapper"><table><thead><tr><th class="ovui-th">项目名称</th></tr></thead></table></div>' +
      '<div class="ovui-table__body-wrapper"><table><tbody><tr><td><div class="oc-promotion-product-adinfo-id-wrap">ID：' + scope
      .projectId + '</div>' +
      '<span class="oc-promotion-product-adinfo-more-info-text">素材</span></td></tr></tbody></table></div>' +
      '<div class="ovui-pagination"><span class="ovui-page-total">共 1 条记录</span><label class="ovui-page-select"><input readonly value="10 条/页"></label>' +
      '<ul class="ovui-page-turner"><li class="ovui-page-turner__item--active">1</li></ul></div></section>';
  };
  const editor = id => {
    const price = (Number(outcomes.parent) * (1 + Number(outcomes.rate) / 100)).toFixed(2);
    const radio = (name, checked) => '<span class="ovui-radio-item' + (checked ? ' ovui-radio-item--checked' : '') + '">' + name +
      '</span>';
    d.body.insertAdjacentHTML('beforeend', '<section class="oriented-control"><h2>编辑定向溢价调控任务</h2><span>项目ID：' + scope.projectId +
      '</span>' +
      '<div><h3>调控定向</h3><label><input type="checkbox" checked>地域</label><label><input type="checkbox" checked>性别</label><label><input type="checkbox">年龄</label>' +
      '<div><h4>项目已选地域</h4><ul><li>江苏</li><li>浙江</li></ul></div><div><h4>调控地域列表</h4><ul><li>浙江</li></ul></div>' +
      '<div><h4>性别</h4><label><input type="checkbox">男</label><label><input type="checkbox" checked>女</label></div></div>' +
      '<div><h3>调控出价</h3><div role="radiogroup">' + radio('按百分比', !absolute) + radio('按绝对值', absolute) + '</div>' +
      '<div class="table"><div class="table-row"><div>字段</div><div>当前项目设置</div><div>调控修改规则</div><div>调控任务设置</div></div>' +
      '<div class="table-row"><div>出价(元)</div><div class="base">' + outcomes.parent + ' 元</div><div>' +
      (absolute ? '按绝对值' : '增幅<div class="oc-row-input-number"><input type="text" value="' + outcomes.rate +
        '"><span>%</span></div>') +
      '</div><div class="quote">' + (absolute ? '<div class="oc-row-input-number"><input value="23.05"><span>元</span></div>' :
        price + ' 元') + '</div></div></div></div>' +
      '<div><h3>调控日预算</h3>' + radio('不限', true) + radio('设置预算', false) + '</div><div><h3>任务名称</h3><textarea>' + task.name +
      '</textarea></div>' +
      '<footer><button>取消</button><button>确定</button></footer></section>');
    const f = s('.oriented-control');
    if (options.siblingEditor) {
      if (options.loadingName) {
        const name=f.querySelector('textarea');
        name.value='定向调控任务_YYYY_MM_DD_HH:MM:SS';
        w.setTimeout(()=>{name.value=task.name;},180);
      }
      d.body.insertAdjacentHTML('beforeend','<div class="ovui-drawer"><div class="oc-drawer-body-wrap"><div class="oc-default-slot"></div><div class="oc-drawer-footer"><div class="custom-footer"><div class="three-footer-but"></div></div></div></div></div>');
      const shell=d.body.lastElementChild;
      shell.querySelector('.oc-default-slot').append(f);
      const footer=shell.querySelector('.three-footer-but');
      const okFooter=footer.cloneNode(false);
      footer.after(okFooter);
      const [cancel,ok]=f.querySelectorAll('footer button');
      footer.append(cancel);okFooter.append(ok);
      footer.firstElementChild.onclick=()=>{events.push('cancel '+id);shell.remove();};
      const band=f.querySelector('.table');
      band.className='control-table';band.firstElementChild.className='table-header';
      for (const row of band.children) {
        row.firstElementChild.remove();
        for (const cell of row.children) cell.className+=' table-col';
      }
      band.querySelector('.base').prepend('出价：');
      const rule=band.querySelector('.oc-row-input-number');
      rule.prepend('增幅');
      f.querySelector('h3').textContent='其他人群布局';
    }
    f.addEventListener('input', e => {
      events.push('input ' + id);
      if (e.target.matches('.oc-row-input-number input') && !absolute) {
        const quote = () => { f.querySelector('.quote').textContent = (Number(outcomes.parent) * (1 + Number(e.target.value) /
            100)).toFixed(2) + ' 元'; };
        if (slow) w.setTimeout(quote, 140);
        else quote();
      }
    });
    f.addEventListener('click', e => {
      if (e.target.textContent === '确定') { events.push('save ' + id);
        outcomes.rate = f.querySelector('.oc-row-input-number input').value;
        f.remove(); }
      if (e.target.textContent === '取消') {
        events.push('cancel ' + id);
        if (!confirmCancel) return f.remove();
        d.body.insertAdjacentHTML('beforeend',
          '<div class="ovui-modal" role="dialog"><p>关闭后未保存的设置将不会保留，确定要关闭吗？</p><button>取消</button><button>确认关闭</button></div>');
        s('.ovui-modal button:last-child').onclick = () => { events.push('discard ' + id);
          s('.ovui-modal').remove();
          f.remove(); };
      }
    });
  };
  d.addEventListener('click', e => {
    const el = e.target,
      tr = el.closest('.adjustTask tbody tr');
    if (el.matches('.oc-promotion-product-adinfo-more-info-text')) { events.push('open project');
      w.history.replaceState({}, '', url);
      render(); return; }
    if (el.matches('[data-auto-id="drawer-close-btn"]')) { events.push('close project');
      w.history.replaceState({}, '', listURL);
      list(); return; }
    if (el.closest('.ovui-pagination li')) { const target = el.closest('li');
      pageNo = target.textContent === '1' ? 1 : 2;
      events.push('page ' + pageNo);
      paintRows(); }
    if (!tr) return;
    const id = tr.cells[1].lastElementChild.textContent.split('：')[1];
    if (el.matches('.oc-promotion-operation-action-item')) { events.push(el.textContent + ' ' + id); if (el.textContent === '编辑')
        editor(id); }
    if (el.closest('.ovui-switch')) { events.push('toggle ' + id);
      outcomes.enabled = !outcomes.enabled;
      paintRows(); }
  });
  if (options.fromList) list();
  else render();
  let remote;
  const page = {
    url: async () => remote ? remote.page.url() : w.location.href,
    async reload() {
      if (remote) return remote.page.reload();
      events.push('reload');
      if (readbackRate) outcomes.rate = readbackRate;
      if (!options.noReload) remote = fixture(t, { ...options, fromList: !s('.ovui-drawer'), shared: { events, outcomes } });
    },
    async evaluate(fn, args) {
      if (remote) return remote.page.evaluate(fn, args);
      return structuredClone(await w.eval('(' + fn.toString() + ')')(args));
    },
  };
  const grant = () => ({ expiresAt: Date.now() + 5000, validForMs: 5000, pageClock: { origin: w.performance.timeOrigin, start: w
        .performance.now() } });
  return { s: q => remote ? remote.s(q) : s(q), events, page, get d() { return remote?.d ?? d; }, get w() { return remote?.w ?? w; },
    grant: () => remote ? remote.grant() : grant(), outcomes };
}

test('详情从同名任务的完整 ID 打开，读取百分比、人群与两个价格，只取消自己的表单', async t => {
  assert.equal(typeof mod.readPremiumTaskDetail, 'function');
  const f = fixture(t, { confirmCancel: true });
  const actual = await mod.readPremiumTaskDetail(f.page, scope, task);
  for (const [key, value] of Object.entries(detail)) assert.deepEqual(actual[key], value, key);
  assert.deepEqual(f.events, ['编辑 ' + task.id, 'cancel ' + task.id, 'discard ' + task.id]);
  assert.equal(f.s('.oriented-control'), null);
});

test('同户同日的抽屉控件卡与三列出价表单，可只读核价并取消同一编辑抽屉',async t=>{
  const f=fixture(t,{siblingEditor:true,loadingName:true});
  const report=f.s('.tab-content'), drawer=f.s('.ovui-drawer');
  for (const row of report.querySelectorAll('.adjustTask tbody tr')) row.cells[2].append('\n保');
  f.s('.setting-item').append(f.d.createElement('iconpark-icon'));
  const dateInputs=[...report.querySelectorAll('input[placeholder^="请选择"]')];
  drawer.insertAdjacentHTML('beforeend','<div class="drawer-content-inner"><div class="promotion-data-overview"><div class="oc-promotion-data-overview" data-e2e="indicator_card"><div class="custom-std-control-bar"></div></div></div><div class="drawer-tabs"></div></div>');
  f.s('.custom-std-control-bar').append(...dateInputs);
  f.s('.drawer-tabs').append(report);
  const date='%2522'+day+'%2522';
  f.w.history.replaceState({},'',f.w.location.href+'&uuid=12345678-1234-4567-8123-123456789abc&st='+date+'&et='+date);
  const value=await mod.readPremiumTaskDetail(f.page,scope,task,{pricingOnly:true});
  assert.deepEqual([value.taskId,value.status,value.rate,value.parentBidFen,value.taskBidFen,value.audience],
    [task.id,task.status,'5',2000,2100,undefined]);
  assert.deepEqual(value.budget, {mode: 'unlimited', amountFen: null});
  assert.deepEqual(f.events,['编辑 '+task.id,'cancel '+task.id]);
  dateInputs[1].value='2020-01-01';
  await assert.rejects(()=>mod.readPremiumTaskDetail(f.page,scope,task,{pricingOnly:true}));
  assert.equal(f.events.length,2);
});

test('读价在进表单前和取消后遇到任务表加载瞬态，核实原任务再继续', async t => {
  const f = fixture(t);
  const evaluate = f.page.evaluate;
  const states = [];
  f.page.evaluate = async (fn, args) => {
    if (fn.name !== 'taskDrawer' || args.operation !== 'inspect') return evaluate(fn, args);
    const phase = f.events.length ? 'after' : 'before';
    const busy = !states.some(state => state.phase === phase);
    const list = f.s('.adjustTask');
    if (busy) list.setAttribute('aria-busy', 'true');
    try {
      const value = await evaluate(fn, args);
      states.push({phase, busy: value.busy});
      return value;
    } finally { if (busy) list.removeAttribute('aria-busy'); }
  };
  const price = await mod.readPremiumTaskDetail(f.page, scope, task, {pricingOnly:true});
  assert.equal(price.taskId, task.id);
  assert.equal(price.taskBidFen, 2100);
  assert.deepEqual(price.audience, audience);
  assert.deepEqual(price.budget, {mode: 'unlimited', amountFen: null});
  assert.deepEqual(states, [{phase:'before',busy:true},{phase:'before',busy:false},
    {phase:'after',busy:true},{phase:'after',busy:false}]);
  assert.deepEqual(f.events, ['编辑 ' + task.id, 'cancel ' + task.id]);
});

test('只读任务时缺预算控件仍保留同表单已核实的价格与定向', async t => {
  const f = fixture(t);
  f.d.addEventListener('click', event => {
    if (event.target.textContent === '编辑') {
      const head = [...f.s('.oriented-control').querySelectorAll('h3')].find(node => node.textContent === '调控日预算');
      head.parentElement.remove();
    }
  });
  const receipt = await mod.readPremiumTaskDetail(f.page, scope, task, {pricingOnly: true});
  assert.deepEqual([receipt.taskBidFen, receipt.audience, receipt.budget], [2100, audience, undefined]);
  assert.deepEqual(f.events, ['编辑 ' + task.id, 'cancel ' + task.id]);
});

test('读价加载不能越过剩余期限、错户或已换页的原任务保护', async t => {
  for (const variant of ['持续加载', '错户', '换页']) {
    const f = fixture(t);
    const evaluate = f.page.evaluate;
    const table = f.s('.adjustTask');
    let attempts = 0;
    table.setAttribute('aria-busy', 'true');
    f.page.evaluate = async (fn, args) => {
      if (fn.name !== 'taskDrawer' || args.operation !== 'inspect') return evaluate(fn, args);
      if (++attempts === 2 && variant !== '持续加载') {
        table.removeAttribute('aria-busy');
        if (variant === '错户') f.s('.navigator-ocean-navigator-user-account-info-description-default').textContent = 'ID：000198';
        else f.s('.ovui-page-turner__item--active').textContent = '2';
      }
      return evaluate(fn, args);
    };
    await assert.rejects(() => mod.readPremiumTaskDetail(f.page, scope, task, {pricingOnly:true, deadline:Date.now()+550}),
      /任务报表正在加载|不能核实管理页顶栏|原任务在当前项目、页码/u, variant);
    assert.ok(attempts >= 2, variant);
    assert.deepEqual(f.events, [], variant);
  }
});

test('只恢复已过期且仍属于采集器的原任务编辑，遇到人工介入时保留',async t=>{
  const f=fixture(t,{siblingEditor:true});
  const ctx={scope,task,mode:'read',token:'本轮读取'};
  await f.page.evaluate(premiumDOM,{...ctx,op:'open',deadline:Date.now()+60_000});
  await assert.rejects(()=>mod.recoverPremiumRead(f.page,scope),/尚未结束/u);
  const state=f.w[Symbol.for('ai-ocean.premium-task-editor.v1')];
  state.readUntil=Date.now()-1;
  state.intervened=true;
  await assert.rejects(()=>mod.recoverPremiumRead(f.page,scope),/保留现场/u);
  state.intervened=false;
  await mod.recoverPremiumRead(f.page,scope);
  assert.deepEqual(f.events,['编辑 '+task.id,'cancel '+task.id]);
  assert.equal(f.s('.oriented-control'),null);
});

test('同名旧任务的数据先挂载时，等原任务身份和价格陆续就绪', async t => {
  const f = fixture(t, { siblingEditor: true });
  f.d.addEventListener('click', event => {
    if (event.target.textContent !== '编辑') return;
    f.s('.oriented-control').insertAdjacentHTML('afterbegin', '<b>任务ID：' + otherId + '</b>');
    f.s('.quote').textContent = '22.00 元';
  });
  const notes = [];
  const page = {
    ...f.page,
    async evaluate(fn, args) {
      const value = await f.page.evaluate(fn, args);
      if (fn === premiumDOM && args.op === 'detail' && value?.note) {
        notes.push(value.note);
        if (notes.length === 1) f.s('.oriented-control b').textContent = '任务ID：' + task.id;
        else if (notes.length === 2) f.s('.quote').textContent = '';
        else if (notes.length === 3) f.s('.quote').textContent = '21.00 元';
      }
      return value;
    }
  };
  const value = await mod.readPremiumTaskDetail(page, scope, task, { pricingOnly: true });
  assert.deepEqual(notes, [
    '表单中的任务 ID 与原任务行不符。',
    '任务的元金额与当前父出价和增幅不一致。',
    '调控任务设置的出价没有明确金额或单位。'
  ]);
  assert.deepEqual([value.taskId, value.rate, value.parentBidFen, value.taskBidFen], [task.id, '5', 2000, 2100]);
  assert.deepEqual(f.events, ['编辑 ' + task.id, 'cancel ' + task.id]);
});

test('报价持续不符时拒绝价格，取消所属表单后仍能读取下一任务', async t => {
  const f = fixture(t, { siblingEditor: true });
  f.d.addEventListener('click', () => { f.s('.quote').textContent = '22.00 元'; }, { once: true });
  await assert.rejects(
    () => mod.readPremiumTaskDetail(f.page, scope, task, { pricingOnly: true, deadline: Date.now() + 2500 }),
    /任务的元金额与当前父出价和增幅不一致/u
  );
  assert.equal(f.s('.oriented-control'), null);
  const next = await mod.readPremiumTaskDetail(f.page, scope, { ...task, id: otherId, enabled: true }, { pricingOnly: true });
  assert.deepEqual([next.taskId, next.taskBidFen], [otherId, 2100]);
  assert.deepEqual(f.events, ['编辑 ' + task.id, 'cancel ' + task.id, '编辑 ' + otherId, 'cancel ' + otherId]);
});

test('绝对价读取金额与单位，不产生百分比草稿', async t => {
  const f = fixture(t, { absolute: true });
  const got = await mod.readPremiumTaskDetail(f.page, scope, task);
  assert.equal(got.pricingMode, 'absolute');
  assert.equal(got.rate, null);
  assert.equal(got.taskBidFen, 2305);
  const p = mod.premiumPageAdapter,
    a = action('premiumRate', { pricingMode: 'absolute', rate: null, taskBidFen: 2305 });
  await assert.rejects(async () => { const current = await p.readCurrent(f.page, a);
    await p.prepareDraft(f.page, a, { current, mode: 'commit' }); });
  assert.equal(f.events.filter(e => e.startsWith('input') || e.startsWith('save') || e.startsWith('toggle')).length, 0);
});

test('独立整页刷新后仍是同一关闭任务，百分数 7.5 对应 21.50 元，提交最多一次', async t => {
  const f = fixture(t, { pages: true }),
    p = mod.premiumPageAdapter,
    a = action();
  const current = await p.readCurrent(f.page, a);
  assert.equal(current.observed, '5');
  const prepared = await p.prepareDraft(f.page, a, { current, mode: 'commit' });
  assert.equal(prepared.observed, '5');
  assert.equal(prepared.ready, true);
  assert.equal(prepared.preview.previewBidFen, 2150);
  assert.deepEqual(await p.commitOnce(f.page, a, prepared, f.grant()), { clicked: true });
  assert.deepEqual(await p.commitOnce(f.page, a, prepared, f.grant()), { clicked: false });
  const start = f.events.length,
    verified = await p.readBack(f.page, a);
  assert.equal(verified.observed, '7.5');
  assert.equal(verified.verified, true);
  assert.equal(verified.enabled, false);
  assert(f.events.slice(start).includes('reload'));
  assert(f.events.slice(start).includes('编辑 ' + task.id));
  assert.equal(f.events.filter(e => e.startsWith('save')).length, 1);
  assert(!f.events.some(e => e.startsWith('toggle') || e === '编辑 ' + otherId));
});

test('试填可取消，未取得提交能力；同名替换表单不归本次所有', async t => {
  const p = mod.premiumPageAdapter,
    a = action(),
    f = fixture(t);
  const current = await p.readCurrent(f.page, a);
  const prep = await p.prepareDraft(f.page, a, { current, mode: 'draft' });
  assert.equal(prep.ready, true);
  assert.deepEqual(await p.commitOnce(f.page, a, prep, f.grant()), { clicked: false });
  assert(!f.events.some(e => e.startsWith('save')));
  assert.equal((await p.cancelDraft(f.page, a, prep)).cleaned, true);
  const g = fixture(t),
    current2 = await p.readCurrent(g.page, a);
  const prep2 = await p.prepareDraft(g.page, a, { current: current2, mode: 'draft' });
  const form = g.s('.oriented-control');
  form.replaceWith(form.cloneNode(true));
  const from = g.events.length;
  assert.equal((await p.cancelDraft(g.page, a, prep2)).cleaned, false);
  assert.equal(g.events.length, from);
});

test('开关只点原任务，独立复核同时返回平台任务状态', async t => {
  const f = fixture(t),
    p = mod.premiumPageAdapter,
    a = action('premiumSwitch');
  const current = await p.readCurrent(f.page, a);
  const prep = await p.prepareDraft(f.page, a, { current, mode: 'commit' });
  assert(!f.events.some(e => e.startsWith('toggle')));
  assert.deepEqual(await p.commitOnce(f.page, a, prep, f.grant()), { clicked: true });
  const before = f.events.length,
    back = await p.readBack(f.page, a);
  assert.equal(back.observed, true);
  assert.equal(back.verified, true);
  assert.equal(back.status, '未生效');
  assert(f.events.slice(before).includes('reload'));
  assert.deepEqual(f.events.filter(e => e.startsWith('toggle')), ['toggle ' + task.id]);
});

for (const [reason, change] of [
  ['表单父价变化', f => { f.s('.base').textContent = '22.00 元'; }],
  ['项目行父价变化', f => { f.s('.setting-item span:last-child').textContent = '22.00 元'; }],
  ['任务人群变化', f => { const hs = [...f.d.querySelectorAll('h4')];
      hs.find(h => h.textContent === '调控地域列表').nextElementSibling.firstElementChild.textContent = '福建'; }],
  ['开关被开启', f => { const n = f.d.querySelectorAll('.adjustTask .ovui-switch')[1];
      n.classList.add('ovui-switch--checked');
      n.firstChild.remove(); }],
  ['平台状态变化', f => { f.d.querySelectorAll('.adjustTask tbody tr')[1].cells[2].textContent = '已结束'; }],
  ['编辑框被替换', f => { const n = f.s('.oriented-control');
      n.replaceWith(n.cloneNode(true)); }],
  ['单位变成元', f => { f.s('.oriented-control .oc-row-input-number span').textContent = '元'; }],
  ['出现陌生弹层', f => { f.d.body.insertAdjacentHTML('beforeend', '<div role="dialog"><button>确定</button></div>'); }],
  ['页面时钟不符', (f, g) => { g.pageClock.origin += 1234; }],
  ['本机截止已到', (f, g) => { g.expiresAt = Date.now() - 1; }],
  ['计时窗口已过', (f, g) => { g.pageClock.start -= 5001; }],
]) test(reason + '时，最终一步不提交、不重开任务', async t => {
  const f = fixture(t),
    p = mod.premiumPageAdapter,
    a = action();
  const current = await p.readCurrent(f.page, a),
    prep = await p.prepareDraft(f.page, a, { current, mode: 'commit' }),
    g = f.grant();
  change(f, g);
  const { clicked } = await p.commitOnce(f.page, a, prep, g);
  assert.equal(clicked, false);
  assert(!f.events.some(e => e.startsWith('save') || e.startsWith('toggle')));
});

test('出现别人的草稿、重复 ID、错误顶栏或素材字段时，保留现场', async t => {
  for (const tweak of [
    f => { f.d.body.insertAdjacentHTML('beforeend', '<section class="oriented-control"><textarea>人工草稿</textarea></section>'); },
    f => { f.d.querySelectorAll('.adjustTask tbody tr')[0].cells[1].lastElementChild.textContent = '任务ID：' + task.id; },
    f => { f.s('header').textContent = 'ID：' + scope.accountId + '9'; },
    f => { f.s('th:nth-child(2)').textContent = '素材名称和ID'; },
  ]) {
    const f = fixture(t);
    tweak(f);
    await assert.rejects(() => mod.readPremiumTaskDetail(f.page, scope, task));
    assert.deepEqual(f.events, []);
  }
});

test('核对回执以原任务配置为准，已提交但回读未变不能报告核实', async t => {
  const f = fixture(t, { readbackRate: '5' }),
    p = mod.premiumPageAdapter,
    a = action();
  const current = await p.readCurrent(f.page, a),
    prep = await p.prepareDraft(f.page, a, { current, mode: 'commit' });
  await p.commitOnce(f.page, a, prep, f.grant());
  const back = await p.readBack(f.page, a);
  assert.equal(back.observed, '5');
  assert.equal(back.verified, false);
});

test('真实桥只在准备就绪后取一次许可，支持撤回、试填和提交后原键回读', async t => {
  const f = fixture(t),
    p = mod.premiumPageAdapter,
    a = action();
  const draft = await managedPageOperation(f.page, 'managedDraft', a, p);
  assert.equal(draft.status, 'draft');
  assert.equal(draft.submitted, false);
  assert.equal(draft.cleanup.cleaned, true);
  let n = 0;
  const veto = await managedPageOperation(f.page, 'managedCommit', a, p, async () => { n++; return null; });
  assert.equal(veto.clicked, false);
  assert.equal(n, 1);
  assert.equal(f.s('.oriented-control'), null);
  const clicked = await managedPageOperation(f.page, 'managedCommit', a, p, async () => { n++; return f.grant(); });
  assert.equal(clicked.clicked, true);
  assert.equal(n, 2);
  const back = await managedPageOperation(f.page, 'managedReadback', a, p);
  assert.equal(back.observed, '7.5');
  assert.equal(back.verified, true);
  assert.deepEqual(f.events.filter(e => e.startsWith('save')), ['save ' + task.id]);
});

test('刷新未替换原文档，不能把原页面的乐观回显当作独立核实', async t => {
  const f = fixture(t, { noReload: true }),
    p = mod.premiumPageAdapter,
    a = action();
  f.outcomes.rate = '7.5';
  await assert.rejects(() => p.readBack(f.page, a));
  assert(f.events.includes('reload'));
});

test('等异步任务价更新再核实草稿，提交前发现预算变化绝不保存', async t => {
  const f = fixture(t, { slow: true }),
    p = mod.premiumPageAdapter,
    a = action();
  const current = await p.readCurrent(f.page, a),
    prep = await p.prepareDraft(f.page, a, { current, mode: 'commit' });
  assert.equal(prep.preview.previewBidFen, 2150);
  const form = f.s('.oriented-control');
  form.insertAdjacentHTML('beforeend', '<input value="外部修改">');
  const effect = await p.commitOnce(f.page, a, prep, f.grant());
  assert.equal(effect.clicked, false);
  assert(!f.events.some(e => e.startsWith('save')));
  assert.equal((await p.cancelDraft(f.page, a, prep)).cleaned, false);
});

test('任务开关取许可后重看同一份人群与模式，变化时不点击', async t => {
  const f = fixture(t),
    p = mod.premiumPageAdapter,
    a = action('premiumSwitch');
  const current = await p.readCurrent(f.page, a),
    prep = await p.prepareDraft(f.page, a, { current, mode: 'commit' });
  const form = f.s('.oriented-control');
  assert.ok(form);
  const name = [...form.querySelectorAll('h4')].find(n => n.textContent === '调控地域列表');
  name.nextElementSibling.firstElementChild.textContent = '福建';
  const effect = await p.commitOnce(f.page, a, prep, f.grant());
  assert.equal(effect.clicked, false);
  assert(!f.events.some(e => e.startsWith('toggle')));
});

test('旧主体、混用素材 ID 或方向不符的指令在打开任何表单前拒绝', async t => {
  for (const tweak of [a => { a.accountId = '90'; }, a => { a.materialId = a.taskId; }, a => { a.direction = 'decrease'; }]) {
    const f = fixture(t),
      a = action();
    tweak(a);
    await assert.rejects(() => mod.premiumPageAdapter.readCurrent(f.page, a));
    assert.deepEqual(f.events, []);
  }
});

test('提交许可已到期是确定未点击，原试填仍能在同一表单清理', async t => {
  const f = fixture(t),
    p = mod.premiumPageAdapter,
    a = action();
  const current = await p.readCurrent(f.page, a),
    prep = await p.prepareDraft(f.page, a, { current, mode: 'commit' });
  const result = await p.commitOnce(f.page, a, prep, { ...f.grant(), expiresAt: Date.now() - 1 });
  assert.equal(result.clicked, false);
  assert.equal((await p.cancelDraft(f.page, a, prep)).cleaned, true);
  assert(!f.events.some(e => e.startsWith('save')));
});

test('默认页面适配器从无消耗筛选的项目列表打开本户项目，试填后退回已核实列表', async t => {
  const f = fixture(t, { fromList: true, closeable: true }),
    a = action(),
    p = await managedPageAdapter(a.kind);
  const draft = await managedPageOperation(f.page, 'managedDraft', a, p);
  assert.equal(draft.status, 'draft');
  assert.equal(draft.submitted, false);
  assert.equal(draft.preview.target, '7.5');
  assert(f.events.includes('open project'));
  assert(f.events.includes('close project'));
  assert(!f.events.some(e => e.startsWith('save') || e.startsWith('toggle')));
});

test('仍使用管理页地址的已核实抽屉可独立回读，回执保留开关、平台状态和任务价', async t => {
  const f = fixture(t, { inlineDrawer: true }),
    p = mod.premiumPageAdapter,
    a = action();
  f.outcomes.rate = '7.5';
  const back = await managedPageOperation(f.page, 'managedReadback', a, p);
  assert.equal(back.verified, true);
  assert.match(back.note, /未生效/u);
  assert.match(back.note, /关闭/u);
  assert.match(back.note, /21\.50/u);
});

test('按百分比回读时开关被平台重新开启，按原键留待核，绝不再次点开关', async t => {
  const f = fixture(t),
    p = mod.premiumPageAdapter,
    a = action();
  f.outcomes.rate = '7.5';
  f.outcomes.enabled = true;
  const back = await p.readBack(f.page, a);
  assert.equal(back.observed, '7.5');
  assert.equal(back.verified, false);
  assert.equal(back.enabled, true);
  assert(!f.events.some(e => e.startsWith('save') || e.startsWith('toggle')));
});

test('当前日期正确但原编辑显示其他任务 ID 时，不能取消不属本次的表单', async t => {
  for (const pricingOnly of [false, true]) {
    const f = fixture(t);
    f.d.addEventListener('click', event => {
      if (event.target.textContent === '编辑') f.s('.oriented-control').insertAdjacentHTML('afterbegin', '<b>任务ID：' + otherId +
        '</b>');
    });
    await assert.rejects(
      () => mod.readPremiumTaskDetail(f.page, scope, task, { pricingOnly, deadline: Date.now() + 2500 }),
      /表单中的任务 ID 与原任务行不符/u
    );
    assert.deepEqual(f.events, ['编辑 ' + task.id]);
    assert(f.s('.oriented-control'));
  }
});

test('在已打开的旧抽屉开始新动作前整页刷新，重新确认最新原值', async t => {
  const f = fixture(t, { readbackRate: '6' }),
    p = mod.premiumPageAdapter,
    a = action();
  const current = await p.readCurrent(f.page, a);
  assert.equal(current.observed, '6');
  assert.deepEqual(f.events.filter(e => e.startsWith('reload') || e.startsWith('编辑')), ['reload', '编辑 ' + task.id]);
  await assert.rejects(() => p.prepareDraft(f.page, a, { current, mode: 'commit' }));
  assert(!f.events.some(e => e.startsWith('input') || e.startsWith('save')));
});

test('未知状态占位不能作为确定的旧状态，不能打开该任务编辑', async t => {
  const f = fixture(t);
  f.d.querySelectorAll('.adjustTask tbody tr')[1].cells[2].textContent = '--';
  await assert.rejects(() => mod.readPremiumTaskDetail(f.page, scope, { ...task, status: '--' }));
  assert.deepEqual(f.events, []);
});

test('已独立核实的效果不因缺少抽屉关闭控件而被抹去，回执注明需人工收尾', async t => {
  const f = fixture(t, { closeable: false }),
    p = mod.premiumPageAdapter,
    a = action();
  f.outcomes.rate = '7.5';
  const back = await p.readBack(f.page, a);
  assert.equal(back.verified, true);
  assert.match(back.note, /人工/u);
  assert(!f.events.some(e => e.startsWith('save') || e.startsWith('toggle')));
});
