import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {controlStore} from '../src/orgbravo/control-store.mjs';
import {createCreationDriver} from '../src/orgbravo/creation-driver.mjs';
import {prepareDevice} from '../src/orgbravo/device-admin.mjs';
import {normalizeCreationGrants, readServerConfig} from '../src/orgbravo/server-config.mjs';
import {startCreationCenter} from './orgbravo-creation-center-fixture.test.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const requestId = '12345678901234567890123456789012';
const projectId = '999105000000000002';
const query = ({roomId, accountId, grant}) => ({action: 'creation', operation: 'list', roomId, accountId,
  edition: grant.edition});
const create = f => ({...query(f), operation: 'create', requestId,
  templateId: f.template.templateId, fingerprint: f.template.fingerprint});
const status = f => ({...query(f), operation: 'status', requestId});
const review = f => ({...status(f), operation: 'review'});
const reconcile = f => ({...create(f), operation: 'reconcile', approvedAt: f.grant.issuedAt});
const attempts = f => f.state.calls.filter(action => action === 'createLayer').length;
const safety = (f, action) => ({action: 'workspace', domain: 'safety', request: {action, accountId: f.accountId,
  roomId: f.roomId, reason: '回环检查'}});
const lease = ({accountId, roomId}) => ({action: 'claimManaged', leaseId: '10813', roomId, accountId, maxActions: 1,
  durationMinutes: 10, targets: [{edition: 'standard', id: projectId, pause: true, enable: false}]});
const prepare = ({accountId, roomId}) => ({action: 'prepare', source: 'manual', requestId: '7416',
  target: {accountId, roomId, edition: 'standard', enabled: false, id: projectId}});
const reload = (f, creationGrants) => f.app.replaceDevices(f.devices, f.settings.write, {
  adminDeviceIds: ['admin'], stopLossAccountIds: [], creationGrants});

async function until(check) {
  const deadline = performance.now() + 5000;
  while (!check()) {
    assert.ok(performance.now() < deadline, '等待本地回环写入阶段超时');
    await delay(5);
  }
}

test('创建授权校验完整范围、指纹、有效期与金额，换机脚本保留原签发身份', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'td-issue-')));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const at = Date.now();
  const accountId = '9223372036854775806', deviceId = 'operator', tokenHash = digest(randomUUID());
  const device = {id: deviceId, tokenHash, accountIds: [accountId], controlAccountIds: [accountId], expiresAt: at + 900_000};
  const grant = {grantId: randomUUID(), deviceId, devicePrincipal: digest(deviceId + ':' + tokenHash),
    roomId: '9223372036854775805', accountId, awemeId: 'test_1', edition: 'standard', templateId: 'test',
    fingerprint: digest('test'), maxBudgetFen: 50000, maxBidFen: 500, issuedAt: at, expiresAt: at + 60_000};
  for (const field of Object.keys(grant)) {
    const item = {...grant};
    delete item[field];
    assert.throws(() => normalizeCreationGrants([item]));
  }
  for (const invalid of [null, {}, 123, new Array(1), [grant, grant], [grant, {...grant, grantId: randomUUID()}],
    [grant, {...grant, roomId: '123'}]]) assert.throws(() => normalizeCreationGrants(invalid));
  for (const patch of [{grantId: ''}, {deviceId: '*'}, {devicePrincipal: 'hash'}, {roomId: '001'},
    {accountId: 2}, {edition: 'task'}, {templateId: '../test'}, {fingerprint: 'A'.repeat(64)}, {awemeId: ' '},
    {maxBudgetFen: 0}, {maxBudgetFen: Number.MAX_SAFE_INTEGER + 1}, {maxBidFen: -1}, {maxBidFen: 1.2},
    {issuedAt: at + 60_000}, {expiresAt: at + 120 * 60_000 + 1}, {enabled: true}]) {
    assert.throws(() => normalizeCreationGrants([{...grant, ...patch}]));
  }
  const configPath = join(dir, 'center.json'), recordPath = join(dir, 'device.json');
  const devicePath = join(dir, 'new.json'), output = join(dir, 'new-center.json');
  const write = (path, data) => writeFile(path, JSON.stringify(data), {mode: 0o600});
  const base = {directory: join(dir, 'state'), devices: [device], port: 9123, collectionAccountIds: [accountId]};
  await write(configPath, base);
  assert.deepEqual((await readServerConfig(configPath)).creationGrants, []);
  await write(configPath, {...base, creationGrants: [grant]});
  await write(recordPath, device);
  const next = {id: deviceId, tokenHash: digest(randomUUID()), accountIds: [accountId], expiresAt: device.expiresAt};
  await write(devicePath, next);
  await prepareDevice({configPath, output, now: () => at, request: {action: 'rotate', id: deviceId, devicePath, recordPath}});
  const candidate = await readServerConfig(output);
  assert.deepEqual(candidate.creationGrants, [grant]);
  assert.notEqual(digest(deviceId + ':' + candidate.devices[0].tokenHash), grant.devicePrincipal);
});

