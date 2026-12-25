import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {controlStore} from '../src/orgbravo/control-store.mjs';
import {createSelection, suspendSelection} from '../src/orgbravo/selection.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';

const [a, b, c] = demoAccounts.map(row => row.accountId);
const {awemeId: first, roomId} = demoAccounts[0].host;
const {awemeId: second} = demoAccounts[2].host;
const third = Object.keys(demoAnchorLabels).find(id => ![first, second].includes(id));
const instant = Date.UTC(2026, 11, 12, 2);
const list = {action: 'list'};
const catalog = {action: 'catalog'};
const progress = {action: 'status'};
const refreshAll = {action: 'refresh', all: true};
const refresh = (...accountIds) => ({action: 'refresh', accountIds});
const save = (version, awemeId, enabled, ...accountIds) => ({action: 'save', version, awemeId, enabled, accountIds});
const entry = (awemeId, enabled, ...accountIds) => ({awemeId, enabled, accountIds});

async function connect(t, writable) {
  const root = await mkdtemp(join(tmpdir(), 'td-selection-'));
  const tokens = {admin: randomUUID(), operator: randomUUID()};
  const devices = Object.entries(tokens).map(([id, token]) => ({id,
    tokenHash: createHash('sha256').update(token).digest('hex'), accountIds: [a, b, c],
    controlAccountIds: id === 'operator' ? [a, b, c] : [], expiresAt: instant + 86_400_000}));
  let at = instant, expiresAt = instant + 86_400_000;
  const now = () => at;
  let sources, server, client;
  async function close() {
    await client?.close();
    await server?.close();
  }
  t.after(async () => {
    try { await close(); }
    finally {
      await sources?.close();
      await rm(root, {recursive: true, force: true});
    }
  });
  sources = await startDemoSources({now, openedAt: instant - 600_000, standalone: true});
  async function start(options) {
    await close();
    server = await startCenter({directory: join(root, 'center'), devices, adminDeviceIds: ['admin'],
      collectionAccountIds: [a, b, c],
      ocean: sources.ocean, orders: sources.orders, orderNames: demoAnchorLabels, now, readOceanExpiry: () => expiresAt,
      intervalMs: 3_600_000, liveSelection: true, ...options});
    await server.center.tick();
    client = await startClient({directory: join(root, 'client'), port: 0, now, centerUrl: server.url, token: tokens.admin});
  }
  async function post(device, body) {
    const local = device === 'client';
    const url = local ? client.url + '/api/workspace' : server.url + '/api/control';
    const headers = local ? {Origin: client.url, 'X-Orgbravo': '2.0'} : {Authorization: 'Bearer ' + tokens[device]};
    const response = await fetch(url, {method: 'POST', headers: {...headers, 'Content-Type': 'application/json'},
      body: JSON.stringify(body)});
    return {status: response.status, ...await response.json()};
  }
  function query(device, request) {
    const body = {domain: 'selection', request};
    return post(device, device === 'client' ? body : {action: 'workspace', ...body});
  }
  async function check(device, request, status) {
    const result = await query(device, request);
    assert.equal(result.status, status, JSON.stringify(result));
    if (status === 200) {
      assert.equal(result.ok, true);
      return result.data;
    }
    assert.match(result.error, /\p{Script=Han}/u);
    return result.error;
  }
  async function finishRefresh(count) {
    for (let round = 0; round < 6; round++) {
      await server.center.tick();
      const {refresh} = await check('client', progress, 200);
      if (refresh.pending || refresh.running) continue;
      assert.equal(refresh.failed, 0);
      assert.equal(refresh.succeeded, count);
      return;
    }
    assert.fail('授权核验未完成');
  }
  async function disconnectSource() {
    await sources.close();
    sources = null;
  }
  await start(writable ? {write: createLoopbackWriter({appId: orgbravoAppId, now,
    socketPath: join(root, 'delivery.sock'), port: Number(new URL(sources.url).port)})} : {});
  return {start, devices, now, post, query, check, finishRefresh, disconnectSource, get server() { return server; },
    advance(ms) { at += ms; }, setExpiry(value) { expiresAt = value; }};
}

