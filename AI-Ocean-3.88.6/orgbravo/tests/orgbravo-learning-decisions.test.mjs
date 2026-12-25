import assert from 'node:assert/strict';
import {createHmac, hash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createServer as socketServer} from 'node:net';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {text} from 'node:stream/consumers';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {createChatGPT} from '../src/dashboard/chatgpt.mjs';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {centerState} from '../src/orgbravo/client-center.mjs';
import {createLearning} from '../src/orgbravo/learning.mjs';
import {windowSamples} from '../src/orgbravo/learning-evidence.mjs';
import {createLearningStore} from '../src/orgbravo/learning-store.mjs';
import {createOcean} from '../src/orgbravo/ocean.mjs';
import {oceanPaths} from '../src/orgbravo/ocean-data.mjs';
import {roomPlan} from '../src/orgbravo/room-plan.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {orgbravoAppId as appId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';
import {startCreationCenter} from './orgbravo-creation-center-fixture.test.mjs';
import {startCreationDevice} from './orgbravo-creation-client-fixture.test.mjs';

const {accountId, host: {roomId, awemeId, name}} = demoAccounts[1];
const unit = '999107000000000002';
const project = '999105000000000002';
const task = '999109000000000002';
const goal = {targetOrders: 100, targetCostFen: 5000};
const assessment = {reason: 'risk', hold: {spendFen: 7200, orders: 4},
  chosen: {spendFen: 6300, orders: 3}, review: 'next'};
const managed = (d, edition, id) => d.post({action: 'start', model: d.model, roomId, accountId,
  ...goal, maxActions: 1, durationMinutes: 5, targets: [{edition, id, enable: false, pause: true}]}, 200, '/api/managed');
const taskRate = to => ({edition: 'task', id: task, rateLimit: {from: 25, to}});
const single = (d, target, expected) => d.post({action: 'start', model: d.model, roomId, accountId,
  ...goal, maxActions: 1, durationMinutes: 5, targets: [target]}, expected, '/api/managed');
const adjust = (d, to) => single(d, taskRate(to), 200);
const decisions = async d => (await d.post({action: 'detail', roomId}, 200, '/api/learning')).decisions;
const history = d => d.post({action: 'history', accountId}, 200, '/api/operation');
const status = async d => (await d.post({action: 'status'}, 200, '/api/managed')).sessions[0];
const overview = d => d.post({action: 'overview'}, 200, '/api/learning');

async function until(read, complete) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const row = await read();
    if (complete(row)) return row;
    if (Date.now() >= deadline) assert.fail('等待决策结束超时');
    await delay(20);
  }
}

async function device(t, center) {
  const d = await startCreationDevice(t, {centerUrl: center.url, token: center.token, now: center.now});
  const {settings} = await overview(d);
  assert.equal(settings.find(row => row.roomId === roomId)?.history, false);
  return d;
}

async function previewTemplate(d, f) {
  const scope = {roomId, accountId, edition: 'standard'};
  const {templateId, fingerprint} = f.template;
  const {preview} = await d.post({action: 'preview', ...scope, templateId, fingerprint, model: d.model, ...goal});
  return {...scope, requestId: preview.requestId};
}

function checkAssessment(row) {
  assert.equal(row.initialReason, '优先考虑后续消耗风险。');
  assert.ok(row.reason.includes(row.initialReason));
  assert.deepEqual(row.originalForecast, {hold: assessment.hold, chosen: assessment.chosen, review: '10 分钟后复核同期新增消耗与实单。'});
  assert.deepEqual(row.forecast, row.originalForecast);
  assert.equal(row.forecastSource, 'model');
}

test('独立托管判断保留维持和非法结果，模型仅收到本场匿名输入', async t => {
  const f = await startCreationCenter(t, {realTime: true});
  const d = await device(t, f);
  await managed(d, 'standard', project);
  await until(() => status(d), row => row.message === '本轮维持当前投放。');
  await d.post({action: 'stop', roomId, accountId}, 200, '/api/managed');
  await assist(d, f, 'pause', 'standard');
  d.setDecision({text: '{"action":"pause","index":2}'});
  await managed(d, 'standard', project);
  await until(() => status(d), row => row.state === 'error');
  assert.deepEqual((await history(d)).rows, []);
  assert.equal(d.inputs.length, 2);
  assert.ok(d.inputs.every(row => row.当日授权对象.length === 1 && row.当日授权对象[0].允许暂停));
  for (const value of [roomId, accountId, awemeId, project, '历史', f.token]) {
    assert.ok(!JSON.stringify(d.inputs).includes(value));
  }
  const rows = await decisions(d);
  assert.equal(rows.filter(row => row.kind === 'managed' && row.phase === 'hold' && row.action === 'hold').length, 1);
  assert.equal(rows.filter(row => row.kind === 'managed' && row.phase === 'failed').length, 1);
});

