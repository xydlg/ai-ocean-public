import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createControl} from '../src/orgbravo/control.mjs';
import {createIsolatedControl} from '../src/orgbravo/control-execution.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';

const accountId = '9100000000000000001', roomId = '9100000000000000002', awemeId = 'Lab_007';
const smartId = '9100000000000000003', parentId = '9100000000000000004', unitId = '9100000000000000005';
const taskId = '9100000000000000006', device = 'isolated-1';
const standard = {accountId, roomId, edition: 'standard', id: smartId, enabled: false};
const marketing = {accountId, roomId, edition: 'marketing', id: unitId, enabled: true};
const premium = {accountId, roomId, edition: 'task', id: taskId, enabled: true};
const preview = target => ({action: 'preview', ...target});

function data(at) {
  const ad = {awemeId, enabled: false, projectId: parentId, parentEnabled: false};
  const detail = {
    standard: [{awemeId, enabled: true, id: smartId, projectId: smartId}],
    marketing: [{...ad, id: unitId}, {...ad, id: '9100000000000000007'}],
    tasks: [{id: taskId, projectId: smartId, enabled: false}], materials: [], partial: false,
  };
  const room = {roomId, anchorId: '901', awemeId, name: '合成主播', status: 'LIVING', startedAt: at - 10_000,
    endedAt: null, observedAt: at, accountIds: [accountId]};
  const account = {accountId, name: '隔离户', awemes: [{awemeId, name: room.name}], detail, detailAt: at, stale: false};
  return {company: 'orgbravo', version: '2.0', asOf: at, accounts: [account], rooms: [room], watch: [accountId]};
}

