import assert from 'node:assert/strict';
import {hash, randomUUID} from 'node:crypto';
import {mkdtemp, readdir, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';

const goal = {targetCostFen: 1100, targetOrders: 12};

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'td-personal-learning-'));
  const token = randomUUID();
  const {host} = demoAccounts[0], original = host.roomId;
  let at = Date.UTC(2028, 2, 1, 5), port = 0, sources, center, client;
  const now = () => at;

  async function close() {
    await client?.close();
    await center?.close();
    await sources?.close();
  }
  t.after(async () => {
    await close();
    host.roomId = original;
    await rm(root, {recursive: true, force: true});
  });

  async function post(path, body) {
    const response = await fetch(client.url + '/api/' + path, {method: 'POST', signal: AbortSignal.timeout(5_000),
      headers: {Origin: client.url, 'X-Orgbravo': '2.0', 'Content-Type': 'application/json'}, body: JSON.stringify(body)});
    const value = await response.json();
    assert.equal(response.status, 200, value.error);
    return value;
  }

  async function open(n, {legacy = false, pair = false, restricted = false, direct = false} = {}) {
    await close();
    if (legacy) {
      const db = new DatabaseSync(join(root, 'client', 'personal.sqlite'));
      try { db.exec('DROP TABLE personal_goal_scope'); }
      finally { db.close(); }
    }
    at = Date.UTC(2028, 2, n, 5);
    host.roomId = String(BigInt(original) + 100n * BigInt(n));
    sources = await startDemoSources({now, openedAt: at - 20 * 60_000, standalone: true});
    const ids = demoAccounts.slice(pair ? 0 : 1, 2).map(row => row.accountId);
    const devices = [{id: 'desk', tokenHash: hash('sha256', token), accountIds: ids, controlAccountIds: ids}];
    center = await startCenter({directory: join(root, 'center'), now, port, devices, intervalMs: 3_600_000,
      collectionAccountIds: restricted ? demoAccounts.slice(0, 2).map(row => row.accountId) : ids,
      ocean: sources.ocean, orders: sources.orders, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels});
    port = Number(new URL(center.url).port);
    await center.center.tick();
    center.center.watch('desk', ids, ids);
    at += 60_000;
    await center.center.tick();
    client = await startClient({directory: join(root, 'client'), port: 0, centerUrl: center.url, token, now});
    if (direct) return;
    const response = await fetch(client.url + '/api/state', {signal: AbortSignal.timeout(5_000)});
    const state = await response.json();
    assert.equal(response.status, 200, state.error);
    const room = state.rooms.find(row => row.roomId === host.roomId);
    assert.equal(room.partial, restricted);
    assert.equal(!!room.costBasis, !restricted);
    assert.deepEqual(room.accountIds.toSorted(), ids);
  }
  return {open, now, post, url: () => client.url, files: () => readdir(join(root, 'client')),
    personal: (action, data) => post('personal', {action, roomId: host.roomId, ...data}),
    detail: async () => (await post('learning', {action: 'detail', roomId: host.roomId})).session};
}

test('同主播同户组重启后沿用已保存目标，按新场首次完整观测登记，清空后不再自动填入', async t => {
  const f = await fixture(t);
  await f.open(1);
  assert.deepEqual((await f.personal('save', goal)).goal, goal);
  await f.open(2);
  const session = await f.detail();
  assert.equal(session.targetCostFen, goal.targetCostFen);
  assert.equal(session.targetOrders, goal.targetOrders);
  assert.equal(session.goalSource, 'personal');
  assert.equal(session.updatedAt, f.now());
  assert.equal(session.decisionCount, 0);
  const files = await f.files();
  for (const name of ['analysis.sqlite', 'decisions.sqlite', 'chatgpt']) assert.ok(!files.includes(name));
  const personal = await f.personal('get');
  assert.deepEqual(personal.goal, goal);
  assert.equal(personal.canConfirmGoal, undefined);
  assert.equal(personal.monitor, null);
  assert.deepEqual(personal.records, []);
  const {roomId, roomToken, updatedAt} = session;
  await f.post('learning', {action: 'annotate', roomId, roomToken, updatedAt, manual: false, note: '', promotion: false,
    targetCostFen: null, targetOrders: null, product: ''});
  const cleared = await f.personal('get');
  assert.deepEqual(cleared.goal, goal);
  assert.equal(cleared.canConfirmGoal, undefined);
  assert.equal((await f.detail()).targetCostFen, null);
});

