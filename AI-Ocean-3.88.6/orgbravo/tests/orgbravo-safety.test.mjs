import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createServer as socketServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createCenter} from '../src/orgbravo/center.mjs';
import {createManaged} from '../src/orgbravo/managed.mjs';
import {createOperations} from '../src/orgbravo/operations.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {createSafety} from '../src/orgbravo/safety.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';

const accountId = '810000000000000001', roomId = '810000000000000002', anchorId = '810000000000000003';
const projectId = '810000000000000004', id = '810000000000000005', smart = '810000000000000006';
const task = '810000000000000007', awemeId = 'Synthetic_91';
const linked = '810000000000000008';
const pair = {accountId, roomId};
const unit = {...pair, id, edition: 'marketing', enabled: false};
const project = {...pair, id: smart, edition: 'standard', enabled: false};
const configuration = {action: 'configure', ...pair, roomLimitFen: 1200, accountLimitFen: 1000, maxCostFen: 600,
  noOrderMinutes: 5, durationMinutes: 30};
const grant = {action: 'grant', ...unit, projectId, budgetFen: 5000, limitFen: 300, durationMinutes: 15};
const projectGrant = {...grant, ...project, projectId: smart, budgetFen: 30000};
const claim = {action: 'claimManaged', ...pair, leaseId: '200', durationMinutes: 20, maxActions: 1,
  targets: [{edition: 'marketing', id, enable: false, pause: true}]};
const renewal = {action: 'renewManaged', ...pair, leaseId: claim.leaseId};
const prepare = {action: 'prepare', source: 'manual', target: unit, requestId: '301'};
const commit = {action: 'commit', requestId: '301', confirmParentId: null};
const inspect = {action: 'inspect', requestId: '301'};
const takeover = {action: 'takeover', ...pair, reason: '交接核查广告'};
const emergency = {action: 'emergency', reason: '紧急停止本组自动操作'};
const pausePath = '/open_api/v3.0/promotion/status/update/';
const list = {action: 'list'};
function resume({alerts}) {
  const {eventId, version} = alerts.find(row => row.accountId === accountId && row.code !== 'pending');
  return {...takeover, action: 'resume', eventId, version};
}