test('未受理请求仅限原设备在授权窗口结束后封存，重启后仍拒绝晚到的创建', async t => {
  const f = await startCreationCenter(t);
  const check = reconcile(f);
  await f.control(check, 409);
  await f.control({...check, approvedAt: null}, 400);
  f.advance(125_000);
  await f.app.center.tick();
  await f.control(check, 403, f.admin);
  const result = await f.control(check);
  assert.deepEqual(result, {...check, ok: true, state: 'notAccepted'});
  const list = await f.control(query(f));
  assert.deepEqual(list.rows, []);
  assert.equal(list.templates.length, 1);
  await f.control(create(f), 403);
  await f.restart();
  assert.deepEqual(await f.control(check), result);
  await f.control({...check, roomId: '1234'}, 409);
  await f.control({...check, fingerprint: digest('wrong')}, 409);
  await f.control(create(f), 403);
  assert.equal(attempts(f), 0);
  assert.deepEqual((await f.control(query(f))).rows, []);
  const safety = await f.control({action: 'workspace', domain: 'safety', request: {action: 'list'}});
  assert.equal(safety.data.policies[0].status, 'blocked');
});

test('恢复旧快照后，缺失或恢复时被撤销的预留都不能证明没有提交', async t => {
  const f = await startCreationCenter(t);
  const store = controlStore(f.app.db);
  const owner = 'creation:' + randomUUID();
  const target = {roomId: f.roomId, accountId: f.accountId, edition: f.grant.edition};
  const {templateId, fingerprint, budgetFen, bidFen} = f.template;
  const template = {templateId, fingerprint, budgetFen, bidFen, awemeId: f.awemeId};
  store.reserve('783', f.grant.devicePrincipal, owner, {identity: target, target, template}, f.now(), f.now() + 90_000);
  assert.ok(store.claim('783', owner, f.now()));
  f.advance(125_000);
  assert.equal(store.revoke(f.now(), f.grant.devicePrincipal, '783'), true);
  await f.app.center.tick();
  f.app.db.exec(`CREATE TABLE td_maintenance_restore (
    at INTEGER PRIMARY KEY, backupAt INTEGER NOT NULL, digest TEXT NOT NULL,
    leases INTEGER NOT NULL, pending INTEGER NOT NULL, suspended INTEGER NOT NULL
  ) STRICT`);
  f.app.db.prepare('INSERT INTO td_maintenance_restore VALUES(?,?,?,0,0,0)').run(f.now(), f.grant.issuedAt, digest('archive'));
  await f.control(reconcile(f), 409);
  assert.equal(f.app.db.prepare('SELECT 1 FROM td_control_receipt WHERE requestId=?').get(requestId), undefined);
  const {rows} = await f.control(query(f));
  assert.deepEqual(rows.map(row => [row.requestId, row.state, row.sentAt]), [['783', 'pending', null]]);
  for (const body of [status(f), review(f), reconcile(f)]) {
    assert.deepEqual(await f.control({...body, requestId: '783'}), rows[0]);
  }
  assert.equal(attempts(f), 0);
});

