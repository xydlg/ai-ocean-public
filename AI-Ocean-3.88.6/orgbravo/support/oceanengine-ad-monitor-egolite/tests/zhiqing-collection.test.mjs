import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { collect } from '../scripts/zhiqing-ego.mjs';
import { matchesProjectList } from '../scripts/zhiqing-controls.mjs';

const accountId = '10001';
const day = '2030-04-12';
const manage = 'https://ad.oceanengine.com/ad/web/std/manage';
const projectUrl = manage + '?aadvid=' + accountId;
const filter = ['项目消耗:大于等于0.1元'];
const columns = ['消耗(元)', '展示数', '点击数', '付费次数'];
const sortLabels = { spend: columns[0], pay: columns[3] };
const require = createRequire(import.meta.url);
let JSDOM;
try { ({JSDOM} = require(process.env.LEGACY_TEST_JSDOM || 'jsdom')); }
catch (error) { if (process.env.LEGACY_TEST_JSDOM || error.code !== 'MODULE_NOT_FOUND') throw error; }
const withDom = {skip: !JSDOM && '可设置 LEGACY_TEST_JSDOM 启用内存 DOM 测试'};

function material(id, spend, pay = 0, switchOn = true) {
  return { id: id === null ? null : String(id), spend, pay, switchOn, clicks: 0 };
}

function materialRecord(row, sort) {
  const observed = sort === 'pay' ? { ...row, ...row.onPay } : row;
  const name = row.id === null ? ['直播间画面'] : ['视频' + row.id, '素材ID: ' + row.id];
  return {
    cells: [name, [String(observed.spend)], ['50'], [String(observed.clicks)], [String(observed.pay)]],
    switchOn: observed.switchOn,
  };
}

class FixtureError extends Error {}