async function lab(t, includeLinked) {
  const folder = await mkdtemp(join(tmpdir(), 'td-safety-'));
  const db = new DatabaseSync(join(folder, 'center.sqlite'));
  const platform = new DatabaseSync(join(folder, 'service.sqlite'));
  let at = Date.parse('2026-12-12T11:00:00+08:00');
  const now = () => at;
  const room = {roomId, awemeId, anchorId, startedAt: at - 60_000, endedAt: null, status: 'LIVING',
    name: '合成直播间', reportedSpendFen: 100};
  const detail = {partial: false, materials: [],
    standard: [{id: smart, projectId: smart, awemeId, enabled: true, budgetFen: 30000, budgetMode: 'BUDGET_MODE_DAY',
      bidFen: 5000, bidField: 'cpa_bid', spendFen: 60, paid: 1}],
    marketing: [{id, projectId, awemeId, enabled: true, parentEnabled: true, budgetFen: 5000, spendFen: 40, paid: 1}],
    tasks: [{id: task, projectId: smart, enabled: true, status: 'ADJUSTING', reasons: [], budgetFen: 10000, bidFen: 6000,
      budgetMode: 'BUDGET_MODE_SET', rate: 20, cpaBidRate: 20, cpaRateOnly: true, settingType: 'RATIO',
      deepBidRate: null, spendFen: 50, paid: 1}]};
  platform.exec(`CREATE TABLE readings(data TEXT);
    CREATE TABLE devices(id TEXT PRIMARY KEY,scope TEXT);
    CREATE TABLE requests(kind TEXT,body TEXT);`);
  platform.prepare('INSERT INTO readings VALUES(?)').run(JSON.stringify({room, detail, count: 2}));
  const accountIds = includeLinked ? [accountId, linked] : [accountId];
  const separate = includeLinked === 'otherRoom';
  const permissions = {accountIds, controlAccountIds: accountIds, managedAccountIds: accountIds, adminAccountIds: [],
    stopLossAccountIds: accountIds, requiresPolicy: true};
  const device = (operatorId, values) => platform.prepare('INSERT OR REPLACE INTO devices VALUES(?,?)')
    .run(operatorId, JSON.stringify({...permissions, operatorId, ...values}));
  device('one', {});
  device('other', {managedAccountIds: []});
  device('admin', {controlAccountIds: [], managedAccountIds: [], adminAccountIds: accountIds});
  device('admin2', {controlAccountIds: [], managedAccountIds: [], adminAccountIds: accountIds});
  device('read', {controlAccountIds: [], managedAccountIds: []});
  const scopeFor = key => JSON.parse(platform.prepare('SELECT scope FROM devices WHERE id=?').get(key)?.scope ?? 'null');
  const read = () => JSON.parse(platform.prepare('SELECT data FROM readings').get().data);
  function change(edit) {
    const source = read();
    edit(source);
    platform.prepare('UPDATE readings SET data=?').run(JSON.stringify(source));
  }
  const requests = kind => platform.prepare('SELECT body FROM requests WHERE kind=?').all(kind).map(row => JSON.parse(row.body));
  const gates = new Set();
  function hold(kind) {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    gates.add({kind, entered, release});
    return {ready: entered.promise, release: release.resolve};
  }
  const server = createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data, (key, value, meta) =>
      typeof value === 'number' && key.endsWith('_id') ? meta.source : value);
    const current = read();
    const {room, detail} = current;
    const {url} = req;
    platform.prepare('INSERT INTO requests VALUES(?,?)').run(url, data);
    const gate = [...gates].find(row => row.kind === url && !row.started);
    if (gate) {
      gate.started = true;
      gate.entered.resolve();
      await gate.release.promise;
      gates.delete(gate);
    }
    const send = value => res.end(JSON.stringify(value));
    if (url === '/directory') return send(accountIds.map(accountId => ({accountId, company: 'orgbravo'})));
    const spend = key => key === linked ? current.linkedFen ?? 50 : room.reportedSpendFen;
    const second = separate && body[0] === linked;
    const other = {roomId: '910000000000000002', awemeId: 'Synthetic_92', anchorId: '910000000000000003', name: '另一合成直播间'};
    if (url === '/rooms') return send([{...room, ...second && other, reportedSpendFen: spend(body[0])}]);
    if (url === '/costs') return send(body[0].map(accountId => ({accountId, spendFen: spend(accountId)})));
    if (url === '/awemes') return send([{awemeId: second ? other.awemeId : awemeId}]);
    if (url === '/detail' || url === '/independent') return send(detail);
    if (url === '/orders') return send({asOf: now(), partial: false, rows: body.queries.map((row, i) => ({
      ...row, partial: false, count: current.count, basis: {through: body.cutoffs[i], count: current.count}}))});
    if (url === pausePath) {
      if (body.advertiser_id !== accountId || body.data?.length !== 1 ||
          body.data[0].promotion_id !== id || body.data[0].opt_status !== 'DISABLE') return res.writeHead(400).end();
      change(value => { value.detail.marketing[0].enabled = false; });
      return send({code: 0, request_id: 'synthetic-audit', data: {promotion_ids: [JSON.rawJSON(id)], errors: []}});
    }
    if (url === '/model') return res.writeHead(503).end();
    if (url !== '/write') return res.writeHead(400).end();
    change(value => {
      const rows = value.detail[body.edition === 'task' ? 'tasks' : body.edition];
      const item = rows.find(row => row.id === body.id);
      if (body.rate !== undefined) {
        const bidFen = value.detail.standard[0].bidFen * (100 + body.rate) / 100;
        Object.assign(item, {rate: body.rate, cpaBidRate: body.rate, bidFen});
        return;
      }
      item.enabled = body.enabled;
      if (body.edition === 'task') Object.assign(item, {status: 'UNADJUSTED', reasons: ['DISABLE']});
    });
    if (current.drop) return res.destroy();
    return send({ok: true});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  async function fetchLocal(path, payload, signal) {
    const response = await fetch(url + path, {method: 'POST', body: JSON.stringify(payload), redirect: 'error', signal});
    if (!response.ok) throw new Error('回环服务请求失败');
    return response.json();
  }
  const ocean = Object.fromEntries(['directory', 'rooms', 'costs', 'awemes', 'detail'].map(key =>
    [key, (...args) => fetchLocal('/' + key, args, undefined)]));
  const orders = (queries, signal, cutoffs) => fetchLocal('/orders', {queries, cutoffs}, signal);
  const roster = createRoster({db, now});
  const center = createCenter({db, now, ocean, orders, roster});
  const readDetail = (accountId, day, identity, signal) => fetchLocal('/independent', {accountId, day, identity}, signal);
  const write = ({signal, ...data}) => fetchLocal('/write', data, signal);
  const controlIdsFor = key => scopeFor(key)?.controlAccountIds ?? [];
  const params = {db, now, snapshot: center.snapshot, readDetail, write};
  const safety = createSafety({...params, scopeFor});
  const operations = createOperations({...params, safety, controlIdsFor, refresh: center.refresh});
  const op = body => operations.dispatch('one', body);
  const security = body => safety.dispatch('one', body);
  const admin = body => safety.dispatch('admin', body);
  const state = () => center.snapshot('one', accountIds, accountId);
  async function rebind(id) {
    const row = state().rooms.find(room => room.accountIds.includes(id));
    const request = {action: 'save', version: roster.version(), confirmed: true, orderName: '修改后的订单主播',
      orderAnchorId: '910000000000000009', anchorName: '修改后的主播', effectiveAt: row.startedAt,
      awemeIds: [row.awemeId], accountIds: row.accountIds};
    roster.dispatch({domain: 'roster', deviceId: 'admin', allowedIds: accountIds, request});
    await center.tick();
  }
  const managed = createManaged({now, lifetime: new AbortController().signal,
    readState: async () => {
      const view = state();
      view.health.safetyEnabled = true;
      return {...view, controlAccountIds: accountIds};
    },
    send: async body => body.action === 'workspace' ? {ok: true, data: await security(body.request)} : op(body),
    chat: ({signal, ...input}) => fetchLocal('/model', input, signal)});
  t.after(async () => {
    for (const gate of gates) gate.release.resolve();
    await managed.close();
    await operations.close();
    await safety.close();
    await center.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    platform.close();
    db.close();
    await rm(folder, {recursive: true, force: true});
  });
  await center.tick();
  async function refresh(edit) {
    if (edit) change(edit);
    at += 15_000;
    center.refresh('one', accountIds, accountIds);
    await center.tick();
  }
  return {db, device, op, security, admin, safety, managed, operations, change, refresh, state, hold, rebind,
    ocean: {...ocean, controlDetail: readDetail}, orders, now, port: server.address().port,
    advance: ms => { at += ms; }, requests, writes: () => requests('/write')};
}

test('独立管理员仅按原未决请求回读，结案再次核查，权限和过期证据不可复用', async t => {
  const f = await lab(t);
  f.change(data => { data.drop = true; });
  await f.op(prepare);
  assert.equal((await f.op(commit)).state, 'pending');
  assert.equal((await f.op(commit)).state, 'pending');
  assert.equal((await f.security(list)).pending[0].canInspect, false);
  assert.deepEqual((await f.safety.dispatch('other', list)).pending, []);
  await assert.rejects(f.security(inspect), {status: 403});
  await assert.rejects(f.admin({...inspect, requestId: '302'}), {status: 403});
  await assert.rejects(f.admin(inspect), {status: 409});
  f.advance(10_000);
  const first = (await f.admin(inspect)).pending[0];
  assert.equal(first.observed.enabled, false);
  assert.equal(first.canClose, true);
  const resolve = {action: 'resolve', requestId: '301', reviewId: first.reviewId, reason: '人工核对原请求及暂停现值'};
  await assert.rejects(f.safety.dispatch('admin2', resolve), {status: 409});
  await assert.rejects(f.op({...prepare, requestId: '302'}), {status: 409});
  f.advance(60_000);
  await assert.rejects(f.admin(resolve), {status: 409});
  const check = (await f.admin(inspect)).pending[0];
  resolve.reviewId = check.reviewId;
  f.change(data => { data.detail.marketing[0].enabled = true; });
  await assert.rejects(f.admin(resolve), {status: 409});
  f.change(data => { data.detail.marketing[0].enabled = false; });
  await assert.rejects(f.admin(resolve), {status: 409});
  resolve.reviewId = (await f.admin(inspect)).pending[0].reviewId;
  const result = await f.admin(resolve);
  assert.equal(result.pending.length, 0);
  assert.equal(result.audit[0].action, 'resolve');
  assert.equal(result.audit[0].requestId, '301');
  await assert.rejects(f.admin(resolve), {status: 409});
  assert.equal((await f.op(commit)).state, 'verified');
  assert.equal(f.writes().length, 1);
});

