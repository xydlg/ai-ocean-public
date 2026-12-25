import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { filteredUnitUrl, goToUnitPage, prepareUnitList, readUnitPage, readUnitScope } from '../scripts/legacy-list.mjs';
import { readUnitMaterials } from '../scripts/legacy-material.mjs';

import { readLegacyRound } from '../scripts/read-legacy.mjs';

const accountId = '9000000000000001', day = '2025-06-26';
const url = filteredUnitUrl(accountId), context = {accountId,day};
// 表头顺序与常用展示顺序不同，表格间单靠列号拼接会算错。
const heads = ['','付费次数','单元名称','项目ID','单元状态','点击数','单元出价','单元预算',
  '项目预算','消耗(元)','项目出价','展示数'];
function row(id = '7700000000000000001') {
  return {cells:['','2','广告\n自动\nID: '+id,'6600000000000000001','未投放\n已暂停','13',
    '-\noCPM','-','30,000.00\n按日预算','432.10','440.00\noCPM','1,002'],enabled:false};
}
function view() {
  return {url,account:accountId,drawer:false,dates:[day,day],statuses:['不限','不限'],filter:true,
    updated:'06-26 16:48更新',accountSpend:'8,718.96',heads,summary:['','2','总计 1 项','','','13','','','','432.10','','1,002'],
    rows:[row()],empty:false,busy:false,page:1,pageSize:10,pageButtons:[1],footerCount:1};
}

test('默认单元列表拒绝等待中的详情，显式恢复只接受唯一原单元与本日列表', async () => {
  const unitId = '7700000000000000001';
  const initial = view();
  const pending = url + '#drawer_target_id=' + unitId;
  const scopePage = state => ({evaluate:async () => ({...initial, ...state})});
  await assert.rejects(readUnitScope(scopePage({url:pending}), context), /当前单元详情尚未关闭/u);
  assert.deepEqual(await readUnitScope(scopePage({url:pending}), context, {pendingUnitId:unitId}), {ready:true, url:pending});
  const duplicate = pending + '&drawer_target_id=' + unitId;
  await assert.rejects(readUnitScope(scopePage({url:duplicate}), context), /当前单元详情尚未关闭/u);
  await assert.rejects(readUnitScope(scopePage({url:duplicate}), context, {pendingUnitId:unitId}), /所选单元 ID 不一致/u);
  const wrongDay = await readUnitScope(scopePage({url:pending, dates:[day,'2025-06-25']}), context, {pendingUnitId:unitId});
  assert.equal(wrongDay.ready, false);
});

function fixture(current = view(), callbacks = {}) {
  const actions = [];
  let href = callbacks.url ?? url;
  const page = {
    url: async () => href,
    goto: async dest => { href = dest; actions.push(['goto',dest]); },
    reload: async () => { actions.push(['reload']); callbacks.onReload?.(current); },
    waitForFunction: async (...args) => { actions.push(['waitForFunction']); return callbacks.onRouteWait?.(...args); },
    waitForTimeout: async () => callbacks.onWait?.(current),
    click: async locator => { actions.push(['click',locator]); callbacks.onClick?.(locator,current); },
    fill: async (locator,value) => { actions.push(['fill',locator,value]); },
    evaluate: async fn => {
      if (fn.name === 'checkedAmountFilter') return callbacks.checkedAmount ?? true;
      if (fn.name !== 'readListDom') throw new Error('未知离线快照 ' + fn.name);
      return structuredClone(current);
    }
  };
  return {page,actions};
}

test('生成的旧版入口只含单元筛选和完整户号', () => {
  const u = new URL(url);
  assert.equal(u.origin+u.pathname,'https://ad.oceanengine.com/promotion/promote-manage/ad');
  assert.equal(u.searchParams.get('aadvid'),accountId);
  assert.deepEqual([...u.searchParams.keys()].sort(),['aadvid','filter_project_status','filter_promotion_status','filter_stat_cost']);
  assert.deepEqual(JSON.parse(decodeURIComponent(u.searchParams.get('filter_stat_cost'))),{lower:'0.1',upper:'',field:'stat_cost'});
  assert.throws(() => filteredUnitUrl('1&other=2'));
  assert.throws(() => filteredUnitUrl(9000000000000001));
});

test('已验证回显时直接用本轮数据，按列名保留两层设置与计数', async () => {
  const {page,actions} = fixture();
  const r = await prepareUnitList(page,context);
  assert.deepEqual(actions,[['reload']]);
  assert.equal(r.accountSpend,8718.96);
  assert.deepEqual(r.summary,{spend:432.1,shows:1002,clicks:13,paid:2});
  assert.deepEqual(r.units[0],{id:'7700000000000000001',name:'广告',projectId:'6600000000000000001',
    status:'未投放',enabled:false,projectBudget:'30,000.00 按日预算',unitBudget:'-',projectBid:'440.00 oCPM',unitBid:'- oCPM',
    spend:432.1,shows:1002,clicks:13,paid:2});
});

