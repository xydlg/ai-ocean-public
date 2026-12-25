import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import registry from '../config/applications.json' with {type: 'json'};
import {publish} from '../api/directory/snapshot.mjs';
import {createReadCooldown, createReportPacer, materialReportRate, projectResponse, readMaterialResponse,
  reportInterval, validateQuery} from '../api/library/read.mjs';
import {createMaterialServer} from '../api/library/server.mjs';
import {openReceipts} from '../api/library/upload-receipts.mjs';

const account = '1000000000000000001';
const request = {route: 'v3.0/report/custom/get/', params: {
  advertiser_id: account, data_topic: 'MATERIAL_DATA', page: 1, page_size: 100,
  dimensions: ['stat_time_day', 'video_material_id'], metrics: ['stat_cost', 'game_pay_count'],
  filters: [], order_by: [{field: 'stat_time_day', type: 'ASC'}], start_time: '2026-12-22', end_time: '2026-12-22',
}};
const report = validateQuery(request);
const other = {...report, account: '1000000000000000002'};
const config = {route: 'v3.0/report/custom/config/get/', account};
const source = new URL('../api/library/read.mjs', import.meta.url);
const retry = (code, headers) => projectResponse(JSON.stringify({code}), report, false, new Headers(headers)).retryAfter;

test('报表只接受每页 100 条，素材报表查询最多 100 页', () => {
  const query = patch => validateQuery({...request, params: {...request.params, ...patch}});
  for (const time of ['stat_time_day', 'stat_time_hour']) {
    const options = {dimensions: [time, 'video_material_id'], order_by: [{field: time, type: 'ASC'}],
      page: 100, page_size: 100};
    assert.equal(new URL(query(options).path, 'http://localhost').searchParams.get('page_size'), '100');
    assert.throws(() => query({...options, page: 101}), {status: 400});
  }
  for (const size of [0, '500', 200, 500, 1000, 1001, 10000, null]) assert.throws(() => query({page_size: size}), {status: 400});
  assert.throws(() => query({page_size: 1000, data_topic: 'BASIC_DATA'}), {status: 400});
  assert.throws(() => query({page_size: 100, end_time: '2026-12-29'}), {status: 400});
  assert.throws(() => validateQuery({route:'v3.0/project/list/', params:{
    advertiser_id: account, page:1, page_size:500, fields:['project_id','delivery_setting'],
    filtering:{status:'PROJECT_STATUS_ALL'}}}), {status: 400});
});

test('只对已知限流码使用响应头，取较长等待时间并向上取整', () => {
  assert.equal(retry(40110, {'Retry-After': '15', 'X-RateLimit-RetryIn': '16.001'}), 17);
  assert.equal(retry(40110, {'Retry-After': '15', 'X-RateLimit-RetryIn': '16.000001'}), 17);
  assert.equal(retry(40100, {'Retry-After': '81', 'X-RateLimit-RetryIn': '2'}), 81);
  assert.equal(retry(429, {'X-RateLimit-RetryIn': '2.02'}), 3);
  assert.equal(retry(40130, {'Retry-After': '5'}), 60);
  assert.equal(retry(40130, {'X-RateLimit-RetryIn': '75'}), 75);
  const delay = retry(40100, {'Retry-After': new Date(Date.now() + 75_000).toUTCString()});
  assert.ok(delay >= 74 && delay <= 75);
  for (const code of [40101, 40102, 40107, 40113, 40199, 50000]) {
    assert.equal(retry(code, {'Retry-After': '99', 'X-RateLimit-Dimension': 'developer_qpm'}), undefined);
  }
});

test('异常值、过期日期和开发者分钟配额均有明确退避边界', () => {
  const hints = {'X-RateLimit-Dimension': ' DEVELOPER_QPM '};
  for (const value of ['NaN', '-5', 'Infinity', '1e8', '', '0', '1200000000000', 'not a date', 'bad, 2099',
    'Sun, 31 Feb 2030 00:00:00 GMT', new Date(0).toUTCString()]) {
    assert.equal(retry(40110, {'Retry-After': value}), 10);
    assert.equal(retry(40110, {...hints, 'Retry-After': value, 'X-RateLimit-RetryIn': '-1'}), 300);
  }
  assert.equal(retry(40100, {...hints, 'Retry-After': '120', 'X-RateLimit-RetryIn': '425.001'}), 426);
  assert.equal(retry(40100, {...hints, 'X-RateLimit-RetryIn': '30'}), 30);
  assert.equal(retry(40100, {'Retry-After': 'broken', 'X-RateLimit-RetryIn': '9'}), 9);
});

