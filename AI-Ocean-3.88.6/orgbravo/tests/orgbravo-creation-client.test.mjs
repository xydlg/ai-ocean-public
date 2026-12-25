import assert from 'node:assert/strict';
import {once} from 'node:events';
import {stat} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {centerConnection, deviceScope} from '../src/orgbravo/client-config.mjs';
import {creationReceipt} from '../src/orgbravo/creation-client-policy.mjs';
import {openCreationStore} from '../src/orgbravo/creation-client-store.mjs';
import {devicePrincipal} from '../src/orgbravo/server-config.mjs';
import {startCreationCenter} from './orgbravo-creation-center-fixture.test.mjs';
import {startCreationDevice} from './orgbravo-creation-client-fixture.test.mjs';

async function relay(t, url) {
  const network = {commands: [], errors: []};
  const server = createServer((req, res) => forward(req, res).catch(error => {
    network.errors.push(error);
    res.destroy();
  })).listen(0, '127.0.0.1');
  async function forward(req, res) {
    assert.ok(['/api/control', '/api/state'].includes(req.url));
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length && JSON.parse(Buffer.concat(chunks).toString());
    if (body) network.commands.push(body);
    if (network.dropBefore && body.operation === 'create') return res.destroy();
    if (network.nextSummary && req.url === '/api/state' && req.headers['x-orgbravo-detail'] === 'summary') {
      const gate = network.nextSummary;
      network.nextSummary = null;
      gate.entered.resolve();
      await gate.resume.promise;
    }
    const response = await fetch(url + req.url, {method: req.method, redirect: 'error',
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10_000),
      headers: {Authorization: req.headers.authorization, 'Content-Type': 'application/json',
        ...(req.headers['x-orgbravo-detail'] && {'X-Orgbravo-Detail': req.headers['x-orgbravo-detail']})}});
    const result = await response.json();
    if (network.delayReceipt && body.operation === 'create') {
      network.accepted.resolve(result);
      await network.delayReceipt.promise;
    }
    if (network.drop && body.operation === 'create') {
      assert.equal(result.state, 'verified');
      return res.destroy();
    }
    if (network.damage && ['review', 'status', 'create'].includes(body.operation)) Object.assign(result, network.damage);
    if (network.ended && req.url === '/api/state') {
      result.rooms[0].status = 'END';
      result.rooms[0].endedAt = result.asOf;
    }
    res.writeHead(response.status, {'Content-Type': 'application/json', 'X-Orgbravo-Time': response.headers.get('x-orgbravo-time')});
    res.end(JSON.stringify(result));
  }
  await once(server, 'listening');
  t.after(async () => {
    network.delayReceipt?.resolve();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return Object.assign(network, {url: 'http://127.0.0.1:' + server.address().port});
}

async function laboratory(t, options = {}) {
  const f = await startCreationCenter(t, {realTime: true, ...options});
  const network = await relay(t, f.url);
  const d = await startCreationDevice(t, {centerUrl: network.url, token: f.token, now: f.now});
  t.after(() => assert.deepEqual(network.errors, []));
  const {post} = d;
  const scope = {roomId: f.roomId, accountId: f.accountId, edition: 'standard'};
  const request = {action: 'preview', ...scope, model: d.model, targetOrders: 100, targetCostFen: 5000,
    templateId: f.template.templateId, fingerprint: f.template.fingerprint};
  const list = () => post({action: 'list', ...scope});
  const reference = (action, requestId) => ({action, ...scope, requestId});
  const authorize = requestId => ({...reference('start', requestId), confirm: true});
  const modes = action => post({action, ...(action === 'stop' && {roomId: f.roomId})}, 200, '/api/modes');
  const preview = async () => (await post(request)).preview;
  async function launch() {
    const {requestId} = await preview();
    assert.equal((await post(authorize(requestId))).state, 'running');
    return requestId;
  }
  async function finish(requestId) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const row = await post(reference('status', requestId));
      if (row.state !== 'running') return row;
      await delay(30);
    }
    assert.fail('等待单次创建托管结果超时');
  }
  return {f, d, network, scope, post, request, list, preview, reference, authorize, modes, launch, finish};
}

