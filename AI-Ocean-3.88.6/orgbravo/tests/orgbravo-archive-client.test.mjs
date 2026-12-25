import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { demoAccounts, startDemoSources } from '../scripts/orgbravo-demo-data.mjs';
import { startClient } from '../src/orgbravo/client.mjs';
import { startCenter } from '../src/orgbravo/server.mjs';

const at = Date.UTC(2028, 2, 1, 16, 1);
const day = '2028-03-02', oldest = '2028-02-02', leapDay = '2028-02-29';
const identifier = n => (10n ** 31n + BigInt(n)).toString();
const accountIds = [identifier(1), identifier(2)];
const row = (date, index) => {
  const endedAt = Date.parse(date + 'T00:00:00+08:00') + 30_000 - index;
  return {
    roomId: identifier(100 + index), awemeId: 'synthetic_aweme_' + index, anchorName: index ? null : '合成展示名',
    accountIds, startedAt: endedAt - 3_600_000, endedAt, observedAt: endedAt + 1000, ordersAt: endedAt + 4000,
    sessionSpendFen: index ? 0 : 11111, orderCount: index ? 0 : 7,
  };
};
const envelope = date => ({ company: 'orgbravo', version: '2.0',
  archive: { day: date, asOf: at, truncated: false, rows: [row(date, 0), row(date, 1)] } });
