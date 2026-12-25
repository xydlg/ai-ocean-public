import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {beijingDay, beijingMidnight} from '../src/simple/today-live-rooms-time.mjs';
import {createCenter} from '../src/orgbravo/center.mjs';
import {oceanPaths as paths} from '../src/orgbravo/ocean-data.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';

const openedAt = Date.parse('2026-12-15T09:00:00+08:00');
const ids = demoAccounts.map(row => row.accountId);
const selected = ids.slice(0, 2);
const {host} = demoAccounts[0];
const core = ['STD_BASIC_DATA', 'BASIC_DATA', 'audience_adjustment_id'];
const inventory = [paths.marketing, paths.parents];
const materialReports = ['STD_MATERIAL_DATA', 'MATERIAL_DATA'];
const tasks = [paths.tools, paths.audience];
const stamp = second => openedAt + second * 1000;
const every = (first, end, step) => Array.from({length: 1 + Math.floor((end - first) / step)}, (_, i) => first + step * i);
const spends = ({standard, marketing, tasks, materials}) => [...standard, ...marketing, ...tasks, ...materials].map(row => row.spendFen);

async function setup(t, origin, options) {
  const db = new DatabaseSync(':memory:');
  let second = 50;
  const now = () => origin + second * 1000;
  const calls = [];
  const demo = await startDemoSources({now, openedAt: origin, ...options, observe(path, params) {
    const name = params.dimensions?.includes('audience_adjustment_id') ? 'audience_adjustment_id' : params.data_topic ?? path;
    const accounts = path === paths.costs ? params.account_ids.slice(1, -1).split(',') : [params.advertiser_id];
    calls.push({name, accounts, params, second});
  }});
  const selection = createSelection({db, now, changed: () => center.selectionChanged()});
  const center = createCenter({db, selection, now, ocean: demo.ocean, orders: demo.orders, orderNames: demoAnchorLabels,
    roundBudgetMs: 5000});
  t.after(async () => {
    await center.close();
    await demo.close();
    db.close();
  });
  const snapshot = () => center.snapshot('admin', ids);
  await center.tick();
  center.requestAwemeRefresh(selected);
  await center.tick();
  selection.dispatch({deviceId: 'admin', center, summary: snapshot(), authorize: () => center.health().directoryReady,
    request: {action: 'save', version: selection.version(), awemeId: host.awemeId, enabled: true, accountIds: selected}});

  async function through(end) {
    let state;
    for (; second <= end; second++) {
      await center.tick();
      const {accounts, rooms} = snapshot();
      assert.deepEqual(accounts.map(row => row.collectionStatus), ['live', 'live', 'excluded']);
      assert.deepEqual(rooms.map(row => [row.roomId, row.status, row.accountIds]), [[host.roomId, 'LIVING', selected]]);
      assert.equal(accounts[2].costAt, null);
      assert.equal(accounts[2].detail, null);
      const active = accounts.slice(0, 2);
      for (const row of active) {
        assert.equal(row.stale, false);
        assert.deepEqual(row.detailIssues, []);
        assert.equal(row.detail.settingsAt, row.detailAt);
        assert.equal(row.detail.materialsAt, row.materialsAt);
        assert.deepEqual([...row.detail.standard, ...row.detail.marketing].map(ad => ad.awemeId), [host.awemeId, host.awemeId]);
        assert.equal(row.detail.tasks.length, 1);
        assert.deepEqual(row.detail.materials.map(item => item.edition).sort(), ['marketing', 'standard']);
      }
      state = {active, room: rooms[0]};
    }
    return state;
  }

  function checkCalls(end, {coreTimes, standardTimes, inventoryTimes, materialTimes, taskTimes, roomTimes}) {
    for (const id of selected) {
      const times = name => calls.filter(row => row.name === name && row.accounts.includes(id)).map(row => row.second);
      for (const name of core) assert.deepEqual(times(name), coreTimes, id + ' ' + name);
      assert.deepEqual(times(paths.standard), standardTimes, id + ' ' + paths.standard);
      for (const name of inventory) assert.deepEqual(times(name), inventoryTimes, id + ' ' + name);
      for (const name of materialReports) assert.deepEqual(times(name), materialTimes, id + ' ' + name);
      for (const name of tasks) assert.deepEqual(times(name), taskTimes, id + ' ' + name);
      assert.deepEqual(times(paths.rooms), roomTimes);
      assert.deepEqual(times(paths.costs), every(50, end, 30));
      assert.deepEqual(times(paths.awemes), [50]);
    }
    assert.ok(calls.every(row => !row.accounts.includes(ids[2])));
    for (const {params} of calls.filter(row => row.name === paths.standard)) {
      assert.ok(selected.includes(params.advertiser_id));
      assert.deepEqual(params, {advertiser_id: params.advertiser_id, page: 1, page_size: 100});
    }
    for (const {params} of calls.filter(row => row.name === paths.rooms)) {
      assert.deepEqual(params.filtering.aweme_ids, [host.awemeId]);
    }
    const orders = calls.filter(row => row.name === 'demo-orders');
    assert.deepEqual(orders.map(row => row.second), every(50, end, 30));
    for (const {params} of orders) assert.deepEqual(params, [{name: host.name, from: origin, to: null}]);
  }
  return {through, checkCalls, watch: () => center.watch('admin', ids, [selected[0]])};
}

