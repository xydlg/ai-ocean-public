import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { readUnitMaterials } from '../scripts/legacy-material.mjs';
import { filteredUnitUrl } from '../scripts/legacy-list.mjs';

const accountId = '9000000000000010', day = '2025-06-26';
const unit = { id: '9900000000000001006', name: '测试 "素材" 同名\'单元' };
const args = { accountId, day, unit };
const base = 'https://ad.oceanengine.com/promotion/promote-manage/ad?aadvid=' + accountId;
const retained = new URL(base);
retained.searchParams.set('filter_stat_cost',encodeURIComponent(JSON.stringify({lower:'0.1',upper:'',field:'stat_cost'})));
const headers = ['素材名称和ID', '素材状态', '展示数', '付费次数', '点击数', '消耗(元)'];
const video = (id, spend, shows, clicks, paid, enabled = null) => ({
  cells: [id ? '视频\n首发\nID: ' + id : '直播间画面', '投放中', String(shows), String(paid), String(clicks), spend],
  enabled,
});

function fakePage(t, pages, { startPage = 1, count, paid, summaryOverride = {}, wrongScope = false, keepOpen = false, firstView, unknownSummary = false, emptyFooter = false, interruptedOpenings = 0, matchingNames = 1, expectedReturnUrl = retained.href, clockStep = 500 } = {}) {
  const actions = [], readPages = [], scopeReads = [], centeredNames = [];
  const unique = new Map(pages.flat().map(row => [row.cells[0], row]));
  const sums = { spend: 0, shows: 0, clicks: 0 };
  for (const {cells} of unique.values()) {
    const number = col => Number(cells[col].replaceAll(',','')) || 0;
    sums.spend += Math.round(number(5) * 100);
    sums.shows += number(2);
    sums.clicks += number(4);
  }
  const footer = { ...sums, spend: sums.spend / 100, paid, ...summaryOverride };
  const listUrl = new URL(retained);
  listUrl.searchParams.set('uuid','session-token');
  listUrl.searchParams.set('filter_st',JSON.stringify(day));
  const href = listUrl.href;
  let inDrawer = false, openingSeen = false, number = startPage, lag, first = firstView;
  // 用受控时间测关闭超时后的单次恢复。正常读数都立即返回。
  let now = 0;
  t.mock.method(Date, 'now', () => now += clockStep);
  const page = {
    async evaluate(fn, request) {
      if (fn.name === 'centerNameEntry') {
        const target = {scrollIntoView(options) {
          assert.deepEqual({...options}, {block:'center', inline:'nearest', behavior:'instant'});
          centeredNames.push(request);
        }};
        const document = {evaluate: xpath => {
          assert.equal(xpath,request);
          return {snapshotLength:matchingNames, snapshotItem:index => index === 0 ? target : null};
        }};
        return runInNewContext('(' + fn.toString() + ')(request)', {request, document, XPathResult:{ORDERED_NODE_SNAPSHOT_TYPE:7}});
      }
      if (fn.name === 'readListDom') {
        const scope = {url: href, account: accountId, drawer: inDrawer, heads:['单元名称'], dates:[day,day],
          statuses:['不限','不限'], filter:!wrongScope, updated:'06-26 16:48更新'};
        if (!request.scopeOnly) {
          assert.ok(actions.includes('reload') || actions.includes('list'));
          return {...scope, page:1, pageSize:10, footerCount:1,
            heads:['单元名称','项目ID','单元状态','项目预算','单元预算','项目出价','单元出价','消耗(元)','展示数','点击数','付费次数'],
            summary:['总计 1 项','','','','','','','1','1','0','0'],
            rows:[{cells:[`测试单元\nID: ${unit.id}`,'89','投放中','—','—','—','—','1','1','0','0'],enabled:true}]};
        }
        scopeReads.push(inDrawer);
        return scope;
      }
      assert.equal(fn.name, 'inspectMaterial');
      assert.deepEqual([request.accountId, request.day, request.unitId], [accountId, day, unit.id]);
      if (!inDrawer) return { state: 'list' };
      if (!request.table) return { state: 'drawer', canClose: true };
      if (interruptedOpenings) {
        if (!openingSeen) {
          openingSeen = true;
          return {state:'loading',reason:'等待单元抽屉切换'};
        }
        interruptedOpenings--;
        openingSeen = false;
        inDrawer = false;
        return {state:'list'};
      }
      if (first) { const sample = first; first = null; return sample; }
      const actual = lag ?? number;
      lag = null;
      readPages.push([number, actual]);
      const summary = ['总计 ' + count + ' 条','', ...[footer.shows,footer.paid,footer.clicks,footer.spend].map(value => unknownSummary ? '' : String(value))];
      return { state: 'table', count, summary, headers, emptyFooter,
        records: pages[actual - 1], pageNumber: number, hasNext: number < pages.length };
    },
    async click(selector) {
      if (!inDrawer) {
        assert.equal('xpath=' + centeredNames.at(-1),selector);
        assert.ok(selector.startsWith('xpath=//tr/td['));
        assert.ok(selector.includes('ID:' + unit.id));
        assert.ok(selector.includes('concat('));
        assert.ok(selector.includes('oc-typography-value-int'));
        actions.push('name'); inDrawer = true; return;
      }
      if (selector === '.oc-drawer-close') { actions.push('close'); inDrawer = keepOpen; return; }
      if (selector.includes('next-icon')) { actions.push('next'); lag = number; number++; return; }
      if (selector.includes("normalize-space(.)='1'")) { actions.push('first'); lag = number; number = 1; return; }
      throw Error('出现越界点击 ' + selector);
    },
    async goto(url) {
      assert.equal(url, expectedReturnUrl);
      actions.push('list'); inDrawer = false;
    },
    async reload({timeout}) {
      assert.equal(inDrawer, false);
      assert.equal(timeout, 5000);
      actions.push('reload');
    },
  };
  return { page, actions, readPages, scopeReads, centeredNames };
}

