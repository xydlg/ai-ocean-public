import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {once} from 'node:events';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgalpha-demo-data.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {clientBuild, centerConnection} from '../src/orgalpha/client-config.mjs';
import {callCenter, centerState} from '../src/orgalpha/client-center.mjs';
import {createAdArchive} from '../src/orgalpha/ad-archive.mjs';
import {resolveOrderAnalysis} from '../src/orgalpha/order-analysis.mjs';
import {startCenter} from '../src/orgalpha/server.mjs';
import {testOutput} from './test-output.mjs';

const exec = promisify(execFile);
const root = join(testOutput, '08');
const mcp = fileURLToPath(new URL('../scripts/orgalpha-mcp.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../scripts/orgalpha-query.mjs', import.meta.url));
const room = demoAccounts[0].host.roomId;
const ids = demoAccounts.map(account => account.accountId);
const [account, second, third] = ids;
const meta = {'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}};
const init = {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'orgalpha-test', version: '1'}};
const env = home => ({HOME: home, USERPROFILE: home, PATH: process.env.PATH});
const run = async (home, file, args, extra) =>
  (await exec(process.execPath, [file, ...args], {env: {...env(home), ...extra}, timeout: 15_000})).stdout.trim();

function scratch(t) {
  mkdirSync(root, {recursive: true, mode: 0o700});
  const home = mkdtempSync(join(root, 'mcp-'));
  const resources = new AsyncDisposableStack();
  resources.defer(() => rmSync(home, {recursive: true, force: true, maxRetries: 3}));
  t.after(() => resources.disposeAsync());
  return {home, resources};
}

function device(home, id, accountIds) {
  const directory = join(home, id);
  mkdirSync(directory, {mode: 0o700});
  const token = randomBytes(32).toString('base64url');
  const config = join(directory, 'client.json');
  const grant = {id, accountIds, tokenHash: createHash('sha256').update(token).digest('hex')};
  function bind(centerUrl) {
    writeFileSync(config, JSON.stringify({centerUrl, token}), {mode: 0o600});
    return centerConnection(centerUrl, token);
  }
  return {config, grant, bind};
}

function rpc({home, resources}, config) {
  const child = spawn(process.execPath, [mcp], {
    env: {...env(home), AI_OCEAN_ORGALPHA_20_CONFIG: config, AI_OCEAN_PUBLIC_20_CONFIG: join(home, 'unused')},
    stdio: ['pipe', 'pipe', 'pipe'], timeout: 30_000,
  });
  const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  const closed = once(child, 'close');
  const errors = [];
  child.stderr.on('data', data => errors.push(data.toString()));
  resources.defer(async () => {
    if (!child.stdin.destroyed) child.stdin.end();
    const [code] = await closed;
    assert.equal(code, 0, errors.join(''));
  });
  let number = 0;
  function write(frame) {
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', ...frame}) + '\n');
  }
  async function request(method, params) {
    const id = ++number;
    write({method, params, id});
    const line = await lines.next();
    assert.equal(line.done, false, errors.join(''));
    const reply = JSON.parse(line.value);
    assert.equal(reply.id, id);
    return reply;
  }
  async function start() {
    const {result} = await request('initialize', init);
    assert.equal(result.serverInfo.name, 'orgalpha');
    assert.equal(result.serverInfo.version, clientBuild);
    assert.equal(result.protocolVersion, init.protocolVersion);
    write({method: 'notifications/initialized'});
  }
  async function call(tool, args = {}, error = false) {
    const {result} = await request('tools/call', {name: 'orgalpha_' + tool, arguments: args});
    assert.equal(!!result.isError, error, result.content[0].text);
    if (error) return result.content[0].text;
    assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
    return result.structuredContent;
  }
  return {start, request, call};
}

