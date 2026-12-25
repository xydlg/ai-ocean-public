import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {chmod, mkdtemp, rm} from 'node:fs/promises';
import {createServer as httpServer} from 'node:http';
import {createServer as unixServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {controlRoutes, createLoopbackWriter, createOrgbravoWriter} from '../src/orgbravo/writer.mjs';
import {orgbravoAppId as appId} from '../src/orgbravo/spi-protocol.mjs';

const accountId = '9223372036854775807';
const projectId = '9223372036854775806';
const unit = '9223372036854775805';
const task = '9223372036854775804';
const enable = {accountId, projectId, edition: 'marketing', id: unit, enabled: true, layer: 'promotion'};
const pauseTask = {accountId, projectId, edition: 'task', id: task, enabled: false, layer: 'task'};
const percent = {accountId, projectId, edition: 'task', id: task, rate: 30, layer: 'task'};
const editPath = '/open_api/v3.0/oc_project/tools_audience/update/';
const projectEdit = '/open_api/v3.0/std_project/update/';
const unitBudget = '/open_api/v3.0/promotion/budget/update/';
const unitBid = '/open_api/v3.0/promotion/bid/update/';
const standard = {accountId, projectId, edition: 'standard', id: projectId, layer: 'project'};
const marketing = {accountId, projectId, edition: 'marketing', id: unit, layer: 'promotion'};
const premium = {accountId, projectId, edition: 'task', id: task, layer: 'task'};
const day = {budgetFen: 32901, budgetMode: 'BUDGET_MODE_DAY'};
const total = {budgetFen: 102000, budgetMode: 'BUDGET_MODE_TOTAL'};
const fixed = {budgetFen: 52050, budgetMode: 'BUDGET_MODE_SET'};
const cpa = {bidFen: 48729, bidField: 'cpa_bid'};
const manual = {bidFen: 105, bidField: 'bid'};
const paths = new Map([
  ['/open_api/v3.0/project/status/update/', ['project', projectId]],
  ['/open_api/v3.0/promotion/status/update/', ['promotion', unit]],
  ['/open_api/v3.0/oc_project/tools_audience/status/update/', ['schedule', task]],
  [editPath, ['taskEdit', task]],
  [projectEdit, ['standardEdit', projectId]],
  [unitBudget, ['promotionBudget', unit]],
  [unitBid, ['promotionBid', unit]],
]);
const raw = JSON.rawJSON;
const envelope = data => JSON.stringify({code: 0, request_id: 'trace-1', message: 'OK', data});
const grant = token => ({app_id: raw(appId), access_token: token, access_token_expires_at: Date.now() + 60_000});

async function local(t) {
  const folder = await mkdtemp(join(tmpdir(), 'tdw-'));
  t.after(() => rm(folder, {recursive: true, force: true}));
  const db = new DatabaseSync(join(folder, 'actions.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE actions (id TEXT, status TEXT, path TEXT)');
  const insert = db.prepare('INSERT INTO actions VALUES (?,?,?)');
  const rows = db.prepare('SELECT id,status,path FROM actions ORDER BY rowid');
  db.exec('CREATE TABLE premium (id TEXT PRIMARY KEY, mode TEXT, rate INTEGER, budget INTEGER, enabled INTEGER) STRICT');
  db.prepare('INSERT INTO premium VALUES (?, ?, ?, ?, ?)').run(task, 'RATIO', 20, 65000, 0);
  const changeRate = db.prepare("UPDATE premium SET rate=? WHERE id=? AND mode='RATIO'");
  const readTask = db.prepare('SELECT *,37500 + 375 * rate AS bidFen FROM premium WHERE id=?');
  const token = randomBytes(24).toString('hex');
  const state = {
    grants: 0, calls: 0, projection: JSON.stringify(grant(token)), reply: null,
    rows: () => rows.all().map(row => ({...row})),
    premium: () => ({...readTask.get(task)}),
  };
  const sockets = new Set();
  const broker = unixServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {}).once('close', () => sockets.delete(socket));
    state.grants++;
    if (state.projection !== null) socket.end(state.projection);
  });
  const unexpected = [];
  const api = httpServer(async (request, response) => {
    state.calls++;
    try {
      assert.equal(request.method, 'POST');
      assert.ok(request.headers['access-token'] === token);
      assert.equal(request.headers['content-type'], 'application/json');
      assert.equal(request.headers['accept-encoding'], 'identity');
      assert.ok(paths.has(request.url));
      const [key, id] = paths.get(request.url);
      let body = '';
      for await (const chunk of request) body += chunk;
      assert.ok(!body.includes(token));
      assert.equal(Number(request.headers['content-length']), Buffer.byteLength(body));
      const wire = JSON.parse(body, (_, value, context) => typeof value === 'number' ? raw(context.source) : value);
      response.setHeader('Content-Type', 'application/json');
      if (key === 'taskEdit' && wire.delivery_setting?.cpa_bid_rate) {
        const rate = Number(wire.delivery_setting.cpa_bid_rate.rawJSON);
        assert.ok(Number.isSafeInteger(rate) && rate >= 5 && rate <= 50);
        assert.deepEqual(wire, {advertiser_id: raw(accountId), schedule_id: raw(id), delivery_setting: {cpa_bid_rate: raw(String(rate))}});
        if (state.reply) return state.reply(response);
        assert.equal(changeRate.run(rate, id).changes, 1);
        insert.run(id, String(rate), request.url);
        if (state.disconnect) return response.destroy();
        return response.end(envelope({}));
      }
      if (['taskEdit', 'standardEdit', 'promotionBudget', 'promotionBid'].includes(key)) {
        if (state.reply) return state.reply(response);
        insert.run(id, body, request.url);
        if (state.disconnect) return response.destroy();
        if (key === 'taskEdit') return response.end(envelope({}));
        if (key === 'standardEdit') return response.end(envelope({project_id: raw(id), error_keywords_list: []}));
        return response.end(envelope({promotion_ids: [raw(id)], errors: []}));
      }
      const status = wire.data[0].opt_status;
      assert.ok(['ENABLE', 'DISABLE'].includes(status));
      const target = key === 'schedule' ? {schedule_ids: [raw(id)]} : {[key + '_id']: raw(id)};
      assert.deepEqual(wire, {advertiser_id: raw(accountId), data: [{...target, opt_status: status}]});
      if (state.reply) return state.reply(response);
      insert.run(id, status, request.url);
      if (state.disconnect) return response.destroy();
      response.end(envelope({[key + '_ids']: [raw(id)], [key === 'schedule' ? 'error_list' : 'errors']: []}));
    } catch (error) {
      unexpected.push(error);
      response.destroy();
    }
  });
  t.after(async () => {
    api.closeAllConnections();
    for (const socket of sockets) socket.destroy();
    await Promise.all([api, broker].map(server => new Promise(resolve => server.close(resolve))));
    assert.deepEqual(unexpected, []);
  });
  const socketPath = join(folder, 'g.sock');
  for (const [server, ...args] of [[broker, socketPath], [api, 0, '127.0.0.1']]) {
    await new Promise((resolve, reject) => server.once('error', reject).listen(...args, resolve));
  }
  const options = {appId, socketPath, now: Date.now, port: api.address().port};
  const write = createLoopbackWriter(options);
  const send = input => write({signal: AbortSignal.timeout(10_000), ...input});
  const pending = error => {
    assert.match(error.message, /按原请求只读复核/u);
    assert.ok(!error.stack.includes(token) && !JSON.stringify(error).includes(token));
    return true;
  };
  return {state, send, pending, folder, options, token};
}

