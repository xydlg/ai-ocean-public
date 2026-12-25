import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import registry from '../config/applications.json' with {type: 'json'};
import {readProjection} from '../api/delivery.mjs';
import {publish, recordFailure} from '../api/directory/snapshot.mjs';
import {parseBody} from '../api/gateway.mjs';
import {materialAccess} from '../api/library/policy.mjs';
import {projectResponse, readMaterial, validateQuery} from '../api/library/read.mjs';
import {createMaterialServer} from '../api/library/server.mjs';

const advertiser_id = '1000000000000000001';
const other = '1000000000000000002';
const job = '1000000000000000003';
const page = {page: 1, page_size: 100};
const metrics = ['stat_cost', 'game_pay_count'];
const days = {start_time: '2026-12-01', end_time: '2026-12-07'};
const account = {route: '2/advertiser/info/', params: {advertiser_ids: [advertiser_id], fields: ['id', 'name', 'note']}};
const video = {route: '2/file/video/get/', params: {advertiser_id, ...page, filtering: {...days, end_time: '2026-12-08'}}};
const config = {route: 'v3.0/report/custom/config/get/', params: {advertiser_id, data_topics: ['MATERIAL_DATA']}};
const report = {route: 'v3.0/report/custom/get/', params: {advertiser_id, ...page, ...days, data_topic: 'MATERIAL_DATA',
  dimensions: ['stat_time_day', 'video_material_id'], metrics: [...metrics, 'show_cnt', 'click_cnt'],
  order_by: [{field: 'stat_time_day', type: 'ASC'}], filters: []}};
const audit = {route: 'v3.0/promotion/list/', params: {advertiser_id, filtering: {status_first: 'PROMOTION_STATUS_ALL'},
  fields: ['promotion_id', 'promotion_materials'], cursor: '9223372036854775807', count: 20}};
const aweme = {route: '2/tools/aweme_auth_list/', params: {advertiser_id, ...page}};
const live = {route: 'v3.0/report/live_room/analysis/get/', params: {advertiser_id, ...page,
  start_time: days.start_time + ' 00:00:00', end_time: days.end_time + ' 23:59:59',
  fields: ['std_ad_cost_amount_td', 'std_app_game_pay_cnt_td'], filtering: {aweme_ids: [other], first_flow_category: 'AD'}}};
const disabled = {readAccountIds: [], uploadAccountIds: [], enabledJobIds: []};
const policy = {readAccountIds: [advertiser_id], uploadAccountIds: [other], enabledJobIds: [job]};
const prefix = '/internal/v2/orgalpha/material';
const client = randomBytes(32).toString('hex');
const appId = registry.orgalpha.appId;
const changed = (query, patch) => ({route: query.route, params: {...query.params, ...patch}});

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'oe-library-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  return root;
}

async function listen(t, rules, project) {
  const directory = await temporary(t);
  await publish(directory, 'orgalpha', [advertiser_id]);
  const server = await createMaterialServer({...(project ? {project} : {client, policy: rules}), appId, directory, stateDir: directory});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const send = (method, path, body, headers) => new Promise((resolve, reject) => {
    const req = request({host: '127.0.0.1', port: server.address().port, path: prefix + path, method,
      headers: {Authorization: 'Bearer ' + client, 'Content-Type': 'application/json', ...headers}}, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({status: res.statusCode, body: JSON.parse(text), headers: res.headers}));
    });
    req.on('error', reject);
    req.end(body);
  });
  return {send, directory};
}

test('实际 Java 七类相对路径保留单户数值数组、抖音号字符串数组、长游标和日报指标', () => {
  for (const query of [account, video, config, report, audit, aweme, live]) {
    const checked = validateQuery(parseBody(JSON.stringify(query)));
    assert.equal(checked.account, advertiser_id);
    const url = new URL(checked.path, 'https://api.oceanengine.com');
    assert.equal(url.pathname, '/open_api/' + query.route);
    for (const [key, value] of Object.entries(query.params)) {
      const expected = key === 'advertiser_ids' ? '[' + advertiser_id + ']' :
        typeof value === 'object' ? JSON.stringify(value) : String(value);
      assert.equal(url.searchParams.get(key), expected);
    }
  }
  const raw = JSON.stringify(account).replace('"' + advertiser_id + '"', advertiser_id);
  assert.equal(validateQuery(parseBody(raw)).account, advertiser_id);
  assert.equal(validateQuery(changed(audit, {cursor: 0})).account, advertiser_id);
  for (const names of [['show_count', 'click_count'], ['show'], ['click_cnt'], []]) {
    validateQuery(changed(report, {metrics: [...metrics, ...names]}));
  }
});

