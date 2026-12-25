import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {subscribe, unsubscribe} from 'node:diagnostics_channel';
import {once} from 'node:events';
import {chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {createServer, get} from 'node:http';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {releaseVersion} from '../src/orgbravo/version.mjs';

const cli = fileURLToPath(new URL('../scripts/orgbravo-query.mjs', import.meta.url));
const [first, second, third] = demoAccounts;
const {accountId, host: {roomId, awemeId}} = first;
const openedAt = Date.parse('2026-12-12T10:20:00+08:00');
const writeConfig = (path, data) => writeFile(path, JSON.stringify(data), {mode: 0o600});

async function sandbox(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'td-query-')));
  const cleanup = [];
  t.after(async () => {
    try {
      for (const close of cleanup.reverse()) await close();
    } finally {
      await rm(home, {force: true, recursive: true});
    }
  });
  const token = randomBytes(32).toString('base64url');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const profileId = 'synthetic-profile-' + randomBytes(8).toString('hex');
  const forbidden = [home, token, tokenHash, profileId, '127.0.0.1', 'Bearer ', 'centerUrl', 'profileId', 'token',
    'X-Orgbravo-Time', 'X-Orgbravo-Clock-Lead-Ms', 'leadMs'];
  async function run(expected, ...args) {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: home, env: {HOME: home, TMPDIR: home, LANG: 'en_US.UTF-8', TZ: 'UTC'},
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000,
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const [code, signal] = await once(child, 'close');
    assert.equal(signal, null);
    assert.ok(!forbidden.some(value => (stdout + stderr).includes(value)), '命令行输出包含私有信息');
    assert.equal(code, expected, '查询退出状态不符');
    if (expected) {
      assert.equal(stdout, '');
      assert.match(stderr, /^[^\n]{1,120}\n$/u);
      return stderr;
    }
    assert.equal(stderr, '');
    assert.ok(stdout.trim());
    return stdout;
  }
  return {home, token, tokenHash, profileId, forbidden, cleanup,
    success: (...args) => run(0, ...args), reject: (...args) => run(1, ...args),
    json: async (...args) => JSON.parse(await run(0, '--json', ...args))};
}

async function withoutTimeHeader(url, cleanup) {
  const relay = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/api/state') return res.writeHead(404).end();
    const upstream = get(url + req.url, {agent: false, headers: req.headers, signal: AbortSignal.timeout(5000)}, reply => {
      const headers = {...reply.headers};
      delete headers['x-orgbravo-time'];
      res.writeHead(reply.statusCode, headers);
      reply.on('error', () => res.destroy()).pipe(res);
    });
    upstream.on('error', () => res.destroy());
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  cleanup.push(() => new Promise((done, fail) => relay.close(error => error ? fail(error) : done())));
  return 'http://127.0.0.1:' + relay.address().port;
}