test('每次只更新一个对象，单元、父项目和定向溢价任务保留相邻的完整 int64 数字', async t => {
  const {state, send} = await local(t);
  const commands = [enable, {...enable, layer: 'project'}, {...enable, enabled: false}, pauseTask, {...pauseTask, enabled: true}];
  for (const input of commands) assert.deepEqual(await send(input), {ok: true});
  assert.equal(state.calls, 5);
  assert.equal(state.grants, 5);
  assert.deepEqual(state.rows(), [
    {id: unit, status: 'ENABLE', path: '/open_api/v3.0/promotion/status/update/'},
    {id: projectId, status: 'ENABLE', path: '/open_api/v3.0/project/status/update/'},
    {id: unit, status: 'DISABLE', path: '/open_api/v3.0/promotion/status/update/'},
    {id: task, status: 'DISABLE', path: '/open_api/v3.0/oc_project/tools_audience/status/update/'},
    {id: task, status: 'ENABLE', path: '/open_api/v3.0/oc_project/tools_audience/status/update/'},
  ]);
});

test('智擎项目的开关仅提交项目本身，完整 ID 与回执一致', async t => {
  const {state, send} = await local(t);
  for (const enabled of [true, false]) assert.deepEqual(await send({...standard, enabled}), {ok: true});
  assert.deepEqual(state.rows(), ['ENABLE', 'DISABLE'].map(status =>
    ({id: projectId, status, path: '/open_api/v3.0/project/status/update/'})));
});

