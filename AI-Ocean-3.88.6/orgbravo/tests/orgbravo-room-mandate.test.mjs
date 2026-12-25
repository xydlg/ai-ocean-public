import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {roomAdjustments, withinAdjustment} from '../src/orgbravo/operations-evidence.mjs';
import {createSelection} from '../src/orgbravo/selection.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';

const accountIds = demoAccounts.slice(0, 2).map(row => row.accountId);
const [first, second] = accountIds;
const {roomId, name, awemeId} = demoAccounts[0].host;
const lease = {roomId, accountIds, leaseId: '501'};
const start = {action: 'startRoom', ...lease, targetOrders: 100, targetCostFen: 3000};
const renew = {action: 'renewRoom', ...lease};
const stop = {action: 'stopRoom', ...lease};
const unit = {accountId: first, roomId, edition: 'marketing', id: '999107000000000001', enabled: false};
const otherUnit = {...unit, accountId: second, id: '999107000000000002'};
const exact = {roomId, accountId: first, leaseId: '601'};
const pause = {edition: unit.edition, id: unit.id, enable: false, pause: true};
const legacy = {action: 'claimManaged', ...exact, maxActions: 1, durationMinutes: 2, targets: [pause]};
const claim = {...legacy, roomLeaseId: lease.leaseId};
const prepare = {action: 'prepare', requestId: '701', leaseId: exact.leaseId, source: 'managed', target: unit};
const commit = {action: 'commit', requestId: prepare.requestId, confirmParentId: null};
const configure = {action: 'configure', roomId, accountId: second, roomLimitFen: 500_000, accountLimitFen: 250_000,
  maxCostFen: 10_000, noOrderMinutes: 20, durationMinutes: 40};
const hash = value => createHash('sha256').update(value).digest('hex');

async function fixture(t, elapsedMs = 600_000) {
  const directory = await mkdtemp(join(tmpdir(), 'td-room-mandate-'));
  let clock = Date.UTC(2026, 11, 12, 2);
  const now = () => clock;
  const source = await startDemoSources({now, openedAt: clock - elapsedMs, standalone: true});
  const tokens = {admin: randomUUID(), other: randomUUID(), limited: randomUUID(), operator: randomUUID(), partial: randomUUID()};
  const expiresAt = now() + 3_600_000;
  const adminDeviceIds = ['admin', 'other', 'limited'];
  const devices = Object.entries(tokens).map(([id, token]) => {
    const visible = id === 'partial' ? [first] : accountIds;
    return {id, tokenHash: hash(token), accountIds: visible, expiresAt,
      controlAccountIds: adminDeviceIds.includes(id) ? [] : visible};
  });
  const adminManagedGrants = adminDeviceIds.map(deviceId => ({
    deviceId, devicePrincipal: hash(deviceId + ':' + hash(tokens[deviceId])), accountIds: deviceId === 'limited' ? [first] : accountIds,
  }));
  const write = createLoopbackWriter({appId: orgbravoAppId, socketPath: join(directory, 'delivery.sock'),
    port: Number(new URL(source.url).port), now});
  const config = {directory, devices, adminDeviceIds, adminManagedGrants, now, write, collectionAccountIds: accountIds,
    stopLossAccountIds: [first],
    ocean: source.ocean, orders: source.orders, orderNames: {[awemeId]: name}, intervalMs: 3_600_000};
  let app;
  t.after(async () => {
    await app?.close();
    await source.close();
    await rm(directory, {recursive: true, force: true});
  });
  async function restart() {
    await app?.close();
    app = await startCenter(config);
    await app.center.tick();
  }
  await restart();

  async function control(body, status = 200, device = 'admin') {
    const result = await fetch(app.url + '/api/control', {method: 'POST', redirect: 'error',
      headers: {Authorization: 'Bearer ' + tokens[device], 'Content-Type': 'application/json'},
      body: JSON.stringify(body), signal: AbortSignal.timeout(8000)});
    const raw = await result.text();
    assert.equal(result.status, status, JSON.stringify({body, raw}));
    assert.doesNotMatch(raw, /tokenHash|principal|orderBinding|roomLeaseId/iu);
    return JSON.parse(raw);
  }
  const safety = (request, status, device) => control({action: 'workspace', domain: 'safety', request}, status, device);
  const current = () => app.db.prepare('SELECT * FROM td_safety_room_lease').all();
  const receipts = () => app.db.prepare('SELECT requestId,state,sentAt FROM td_control_receipt ORDER BY rowid').all();
  const active = () => app.db.prepare('SELECT * FROM td_managed_lease WHERE leaseUntil IS NOT NULL').all();
  const manual = () => app.db.prepare('SELECT * FROM td_safety_policy').all();
  const room = () => app.center.snapshot('admin', accountIds, 'summary').rooms.find(row => row.roomId === roomId);
  const replace = ids => app.replaceDevices(devices, write, {
    adminDeviceIds, stopLossAccountIds: config.stopLossAccountIds,
    adminManagedGrants: adminManagedGrants.map(row => row.deviceId === 'admin' ? {...row, accountIds: ids} : row),
  });
  return {control, safety, current, receipts, active, manual, room, replace, restart, now, advance(ms) { clock += ms; },
    get app() { return app; }};
}