const headers = origin => ({ Origin: origin, 'Content-Type': 'application/json', 'X-Orgbravo': '2.0' });
const post = (origin, body, signal) => fetch(origin + '/api/archive', {
  method: 'POST', headers: headers(origin), body: JSON.stringify(body), signal,
});

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'orgbravo-archive-client-'));
  const clients = [];
  t.after(async () => {
    try { await Promise.all(clients.map(client => client.close())); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  async function open(config) {
    const directory = join(root, 'client-' + clients.length);
    const client = await startClient({ ...config, directory, port: 0 });
    clients.push(client);
    return { ...client, directory };
  }
  return { root, open };
}

async function fixture(t) {
  const { open } = await workspace(t);
  const token = randomUUID();
  const env = { at, requests: [], status: 200, data: envelope(day) };
  let hold;
  env.interrupt = () => {
    const received = Promise.withResolvers(), closed = Promise.withResolvers();
    hold = { received, closed };
    return { received: received.promise, closed: closed.promise };
  };
  const server = createServer((req, res) => {
    const scope = req.headers['x-orgbravo-detail'];
    const allowed = req.headers.authorization === 'Bearer ' + token;
    const privateFields = ['origin', 'cookie', 'content-length', 'x-orgbravo', 'x-account-id', 'x-original-url',
      'x-orgbravo-time', 'x-orgbravo-clock-lead-ms'];
    env.requests.push({ method: req.method, path: req.url, scope, allowed, forwarded: privateFields.filter(key => key in req.headers) });
    if (!allowed) return res.writeHead(401).end();
    if (hold) {
      res.once('close', hold.closed.resolve);
      hold.received.resolve(res);
      hold = null;
      return;
    }
    res.writeHead(env.status, { 'Content-Type': env.type ?? 'application/json', ...env.extraHeaders });
    res.end(env.raw ?? JSON.stringify(env.data));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const centerUrl = 'http://127.0.0.1:' + server.address().port + '/orgbravo/v2/';
  const options = { centerUrl, token, now: () => env.at };
  const local = await open(options);
  return Object.assign(env, { local, token, options, open });
}

const expectedRequest = date => ({ method: 'GET', path: '/orgbravo/v2/api/state', scope: 'archive.' + date,
  allowed: true, forwarded: [] });

test('复盘仅接受同源 POST、日期和可选场次号，禁止浏览器指定中心请求头和操作', async t => {
  const { local: { url }, options, open, requests } = await fixture(t);
  const endpoint = url + '/api/archive';
  const send = (changes, body) => fetch(endpoint, { method: 'POST', headers: { ...headers(url), ...changes }, body });
  const valid = JSON.stringify({ day });
  assert.equal((await fetch(endpoint)).status, 405);
  assert.equal((await fetch(endpoint, { method: 'HEAD' })).status, 405);
  assert.equal((await fetch(endpoint, { method: 'POST', body: valid,
    headers: { 'X-Orgbravo': '2.0', 'Content-Type': 'application/json' } })).status, 403);
  assert.equal((await send({ Origin: new URL(options.centerUrl).origin }, valid)).status, 403);
  assert.equal((await send({ 'Sec-Fetch-Site': 'cross-site' }, valid)).status, 403);
  assert.equal((await send({ 'X-Orgbravo': '1.01' }, valid)).status, 403);
  assert.equal((await send({ 'Content-Type': 'text/plain' }, valid)).status, 415);
  assert.equal((await send({ 'X-Orgbravo-Detail': 'summary' }, valid)).status, 400);
  assert.equal((await send({ 'X-Orgbravo-Activity': identifier(100) }, valid)).status, 400);
  assert.equal((await send({}, '{"day":"2028-03-02","roomId":"1","roomId":"2"}')).status, 400);
  assert.equal((await send({}, '{"day":"2028-03-02","d\\u0061y":"2028-03-01"}')).status, 400);
  assert.equal((await fetch(endpoint + '?day=' + day, { method: 'POST', headers: headers(url), body: valid })).status, 400);
  for (const value of [null, true, {}, [], 20280302, '', '2028-3-2', '2028-03-02 ', '2028-03-02\n', '2028-02-30',
    '2028-02-01', '2028-03-03', '2028-13-01', '2028-03-02T00:00:00Z', 'archive.' + day, '2028-03-02\r\nOrigin: local']) {
    assert.equal((await post(url, { day: value })).status, 400);
  }
  for (const roomId of [null, true, {}, [], 100, '', '0', '01', '1 ', '1\n', '1'.repeat(33), '1,2', 'summary']) {
    assert.equal((await post(url, { day, roomId })).status, 400);
  }
  for (const body of [{}, { day, company: 'orgbravo' }, { day, accountIds }, { day, roomId: identifier(100), accountIds },
    { day, model: 'local' }, { day, action: 'prepare' }, { day, detail: 'summary' }, { day, url: options.centerUrl }]) {
    assert.equal((await post(url, body)).status, 400);
  }
  for (const scope of ['archive.' + day, 'archive', 'archive.' + day + ', summary']) {
    assert.equal((await fetch(url + '/api/state', { headers: { 'X-Orgbravo-Detail': scope } })).status, 400);
  }
  const disconnected = await open({ now: options.now });
  assert.equal((await post(disconnected.url, { day })).status, 503);
  assert.deepEqual(requests, []);
});

test('北京时间含当天往前 30 天，闰日、跨日下播和零单均保留，正式版和演示仅发一次专用 GET', async t => {
  const env = await fixture(t);
  const { url, directory } = env.local;
  const demo = await env.open({ ...env.options, demo: true });
  assert.deepEqual(env.requests, []);
  const before = await readdir(directory);
  for (const [origin, date] of [[url, oldest], [url, leapDay], [demo.url, day], [url, day]]) {
    env.data = envelope(date);
    const result = await fetch(origin + '/api/archive', { method: 'POST', body: JSON.stringify({ day: date }),
      headers: { ...headers(origin), Cookie: 'arbitrary=value', Authorization: 'Bearer arbitrary', 'X-Account-Id': identifier(77) } });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await result.json(), { ok: true, ...env.data.archive });
  }
  assert.deepEqual(env.requests, [oldest, leapDay, day, day].map(expectedRequest));
  assert.deepEqual(await readdir(directory), before);
  const disabled = await fetch(demo.url + '/api/operation', { method: 'POST', headers: headers(demo.url),
    body: JSON.stringify({ action: 'history', accountId: accountIds[0] }) });
  assert.equal(disabled.status, 403);
  assert.equal(env.requests.length, 4);
  env.data = { company: 'orgbravo', version: '2.0', asOf: at, accounts: [], rooms: [], watch: [], health: {} };
  for (const detail of [undefined, 'summary', accountIds[0]]) {
    const response = await fetch(url + '/api/state', { headers: detail ? { 'X-Orgbravo-Detail': detail } : {} });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ...env.data, controlAccountIds: [],
      monitoredAwemes: [], watchAwemeIds: [], watchRevision: 0,
      health: { desktop: { browser: null, pending: 0, prepared: 0 } } });
    assert.deepEqual(env.requests.at(-1), { ...expectedRequest(day), scope: detail });
  }
});

test('复盘严格校验整份回执，不泄漏额外字段、业务记录、凭据、旧接口回包或部分结果', async t => {
  const env = await fixture(t);
  const query = () => post(env.local.url, { day });
  const unavailable = async reason => {
    const response = await query();
    assert.equal(response.status, 503, reason);
    assert.deepEqual(await response.json(), { error: '场次复盘数据未通过核验，请稍后重试' }, reason);
  };
  for (const [reason, change] of [
    ['错企业', root => { root.company = 'unrelated'; }],
    ['错版本', root => { root.version = 'old'; }],
    ['附加配置', root => { root.token = env.token; }],
    ['混入实时快照', root => { root.rooms = []; }],
    ['日期不符', (_, archive) => { archive.day = leapDay; }],
    ['额外统计', (_, archive) => { archive.hiddenCount = 2; }],
    ['非布尔截断标记', (_, archive) => { archive.truncated = 1; }],
    ['记录不足但声称截断', (_, archive) => { archive.truncated = true; }],
    ['非数组', (_, archive) => { archive.rows = {}; }],
    ['下播乱序', (_, archive) => { archive.rows.reverse(); }],
    ['重复场次', (_, archive) => { archive.rows[1].roomId = archive.rows[0].roomId; }],
    ['未经允许的业务订单', (_, __, item) => { item.orders = [{ id: 'synthetic' }]; }],
    ['混入操作授权', (_, __, item) => { item.controlAccountIds = accountIds; }],
    ['回包夹带凭据', (_, __, item) => { item.anchorName = 'Bearer ' + env.token; }],
    ['缺少显示名字段', (_, __, item) => { delete item.anchorName; }],
    ['控制字符', (_, __, item) => { item.anchorName = '合成\n展示'; }],
    ['过长显示名', (_, __, item) => { item.anchorName = '名'.repeat(121); }],
    ['无抖音号', (_, __, item) => { item.awemeId = ''; }],
    ['房间编号精度丢失', (_, __, item) => { item.roomId = Number(item.roomId); }],
    ['广告户为空', (_, __, item) => { item.accountIds = []; }],
    ['重复广告户', (_, __, item) => { item.accountIds = [accountIds[0], accountIds[0]]; }],
    ['非字符串广告户', (_, __, item) => { item.accountIds = [1]; }],
    ['开播晚于下播', (_, __, item) => { item.startedAt = item.endedAt + 1; }],
    ['下播日不符', (_, __, item) => { item.endedAt -= 60_000; }],
    ['下播未核实', (_, __, item) => { item.observedAt = item.endedAt - 1; }],
    ['订单未覆盖下播', (_, __, item) => { item.ordersAt = item.endedAt - 1; }],
    ['晚于复核', (_, __, item) => { item.ordersAt = at + 1; }],
    ['时间为字符串', (_, __, item) => { item.startedAt = String(item.startedAt); }],
    ['金额溢出', (_, __, item) => { item.sessionSpendFen = Number.MAX_SAFE_INTEGER + 1; }],
    ['缺少消费', (_, __, item) => { item.sessionSpendFen = null; }],
    ['负金额', (_, __, item) => { item.sessionSpendFen = -1; }],
    ['非整数订单', (_, __, item) => { item.orderCount = 0.1; }],
    ['订单为字符串', (_, __, item) => { item.orderCount = '1'; }],
  ]) {
    env.data = envelope(day);
    change(env.data, env.data.archive, env.data.archive.rows[1]);
    await unavailable(reason);
  }
  const body = JSON.stringify(envelope(day));
  for (const raw of [body.replace('"orderCount":7', '"orderCount":7,"orderCount":7'), '{', Buffer.from([0xff]), 'null']) {
    env.raw = raw;
    await unavailable('非严格 JSON');
  }
  delete env.raw;
  env.data = { company: 'orgbravo', version: '2.0', accounts: [], rooms: [], watch: [], health: {} };
  await unavailable('旧版回包');
  env.status = 302;
  env.extraHeaders = { Location: '/unknown' };
  await unavailable('禁止重定向');
  assert.ok(env.requests.every(request => request.path === '/orgbravo/v2/api/state' && request.allowed));
});

test('复盘按可见记录上限返回，过期或未来复核、目录异常和设备撤权均不返回缓存', async t => {
  const env = await fixture(t);
  const query = () => post(env.local.url, { day: leapDay });
  env.data = envelope(leapDay);
  const { archive } = env.data;
  archive.rows = Array.from({ length: 512 }, (_, index) => row(leapDay, index));
  for (const truncated of [false, true]) {
    archive.truncated = truncated;
    assert.deepEqual(await (await query()).json(), { ok: true, ...archive });
  }
  archive.rows.push(row(leapDay, 512));
  assert.equal((await query()).status, 503);
  archive.truncated = false;
  archive.rows = [];
  assert.deepEqual(await (await query()).json(), { ok: true, ...archive });
  for (const time of [at + 1, at - 300_000, null, String(at), Number.MAX_SAFE_INTEGER]) {
    archive.asOf = time;
    const result = await query();
    assert.equal(result.status, 409);
    assert.deepEqual(Object.keys(await result.json()), ['error']);
  }
  env.data = { error: env.token, privateOrder: '合成业务记录' };
  for (const status of [400, 401, 403, 404, 409, 429, 503]) {
    env.status = status;
    const result = await query();
    assert.equal(result.status, [400, 404].includes(status) ? 503 : status);
    const body = await result.json();
    assert.deepEqual(Object.keys(body), ['error']);
    assert.equal(body.error.includes(env.token) || body.error.includes('合成业务记录'), false);
  }
  assert.deepEqual(env.requests, Array(16).fill(expectedRequest(leapDay)));
});

test('等候中心复核期间跨过北京时间午夜、页面断开或关闭看板时取消旧结果，均不重试', { timeout: 10_000 }, async t => {
  const env = await fixture(t);
  const { url } = env.local;
  const controller = new AbortController();
  const current = env.interrupt();
  const pending = assert.rejects(post(url, { day }, controller.signal), { name: 'AbortError' });
  await current.received;
  controller.abort();
  await Promise.all([pending, current.closed]);
  const closing = env.interrupt();
  const dismissed = assert.rejects(post(url, { day: oldest }), { name: 'TypeError' });
  await closing.received;
  await env.local.close();
  await Promise.all([dismissed, closing.closed]);
  assert.deepEqual(env.requests, [expectedRequest(day), expectedRequest(oldest)]);
  const midnight = Date.parse('2028-03-03T00:00:00+08:00');
  const next = await env.open(env.options);
  env.at = midnight - 1;
  env.data = envelope(oldest);
  env.data.archive.asOf = midnight - 1;
  const crossDay = env.interrupt();
  const crossing = post(next.url, { day: oldest });
  const upstream = await crossDay.received;
  env.at = midnight;
  upstream.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(env.data));
  const expired = await crossing;
  assert.equal(expired.status, 409);
  assert.deepEqual(Object.keys(await expired.json()), ['error']);
  assert.equal(env.requests.length, 3);
});