for (const [reason, options] of [['旧目标缺失保存范围', {legacy: true}], ['同主播改为双户', {pair: true}]]) {
  test(reason + '只显示常用目标，本场允许按原值重新确认', async t => {
    const f = await fixture(t);
    await f.open(1);
    await f.personal('save', goal);
    await f.open(2, options);
    const personal = await f.personal('get');
    assert.deepEqual(personal.goal, goal);
    assert.equal(personal.canConfirmGoal, true);
    assert.equal((await f.detail()).targetCostFen, null);
    await f.personal('save', goal);
    assert.equal((await f.detail()).targetCostFen, goal.targetCostFen);
    assert.equal((await f.personal('get')).canConfirmGoal, undefined);
  });
}

test('双户只见单户时不沿用，新保存的目标不复用之前的授权范围', async t => {
  const f = await fixture(t);
  await f.open(1);
  await f.personal('save', goal);
  await f.open(2, {restricted: true});
  const personal = await f.personal('get');
  assert.deepEqual(personal.goal, goal);
  assert.equal(personal.canConfirmGoal, undefined);
  assert.equal((await f.detail()).targetCostFen, null);
  await f.personal('save', goal);
  await f.open(3);
  assert.equal((await f.personal('get')).canConfirmGoal, true);
  assert.equal((await f.detail()).targetCostFen, null);
});

test('新场先进入知识库详情时，首次合法实时读取即可沿用', async t => {
  const f = await fixture(t);
  await f.open(1);
  await f.personal('save', goal);
  await f.open(2, {direct: true});
  assert.equal((await f.detail()).goalSource, 'personal');
});

const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
test('工作台更换户组时可以原值确认，刷新后不要求重复确认，知识库只登记一次', {
  skip: !offline && '请在项目离线沙箱中配置 Playwright 后运行', timeout: 45_000,
}, async t => {
  const f = await fixture(t);
  await f.open(1);
  await f.personal('save', goal);
  await f.open(2, {pair: true});
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  const browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport: {width: 390, height: 844}, locale: 'zh-CN'});
  const writes = [], errors = [];
  page.setDefaultTimeout(8_000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    const {origin, pathname} = new URL(request.url());
    if (origin !== f.url()) errors.push(pathname);
    if (pathname === '/api/personal' && request.method() === 'POST' && request.postDataJSON().action === 'save') {
      writes.push(request.postDataJSON());
    }
  });
  const panel = page.locator('#insight-personal');
  const action = name => panel.getByRole('button', {name, exact: true});
  const {roomId} = demoAccounts[0].host;
  async function enter() {
    await page.goto(f.url());
    await page.locator(`#room-grid .room-item[data-room-id="${roomId}"] > button.room-card`).click();
    await page.getByRole('button', {name: '个人目标与只读分析'}).click();
    await panel.getByLabel('目标实单成本（元/单）').waitFor();
  }
  await enter();
  await action('确认本场目标').waitFor();
  assert.equal((await f.detail()).targetCostFen, null);
  assert.equal(Number(await panel.getByLabel('目标实单成本（元/单）').inputValue()), 11);
  assert.equal(await panel.getByLabel('目标出单量（单）').inputValue(), '12');
  await action('确认本场目标').click();
  await panel.getByText('个人目标已保存。', {exact: true}).waitFor();
  const session = await f.detail();
  assert.equal(session.targetCostFen, goal.targetCostFen);
  assert.equal(session.targetOrders, goal.targetOrders);
  await enter();
  await panel.getByText(/已保存个人目标。新场次/u).waitFor();
  assert.ok(await action('保存目标').isDisabled());
  assert.equal((await f.detail()).updatedAt, session.updatedAt);
  assert.deepEqual(writes, [{action: 'save', roomId, ...goal}]);
  assert.deepEqual(errors, []);
});
