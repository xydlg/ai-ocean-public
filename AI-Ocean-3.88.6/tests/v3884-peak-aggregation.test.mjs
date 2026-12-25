import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const day = '2026-12-23', start = Date.parse(day + 'T11:23:00+08:00');
const accountId = '3884001', primary = 'peak_a', secondary = 'peak_b';
const handles = [{awemeId: primary, name: '甲主播'}, {awemeId: secondary, name: '乙主播'}];
const live = handles.map(({awemeId}, i) => ({awemeId, roomId: String(3884010 + i), anchorId: String(3884020 + i),
  startedAt: start, endedAt: null, status: 'LIVING', reportedPaid: 1}));
const metrics = spendFen => ({spendFen, shows: 80, clicks: 10, paid: 1});
const project = (id, awemeId, fen) => ({id, projectId: id, awemeId, enabled: true, ...metrics(fen)});
const unit = (id, awemeId, fen) => ({id, projectId: '303', awemeId, enabled: true, parentEnabled: true, ...metrics(fen)});

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {createCenterStore, flags} = await load('center-store');
  const {createSelection} = await load('selection');
  const {createCenterSelection} = await load('center-selection');
  const {retainLimit, updateAccount} = await load('center');
  const {roomSpendSample, roomEditionSpend} = await load('center-reports');
  const {roomGroups, visibleRooms} = await load('center-rooms');
  const {growthUsage, growthRisk, spendAtReport} = await load('growth-risk');
  const {operationsStore} = await load('operations-receipts');
  const {operationPlan} = await load('operations-evidence');
  const {budgetCommitment} = await load('safety-guard');
  const {strategyHistory} = await load('strategy-windows');

  function center(db) {
    let at = start - 2_000;
    const store = createCenterStore(db);
    store.directory([{accountId, name: '共用广告户'}], at);
    const [account] = store.accounts();
    updateAccount(store, account, 'awemes', handles, at, day, false);
    store.save(account, flags.awemes);
    const selection = createSelection({db, now: () => at});
    for (const {awemeId} of handles) {
      selection.dispatch({deviceId: 'admin', authorize: () => store.exists(accountId),
        summary: {accounts: [{accountId, awemes: store.data(accountId).awemes.rows}], rooms: []},
        request: {action: 'save', version: selection.version(), awemeId, enabled: true, accountIds: [accountId]}});
      at += 1_000;
    }
    const scope = createCenterSelection(selection, retainLimit);
    return (elapsed, detail, reportedSpendFen) => {
      at = start + elapsed;
      const [row] = scope.accounts(store.accounts(), at);
      const previous = row.data.rooms;
      updateAccount(store, row, 'rooms', [{...live[0], reportedSpendFen}, live[1]], at, day, false);
      scope.updated(row, previous, at, day);
      const fen = [...detail.standard, ...detail.marketing].reduce((sum, ad) => sum + ad.spendFen, 0);
      updateAccount(store, row, 'cost', fen, at, day, false);
      updateAccount(store, row, 'detail', {...detail, settingsAt: at, materialsAt: at, issues: [], partial: false}, at, day, false);
      store.save(row, flags.rooms | flags.cost | flags.detail);
      const accounts = scope.accounts(store.snapshotAccounts(), at);
      const groups = roomGroups(accounts, at);
      const rooms = visibleRooms(store, groups, new Set([accountId]), undefined, at, false);
      const room = rooms.find(room => room.awemeId === primary);
      const sample = roomSpendSample(store, accounts[0], room, at);
      const split = roomEditionSpend(store, accounts[0], room, sample, at);
      const editions = accounts[0].data.detail.editionDailySpend.find(row => row.awemeId === primary);
      const {cost, detail: metadata} = accounts[0].data;
      return {detail: store.detail(accountId), room, sample, split, editions, cost: cost.value, metadata};
    };
  }

  test(tenant + ' 同户项目和单元的消耗一降一升时，版别和场次分别按各自累计额取峰值', () => {
    using db = new DatabaseSync(':memory:');
    const collect = center(db);
    function read(ms, a, b, c, d) {
      return collect(ms, {standard: [project('101', primary, a), project('102', primary, b)],
        marketing: [unit('201', primary, c), unit('202', primary, d)], tasks: [], materials: []});
    }
    read(0, 0, 0, 0, 0);
    read(10_000, 100, 0, 50, 0);
    const moved = read(20_000, 90, 10, 40, 10);
    assert.deepEqual(moved.detail.standard.map(row => row.spendFen), [100, 10]);
    assert.deepEqual(moved.detail.marketing.map(row => row.spendFen), [50, 10]);
    assert.deepEqual(moved.editions, {awemeId: primary, marketing: 50, standard: 100});
    assert.deepEqual(moved.split, {accountId, marketing: 50, standard: 100});
    assert.deepEqual(moved.sample, {fen: 150, partial: false, lastAt: start + 20_000});
    assert.equal(moved.room.sessionSpendFen, 150);
    assert.equal(moved.room.reportRegressed, undefined);
    const shifted = read(30_000, 95, 20, 30, 15);
    assert.deepEqual(shifted.editions, {awemeId: primary, marketing: 50, standard: 115});
    assert.equal(shifted.cost, 160);
    assert.equal(shifted.room.sessionSpendFen, 160);
    assert.equal(shifted.split, undefined);
    const lower = read(40_000, 0, 85, 0, 40);
    assert.equal(lower.room.sessionSpendFen, 160);
    const increased = read(50_000, 0, 130, 0, 60);
    assert.equal(increased.room.sessionSpendFen, 190);
    assert.deepEqual(increased.split, {accountId, marketing: 60, standard: 130});
  });

  test(tenant + ' 多个抖音号共用广告户时，任务和素材按父级归属取峰值，换项目、单元或主播后独立计量', () => {
    using db = new DatabaseSync(':memory:');
    const collect = center(db);
    function read(ms, owner, id, adId, fen) {
      const detail = collect(ms, {standard: [project(id, owner, fen)], marketing: [unit(adId, owner, fen)],
        tasks: [{id: '401', projectId: id, enabled: true, ...metrics(fen)}],
        materials: [{id: '501', edition: 'standard', projectId: id, adId: id, ...metrics(fen)},
          {id: '501', edition: 'marketing', projectId: '303', adId, ...metrics(fen + 1)}]}).detail;
      assert.equal(detail.partial, false);
      return [...detail.tasks, ...detail.materials].map(row => row.spendFen);
    }
    assert.deepEqual(read(0, primary, '101', '201', 100), [100, 100, 101]);
    assert.deepEqual(read(10_000, primary, '101', '201', 90), [100, 100, 101]);
    assert.deepEqual(read(20_000, primary, '102', '202', 20), [20, 20, 21]);
    assert.deepEqual(read(30_000, secondary, '101', '201', 30), [30, 30, 31]);
    assert.deepEqual(read(40_000, primary, '101', '201', 0), [100, 100, 101]);
    assert.deepEqual(read(50_000, primary, '101', '201', 110), [110, 110, 111]);
  });

  test(tenant + ' 两个项目相互调账，累计值仍保留峰值，预算只抵扣本次实报', () => {
    using db = new DatabaseSync(':memory:');
    const collect = center(db);
    operationsStore(db);
    const at = start + 20_000;
    const ad = (id, spend) => ({...project(id, primary, spend), budgetMode: 'BUDGET_MODE_DAY',
      budgetFen: 10_000, bidFen: 1_000, bidField: 'cpa_bid'});
    const read = (ms, x, y) => collect(ms, {standard: [ad('101', x), ad('102', y)],
      marketing: [], tasks: [], materials: []}, x + y);
    read(10_000, 5_000, 0);
    const {detail, metadata, room, cost} = read(20_000, 4_000, 1_000);
    const {roomId, accountIds, awemeId, startedAt} = room;
    const ordersEnabled = tenant === 'orgbravo';
    if (ordersEnabled) {
      Object.assign(room, {partial: false, spendCoverage: 'confirmed', orderCount: 1, ordersAt: at,
        costBasis: {firstAt: at, through: at, orderCount: 1, spendFen: 5_000, unmatchedSpendFen: 0}});
    } else {
      room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account', ordersEnabled}, at);
    }
    const account = {accountId, awemes: handles, detail, stale: false, detailOmitted: false, detailPartial: metadata.partial,
      detailAt: metadata.settingsAt, metricsAt: metadata.at, budgetCoverage: metadata.budgetCoverage, costFen: cost, costAt: at};
    const view = {company: tenant, version: '2.0', controlAccountIds: accountIds, rooms: [room], accounts: [account],
      asOf: at, health: {ordersEnabled, directoryReady: true, directoryAt: at}};
    const growth = {mode: 'continuous', allowBid: true, allowRate: false, allowEnable: true, maxIncreaseFen: 10_000,
      maxRoomIncreaseFen: 10_000, maxAccountIncreaseFen: 10_000, maxRoomSpendFen: 19_500, maxAccountRiskFen: 30_000,
      plannedEndAt: at + 3_600_000, expiresAt: at + 3_600_000};
    const target = {roomId, accountId, edition: 'standard', id: '101', budgetFen: 10_300};
    const {before} = operationPlan(view, target, 'managed', at);
    const {receipts} = growthUsage(db, {roomId, accountIds, awemeId, startedAt, at});
    const assess = () => growthRisk({view, room, at, growth, target, before, receipts});
    assert.deepEqual(detail.standard.map(ad => ad.spendFen), [5_000, 1_000]);
    assert.equal(room.sessionSpendFen, 5_000);
    assert.deepEqual(budgetCommitment(detail, primary, 14_500), {complete: true, remainingFen: 15_000, risk: true});
    assert.partialDeepStrictEqual(assess(), {allowed: false, roomRiskFen: 20_000, remainingFen: 0});
    growth.maxRoomSpendFen = 20_300;
    assert.partialDeepStrictEqual(assess(), {allowed: true, remainingFen: 300});
    const [point] = strategyHistory({view, room, history: [], at, autonomous: true});
    const [prior] = point.objects;
    assert.equal(prior.spendFen, 5_000);
    assert.equal(spendAtReport(at + 30_000, 5_200, at, prior), 4_000);
    const next = structuredClone(view);
    next.asOf += 30_000;
    next.accounts[0].metricsAt = next.asOf;
    next.accounts[0].detail.standard[0].deductibleSpendFen = 4_500;
    const history = strategyHistory({view: next, room: next.rooms[0], at: next.asOf, history: [point], autonomous: true});
    assert.partialDeepStrictEqual(history.at(-1).objects[0],
      {spendFen: 5_000, deductibleSpendFen: 4_500, coveredSpendFen: 4_000, costSpendFen: 4_000});
    for (const value of [null, -1, 4.5, 5_001, '4000']) {
      detail.standard[0].deductibleSpendFen = value;
      assert.equal(assess().allowed, false);
      assert.equal(budgetCommitment(detail, primary, 20_000).complete, false);
    }
    growth.maxRoomSpendFen = 30_000;
    const [parent] = detail.standard;
    parent.deductibleSpendFen = 4_000;
    parent.enabled = false;
    const enable = (edition, row) => growthRisk({view, room, at, growth, receipts,
      target: {roomId, accountId, edition, id: row.id, enabled: true}, before: {enabled: row.enabled}});
    assert.partialDeepStrictEqual(enable('standard', parent), {allowed: true, increaseFen: 6_000});
    parent.enabled = true;
    const task = {id: '401', projectId: parent.id, enabled: false, budgetMode: 'BUDGET_MODE_SET',
      budgetFen: 8_000, spendFen: 3_000, deductibleSpendFen: 1_000};
    detail.tasks.push(task);
    assert.partialDeepStrictEqual(enable('task', task), {allowed: true, increaseFen: 6_000});
    task.budgetFen = 5_000;
    assert.partialDeepStrictEqual(enable('task', task), {allowed: true, increaseFen: 4_000});
    task.deductibleSpendFen = 3_001;
    assert.equal(enable('task', task).allowed, false);
  });
}