test('真实本地中心与 SQLite 仅复盘完整可见的已下播场次，设备缩权实时生效，复盘不调用报表或订单来源', { timeout: 15_000 }, async t => {
  const { root, open } = await workspace(t);
  const token = randomUUID();
  const ids = demoAccounts.map(item => item.accountId);
  const grant = { id: 'archive-client', accountIds: ids, tokenHash: createHash('sha256').update(token).digest('hex') };
  const calls = [];
  const now = () => at + 10 * 3_600_000;
  const sources = await startDemoSources({ now, openedAt: now(), standalone: true, observe: path => calls.push(path) });
  let center;
  t.after(async () => {
    try { await center?.close(); }
    finally { await sources.close(); }
  });
  const { host, accountId, sampleFen } = demoAccounts[2];
  const anchorName = '合成主播展示名';
  center = await startCenter({ directory: join(root, 'center'), now, intervalMs: 3_600_000,
    devices: [grant], collectionAccountIds: ids, ocean: sources.ocean, orders: sources.orders,
    orderNames: { [host.awemeId]: host.name }, anchorLabels: { [host.awemeId]: anchorName } });
  await center.center.tick();
  const options = { centerUrl: center.url, token, now };
  const formal = await open(options);
  const demo = await open({ ...options, demo: true });
  const behind = await open({ ...options, now: () => now() - 1986 });
  const before = [...calls];
  assert.ok(before.includes('demo-orders'));
  const endedAt = now() - 14 * 60_000;
  const expected = { ok: true, day, asOf: now(), truncated: false, rows: [{
    roomId: host.roomId, awemeId: host.awemeId, anchorName, accountIds: [accountId],
    startedAt: endedAt - 3_600_000, endedAt, observedAt: now(), ordersAt: now(), sessionSpendFen: sampleFen, orderCount: 21,
    orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
  }] };
  for (const { url } of [formal, demo, behind]) {
    const result = await post(url, { day });
    assert.equal(result.status, 200);
    if (url === behind.url) assertLead(result, 1986);
    assert.deepEqual(await result.json(), expected);
    const past = await post(url, { day: leapDay });
    assert.deepEqual(await past.json(), { ...expected, day: leapDay, rows: [] });
  }
  const summary = await fetch(behind.url + '/api/state', { headers: { 'X-Orgbravo-Detail': 'summary' } });
  assertLead(summary, 1986);
  const state = await summary.json();
  assert.equal(state.asOf, now());
  assert.equal(state.health.directoryAt, now());
  assert.equal(state.rooms.find(room => room.roomId === host.roomId).ordersAt, now());
  center.replaceDevices([{ ...grant, accountIds: ids.slice(0, 2) }]);
  assert.deepEqual(await (await post(formal.url, { day })).json(), { ...expected, rows: [] });
  center.replaceDevices([grant]);
  assert.deepEqual(await (await post(formal.url, { day })).json(), expected);
  center.replaceDevices([]);
  assert.equal((await post(formal.url, { day })).status, 401);
  assert.deepEqual(calls, before);
});