for (const watched of [true, false]) test(watched ?
  '同房关注一户后两户均按 20 秒探测，零转正立即补采，过期智擎清单随 60 秒核心报表重读' :
  '同房两户零转正立即补采，随后按 32 秒探测、96 秒核对设置及核心报表，素材和实单独立更新', async t => {
  const {through, checkCalls, watch} = await setup(t, openedAt, {standalone: true});
  if (watched) watch();
  const initial = await through(50);
  assert.deepEqual(initial.active.map(row => row.costFen), [17_248, 0]);
  assert.deepEqual(initial.room.spendByAccount.map(row => row.fen), [0, 0]);
  for (const row of initial.active) assert.deepEqual(spends(row.detail), [0, 0, 0, 0, 0]);
  assert.equal(initial.room.orderCount, 0);
  const current = await through(70);
  assert.deepEqual(current.room.spendByAccount.map(row => row.fen), [1104, 592]);
  for (const row of current.active) {
    assert.deepEqual([row.metricsAt, row.detailAt, row.materialsAt], Array(3).fill(stamp(70)), row.accountId);
    assert.ok(spends(row.detail).every(fen => fen > 0));
  }
  const final = await through(550);
  for (const [index, row] of final.active.entries()) {
    const expected = watched ? [550, 430, 550] : [550, 550, 358];
    assert.deepEqual([row.metricsAt, row.detailAt, row.materialsAt], expected.map(stamp));
    const previous = spends(current.active[index].detail);
    assert.ok(spends(row.detail).every((fen, i) => fen > previous[i]));
  }
  assert.equal(final.room.orderCount, 10);
  assert.equal(final.room.ordersAt, stamp(530));
  const coreTimes = [50, ...every(70, 550, watched ? 60 : 96)];
  checkCalls(550, {coreTimes, standardTimes: coreTimes, inventoryTimes: watched ? [50, 70, 310, 550] : coreTimes,
    materialTimes: watched ? [50, 70, 310, 550] : [50, 70, 358], taskTimes: watched ? [50, 70, 250, 430] : coreTimes,
    roomTimes: [50, ...every(70, 550, watched ? 20 : 32)]});
});

test('同房关注一户且智擎清单仍有效，零转正后满 60 秒两户各只读三份核心报表', async t => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const midnight = beijingMidnight(beijingDay(now));
  // 保持同一统计日，避开每十分钟结束前的清单提前刷新窗口。
  const end = now - midnight < 130_000 ? midnight - 1000 : Math.min(now, now - now % 600_000 + 480_000);
  const {through, checkCalls, watch} = await setup(t, end - 130_000, {standalone: true});
  watch();
  const current = await through(70);
  const next = await through(130);
  for (const [index, row] of next.active.entries()) {
    const prior = current.active[index].detail;
    assert.deepEqual([row.metricsAt, row.detailAt, row.materialsAt], [end, end - 60_000, end - 60_000]);
    assert.deepEqual(row.detail.materials, prior.materials);
    for (const key of ['standard', 'marketing', 'tasks']) assert.ok(row.detail[key][0].spendFen > prior[key][0].spendFen);
  }
  const times = [50, 70];
  checkCalls(130, {coreTimes: [...times, 130], standardTimes: times, inventoryTimes: times, materialTimes: times,
    taskTimes: times, roomTimes: every(50, 130, 20)});
});

test('同房两户持续零消耗时仍轮查全部投放明细、日报和订单，未选户不参与采集', async t => {
  const {through, checkCalls} = await setup(t, openedAt, {spendFen: () => 0});
  const final = await through(550);
  assert.deepEqual(final.active.map(row => row.costFen), [0, 0]);
  assert.deepEqual(final.active.map(row => row.metricsAt), [stamp(530), stamp(530)]);
  for (const row of final.active) assert.deepEqual(spends(row.detail), [0, 0, 0, 0, 0]);
  assert.equal(final.room.orderCount, 12);
  const times = [50, 290, 530];
  checkCalls(550, {coreTimes: times, standardTimes: times, inventoryTimes: times, materialTimes: times,
    taskTimes: times, roomTimes: every(50, 550, 20)});
});

test('明细读取缺少授权缓存时只复核本户，授权变化后不沿用旧的单号归属', async t => {
  const calls = [];
  const demo = await startDemoSources({now: () => stamp(60), openedAt, standalone: true,
    observe(path, params) { calls.push([path, params.advertiser_id]); }});
  t.after(demo.close);
  await demo.ocean.directory();
  calls.length = 0;
  const policy = {at: stamp(60), scope: '单号', force: false, awemeIds: [host.awemeId]};
  const detail = id => demo.ocean.detail(id, '2026-12-15', undefined, undefined, [host.awemeId], policy);
  assert.equal((await detail(ids[1])).tasks.length, 1);
  assert.equal((await detail(ids[1])).tasks.length, 1);
  assert.deepEqual(calls.filter(([path]) => path === paths.awemes), [[paths.awemes, ids[1]]]);
  calls.length = 0;
  await assert.rejects(detail(ids[0]), /抖音号授权已变化/u);
  assert.deepEqual(calls, [[paths.awemes, ids[0]]]);
});

