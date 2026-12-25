import assert from 'node:assert/strict';
import {hash, randomUUID} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {isOceanLogPath} from '../src/orgbravo/ocean-data.mjs';
import {operationLogPage, operationLogWindow} from '../src/orgbravo/ocean-logs.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';

const day = '2026-12-12';
const openedAt = Date.parse(day + 'T10:14:00+08:00');
const {accountId, host} = demoAccounts[2];
const {roomId, awemeId} = host;
const accountIds = demoAccounts.map(row => row.accountId);
const operator = '测试投手甲';

test('无人打开工作台时中心保存有权限的在播归属，日志接口报错不阻塞主采集或重复请求', async t => {
  const root = await mkdtemp(join(tmpdir(), 'td-activity-collector-'));
  const {accountId: id, host: live} = demoAccounts[1];
  const calls = [];
  const now = () => openedAt + 60_000;
  const sources = await startDemoSources({now, openedAt, standalone: true, observe(path, params) {
    if (isOceanLogPath(path)) calls.push(params.advertiser_id);
  }});
  let app;
  t.after(async () => {
    await app?.close();
    await sources.close();
    await rm(root, {recursive: true, force: true});
  });
  const viewer = {id: 'log-collector', tokenHash: hash('sha256', randomUUID()), accountIds, controlAccountIds: [id]};
  app = await startCenter({directory: join(root, 'center'), now, intervalMs: 3_600_000, devices: [viewer],
    collectionAccountIds: accountIds, ocean: sources.ocean, archiveActivity: true});
  await app.center.tick();
  const read = app.db.prepare('SELECT accountId,roomId,owners,checkpoint FROM td_activity_session');
  await t.waitFor(() => assert.ok(read.get()?.checkpoint), {timeout: 5000});
  const [row] = read.all();
  assert.equal(row.accountId, id);
  assert.equal(row.roomId, live.roomId);
  assert.ok(JSON.parse(row.owners).some(([, owner]) => owner === live.awemeId));
  const checkpoint = JSON.parse(row.checkpoint);
  assert.equal(checkpoint.status, 'error');
  assert.ok(checkpoint.retry > now());
  await app.center.tick();
  assert.deepEqual(calls, [id]);
  assert.equal(read.all().length, 1);
  assert.ok(!app.center.health().collectorError);
});

function saveActivity(app, viewer) {
  const state = app.center.snapshot(viewer.id, accountIds, accountId);
  const {detail} = state.accounts.find(row => row.accountId === accountId);
  const room = state.rooms.find(row => row.roomId === roomId);
  assert.equal(room.status, 'END');
  const {startedAt, endedAt} = room;
  const store = createActivityStore(app.db);
  store.remember({...room, status: 'LIVING', endedAt: null}, accountId, detail, startedAt + 60_000);
  const page = operationLogPage({
    logs: [{create_time: day + ' 09:15:00', operator, object_id: detail.standard[0].id, advertiser_id: accountId,
      content_title: '修改项目状态', content_log: ['正常 → 暂停'], opt_ip: '192.0.2.99'}],
    page_info: {page: 1, page_size: 20, total_number: 1, total_page: 1},
  }, accountId, operationLogWindow(startedAt, endedAt - 1));
  assert.equal(page.partial, false);
  const last = endedAt + 300_000;
  store.save(room, accountId, page.entries.map(entry => entry.row),
    {through: endedAt - 1, reconciled: last, status: 'ok', last});
}

async function fixture(t, seed) {
  const root = await mkdtemp(join(tmpdir(), 'td-archive-activity-'));
  const calls = [], requests = [];
  let offset = openedAt - Date.now(), app, client;
  const now = () => Date.now() + offset;
  const sources = await startDemoSources({now, openedAt, standalone: true, observe: path => calls.push(path)});
  const token = randomUUID();
  const viewer = {id: 'archive-reader', accountIds, tokenHash: hash('sha256', token)};
  const controller = {...viewer, controlAccountIds: [accountId]};
  const config = {directory: join(root, 'center'), now, intervalMs: 3_600_000, devices: [viewer],
    collectionAccountIds: accountIds, ocean: sources.ocean, orders: sources.orders,
    orderNames: {[awemeId]: host.name}, anchorLabels: {[awemeId]: '公开展示名'}};
  const incoming = channel('http.server.request.start');
  function observe({request}) {
    if (request.socket.localPort !== Number(new URL(app.url).port) || request.url !== '/api/state') return;
    const headers = request.headers;
    requests.push([headers['x-orgbravo-detail'], headers['x-orgbravo-activity'], headers['x-orgbravo-learning']]);
  }
  t.after(async () => {
    incoming.unsubscribe(observe);
    await client?.close();
    await app?.close();
    await sources.close();
    await rm(root, {recursive: true, force: true});
  });
  app = await startCenter(config);
  await app.center.tick();
  if (seed) saveActivity(app, viewer);
  await app.close();
  offset += 86_400_000;
  app = await startCenter(config);
  await app.center.tick();
  assert.equal(app.center.snapshot(viewer.id, accountIds, 'summary').rooms.some(row => row.roomId === roomId), false);
  app.replaceDevices([controller]);
  client = await startClient({directory: join(root, 'client'), port: 0, centerUrl: app.url, token, now});
  incoming.subscribe(observe);
  const before = [...calls];
  const changes = app.db.prepare('SELECT total_changes() AS n');
  async function post(body, status, path = '/api/archive') {
    const writes = changes.get().n;
    const sentAt = now();
    const response = await fetch(client.url + path, {method: 'POST', headers: {
      Origin: client.url, 'X-Orgbravo': '2.0', 'Content-Type': 'application/json'}, body: JSON.stringify(body)});
    const result = await response.json();
    assert.equal(response.status, status, result.error);
    if (status !== 200) assert.deepEqual(Object.keys(result), ['error']);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(calls, before);
    if (path === '/api/archive') {
      assert.equal(changes.get().n, writes);
      if (status === 200) {
        const {asOf, ...archive} = result;
        assert.ok(Number.isSafeInteger(asOf) && asOf >= sentAt && asOf <= now());
        return archive;
      }
    }
    return result;
  }
  return {app, post, requests, token, viewer, controller};
}

