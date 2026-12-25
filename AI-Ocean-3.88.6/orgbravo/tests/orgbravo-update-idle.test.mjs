import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {createAnalysisGate} from '../src/orgbravo/client-analysis.mjs';
import {centerConnection, deviceScope} from '../src/orgbravo/client-config.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {controlStore} from '../src/orgbravo/control-store.mjs';
import {openCreationStore} from '../src/orgbravo/creation-client-store.mjs';
import {directoryComplete} from '../src/orgbravo/directory-coverage.mjs';
import {devicePrincipal} from '../src/orgbravo/server-config.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {legacyClientStatus} from '../src/orgbravo/update-idle.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';
import {orgbravoAppId as appId} from '../src/orgbravo/spi-protocol.mjs';

const {accountId, host} = demoAccounts[2];
const now = () => Date.UTC(2026, 11, 12, 2);

async function fixture(t, liveSelection) {
  const root = await mkdtemp(join(tmpdir(), 'td-update-'));
  const clients = [];
  let at = now();
  const clock = () => at;
  let sources, center;
  t.after(async () => {
    try {
      await Promise.all(clients.map(client => client.close()));
      await center?.close();
      await sources?.close();
    } finally { await rm(root, {recursive: true, force: true}); }
  });
  const accounts = [accountId, accountId, demoAccounts[0].accountId, demoAccounts[1].accountId];
  const tokens = accounts.map(() => randomUUID());
  const devices = tokens.map((token, index) => ({id: 'device-' + index, tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds: [accounts[index]], controlAccountIds: [0, 3].includes(index) ? [accounts[index]] : []}));
  if (liveSelection) devices[1].accountIds = demoAccounts.map(row => row.accountId);
  sources = await startDemoSources({now: clock, openedAt: at - 600_000, standalone: true});
  const write = createLoopbackWriter({appId, port: 1, socketPath: join(root, 'disabled.sock'), now: clock});
  center = await startCenter({write, directory: join(root, 'center'), devices, now: clock, intervalMs: 3_600_000,
    collectionAccountIds: demoAccounts.map(row => row.accountId),
    liveSelection, adminDeviceIds: liveSelection ? [devices[1].id] : [],
    ocean: sources.ocean, orders: sources.orders, orderNames: {[host.awemeId]: host.name}});
  await center.center.tick();
  async function start(index) {
    const directory = join(root, devices[index].id), token = tokens[index];
    const client = await startClient({directory, port: 0, now: clock, centerUrl: center.url, token});
    clients.push(client);
    return {client, directory, connection: centerConnection(center.url, token)};
  }
  return {start, center, devices, clock, advance(ms) { at += ms; }};
}

const headers = url => ({Origin: url, 'X-Orgbravo': '2.0', 'Content-Type': 'application/json'});
const watch = url => fetch(url + '/api/watch', {method: 'POST', headers: headers(url), body: JSON.stringify({accountIds: [accountId]})});

test('旧中心仍须覆盖所有户，新中心只认可完整且相互一致的必要覆盖统计', () => {
  const full = {accounts: 3, awemes: 3, rooms: 3};
  const covered = {accounts: 3, awemes: 2, rooms: 1, required: 1, requiredAwemes: 1, requiredRooms: 1};
  assert.equal(directoryComplete(full, 3), true);
  assert.equal(directoryComplete(covered, 3), true);
  for (const invalid of [null, {...full, rooms: 2}, {...full, awemes: 2}, {...full, required: 1},
    {...full, requiredRooms: 1}, {...covered, requiredRooms: 0}, {...covered, requiredAwemes: 0},
    {...covered, accounts: 2}, {...covered, rooms: 0}, {...covered, awemes: 4}, {...covered, awemes: 1.5},
    {...covered, required: -1, requiredRooms: -1, requiredAwemes: -1}]) {
    assert.equal(directoryComplete(invalid, 3), false, JSON.stringify(invalid));
  }
});