test('智擎项目接口回执丢失后保留原请求，未满十秒或正在核查时均禁止结案', async t => {
  const f = await lab(t);
  f.change(data => { data.drop = true; });
  const ready = await f.op({...prepare, target: project});
  assert.equal(ready.route, 'api');
  assert.equal((await f.op(commit)).state, 'pending');
  assert.equal((await f.admin(list)).pending[0].reviewAfter, f.now() + 10_000);
  f.advance(9_999);
  await assert.rejects(f.admin(inspect), {status: 409});
  f.advance(1);
  const gate = f.hold('/independent');
  const request = f.admin(inspect);
  await gate.ready;
  await assert.rejects(f.admin(inspect), {status: 409});
  assert.equal((await f.admin(list)).pending[0].canInspect, false);
  gate.release();
  const result = (await request).pending[0];
  assert.equal(result.outcome, 'verified');
  await f.admin({action: 'resolve', requestId: result.requestId, reviewId: result.reviewId, reason: '已确认项目暂停'});
  assert.equal((await f.op(commit)).state, 'verified');
  assert.deepEqual(f.writes(), [{accountId, id: smart, projectId: smart, edition: 'standard', layer: 'project', enabled: false}]);
});

test('正式模式放量须先设置资金策略，纯减量可独立申请，续租及真正发送前复核上限', async t => {
  const f = await lab(t);
  const increase = {...claim, targets: [{edition: 'marketing', id, enable: true, pause: false}]};
  await assert.rejects(f.op(increase), {status: 409});
  await assert.rejects(f.operations.dispatch('other', claim), {status: 403});
  await f.op(claim);
  await f.op({...renewal, action: 'releaseManaged'});
  await f.security(configuration);
  await f.op({...claim, leaseId: '201'});
  await f.op({...prepare, source: 'managed', leaseId: '201'});
  const gate = f.hold('/independent');
  const committing = f.op(commit);
  await gate.ready;
  await f.refresh(data => { data.room.reportedSpendFen = 1000; });
  gate.release();
  assert.equal((await committing).state, 'cancelled');
  assert.equal((await f.admin(list)).alerts[0].code, 'accountLimit');
  await assert.rejects(f.op({...renewal, leaseId: '201'}), {status: 409});
  assert.equal(f.writes().length, 0);
});

test('止损只接受有效白名单和单对象暂停授权，独立核对预算、原值、回执及现值，重复轮询仅写一次', async t => {
  const f = await lab(t);
  await f.security(configuration);
  f.device('one', {stopLossAccountIds: []});
  await assert.rejects(f.security(grant), {status: 403});
  f.device('one', {});
  for (const change of [{enabled: true}, {rate: 5}, {edition: 'standard'}, {budgetFen: 51},
    {projectId: smart}, {id: task}, {limitFen: 0}, {durationMinutes: 121}]) {
    await assert.rejects(f.security({...grant, ...change}));
  }
  await assert.rejects(f.admin(grant), {status: 403});
  await f.security(grant);
  await assert.rejects(f.security(grant), {status: 409});
  await f.refresh(data => { data.room.reportedSpendFen = 320; });
  const before = f.db.prepare('SELECT total_changes() AS n').get().n;
  await f.safety.dispatch('read', list);
  assert.equal(f.db.prepare('SELECT total_changes() AS n').get().n, before);
  assert.equal(f.requests('/independent').length, 0);
  f.safety.tick();
  f.safety.tick();
  await f.safety.idle();
  const checked = await f.admin(list);
  assert.equal(checked.grants[0].status, 'verified');
  assert.equal(checked.alerts[0].code, 'stopLoss');
  assert.equal(checked.alerts[0].objects[0].status, 'paused');
  assert.equal(f.requests('/independent').length, 2);
  assert.deepEqual(f.writes(), [{accountId, id, projectId, edition: 'marketing', layer: 'promotion', enabled: false}]);
  await assert.rejects(f.op(claim), {status: 409});
});

test('智擎项目独立止损只按原项目 ID 暂停一次，任务和金额不变，提交前后独立回读', async t => {
  const f = await lab(t);
  await f.security(configuration);
  for (const change of [{projectId}, {budgetFen: 30001}, {bidFen: 5000}, {enabled: true}, {id: task}]) {
    await assert.rejects(f.security({...projectGrant, ...change}));
  }
  f.device('one', {managedOnly: true});
  await assert.rejects(f.security(projectGrant), {status: 403});
  f.device('one', {});
  await f.security(projectGrant);
  await f.refresh(data => { data.room.reportedSpendFen = 300; });
  f.safety.tick();
  f.safety.tick();
  await f.safety.idle();
  const result = await f.admin(list);
  const {requestId, status} = result.grants[0];
  assert.equal(status, 'verified');
  assert.equal(result.alerts[0].objects[0].status, 'paused');
  const {plan, observed} = f.db.prepare('SELECT plan,observed FROM td_control_receipt WHERE requestId=?').get(requestId);
  assert.equal(JSON.parse(plan).route, 'api');
  assert.deepEqual(JSON.parse(observed), {projectId: smart, enabled: false, parentEnabled: null, related: [[task, true]]});
  assert.deepEqual(f.requests('/independent').map(row => row.identity.id), [smart, smart]);
  assert.deepEqual(f.writes(), [{accountId, id: smart, projectId: smart, edition: 'standard', layer: 'project', enabled: false}]);
  await f.refresh();
  const {standard, tasks} = f.state().accounts[0].detail;
  assert.equal(standard[0].budgetFen, 30000);
  assert.equal(standard[0].bidFen, 5000);
  assert.equal(tasks[0].enabled, true);
});

test('智擎止损独立回读发现项目原价变化时不发出暂停', async t => {
  const f = await lab(t);
  await f.security(configuration);
  await f.security(projectGrant);
  await f.refresh(data => { data.room.reportedSpendFen = 300; });
  f.change(data => { data.detail.standard[0].bidFen += 1; });
  f.safety.tick();
  await f.safety.idle();
  assert.equal((await f.admin(list)).grants[0].status, 'skipped');
  assert.deepEqual(f.writes(), []);
});

