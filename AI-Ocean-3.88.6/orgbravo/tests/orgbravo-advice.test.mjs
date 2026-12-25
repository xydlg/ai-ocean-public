import assert from 'node:assert/strict';
import {createHmac, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createChatGPT} from '../src/dashboard/chatgpt.mjs';
import {resource, shareScope} from '../src/dashboard/chatgpt-protocol.mjs';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {startClient} from '../src/orgbravo/client.mjs';

const begin = Date.UTC(2026, 11, 11, 4);
const [roomId, anchorId, accountId, project, unit, parent, task, material, otherAccountId] =
  Array.from({length: 9}, (_, i) => '8880000000000000000000000000000' + i);
const awemeId = 'synthetic-broadcaster';
const model = 'synthetic-readonly';
const goal = '目标实单成本 22.50 元/单，目标出单量 70 单。';
const input = {roomId, accountIds: [accountId], goal, model};
const monitor = {...input, action: 'start', durationMinutes: 60};
const line = (alias, action) => ({alias, action, reason: '当日消耗为 500 分。', recheck: '下一轮核对当日展示数。'});
const valid = [line('溢价任务1', 'wait'), line('标准单元1', 'pause'), line('智擎项目1', 'enable')];

function snapshot(at, detail, linked) {
  const room = {roomId, anchorId, awemeId, name: '合成主播', accountIds: [accountId], status: 'LIVING',
    startedAt: begin - 600_000, observedAt: at, endedAt: null, orderCount: 2, ordersAt: at, sessionSpendFen: 1800, partial: false};
  const account = {accountId, name: '合成账户', awemes: linked ? [{awemeId}] : [], detail,
    costFen: 7500, costAt: at, detailOmitted: !detail, detailAt: at, stale: false};
  return {company: 'orgbravo', version: '2.0', asOf: at, rooms: [room], accounts: [account], watch: [],
    health: {directoryReady: true, directoryAt: at, ordersEnabled: true}};
}