test('一页只点名称和关闭，按列名保留低消耗付费、高消耗零单，100元零单不入选', async t => {
  const f = fakePage(t, [[video('1001', '38.93', 242, 3, 1, true), video('1002', '308.48', 1678, 37, 1, true),
    video('1003', '100.00', 40, 2, 0), video('1004', '150.20', 330, 8, 0, false)]], { count: 4, paid: 2 });
  const result = await readUnitMaterials(f.page, args);
  assert.equal(Object.hasOwn(result, 'allRows'), false);
  assert.deepEqual(result.rows.map(v => [v.id, v.spend, v.shows, v.clicks, v.paid, v.enabled]), [
    ['1002', 308.48, 1678, 37, 1, true], ['1004', 150.2, 330, 8, 0, false], ['1001', 38.93, 242, 3, 1, true],
  ]);
  assert.deepEqual(f.actions, ['name', 'close']);
  assert.deepEqual(f.scopeReads, [false,false]);
});

test('完整报告复用已经核过的零付费素材，无需再打开单元', async t => {
  const f = fakePage(t, [[video('1001', '38.93', 242, 3, 1), video('1002', '100.00', 40, 2, 0)]],
    { count: 2, paid: 1 });
  const material = await readUnitMaterials(f.page, { ...args, includeAllMaterials: true });
  assert.deepEqual(material.rows.map(row => row.id), ['1001']);
  assert.deepEqual(material.allRows.map(row => row.id), ['1001','1002']);
  assert.deepEqual(f.actions, ['name','close']);
});

test('不在首页先回一；翻页等待数据变化，固定直播间行去重并保留最近已知开关', async t => {
  const f = fakePage(t, [
    [video(null, '115.00', 400, 5, 1, true), video('2001', '100.00', 3, 1, 1)],
    [video(null, '116.00', 410, 6, 1), video('2002', '1,135.26', '1,234', 13, 0, false)],
  ], { count: 3, paid: 2, startPage: 2 });
  const r = await readUnitMaterials(f.page, args);
  assert.equal(r.pages, 2);
  assert.deepEqual(r.rows.map(row => [row.id,row.spend,row.enabled]), [['2002',1135.26,false],[null,116,true],['2001',100,null]]);
  assert.equal(r.rows[0].shows, 1234);
  assert.deepEqual(f.actions, ['name','first','next','close']);
  assert.ok(f.readPages.some(([number, actual]) => number !== actual));
});

test('直投仅记录素材形式和缺数；明确空表与加载中分开处理', async t => {
  const live = fakePage(t, [], { firstView: { state: 'live' } });
  const direct = await readUnitMaterials(live.page,args);
  assert.equal(direct.kind, 'live'); assert.equal(direct.totalCount, null); assert.equal(direct.summary, undefined);
  assert.deepEqual(direct.rows, []);
  const empty = fakePage(t, [[]], { count: 0, paid: 0, firstView: {state:'loading', reason:'尚在获取素材'} });
  const result = await readUnitMaterials(empty.page, args);
  assert.equal(result.kind, 'empty'); assert.equal(result.totalCount, 0); assert.equal(result.summary.paid, 0);
});

test('缺数、素材未收齐或付费不对账时不会提交部分结果', async t => {
  const missing = fakePage(t, [[video('3001','—',222,1,0)]], {count:1,paid:0});
  await assert.rejects(readUnitMaterials(missing.page,args), /指标缺数/);
  const incomplete = fakePage(t, [[video('3001','0.00',0,0,0)]], {count:2,paid:0});
  await assert.rejects(readUnitMaterials(incomplete.page,args), /未收齐/);
  const delayed = fakePage(t, [[video('3001','1.00',1,1,0)]], {count:1,paid:1});
  await assert.rejects(readUnitMaterials(delayed.page,args), /付费次数合计.*重读一次后仍未对齐/u);
  const idOnly = video('3001', '140.00', 222, 1, 0);
  idOnly.cells[0] = '优质\nID: 3001';
  const unnamed = fakePage(t, [[idOnly]], {count:1, paid:0});
  await assert.rejects(readUnitMaterials(unnamed.page,args), /缺少可识别的名称/);
});