test('企业甲配置、两套协议、工具命名和参数校验均独立', async t => {
  const work = scratch(t);
  const {home} = work;
  const {config, bind} = device(home, 'local', ids);
  bind('http://127.0.0.1:49152/');
  const printed = JSON.parse(await run(home, mcp, ['--print-config', '--config', config]));
  assert.deepEqual(printed, {mcpServers: {orgalpha: {command: process.execPath, args: [mcp, '--config', config]}}});
  assert.equal(await run(home, mcp, ['--version']), clientBuild);
  assert.equal(await run(home, cli, ['--version']), clientBuild);
  await assert.rejects(run(home, mcp, [], {AI_OCEAN_PUBLIC_20_CONFIG: config}), {code: 1});
  const client = rpc(work, config);
  const modern = await client.request('server/discover', {_meta: meta});
  assert.equal(modern.result._meta['io.modelcontextprotocol/serverInfo'].name, 'orgalpha');
  const {tools} = (await client.request('tools/list', {_meta: meta})).result;
  assert.equal(tools.length, 17);
  for (const name of ['orgalpha_list_session_reviews','orgalpha_list_experience_patterns']) {
    assert.ok(tools.some(row => row.name === name));
  }
  assert.equal(new Set(tools.map(tool => tool.name)).size, 17);
  const skill = readFileSync(new URL('../skills/orgalpha-experience/SKILL.md', import.meta.url), 'utf8');
  assert.deepEqual(new Set(skill.match(/\borgalpha_[a-z_]+\b/gu)), new Set(tools.map(tool => tool.name)));
  for (const tool of tools) {
    assert.match(tool.name, /^orgalpha_[a-z_]+$/u);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.annotations.readOnlyHint, !/^orgalpha_(submit_|flush_)/u.test(tool.name));
  }
  await client.start();
  assert.deepEqual((await client.request('tools/list', {})).result.tools, tools);
  assert.equal((await client.request('tools/call', {name: 'list_live_rooms'})).error.code, -32602);
  assert.equal((await client.request('tools/call', {name: 'orgalpha_commit'})).error.code, -32602);
  for (const [name, args] of [['get_room_summary', {room: 123}], ['get_ad_details', {account: '01'}],
    ['search_experience', {roomId: '非法'}], ['get_decision_result', {id: '错误编号'}],
    ['list_contributions', {before: -1}], ['get_room_history', {day: '2026-02-31'}],
    ['list_live_rooms', {company: 'other'}]]) {
    assert.match(await client.call(name, args, true), /参数/u);
  }
  const event = await client.call('new_event_id');
  assert.ok(Number.isSafeInteger(event.at));
  assert.match(event.id, /^[\da-f-]{36}$/u);
  assert.deepEqual(await client.call('get_upload_status'), {pending: 0, blocked: 0, lastError: null});
  assert.ok(!existsSync(join(home, 'local', 'orgalpha-client', 'agent-outbox.sqlite')));
  const other = device(home, 'other', ids);
  assert.throws(() => other.bind('http://127.0.0.1:49152/other/v2/'), /企业甲/u);
  for (const file of [mcp, cli]) await assert.rejects(run(home, file, ['--config', other.config]), {code: 1});
});