async function fixture(t, writable) {
  const f = await connect(t, writable);
  await f.check('client', refreshAll, 200);
  await f.finishRefresh(3);
  return f;
}

test('只有全权限管理员能读取候选目录、发起指定户或全量核验和查看进度，空列表与混合请求均拒绝', async t => {
  const f = await connect(t);
  const {check} = f;
  for (const request of [catalog, progress, refresh(a), refreshAll]) await check('operator', request, 403);
  for (const device of ['client', 'admin']) {
    for (const bad of [{...catalog, version: 0}, {...progress, all: true}, {action: 'refresh'}, refresh(),
      refresh('0'), refresh(Number(a)), refresh(a, a), {...refreshAll, all: false}, {...refreshAll, all: 'true'},
      {...refreshAll, accountIds: []}, {...refreshAll, accountIds: [b]}, {...refresh(a), deviceId: 'admin'}]) {
      await check(device, bad, 400);
    }
    await check(device, refresh(a, '1234'), 403);
  }
  const initial = await check('client', catalog, 200);
  assert.deepEqual(initial, {version: 0, entries: [],
    accounts: demoAccounts.map(({accountId, name}) => ({accountId, name, verifiedAt: null, awemes: []})),
    refresh: {pending: 0, running: 0, succeeded: 0, failed: 0, requestedAt: null}});
  await check('admin', save(0, first, true, a), 403);
  const pending = await check('client', refresh(a), 200);
  assert.deepEqual(pending.refresh, {...initial.refresh, requestedAt: instant, pending: 1});
  assert.deepEqual(await check('admin', progress, 200), pending);
  assert.deepEqual((await check('client', catalog, 200)).accounts, initial.accounts);
  await f.finishRefresh(1);
  const verified = await check('admin', catalog, 200);
  assert.deepEqual(verified.accounts.slice(1), initial.accounts.slice(1));
  assert.deepEqual(verified.accounts[0], {...initial.accounts[0], verifiedAt: instant,
    awemes: [first, third].map(awemeId => ({awemeId, name: demoAnchorLabels[awemeId], valid: true}))});
  assert.deepEqual(await check('client', list, 200), {version: 0, entries: []});
});

test('最近一分钟外的新增或重新启用关联先定向核验，原有户保留、停采不触发重查', async t => {
  const f = await fixture(t);
  const {check} = f;
  await check('client', save(0, first, true, a), 200);
  f.advance(60_000);
  const add = save(1, first, true, a, b);
  assert.match(await check('admin', add, 409), /正在核验授权/u);
  assert.deepEqual(await check('client', list, 200), {version: 1, entries: [entry(first, true, a)]});
  await f.finishRefresh(1);
  assert.deepEqual((await check('client', catalog, 200)).accounts.map(row => row.verifiedAt), [instant, f.now(), instant]);
  await check('client', add, 200);
  await check('admin', save(2, first, false, a, b), 200);
  const enable = save(3, first, true, a, b);
  assert.match(await check('client', enable, 409), /正在核验授权/u);
  await f.finishRefresh(1);
  await check('client', enable, 200);
  assert.match(await check('client', save(4, second, false, c), 409), /正在核验授权/u);
  await f.finishRefresh(1);
  await check('client', save(4, second, false, c), 200);
});