test('管理员接管中断核验、废止旧票据和租约，解除接管不恢复原策略，不触发平台广告写入', async t => {
  const f = await lab(t);
  await f.security(configuration);
  await f.op(claim);
  await f.op({...prepare, source: 'managed', leaseId: claim.leaseId});
  await assert.rejects(f.security(takeover), {status: 403});
  const gate = f.hold('/independent');
  const sending = f.op(commit);
  await gate.ready;
  const stopped = await f.admin(takeover);
  gate.release();
  assert.equal(stopped.alerts[0].code, 'takeover');
  assert.equal((await sending).state, 'cancelled');
  await assert.rejects(f.op(renewal), {status: 409});
  assert.equal((await f.admin(resume(await f.admin(list)))).policies.length, 0);
  await assert.rejects(f.op(commit), {status: 409});
  await assert.rejects(f.op(claim), {status: 409});
  await f.op({...claim, leaseId: '201'});
  await f.admin({action: 'emergency', reason: '紧急停止本组自动操作'});
  await assert.rejects(f.op({...renewal, leaseId: '201'}), {status: 409});
  assert.equal(f.writes().length, 0);
});

for (const [code, adjust] of [
  ['heartbeat', f => f.advance(90_000)],
  ['manual', f => f.refresh(data => { data.detail.marketing[0].budgetFen += 100; })],
  ['ended', f => f.refresh(data => { data.room.status = 'END'; data.room.endedAt = data.room.startedAt + 60_000; })],
  ['revoked', f => f.device('one', {managedAccountIds: []})],
  ['roomLimit', f => f.refresh(data => { data.room.reportedSpendFen = 1230; })],
]) {
  test('独立巡检触发 ' + code + ' 并阻断新的预留和续租', async t => {
    const f = await lab(t);
    await f.security(configuration);
    await f.op(claim);
    await adjust(f);
    f.safety.tick();
    f.safety.tick();
    const result = await f.admin(list);
    assert.equal(result.alerts[0]?.code, code);
    assert.equal(result.audit.filter(row => row.action === code).length, 1);
    await assert.rejects(f.op({...prepare, source: 'managed', leaseId: claim.leaseId}));
    await assert.rejects(f.op(renewal));
    assert.equal(f.writes().length, 0);
  });
}

for (const target of [unit, project]) {
  for (const reopened of [false, true]) {
    test(`托管核实暂停 ${target.edition} 后，下一次巡检${reopened ? '发现改回开启并阻止续租' : '确认仍暂停可正常续租'}`, async t => {
      const f = await lab(t);
      await f.security(configuration);
      const {edition, id} = target;
      await f.op({...claim, maxActions: 2, targets: [{edition, id, enable: false, pause: true}]});
      f.advance(1000);
      await f.op({...prepare, target, source: 'managed', leaseId: claim.leaseId});
      assert.equal((await f.op(commit)).state, 'verified');
      assert.equal(f.writes().length, 1);
      if (reopened) f.change(data => { data.detail[edition][0].enabled = true; });
      await f.refresh();
      f.safety.tick();
      f.safety.tick();
      const {alerts, audit} = await f.admin(list);
      assert.deepEqual(alerts.map(row => row.code), reopened ? ['manual'] : []);
      assert.equal(audit.filter(row => row.action === 'manual').length, Number(reopened));
      if (reopened) await assert.rejects(f.op(renewal), {status: 409});
      else assert.ok((await f.op(renewal)).leaseUntil > f.now());
      assert.equal(f.writes().length, 1);
    });
  }
}

test('实际托管收到模型服务错误后向中心上报原租约，中心独立停止授权并记录', async t => {
  const f = await lab(t);
  await f.security(configuration);
  const result = await f.managed.dispatch({...pair, targets: claim.targets, durationMinutes: 20,
    maxActions: 1, action: 'start', model: 'synthetic',
    targetCostFen: 800, targetOrders: 10}, new AbortController().signal);
  assert.equal(result.ok, true);
  for (let loop = 0; loop < 100; loop++) {
    if ((await f.admin(list)).alerts.length) break;
    await delay(10);
  }
  assert.equal(f.requests('/model').length, 1);
  assert.equal((await f.admin(list)).alerts[0]?.code, 'modelFault');
  assert.equal(f.writes().length, 0);
});

test('按同时点实单核算成本，无单消耗、成本上限和过期证据分别触发告警', async t => {
  const f = await lab(t);
  await f.security({...configuration, maxCostFen: 90});
  f.advance(65_000);
  await f.refresh(data => { data.room.reportedSpendFen = 200; });
  f.safety.tick();
  assert.equal((await f.admin(list)).alerts[0]?.code, 'cost');
  await f.admin(resume(await f.admin(list)));
  await f.security({...configuration, noOrderSpendFen: 100});
  f.advance(65_000);
  await f.refresh(data => { data.room.reportedSpendFen = 300; });
  f.safety.tick();
  assert.equal((await f.admin(list)).alerts[0]?.code, 'noOrder');
  await f.admin(resume(await f.admin(list)));
  await f.security(configuration);
  f.advance(120_000);
  f.safety.tick();
  assert.equal((await f.admin(list)).alerts[0]?.code, 'stale');
  assert.equal(f.writes().length, 0);
});

test('单独暂停授权过期、原预算变化、回读中撤回和设备撤权都阻断实际发送', async t => {
  const f = await lab(t);
  await f.security(configuration);
  await assert.rejects(f.security({...grant, durationMinutes: 1}), {status: 400});
  await f.security({...grant, durationMinutes: 2});
  f.advance(105_000);
  await f.refresh();
  f.safety.tick();
  assert.equal((await f.admin(list)).grants[0].status, 'revoked');
  assert.equal((await f.admin(list)).alerts[0].code, 'expired');
  await f.admin(resume(await f.admin(list)));
  await f.security(configuration);
  await f.security(grant);
  await f.refresh(data => {
    data.room.reportedSpendFen = 350;
    data.detail.marketing[0].budgetFen += 50;
  });
  f.safety.tick();
  assert.equal((await f.admin(list)).alerts[0].code, 'manual');
  await f.admin(resume(await f.admin(list)));
  await f.security(configuration);
  const six = {...grant, budgetFen: 5050, limitFen: 550};
  const latest = await f.security(six);
  const gate = f.hold('/independent');
  await f.refresh(data => { data.room.reportedSpendFen = 600; });
  f.safety.tick();
  await gate.ready;
  await f.security({action: 'revoke', grantId: latest.grants[0].grantId});
  gate.release();
  await f.safety.idle();
  assert.equal(f.writes().length, 0);
  await f.admin(resume(await f.admin(list)));
  await f.security(configuration);
  await f.security({...grant, id: task, edition: 'task', projectId: smart, budgetFen: 10000, limitFen: 720});
  f.device('one', {stopLossAccountIds: []});
  await f.refresh(data => { data.room.reportedSpendFen = 780; });
  f.safety.tick();
  assert.equal((await f.admin(list)).alerts[0].code, 'revoked');
  assert.equal(f.writes().length, 0);
});