// 只替代 ego 的页面接口。解析表头、识别项目和素材、分页、汇总对账和计时均走正式入口。
function fixture(t, {
  videos, live, size = 3, startPage = 1, initialSort = 'spend', projectIds = ['70001'], projectUpdate = () => null,
  fullData = false, positiveSpendOnly = false, includePayments = true, includeMaterialPayments, allowApproximateMaterials, projectSpend,
  projectFilter = filter, initialDay = day, search = '',
  laterFooter = 'global', countIncludesLive = true, appliedSort, onNextPage, onMaterialReload, homeRowLag = 0, footerDelta = {}, projectFunnel = () => ({}),
}) {
  const epoch = Date.parse(day + 'T08:00:00Z');
  let now = epoch;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(performance, 'now', () => now - epoch);
  let project = true;
  let projectPage = 1;
  let pageNumber = startPage;
  let previousPage, staleReads = 0;
  let sort = initialSort;
  const actions = [];
  const materialReads = [];
  const funnelChecks = [];
  const timing = {};
  const currentId = () => projectIds[projectPage - 1];
  const allProjects = fullData && !positiveSpendOnly;
  const currentProjectUrl=allProjects?projectUrl+'&filter=%7B%7D':projectUrl;
  let projectDay = initialDay;
  let projectChips = allProjects ? [] : projectFilter;
  let dateQuery = '';
  const address = () => project ? currentProjectUrl + dateQuery : manage + '/std-drawer/material/' + currentId() + '/1/video?aadvid=' + accountId;

  function snapshot(details, allProjectColumns) {
    const projectId = currentId();
    const common = {
      url: address(), account: accountId, start: day, end: day, busy: false,
      updated: null, size, firstRowReady: false, empty: false,
    };
    let raw;
    if (project) {
      const funnel = allProjectColumns ? projectFunnel(projectId) : {};
      raw = {
        ...common, start:projectDay, end:projectDay, updated: projectUpdate(projectPage), items:projectChips, search, status: '不限', total: projectIds.length, size: 1, page: projectPage,
        rowKeys: projectId, hasNext: projectPage < projectIds.length,
        heads: ['项目名称', '投放设置', '项目状态', ...columns, ...Object.keys(funnel)], summary: null,
        records: [{ cells: [['测试广告', 'ID: ' + projectId], ['预算 500 元', '出价 10 元'],
          ['未投放'], [String(projectSpend?.(projectId) ?? (fullData ? 0 : 500))], ['2000'], ['4'], ['3'], ...Object.values(funnel).map(value => [value])], switchOn: false }],
      };
      if (!projectIds.length) Object.assign(raw, {empty:true, records:[], rowKeys:''});
    } else {
      const field = appliedSort?.(sort) ?? sort;
      const normal = [...videos].sort((a, b) => b[field] - a[field]);
      const rowsPage = staleReads > 0 ? previousPage : pageNumber;
      if (staleReads > 0) staleReads--;
      const start = (rowsPage - 1) * size;
      const rows = normal.slice(start, start + size);
      const rowKeys = rows.map(row => row.id).join(',');
      if (live && rowsPage === 1) rows.unshift(live);
      const total = videos.length + (live && countIncludesLive ? 1 : 0);
      // 有些后页的汇总金额和付费只计普通视频，分页和汇总中的公布条数仍然一致。
      const sums = live && (pageNumber === 1 || laterFooter === 'global') ? [...videos, live] : videos;
      const delta = typeof footerDelta === 'function' ? footerDelta(pageNumber) : footerDelta;
      const cents = sums.reduce((sum, row) => sum + Math.round(row.spend * 100), delta.cents ?? 0);
      let pay = sums.reduce((sum, row) => sum + row.pay, delta.pay ?? 0);
      if (live && pageNumber > 1 && laterFooter === 'mixed') pay += live.pay;
      const summaryCount = total + (delta.count ?? 0);
      raw = {
        ...common, id: projectId, items: [], status: null, total, page: pageNumber, rowKeys,
        sort: sortLabels[sort], hasNext: pageNumber * size < videos.length,
        firstRowReady: rows.length > 0, empty: rows.length === 0 && total === 0,
        heads: ['素材名称和ID', ...columns], records: rows.map(row => materialRecord(row, sort)),
        summary: [['共' + summaryCount + '项'], [(cents / 100).toFixed(2)], ['0'], ['0'], [String(pay)]],
      };
      materialReads.push({ page: pageNumber, rowsPage, sort, details });
      if (raw.firstRowReady) timing.firstRowsAt ??= now;
      if (details) timing.lastFullReadAt = now;
    }
    raw.signature = JSON.stringify([raw.page, raw.sort, raw.total, raw.records.map(row => row.cells[0]), raw.summary]);
    if (details) return raw;
    const { heads, records, summary, ...lightweight } = raw;
    return lightweight;
  }

  const page = {
    url: address,
    async reload() {
      if (project) return;
      actions.push('reload:materials');
      pageNumber = 1;
      staleReads = 0;
      onMaterialReload?.();
    },
    async goto(url) {
      if (url !== currentProjectUrl) throw new FixtureError('未建模的导航 ' + url);
      project = true;
    },
    async click(selector) {
      const clickedAt = now;
      now += 10;
      if (project && selector.includes('请选择开始日期')) { actions.push('date'); return; }
      if (project && selector.includes('oc-range-picker-shortcut-item')) {
        projectDay = day;
        dateQuery = '&st=%2522' + day + '%2522&et=%2522' + day + '%2522';
        return;
      }
      if (project && selector.includes('promotionMoreFilter')) { actions.push('filter'); return; }
      if (project && selector.includes('title-item-text')) return;
      if (project && selector.includes('ovui-modal button')) { projectChips = filter; return; }
      if (project && selector.startsWith('xpath=') && selector.includes(currentId())) {
        timing.openedAt = clickedAt;
        project = false;
        return;
      }
      if (!project && selector.includes('drawer-close-btn')) { project = true; return; }
      if (project && selector.includes('next-icon')) { projectPage++; return; }
      if (!project && selector.includes('text-is("1")')) {
        previousPage = pageNumber;
        staleReads = homeRowLag;
        pageNumber = 1;
        actions.push('first');
        return;
      }
      if (!project && selector.includes('next-icon')) {
        pageNumber++;
        actions.push('next:' + pageNumber);
        onNextPage?.(pageNumber);
        return;
      }
      throw new FixtureError('未建模的点击 ' + selector);
    },
    async fill(selector, value) {
      if (selector.endsWith('input[placeholder="输入项目ID或名称后回车搜索"]') && value === '') { search = ''; return; }
      if (selector.endsWith('input[placeholder="请输入"]') && value === '0.1') { actions.push('amount:0.1'); return; }
      throw new FixtureError('未建模的输入 ' + selector);
    },
    async press(selector, key) {
      if (selector.endsWith('input[placeholder="输入项目ID或名称后回车搜索"]') && key === 'Enter') { actions.push('search'); return; }
      throw new FixtureError('未建模的键盘操作 ' + selector);
    },
    async evaluate(fn, args) {
      // 超时和计时使用受控的轮询时钟。合成表快照始终属于同一个统计日。
      now += 1000;
      switch (fn.name) {
        case 'recognizeLogin': return { url: address(), needsLogin: false };
        case 'readDate': return project ? [projectDay, projectDay] : [day, day];
        case 'readFilter': return { status: '不限', items: projectChips, search };
        case 'projectSurface':
          return {ready:true,busy:false,names:[],hasPager:true,empty:projectIds.length===0,total:projectIds.length};
        case '':
          if (args?.endsWith('oc-select"] input')) return '大于等于';
          if (args?.endsWith('input[placeholder="请输入"]')) return true;
          throw new FixtureError('未建模的网页读取');
        case 'tableSnapshot': {
          if (args.readbackIds!=null) return {...snapshot(false,false),scopeKnown:true,pagerKnown:true,rows:[{id:currentId()}]};
          return snapshot(args.details ?? true, args.allProjectColumns);
        }
        case 'readPage':
          if (!project || args.accountId !== accountId || args.identity !== '项目名称') throw new FixtureError('预检的账户或层级错误');
          funnelChecks.push(currentId());
          return ['项目名称', ...Object.keys(projectFunnel(currentId()))];
        case 'clickDescending': {
          sort = Object.keys(sortLabels).find(key => sortLabels[key] === args.name);
          if (!sort) throw new FixtureError('未建模的排序 ' + args.name);
          actions.push('sort:' + sort);
          return;
        }
        default: throw new FixtureError('未建模的网页读取 ' + fn.name);
      }
    },
  };
  return {
    actions, materialReads, timing, funnelChecks, page,
    read: (funnel = false) => collect({}, page, { accountId, timeZone: 'Asia/Shanghai', funnel, fullData,
      positiveSpendOnly, includePayments, includeMaterialPayments, allowApproximateMaterials }),
  };
}

test('只读可见漏斗列时不打开列选择器，仍按相邻人数推算并保留缺项', async t => {
  const f = fixture(t, { videos: [], projectFunnel: () => ({直播间曝光人数:'100', 直播间进入人数:'25'}) });
  const {evaluate} = f.page;
  let projectReads = 0;
  f.page.evaluate = async (fn,args) => {
    if (fn.name==='readPage') assert.ok(projectReads>=2, '应等项目行挂载后再检查漏斗表头');
    const view = await evaluate(fn,args);
    if (fn.name==='tableSnapshot' && args.kind==='projects' && ++projectReads===1) view.rowKeys='';
    return view;
  };
  // 模拟页拒绝访问列设置，任何打开或修改列设置的尝试都会使本轮失败。
  const report = await f.read('visible');
  assert.deepEqual(f.funnelChecks, ['70001']);
  assert.deepEqual(report.funnelColumns.available, ['直播间曝光人数','进入直播间人数']);
  assert.deepEqual(report.funnelColumns.added, []);
  assert.deepEqual(report.funnelColumns.derivable, ['进房率']);
  assert.ok(report.funnelColumns.missing.includes('商品曝光人数'));
  assert.equal(report.projects[0].funnel.进房率, 0.25);
  assert.equal(report.projects[0].funnel.商品曝光人数, null);
});