test('中心续租后核算和广告指标仍相同，复核后记录沿用判断且不重复请求模型', async t => {
  const at = Date.UTC(2026, 11, 12, 2), elapsedMs = 14_400_000;
  const source = await startDemoSources({now: () => at, openedAt: at - elapsedMs, standalone: true});
  t.after(() => source.close());
  const f = await startCreationCenter(t, {at, realTime: true, elapsedMs, policy: false});
  f.settings.ocean = source.ocean;
  await f.restart();
  const d = await device(t, f);
  await d.post({action: 'start', model: d.model, roomId, accountId, targetCostFen: 5000, targetOrders: 1000,
    maxActions: 1, durationMinutes: 5, targets: [{edition: 'standard', id: project, enable: false, pause: true}]}, 200, '/api/managed');
  await until(() => status(d), row => row.message === '本轮维持当前投放。');
  const lease = f.app.db.prepare('SELECT renewedAt FROM td_managed_lease WHERE accountId=? AND leaseUntil IS NOT NULL');
  for (let step = 0; step < 4; step++) {
    f.advance(30_000);
    const moved = f.now();
    await f.app.center.tick();
    await until(() => lease.get(accountId), row => row?.renewedAt >= moved);
    await delay(50);
  }
  const unchanged = await until(() => status(d), row =>
    row.message === '已复核本场数据和广告状态，读数未变化，维持当前投放，跳过本轮模型分析。');
  assert.equal(unchanged.state, 'running');
  assert.equal(unchanged.actions, 0);
  assert.ok(unchanged.nextAt > f.now());
  await d.post({action: 'stop', roomId, accountId}, 200, '/api/managed');
  assert.deepEqual((await decisions(d)).filter(row => row.kind === 'managed').map(row => row.phase).sort(), ['hold', 'skipped']);
  assert.equal(d.inputs.length, 1);
});

test('创建的维持、越权、待核和重启后独立复核按原请求记录，不重复创建', async t => {
  const f = await startCreationCenter(t, {realTime: true});
  const d = await device(t, f);
  async function run(choice, state) {
    d.setDecision(choice);
    const ref = await previewTemplate(d, f);
    await d.post({action: 'start', ...ref, confirm: true});
    const result = await until(() => d.post({action: 'status', ...ref}), row => row.state !== 'running');
    assert.equal(result.state, state);
    const rows = (await decisions(d)).filter(row => row.kind === 'creation' && row.requestId === ref.requestId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].phase, state === 'pending' ? 'unconfirmed' : state);
    return ref;
  }
  await run('hold', 'hold');
  await run({text: '{"action":"create","index":1,"enabled":true}'}, 'failed');
  assert.deepEqual(f.rows(), []);
  f.state.pending = true;
  const ref = await run({text: '{"action":"create","index":1}', assessment}, 'pending');
  assert.equal(d.inputs.length, 3);
  await d.restart();
  f.state.pending = false;
  const verified = await d.post({action: 'review', ...ref});
  assert.equal(verified.state, 'verified');
  assert.equal(verified.enabled, false);
  assert.equal(verified.projectId, f.rows()[0].id);
  await d.post({action: 'list', roomId, accountId, edition: 'standard'});
  const rows = (await decisions(d)).filter(row => row.requestId === ref.requestId);
  assert.deepEqual(rows.map(row => [row.kind, row.action, row.phase]), [['creation', 'create', 'verified']]);
  checkAssessment(rows[0]);
  assert.equal(f.state.calls.filter(key => key === 'createLayer').length, 1);
});

test('模板创建在原请求内记录模型预测，评估夹带操作或原判断越权均拒绝', async t => {
  const f = await startCreationCenter(t, {realTime: true});
  const d = await device(t, f);
  for (const [index, value] of [[1, {...assessment, enabled: true}], [2, assessment], [1, assessment]]) {
    const valid = index === 1 && value === assessment;
    d.setDecision({text: JSON.stringify({action: 'create', index}), assessment: value});
    const ref = await previewTemplate(d, f);
    await d.post({action: 'start', ...ref, confirm: true});
    const result = await until(() => d.post({action: 'status', ...ref}), row => row.state !== 'running');
    assert.equal(result.state, valid ? 'verified' : 'failed');
    const row = (await decisions(d)).find(record => record.requestId === ref.requestId);
    assert.equal(row.phase, result.state);
    if (valid) checkAssessment(row);
    assert.equal(f.rows().length, Number(valid));
  }
  assert.equal(d.inputs.length, 3);
});

function checkUnattributed(row) {
  assert.equal(row.phase, 'unconfirmed');
  assert.equal(row.attribution, 'unknown');
  assert.equal(row.targetVerified, true);
  assert.equal(row.sourceUnknown, true);
}