test('报表三分钟窗口的生产间隔与旧调用边界', () => {
  const {intervalMs, peak} = materialReportRate;
  for (const at of [0, 35_999, 180_000, 215_999]) assert.equal(reportInterval(at, intervalMs, peak), 1000);
  for (const at of [36_000, 179_999, 216_000]) assert.equal(reportInterval(at, intervalMs, peak), 350);
  assert.equal(reportInterval(29_999, 350), 700);
  assert.equal(reportInterval(30_000, 350), 350);
  assert.equal(reportInterval(0, 3000, peak), 3000);
});

test('单户长冷却与同接口短冷却分别生效，短冷却届满后自动恢复', async () => {
  const cooldown = createReadCooldown();
  cooldown.limited(report, 40130, 120);
  cooldown.limited(report, 40130, 60);
  assert.throws(() => cooldown.check(report), e => e.cooling && e.status === 429 && e.retryAfter >= 119);
  cooldown.check(other);
  cooldown.limited(other, 40100, 3);
  assert.throws(() => cooldown.check(other), {status: 429, cooling: true});
  cooldown.check(config);
  await sleep(3050);
  cooldown.check(other);
  assert.throws(() => cooldown.check(report), {status: 429, cooling: true});
  cooldown.limited(config, 40102, 120);
  cooldown.check(config);
});

test('生产限速器在四个真实文件请求同时到达时逐个放行', async t => {
  const {intervalMs, peak} = materialReportRate;
  const schedule = createReportPacer(intervalMs, peak);
  const deadline = AbortSignal.timeout(11_500);
  const starts = [];
  await Promise.all(Array.from({length: 4}, () => schedule(deadline, async check => {
    check();
    starts.push({at: performance.now(), wall: Date.now()});
    assert.ok((await readFile(source)).length > 0);
  })));
  const intervals = starts.slice(1).map(({at}, i) => at - starts[i].at);
  assert.equal(intervals.length, 3);
  for (const [i, delay] of intervals.entries()) {
    assert.ok(delay >= reportInterval(starts[i + 1].wall, intervalMs, peak) - 1);
  }
  t.diagnostic('相邻读取间隔（毫秒）' + intervals.map(n => n.toFixed(1)).join(' / '));
});

test('排队取消立即返回，后续读取不越过尚未放行的前一项', async () => {
  const schedule = createReportPacer(60, {durationMs: 0, intervalMs: 60});
  const controller = new AbortController();
  const deadline = AbortSignal.timeout(2500);
  const order = [];
  const start = index => async check => {
    check();
    order.push(index);
    await readFile(source);
  };
  const first = schedule(deadline, async check => {
    await sleep(150);
    await start(1)(check);
  });
  const cancelled = schedule(controller.signal, start(2));
  const last = schedule(deadline, start(3));
  controller.abort();
  await assert.rejects(cancelled, {name: 'AbortError'});
  assert.deepEqual(order, []);
  await Promise.all([first, last]);
  assert.deepEqual(order, [1, 3]);
  await assert.rejects(schedule(AbortSignal.abort(), start(4)), {name: 'AbortError'});
  assert.deepEqual(order, [1, 3]);
});

test('准备期间进入长冷却，发送前复查并拦截已排队和再次进入的请求', async () => {
  const schedule = createReportPacer(1000);
  const signal = AbortSignal.timeout(2000);
  const start = async check => {
    check();
    await readFile(source);
  };
  const first = schedule(signal, async check => {
    await readFile(source);
    schedule.limited(40110, 300);
    return start(check);
  });
  const queued = schedule(signal, start);
  const held = error => error.status === 429 && error.cooling && error.retryAfter >= 299;
  await Promise.all([assert.rejects(first, held), assert.rejects(queued, held)]);
  schedule.limited(40100, 3);
  await assert.rejects(schedule(signal, start), held);
});

