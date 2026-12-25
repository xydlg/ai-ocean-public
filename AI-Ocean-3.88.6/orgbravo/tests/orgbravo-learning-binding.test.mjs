import assert from 'node:assert/strict';
import {hash, randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {centerState} from '../src/orgbravo/client-center.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {createLearning} from '../src/orgbravo/learning.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';

test('目标更新只沿用当前名册绑定和授权范围内的业务标注', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const signal = new AbortController().signal;
  const {accountId, host} = demoAccounts[0];
  const {roomId, awemeId} = host;
  const startedAt = Date.UTC(2028, 2, 1, 5);
  let at = startedAt;
  const service = createLearning({db, now: () => at, demo: false, scope: hash('sha256', randomUUID())});
  const view = {company: 'orgbravo', version: '2.0', accounts: [{accountId, awemes: [{awemeId}]}],
    controlAccountIds: [accountId], health: {directoryReady: true, ordersEnabled: true}};
  function observe(key) {
    at += 60_000;
    view.asOf = at;
    view.rooms = [{...host, learningKey: key.repeat(64), anchorName: host.name, accountIds: [accountId],
      status: 'LIVING', startedAt, endedAt: null, observedAt: at, ordersAt: at, sessionSpendFen: 500, orderCount: 1}];
    service.observe(view);
  }
  const detail = async () => (await service.request({action: 'detail', roomId}, {view, signal})).session;
  const goal = {targetCostFen: 1000, targetOrders: 8};
  const tag = {product: '活动产品', note: '人工调整', promotion: true, manual: true};
  async function annotate() {
    const {roomToken, updatedAt} = await detail();
    await service.request({action: 'annotate', roomId, roomToken, updatedAt, ...goal, ...tag}, {view, signal});
  }
  const fields = ({product, note, promotion, manual}) => ({product, note, promotion, manual});
  const clean = {product: '', note: '', promotion: false, manual: false};
  observe('a');
  await annotate();
  service.saveGoal(roomId, {...goal, targetOrders: 10});
  assert.deepEqual(fields(await detail()), tag);
  observe('b');
  assert.deepEqual(fields(await detail()), clean);
  service.saveGoal(roomId, goal);
  const next = await detail();
  assert.equal(next.targetOrders, goal.targetOrders);
  assert.deepEqual(fields(next), clean);
  assert.ok(service.begin({kind: 'managed', room: view.rooms[0], accountId, ...goal, targetOrders: 11,
    edition: 'standard', input: '{}'}));
  await annotate();
  assert.equal((await detail()).accountId, accountId);
  view.controlAccountIds = [];
  observe('b');
  service.saveGoal(roomId, {...goal, targetOrders: 12});
  const limited = await detail();
  assert.equal(limited.targetOrders, 12);
  assert.deepEqual(fields(limited), clean);
});

