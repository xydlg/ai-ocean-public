import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {lstat, mkdtemp, readFile, readdir, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {createInterface} from 'node:readline';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {startClient} from '../src/orgbravo/client.mjs';
import {oceanPaths} from '../src/orgbravo/ocean-data.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {releaseVersion} from '../src/orgbravo/version.mjs';

const [first, second, third] = demoAccounts;
const spareAweme = 'demo_qiuyue';
const sampleDay = '2026-12-10';
const nextDay = '2026-12-11';
const midnight = Date.parse(nextDay + 'T00:00:00+08:00');
const opened = midnight - 120_000;
const detailHeader = 'x-orgbravo-detail';
const require = createRequire(import.meta.url);
let playwright;
try { playwright = require(process.env.PLAYWRIGHT_PATH || 'playwright'); }
catch (error) {
  if (process.env.PLAYWRIGHT_PATH || error.code !== 'MODULE_NOT_FOUND') throw error;
}

function browserPost(origin, path, body, overrides = {}) {
  return fetch(origin + path, {
    method: 'POST', headers: {Origin: origin, 'Content-Type': 'application/json', 'X-Orgbravo': '2.0', ...overrides},
    body: JSON.stringify(body),
  });
}

function requestState(origin, detailScope, headers = {}) {
  return fetch(origin + '/api/state', {headers: {
    ...headers, ...(detailScope !== undefined && {[detailHeader]: detailScope}),
  }});
}

async function state(origin, detailScope) {
  const response = await requestState(origin, detailScope);
  assert.equal(response.status, 200);
  return response.json();
}

function roomOf(view) {
  const matches = view.rooms.filter(room => room.roomId === first.host.roomId);
  assert.equal(matches.length, 1);
  return matches[0];
}

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-e2e-'));
  let clock = opened;
  const now = () => clock;
  const spendByDay = new Map([[sampleDay, 10_000], [nextDay, 3_000]]);
  const calls = [];
  let sources;
  let center;
  let centerPort = 0;
  const clients = [];
  const tokens = [randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url')];
  const scopes = [[first.accountId, second.accountId], [first.accountId, third.accountId]];
  const devices = scopes.map((accountIds, index) => ({
    id: 'e2e-device-' + index, tokenHash: createHash('sha256').update(tokens[index]).digest('hex'), accountIds,
  }));
  async function stop() {
    await Promise.all(clients.splice(0).map(client => client.close()));
    await center?.close();
    center = null;
  }
  t.after(async () => {
    try { await stop(); }
    finally {
      try { await sources?.close(); }
      finally { await rm(directory, {recursive: true, force: true}); }
    }
  });
  sources = await startDemoSources({
    now, openedAt: opened, spendFen: (account, day) => account === first ? spendByDay.get(day) : undefined,
    observe: (path, params) => calls.push({path, params}),
  });
  async function start() {
    center = await startCenter({directory: join(directory, 'center'), port: centerPort, host: '127.0.0.1', devices,
      collectionAccountIds: demoAccounts.map(row => row.accountId),
      ocean: sources.ocean, orders: sources.orders, spiTasks: [], now, intervalMs: 3_600_000});
    centerPort = Number(new URL(center.url).port);
    await center.center.tick();
    for (const [index, token] of tokens.entries()) {
      clients.push(await startClient({
        directory: join(directory, 'client-' + index), port: 0, centerUrl: center.url, token, now, demo: true,
      }));
    }
  }
  await start();
  return {
    clients, calls, spendByDay, setTime: value => { clock = value; },
    get center() { return center; }, async restart() { await stop(); await start(); },
    readCenter: (device, scope) => requestState(center.url, scope, {Authorization: 'Bearer ' + tokens[device]}),
  };
}

test('个人关注按设备和抖音号保存，校验授权与版本，重启可回读且不触发广告采集', {timeout: 30_000}, async t => {
  const fixture = await setup(t);
  const [{url: a}, {url: b}] = fixture.clients;
  const firstId = first.host.awemeId;
  const otherId = third.host.awemeId;
  const initial = await state(a, 'summary');
  assert.deepEqual(initial.monitoredAwemes.map(row => row.awemeId).sort(), [firstId, spareAweme]);
  assert.deepEqual((await state(b)).monitoredAwemes.map(row => row.awemeId).sort(), [firstId, spareAweme, otherId]);
  assert.deepEqual(initial.watchAwemeIds, []);
  assert.equal(initial.watchRevision, 0);
  const calls = fixture.calls.length;
  const body = {awemeIds: [firstId], version: initial.watchRevision};
  for (const [input, status] of [
    [{awemeIds: [firstId]}, 400],
    [{...body, awemeIds: [firstId, firstId]}, 400],
    [{...body, accountIds: [first.accountId]}, 400],
    [{...body, awemeIds: [firstId, otherId]}, 403],
  ]) {
    const response = await browserPost(a, '/api/watch', input);
    assert.equal(response.status, status);
    assert.ok((await response.json()).error);
  }
  assert.deepEqual((await state(a)).watchAwemeIds, []);
  for (const [url, input] of [[a, body], [a, body], [b, {...body, awemeIds: [spareAweme]}]]) {
    const response = await browserPost(url, '/api/watch', input);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {ok: true});
  }
  const stale = await browserPost(a, '/api/watch', {...body, awemeIds: []});
  assert.equal(stale.status, 409);
  assert.ok((await stale.json()).error);
  for (const scope of [undefined, 'summary', first.accountId]) {
    const current = await state(a, scope);
    assert.deepEqual(current.watchAwemeIds, [firstId]);
    assert.equal(current.watchRevision, 1);
    assert.deepEqual(current.watch, []);
  }
  await fixture.center.center.tick();
  assert.equal(fixture.calls.length, calls);
  await fixture.restart();
  const afterA = await state(fixture.clients[0].url);
  const afterB = await state(fixture.clients[1].url);
  assert.deepEqual(afterA.watchAwemeIds, [firstId]);
  assert.deepEqual(afterB.watchAwemeIds, [spareAweme]);
  assert.equal(afterA.watchRevision, 1);
  assert.equal(afterB.watchRevision, 1);
});