test('定向溢价任务暂停回包丢失，重启不解锁也不重发，管理员凭独立回读结案', async t => {
  const f = await lab(t);
  await f.security(configuration);
  await f.security({...grant, id: task, edition: 'task', projectId: smart, budgetFen: 10000});
  await f.refresh(data => { data.room.reportedSpendFen = 325; data.drop = true; });
  f.safety.tick();
  await f.safety.idle();
  const requestId = (await f.admin(list)).pending[0].requestId;
  assert.deepEqual(f.writes(), [{accountId, id: task, projectId: smart, edition: 'task', layer: 'task', enabled: false}]);
  f.advance(10_000);
  const reviewed = await f.admin({...inspect, requestId});
  const resolve = {action: 'resolve', requestId, reviewId: reviewed.pending[0].reviewId, reason: '已核对平台原请求'};
  f.safety.recoverStartup();
  await assert.rejects(f.admin(resolve), {status: 409});
  await assert.rejects(f.admin(resume(await f.admin(list))), {status: 409});
  const checked = await f.admin({...inspect, requestId});
  const result = await f.admin({...resolve, reviewId: checked.pending[0].reviewId});
  assert.equal(result.pending.length, 0);
  assert.equal(result.grants[0].status, 'verified');
  assert.equal(f.writes().length, 1);
});

test('同场采用最严总消耗上限，各户独立止损金额和方向保持不变，人工仍可单独暂停', async t => {
  const f = await lab(t, true);
  await f.security({...configuration, roomLimitFen: 300, accountLimitFen: 250});
  const second = await f.security({...configuration, accountId: linked});
  assert.deepEqual(second.policies.map(row => row.effectiveRoomLimitFen), [300, 300]);
  await f.security({...grant, accountId: linked, limitFen: 500});
  await f.op({...claim, accountId: linked});
  await f.refresh(data => { data.room.reportedSpendFen = 170; data.linkedFen = 180; });
  await assert.rejects(f.op({...renewal, accountId: linked}), {status: 409});
  f.safety.tick();
  await f.safety.idle();
  const current = await f.admin(list);
  assert.deepEqual(current.alerts.map(row => row.code), ['roomLimit', 'roomLimit']);
  assert.equal(current.grants[0].status, 'armed');
  assert.equal(current.alerts.find(row => row.accountId === linked).detail, 'protected');
  assert.equal(f.writes().length, 0);
  await f.admin(resume(await f.admin(list)));
  await assert.rejects(f.op({...claim, leaseId: '201'}), {status: 409});
  await f.op(prepare);
  assert.equal((await f.op(commit)).state, 'verified');
  assert.deepEqual(f.writes(), [{accountId, id, projectId, edition: 'marketing', layer: 'promotion', enabled: false}]);
});

test('设备失联后保留原托管范围，下播只读核查原项目、任务和单元开关，不自动暂停', async t => {
  const f = await lab(t);
  await f.security(configuration);
  await f.op({...claim, targets: [...claim.targets,
    {id: smart, edition: 'standard', enable: false, pause: true},
    {id: task, edition: 'task', enable: false, pause: true}]});
  f.advance(90_000);
  f.safety.tick();
  await f.safety.idle();
  const initial = (await f.admin(list)).alerts[0];
  assert.equal(initial.code, 'heartbeat');
  assert.equal(initial.objects.length, 3);
  assert.ok(initial.objects.every(row => row.status === 'enabled'));
  await f.refresh(data => {
    data.room.status = 'END';
    data.room.endedAt = data.room.startedAt + 100_000;
    data.detail.marketing[0].enabled = false;
    data.detail.tasks = [];
  });
  f.safety.tick();
  await f.safety.idle();
  const checked = (await f.admin(list)).alerts[0];
  assert.deepEqual(checked.objects.map(row => [row.id, row.status]),
    [[id, 'paused'], [smart, 'enabled'], [task, 'unknown']]);
  assert.match(checked.message, /下播后核查开关，仍开启 1 个，已暂停 1 个，未核实 1 个/);
  assert.equal(f.requests('/independent').length, 6);
  assert.equal(f.writes().length, 0);
});