test('中心已向平台提交且结果未明时核对原号不解锁，也不重发', async t => {
  const f = await startCreationCenter(t);
  f.state.lostReceipt = true;
  const receipt = await f.control(create(f));
  assert.equal(receipt.state, 'pending');
  assert.ok(receipt.sentAt);
  f.advance(125_000);
  await f.app.center.tick();
  assert.deepEqual(await f.control(reconcile(f)), receipt);
  await f.control({...reconcile(f), fingerprint: digest('wrong')}, 409);
  assert.equal(attempts(f), 1);
});

test('项目获许可后明确被拒或未发出，保留许可并释放占用，原请求和授权均不能重用', async t => {
  for (const driver of [{budgetLimitFen: 10000}, {bidLimitFen: 1000}]) {
    const f = await startCreationCenter(t, {driver, policy: {roomLimitFen: 35000, accountLimitFen: 35000}});
    const receipt = await f.control(create(f));
    assert.equal(receipt.state, 'failed');
    assert.equal(receipt.sentAt, f.now());
    assert.equal(receipt.observedAt, f.now());
    assert.deepEqual([receipt.projectId, receipt.promotionId, receipt.enabled], [null, null, null]);
    assert.match(receipt.message, /未生成新项目/u);
    assert.deepEqual(f.rows(), []);
    assert.equal(controlStore(f.app.db).active(f.accountId), undefined);
    const next = {...f.grant, grantId: randomUUID()};
    reload(f, [next]);
    assert.deepEqual((await f.control(query(f))).templates, []);
    f.advance(125_000);
    await f.app.center.tick();
    reload(f, [f.grant]);
    assert.deepEqual((await f.control(query(f))).templates, []);
    await f.control({...create(f), requestId: '14'}, 403);
    reload(f, [next]);
    assert.equal((await f.control(query(f))).templates.length, 1);
    const manual = await f.control(prepare(f));
    assert.equal(manual.state, 'prepared');
    await f.control({action: 'cancel', requestId: manual.requestId});
    await f.restart();
    for (const body of [create(f), status(f), review(f), reconcile(f)]) assert.deepEqual(await f.control(body), receipt);
    assert.equal(attempts(f), driver.bidLimitFen ? 0 : 1);
    assert.equal(f.state.calls.includes('reconcileCreate'), false);
  }
});

test('中心旧请求待核时，驱动账本缺失不能解锁，恢复已记录的拒绝回执后按原号只读结案', async t => {
  const f = await startCreationCenter(t, {driver: {budgetLimitFen: 10000}});
  f.state.lostReceipt = true;
  const pending = await f.control(create(f));
  assert.equal(pending.state, 'pending');
  const directory = join(f.directory, 'creation');
  const {identity, template} = JSON.parse(controlStore(f.app.db).get(requestId).plan);
  f.state.lostReceipt = false;
  const driver = createCreationDriver({directory, now: f.now});
  const rejected = await driver.review({...identity, ...template, requestId});
  assert.equal(rejected.state, 'failed');
  assert.equal(rejected.layers[0].createStatus, 'failed');
  await f.restart();
  f.advance(125_000);
  await f.app.center.tick();
  assert.deepEqual(await f.control(status(f)), pending);
  const book = join(directory, 'closed-ad-book.sqlite3');
  await rename(book, book + '.old');
  try {
    assert.deepEqual(await f.control(review(f)), pending);
    await f.control(prepare(f), 409);
  } finally { await rename(book + '.old', book); }
  const closed = await f.control(review(f));
  assert.equal(closed.state, 'failed');
  assert.equal(closed.sentAt, pending.sentAt);
  assert.equal(closed.observedAt, f.now());
  assert.equal(controlStore(f.app.db).active(f.accountId), undefined);
  assert.equal(f.state.calls.filter(name => name === 'reconcileCreate').length, 1);
  assert.equal(attempts(f), 1);
  assert.deepEqual(f.rows(), []);
});