test('旧视图筛选缺失时，唯一的填值目标是筛选弹窗内的消耗栏', async () => {
  const state = {...view(),filter:false};
  const {page,actions} = fixture(state,{url:'about:blank',onClick(s,v){if(s.includes("normalize-space(.)='确定'")) v.filter=true;}});
  await prepareUnitList(page,context);
  assert.equal(actions[0][0],'goto');
  const fill = actions.filter(a=>a[0]==='fill');
  assert.equal(fill.length,1);
  assert.match(fill[0][1],/oc-more-filter-modal.*group-filter-item.*消耗.*请输入/u);
  assert.equal(fill[0][2],'0.1');
  assert.ok(actions.some(a=>a[0]==='click' && a[1].includes("ovui-select__popper--show") && a[1].includes('大于等于')));
  assert.equal(actions.at(-1)[0],'reload');
});

test('筛选草稿的比较框或金额没有回显就不提交', async () => {
  const {page,actions} = fixture({...view(),filter:false},{checkedAmount:false});
  await assert.rejects(prepareUnitList(page,context),/未回显/u);
  assert.equal(actions.some(a=>a[0]==='click' && a[1].includes("normalize-space(.)='确定'")),false);
});

test('进入筛选地址先等平台补发 UUID，纯条件超时后仍须核实列表，其余错误上抛', async () => {
  const {page,actions} = fixture(view(),{url:'about:blank',onRouteWait(predicate,arg,options) {
    assert.equal(arg,undefined);
    assert.equal(options.timeout,4000);
    const check = (href,readyState) => Function('location','document','return ('+predicate.toString()+')()')({href},{readyState});
    assert.equal(check(url,'complete'),false);
    assert.equal(check(url+'&uuid=abc','loading'),false);
    assert.equal(check(url+'&uuid=abc','complete'),true);
    throw new Error('page.waitForFunction timed out after 4000ms');
  }});
  assert.equal((await prepareUnitList(page,context)).totalCount,1);
  assert.deepEqual(actions.map(a=>a[0]),['goto','waitForFunction']);
  const controlError = new Error('browser connection timed out');
  const blocked = fixture(view(),{url:'about:blank',onRouteWait(){throw controlError;}});
  await assert.rejects(prepareUnitList(blocked.page,context),e=>e===controlError);
});

test('发现错误日期后选今天并复核，有残留状态时不输出缺失样本', async () => {
  const stale = {...view(),dates:['2025-06-25','2025-06-25']};
  const {page,actions} = fixture(stale,{onClick(s,v){if(s==='text="今天"')v.dates=[day,day];}});
  assert.equal((await prepareUnitList(page,context)).date,day);
  assert.ok(actions.some(a=>a[0]==='click' && a[1]==='text="今天"'));
  const wrong = fixture({...view(),statuses:['不限','已暂停']});
  await assert.rejects(prepareUnitList(wrong.page,context),/状态/u);
});

test('地址和账户顶栏必须同时匹配；不读取抽屉背后的列表', async () => {
  for (const v of [{...view(),url:url+'&aadvid=2'},{...view(),account:'2'},{...view(),drawer:true}]) {
    await assert.rejects(readUnitPage(fixture(v).page,context),/本轮不符|详情尚未关闭/u);
  }
});

test('翻页前仍以原本选择的户号和日期核对，不能接着另一个视图翻页', async () => {
  for (const wrong of [{...context,accountId:'121212'},{...context,day:'2025-06-25'}]) {
    const {page,actions} = fixture();
    await assert.rejects(goToUnitPage(page,1,wrong),/与本轮不符/u);
    assert.deepEqual(actions,[]);
  }
});

test('暂态零项、没有明确空态或忙碌标记，都不能记作当天零消耗', async () => {
  const z = {...view(),footerCount:0,rows:[],summary:['','','总计 0 项','','','','','','','','','']};
  await assert.rejects(readUnitPage(fixture(z).page,context),/完整明细/u);
  await assert.rejects(readUnitPage(fixture({...z,empty:true,busy:true}).page,context),/完整明细/u);
  const r = await readUnitPage(fixture({...z,empty:true}).page,context);
  assert.equal(r.totalCount,0);
  assert.deepEqual(r.summary,{spend:0,shows:0,clicks:0,paid:0});
  let waited = 0;
  const delayed = fixture(z,{onWait(v){if(++waited===2)Object.assign(v,view());}});
  assert.equal((await readUnitPage(delayed.page,context)).totalCount,1);
});