async function startFixture(t, start, {standalone, timeHeader}) {
  const local = await sandbox(t);
  const {home, token, tokenHash, profileId, cleanup} = local;
  const config = join(home, '.local', 'share', 'ai-ocean-public', '2.0', 'client.json');
  await mkdir(dirname(config), {recursive: true, mode: 0o700});
  const calls = [], requests = [];
  let at = start, nextDelay = 0;
  const now = () => at;
  const spend = new Map([[first, 10_000], [second, 20_000]]);
  const sources = await startDemoSources({openedAt: start, standalone, now, spendFen: account => spend.get(account),
    observe(path) {
      calls.push(path);
      if (path !== 'demo-orders') return;
      at += nextDelay;
      nextDelay = 0;
    }});
  cleanup.push(sources.close);
  const device = {id: 'query-only', tokenHash, accountIds: [accountId, second.accountId]};
  const app = await startCenter({directory: join(home, 'center'), devices: [device], now, intervalMs: 3_600_000,
    collectionAccountIds: demoAccounts.map(account => account.accountId), ocean: sources.ocean, orders: sources.orders});
  cleanup.push(app.close);
  await app.center.tick();
  spend.set(first, 12_500);
  spend.set(second, 21_000);
  at += 60_000;
  await app.center.tick();
  assert.ok(calls.includes('demo-orders') && calls.length > 1);
  const port = Number(new URL(app.url).port);
  function inspect({request}) {
    if (request.socket.localPort !== port) return;
    requests.push([request.method, request.url, request.headers['x-orgbravo-detail'],
      request.headersDistinct['x-orgbravo-time'], request.headersDistinct['x-orgbravo-clock-lead-ms']]);
  }
  subscribe('http.server.request.start', inspect);
  cleanup.push(() => unsubscribe('http.server.request.start', inspect));
  const centerUrl = timeHeader ? app.url : await withoutTimeHeader(app.url, cleanup);
  await writeConfig(config, {centerUrl, token, profileId, gptSource: 'orgbravo'});
  const changes = app.db.prepare('SELECT total_changes() AS n');
  const original = await readFile(config, 'utf8');
  function verifyReadOnly() {
    const before = changes.get().n, upstream = calls.length;
    return async scopes => {
      assert.deepEqual(requests.splice(0), scopes.map(scope => ['GET', '/api/state', scope, undefined, undefined]));
      assert.equal(calls.length, upstream);
      assert.equal(changes.get().n, before);
      assert.ok(await readFile(config, 'utf8') === original);
      assert.deepEqual(await readdir(dirname(config)), ['client.json']);
    };
  }
  return {...local, app, config, device, verifyReadOnly, advance: ms => { at += ms; },
    delayNextOrders: ms => { nextDelay = ms; },
    orderReads: () => calls.filter(path => path === 'demo-orders').length};
}

const fixture = t => startFixture(t, openedAt, {standalone: false, timeHeader: false});

test('帮助无需配置，拒绝缺失或非私有配置、重复参数、异常 ID 和写操作', async t => {
  const {home, token, success, reject} = await sandbox(t);
  const help = await success('--help');
  assert.ok(help.startsWith(`企业乙投放 ${releaseVersion} 只读查询\n`));
  assert.ok(help.includes(`默认使用本机 ${releaseVersion} 客户端配置`));
  for (const flag of ['--config', '--account', '--room', '--json']) assert.ok(help.includes(flag));
  assert.ok((await reject()).startsWith(`未找到企业乙 ${releaseVersion} 客户端配置`));
  assert.ok((await reject('--config', join(home, 'missing.json'), '--json')).startsWith(`未找到企业乙 ${releaseVersion} 客户端配置`));
  for (const args of [['--help', '--json'], ['--config'], ['--config', ''], ['--json', '--json'],
    ['--account', accountId, '--account', accountId], ['--room', '0'], ['--room', '1'.repeat(33)], ['--account', '01'],
    ['--account', '1e3'], ['--room', ' 2'], ['--account', '--json'], ['--json=1'], ['--'], ['多余参数'],
    ['--token', token], ['--control', 'commit'], ['--refresh'], ['--watch']]) {
    assert.match(await reject(...args), /参数无效/u);
  }
  const path = join(home, '私有配置.json');
  await writeConfig(path, {centerUrl: 'http://127.0.0.1:1', token});
  await chmod(path, 0o644);
  assert.match(await reject('--config', path), /权限/u);
  await chmod(path, 0o600);
  await symlink(path, join(home, 'link.json'));
  assert.match(await reject('--config', 'link.json'), /权限/u);
  await writeConfig(path, {centerUrl: 'http://127.0.0.1:1/other', token});
  assert.ok((await reject('--config', path)).startsWith(`企业乙 ${releaseVersion} 客户端配置无效`));
  assert.deepEqual((await readdir(home)).sort(), ['link.json', '私有配置.json']);
});