async function openWorkbench(t, {crm, age}) {
  const work = scratch(t);
  const {home, resources} = work;
  const admin = device(home, 'admin', ids);
  const observer = device(home, 'observer', [account]);
  const openedAt = Math.floor((Date.now() - age) / 1000) * 1000;
  const sources = await startDemoSources({now: Date.now, openedAt, standalone: true});
  resources.defer(sources.close);
  const service = await startCenter({directory: join(home, 'center'), port: 0, host: '127.0.0.1',
    devices: [admin.grant, observer.grant], adminDeviceIds: [admin.grant.id], adScope: 'account',
    collectionAccountIds: ids, ocean: sources.ocean, orders: crm ? sources.orders : null,
    anchorLabels: demoAnchorLabels, orderNames: demoAnchorLabels, intervalMs: 3_600_000});
  resources.defer(service.close);
  const connection = admin.bind(service.url);
  observer.bind(service.url);
  await service.center.tick();
  service.center.watch(admin.grant.id, ids, ids);
  await service.center.tick();
  const client = rpc(work, admin.config);
  const restricted = rpc(work, observer.config);
  await Promise.all([client.start(), restricted.start()]);
  let posts = 0;
  const server = channel('http.server.request.start');
  const observe = ({request}) => {
    if (request.method === 'POST' && request.socket.localPort === Number(new URL(service.url).port)) posts++;
  };
  server.subscribe(observe);
  resources.defer(() => server.unsubscribe(observe));
  async function settings(mode) {
    const request = {action: 'save', mode, targetCostFen: 3500, targetCount: 12};
    const result = await callCenter(connection, '/api/control', {action: 'workspace', domain: 'orderSettings', request},
      AbortSignal.timeout(5000));
    assert.equal(result.data.mode, mode);
    await service.center.tick();
  }
  const read = () => centerState(connection, AbortSignal.timeout(5000), 'summary');
  const query = (...args) => run(home, cli, args, {AI_OCEAN_ORGALPHA_20_CONFIG: admin.config});
  return {home, client, restricted, read, settings, query, db: service.db, posts: () => posts,
    port: Number(new URL(service.url).port), revoke: () => service.replaceDevices([observer.grant])};
}

test('只读 MCP 与命令行使用同一中心的完整场次、单户日报和下播日归档', async t => {
  const {client, restricted, read, settings, query} = await openWorkbench(t, {crm: false, age: 1_800_000});
  await settings('auto');
  const state = await read();
  const live = state.rooms.find(item => item.roomId === room);
  const closed = state.rooms.find(item => item.status === 'END');
  assert.equal(live.orderAnalysis.source, 'ad');
  assert.equal(live.orderAnalysis.scope, 'room');
  assert.equal(live.orderAnalysis.covered, 2);
  assert.equal(live.orderAnalysis.targetCostFen, 3500);
  assert.equal(live.orderAnalysis.targetCount, 12);
  assert.ok(live.orderAnalysis.count > 0);
  const listed = await client.call('list_live_rooms');
  assert.equal(listed.company, 'orgalpha');
  assert.equal(listed.version, '2.0');
  assert.deepEqual(listed.rooms.find(item => item.roomId === room).orderAnalysis, live.orderAnalysis);
  const {rooms} = await client.call('get_room_summary', {room});
  assert.equal(rooms.length, 1);
  assert.deepEqual(rooms[0].accountIds, [account, second]);
  assert.deepEqual(rooms[0].orderAnalysis, live.orderAnalysis);
  assert.equal(rooms[0].orderCount, null);
  assert.ok(!('costBasis' in rooms[0]) && !('costPerOrderFen' in rooms[0]));
  assert.ok(!('learningKey' in rooms[0]) && !('anchorName' in rooms[0]));
  const all = await client.call('get_ad_details', {account});
  const filtered = await client.call('get_ad_details', {account, room});
  const [daily] = filtered.accounts;
  assert.equal(daily.accountId, account);
  assert.equal(daily.detail.day, beijingDay(daily.detailAt));
  assert.ok(all.accounts[0].detail.standard.length > daily.detail.standard.length);
  for (const rows of [daily.detail.standard, daily.detail.marketing]) {
    assert.ok(rows.length > 0);
    assert.ok(rows.every(row => row.awemeId === live.awemeId && Number.isSafeInteger(row.paid)));
  }
  assert.deepEqual(filtered.rooms[0].accountIds, [account]);
  assert.equal(filtered.rooms[0].accountCount, 2);
  assert.deepEqual(filtered.rooms[0].orderAnalysis, live.orderAnalysis);
  const day = beijingDay(closed.endedAt);
  const history = await client.call('get_room_history', {day, room: closed.roomId});
  assert.equal(history.rows.length, 1);
  assert.deepEqual(history.rows[0].orderAnalysis, closed.orderAnalysis);
  assert.equal(history.rows[0].orderAnalysis.source, 'ad');
  assert.equal(history.rows[0].orderCount, null);
  assert.equal(history.rows[0].ordersAt, null);
  const partial = await restricted.call('get_room_summary', {room});
  assert.deepEqual(partial.rooms[0].accountIds, [account]);
  assert.equal(partial.rooms[0].orderAnalysis.source, 'none');
  assert.equal(partial.rooms[0].orderAnalysis.count, null);
  assert.ok(!JSON.stringify(partial).includes(second));
  assert.deepEqual((await restricted.call('get_room_history', {day, room: closed.roomId})).rows, []);
  assert.match(await restricted.call('get_ad_details', {account: third}, true), /权限/u);
  const archive = JSON.parse(await query('--day', day, '--room', closed.roomId, '--json'));
  assert.deepEqual(archive.rows, history.rows);
  assert.match(await query('--day', day), /下播日.*\n[\s\S]*广告归因付费 \d+ 次/u);
  assert.match(await query('--room', room, '--account', account), /当日广告归因付费 \d+ 次/u);
  await assert.rejects(query('--day', day, '--account', account), {code: 1});
  await settings('crm');
  const unavailable = await client.call('get_room_summary', {room});
  assert.equal(unavailable.rooms[0].orderAnalysis.source, 'none');
  assert.equal(unavailable.rooms[0].orderAnalysis.costFen, null);
  assert.match(await query('--room', room), /暂无可用指标/u);
});