test('完整明细与素材表自身的四项汇总逐项对账，重读后仍有差额就拒绝输出', async t => {
  const rows = [[video('3001','38.93',30,3,1), video('3002','100.00',25,3,0),
    video('3003','100.00',20,2,1), video('3004','155.75',56,5,0)]];
  for (const [field, wrong, expected] of [
    ['spend', 3.99, /消耗\(元\)合计.*394\.68.*3\.99.*重读一次后仍未对齐/u],
    ['shows', 2, /展示数合计.*明细 131，汇总 2.*重读一次后仍未对齐/u],
    ['clicks', 4, /点击数合计.*明细 13，汇总 4.*重读一次后仍未对齐/u],
    ['paid', 4, /付费次数合计.*明细 2，汇总 4.*重读一次后仍未对齐/u],
  ]) {
    const f = fakePage(t, rows, {count:4, paid:2, summaryOverride:{[field]:wrong}});
    await assert.rejects(readUnitMaterials(f.page,args), expected);
    assert.deepEqual(f.actions, ['name','close','reload','name','close']);
  }
  const fine = fakePage(t, [[video('5','0.10',1,0,0), video('6','0.20',1,1,0)]], {count:2,paid:0,summaryOverride:{spend:0.30}});
  assert.equal((await readUnitMaterials(fine.page,args)).kind,'table');
});

test('展示数明细 1292 与首页汇总 1288 持续不符时，刷新已核实列表后重开同单元', async t => {
  const f = fakePage(t, [[video('3001','2.00',1000,6,1), video('3002','0.59',292,2,0)]], {count:2,paid:1});
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (fn, request) => {
    const state = await evaluate(fn, request);
    if (state.state === 'table' && f.centeredNames.length === 1) state.summary[headers.indexOf('展示数')] = '1288';
    return state;
  };
  const result = await readUnitMaterials(f.page, {...args, includeAllMaterials:true, includePayments:false, includeMaterialPayments:true});
  assert.deepEqual(result.summary, {spend:2.59,shows:1292,clicks:8,paid:1});
  assert.deepEqual(result.allRows.map(row => [row.id,row.shows,row.paid]), [['3001',1000,1],['3002',292,0]]);
  assert.deepEqual(f.actions, ['name','close','reload','name','close']);
  assert.equal(f.centeredNames[0], f.centeredNames[1]);
});

test('指标合计越界时即使有其他合法差额也停止重读', async t => {
  const f = fakePage(t, [[video('3001','1.00',Number.MAX_SAFE_INTEGER,1,0), video('3002','1.00',1,1,0)]], {
    count:2, paid:0, summaryOverride:{spend:2.01,shows:Number.MAX_SAFE_INTEGER},
  });
  await assert.rejects(readUnitMaterials(f.page,args), /素材展示数合计超出可核对范围/u);
  assert.deepEqual(f.actions, ['name']);
});

test('2.59 元明细与 2.29 元汇总不符时，同日同一单元重开一次后采用已核对的新读数', async t => {
  const f = fakePage(t, [[video('3001','2.59',23,1,0,true)]], {count:1,paid:0});
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (fn, request) => {
    const state = await evaluate(fn, request);
    if (state.state === 'table' && f.centeredNames.length === 1) {
      state.summary[headers.indexOf('消耗(元)')] = '2.29';
    }
    return state;
  };
  const result = await readUnitMaterials(f.page, {...args, fullData:true, positiveSpendOnly:true, includeAllMaterials:true, includePayments:false});
  assert.deepEqual(result.summary, {spend:2.59,shows:23,clicks:1});
  assert.deepEqual(result.allRows.map(row => [row.id,row.spend,row.enabled]), [['3001',2.59,true]]);
  assert.deepEqual(f.actions, ['name','close','reload','name','close']);
  assert.deepEqual(f.scopeReads, [false,false,false]);
  assert.equal(f.centeredNames[0], f.centeredNames[1]);
});

test('消耗差持续存在时保留双方金额，一分差异也拒绝输出', async t => {
  for (const summarySpend of [2.29, 2.58]) {
    const f = fakePage(t, [[video('3001','2.59',23,1,0)]], {count:1,paid:0,summaryOverride:{spend:summarySpend}});
    await assert.rejects(readUnitMaterials(f.page, {...args, includePayments:false}), {
      message: `旧版单元素材：素材消耗(元)合计与首页汇总不一致：明细 2.59，汇总 ${summarySpend}，重读一次后仍未对齐`,
    });
    assert.deepEqual(f.actions, ['name','close','reload','name','close']);
    assert.equal(f.readPages.length, 8);
  }
});

test('允许参考素材时，持续不符且清理时抽屉身份变化仍抛错', async t => {
  const f = fakePage(t, [[video('3001','2.57',23,1,0)]], {count:1,paid:0,summaryOverride:{spend:2.29}});
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (fn, request) => {
    const state = await evaluate(fn, request);
    if (state.state === 'table' && f.centeredNames.length === 1) state.records = [video('3001','2.59',23,1,0)];
    if (state.state === 'drawer' && f.centeredNames.length === 2) {
      assert.equal(request.verifyReadOnly, true);
      return {state:'invalid',reason:'详情与所选单元 ID 不一致'};
    }
    return state;
  };
  await assert.rejects(readUnitMaterials(f.page,{...args,retainMaterialMismatch:true,allowApproximateMaterials:true}), error => {
    assert.match(error.message, /明细 2\.57，汇总 2\.29，重读一次后仍未对齐，未能核实已返回单元列表/u);
    assert.match(error.cause?.message, /详情与所选单元 ID 不一致/u);
    return true;
  });
  assert.deepEqual(f.actions, ['name','close','reload','name']);
});