test('同房间同展示名换绑时拒绝旧页面授权、标注和经验写入，重新读取后才可操作新主播', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'td-learning-rebind-'));
  const signal = AbortSignal.timeout(20_000);
  const token = randomUUID();
  const accountIds = demoAccounts.map(row => row.accountId);
  const {roomId, awemeId, anchorId, name} = demoAccounts[0].host;
  const device = {id: 'manager', tokenHash: hash('sha256', token), accountIds};
  let at = Date.UTC(2028, 2, 1, 5);
  const now = () => at;
  let sources, center, client;
  t.after(async () => {
    await client?.close();
    await center?.close();
    await sources?.close();
    await rm(directory, {recursive: true, force: true});
  });
  sources = await startDemoSources({now, openedAt: at - 600_000, standalone: true});
  center = await startCenter({directory: join(directory, 'center'), host: '127.0.0.1', port: 0, now,
    intervalMs: 3_600_000, ocean: sources.ocean, orders: sources.orders, orderNames: demoAnchorLabels,
    anchorLabels: demoAnchorLabels, devices: [device], adminDeviceIds: [device.id], collectionAccountIds: accountIds});
  await center.center.tick();
  client = await startClient({directory: join(directory, 'client'), port: 0, centerUrl: center.url, token, now});
  async function roster(request) {
    const response = await fetch(center.url + '/api/control', {method: 'POST', signal,
      headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
      body: JSON.stringify({action: 'workspace', domain: 'roster', request})});
    const result = await response.json();
    assert.equal(response.status, 200, result.error);
    return result.data;
  }
  async function key() {
    const view = await centerState({url: new URL(center.url), token}, signal, 'summary');
    const room = view.rooms.find(row => row.roomId === roomId);
    assert.equal(room.anchorName, name);
    assert.match(room.learningKey, /^[a-f0-9]{64}$/u);
    return room.learningKey;
  }
  const keys = [await key()];
  async function post(body, status = 200) {
    const response = await fetch(client.url + '/api/learning', {method: 'POST', signal, headers: {
      Origin: client.url, 'X-Orgbravo': '2.0', 'Content-Type': 'application/json'}, body: JSON.stringify(body)});
    const raw = await response.text();
    for (const secret of [...keys, anchorId, '学习验收乙方', '889900000001']) assert.ok(!raw.includes(secret));
    assert.doesNotMatch(raw, /"(?:binding|anchorId|learningKey|publicLabel)":/u);
    const result = JSON.parse(raw);
    assert.equal(response.status, status, result.error);
    if (status === 409) assert.match(result.error, /刷新/u);
    return result;
  }
  const setting = data => data.settings.find(row => row.roomId === roomId);
  const prior = setting(await post({action: 'overview'}));
  const {session} = await post({action: 'detail', roomId});
  assert.equal(prior.updatedAt, 0);
  assert.equal(session.updatedAt, 0);
  const consent = {action: 'settings', roomId, history: true, trial: true, updatedAt: 0};
  const goal = {targetCostFen: 1000, targetOrders: 5, product: '', promotion: false};
  const note = {action: 'annotate', roomId, updatedAt: 0, ...goal, manual: true, note: '业务活动'};
  const create = {action: 'create', roomId, stance: 'within', text: '复核开播阶段的消耗与订单',
    condition: {...goal, action: 'observe', accountId: null, edition: 'room', stage: 'opening', band: 'within'}};
  const {cards: [card]} = await post({...create, roomToken: session.roomToken});
  const {entries, version} = await roster({action: 'list'});
  const {id} = entries.find(entry => entry.awemeIds.includes(awemeId));
  await roster({action: 'save', id, version, confirmed: true, orderName: '学习验收乙方', orderAnchorId: '889900000001',
    anchorName: name, accountIds: prior.accountIds, awemeIds: [awemeId], effectiveAt: session.startedAt});
  at += 60_000;
  await center.center.tick();
  keys.push(await key());
  assert.notEqual(keys[0], keys[1]);
  await post({...consent, roomToken: prior.roomToken}, 409);
  await post({...consent, roomToken: prior.roomToken, trial: false}, 409);
  for (const action of [consent, note, create]) {
    await post(action, 409);
    await post({...action, roomToken: session.roomToken}, 409);
  }
  await post({action: 'archive', id: card.id, version: card.version}, 409);
  const refreshed = await post({action: 'overview'});
  const current = setting(refreshed);
  const row = refreshed.sessions.find(item => item.roomId === roomId);
  assert.deepEqual([current.history, current.trial, current.updatedAt, row.updatedAt, row.note], [false, false, 0, 0, '']);
  assert.deepEqual(refreshed.cards, []);
  assert.notEqual(current.roomToken, prior.roomToken);
  assert.equal(current.roomToken, row.roomToken);
  const other = refreshed.sessions.find(item => item.roomId !== roomId);
  await post({...consent, roomToken: other.roomToken}, 409);
  await post({...consent, roomToken: current.roomToken + 'a'}, 409);
  const enabled = setting(await post({...consent, roomToken: current.roomToken}));
  assert.deepEqual([enabled.history, enabled.trial], [true, true]);
  const disable = {...consent, updatedAt: enabled.updatedAt, history: false, trial: false};
  await post({...disable, roomToken: prior.roomToken}, 409);
  at += 300_000;
  await center.center.tick();
  assert.equal(await key(), keys[1]);
  await post({...disable, roomToken: enabled.roomToken}, 409);
  const fresh = setting(await post({action: 'overview'}));
  assert.equal(fresh.history, true);
  assert.equal(setting(await post({...disable, roomToken: fresh.roomToken})).history, false);
});