test('单户单模板先预览再确认，匿名模型只触发一次创建，核对真实新 ID、关闭状态、账本和模式', async t => {
  const {f, d, network, scope, post, list, preview, authorize, modes, finish} = await laboratory(t);
  const directory = await list();
  assert.equal(directory.templates.length, 1);
  const card = directory.templates[0];
  const beforePreview = f.now();
  const draft = await preview();
  assert.deepEqual(draft, {...scope, ...card, targetOrders: 100, targetCostFen: 5000, model: d.model,
    requestId: draft.requestId, expiresAt: draft.expiresAt});
  assert.ok(draft.expiresAt >= beforePreview + 120_000 && draft.expiresAt <= f.now() + 120_000);
  assert.match(draft.requestId, /^[1-9][0-9]{0,31}$/u);
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(d.inputs, []);
  const start = authorize(draft.requestId);
  await post({...start, confirm: false}, 400);
  await post({...start, enabled: true}, 400);
  await post({...start, bidFen: 1}, 400);
  await post({...start, accountId: '191'}, 409);
  await post({...start, edition: 'marketing'}, 409);
  await post({...start, roomId: '192'}, 409);
  d.setDecision('create');
  const release = d.pauseDecision();
  const running = await post(start);
  assert.equal(running.state, 'running');
  const input = await d.waitForDecision();
  const {rooms, preferences} = await modes('list');
  assert.deepEqual(rooms, [{roomId: scope.roomId, accountIds: [scope.accountId], mode: 'managed', source: 'creation',
    expiresAt: running.approvedAt + 120_000}]);
  const [{startedAt, selectedAt, preferenceId}] = preferences;
  assert.match(preferenceId, /^[1-9]\d{0,31}$/u);
  assert.ok(startedAt > 0 && startedAt <= selectedAt && selectedAt >= running.approvedAt);
  assert.deepEqual(preferences, [{roomId: scope.roomId, accountIds: [scope.accountId], mode: 'managed', source: 'creation',
    scope: 'single', startedAt, selectedAt, preferenceId}]);
  await post(start, 409);
  assert.deepEqual((await list()).templates, []);
  assert.equal(input.本场实单数, 10);
  assert.equal(input.核算实单数, 10);
  assert.equal(input.核算消耗分, 8517);
  assert.equal(input.核算实单成本分, 852);
  assert.equal(input.本户当日广告[0].智擎项目.length, 1);
  assert.equal(input.本户当日广告[0].标准单元.length, 1);
  assert.deepEqual(input.已授权模板, [{序号: 1, 版本: '智擎版', 日预算分: 20000, 出价分: 5000, 自动出价: false, 发布时开启: false}]);
  for (const secret of [f.grant.grantId, f.grant.devicePrincipal, f.token, f.admin, f.awemeId, f.accountId, f.roomId,
    draft.requestId, draft.name, draft.templateId, draft.fingerprint, '演示', '99910']) assert.ok(!JSON.stringify(input).includes(secret));
  release();
  const result = await finish(draft.requestId);
  assert.equal(result.state, 'verified');
  const rows = f.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].enabled, 0);
  assert.equal(rows[0].budget, card.budgetFen);
  assert.equal(rows[0].bid, card.bidFen);
  assert.equal(result.projectId, rows[0].id);
  assert.equal(result.promotionId, null);
  assert.equal(result.enabled, false);
  assert.equal(result.approvedAt, running.approvedAt);
  assert.ok(result.sentAt >= result.approvedAt && result.observedAt >= result.sentAt && result.observedAt <= f.now());
  assert.equal(f.state.calls.filter(action => action === 'createLayer').length, 1);
  assert.ok(f.state.calls.includes('readLayer'));
  assert.deepEqual(await modes('list'), {ok: true, rooms: [], preferences});
  await post(start, 409);
  await d.restart();
  await post(start, 409);
  assert.deepEqual((await list()).rows, [result]);
  assert.equal((await stat(join(d.directory, 'creation.sqlite'))).mode & 0o077, 0);
  assert.deepEqual(network.commands.filter(row => row.operation === 'create'), [{action: 'creation', operation: 'create',
    ...scope, requestId: draft.requestId, templateId: card.templateId, fingerprint: card.fingerprint}]);
  assert.ok(network.commands.every(row => row.action === 'creation'));
});

