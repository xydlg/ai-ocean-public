import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {analysisRequest, analysisRequestContent, authorizeAnalysisResult, buildAnalysis, createAnalysisGate,
  costBasisEvidence, formatAnalysis, historyIdentity, roundGoal} from '../src/orgalpha/client-analysis.mjs';
import {validOrderView, verifiedRoomAnalysis} from '../src/orgalpha/client-order.mjs';
import {createLearning} from '../src/orgalpha/learning.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';

const now = Date.parse('2026-12-17T11:00:00+08:00');
const startedAt = now - 25 * 60_000;
const roomId = '740000001', anchorId = '740000002', awemeId = 'local_28_analysis';
const accountIds = ['740000003', '740000004'];
const goal = '目标广告归因付费成本 35.00 元/次，目标广告归因付费次数 20 次。';
const request = analysisRequest({roomId, model: 'analysis-28', accountIds, goal});
const targets = {targetCostFen: 3500, targetCount: 20};
const signal = AbortSignal.timeout(30_000);

function state(at, spent, paid, target) {
  const adSamples = accountIds.map((accountId, i) => ({accountId, at, fen: i ? 0 : spent, paid: i ? 0 : paid}));
  const room = {company: 'orgalpha', roomId, accountIds, anchorId, awemeId, startedAt, endedAt: null, status: 'LIVING',
    name: '临时测试主播', observedAt: at, adEligible: true, adSamples, learningKey: 'a'.repeat(64), partial: true,
    spendByAccount: adSamples.map(({accountId, fen, at}) => ({accountId, fen, at})), sessionSpendFen: spent};
  room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'auto', ordersEnabled: false, adScope: 'account', ...target}, at);
  const accounts = accountIds.map((accountId, i) => {
    const id = String(750000001 + i);
    const ad = {accountId, name: '临时测试广告', id, projectId: id, awemeId, spendFen: 15701, paid: i ? null : 0, enabled: true};
    return {accountId, costAt: at, costFen: 15701, awemes: [{awemeId}], detailAt: at, stale: false, detailPartial: false,
      detail: {partial: false, standard: [ad], marketing: [], materials: [], tasks: []}};
  });
  return {company: 'orgalpha', asOf: at, version: '2.0', rooms: [room], accounts, controlAccountIds: accountIds,
    health: {directoryReady: true, directoryAt: at, ordersEnabled: false,
      knowledge: {local: true, read: true, admin: true, revision: 'b'.repeat(64)}}};
}

test('只使用本场广告归因付费及其同期消耗，目标、报价和下次核对条件按次计算', () => {
  const view = state(now, 70001, 20, targets);
  const room = view.rooms[0];
  Object.assign(room, {orderCount: 999, ordersAt: now, costBasis: {orderCount: 999, spendFen: 99999}});
  const evidence = buildAnalysis(view, {...request, goal: '目标实单成本 98.00 元/单，目标出单量 888 单。'}, now);
  assert.equal(evidence.learningRoom(), room);
  assert.equal(evidence.sample.orderCount, null);
  assert.equal(evidence.sample.partial, false);
  assert.equal(evidence.sample.paidCount, 20);
  assert.equal(evidence.sample.orderAnalysis.costFen, 3500);
  assert.deepEqual(evidence.sample.paired, [70001, 20, 0]);
  assert.equal(costBasisEvidence(room, now).核算广告归因付费次数, 20);
  const data = JSON.parse(evidence.input);
  assert.equal(data.经营目标, goal);
  assert.deepEqual(roundGoal(data.经营目标), {targetCostFen: 3500, targetOrders: 20});
  assert.equal(roundGoal('目标实单成本 98.00 元/单，目标出单量 888 单。'), null);
  assert.match(evidence.progress, /成本比目标高不足 0.01 元.*20\/20 次，已达标/u);
  assert.match(evidence.costCheck, /至少还需 1 次广告归因付费/u);
  assert.doesNotMatch(evidence.input, /实单|订单|企业乙|crm|999|888|74000000|75000000|local_28_analysis|临时测试/u);
  assert.equal(data.当日广告明细[0].智擎项目[0].当日平台归因付费次数, 0);
  assert.equal(data.当日广告明细[1].智擎项目[0].当日平台归因付费次数, null);
  assert.match(buildAnalysis(state(now, 70000, 20, targets), request, now).costCheck, /继续产生消耗/u);
  assert.match(buildAnalysis(state(now, 69998, 20, targets), request, now).costCheck, /0.02 元/u);
  const noTarget = buildAnalysis(state(now, 69998, 20, {}), request, now);
  assert.equal(noTarget.progress, '');
  assert.equal(JSON.parse(noTarget.input).经营目标, null);
  assert.equal(noTarget.costCheck, '');
  const byCount = buildAnalysis(state(now, 60000, 12, {targetCount: 10}), request, now);
  assert.match(byCount.progress, /超过目标 2 次/u);
  assert.doesNotMatch(byCount.progress, /成本/u);
  const byCost = buildAnalysis(state(now, 60000, 12, {targetCostFen: 5000}), request, now);
  assert.equal(byCost.progress, '广告归因付费成本与目标持平。');
  const both = buildAnalysis(state(now, 60000, 12, {targetCostFen: 4500, targetCount: 14}), request, now);
  assert.match(both.progress, /成本比目标高 5\.00 元。广告归因付费 12\/14 次，还差 2 次/u);
  view.health.ordersEnabled = true;
  assert.equal(buildAnalysis(view, request, now).sample.paired, null);
});