function legacyRecord(directory, token, centerUrl) {
  const mac = (key, value) => createHmac('sha256', key).update(JSON.stringify(value)).digest('hex');
  const scope = mac(token, ['orgbravo', '2.0', 'personal', new URL(centerUrl).href]);
  const anchor = mac(scope, ['anchor', anchorId, awemeId]);
  const access = mac(scope, ['history', anchor, roomId, begin - 600_000, [accountId]]);
  const db = openPrivateDb(directory, 'personal.sqlite');
  try {
    db.exec('CREATE TABLE personal_history (access TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL, ' +
      'orderCount INTEGER, sessionSpendFen INTEGER, partial INTEGER NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(access, at)) STRICT');
    db.prepare('INSERT INTO personal_history VALUES(?,?,?,?,?,?,?)').run(access, begin - 5000, '旧版正文', 1, 300, 0, 'legacy');
  } finally { db.close(); }
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'orgbravo-advice-'));
  const token = randomUUID(), access = randomUUID();
  const measures = {awemeId, spendFen: 500, shows: 120, clicks: 3, paid: 0, bidFen: 200, budgetFen: 5000};
  const detail = {partial: false,
    standard: [{...measures, name: '合成项目', id: project, projectId: project, enabled: false}],
    marketing: [{...measures, id: unit, projectId: parent, enabled: true, parentEnabled: true}],
    tasks: [{...measures, id: task, projectId: project, rate: 25, enabled: null}],
    materials: [{...measures, id: material, edition: 'marketing', adId: unit, projectId: parent}]};
  const env = {at: begin, detail, linked: true, requests: [], reads: [], answer: {text: '请复核消耗。', advice: valid}};
  const now = () => env.at;
  const failures = [];
  async function serve(req, res) {
    if (req.url === '/api/state') {
      assert.equal(req.method, 'GET');
      assert.equal(req.headers.authorization, 'Bearer ' + token);
      const scope = req.headers['x-orgbravo-detail'];
      assert.ok(['summary', accountId, otherAccountId].includes(scope));
      env.reads.push(scope);
      const pending = env.nextState;
      env.nextState = null;
      const state = snapshot(env.at, scope === accountId ? detail : null, env.linked && !(env.revokeDetail && scope === accountId));
      if (env.ended) Object.assign(state.rooms[0], {status: 'END', endedAt: env.at});
      pending?.started?.resolve();
      if (pending?.wait) await pending.wait;
      if (pending?.status) return res.writeHead(pending.status, {'Content-Type': 'application/json'})
        .end(JSON.stringify({error: 'synthetic-private'}));
      return res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(state));
    }
    assert.equal(req.url, '/responses');
    assert.equal(req.method, 'POST');
    assert.equal(req.headers.authorization, 'Bearer ' + access);
    let body = '';
    for await (const chunk of req) body += chunk;
    for (const value of [token, access, roomId, anchorId, accountId, project, unit, parent, task, material,
      awemeId, '合成主播', '合成账户', '合成项目']) assert.ok(!body.includes(value));
    const request = JSON.parse(body);
    assert.equal(request.store, false);
    assert.match(request.instructions, /advice.*智擎项目.*标准单元.*定向溢价任务/u);
    env.requests.push(JSON.parse(request.input[0].content));
    if (env.waitForReply) await env.waitForReply;
    if (env.disconnect) return res.destroy();
    if (env.status) return res.writeHead(env.status, {'Content-Type': 'application/json'})
      .end(JSON.stringify({error: {message: 'synthetic-private', code: 'untrusted_code'}}));
    const events = env.events ?? [{type: 'response.output_text.delta', delta: JSON.stringify(env.answer)}, {type: 'response.completed'}];
    res.writeHead(200, {'Content-Type': 'text/event-stream'}).end(events.map(row => 'data: ' + JSON.stringify(row) + '\n\n').join(''));
  }
  const server = createServer((req, res) => serve(req, res).catch(error => {
    failures.push(error);
    res.destroy();
  })).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const centerUrl = 'http://127.0.0.1:' + server.address().port;
  let local;
  t.after(async () => {
    await local?.close();
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
    await rm(directory, {recursive: true, force: true});
    assert.deepEqual(failures, []);
  });
  legacyRecord(directory, token, centerUrl);
  const chatFetch = (address, options) => {
    assert.equal(address, resource + '/responses');
    return fetch(centerUrl + '/responses', options);
  };
  createChatGPT({directory, now, fetch: chatFetch}).close();
  const session = openPrivateDb(join(directory, 'chatgpt'), 'session.sqlite');
  try {
    session.prepare('INSERT INTO registrations(client,subject,email,session) VALUES(?,?,?,?)')
      .run('test-local', 'synthetic', 'synthetic@example.invalid', JSON.stringify({access, scopes: [shareScope],
        expires: now() + 86_400_000, catalog: {at: now(), slugs: [model]}}));
    session.prepare('UPDATE local_host SET selected=? WHERE id=1').run('test-local');
  } finally { session.close(); }
  async function restart() {
    await local?.close();
    local = await startClient({directory, centerUrl, token, port: 0, now, chatFetch});
  }
  await restart();
  async function post(path, body, status = 200) {
    const result = await fetch(local.url + '/api/' + path, {method: 'POST',
      headers: {Origin: local.url, 'Content-Type': 'application/json', 'X-Orgbravo': '2.0'}, body: JSON.stringify(body)});
    const value = await result.json();
    assert.equal(result.status, status, JSON.stringify(value));
    return value;
  }
  const get = () => post('personal', {action: 'get', roomId});
  async function desktop(scope, status) {
    const result = await fetch(local.url + '/api/state', {headers: {'X-Orgbravo-Detail': scope}});
    assert.equal(result.status, status);
    const body = await result.json();
    assert.doesNotMatch(JSON.stringify(body), /synthetic-private/u);
    return body;
  }
  async function until(done) {
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      const response = await get();
      if (done(response)) return response;
      await delay(20);
    }
    assert.fail('本地分析未按时返回');
  }
  return Object.assign(env, {post, get, desktop, until, restart,
    bytes: () => readFile(join(directory, 'personal.sqlite')),
    database: () => openPrivateDb(directory, 'personal.sqlite')});
}