test('双设备同户只采集一次，权限、跨北京午夜的场次消耗和旧版按户关注在重启后可回读', {timeout: 30_000}, async t => {
  const fixture = await setup(t);
  const {clients, calls, spendByDay} = fixture;
  const [{url: a}, {url: b}] = clients;
  const {accountId} = first;
  const accountIds = [accountId];
  const authAttempt = await fetch(fixture.center.url + '/api/state');
  assert.equal(authAttempt.status, 401);
  await authAttempt.body.cancel();

  const initialA = await state(a);
  const initialB = await state(b);
  assert.deepEqual(initialA.accounts.map(account => account.accountId), [accountId, second.accountId]);
  assert.deepEqual(initialB.accounts.map(account => account.accountId), [accountId, third.accountId]);
  assert.equal(initialB.accounts.find(account => account.accountId === third.accountId).costFen, null);
  assert.deepEqual(initialA.watch, []);
  assert.deepEqual(initialB.watch, []);
  assert.deepEqual(roomOf(initialA).accountIds, [accountId, second.accountId]);
  assert.deepEqual(roomOf(initialB).accountIds, [accountId]);
  for (const path of ['/api/watch', '/api/refresh']) {
    const response = await browserPost(b, path, {accountIds: [accountId, second.accountId]});
    assert.equal(response.status, 403);
    assert.match((await response.json()).error, /授权/u);
  }
  const wrongOrigin = await browserPost(a, '/api/watch', {accountIds}, {Origin: 'http://127.0.0.1:1'});
  assert.equal(wrongOrigin.status, 403);
  await wrongOrigin.body.cancel();
  const wrongHeader = await browserPost(a, '/api/watch', {accountIds}, {'X-Orgbravo': '1.01'});
  assert.equal(wrongHeader.status, 403);
  await wrongHeader.body.cancel();

  const beforeWatch = calls.length;
  const watches = await Promise.all([a, b].map(origin => browserPost(origin, '/api/watch', {accountIds})));
  for (const result of watches) {
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), {ok: true});
  }
  await fixture.center.center.tick();
  assert.equal(calls.slice(beforeWatch).filter(({path, params}) =>
    path === oceanPaths.standard && params.advertiser_id === accountId).length, 1);
  const collected = await state(b);
  assert.deepEqual(collected.watch, accountIds);
  assert.deepEqual(collected.watchAwemeIds, []);
  const initialDetail = collected.accounts.find(account => account.accountId === accountId).detail;
  assert.equal(initialDetail.partial, false);
  assert.ok(initialDetail.tasks.some(task => task.spendFen > 0));
  assert.deepEqual(initialDetail.tasks[0].audience, {type: 'AGE', ages: ['AGE_25_34']});
  assert.equal(roomOf(collected).sessionSpendFen, 0);

  async function readAt(at) {
    fixture.setTime(at);
    const posts = await Promise.all([a, b].map(origin => browserPost(origin, '/api/refresh', {accountIds})));
    for (const response of posts) {
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {ok: true});
    }
    await fixture.center.center.tick();
    return state(b);
  }
  spendByDay.set(sampleDay, 14_500);
  const beforeMidnight = await readAt(midnight - 1);
  assert.equal(roomOf(beforeMidnight).sessionSpendFen, 3600);
  const current = await readAt(midnight + 30_000);
  const live = roomOf(current);
  assert.equal(current.accounts.find(account => account.accountId === accountId).costFen, 3000);
  assert.equal(live.sessionSpendFen, 6000);
  assert.equal(live.orderCount, null);
  assert.equal(roomOf(await state(a)).orderCount, 3);
  assert.equal(live.startedAt, opened);

  const unwatch = await browserPost(a, '/api/watch', {accountIds: []});
  assert.equal(unwatch.status, 200);
  assert.deepEqual(await unwatch.json(), {ok: true});
  await fixture.restart();
  const afterA = await state(clients[0].url);
  const afterB = await state(clients[1].url);
  assert.deepEqual(afterA.watch, []);
  assert.deepEqual(afterB.watch, accountIds);
  assert.equal(roomOf(afterB).sessionSpendFen, 6000);
  assert.equal(roomOf(afterB).orderCount, null);
  assert.equal(roomOf(afterA).orderCount, 3);
});