test('跨日重启后按在播归属回放，单场日志、日复盘及学习同步各自限定请求与返回字段', async t => {
  const {post, requests} = await fixture(t, true);
  const result = await post({day, roomId}, 200);
  assert.deepEqual(requests, [['archive.' + day, roomId, undefined]]);
  const {row, platformActivity} = result;
  assert.deepEqual(result, {ok: true, day, row, platformActivity});
  assert.equal(row.roomId, roomId);
  assert.doesNotMatch(JSON.stringify(result), /anchorId|learningKey|opt_ip|192\.0\.2\.99/u);
  assert.equal(platformActivity.roomId, roomId);
  assert.equal(platformActivity.startedAt, row.startedAt);
  assert.deepEqual(platformActivity.accounts, [{accountId, status: 'ok', through: row.endedAt - 1}]);
  const [record] = platformActivity.records;
  assert.equal(platformActivity.records.length, 1);
  assert.equal(record.accountId, accountId);
  assert.equal(record.scope, 'room');
  assert.equal(record.operator, operator);
  assert.deepEqual(record.changes, ['正常 → 暂停']);
  const daily = await post({day}, 200);
  assert.deepEqual(daily, {ok: true, day, rows: [row], truncated: false});
  const sync = await post({action: 'sync', day}, 200, '/api/learning');
  assert.equal(sync.synced, 1);
  assert.doesNotMatch(JSON.stringify(sync), /platformActivity|测试投手甲|修改项目状态/u);
  assert.deepEqual(requests.filter(([detail]) => detail === 'archive.' + day).slice(1),
    [['archive.' + day, undefined, '1'], ['archive.' + day, undefined, '1']]);
});

test('历史日志按本次设备授权返回，操作权收回、户不可见、日期不符和设备撤销时不复用旧结果', async t => {
  const {app, post, viewer, controller} = await fixture(t, true);
  const query = {day, roomId};
  const {platformActivity} = await post(query, 200);
  assert.equal(platformActivity.records.length, 1);
  app.replaceDevices([viewer]);
  const denied = await post(query, 200);
  assert.deepEqual(denied.platformActivity.accounts, [{accountId, status: 'denied', through: null}]);
  assert.deepEqual(denied.platformActivity.records, []);
  app.replaceDevices([{...viewer, accountIds: accountIds.slice(0, 2)}]);
  await post(query, 403);
  app.replaceDevices([controller]);
  await post({day: '2026-12-13', roomId}, 403);
  await post({day, roomId: demoAccounts[0].host.roomId}, 403);
  app.replaceDevices([viewer], null, {adminDeviceIds: [viewer.id], stopLossAccountIds: []});
  assert.deepEqual((await post(query, 200)).platformActivity, platformActivity);
  app.replaceDevices([]);
  await post(query, 401);
});

test('未采集的历史场次不补发平台请求，中心拒绝混合场次号', async t => {
  const {app, post, token} = await fixture(t, false);
  const {platformActivity} = await post({day, roomId}, 200);
  assert.deepEqual(platformActivity.accounts, [{accountId, status: 'unavailable', through: null}]);
  assert.deepEqual(platformActivity.records, []);
  const response = await fetch(app.url + '/api/state', {headers: {Authorization: 'Bearer ' + token,
    'X-Orgbravo-Detail': 'archive.' + day, 'X-Orgbravo-Activity': roomId + ',' + roomId}});
  assert.equal(response.status, 400);
  assert.deepEqual(Object.keys(await response.json()), ['error']);
});

test('回放拒绝越户、越界和损坏的日志，日复盘仍正常可用', async t => {
  const {app, post} = await fixture(t, true);
  const daily = await post({day}, 200);
  const {id, value} = app.db.prepare('SELECT id,value FROM td_activity_record').get();
  const record = JSON.parse(value);
  const write = app.db.prepare('UPDATE td_activity_record SET value=? WHERE id=?');
  for (const change of [{accountId: accountIds[0]}, {at: daily.rows[0].endedAt}, {opt_ip: '192.0.2.99'}]) {
    write.run(JSON.stringify({...record, ...change}), id);
    await post({day, roomId}, 503);
  }
  write.run('{', id);
  await post({day, roomId}, 503);
  assert.deepEqual(await post({day}, 200), daily);
});