test('默认和指定配置均仅读取概要，保留整场实单、消耗、趋势和北京时间，重复查询无新增采集或写入', async t => {
  const {json, success, config, forbidden, verifyReadOnly} = await fixture(t);
  forbidden.push(third.accountId, third.host.roomId, third.host.awemeId);
  const verify = verifyReadOnly();
  const summary = await json();
  assert.deepEqual(Object.keys(summary).sort(), ['accounts', 'asOf', 'company', 'rooms', 'truncated', 'version']);
  assert.equal(summary.company, 'orgbravo');
  assert.equal(summary.version, '2.0');
  assert.equal(summary.truncated, false);
  assert.equal(summary.asOf, openedAt + 60_000);
  assert.deepEqual(summary.accounts.map(row => [row.accountId, row.costFen, 'detail' in row]),
    [[accountId, 12_500, false], [second.accountId, 21_000, false]]);
  assert.deepEqual(summary.rooms.map(row => row.status), ['LIVING', 'PAUSE']);
  const live = summary.rooms[0];
  assert.deepEqual(live, {roomId, awemeId, accountCount: 2, accountIds: [accountId, second.accountId], status: 'LIVING',
    startedAt: openedAt, endedAt: null, observedAt: openedAt + 60_000, sessionSpendFen: 3000, orderCount: 1,
    ordersAt: openedAt + 60_000, partial: false, trend: [
      {at: openedAt, sessionSpendFen: 0, orderCount: 0, partial: false},
      {at: openedAt + 60_000, sessionSpendFen: 3000, orderCount: 1, partial: false},
    ]});
  assert.deepEqual(await json('--config', config), summary);
  const room = await json('--room', roomId);
  assert.deepEqual(room, {...summary, rooms: [live]});
  const text = await success('--room', roomId);
  assert.match(text, new RegExp(String.raw`^企业乙投放 ${RegExp.escape(releaseVersion)} {2}北京时间 .*10:21:00`, 'u'));
  assert.match(text, /在播.*整场消耗 30\.00 元.*实单 1 单/u);
  assert.doesNotMatch(text, /核算截止|实单成本|核算后新增消耗/u);
  assert.match(text, /累计趋势.*0\.00 元 \/ 0 单.*30\.00 元 \/ 1 单/u);
  assert.ok(!text.includes(summary.rooms[1].awemeId));
  await verify(['summary', 'summary', 'summary', 'summary']);
});

test('官方整场消耗更新后仍按订单共同截止计算成本，零单无均价，缩减授权立即隐藏核算结果', async t => {
  const latest = Math.floor(Date.now() / 60_000) * 60_000 - 1000;
  const start = latest - 243_000, through = latest - 20_000;
  const {app, device, json, success, forbidden, verifyReadOnly, advance, orderReads} =
    await startFixture(t, start, {standalone: true, timeHeader: false});
  const args = ['--room', roomId];
  const empty = verifyReadOnly();
  const [initial] = (await json(...args)).rooms;
  assert.deepEqual(initial.costBasis, {firstAt: start + 60_000, through: start + 60_000,
    spendFen: 1696, orderCount: 0, unmatchedSpendFen: 0});
  assert.equal(initial.costPerOrderFen, null);
  assert.ok((await success(...args)).includes('核算消耗 16.96 元  核算实单 0 单  实单成本 暂无  核算后新增消耗 0.00 元'));
  await empty(['summary', 'summary']);

  advance(through - start - 60_000);
  await app.center.tick();
  const reads = orderReads();
  advance(latest - through);
  await app.center.tick();
  assert.equal(orderReads(), reads);
  const verify = verifyReadOnly();
  const [live] = (await json(...args)).rooms;
  assert.equal(live.observedAt, latest);
  assert.equal(live.ordersAt, through);
  assert.equal(live.sessionSpendFen, 6785);
  assert.equal(live.orderCount, 2);
  assert.deepEqual(live.costBasis, {firstAt: through, through, spendFen: 5089, orderCount: 2, unmatchedSpendFen: 1696});
  assert.equal(live.costPerOrderFen, 2545);
  forbidden.push(second.accountId, third.accountId, second.name, first.host.name, first.host.anchorId);
  const selected = ['--account', accountId, ...args];
  const query = await json(...selected);
  assert.deepEqual(query.rooms, [{...live, accountIds: [accountId]}]);
  assert.deepEqual(await json(...selected), query);
  const text = await success(...selected);
  assert.ok(text.includes('整场消耗 67.85 元  实单 2 单'));
  const chinaTime = new Date(through + 8 * 3_600_000).toISOString().slice(11, 19);
  assert.ok(text.includes(chinaTime + '  核算消耗 50.89 元  核算实单 2 单  实单成本 25.45 元/单  核算后新增消耗 16.96 元'));
  await verify(['summary', accountId, accountId, accountId]);

  app.replaceDevices([{...device, accountIds: [accountId]}]);
  const reduced = verifyReadOnly();
  const [partial] = (await json(...args)).rooms;
  assert.equal(partial.partial, true);
  assert.equal(partial.orderCount, null);
  assert.equal(partial.ordersAt, null);
  assert.equal(Object.hasOwn(partial, 'costBasis'), false);
  assert.equal(Object.hasOwn(partial, 'costPerOrderFen'), false);
  assert.doesNotMatch(await success(...args), /核算截止|实单成本|核算后新增消耗|50\.89 元/u);
  await reduced(['summary', 'summary']);
});