async function promotionDesk(t, disconnect, paused) {
  const directory = await mkdtemp(join(tmpdir(), 'td-learning-'));
  const origin = Date.now(), startedAt = Date.UTC(2026, 11, 12, 2);
  const now = () => startedAt + Date.now() - origin;
  const source = await startDemoSources({now, openedAt: startedAt - 600_000, standalone: true});
  const inventory = new DatabaseSync(join(directory, 'promotion.sqlite'));
  inventory.exec('CREATE TABLE changes(accountId TEXT, unit TEXT, status TEXT) STRICT');
  inventory.exec('CREATE TABLE rates(rate INTEGER CHECK(rate BETWEEN 5 AND 50)) STRICT');
  const rates = () => inventory.prepare('SELECT rate FROM rates ORDER BY rowid').all().map(row => row.rate);
  const latest = inventory.prepare('SELECT status FROM changes WHERE accountId=? AND unit=? ORDER BY rowid DESC LIMIT 1');
  const save = inventory.prepare('INSERT INTO changes VALUES (?,?,?)');
  if (paused) save.run(accountId, unit, 'DISABLE');
  const requested = paused ? 'ENABLE' : 'DISABLE';
  const access = randomUUID(), token = randomUUID();
  const socketPath = join(directory, 'broker.sock');
  const broker = socketServer(socket => socket.end(JSON.stringify({
    app_id: appId, access_token: access, access_token_expires_at: now() + 600_000,
  })));
  const platform = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.headers['access-token'] !== access) return res.writeHead(403).end();
    const body = JSON.parse(await text(req), (key, value, ctx) => key.endsWith('_id') ? ctx.source : value);
    if (req.url === '/open_api/v3.0/oc_project/tools_audience/update/') {
      const rate = body.delivery_setting?.cpa_bid_rate;
      if (body.advertiser_id !== accountId || body.schedule_id !== task || !Number.isSafeInteger(rate) ||
          rate < 5 || rate > 50) return res.writeHead(400).end();
      const result = inventory.prepare('INSERT INTO rates VALUES (?)').run(rate);
      return res.end(JSON.stringify({code: 0, request_id: String(result.lastInsertRowid), data: {}}));
    }
    if (req.url !== '/open_api/v3.0/promotion/status/update/') return res.writeHead(403).end();
    if (body.advertiser_id !== accountId || body.data.length !== 1 ||
        body.data[0].promotion_id !== unit || body.data[0].opt_status !== requested) return res.writeHead(400).end();
    const result = save.run(accountId, unit, body.data[0].opt_status);
    if (disconnect) return res.destroy();
    res.end(JSON.stringify({code: 0, request_id: String(result.lastInsertRowid), data: {promotion_ids: [JSON.rawJSON(unit)]}}));
  });
  let center;
  t.after(async () => {
    await center?.close();
    await source.close();
    await Promise.all([platform, broker].map(service => new Promise(resolve => service.close(resolve))));
    inventory.close();
    await rm(directory, {recursive: true, force: true});
  });
  await once(broker.listen(socketPath), 'listening');
  await once(platform.listen(0, '127.0.0.1'), 'listening');
  const write = createLoopbackWriter({appId, socketPath, port: platform.address().port, now});
  const ocean = createOcean({async get(path, params, signal) {
    const url = new URL('/' + path, source.url);
    url.searchParams.set('params', JSON.stringify(params));
    const data = await (await fetch(url, {redirect: 'error', signal})).json();
    if (path === oceanPaths.standard) {
      for (const row of data.list) if (row.project_id === project) row.budget_mode = 'BUDGET_MODE_DAY';
    }
    if (path === oceanPaths.audience) {
      for (const row of data.list) {
        if (row.schedule_id !== task) continue;
        const rate = rates().at(-1) ?? 25;
        row.budget_mode = 'BUDGET_MODE_SET';
        row.delivery_setting = {setting_type: 'RATIO', cpa_bid_rate: rate + '%', cpa_bid: (38 * (100 + rate) / 100).toFixed(2)};
      }
    }
    if (path === oceanPaths.marketing) {
      for (const row of data.list) {
        const saved = latest.get(row.advertiser_id, row.promotion_id);
        if (saved) row.opt_status = saved.status;
      }
    }
    return data;
  }});
  const devices = [{id: 'operator', tokenHash: hash('sha256', token), accountIds: [accountId], controlAccountIds: [accountId]}];
  center = await startCenter({directory: join(directory, 'center'), devices, now, ocean, write, orders: source.orders,
    orderNames: {[awemeId]: name}, collectionAccountIds: [accountId], intervalMs: 3_600_000});
  await center.center.tick();
  const d = await startCreationDevice(t, {centerUrl: center.url, token, now});
  const changes = () => inventory.prepare('SELECT COUNT(*) total FROM changes WHERE status=?').get(requested).total;
  return {d, changes, rates, url: center.url, token, db: center.db, now,
    revoke: () => center.replaceDevices([{...devices[0], controlAccountIds: []}])};
}

for (const valid of [true, false]) {
  test(valid ? '托管首轮同时记录模型理由和两个方案的预测' : '预测含未授权字段时阻止托管写入', async t => {
    const {d, changes} = await promotionDesk(t, false, false);
    const value = valid ? assessment : {...assessment, chosen: {...assessment.chosen, id: unit}};
    d.setDecision({text: '{"action":"pause","index":1}', assessment: value});
    await managed(d, 'marketing', unit);
    const result = await until(() => status(d), row => row.state !== 'running');
    assert.equal(result.state, valid ? 'stopped' : 'error', result.message);
    const row = (await decisions(d)).find(record => record.kind === 'managed');
    if (valid) {
      checkUnattributed(row);
      checkAssessment(row);
    } else assert.equal(row.phase, 'failed');
    assert.equal(changes(), Number(valid));
    assert.equal(d.inputs.length, 1);
  });
}