test('手动选择刚授权的广告户，保留官方目录、暂停编辑、重启及恢复时的选择来源', async t => {
  const f = await connect(t);
  const {check} = f;
  await check('admin', refresh(a), 200);
  await f.finishRefresh(1);
  const initial = await check('admin', catalog, 200);
  assert.deepEqual(initial.accounts[2].awemes, []);
  const manual = {...entry(first, true, c), manualAccountIds: [c]};
  const update = (version, data) => check('client', {action: 'save', version, ...data}, 200);
  await check('admin', save(0, first, true, c), 403);
  assert.deepEqual(await update(0, manual), {version: 1, entries: [manual]});
  assert.deepEqual(await check('client', catalog, 200), {...initial, version: 1, entries: [manual]});
  const selection = createSelection({db: f.server.db, now: f.now});
  assert.deepEqual(selection.manualPairs(), new Map([[c, new Set([first])]]));
  assert.deepEqual(selection.pairs(), selection.manualPairs());
  const paused = {...manual, enabled: false};
  assert.deepEqual(await check('admin', save(1, first, false, c), 200), {version: 2, entries: [paused]});
  const edited = {...paused, accountIds: [a, c]};
  assert.deepEqual(await update(2, edited), {version: 3, entries: [edited]});
  assert.deepEqual(selection.manualPairs(), new Map());
  assert.deepEqual(selection.pairs(), new Map());
  const enabled = {...edited, enabled: true};
  assert.deepEqual(await update(3, enabled), {version: 4, entries: [enabled]});
  assert.deepEqual(await update(4, {...enabled, accountIds: [c, a]}), {version: 4, entries: [enabled]});
  await f.start({});
  assert.deepEqual(await check('client', list, 200), {version: 4, entries: [enabled]});
  const {db} = f.server;
  const restored = createSelection({db, now: f.now});
  assert.deepEqual(restored.manualPairs(), new Map([[c, new Set([first])]]));
  assert.deepEqual(restored.pairs(), new Map([[a, new Set([first])], [c, new Set([first])]]));
  assert.equal(suspendSelection(db, f.now()), 1);
  assert.deepEqual(restored.manualPairs(), new Map());
  assert.deepEqual(await check('admin', list, 200), {version: 5, entries: [edited]});
  const audit = db.prepare('SELECT previous,current FROM td_selection_audit WHERE version=5').get();
  assert.deepEqual(JSON.parse(audit.previous), enabled);
  assert.deepEqual(JSON.parse(audit.current), edited);
  assert.deepEqual(await check('admin', save(5, first, false, a), 200), {version: 6, entries: [entry(first, false, a)]});
});

test('手选户后来获得官方关联时保留手选记录，切回官方关联按新增核验并重置采集起点', async t => {
  const f = await connect(t);
  const {check} = f;
  const selection = createSelection({db: f.server.db, now: f.now});
  await check('client', refresh(a), 200);
  await f.finishRefresh(1);
  const manual = {...save(0, first, true, b), manualAccountIds: [b]};
  const saved = await check('client', manual, 200);
  await check('client', refresh(b), 200);
  await f.finishRefresh(1);
  assert.deepEqual(await check('client', {...manual, version: 1}, 200), saved);
  f.advance(60_000);
  const useLink = {...manual, version: 1, manualAccountIds: []};
  assert.match(await check('client', useLink, 409), /核验授权/u);
  assert.deepEqual(selection.manualPairs(), new Map([[b, new Set([first])]]));
  await f.finishRefresh(1);
  assert.deepEqual(await check('client', useLink, 200), {version: 2, entries: [entry(first, true, b)]});
  assert.deepEqual(selection.manualPairs(), new Map());
  assert.deepEqual(selection.pairs(), new Map([[b, new Set([first])]]));
  assert.equal(selection.since(b), f.now());
});

test('手选只对当前有效抖音号开放，暂停后失去全部关联时仍可查看和删除', async t => {
  const f = await fixture(t);
  const paused = {...entry(first, false, c), manualAccountIds: [c]};
  await f.check('client', {action: 'save', version: 0, ...paused}, 200);
  f.advance(30 * 60_000);
  await f.server.center.tick();
  await f.check('client', {action: 'save', version: 1, ...paused, enabled: true}, 403);
  await f.check('client', {...save(1, first, false, b, c), manualAccountIds: [b, c]}, 403);
  assert.deepEqual(await f.check('client', list, 200), {version: 1, entries: [paused]});
  assert.deepEqual(await f.check('client', save(1, first, false), 200), {version: 2, entries: []});
});