test('截止时刻的实单仅进入最新读数，核算成本同时排除该单和后续消耗', async t => {
  const latest = Math.floor(Date.now() / 60_000) * 60_000 - 1000;
  const start = latest - 243_000;
  const {app, json, success, advance, delayNextOrders, verifyReadOnly, orderReads} =
    await startFixture(t, start, {standalone: true, timeHeader: false});
  const through = start + 203_000;
  advance(through - start - 60_000);
  delayNextOrders(12_000);
  const before = orderReads();
  await app.center.tick();
  advance(28_000);
  await app.center.tick();
  assert.equal(orderReads(), before + 1);
  const verify = verifyReadOnly();
  const [live] = (await json()).rooms;
  assert.equal(live.ordersAt, through + 12_000);
  assert.equal(live.observedAt, latest);
  assert.equal(live.orderCount, 2);
  assert.equal(live.sessionSpendFen, 6785);
  assert.deepEqual(live.costBasis, {firstAt: through, through, spendFen: 5089, orderCount: 1, unmatchedSpendFen: 1696});
  assert.equal(live.costPerOrderFen, 5089);
  const text = await success('--room', roomId);
  assert.ok(text.includes('整场消耗 67.85 元  实单 2 单'));
  assert.ok(text.includes('核算消耗 50.89 元  核算实单 1 单  实单成本 50.89 元/单  核算后新增消耗 16.96 元'));
  await verify(['summary', 'summary']);
});

test('中心比本机快约两秒时校准只读核算，无时间头的同一份响应保留旧行为', async t => {
  const start = Math.floor(Date.now() / 1000) * 1000 - 180_000;
  const {app, home, token, cleanup, device, advance, json, success, reject, verifyReadOnly} =
    await startFixture(t, start, {standalone: true, timeHeader: true});
  const legacy = join(home, '旧中心.json');
  await writeConfig(legacy, {centerUrl: await withoutTimeHeader(app.url, cleanup), token});
  const through = Date.now() + 1986;
  advance(through - start - 60_000);
  await app.center.tick();
  const verify = verifyReadOnly();
  const args = ['--room', roomId];
  const [current, previous, text] = await Promise.all([
    json(...args), json('--config', legacy, ...args), success(...args),
  ]);
  assert.equal(current.asOf, through);
  assert.equal(current.rooms[0].observedAt, through);
  assert.equal(current.rooms[0].ordersAt, through);
  const {costBasis, costPerOrderFen, ...original} = current.rooms[0];
  assert.deepEqual(costBasis, {firstAt: through, through, spendFen: 5089, orderCount: 1, unmatchedSpendFen: 0});
  assert.equal(costPerOrderFen, 5089);
  assert.ok(text.includes('核算消耗 50.89 元  核算实单 1 单  实单成本 50.89 元/单'));
  assert.deepEqual(previous, {...current, rooms: [original]});
  const byAccount = ['--account', accountId, ...args];
  assert.deepEqual((await json(...byAccount)).rooms, [{...current.rooms[0], accountIds: [accountId]}]);
  await verify(['summary', 'summary', 'summary', accountId]);

  app.replaceDevices([{...device, expiresAt: through + 1}]);
  advance(1);
  const expired = verifyReadOnly();
  assert.match(await reject(...byAccount), /授权无效/u);
  await expired([accountId]);
});