test('即时分析仅按本轮项目、单元、任务别名归属逐条建议，不接受模型指定的对象或执行命令', async t => {
  const env = await fixture(t);
  env.answer = {text: '合成主播，请复核合成项目。', advice: [
    {...valid[0], reason: '请人工核对，api_key=synthetic-private。'}, valid[1], valid[2], line('素材1', 'enable'),
  ], decisions: [{action: 'enable', id: project}]};
  const result = await env.post('analyze', input);
  assert.deepEqual(result.advice.map(row => [row.alias, row.accountId, row.edition, row.id, row.projectId,
    row.enabled, row.action, row.missing]), [
    ['智擎项目1', accountId, 'standard', project, project, false, 'enable', null],
    ['标准单元1', accountId, 'marketing', unit, parent, true, 'pause', null],
    ['溢价任务1', accountId, 'task', task, project, null, 'wait', null],
  ]);
  assert.match(result.text, /无法匹配本轮对象/u);
  assert.match(result.text, /^本场实单 2\/70 单，还差 68 单。\n［已隐藏］，请复核［已隐藏］。\n\n注意事项 · /u);
  assert.match(result.advice[2].reason, /已隐藏/u);
  assert.doesNotMatch(JSON.stringify(result), /合成主播|合成项目|synthetic-private|decisions/u);
  assert.deepEqual(env.reads, ['summary', accountId, 'summary']);
  assert.equal(env.requests.length, 1);
  assert.equal(env.requests[0].当日广告明细[0].定向溢价任务[0].父项目, '智擎项目1');
  await env.post('analyze', {...input, goal: '检查合成项目'}, 400);
  assert.equal(env.requests.length, 1);
});

test('漏回、重复、动作非法、开关冲突、依据或复查条件无效均逐条列为缺失，纯正文兼容旧模型', async t => {
  const env = await fixture(t);
  const cases = [
    [[valid[2], valid[2], line('标准单元1', 'enable')], [/重复/u, /开关状态/u, /未返回/u]],
    [[line('智擎项目1', 'commit'), {...valid[1], reason: ' '}, line('溢价任务1', 'pause')], [/无效/u, /依据/u, /开关状态/u]],
    [[{...valid[2], id: unit}, {...valid[1], recheck: '核'.repeat(161)}, {...valid[0], recheck: null}], [/字段/u, /复查/u, /复查/u]],
    [undefined, [/未返回/u, /未返回/u, /未返回/u]],
  ];
  for (const [advice, expected] of cases) {
    env.answer = {text: '检查数据覆盖。', advice};
    const result = await env.post('analyze', input);
    assert.match(result.text, /3 条建议缺失/u);
    assert.equal(result.advice.length, 3);
    for (const [index, row] of result.advice.entries()) {
      assert.deepEqual([row.action, row.reason, row.recheck], [null, null, null]);
      assert.match(row.missing, expected[index]);
    }
    env.at += 120_000;
  }
});