test('默认关闭，拒绝读者、未授托管、未知字段、跨户跨场及任意载荷', async t => {
  const f = await startCreationCenter(t, {disabled: true});
  const count = f.state.calls.length;
  assert.deepEqual(await f.control(query(f)), {ok: true, templates: [], rows: []});
  assert.equal(f.app.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='td_creation_grant'").get(), undefined);
  await f.control(create(f), 403);
  await f.control(create(f), 403, f.admin);
  for (const patch of [{operation: 'execute'}, {requestId: '001'}, {accountId: '2.0'}, {edition: 'task'},
    {templateId: ''}, {fingerprint: 'test'}, {requestId: null}, {roomId: 1}, {payload: {}}, {enabled: false},
    {budgetFen: 123}, {company: 'orgbravo'}, {grantId: f.grant.grantId}, {request: {}}, {action: 'create'}]) {
    await f.control({...create(f), ...patch}, 400);
  }
  assert.equal(f.state.calls.length, count);
  reload(f, [f.grant]);
  for (const patch of [{accountId: '2'}, {roomId: '3'}, {edition: 'marketing'}, {fingerprint: digest('bad')},
    {templateId: 'other'}]) await f.control({...create(f), ...patch}, 403);
  for (const patch of [{devicePrincipal: digest('other')}, {deviceId: 'other'}, {awemeId: 'other'},
    {issuedAt: f.now() + 1}, {issuedAt: f.now() - 700_000}, {issuedAt: f.now() - 10, expiresAt: f.now()},
    {maxBidFen: 4999}, {maxBidFen: null}, {maxBudgetFen: 19999}, {fingerprint: digest('bad')}]) {
    reload(f, [{...f.grant, ...patch}]);
    assert.deepEqual((await f.control(query(f))).templates, []);
    await f.control(create(f), 403);
  }
  assert.equal(attempts(f), 0);
  const other = await startCreationCenter(t, {unmanaged: true});
  await other.control(query(other), 403);
  await other.control(create(other), 403);
  assert.equal(attempts(other), 0);
});

test('同一请求并发确认只提交一次，已兑换的创建授权在重启后也不能再次使用', async t => {
  const f = await startCreationCenter(t);
  const directory = await f.control(query(f));
  assert.deepEqual(directory.templates, [{...f.template, awemeId: f.awemeId, expiresAt: f.grant.expiresAt}]);
  const requests = await Promise.all(Array.from({length: 4}, () => f.control(create(f))));
  assert.ok(requests.every(row => ['pending', 'verified'].includes(row.state)));
  const receipt = await f.control(status(f));
  assert.equal(receipt.state, 'verified');
  assert.equal(receipt.enabled, false);
  assert.equal(receipt.projectId, f.rows()[0].id);
  assert.equal(receipt.promotionId, null);
  assert.equal(receipt.observedAt, f.now());
  assert.deepEqual(f.rows().map(row => [row.account, row.aweme, row.budget, row.bid, row.enabled]),
    [[f.accountId, f.awemeId, f.template.budgetFen, f.template.bidFen, 0]]);
  assert.equal(attempts(f), 1);
  assert.equal(f.state.calls.filter(action => action === 'readLayer').length, 1);
  assert.deepEqual(await f.control(query(f)), {ok: true, templates: [], rows: [receipt]});
  assert.deepEqual(await f.control(create(f)), receipt);
  await f.control({...create(f), requestId: '123'}, 403);
  await f.control({...create(f), fingerprint: digest('changed')}, 409);
  await f.control({...status(f), roomId: '4'}, 409);
  await f.control({action: 'review', requestId}, 403);
  await f.restart();
  assert.deepEqual(await f.control(create(f)), receipt);
  assert.deepEqual(await f.control(review(f)), receipt);
  await f.control({...create(f), requestId: '321'}, 403);
  assert.equal(attempts(f), 1);
  assert.equal(f.app.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('原有托管授权、人工接管、实单或资金上限不满足时均禁止写入', async t => {
  for (const options of [{policy: false}, {elapsedMs: 30_000}, {policy: {roomLimitFen: 28000}},
    {policy: {accountLimitFen: 28000}}]) {
    const f = await startCreationCenter(t, options);
    assert.deepEqual((await f.control(query(f))).templates, []);
    await f.control(create(f), options.policy?.roomLimitFen || options.policy?.accountLimitFen ? 403 : 409);
    assert.equal(attempts(f), 0);
  }
  const f = await startCreationCenter(t);
  await f.control(lease(f));
  await f.control(create(f), 409);
  await f.control({action: 'releaseManaged', roomId: f.roomId, accountId: f.accountId, leaseId: lease(f).leaseId});
  await f.control(safety(f, 'takeover'), 200, f.admin);
  assert.deepEqual((await f.control(query(f))).templates, []);
  await f.control(create(f), 409);
  assert.equal(attempts(f), 0);
});

test('平台提交后断线，重启、过期与撤销创建授权均保留锁，只能按原请求独立核查', async t => {
  const f = await startCreationCenter(t);
  f.state.lostReceipt = true;
  const receipt = await f.control(create(f));
  assert.equal(receipt.state, 'pending');
  assert.equal(receipt.sentAt, f.now());
  assert.equal(receipt.projectId, null);
  assert.equal(f.rows().length, 1);
  await f.control(lease(f), 409);
  await f.control(prepare(f), 409);
  await f.control({action: 'review', requestId}, 403);
  await f.control({action: 'workspace', domain: 'safety', request: {action: 'inspect', requestId}}, 409, f.admin);
  assert.deepEqual(await f.control(create(f)), receipt);
  await f.restart();
  f.advance(1_200_000);
  reload(f, []);
  await f.app.center.tick();
  assert.deepEqual(await f.control(status(f)), receipt);
  assert.deepEqual((await f.control(query(f))).rows, [receipt]);
  const resume = safety(f, 'resume');
  const {data} = await f.control({action: 'workspace', domain: 'safety', request: {action: 'list'}}, 200, f.admin);
  const {eventId, version} = data.alerts.find(row => row.accountId === f.accountId && row.code !== 'pending');
  Object.assign(resume.request, {eventId, version});
  await f.control(resume, 409, f.admin);
  f.state.lostReceipt = false;
  const completed = await f.control(review(f));
  assert.equal(completed.state, 'verified');
  assert.equal(completed.projectId, f.rows()[0].id);
  assert.equal(completed.enabled, false);
  assert.deepEqual(await f.control(status(f)), completed);
  assert.equal(attempts(f), 1);
  assert.deepEqual(f.state.calls.slice(-2), ['reconcileCreate', 'readLayer']);
  await f.control(resume, 200, f.admin);
});

test('落盘预留阻止并行提交，等待审核时撤销创建授权或人工接管均不能写入', async t => {
  for (const stop of ['takeover', 'revoke', 'stale']) {
    const f = await startCreationCenter(t);
    const gate = Promise.withResolvers();
    f.state.prepareWait = gate.promise;
    const pending = f.control(create(f));
    try {
      await until(() => f.state.calls.includes('prepare'));
      const original = await f.control(status(f));
      assert.equal(original.state, 'pending');
      assert.equal(original.sentAt, null);
      assert.deepEqual(await f.control(create(f)), original);
      await f.control(lease(f), 409);
      await f.control(prepare(f), 409);
      if (stop === 'takeover') await f.control(safety(f, 'takeover'), 200, f.admin);
      else if (stop === 'revoke') reload(f, []);
      else f.advance(120_000);
    } finally { gate.resolve(); }
    const receipt = await pending;
    assert.equal(receipt.state, 'failed');
    assert.equal(receipt.sentAt, null);
    assert.deepEqual(f.rows(), []);
    assert.equal(attempts(f), 0);
    assert.deepEqual(await f.control(review(f)), receipt);
  }
});

test('新广告意外开启时冻结提交，原投手被撤权后管理员可按原请求独立复核，失败不抹除告警', async t => {
  const f = await startCreationCenter(t);
  f.state.unexpectedEnabled = true;
  const risk = await f.control(create(f));
  assert.equal(risk.state, 'pending');
  assert.equal(risk.enabled, true);
  assert.equal(risk.projectId, f.rows()[0].id);
  assert.equal(risk.observedAt, f.now());
  assert.match(risk.message, /高风险.*开启/u);
  const alerts = async auth => (await f.control({action: 'workspace', domain: 'safety',
    request: {action: 'list'}}, 200, auth)).data.alerts.filter(row => row.creation);
  const [alert] = await alerts(f.token);
  assert.equal(alert.enabled, true);
  assert.equal(alert.requestId, requestId);
  assert.equal(alert.projectId, risk.projectId);
  await f.control(lease(f), 409);
  await f.control({action: 'workspace', domain: 'team', request: {
    action: 'suspend', version: 1, deviceId: f.deviceId}}, 200, f.admin);
  await f.control(status(f), 403);
  f.state.pending = true;
  await f.restart();
  f.advance(60_000);
  await f.control(create(f), 403, f.admin);
  assert.deepEqual(await f.control(query(f), 200, f.admin), {ok: true, templates: [], rows: [risk]});
  assert.deepEqual(await f.control(review(f), 200, f.admin), risk);
  assert.deepEqual(await alerts(f.admin), [alert]);
  f.setEnabled(false);
  f.state.pending = false;
  const final = await f.control(review(f), 200, f.admin);
  assert.equal(final.state, 'verified');
  assert.equal(final.enabled, false);
  assert.equal(final.projectId, risk.projectId);
  assert.equal(final.observedAt, f.now());
  assert.equal(attempts(f), 1);
  assert.deepEqual(await alerts(f.admin), []);
});

test('设备在写入后断开 HTTP 连接，中心保留原请求和未决锁，仅允许只读复核', async t => {
  const f = await startCreationCenter(t);
  const gate = Promise.withResolvers();
  f.state.readWait = gate.promise;
  const client = new AbortController();
  const response = fetch(f.url + '/api/control', {method: 'POST', signal: client.signal, redirect: 'error',
    headers: {Authorization: 'Bearer ' + f.token, 'Content-Type': 'application/json'}, body: JSON.stringify(create(f))});
  try {
    await until(() => f.state.calls.includes('readLayer'));
    assert.equal(f.rows().length, 1);
    client.abort();
    await assert.rejects(response, {name: 'AbortError'});
    const flight = f.app.db.prepare('SELECT 1 FROM td_safety_flight WHERE requestId=?');
    await until(() => !flight.get(requestId));
  } finally { gate.resolve(); }
  const pending = await f.control(status(f));
  assert.equal(pending.state, 'pending');
  assert.equal(pending.sentAt, f.now());
  assert.deepEqual(await f.control(create(f)), pending);
  await f.control(prepare(f), 409);
  const confirmed = await f.control(review(f));
  assert.equal(confirmed.state, 'verified');
  assert.equal(confirmed.projectId, f.rows()[0].id);
  assert.equal(attempts(f), 1);
  const manual = await f.control(prepare(f));
  assert.equal(manual.state, 'prepared');
  assert.equal((await f.control({action: 'cancel', requestId: manual.requestId})).state, 'cancelled');
});