test('整场两项目标一次确认，必须完整覆盖同场关联户并逐户拥有托管权', async t => {
  const f = await fixture(t);
  assert.deepEqual(f.room().accountIds, accountIds);
  for (const patch of [{targetCostFen: 0}, {targetOrders: 1.5}, {targetCostFen: Number.MAX_SAFE_INTEGER},
    {leaseId: '0'}, {accountIds: []}, {accountIds: [first, first]}, {durationMinutes: 2}, {maxActions: 1}]) {
    await f.safety({...start, ...patch}, 400);
  }
  await f.safety({...start, accountIds: [first]}, 409);
  await f.safety({...start, accountIds: [first]}, 409, 'partial');
  await f.safety(start, 403, 'limited');
  await f.safety({...start, roomId: '999104000000000003', accountIds: [first]}, 409);
  assert.deepEqual(f.current(), []);
  assert.deepEqual(f.manual(), []);
  const reversed = accountIds.toReversed();
  assert.deepEqual(await f.safety({...start, accountIds: reversed}),
    {ok: true, data: {...lease, accountIds: reversed, leaseUntil: f.now() + 90_000}});
  assert.deepEqual(JSON.parse(f.current()[0].sample).identity.ids, accountIds);
  assert.deepEqual(f.active(), []);
  await f.safety({...start, leaseId: '502'}, 409, 'other');
  await f.safety(renew, 409, 'other');
  await f.safety(stop, 409, 'other');
  await f.safety({...stop, accountIds: [first]}, 409);
  await f.safety({...renew, targetOrders: 200}, 400);
  f.advance(30_000);
  assert.deepEqual((await f.safety(renew)).data, {...lease, leaseUntil: f.now() + 90_000});
  await f.control(legacy, 409);
  await f.control(claim, 409, 'other');
  await f.control({...claim, roomLeaseId: '505'}, 409);
  await f.control({action: 'prepare', source: 'manual', requestId: '711', target: otherUnit}, 409, 'operator');
  await f.safety(configure, 409);
  assert.deepEqual((await f.safety(stop)).data, {...lease, leaseUntil: null});
  await f.safety(stop);
  await f.safety(start, 409);
  assert.deepEqual(f.current(), []);
  await f.safety({...start, leaseId: '502'}, 200, 'other');
});

test('原有单户托管或其他关联户的待确认调控阻断整场启动，不留下部分授权', async t => {
  const f = await fixture(t);
  await f.control(legacy);
  await f.safety(start, 409);
  await f.control({action: 'releaseManaged', ...exact});
  const requestId = '712';
  await f.control({action: 'prepare', source: 'manual', requestId, target: otherUnit}, 200, 'operator');
  await f.safety(start, 409);
  assert.deepEqual(f.current(), []);
  assert.deepEqual(f.manual(), []);
  assert.equal(f.receipts()[0].state, 'granted');
  await f.control({action: 'cancel', requestId}, 200, 'operator');
  await f.safety(start);
});

test('旧版单户授权自然失效后可由整场接管，无需先提交一笔单户操作', async t => {
  const f = await fixture(t);
  await f.control(legacy, 200, 'operator');
  await f.safety(start, 409);
  f.advance(90_000);
  await f.safety(start);
  assert.deepEqual(f.active(), []);
});