test('持续分析忽略纯时间更新，逐户仅取一次明细，广告指标变化触发，旧库升级和重启后可按场次复查', async t => {
  const env = await fixture(t);
  assert.equal((await env.get()).records[0].text, '旧版正文');
  await env.post('personal', monitor);
  const first = await env.until(row => row.records.length === 2);
  assert.equal(first.records[0].advice[0].id, project);
  assert.deepEqual(first.records[0].goal, {targetCostFen: 2250, targetOrders: 70});
  assert.deepEqual((await env.post('modes', {action: 'list'})).rooms.map(row => [row.roomId, row.mode]), [[roomId, 'analysis']]);
  env.at += 120_000;
  await env.until(row => row.monitor.message.includes('未变化'));
  assert.equal(env.requests.length, 1);
  assert.equal(env.reads.filter(id => id === accountId).length, 2);
  for (const [index, change] of [
    () => env.detail.marketing[0].paid++,
    () => env.detail.standard[0].bidFen++,
    () => env.detail.tasks[0].rate++,
    () => { env.detail.standard[0].enabled = true; },
  ].entries()) {
    change();
    env.at += 120_000;
    await env.until(row => row.records[0].at === env.at);
    assert.equal(env.requests.length, index + 2);
  }
  const history = await env.get();
  assert.match(history.records[0].advice[0].missing, /开关状态/u);
  assert.equal(history.records.at(-2).advice[0].action, 'enable');
  assert.equal(env.reads.filter(id => id === accountId).length, 6);
  const bytes = await env.bytes();
  for (const value of [accountId, project, task, parent, unit, goal, model, valid[0].recheck]) assert.ok(!bytes.includes(value));
  await env.restart();
  const restored = await env.get();
  assert.deepEqual(restored.records, history.records);
  assert.equal(restored.monitor, null);
  assert.deepEqual((await env.post('modes', {action: 'list'})).rooms, []);
  env.linked = false;
  await env.post('personal', {action: 'get', roomId}, 403);
  env.linked = true;
  const db = env.database();
  try {
    db.exec('UPDATE personal_advice SET payload=zeroblob(40)');
    await env.post('personal', {action: 'get', roomId}, 409);
    assert.deepEqual((await env.post('personal', {action: 'clear', roomId})).records, []);
    assert.equal(db.prepare('SELECT count(*) AS n FROM personal_advice').get().n, 0);
  } finally { db.close(); }
});

test('持续分析核验明细时广告户撤权则拒绝提交，恢复后旧式纯正文记录明确缺失对象，下播不再触发', async t => {
  const env = await fixture(t);
  env.revokeDetail = true;
  await env.post('personal', monitor, 403);
  assert.equal(env.requests.length, 0);
  env.revokeDetail = false;
  env.at += 120_000;
  env.answer = {text: '仅有本场汇总。'};
  await env.post('personal', monitor);
  const history = await env.until(row => row.records.length === 2);
  assert.match(history.records[0].text, /3 条建议缺失/u);
  assert.deepEqual(history.missingAdvice[0].advice.map(row => [row.id, row.action]), [[project, null], [unit, null], [task, null]]);
  env.ended = true;
  assert.deepEqual((await env.post('modes', {action: 'list'})).rooms, []);
  env.at += 120_000;
  const {monitor: ended} = await env.get();
  assert.equal(ended.state, 'stopped');
  assert.match(ended.message, /下播/u);
  assert.equal(env.requests.length, 1);
});