function clippedPager(t, {message='not visible in the viewport', changed, disabled, duplicate, navigated, projects, first} = {}) {
  const f = fixture(t, projects ? {projectIds:['70001','70002'], videos:[]} :
    {size:1, startPage:first ? 2 : 1, videos:[material(1,200), material(2,120)]});
  const {click, evaluate} = f.page;
  let selector;
  f.retries = 0;
  f.page.click = async target => {
    if (!target.includes(first ? 'li:text-is("1")' : 'next-icon')) return click(target);
    selector = target;
    throw new Error(message);
  };
  f.page.evaluate = async (fn,args) => {
    const pager = first ? selector?.replace('li:text-is("1")', '> li') : selector;
    if (pager && args?.selector === pager) {
      f.retries++;
      const button = {innerText:first ? ' 1 ' : '', getBoundingClientRect:()=>({width:24}), matches:()=>disabled, click:()=>click(selector)};
      const location = {href:navigated ? projectUrl : f.page.url()};
      const buttons = duplicate ? [button,button] : [button];
      if (first) buttons.push({innerText:'11'});
      const document = {querySelectorAll:target=>target===pager ? buttons : []};
      return runInNewContext('('+fn.toString()+')(args)', {args,location,document});
    }
    const view = await evaluate(fn,args);
    if (selector && changed && view?.id) Object.assign(view,changed);
    return view;
  };
  return f;
}

test('宽素材抽屉遮住下一页时，只重试一次并核实后页明细', async t => {
  const f = clippedPager(t);
  const {projects} = await f.read();
  assert.equal(f.retries, 1);
  assert.deepEqual(f.actions, ['next:2']);
  assert.deepEqual(projects[0].materials.map(row=>row.id), ['1','2']);
});

test('宽素材抽屉停留在末页时，重试被遮住的首页并从头收齐明细', async t => {
  const f = clippedPager(t,{first:true});
  const {projects} = await f.read();
  assert.equal(f.retries, 1);
  assert.deepEqual(f.actions, ['first','next:2']);
  assert.deepEqual(projects[0].materials.map(row=>row.id), ['1','2']);
});

test('错误原因、列表层级或页面身份不符时，不重试分页', async t => {
  for (const options of [{message:'access denied'}, {projects:true}, {changed:{page:2}},
    {changed:{id:'70002'}}, {changed:{account:'10002'}}, {changed:{hasNext:false}}, {first:true,changed:{page:1}}]) {
    await t.test(JSON.stringify(options), async t => {
      const f = clippedPager(t,options);
      await assert.rejects(f.read(), {message:options.message ?? 'not visible in the viewport'});
      assert.equal(f.retries, 0);
      assert.deepEqual(f.actions, []);
    });
  }
});

test('素材翻页重试时页面变更、按钮禁用或不唯一均不得点击', async t => {
  for (const condition of ['disabled','duplicate','navigated']) {
    await t.test(condition, async t => {
      const f = clippedPager(t,{[condition]:true});
      await assert.rejects(f.read(), /无法核对素材下一页/u);
      assert.equal(f.retries, 1);
      assert.deepEqual(f.actions, []);
    });
  }
});

test('每条项目快照带有其实际所在的项目页码', async t => {
  const page = fixture(t, { projectIds: ['70001', '70002'], videos: [] });
  const { projects } = await page.read();
  assert.deepEqual(projects.map(({ id, projectPage }) => [id, projectPage]), [['70001', 1], ['70002', 2]]);
});

test('项目跨页保留各页更新时间，混合或缺失标记不可作为一次统一更新', async t => {
  const labels = ['06-25 08:00更新', '06-25 08:01更新'];
  for (const [second, common] of [[labels[0], labels[0]], [labels[1], null], [null, null]]) {
    await t.test(String(second), async t => {
      const times = [labels[0], second];
      const page = fixture(t, { projectIds:['70001', '70002'], videos:[], projectUpdate:i => times[i - 1] });
      const result = await page.read();
      assert.equal(result.updated, common);
      assert.deepEqual(result.pageUpdates, times.map((updated, index) => ({ page:index + 1, updated })));
      assert.deepEqual(result.listUpdates, [...new Set(times.filter(Boolean))]);
      assert.equal(result.projects.length, 2);
    });
  }
});

test('开启广告漏斗后跨页只预检一次，逐项目读取九个值', async t => {
  const page = fixture(t, { projectIds: ['70001', '70002'], videos: [], projectFunnel: id => ({
    直播间曝光人数: id === '70001' ? '300' : '600', 直播间进入人数: '60', 商品曝光人数: '50', 商品点击人数: '20',
    付款成交人数: '2', 进房率: id === '70001' ? '20%' : '10%', 商品曝光率: '83.33%', 商品点击率: '40%', 点击支付率: '10%',
  }) });
  const report = await page.read(true);
  assert.deepEqual(page.funnelChecks, ['70001']);
  assert.equal(report.funnelColumns.available.length, 9);
  assert.deepEqual(report.funnelColumns.missing, []);
  assert.deepEqual(report.projects.map(ad => [ad.id, ad.funnel['直播间曝光人数'], ad.funnel['进入直播间人数'], ad.funnel['进房率']]),
    [['70001', 300, 60, 0.2], ['70002', 600, 60, 0.1]]);
});

test('首屏明细含固定直播行，剩余总消耗恰好 100 元且付费已收齐时直接收尾', async t => {
  const page = fixture(t, {
    size: 4, initialSort: 'pay', videos: [material(1, 190, 1, false), material(2, 100), material(3, 100, 1, null),
      material(4, 90), material(5, 91), material(6, 9)], live: material(null, 25.25, 1),
  });
  const result = await page.read();
  const [ad] = result.projects;
  assert.equal(ad.switchOn, false);
  assert.deepEqual(ad.materials.map(({ id, spend, pay, clicks, switchOn }) => [id, spend, pay, clicks, switchOn]), [
    ['1', 190, 1, 0, false], ['3', 100, 1, 0, null], [null, 25.25, 1, 0, true],
  ]);
  assert.equal(ad.materialCount, 7);
  assert.equal(result.stats.payPassesSkipped, 1);
  assert.deepEqual(page.actions, []);
  const { firstRowsMs, afterFirstRowsMs, totalMs } = ad.materialTiming;
  assert.equal(firstRowsMs, page.timing.firstRowsAt - page.timing.openedAt);
  assert.equal(afterFirstRowsMs, page.timing.lastFullReadAt - page.timing.firstRowsAt);
  assert.equal(firstRowsMs + afterFirstRowsMs, totalMs);
});