test('拒绝伪造预览、旧修订、达到目标、非法经营目标和绕过单独授权的请求', async t => {
  const {f, d, post, request, preview, authorize, modes} = await laboratory(t);
  for (const edit of [{templateId: '../x'}, {targetCostFen: 0}, {targetOrders: 1.5}, {targetCostFen: Number.MAX_SAFE_INTEGER},
    {targetOrders: '100'}, {model: '   '}, {fingerprint: 'bad'}, {budgetFen: 888}, {edition: 'task'}, {action: 'create'}]) {
    await post({...request, ...edit}, 400);
  }
  for (const edit of [{templateId: 'other'}, {fingerprint: 'a'.repeat(64)}, {targetOrders: 10}, {targetCostFen: 80},
    {edition: 'marketing'}]) await post({...request, ...edit}, 409);
  const first = await preview();
  const second = await preview();
  await post(authorize(first.requestId), 409);
  await modes('stop');
  await post(authorize(second.requestId), 409);
  const beforeRestart = await preview();
  await d.restart();
  await post(authorize(beforeRestart.requestId), 409);
  const expired = await preview();
  f.advance(120_000);
  await post(authorize(expired.requestId), 409);
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(d.inputs, []);
});

test('模型维持、有歧义、越权启停、改价、选错序号及附加字段全部不触发提交', async t => {
  const {f, d, network, launch, finish, list} = await laboratory(t);
  const decisions = ['hold', {text: '{"action":"create","index":2}'}, {text: '{"action":"create","index":"1"}'},
    {text: '{"action":"create","index":1,"enabled":true}'}, {text: '{"action":"create","index":1,"bidFen":10}'},
    {text: '{"action":"enable","index":1}'}, {text: '{"action":"hold","action":"create","index":1}'},
    {text: '{"action":"create","index":1}', other: 'extra'}, {text: '不可执行'}];
  for (const value of decisions) {
    d.setDecision(value);
    const row = await finish(await launch());
    assert.equal(row.state, value === 'hold' ? 'hold' : 'failed', JSON.stringify(row));
    assert.equal(row.sentAt, null);
  }
  assert.equal(d.inputs.length, decisions.length);
  assert.equal((await list()).rows.length, decisions.length);
  assert.deepEqual(f.rows(), []);
  assert.ok(network.commands.every(row => row.operation === 'list'));
});

test('同场撤权、监控接管和服务重启会中止模型，释放后不恢复创建', async t => {
  const {d, f, launch, modes, finish, post, reference, authorize} = await laboratory(t);
  d.setDecision('create');
  for (const [index, action] of ['stop', 'monitor', 'restart'].entries()) {
    const release = d.pauseDecision();
    const id = await launch();
    await d.waitForDecision(index + 1);
    if (action === 'stop') assert.equal((await post(reference('stop', id))).state, 'stopped');
    if (action === 'monitor') assert.deepEqual((await modes('stop')).rooms, []);
    if (action === 'restart') await d.restart();
    release();
    assert.equal((await finish(id)).state, 'stopped');
    await post(authorize(id), 409);
  }
  assert.deepEqual(f.rows(), []);
});

test('模型期间下播和独立授权撤销会拒绝后续创建，已下播仍可只读查看历史', async t => {
  const {d, f, network, launch, finish, list, post, request} = await laboratory(t);
  d.setDecision('create');
  const release = d.pauseDecision();
  const id = await launch();
  await d.waitForDecision();
  network.ended = true;
  release();
  assert.equal((await finish(id)).state, 'failed');
  const history = await list();
  assert.equal(history.rows[0].requestId, id);
  assert.deepEqual(history.templates, []);
  await post(request, 409);
  network.ended = false;
  const resume = d.pauseDecision();
  const second = await launch();
  await d.waitForDecision(2);
  f.app.replaceDevices(f.devices, null, {adminDeviceIds: ['admin'], stopLossAccountIds: [], creationGrants: []});
  resume();
  assert.equal((await finish(second)).state, 'failed');
  assert.deepEqual((await list()).templates, []);
  assert.deepEqual(f.rows(), []);
});

function enableManagedAdmin(f, deviceId) {
  const devices = f.devices.map(device => device.id === deviceId ?
    {...device, controlAccountIds: [], expiresAt: f.now() + 3_600_000} : device);
  const admin = devices.find(device => device.id === deviceId);
  f.app.replaceDevices(devices, null, {
    adminDeviceIds: [...new Set(['admin', deviceId])], stopLossAccountIds: [],
    adminManagedGrants: [{deviceId, devicePrincipal: devicePrincipal(admin), accountIds: admin.accountIds}],
  });
}