test('零次、零消耗与证据不足分开处理，禁止把当日明细、观测窗、企业实单或跨公司资料当作整场依据', () => {
  for (const [spent, paid] of [[70000, 0], [0, 20]]) {
    const evidence = buildAnalysis(state(now, spent, paid, targets), request, now);
    assert.equal(evidence.sample.orderAnalysis.costFen, null);
    assert.equal(evidence.costCheck, '');
    assert.doesNotMatch(evidence.progress, /成本/u);
    assert.equal(evidence.wording('本场归因付费成本为0元。'), null);
    assert.doesNotMatch(formatAnalysis(evidence, evidence.input, {text: '实单成本0元。'}).text, /实单|成本为0元|元\/单/u);
  }
  for (const change of [
    row => { row.orderAnalysis.source = 'crm'; },
    row => { Object.assign(row.orderAnalysis, {scope: 'window', from: now - 60_000, targetCount: null, targetCostFen: null}); },
    row => { row.orderAnalysis.from += 1; }, row => { row.orderAnalysis.through += 1; },
    row => { row.orderAnalysis.costFen += 1; }, row => { row.orderAnalysis.covered -= 1; },
    row => { row.adEligible = false; }, row => { row.adConflict = true; },
    row => { row.orderAnalysis.through -= 300_000; }, row => { row.orderAnalysis.targetCostFen = 0; },
  ]) {
    const view = state(now, 70000, 20, targets);
    const room = view.rooms[0];
    change(room);
    assert.equal(verifiedRoomAnalysis(room, now, now), null);
    const evidence = buildAnalysis(view, request, now);
    assert.equal(evidence.sample.orderAnalysis.source, 'none');
    assert.equal(evidence.sample.paidCount, null);
    assert.equal(evidence.learningRoom, undefined);
    assert.equal(historyIdentity(view, request, now), null);
    assert.equal(evidence.progress, '');
    assert.equal(evidence.wording('本场归因付费20次。'), null);
    assert.doesNotMatch(evidence.input, /crm|window|实单|订单|35\.00|20 次/u);
  }
  for (const foreign of [
    view => { view.company = 'orgbravo'; }, view => { view.rooms[0].company = 'orgbravo'; },
    view => { view.accounts[0].company = 'orgbravo'; }, view => { view.accounts[0].awemes[0].company = 'orgbravo'; },
  ]) {
    const view = state(now, 70000, 20, targets);
    foreign(view);
    assert.throws(() => buildAnalysis(view, request, now), {status: 403});
  }
  const archive = state(now, 70000, 20, {}).rooms[0];
  Object.assign(archive, {orderCount: 20, ordersAt: now, endedAt: now, status: 'END'});
  archive.orderAnalysis.source = 'crm';
  assert.equal(validOrderView(archive, now, true), true);
  assert.equal(validOrderView(archive, now), false);
  assert.equal(costBasisEvidence(archive, now), null);
});

test('模型建议按当日对象匹配，过滤跨户、虚构执行、重复建议以及用整场核算替代对象读数', () => {
  const view = state(now, 70000, 20, targets);
  const evidence = buildAnalysis(view, request, now);
  const [first, second] = evidence.references;
  assert.equal(evidence.wording('当日付费0次。', first), '当日付费0次。');
  assert.equal(evidence.wording('当日付费0次。', second), null);
  assert.equal(evidence.wording('当日消耗157.01元。', first), '当日消耗157.01元。');
  assert.equal(evidence.wording('当日消耗157.02元。', first), null);
  assert.equal(evidence.wording('当日付费数据缺失。', second), '当日付费数据缺失。');
  for (const bad of ['付费人数20人。', '本场归因付费21次。', '已执行暂停。', '已成功暂停广告。', '本场消耗8200元。', '开场参考 · 虚构。', '本场成本30.00元/次。']) {
    assert.equal(evidence.wording(bad), null, bad);
  }
  const entry = {alias: first.alias, action: 'pause', reason: '当日归因付费0次。', recheck: '下次采样核对当日消耗。'};
  const result = formatAnalysis(evidence, evidence.input, {text: '本场已出20单。', advice: [entry,
    {...entry, alias: second.alias, reason: '智擎项目1已开启。'}, {...entry, alias: '广告户7'}]});
  assert.equal(result.advice[0].action, 'pause');
  assert.equal(result.advice[1].action, null);
  assert.match(result.text, /本机核对.*下/u);
  assert.doesNotMatch(result.text, /已出20单/u);
  assert.equal(formatAnalysis(evidence, evidence.input, {text: '核对当日消耗。', advice: [entry, entry]}).advice[0].action, null);
  assert.throws(() => authorizeAnalysisResult(state(now, 70000, 20, {...targets, targetCount: 21}), request, evidence, result),
    {status: 409});
  assert.throws(() => authorizeAnalysisResult(state(now, 70000, 19, targets), request, evidence, result), {status: 409});
});