test('回环中心 HTTP 经团队授权、风险配置、独立暂停和巨量写入协议完成一次暂停', async t => {
  const f = await lab(t);
  const directory = await mkdtemp(join(tmpdir(), 'td-r-'));
  const socketPath = join(directory, 's');
  const accountIds = [accountId];
  const operator = randomUUID(), admin = randomUUID();
  const digest = token => createHash('sha256').update(token).digest('hex');
  const devices = [{id: 'desk', tokenHash: digest(operator), accountIds, controlAccountIds: accountIds},
    {id: 'admin', tokenHash: digest(admin), accountIds}];
  let service;
  const broker = socketServer(socket => {
    socket.on('error', () => {});
    socket.end(JSON.stringify({app_id: JSON.rawJSON(orgbravoAppId), access_token: randomUUID(),
      access_token_expires_at: f.now() + 60_000}));
  });
  t.after(async () => {
    await service?.close();
    await new Promise(resolve => broker.close(resolve));
    await rm(directory, {recursive: true, force: true});
  });
  broker.listen(socketPath);
  await once(broker, 'listening');
  const write = createLoopbackWriter({appId: orgbravoAppId, socketPath, port: f.port, now: f.now});
  const options = {directory, devices, now: f.now, ocean: f.ocean, orders: f.orders,
    collectionAccountIds: accountIds, requireManagedPolicy: true, intervalMs: 3_600_000,
    adminDeviceIds: ['admin'], stopLossAccountIds: accountIds, write};
  service = await startCenter(options);
  await service.center.tick();
  async function request(token, domain, body, status) {
    const response = await fetch(service.url + '/api/control', {method: 'POST', headers: {
      Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
      body: JSON.stringify(domain ? {action: 'workspace', domain, request: body} : body),
      signal: AbortSignal.timeout(5000), redirect: 'error'});
    const raw = await response.text();
    assert.equal(response.status, status, raw.slice(0, 200));
    assert.ok(![admin, operator, digest(operator), digest(admin)].some(key => raw.includes(key)));
    return JSON.parse(raw).data;
  }
  await request(operator, 'safety', configuration, 403);
  await request(admin, 'team', {action: 'save', version: 0, name: '测试投手', deviceId: 'desk',
    expiresAt: null, viewIds: accountIds, controlIds: accountIds, managedIds: accountIds}, 200);
  await request(operator, 'safety', configuration, 200);
  await request(admin, 'safety', grant, 403);
  await request(operator, 'safety', grant, 200);
  await request(operator, null, claim, 200);
  f.change(data => { data.room.reportedSpendFen = 480; });
  f.advance(15_000);
  service.center.refresh('desk', accountIds, accountIds);
  await service.center.tick();
  let state;
  for (let i = 0; i < 100; i++) {
    state = await request(admin, 'safety', list, 200);
    if (state.grants[0].status === 'verified') break;
    await delay(10);
  }
  assert.equal(state.grants[0].status, 'verified');
  assert.equal(state.grants[0].deviceId, 'desk');
  assert.equal(state.alerts[0].code, 'stopLoss');
  assert.equal(f.requests(pausePath).length, 1);
  assert.equal(f.requests('/independent').length, 2);
  await request(operator, null, renewal, 409);
  await service.close();
  service = await startCenter(options);
  await service.center.tick();
  const restored = await request(admin, 'safety', list, 200);
  assert.equal(restored.grants[0].status, 'verified');
  await request(admin, 'safety', resume(restored), 200);
  await request(operator, null, {...prepare, target: project}, 200);
  await request(operator, null, commit, 200);
  const path = '/open_api/v3.0/project/status/update/';
  assert.equal(f.requests(path).length, 1);
  await request(admin, 'safety', inspect, 409);
  f.advance(10_000);
  const reviewed = await request(admin, 'safety', inspect, 200);
  const receipt = reviewed.pending[0];
  assert.equal(receipt.outcome, 'skipped');
  assert.equal(receipt.canClose, true);
  const closed = await request(admin, 'safety', {action: 'resolve', requestId: receipt.requestId,
    reviewId: receipt.reviewId, reason: '接口响应异常，管理员复核原值'}, 200);
  assert.equal(f.requests(path).length, 1);
  assert.equal(closed.pending.length, 0);
  assert.equal(f.requests(pausePath).length, 1);
});

test('托管提交出现未决回执后停止原租约，复核时撤权保留未决，核实结案后另行解除接管', async t => {
  const f = await lab(t);
  await f.security(configuration);
  await f.op(claim);
  f.change(data => { data.drop = true; });
  await f.op({...prepare, source: 'managed', leaseId: claim.leaseId});
  assert.equal((await f.op(commit)).state, 'pending');
  f.advance(10_000);
  f.safety.tick();
  await f.safety.idle();
  await assert.rejects(f.op(renewal), {status: 409});
  const checked = await f.admin(inspect);
  const first = {action: 'resolve', requestId: '301', reviewId: checked.pending[0].reviewId, reason: '读取原请求现值'};
  const gate = f.hold('/independent');
  const closing = f.admin(first);
  await gate.ready;
  f.device('admin', {managedAccountIds: [], controlAccountIds: [], adminAccountIds: []});
  gate.release();
  await assert.rejects(closing, {status: 403});
  const review = await f.safety.dispatch('admin2', inspect);
  const resolved = await f.safety.dispatch('admin2', {...first, reviewId: review.pending[0].reviewId});
  assert.equal(resolved.pending.length, 0);
  assert.deepEqual(resolved.alerts.map(row => row.code), ['pendingHandover']);
  assert.deepEqual((await f.safety.dispatch('admin2', resume(resolved))).alerts, []);
  assert.equal(f.writes().length, 1);
});

test('管理员紧急停止撤销发送前的人工暂停，投手可重新申请暂停或降低增幅', async t => {
  const f = await lab(t);
  await f.op(prepare);
  const gate = f.hold('/independent');
  const closing = f.op(commit);
  await gate.ready;
  await f.admin(emergency);
  gate.release();
  assert.equal((await closing).state, 'cancelled');
  assert.equal((await f.op(commit)).state, 'cancelled');
  assert.equal(f.writes().length, 0);
  const target = {...pair, edition: 'task', id: task, rate: 25};
  await assert.rejects(f.op({...prepare, requestId: '302', target}), {status: 409});
  await f.op({...prepare, requestId: '303', target: {...target, rate: 15}});
  assert.equal((await f.op({...commit, requestId: '303'})).state, 'verified');
  await f.refresh();
  await f.op({...prepare, requestId: '304'});
  assert.equal((await f.op({...commit, requestId: '304'})).state, 'verified');
  assert.deepEqual(f.writes(), [
    {accountId, id: task, projectId: smart, edition: 'task', layer: 'task', rate: 15},
    {accountId, id, projectId, edition: 'marketing', layer: 'promotion', enabled: false}]);
});

for (const [field, limit, from] of [['budgetFen', 'budgetLimit', 30000], ['bidFen', 'bidLimit', 5000]]) {
  test('智擎' + (field === 'budgetFen' ? '预算' : '出价') + '上调须有资金策略，紧急停止后只允许另行申请下调', async t => {
    const f = await lab(t);
    await f.refresh(data => {
      Object.assign(data.detail.standard[0], {budgetMode: 'BUDGET_MODE_DAY', bidField: 'cpa_bid'});
    });
    const scope = {edition: 'standard', id: smart};
    const adjust = to => ({...claim, targets: [{...scope, [limit]: {from, to}}]});
    await assert.rejects(f.op(adjust(from + 100)), {status: 409, message: /资金风控策略/u});
    await f.op(adjust(from - 100));
    await f.op({...renewal, action: 'releaseManaged'});
    await f.admin(emergency);
    const target = {...pair, ...scope, [field]: from + 100};
    if (field === 'bidFen') {
      await assert.rejects(f.op({...prepare, target}), {status: 400, message: /关联的溢价任务/u});
      await f.refresh(data => {
        Object.assign(data.detail.tasks[0], {enabled: false, reasons: ['DISABLE'], status: 'UNADJUSTED'});
      });
    }
    await assert.rejects(f.op({...prepare, target}), {status: 409});
    await assert.rejects(f.op({...prepare, target: {...target, enabled: false}}), {status: 400});
    const ready = await f.op({...prepare, target: {...target, [field]: from - 100}});
    assert.equal(ready.state, 'prepared');
    assert.equal(ready.previous, from);
    assert.equal((await f.op({action: 'cancel', requestId: ready.requestId})).state, 'cancelled');
    assert.deepEqual(f.writes(), []);
  });
}

test('强制接管旧版智擎暂停请求，保留原未决锁、回读结果和最早核查时间，禁止重发', async t => {
  const f = await lab(t);
  await f.op({...prepare, target: project});
  const review = {action: 'review', requestId: '301'};
  const receipt = () => f.db.prepare('SELECT * FROM td_control_receipt WHERE requestId=?').get('301');
  const reviewAfter = f.now() + 4_000;
  f.db.prepare(`UPDATE td_control_receipt SET plan=json_remove(plan,'$.route'), state='pending', step=1,
    sentAt=?, reviewAfter=? WHERE requestId=? AND state='granted'`).run(f.now(), reviewAfter, '301');
  await assert.rejects(f.admin(inspect), {status: 409});
  f.advance(4_000);
  assert.equal((await f.op(review)).state, 'pending');
  const prior = receipt();
  assert.equal(prior.reviewAfter, reviewAfter);
  assert.equal(JSON.parse(prior.observed).enabled, true);
  const handedOver = await f.admin(takeover);
  assert.deepEqual({...receipt()}, {...prior, revokedAt: f.now()});
  assert.equal(handedOver.pending[0].reviewAfter, reviewAfter);
  assert.equal(handedOver.pending[0].observedAt, prior.observedAt);
  assert.equal((await f.op(commit)).state, 'pending');
  await assert.rejects(f.admin(resume(await f.admin(list))), {status: 409});
  await assert.rejects(f.op({...prepare, requestId: '302'}), {status: 409});
  f.change(data => { data.detail.standard[0].enabled = false; });
  assert.equal((await f.op(review)).state, 'pending');
  const {reviewId, outcome} = (await f.admin(inspect)).pending[0];
  assert.equal(outcome, 'verified');
  const resolved = await f.admin({action: 'resolve', requestId: '301', reviewId, reason: '管理员已核实原项目暂停'});
  assert.deepEqual(resolved.pending, []);
  assert.equal(receipt().state, 'verified');
  assert.equal(f.writes().length, 0);
});

test('紧急停止中断已经发出的单元暂停，保留核查期限且不会重发', async t => {
  const f = await lab(t);
  await f.op(prepare);
  const gate = f.hold('/write');
  const sending = f.op(commit);
  await gate.ready;
  const receipt = () => f.db.prepare('SELECT * FROM td_control_receipt WHERE requestId=?').get('301');
  const prior = receipt();
  assert.equal(prior.state, 'pending');
  assert.equal(prior.reviewAfter, f.now() + 10_000);
  await f.admin(emergency);
  gate.release();
  assert.equal((await sending).state, 'pending');
  assert.deepEqual({...receipt()}, {...prior, revokedAt: f.now()});
  await assert.rejects(f.admin(inspect), {status: 409});
  assert.equal((await f.op(commit)).state, 'pending');
  f.advance(10_000);
  assert.equal((await f.admin(inspect)).pending[0].outcome, 'verified');
  assert.equal(f.writes().length, 1);
});

test('自动触发全场消耗上限时保留在途人工暂停，未配置本户策略也无法继续放量', async t => {
  const f = await lab(t, true);
  await f.security({...configuration, accountId: linked, roomLimitFen: 300});
  await f.op(prepare);
  const gate = f.hold('/independent');
  const sending = f.op(commit);
  await gate.ready;
  await f.refresh(data => { data.linkedFen = 200; });
  f.safety.tick();
  assert.equal((await f.admin(list)).alerts[0].code, 'roomLimit');
  gate.release();
  assert.equal((await sending).state, 'verified');
  await f.refresh();
  await assert.rejects(f.op({...prepare, requestId: '302', target: {...unit, enabled: true}}), {status: 409});
  assert.equal(f.writes().length, 1);
});

test('尚未轮询时同场最严上限已生效，其他关联户的手动增幅也在发送前拦截', async t => {
  const f = await lab(t, true);
  await f.security({...configuration, accountId: linked, roomLimitFen: 300});
  const target = {...pair, edition: 'task', id: task, rate: 25};
  await f.op({...prepare, target});
  const gate = f.hold('/independent');
  const sending = f.op(commit);
  await gate.ready;
  await f.refresh(data => { data.linkedFen = 200; });
  gate.release();
  assert.equal((await sending).state, 'failed');
  assert.equal(f.writes().length, 0);
});

const bindingKey = Symbol.for('orgbravo.orderBinding');

async function replaceBinding(f) {
  const current = () => f.state().rooms.find(row => row.roomId === roomId);
  const before = current();
  await f.rebind(accountId);
  const after = current();
  assert.equal(typeof before[bindingKey], 'string');
  assert.equal(typeof after[bindingKey], 'string');
  assert.notEqual(after[bindingKey], before[bindingKey]);
  assert.ok(after.costBasis);
  assert.equal(after.orderCount, before.orderCount);
  assert.equal(after.sessionSpendFen, before.sessionSpendFen);
  assert.deepEqual(after.costBasis, before.costBasis);
  return [before[bindingKey], after[bindingKey]];
}

test('相同单量和消耗的新订单归属停用原策略、租约和独立暂停授权，响应不含内部摘要', async t => {
  const f = await lab(t);
  const policy = await f.security(configuration);
  const stop = await f.security(grant);
  const lease = await f.op(claim);
  const ticket = await f.op({...prepare, source: 'managed', leaseId: claim.leaseId});
  const bindings = await replaceBinding(f);
  await assert.rejects(f.op(renewal), {status: 409});
  await assert.rejects(f.op(commit), {status: 409});
  const alert = await f.admin(list);
  assert.equal(alert.alerts[0].code, 'ended');
  assert.equal(alert.grants[0].status, 'revoked');
  const history = await f.op({action: 'history', accountId});
  assert.equal(history.rows[0].state, 'cancelled');
  const encoded = JSON.stringify([policy, stop, lease, ticket, f.state(), alert, history]);
  for (const word of ['orderBinding', ...bindings]) assert.equal(encoded.includes(word), false);
  assert.deepEqual(f.writes(), []);
});

test('同场多户的纯暂停租约采用原设备可见范围，其他设备范围较小不会撤销原租约，改绑后禁止续租', async t => {
  const f = await lab(t, true);
  await f.op(claim);
  f.device('other', {accountIds: [accountId], controlAccountIds: [accountId], managedAccountIds: []});
  await assert.rejects(f.operations.dispatch('other', prepare), {status: 409});
  assert.ok((await f.op(renewal)).leaseUntil > f.now());
  await replaceBinding(f);
  await assert.rejects(f.op(renewal), {status: 409});
  assert.equal((await f.admin(list)).alerts[0].code, 'ended');
  assert.deepEqual(f.writes(), []);
});

test('人工暂停写前回读期间订单归属变化，旧请求不能发送', async t => {
  const f = await lab(t, true);
  await f.op(prepare);
  const gate = f.hold('/independent');
  const sending = f.op(commit);
  await gate.ready;
  const bindings = await replaceBinding(f);
  gate.release();
  assert.equal((await sending).state, 'failed');
  assert.equal((await f.op(commit)).state, 'failed');
  const external = JSON.stringify(f.requests('/independent'));
  for (const word of ['orderBinding', ...bindings]) assert.equal(external.includes(word), false);
  assert.deepEqual(f.writes(), []);
});

test('独立止损达到触发金额后，在独立回读时改绑同额订单不能沿用原授权', async t => {
  const f = await lab(t);
  await f.security(configuration);
  await f.security(grant);
  f.advance(65_000);
  await f.refresh(data => { data.room.reportedSpendFen = 350; });
  const gate = f.hold('/independent');
  f.safety.tick();
  await gate.ready;
  await replaceBinding(f);
  gate.release();
  await f.safety.idle();
  const view = await f.admin(list);
  assert.equal(view.grants[0].status, 'skipped');
  assert.deepEqual(view.pending, []);
  assert.deepEqual(f.writes(), []);
});

test('无关直播间改绑保持当前策略、续租和获准的托管暂停', async t => {
  const f = await lab(t, 'otherRoom');
  const binding = () => f.state().rooms.find(row => row.roomId === roomId)[bindingKey];
  const original = binding();
  await f.security(configuration);
  await f.op(claim);
  await f.op({...prepare, source: 'managed', leaseId: claim.leaseId});
  await f.rebind(linked);
  assert.equal(binding(), original);
  assert.ok((await f.op(renewal)).leaseUntil > f.now());
  assert.equal((await f.op(commit)).state, 'verified');
  assert.deepEqual((await f.admin(list)).alerts, []);
  assert.deepEqual(f.writes(), [{accountId, id, projectId, edition: 'marketing', layer: 'promotion', enabled: false}]);
});

test('投手正在复核时由管理员接管，迟到的匹配回读不能解除未决锁', async t => {
  const f = await lab(t);
  f.change(data => { data.drop = true; });
  await f.op(prepare);
  assert.equal((await f.op(commit)).state, 'pending');
  f.advance(10_000);
  const gate = f.hold('/independent');
  const reviewing = f.op({action: 'review', requestId: '301'});
  await gate.ready;
  await f.admin(takeover);
  gate.release();
  assert.equal((await reviewing).state, 'pending');
  const pending = (await f.admin(list)).pending[0];
  assert.equal(pending.observedAt, null);
  assert.equal(pending.canInspect, true);
  assert.equal((await f.admin(inspect)).pending[0].outcome, 'verified');
  assert.equal(f.writes().length, 1);
});

test('独立暂停回包丢失后下播，另行核对原对象开关并保留原未决锁和结案证据', async t => {
  const f = await lab(t);
  await f.security(configuration);
  await f.security(grant);
  await f.refresh(data => { data.room.reportedSpendFen = 330; data.drop = true; });
  f.safety.tick();
  await f.safety.idle();
  const [pending] = (await f.admin(list)).pending;
  assert.equal(pending.source, 'safety');
  const receipt = () => f.db.prepare('SELECT * FROM td_control_receipt WHERE requestId=?').get(pending.requestId);
  const original = receipt();
  await f.refresh(data => { data.room.status = 'END'; data.room.endedAt = f.now(); });
  f.safety.tick();
  await f.safety.idle();
  const ended = await f.admin(list);
  assert.equal(ended.pending[0].requestId, pending.requestId);
  assert.deepEqual(receipt(), original);
  const alert = ended.alerts.find(row => row.code === 'stopLoss');
  assert.match(alert.message, /下播后核查开关/u);
  assert.equal(alert.objects[0].status, 'paused');
  assert.equal(f.requests('/independent').length, 2);
  assert.equal(f.writes().length, 1);
});

test('独立暂停发出后父项目预算变化，回读开关一致仍需保留原请求并禁止重复发送', async t => {
  const f = await lab(t);
  await f.security(configuration);
  await f.security({...grant, id: task, edition: 'task', projectId: smart, budgetFen: 10000});
  await f.refresh(data => { data.room.reportedSpendFen = 330; });
  const gate = f.hold('/write');
  f.safety.tick();
  await gate.ready;
  f.change(data => { data.detail.standard[0].budgetFen += 1; });
  gate.release();
  await f.safety.idle();
  const [{requestId}] = (await f.admin(list)).pending;
  f.advance(10_000);
  f.safety.tick();
  const [review] = (await f.admin({...inspect, requestId})).pending;
  assert.equal(review.observed.enabled, false);
  assert.equal(review.outcome, null);
  assert.equal(review.canClose, false);
  await assert.rejects(f.admin({action: 'resolve', requestId, reviewId: review.reviewId,
    reason: '父项目预算不一致'}), {status: 409});
  await assert.rejects(f.admin(resume(await f.admin(list))), {status: 409});
  assert.equal(f.writes().length, 1);
});

test('关联户可见范围缩小后原房间绑定失效，尚未发送的人工暂停不可沿用', async t => {
  const f = await lab(t, true);
  await f.op(prepare);
  const gate = f.hold('/independent');
  const sending = f.op(commit);
  await gate.ready;
  f.device('one', {accountIds: [accountId], controlAccountIds: [accountId]});
  gate.release();
  assert.equal((await sending).state, 'failed');
  assert.deepEqual(f.writes(), []);
});
