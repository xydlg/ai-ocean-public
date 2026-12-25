import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {analysisRequest, authorizeAnalysisResult, buildAnalysis, collectAnalysis, costBasisEvidence,
  formatAnalysis, markAnalysisError} from '../src/orgalpha/client-analysis.mjs';
import {detailRows} from '../src/orgalpha/center-reports.mjs';
import {createAdWindow} from '../src/orgalpha/ad-window.mjs';
import {orderSamples, roomGroups, roomReport, saveOrders, visibleRooms} from '../src/orgalpha/center-rooms.mjs';
import {createCenterStore} from '../src/orgalpha/center-store.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {orderSettings} from '../src/orgalpha/order-settings.mjs';
import {inspectManaged} from '../src/orgalpha/managed-policy.mjs';

const now = Date.parse('2026-12-17T14:30:00+08:00');
const at = now - 10000;
const session = {roomId: '90000001', anchorId: '90000002', awemeId: 'host_06', name: '本地主播样本',
  status: 'LIVING', startedAt: now - 3600000, endedAt: null};
const accountIds = ['91000001', '91000002'];
const request = analysisRequest({roomId: session.roomId, accountIds, model: 'gpt',
  goal: '目标实单成本 35.00 元/单，目标出单量 20 单。'});
const signal = new AbortController().signal;
const preview = (evidence, text, advice = []) => formatAnalysis(evidence, evidence.input, {text, advice});

function reports(t, paid) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createCenterStore(db);
  const settings = orderSettings(db, 'account');
  const rows = accountIds.map(accountId => ({accountId, name: '本地广告户' + accountId}));
  store.directory(rows, session.startedAt - 10000);
  for (const [index, account] of store.accounts().entries()) {
    const {accountId, data} = account;
    const id = String(92000001 + index);
    data.awemes = {at, rows: [{awemeId: session.awemeId, name: session.name}]};
    data.cost = {at, value: 50000 + index};
    const live = {...session, reportedSpendFen: 30000, ...(paid !== null && {reportedPaid: paid})};
    data.rooms = {at, ...roomReport([live], account, at, false)};
    store.save(account, 0);
    const ad = {id, accountId, name: '项目原名', projectId: id, awemeId: session.awemeId, enabled: true,
      spendFen: 40000, paid: index ? null : 0, shows: 6000, clicks: 31};
    const detail = detailRows({partial: false, standard: [ad], marketing: [], tasks: [], materials: []}, accountId, at);
    store.setDetail(accountId, at, JSON.stringify(detail));
  }
  store.directory(rows, now);
  function configure(mode, targetCostFen, targetCount) {
    return settings.dispatch({action: 'save', mode, targetCostFen, targetCount}, {id: 'local'}, true, now);
  }
  function orders(count, partial) {
    const groups = roomGroups(store.accounts(), now);
    const sample = orderSamples(groups[0], now);
    const report = {...groups[0].query, count, partial, basis: {through: sample.through, count}};
    saveOrders(store, groups, {rows: [report], partial, asOf: now}, now, [sample]);
  }
  function read(scope) {
    const rows = store.snapshotAccounts();
    const rooms = visibleRooms(store, roomGroups(rows, now), new Set(accountIds), undefined, now, true);
    for (const room of rooms) {
      room.orderAnalysis = resolveOrderAnalysis(room, settings.read(), now);
      delete room.adSamples;
    }
    const accounts = rows.map(({accountId, name, data}) => {
      const detailOmitted = scope !== undefined && scope !== accountId;
      return {accountId, name, awemes: data.awemes.rows.map(row => ({...row})), costAt: data.cost.at, costFen: data.cost.value,
        detailAt: at, stale: false, detailOmitted, detailPartial: false, detail: detailOmitted ? null : store.detail(accountId)};
    });
    return {company: 'orgalpha', version: '2.0', asOf: now, rooms, accounts, controlAccountIds: [],
      health: {directoryReady: true, directoryAt: store.verifiedAt(), ordersEnabled: rooms[0].ordersAt !== null}};
  }
  return {read, orders, configure, db};
}