test('单页的 15.91/17.29 元与 80/81 次展示暂态差额在原抽屉稳定后恢复', async t => {
  const first = video('3001','12.00',70,1,1,true), second = video('3002','5.29',11,0,0,false);
  const f = fakePage(t, [[first,second]], {count:2,paid:1});
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (fn, request) => {
    const state = await evaluate(fn, request);
    if (state.state !== 'table') return state;
    if (f.readPages.length === 1) state.records = [video('3001','11.00',69,1,1),video('3002','4.91',11,0,0)];
    if (f.readPages.length === 2) state.records = [first,video('3003','5.29',11,0,0)];
    return state;
  };
  const data = await readUnitMaterials(f.page, {...args, includeAllMaterials:true});
  assert.deepEqual(data.summary, {spend:17.29,shows:81,clicks:1,paid:1});
  assert.deepEqual(data.allRows.map(row => [row.id,row.spend,row.enabled]), [['3001',12,true],['3002',5.29,false]]);
  assert.equal(f.readPages.length, 4);
  assert.deepEqual(f.actions, ['name','close']);
});

test('单页差额复核时若抽屉身份变化，停止点击和刷新', async t => {
  const f = fakePage(t, [[video('3001','2.59',23,1,0)]], {count:1,paid:0,summaryOverride:{spend:2.29}});
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (fn, request) => {
    const state = await evaluate(fn, request);
    if (state.state === 'table' && f.readPages.length === 2) return {state:'invalid',reason:'详情与所选单元 ID 不一致'};
    return state;
  };
  await assert.rejects(readUnitMaterials(f.page,args), /详情与所选单元 ID 不一致/u);
  assert.deepEqual(f.actions, ['name']);
});

test('翻页期间只有消耗汇总变化时，重读从首页开始且不沿用首轮的行指标', async t => {
  const f = fakePage(t, [[video('301','1.29',10,1,0)], [video('302','1.30',20,2,0)]], {count:2,paid:0});
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (fn, request) => {
    const state = await evaluate(fn, request);
    if (state.state === 'table' && state.pageNumber === 1 && f.centeredNames.length === 1) {
      state.summary[headers.indexOf('消耗(元)')] = '2.29';
      state.records = [video('301','0.99',10,1,0)];
    }
    return state;
  };
  const result = await readUnitMaterials(f.page, {...args, includeAllMaterials:true});
  assert.equal(result.summary.spend, 2.59);
  assert.deepEqual(result.allRows.map(row => [row.id,row.spend]), [['301',1.29],['302',1.30]]);
  assert.deepEqual(f.actions, ['name','next','close','name','first','next','close']);
});

test('消耗差触发重读时，列表户号变化即停止', async t => {
  const f = fakePage(t, [[video('3001','2.59',23,1,0)]], {count:1,paid:0,summaryOverride:{spend:2.29}});
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (fn, request) => {
    const state = await evaluate(fn, request);
    if (fn.name === 'readListDom' && f.scopeReads.length > 1) state.account = '9000000000000001';
    return state;
  };
  await assert.rejects(readUnitMaterials(f.page, args), /顶栏户号与本轮不符/u);
  assert.deepEqual(f.actions, ['name','close']);
});

test('后页单元的抽屉关闭后回退到列表首页，重读前恢复到原单元页', async t => {
  const f = fakePage(t, [[video('3001','2.59',23,1,1)]], {
    count:1, paid:1, keepOpen:true, expectedReturnUrl:filteredUnitUrl(accountId),
  });
  const {evaluate, click, goto} = f.page;
  const heads = ['单元名称','项目ID','单元状态','项目预算','单元预算','项目出价','单元出价','消耗(元)','展示数','点击数'];
  let listPage = 2;
  f.page.evaluate = async (fn, request) => {
    if (fn.name === 'readListDom' && !request.scopeOnly) {
      assert.equal(request.includePayments, false);
      const scope = await evaluate(fn, {...request, scopeOnly:true});
      const id = listPage === 2 ? unit.id : '52';
      return {...scope, heads, page:listPage, pageSize:1, footerCount:2,
        summary:['总计 2 项','','','','','','','5.18','46','2'],
        rows:[{cells:[`单元\nID: ${id}`,'89','投放中','—','—','—','—','2.59','23','1'],enabled:true}]};
    }
    if (fn.name === 'centerNameEntry') assert.equal(listPage, 2);
    const state = await evaluate(fn, request);
    if (state.state === 'table' && f.centeredNames.length === 1) state.summary[headers.indexOf('消耗(元)')] = '2.29';
    return state;
  };
  f.page.click = async selector => {
    if (selector.includes("'单元名称'") && selector.includes('ovui-page-turner__next-icon')) {
      assert.equal(listPage, 1);
      listPage = 2;
      f.actions.push('next unit page');
    } else await click(selector);
  };
  f.page.goto = async url => { await goto(url); listPage = 1; };
  const data = await readUnitMaterials(f.page, {...args, listPage:2, fullData:true, positiveSpendOnly:true,
    includeAllMaterials:true, includePayments:false, includeMaterialPayments:true});
  assert.equal(data.allRows[0].spend, 2.59);
  assert.equal(data.allRows[0].paid, 1);
  assert.deepEqual(f.actions, ['name','close','list','next unit page','name','close','list']);
});