async function listen(t, policy, cooldown) {
  const directory = await mkdtemp(join(tmpdir(), 'material-pressure-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  await publish(directory, 'orgalpha', [account]);
  const client = randomBytes(32).toString('hex');
  const server = await createMaterialServer({appId: registry.orgalpha.appId, directory, stateDir: directory,
    policy, client, cooldown});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/internal/v2/orgalpha/material';
  const send = (path, body, headers) => fetch(base + path, {method: body ? 'POST' : 'GET',
    headers: {Authorization: 'Bearer ' + client, 'Content-Type': 'application/json', ...headers},
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(2000)});
  return {directory, send};
}

test('本机真实素材库 429 保留服务端长冷却，Java 只收到五秒，状态和上传回执仍可读取', async t => {
  const cooldown = createReadCooldown();
  cooldown.limited(report, 40110, 300);
  const {send} = await listen(t, {readAccountIds: [account]}, cooldown);
  const response = await send('/query', request);
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '5');
  const downstream = createReadCooldown();
  await assert.rejects(readMaterialResponse(response, report, false, downstream), {status: 429, retryAfter: 5});
  assert.throws(() => downstream.check(report), {status: 429, cooling: true, retryAfter: 5});
  downstream.check(config);
  const repeated = await send('/query', request);
  assert.equal(repeated.status, 429);
  assert.equal(repeated.headers.get('retry-after'), '5');
  assert.deepEqual(await repeated.json(), {code: -1, data: null});
  assert.throws(() => cooldown.check(report), e => e.retryAfter >= 298);
  const status = await send('/status');
  assert.equal(status.status, 200);
  assert.equal((await status.json()).data.directoryReady, true);
  const invalid = await send('/registry', {});
  assert.equal(invalid.status, 400);
  await invalid.body.cancel();
  cooldown.limited({route: 'registry'}, 429, 60);
  const directoryRead = await send('/registry', {organizationId: account, prefix: 'test'});
  assert.equal(directoryRead.status, 429);
  assert.equal(directoryRead.headers.get('retry-after'), '5');
  await directoryRead.body.cancel();
  const upload = await send('/upload', {});
  assert.equal(upload.status, 400);
  assert.equal((await upload.json()).data.status, 'FAILED');
  const receipt = await send('/uploads/nonexistent');
  assert.equal(receipt.status, 404);
  assert.equal((await receipt.json()).data.status, 'FAILED');
  const denied = await send('/query', {route: config.route,
    params: {advertiser_id: other.account, data_topics: ['MATERIAL_DATA']}});
  assert.equal(denied.status, 403);
  await denied.body.cancel();
});

test('兼容入口按目录提供回执，报表冷却期间复读能看到 SQLite 新确认，撤户后立即拒绝', async t => {
  const cooldown = createReadCooldown();
  cooldown.limited(report, 40110, 300);
  const {directory, send} = await listen(t, {readAccountIds: [], uploadAccountIds: [], enabledJobIds: []}, cooldown);
  const status = await send('/status');
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), {code: 0, data: {directoryReady: true, readEnabled: false, uploadEnabled: true}});
  const denied = await send('/query', {route: config.route, params: {advertiser_id: account, data_topics: ['MATERIAL_DATA']}});
  assert.equal(denied.status, 403);
  await denied.body.cancel();
  const contents = await readFile(source);
  const md5 = createHash('md5').update(contents).digest('hex');
  const ledger = openReceipts(directory);
  t.after(() => ledger.close());
  const requestId = 'local-confirmation';
  const path = '/uploads/' + requestId;
  const task = {requestId, jobId: '1', advertiserId: account, md5, size: contents.length, createdAt: Date.now()};
  const video = {material_id: '1000000000000000003', video_id: 'local-video'};
  assert.equal(ledger.reserve(task), true);
  ledger.confirm(requestId, video);
  const read = async (source, confirmed_at) => {
    const reply = await send(path);
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), {code: 0, data: {status: 'SUCCEEDED', advertiser_id: account,
      ...video, source, confirmed_at}});
  };
  await read('MATCHED', null);
  const confirmed_at = new Date().toISOString();
  ledger.confirm(requestId, {...video, confirmed_at});
  await read('UPLOADED', confirmed_at);
  assert.equal(ledger.reserve(task), false);
  const wrongJob = await send(path, undefined, {'X-Job-Id': '2'});
  assert.equal(wrongJob.status, 403);
  await wrongJob.body.cancel();
  const wrong = await send(path, undefined, {'X-Advertiser-Id': other.account});
  assert.equal(wrong.status, 403);
  await wrong.body.cancel();
  await publish(directory, 'orgalpha', [other.account]);
  const revoked = await send(path);
  assert.equal(revoked.status, 403);
  await revoked.body.cancel();
});

test('上传查重只保留经核验的摘要与素材 ID，不接受同名、跨户及重复记录', () => {
  const q = validateQuery({route: '2/file/video/get/', params: {advertiser_id: account,
    filtering: {start_time: '2026-12-20', end_time: '2026-12-22'}, page: 1, page_size: 100}});
  const key = createHash('md5').update('readback').digest('hex');
  const row = {material_id: '1000000000000000003', advertiser_id: account, filename: 'same.mp4', md5: key};
  function check(list) {
    const data = {list, page_info: {page: 1, page_size: 100, total_page: 1, total_number: list.length}};
    return JSON.parse(projectResponse(JSON.stringify({code: 0, data}), q, true).json).data;
  }
  assert.deepEqual(check([row]).list, [{material_id: row.material_id, video_signature: key}]);
  for (const list of [[{...row, md5: undefined}], [{...row, advertiser_id: other.account}], [row, row]]) {
    assert.throws(() => check(list), {status: 502});
  }
});