test('双户从中心入库到只读建议，旧实单目标不参与广告归因，日付费零次和缺失分开', async t => {
  const {read} = reports(t, 6);
  const evidence = await collectAnalysis(read, request, signal, () => now);
  await evidence.beforeSend(signal);
  const input = JSON.parse(evidence.input);
  assert.deepEqual(input.orderAnalysis, {...read().rooms[0].orderAnalysis, reason: "本场广告归因已覆盖全部关联户"});
  assert.equal(input.orderAnalysis.count, 12);
  assert.equal(input.经营目标, null);
  assert.equal(input.本场实单数, undefined);
  assert.equal(input.核算实单数, undefined);
  assert.equal(evidence.sample.orderCount, null);
  assert.deepEqual(evidence.sample.paired, [60000, 12, 0]);
  assert.equal(evidence.learningRoom().roomId, session.roomId);
  assert.equal(evidence.progress, '');
  assert.equal(evidence.costCheck, '');
  assert.deepEqual(input.当日广告明细.map(row => row.智擎项目[0].当日平台归因付费次数), [0, null]);
  assert.doesNotMatch(evidence.input, /35\.00|出单量|91000001|92000001|host_06|项目原名|本地广告户/u);
  const result = preview(evidence, '本场已出12单，按原目标超标。');
  assert.match(result.text, /广告归因付费 12 次，同期消耗 600\.00 元，广告归因付费成本约 50\.00 元\/次，覆盖 2\/2 户/u);
  assert.doesNotMatch(result.text, /超标|已出12单|35\.00|元\/单/u);
  assert.deepEqual(authorizeAnalysisResult(read(), request, evidence, result).references, evidence.references);
  const view = read();
  view.controlAccountIds = accountIds;
  assert.deepEqual(costBasisEvidence(view.rooms[0], now), {核算广告归因付费次数: 12, 核算截止时间毫秒: at, 核算消耗分: 60000});
  const grant = {...request, accountId: accountIds[0], targets: []};
  assert.partialDeepStrictEqual(inspectManaged(view, grant, now).baseline.basis, {source:'ad',scope:'room',count:12,spendFen:60000});
  view.rooms[0].orderAnalysis.covered--;
  assert.throws(() => inspectManaged(view, grant, now), {status: 409});
});

test('仅使用同来源整场目标，次数和成本目标可以单独配置', t => {
  const {read, configure, orders} = reports(t, 6);
  configure('ad', 4500, 14);
  const state = read();
  const ad = buildAnalysis(state, request, now);
  assert.equal(state.health.ordersEnabled, false);
  assert.equal(ad.sample.orderCount, null);
  assert.match(ad.progress, /成本比目标高 5\.00 元。广告归因付费 12\/14 次，还差 2 次/u);
  assert.doesNotMatch(ad.input, /35\.00|目标实单成本|核算实单数/u);
  configure('ad', null, 10);
  const count = buildAnalysis(read(), request, now);
  assert.match(count.progress, /超过目标 2 次/u);
  assert.doesNotMatch(count.progress, /成本/u);
  configure('ad', 5000, null);
  assert.equal(buildAnalysis(read(), request, now).progress, '广告归因付费成本与目标持平。');
  orders(20, false);
  assert.equal(read().rooms[0].costBasis.orderCount, 20);
  assert.equal(buildAnalysis(read(), request, now).sample.orderAnalysis.source, 'none');
  configure('auto', 5000, 10);
  const crm = buildAnalysis(read(), request, now);
  assert.equal(crm.sample.orderCount, null);
  assert.equal(crm.sample.orderAnalysis.costFen, null);
  assert.equal(crm.progress, '');
  assert.equal(JSON.parse(crm.input).经营目标, null);
  assert.doesNotMatch(crm.input, /实单|crm|30\.00 元\/单/u);
  assert.throws(() => authorizeAnalysisResult(read(), request, ad, {}), {status: 409});
});