test('未选户未查或过期不阻止更新，已选户场次待查或在播仍拦截更新', async t => {
  const {start, center, clock, advance} = await fixture(t, true);
  const {client} = await start(1);
  const {url} = client;
  const state = async () => (await (await fetch(url + '/api/state')).json()).health.directory;
  const select = async request => {
    const reply = await fetch(url + '/api/workspace', {method: 'POST', headers: headers(url),
      body: JSON.stringify({domain: 'selection', request})});
    const result = await reply.json();
    assert.equal(reply.status, 200, result.error);
    assert.equal(result.ok, true);
    return result.data;
  };
  const initial = await state();
  const candidates = await select({action: 'catalog'});
  assert.deepEqual(candidates.accounts.map(row => row.accountId), demoAccounts.map(row => row.accountId));
  assert.ok(candidates.accounts.every(row => row.verifiedAt === null));
  assert.equal(initial.accounts, 0);
  assert.equal(initial.required, 0);
  assert.equal(initial.awemes, 0);
  assert.equal((await legacyClientStatus(url, clock)).idle, true);
  await t.waitFor(async () => assert.equal(await client.prepareUpdate(), true));
  client.cancelUpdate();
  await select({action: 'refresh', accountIds: [accountId]});
  await center.center.tick();
  await select({action: 'save', version: 0, awemeId: host.awemeId, enabled: true, accountIds: [accountId]});
  assert.equal((await state()).requiredRooms, 0);
  assert.equal(await client.prepareUpdate(), false);
  await center.center.tick();
  const closed = await state();
  assert.equal(closed.awemes, 1);
  assert.equal(closed.rooms, 1);
  assert.equal(closed.required, 1);
  assert.equal(closed.requiredAwemes, 1);
  assert.equal(closed.requiredRooms, 1);
  assert.equal((await legacyClientStatus(url, clock)).idle, true);
  assert.equal(await client.prepareUpdate(), true);
  client.cancelUpdate();
  await select({action: 'refresh', all: true});
  await center.center.tick();
  const refreshed = await select({action: 'catalog'});
  assert.equal(refreshed.accounts.filter(row => row.verifiedAt === clock()).length, demoAccounts.length);
  assert.equal((await state()).awemes, 1);
  advance(31 * 60_000);
  await center.center.tick();
  assert.equal((await state()).awemes, 1);
  assert.equal((await legacyClientStatus(url, clock)).idle, true);
  assert.equal(await client.prepareUpdate(), true);
  client.cancelUpdate();
  const live = demoAccounts[0];
  await select({action: 'refresh', accountIds: [live.accountId]});
  await center.center.tick();
  await select({action: 'save', version: 1, awemeId: live.host.awemeId, enabled: true, accountIds: [live.accountId]});
  await center.center.tick();
  assert.equal((await legacyClientStatus(url, clock)).live, true);
  assert.equal(await client.prepareUpdate(), false);
});

test('只读设备和普通操作员可在下播后更新，核验成功后停止接收请求，取消可继续使用', async t => {
  const {start, center} = await fixture(t);
  for (const index of [0, 1]) {
    const {client} = await start(index);
    const {url} = client;
    assert.deepEqual(await legacyClientStatus(url, now), {idle: true, live: false, automatic: false, operations: false, unknown: false});
    const first = client.prepareUpdate();
    assert.equal(await client.prepareUpdate(), false);
    assert.equal(await first, true);
    assert.equal((await watch(url)).status, 503);
    client.cancelUpdate();
    assert.deepEqual((await (await fetch(url + '/api/state')).json()).watch, []);
    assert.equal((await watch(url)).status, 200);
    assert.equal(await client.prepareUpdate(), false);
    await center.center.tick();
    const preparing = client.prepareUpdate();
    client.cancelUpdate();
    assert.equal(await preparing, false);
    assert.equal(await client.prepareUpdate(), true);
    await client.close();
    assert.equal(await client.prepareUpdate(), false);
  }
});

test('在播、采集目录失效、中心断连均不允许安装', async t => {
  const {start, center} = await fixture(t);
  const {client: live} = await start(2);
  const {client} = await start(1);
  assert.equal((await legacyClientStatus(live.url, now)).live, true);
  assert.equal(await live.prepareUpdate(), false);
  assert.equal((await fetch(live.url + '/api/state')).status, 200);
  center.center.rejectDirectory(new Error());
  assert.equal(await client.prepareUpdate(), false);
  assert.equal((await legacyClientStatus(client.url, now)).idle, false);
  await center.close();
  assert.equal(await client.prepareUpdate(), false);
  assert.equal((await legacyClientStatus(client.url, now)).unknown, true);
});