test('手选校验设备、抖音号、广告户权限和子集，混选仍须核验关联并避开活动中的户', async t => {
  const f = await fixture(t);
  const {check} = f;
  const request = {...save(0, first, true, a, c), manualAccountIds: [c]};
  await check('operator', request, 403);
  for (const device of ['admin', 'client']) {
    for (const manualAccountIds of [null, c, [Number(c)], [c, c], [b], ['0']]) {
      await check(device, {...request, manualAccountIds}, 400);
    }
  }
  await check('admin', {...request, awemeId: 'unknown', accountIds: [c]}, 403);
  await check('admin', {...request, accountIds: ['1234'], manualAccountIds: ['1234']}, 403);
  await check('admin', {...request, manualAccountIds: []}, 403);
  await check('admin', {...request, manualAccountIds: [a, c]}, 403);
  const store = controlStore(f.server.db);
  store.reserve('103', 'operator', 'creation:' + randomUUID(),
    {identity: {accountId: c, awemeId: second, roomId: demoAccounts[2].host.roomId}}, instant, instant + 1);
  assert.match(await check('admin', request, 409), /未决/u);
  f.advance(60_000);
  assert.match(await check('admin', request, 409), /核验授权/u);
  await f.finishRefresh(1);
  assert.deepEqual((await check('admin', catalog, 200)).accounts.map(row => row.verifiedAt), [f.now(), instant, instant]);
  const saved = {...entry(first, true, a, c), manualAccountIds: [c]};
  assert.deepEqual(await check('admin', request, 200), {version: 1, entries: [saved]});
  const devices = f.devices.map(row => ({...row, accountIds: [a, b], controlAccountIds: []}));
  assert.throws(() => f.server.replaceDevices(devices), /管理员须为已配置且可查看全部采集户的设备/u);
  await f.start({devices, collectionAccountIds: [a, b]});
  f.advance(61_000);
  await f.start({devices, collectionAccountIds: [a, b]});
  await check('admin', {...request, version: 1}, 403);
  await check('admin', {...request, version: 1, enabled: false}, 200);
  await check('admin', {...request, version: 2}, 403);
  assert.deepEqual(await check('admin', save(2, first, false), 200), {version: 3, entries: []});
});

test('过期关联只在管理员候选中展示并附核验时间，按户核验成功后才允许新增', async t => {
  const f = await fixture(t);
  f.advance(30 * 60_000);
  await f.server.center.tick();
  const {accounts} = await f.check('client', catalog, 200);
  assert.deepEqual(accounts.map(row => row.verifiedAt), [instant, instant, instant]);
  assert.deepEqual(accounts[2].awemes, [{awemeId: second, name: demoAnchorLabels[second], valid: false}]);
  assert.deepEqual(f.server.center.snapshot('operator', [c], 'summary').accounts[0].awemes, []);
  await f.check('client', save(0, second, false, c), 403);
  await f.check('admin', save(0, second, true, c), 403);
  await f.check('client', refresh(c), 200);
  await f.finishRefresh(1);
  const verified = await f.check('client', catalog, 200);
  assert.deepEqual(verified.accounts.map(row => row.verifiedAt), [instant, instant, f.now()]);
  assert.equal(verified.accounts[2].awemes[0].valid, true);
  await f.check('admin', save(0, second, true, c), 200);
});

test('定向核验期间断开本地数据源，失败户保留上次成功的时间和昵称且不可新增', async t => {
  const f = await fixture(t);
  f.advance(61_000);
  await f.server.center.tick();
  await f.disconnectSource();
  const request = save(0, first, true, b);
  assert.match(await f.check('client', request, 409), /正在核验授权/u);
  await f.server.center.tick();
  const result = await f.check('client', catalog, 200);
  assert.deepEqual(result.refresh, {pending: 0, running: 0, succeeded: 0, failed: 1, requestedAt: f.now()});
  assert.equal(result.accounts[1].verifiedAt, instant);
  assert.deepEqual(result.accounts[1].awemes, [{awemeId: first, name: demoAnchorLabels[first], valid: false}]);
  assert.equal(result.accounts[0].awemes[0].valid, true);
  await f.check('admin', request, 403);
  assert.deepEqual(await f.check('client', list, 200), {version: 0, entries: []});
});