test('整场未分配单户动作时两户均进入托管刷新，例行目录复核完成后续期再停止', async t => {
  const f = await fixture(t);
  const {center} = f.app;
  const stale = () => center.snapshot('admin', accountIds, 'summary').accounts.map(row => row.stale);
  await f.safety(start);
  assert.deepEqual(f.active(), []);
  center.refresh('admin', accountIds, accountIds, {verifiedManaged: true});
  assert.deepEqual(stale(), [false, false]);
  f.advance(60_001);
  const [, result] = await Promise.all([center.tick(), f.safety(renew)]);
  assert.equal(result.data.leaseUntil, f.now() + 90_000);
  assert.equal(f.current().length, 1);
  center.refresh('admin', accountIds, accountIds, {verifiedManaged: true});
  assert.deepEqual(stale(), [false, false]);
  await f.safety(stop);
  assert.deepEqual(stale(), [true, true]);
});

test('管理员可看到整场托管的两户，单次动作不会重复计数，采集范围仅在托管有效期内受保护', async t => {
  const f = await fixture(t);
  const selection = createSelection({db: f.app.db, now: f.now});
  const list = async () => (await f.control({action: 'workspace', domain: 'team', request: {action: 'list'}},
    200, 'other')).data.leases;
  const expected = accountIds.map(accountId => ({deviceId: 'admin', accountId, roomId, leaseUntil: f.now() + 90_000}));
  assert.deepEqual(await list(), []);
  await f.safety(start);
  assert.deepEqual(await list(), expected);
  assert.deepEqual(selection.activeAccountIds(f.now()), new Set(accountIds));
  f.advance(15_000);
  await f.control(claim);
  assert.deepEqual(await list(), expected);
  assert.deepEqual(selection.activeAccountIds(f.now()), new Set(accountIds));
  f.advance(75_000);
  assert.deepEqual(await list(), []);
  assert.deepEqual(selection.activeAccountIds(f.now()), new Set());
  await f.safety(stop);
  assert.deepEqual(await list(), []);
});

test('整场托管与独立暂停授权互斥，已有授权可撤销，管理员仍可紧急停止全场', async t => {
  const f = await fixture(t);
  const grant = {action: 'grant', ...unit, projectId: '999106000000000001',
    budgetFen: 150_000, limitFen: 200_000, durationMinutes: 15};
  const operator = (body, status) => f.safety(body, status, 'operator');
  await operator({...configure, accountId: first});
  const [prior] = (await operator(grant)).data.grants;
  assert.equal(prior.status, 'armed');
  await operator(start, 409);
  assert.deepEqual((await operator({action: 'list'})).data.grants, [prior]);
  await operator({action: 'revoke', grantId: prior.grantId});
  await operator(start);
  await operator(grant, 409);
  await f.control(claim, 200, 'operator');
  await f.control(prepare, 200, 'operator');
  const {data} = await f.safety({action: 'emergency', reason: '停止本场全部托管操作'});
  assert.deepEqual(data.alerts.map(row => row.code), ['emergency', 'emergency']);
  assert.deepEqual(f.current(), []);
  assert.deepEqual(f.active(), []);
  assert.equal(f.receipts()[0].state, 'revoked');
  assert.equal(f.receipts()[0].sentAt, null);
});

test('整场授权只接受单对象单向一次操作，停止会撤销预留，重开后旧请求无法提交', async t => {
  const f = await fixture(t);
  await f.safety(start);
  for (const patch of [{durationMinutes: 3}, {maxActions: 2}, {roomLeaseId: null},
    {targets: [pause, {...pause, id: '123'}]}, {targets: [{...pause, enable: true}]}]) {
    await f.control({...claim, ...patch}, 400);
  }
  await f.control(claim);
  await f.control({action: 'renewManaged', ...exact});
  const [child] = f.active();
  assert.equal(JSON.parse(child.scope).roomLeaseId, lease.leaseId);
  await f.control({...claim, accountId: second, leaseId: '602', targets: [{...pause, id: otherUnit.id}]}, 409);
  assert.equal((await f.control(prepare)).state, 'prepared');
  await f.safety(stop);
  assert.deepEqual(f.active(), []);
  assert.equal(f.receipts()[0].state, 'revoked');
  assert.equal(f.receipts()[0].sentAt, null);
  await f.safety({...start, leaseId: '502'});
  await f.safety(stop);
  assert.equal(f.current()[0].leaseId, '502');
  await f.control(commit, 409);
  await f.control({...claim, leaseId: '603'}, 409);
  await f.control({...claim, leaseId: '604', roomLeaseId: '502', accountId: second,
    targets: [{...pause, id: otherUnit.id}]});
  assert.deepEqual((await f.safety({action: 'list'})).data.alerts, []);
});