test('企业实单零单不切换，不完整回执下只看可核实来源，广告归因零次不产生均价', t => {
  const crm = reports(t, 6);
  crm.orders(0, false);
  const zero = buildAnalysis(crm.read(), request, now);
  assert.equal(crm.read().rooms[0].orderCount, 0);
  assert.equal(zero.sample.orderCount, null);
  assert.equal(zero.sample.orderAnalysis.source, 'none');
  assert.equal(zero.sample.orderAnalysis.costFen, null);
  assert.equal(zero.wording('实单成本为零。'), null);
  assert.doesNotMatch(preview(zero, '实单成本35元。').text, /元\/单|成本35元|归因付费 12/u);
  const partial = reports(t, 6);
  partial.orders(2, true);
  assert.equal(partial.read().rooms[0].orderAnalysis.source, 'ad');
  assert.equal(buildAnalysis(partial.read(), request, now).sample.orderAnalysis.source, 'none');
  partial.configure('crm', null, null);
  const noOrders = buildAnalysis(partial.read(), request, now);
  assert.equal(noOrders.sample.orderAnalysis.source, 'none');
  assert.equal(noOrders.sample.orderCount, null);
  assert.equal(noOrders.sample.sessionSpendFen, null);
  const ad = reports(t, 0);
  ad.configure('ad', 5000, 12);
  const empty = buildAnalysis(ad.read(), request, now);
  assert.equal(empty.sample.orderAnalysis.count, 0);
  assert.equal(empty.sample.orderAnalysis.costFen, null);
  assert.equal(empty.wording('广告归因付费成本为0元。'), null);
  assert.match(empty.progress, /还差 12 次/u);
  assert.doesNotMatch(empty.progress, /成本/u);
  const result = preview(empty, '付费数据缺失。');
  assert.match(result.text, /广告归因付费 0 次/u);
  assert.match(result.text, /回传延迟/u);
  assert.doesNotMatch(result.text, /元\/次|超标/u);
});

test('仅有观测增量时明示北京时间区间，不接受整场结论、真实订单或当日累计替代', t => {
  const {db, read} = reports(t, null);
  const state = read();
  const [room] = state.rooms;
  const windows = createAdWindow(db);
  let adWindow;
  for (const time of [now - 600000, now - 400000, now - 200000, at]) {
    room.observedAt = time;
    for (const [index, account] of state.accounts.entries()) {
      account.detailAt = time;
      const row = account.detail.standard[0];
      row.paid = index + 3 + Number(time === at);
      row.spendFen = 40000 + (time === at && index === 0 ? 901 : 0);
    }
    adWindow = windows.measure(room, state.accounts, time);
  }
  assert.deepEqual(adWindow, {from: now - 600000, through: at, count: 2, spendFen: 901, covered: 2, total: 2});
  room.orderAnalysis = resolveOrderAnalysis({...room, adWindow}, {mode: 'auto', targetCostFen: 800, targetCount: 2}, now);
  const evidence = buildAnalysis(state, request, now);
  assert.equal(room.orderAnalysis.scope, 'window');
  assert.equal(evidence.sample.orderAnalysis.scope, 'none');
  assert.equal(room.orderAnalysis.costFen, 451);
  assert.equal(evidence.sample.orderAnalysis.costFen, null);
  assert.equal(evidence.sample.sessionSpendFen, 60000);
  assert.equal(evidence.sample.orderCount, null);
  assert.equal(JSON.parse(evidence.input).经营目标, null);
  assert.equal(evidence.progress, '');
  assert.doesNotMatch(evidence.input, /window|4\.51 元\/次|14:20:00/u);
  for (const text of ['本场归因付费2次。', '目前达标。', '全场实单2单。', '观测期归因付费5次。', '广告归因付费2次。']) {
    assert.equal(evidence.wording(text), null, text);
  }
  assert.equal(evidence.wording('观测期新增归因付费2次，下次采样核对新增消耗。'), null);
  assert.equal(evidence.wording('观测期成本4.51元/次。'), null);
  assert.equal(evidence.wording('观测期成本4.50元/次。'), null);
  const result = preview(evidence, '本场成本为4.51元，已经达标。');
  assert.doesNotMatch(result.text, /已经达标|本场成本为|元\/单/u);
  room.orderAnalysis.from += 100;
  assert.throws(() => authorizeAnalysisResult(state, request, evidence, result), {status: 409});
});

