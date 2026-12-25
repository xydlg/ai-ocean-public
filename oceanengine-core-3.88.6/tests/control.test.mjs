import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp, rm, writeFile, rename, realpath} from 'node:fs/promises';
import {request} from 'node:http';
import {createServer} from 'node:net';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {loadRuntime} from '../api/orgbravo-runtime.mjs';
import {checkAction, controlPolicy, readAccounts} from '../api/control-policy.mjs';
import {authorizeRequest, bindEvidence, createControlService} from '../api/control.mjs';

const runtime = await loadRuntime();
const {oceanPaths: p, oceanLogPaths: log} = runtime;
const id = '9007199254740993123', other = '123456789';
const policy = {collectionAccountIds: [id], controlAccountIds: [], actions: [], maxBudgetFen: 0, maxBidFen: 0};
const denied = {status: 403};
const page = {page: 1, page_size: 100};

test('按户读取只允许既有业务路径，批量消耗中一个越界户也会阻止请求', () => {
  const single = {advertiser_id: id};
  const read = (path, params) => readAccounts(runtime, policy, path, params);
  const range = {start_time: '2026-12-15 00:00:00', end_time: '2026-12-15 23:59:59'};
  for (const path of [p.grants, p.enterprise, p.customer, p.advertiser, p.identity, 'v3.0/project/create/']) {
    assert.throws(() => read(path, single), denied);
  }
  const cost = {start_date: '2026-12-15', end_date: '2026-12-15', ...page};
  assert.deepEqual(read(p.costs, {...cost, account_ids: '[' + id + ']'}), [id]);
  assert.throws(() => read(p.costs, {...cost, account_ids: '[' + id + ',' + other + ']'}), denied);
  assert.throws(() => read(p.costs, {...cost, account_ids: '[' + id + ',' + id + ']'}));
  for (const [path, params] of [
    [p.standard, page], [p.marketing, page], [p.parents, page], [p.tools, {project_ids: '[123]'}],
    [p.awemes, {...page, filtering: {auth_status: ['AUTHRIZED']}}],
    [p.rooms, {...page, ...range, filtering: {aweme_ids: ['abc']}}],
    [p.audience, {page_info: page, filtering: '{"project_id":123,"first_status":"ALL_INCLUDE_DELETED"}'}],
    [p.report, {...page, ...range, data_topic: 'STD_BASIC_DATA', filters: [], metrics: ['stat_cost'],
      dimensions: ['stat_time_day'], order_by: [{field: 'stat_cost', type: 'DESC'}]}],
    [p.reportConfig, {data_topics: ['STD_MATERIAL_DATA']}], [log.list, {...range, ...page}],
    [log.detail, {second_log_id: '123'}],
  ]) {
    assert.deepEqual(read(path, {...single, ...params}), [id]);
    assert.throws(() => read(path, {...params, advertiser_id: other}), denied);
    assert.throws(() => read(path, {...params, ...single, access_token: 'invalid'}));
  }
});

test('调控需要单独开通，户号、动作、金额上限和原始证据同时约束一次请求', () => {
  const input = {...policy, controlAccountIds: [id], actions: ['disable', 'budgetFen'], maxBudgetFen: 50000};
  const approved = controlPolicy(runtime, input);
  assert.throws(() => controlPolicy(runtime, {...input, actions: ['create']}));
  assert.throws(() => controlPolicy(runtime, {...input, controlAccountIds: [other]}));
  assert.throws(() => controlPolicy(runtime, {...input, secret: 'unexpected'}));
  checkAction(approved, {accountId: id, budgetFen: 50000});
  for (const change of [{budgetFen: 50001}, {enabled: true}, {enabled: false, rate: 21}, {bidFen: 20}]) {
    assert.throws(() => checkAction(approved, {accountId: id, ...change}), denied);
  }
  const command = {accountId: id, edition: 'standard', id: '22', projectId: '22', layer: 'project', enabled: false};
  const before = {projectId: '22', enabled: true, parentEnabled: null, related: []};
  const evidence = {awemeId: 'room_12', before, layers: ['project'], source: 'manual', confirmParentId: null};
  const body = {requestId: '12', command, step: 1, evidence};
  const call = (enabled, op) => authorizeRequest(runtime, approved, enabled, 'POST', '/control', op);
  assert.throws(() => call(false, body), denied);
  assert.equal(call(true, body).type, 'control');
  assert.throws(() => call(true, {...body, step: 2}));
  assert.throws(() => call(true, {...body, evidence: {...evidence, source: 'safety'}}));
  assert.deepEqual(bindEvidence(command, evidence), bindEvidence(command, Object.fromEntries(Object.entries(evidence).reverse())));
  assert.notDeepEqual(bindEvidence(command, evidence), bindEvidence(command, {...evidence, awemeId: 'another'}));
});

test('真实投影进程和业务套接字跨两次换发只传代次与到期时间，授权异常时停止服务', async t => {
  const folder = await realpath(await mkdtemp('/tmp/oe-control-'));
  const socketPath = join(folder, 'delivery.sock'), appId = runtime.orgbravoAppId;
  const api = join(folder, 'api.sock');
  const children = [];
  const projection = createServer(channel => {
    const child = spawn('python3', ['-ISB', 'deploy/project_grant.py', 'orgbravo', 'core'], {
      env: {...process.env, CREDENTIALS_DIRECTORY: folder, OE_APP_ID: appId, OE_TENANT: 'orgbravo'},
      stdio: [channel, channel, 'inherit'],
    });
    children.push(once(child, 'exit'));
    channel.destroy();
  });
  const listener = createControlService({runtime, appId, policy, socketPath});
  t.after(async () => {
    await Promise.all([listener, projection].map(s => new Promise(resolve => s.close(resolve))));
    await Promise.all(children);
    await rm(folder, {recursive: true, force: true});
  });
  projection.listen(socketPath);
  listener.listen(api);
  await Promise.all([once(projection, 'listening'), once(listener, 'listening')]);
  const status = async () => {
    const req = request({socketPath: api, path: '/status', signal: AbortSignal.timeout(5000), agent: false});
    const reply = once(req, 'response');
    req.end();
    const [res] = await reply;
    const data = JSON.parse(await runtime.readBounded(res, 4096));
    return {code: res.statusCode, data};
  };
  const install = async record => {
    await writeFile(join(folder, 'new'), JSON.stringify(record), {mode: 0o600});
    await rename(join(folder, 'new'), join(folder, 'source'));
  };
  let previous;
  for (let i = 0; i < 3; i++) {
    const token = randomBytes(24).toString('hex');
    const expiresAt = Date.now() + 600000 + i * 60000;
    await install({app_id: appId, access_token: token, access_token_expires_at: expiresAt});
    const result = await status();
    assert.equal(result.code, 200);
    assert.deepEqual(Object.keys(result.data).sort(), ['data', 'expiresAt', 'revision']);
    assert.equal(result.data.expiresAt, expiresAt);
    assert.deepEqual(result.data.data, {ready: true, actions: [], controlAccountIds: [], maxBudgetFen: 0, maxBidFen: 0});
    assert.ok(!JSON.stringify(result).includes(token));
    assert.notEqual(result.data.revision, previous);
    previous = result.data.revision;
    assert.deepEqual(await status(), result);
  }
  await install({});
  assert.deepEqual(await status(), {code: 503, data: {kind: 'unavailable', code: null}});
  assert.deepEqual((await Promise.all(children)).map(([code]) => code), [0, 0, 0, 0, 0, 0, 1]);
});