test('投手切到按场托管管理员后，原模板预览失效，不登记新授权且保留本人历史', async t => {
  const {f, d, network, launch, finish, preview, authorize, post, request, list, modes} = await laboratory(t);
  const previous = await finish(await launch());
  assert.equal(previous.state, 'hold');
  const draft = await preview();
  const count = network.commands.length;
  enableManagedAdmin(f, f.deviceId);
  await post(authorize(draft.requestId), 403);
  await post(authorize(draft.requestId), 409);
  await post(request, 403);
  assert.equal(network.commands.length, count);
  assert.deepEqual((await modes('list')).rooms, []);
  const history = await list();
  assert.deepEqual(history.rows, [previous]);
  assert.deepEqual(history.templates, []);
  assert.equal(d.inputs.length, 1);
  assert.deepEqual(f.rows(), []);
});

test('模型判断期间切到按场托管管理员，场次复查即停止本次创建', async t => {
  const {f, d, modes, launch, finish} = await laboratory(t);
  const release = d.pauseDecision();
  d.setDecision('create');
  const id = await launch();
  await d.waitForDecision();
  enableManagedAdmin(f, f.deviceId);
  assert.deepEqual((await modes('list')).rooms, []);
  release();
  assert.equal((await finish(id)).state, 'stopped');
  assert.deepEqual(f.rows(), []);
});

test('按场托管管理员可查询并只读复核其他设备待核新建记录', async t => {
  const {f, d, scope, launch, finish, request, reference, network} = await laboratory(t);
  d.setDecision('create');
  f.state.pending = true;
  const id = await launch();
  assert.equal((await finish(id)).state, 'pending');
  enableManagedAdmin(f, 'admin');
  const admin = await startCreationDevice(t, {centerUrl: f.url, token: f.admin, now: f.now});
  const history = await admin.post({action: 'list', ...scope});
  assert.deepEqual(history.templates, []);
  assert.deepEqual(history.rows.map(row => [row.requestId, row.state]), [[id, 'pending']]);
  assert.ok(!Object.hasOwn(history.rows[0], 'approvedAt'));
  await admin.post(request, 403);
  f.state.pending = false;
  const result = await admin.post(reference('review', id));
  assert.equal(result.state, 'verified');
  assert.equal(result.projectId, f.rows()[0].id);
  assert.equal(result.enabled, false);
  assert.deepEqual(admin.inputs, []);
  f.advance(125_000);
  await f.app.center.tick();
  await d.restart();
  const other = {action: 'list', ...scope, edition: 'marketing'};
  const from = network.commands.length;
  assert.deepEqual((await d.post(other)).rows, []);
  await d.post(other);
  assert.deepEqual(network.commands.slice(from).map(row => row.operation), ['list', 'status', 'list']);
  assert.equal(f.state.calls.filter(action => action === 'createLayer').length, 1);
});

test('中心未单独授权或未开通托管时仅可只读，不会请求模型', async t => {
  for (const options of [{disabled: true}, {unmanaged: true}]) {
    const {f, d, list, post, request} = await laboratory(t, options);
    const result = await list();
    assert.deepEqual(result.templates, []);
    assert.match(result.message, /只读/u);
    await post(request, options.disabled ? 409 : 403);
    assert.deepEqual(f.rows(), []);
    assert.deepEqual(d.inputs, []);
  }
});

test('平台独立回读失败或丢回执，保留待核、重启禁止重提，恢复后按原请求只读核实', async t => {
  for (const fault of ['pending', 'lostReceipt']) {
    const {f, d, network, post, request, launch, finish, reference, authorize, list} = await laboratory(t);
    d.setDecision('create');
    f.state[fault] = true;
    const id = await launch();
    const row = await finish(id);
    assert.equal(row.state, 'pending');
    assert.equal(row.enabled, null);
    assert.equal(f.rows().length, 1);
    assert.match(row.message, /原请求/u);
    await d.restart();
    await post(authorize(id), 409);
    await post(request, 409);
    assert.deepEqual((await list()).templates, []);
    assert.equal((await post(reference('review', id))).state, 'pending');
    f.state[fault] = false;
    const result = await post(reference('review', id));
    assert.equal(result.state, 'verified');
    assert.equal(result.projectId, f.rows()[0].id);
    assert.equal(result.enabled, false);
    assert.equal(result.targetOrders, request.targetOrders);
    assert.equal(network.commands.filter(row => row.operation === 'create').length, 1);
    assert.equal(f.state.calls.filter(action => action === 'createLayer').length, 1);
  }
});