test('小时候选维度与指标按 Java 兼容顺序组合', () => {
  for (const hour of ['stat_time_hour', 'stat_hour', 'hour']) {
    for (const material of ['material_id', 'video_material_id']) {
      const q = changed(report, {dimensions: [hour, material], metrics, order_by: [{field: hour, type: 'ASC'}]});
      assert.equal(validateQuery(q).account, advertiser_id);
      for (const extras of [['show_cnt'], ['click_cnt'], ['show_cnt', 'click_cnt']]) {
        const values = [...metrics, ...extras];
        assert.deepEqual(validateQuery(changed(q, {metrics: values})).params.metrics, values);
      }
      for (const extras of [['show_cnt', 'show'], ['click_cnt', 'show_cnt'], ['play_count'], ['convert_cnt']]) {
        assert.throws(() => validateQuery(changed(q, {metrics: [...metrics, ...extras]})), {status: 400});
      }
    }
  }
});

test('拒绝非专用接口、多户、改写参数、越界日期、变更字段及失真游标', () => {
  const basic = validateQuery(changed(config, {data_topics: ['BASIC_DATA']}));
  assert.equal(basic.account, advertiser_id);
  assert.deepEqual(basic.params.data_topics, ['BASIC_DATA']);
  const queries = [
    null, {...video, tenant: 'orgbravo'}, {...video, route: '/open_api/2/file/video/get/'},
    {...video, route: '2/file/video/ad/'}, {...video, route: 'https://api.oceanengine.com/'},
    changed(account, {advertiser_ids: [advertiser_id, other]}), changed(account, {fields: ['name']}),
    changed(video, {page: 101}), changed(video, {page_size: 200}), changed(video, {filtering: {...days, ids: [other]}}),
    changed(video, {filtering: {...days, end_time: '2026-12-09'}}), changed(config, {data_topics: ['STD_BASIC_DATA']}),
    changed(config, {data_topics: ['BASIC_DATA', 'MATERIAL_DATA']}), changed(config, {data_topics: []}),
    changed(aweme, {advertiser_id: Number(advertiser_id)}), changed(aweme, {advertiser_id: '01'}),
    changed(audit, {cursor: '9223372036854775808'}), changed(audit, {cursor: '-1'}), changed(audit, {count: 200}),
    changed(audit, {filtering: {status_first: 'UNKNOWN'}}), changed(report, {start_time: '2026-02-29'}),
    changed(report, {start_time: '2026-12-08'}), changed(report, {filters: [{field: 'advertiser_id'}]}),
    changed(report, {data_topic: 'STD_BASIC_DATA'}), changed(report, {order_by: [{field: 'stat_cost', type: 'DESC'}]}),
    changed(report, {metrics: [...metrics, 'extra']}), changed(report, {access_token: 'untrusted'}),
    changed(live, {filtering: {...live.params.filtering, aweme_ids: ['1', '2']}}),
    changed(live, {end_time: '2026-12-07 12:00:00'}), changed(live, {fields: ['room_id']}),
  ];
  for (const query of queries) assert.throws(() => validateQuery(query), {status: 400});
});

test('只交付 Java 所需字段，长 ID、游标、小时金额和小数原文不舍入', () => {
  const project = (query, value) => projectResponse('{"code":0,"data":' + value + ',"message":"omit"}', validateQuery(query)).json;
  const rows = '[{"id":' + advertiser_id + ',"name":"test","note":"","extra":"omit"}]';
  const details = project(account, rows);
  assert.ok(details.includes(advertiser_id));
  assert.ok(!details.includes('omit'));
  assert.equal(JSON.parse(project(account, '{"advertiser_list":' + rows + '}')).data.advertiser_list.length, 1);
  const stats = project(report, '{"rows":[{"dimensions":{"video_material_id":1000000000000000001},"metrics":{"stat_cost":9876543210.0123400001,"other":1}}],"page_info":{"total_page":2}}');
  assert.ok(stats.includes('"stat_cost":9876543210.0123400001'));
  assert.ok(stats.includes(advertiser_id) && !stats.includes('other'));
  const promotion = project(audit, '{"cursor_info":{"cursor":9223372036854775807,"has_more":true},"list":[{"promotion_id":42,"promotion_materials":{"video_material_list":[{"material_id":7,"material_status":"MATERIAL_STATUS_OFFLINE_AUDIT","extra":"omit"}]}}]}');
  assert.ok(promotion.includes('9223372036854775807') && promotion.includes('MATERIAL_STATUS_OFFLINE_AUDIT') && !promotion.includes('omit'));
  const signature = createHash('md5').update('test').digest('hex');
  for (const row of [{video_siganture: 'test'}, {video_siganture: signature, md5: '0'.repeat(32)}]) {
    assert.throws(() => project(video, JSON.stringify({video_list: [row]})), {status: 502});
  }
  for (const [query, data, key] of [
    [config, {list: [{data_topic: 'MATERIAL_DATA', dimensions: [{field: 'hour', exclusion_metrics: ['stat_cost']}]}]}, 'exclusion_metrics'],
    [video, {video_list: [{material_id: '9', video_siganture: signature.toUpperCase(), url: 'omit'}]}, 'video_siganture'],
    [aweme, {list: [{aweme_id: other, name: 'omit'}]}, 'aweme_id'],
    [live, {list: [{room_id: '1', fields: {std_ad_cost_amount_td: '0.001000', other: 'omit'}}]}, '0.001000'],
  ]) {
    const result = project(query, JSON.stringify(data));
    assert.ok(result.includes(key) && !result.includes('omit'));
    if (query === video) assert.equal(JSON.parse(result).data.video_list[0].video_signature, signature);
  }
});