function assertLead(response, minimum) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.has('x-orgbravo-time'), false);
  const raw = response.headers.get('x-orgbravo-clock-lead-ms');
  assert.match(raw, /^(?:0|[1-9][0-9]{0,3})$/u);
  assert.ok(Number(raw) >= minimum && Number(raw) <= 5000);
  if (minimum === 0) assert.equal(raw, '0');
}

test('校准仅使用本连接已认证的中心成功响应头，忽略网页传入的时间和业务时间，旧连接与新连接相互独立', async t => {
  const env = await fixture(t);
  const { url } = env.local;
  const other = await env.open(env.options);
  const lead = 1986, serverAt = env.at + lead;
  const response = { company: 'orgbravo', version: '2.0', asOf: serverAt, accounts: [], rooms: [], watch: [],
    health: { directoryAt: serverAt, directoryReady: true } };
  const state = origin => fetch(origin + '/api/state', { headers: { 'X-Orgbravo-Detail': 'summary',
    'X-Orgbravo-Time': String(serverAt + 3000), 'X-Orgbravo-Clock-Lead-Ms': '4999' } });
  env.data = response;
  env.status = 401;
  env.extraHeaders = { 'X-Orgbravo-Time': String(serverAt) };
  assert.equal((await state(url)).status, 401);
  env.status = 200;
  delete env.extraHeaders;
  const legacy = await state(url);
  assertLead(legacy, 0);
  assert.equal((await legacy.json()).asOf, serverAt);
  env.data = envelope(day);
  env.data.archive.asOf = serverAt;
  assert.equal((await post(url, { day })).status, 409);
  env.extraHeaders = { 'X-Orgbravo-Time': String(serverAt) };
  const calibrated = await post(url, { day });
  assertLead(calibrated, lead);
  assert.deepEqual(await calibrated.json(), { ok: true, ...env.data.archive });
  const status = await fetch(url + '/api/managed', { method: 'POST', headers: headers(url),
    body: JSON.stringify({ action: 'status' }) });
  assertLead(status, lead);
  assert.deepEqual(await status.json(), { ok: true, sessions: [] });
  env.data = response;
  const current = await state(url);
  assertLead(current, lead);
  assert.equal((await current.json()).asOf, serverAt);
  delete env.extraHeaders;
  const separate = await state(other.url);
  assertLead(separate, 0);
  assert.equal((await separate.json()).asOf, serverAt);
  assert.deepEqual(env.requests.map(item => item.scope), ['summary', 'summary', 'archive.' + day,
    'archive.' + day, 'summary', 'summary']);
  assert.ok(env.requests.every(item => item.forwarded.length === 0 && item.allowed));
});