test('仅全权限管理员可逐号替换采集户，初始为空，同值幂等，重启仍可查回', async t => {
  const f = await fixture(t);
  const {check} = f;
  assert.deepEqual(await check('client', list, 200), {version: 0, entries: []});
  await check('operator', list, 403);
  await check('operator', save(0, first, true, a), 403);
  assert.deepEqual(await check('client', save(0, first, true, b, a), 200),
    {version: 1, entries: [entry(first, true, a, b)]});
  assert.deepEqual(await check('admin', save(1, first, true, a, b), 200),
    {version: 1, entries: [entry(first, true, a, b)]});
  assert.match(await check('admin', save(2, second, true, c), 409), /版本/u);
  const both = {version: 2, entries: [entry(first, true, a, b), entry(third, true, a)]};
  assert.deepEqual(await check('client', save(1, third, true, a), 200), both);
  await f.start({});
  assert.deepEqual(await check('client', list, 200), both);
  assert.deepEqual(await check('admin', save(2, first, false), 200), {version: 3, entries: [entry(third, true, a)]});
  assert.deepEqual(await check('client', save(3, third, false), 200), {version: 4, entries: []});
  await f.start({});
  assert.deepEqual(await check('admin', list, 200), {version: 4, entries: []});
});

test('关闭抖音号保留选户，再次开启须更新证据起点，只影响相关户并留下审计', async t => {
  const f = await fixture(t);
  const {check, now, server: {db}} = f;
  const selection = createSelection({db, now});
  assert.equal(selection.since(a), 0);
  const stored = entry(first, false, a, b);
  assert.deepEqual(await check('client', save(0, first, false, a, b), 200), {version: 1, entries: [stored]});
  assert.equal(selection.since(a), 0);
  assert.deepEqual(selection.pairs(), new Map());
  await check('client', save(1, first, true, b, a), 200);
  assert.deepEqual(selection.pairs(), new Map([[a, new Set([first])], [b, new Set([first])]]));
  assert.equal(selection.since(a), instant);
  await check('client', save(2, first, false, a, b), 200);
  assert.equal(selection.since(a), instant + 1);
  assert.deepEqual(selection.pairs(), new Map());
  await check('client', save(3, first, true, a, b), 200);
  assert.equal(selection.since(b), instant + 2);
  await check('client', save(4, third, true, a), 200);
  assert.deepEqual(selection.pairs().get(a), new Set([first, third]));
  assert.equal(selection.since(b), instant + 2);
  f.advance(10_000);
  await check('client', save(5, first, true, a), 200);
  assert.equal(selection.since(a), now());
  assert.equal(selection.since(b), now());
  assert.equal(selection.since(c), 0);
  await check('client', save(6, first, true, a), 200);
  assert.equal(selection.version(), 6);
  assert.equal(selection.since(a), now());
  const audit = db.prepare('SELECT * FROM td_selection_audit ORDER BY version').all();
  assert.equal(audit.length, 6);
  assert.equal(audit[0].previous, null);
  assert.equal(audit[5].actorId, 'admin');
  assert.equal(audit[5].awemeId, first);
  assert.equal(audit[5].at, now());
  assert.deepEqual(JSON.parse(audit[5].previous), entry(first, true, a, b));
  assert.deepEqual(JSON.parse(audit[5].current), entry(first, true, a));
  await f.start({});
  const restored = createSelection({db: f.server.db, now});
  assert.equal(restored.since(b), now());
  assert.deepEqual(restored.pairs(), new Map([[a, new Set([first, third])]]));
});