test('跨户、上游畸形或超限响应不交付，业务错误只保留错误码和退避时间', () => {
  const checked = validateQuery(account);
  for (const value of ['{}', 'x', '{"code":0,"data":[{"id":1}]}', '{"code":0,"data":null}',
    '{"code":1.5}', '{"code":0,"data":{"list":[{"id":1,"advertiser_id":2}]}}', ' '.repeat(4 * 1024 * 1024 + 1)]) {
    assert.throws(() => projectResponse(value, checked), {status: 502});
  }
  const result = projectResponse('{"code":40110,"data":{"extra":1},"message":"omit"}', checked);
  assert.equal(result.retryAfter, 3);
  assert.deepEqual(JSON.parse(result.json), {code: 40110, data: null});
});

test('兼容模式读取须名单与目录交集，上传依赖当前目录，旧任务名单不能单独授权', async t => {
  const root = await temporary(t);
  const access = materialAccess(policy, root);
  const deny = materialAccess(disabled, root);
  await assert.rejects(deny.authorizeRead(advertiser_id), {status: 403});
  await assert.rejects(deny.authorize(other, job), {status: 503});
  await assert.rejects(access.authorizeRead(advertiser_id), {status: 503});
  await publish(root, 'orgalpha', [advertiser_id]);
  await assert.rejects(deny.authorize(other, job), {status: 403});
  await assert.rejects(access.authorize(other, job), {status: 403});
  await publish(root, 'orgalpha', [advertiser_id, other]);
  assert.equal(await access.authorizeRead(advertiser_id), true);
  assert.equal(await access.authorize(other, job), true);
  await assert.rejects(access.authorizeRead(other), {status: 403});
  assert.equal(await access.authorize(other, '2'), true);
  await assert.rejects(access.authorize(other, '0'), {status: 403});
  await publish(root, 'orgalpha', [other]);
  await assert.rejects(access.authorize(advertiser_id, job), {status: 403});
  await assert.rejects(access.authorizeRead(advertiser_id), {status: 403});
  await recordFailure(root, 'orgalpha', 'incomplete');
  await assert.rejects(access.authorize(other, job), {status: 503});
  await publish(root, 'orgbravo', [advertiser_id, other]);
  await assert.rejects(access.authorizeRead(advertiser_id), {status: 503});
  await publish(root, 'orgalpha', [other]);
  await writeFile(join(root, 'accounts.json'), '{}');
  await assert.rejects(access.authorize(other, job), {status: 503});
  for (const rules of [{}, {...policy, other: []}, {...policy, readAccountIds: ['2', 2]}, {...policy, readAccountIds: ['*']}, {...policy, jobIds: ['*']}]) {
    assert.throws(() => materialAccess(rules, root), {status: 503});
  }
});

test('已授权的查询在真实授权套接字缺失时安全失败，无平台访问', async t => {
  const root = await temporary(t);
  await publish(root, 'orgalpha', [advertiser_id]);
  const {authorizeRead} = materialAccess(policy, root);
  const getToken = async () => (await readProjection(join(root, 'absent.sock'), appId)).access_token;
  await assert.rejects(readMaterial(config, {authorizeRead, getToken, signal: AbortSignal.timeout(3000)}), {status: 503});
});