async function manualAmount(f, field, from, to, requestId) {
  const {accountId, edition, id} = unit;
  const target = {roomId, accountId, edition, id, [field]: to};
  const row = await f.control({action: 'prepare', source: 'manual', requestId, target}, 200, 'operator');
  assert.equal(row.state, 'prepared');
  assert.equal(row.source, 'manual');
  assert.equal(row.previous, from);
  assert.deepEqual(row.target, target);
  const result = await f.control({action: 'cancel', requestId}, 200, 'operator');
  assert.equal(result.state, 'cancelled');
  assert.equal(result.sentAt, null);
}

test('超目标成本、到目标单量或触及总额时仅拦截放量，精确暂停和下调仍可获准', async t => {
  const f = await fixture(t);
  const {orderCount, sessionSpendFen} = f.room();
  assert.ok(orderCount > 0 && sessionSpendFen > 0);
  const bid = to => [{edition: unit.edition, id: unit.id, bidLimit: {from: 3800, to}}];
  const cases = [
    {targetCostFen: Math.floor(sessionSpendFen / orderCount), targetOrders: 200},
    {targetCostFen: 10_000, targetOrders: orderCount},
    {targetCostFen: 1, targetOrders: sessionSpendFen},
  ];
  let id = 800;
  for (const goals of cases) {
    const roomLeaseId = String(++id);
    await f.safety({...start, ...goals, leaseId: roomLeaseId});
    await f.control({...claim, leaseId: String(++id), roomLeaseId, targets: bid(3900)}, 409);
    await f.control({...claim, leaseId: String(++id), roomLeaseId, targets: [{...pause, enable: true, pause: false}]}, 409);
    for (const targets of [[pause], bid(3700)]) {
      const leaseId = String(++id);
      await f.control({...claim, leaseId, roomLeaseId, targets});
      await f.control({action: 'releaseManaged', ...exact, leaseId});
    }
    await f.safety({...stop, leaseId: roomLeaseId});
  }
  await f.safety(start);
  await f.control({...claim, targets: bid(3900)}, 409);
  assert.deepEqual(f.active(), []);
  assert.deepEqual(f.receipts(), []);
  await f.control({...claim, leaseId: '602', targets: bid(3700)});
  const {accountId, edition, id: item} = unit;
  const target = {roomId, accountId, edition, id: item, bidFen: 3700};
  const allowed = await f.control({...prepare, target, leaseId: '602'});
  assert.equal(allowed.state, 'prepared');
  assert.equal(allowed.previous, 3800);
  assert.deepEqual(allowed.target, target);
  await f.safety(stop);
  assert.equal(f.receipts()[0].state, 'revoked');
  await manualAmount(f, 'bidFen', 3800, 3900, '702');
  assert.deepEqual(f.manual(), []);
  assert.deepEqual((await f.safety({action: 'list'})).data.alerts, []);
});

test('整场授权在中心独立拦截单元预算差额不足百元或低于 OCPM 下限的决定', async t => {
  const f = await fixture(t);
  const db = f.app.db;
  const {detail} = db.prepare('SELECT detail FROM td_center_detail WHERE accountId=?').get(first);
  const data = JSON.parse(detail);
  const ad = data.marketing.find(row => row.id === unit.id);
  assert.equal(ad.budgetFen, 150000);
  assert.ok(ad.spendFen < 20000);
  ad.budgetMode = 'BUDGET_MODE_DAY';
  ad.pricing = 'PRICING_OCPM';
  db.prepare('UPDATE td_center_detail SET detail=? WHERE accountId=?').run(JSON.stringify(data), first);
  const options = roomAdjustments(ad, null, unit.edition, true);
  const targets = to => [{edition: unit.edition, id: unit.id, budgetLimit: {from: ad.budgetFen, to}}];
  await f.safety(start);
  let id = 720;
  for (const to of [29999, 140001, 159999]) {
    assert.equal(withinAdjustment(options, 'budgetFen', to), false);
    await f.control({...claim, leaseId: String(++id), targets: targets(to)}, 409);
    assert.deepEqual(f.active(), []);
  }
  for (const to of [160000, 160031]) {
    assert.equal(withinAdjustment(options, 'budgetFen', to), true);
    await f.control({...claim, leaseId: String(++id), targets: targets(to)}, 409);
    assert.deepEqual(f.active(), []);
  }
  for (const to of [30000, 140000]) {
    assert.equal(withinAdjustment(options, 'budgetFen', to), true);
    const leaseId = String(++id);
    await f.control({...claim, leaseId, targets: targets(to)});
    assert.equal(f.active().length, 1);
    await f.control({action: 'releaseManaged', ...exact, leaseId});
  }
  assert.deepEqual(f.receipts(), []);
  await f.safety(stop);
  for (const to of [160000, 160031]) await manualAmount(f, 'budgetFen', ad.budgetFen, to, String(++id));
  assert.deepEqual(f.receipts().map(row => [row.state, row.sentAt]), [['revoked', null], ['revoked', null]]);
});