test('客户端和中心分别校验完整字符串、开关、重复户和版本，不放宽独立暂停授权', async t => {
  const f = await fixture(t);
  const valid = save(0, first, true, a);
  for (const device of ['client', 'admin']) {
    for (const bad of [{...list, admin: true}, {...valid, actorId: 'admin'}, {action: 'remove'},
      {action: 'save', version: 0, awemeId: first, accountIds: [a]}, save(0, first, true), save(0, first, 1, a),
      save('0', first, true, a), save(-1, first, true, a), save(0, first, true, a, a),
      save(0, first, false, '0'), save(0, first, true, Number(a)), save(0, ' ' + first, true, a),
      save(0, 12, true, a), save(0, first, true, ...Array.from({length: 1025}, (_, i) => String(i + 1)))]) {
      await f.check(device, bad, 400);
    }
    for (const bad of [save(0, first, true, c), save(0, first, false, a, c), save(0, first, true, '1234'),
      save(0, 'unknown', false), save(0, 'unknown', true, a)]) await f.check(device, bad, 403);
  }
  const grant = {action: 'grant', enabled: true, roomId, accountId: a, edition: 'marketing',
    id: '100', projectId: '101', limitFen: 100, budgetFen: 200, durationMinutes: 2};
  assert.equal((await f.post('client', {domain: 'safety', request: grant})).status, 400);
  assert.deepEqual(await f.check('client', list, 200), {version: 0, entries: []});
  await f.start({liveSelection: false});
  await f.check('client', list, 503);
  await f.check('client', catalog, 503);
  await f.check('client', progress, 503);
  await f.check('admin', refreshAll, 503);
  await f.check('admin', valid, 503);
});

test('按号采集仅管理员能补查下播场次，待核期间隐藏旧数，复查后恢复整场核算', async t => {
  const f = await fixture(t);
  await f.check('admin', save(0, second, true, c), 200);
  f.advance(1000);
  await f.server.center.tick();
  const view = async () => (await f.post('client', {domain: 'roster', request: list})).data;
  const before = await view();
  const [closed] = before.settlements;
  assert.equal(closed.roomId, demoAccounts[2].host.roomId);
  assert.deepEqual(closed.accountIds, [c]);
  assert.equal(closed.status, 'verified');
  assert.equal(closed.sessionSpendFen, demoAccounts[2].sampleFen);
  assert.equal(closed.orderCount, 21);
  const body = {domain: 'settlement', request: {action: 'repair', roomId: closed.roomId, version: before.version}};
  assert.equal((await f.post('operator', {action: 'workspace', ...body})).status, 403);
  assert.deepEqual(await view(), before);
  f.advance(1000);
  const result = await f.post('client', body);
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(result.data.version, before.version + 1);
  const [pending] = result.data.settlements;
  assert.equal(pending.status, 'pending');
  assert.equal(pending.nextAt, f.now());
  assert.equal(pending.sessionSpendFen, null);
  assert.equal(pending.ordersAt, null);
  assert.equal(pending.orderCount, null);
  assert.deepEqual((await view()).settlements, [pending]);
  assert.equal((await f.post('client', body)).status, 409);
  f.advance(81_000);
  await f.server.center.tick();
  const after = await view();
  assert.equal(after.version, result.data.version);
  assert.deepEqual(after.audit.filter(row => row.action === 'repair').map(row => row.id), [closed.roomId]);
  const [verified] = after.settlements;
  assert.equal(verified.status, 'verified');
  assert.equal(verified.observedAt, f.now());
  assert.equal(verified.ordersAt, f.now());
  for (const key of ['roomId', 'awemeId', 'accountIds', 'startedAt', 'endedAt', 'sessionSpendFen', 'orderCount']) {
    assert.deepEqual(verified[key], closed[key], key);
  }
  await f.check('admin', save(1, second, false, c), 200);
  const audit = () => f.server.db.prepare('SELECT * FROM td_roster_audit ORDER BY rowid').all();
  const previous = audit();
  const disabled = await f.post('client', {...body, request: {...body.request, version: after.version}});
  assert.equal(disabled.status, 403, JSON.stringify(disabled));
  assert.deepEqual(audit(), previous);
  assert.deepEqual((await view()).settlements, []);
});