test('真实回环 HTTP 严格鉴权，状态仅暴露布尔值，禁止混用路径与方法', async t => {
  const {send, directory} = await listen(t, policy);
  const ok = await send('GET', '/status');
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, {code: 0, data: {directoryReady: true, readEnabled: true, uploadEnabled: true}});
  assert.equal(ok.headers['cache-control'], 'no-store');
  await recordFailure(directory, 'orgalpha', 'revoked');
  assert.deepEqual((await send('GET', '/status')).body.data, {directoryReady:false, readEnabled:false, uploadEnabled:false});
  assert.equal((await send('POST', '/query', JSON.stringify(account))).status, 503);
  assert.equal((await send('GET', '/status', undefined, {Authorization: 'invalid'})).status, 401);
  assert.equal((await send('GET', '/status', undefined, {Authorization: ['Bearer ' + client, 'Bearer ' + client]})).status, 401);
  assert.equal((await send('GET', '/query')).status, 405);
  assert.equal((await send('GET', '/status?tenant=orgbravo')).status, 404);
  assert.equal((await send('GET', '/uploads/../../status')).status, 404);
  assert.equal((await send('GET', '/upload')).status, 405);
});

test('真实 HTTP 拒绝重复键、非 JSON、过大请求、未授权读取、目录外上传及文件摘要不符，回执走实际 SQLite', async t => {
  const {send} = await listen(t, disabled);
  assert.equal((await send('POST', '/query', JSON.stringify(account))).status, 403);
  assert.equal((await send('POST', '/query', '{"route":"","\\u0072oute":"","params":{}}')).status, 400);
  assert.equal((await send('POST', '/query', 'x'.repeat(32769))).status, 413);
  assert.equal((await send('POST', '/query', '{}', {'Content-Type': 'text/plain'})).status, 415);
  const headers = {'X-Request-Id': 'video-test', 'X-Job-Id': job, 'X-Advertiser-Id': advertiser_id,
    'X-File-Md5': '0'.repeat(32), 'X-File-Name': 'test.mp4', 'Content-Type': 'video/mp4', 'Content-Length': '1'};
  assert.equal((await send('POST', '/upload', 'x', {...headers, Authorization: 'invalid'})).status, 401);
  assert.equal((await send('POST', '/upload', 'x', {...headers, 'X-Advertiser-Id': other})).status, 403);
  assert.equal((await send('POST', '/upload', 'x', headers)).status, 400);
  const receipt = await send('GET', '/uploads/video-test');
  assert.equal(receipt.status, 404);
  assert.equal(receipt.body.data.status, 'FAILED');
});

test('回环并发执行真实状态请求，超额返回 429 和 Retry-After', async t => {
  const {send} = await listen(t, disabled);
  const results = await Promise.all(Array.from({length: 16}, () => send('GET', '/status')));
  assert.ok(results.some(row => row.status === 200));
  assert.ok(results.some(row => row.status === 429 && Number(row.headers['retry-after']) > 0));
  assert.ok(results.every(row => [200, 429].includes(row.status)));
});

test('项目读端禁止写入和取上传凭据，任务端不能查报表，任务编号或审批过期均不得写入', async t => {
  const worker = randomBytes(32).toString('hex');
  const {send} = await listen(t, null, {reader: client, worker});
  const auth = {Authorization: 'Bearer ' + worker};
  const headers = {'X-Request-Id': 'dd-video-' + job, 'X-Job-Id': job, 'X-Advertiser-Id': advertiser_id,
    'X-File-Md5': createHash('md5').update('x').digest('hex'), 'X-File-Name': 'test.mp4',
    'X-Media-Id': '1', 'X-Media-Version': 'first', 'X-Approval-Sha256': '3'.repeat(64),
    'X-Approval-Expires-At': String(Date.now() - 10_000), 'Content-Type': 'video/mp4', 'Content-Length': '1'};
  assert.equal((await send('POST', '/upload', 'x', headers)).status, 403);
  assert.equal((await send('GET', '/uploads/dd-video-' + job)).status, 403);
  assert.equal((await send('POST', '/query', JSON.stringify(report), auth)).status, 403);
  assert.equal((await send('POST', '/upload', 'x', {...headers, ...auth, 'X-Job-Id':'2',
    'X-Approval-Expires-At':String(Date.now()+60_000)})).status, 403);
  assert.equal((await send('POST', '/upload', 'x', {...headers, ...auth})).status, 403);
  assert.equal((await send('GET', '/uploads/dd-video-' + job, undefined, auth)).status, 404);
});