test('当日对象付费数只可引用该对象实测值，模型不能代写达标结论或声称执行', t => {
  const evidence = buildAnalysis(reports(t, 6).read(), request, now);
  const [first, second] = evidence.references;
  assert.ok(evidence.wording('当日归因付费0次。', first));
  assert.equal(evidence.wording('当日归因付费12次。', first), null);
  assert.equal(evidence.wording('当日归因付费次数缺失。', first), null);
  assert.ok(evidence.wording('当日归因付费次数缺失。', second));
  assert.equal(evidence.wording('当日归因付费为零。', second), null);
  assert.equal(evidence.wording('今日没有付费。', second), null);
  assert.equal(evidence.wording('本场付费次数12次。', first), null);
  assert.ok(evidence.wording('本场广告归因付费12次，下一轮核对消耗。'));
  for (const invalid of ['付费人数12人。', '本场广告归因付费13次。', '本场实单12单。', '已执行暂停。', '已达标。']) {
    assert.equal(evidence.wording(invalid), null, invalid);
  }
});

test('来源缺失时保留基础消耗和明细分析，不从旧实单、日付费或未校验报价补值', t => {
  const {read, orders} = reports(t, null);
  const state = read('summary');
  const basic = buildAnalysis(state, request, now);
  assert.equal(basic.sample.orderAnalysis.source, 'none');
  assert.equal(basic.sample.orderAnalysis.count, null);
  assert.equal(basic.sample.sessionSpendFen, 60000);
  assert.equal(basic.wording('实单为零。'), null);
  assert.match(preview(basic, '缺少数据。').text, /已记录消耗 600\.00 元/u);
  state.rooms[0].sessionSpendFen = null;
  assert.throws(() => buildAnalysis(state, request, now), {status: 409});
  const daily = read();
  daily.rooms[0].sessionSpendFen = null;
  assert.equal(buildAnalysis(daily, request, now).references.length, 2);
  orders(20, false);
  const old = read();
  delete old.rooms[0].orderAnalysis;
  assert.equal(buildAnalysis(old, request, now).sample.orderCount, null);
  const inconsistent = read();
  inconsistent.rooms[0].orderAnalysis.costFen = 2;
  const rejected = buildAnalysis(inconsistent, request, now);
  assert.equal(rejected.sample.orderAnalysis.costFen, null);
  assert.equal(rejected.wording('实单成本0.02元。'), null);
});

test('送出前和回执后重验来源、核算目标、范围、覆盖及单调性', async t => {
  const {read, configure, orders} = reports(t, 6);
  const evidence = await collectAnalysis(read, request, signal, () => now);
  configure('auto', 5000, 12);
  await assert.rejects(evidence.beforeSend(signal), error => {
    assert.equal(error.status, 409);
    assert.equal(markAnalysisError(new Error('连接状态变化'), error), error);
    return true;
  });
  const next = await collectAnalysis(read, request, signal, () => now);
  await next.beforeSend(signal);
  const changes = [{targetCostFen: 4000}, {mode: 'ad'}, {covered: 1}, {scope: 'window'}, {count: 0},
    {count: 13}, {through: at - 1}, {spendFen: 50000}, {source: 'none'}];
  for (const change of changes) {
    const view = read();
    Object.assign(view.rooms[0].orderAnalysis, change);
    assert.throws(() => authorizeAnalysisResult(view, request, next, {}), {status: 409});
  }
  orders(0, false);
  await assert.rejects(next.beforeSend(signal), {status: 409});
  assert.throws(() => authorizeAnalysisResult(read(), request, next, {}), {status: 409});
});