test('表头页码先变化时等待新明细，已在目标页时不点击', async () => {
  const oldId = '7700000000000000001', newId = '7700000000000000002';
  const s = view(); s.summary[2]='总计 2 项';s.footerCount=2;s.pageSize=1;s.pageButtons=[1,2];
  let shouldSwap=false;
  const {page,actions} = fixture(s,{
    onClick(locator,v) {assert.match(locator,/单元名称.*ovui-page-turner__next-icon/u);v.page=2;shouldSwap=true;},
    onWait(v){if(shouldSwap){v.rows=[row(newId)];shouldSwap=false;}}
  });
  assert.equal((await goToUnitPage(page,1)).units[0].id,oldId);
  assert.equal(actions.length,0);
  assert.equal((await goToUnitPage(page,2)).units[0].id,newId);
  assert.equal(actions.length,1);
  await assert.rejects(goToUnitPage(page,3),/范围/u);
});

test('缺失指标与实测零值分别保留；缺少列名时明确失败', async () => {
  const v=view();
  v.rows[0].cells[heads.indexOf('点击数')]='-';
  v.rows[0].cells[heads.indexOf('付费次数')]='0';
  const u=(await readUnitPage(fixture(v).page,context)).units[0];
  assert.deepEqual([u.clicks,u.paid],[null,0]);
  await assert.rejects(readUnitPage(fixture({...view(),heads:heads.filter(k=>k!=='项目ID')}).page,context),/必需表头/u);
});

test('五维四率随单元列表翻页按当页表头取数，和普通付费次数分别记录', async () => {
  const state = view();
  state.heads = [...heads, '付款成交人数', '进房率'];
  state.rows[0].cells.push('0','4.25%');
  state.footerCount = 2;
  state.summary[2] = '总计 2 项';
  state.pageSize = 1;
  const { page } = fixture(state, {onClick(selector,v) {
    assert.match(selector,/next-icon/u);
    v.page = 2;
    v.heads = [...heads,'进房率','付款成交人数'];
    const next = row('7700000000000000002');
    next.cells.push('0%','3');
    v.rows = [next];
  }});
  const extended = {...context, includeFunnel:true};
  const first = (await readUnitPage(page,extended)).units[0];
  assert.equal(first.paid,2);
  assert.equal(first.funnel['付款成交人数'],0);
  assert.equal(first.funnel['进房率'],0.0425);
  assert.equal(first.funnel['商品曝光人数'],null);
  const second = (await goToUnitPage(page,2,extended)).units[0];
  assert.equal(second.funnel['付款成交人数'],3);
  assert.equal(second.funnel['进房率'],0);
});

test('单元首轮核对账户及日期后预检一次，并用预检后的单元行生成结果', async () => {
  const columns = ['直播间曝光人数','进入直播间人数','商品曝光人数','商品点击人数','付款成交人数','进房率','商品曝光率','商品点击率','点击支付率'];
  const state = view();
  const {page} = fixture(state);
  const snapshot = page.evaluate;
  let checks = 0;
  page.evaluate = async (fn, arg) => {
    if (fn.name !== 'readPage') return snapshot(fn,arg);
    assert.equal(arg.accountId,accountId);
    assert.equal(arg.identity,'单元名称');
    checks++;
    state.heads = [...heads,...columns];
    state.rows[0].cells.push('20','10','8','4','0','50%','80%','50%','0%');
    return state.heads;
  };
  const first = await prepareUnitList(page,{...context,includeFunnel:true});
  assert.equal(checks,1);
  assert.deepEqual(first.funnelColumns.available,columns);
  assert.deepEqual(first.funnelColumns.missing,[]);
  assert.equal(first.units[0].funnel['进房率'],0.5);
  assert.equal(first.units[0].funnel['付款成交人数'],0);
});

test('完成常规等待后仅对核实的非空短页重载一次，持续缺行会报应有与实有数量', async () => {
  const columns = ['直播间曝光人数','进入直播间人数','商品曝光人数','商品点击人数','付款成交人数','进房率','商品曝光率','商品点击率','点击支付率'];
  function partial(repair, scopeChanged = false) {
    const state = view();
    state.heads = [...heads,...columns];
    state.footerCount = 2;
    state.summary[2] = '总计 2 项';
    let waits = 0, readsAfterWaiting = 0;
    const {page,actions} = fixture(state,{url:'about:blank',onWait(){waits++;},onReload(v) {
      assert.ok(waits >= 64);
      if (repair) v.rows.push(row('7700000000000000002'));
    }});
    const snapshot = page.evaluate;
    page.evaluate = async (fn,args) => {
      if (fn.name === 'readPage') return state.heads;
      if (scopeChanged && waits === 64 && ++readsAfterWaiting === 2) state.statuses = ['不限','已暂停'];
      return snapshot(fn,args);
    };
    return {page,actions};
  }
  const extended = {...context,includeFunnel:true};
  const recovered = partial(true);
  assert.equal((await prepareUnitList(recovered.page,extended)).units.length,2);
  assert.equal(recovered.actions.filter(([action]) => action === 'reload').length,1);
  const basic = {...context,fullData:true,positiveSpendOnly:true,includeFunnel:false,includePayments:false};
  const basicRecovered = partial(true);
  assert.equal((await prepareUnitList(basicRecovered.page,basic)).units.length,2);
  assert.equal(basicRecovered.actions.filter(([action]) => action === 'reload').length,1);
  const basicPersistent = partial(false);
  await assert.rejects(prepareUnitList(basicPersistent.page,basic),/应有 2 条明细，实际只有 1 条/u);
  assert.equal(basicPersistent.actions.filter(([action]) => action === 'reload').length,1);
  const persistent = partial(false);
  await assert.rejects(prepareUnitList(persistent.page,extended),/应有 2 条明细，实际只有 1 条/u);
  assert.equal(persistent.actions.filter(([action]) => action === 'reload').length,1);
  for (const [input,scope] of [[partial(false,true),extended],[partial(false),context]]) {
    await assert.rejects(prepareUnitList(input.page,scope),/应有 2 条明细，实际只有 1 条/u);
    assert.equal(input.actions.some(([action]) => action === 'reload'),false);
  }
});