test('中心响应时间超出校准上限时终止查询，不能按正常的业务时间推断或重发请求', async t => {
  const at = Math.floor(Date.now() / 1000) * 1000;
  const {app, device, advance, reject, verifyReadOnly} =
    await startFixture(t, at - 60_000, {standalone: true, timeHeader: true});
  advance(30_000);
  const snapshot = app.center.snapshot(device.id, device.accountIds, 'summary');
  assert.equal(snapshot.asOf, at);
  assert.equal(snapshot.rooms[0].costBasis.through, at);
  const verify = verifyReadOnly();
  assert.match(await reject('--room', roomId, '--json'), /时差过大/u);
  await verify(['summary']);
});

test('过期的共同截止数据不进入只读输出，保留原场次摘要', async t => {
  const start = Math.floor(Date.now() / 1000) * 1000 - 660_000;
  const {app, device, json, success, verifyReadOnly} = await startFixture(t, start, {standalone: true, timeHeader: false});
  const [live] = app.center.snapshot(device.id, device.accountIds, 'summary').rooms;
  assert.deepEqual(live.costBasis, {firstAt: start + 60_000, through: start + 60_000,
    spendFen: 1696, orderCount: 0, unmatchedSpendFen: 0});
  const verify = verifyReadOnly();
  const [room] = (await json('--room', roomId)).rooms;
  assert.equal(room.sessionSpendFen, 1696);
  assert.equal(room.orderCount, 0);
  assert.equal(Object.hasOwn(room, 'costBasis'), false);
  assert.equal(Object.hasOwn(room, 'costPerOrderFen'), false);
  assert.doesNotMatch(await success('--room', roomId), /核算截止|实单成本|核算后新增消耗/u);
  await verify(['summary', 'summary']);
});