test('关注、刷新和只读预演分别接受本次中心时间，网页不能传入或覆写校准值', async t => {
  const env = await fixture(t);
  const preview = { action: 'preview', roomId: identifier(501), accountId: accountIds[0],
    edition: 'marketing', id: identifier(502), enabled: false };
  for (const [path, body] of [['watch', { accountIds }], ['refresh', { accountIds }], ['control', preview]]) {
    const { url } = await env.open(env.options);
    env.extraHeaders = { 'X-Orgbravo-Time': String(at + 1986) };
    env.data = path === 'control' ? { ok: true, route: 'api', executable: false, message: '仅供预演' } : { ok: true };
    const result = await fetch(url + '/api/' + path, { method: 'POST', headers: { ...headers(url),
      'X-Orgbravo-Time': String(at + 4000), 'X-Orgbravo-Clock-Lead-Ms': '4000' }, body: JSON.stringify(body) });
    assertLead(result, 1986);
    assert.deepEqual(await result.json(), env.data);
    assert.deepEqual(env.requests.at(-1), { method: 'POST', path: '/orgbravo/v2/api/' + path,
      scope: undefined, allowed: true, forwarded: ['content-length'] });
  }
  assert.equal(env.requests.length, 3);
});

test('中心时间重复、越界、格式错误或校准后缺失均拒绝本次回包，不降级、不重发', async t => {
  const env = await fixture(t);
  const valid = String(at + 1986);
  env.data = { company: 'orgbravo', version: '2.0', asOf: at, accounts: [], rooms: [], watch: [],
    health: { directoryReady: true, note: '不能返回的合成数据' } };
  for (const value of [[valid, valid], '0' + valid, String(at + 5001), valid + '.5', 'invalid', undefined]) {
    const { url } = await env.open(env.options);
    env.extraHeaders = { 'X-Orgbravo-Time': valid };
    const state = await fetch(url + '/api/state');
    assertLead(state, 1986);
    await state.json();
    env.extraHeaders = value === undefined ? {} : { 'X-Orgbravo-Time': value };
    const refused = await fetch(url + '/api/state');
    assert.equal(refused.status, 502);
    assert.equal(refused.headers.has('x-orgbravo-clock-lead-ms'), false);
    const body = await refused.json();
    assert.deepEqual(Object.keys(body), ['error']);
    assert.match(body.error, value === String(at + 5001) ? /时差超过 5 秒/u : /时间响应头缺失或格式无效/u);
  }
  assert.equal(env.requests.length, 12);
  env.extraHeaders = { 'X-Orgbravo-Time': 'invalid' };
  env.data = { ok: true };
  const { url } = env.local;
  const refused = await fetch(url + '/api/watch', { method: 'POST', headers: headers(url), body: JSON.stringify({ accountIds }) });
  assert.equal(refused.status, 502);
  assert.equal(env.requests.filter(item => item.method === 'POST').length, 1);
  env.data = envelope(day);
  const archive = await post(url, { day });
  assert.equal(archive.status, 503);
  assert.deepEqual(Object.keys(await archive.json()), ['error']);
  assert.equal(env.requests.length, 14);
});