test('实单为零仍使用实单，固定为广告时保留独立的零次、零单和空均价', async t => {
  const {client, settings, query} = await openWorkbench(t, {crm: true, age: 5_000});
  const [live] = (await client.call('get_room_summary', {room})).rooms;
  assert.equal(live.orderAnalysis.source, 'crm');
  assert.equal(live.orderAnalysis.count, 0);
  assert.equal(live.orderAnalysis.costFen, null);
  assert.equal(live.orderCount, 0);
  assert.equal(live.costBasis.orderCount, 0);
  assert.equal(live.costPerOrderFen, null);
  assert.match(await query('--room', room), /本场企业实单 0 单.*暂无平均成本/u);
  await settings('ad');
  const [ad] = (await client.call('get_room_summary', {room})).rooms;
  assert.equal(ad.orderAnalysis.source, 'ad');
  assert.equal(ad.orderAnalysis.count, 0);
  assert.equal(ad.orderAnalysis.costFen, null);
  assert.equal(ad.orderCount, 0);
  assert.equal(ad.costBasis.orderCount, 0);
  assert.match(await query('--room', room), /本场广告归因付费 0 次.*暂无平均成本/u);
});

test('归档订正保留观测期起止，隐藏整场目标和实单均价', async t => {
  const {client, restricted, query, db, posts} = await openWorkbench(t, {crm: false, age: 1_800_000});
  const archive = createAdArchive(db);
  const current = Date.now();
  const day = beijingDay(current - 86_400_000);
  const startedAt = Date.parse(day + 'T09:00:00+08:00');
  const endedAt = startedAt + 3600_000;
  const from = startedAt + 300_000, through = endedAt - 300_000;
  const row = {roomId: '803', anchorId: '807', awemeId: 'demo_08', accountIds: [third],
    startedAt, endedAt, observedAt: current, adEligible: true, status: 'END', sessionSpendFen: 15000};
  for (const count of [1, 2]) {
    const adWindow = {from, through, count, spendFen: 9000, covered: 1, total: 1};
    const orderAnalysis = resolveOrderAnalysis({...row, adWindow}, {mode: 'ad', targetCount: 10, targetCostFen: 1000}, current);
    assert.equal(orderAnalysis.scope, 'window');
    archive.record([{...row, orderAnalysis}], current);
  }
  const args = {room: row.roomId, day};
  const {rows} = await client.call('get_room_history', args);
  assert.equal(rows.length, 1);
  const [saved] = rows;
  assert.equal(saved.orderCount, null);
  assert.equal(saved.sessionSpendFen, 15000);
  const value = saved.orderAnalysis;
  assert.match(value.reason, /订正/u);
  assert.deepEqual([value.mode, value.source, value.scope, value.from, value.through, value.count,
    value.spendFen, value.costFen, value.targetCount, value.targetCostFen], ['ad', 'ad', 'window', from, through, 2, 9000, 4500, null, null]);
  const display = await query('--day', day, '--room', row.roomId);
  assert.match(display, /09:05:00 至 .*09:55:00.*观测期新增归因付费 2 次.*45\.00 元\/次/u);
  assert.doesNotMatch(display, /目标成本|目标量|元\/单/u);
  assert.deepEqual((await restricted.call('get_room_history', args)).rows, []);
  const before = posts();
  await client.call('submit_review', {roomId: row.roomId, day, accountIds: [third], model: 'local-test',
    action: 'observe', reason: '仅有区间记录。'}, true);
  assert.equal(posts(), before);
});