test('拒绝错位千分位和溢出的金额', async () => {
  const v=view();
  v.rows[0].cells[heads.indexOf('点击数')]='12,34';
  v.rows[0].cells[heads.indexOf('付费次数')]='9'.repeat(400);
  const u=(await readUnitPage(fixture(v).page,context)).units[0];
  assert.deepEqual([u.clicks,u.paid],[null,null]);
});

test('标签和链接显式冲突时不可采，缺少链接条件时须有工具栏清空控件', async () => {
  const gate = async (href, filter, clear) => (await readUnitScope(fixture({...view(),url:href,filter,clear}).page,context)).ready;
  const wrong = new URL(url);
  wrong.searchParams.set('filter_stat_cost',encodeURIComponent(JSON.stringify({field:'stat_cost',lower:'5',upper:''})));
  assert.equal(await gate(wrong.href,true,true),false);
  assert.equal(await gate(url,false,true),false);
  const ambiguous = new URL(url);
  ambiguous.searchParams.append('filter_stat_cost',ambiguous.searchParams.get('filter_stat_cost'));
  assert.equal(await gate(ambiguous.href,true,true),false);
  const bare = new URL(url);
  bare.searchParams.delete('filter_stat_cost');
  assert.equal(await gate(bare.href,true,false),false);
  assert.equal(await gate(bare.href,true,true),true);
});