test('本机时间回拨时业务时间不会倒退，时差跳变的当前复盘请求失败且不重发', async t => {
  const env = await fixture(t);
  const { url } = env.local;
  env.data.archive.asOf = at + 1986;
  env.extraHeaders = { 'X-Orgbravo-Time': String(env.data.archive.asOf) };
  const initial = await post(url, { day });
  assertLead(initial, 1986);
  const first = env.at + Number(initial.headers.get('x-orgbravo-clock-lead-ms'));
  assert.deepEqual(await initial.json(), { ok: true, ...env.data.archive });
  env.at -= 1000;
  const status = await fetch(url + '/api/managed', { method: 'POST', headers: headers(url),
    body: JSON.stringify({ action: 'status' }) });
  assertLead(status, 2986);
  assert.ok(env.at + Number(status.headers.get('x-orgbravo-clock-lead-ms')) >= first);
  const stale = await post(url, { day });
  assert.equal(stale.status, 409);
  assert.deepEqual(Object.keys(await stale.json()), ['error']);
  assert.deepEqual(env.requests, [expectedRequest(day), expectedRequest(day)]);
});

test('复盘页面资源由本机同源白名单提供，读取脚本与样式不发起数据查询', async t => {
  const { local: { url }, requests } = await fixture(t);
  for (const [path, type, content] of [['/archive.js', 'text/javascript', 'syncArchive'], ['/archive.css', 'text/css', 'archive']]) {
    const result = await fetch(url + path);
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('content-type'), type + '; charset=utf-8');
    assert.equal(result.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.ok((await result.text()).includes(content));
    const head = await fetch(url + path, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
  }
  for (const path of ['/archive.mjs', '/archive.sqlite', '/web/archive.js']) {
    assert.equal((await fetch(url + path)).status, 404);
  }
  assert.deepEqual(requests, []);
});