test('同户网址存在而单元列表的消耗条件不匹配时，素材入口不执行任何点击', async t => {
  const f = fakePage(t, [], {wrongScope:true,firstView:{state:'live'}});
  await assert.rejects(readUnitMaterials(f.page,args), /筛选|核实/);
  assert.deepEqual(f.actions,[]);
  assert.ok(f.scopeReads.length > 0 && f.scopeReads.every(inDrawer => !inDrawer));
});

test('重复读到翻页期间的付费汇总差额时，保留不同页的读数并拒绝输出', async t => {
  const f = fakePage(t, [[video('301','1.00',10,1,0)], [video('302','2.00',20,2,1)]], {count:2, paid:1});
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (...args) => {
    const state = await evaluate(...args);
    if (state?.pageNumber === 2) state.summary[headers.indexOf('付费次数')] = '2';
    return state;
  };
  await assert.rejects(readUnitMaterials(f.page,args), /分页期间素材汇总变化：付费次数首页 1，第 2 页 2，重读一次后仍未对齐/u);
  assert.deepEqual(f.actions,['name','next','close','name','first','next','close']);
});

test('明确空表可保留未记录的汇总；短暂零占位会被后续真实素材替代', async t => {
  const blank = fakePage(t, [[]], {count:0, unknownSummary:true, emptyFooter:true});
  const empty = await readUnitMaterials(blank.page,args);
  assert.equal(empty.kind, 'empty'); assert.equal(empty.summary, null);
  const pending = fakePage(t, [[video('4001','108.00',30,2,0)]], {count:1, paid:0,
    firstView:{state:'table', count:0, summary:['总计 0 条','','','','',''], records:[], headers, pageNumber:1, hasNext:false, emptyFooter:true}});
  const actual = await readUnitMaterials(pending.page,args);
  assert.equal(actual.kind,'table'); assert.equal(actual.rows[0].id,'4001');
});

test('抽屉身份不符时不再点击；关闭落空只回本户已验证的筛选页', async t => {
  const wrong = fakePage(t, [], { firstView: {state:'invalid',reason:'详情与所选单元 ID 不一致'} });
  await assert.rejects(readUnitMaterials(wrong.page,args), /单元 ID 不一致/);
  assert.deepEqual(wrong.actions,['name']);
  const stuck = fakePage(t, [], { firstView: {state:'live'}, keepOpen:true });
  await readUnitMaterials(stuck.page,args);
  assert.deepEqual(stuck.actions,['name','close','list']);
});

test('无地址片段时以抽屉内完整单元 ID 为准，有地址片段时两处必须相符', async t => {
  const visibleBox = () => ({width:100, height:20});
  for (const [domId, hashId, expected] of [
    [unit.id, null, null],
    [unit.id, unit.id, null],
    ['9900000000000001007', null, /单元 ID 不一致/u],
    [unit.id, '9900000000000001007', /单元 ID 不一致/u],
    [null, unit.id, /等待单元 ID 回显/u],
  ]) {
    const f = fakePage(t, []);
    const evaluate = f.page.evaluate.bind(f.page);
    f.page.evaluate = async (fn, request) => {
      if (fn.name !== 'inspectMaterial' || !request.table) return evaluate(fn, request);
      const inputs = ['请选择开始日期','请选择结束日期'].map(placeholder => ({placeholder, value: day, getBoundingClientRect:visibleBox}));
      const panel = {
        innerText:[domId ? '单元ID：' + domId : '加载中', '素材详情', '单元素材设置', '素材形式', '直播间画面'].join('\n'),
        getBoundingClientRect:visibleBox,
        querySelectorAll:selector => selector === 'input' ? inputs : [],
      };
      const document = {querySelectorAll:selector => selector === '.info-drawer' ? [panel] : []};
      const href = retained.href + (hashId === null ? '' : '#drawer_target_id=' + hashId);
      return runInNewContext('(' + fn.toString() + ')(request)', {request, document, location:{href}, URL, URLSearchParams});
    };
    if (expected) {
      await assert.rejects(readUnitMaterials(f.page,args), expected);
      assert.deepEqual(f.actions,['name']);
    } else {
      assert.equal((await readUnitMaterials(f.page,args)).kind, 'live');
      assert.deepEqual(f.actions,['name','close']);
    }
  }
});