test('仅可使用设备授权的企业甲场次和所选户，跨户明细、标识和建议均不可用', t => {
  const {read} = reports(t, 6);
  const select = {...request, accountIds: [accountIds[0]]};
  const state = read();
  state.accounts[0].detail.standard.push({...state.accounts[1].detail.standard[0], accountId: accountIds[1]});
  const single = buildAnalysis(state, select, now);
  assert.equal(single.sample.orderAnalysis.source, 'none');
  assert.equal(single.sample.sessionSpendFen, null);
  assert.equal(single.references.length, 1);
  assert.equal(single.wording('本场消耗600元。'), null);
  assert.ok(single.references.every(row => row.accountId === accountIds[0]));
  assert.equal(single.wording('优先核对智擎项目2。'), null);
  assert.throws(() => authorizeAnalysisResult(state, {...select, accountIds: [accountIds[1]]}, single, {}), {status: 409});
  const full = buildAnalysis(read(), request, now);
  const suggestion = {alias: '智擎项目1', action: 'wait', reason: '智擎项目2已开启。', recheck: '下一轮核对当日消耗。'};
  const result = preview(full, '复查当日消耗。', [suggestion, {...suggestion, alias: '智擎项目2'}]);
  assert.equal(result.advice[0].action, null);
  assert.equal(result.advice[1].action, 'wait');
  for (const alter of [
    v => { v.company = 'other'; }, v => { v.version = '1.0'; }, v => { v.demo = true; },
    v => { v.rooms[0].company = 'other'; }, v => { v.health.directoryReady = false; },
    v => { v.accounts[1].company = 'other'; }, v => { v.accounts[0].awemes[0].accountId = accountIds[1]; },
    v => { v.accounts[0].awemes = []; }, v => { v.accounts.pop(); }, v => { v.accounts.push(v.accounts[0]); },
  ]) {
    const view = read();
    alter(view);
    assert.throws(() => buildAnalysis(view, request, now), {status: 403});
    assert.throws(() => authorizeAnalysisResult(view, request, full, result), {status: 403});
  }
});

test('设备只见部分关联户或分户消耗归属有误时，禁止把可见范围扩展为整场', t => {
  const {read} = reports(t, 6);
  for (const change of [
    room => { room.dataIssue = 'coverage'; },
    room => { room.orderAnalysis.total = 3; },
    room => { room.spendByAccount[0].accountId = '99999999'; },
    room => { room.reportRegressed = true; },
  ]) {
    const state = read();
    change(state.rooms[0]);
    const evidence = buildAnalysis(state, request, now);
    assert.equal(evidence.sample.orderAnalysis.source, 'none');
    assert.equal(evidence.sample.sessionSpendFen, null);
    assert.equal(evidence.references.length, 2);
    assert.doesNotMatch(evidence.input, /60000|5000|99999999/u);
  }
});

test('本轮可接受同口径后续累积，但回退、跨日、缺失明细和目录过期均须重新分析', async t => {
  const {read} = reports(t, 6);
  const evidence = buildAnalysis(read(), request, now);
  const newer = read();
  newer.rooms[0].observedAt = now;
  Object.assign(newer.rooms[0].orderAnalysis, {count: 13, spendFen: 65000, through: now});
  const result = preview(evidence, '下一轮复查消耗。');
  assert.match(authorizeAnalysisResult(newer, request, evidence, result).text, /12 次/u);
  assert.throws(() => authorizeAnalysisResult(read(), request, evidence, result), {status: 409});
  for (const change of [
    view => { view.accounts[0].detailAt -= 1; },
    view => { view.accounts[0].detail = null; },
    view => { view.accounts[0].detail.company = 'other'; },
    view => { view.health.directoryAt -= 300000; },
  ]) {
    const state = read();
    change(state);
    assert.throws(() => authorizeAnalysisResult(state, request, buildAnalysis(read(), request, now), result), {status: 409});
  }
  const beforeMidnight = Date.parse('2026-12-17T23:59:59+08:00');
  const state = read();
  const delta = beforeMidnight - now;
  state.asOf += delta;
  state.health.directoryAt += delta;
  const room = state.rooms[0];
  room.observedAt += delta;
  room.orderAnalysis.through += delta;
  for (const row of state.accounts) {
    row.detailAt += delta;
    row.costAt += delta;
  }
  let clock = beforeMidnight;
  const collected = await collectAnalysis(read, request, signal, () => clock, state);
  clock += 2000;
  assert.throws(() => authorizeAnalysisResult(state, request, collected, result), {status: 409});
});