test('快照摘要和单户明细保留授权范围，只读取已采集数据', {timeout: 30_000}, async t => {
  const fixture = await setup(t);
  const a = fixture.clients[0].url;
  const accountIds = [first.accountId, second.accountId];
  const watched = await browserPost(a, '/api/watch', {accountIds});
  assert.equal(watched.status, 200);
  assert.deepEqual(await watched.json(), {ok: true});
  await fixture.center.center.tick();

  const callCount = fixture.calls.length;
  const full = await state(a);
  const summary = await state(a, 'summary');
  const [omittedFirst, selectedSecond] = (await state(a, second.accountId)).accounts;
  const [firstFull, secondFull] = full.accounts;
  assert.deepEqual(summary.accounts.map(account => account.accountId), accountIds);
  assert.deepEqual(summary.watch, full.watch);
  assert.deepEqual(summary.rooms, full.rooms);
  assert.ok(full.accounts.every(account => account.detail?.partial === false));
  for (const [index, account] of summary.accounts.entries()) {
    assert.equal(account.detail, null);
    assert.equal(account.detailOmitted, true);
    assert.equal(account.detailPartial, false);
    assert.equal(account.detailAt, full.accounts[index].detailAt);
    assert.equal(account.stale, full.accounts[index].stale);
  }
  assert.equal(omittedFirst.accountId, first.accountId);
  assert.equal(omittedFirst.detail, null);
  assert.equal(omittedFirst.detailOmitted, true);
  assert.equal(omittedFirst.detailAt, firstFull.detailAt);
  assert.equal(selectedSecond.accountId, second.accountId);
  assert.deepEqual(selectedSecond.detail, secondFull.detail);
  assert.notEqual(selectedSecond.detailOmitted, true);
  const direct = await fixture.readCenter(0, second.accountId);
  assert.equal(direct.status, 200);
  assert.deepEqual((await direct.json()).accounts, [omittedFirst, selectedSecond]);

  for (const [scope, status] of [['', 400], ['SUMMARY', 400], ['123,456', 400], [third.accountId, 403]]) {
    for (const response of [await requestState(a, scope), await fixture.readCenter(0, scope)]) {
      assert.equal(response.status, status);
      const body = await response.json();
      assert.deepEqual(Object.keys(body), ['error']);
      assert.equal(typeof body.error, 'string');
      assert.ok(!body.error.includes(third.accountId));
    }
  }
  await fixture.center.center.tick();
  assert.equal(fixture.calls.length, callCount);
});