async function fixture(t, sourceIds = [accountId], materialCount = 0) {
  const directory = mkdtempSync(join(tmpdir(), 'td-control-'));
  const connections = [], services = [], gates = new Set();
  let time = Date.UTC(2026, 0, 10, 4), sourceReads = 0;
  const now = () => time;
  function open(file) {
    const db = new DatabaseSync(join(directory, file));
    connections.push(db);
    return db;
  }
  const platform = open('platform.sqlite');
  platform.exec(`CREATE TABLE object (value TEXT);
    CREATE TABLE events (route TEXT, action TEXT, layer TEXT, requestId TEXT);
    CREATE TABLE permissions (device TEXT, accountId TEXT, PRIMARY KEY(device, accountId));
    CREATE TABLE refresh (accountId TEXT)`);
  platform.prepare('INSERT INTO object VALUES (?)').run(JSON.stringify(data(now())));
  const permit = platform.prepare('INSERT INTO permissions VALUES (?,?)');
  function allow(ids) {
    platform.prepare('DELETE FROM permissions WHERE device=?').run(device);
    for (const id of ids) permit.run(device, id);
  }
  allow([accountId]);
  permit.run('second', accountId);
  const snapshot = () => JSON.parse(platform.prepare('SELECT value FROM object').get().value);
  function change(operation) {
    const view = snapshot();
    operation(view.accounts[0], view.rooms[0], view);
    platform.prepare('UPDATE object SET value=?').run(JSON.stringify(view));
  }
  function hold(action) {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    gates.add({action, entered, release});
    return {entered: entered.promise, release: release.resolve};
  }
  const server = createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      const [, route, action] = req.url.split('/');
      res.setHeader('Content-Type', 'application/json');
      const send = value => res.end(JSON.stringify(value));
      const view = snapshot(), account = view.accounts[0], {detail} = account;
      if (route === 'source') {
        sourceReads++;
        if (action === 'detail' && materialCount) detail.materials = Array.from({length: materialCount}, (_, index) =>
          ({id: String(1000 + index), edition: 'standard', projectId: smartId, adId: smartId, spendFen: 123, shows: 5, clicks: 1, paid: 0}));
        const rows = {directory: sourceIds.map(id => ({accountId: id, name: account.name})),
          costs: sourceIds.map(id => ({accountId: id, spendFen: 150})),
          awemes: account.awemes, rooms: view.rooms, detail};
        return send(rows[action]);
      }
      assert.equal(body.company, 'orgbravo');
      assert.equal(body.accountId, accountId);
      assert.equal(Object.hasOwn(body, 'enabled'), action === 'write');
      assert.equal(route, 'api');
      platform.prepare('INSERT INTO events VALUES (?,?,?,?)').run(route, action, body.layer ?? null, body.requestId);
      if (action === 'write') {
        assert.equal(req.method, 'POST');
        assert.ok(body.expiresAt > now());
        const rows = detail[body.edition === 'task' ? 'tasks' : body.edition];
        const target = rows.find(row => row.id === body.id && row.projectId === body.projectId);
        if (body.layer === 'project' && body.edition === 'marketing') {
          assert.equal(target.parentEnabled, body.expected);
          assert.equal(target.enabled, true);
          for (const row of rows) if (row.projectId === body.projectId) row.parentEnabled = body.enabled;
        } else {
          assert.equal(target.enabled, body.expected);
          target.enabled = body.enabled;
        }
        platform.prepare('UPDATE object SET value=?').run(JSON.stringify(view));
      }
      const gate = [...gates].find(item => item.action === action && !item.busy);
      if (gate) {
        gate.busy = true;
        gate.entered.resolve();
        await gate.release.promise;
        gates.delete(gate);
      }
      return send(action === 'write' ? {ok: true} : {company: 'orgbravo', accountId, detail, observedAt: now()});
    } catch (error) {
      res.writeHead(422).end();
      failures.push(error);
    }
  });
  const failures = [];
  t.after(async () => {
    for (const gate of gates) gate.release.resolve();
    for (const service of services.reverse()) await service.close();
    const done = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await done;
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(directory, {recursive: true, force: true});
    assert.deepEqual(failures, []);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function request(path, options) {
    const response = await fetch(origin + path, {...options, redirect: 'error'});
    assert.equal(response.status, 200);
    return response.json();
  }
  const ocean = Object.fromEntries(['directory', 'costs', 'awemes', 'rooms', 'detail'].map(kind =>
    [kind, () => request('/source/' + kind)]));
  function adapter(route) {
    function submit(action, {signal, ...body}) {
      return request('/' + route + '/' + action, {method: 'POST', signal, body: JSON.stringify(body)});
    }
    return {read: input => submit('read', input), write: input => submit('write', input)};
  }
  const refresh = (_device, _ids, selected) => platform.prepare('INSERT INTO refresh VALUES(?)').run(selected[0]);
  const allowedIdsFor = id => platform.prepare('SELECT accountId FROM permissions WHERE device=?').all(id).map(row => row.accountId);
  function create(timeoutMs = 1_000) {
    const db = open('control.sqlite');
    const control = createIsolatedControl({environment: 'isolated', db, now, snapshot, refresh, allowedIdsFor,
      api: adapter('api'), timeoutMs});
    services.push(control);
    return {db, control};
  }
  function events() {
    return platform.prepare('SELECT route,action,layer FROM events ORDER BY rowid').all()
      .map(({route, action, layer}) => [route, action, layer].filter(Boolean).join('/'));
  }
  return {create, snapshot, change, refresh, ocean, directory, services, now, hold, events,
    advance: ms => { time += ms; }, allow, sourceReads: () => sourceReads,
    grant: (requestId, target) => ({requestId, ...target, expiresAt: now() + 45_000})};
}

async function start(lab, accountIds) {
  const token = randomUUID();
  const devices = [{id: device, tokenHash: createHash('sha256').update(token).digest('hex'), accountIds}];
  const service = await startCenter({directory: join(lab.directory, 'center'), port: 0, host: '127.0.0.1',
    collectionAccountIds: accountIds,
    devices, ocean: lab.ocean, orders: null, spiTasks: [], now: lab.now, intervalMs: 60_000});
  lab.services.push(service);
  async function post(path, body) {
    const response = await fetch(service.url + '/api/' + path, {method: 'POST', body: JSON.stringify(body),
      headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'}, redirect: 'error'});
    return {status: response.status, data: await response.json()};
  }
  await service.center.tick();
  assert.equal((await post('watch', {accountIds})).status, 200);
  await service.center.tick();
  return {service, post};
}

test('中心 HTTP 只开放企业乙预演，验证状态码、路由和读写边界', async t => {
  const lab = await fixture(t);
  const {service, post} = await start(lab, [accountId]);
  for (const [target, route, text] of [[standard, 'api', /智擎项目/], [marketing, 'api', /另行授权/],
    [premium, 'api', /定向溢价/]]) {
    const result = await post('control', preview(target));
    assert.equal(result.status, 200);
    assert.deepEqual(result.data, {ok: true, executable: false, route, message: result.data.message});
    assert.match(result.data.message, text);
    assert.match(result.data.message, /已核实/);
  }
  for (const input of [{...standard, id: 8}, {...marketing, roomId: null}, {...premium, enabled: 1},
    {...standard, edition: 'api'}, {...marketing, parentId}]) {
    assert.equal((await post('control', preview(input))).status, 400);
  }
  assert.equal((await post('control', preview({...standard, accountId: '888'}))).status, 403);
  for (const action of ['authorize', 'execute', 'revoke', 'review', 'write']) {
    assert.equal((await post('control', {...standard, action})).status, 403);
  }
  assert.equal(service.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
  assert.deepEqual(lab.events(), []);
});

test('六户大明细超出默认快照上限时，预演单独读取目标户并保留整份订阅', async t => {
  const ids = Array.from({length: 6}, (_, index) => '920000000000000000' + (index + 1));
  const lab = await fixture(t, ids, 18_000);
  const {service, post} = await start(lab, ids);
  await service.center.tick();
  const full = service.center.snapshot(device, ids);
  assert.equal(full.health.detailTruncated, true);
  const omitted = full.accounts.find(row => row.detail === null);
  assert.ok(omitted);
  const before = lab.sourceReads();
  const result = await post('control', preview({...standard, accountId: omitted.accountId}));
  assert.equal(result.status, 200);
  assert.match(result.data.message, /证据已核实/);
  assert.deepEqual(service.center.snapshot(device, ids, 'summary').watch, ids);
  assert.equal(lab.sourceReads(), before);
});

test('预演逐项拦截房间、抖音号、父子关系、重复对象和失效证据', async t => {
  const lab = await fixture(t);
  const {db} = lab.create();
  const previewer = createControl({db, now: lab.now, snapshot: lab.snapshot, refresh: lab.refresh});
  const cases = [
    [standard, account => { account.accountId = '123'; }, /广告户/],
    [standard, (_, room) => { room.status = 'PAUSE'; }, /未在播/],
    [standard, (_, room) => { room.endedAt = lab.now(); }, /未在播/],
    [standard, (_, room) => { room.accountIds = []; }, /未绑定/],
    [standard, (_, room, view) => { view.rooms.push({...room, roomId: '504'}); }, /多个在播场次/],
    [standard, (_, room) => { room.observedAt -= 120_000; room.startedAt -= 200_000; }, /过期/],
    [standard, account => { account.stale = true; }, /过期/],
    [standard, account => { account.detailAt = lab.now() + 1; }, /过期/],
    [standard, account => { account.awemes = []; }, /抖音号/],
    [standard, account => { account.detail.standard[0].awemeId = 'Lab_008'; }, /抖音号/],
    [standard, account => { account.detail.standard[0].accountId = '777'; }, /户号不一致/],
    [standard, account => { account.detailOmitted = true; }, /明细不完整/],
    [standard, account => { account.detail.standard.push(account.detail.standard[0]); }, /唯一/],
    [standard, account => { account.detail.partial = true; }, /不完整/],
    [marketing, account => { account.detail.marketing[1].enabled = true; }, /兄弟/],
    [marketing, account => { account.detail.marketing[0].parentEnabled = null; }, /父项目开关/],
    [marketing, account => { account.detail.marketing[1].enabled = null; }, /兄弟/],
    [premium, account => { account.detail.tasks[0].projectId = '404'; }, /父项目/],
    [premium, account => { account.detail.standard[0].enabled = false; }, /已关闭/],
    [premium, account => { account.detail.standard[0].awemeId = 'Lab_009'; }, /抖音号/],
  ];
  for (const [target, change, reason] of cases) {
    lab.change((_, __, view) => {
      Object.assign(view, data(lab.now()));
      change(view.accounts[0], view.rooms[0], view);
    });
    const result = await previewer.dispatch(device, [accountId], preview(target));
    assert.equal(result.executable, false);
    assert.match(result.message, reason);
  }
  previewer.close();
  await assert.rejects(previewer.dispatch(device, [accountId], preview(standard)), {status: 503});
  assert.deepEqual(lab.events(), []);
});

test('逐笔授权按版本分流，标准版父子分层提交并独立回读，暂停只改单元', async t => {
  const lab = await fixture(t);
  const {control} = lab.create();
  assert.throws(() => createIsolatedControl({environment: 'production'}), /隔离/);
  assert.throws(() => control.authorize(device, lab.grant('1', marketing)), /明确授权/);
  assert.throws(() => control.authorize(device, lab.grant('1', {...marketing, parentId: '9'})), /明确授权/);
  const start = lab.grant('1', {...marketing, parentId});
  assert.equal(control.authorize(device, start).state, 'granted');
  await assert.rejects(control.execute('second', '1'), /当前设备/);
  const first = await control.execute(device, '1');
  assert.equal(first.state, 'verified');
  assert.equal(first.step, 2);
  assert.deepEqual(await control.execute(device, '1'), first);
  assert.throws(() => control.authorize(device, {...start, enabled: false, parentId: undefined}), /已有记录/);
  control.authorize(device, lab.grant('2', {...marketing, enabled: false}));
  assert.equal((await control.execute(device, '2')).state, 'verified');
  assert.ok(lab.snapshot().accounts[0].detail.marketing.every(row => row.parentEnabled && !row.enabled));
  control.authorize(device, lab.grant('3', premium));
  assert.equal((await control.execute(device, '3')).state, 'verified');
  control.authorize(device, lab.grant('4', premium));
  assert.equal((await control.execute(device, '4')).state, 'unchanged');
  control.authorize(device, lab.grant('5', standard));
  assert.equal((await control.execute(device, '5')).state, 'verified');
  assert.throws(() => control.authorize(device, lab.grant('6', {...standard, enabled: true})), /定向溢价/);
  assert.deepEqual(lab.events(), ['api/read', 'api/write/promotion', 'api/read', 'api/write/project', 'api/read',
    'api/read', 'api/write/promotion', 'api/read', 'api/read', 'api/write/task', 'api/read', 'api/read',
    'api/read', 'api/write/project', 'api/read']);
});

test('双连接争用、重复执行、撤权、到期和重新绑定均在提交前中止', async t => {
  const lab = await fixture(t);
  const {control: one} = lab.create(), {control: two} = lab.create();
  const gate = lab.hold('read');
  one.authorize(device, lab.grant('10', standard));
  await assert.rejects(two.execute(device, '10'), /重新授权/);
  const executing = one.execute(device, '10');
  await gate.entered;
  assert.equal((await two.execute(device, '10')).state, 'checking');
  assert.throws(() => two.authorize('second', lab.grant('11', premium)), /本户已有/);
  assert.equal(two.revoke('second', '10'), false);
  assert.equal(two.revoke(device, '10'), true);
  gate.release();
  assert.equal((await executing).state, 'revoked');
  one.authorize(device, {...lab.grant('12', premium), expiresAt: lab.now() + 30});
  lab.advance(30);
  assert.equal((await one.execute(device, '12')).state, 'expired');
  assert.throws(() => one.authorize(device, {...lab.grant('13', standard), expiresAt: lab.now() + 60_001}), /60 秒/);
  one.authorize(device, lab.grant('14', premium));
  const stop = lab.hold('read');
  const losing = one.execute(device, '14');
  await stop.entered;
  lab.allow([]);
  stop.release();
  assert.equal((await losing).state, 'skipped');
  assert.throws(() => one.authorize(device, lab.grant('15', standard)), /授权/);
  lab.allow([accountId]);
  two.authorize(device, lab.grant('16', standard));
  lab.change((_, room) => { room.anchorId = '903'; });
  assert.equal((await two.execute(device, '16')).state, 'skipped');
  one.authorize(device, lab.grant('17', standard));
  lab.allow([]);
  await assert.rejects(one.execute(device, '17'), /授权/);
  lab.allow([accountId]);
  assert.equal((await one.execute(device, '17')).state, 'revoked');
  assert.deepEqual(lab.events(), ['api/read', 'api/read']);
});

test('写入响应成功时仍须独立核对原对象，回读冲突期间拒绝重复写入', async t => {
  const lab = await fixture(t);
  const {control} = lab.create();
  const gate = lab.hold('write');
  control.authorize(device, lab.grant('18', premium));
  const work = control.execute(device, '18');
  await gate.entered;
  lab.change(account => { account.detail.tasks[0].enabled = false; });
  gate.release();
  assert.equal((await work).state, 'pending');
  lab.advance(2_000);
  assert.equal((await control.review(device, accountId)).state, 'pending');
  assert.equal((await control.execute(device, '18')).state, 'pending');
  lab.change(account => { account.detail.tasks[0].enabled = true; });
  assert.equal((await control.review(device, accountId)).state, 'verified');
  assert.deepEqual(lab.events(), ['api/read', 'api/write/task', 'api/read', 'api/read', 'api/read']);
});

test('发送后超时保持户锁，重开 SQLite 后用原请求独立复核，全程只提交一次', async t => {
  const lab = await fixture(t);
  const {control, db} = lab.create(150);
  const gate = lab.hold('write');
  control.authorize(device, lab.grant('20', standard));
  const task = control.execute(device, '20');
  await gate.entered;
  assert.equal((await task).state, 'pending');
  assert.equal((await control.execute(device, '20')).state, 'pending');
  assert.equal((await control.review(device, accountId)).state, 'pending');
  assert.throws(() => control.authorize(device, lab.grant('21', {...marketing, parentId})), /未决/);
  const previewer = createControl({db, now: lab.now, snapshot: lab.snapshot, refresh: lab.refresh});
  assert.match((await previewer.dispatch(device, [accountId], preview(standard))).message, /未决/);
  previewer.close();
  gate.release();
  await control.close();
  db.close();
  lab.advance(61_000);
  const {control: restored} = lab.create();
  lab.allow([]);
  await assert.rejects(restored.review(device, accountId), /授权/);
  lab.allow([accountId]);
  lab.change(account => { account.detail.standard[0].awemeId = 'Lab_008'; });
  assert.equal((await restored.review(device, accountId)).state, 'pending');
  lab.change((account, room) => { account.detail.standard[0].awemeId = awemeId; room.status = 'END'; });
  assert.equal((await restored.review(device, accountId)).state, 'verified');
  assert.equal(await restored.review(device, accountId), null);
  assert.equal((await restored.execute(device, '20')).state, 'verified');
  assert.deepEqual(lab.events(), ['api/read', 'api/write/project', 'api/read', 'api/read']);
});

test('标准版首层已发出后撤权，复核只记录部分完成，禁止续开父项目', async t => {
  const lab = await fixture(t);
  const {control} = lab.create();
  const gate = lab.hold('write');
  control.authorize(device, lab.grant('30', {...marketing, parentId}));
  const result = control.execute(device, '30');
  await gate.entered;
  assert.ok(control.revoke(device, '30'));
  gate.release();
  assert.equal((await result).state, 'pending');
  lab.advance(1_001);
  const row = await control.review(device, accountId);
  assert.equal(row.state, 'partial');
  assert.equal(row.step, 1);
  assert.equal((await control.execute(device, '30')).state, 'partial');
  assert.deepEqual(lab.events(), ['api/read', 'api/write/promotion', 'api/read']);
  assert.equal(lab.snapshot().accounts[0].detail.marketing[0].parentEnabled, false);
});

test('关闭取消未提交任务并撤回授权，已发送的原请求保留复核路径', async t => {
  const lab = await fixture(t);
  const {control: one} = lab.create();
  const gate = lab.hold('read');
  one.authorize(device, lab.grant('40', standard));
  const work = one.execute(device, '40');
  await gate.entered;
  await Promise.all([one.close(), one.close()]);
  gate.release();
  assert.equal((await work).state, 'revoked');
  const {control: two} = lab.create();
  assert.equal(two.receipt(device, '40').state, 'revoked');
  two.authorize(device, lab.grant('41', premium));
  const sending = lab.hold('write');
  const task = two.execute(device, '41');
  await sending.entered;
  await two.close();
  sending.release();
  assert.equal((await task).state, 'pending');
  const {control: three} = lab.create();
  lab.advance(1_001);
  lab.allow([]);
  await assert.rejects(three.review(device, accountId), /授权/);
  assert.deepEqual(await three.review('second', accountId), {state: 'verified', observedAt: lab.now()});
  assert.throws(() => three.receipt('second', '41'), /当前设备/);
  assert.deepEqual(lab.events(), ['api/read', 'api/read', 'api/write/task', 'api/read']);
});