test('旧企业实单可回看，禁止归集到广告归因经验库', async t => {
  const {client} = await openWorkbench(t, {crm: true, age: 1_800_000});
  const event = {...await client.call('new_event_id'), roomId: room, accountIds: [account, second],
    model: 'local-test', action: 'observe', reason: '核对企业实单与同步消耗。', targetOrders: 30, targetCostFen: 3800};
  assert.equal(await client.call('submit_experience', event, true), '当前状态已变化，请重新读取后核对。');
  assert.equal(await client.call('list_contributions', {roomId: room, kind: 'experience'}, true), '企业甲服务暂不可用，请稍后再试。');
});

test('经验查询和归集受设备授权与完整户组限制，无权、敏感或口径不符的内容均不发送', async t => {
  const {home, client, restricted, posts} = await openWorkbench(t, {crm: false, age: 1_800_000});
  const event = {...await client.call('new_event_id'), roomId: room, accountIds: [account, second],
    model: 'local-test', action: 'observe', reason: '广告归因付费按场统计，等待复核。'};
  const count = posts();
  assert.match(await restricted.call('submit_experience', event, true), /权限/u);
  for (const patch of [{accountIds: [account]}, {accountIds: [account, third]}, {roomId: '1'}, {accountIds: [...ids, '1']},
    {source: 'desktop'}, {subjectId: '1234'}, {reason: '包含密码'}, {requestId: 'password'}, {targetOrders: 3},
    {expectedOrders: 1}, {targetCostFen: 111},
    {model: 'https://invalid.invalid'}, {day: '2020-01-01'}]) {
    await client.call('submit_experience', {...event, ...patch}, true);
  }
  assert.equal(posts(), count);
  for (const name of ['admin', 'observer']) {
    assert.ok(!existsSync(join(home, name, 'orgalpha-client', 'agent-outbox.sqlite')));
  }
  assert.match(await restricted.call('search_experience', {roomId: room}, true), /权限/u);
  assert.match(await restricted.call('list_contributions', {}, true), /权限/u);
  assert.equal((await client.call('get_upload_status')).pending, 0);
  assert.equal((await client.call('get_upload_status')).blocked, 0);
});

test('初次核验后设备被收回，发送前再次核验，停止补传且不发送业务正文', async t => {
  const {client, posts, port, revoke} = await openWorkbench(t, {crm: false, age: 1_800_000});
  const event = {...await client.call('new_event_id'), roomId: room, accountIds: [account, second],
    model: 'local-test', action: 'observe', reason: '即将撤销授权的本地测试。'};
  const before = posts();
  const server = channel('http.server.request.start');
  let reads = 0;
  const onRead = ({request}) => {
    if (request.socket.localPort === port && request.url === '/api/state' && ++reads === 2) revoke();
  };
  server.subscribe(onRead);
  try {
    assert.match(await client.call('submit_experience', event, true), /授权|权限/u);
  } finally { server.unsubscribe(onRead); }
  assert.equal(reads, 2);
  const queue = await client.call('get_upload_status');
  assert.equal(queue.blocked, 1);
  assert.equal(queue.pending, 0);
  assert.deepEqual((await client.call('flush_contributions')).queue, queue);
  assert.equal(posts(), before);
});