test('新旧进程共用历史库时每场只保留最近 60 轮，淘汰正文会同步删除加密建议', async t => {
  const env = await fixture(t);
  await env.post('personal', monitor);
  await env.until(row => row.records.length === 2);
  await env.post('personal', {action: 'stop', roomId});
  const db = env.database();
  try {
    const {access} = db.prepare('SELECT access FROM personal_advice').get();
    const insert = db.prepare('INSERT INTO personal_history VALUES(?,?,?,?,?,?,?)');
    for (let i = 1; i <= 60; i++) {
      env.at += 120_000;
      insert.run(access, env.at, '既有格式正文', i, 300, 0, 'legacy');
    }
    const records = (await env.get()).records;
    assert.equal(records.length, 60);
    assert.equal(records.at(-1).orderCount, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM personal_advice').get().n, 0);
  } finally { db.close(); }
});

test('同一场次、目标和模型的手动分析尚未返回时，后启动的持续分析等待新采样，不套用旧回执', async t => {
  const env = await fixture(t);
  const held = Promise.withResolvers();
  env.waitForReply = held.promise;
  const manual = env.post('analyze', input);
  try {
    await env.until(() => env.requests.length === 1);
    env.detail.standard[0].shows++;
    await env.post('personal', monitor);
    const queued = await env.until(row => row.monitor.message.includes('排队'));
    assert.equal(queued.records.length, 1);
    assert.equal(env.requests.length, 1);
  } finally {
    held.resolve();
    await manual;
  }
  env.at += 60_000;
  const result = await env.until(row => row.records.length === 2);
  assert.equal(result.records[0].at, env.at);
  assert.deepEqual(env.requests.map(row => row.当日广告明细[0].智擎项目[0].当日展示数), [120, 121]);
});

test('只读分析的 JSON 无效时保留上轮记录，仅在指标变化后重新分析，成功后重置连续失败次数', async t => {
  const env = await fixture(t);
  await env.post('personal', monitor);
  const first = await env.until(row => row.records.length === 2);
  env.events = [{type: 'response.output_text.delta', delta: '{"text":"synthetic-private'},
    {type: 'response.completed'}];
  env.detail.standard[0].shows++;
  env.at += 120_000;
  const invalid = await env.until(row => row.monitor.message.includes('JSON') || row.monitor.state === 'error');
  assert.equal(invalid.monitor.state, 'running');
  assert.match(invalid.monitor.message, /JSON/u);
  assert.doesNotMatch(JSON.stringify(invalid), /synthetic-private/u);
  assert.deepEqual(invalid.records, first.records);
  assert.equal(invalid.monitor.nextAt, env.at + 120_000);
  assert.equal(env.requests.length, 2);
  await env.post('analyze', input, 429);
  env.events = null;
  env.at += 120_000;
  const unchanged = await env.until(row => row.monitor.nextAt === env.at + 120_000 && row.monitor.message.includes('未变化'));
  assert.match(unchanged.monitor.message, /JSON/u);
  assert.equal(env.requests.length, 2);
  env.detail.standard[0].shows++;
  env.at += 120_000;
  const recovered = await env.until(row => row.records.length === 3);
  assert.equal(recovered.records[0].at, env.at);
  assert.doesNotMatch(recovered.monitor.message, /JSON/u);
  assert.deepEqual(recovered.records.slice(1), first.records);
  env.answer = {text: '   ', advice: valid};
  env.detail.standard[0].shows++;
  env.at += 120_000;
  const empty = await env.until(row => row.monitor.message.includes('正文') || row.monitor.state === 'error');
  assert.match(empty.monitor.message, /正文/u);
  assert.equal(empty.monitor.state, 'running');
  assert.deepEqual(empty.records, recovered.records);
  assert.equal(env.requests.length, 4);
});

test('分析流未收到完成事件后仍按原间隔检查，第二次连续故障停止且不保存片段', async t => {
  const env = await fixture(t);
  env.events = [{type: 'response.output_text.delta', delta: '{"text":"synthetic-private"}'}];
  const reply = Promise.withResolvers();
  env.waitForReply = reply.promise;
  try {
    await env.post('personal', monitor);
    await env.until(() => env.requests.length === 1);
    env.at += 70_000;
  } finally {
    reply.resolve();
  }
  const partial = await env.until(row => row.monitor.message.includes('中断') || row.monitor.state === 'error');
  assert.match(partial.monitor.message, /中断/u);
  assert.equal(partial.monitor.state, 'running');
  assert.equal(partial.monitor.nextAt, env.at + 60_000);
  assert.doesNotMatch(JSON.stringify(partial), /synthetic-private/u);
  assert.equal(partial.records.length, 1);
  env.status = 503;
  env.detail.marketing[0].paid++;
  env.at += 60_000;
  const stopped = await env.until(row => row.monitor.state === 'error');
  assert.equal(stopped.monitor.nextAt, null);
  assert.match(stopped.monitor.message, /503/u);
  assert.match(stopped.monitor.message, /连续两次/u);
  assert.doesNotMatch(JSON.stringify(stopped), /synthetic-private|untrusted_code/u);
  assert.deepEqual(stopped.records, partial.records);
  assert.deepEqual((await env.post('modes', {action: 'list'})).rooms, []);
  assert.equal(env.requests.length, 2);
});

test('只读分析区分 ChatGPT 传输、额度、授权和拒绝，不回显上游错误或模型片段', async t => {
  for (const [reply, expected, state] of [
    [{disconnect: true}, /网络连接中断/u, 'running'],
    [{status: 504}, /超时/u, 'running'],
    [{status: 401}, /授权/u, 'error'],
    [{status: 429}, /额度/u, 'error'],
    [{status: 400}, /HTTP 400/u, 'error'],
    [{status: 501}, /HTTP 501/u, 'error'],
    [{events: [{type: 'response.output_text.delta', delta: '```json\n{"text":"synthetic-private"}\n```'},
      {type: 'response.completed'}]}, /JSON/u, 'running'],
    [{events: [{type: 'response.refusal.done', refusal: 'synthetic-private'}]}, /未完成/u, 'error'],
    [{events: [{type: 'response.failed', error: {message: 'synthetic-private'}}]}, /未完成/u, 'error'],
  ]) {
    await t.test(expected.source, async child => {
      const env = await fixture(child);
      Object.assign(env, reply);
      await env.post('personal', monitor);
      const result = await env.until(row => row.monitor.state === 'error' || expected.test(row.monitor.message));
      assert.equal(result.monitor.state, state);
      assert.match(result.monitor.message, expected);
      assert.doesNotMatch(JSON.stringify(result), /synthetic-private|untrusted_code/u);
      assert.equal(result.records.length, 1);
      assert.equal(env.requests.length, 1);
    });
  }
});

test('模型目录未列出所选模型时终止分析且不提交请求', async t => {
  const env = await fixture(t);
  await env.post('personal', {...monitor, model: 'other-model'});
  const result = await env.until(row => row.monitor.state === 'error');
  assert.match(result.monitor.message, /ChatGPT.*模型/u);
  assert.equal(env.requests.length, 0);
});

test('工作台状态读取确认撤权后及时停止分析，其他户的单独拒绝不影响本场', async t => {
  const env = await fixture(t);
  await env.post('personal', monitor);
  await env.until(row => row.records.length === 2);
  env.nextState = {status: 403};
  await env.desktop(otherAccountId, 403);
  assert.equal((await env.get()).monitor.state, 'running');
  env.nextState = {status: 504};
  assert.match((await env.desktop('summary', 504)).error, /中心.*超时/u);
  assert.equal((await env.get()).monitor.state, 'running');
  for (const [scope, status] of [[accountId, 403], ['summary', 403], ['summary', 401]]) {
    env.nextState = {status};
    await env.desktop(scope, status);
    const {monitor: stopped} = await env.get();
    assert.equal(stopped.state, 'error');
    assert.match(stopped.message, /授权|归属/u);
    assert.equal((await env.post('personal', monitor)).monitor.state, 'running');
  }
  assert.equal(env.requests.length, 1);
});

test('先前的工作台状态请求迟到后返回 403，不影响之后重新授权的本场分析', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  await env.post('personal', monitor);
  await env.until(row => row.records.length === 2);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  env.nextState = {status: 403, started, wait: release.promise};
  const late = env.desktop('summary', 403);
  try {
    await started.promise;
    await env.post('personal', {action: 'stop', roomId});
    await env.post('personal', monitor);
  } finally {
    release.resolve();
    await late;
  }
  assert.equal((await env.get()).monitor.state, 'running');
  assert.equal(env.requests.length, 1);
});