test('许可后丢失拒绝回执，原键复核明确失败才解除本机待核，重启后保留结案记录', async t => {
  const {f, d, network, launch, finish, post, reference, authorize, list, scope} =
    await laboratory(t, {driver: {budgetLimitFen: 10000}});
  d.setDecision('create');
  f.state.lostReceipt = true;
  const id = await launch();
  const pending = await finish(id);
  assert.equal(pending.state, 'pending');
  assert.ok(pending.sentAt);
  assert.equal(pending.projectId, null);
  assert.deepEqual(f.rows(), []);
  await d.restart();
  const review = reference('review', id);
  assert.deepEqual(await post(review), pending);
  network.damage = {state: 'failed'};
  await post(review, 502);
  network.damage = null;
  assert.deepEqual((await list()).rows, [pending]);
  f.state.lostReceipt = false;
  const closed = await post(review);
  assert.equal(closed.state, 'failed');
  assert.equal(closed.sentAt, pending.sentAt);
  assert.ok(closed.observedAt >= closed.sentAt);
  assert.match(closed.message, /未生成新项目/u);
  const receipt = await f.control({action: 'creation', operation: 'status', ...scope, requestId: id});
  for (const patch of [{observedAt: null}, {sentAt: null}, {projectId: '123'}, {promotionId: '124'},
    {enabled: false}, {enabled: true}, {state: 'pending'}]) {
    assert.throws(() => creationReceipt({...receipt, ...patch}, scope, f.now()), {status: 502});
  }
  const beforePermit = {...receipt, sentAt: null, observedAt: null};
  assert.match(creationReceipt(beforePermit, scope, f.now()).message, /未提交/u);
  await d.restart();
  await post(authorize(id), 409);
  assert.deepEqual((await list()).rows, [closed]);
  const store = openCreationStore({dataDirectory: d.directory, scope: deviceScope(centerConnection(network.url, f.token), 'creation'), now: f.now});
  try { assert.equal(store.activeRequest(scope), undefined); }
  finally { store.close(); }
  assert.equal(network.commands.filter(row => row.operation === 'create').length, 1);
  assert.equal(f.state.calls.filter(row => row === 'createLayer').length, 1);
});

test('已执行但中心回包断开时只查原请求，不重复调用创建', async t => {
  const {f, d, network, launch, finish} = await laboratory(t);
  d.setDecision('create');
  network.drop = true;
  const id = await launch();
  const row = await finish(id);
  assert.equal(row.state, 'verified');
  assert.equal(row.projectId, f.rows()[0].id);
  assert.equal(row.enabled, false);
  assert.deepEqual(network.commands.filter(row => row.operation !== 'list').map(row => [row.operation, row.requestId]),
    [['create', id], ['status', id]]);
});

for (const [scenario, expected] of [['回包断开', 200], ['中心仍待核', 200], ['调控撤权', 403], ['回执异常', 502]]) {
  test('查询状态等待场次摘要时创建任务结束，按原请求核验，' + scenario, {timeout: 15_000}, async t => {
    const {f, d, network, launch, post, reference, modes} = await laboratory(t);
    d.setDecision('create');
    f.state.pending = scenario === '中心仍待核';
    network.drop = !f.state.pending;
    network.accepted = Promise.withResolvers();
    network.delayReceipt = Promise.withResolvers();
    const id = await launch();
    const accepted = await network.accepted.promise;
    assert.equal(accepted.state, f.state.pending ? 'pending' : 'verified');
    const gate = network.nextSummary = {entered: Promise.withResolvers(), resume: Promise.withResolvers()};
    const request = post(reference('status', id), expected);
    try {
      await Promise.race([gate.entered.promise, request.then(() => assert.fail('未等待场次摘要'))]);
      network.delayReceipt.resolve();
      const deadline = Date.now() + 10_000;
      while ((await modes('list')).rooms.length) {
        if (Date.now() >= deadline) assert.fail('创建任务结束超时');
        await delay(10);
      }
      if (scenario === '调控撤权') f.app.replaceDevices(f.devices.map(row => ({...row, controlAccountIds: []})));
      if (scenario === '回执异常') network.damage = {projectId: null};
    } finally {
      gate.resume.resolve();
    }
    const result = await request;
    if (expected === 200) {
      assert.equal(result.state, accepted.state);
      assert.equal(result.projectId, accepted.projectId);
      assert.equal(result.enabled, accepted.enabled);
    }
    const calls = network.commands.filter(row => row.operation !== 'list').map(row => [row.operation, row.requestId]);
    assert.deepEqual(calls, scenario === '调控撤权' ? [['create', id]] : [['create', id], ['status', id]]);
    assert.equal(f.rows().length, 1);
    assert.equal(f.state.calls.filter(action => action === 'createLayer').length, 1);
  });
}