test('预留中的调控在本机即阻止更新，旧版只读查询能识别预留和取消', async t => {
  const {start} = await fixture(t);
  const {client} = await start(3);
  const {url} = client;
  const state = await (await fetch(url + '/api/state')).json();
  const target = {accountId: demoAccounts[1].accountId, roomId: demoAccounts[1].host.roomId,
    id: state.accounts[0].detail.standard[0].id, enabled: false, edition: 'standard'};
  const submit = async body => {
    const reply = await fetch(url + '/api/operation', {method: 'POST', headers: headers(url), body: JSON.stringify(body)});
    assert.equal(reply.status, 200);
    return reply.json();
  };
  const prepared = await submit({action: 'prepare', target});
  assert.equal(prepared.state, 'prepared');
  assert.equal((await legacyClientStatus(url, now)).operations, true);
  const events = channel('http.client.request.start');
  let requests = 0;
  const count = () => { requests++; };
  events.subscribe(count);
  try { assert.equal(await client.prepareUpdate(), false); }
  finally { events.unsubscribe(count); }
  assert.equal(requests, 0);
  assert.equal((await submit({action: 'cancel', requestId: prepared.requestId})).state, 'cancelled');
  assert.equal((await legacyClientStatus(url, now)).operations, false);
});

test('已接收但尚未读完的写请求阻止更新，核验中到达的新请求也能中止安装', async t => {
  const {start, center} = await fixture(t);
  const {client} = await start(0);
  const {url} = client;
  const events = channel('http.server.request.start');
  const received = Promise.withResolvers();
  let incoming, preparing;
  const listener = ({request}) => {
    if (request.url !== '/api/watch') return;
    if (incoming) preparing = client.prepareUpdate();
    else received.resolve();
  };
  events.subscribe(listener);
  const outgoing = request(url + '/api/watch', {method: 'POST', headers: headers(url)});
  t.after(() => { events.unsubscribe(listener); outgoing.destroy(); });
  outgoing.write('{"accountIds":');
  await received.promise;
  assert.equal(await client.prepareUpdate(), false);
  const response = once(outgoing, 'response');
  outgoing.end(JSON.stringify([accountId]) + '}');
  const [reply] = await response;
  reply.resume();
  assert.equal(reply.statusCode, 200);
  await center.center.tick();
  incoming = true;
  assert.equal((await watch(url)).status, 200);
  assert.equal(await preparing, false);
  assert.equal(await client.prepareUpdate(), true);
});

test('重启后仍按当前设备的本机分析、创建记录和中心未核实回执拦截安装', async t => {
  const {start, center, devices, advance} = await fixture(t);
  const {client, directory, connection} = await start(0);
  const analysis = createAnalysisGate({db: openPrivateDb(directory, 'analysis.sqlite'), now, lifetime: new AbortController().signal});
  const wait = Promise.withResolvers();
  const work = analysis.run({roomId: host.roomId, accountIds: [accountId], model: 'local'}, () => wait.promise);
  try { assert.equal(await client.prepareUpdate(), false); }
  finally { wait.resolve(); await work; await analysis.close(); }
  assert.equal(await client.prepareUpdate(), true);
  client.cancelUpdate();
  const store = controlStore(center.db);
  const identity = {roomId: host.roomId, accountId, edition: 'marketing', id: '201'};
  const owner = 'operations:' + randomUUID();
  store.reserve('301', devicePrincipal(devices[0]), owner, {identity, target: identity, source: 'manual'}, now(), now() + 60_000);
  assert.ok(store.claim('301', owner, now()));
  assert.ok(store.send('301', owner, 0, now(), now() + 30_000));
  assert.equal((await legacyClientStatus(client.url, now)).operations, true);
  assert.equal(await client.prepareUpdate(), false);
  assert.ok(store.settle('301', 1, 'verified', {observedAt: now(), value: false}));
  assert.equal(await client.prepareUpdate(), true);
  client.cancelUpdate();
  const creation = openCreationStore({dataDirectory: directory, scope: deviceScope(connection, 'creation'), now});
  try {
    const grant = {...identity, requestId: '401', approvedAt: now(), templateId: 'test', fingerprint: 'a'.repeat(64),
      budgetFen: 100, bidFen: null, awemeId: host.awemeId, model: 'local', targetCostFen: 100, targetOrders: 10};
    creation.begin(grant);
    assert.equal(await client.prepareUpdate(), false);
    creation.markPending(grant);
  } finally { creation.close(); }
  await client.close();
  const next = await start(0);
  assert.equal(await next.client.prepareUpdate(), false);
  advance(125_000);
  await center.center.tick();
  assert.equal(await next.client.prepareUpdate(), true);
  assert.deepEqual({...center.db.prepare("SELECT state,sentAt FROM td_control_receipt WHERE requestId='401'").get()},
    {state: 'skipped', sentAt: null});
});