test('启动分析尚在等待场次概要时工作台确认撤权、限流或下播，迟到的在播概要不能启动任务', {timeout: 15_000}, async t => {
  for (const [label, scope, status] of [
    ['设备撤权', 'summary', 401], ['所选广告户撤权', accountId, 403],
    ['中心限流', 'summary', 429], ['确认下播', 'summary', 200],
  ]) {
    await t.test(label, async child => {
      const env = await fixture(child);
      const history = await env.get();
      const started = Promise.withResolvers(), release = Promise.withResolvers();
      env.nextState = {started, wait: release.promise};
      const launch = env.post('personal', monitor, 409);
      try {
        await started.promise;
        if (status !== 200) env.nextState = {status};
        else env.ended = true;
        await env.desktop(scope, status);
      } finally {
        env.ended = false;
        release.resolve();
      }
      assert.match((await launch).error, /取消/u);
      assert.deepEqual((await env.post('modes', {action: 'list'})).rooms, []);
      assert.deepEqual(await env.get(), history);
      assert.equal(env.requests.length, 0);
      const db = env.database();
      try { assert.equal(db.prepare('SELECT count(*) AS n FROM personal_rounds').get().n, 0); }
      finally { db.close(); }
    });
  }
});

test('启动分析等待场次概要期间，其他广告户的单独拒绝不影响本场核验', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  env.nextState = {started, wait: release.promise};
  const launch = env.post('personal', monitor);
  try {
    await started.promise;
    env.nextState = {status: 403};
    await env.desktop(otherAccountId, 403);
  } finally {
    release.resolve();
  }
  assert.equal((await launch).monitor.state, 'running');
  await env.until(row => row.records.length === 2);
  assert.equal(env.requests.length, 1);
});