test('撤去管理员、目录失效及交付授权到期时拒绝操作，设备到期后拒绝连接', async t => {
  const f = await fixture(t);
  f.server.replaceDevices(f.devices, null, {adminDeviceIds: [], stopLossAccountIds: []});
  await f.check('client', list, 403);
  await f.check('client', progress, 403);
  await f.check('admin', refreshAll, 403);
  await f.check('admin', save(0, first, true, a), 403);
  f.server.replaceDevices(f.devices, null, {adminDeviceIds: ['admin'], stopLossAccountIds: []});
  f.advance(300_000);
  await f.check('client', catalog, 503);
  await f.check('admin', refresh(a), 503);
  await f.check('client', progress, 503);
  await f.check('admin', save(0, first, true, a), 503);
  await f.server.center.tick();
  await f.check('client', list, 200);
  f.setExpiry(f.now());
  await f.check('client', catalog, 403);
  await f.check('client', refreshAll, 403);
  await f.check('admin', progress, 403);
  await f.check('admin', save(0, first, true, a), 403);
  await f.check('client', list, 403);
  f.advance(86_400_000);
  await f.check('admin', list, 401);
});

test('签发服务尚未报告有效期时临时拒绝，恢复后仍保留原选择', async t => {
  const f = await fixture(t);
  const saved = await f.check('client', save(0, first, true, b), 200);
  f.setExpiry(null);
  await f.check('client', list, 503);
  await f.check('admin', save(1, first, false), 503);
  f.setExpiry(instant + 3_600_000);
  assert.deepEqual(await f.check('client', list, 200), saved);
});

test('未启用过采集选择的旧库可恢复，选择表不全时停止恢复与启动', () => {
  const db = new DatabaseSync(':memory:');
  try {
    assert.equal(suspendSelection(db, instant), 0);
    createSelection({db, now: Date.now});
    db.exec('DROP TABLE td_selection_audit');
    assert.throws(() => suspendSelection(db, instant), /数据表不完整/u);
    assert.throws(() => createSelection({db, now: Date.now}), /数据表不完整/u);
  } finally { db.close(); }
});

test('已移出目录的户仍可停采或清除，无法重新启用或新增越权户', async t => {
  const f = await fixture(t);
  await f.check('admin', save(0, first, true, a, b), 200);
  await f.check('admin', save(1, second, true, c), 200);
  const reduced = f.devices.map(row => ({...row, accountIds: [b], controlAccountIds: []}));
  assert.throws(() => f.server.replaceDevices(reduced), /管理员须为已配置且可查看全部采集户的设备/u);
  f.server.replaceDevices(reduced, null, {adminDeviceIds: [], stopLossAccountIds: []});
  await f.check('admin', list, 403);
  f.advance(61_000);
  await f.start({devices: reduced, collectionAccountIds: [b]});
  assert.deepEqual(await f.check('admin', list, 200),
    {version: 2, entries: [entry(first, true, a, b), entry(second, true, c)]});
  assert.deepEqual((await f.check('client', catalog, 200)).accounts.map(row => row.accountId), [b]);
  await f.check('admin', refresh(a, b), 403);
  await f.check('admin', save(2, first, true, a, b), 403);
  await f.check('admin', save(2, first, false, a, b), 200);
  await f.check('admin', save(3, first, false, a, b, c), 403);
  await f.check('admin', save(3, first, true, a, b), 403);
  await f.check('client', refreshAll, 200);
  await f.finishRefresh(1);
  await f.check('admin', save(3, first, true, b), 200);
  await f.check('admin', save(4, second, false, c), 200);
  await f.check('client', save(5, second, true, c), 403);
  assert.deepEqual(await f.check('client', save(5, second, false), 200),
    {version: 6, entries: [entry(first, true, b)]});
});

test('并发保存只接受一个版本，写入审计失败时配置和时间一并回滚', async t => {
  const f = await fixture(t);
  const requests = [save(0, first, true, a), save(0, second, true, c)];
  const results = await Promise.all(requests.map(request => f.query('admin', request)));
  assert.deepEqual(results.map(row => row.status).sort(), [200, 409]);
  const success = results.find(row => row.status === 200).data;
  assert.deepEqual(await f.check('client', list, 200), success);
  const db = f.server.db;
  const selection = createSelection({db, now: f.now});
  const stamps = [a, b, c].map(selection.since);
  db.exec('CREATE UNIQUE INDEX td_one_save_per_actor ON td_selection_audit(actorId)');
  const retry = {...requests[results.findIndex(row => row.status === 409)], version: 1};
  await f.check('admin', retry, 500);
  assert.deepEqual([a, b, c].map(selection.since), stamps);
  assert.deepEqual(await f.check('admin', list, 200), success);
  db.exec('DROP INDEX td_one_save_per_actor');
  assert.equal((await f.check('admin', retry, 200)).version, 2);
});