test('单户按房间匹配抖音号，校验项目、单元、任务和素材的完整归属，过滤重复和跨户记录', async t => {
  const {app, json, success, reject, forbidden, verifyReadOnly, token, home} = await fixture(t);
  const store = createCenterStore(app.db);
  const detail = store.detail(accountId);
  const [project, spare] = detail.standard, [unit] = detail.marketing, [task] = detail.tasks;
  const standard = detail.materials.find(row => row.edition === 'standard');
  const marketing = detail.materials.find(row => row.edition === 'marketing');
  const duplicate = '9000000000000099001';
  const foreignUnit = '9000000000000099002';
  detail.standard.push(...[awemeId, spare.awemeId].map(id => ({...project, id: duplicate, projectId: duplicate, awemeId: id})));
  detail.standard.push({...project, id: '9000000000000099015', projectId: '9000000000000099015', awemeId: token});
  detail.marketing.push({...unit, id: foreignUnit, awemeId: spare.awemeId});
  detail.tasks.push({...task, id: '9000000000000099003', projectId: spare.id},
    {...task, id: '9000000000000099004', projectId: duplicate}, {...task, id: '9000000000000099005', company: 'other'},
    {...task, id: '9000000000000099006', accountId: third.accountId}, {...task, id: '9000000000000099007', awemeId: spare.awemeId});
  detail.materials.push({...standard, id: '9000000000000099008', projectId: spare.id, adId: spare.id},
    {...marketing, id: '9000000000000099009', adId: foreignUnit}, {...marketing, id: '9000000000000099010', projectId: project.id},
    {...standard, id: '9000000000000099011', adId: spare.id}, {...standard, id: '9000000000000099012', edition: 'other'},
    {...marketing, id: '9000000000000099013', projectId: null}, {...standard, id: '9000000000000099014', awemeId: spare.awemeId});
  Object.assign(project, {name: token, opaque: {home}, shows: 0, clicks: null});
  Object.assign(task, {reasons: [token], spendFen: null, paid: 0, rate: 25});
  store.setDetail(accountId, openedAt + 60_000, JSON.stringify(detail));
  forbidden.push(second.accountId, third.accountId, third.host.roomId, duplicate);
  const verify = verifyReadOnly();
  const byAccount = ['--account', accountId];
  const all = await json(...byAccount);
  assert.deepEqual(all.accounts.map(row => row.accountId), [accountId]);
  assert.deepEqual(all.accounts[0].detail.standard.map(row => row.id), [project.id, spare.id]);
  assert.deepEqual(all.rooms.map(row => row.accountIds), [[accountId], [accountId]]);
  assert.deepEqual(all.rooms.map(row => row.accountCount), [2, 1]);
  assert.equal(all.rooms[0].sessionSpendFen, 3000);
  assert.equal(all.rooms[0].orderCount, 1);
  forbidden.push(spare.awemeId, spare.id, foreignUnit);
  const args = [...byAccount, '--room', roomId];
  const selected = await json(...args);
  assert.deepEqual(selected.rooms, [all.rooms[0]]);
  const [account] = selected.accounts;
  assert.equal(account.detailAt, openedAt + 60_000);
  assert.equal(account.detail.partial, false);
  assert.deepEqual(account.detail.standard, [{id: project.id, projectId: project.id, awemeId, enabled: true,
    budgetFen: 150_000, bidFen: 3800, spendFen: 6300, shows: 0, clicks: null, paid: 1}]);
  assert.deepEqual(account.detail.marketing, [{id: unit.id, projectId: unit.projectId, awemeId, enabled: true,
    parentEnabled: true, budgetFen: 150_000, bidFen: 3800, spendFen: 3700, shows: 925, clicks: 67, paid: 1}]);
  assert.deepEqual(account.detail.tasks, [{id: task.id, projectId: project.id, enabled: true, budgetFen: 28_000,
    bidFen: 4750, rate: 25, spendFen: null, shows: 441, clicks: 32, paid: 0}]);
  assert.deepEqual(account.detail.materials.map(row => [row.id, row.projectId, row.adId, row.edition]),
    [[standard.id, project.id, project.id, 'standard'], [marketing.id, unit.projectId, unit.id, 'marketing']]);
  assert.deepEqual(await json(...args), selected);
  const text = await success(...args);
  assert.ok(text.includes('关联广告户共 2 户  本次列出 ' + accountId));
  assert.match(text, /智擎项目 .*消耗 63\.00 元 展示 0 点击 未记录 付费 1/u);
  assert.match(text, /标准版单元 .*父项目 开启/u);
  assert.match(text, /定向溢价任务 .*溢价 25% 消耗 未记录.*付费 0/u);
  assert.equal(text.match(/素材 /gu)?.length, 2);
  assert.match(await reject('--account', second.accountId, '--room', all.rooms[1].roomId), /未找到/u);
  await verify([accountId, accountId, accountId, accountId, second.accountId]);
});

test('实时重新核验设备、广告户和场次，撤权后隐藏整场实单和趋势，缺行保持未知', async t => {
  const {app, device, advance, json, success, reject, forbidden, verifyReadOnly} = await fixture(t);
  app.replaceDevices([{...device, accountIds: [accountId, third.accountId]}]);
  forbidden.push(second.accountId);
  const verify = verifyReadOnly();
  const reduced = await json();
  assert.deepEqual(reduced.accounts.map(row => row.accountId), [accountId, third.accountId]);
  assert.equal(reduced.accounts[1].costFen, null);
  assert.equal(reduced.accounts[1].costAt, null);
  const live = reduced.rooms.find(row => row.roomId === roomId);
  assert.deepEqual(live.accountIds, [accountId]);
  assert.equal(live.accountCount, 1);
  assert.equal(live.orderCount, null);
  assert.equal(live.ordersAt, null);
  assert.equal(live.sessionSpendFen, 2000);
  assert.equal(live.partial, true);
  assert.deepEqual(live.trend, []);
  const ended = reduced.rooms.find(row => row.roomId === third.host.roomId);
  assert.equal(ended.status, 'END');
  assert.equal(ended.sessionSpendFen, null);
  const text = await success();
  assert.match(text, /在播.*实单 未记录/u);
  assert.match(text, /已下播.*整场消耗 未记录/u);
  assert.match(text, /当日消耗 未记录/u);
  assert.match(await reject('--account', second.accountId, '--json'), /授权范围/u);
  await verify(['summary', 'summary', second.accountId]);
  app.replaceDevices([{...device, accountIds: [third.accountId], expiresAt: openedAt + 420_000}]);
  forbidden.push(accountId, roomId, awemeId);
  const verifyLost = verifyReadOnly();
  assert.match(await reject('--room', roomId), /未找到/u);
  assert.match(await reject('--account', accountId), /授权范围/u);
  advance(300_000);
  assert.match(await reject('--json'), /授权目录/u);
  advance(60_000);
  assert.match(await reject('--account', third.accountId), /授权无效/u);
  await verifyLost(['summary', accountId, 'summary', third.accountId]);
});