test('调控权限覆盖全部写入路径，金额按原对象的预算模式或出价字段单独提交', async t => {
  const {state, send} = await local(t);
  assert.deepEqual(new Set(Object.values(controlRoutes).map(route => '/open_api/v3.0/' + route + '/')), new Set(paths.keys()));
  const project = fields => ({project_id: raw(projectId), ...fields});
  const promotion = fields => ({data: [{promotion_id: raw(unit), ...fields}]});
  const schedule = fields => ({schedule_id: raw(task), ...fields});
  const daily = {budget_mode: day.budgetMode, budget: raw('329.01')};
  const overall = {budget_mode: total.budgetMode, budget: raw('1020.00')};
  const samples = [
    [standard, day, projectEdit, project(daily)],
    [marketing, total, unitBudget, promotion(overall)],
    [premium, fixed, editPath, schedule({budget_mode: fixed.budgetMode, budget: raw('520.50')})],
    [standard, cpa, projectEdit, project({cpa_bid: raw('487.29')})],
    [marketing, manual, unitBid, promotion({bid: raw('1.05')})],
    [premium, cpa, editPath, schedule({delivery_setting: {cpa_bid: raw('487.29')}})],
    [standard, manual, projectEdit, project({bid: raw('1.05')})],
    [marketing, day, unitBudget, promotion(daily)],
    [marketing, cpa, unitBid, promotion({bid: raw('487.29')})],
    [standard, total, projectEdit, project(overall)],
  ];
  for (const [target, action] of samples) assert.deepEqual(await send({...target, ...action}), {ok: true});
  assert.deepEqual(state.rows(), samples.map(([{id}, , path, payload]) =>
    ({id, path, status: JSON.stringify({advertiser_id: raw(accountId), ...payload})})));
  assert.equal(state.grants, samples.length);
});