test('在途检查、未过期的执行授权及撤权后待复核回执均阻止同号或同户变更', async t => {
  const f = await fixture(t);
  const store = controlStore(f.server.db);
  const selection = createSelection({db: f.server.db, now: f.now});
  const owner = 'creation:' + randomUUID();
  const identity = {accountId: b, roomId, awemeId: first};
  const request = save(0, first, true, a);
  store.reserve('101', 'operator', owner, {identity}, instant, instant + 60_000);
  assert.deepEqual(selection.activeAccountIds(f.now()), new Set([b]));
  await f.check('admin', request, 409);
  assert.equal(store.claim('101', owner, instant), true);
  await f.check('admin', request, 409);
  assert.equal(store.send('101', owner, 0, instant, instant + 20_000), true);
  assert.equal(store.revoke(instant, 'operator', '101'), true);
  f.advance(61_000);
  assert.deepEqual(selection.activeAccountIds(f.now()), new Set([b]));
  await f.check('admin', request, 409);
  assert.equal(store.settle('101', 1, 'verified', null), true);
  store.reserve('102', 'operator', owner, {identity: {...identity, accountId: a, awemeId: third}}, f.now(), f.now() + 1);
  await f.check('admin', request, 409);
  f.advance(1);
  assert.deepEqual(selection.activeAccountIds(f.now()), new Set());
  await f.check('client', refresh(a), 200);
  await f.finishRefresh(1);
  assert.equal((await f.check('admin', request, 200)).version, 1);
  store.expire(f.now());
  assert.equal(store.get('102').state, 'expired');
});

test('同房托管和风控策略保护当前采集范围，不妨碍无关号户保存', async t => {
  const f = await fixture(t, true);
  const selection = createSelection({db: f.server.db, now: f.now});
  await f.check('admin', {...save(0, first, true, a, b), controlAccountIds: [a, b]}, 200);
  await f.check('operator', {action: 'controls'}, 403);
  await f.check('admin', {action: 'controls'}, 400);
  assert.deepEqual(selection.controlPairs(), new Map([[a, new Set([first])], [b, new Set([first])]]));
  await f.server.center.tick();
  const state = f.server.center.snapshot('operator', [a, b, c]);
  const {id} = state.accounts.find(row => row.accountId === b).detail.standard[0];
  const lease = {roomId, accountId: b, leaseId: '555'};
  const claim = await f.post('operator', {action: 'claimManaged', ...lease, maxActions: 1, durationMinutes: 10,
    targets: [{id, edition: 'standard', enable: false, pause: true}]});
  assert.equal(claim.status, 200, JSON.stringify(claim));
  assert.deepEqual(selection.activeAccountIds(f.now()), new Set([b]));
  assert.match(await f.check('client', save(1, first, false, a, b), 409), /托管/u);
  await f.check('admin', save(1, third, true, a), 409);
  await f.check('admin', save(1, first, true, a, b), 200);
  await f.check('admin', save(1, second, true, c), 200);
  assert.equal((await f.post('operator', {action: 'releaseManaged', ...lease})).status, 200);
  const policy = await f.post('operator', {action: 'workspace', domain: 'safety',
    request: {action: 'configure', accountId: b, roomId, roomLimitFen: 500_000, accountLimitFen: 400_000,
      maxCostFen: 100_000, durationMinutes: 2, noOrderMinutes: 30}});
  assert.equal(policy.status, 200, JSON.stringify(policy));
  assert.deepEqual(selection.activeAccountIds(f.now()), new Set([a, b]));
  assert.match(await f.check('admin', save(2, first, true, a), 409), /风控/u);
  await f.check('admin', save(2, third, true, a), 409);
  f.advance(120_000);
  assert.deepEqual(selection.activeAccountIds(f.now()), new Set());
  await f.check('admin', save(2, first, false), 200);
});