test('平台将已开始打开的详情退回列表时，核实本户再补点一次同一单元名称', async t => {
  const once = fakePage(t, [], {interruptedOpenings:1, firstView:{state:'live'}});
  assert.equal((await readUnitMaterials(once.page,args)).kind, 'live');
  assert.deepEqual(once.actions, ['name','name','close']);
  assert.equal(once.centeredNames.length,2);
  assert.equal(once.centeredNames[0],once.centeredNames[1]);
  assert.deepEqual(once.scopeReads, [false,false,false]);

  const repeated = fakePage(t, [], {interruptedOpenings:2});
  await assert.rejects(readUnitMaterials(repeated.page,args), /等待单元抽屉切换超时/u);
  assert.deepEqual(repeated.actions, ['name','name']);

  const changed = fakePage(t, [], {interruptedOpenings:1});
  const evaluate = changed.page.evaluate.bind(changed.page);
  changed.page.evaluate = async (fn, request) => {
    const result = await evaluate(fn, request);
    if (fn.name === 'readListDom' && changed.scopeReads.length > 1) result.account = '9000000000000000';
    return result;
  };
  await assert.rejects(readUnitMaterials(changed.page,args), /户号/u);
  assert.deepEqual(changed.actions, ['name']);
});

function pendingDrawer(t, {repeat = false, targets = [unit.id], scopeOverride = {}, settledView = {state:'live'}} = {}) {
  const f = fakePage(t, [], {firstView:settledView, expectedReturnUrl:filteredUnitUrl(accountId), clockStep:5000});
  const pendingUrl = new URL(retained);
  pendingUrl.hash = new URLSearchParams(targets.map(id => ['drawer_target_id',id])).toString();
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (fn, request) => {
    const restored = f.actions.filter(op => op==='list').length;
    const pending = f.centeredNames.length > restored && (repeat || restored===0);
    if (pending && fn.name === 'inspectMaterial') {
      return runInNewContext('(' + fn.toString() + ')(request)', {request, document:{querySelectorAll:() => []},
        location:{href:pendingUrl.href}, URL, URLSearchParams});
    }
    const view = await evaluate(fn, request);
    if (pending && fn.name === 'readListDom') return {...view, url:pendingUrl.href, drawer:false, ...scopeOverride};
    return view;
  };
  return f;
}

const oneRoundArgs = {...args, fullData:true, positiveSpendOnly:true, includePayments:false, includeMaterialPayments:true, retainMaterialMismatch:true};
const approximateArgs = {...oneRoundArgs, allowApproximateMaterials:true};

test('参考模式只返回末次完整素材表的消耗与付费读数和两项实际差额', async t => {
  const f = fakePage(t, [[video('3001','17.32',20,1,1), video('3002','0.00',0,0,0)]], {
    count:2, paid:2, summaryOverride:{spend:17.31},
  });
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (fn, request) => {
    const view = await evaluate(fn, request);
    if (view.state === 'table' && f.centeredNames.length === 1) {
      view.records = [video('3001','17.35',20,1,0), video('3002','0.00',0,0,0)];
    }
    return view;
  };
  const result = await readUnitMaterials(f.page, approximateArgs);
  assert.deepEqual(f.actions, ['name','close','reload','name','close']);
  assert.equal(result.accuracy, 'approximate');
  assert.equal(result.totalCount, 2);
  assert.deepEqual(result.rows.map(row => row.id), ['3001','3002']);
  assert.deepEqual(result.allRows.map(row => [row.id,row.spend,row.paid]), [['3001',17.32,1],['3002',0,0]]);
  assert.deepEqual(result.summary, {spend:17.31,shows:20,clicks:1,paid:2});
  assert.match(result.issue, /明细 17\.32，汇总 17\.31。素材付费次数合计与首页汇总不一致：明细 1，汇总 2/u);
});

test('参考模式未能核实最后一次完整候选时继续留缺，分页汇总波动也不暴露部分行', async t => {
  const first = fakePage(t, [[video('3001','17.32',20,1,0)]], {count:1,paid:0,summaryOverride:{spend:17.31}});
  const evaluate = first.page.evaluate;
  first.page.evaluate = async (fn, request) => {
    const view = await evaluate(fn, request);
    if (view.state === 'table' && first.readPages.length === 8) return {state:'loading',reason:'素材表正在加载'};
    return view;
  };
  const lastLost = await readUnitMaterials(first.page, approximateArgs);
  assert.equal(lastLost.kind, 'unverified');
  assert.equal(lastLost.totalCount, null);
  assert.deepEqual(lastLost.rows, []);
  assert.equal(Object.hasOwn(lastLost,'accuracy'),false);
  assert.equal(Object.hasOwn(lastLost,'allRows'),false);

  const second = fakePage(t, [[video('3001','1.00',2,1,0)], [video('3002','2.00',3,0,1)]], {count:2,paid:1});
  const evaluatePages = second.page.evaluate;
  second.page.evaluate = async (fn, request) => {
    const view = await evaluatePages(fn, request);
    if (view?.pageNumber === 2) view.summary[headers.indexOf('付费次数')] = '2';
    return view;
  };
  const partialPages = await readUnitMaterials(second.page, approximateArgs);
  assert.equal(partialPages.kind, 'unverified');
  assert.match(partialPages.issue, /分页期间素材汇总变化/u);
  assert.equal(Object.hasOwn(partialPages,'allRows'),false);
});