test('两页付费排序明细在首页不能收尾时按原顺序读完，金额和付费均对账', async t => {
  const page = fixture(t, { size: 3, initialSort: 'pay', live: material(null, 4.81, 1),
    videos: [material(1, 8.25, 4), material(2, 110.30, 3), material(3, 100, 2),
      material(4, 210.20), material(5, 30.15, 1)] });
  const result = await page.read();
  const [ad] = result.projects;
  assert.deepEqual(page.actions, ['next:2']);
  assert.equal(result.stats.materialPages, 2);
  assert.equal(result.stats.payPassesSkipped, 1);
  assert.equal(result.stats.datasetRestarts, 0);
  assert.equal(ad.materialCount, 6);
  assert.deepEqual(ad.materials.map(({ id, spend, pay }) => [id, spend, pay]), [
    ['4', 210.20, 0], ['2', 110.30, 3], ['3', 100, 2], ['5', 30.15, 1], ['1', 8.25, 4], [null, 4.81, 1],
  ]);
  assert.equal(ad.materials.reduce((sum, row) => sum + Math.round(row.spend * 100), 0), 46371);
  assert.equal(ad.materials.reduce((sum, row) => sum + row.pay, 0), 11);
});

test('回首页后等待普通视频 ID 跟随页码更新', async t => {
  const page = fixture(t, { size: 2, startPage: 2, homeRowLag: 3,
    videos: [material(1, 160, 2), material(2, 130), material(3, 5), material(4, 3)] });
  const result = await page.read();
  assert.ok(page.materialReads.some(read => read.page === 1 && read.rowsPage === 2));
  assert.ok(page.materialReads.some(read => read.details && read.page === 1 && read.rowsPage === 1));
  assert.deepEqual(result.projects[0].materials.map(row => row.id), ['1', '2']);
  assert.deepEqual(page.actions, ['first']);
  assert.equal(result.stats.datasetRestarts, 0);
});

test('平台确认素材为空时保留耗时，首行相关的两项计时保持缺失', async t => {
  const page = fixture(t, { videos: [] });
  const [ad] = (await page.read()).projects;
  assert.equal(ad.materialCount, 0);
  assert.deepEqual(ad.materials, []);
  assert.equal(ad.materialTiming.firstRowsMs, null);
  assert.equal(ad.materialTiming.afterFirstRowsMs, null);
  assert.ok(Number.isFinite(ad.materialTiming.totalMs) && ad.materialTiming.totalMs > 0);
});

test('普通视频数量为零时仍保留唯一的固定直播行', async t => {
  const page = fixture(t, { videos: [], countIncludesLive: false, live: material(null, 12.34, 1, false) });
  const [ad] = (await page.read()).projects;
  assert.equal(ad.materialCount, 1);
  assert.deepEqual(ad.materials.map(({ name, id, spend, pay, switchOn }) => [name, id, spend, pay, switchOn]),
    [['直播间画面', null, 12.34, 1, false]]);
  assert.equal(ad.materialTiming.firstRowsMs, page.timing.firstRowsAt - page.timing.openedAt);
});

for (const [label, videos, footerDelta] of [
  ['完整单页明细少于汇总一分钱', [material(1, 210, 2), material(2, 40)], { cents: 1 }],
  ['素材汇总条数与分页总数不同', [material(1, 210, 2), material(2, 40)], { count: 1 }],
  ['无明细但汇总金额为正', [], { cents: 1 }],
  ['无明细但汇总付费为正', [], { pay: 1 }],
  ['无明细但汇总条数为正', [], { count: 1 }],
]) {
  test(label + '时不交付矛盾数据', async t => {
    const page = fixture(t, { videos, footerDelta });
    await assert.rejects(page.read(), { code: 'EGO_MATERIAL_DATA_CHANGED' });
    assert.ok(page.materialReads.filter(read => read.details).length >= 2);
  });
}

for (const [label, laterFooter, countIncludesLive] of [
  ['后页只汇总普通视频', 'videos', true],
  ['后页保留全局汇总', 'global', true],
  ['分页条数不含固定行', 'global', false],
]) {
  test(label + '时，从后页进场仍收齐低消耗付费视频', async t => {
    const first = material(1, 140.13, 2, false);
    first.onPay = { clicks: 9, switchOn: null };
    const live = material(null, 6.06, 1);
    live.onPay = { switchOn: false };
    const page = fixture(t, {
      startPage: 3, initialSort: 'pay', laterFooter, countIncludesLive, live,
      videos: [first, material(2, 100), material(3, 85), material(4, 35.27, 3),
        material(5, 20, 2), material(6, 7, 1), material(7, 0, 1, null)],
    });
    const result = await page.read();
    const [ad] = result.projects;
    assert.deepEqual(ad.materials.map(row => row.id), ['1', '4', '5', '6', null, '7']);
    assert.deepEqual(ad.materials.map(row => row.pay), [2, 3, 2, 1, 1, 1]);
    assert.equal(ad.materials[0].clicks, 9);
    assert.equal(ad.materials[0].switchOn, false);
    assert.equal(ad.materials[4].switchOn, false);
    assert.equal(ad.materials[5].switchOn, null);
    assert.equal(ad.materialCount, countIncludesLive ? 8 : 7);
    assert.equal(result.stats.datasetRestarts, 0);
    assert.equal(result.stats.payPassesSkipped, 0);
    assert.equal(page.actions[0], 'first');
    assert.ok(page.actions.includes('sort:pay'));
    assert.ok(page.materialReads.some(read => read.sort === 'pay' && read.page === 2));
  });
}