test('模型故障只按本次有效整场授权逐户记录，停止托管不暂停广告或封锁后续场次', async t => {
  const f = await fixture(t);
  const report = {...stop, modelFault: true};
  await f.safety(start);
  await f.safety({...report, modelFault: 'true'}, 400);
  await f.safety({...report, accountIds: [first]}, 409);
  await f.safety(report, 409, 'other');
  await f.safety({...report, leaseId: '999'}, 409);
  assert.equal(f.current().length, 1);
  await f.safety(report);
  assert.deepEqual(f.current(), []);
  assert.deepEqual(f.receipts(), []);
  await f.safety({...start, leaseId: '502'});
  await f.safety(report, 409);
  assert.equal(f.current()[0].leaseId, '502');
  const {audit, alerts} = (await f.safety({action: 'list'})).data;
  assert.deepEqual(audit.filter(row => row.action === 'modelFault').map(row => row.accountId).sort(), accountIds);
  assert.deepEqual(alerts, []);
});

test('零实单不会生成可放量成本，仍能按本场证据授权暂停', async t => {
  const f = await fixture(t, 60_000);
  assert.equal(f.room().costBasis.orderCount, 0);
  await f.safety(start);
  await f.control({...claim, targets: [{...pause, enable: true, pause: false}]}, 409);
  await f.control(claim);
  assert.equal((await f.control(prepare)).state, 'prepared');
});

test('自动策略不改写人工策略，正常停止后可直接再授权，人工接管后保留原告警', async t => {
  const f = await fixture(t);
  await f.safety(configure);
  const prior = f.manual();
  assert.equal(prior.length, 1);
  await f.safety(start, 409, 'other');
  await f.safety(start);
  await f.safety(renew);
  await f.safety(stop);
  assert.deepEqual(f.manual(), prior);
  assert.deepEqual((await f.safety({action: 'list'})).data.alerts, []);
  await f.safety({...start, leaseId: '502'});
  await f.control({...claim, roomLeaseId: '502'});
  await f.control(prepare);
  const takeover = {action: 'takeover', roomId, accountId: second, reason: '关联户交接检查'};
  await f.safety(takeover, 200, 'other');
  assert.deepEqual(f.current(), []);
  assert.deepEqual(f.active(), []);
  assert.equal(f.receipts()[0].state, 'revoked');
  assert.deepEqual(f.manual(), prior);
  await f.safety({...start, leaseId: '503'}, 409);
  assert.deepEqual((await f.safety({action: 'list'})).data.alerts.map(item => item.code), ['takeover']);
});

for (const event of ['整场租约超时', '关联户撤权', '中心重启', '下播']) {
  test(event + '后不得续期或提交旧动作，无需解除临时策略', async t => {
    const f = await fixture(t);
    await f.safety(start);
    f.advance(30_000);
    await f.control(claim);
    await f.control(prepare);
    if (event === '整场租约超时') f.advance(60_000);
    if (event === '关联户撤权') {
      f.replace([first]);
      f.replace(accountIds);
    }
    if (event === '中心重启') await f.restart();
    if (event === '下播') {
      const sql = f.app.db.prepare('UPDATE td_center_account SET data=? WHERE accountId=?');
      for (const {accountId, data} of f.app.db.prepare('SELECT accountId,data FROM td_center_account').all()) {
        const observed = JSON.parse(data);
        const live = observed.rooms.rows.find(row => row.roomId === roomId);
        Object.assign(live, {status: 'END', observedAt: f.now(), endedAt: f.now()});
        sql.run(JSON.stringify(observed), accountId);
      }
      assert.equal(f.room().status, 'END');
    }
    await f.safety(renew, 409);
    await f.control(commit, 409);
    assert.deepEqual(f.current(), []);
    assert.deepEqual(f.active(), []);
    assert.deepEqual(f.manual(), []);
    assert.equal(f.receipts()[0].sentAt, null);
    assert.ok(['revoked', 'expired'].includes(f.receipts()[0].state));
    assert.deepEqual((await f.safety({action: 'list'})).data.alerts, []);
    if (event !== '下播') await f.safety({...start, leaseId: '502'});
  });
}