test('已授权的企业甲广告经验可提交、原号回读、复盘和查询，重复事件不会重复写入', async t => {
  const {client, restricted, posts, read, settings} = await openWorkbench(t, {crm: false, age: 1_800_000});
  const event = {roomId: room, accountIds: [second, account], model: 'local-test', action: 'observe',
    reason: '按整场广告归因付费评估，等待回传。'};
  const {accounts} = await client.call('get_ad_details', {room, account});
  const decision = {...event, subjectId: accounts[0].detail.standard[0].id, ...await client.call('new_event_id')};
  const accepted = await client.call('submit_decision', decision);
  assert.equal(accepted.accepted, true, JSON.stringify(accepted));
  assert.equal(accepted.duplicate, false);
  assert.equal(accepted.id, decision.id);
  const retry = await client.call('submit_decision', decision);
  assert.deepEqual(retry, {...accepted, duplicate: true});
  const {row} = await client.call('get_decision_result', {id: decision.id});
  assert.equal(row.id, decision.id);
  assert.equal(row.reason, event.reason);
  assert.deepEqual(row.accountIds, [account, second]);
  assert.equal(row.source, 'mcp');
  assert.equal(row.baseline.source, 'ad');
  assert.equal(row.baseline.scope, 'room');
  assert.equal(row.baseline.count, (await read()).rooms.find(item => item.roomId === room).orderAnalysis.count);
  assert.ok(!('orders' in row.baseline));
  assert.equal('principal' in row || 'binding' in row, false);
  await restricted.call('get_decision_result', {id: decision.id}, true);
  const before = posts();
  await client.call('submit_decision', {...decision, reason: '与原记录不一致。'}, true);
  assert.equal(posts(), before);
  const entry = {...event, ...await client.call('new_event_id'), reason: '授权户组一致且整场归因已核实时比较。'};
  const candidate = await client.call('submit_experience', entry);
  assert.ok(candidate.accepted);
  const review = await client.call('submit_review', {...event, ...await client.call('new_event_id'),
    referenceId: decision.id, reason: '回看同场核算，效果仍待验证。'});
  assert.ok(review.accepted);
  const {rows} = await client.call('list_contributions', {roomId: room});
  assert.deepEqual(rows.map(row => row.id), [review.id, candidate.id, decision.id]);
  assert.equal(rows[0].referenceId, decision.id);
  const cards = await client.call('search_experience', {roomId: room});
  assert.equal(cards.source, 'ad');
  assert.equal(cards.scope, 'room');
  assert.ok(Array.isArray(cards.cards));
  assert.ok(!('contributionIds' in cards) && !('rows' in cards));
  const metrics = await client.call('get_strategy_performance', {roomId: room});
  assert.equal(metrics.source, 'ad');
  assert.ok(Array.isArray(metrics.models));
  assert.ok(!('rows' in metrics));
  assert.deepEqual((await client.call('flush_contributions')).queue, {pending: 0, blocked: 0, lastError: null});
  const closed = (await read()).rooms.find(item => item.status === 'END');
  const archived = await client.call('submit_review', {...event, ...await client.call('new_event_id'),
    roomId: closed.roomId, accountIds: closed.accountIds, day: beijingDay(closed.endedAt), reason: '下播归因付费待核对。'});
  assert.ok(archived.accepted);
  await settings('ad');
  const changed = posts();
  await client.call('submit_decision', decision, true);
  assert.equal(posts(), changed);
});