test('真实的跨页汇总变化触发重读，结果采用变化后的一整轮', async t => {
  const videos = [material(1, 250, 1), material(2, 150), material(3, 130), material(4, 100), material(5, 1)];
  let updated = false;
  const page = fixture(t, {
    size: 2, videos, countIncludesLive: false, live: material(null, 8, 1),
    onNextPage(number) {
      if (number !== 2 || updated) return;
      updated = true;
      videos[2].spend = 147;
      videos[4].pay = 1;
    },
  });
  const result = await page.read();
  assert.equal(result.stats.datasetRestarts, 1);
  assert.equal(page.actions.filter(action => action === 'reload:materials').length, 1);
  assert.equal(result.projects[0].materialCount, 6);
  assert.deepEqual(result.projects[0].materials.map(({ id, spend, pay }) => [id, spend, pay]), [
    ['1', 250, 1], ['2', 150, 0], ['3', 147, 0], [null, 8, 1], ['5', 1, 1],
  ]);
});

for (const recovers of [true, false]) {
  test(recovers ? '智擎订单 API 模式重新载入同项目后，用精确对账核实全量素材' : '智擎订单 API 模式重载后仍差一分钱时报告两个页面及固定行的金额', async t => {
    let fresh = false;
    const page = fixture(t, {fullData:true, positiveSpendOnly:true, includePayments:false, projectSpend:()=>307.81,
      size:2, laterFooter:'videos', countIncludesLive:false, live:material(null,4.81),
      videos:[material(1,200), material(2,100), material(3,3)],
      // 返回第一页仍会读到旧汇总，只有重新载入抽屉才换到新批次。
      footerDelta:number => number === 1 && !fresh ? {cents:-1} : {},
      onMaterialReload() { fresh = recovers; },
    });
    if (recovers) {
      const {projects, stats} = await page.read();
      assert.equal(stats.datasetRestarts, 1);
      assert.equal(projects[0].materialCount, 4);
      assert.deepEqual(projects[0].materials.map(({id, spend})=>[id,spend]), [['1',200],['2',100],[null,4.81],['3',3]]);
      assert.doesNotMatch(JSON.stringify(projects[0]), /"pay":/u);
    } else {
      await assert.rejects(page.read(), {code:'EGO_MATERIAL_DATA_CHANGED',
        message:/项目 70001.*第 2 页汇总 30300 分，首页 30780 分.*固定直播间画面本页 未显示，首页 481 分/u});
    }
    assert.deepEqual(page.actions, recovers ? ['next:2','reload:materials','next:2'] :
      ['next:2','reload:materials','next:2','reload:materials']);
  });
}

for (const result of ['matched','amount','membership']) {
  test(`素材首页落后于后页时重新独立对账 (${result})`, async t => {
    const videos = [material(1,200,1), material(2,100,0), material(3,3,2)];
    let reloads = 0;
    const f = fixture(t, {fullData:true, positiveSpendOnly:true, includePayments:false, includeMaterialPayments:true,
      projectSpend:()=>307.81, size:2, laterFooter:'videos', live:material(null,4.81,1), videos,
      footerDelta:page=>page === 1 && reloads < 2 ? {cents:-17,pay:-1} : {cents:result === 'amount' ? 1 : 0},
      onMaterialReload() {
        reloads++;
        if (reloads === 2 && result === 'membership') videos[2].spend = 500;
      },
    });
    const evaluate = f.page.evaluate;
    f.page.evaluate = async (fn,args) => {
      const state = await evaluate(fn,args);
      if (fn.name === 'tableSnapshot' && args.kind === 'materials' && args.details && state.page === 1 && reloads < 2) {
        state.records[1].cells[1][0] = '199.83';
        state.records[1].cells.at(-1)[0] = '0';
      }
      return state;
    };
    if (result === 'matched') {
      const report = await f.read();
      assert.equal(report.stats.datasetRestarts, 1);
      assert.equal(report.projects[0].materialCount, 4);
      assert.deepEqual(report.projects[0].materials.map(({id,spend,pay})=>[id,spend,pay]),
        [['1',200,1],['2',100,0],[null,4.81,1],['3',3,2]]);
    } else {
      const message = result === 'amount' ? /明细 30781 分，首页 30782 分/u : /首页素材范围、排序或明细身份已变化/u;
      await assert.rejects(f.read(), {code:'EGO_MATERIAL_DATA_CHANGED', message});
    }
    assert.deepEqual(f.actions, ['next:2','reload:materials','next:2','reload:materials']);
  });
}

test('整表金额等于新首页也须核实每个曾经冲突的后页汇总', async t => {
  let reloads = 0;
  const f = fixture(t, {fullData:true, positiveSpendOnly:true, includePayments:false,
    projectSpend:()=>311.81, size:2, laterFooter:'videos', live:material(null,4.81),
    videos:[material(1,200), material(2,100), material(3,3), material(4,2), material(5,2)],
    footerDelta:page=>({cents:page===3 ? 1 : page===1 && reloads<2 ? -17 : 0}),
    onMaterialReload() { reloads++; },
  });
  await assert.rejects(f.read(), {code:'EGO_MATERIAL_DATA_CHANGED', message:/第 3 页汇总 30701 分，首页 31181 分/u});
  assert.deepEqual(f.actions, ['next:2','reload:materials','next:2','next:3','reload:materials']);
});

const referenceOptions = {fullData:true, positiveSpendOnly:true, includePayments:false,
  includeMaterialPayments:true, allowApproximateMaterials:true, projectSpend:()=>300};

test('跨页汇总仍漂移时只发布最后一遍完整的素材行作为参考', async t => {
  const videos = [material(1,200,1), material(2,100,0), material(3,3,2)];
  let reloads = 0;
  const f = fixture(t, {...referenceOptions, size:2, live:material(null,4.81,1), laterFooter:'videos', videos,
    footerDelta:page=>({cents:page===2 ? 1 : 0}),
    onMaterialReload() { if (++reloads === 2) videos[0].spend = 201; },
  });
  const [project] = (await f.read()).projects;
  assert.equal(project.materialCount, 4);
  assert.deepEqual(project.materials.map(({id,spend,pay})=>[id,spend,pay]), [['1',200,1],['2',100,0],[null,4.81,1],['3',3,2]]);
  assert.equal(project.materialAccuracy, 'approximate');
  assert.match(project.materialIssue, /第 2 页汇总 30301 分、付费 3 次，首页 30881 分、付费 4 次/u);
  assert.deepEqual(f.actions, ['next:2','reload:materials','next:2','reload:materials']);
});