test('标准单元和定向溢价任务建议开启前必须核实父项目已开', () => {
  for (const enabled of [null, false, true]) {
    const view = state(now, 70000, 20, targets);
    const detail = view.accounts[0].detail;
    const [parent] = detail.standard;
    parent.enabled = enabled;
    detail.marketing.push({...parent, id: '760000001', projectId: '760000002', parentEnabled: enabled, enabled: false});
    detail.tasks.push({...parent, id: '760000003', enabled: false, rate: 20});
    const evidence = buildAnalysis(view, request, now);
    const children = evidence.references.filter(row => row.edition !== 'standard');
    assert.deepEqual(children.map(row => row.edition), ['marketing', 'task']);
    const suggestion = action => children.map(({alias}) => ({alias, action, reason: '当日归因付费0次。',
      recheck: '下次采样核对当日消耗。'}));
    for (const action of ['enable', 'wait']) {
      const result = formatAnalysis(evidence, evidence.input, {text: '核对当日消耗。', advice: suggestion(action)});
      for (const row of result.advice.filter(row => row.edition !== 'standard')) {
        assert.equal(row.action, enabled || action === 'wait' ? action : null);
      }
    }
  }
});

test('本机学习记录只提供同场相邻核算时段的归因增量，模型空泛时按本场读数给出复查建议', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = startedAt;
  const learning = createLearning({db, scope: 'a'.repeat(64), now: () => at, demo: false});
  let view;
  for (let minute = 0; minute <= 25; minute++) {
    at = startedAt + minute * 60_000;
    view = state(at, minute * 1131, Math.floor(minute / 2), targets);
    learning.observe(view);
  }
  const evidence = buildAnalysis(view, request, at);
  const ticket = learning.begin({room: evidence.learningRoom(), accountId: null, model: request.model, edition: 'room',
    paired: true, input: evidence.input, kind: 'analysis', history: false});
  assert.ok(ticket);
  assert.equal(ticket.canReferenceReviews(), false);
  const content = analysisRequestContent(evidence, ticket);
  const recent = JSON.parse(content.input).本场最近核算时段;
  assert.equal(recent.length, 2);
  assert.equal(recent[0].截止毫秒, at);
  assert.equal(recent[0].起点毫秒, recent[1].截止毫秒);
  assert.equal(recent[0].新增消耗分, 11310);
  assert.equal(recent[0].新增广告归因付费次数, 5);
  const measured = '最近约10分钟新增消耗113.10元，新增广告归因付费5次。';
  assert.ok(formatAnalysis(evidence, content.input, {text: measured}).text.includes(measured));
  assert.match(formatAnalysis(evidence, content.input, {text: measured.replace('5次', '12次')}).text, /本机核对/u);
  assert.doesNotMatch(content.input, /实单|订单|企业乙|crm|投手经验|开场参考/u);
  assert.match(formatAnalysis(evidence, content.input, {text: '数据不足。'}).text, /最近约 10 分钟整场新增消耗 113.10 元、广告归因付费 5 次/u);
});

test('本机请求合并遵守独立同意，同一请求仅共享相同的历史与跨户范围', async () => {
  const gate = createAnalysisGate({db: new DatabaseSync(':memory:'), now: () => now, lifetime: signal});
  try {
    for (const bad of [1, 'true', null]) {
      assert.throws(() => analysisRequest({...request, history: bad}), {status: 400});
      assert.throws(() => analysisRequest({...request, crossAccount: bad}), {status: 400});
    }
    const view = state(now, 70000, 20, targets);
    const analyze = input => buildAnalysis(view, input, now);
    const submission = gate.run({...request, history: true}, analyze);
    assert.equal(gate.run({...request, history: true}, analyze), submission);
    assert.throws(() => gate.run({...request, history: true, crossAccount: true}, analyze), {status: 429});
    assert.throws(() => gate.run(request, analyze), {status: 429});
    assert.equal((await submission).sample.paidCount, 20);
  } finally {
    await gate.close();
  }
});