test('中心回执预算、出价、版本、户、开关或回读不符时保留未知状态，原回执可复核', async t => {
  const {f, d, network, launch, modes, post, request, reference} = await laboratory(t);
  network.damage = {budgetFen: 1};
  d.setDecision('create');
  const id = await launch();
  const deadline = Date.now() + 10_000;
  while ((await modes('list')).rooms.length) {
    if (Date.now() > deadline) assert.fail('创建任务结束超时');
    await delay(25);
  }
  assert.equal(f.rows().length, 1);
  await post(request, 409);
  for (const damage of [{budgetFen: 1}, {bidFen: null}, {fingerprint: 'a'.repeat(64)}, {templateId: 'unapproved'},
    {accountId: '2'}, {awemeId: 'other'}, {edition: 'marketing'}, {projectId: null}, {enabled: true},
    {observedAt: null}, {requestId: '309'}, {state: 'failed'}, {detail: '多余字段'}]) {
    network.damage = damage;
    await post(reference('review', id), 502);
    await post(request, 409);
  }
  network.damage = null;
  const result = await post(reference('review', id));
  assert.equal(result.state, 'verified');
  assert.equal(result.enabled, false);
  const {approvedAt, targetCostFen, targetOrders, model, ...verified} = result;
  assert.equal(model, request.model);
  assert.equal(targetCostFen, request.targetCostFen);
  assert.equal(targetOrders, request.targetOrders);
  assert.ok(approvedAt <= verified.createdAt);
  const marketing = {...verified, edition: 'marketing', promotionId: '900000000000000303'};
  assert.deepEqual(creationReceipt(marketing, marketing, f.now()), marketing);
  for (const promotionId of [null, '', marketing.projectId, Number(marketing.promotionId)]) {
    assert.throws(() => creationReceipt({...marketing, promotionId}, marketing, f.now()), {status: 502});
  }
  assert.equal(network.commands.filter(row => row.operation === 'create').length, 1);
});

test('模型处理超过五秒时持续核实在播状态，授权仍有效可按原模板提交', async t => {
  const {f, d, modes, launch, finish} = await laboratory(t);
  d.setDecision('create');
  const release = d.pauseDecision();
  const id = await launch();
  await d.waitForDecision();
  await delay(5300);
  assert.equal((await modes('list')).rooms[0]?.source, 'creation');
  assert.deepEqual(f.rows(), []);
  release();
  assert.equal((await finish(id)).state, 'verified');
  assert.equal(f.rows().length, 1);
});

test('模式刷新确认下播后立即取消在途分析，不等待模型返回', async t => {
  const {f, d, modes, network, launch, finish} = await laboratory(t);
  d.setDecision('create');
  const release = d.pauseDecision();
  const id = await launch();
  await d.waitForDecision();
  network.ended = true;
  assert.deepEqual((await modes('list')).rooms, []);
  release();
  assert.equal((await finish(id)).state, 'stopped');
  assert.deepEqual(f.rows(), []);
});