test('金额指令拒绝缺失模式、跨层级、无效分值和混合写入', async t => {
  const {state, send} = await local(t);
  for (const target of [standard, marketing, premium]) {
    for (const amount of [0, -1, 1.5, '300', null, Infinity, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(send({...target, ...cpa, bidFen: amount}), TypeError);
      await assert.rejects(send({...target, ...day, budgetFen: amount}), TypeError);
    }
    for (const fields of [{bidFen: cpa.bidFen}, {budgetFen: day.budgetFen}, {...day, budgetMode: 'BUDGET_MODE_INFINITE'},
      {...day, ...cpa}, {...cpa, bidField: 'deep_bid'}, {...cpa, enabled: false}, {...cpa, rate: 5}, {...day, enabled: true},
      {...cpa, budgetMode: 'BUDGET_MODE_DAY'}, {...day, bidField: 'bid'}, {...cpa, name: '换名'}]) {
      await assert.rejects(send({...target, ...fields}), TypeError);
    }
  }
  for (const input of [{...standard, ...cpa, id: unit}, {...standard, ...fixed}, {...standard, ...day, layer: 'promotion'},
    {...marketing, ...day, layer: 'project'}, {...marketing, ...cpa, layer: 'project'}, {...marketing, ...fixed},
    {...premium, ...manual}, {...premium, ...day}, {...premium, ...fixed, budgetFen: 9999}]) {
    await assert.rejects(send(input), TypeError);
  }
  assert.equal(state.calls, 0);
  assert.equal(state.grants, 0);
});

test('智擎项目编辑接受本项目的空关键词错误列表，错 ID 和异常列表仍待核', async t => {
  const {state, send, pending} = await local(t);
  const accepted = {project_id: raw(projectId), error_keywords_list: null};
  state.reply = response => response.end(envelope(accepted));
  for (const action of [day, cpa]) assert.deepEqual(await send({...standard, ...action}), {ok: true});
  const invalid = [
    {...accepted, project_id: raw(unit)}, {error_keywords_list: null},
    ...[false, 0, '', {}, [null], [{error_code: 1}]].map(error_keywords_list => ({...accepted, error_keywords_list})),
  ];
  for (const data of invalid) {
    state.reply = response => response.end(envelope(data));
    await assert.rejects(send({...standard, ...day}), pending);
  }
  state.reply = response => response.end(envelope({project_ids: [raw(projectId)], errors: null}));
  await assert.rejects(send({...standard, enabled: true}), pending);
  assert.equal(state.calls, invalid.length + 3);
});

test('单任务启停允许仅返回空错误列表的 OK 回执，矛盾、错 ID 和缺字段仍待核', async t => {
  const {state, send, pending} = await local(t);
  const accepted = {error_list: []};
  state.reply = response => response.end(envelope(accepted));
  for (const enabled of [false, true]) assert.deepEqual(await send({...pauseTask, enabled}), {ok: true});
  const invalid = [
    {}, {error_list: null}, {error_list: {}}, {...accepted, schedule_ids: []},
    {...accepted, schedule_ids: [raw(unit)]}, {...accepted, schedule_id: raw(task)},
    {...accepted, advertiser_id: raw(unit)}, {...accepted, errors: []},
    {error_list: [{schedule_id: raw(unit), error_message: '拒绝'}]},
    {schedule_ids: [raw(task)], error_list: [{schedule_id: raw(task), error_message: '拒绝'}]},
  ].map(envelope);
  invalid.push(JSON.stringify({code: 0, request_id: 'trace-1', data: accepted}),
    JSON.stringify({code: 0, request_id: 'trace-1', message: '失败', data: accepted}),
    JSON.stringify({code: 0, message: 'OK', data: accepted}),
    JSON.stringify({code: 50000, request_id: 'trace-1', message: 'OK', data: accepted}));
  for (const reply of invalid) {
    state.reply = response => response.end(reply);
    await assert.rejects(send(pauseTask), pending);
  }
  assert.equal(state.calls, invalid.length + 2);
});

test('金额回执核对项目、单元或任务 ID，已写入后断连不重发', async t => {
  const {state, send, pending} = await local(t);
  const samples = [
    [{...standard, ...day}, {}],
    [{...standard, ...cpa}, {project_id: raw(unit)}],
    [{...standard, ...manual}, {project_id: raw(projectId), error_keywords_list: [{error_code: 1}]}],
    [{...standard, ...day}, {project_id: raw(projectId), advertiser_id: raw(unit)}],
    [{...marketing, ...day}, {promotion_ids: [raw(projectId)]}],
    [{...marketing, ...cpa}, {promotion_ids: [raw(unit)], errors: [{promotion_id: raw(unit), error_message: '失败'}]}],
    [{...premium, ...cpa}, {schedule_id: raw(projectId)}],
    [{...premium, ...fixed}, {error_list: [{schedule_id: raw(task), error_message: '失败'}]}],
  ];
  for (const [input, data] of samples) {
    state.reply = response => response.end(envelope(data));
    await assert.rejects(send(input), pending);
  }
  state.reply = response => response.end(envelope({errors: [{promotion_id: raw(unit), error_message: '失败'}]}));
  assert.deepEqual(await send({...marketing, ...cpa}), {ok: false});
  state.reply = null;
  state.disconnect = true;
  for (const target of [standard, marketing, premium]) await assert.rejects(send({...target, ...cpa}), pending);
  assert.deepEqual(state.rows().map(row => row.id), [projectId, unit, task]);
  assert.equal(state.calls, samples.length + 4);
});

test('正式配置固定企业乙应用与交付路径，拒绝地址覆盖和回环使用正式套接字', async t => {
  const {options, state} = await local(t);
  const prod = {appId, socketPath: '/run/oe-delivery-orgbravo.sock', now: Date.now};
  assert.equal(typeof createOrgbravoWriter(prod), 'function');
  for (const change of [{appId: Number(appId)}, {appId: '9000000000000199'}, {appId: '1'}, {now: null},
    {socketPath: options.socketPath},
    {root: 'https://example.invalid/'}, {port: options.port}, {request: 'POST'}]) {
    assert.throws(() => createOrgbravoWriter({...prod, ...change}), TypeError);
  }
  for (const change of [{port: 0}, {port: '80'}, {port: 65536}, {socketPath: prod.socketPath}, {appId: '1'},
    {root: 'https://example.invalid/'}]) {
    assert.throws(() => createLoopbackWriter({...options, ...change}), TypeError);
  }
  assert.equal(state.grants, 0);
});

test('拒绝不完整 ID、跨版操作、范围外比例及额外字段，均不读取授权', async t => {
  const {state, send} = await local(t);
  for (const fields of [
    {accountId: 1}, {id: '01'}, {id: '1.0'}, {id: '1e3'}, {id: '9223372036854775808'}, {projectId: unit},
    {projectId: null}, {id: [unit]}, {enabled: 1}, {enabled: undefined}, {edition: 'standard', layer: 'project'},
    {layer: 'task'}, {edition: 'task'}, {layer: 'project', enabled: false}, {layer: 'delete'}, {signal: null},
    {company: 'other'}, {path: '/open_api/other/'}, {budget: 1}, {bid: 1}, {rate: 10}, {access_token: 'override'},
  ]) await assert.rejects(send({...enable, ...fields}), TypeError);
  for (const rate of [0, -1, 4, 51, 7.000000000000001, 10.25, '10', null, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(send({...percent, rate}), TypeError);
  }
  for (const change of [{enabled: true}, {budget: 100}, {cpa_bid: 375}, {deep_bid_rate: 30}, {setting_type: 'RATIO'},
    {audience_type: 'AGE'}, {source: 'managed'}, {layer: 'project'}, {edition: 'marketing'}]) {
    await assert.rejects(send({...percent, ...change}), TypeError);
  }
  assert.deepEqual(await send({...percent, signal: AbortSignal.abort()}), {ok: false});
  assert.deepEqual(await send({...enable, signal: AbortSignal.abort()}), {ok: false});
  assert.equal(state.grants, 0);
  assert.equal(state.calls, 0);
});

test('编辑任务只发送户号、原任务 ID 和整数百分数，回读保留预算、模式及开关', async t => {
  const {state, send} = await local(t);
  const original = state.premium();
  assert.deepEqual(original, {id: task, mode: 'RATIO', rate: 20, budget: 65000, enabled: 0, bidFen: 45000});
  const samples = [[30, 48750], [5, 39375], [50, 56250], [7, 40125], [20, 45000]];
  for (const [rate, bidFen] of samples) {
    assert.deepEqual(await send({...percent, rate}), {ok: true});
    assert.deepEqual(state.premium(), {...original, rate, bidFen});
  }
  assert.deepEqual(state.premium(), original);
  assert.deepEqual(state.rows(), samples.map(([rate]) => ({id: task, status: String(rate), path: editPath})));
  assert.equal(state.calls, samples.length);
  assert.equal(state.grants, samples.length);
});

test('调幅回执核对日志 ID、业务码和可选归属，结果不明时按原请求复核', async t => {
  const {state, send, pending, token} = await local(t);
  const replies = [
    envelope(null), envelope([]), envelope({schedule_id: raw(projectId)}), envelope({advertiser_id: raw(projectId)}),
    envelope({error_list: [{schedule_id: raw(task), error_message: token}]}), envelope({schedule_ids: [raw(task)]}),
    JSON.stringify({code: 0, data: {}, message: 'OK'}), JSON.stringify({request_id: 'log', code: 0, data: {}, message: token}),
    JSON.stringify({request_id: 'log', code: 50000, data: {}, message: token}),
  ];
  for (const reply of replies) {
    state.reply = response => response.end(reply);
    await assert.rejects(send(percent), pending);
  }
  state.reply = response => response.end(JSON.stringify({code: 0, request_id: 'log', data: {}}));
  assert.deepEqual(await send(percent), {ok: true});
  state.reply = response => response.end(envelope({advertiser_id: raw(accountId), schedule_id: raw(task)}));
  assert.deepEqual(await send(percent), {ok: true});
  state.reply = null;
  state.disconnect = true;
  await assert.rejects(send(percent), pending);
  assert.equal(state.premium().rate, 30);
  assert.deepEqual(state.rows(), [{id: task, status: '30', path: editPath}]);
  assert.equal(state.calls, replies.length + 3);
  assert.equal(state.grants, replies.length + 3);
});

test('交付授权的应用、有效期、唯一字段、大小、超时和目录权限在发送前核对', async t => {
  const {state, send, folder, token} = await local(t);
  const good = grant(token);
  for (const change of [{app_id: raw('2')}, {access_token_expires_at: Date.now() - 1}, {extra: true},
    {access_token: token + '\r\n'}, {access_token: 'A'.repeat(17_000)}]) {
    state.projection = JSON.stringify({...good, ...change});
    assert.deepEqual(await send(enable), {ok: false});
  }
  state.projection = '{"app_id":1,' + JSON.stringify(good).slice(1);
  assert.deepEqual(await send(enable), {ok: false});
  state.projection = null;
  assert.deepEqual(await send(enable), {ok: false});
  assert.equal(state.grants, 7);
  state.projection = JSON.stringify(good);
  await chmod(folder, 0o755);
  assert.deepEqual(await send(enable), {ok: false});
  assert.equal(state.grants, 7);
  assert.equal(state.calls, 0);
});

test('仅本 ID 的明确失败返回拒绝结果，错误内容不外传', async t => {
  const {state, send, token} = await local(t);
  for (const [input, key, id] of [[enable, 'promotion', unit], [{...enable, layer: 'project'}, 'project', projectId],
    [pauseTask, 'schedule', task]]) {
    state.reply = response => response.end(envelope({
      [key === 'schedule' ? 'error_list' : 'errors']: [{[key + '_id']: raw(id), error_message: token}],
    }));
    assert.deepEqual(await send(input), {ok: false});
  }
  assert.equal(state.calls, 3);
});

test('缺失、冲突、越界及业务码不明的回执均待核，保留相邻 ID 的差异', async t => {
  const {state, send, pending, token} = await local(t);
  const success = {promotion_ids: [raw(unit)]};
  const wrong = {promotion_id: raw(projectId), error_message: token};
  const good = envelope(success);
  const replies = [
    envelope({}), envelope({promotion_ids: []}), envelope({promotion_ids: [raw(projectId)]}),
    envelope({promotion_ids: [raw(unit), raw(unit)]}), envelope({schedule_ids: [raw(unit)]}),
    envelope({...success, errors: [wrong]}), envelope({...success, errors: null}), envelope({errors: [wrong]}),
    envelope({...success, advertiser_id: raw(projectId)}), envelope({...success, error_list: []}),
    '{"code":1,' + good.slice(1), good.replace('"code":0', '"code":"0"'),
    JSON.stringify({code: 0, data: success}), JSON.stringify({code: 0, request_id: 1000, data: success}),
    JSON.stringify({code: 50000, request_id: 'test', message: token, data: success}),
    JSON.stringify({code: 0, request_id: 'test', data: success, advertiser_id: raw(projectId)}), token,
  ];
  for (const reply of replies) {
    state.reply = response => response.end(reply);
    await assert.rejects(send(enable), pending);
  }
  assert.equal(state.calls, replies.length);
  assert.equal(state.grants, replies.length);
});

test('提交成功后连接中断只留下单条记录，重定向、超量响应和中途撤销均不重发', async t => {
  const {state, send, pending} = await local(t);
  state.disconnect = true;
  await assert.rejects(send(pauseTask), pending);
  assert.deepEqual(state.rows(), [{id: task, status: 'DISABLE', path: '/open_api/v3.0/oc_project/tools_audience/status/update/'}]);
  state.reply = response => response.writeHead(307, {Location: '/open_api/v3.0/promotion/status/update/'}).end();
  await assert.rejects(send(enable), pending);
  state.reply = response => response.end('x'.repeat(70_000));
  await assert.rejects(send(pauseTask), pending);
  state.reply = response => {
    response.write('x'.repeat(33_000));
    response.end('x'.repeat(33_000));
  };
  await assert.rejects(send(enable), pending);
  const controller = new AbortController();
  state.reply = response => {
    response.flushHeaders();
    controller.abort();
  };
  await assert.rejects(send({...pauseTask, signal: controller.signal}), pending);
  assert.equal(state.calls, 5);
  assert.equal(state.grants, 5);
});

test('在途授权到期后中止响应并保留待核，排队期间撤销的指令不发送', async t => {
  const {state, send, pending, token} = await local(t);
  const received = Promise.withResolvers();
  state.projection = JSON.stringify({...grant(token), access_token_expires_at: Date.now() + 1_000});
  state.reply = response => {
    response.flushHeaders();
    received.resolve();
  };
  const first = assert.rejects(send(enable), pending);
  await received.promise;
  const controller = new AbortController();
  const second = send({...enable, signal: controller.signal});
  controller.abort();
  assert.deepEqual(await second, {ok: false});
  await first;
  assert.equal(state.calls, 1);
  assert.equal(state.grants, 1);
});

test('业务及 HTTP 限流暂停所有写入路径，窗口结束后仅发送新指令', async t => {
  const {state, send, pending} = await local(t);
  state.reply = response => response.writeHead(429, {'Retry-After': '1'}).end();
  await assert.rejects(send(enable), pending);
  assert.deepEqual(await send(pauseTask), {ok: false});
  assert.equal(state.calls, 1);
  await delay(1100);
  assert.equal(state.calls, 1);
  state.reply = response => response.end(JSON.stringify({code: 40100, message: '限制请求'}));
  await assert.rejects(send(pauseTask), pending);
  assert.deepEqual(await send(enable), {ok: false});
  assert.equal(state.calls, 2);
  assert.equal(state.grants, 2);
});
