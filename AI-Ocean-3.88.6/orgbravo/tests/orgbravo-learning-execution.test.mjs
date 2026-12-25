import assert from 'node:assert/strict';
import {createHmac, hash, randomUUID} from 'node:crypto';
import {readFile, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import test from 'node:test';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {centerState} from '../src/orgbravo/client-center.mjs';
import {createLearning} from '../src/orgbravo/learning.mjs';
import {startCreationCenter} from './orgbravo-creation-center-fixture.test.mjs';
import {startCreationDevice} from './orgbravo-creation-client-fixture.test.mjs';

const minute = 60_000, day = 1440 * minute;
const historyIds = Array.from({length: 5}, (_, i) => String(997107300000000001n + BigInt(i)));
const roomId = historyIds.at(-1);
const goal = {targetCostFen: 5000, targetOrders: 100};
const labels = {...goal, manual: false, promotion: false, product: '隔离产品甲', note: '仅在本机保存的活动说明'};
const reviewAnswer = {correct: 1, incorrect: null, alternatives: 'compare', confounders: 'none',
  invalidation: 'conditions', proposal: 1};
const estimates = [{spendFen: 1500, orders: 0}, {spendFen: 1700, orders: 2}, {spendFen: 3229, orders: 4}];
const reply = values => ({text: JSON.stringify(values)});
const post = (device, body, status) => device.post(body, status, '/api/learning');

async function collectHistory(device, center, managed) {
  assert.equal(dirname(device.directory), tmpdir());
  assert.match(basename(device.directory), /^td-create-client-/u);
  assert.equal(new URL(center.url).hostname, '127.0.0.1');
  const signal = new AbortController().signal;
  const state = await centerState({url: new URL(center.url), token: center.token}, signal, 'summary');
  const anchor = state.rooms.find(row => row.roomId === center.roomId);
  assert.match(anchor.learningKey, /^[0-9a-f]{64}$/u);
  assert.ok(!JSON.stringify(state).includes(anchor.learningKey));
  const {accountId} = center;
  assert.deepEqual(anchor.accountIds, [accountId]);
  const scope = createHmac('sha256', center.token)
    .update(JSON.stringify(['orgbravo', '2.0', 'learning', new URL(center.url).href])).digest('hex');
  const db = openPrivateDb(device.directory, 'learning.sqlite');
  let settled;
  try {
    let at;
    const service = createLearning({db, scope, now: () => at, demo: false});
    for (const [i, id] of historyIds.entries()) {
      const startedAt = anchor.startedAt - (historyIds.length - i) * day;
      const close = startedAt + 15 * minute;
      function observe(elapsed, spendFen, orderCount) {
        at = startedAt + elapsed * minute;
        const endedAt = at < close ? null : close, through = endedAt ?? at;
        const room = {...anchor, learningKey: anchor.learningKey, roomId: id, startedAt, endedAt, observedAt: at, ordersAt: at,
          status: endedAt ? 'END' : 'LIVING', sessionSpendFen: spendFen, orderCount,
          spendByAccount: [{accountId, fen: spendFen, at}],
          costBasis: {firstAt: through, through, spendFen, orderCount, unmatchedSpendFen: 0}};
        const view = {...state, asOf: at, rooms: [room], health: {...state.health, directoryAt: at},
          accounts: state.accounts.map(row => ({...row, costAt: at, costFen: spendFen}))};
        service.observe(view);
        return view;
      }
      const view = observe(5, 1000, 1);
      const {session} = await service.request({action: 'detail', roomId: id}, {view, signal});
      await service.request({action: 'annotate', roomId: id, roomToken: session.roomToken, updatedAt: 0, ...labels}, {view, signal});
      if (managed) {
        const ticket = service.begin({kind: 'managed', room: view.rooms[0], accountId, edition: 'standard',
          model: device.model, ...goal, input: JSON.stringify({核算消耗分: 1000, 核算实单数: 1})});
        await ticket.compare({action: 'hold', edition: 'standard', signal});
        ticket.record({action: 'hold', edition: 'standard', phase: 'hold', reason: '本机已核实的托管维持。'});
      }
      const spend = id === roomId ? 4229 : 2700;
      observe(15, spend, 2);
      settled = observe(30, spend, id === roomId ? 5 : 3);
    }
  } finally { db.close(); }
  function correctOrders(orderCount) {
    const at = center.now();
    const {roomId, awemeId, anchorName, accountIds, startedAt, endedAt, sessionSpendFen, learningKey} = settled.rooms[0];
    const room = {roomId, awemeId, anchorName, accountIds, startedAt, endedAt, sessionSpendFen, orderCount,
      ordersAt: at, observedAt: at};
    Object.defineProperty(room, 'learningKey', {value: learningKey});
    const db = openPrivateDb(device.directory, 'learning.sqlite');
    try {
      const service = createLearning({db, scope, now: () => at, demo: false});
      service.observe(state);
      service.recordArchive({day: beijingDay(endedAt), asOf: at, rows: [room], truncated: false});
    } finally { db.close(); }
  }
  return {anchor, correctOrders};
}

async function lab(t, managed = false, personal = false) {
  let center;
  t.after(() => { if (center) assert.deepEqual(center.rows(), []); });
  center = await startCreationCenter(t, {realTime: true, disabled: true});
  if (personal) center.app.replaceDevices(center.devices, null, {adminDeviceIds: [], stopLossAccountIds: []});
  const device = await startCreationDevice(t, {centerUrl: center.url, token: center.token, now: center.now});
  const {anchor, correctOrders} = await collectHistory(device, center, managed);
  const request = (body, status = 200) => post(device, body, status);
  const detail = () => request({action: 'detail', roomId});
  const initial = await request({action: 'overview'});
  assert.ok(!JSON.stringify(initial).includes(anchor.learningKey));
  const cards = initial.cards.filter(row => row.eligible);
  assert.equal(cards.length, managed ? 2 : 1);
  assert.equal(initial.sessions.filter(row => row.mature && historyIds.includes(row.roomId)).length, historyIds.length);
  const {session, points} = await detail();
  const point = points.find(row => row.action === (managed ? 'hold' : 'observe'));
  assert.equal(point.experimentEligible, true);
  assert.equal(point.prediction.cases, 4);
  assert.deepEqual([point.actual.spendFen, point.actual.orders], [3229, 4]);
  const {model} = device;
  const review = {action: 'review', roomId, roomToken: session.roomToken, updatedAt: session.updatedAt, model};
  const experiment = {action: 'experiment', roomId, roomToken: session.roomToken, pointId: point.id, model};
  const privateValues = [...historyIds, center.token, center.admin, center.accountId, center.awemeId, center.roomId,
    anchor.anchorId, anchor.anchorName, anchor.name, anchor.learningKey, labels.product, labels.note, model, point.id, point.prediction.inputHash,
    point.prediction.sourceHash, session.roomToken, ...cards.flatMap(row => [row.id, row.text])].filter(Boolean);
  function anonymous(data) {
    const text = JSON.stringify(data);
    for (const value of privateValues) assert.ok(!text.includes(value), '匿名模型输入包含本机私有字段');
  }
  t.after(() => anonymous(device.inputs));
  return {device, center, request, detail, session, initial, point, review, experiment, cards, anonymous, correctOrders};
}

async function responses(device, submit, answers, during) {
  const from = device.inputs.length;
  let release = device.pauseDecision();
  device.setDecision(answers[0]);
  const pending = submit();
  async function processRequests() {
    try {
      for (const offset of answers.keys()) {
        const input = await Promise.race([device.waitForDecision(from + offset + 1),
          pending.then(() => assert.fail('未发出预期的第 ' + (offset + 1) + ' 次模型请求'))]);
        await during?.(offset, input);
        const resolve = release;
        if (offset + 1 < answers.length) {
          device.setDecision(answers[offset + 1]);
          release = device.pauseDecision();
        }
        resolve();
      }
    } finally { release(); }
  }
  const [result] = await Promise.all([pending, processRequests()]);
  assert.equal(device.inputs.length, from + answers.length);
  return result;
}

test('复盘只发一次匿名请求，复盘中互斥，重启后按相同证据与模型复用，更新标注后隐藏旧结论', async t => {
  const {device, request, review, experiment, detail, session, initial} = await lab(t);
  const result = await responses(device, () => request(review), [reply(reviewAnswer)], async (index, input) => {
    assert.equal(input.task, 'review');
    assert.deepEqual(input.session.paired, {spendFen: 4229, orders: 5});
    assert.deepEqual(input.factors, ['none']);
    assert.deepEqual(input.samples.map(row => [row.stance, row.spendFen, row.orders]), [['within', 3229, 4]]);
    await request(review, 409);
    await request(experiment, 409);
    assert.equal((await detail()).session.aiReview, null);
  });
  const ai = result.sessions.find(item => item.roomId === roomId).aiReview;
  assert.equal(ai.model, device.model);
  assert.match(ai.correct, /32\.29 元，实单 4 单/u);
  assert.match(ai.summary, /整场实单成本约 8\.46 元\/单，比目标低 41\.54 元。.*5\/100 单，还差 95 单/u);
  assert.match(ai.proposal, /从零验证/u);
  assert.deepEqual(result.cards, initial.cards);
  await device.restart();
  assert.deepEqual((await detail()).session.aiReview, ai);
  const repeated = await request(review);
  assert.deepEqual(repeated.sessions.find(item => item.roomId === roomId).aiReview, ai);
  await request({action: 'annotate', roomId, roomToken: session.roomToken, updatedAt: session.updatedAt, ...labels, note: '补充说明'});
  assert.equal((await detail()).session.aiReview, null);
  await request(review, 409);
  assert.equal(device.inputs.length, 1);
});

test('三组盲测严格分离历史案例和经验，实测只在本机评分，最后一组完成前无可见结果，重启后不重复调用', async t => {
  const {device, request, review, experiment, point, detail} = await lab(t);
  await responses(device, () => request(experiment), estimates.map(reply), async offset => {
    const pending = await detail();
    assert.equal(pending.points[0].experiment, null);
    if (offset) return;
    await request(experiment, 409);
    await request(review, 409);
  });
  const [baseline, similar, knowledge] = device.inputs;
  const context = {action: '观察', elapsedSeconds: 300, ...goal, spendFen: 1000, orders: 1};
  assert.deepEqual(baseline, {context, cases: [], cards: []});
  assert.deepEqual(similar, {context, cases: Array(4).fill({spendFen: 1700, orders: 2}), cards: []});
  const {score} = knowledge.cards[0];
  assert.ok(Number.isInteger(score) && score > 0 && score <= 100);
  assert.deepEqual(knowledge, {context, cases: [], cards: [{risk: false, score, support: 3, against: 0}]});
  const current = (await detail()).points[0];
  assert.deepEqual(current.prediction, point.prediction);
  assert.deepEqual(current.actual, point.actual);
  const result = current.experiment;
  assert.equal(result.model, device.model);
  for (const [index, key] of ['baseline', 'similar', 'knowledge'].entries()) {
    const {spendFen, orders} = estimates[index];
    const actual = result[key];
    assert.deepEqual([actual.spendFen, actual.orders, actual.risk], [spendFen, orders, orders === 0]);
    assert.deepEqual([actual.spendErrorFen, actual.ordersError], [3229 - spendFen, 4 - orders]);
  }
  assert.equal(result.knowledge.loss, 0);
  assert.ok(result.baseline.loss > result.similar.loss && result.similar.loss > 0);
  assert.deepEqual((await request({action: 'overview'})).blind, [{model: device.model, rooms: 1, count: 1,
    scores: {baseline: result.baseline.loss, similar: result.similar.loss, knowledge: 0}, improved: 1, worse: 0}]);
  await device.restart();
  await request(experiment);
  assert.deepEqual((await detail()).points[0].experiment, result);
  assert.equal(device.inputs.length, 3);
  const file = join(device.directory, 'learning.sqlite');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const bytes = await readFile(file);
  for (const value of [roomId, labels.product, labels.note, point.id, device.model]) assert.ok(!bytes.includes(value));
});

test('无历史依据、跨场预测点和错误模型均在请求前拒绝，复盘不能凭空选取或颠倒实测依据', async t => {
  const {device, request, review, experiment, detail} = await lab(t);
  const first = await request({action: 'detail', roomId: historyIds[0]});
  const pointId = first.points[0].id;
  assert.equal(first.points[0].experimentEligible, false);
  for (const task of [review, experiment]) {
    await request({...task, roomToken: undefined}, 409);
    await request({...task, roomToken: first.session.roomToken}, 409);
  }
  await request({...experiment, roomId: historyIds[0], roomToken: first.session.roomToken, pointId}, 409);
  await request({...experiment, pointId}, 403);
  await request({...review, model: 'unknown-model'}, 409);
  await request({...experiment, model: 'unknown-model'}, 409);
  assert.deepEqual(device.inputs, []);
  for (const wrong of [{proposal: 2}, {incorrect: 1}, {confounders: 'manual'}]) {
    device.setDecision(reply({...reviewAnswer, ...wrong}));
    await request(review, 502);
    assert.equal((await detail()).session.aiReview, null);
  }
  device.setDecision(reply(reviewAnswer));
  await request(review);
  assert.ok((await detail()).session.aiReview);
  assert.equal(device.inputs.length, 4);
});

test('补单后复盘过期，原三组预测保持不变，按新实测重新评分且不重发盲测', async t => {
  const {device, request, review, experiment, detail, correctOrders} = await lab(t);
  device.setDecision(reply(reviewAnswer));
  await request(review);
  await responses(device, () => request(experiment), estimates.map(reply));
  const before = await detail();
  assert.equal(before.points[0].experiment.knowledge.loss, 0);
  assert.ok(before.session.aiReview);
  correctOrders(6);
  const after = await detail();
  assert.equal(after.session.source, 'archive');
  assert.equal(after.session.aiReview, null);
  assert.deepEqual(after.points[0].prediction, before.points[0].prediction);
  assert.equal(after.points[0].actual.orders, 5);
  const updated = after.points[0].experiment;
  assert.equal(updated.rescored, true);
  assert.equal(updated.knowledge.orders, 4);
  assert.equal(updated.knowledge.ordersError, 1);
  assert.ok(updated.knowledge.loss > 0);
  assert.equal((await request({action: 'overview'})).blind[0].scores.knowledge, updated.knowledge.loss);
  await request(experiment);
  assert.deepEqual((await detail()).points[0].experiment, updated);
  device.setDecision(reply(reviewAnswer));
  await request(review);
  assert.equal(device.inputs.length, 5);
  assert.equal(device.inputs.at(-1).task, 'review');
  assert.match((await detail()).session.aiReview.correct, /实单 5 单/u);
});

test('盲测中途实测订正会丢弃在途答复，重试复用先前完成的同一匿名预测', async t => {
  const {device, request, experiment, detail, correctOrders} = await lab(t);
  await responses(device, () => request(experiment, 409), estimates.slice(0, 2).map(reply), offset => {
    if (offset === 1) correctOrders(6);
  });
  assert.equal((await detail()).points[0].experiment, null);
  await responses(device, () => request(experiment), estimates.slice(1).map(reply));
  assert.deepEqual(device.inputs[1], device.inputs[2]);
  assert.equal((await detail()).points[0].experiment.knowledge.ordersError, 1);
});

for (const offset of [0, 1, 2]) {
  test('盲测第 ' + (offset + 1) + ' 组越界立即中止，重启后只补缺失组，全部完成后才展示', async t => {
    const {device, request, experiment, detail} = await lab(t);
    const answers = [...estimates.slice(0, offset), {...estimates[offset], action: 'create'}].map(reply);
    await responses(device, () => request(experiment, 502), answers);
    assert.equal((await detail()).points[0].experiment, null);
    await device.restart();
    assert.equal((await detail()).points[0].experiment, null);
    await responses(device, () => request(experiment), estimates.slice(offset).map(reply));
    assert.equal(device.inputs.length, 4);
    assert.deepEqual(device.inputs[offset + 1], device.inputs[offset]);
    const result = (await detail()).points[0].experiment;
    assert.deepEqual([result.baseline.spendFen, result.similar.spendFen, result.knowledge.spendFen], [1500, 1700, 3229]);
    assert.equal(result.knowledge.loss, 0);
  });
}

function revokeControl(center) {
  center.app.replaceDevices(center.devices.map(row => ({...row, controlAccountIds: []})));
}

for (const action of ['review', 'experiment']) {
  test((action === 'review' ? '复盘' : '盲测') + '等待模型目录时失去广告户控制权限，阻止发送受控数据', {timeout: 12_000}, async t => {
    const context = await lab(t, true);
    const {device, center, request} = context;
    const catalog = device.pauseCatalog();
    device.setDecision(reply(action === 'review' ? reviewAnswer : estimates[0]));
    const pending = request(context[action], 409);
    await catalog.entered;
    revokeControl(center);
    catalog.release();
    await pending;
    assert.deepEqual(device.inputs, []);
  });
}

for (const action of ['review', 'experiment']) {
  test((action === 'review' ? '复盘' : '首组盲测') + '期间撤销控制权限，原证据失效，后续请求不再发出', async t => {
    const context = await lab(t, true, true);
    const {device, center, request, detail, point, experiment} = context;
    const answer = action === 'review' ? reviewAnswer : estimates[0];
    await responses(device, () => request(context[action], 409), [reply(answer)], () => revokeControl(center));
    const visible = await detail();
    assert.equal(visible.session.aiReview, null);
    assert.deepEqual(visible.decisions, []);
    assert.deepEqual(visible.points.map(row => row.action), ['observe']);
    assert.ok(!JSON.stringify(visible).includes(point.id));
    await request(experiment, 403);
    assert.equal(device.inputs.length, 1);
  });
}

for (const action of ['review', 'experiment']) {
  test('团队设备撤销最后一个调控户后阻断在途' + action + '并禁止读取本机知识库', async t => {
    const context = await lab(t, true);
    const {device, center, request} = context;
    const answer = action === 'review' ? reviewAnswer : estimates[0];
    await responses(device, () => request(context[action], 409), [reply(answer)], () => revokeControl(center));
    for (const body of [{action: 'overview'}, {action: 'detail', roomId}, {action: 'central'}, context.experiment]) {
      await request(body, 403);
    }
    assert.equal(device.inputs.length, 1);
  });
}

test('独立模式撤销控制权限后隐藏原托管复盘、经验、样本和盲测结果，仍可查看公开整场观察', async t => {
  const {device, center, request, review, detail, experiment, point, cards} = await lab(t, true, true);
  const card = cards.find(row => row.condition.action === 'hold');
  device.setDecision(reply(reviewAnswer));
  await request(review);
  await responses(device, () => request(experiment), estimates.map(reply));
  const full = await detail();
  assert.ok(full.session.aiReview);
  assert.equal(full.points.find(row => row.id === point.id).experiment.knowledge.loss, 0);
  assert.equal(full.decisions[0].kind, 'managed');
  revokeControl(center);
  const current = await request({action: 'overview'});
  assert.deepEqual(current.blind, []);
  assert.deepEqual(current.controlAccountIds, []);
  assert.equal(current.sessions.find(row => row.roomId === roomId).aiReview, null);
  assert.deepEqual(current.cards.map(row => row.condition.action), ['observe']);
  const partial = await detail();
  assert.equal(partial.session.aiReview, null);
  assert.deepEqual(partial.decisions, []);
  assert.deepEqual(partial.points.map(row => row.action), ['observe']);
  for (const secret of [point.id, card.id, full.decisions[0].id, full.decisions[0].reason]) {
    assert.ok(!JSON.stringify([current, partial]).includes(secret));
  }
  await request({action: 'versions', id: card.id}, 403);
  await request(experiment, 403);
  assert.equal(device.inputs.length, 4);
});

function revokeDevice(center) {
  center.app.replaceDevices(center.devices.map(row => row.id === center.deviceId ?
    {...row, tokenHash: hash('sha256', randomUUID())} : row));
}

test('设备令牌在盲测中途失效，拒绝继续请求或读取历史结果', async t => {
  const {device, center, request, experiment} = await lab(t);
  await responses(device, () => request(experiment, 401), estimates.slice(0, 2).map(reply), offset => {
    if (offset !== 1) return;
    revokeDevice(center);
  });
  await request({action: 'overview'}, 401);
  await request({action: 'detail', roomId}, 401);
  assert.equal(device.inputs.length, 2);
});

test('只读复核等待模型凭据续期期间设备失效，历史证据不再发送', {timeout: 15_000}, async t => {
  const {device, center, request, initial} = await lab(t);
  const {roomId, accountId} = center;
  const {roomToken} = initial.sessions.find(row => row.roomId === roomId);
  const current = await request({action: 'annotate', roomId, roomToken, updatedAt: 0, ...labels});
  const setting = current.settings.find(row => row.roomId === roomId);
  await request({action: 'settings', roomId, roomToken: setting.roomToken, updatedAt: setting.updatedAt, history: true});
  const first = device.pauseDecision();
  device.setDecision({text: '按本场同期实单维持观察。', assessment: {reason: 'stability',
    hold: estimates[0], chosen: estimates[1], review: 'next'}});
  const pending = device.post({roomId, accountIds: [accountId], model: device.model,
    goal: '目标实单成本 50.00 元/单，目标出单量 100 单。'}, 401, '/api/analyze');
  await device.waitForDecision();
  const renewal = device.pauseRenewal();
  first();
  await renewal.entered;
  try { revokeDevice(center); }
  finally { renewal.release(); }
  await pending;
  assert.equal(device.inputs.length, 1);
  assert.ok(!('cards' in device.inputs[0]));
});

for (const history of [false, true]) {
  test('只读分析先独立判断，' + (history ? '按已验证经验复核并保留两轮预测' : '未开启历史辅助时保存独立预测且只调用一次'), async t => {
    const {device, center, cards, request, anonymous, initial} = await lab(t);
    const {roomId, accountId} = center;
    const goal = '目标实单成本 50.00 元/单，目标出单量 100 单。';
    const {roomToken} = initial.sessions.find(row => row.roomId === roomId);
    const current = await request({action: 'annotate', roomId, roomToken, updatedAt: 0, ...labels});
    const setting = current.settings.find(row => row.roomId === roomId);
    assert.equal(setting.history, false);
    if (history) await request({action: 'settings', roomId, roomToken: setting.roomToken,
      updatedAt: setting.updatedAt, history, trial: false});
    const assessment = {reason: 'stability', hold: estimates[0], chosen: estimates[1], review: 'next'};
    const answers = [{text: '按本场同期实单维持观察。' + accountId, assessment}];
    if (history) answers.push(reply({hold: false, cards: [{index: 1, use: true, reason: 'support'}],
      forecast: {hold: estimates[0], chosen: estimates[2], review: 'conditions'}}));
    const submit = () => device.post({roomId, accountIds: [accountId], model: device.model, goal}, 200, '/api/analyze');
    const result = await responses(device, submit, answers);
    const [original, compared] = device.inputs;
    assert.match(result.text, /按本场同期实单维持观察/u);
    assert.equal(result.text.includes('历史复核'), history);
    anonymous(result.text);
    assert.equal(original.经营目标, goal);
    assert.ok(original.当日广告明细.length);
    assert.ok(!JSON.stringify(original).includes('历史'));
    assert.ok(!('cards' in original));
    if (history) {
      assert.equal(compared.task, 'comparison');
      assert.equal(compared.context.action, 'observe');
      assert.equal(compared.cards.length, 1);
      assert.equal(compared.cards[0].support, 4);
      assert.deepEqual(compared.prior, assessment.chosen);
    }
    const {decisions, points} = await request({action: 'detail', roomId});
    assert.equal(decisions.length, 1);
    const [row] = decisions;
    assert.deepEqual([row.kind, row.action, row.phase, row.requestId], ['analysis', 'observe', 'observed', null]);
    assert.deepEqual(row.adopted, history ? [cards[0].id] : []);
    assert.equal(row.forecastSource, history ? 'comparison' : 'model');
    assert.deepEqual(row.originalForecast.chosen, assessment.chosen);
    assert.deepEqual(row.forecast.chosen, history ? estimates[2] : assessment.chosen);
    assert.ok(points.some(item => item.id === row.pointId));
    const snapshot = structuredClone(original);
    delete snapshot.经营目标;
    assert.deepEqual(JSON.parse(row.input), snapshot);
    anonymous([row.reason, row.input]);
    assert.deepEqual((await device.post({action: 'history', accountId}, 200, '/api/operation')).rows, []);
  });
}