test('单页完整且最后核实只剩消耗和付费差异时标记参考，已对账时不带标记', async t => {
  for (const drift of [true,false]) {
    await t.test(String(drift), async t => {
      const f = fixture(t, {...referenceOptions, videos:[material(1,123.4,2)], live:material(null,0,1),
        footerDelta:drift ? {cents:1,pay:1} : {},
      });
      const [project] = (await f.read()).projects;
      assert.equal(project.materialCount, 2);
      assert.deepEqual(project.materials.map(({id,spend,pay})=>[id,spend,pay]), [['1',123.4,2],[null,0,1]]);
      if (drift) {
        assert.equal(project.materialAccuracy, 'approximate');
        assert.match(project.materialIssue, /明细 12340 分，首页 12341 分.*明细 3 次，首页 4 次/u);
        assert.deepEqual(f.actions, ['reload:materials','reload:materials']);
      } else {
        assert.ok(!Object.hasOwn(project, 'materialAccuracy'));
        assert.ok(!Object.hasOwn(project, 'materialIssue'));
        assert.deepEqual(f.actions, []);
      }
    });
  }
});

test('参考模式须明确启用且读取同一口径全部素材和付费', async t => {
  for (const disabled of ['allowApproximateMaterials','fullData','positiveSpendOnly','includeMaterialPayments']) {
    await t.test(disabled, async t => {
      const f = fixture(t, {...referenceOptions, [disabled]:false, videos:[material(1,123.4,2)], footerDelta:{cents:1}});
      await assert.rejects(f.read(), {code:'EGO_MATERIAL_DATA_CHANGED'});
    });
  }
});

test('参考模式仍拒绝权限未核、统计范围变化、固定直播行变化或分页缺失重复', async t => {
  for (const broken of ['account','day','project','login','live','duplicate','missing']) {
    await t.test(broken, async t => {
      let reloads = 0, handedOff = false;
      const f = fixture(t, {...referenceOptions, size:2, live:material(null,4.81,1), laterFooter:'videos', countIncludesLive:false,
        videos:[material(1,200,1),material(2,100,0),material(3,3,2)],
        footerDelta:page=>({cents:page===2 ? 1 : 0}), onMaterialReload() { reloads++; },
      });
      const evaluate = f.page.evaluate;
      f.page.evaluate = async (fn,args) => {
        const state = await evaluate(fn,args);
        if (broken === 'login' && reloads === 2 && fn.name === 'recognizeLogin') return {...state, needsLogin:true};
        if (fn.name !== 'tableSnapshot' || args.kind !== 'materials') return state;
        if (reloads === 2) {
          if (broken === 'account') state.account = '10002';
          if (broken === 'day') state.end = '2030-04-11';
          if (broken === 'project') state.id = '70002';
          if (broken === 'live' && args.details) state.records.shift();
        }
        if (reloads === 1 && state.page === 2 && args.details) {
          if (broken === 'duplicate') state.records[0].cells[0] = ['视频1','素材ID: 1'];
          if (broken === 'missing') state.records.length = 0;
        }
        return state;
      };
      const result = collect({async handOff() { handedOff = true; }}, f.page, {...referenceOptions, accountId,timeZone:'Asia/Shanghai'});
      if (broken === 'login') {
        await assert.rejects(result, {code:'EGO_LOGIN_REQUIRED'});
        assert.equal(handedOff, true);
      } else {
        await assert.rejects(result, /完整素材页|重新载入的首页素材范围|分页重复/u);
        assert.equal(handedOff, false);
      }
    });
  }
});

test('后页只扣了固定行消耗却保留固定行付费时，有限重读后仍拒绝不一致的汇总', async t => {
  const page = fixture(t, {
    size: 2, laterFooter: 'mixed', live: material(null, 20, 2),
    videos: [material(1, 200, 1), material(2, 150), material(3, 140), material(4, 80)],
  });
  await assert.rejects(page.read(), { code: 'EGO_MATERIAL_DATA_CHANGED', message: /项目 70001.*素材消耗或付费/u });
  assert.deepEqual(page.actions, ['next:2','reload:materials','next:2']);
});

test('跨页重复素材 ID 无法作为成功的完整报表返回', async t => {
  const page = fixture(t, { size: 2, videos: [material(1, 200), material(2, 150), material(2, 120), material(4, 60)] });
  await assert.rejects(page.read(), { code: 'EGO_MATERIAL_DATA_CHANGED' });
  assert.ok(page.materialReads.some(read => read.page === 2 && read.details));
});

test('发现跨页矛盾后，无法核实同一项目时不重载抽屉', async t => {
  const f = fixture(t, {size:2, videos:[material(1,200), material(2,150), material(2,120), material(4,60)]});
  let scopeChanged = false;
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (fn, args) => {
    const snapshot = await evaluate(fn, args);
    if (scopeChanged && fn.name === 'tableSnapshot' && args.kind === 'materials') return {...snapshot, id:'70002'};
    return snapshot;
  };
  await assert.rejects(collect({}, f.page, {accountId, timeZone:'Asia/Shanghai',
    onProgress:() => { scopeChanged = f.actions.includes('next:2'); },
  }), {code:'EGO_MATERIAL_DATA_CHANGED', message:/项目 70001.*重读前无法核实/u});
  assert.deepEqual(f.actions, ['next:2']);
});

for (const [label, initialSort] of [['本轮切换到消耗排序', 'pay'], ['进场时已显示消耗排序', 'spend']]) {
  test(label + '但第一页仍是局部降序时收齐后页高消耗素材', async t => {
    const videos = [material(1, 220, 2), material(2, 70, 1), material(3, 180), material(4, 40)];
    if (initialSort === 'pay') videos.push(material(5, 20));
    const page = fixture(t, { size: 2, initialSort, appliedSort: () => 'pay', videos });
    const result = await page.read();
    assert.equal(page.actions.includes('sort:spend'), initialSort === 'pay');
    assert.ok(page.materialReads.some(read => read.page === 2 && read.details));
    assert.equal(result.stats.datasetRestarts, 1);
    assert.deepEqual(result.projects[0].materials.map(row => row.id), ['1', '3', '2']);
  });
}