test('参考模式拒绝重复 ID 及未收齐的素材', async t => {
  const ambiguous = video('3001','1.00',2,1,0);
  ambiguous.cells[0] += '\n素材ID: 3002';
  for (const [pages, count, reason, actions] of [
    [[[ambiguous]], 1, /素材明细出现多个素材 ID/u, ['name']],
    [[[video('3001','1.00',2,1,0)], [video('3001','1.00',2,1,0),video('3002','2.00',3,0,0)]],
      2, /素材明细 ID 重复/u, ['name','next']],
    [[[video('3001','1.00',2,1,0)]], 2, /素材列表未收齐/u, ['name']],
  ]) {
    const f = fakePage(t, pages, {count,paid:0});
    await assert.rejects(readUnitMaterials(f.page, approximateArgs), reason);
    assert.deepEqual(f.actions, actions);
  }
});

test('完整多页参考素材需核实每一页与汇总，保留不同页的唯一明细', async t => {
  const f = fakePage(t, [[video('3001','1.00',2,1,0)], [video('3002','2.00',3,0,1)]], {count:2,paid:0});
  const result = await readUnitMaterials(f.page, approximateArgs);
  assert.equal(result.accuracy,'approximate');
  assert.equal(result.pages,2);
  assert.deepEqual(result.allRows.map(row => [row.id,row.paid]), [['3001',0],['3002',1]]);
  assert.match(result.issue, /素材付费次数合计与首页汇总不一致：明细 1，汇总 0/u);
});

test('已核实素材表缺行补开后可返回真实素材或明确空表', async t => {
  for (const [rows, count, kind, reason] of [
    [[video('3001','2.59',23,1,0)], 1, 'table', '等待素材明细行'],
    [[], 0, 'empty', '等待明确空表或真实素材行'],
  ]) {
    const f = fakePage(t, [rows], {count, paid:0, emptyFooter:!count, clockStep:3000});
    const evaluate = f.page.evaluate;
    let checkedReadOnly = false;
    f.page.evaluate = async (fn, request) => {
      const view = await evaluate(fn, request);
      if (fn.name !== 'inspectMaterial' || f.centeredNames.length > 1) return view;
      if (request.table) return {state:'loading',pendingRows:true,reason};
      checkedReadOnly ||= request.verifyReadOnly === true;
      return view;
    };
    const result = await readUnitMaterials(f.page, {...oneRoundArgs, includeAllMaterials:true});
    assert.equal(result.kind, kind);
    assert.equal(result.totalCount, count);
    assert.equal(checkedReadOnly, true);
    assert.deepEqual(f.actions, ['name','close','reload','name','close']);
  }
});

test('缺行补读后权限无法核实，保留原异常并不继续点击', async t => {
  const f = fakePage(t, [[]], {count:0, paid:0, clockStep:5000});
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (fn, request) => {
    if (fn.name === 'inspectMaterial' && request.table) return {state:'loading',pendingRows:true,reason:'等待明确空表或真实素材行'};
    if (fn.name === 'inspectMaterial' && request.verifyReadOnly && f.centeredNames.length > 1) {
      return {state:'invalid',reason:'素材详情权限或页面状态无法核实'};
    }
    return evaluate(fn, request);
  };
  await assert.rejects(readUnitMaterials(f.page, oneRoundArgs), error => {
    assert.match(error.message, /重读一次后仍未取得可核实素材，未能核实已返回单元列表/u);
    assert.match(error.cause?.message, /素材详情权限或页面状态无法核实/u);
    return true;
  });
  assert.deepEqual(f.actions, ['name','close','reload','name']);
});

test('打开时已使用一次重开额度，素材仍缺行时只保留未核实收据', async t => {
  const f = fakePage(t, [[]], {count:0, paid:0, interruptedOpenings:1, clockStep:5000});
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (fn, request) => fn.name === 'inspectMaterial' && request.table && f.centeredNames.length > 1 ?
    {state:'loading',pendingRows:true,reason:'等待素材明细行'} : evaluate(fn, request);
  const result = await readUnitMaterials(f.page, oneRoundArgs);
  assert.equal(result.kind, 'unverified');
  assert.equal(result.totalCount, null);
  assert.match(result.issue, /等待素材明细行超时，重读一次后仍未取得可核实素材/u);
  assert.deepEqual(result.rows, []);
  assert.deepEqual(f.actions, ['name','name','close']);
});

test('单元素材其它加载超时及旧入口的缺行超时仍直接抛错', async t => {
  for (const [options, pendingRows, reason] of [
    [oneRoundArgs, false, '等待基础素材数据或明确的直播间画面直投设置'],
    [args, true, '等待明确空表或真实素材行'],
  ]) {
    const f = fakePage(t, [[]], {count:0, paid:0, clockStep:5000});
    const evaluate = f.page.evaluate;
    f.page.evaluate = async (fn, request) => fn.name === 'inspectMaterial' && request.table ?
      {state:'loading', pendingRows, reason} : evaluate(fn, request);
    await assert.rejects(readUnitMaterials(f.page, options), {message:`旧版单元素材：${reason}超时`});
    assert.deepEqual(f.actions, ['name']);
  }
});