async function setupQueue(t) {
  const data = await import('../scripts/orgbravo-demo-data.mjs?live-detail-queue');
  const source = data.demoAccounts;
  const original = source.length;
  t.after(() => { source.length = original; });
  for (let i = 4; i <= 8; i++) {
    source.push({...source[1], accountId: '99910200000000000' + i, sampleFen: i === 8 ? 0 : 5000});
  }
  const accountIds = source.filter(row => row.host === source[0].host).map(row => row.accountId);
  const quiet = accountIds.at(-1);
  let at = stamp(600);
  const now = () => at;
  const db = new DatabaseSync(':memory:');
  const reports = new Set();
  const reportTimes = new Map(accountIds.map(id => [id, new Map()]));
  const demo = await data.startDemoSources({now, openedAt, standalone: true, observe(path, params) {
    if (path !== paths.report) return;
    const {advertiser_id: id, data_topic, dimensions} = params;
    reports.add(id);
    const name = dimensions.includes('audience_adjustment_id') ? 'audience_adjustment_id' : data_topic;
    const times = reportTimes.get(id);
    if (!times.has(name)) times.set(name, []);
    times.get(name).push(at);
  }});
  const selection = createSelection({db, now, changed: () => center.selectionChanged()});
  const center = createCenter({db, selection, now, ocean: demo.ocean, roundBudgetMs: 1000});
  t.after(async () => {
    await center.close();
    await demo.close();
    db.close();
  });
  const state = () => center.snapshot('admin', accountIds);
  await center.tick();
  center.requestAwemeRefresh(accountIds);
  for (let i = 0; i < accountIds.length && center.awemeRefreshStatus().pending; i++) await center.tick();
  assert.equal(center.awemeRefreshStatus().succeeded, accountIds.length);
  selection.dispatch({deviceId: 'admin', center, summary: state(), authorize: () => center.health().directoryReady,
    request: {action: 'save', version: selection.version(), awemeId: host.awemeId, enabled: true, accountIds}});
  async function tick(elapsed) {
    at = stamp(600 + elapsed);
    await center.tick();
  }
  return {state, now, tick, quiet, reports, reportTimes, watch: () => center.watch('admin', accountIds, [accountIds[0]])};
}

test('同场有关注户，活跃户跨多轮占满明细名额后，到期的零消耗户仍可在第一批补读', async t => {
  const {state, tick, now, quiet, reports, reportTimes, watch} = await setupQueue(t);
  watch();
  for (const elapsed of [0, 60, 120, 180, 230]) {
    for (let n = 0; n < 3; n++) await tick(elapsed);
  }
  const before = state().accounts;
  assert.equal(before.length, 7);
  assert.deepEqual(before.filter(row => row.costFen === 0).map(row => row.accountId), [quiet]);
  assert.ok(before.every(row => row.metricsAt === stamp(row.accountId === quiet ? 600 : 780)));
  reports.clear();
  await tick(240);
  assert.ok([...reports].slice(0, 2).includes(quiet));
  const first = state().accounts.filter(row => row.metricsAt === now());
  assert.equal(first.length, 4);
  assert.ok(first.some(row => row.accountId === quiet && row.materialsAt === now()));
  await tick(240);
  assert.ok(state().accounts.every(row => row.metricsAt === now()));
  for (const [id, times] of reportTimes) {
    const regular = id === quiet ? [600, 840] : every(600, 840, 60);
    for (const name of core) assert.deepEqual(times.get(name), regular.map(stamp));
    for (const name of materialReports) assert.deepEqual(times.get(name), [stamp(600), stamp(840)]);
  }
});

test('同场六个活跃户和一个零消耗户每秒调度，96 秒对齐期间素材不得超过五分钟有效期', async t => {
  const {state, tick, now, quiet, reportTimes} = await setupQueue(t);
  await tick(0);
  for (let elapsed = 1; elapsed <= 360; elapsed++) {
    await tick(elapsed);
    const {accounts} = state();
    assert.equal(accounts.length, 7);
    assert.deepEqual(accounts.filter(row => row.costFen === 0).map(row => row.accountId), [quiet]);
    for (const row of accounts) {
      const times = reportTimes.get(row.accountId);
      for (const name of materialReports) assert.equal(times.get(name).at(-1), row.materialsAt);
      for (const name of core) assert.equal(times.get(name).at(-1), row.metricsAt);
      assert.ok(now() - row.materialsAt < 300_000,
        `${row.accountId} 第 ${elapsed} 秒，素材已采集 ${now() - row.materialsAt} 毫秒`);
      assert.equal(row.stale, false);
    }
  }
  const times = reportTimes.get(quiet);
  for (const name of core) assert.deepEqual(times.get(name), [601, 720, 816, 912].map(stamp));
  for (const name of materialReports) assert.deepEqual(times.get(name), [601, 816].map(stamp));
});