// 可选的纯内存 DOM 回归，支持 NODE_PATH 或 LEGACY_TEST_JSDOM 指向现有 jsdom。无平台请求。
const require = createRequire(import.meta.url);
let JSDOM;
try { ({JSDOM} = require(process.env.LEGACY_TEST_JSDOM || 'jsdom')); }
catch (e) { if (e.code !== 'MODULE_NOT_FOUND' || process.env.LEGACY_TEST_JSDOM) throw e; }
test('托管五维仅在明确开启时放行标准版两列平台漏斗支付指标', {skip:!JSDOM && '可设置 LEGACY_TEST_JSDOM 启用内存 DOM 测试'}, async t => {
  const funnelColumns = ['直播间曝光人数','进入直播间人数','商品曝光人数','商品点击人数','直播间付款成交人数',
    '进房率','商品曝光率','商品点击率','点击支付率'];
  const maskedColumns = ['付款金额','支付金额','成交次数','付款成交人数（跨店）','点击支付率（跨店）'];
  const columns = [...heads,...funnelColumns,...maskedColumns];
  const metrics = ['20','10','8','4','0','50%','80%','50%','0%','123.45','987.65','6','9','25%'];
  const {summary} = view();
  const identityColumn = columns.indexOf('单元名称');
  summary[identityColumn] = '总计 2 项';
  const tableRow = (cells, tag) => `<tr>${cells.map(value=>`<${tag}>${value}</${tag}>`).join('')}</tr>`;
  const markup = `<body><header><button class="navigator-dropdown-button">ID:${accountId}</button><div>日消耗(元)</div><div>432.10</div></header>
    <main><input placeholder="请选择开始日期" value="${day}"><input placeholder="请选择结束日期" value="${day}">
      <div><span>项目状态：</span><input readonly value="不限"></div><div><span>单元状态：</span><input readonly value="不限"></div>
      <span>06-26 16:48更新</span><button>更多筛选</button><div>消耗：大于等于 0.1 元</div><button>清空</button>
      <div class="oc-table-wrapper"><table><thead>${tableRow(columns,'th')}${tableRow([...summary,...metrics],'td')}</thead>
        <tbody>${tableRow([...row().cells,...metrics],'td')}</tbody></table>
        <ul class="ovui-pagination"><li class="ovui-page-turner__item ovui-page-turner__item--active">1</li>
          <li><span class="ovui-page-turner__next-icon"></span></li><li><input readonly value="1 条/页"></li>
          <li class="ovui-page-total">共 2 条记录</li></ul></div></main></body>`;
  const {window} = new JSDOM(markup,{url,runScripts:'outside-only'});
  t.after(()=>window.close());
  Object.defineProperty(window.HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
  window.HTMLElement.prototype.getBoundingClientRect=()=>({width:10,height:10});
  const detail = window.document.querySelector('tbody tr');
  let snapshot;
  const page = {url:async()=>url,reload:async()=>{},
    async click(selector) {
      assert.match(selector,/next-icon/u);
      window.document.querySelector('.ovui-page-turner__item--active').textContent = '2';
      detail.cells[identityColumn].textContent = row('7700000000000000002').cells[identityColumn];
    },
    async evaluate(fn,args) {
      const result = window.eval(`(${fn.toString()})`)(args);
      if (fn.name === 'readListDom') snapshot = result;
      return result;
    },
  };
  const basic = {...context,fullData:true,positiveSpendOnly:true,includePayments:false};
  const managed = {...basic,includeFunnel:true};
  const observed = name => snapshot.rows[0].cells[columns.indexOf(name)];
  const allowed = ['直播间付款成交人数','点击支付率'];
  const denied = ['付费次数',...maskedColumns];

  const normal = await prepareUnitList(page,basic);
  assert.equal(normal.units[0].funnel,undefined);
  assert.ok([...allowed,...denied].every(name=>observed(name) === ''));
  for (const read of [()=>prepareUnitList(page,managed),()=>goToUnitPage(page,2,managed)]) {
    const result = await read();
    assert.deepEqual(allowed.map(observed),['0','0%']);
    assert.ok(denied.every(name=>observed(name) === '' && snapshot.summary[columns.indexOf(name)] === ''));
    assert.ok(!Object.hasOwn(result.summary,'paid') && !Object.hasOwn(result.units[0],'paid'));
    assert.equal(result.units[0].funnel.付款成交人数,0);
    assert.equal(result.units[0].funnel.点击支付率,0);
  }

  for (const name of allowed) detail.cells[columns.indexOf(name)].textContent = '--';
  const missing = await readUnitPage(page,managed);
  assert.equal(missing.units[0].funnel.付款成交人数,null);
  assert.equal(missing.units[0].funnel.点击支付率,null);
});

test('真实 DOM 关系限定单元工具栏，拒绝侧栏同名文字及矛盾回显', {skip:!JSDOM && '可设置 LEGACY_TEST_JSDOM 启用内存 DOM 测试'}, async () => {
  const controls = '<div><span>项目状态：</span><input value="不限"></div><div>单元状态：<input value="不限"></div><button>更多筛选</button>';
  const table = '<section><table><tr><th>单元名称</th></tr></table></section>';
  const date = '<input placeholder="请选择开始日期" value="'+day+'"><input placeholder="请选择结束日期" value="'+day+'">';
  const correct = '<div><span>消耗：</span><span>大于等于 0.10 元</span></div>';
  const wrong = '<div>消耗：大于等于 5 元</div>';
  async function scoped(contents,query=url,options=context,recovery){
    const dom = new JSDOM('<body><header><i>ID：</i>'+accountId+'<div>日消耗(元)</div><div>900.00</div></header><main>'+date+controls+contents+table+'</main></body>',{url:query,runScripts:'outside-only'});
    try {
      const w=dom.window;
      Object.defineProperty(w.HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
      w.HTMLElement.prototype.getBoundingClientRect=()=>({width:10,height:10});
      return (await readUnitScope({evaluate:async(fn,args)=>w.eval('('+fn.toString()+')')(args)},options,recovery)).ready;
    } finally { dom.window.close(); }
  }
  assert.equal(await scoped(correct+'<button>清空</button>'),true);
  assert.equal(await scoped(correct),true);
  assert.equal(await scoped(wrong+'<aside>'+correct+'</aside><button>清空</button>'),false);
  assert.equal(await scoped('<aside>'+correct+'</aside><button>清空</button>'),false);
  assert.equal(await scoped(wrong+correct+'<button>清空</button>'),false);
  const invalid=new URL(url);
  invalid.searchParams.set('filter_stat_cost','{"field":"stat_cost","lower":"5","upper":""}');
  assert.equal(await scoped(correct+'<button>清空</button>', invalid.href),false);
  const positive = {...context,fullData:true,positiveSpendOnly:true};
  assert.equal(await scoped(correct+'<button>清空</button>',url,positive),true);
  assert.equal(await scoped(correct+'<div class="filter-chip">展现：大于100</div><button>清空</button>',url,positive),false);
  assert.equal(await scoped(wrong+'<button>清空</button>',url,positive),false);
  const pendingUnitId = '7700000000000000001';
  const pending = new URL(url);
  pending.hash = 'drawer_target_id=' + pendingUnitId;
  const verifiedControls = correct+'<button>清空</button>';
  for (const options of [context,positive]) {
    for (const blocker of ['<aside class="ovui-drawer"></aside>','<div role="dialog">确认</div>',
      '<textarea>正在编辑</textarea>','<div data-dirty="true"></div>']) {
      assert.equal(await scoped(verifiedControls+blocker,url,options),false,blocker);
    }
    assert.equal(await scoped(verifiedControls+'<aside class="ovui-drawer" style="visibility:hidden"></aside>',url,options),true);
  }
  await assert.rejects(scoped(verifiedControls,pending.href,positive), /当前单元详情尚未关闭/u);
  assert.equal(await scoped(verifiedControls,pending.href,positive,{pendingUnitId}),true);
  assert.equal(await scoped(verifiedControls+'<p>权限不足</p>',pending.href,positive,{pendingUnitId}),false);
  pending.searchParams.set('filter_st',JSON.stringify('2025-06-25'));
  assert.equal(await scoped(verifiedControls,pending.href,positive,{pendingUnitId}),false);
});

test('标准版当天正消耗列表只确认原单元表内有零汇总的空态', {skip:!JSDOM && '可设置 LEGACY_TEST_JSDOM 启用内存 DOM 测试'}, async () => {
  const options={...context,fullData:true,positiveSpendOnly:true,includePayments:false};
  const markup=`<body><header><span>ID：</span><span>${accountId}</span><div>日消耗(元)</div><span>0.00</span></header>
    <main><input placeholder="请选择开始日期" value="${day}"><input placeholder="请选择结束日期" value="${day}">
      <div><span>项目状态：</span><input readonly value="不限"></div><div><span>单元状态：</span><input readonly value="不限"></div>
      <span>06-26 16:48更新</span><button>更多筛选</button>
      <div><span>消耗：</span><span class="spend-filter-value">大于等于 0.1 元</span></div><button>清空</button>
      <div class="oc-table-wrapper"><div class="ovui-table__container ovui-table__container--sticky components-custom-table">
        <div class="ovui-table__head-wrapper"><table class="ovui-table"><thead>
          <tr>${heads.map(h=>'<th>'+h+'</th>').join('')}</tr>
          <tr>${heads.map(h=>'<td>'+(h==='单元名称'?'总计 0 项':'')+'</td>').join('')}</tr>
        </thead></table></div>
        <div class="ovui-table__body-wrapper"><table class="ovui-table"><tbody></tbody></table></div>
        <div class="ovui-table__empty-wrapper"><div class="no-data-container">
          <span class="no-data-text">暂无广告，点击上方按钮添加</span>
        </div></div>
      </div></div>
    </main></body>`;
  async function read(change, collect=readUnitPage) {
    const dom=new JSDOM(markup,{url,runScripts:'outside-only'});
    try {
      const w=dom.window, doc=w.document;
      Object.defineProperty(doc,'readyState',{configurable:true,value:'complete'});
      Object.defineProperty(w.HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
      w.HTMLElement.prototype.getBoundingClientRect=function () {
        const size=this.closest('[hidden]') ? 0 : 10;
        return {width:size,height:size};
      };
      const select=selector=>doc.querySelector(selector);
      change?.(select,doc);
      return await collect({url:async()=>url,reload:async()=>{},waitForTimeout:async()=>{},
        evaluate:async(fn,args)=>w.eval('('+fn.toString()+')')(args)},options);
    } finally { dom.window.close(); }
  }
  const result=await read(undefined,prepareUnitList);
  assert.equal(result.totalCount,0);
  assert.equal(result.page,1);
  assert.deepEqual(result.summary,{spend:0,shows:0,clicks:0});
  for (const change of [
    s=>{s('.oc-table-wrapper').append(s('.ovui-table__empty-wrapper'));},
    s=>{s('.ovui-table__container').append(s('.ovui-table__empty-wrapper').cloneNode(true));},
    s=>{s('.no-data-text').hidden=true;},
    s=>{s('.no-data-text').className='unrelated-help';},
    s=>{s('tbody').insertAdjacentHTML('beforeend','<tr><td>未识别的明细行</td></tr>');},
    s=>{s('thead tr:nth-child(2) td:nth-child(3)').textContent='总计 1 项';},
    s=>{s('thead tr:nth-child(2) td:nth-child(10)').textContent='0.10';},
    s=>{s('.oc-table-wrapper').insertAdjacentHTML('beforeend','<div class="ovui-pagination"><span class="ovui-page-total">共 1 条记录</span></div>');},
    s=>{s('.ovui-table__container').insertAdjacentHTML('beforeend','<i class="ovui-loading-mask"></i>');},
    s=>{s('.spend-filter-value').textContent='大于等于 5 元';},
    s=>{s('input[placeholder="请选择开始日期"]').value='2025-06-25';},
    (_s,doc)=>{Object.defineProperty(doc,'readyState',{value:'loading'});},
  ]) await assert.rejects(read(change),/日期、筛选、页码与完整明细/u);
  await assert.rejects(read(s=>{s('header span:nth-child(2)').textContent='100';}),/顶栏户号与本轮不符/u);
});

test('实际素材抽屉 DOM 识别无行占位，遇到权限提示时不执行恢复点击', {skip:!JSDOM && '可设置 LEGACY_TEST_JSDOM 启用内存 DOM 测试'}, async t => {
  const unit = {id:'7700000000000000001', name:'测试单元'};
  let time = 0;
  t.mock.method(Date, 'now', () => time += 5000);
  for (const [count, reason] of [[0,'等待明确空表或真实素材行'],[10,'等待素材明细行']]) {
    const dom = new JSDOM(`<div class="info-drawer" role="dialog">单元ID：${unit.id}\n素材详情\n基础素材数据\n
      <input placeholder="请选择开始日期" value="${day}"><input placeholder="请选择结束日期" value="${day}">
      <div class="material-table-content"><table><tr><th>素材名称和ID</th></tr><tr><td>总计 ${count} 条</td></tr></table></div>
      <p>权限不足</p></div>`, {url:url+'#drawer_target_id='+unit.id, runScripts:'outside-only'});
    try {
      const w = dom.window;
      Object.defineProperty(w.HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
      w.HTMLElement.prototype.getBoundingClientRect=()=>({width:10,height:10});
      const clicks = [];
      const page = {
        async evaluate(fn, request) {
          if (fn.name === 'readListDom') return view();
          if (fn.name === 'centerNameEntry') return true;
          const receipt = w.eval('('+fn.toString()+')')(request);
          if (request.table) assert.deepEqual({...receipt}, {state:'loading',reason,pendingRows:true});
          return receipt;
        },
        async click(selector) { clicks.push(selector); },
      };
      await assert.rejects(readUnitMaterials(page,{...context, unit, fullData:true, positiveSpendOnly:true,
        includePayments:false, includeMaterialPayments:true, retainMaterialMismatch:true}), /素材详情权限或页面状态无法核实/u);
      assert.equal(clicks.length, 1);
      assert.match(clicks[0], /ID:7700000000000000001/u);
    } finally { dom.window.close(); }
  }
});

test('核实过的详情退出时，等外层抽屉消失再认定列表可用', {skip:!JSDOM && '需要 jsdom'},async t=>{
  const unit={id:'7700000000000000001',name:'素材测试'};
  const dates='<input placeholder="请选择开始日期" value="'+day+'"><input placeholder="请选择结束日期" value="'+day+'">';
  const list='<header data-e2e="ad__navigatorUser_dropdown_button_container"><span class="navigator-ocean-oc-typography-value-int">ID: '+accountId+
    '</span><span>日消耗(元)</span><span>1</span></header><main>'+dates+
    '<div>项目状态：<input value="不限"></div><div>单元状态：<input value="不限"></div><button>更多筛选</button>'+
    '<div>消耗：大于等于 0.1 元</div><button>清空</button><table><tr><th>单元名称</th></tr></table></main>';
  for (const [label,blocker] of [['仅退场动画',''],['仍有编辑','<textarea>编辑中</textarea>'],['另有确认','<div role="dialog">请确认</div>']]) {
    await t.test(label,async()=>{
      const dom=new JSDOM(list,{url,runScripts:'outside-only'});
      try {
        const w=dom.window,doc=w.document;
        Object.defineProperty(doc,'readyState',{value:'complete'});
        Object.defineProperty(w.HTMLElement.prototype,'innerText',{get(){return this.textContent;}});
        w.HTMLElement.prototype.getBoundingClientRect=()=>({x:0,y:0,width:10,height:10});
        doc.elementFromPoint=()=>doc.querySelector('.oc-drawer-close');
        const events=[];
        let closed=false,outerReads=0;
        const page={
          async evaluate(fn,args) {
            if (fn.name==='centerNameEntry') return true;
            const result=w.eval('('+fn.toString()+')')(args);
            if (closed && fn.name==='readListDom') {
              events.push(result.blocked?'列表仍遮挡':'列表可用');
              if (++outerReads===1) doc.querySelector('.ovui-drawer').remove();
            }
            return result;
          },
          async click(selector) {
            if (selector==='.oc-drawer-close') {
              events.push('关闭');
              doc.querySelector('.info-drawer').remove();
              doc.querySelector('.oc-drawer-close').remove();
              w.history.replaceState(null,'',url);
              doc.body.insertAdjacentHTML('beforeend',blocker);
              closed=true;
            } else {
              assert.match(selector,/7700000000000000001/u);
              events.push('打开');
              w.history.replaceState(null,'',url+'#drawer_target_id='+unit.id);
              doc.body.insertAdjacentHTML('beforeend','<aside class="ovui-drawer" role="dialog"><button class="oc-drawer-close">关闭</button>'+
                '<section class="info-drawer">单元ID：'+unit.id+'\n素材详情\n单元素材设置\n素材形式\n直播间画面\n'+dates+'</section></aside>');
            }
          },
        };
        const attempt=readUnitMaterials(page,{...context,unit,openingRetry:'pageEnd'});
        if (blocker) {
          await assert.rejects(attempt,/素材详情权限或页面状态无法核实/u);
          assert.deepEqual(events,['打开','关闭']);
          assert.ok(doc.querySelector('textarea,div[role="dialog"]'));
        } else {
          await attempt;
          assert.deepEqual(events,['打开','关闭','列表仍遮挡','列表可用']);
        }
      } finally { dom.window.close(); }
    });
  }
});

test('1.01 标准版全量单元去除消耗条件，零消耗单元可见', async () => {
  const unfiltered=filteredUnitUrl(accountId,{unfiltered:true});
  const state={...view(),url:unfiltered,filter:false,unfiltered:true};
  state.rows[0].cells[9]=state.summary[9]='0';
  const f=fixture(state,{url:'about:blank'});
  const group=await prepareUnitList(f.page,{...context,fullData:true});
  assert.deepEqual(f.actions[0],['goto',unfiltered]);
  assert.equal(group.units[0].spend,0);
  assert.equal(f.actions.some(([op])=>op==='fill'),false);
  state.unfiltered=false;
  await assert.rejects(prepareUnitList(f.page,{...context,fullData:true}),/清除筛选/);
});


test('标准版当日入选单元复用已有筛选，边界 0.10 入选且 0.09 不入选', async () => {
  const href = url+'&uuid=current';
  const state = {...view(),url:href,onlySpendFilter:true};
  const scope = {...context,fullData:true,positiveSpendOnly:true};
  state.rows[0].cells[9]=state.summary[9]='0.10';
  const f=fixture(state,{url:href});
  const first = await prepareUnitList(f.page,scope);
  assert.equal(first.units[0].spend,0.10);
  assert.deepEqual(f.actions,[['reload']]);
  state.rows[0].cells[9]='0.09';
  await assert.rejects(goToUnitPage(f.page,1,scope),/完整明细/u);
});

test('入选模式发现昨天的列表时切今天，保留消耗条件并核实回显', async () => {
  const yesterday = '2025-06-25';
  const state = {...view(), dates:[yesterday,yesterday], filter:false,onlySpendFilter:false};
  const f=fixture(state,{onClick(s,v) {
    if (s==='text="今天"') v.dates=[day,day];
    if (s.includes("normalize-space(.)='确定'")) Object.assign(v,{filter:true,onlySpendFilter:true});
  }});
  const data = await prepareUnitList(f.page,{...context,fullData:true,positiveSpendOnly:true});
  assert.equal(data.date,day);
  assert.equal(f.actions.filter(a=>a[1]==='text="今天"').length,1);
  assert.deepEqual(f.actions.filter(a=>a[0]==='fill').map(a=>a[2]),['0.1']);
});

test('完整读取入选单元才返回消耗筛选凭据，场内读数跨日则拒绝', async t => {
  const initial = new Date(day+'T23:59:58+08:00');
  t.mock.timers.enable({apis:['Date'],now:initial});
  const cols = ['直播间曝光人数','进入直播间人数','商品曝光人数','商品点击人数','付款成交人数','进房率','商品曝光率','商品点击率','点击支付率'];
  const state = {...view(),onlySpendFilter:true,heads:[...heads,...cols],rows:[],empty:true,
    summary:['','','总计 0 项','','','','','','','','',''],footerCount:0};
  const f=fixture(state);
  const original = f.page.evaluate;
  f.page.evaluate = (fn,args) => fn.name==='readPage' ? state.heads : original(fn,args);
  const scope = {accountId,timeZone:'Asia/Shanghai',fullData:true,positiveSpendOnly:true};
  const result = await readLegacyRound(f.page,scope);
  assert.equal(result.spendFilterMinFen,10);
  assert.equal(result.units.length,0);
  assert.deepEqual(result.funnelColumns.available,cols);
  f.page.evaluate=(fn,args)=>{
    assert.notEqual(fn.name,'readPage','工作台的基础业绩不打开或读取漏斗列选择器');
    return original(fn,args);
  };
  const basic=await readLegacyRound(f.page,{...scope,includeFunnel:false});
  assert.equal(basic.spendFilterMinFen,10);
  assert.equal(basic.funnelColumns,undefined);
  f.page.reload=async () => t.mock.timers.tick(4000);
  await assert.rejects(readLegacyRound(f.page,{...scope,includeFunnel:false}),/已跨日/u);
});

test('订单 API 模式只要求单元的消耗、展示和点击', async () => {
  const state = {...view(), onlySpendFilter:true};
  state.heads = [...state.heads];
  state.heads[1] = '其他列';
  const f = fixture(state);
  const result = await prepareUnitList(f.page, {...context, fullData:true, positiveSpendOnly:true, includePayments:false});
  assert.equal(result.units[0].spend, 432.10);
  assert.ok(!Object.hasOwn(result.units[0], 'paid'));
  assert.ok(!Object.hasOwn(result.summary, 'paid'));
});