for (const lost of [false, true]) {
  test('托管暂停的原请求号与中心独立回读一致，' + (lost ? '断线后复核' : '直接核实'), async t => {
    const {d, changes} = await promotionDesk(t, lost, false);
    d.setDecision({text: '{"action":"pause","index":1}', assessment});
    await managed(d, 'marketing', unit);
    const result = await until(() => status(d), row => row.state !== 'running');
    assert.equal(result.state, lost ? 'error' : 'stopped', result.message);
    assert.equal(changes(), 1);
    const rows = (await decisions(d)).filter(row => row.kind === 'managed');
    assert.deepEqual(rows.map(row => [row.action, row.phase]), [['pause', 'unconfirmed']]);
    if (!lost) checkUnattributed(rows[0]);
    else assert.notEqual(rows[0].targetVerified, true);
    const {requestId} = rows[0];
    assert.equal((await history(d)).rows[0].requestId, requestId);
    await d.restart();
    const reviewed = await d.post({action: 'review', requestId}, 200, '/api/operation');
    assert.equal(reviewed.state, 'verified');
    assert.equal(reviewed.attribution, 'unknown');
    const verified = (await decisions(d)).filter(row => row.requestId === requestId);
    assert.deepEqual(verified.map(row => [row.kind, row.phase]), [['managed', 'unconfirmed']]);
    checkUnattributed(verified[0]);
    checkAssessment(verified[0]);
    assert.equal(changes(), 1);
    assert.equal(d.inputs.length, 1);
  });
}

for (const lost of [false, true]) {
  test('人工干预只按原请求登记一次，' + (lost ? '断线后复核' : '直接核实'), async t => {
    const {d, changes} = await promotionDesk(t, lost, false);
    const operation = body => d.post(body, 200, '/api/operation');
    const target = {accountId, roomId, edition: 'marketing', id: unit, enabled: false};
    const {requestId} = await operation({action: 'prepare', target});
    assert.equal(changes(), 0);
    const confirmed = await operation({action: 'confirm', requestId, confirmParentId: null});
    assert.equal(confirmed.state, lost ? 'pending' : 'verified');
    const detail = await d.post({action: 'detail', roomId}, 200, '/api/learning');
    assert.equal(detail.session.manual, true);
    assert.equal(detail.decisions.find(row => row.requestId === requestId).phase, lost ? 'unconfirmed' : 'verified');
    await history(d);
    await operation({action: 'review', requestId});
    const rows = (await decisions(d)).filter(row => row.requestId === requestId);
    assert.deepEqual(rows.map(row => [row.kind, row.action, row.phase]), [['manual', 'pause', 'verified']]);
    assert.equal(changes(), 1);
    assert.deepEqual(d.inputs, []);
  });
}

function learningScope(d, center) {
  assert.equal(dirname(d.directory), tmpdir());
  assert.match(basename(d.directory), /^td-create-client-/u);
  assert.equal(new URL(center.url).hostname, '127.0.0.1');
  return createHmac('sha256', center.token)
    .update(JSON.stringify(['orgbravo', '2.0', 'learning', new URL(center.url).href])).digest('hex');
}