test('1.01 智擎全量采集包含跨页零消耗项目和全部无付费素材', async t => {
  const f=fixture(t,{fullData:true,projectIds:['101','102'],size:1,
    videos:[material(1,1),material(2,0),material(3,0)]});
  const result=await f.read();
  assert.equal(result.fullData,true);
  assert.equal(result.spendFilterMinFen,undefined);
  assert.deepEqual(result.projects.map(p=>p.id),['101','102']);
  for (const project of result.projects) {
    assert.equal(project.spend,0);
    assert.equal(project.materialCount,3);
    assert.deepEqual(project.materials.map(m=>m.id),['1','2','3']);
  }
});

test('复用当天已生效的项目消耗 ≥ 0.1 元，保留边界项目、漏斗和跨页零消耗素材', async t => {
  const f = fixture(t, {fullData:true, positiveSpendOnly:true, projectIds:['101','102'], size:1,
    projectSpend:id => id === '101' ? 0.1 : 2, projectFunnel:() => ({直播间曝光人数:'100'}),
    videos:[material(1,1),material(2,0)]});
  const result = await f.read('visible');
  assert.equal(result.fullData,true);
  assert.equal(result.spendFilterMinFen,10);
  assert.deepEqual(result.projects.map(p => [p.id,p.spend,p.funnel.直播间曝光人数,p.materials.map(m => m.id)]),
    [['101',0.1,100,['1','2']],['102',2,100,['1','2']]]);
  assert.ok(!f.actions.includes('date') && !f.actions.includes('filter'));
});

test('跨日和搜索、消耗筛选漂移时复用原控件纠正，核实筛选范围内为空', async t => {
  const f = fixture(t, {fullData:true, positiveSpendOnly:true, initialDay:'2030-04-11', search:'旧项目',
    projectFilter:['项目消耗:大于等于5元'], projectIds:[], videos:[]});
  const result = await f.read(true);
  assert.equal(result.day,day);
  assert.equal(result.spendFilterMinFen,10);
  assert.deepEqual(result.projects,[]);
  assert.deepEqual(f.actions,['date','search','filter','amount:0.1']);
  assert.deepEqual(f.funnelChecks,[]);
});

test('只有显式校验当天的调用可接受日期控件生成的唯一同日范围', () => {
  const today = '%2522' + day + '%2522';
  const dates = '&st=' + today + '&et=' + today;
  const list = projectUrl + '&filter=%257B%257D&uuid=01234567-89ab-cdef-0123-456789abcdef';
  assert.equal(matchesProjectList(list + dates, accountId, false, day), true);
  assert.equal(matchesProjectList(list + dates, accountId, false), false);
  for (const query of [dates + '&st=' + today, dates + '&et=' + today, '&st=' + today, '&et=' + today,
    '&st=' + today + '&et=%25222030-04-11%2522', '&st=' + day + '&et=' + day, dates + '&search=1']) {
    assert.equal(matchesProjectList(list + query, accountId, false, day), false, query);
  }
});

test('筛选回显已更新、行消耗仍不到一角时拒收', async t => {
  const f = fixture(t, {fullData:true, positiveSpendOnly:true, projectSpend:() => 0.09, videos:[]});
  await assert.rejects(f.read(), /项目列表和筛选回显/u);
  assert.equal(f.materialReads.length,0);
});

test('过滤后空态与同表分页总数冲突时拒绝标为零', async t => {
  const f = fixture(t, {fullData:true, positiveSpendOnly:true, projectIds:[], videos:[]});
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (fn,args) => {
    const view = await evaluate(fn,args);
    return fn.name === 'projectSurface' ? {...view,total:1} : view;
  };
  await assert.rejects(f.read(), /项目列表和筛选回显/u);
});

function filteredEmptyList(t, edit) {
  const url = new URL(projectUrl);
  url.searchParams.set('filter', JSON.stringify({stat_cost:{type:'4',value:['0.1']}}));
  const heads = ['项目名称', '投放设置', '项目状态', ...columns].map(name => `<th class="ovui-th">${name}</th>`).join('');
  const dom = new JSDOM(`<!doctype html><title>巨量引擎</title>
    <div class="navigator-ocean-navigator-user-account-info-description-default">ID：${accountId}</div>
    <div class="oc-promotion-tool-bar">04-12 16:00更新<input placeholder="请选择开始日期" value="${day}">
      <input placeholder="请选择结束日期" value="${day}"></div>
    <div class="common-table-root"><input placeholder="输入项目ID或名称后回车搜索">
      <div class="oc-row-cascader"><input readonly value="不限"></div>
      <span class="oc-filter-echo-item">项目消耗：大于等于 0.1 元</span>
      <div class="oc-table-wrapper" data-e2e="oc_emptyKey_ad/web/std/manage">
        <div class="ovui-table__container ovui-table__container--sticky">
          <div class="ovui-table__head-wrapper"><table><thead><tr>${heads}</tr></thead></table></div>
          <div class="ovui-table__body-wrapper"><table class="ovui-table"><tbody></tbody></table></div>
          <div class="ovui-table__sticky-bar"></div>
          <div class="ovui-table__empty-wrapper"><div class="h-363 flex">
            <div class="table-no-data-text">暂无项目</div>
          </div></div>
          <div class="ovui-table__column-resize-line"></div>
        </div>
      </div>
    </div>`, {url: url.href, runScripts:'outside-only'});
  t.after(() => dom.window.close());
  const {document, HTMLElement} = dom.window;
  Object.defineProperty(HTMLElement.prototype, 'innerText', {
    get() { return this.textContent.split('\n').map(line => line.trim()).join('\n'); },
  });
  HTMLElement.prototype.getBoundingClientRect = function () {
    return this.closest('[hidden]') ? {width:0, height:0} : {width:120, height:20};
  };
  let now = Date.parse(day + 'T08:00:00Z');
  t.mock.method(Date, 'now', () => now);
  edit?.(document);
  const page = {url: async () => url.href, reload: async () => {}, async evaluate(fn, args) {
    now += 1000;
    const result = structuredClone(dom.window.eval('(' + fn.toString() + ')')(args));
    if (!edit && fn.name === 'tableSnapshot') assert.equal(result.empty, true);
    return result;
  }};
  return collect({}, page, {accountId, timeZone:'Asia/Shanghai', fullData:true, positiveSpendOnly:true, includePayments:false});
}