test('重启后自动更新仅终止已过期且未提交的本机创建，不复用原请求号或改动其他设备', async t => {
  const {start, center, clock, advance} = await fixture(t);
  const {client, directory, connection} = await start(0);
  const scope = deviceScope(connection, 'creation');
  const other = deviceScope(centerConnection(center.url, randomUUID()), 'creation');
  const grant = {roomId: host.roomId, accountId, edition: 'marketing', requestId: '402', approvedAt: clock(),
    templateId: 'test', fingerprint: 'a'.repeat(64), budgetFen: 100, bidFen: null, awemeId: host.awemeId,
    model: 'local', targetCostFen: 100, targetOrders: 10};
  for (const key of [scope, other]) {
    const creation = openCreationStore({dataDirectory: directory, scope: key, now: clock});
    try { creation.begin(grant); }
    finally { creation.close(); }
  }
  await client.close();
  const next = await start(0);
  const db = openPrivateDb(directory, 'creation.sqlite', {readOnly: true});
  t.after(() => db.close());
  const state = key => db.prepare('SELECT state FROM creation_request WHERE scope=? AND requestId=?').get(key, grant.requestId).state;
  advance(119_999);
  assert.equal(await next.client.prepareUpdate(), false);
  assert.equal(state(scope), 'running');
  advance(1);
  await center.center.tick();
  assert.equal(await next.client.prepareUpdate(), true);
  assert.equal(state(scope), 'stopped');
  assert.equal(state(other), 'running');
  next.client.cancelUpdate();
  assert.equal(await next.client.prepareUpdate(), true);
  assert.equal(center.db.prepare('SELECT 1 FROM td_control_receipt WHERE requestId=?').get(grant.requestId), undefined);
  const reopened = openCreationStore({dataDirectory: directory, scope, now: clock});
  try { assert.throws(() => reopened.markPending(grant), {status: 409}); }
  finally { reopened.close(); }
});

test('创建已提交但尚未核实，重启后反复检查升级仅同步原回执', async t => {
  const {start, center, devices, clock, advance} = await fixture(t);
  const {client, directory, connection} = await start(0);
  const target = {roomId: host.roomId, accountId, edition: 'standard'};
  const template = {templateId: 'test', fingerprint: 'b'.repeat(64), budgetFen: 100, bidFen: null, awemeId: host.awemeId};
  const requestId = '403', sentAt = clock();
  const grant = {...target, ...template, requestId, approvedAt: sentAt, model: 'local', targetCostFen: 100, targetOrders: 10};
  const scope = deviceScope(connection, 'creation');
  const creation = openCreationStore({dataDirectory: directory, scope, now: clock});
  try {
    creation.begin(grant);
    creation.markPending(grant);
  } finally { creation.close(); }
  const receipts = controlStore(center.db);
  const owner = 'creation:' + randomUUID();
  const plan = {target, identity: target, template, source: 'managed', layers: ['project'], grantId: '601'};
  receipts.reserve(requestId, devicePrincipal(devices[0]), owner, plan, sentAt, sentAt + 90_000);
  assert.ok(receipts.claim(requestId, owner, sentAt));
  assert.ok(receipts.send(requestId, owner, 0, sentAt, sentAt + 30_000));
  await client.close();
  advance(125_000);
  await center.center.tick();
  const next = await start(0);
  assert.equal(await next.client.prepareUpdate(), false);
  assert.equal(await next.client.prepareUpdate(), false);
  const local = openCreationStore({dataDirectory: directory, scope, now: clock});
  try {
    assert.equal(local.get(grant).state, 'pending');
    assert.equal(local.get(grant).sentAt, sentAt);
    assert.equal(receipts.get(requestId).step, 1);
    assert.ok(receipts.settle(requestId, 1, 'verified', {observedAt: clock(), value: {projectId: '555', enabled: false}}));
    assert.equal(await next.client.prepareUpdate(), true);
    assert.equal(local.get(grant).state, 'verified');
    assert.equal(local.get(grant).projectId, '555');
    assert.equal(center.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 1);
  } finally { local.close(); }
});