function historicalWindows(d, center, action, edition, rateDelta) {
  const scope = learningScope(d, center);
  const db = new DatabaseSync(join(d.directory, 'learning.sqlite'));
  const cardId = randomUUID();
  try {
    const store = createLearningStore({db, scope});
    const current = store.get('session', roomId);
    const {anchorId, binding, accountIds} = current;
    const condition = {binding, accountId: action === 'observe' ? null : accountId, edition, action,
      ...(action === 'adjust' && {rateDelta}), stage: 'opening', band: 'within', ...goal,
      product: '', promotion: false};
    store.transaction(() => {
      for (let day = 5; day > 0; day--) {
        const prior = String(BigInt(roomId) + BigInt(100 + day));
        const startedAt = current.startedAt - day * 86_400_000;
        const through = startedAt + 600_000, endedAt = through + 600_000, at = endedAt + 900_000;
        const scope = {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed'};
        const point = {...condition, ...scope, roomId: prior, id: randomUUID(), startedAt, through, at: through, spendFen: 4800, orders: 2};
        const live = {...current, ...goal, ...scope,
          roomId: prior, startedAt, firstSeenAt: through, evidenceAt: through,
          observedAt: through, ordersAt: through, sessionSpendFen: point.spendFen, orderCount: point.orders,
          paired: {firstAt: through, through, spendFen: point.spendFen, orderCount: point.orders, unmatchedSpendFen: 0}};
        const session = {...live, status: 'END', endedAt, observedAt: at, ordersAt: at, evidenceAt: at, mature: true,
          sessionSpendFen: 9700, orderCount: 4,
          paired: {firstAt: endedAt, through: endedAt, spendFen: 9700, orderCount: 4, unmatchedSpendFen: 0}};
        store.append('session', prior, session, at);
        if (day === 5) {
          store.append('card', cardId, {id: cardId, version: 1, origin: 'manual', mode: 'auto', sourceRoomId: prior,
            createdAt: at, updatedAt: at, text: '隔离场次经验原文', condition, stance: 'within', anchorId, awemeId, accountIds}, at);
          continue;
        }
        const decisions = action === 'adjust' ? [{kind: 'managed', phase: 'verified', pointId: point.id, at: through,
          accountId, edition, action, previous: 25, next: 25 + rateDelta}] : [];
        const [sample] = windowSamples({session, facts: [live, session], points: [point], decisions, at});
        assert.ok(sample.mature && !sample.confounded);
        store.append('sample', sample.id, sample, at);
      }
    });
    return cardId;
  } finally { db.close(); }
}

async function assist(d, center, action, edition, rateDelta) {
  await overview(d);
  const cardId = historicalWindows(d, center, action, edition, rateDelta);
  const {settings, cards} = await overview(d);
  assert.equal(cards.find(card => card.id === cardId)?.eligible, true);
  const {updatedAt, roomToken} = settings.find(row => row.roomId === roomId);
  await d.post({action: 'settings', roomId, roomToken, history: true, trial: false, updatedAt}, 200, '/api/learning');
  return cardId;
}

for (const [title, input] of [
  ['只读分析明确填写自由文本目标时保留初判，本轮不沿用已登记目标或历史经验', {goal: '本轮控制在每单 5 元，争取 40 单'}],
  ['旧版只读分析省略目标时仍可按已登记目标复核', {}],
]) {
  test(title, async t => {
    const center = await startCreationCenter(t, {realTime: true, disabled: true});
    const d = await device(t, center);
    const id = await assist(d, center, 'observe', 'room');
    await d.post({action: 'save', roomId, ...goal}, 200, '/api/personal');
    const review = !input.goal;
    const release = review && d.pauseDecision();
    d.setDecision({text: '按本场同期实单维持观察。', assessment});
    const pending = d.post({roomId, accountIds: [accountId], model: d.model, ...input}, 200, '/api/analyze');
    if (review) {
      await d.waitForDecision();
      d.setDecision({text: JSON.stringify({hold: false, cards: [{index: 1, use: true, reason: 'support'}],
        forecast: {hold: null, chosen: null, review: 'next'}})});
      release();
    }
    const result = await pending;
    assert.match(result.text, /按本场同期实单维持观察/u);
    assert.equal(result.text.includes('历史复核'), review);
    assert.equal(d.inputs[0].经营目标, input.goal ?? null);
    assert.equal(d.inputs.length, review ? 2 : 1);
    const {session, decisions: [row]} = await d.post({action: 'detail', roomId}, 200, '/api/learning');
    assert.deepEqual([session.targetCostFen, session.targetOrders], [goal.targetCostFen, goal.targetOrders]);
    assert.deepEqual([row.targetCostFen, row.targetOrders], review ? [goal.targetCostFen, goal.targetOrders] : [null, null]);
    assert.equal(row.forecastSource, review ? 'comparison' : 'model');
    assert.deepEqual(row.adopted, review ? [id] : []);
    if (!review) {
      assert.match(row.comparison, /未引用历史/u);
      assert.deepEqual(row.forecast, row.originalForecast);
      assert.equal(row.pointId, null);
      assert.deepEqual(row.offered, []);
      assert.equal(row.operatorReference, undefined);
      assert.ok(!row.input.includes(input.goal));
    }
  });
}

function comparisonAnswer(hold) {
  return {text: JSON.stringify({hold, cards: [{index: 1, use: true, reason: 'support'}],
    forecast: {hold: null, chosen: null, review: 'next'}})};
}

function checkComparison(shown) {
  assert.equal(shown.task, 'comparison');
  assert.equal(shown.cards.length, 1);
  assert.equal(shown.cards[0].support, 4);
  for (const value of [roomId, accountId, awemeId, '隔离场次经验原文']) {
    assert.ok(!JSON.stringify(shown).includes(value));
  }
}

async function compare(d, launch, choice, hold, during) {
  d.setDecision(choice);
  const first = d.pauseDecision();
  const ref = await launch();
  const original = await d.waitForDecision();
  assert.ok(!('cards' in original));
  d.setDecision(comparisonAnswer(hold));
  const release = during && d.pauseDecision();
  first();
  const shown = await d.waitForDecision(2);
  try { await during?.(); }
  finally { release?.(); }
  checkComparison(shown);
  return ref;
}

for (const [action, hold, expected, title] of [
  ['create', true, 'hold', '历史辅助将创建转为维持，不向中心提交'],
  ['create', false, 'verified', '历史辅助保留创建，只发布一次关闭广告'],
  ['hold', false, 'hold', '独立判断维持，历史辅助不能新增创建动作'],
]) {
  test(title, async t => {
    const f = await startCreationCenter(t, {realTime: true});
    const d = await device(t, f);
    const cardId = await assist(d, f, action, 'standard');
    const ref = await previewTemplate(d, f);
    await compare(d, () => d.post({action: 'start', ...ref, confirm: true}), action, hold);
    const result = await until(() => d.post({action: 'status', ...ref}), row => row.state !== 'running');
    assert.equal(result.state, expected);
    assert.equal(f.rows().length, Number(expected === 'verified'));
    assert.ok(f.rows().every(row => row.enabled === 0));
    const row = (await decisions(d)).find(entry => entry.requestId === ref.requestId);
    assert.equal(row.initialAction, action);
    assert.equal(row.action, expected === 'hold' ? 'hold' : 'create');
    assert.deepEqual(row.adopted, [cardId]);
    assert.equal(d.inputs.length, 2);
  });
}

test('已匹配暂停经验时只请求首判，保留两种预测并独立核实暂停', async t => {
  const center = await promotionDesk(t, false, false);
  const {d, changes} = center;
  await assist(d, center, 'pause', 'marketing');
  d.setDecision({text: '{"action":"pause","index":1}', assessment});
  await managed(d, 'marketing', unit);
  const result = await until(() => status(d), row => row.state !== 'running');
  assert.equal(result.state, 'stopped', result.message);
  const row = (await decisions(d)).find(entry => entry.kind === 'managed');
  assert.deepEqual([row.initialAction, row.action, row.phase, row.targetId], ['pause', 'pause', 'unconfirmed', unit]);
  checkUnattributed(row);
  checkAssessment(row);
  assert.deepEqual(row.offered, []);
  assert.deepEqual(row.adopted, []);
  assert.match(row.comparison, /不.*历史复核/u);
  assert.equal(changes(), 1);
  assert.equal(d.inputs.length, 1);
});

test('开启历史辅助后经验与原动作不匹配，评估缺项仍执行已核验的暂停', async t => {
  const center = await promotionDesk(t, false, false);
  const {d, changes} = center;
  await assist(d, center, 'enable', 'marketing');
  d.setDecision({text: '{"action":"pause","index":1}', assessment: {reason: 'risk', hold: null, chosen: null}});
  await managed(d, 'marketing', unit);
  const result = await until(() => status(d), row => row.state !== 'running');
  assert.equal(result.state, 'stopped', result.message);
  const row = (await decisions(d)).find(entry => entry.kind === 'managed');
  assert.deepEqual([row.initialAction, row.action, row.phase], ['pause', 'pause', 'unconfirmed']);
  checkUnattributed(row);
  assert.equal(row.originalForecast, null);
  assert.deepEqual(row.offered, []);
  assert.equal(d.inputs.length, 1);
  assert.equal(changes(), 1);
});

test('已匹配下调经验时跳过复核，预测格式异常不阻断单次下调，记录实际幅度', async t => {
  const center = await promotionDesk(t, false, false);
  const {d, rates} = center;
  await assist(d, center, 'adjust', 'task', -3);
  d.setDecision({text: '{"action":"adjust","index":1}', assessment: {...assessment, chosen: {spendFen: 500, orders: '2'}}});
  await adjust(d, 22);
  const result = await until(() => status(d), row => row.state !== 'running');
  assert.equal(result.state, 'stopped', result.message);
  const {decisions, points} = await d.post({action: 'detail', roomId}, 200, '/api/learning');
  const row = decisions.find(entry => entry.kind === 'managed');
  assert.deepEqual([row.action, row.phase, row.previous, row.next], ['adjust', 'unconfirmed', 25, 22]);
  checkUnattributed(row);
  assert.equal(points.find(point => point.id === row.pointId).rateDelta, -3);
  assert.equal(row.originalForecast, null);
  assert.deepEqual(row.offered, []);
  assert.deepEqual(rates(), [22]);
  assert.equal(d.inputs.length, 1);
});

test('暂停首判在途时撤回本户调控权限，不复核历史也必须拒绝提交', async t => {
  const center = await promotionDesk(t, false, false);
  const {d, changes, db} = center;
  const lease = () => db.prepare('SELECT leaseUntil FROM td_managed_lease WHERE accountId=? AND roomId=?').get(accountId, roomId);
  const sessions = () => d.post({action: 'status'}, 200, '/api/managed');
  await assist(d, center, 'pause', 'marketing');
  d.setDecision({text: '{"action":"pause","index":1}', assessment: {reason: 'risk'}});
  const release = d.pauseDecision();
  try {
    await managed(d, 'marketing', unit);
    await d.waitForDecision();
    const running = await status(d);
    assert.equal(running.state, 'running');
    assert.equal(running.actions, 0);
    assert.ok(lease().leaseUntil);
    center.revoke();
  } finally { release(); }
  assert.deepEqual(await sessions(), {ok: true, sessions: []});
  await until(lease, row => row.leaseUntil === null);
  assert.deepEqual(await decisions(d), []);
  const denied = await d.post({action: 'history', accountId}, 403, '/api/operation');
  assert.deepEqual(Object.keys(denied), ['error']);
  await d.restart();
  assert.deepEqual(await sessions(), {ok: true, sessions: []});
  assert.deepEqual(await decisions(d), []);
  const local = new DatabaseSync(join(d.directory, 'learning.sqlite'));
  try {
    const store = createLearningStore({db: local, scope: learningScope(d, center)});
    const rows = store.list('decision', {roomId});
    assert.deepEqual(rows.map(row => [row.kind, row.phase, row.requestId]), [['managed', 'failed', null]]);
  } finally { local.close(); }
  assert.equal(db.prepare('SELECT count(*) n FROM td_control_receipt').get().n, 0);
  assert.equal(d.inputs.length, 1);
  assert.equal(changes(), 0);
});

async function noGrowthWrites({d, db, changes, rates}) {
  assert.deepEqual((await history(d)).rows, []);
  assert.equal(db.prepare('SELECT count(*) n FROM td_control_receipt').get().n, 0);
  assert.equal(changes(), 0);
  assert.deepEqual(rates(), []);
}

test('单户开启和上调在请求模型或占用中心租约前均被拒绝', async t => {
  const center = await promotionDesk(t, false, true);
  const {d, db} = center;
  for (const target of [{edition: 'marketing', id: unit, enable: true, pause: false}, taskRate(28)]) {
    const result = await single(d, target, 409);
    assert.match(result.error, /单户托管.*整场放量授权/u);
    assert.deepEqual((await d.post({action: 'status'}, 200, '/api/managed')).sessions, []);
    assert.deepEqual(d.inputs, []);
    assert.deepEqual(await decisions(d), []);
    await noGrowthWrites(center);
    assert.equal(db.prepare('SELECT count(*) n FROM td_managed_lease').get().n, 0);
  }
});

async function replayGrowth(center, choice, hold) {
  const {d, token, now} = center;
  const scope = learningScope(d, center);
  const signal = AbortSignal.timeout(10_000);
  const view = await centerState({url: new URL(center.url), token}, signal, accountId);
  const room = view.rooms.find(row => row.roomId === roomId);
  assert.deepEqual([room.orderScope, room.spendScope, room.spendCoverage], ['anchorRoom', 'selectedAccounts', 'confirmed']);
  const {detail} = view.accounts.find(row => row.accountId === accountId);
  const grant = {roomId, accountIds: [accountId], model: d.model, ...goal};
  const plan = roomPlan(view, grant, now(), []);
  const db = openPrivateDb(d.directory, 'learning.sqlite');
  const chat = createChatGPT({directory: d.directory, now, fetch: d.chatFetch});
  try {
    const service = createLearning({db, scope, now, demo: false});
    service.observe(view);
    const ticket = service.begin({...grant, room, kind: 'managed', accountId: null, edition: 'mixed', input: plan.input});
    assert.ok(ticket);
    await chat.models({signal});
    d.setDecision(choice);
    const raw = await chat.analyze({model: d.model, instructions: ticket.instructions(plan.instructions),
      input: ticket.managedInput, signal});
    assert.ok(!('cards' in d.inputs.at(-1)));
    assert.deepEqual(raw, choice);
    const {action, index} = JSON.parse(raw.text);
    const original = action === 'adjust' ? {edition: 'task', id: task, previous: 25, next: 28} :
      {edition: 'marketing', id: unit, previous: false, next: true};
    const actual = action === 'adjust' ? detail.tasks.find(row => row.id === task).rate :
      detail.marketing.find(row => row.id === unit).enabled;
    assert.equal(actual, original.previous);
    const event = {...original, accountId, action, index};
    assert.throws(() => plan.decide({text: raw.text}), {status: 409});
    try {
      ticket.primary(raw, event);
      d.setDecision(comparisonAnswer(hold));
      const ask = ({instructions, input, signal, requireCurrent}) => chat.analyze({
        model: d.model, instructions, input, signal, beforeSend: requireCurrent});
      const review = await ticket.compare({...event, ask, signal});
      ticket.checkComparison();
      assert.deepEqual(review, {hold: true});
      ticket.record({action: 'hold', phase: 'hold', edition: 'mixed', reason: ticket.explanation()});
    } catch (error) {
      ticket.record({...event, phase: 'failed', reason: error.message});
      throw error;
    }
  } finally {
    chat.close();
    db.close();
  }
}

async function verifyRoomDecision(d, choice, expected) {
  const prior = d.inputs.length;
  d.setDecision(choice);
  await d.post({action: 'start', roomId, accountIds: [accountId], model: d.model, ...goal}, 200, '/api/managed');
  const result = await until(() => status(d), row => row.state !== 'running' || row.message === '本轮维持整个直播间的当前投放。');
  assert.equal(result.state, expected, result.message);
  assert.equal(result.actions, 0);
  assert.equal(d.inputs.length, prior + 1);
  if (expected === 'error') assert.match(result.message, /超出本场可执行范围/u);
  if (expected === 'running') await d.post({action: 'stop', roomId, runId: result.runId}, 200, '/api/modes');
}

test('上调和开启仍拒绝缺损评估，不能套用暂停或下调的容错处理', async t => {
  const center = await promotionDesk(t, false, true);
  const {d} = center;
  const choices = ['enable', 'adjust'].map(action => ({text: JSON.stringify({action, index: 1}), assessment: {reason: 'risk'}}));
  for (const choice of choices) {
    await assert.rejects(replayGrowth(center, choice, true), /经验复核或复盘数据无效/u);
    const row = (await decisions(d)).find(row => row.action === JSON.parse(choice.text).action);
    assert.deepEqual([row.phase, row.requestId, row.originalForecast], ['failed', null, null]);
    await noGrowthWrites(center);
  }
  assert.equal(d.inputs.length, 2);
  for (const choice of choices) await verifyRoomDecision(d, choice, 'error');
  await noGrowthWrites(center);
});

test('匹配上调经验后仅发送有符号的百分点数，复核改维持时移除调幅条件', async t => {
  const center = await promotionDesk(t, false, false);
  const {d} = center;
  const id = await assist(d, center, 'adjust', 'task', 3);
  await replayGrowth(center, {text: '{"action":"adjust","index":1}', assessment}, true);
  checkComparison(d.inputs[1]);
  const {decisions, points} = await d.post({action: 'detail', roomId}, 200, '/api/learning');
  const row = decisions.find(entry => entry.kind === 'managed');
  assert.deepEqual([row.initialAction, row.action, row.phase], ['adjust', 'hold', 'hold']);
  assert.equal(d.inputs[1].context.rateDelta, 3);
  assert.equal(Object.hasOwn(points.find(point => point.id === row.pointId), 'rateDelta'), false);
  assert.deepEqual(row.adopted, [id]);
  assert.equal(d.inputs.length, 2);
  await verifyRoomDecision(d, 'hold', 'running');
  await noGrowthWrites(center);
});

test('历史比较返回非法动作时拒绝提交，保留首轮原判断', async t => {
  const center = await promotionDesk(t, false, true);
  const {d} = center;
  await assist(d, center, 'enable', 'marketing');
  await assert.rejects(replayGrowth(center, {text: '{"action":"enable","index":1}'}, 'enable'), /经验复核或复盘数据无效/u);
  assert.equal(d.inputs.length, 2);
  checkComparison(d.inputs[1]);
  const row = (await decisions(d)).find(entry => entry.kind === 'managed');
  assert.deepEqual([row.initialAction, row.phase, row.requestId], ['enable', 'failed', null]);
  assert.deepEqual(row.adopted, []);
  await verifyRoomDecision(d, {text: '{"action":"enable","index":1}'}, 'error');
  await noGrowthWrites(center);
});

test('历史复核将托管开启转为维持，不占用操作次数或发送请求', async t => {
  const center = await promotionDesk(t, false, true);
  const {d} = center;
  const id = await assist(d, center, 'enable', 'marketing');
  await replayGrowth(center, {text: '{"action":"enable","index":1}', assessment}, true);
  assert.equal(d.inputs.length, 2);
  checkComparison(d.inputs[1]);
  const row = (await decisions(d)).find(entry => entry.kind === 'managed');
  assert.deepEqual([row.initialAction, row.action, row.phase, row.targetId], ['enable', 'hold', 'hold', null]);
  assert.equal(row.forecastSource, 'comparison');
  assert.deepEqual(row.originalForecast.chosen, assessment.chosen);
  assert.deepEqual(d.inputs[1].prior, assessment.chosen);
  assert.deepEqual(row.adopted, [id]);
  await verifyRoomDecision(d, 'hold', 'running');
  await noGrowthWrites(center);
});

for (const authorization of ['创建', '历史辅助']) {
  test('历史复核在途时撤销' + authorization + '授权，模型即使保留原判断也不能提交', async t => {
    const f = await startCreationCenter(t, {realTime: true});
    const d = await device(t, f);
    await assist(d, f, 'create', 'standard');
    const ref = await previewTemplate(d, f);
    await compare(d, () => d.post({action: 'start', ...ref, confirm: true}), 'create', false, async () => {
      if (authorization === '创建') {
        f.app.replaceDevices(f.devices, null, {adminDeviceIds: ['admin'], stopLossAccountIds: [], creationGrants: []});
      } else {
        const {updatedAt, roomToken} = (await overview(d)).settings.find(row => row.roomId === roomId);
        await d.post({action: 'settings', roomId, roomToken, history: false, updatedAt}, 200, '/api/learning');
        const interrupted = await until(() => d.post({action: 'status', ...ref}), row => row.state !== 'running');
        assert.equal(interrupted.state, 'failed');
      }
    });
    const result = await until(() => d.post({action: 'status', ...ref}), row => row.state !== 'running');
    assert.equal(result.state, 'failed');
    assert.equal(result.sentAt, null);
    assert.equal((await decisions(d)).find(row => row.requestId === ref.requestId).phase, 'failed');
    assert.deepEqual(f.rows(), []);
  });
}

async function revokeHistory(d) {
  const peer = await d.open();
  try {
    const {settings} = await d.post({action: 'overview'}, 200, '/api/learning', peer.url);
    const {updatedAt, roomToken} = settings.find(row => row.roomId === roomId);
    const changed = await d.post({action: 'settings', roomId, roomToken, history: false, updatedAt}, 200, '/api/learning', peer.url);
    assert.equal(changed.settings.find(row => row.roomId === roomId).history, false);
  } finally { await peer.close(); }
}

for (const [creation, revoke, title] of [
  [true, true, '创建复核等待凭据续期时另一工作台撤权，不再发送历史'],
  [false, true, '托管复核等待凭据续期时另一工作台撤权，不再发送历史'],
  [true, false, '凭据正常轮换且历史授权有效，创建复核只发一次并可建议维持'],
]) {
  test(title, {timeout: 15_000}, async t => {
    const f = await startCreationCenter(t, {realTime: true});
    const d = await device(t, f);
    const action = creation ? 'create' : 'hold';
    await assist(d, f, action, 'standard');
    const ref = creation && await previewTemplate(d, f);
    const first = d.pauseDecision();
    d.setDecision(action);
    if (creation) await d.post({action: 'start', ...ref, confirm: true});
    else await managed(d, 'standard', project);
    await d.waitForDecision();
    const renewal = d.pauseRenewal();
    d.setDecision({text: JSON.stringify({hold: true, cards: [{index: 1, use: true, reason: 'support'}],
      forecast: {hold: null, chosen: null, review: 'next'}})});
    first();
    await renewal.entered;
    try {
      if (revoke) await revokeHistory(d);
    } finally { renewal.release(); }
    const read = creation ? () => d.post({action: 'status', ...ref}) : () => status(d);
    const result = await until(read, row => row.state !== 'running');
    assert.equal(result.state, !revoke ? 'hold' : creation ? 'failed' : 'error');
    if (creation) assert.equal(result.sentAt, null);
    else assert.equal(result.actions, 0);
    assert.deepEqual(f.rows(), []);
    assert.equal(d.inputs.length, revoke ? 1 : 2);
    assert.ok(!('cards' in d.inputs[0]));
    if (!revoke) assert.equal(d.inputs[1].task, 'comparison');
  });
}