test('单户读取被拒后，已在途的旧场次概要和该户明细均不得重新显示', async t => {
  const env = await fixture(t);
  for (const scope of ['summary', accountId]) {
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    env.nextState = {started, wait: release.promise};
    const stale = env.desktop(scope, 409);
    try {
      await started.promise;
      env.nextState = {status: 403};
      await env.desktop(accountId, 403);
    } finally { release.resolve(); }
    const rejected = await stale;
    assert.deepEqual(Object.keys(rejected), ['error']);
    assert.match(rejected.error, /授权已更新/u);
    assert.ok(!JSON.stringify(rejected).includes(accountId));
    const fresh = await env.desktop('summary', 200);
    assert.deepEqual(fresh.accounts.map(row => row.accountId), [accountId]);
  }
  assert.equal(env.requests.length, 0);
});

test('ChatGPT 已回复后回查中心超时，丢弃未核实的结果并在原授权内恢复只读分析', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const reply = Promise.withResolvers(), started = Promise.withResolvers();
  env.waitForReply = reply.promise;
  try {
    await env.post('personal', monitor);
    await env.until(() => env.requests.length === 1);
    env.nextState = {status: 504, started};
  } finally {
    reply.resolve();
  }
  await started.promise;
  const {monitor: waiting, records} = await env.until(row => row.monitor.waiting);
  assert.equal(waiting.state, 'running');
  assert.match(waiting.message, /中心.*超时.*暂停只读分析/u);
  assert.doesNotMatch(waiting.message, /ChatGPT|synthetic-private/u);
  assert.equal(records.length, 1);
  assert.equal(env.requests.length, 1);
  assert.equal(waiting.nextAt, env.at + 120_000);
  env.at = waiting.nextAt;
  const resumed = await env.until(row => row.records.length === 2);
  assert.equal(resumed.monitor.state, 'running');
  assert.equal(resumed.monitor.waiting, undefined);
  assert.equal(resumed.monitor.expiresAt, waiting.expiresAt);
  assert.equal(env.requests.length, 2);
});