test('筛选列表的无分页空态作为同户同日的零项目回执', withDom, async t => {
  const result = await filteredEmptyList(t);
  assert.equal(result.accountId, accountId);
  assert.equal(result.day, day);
  assert.equal(result.fullData, true);
  assert.equal(result.spendFilterMinFen, 10);
  assert.deepEqual(result.projects, []);
  assert.deepEqual(result.pageUpdates, [{page:1,updated:'04-12 16:00更新'}]);
  assert.equal(result.stats.materialPages, 0);
});

test('空态需要同表可见证据，且无法覆盖数据、加载或权限冲突', withDom, async t => {
  const cases = [
    ['空态不属于该表', doc => doc.querySelector('.common-table-root').append(doc.querySelector('.ovui-table__empty-wrapper'))],
    ['空态不唯一', doc => doc.querySelector('.ovui-table__container').append(doc.querySelector('.ovui-table__empty-wrapper').cloneNode(true))],
    ['空态不可见', doc => { doc.querySelector('.ovui-table__empty-wrapper').hidden = true; }],
    ['该表缺项目表头', doc => { doc.querySelector('.ovui-th').textContent = '素材名称和ID'; }],
    ['该表仍有待填充行', doc => { doc.querySelector('tbody').innerHTML = '<tr><td></td></tr>'; }],
    ['同表非零分页总数', doc => doc.querySelector('.common-table-root').insertAdjacentHTML('beforeend',
      '<div class="ovui-pagination"><span class="ovui-page-total">共 1 条记录</span></div>')],
    ['同表加载遮罩', doc => doc.querySelector('.ovui-table__container').insertAdjacentHTML('beforeend',
      '<div class="ovui-table__loading"></div>')],
    ['页面权限异常', doc => doc.body.insertAdjacentHTML('beforeend', '<p role="alert">您没有查看此账户的权限</p>')],
  ];
  for (const [label, edit] of cases) await t.test(label, async sub => {
    await assert.rejects(filteredEmptyList(sub, edit), /项目列表和筛选回显|项目页面提示登录、权限或加载异常/u);
  });
});

test('订单 API 模式即使平台汇总付费与明细矛盾，也逐页读取全部素材且不操作付费排序', async t => {
  const f = fixture(t, {fullData:true, positiveSpendOnly:true, includePayments:false, projectSpend:()=>100,
    videos:[material(1,0,4), material(2,1,1)], size:1, footerDelta:{pay:200}});
  const result = await f.read();
  const [project] = result.projects;
  assert.deepEqual(project.materials.map(row=>row.id).sort(), ['1','2']);
  assert.doesNotMatch(JSON.stringify(project), /"pay":/u);
  assert.ok(!f.actions.includes('sort:pay'));
});

test('可独立读取素材的付费次数，广告行保持原口径并保留素材的零值', async t => {
  const f = fixture(t, {fullData:true, positiveSpendOnly:true, includePayments:false, includeMaterialPayments:true,
    projectSpend:()=>20, size:1, laterFooter:'videos', live:material(null,2,1),
    videos:[material(1,11,0), material(2,7,3), material(3,0,0)]});
  const scopes = new Map();
  const evaluate = f.page.evaluate;
  f.page.evaluate = async (fn, args) => {
    if (fn.name === 'tableSnapshot') {
      if (!scopes.has(args.kind)) scopes.set(args.kind, new Set());
      scopes.get(args.kind).add(args.includePayments);
    }
    return evaluate(fn, args);
  };
  const [project] = (await f.read()).projects;
  assert.ok(!Object.hasOwn(project, 'pay'));
  assert.deepEqual(project.materials.map(({id,pay})=>[id,pay]), [['1',0],['2',3],[null,1],['3',0]]);
  assert.deepEqual(scopes, new Map([['projects',new Set([false])],['materials',new Set([true])]]));
  assert.deepEqual(f.actions, ['next:2','next:3']);
});

test('只读取素材付费时仍对账各页汇总，真实付费矛盾触发一次重读后失败', async t => {
  const f = fixture(t, {fullData:true, positiveSpendOnly:true, includePayments:false, includeMaterialPayments:true,
    projectSpend:()=>20, size:1, laterFooter:'mixed', live:material(null,2,1),
    videos:[material(1,11,0), material(2,7,3)]});
  await assert.rejects(f.read(), {code:'EGO_MATERIAL_DATA_CHANGED',
    message:/第 2 页汇总 1800 分、付费 4 次，首页 2000 分、付费 4 次.*首页 200 分、付费 1 次/u});
  assert.deepEqual(f.actions, ['next:2','reload:materials','next:2','reload:materials']);
});

for (const missing of ['column','value']) {
  test(`素材付费的 ${missing === 'column' ? '表头' : '明细值'} 缺失时显式失败`, async t => {
    const f = fixture(t, {fullData:true, positiveSpendOnly:true, includePayments:false, includeMaterialPayments:true,
      projectSpend:()=>10, videos:[material(1,10,0)]});
    const evaluate = f.page.evaluate;
    f.page.evaluate = async (fn, args) => {
      const snapshot = await evaluate(fn, args);
      if (fn.name === 'tableSnapshot' && args.kind === 'materials' && args.details) {
        if (missing === 'column') snapshot.heads.pop();
        else snapshot.records[0].cells.at(-1)[0] = '—';
      }
      return snapshot;
    };
    await assert.rejects(f.read(), /付费次数.*(?:缺失或重复|有效数值)/u);
  });
}