test('发现新广告开启时按原 ID 持久告警，普通待核不能覆盖，管理员只读核实关闭后才解除', async t => {
  const {f, d, network, scope, post, request, list, launch, finish, reference} = await laboratory(t);
  d.setDecision('create');
  f.state.unexpectedEnabled = true;
  const id = await launch();
  const alert = await finish(id);
  assert.equal(alert.state, 'pending');
  assert.equal(alert.enabled, true);
  assert.equal(alert.projectId, f.rows()[0].id);
  assert.equal(f.rows()[0].enabled, 1);
  assert.ok(alert.observedAt >= alert.sentAt);
  assert.match(alert.message, /高风险.*人工核查并暂停/u);
  await d.restart();
  network.damage = {enabled: null, observedAt: null};
  assert.deepEqual(await post(reference('status', id)), alert);
  network.damage = {state: 'failed', projectId: null, enabled: null, observedAt: f.now()};
  assert.deepEqual(await post(reference('status', id)), alert);
  network.damage = null;
  assert.deepEqual((await list()).rows, [alert]);
  await post(request, 409);
  const admin = await startCreationDevice(t, {centerUrl: network.url, token: f.admin, now: f.now});
  const visible = await admin.post({action: 'list', ...scope});
  assert.deepEqual(visible.templates, []);
  assert.equal(visible.rows[0].enabled, true);
  assert.equal(visible.rows[0].requestId, id);
  assert.ok(!Object.hasOwn(visible.rows[0], 'approvedAt'));
  await admin.post(request, 403);
  f.setEnabled(false);
  const resolved = await admin.post(reference('review', id));
  assert.equal(resolved.state, 'verified');
  assert.equal(resolved.enabled, false);
  assert.equal((await post(reference('status', id))).enabled, false);
  assert.equal(f.state.calls.filter(action => action === 'createLayer').length, 1);
  assert.ok(network.commands.every(row => row.action === 'creation'));
});

test('中心受理前断线时保留本机待核记录，重启和刷新账本均不可重发', async t => {
  const {f, d, network, post, request, launch, finish, reference, authorize, list} = await laboratory(t);
  d.setDecision('create');
  network.dropBefore = true;
  const id = await launch();
  const row = await finish(id);
  assert.equal(row.state, 'pending');
  assert.equal(row.sentAt, null);
  assert.equal(row.enabled, null);
  assert.match(row.message, /避免重复创建/u);
  await d.restart();
  assert.deepEqual((await list()).rows, [row]);
  assert.deepEqual(await post(reference('review', id)), row);
  await post(authorize(id), 409);
  await post(request, 409);
  assert.equal(network.commands.filter(item => item.operation === 'create').length, 1);
  assert.deepEqual(f.rows(), []);
  f.advance(125_000);
  await f.app.center.tick();
  await d.restart();
  const closed = await post(reference('review', id));
  assert.equal(closed.state, 'failed');
  assert.equal(closed.sentAt, null);
  assert.match(closed.message, /未受理/u);
  assert.deepEqual((await list()).rows, [closed]);
  await f.control(network.commands.find(item => item.operation === 'create'), 403);
  assert.notEqual((await post(request)).preview.requestId, id);
  assert.equal(network.commands.filter(item => item.operation === 'create').length, 1);
  assert.deepEqual(f.rows(), []);
});

test('旧场次已不可见时，新场读取模板也能按原号核实未受理的本户请求', async t => {
  const {f, d, network, request, list, preview} = await laboratory(t);
  const scope = deviceScope(centerConnection(network.url, f.token), 'creation');
  const store = openCreationStore({dataDirectory: d.directory, scope, now: f.now});
  const grant = {...request, ...f.template, roomId: '123', requestId: '458', awemeId: f.awemeId,
    approvedAt: f.now() - 125_000};
  try {
    store.begin(grant);
    store.markPending(grant);
  } finally { store.close(); }
  const current = await list();
  assert.deepEqual(current.rows, []);
  assert.equal(current.templates.length, 1);
  assert.notEqual((await preview()).requestId, grant.requestId);
  assert.deepEqual(network.commands.filter(row => row.operation !== 'list').map(row =>
    [row.operation, row.roomId, row.requestId]), [['reconcile', grant.roomId, grant.requestId]]);
  assert.deepEqual(f.rows(), []);
});

test('中心已执行而本机尚未收到结果时停止托管，按原请求复查且不再次创建', async t => {
  const {f, d, network, launch, post, request, modes, reference} = await laboratory(t);
  d.setDecision('create');
  network.accepted = Promise.withResolvers();
  network.delayReceipt = Promise.withResolvers();
  const id = await launch();
  const accepted = await network.accepted.promise;
  assert.equal(accepted.requestId, id);
  assert.equal(accepted.state, 'verified');
  const stopped = await modes('stop');
  assert.deepEqual(stopped.rooms, []);
  assert.match(stopped.message, /原请求复核/u);
  network.delayReceipt.resolve();
  await post(request, 409);
  const receipt = await post(reference('status', id));
  assert.equal(receipt.state, 'verified');
  assert.equal(receipt.enabled, false);
  assert.equal(receipt.projectId, accepted.projectId);
  assert.equal(f.rows().length, 1);
  assert.equal(network.commands.filter(item => item.operation === 'create').length, 1);
});