test('明细先按房间筛选再限量，缺失的整份明细不生成广告或零值', async t => {
  const {app, json, success, verifyReadOnly} = await fixture(t);
  const store = createCenterStore(app.db);
  const detail = store.detail(accountId);
  const [project, spare] = detail.standard;
  const makeProject = (row, index, spendFen) => {
    const id = '9000000000001' + String(index).padStart(6, '0');
    return {...row, id, projectId: id, spendFen};
  };
  detail.standard = Array.from({length: 200}, (_, i) => i < 100 ? makeProject(spare, i, 10_000) : makeProject(project, i, i));
  store.setDetail(accountId, openedAt + 60_000, JSON.stringify(detail));
  const args = ['--account', accountId, '--room', roomId];
  const verify = verifyReadOnly();
  const result = await json(...args);
  assert.equal(result.truncated, true);
  const [row] = result.accounts;
  assert.deepEqual(row.detail.standard.map(item => item.spendFen), Array.from({length: 20}, (_, i) => 199 - i));
  assert.ok(row.detail.standard.every(item => item.awemeId === awemeId));
  assert.deepEqual(row.detail.tasks, []);
  assert.deepEqual(row.detail.materials.map(item => item.edition), ['marketing']);
  assert.match(await success(...args), /结果已截取/u);
  await verify([accountId, accountId]);
  store.clearDetail(accountId);
  const verifyMissing = verifyReadOnly();
  const missing = await json(...args);
  assert.equal(missing.accounts[0].detail, null);
  assert.equal(missing.accounts[0].detailAt, null);
  assert.match(await success(...args), /明细未记录/u);
  await verifyMissing([accountId, accountId]);
});

test('按完整房间 ID 查询展示上限之外的场次，单场结果只列出该场关联户', async t => {
  const {app, json, verifyReadOnly} = await fixture(t);
  const store = createCenterStore(app.db);
  const account = store.accounts().find(row => row.accountId === accountId);
  const source = account.data.rooms.rows.find(row => row.roomId === roomId);
  const rooms = Array.from({length: 25}, (_, index) => {
    const endedAt = openedAt - (index + 1) * 120_000;
    return {...source, roomId: String(9900000000000000000n + BigInt(index)), status: 'END',
      startedAt: endedAt - 60_000, endedAt, reportedSpendFen: index, orders: null};
  });
  account.data.rooms.rows.push(...rooms);
  store.save(account, 0);
  const verify = verifyReadOnly();
  const summary = await json();
  const last = rooms.at(-1);
  assert.equal(summary.truncated, true);
  assert.equal(summary.rooms.length, 20);
  assert.ok(!summary.rooms.some(row => row.roomId === last.roomId));
  const filtered = await json('--room', last.roomId);
  assert.equal(filtered.truncated, false);
  assert.deepEqual(filtered.accounts.map(row => row.accountId), [accountId]);
  assert.deepEqual(filtered.rooms.map(row => [row.roomId, row.sessionSpendFen, row.orderCount]), [[last.roomId, 24, null]]);
  await verify(['summary', 'summary']);
});