test('1.01 恢复正在打开的同户同日单元，回到核实列表并重开一次', async t => {
  const f = pendingDrawer(t);
  const result = await readUnitMaterials(f.page, oneRoundArgs);
  assert.equal(result.kind, 'live');
  assert.deepEqual(f.actions, ['name','list','name','close']);
  assert.equal(f.centeredNames[0], f.centeredNames[1]);
});

test('等待抽屉切换时目标重复、户号变化、日期不符或有阻塞均不重开', async t => {
  for (const [options, expected] of [
    [{targets:[unit.id,unit.id]}, /单元 ID 不一致/u],
    [{targets:['9900000000000001010']}, /单元 ID 不一致/u],
    [{scopeOverride:{account:'9000000000000001'}}, /顶栏户号与本轮不符/u],
    [{scopeOverride:{dates:[day,'2025-06-25']}}, /等待单元抽屉切换超时/u],
    [{scopeOverride:{blocked:true}}, /等待单元抽屉切换超时/u],
  ]) {
    const f = pendingDrawer(t, options);
    await assert.rejects(readUnitMaterials(f.page, oneRoundArgs), expected);
    assert.deepEqual(f.actions, ['name']);
  }
});

test('同一单元两次打开超时，核实归位后保留未核实素材回执，旧入口仍报错', async t => {
  const repeat = pendingDrawer(t, {repeat:true});
  const result = await readUnitMaterials(repeat.page, oneRoundArgs);
  assert.equal(result.kind,'unverified');
  assert.equal(result.totalCount,null);
  assert.match(result.issue,/重开一次后仍未取得素材/u);
  assert.deepEqual(repeat.actions, ['name','list','name','list']);

  const original = pendingDrawer(t);
  await assert.rejects(readUnitMaterials(original.page,args), /等待单元抽屉切换超时/u);
  assert.deepEqual(original.actions, ['name']);
});

test('首次等待截止后迟到的已核实详情就地读取，无须关闭并再次点名称', async t => {
  const f = fakePage(t, [[video('3001','17.32',20,1,1)]], {count:1, paid:1, clockStep:5000});
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (fn, request) => {
    if (fn.name === 'inspectMaterial' && request.table && !request.verifyReadOnly) {
      return {state:'loading', reason:'等待单元抽屉切换'};
    }
    return evaluate(fn, request);
  };
  const result = await readUnitMaterials(f.page, oneRoundArgs);
  assert.deepEqual(result.rows.map(row => [row.id,row.spend,row.paid]), [['3001',17.32,1]]);
  assert.deepEqual(f.actions, ['name','close']);
});

test('补点名称后才迟到的详情同样只读一次，不会触发第三次名称点击', async t => {
  const f = pendingDrawer(t);
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (fn, request) => {
    if (f.centeredNames.length === 2 && fn.name === 'inspectMaterial' && request.table && !request.verifyReadOnly) {
      return {state:'loading', reason:'等待单元抽屉切换'};
    }
    return evaluate(fn, request);
  };
  assert.equal((await readUnitMaterials(f.page, oneRoundArgs)).kind, 'live');
  assert.deepEqual(f.actions, ['name','list','name','close']);
});

test('名称没有匹配或匹配不唯一时，不滚动也不点击', async t => {
  for (const matchingNames of [0,2]) {
    const f = fakePage(t, [], {matchingNames});
    await assert.rejects(readUnitMaterials(f.page,args), /唯一定位本单元的名称/u);
    assert.deepEqual(f.centeredNames,[]);
    assert.deepEqual(f.actions,[]);
  }
});


test('入选单元读取零消耗素材，恢复抽屉后回到同户消耗筛选', async t => {
  const f = fakePage(t, [[video('1001','0.00',0,0,0)]], {
    count:1,paid:0,keepOpen:true,expectedReturnUrl:filteredUnitUrl(accountId)
  });
  const r = await readUnitMaterials(f.page,{...args,fullData:true,positiveSpendOnly:true,includeAllMaterials:true});
  assert.deepEqual(r.allRows.map(m=>[m.id,m.spend]),[['1001',0]]);
  assert.deepEqual(f.actions,['name','close','list']);
  assert.equal(f.scopeReads.length,2);
});

test('订单 API 模式忽略素材付费汇总，保留零消耗素材', async t => {
  const f = fakePage(t, [[video('1001','0.00',0,0,20)]], {count:1,paid:77,keepOpen:true,expectedReturnUrl:filteredUnitUrl(accountId)});
  const result = await readUnitMaterials(f.page,{...args,fullData:true,positiveSpendOnly:true,includeAllMaterials:true,includePayments:false});
  assert.deepEqual(result.allRows.map(row => row.id), ['1001']);
  assert.ok(!Object.hasOwn(result.allRows[0], 'paid'));
  assert.ok(!Object.hasOwn(result.summary, 'paid'));
});

test('单独开启素材付费时，也逐项核对素材明细与首页付费汇总', async t => {
  const f = fakePage(t, [[video('1001','0.00',0,0,20)]], {count:1,paid:77});
  await assert.rejects(readUnitMaterials(f.page, {...args, includePayments:false, includeMaterialPayments:true}),
    /素材付费次数合计与首页汇总不一致：明细 20，汇总 77，重读一次后仍未对齐/u);
  assert.deepEqual(f.actions, ['name','close','reload','name','close']);
});