test('Chromium 完成选场、保存关注、刷新、查看溢价、调控预演和重启回读', {
  skip: !playwright && '设置 PLAYWRIGHT_PATH 运行 Chromium 验收',
  timeout: 75_000,
}, async t => {
  const fixture = await setup(t);
  const browser = await playwright.chromium.launch({channel: 'chrome', args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  t.after(() => browser.close());
  const context = await browser.newContext({serviceWorkers: 'block'});
  const outside = [];
  await context.route('**/*', route => {
    const {origin} = new URL(route.request().url());
    if (fixture.clients.some(client => client.url === origin)) return route.continue();
    outside.push(origin);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const webHeaders = [];
  const stateScopes = [];
  page.on('request', request => {
    const {pathname} = new URL(request.url());
    const headers = request.headers();
    if (pathname.startsWith('/api/')) webHeaders.push(headers);
    if (pathname === '/api/state') stateScopes.push(headers[detailHeader]);
  });

  const roomButton = page.locator('#room-grid').getByRole('button', {name: /演示主播·春禾/u});
  await page.goto(fixture.clients[0].url);
  await page.getByText('离线演示 · 合成数据', {exact: true}).waitFor();
  assert.equal(stateScopes[0], 'summary');
  assert.ok(await page.locator('#live-overview').isVisible());
  assert.ok(await page.locator('#live-desk').isHidden());
  await roomButton.click();
  assert.equal(await page.locator('#desk-switch').inputValue(), first.host.roomId);
  assert.equal(await page.locator('#desk-room .room-item').getAttribute('data-room-id'), first.host.roomId);
  assert.equal(await page.locator('#detail-data tbody tr').count(), 0);
  assert.ok(await page.locator('#detail-empty').isVisible());
  assert.ok(await page.locator('#detail-spend-toggle').isHidden());
  assert.equal(await page.getByRole('button', {name: '连接 GPT'}).isDisabled(), true);
  for (const id of ['#analyze', '#desk-jump-analysis', '[data-room-mode="analysis"]', '[data-room-mode="managed"]']) {
    assert.ok(await page.locator(id).isDisabled(), id);
  }
  assert.equal(await page.locator('#room-goal-dialog[open], #gpt-model, #analysis-accounts, #goal, [data-room-create]').count(), 0);
  await page.locator('#all-accounts').click();
  const accounts = page.locator('#detail-data tbody tr');
  assert.deepEqual(await accounts.locator('td:first-child .entity-id').allTextContents(), [first.accountId]);
  assert.equal(await accounts.locator('td:first-child[rowspan="2"] .entity-id').innerText(), first.accountId);
  assert.deepEqual(await accounts.locator('td.table-edition .tag').allTextContents(), ['标准版', '智擎版']);
  assert.equal(await accounts.locator('td.table-num[rowspan="2"]').innerText(), '未知');
  assert.deepEqual(await accounts.locator('td:last-child').allTextContents(), ['¥29.60', '¥70.40']);
  assert.ok(await page.locator('#detail-spend-toggle').isHidden());

  await page.locator('#back-overview').click();
  await page.getByRole('button', {name: '管理关注'}).click();
  const watchDialog = page.getByRole('dialog', {name: '管理个人关注'});
  const primary = watchDialog.getByRole('checkbox', {name: /演示主播·春禾.*demo_chunhe/u});
  const spare = watchDialog.getByRole('checkbox', {name: /演示主播·秋月.*demo_qiuyue/u});
  assert.equal(await watchDialog.getByRole('checkbox').count(), 2);
  await primary.check();
  assert.equal(await spare.isChecked(), false);
  await watchDialog.getByText('已选 1 个抖音号', {exact: true}).waitFor();
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/watch');
  await watchDialog.getByRole('button', {name: '保存关注'}).click();
  const savedResponse = await saved;
  assert.deepEqual(savedResponse.request().postDataJSON(), {awemeIds: [first.host.awemeId], version: 0});
  assert.deepEqual(await savedResponse.json(), {ok: true});
  await watchDialog.waitFor({state: 'hidden'});
  const current = await state(fixture.clients[0].url);
  assert.deepEqual(current.watchAwemeIds, [first.host.awemeId]);
  assert.deepEqual(current.watch, []);

  await page.getByRole('button', {name: '个人关注 1'}).click();
  assert.equal(await page.locator('#room-grid .room-item').count(), 1);
  assert.equal(await page.locator('#room-grid').getByText(/秋月/u).count(), 0);
  await roomButton.click();
  assert.equal(await page.locator('#desk-switch').inputValue(), first.host.roomId);
  const refreshing = page.waitForResponse(response => new URL(response.url()).pathname === '/api/refresh');
  await page.getByRole('button', {name: /请求刷新/u}).click();
  assert.deepEqual(await (await refreshing).json(), {ok: true});
  await fixture.center.center.tick();
  assert.equal(await page.getByRole('tab', {name: '定向溢价'}).count(), 0);
  await page.getByRole('tab', {name: '智擎项目'}).click();
  const taskRow = page.getByRole('row').filter({hasText: '演示溢价任务·年龄'});
  await taskRow.getByText('25%', {exact: true}).waitFor();
  assert.equal(stateScopes.find(scope => scope !== 'summary'), first.accountId);
  assert.match(await taskRow.innerText(), /47\.50/u);
  assert.match(await taskRow.getByRole('cell', {name: /年龄段/u}).innerText(), /25[-–至_]34/u);
  const firstTaskId = await taskRow.locator('.entity-id').first().textContent();
  const selected = page.getByLabel('当前广告户');
  assert.deepEqual(await selected.locator('option').evaluateAll(rows => rows.map(row => row.value)),
    [first.accountId, second.accountId]);
  const nextAccount = page.waitForResponse(response => new URL(response.url()).pathname === '/api/state' &&
    response.request().headers()[detailHeader] === second.accountId);
  await selected.selectOption(second.accountId);
  const secondState = await nextAccount;
  assert.equal(secondState.status(), 200);
  const secondTask = (await secondState.json()).accounts.find(account => account.accountId === second.accountId)
    .detail.tasks[0];
  assert.equal(secondTask.spendFen, 0);
  await page.locator('#table-context').getByText('日报无记录', {exact: true}).waitFor();
  const toggle = page.locator('#detail-spend-toggle');
  await toggle.filter({hasText: '零消耗'}).waitFor();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.ok(await taskRow.isHidden());
  await toggle.click();
  await taskRow.getByText(secondTask.id, {exact: true}).waitFor();
  await selected.selectOption(first.accountId);
  await taskRow.getByText(firstTaskId, {exact: true}).waitFor();

  async function preview(row, edition, route) {
    await row.getByRole('button', {name: /预演启停/u}).click();
    const dialog = page.getByRole('dialog', {name: '预演启停'});
    await dialog.getByRole('radio', {name: '关闭'}).check();
    const pending = page.waitForResponse(response => new URL(response.url()).pathname === '/api/control');
    await dialog.getByRole('button', {name: '查看预演'}).click();
    const result = await pending;
    assert.equal(result.status(), 200);
    const input = result.request().postDataJSON();
    assert.equal(input.action, 'preview');
    assert.equal(input.edition, edition);
    assert.equal(input.roomId, first.host.roomId);
    assert.equal(input.accountId, first.accountId);
    assert.equal(input.enabled, false);
    const receipt = await result.json();
    assert.equal(receipt.ok, true);
    assert.equal(receipt.route, route);
    assert.equal(receipt.executable, false);
    assert.match(receipt.message, /证据已核实/u);
    await dialog.locator('#preview-result').waitFor();
    assert.match(await dialog.locator('#preview-result').innerText(), /未执行|仅供预演|未开放/u);
    await dialog.getByRole('button', {name: '关闭', exact: true}).click();
  }

  await preview(taskRow, 'task', 'api');
  await preview(page.getByRole('row').filter({hasText: '演示智擎项目·直播推广'}), 'standard', 'api');
  await page.getByRole('tab', {name: '标准版单元'}).click();
  await preview(page.getByRole('row').filter({hasText: '演示标准版单元·直播推广'}), 'marketing', 'api');
  const view = await state(fixture.clients[0].url);
  const {detail} = view.accounts.find(({accountId}) => accountId === first.accountId);
  assert.equal(detail.tasks[0].enabled, true);
  assert.equal(detail.standard.find(row => row.awemeId === first.host.awemeId).enabled, true);
  assert.equal(detail.marketing[0].enabled, true);

  await fixture.restart();
  await page.goto(fixture.clients[0].url);
  await page.getByRole('button', {name: '管理关注'}).click();
  assert.equal(await primary.isChecked(), true);
  assert.equal(await spare.isChecked(), false);
  assert.equal(await watchDialog.getByRole('checkbox').count(), 2);
  assert.deepEqual(outside, []);
  assert.deepEqual(errors, []);
  assert.ok(stateScopes.every(scope => ['summary', first.accountId, second.accountId].includes(scope)));
  assert.ok(webHeaders.length > 0 && webHeaders.every(headers => !Object.hasOwn(headers, 'authorization')));
});

const command = fileURLToPath(new URL('../体验企业乙2.0.command', import.meta.url));

test('演示启动器说明当前版本的 Node.js 要求', async () => {
  const demoEntry = await readFile(command, 'utf8');
  assert.ok(demoEntry.includes(`体验企业乙 ${releaseVersion} 需要支持内置 SQLite 的 Node.js`));
});

test('双击入口使用临时目录和动态回环端口，按回车后清理', {timeout: 25_000}, async t => {
  const source = dirname(command);
  const production = join(source, '打开投放看板.command');
  for (const entry of [command, production]) {
    const info = await lstat(entry);
    assert.equal(info.isFile(), true);
    assert.ok((info.mode & 0o100) !== 0);
  }
  assert.match(await readFile(command, 'utf8'), /exec node scripts\/orgbravo-demo\.mjs "\$@"/u);
  assert.match(await readFile(production, 'utf8'), /企业乙投放看板需要带内置 SQLite 的 Node\.js，建议安装 Node\.js 24。/u);
  const directory = await mkdtemp(join(tmpdir(), 'td-launch-'));
  const isolated = process.env.OCEANENGINE_TEST_PROJECT_DIR === source;
  const args = isolated ? [join(source, 'scripts/orgbravo-demo.mjs'), '--no-open'] : ['--no-open'];
  const child = spawn(isolated ? process.execPath : command, args, {
    cwd: directory, env: {PATH: dirname(process.execPath), LANG: 'en_US.UTF-8', TMPDIR: directory},
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const exited = once(child, 'exit');
  const lines = createInterface({input: child.stdout});
  t.after(async () => {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await exited;
    }
    await rm(directory, {recursive: true, force: true});
  });
  const url = await new Promise((done, fail) => {
    lines.on('line', line => {
      const match = new RegExp(String.raw`^企业乙 ${RegExp.escape(releaseVersion)} 离线演示 · 合成数据 (http://127\.0\.0\.1:\d+)$`, 'u').exec(line);
      if (match) done(match[1]);
    });
    lines.once('close', () => fail(new Error('启动器未输出演示本机地址')));
    child.once('error', fail);
  });
  const demo = await state(url);
  assert.equal(demo.demo, true);
  assert.ok(demo.accounts.length > 0);
  assert.ok(demo.accounts.every(account => account.name.startsWith('企业乙演示账户')));
  assert.deepEqual(await (await fetch(url + '/api/gpt')).json(), {connected: false, models: [], demo: true});
  for (const path of ['/api/gpt/login', '/api/gpt/logout', '/api/analyze']) {
    const response = await browserPost(url, path, {});
    assert.equal(response.status, 403);
    assert.match((await response.json()).error, /离线演示已停用/u);
  }
  assert.equal((await readdir(directory)).filter(name => name.startsWith('orgbravo-demo-')).length, 1);
  child.stdin.end('\n');
  assert.deepEqual(await exited, [0, null]);
  assert.deepEqual(await readdir(directory), []);
  await assert.rejects(fetch(url + '/api/state', {signal: AbortSignal.timeout(2000)}));
});
