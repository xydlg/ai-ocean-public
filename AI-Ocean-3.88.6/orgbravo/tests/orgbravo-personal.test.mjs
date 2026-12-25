import assert from 'node:assert/strict';
import {createHash, createHmac, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {readAnalysis} from '../src/dashboard/chatgpt-protocol.mjs';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {adviceStorage, analysisRedactor} from '../src/orgbravo/advice.mjs';
import {analysisRequest, authorizeAnalysisResult, buildAnalysis, collectAnalysis, createAnalysisGate, markAnalysisError,
  requestAnalysis} from '../src/orgbravo/client-analysis.mjs';
import {centerState} from '../src/orgbravo/client-center.mjs';
import {centerConnection} from '../src/orgbravo/client-config.mjs';
import {createPersonal, personalActivity} from '../src/orgbravo/personal.mjs';

const origin = Date.UTC(2026, 11, 11, 8);
const id = n => '900000000000000000000000000000' + n;
const roomId = id(11), accountId = id(12), otherRoom = id(21), otherAccount = id(22), sharedAccount = id(32);
const goal = {targetCostFen: 2200, targetOrders: 70};
const save = {action: 'save', roomId, ...goal};
const start = {action: 'start', roomId, accountIds: [accountId], goal: '实单成本在 22 元以内', model: 'synthetic-model', durationMinutes: 10};
const untilEnd = {...start, durationMinutes: null};
const lastMinute = Math.floor((8_640_000_000_000_000 - origin) / 60_000);
const second = {...start, roomId: otherRoom, accountIds: [otherAccount], goal: '关注转化效果'};
const stop = {action: 'stop', roomId}, clear = {action: 'clear', roomId};
const empty = {ok: true, roomId, goal: null, monitor: null, records: []};

function snapshot() {
  const view = {company: 'orgbravo', version: '2.0', watch: [], controlAccountIds: [], asOf: origin,
    health: {directoryReady: true, throttled: false, ordersEnabled: true}, accounts: [], rooms: []};
  for (const n of [10, 20]) {
    const awemeId = 'sample-aweme-' + n;
    const name = '合成主播' + n;
    view.rooms.push({roomId: id(n + 1), accountIds: [id(n + 2)], anchorId: id(n + 3), awemeId, name,
      status: 'LIVING', startedAt: origin - 900_000, observedAt: origin, endedAt: null, ordersAt: origin - 1000,
      orderCount: n, sessionSpendFen: 1500 * n, partial: false});
    view.accounts.push({accountId: id(n + 2), name: '合成广告户' + n, awemes: [{name, awemeId}], stale: false,
      costAt: origin, detailAt: origin, costFen: 1600 * n, detail: {partial: false, marketing: [], tasks: [], materials: [],
        standard: [{id: id(n + 4), projectId: id(n + 4), awemeId, spendFen: 2100, shows: 700, paid: 12}]}});
  }
  return view;
}

async function until(read, matches) {
  const end = Date.now() + 5000;
  for (;;) {
    const result = await read();
    if (matches(result)) return result;
    if (Date.now() >= end) assert.fail('等待场次分析或状态更新超时');
    await delay(15);
  }
}

function assertEnded(monitor, expiresAt) {
  assert.equal(monitor.state, 'stopped');
  assert.match(monitor.message, /下播/u);
  assert.equal(monitor.nextAt, null);
  assert.equal(monitor.expiresAt, expiresAt);
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'td-personal-'));
  const env = {at: origin, view: snapshot(), requests: [], reads: [], status: 200, centerStatus: 200, answer: '请复核智擎项目1的消耗。'};
  const now = () => env.at;
  env.advance = ms => {
    env.at += ms;
    env.view.asOf = now();
    for (const room of env.view.rooms) Object.assign(room, {observedAt: now(), ordersAt: now()});
    for (const account of env.view.accounts) Object.assign(account, {costAt: now(), detailAt: now()});
  };
  const token = randomUUID(), scope = createHash('sha256').update(token).digest('hex');
  const barriers = new Set();
  env.hold = path => {
    const reached = Promise.withResolvers(), gate = Promise.withResolvers();
    const barrier = {path, reached, gate};
    barriers.add(barrier);
    return {wait: reached.promise, release: () => gate.resolve()};
  };
  const failures = [];
  async function serve(req, res) {
    const json = (status, body) => res.writeHead(status, {'Content-Type': 'application/json'}).end(JSON.stringify(body));
    const summary = req.headers['x-orgbravo-detail'];
    const isRead = req.method === 'GET' && req.url === '/api/state';
    if (isRead) {
      assert.ok(req.headers.authorization === 'Bearer ' + token);
      assert.ok(summary === 'summary' || env.view.accounts.some(row => row.accountId === summary));
      env.reads.push(summary);
    } else {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/analysis');
      assert.ok(!req.headers.authorization);
      let raw = '';
      for await (const chunk of req) raw += chunk;
      env.requests.push(JSON.parse(raw));
    }
    const barrier = [...barriers].find(item => item.path === req.url && !item.started);
    if (barrier) {
      barrier.started = true;
      barrier.reached.resolve(res);
      await barrier.gate.promise;
      barriers.delete(barrier);
    }
    if (isRead) {
      if (env.offline) return res.destroy();
      if (env.centerStatus !== 200) return json(env.centerStatus, {});
      const view = structuredClone(env.view);
      for (const row of view.accounts) {
        if (row.accountId !== summary) Object.assign(row, {detailOmitted: row.detail !== null, detail: null});
      }
      return json(200, view);
    }
    if (env.interruptAnalysis) return res.destroy();
    if (env.status !== 200) return json(env.status, {localRetryMs: 3000});
    const event = value => 'data: ' + JSON.stringify(value) + '\n\n';
    res.writeHead(200, {'Content-Type': 'text/event-stream'}).end(
      event({type: 'response.output_text.delta', delta: JSON.stringify({text: env.answer})}) + event({type: 'response.completed'}));
  }
  const server = createServer((req, res) => serve(req, res).catch(error => {
    failures.push(error);
    res.destroy();
  })).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const connection = centerConnection(url, token);
  const readState = (detail, signal, budget) => centerState(connection, signal, detail, budget);
  const chat = {
    async analyze({signal, ...payload}) {
      return readAnalysis(await fetch(url + '/analysis', {signal, method: 'POST', body: JSON.stringify(payload), redirect: 'error'}));
    },
  };
  const clients = new Set();
  function device(deviceScope) {
    const controller = new AbortController();
    const lifetime = controller.signal;
    const db = openPrivateDb(directory, 'personal.sqlite');
    const gate = createAnalysisGate({db: openPrivateDb(directory, 'analysis.sqlite'), now, lifetime});
    function submit(body, caller, prepared) {
      return gate.run(analysisRequest(body), async (input, signal, markSubmitted) => {
        const evidence = prepared ?? await collectAnalysis(readState, input, signal, now);
        markSubmitted();
        const result = await requestAnalysis(chat, input.model, evidence, signal)
          .catch(error => { throw markAnalysisError(error, error); });
        const observe = prepared && personal.observe();
        const state = await readState('summary', signal);
        if (!signal.aborted) observe?.(state);
        return authorizeAnalysisResult(state, input, evidence, result);
      }, caller, prepared === undefined);
    }
    const personal = createPersonal({db, now, scope: deviceScope, readState, submitAnalysis: submit, lifetime});
    const dispatch = body => personal.dispatch(body, lifetime);
    const get = room => dispatch({action: 'get', roomId: room});
    const wait = (room, matches) => until(() => get(room), matches);
    const close = async () => {
      if (!clients.delete(close)) return;
      controller.abort();
      await personal.close();
      await gate.close();
      assert.equal(db.prepare('SELECT 1 AS ready').get().ready, 1);
      db.close();
    };
    clients.add(close);
    const reservations = db.prepare('SELECT at,nextAt FROM personal_rounds ORDER BY at');
    const rounds = () => reservations.all().map(row => ({...row}));
    return {dispatch, get, wait, submit, lifetime, close, rounds, db, activeRooms: personal.activeRooms};
  }
  t.after(async () => {
    for (const barrier of barriers) barrier.gate.resolve();
    await Promise.all([...clients].map(close => close()));
    await new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    });
    await rm(directory, {recursive: true, force: true});
    assert.deepEqual(failures, []);
  });
  return Object.assign(env, device(scope), {token, scope, device, database: () => readFile(join(directory, 'personal.sqlite'))});
}

test('定时分析和本场动态按当前权限展示旧报告，撤回历史和投手经验仍保留本场判断、明细与建议', async t => {
  const env = await fixture(t);
  const {db, view, scope} = env;
  const [room] = view.rooms;
  room.accountIds.push(sharedAccount);
  view.accounts.push({accountId: sharedAccount, awemes: [{awemeId: room.awemeId}]});
  const key = values => createHmac('sha256', scope).update(JSON.stringify(values)).digest('hex');
  const anchor = key(['anchor', room.anchorId, room.awemeId]);
  const access = key(['history', anchor, roomId, room.startedAt, room.accountIds.toSorted()]);
  const judgment = '先观察实单回传。\n\n注意事项 · 部分广告明细缺失。';
  const history = '\n\n历史复核 · 保留原判断。采纳经验 1（5 场支持，1 场反例）。';
  const operator = '\n\n投手经验 · 开场时曾将出价从 380.00 元下调至 360.00 元。';
  const legacy = '调控建议仅供预演。\n\n旧版判断。\n\n旧版补充。';
  const redact = analysisRedactor(room, view.accounts, [], ['投手', '历史']);
  const reports = [judgment + history + operator, judgment + operator, judgment + history, legacy, '甲'.repeat(496) + operator,
    redact(judgment + history + operator)];
  const advice = [{alias: '智擎项目1', accountId, id: id(14), projectId: id(14), edition: 'standard',
    enabled: true, action: 'wait', reason: '当日消耗 21 元。', recheck: '下次回传核对实单。', missing: null}];
  const insert = db.prepare('INSERT INTO personal_history VALUES(?,?,?,?,?,?,?)');
  for (const [i, text] of reports.entries()) insert.run(access, origin - i, text, 10, 15000, 0, 'round-' + i);
  db.prepare('INSERT INTO personal_advice VALUES(?,?,?)').run(access, origin,
    adviceStorage(scope).seal(access, origin, {advice, goal, textOnly: false}));
  async function check(expected) {
    const {records} = await env.get(roomId);
    assert.deepEqual(records.map(row => row.text), expected);
    assert.deepEqual(records[0].advice, advice);
    assert.deepEqual(records[0].goal, goal);
    const activity = personalActivity(db, scope, view, roomId, origin);
    assert.deepEqual(activity.map(row => row.reason), expected.map(text => text.length > 500 ? text.slice(0, 499) + '…' : text));
  }
  const historyOnly = [judgment + history, judgment, judgment + history, legacy, '甲'.repeat(496), redact(judgment + history)];
  const currentOnly = [judgment, judgment, judgment, legacy, '甲'.repeat(496), judgment];
  const local = {local: true, read: true, admin: false, revision: 'a'.repeat(64)};
  view.health.knowledge = {...local, admin: true};
  await check(reports);
  view.health.knowledge = local;
  view.controlAccountIds = [accountId];
  await check(historyOnly);
  view.controlAccountIds = room.accountIds;
  await check(reports);
  view.health.knowledge = {...local, local: false};
  await check(currentOnly);
  view.health.knowledge = local;
  view.health.ordersEnabled = false;
  await check(currentOnly);
  view.health.ordersEnabled = true;
  delete view.health.knowledge;
  await check(currentOnly);
  view.health.knowledge = local;
  await check(reports);
  const {sample, references} = buildAnalysis(view, start, origin);
  const fingerprint = key([access, start.model, start.goal, start.accountIds, sample, references]);
  db.prepare('UPDATE personal_history SET fingerprint=? WHERE access=? AND at=?').run(fingerprint, access, origin);
  const summary = env.hold('/api/state'), detail = env.hold('/api/state');
  const pending = env.dispatch(start);
  await summary.wait;
  summary.release();
  await detail.wait;
  view.health.knowledge = {...local, local: false};
  detail.release();
  const result = await pending;
  assert.deepEqual(result.records.map(row => row.text), currentOnly);
  assert.deepEqual(result.records[0].advice, advice);
  assert.match(result.monitor.message, /指标未变化/u);
  await env.dispatch(stop);
  assert.deepEqual(env.requests, []);
});

test('可见场次的经营目标按设备、主播平台 ID 和抖音号跨场保存，保存与清空不提交分析', async t => {
  const env = await fixture(t);
  const initial = env.view.rooms[0];
  const ended = {...initial, status: 'END', roomId: id(31), endedAt: origin - 3000};
  env.view.rooms.push(ended);
  assert.deepEqual(await env.get(roomId), empty);
  assert.deepEqual(await env.dispatch(save), {...empty, goal});
  assert.deepEqual(await env.get(ended.roomId), {...empty, roomId: ended.roomId, goal});
  assert.deepEqual(await env.dispatch(clear), {...empty, goal});
  assert.deepEqual(await env.get(otherRoom), {...empty, roomId: otherRoom});
  ended.anchorId = id(33);
  assert.equal((await env.get(ended.roomId)).goal, null);
  ended.anchorId = initial.anchorId;
  ended.awemeId = env.view.rooms[1].awemeId;
  ended.accountIds = [otherAccount];
  assert.equal((await env.get(ended.roomId)).goal, null);
  const other = env.device(randomUUID());
  assert.deepEqual(await other.get(roomId), empty);
  await other.dispatch({...save, targetOrders: 3});
  assert.deepEqual((await env.get(roomId)).goal, goal);
  await env.close();
  assert.deepEqual(await env.device(env.scope).get(roomId), {...empty, goal});
  assert.deepEqual(env.requests, []);
  assert.ok(env.reads.every(scope => scope === 'summary'));
});

test('严格校验五类请求，拒绝未知字段、错误金额、缺少明确目标、越权、演示与非在播状态', async t => {
  const env = await fixture(t);
  const omitted = {...start};
  delete omitted.durationMinutes;
  for (const durationMinutes of [undefined, false, true, '', '1', [], {}, -1, 0, 1.5, NaN, Infinity,
    lastMinute + 1, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(env.dispatch({...start, durationMinutes}), {status: 400});
  }
  for (const body of [null, {}, [], {action: 'get', roomId: Number(roomId)}, {action: 'get', roomId: '01'},
    {action: 'get', roomId, model: 'a'}, {...clear, accountIds: []}, {...stop, goal}, {...save, control: true},
    {...save, targetCostFen: 0}, {...save, targetOrders: 1.5}, {...save, targetOrders: '2'},
    {...save, targetCostFen: Number.MAX_SAFE_INTEGER}, {...start, enabled: false}, omitted, {...start, accountIds: []},
    {...start, accountIds: [accountId, accountId]}, {...start, accountIds: [Number(accountId)]},
    {...start, goal: ''}, {...start, goal: ' '.repeat(5)}, {...start, goal: '正'.repeat(501)},
    {...start, model: ' '}, {...start, model: 'a\nb'}, {...start, goal: null}, {...start, action: 'commit'}]) {
    await assert.rejects(env.dispatch(body), {status: 400});
  }
  assert.deepEqual(env.reads, []);
  for (const body of [{...start, accountIds: [otherAccount]}, {...save, roomId: id(99)}, {...clear, roomId: id(99)}]) {
    await assert.rejects(env.dispatch(body), {status: 403});
  }
  for (const value of [accountId, '合成主播10', 'sample-aweme-10', 'Bearer ' + env.token]) {
    await assert.rejects(env.dispatch({...start, goal: '关注' + value}), {status: 400});
  }
  env.view.demo = true;
  await assert.rejects(env.dispatch(save), {status: 403});
  await assert.rejects(env.dispatch(start), {status: 403});
  env.view = snapshot();
  env.view.health.directoryReady = false;
  await assert.rejects(env.get(roomId), {status: 409});
  env.view = snapshot();
  env.view.rooms.push({...env.view.rooms[0]});
  await assert.rejects(env.get(roomId), {status: 403});
  env.view = snapshot();
  env.view.accounts[0].awemes = [];
  await assert.rejects(env.dispatch(save), {status: 403});
  for (const change of [{status: 'END'}, {status: 'PAUSE'}, {status: 'PREPARING'}, {endedAt: origin},
    {observedAt: origin + 1}, {observedAt: origin - 300_000}, {startedAt: null}, {anchorId: null}, {awemeId: null}]) {
    env.view = snapshot();
    Object.assign(env.view.rooms[0], change);
    await assert.rejects(env.dispatch(start), {status: 409});
  }
  assert.deepEqual(env.requests, []);
});

test('分析至下播在 120 分钟后仍按 120 秒间隔采样，同场下播正常停止并保留记录', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const {monitor} = await env.dispatch(untilEnd);
  assert.equal(monitor.state, 'running');
  assert.equal(monitor.expiresAt, null);
  assert.equal(monitor.nextAt, origin + 120_000);
  await env.wait(roomId, row => row.records.length === 1);
  env.advance(121 * 60_000);
  const room = env.view.rooms[0];
  room.orderCount++;
  const active = [{roomId, accountIds: start.accountIds, expiresAt: null}];
  assert.deepEqual(env.activeRooms(), active);
  const latest = await env.wait(roomId, row => row.records.length === 2);
  assert.deepEqual(latest.records.map(row => row.at), [env.at, origin]);
  assert.equal(latest.monitor.expiresAt, null);
  assert.equal(latest.monitor.nextAt, env.at + 120_000);
  assert.deepEqual(env.activeRooms(env.view), active);
  Object.assign(room, {status: 'END', endedAt: env.at});
  assert.deepEqual(env.activeRooms(env.view), []);
  const ended = await env.get(roomId);
  assertEnded(ended.monitor, null);
  assert.deepEqual(ended.records, latest.records);
  assert.equal(env.requests.length, 2);
});

test('121 分钟、999 分钟和超过单次定时器上限的时长均在指定时刻到期', {timeout: 15_000}, async t => {
  for (const durationMinutes of [121, 999, Math.ceil(2 ** 31 / 60_000), lastMinute]) {
    const env = await fixture(t);
    const durationMs = durationMinutes * 60_000;
    const expiresAt = origin + durationMs;
    const {monitor} = await env.dispatch({...start, durationMinutes});
    assert.equal(monitor.expiresAt, expiresAt);
    assert.equal(monitor.nextAt, origin + 120_000);
    const result = await env.wait(roomId, row => row.records.length === 1 || row.monitor.state !== 'running');
    assert.equal(result.monitor.state, 'running');
    env.advance(durationMs - 1);
    assert.deepEqual(env.activeRooms(), [{roomId, accountIds: start.accountIds, expiresAt}]);
    env.advance(1);
    assert.deepEqual(env.activeRooms(), []);
    const ended = await env.get(roomId);
    assert.equal(ended.monitor.state, 'stopped');
    assert.match(ended.monitor.message, /到期/u);
    assert.equal(ended.monitor.nextAt, null);
    assert.equal(ended.monitor.expiresAt, expiresAt);
    assert.deepEqual(ended.records, result.records);
    assert.equal(env.requests.length, 1);
  }
});

test('只读分析与采样指标对齐，匿名取数，正文脱敏限长，重启仅恢复目标和记录', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const barrier = env.hold('/analysis');
  await env.dispatch(save);
  const original = env.view.rooms[0];
  const samplePhone = '130' + '0'.repeat(8);
  const privateValues = [roomId, accountId, original.awemeId, original.name, original.anchorId, env.view.accounts[0].name,
    id(14), env.token, 'person@example.invalid', samplePhone, 'synthetic-sensitive'];
  env.answer = '请复核智擎项目1。' + privateValues.slice(0, 7).join('，') + '。Bearer ' + env.token
    + `，person@example.invalid，${samplePhone}，api_key=synthetic-sensitive。` + '核实'.repeat(3000);
  const started = await env.dispatch(start);
  assert.equal(started.monitor.state, 'running');
  assert.equal(started.monitor.expiresAt, origin + 600_000);
  assert.equal(started.monitor.nextAt, origin + 120_000);
  await barrier.wait;
  assert.equal(env.requests.length, 1);
  const [{model, input}] = env.requests;
  assert.equal(model, start.model);
  const prompt = JSON.parse(input);
  assert.equal(prompt.经营目标, start.goal);
  assert.equal(prompt.本场实单数, 10);
  assert.equal(prompt.本场消耗分, 15000);
  assert.equal(prompt.当日广告明细[0].智擎项目.length, 1);
  assert.ok(privateValues.every(item => !input.includes(item)));
  env.advance(25_000);
  Object.assign(original, {orderCount: 22, sessionSpendFen: 30000, partial: true});
  barrier.release();
  const result = await env.wait(roomId, row => row.records.length === 1);
  const [{text}] = result.records;
  assert.match(text, /请复核智擎项目1/u);
  assert.match(text, /已隐藏/u);
  assert.equal(text.length, 4000);
  assert.deepEqual(result.records, [{at: origin, text, orderCount: 10, sessionSpendFen: 15000, partial: false}]);
  const bytes = await env.database();
  assert.ok([...privateValues, env.scope, start.goal, start.model].every(item => !bytes.includes(item)));
  assert.deepEqual(await env.device(randomUUID()).get(roomId), empty);
  await env.close();
  await assert.rejects(env.dispatch(start), {status: 503});
  const next = env.device(env.scope);
  const restored = await next.get(roomId);
  assert.deepEqual(restored, {...result, monitor: null});
  env.advance(120_000);
  assert.deepEqual(await next.get(roomId), restored);
  assert.equal(env.requests.length, 1);
  assert.deepEqual(await next.dispatch(clear), {...empty, goal});
});

test('同场并发授权仅生效一次，离线可立即停止等待核验或分析的任务，迟到结果丢弃', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const state = env.hold('/api/state');
  const pending = assert.rejects(env.dispatch(untilEnd), {status: 409});
  const read = await state.wait;
  await assert.rejects(env.dispatch(start), {status: 409});
  env.offline = true;
  assert.equal((await env.dispatch(stop)).monitor.state, 'stopped');
  assert.equal(env.reads.length, 1);
  await pending;
  await until(() => read.destroyed, Boolean);
  state.release();
  assert.deepEqual(env.requests, []);
  env.offline = false;
  const analysis = env.hold('/analysis');
  await env.dispatch(save);
  await env.dispatch(untilEnd);
  const response = await analysis.wait;
  await assert.rejects(env.dispatch(start), {status: 409});
  env.offline = true;
  const before = env.reads.length;
  const stopped = await env.dispatch(stop);
  assert.equal(stopped.monitor.state, 'stopped');
  assert.equal(stopped.monitor.nextAt, null);
  assert.equal(stopped.monitor.expiresAt, null);
  assert.deepEqual(env.activeRooms(), []);
  assert.deepEqual(stopped.records, []);
  assert.equal(stopped.goal, null);
  assert.deepEqual(await env.dispatch(stop), stopped);
  assert.equal(env.reads.length, before);
  await until(() => response.destroyed, Boolean);
  analysis.release();
  env.offline = false;
  env.advance(120_000);
  const other = await env.dispatch(second);
  assert.equal(other.monitor.state, 'running');
  await env.wait(otherRoom, result => result.records.length === 1);
  assert.deepEqual((await env.get(roomId)).records, []);
  assert.equal(env.requests.length, 2);
});

test('多场串行复用本机分析额度，待处理场次先获服务，间隔内及指标未变化时不重复提交', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const barrier = env.hold('/analysis');
  await env.dispatch(start);
  await barrier.wait;
  await env.dispatch(second);
  assert.equal(env.requests.length, 1);
  assert.throws(() => env.submit({...start, goal: '手动分析'}, env.lifetime), {status: 429});
  env.advance(120_000);
  env.view.rooms[0].orderCount += 2;
  barrier.release();
  const next = await env.wait(otherRoom, result => result.records.length === 1);
  assert.deepEqual(next.records.map(row => [row.at, row.orderCount]), [[origin + 120_000, 20]]);
  assert.equal((await env.get(roomId)).monitor.nextAt, origin + 180_000);
  assert.equal(env.requests.length, 2);
  env.advance(60_000);
  const first = await env.wait(roomId, result => result.records.length === 2);
  assert.deepEqual(first.records.map(row => [row.at, row.orderCount]), [[origin + 180_000, 12], [origin, 10]]);
  assert.deepEqual(env.requests.map(row => JSON.parse(row.input).经营目标), [start.goal, second.goal, start.goal]);
  env.advance(60_000);
  await env.wait(otherRoom, row => row.monitor.nextAt === origin + 360_000);
  env.advance(59_999);
  await delay(550);
  assert.equal(env.requests.length, 3);
  env.advance(1);
  await env.wait(roomId, row => row.monitor.nextAt === origin + 420_000);
  assert.equal(env.requests.length, 3);
  env.advance(120_000);
  env.view.rooms[0].sessionSpendFen = 25001;
  env.view.rooms[1].partial = true;
  await env.wait(roomId, row => row.records.length === 3);
  const latest = await env.wait(otherRoom, row => row.records.length === 2);
  assert.equal(latest.records[0].partial, true);
  assert.equal(env.requests.length, 5);
  assert.deepEqual((await env.dispatch(clear)).records, []);
  assert.deepEqual((await env.get(otherRoom)).records, latest.records);
  env.advance(240_000);
  assert.equal((await env.get(roomId)).monitor.state, 'stopped');
  assert.equal((await env.get(otherRoom)).monitor.state, 'stopped');
  assert.equal(env.requests.length, 5);
});

test('相同设备并发连接及停止再启动遵守 120 秒间隔，清空期间旧结果不得回填', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const barrier = env.hold('/analysis');
  const peer = env.device(env.scope);
  await env.dispatch(start);
  await barrier.wait;
  const queued = await peer.dispatch({...start, goal: '另一目标'});
  assert.equal(queued.monitor.nextAt, origin + 120_000);
  assert.equal(env.requests.length, 1);
  await peer.dispatch(stop);
  assert.deepEqual((await peer.dispatch(clear)).records, []);
  barrier.release();
  const result = await env.wait(roomId, row => row.monitor.message.includes('丢弃'));
  assert.deepEqual(result.records, []);
  await env.dispatch(stop);
  env.advance(60_000);
  const restarted = await env.dispatch(untilEnd);
  assert.equal(restarted.monitor.nextAt, origin + 120_000);
  assert.equal(restarted.monitor.expiresAt, null);
  assert.equal(env.requests.length, 1);
  env.advance(60_000);
  const latest = await env.wait(roomId, row => row.records.length === 1);
  assert.equal(latest.records[0].at, origin + 120_000);
  assert.equal(env.requests.length, 2);
});

test('部分关联户的整场数据留空，关联户范围或场次身份变化时隔离历史，撤权后丢弃在途结果', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const room = env.view.rooms[0];
  room.accountIds.push(sharedAccount);
  env.view.accounts.push({...env.view.accounts[0], accountId: sharedAccount});
  await env.dispatch(start);
  const first = await env.wait(roomId, row => row.records.length === 1);
  const [record] = first.records;
  assert.deepEqual(record, {at: origin, orderCount: null, sessionSpendFen: null, partial: true, text: record.text});
  const input = JSON.parse(env.requests[0].input);
  assert.equal(input.本场实单数, null);
  assert.equal(input.本场消耗分, null);
  assert.equal(input.当日广告明细.length, 1);
  room.accountIds.reverse();
  assert.deepEqual((await env.get(roomId)).records, first.records);
  room.accountIds = [accountId];
  assert.deepEqual(await env.get(roomId), empty);
  room.accountIds.push(sharedAccount);
  const stopped = await env.get(roomId);
  assert.equal(stopped.monitor.state, 'error');
  assert.deepEqual(stopped.records, first.records);
  room.startedAt++;
  assert.deepEqual(await env.get(roomId), empty);
  room.startedAt--;
  const barrier = env.hold('/analysis');
  env.advance(120_000);
  await env.dispatch({...untilEnd, accountIds: [sharedAccount, accountId]});
  await barrier.wait;
  env.centerStatus = 403;
  await assert.rejects(env.get(roomId), {status: 403});
  barrier.release();
  env.centerStatus = 200;
  await env.dispatch(second);
  await env.wait(otherRoom, row => row.records.length === 1);
  assert.deepEqual((await env.get(roomId)).records, first.records);
  assert.equal((await env.get(roomId)).monitor.state, 'error');
});

async function startUntilDetail(env, status) {
  const before = env.reads.length;
  const summary = env.hold('/api/state'), detail = env.hold('/api/state');
  const request = env.dispatch(untilEnd);
  const starting = status ? assert.rejects(request, {status}) : request;
  await summary.wait;
  summary.release();
  const response = await detail.wait;
  assert.deepEqual(env.reads.slice(before), ['summary', accountId]);
  return {starting, response, release: detail.release};
}

test('已通过授权的首轮分析在读取明细时观察到下播，取消启动并保留下播状态', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const {starting, response, release} = await startUntilDetail(env, 409);
  assert.deepEqual(env.activeRooms(), [{roomId, accountIds: [accountId], expiresAt: null}]);
  Object.assign(env.view.rooms[0], {status: 'END', endedAt: env.at});
  assert.deepEqual(env.activeRooms(env.view), []);
  await starting;
  await until(() => response.destroyed, Boolean);
  release();
  const {monitor, records} = await env.get(roomId);
  assert.ok(monitor);
  assertEnded(monitor, null);
  assert.deepEqual(records, []);
  assert.deepEqual(env.requests, []);
});

for (const [status, shared] of [[401, false], [403, true], [403, false]]) {
  const stops = status !== 403 || shared;
  test(`启动时广告户明细返回 ${status}，${shared ? '关联该户' : '未关联该户'}的场次${stops ? '停止' : '继续'}分析`,
    {timeout: 15_000}, async t => {
      const env = await fixture(t);
      if (shared) {
        const room = env.view.rooms[1];
        room.accountIds.push(accountId);
        env.view.accounts[0].awemes.push({awemeId: room.awemeId});
      }
      await env.dispatch({...second, durationMinutes: null});
      const previous = await env.wait(otherRoom, row => row.records.length === 1);
      const running = [{roomId: otherRoom, accountIds: [otherAccount], expiresAt: null}];
      assert.deepEqual(env.activeRooms(), running);
      const {starting, release} = await startUntilDetail(env, status);
      env.centerStatus = status;
      release();
      await starting;
      env.centerStatus = 200;
      assert.deepEqual(env.activeRooms(), stops ? [] : running);
      const current = await env.get(otherRoom);
      assert.deepEqual(current.records, previous.records);
      assert.deepEqual(await env.get(roomId), empty);
      assert.equal(env.requests.length, 1);
      if (stops) {
        assert.equal(current.monitor.state, 'error');
        assert.equal(current.monitor.nextAt, null);
        assert.match(current.monitor.message, /授权/u);
        return;
      }
      assert.deepEqual(current.monitor, previous.monitor);
      env.view.rooms[1].orderCount++;
      env.advance(120_000);
      await env.wait(otherRoom, row => row.records.length === 2);
      assert.equal(env.requests.length, 2);
    });
}

for (const status of [429, 502, 503, 504]) {
  test(`授权后首轮广告户明细返回 ${status}，本场按原间隔等待，未关联的另一场不受影响`,
    {timeout: 15_000}, async t => {
      const env = await fixture(t);
      await env.dispatch({...second, durationMinutes: null});
      const previous = await env.wait(otherRoom, row => row.records.length === 1);
      const {starting, release} = await startUntilDetail(env);
      env.centerStatus = status;
      release();
      const started = await starting;
      env.centerStatus = 200;
      assert.deepEqual(env.activeRooms(), [{roomId: otherRoom, accountIds: [otherAccount], expiresAt: null},
        {roomId, accountIds: [accountId], expiresAt: null, waiting: true}]);
      assert.deepEqual(await env.get(otherRoom), previous);
      assert.deepEqual(await env.get(roomId), started);
      assert.partialDeepStrictEqual(started.monitor, {state: 'running', waiting: true, nextAt: origin + 120_000});
      assert.match(started.monitor.message, status === 429 ? /中心.*限流/u : /中心/u);
      assert.equal(env.requests.length, 1);
      env.view.rooms[1].orderCount++;
      env.advance(120_000);
      await env.wait(otherRoom, row => row.records.length === 2);
      const recovered = await env.wait(roomId, row => row.records.length === 1);
      assert.equal(recovered.monitor.waiting, undefined);
      assert.equal(recovered.monitor.nextAt, origin + 240_000);
      assert.equal(env.requests.length, 3);
    });
}

test('分析返回前重新核验户与主播的归属，变化后停止并丢弃结果', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const barrier = env.hold('/analysis');
  await env.dispatch(start);
  await barrier.wait;
  env.view.accounts[0].awemes = [];
  barrier.release();
  await env.dispatch(second);
  await env.wait(otherRoom, row => row.records.length === 1);
  await assert.rejects(env.get(roomId), {status: 403});
  env.view = snapshot();
  const result = await env.get(roomId);
  assert.equal(result.monitor.state, 'error');
  assert.deepEqual(result.records, []);
  assert.equal(env.requests.length, 2);
});

test('分析至下播遇到换场、暂停或异常观测时按错误停止，不沿用原场授权', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const original = env.view.rooms[0];
  const startedAt = original.startedAt + 1;
  const changes = [{startedAt}, {startedAt, status: 'END'}, {status: 'PAUSE'}, {status: 'PAUSE', endedAt: origin},
    {status: 'PREPARING'}, {observedAt: origin + 3_600_000}, {endedAt: original.startedAt - 1},
    {endedAt: original.startedAt}, {endedAt: origin + 3_600_000}];
  for (const change of changes) {
    const barrier = env.hold('/analysis');
    await env.dispatch(untilEnd);
    const response = await barrier.wait;
    env.view.rooms[0] = {...original, ...change};
    assert.deepEqual(env.activeRooms(env.view), []);
    await until(() => response.destroyed, Boolean);
    barrier.release();
    if (change.startedAt) assert.deepEqual(await env.get(roomId), empty);
    env.view.rooms[0] = original;
    const result = await env.get(roomId);
    assert.equal(result.monitor.state, 'error', JSON.stringify(change));
    assert.equal(result.monitor.nextAt, null);
    assert.deepEqual(result.records, []);
    env.advance(120_000);
  }
  assert.equal(env.requests.length, changes.length);
});

test('到期、下播和时间回退停止分析，中心限流等待恢复且不重发', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const barrier = env.hold('/analysis');
  await env.dispatch({...start, durationMinutes: 1});
  await barrier.wait;
  env.advance(60_000);
  assert.equal((await env.get(roomId)).monitor.state, 'stopped');
  barrier.release();
  await env.dispatch(second);
  await env.wait(otherRoom, row => row.records.length === 1);
  assert.deepEqual((await env.get(roomId)).records, []);
  env.view.rooms[1].status = 'END';
  const ended = await env.get(otherRoom);
  assertEnded(ended.monitor, env.at + second.durationMinutes * 60_000);
  env.view.rooms[1].status = 'LIVING';
  await env.dispatch(second);
  env.advance(-1000);
  assert.equal((await env.get(otherRoom)).monitor.state, 'error');
  env.advance(1000);
  await env.dispatch(untilEnd);
  env.view.health.throttled = true;
  const throttled = await env.get(roomId);
  assert.equal(throttled.monitor.state, 'running');
  assert.equal(throttled.monitor.waiting, true);
  assert.match(throttled.monitor.message, /中心.*(?:限流|频率)/u);
  assert.doesNotMatch(throttled.monitor.message, /额度|ChatGPT/u);
  env.advance(120_000);
  await delay(550);
  assert.equal(env.requests.length, 2);
  env.view.health.throttled = false;
  env.view.rooms[0].orderCount++;
  env.advance(120_000);
  const resumed = await env.wait(roomId, result => result.records.length === 1);
  assert.equal(resumed.monitor.waiting, undefined);
  assert.equal(env.requests.length, 3);
});

test('中心返回 429 时等待恢复，丢弃在途结果并按原间隔自动核实新一轮', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const barrier = env.hold('/analysis');
  await env.dispatch(untilEnd);
  const response = await barrier.wait;
  env.centerStatus = 429;
  await assert.rejects(env.get(roomId), {status: 429});
  assert.deepEqual(env.activeRooms(), [{roomId, accountIds: [accountId], expiresAt: null, waiting: true}]);
  await until(() => response.destroyed, Boolean);
  barrier.release();
  env.centerStatus = 200;
  const {monitor, records} = await env.get(roomId);
  assert.equal(monitor.state, 'running');
  assert.equal(monitor.waiting, true);
  assert.match(monitor.message, /中心.*(?:限流|频率)/u);
  assert.doesNotMatch(monitor.message, /额度|ChatGPT/u);
  assert.equal(monitor.nextAt, origin + 120_000);
  assert.deepEqual(records, []);
  env.advance(119_999);
  await delay(550);
  assert.equal(env.requests.length, 1);
  env.advance(1);
  const recovered = await env.wait(roomId, row => row.records.length === 1);
  assert.equal(recovered.monitor.state, 'running');
  assert.equal(recovered.monitor.waiting, undefined);
  assert.equal(recovered.records[0].at, origin + 120_000);
  assert.equal(env.requests.length, 2);
});

test('本场在播观测过期或回退时丢弃在途分析，明细恢复后自动读取新一轮', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const barrier = env.hold('/analysis');
  await env.dispatch(untilEnd);
  const response = await barrier.wait;
  env.view.rooms[0].observedAt = origin - 300_000;
  const waiting = [{roomId, accountIds: [accountId], expiresAt: null, waiting: true}];
  assert.deepEqual(env.activeRooms(env.view), waiting);
  await until(() => response.destroyed, Boolean);
  barrier.release();
  const paused = await env.get(roomId);
  assert.partialDeepStrictEqual(paused.monitor, {state: 'running', waiting: true, nextAt: origin + 120_000});
  assert.deepEqual(paused.records, []);
  env.advance(120_000);
  env.view.rooms[0].observedAt = origin - 1;
  await delay(650);
  assert.deepEqual(env.activeRooms(), waiting);
  assert.equal(env.requests.length, 1);
  env.advance(120_000);
  const recovered = await env.wait(roomId, row => row.records.length === 1);
  assert.equal(recovered.records[0].at, env.at);
  assert.equal(recovered.monitor.waiting, undefined);
  assert.equal(env.requests.length, 2);
});

test('巨量限流、明细重试和缺项只暂停所选户，核验恢复后沿用目标且相同读数不重复分析', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const room = env.view.rooms[0];
  const account = env.view.accounts[0];
  room.accountIds.push(sharedAccount);
  env.view.accounts.push({...account, accountId: sharedAccount, detailLimited: true});
  await env.dispatch(save);
  account.detailLimited = true;
  const started = await env.dispatch(untilEnd);
  assert.deepEqual(started.goal, goal);
  assert.partialDeepStrictEqual(started.monitor, {state: 'running', waiting: true, nextAt: origin + 120_000});
  assert.match(started.monitor.message, /巨量.*限流.*自动继续/u);
  assert.deepEqual(env.reads, ['summary', 'summary']);
  assert.deepEqual(env.requests, []);
  delete account.detailLimited;
  env.advance(120_000);
  const first = await env.wait(roomId, row => row.records.length === 1);
  assert.equal(first.monitor.waiting, undefined);
  assert.deepEqual(first.goal, goal);
  assert.equal(env.requests.length, 1);
  const detailReads = () => env.reads.filter(id => id !== 'summary');
  assert.deepEqual(detailReads(), [accountId]);
  for (const issue of [{detailRetrying: true}, {detailPartial: true}, {stale: true},
    {detailIssues: ['marketingOwner'], detailOwnerPending: true}]) {
    env.view.accounts[0] = {...account, ...issue};
    env.advance(120_000);
    const waiting = await env.get(roomId);
    assert.partialDeepStrictEqual(waiting.monitor, {state: 'running', waiting: true, nextAt: env.at + 120_000});
    assert.deepEqual(waiting.goal, goal);
    assert.deepEqual(waiting.records, first.records);
    assert.deepEqual(detailReads(), [accountId]);
    assert.equal(env.requests.length, 1);
  }
  env.view.accounts[0] = {...account, detail: {...account.detail, partial: true}};
  env.advance(120_000);
  const partial = await env.wait(roomId, row => row.monitor.waiting && row.monitor.nextAt === env.at + 120_000);
  assert.deepEqual(partial.records, first.records);
  assert.deepEqual(detailReads(), [accountId, accountId]);
  assert.equal(env.requests.length, 1);
  env.view.accounts[0] = account;
  env.advance(120_000);
  const unchanged = await env.wait(roomId, row => row.monitor.message.includes('未变化'));
  assert.equal(unchanged.monitor.waiting, undefined);
  assert.deepEqual(unchanged.records, first.records);
  assert.equal(env.requests.length, 1);
  account.detail.standard[0].spendFen++;
  env.advance(120_000);
  const second = await env.wait(roomId, row => row.records.length === 2);
  assert.deepEqual(second.goal, goal);
  assert.equal(env.requests.length, 2);
  assert.equal(JSON.parse(env.requests[1].input).经营目标, start.goal);
  assert.deepEqual(detailReads(), [accountId, accountId, accountId, accountId]);
});

test('定时读取摘要时中心失联不连续重试，恢复时须核实原授权和本场身份', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  await env.dispatch(untilEnd);
  const first = await env.wait(roomId, row => row.records.length === 1);
  const reads = env.reads.length;
  env.centerStatus = 503;
  env.advance(120_000);
  await until(() => env.activeRooms(), rows => rows[0]?.waiting);
  await delay(600);
  assert.deepEqual(env.reads.slice(reads), ['summary']);
  assert.equal(env.requests.length, 1);
  env.centerStatus = 200;
  const waiting = await env.get(roomId);
  assert.partialDeepStrictEqual(waiting.monitor, {waiting: true, nextAt: origin + 240_000});
  assert.deepEqual(waiting.records, first.records);
  env.centerStatus = 401;
  env.advance(120_000);
  await until(() => env.activeRooms(), rows => !rows.length);
  env.centerStatus = 200;
  env.view.rooms[0].orderCount++;
  env.advance(120_000);
  await delay(650);
  const result = await env.get(roomId);
  assert.partialDeepStrictEqual(result.monitor, {state: 'error', needsConfirmation: true, nextAt: null});
  assert.deepEqual(result.records, first.records);
  assert.equal(env.requests.length, 1);
});

test('分析服务返回额度限制时停止本机排队监控，关闭期间中止在途请求并释放数据库', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const barrier = env.hold('/analysis');
  await env.dispatch(start);
  await barrier.wait;
  await env.dispatch(second);
  env.status = 429;
  barrier.release();
  const result = await env.wait(roomId, row => row.monitor.state === 'error');
  assert.match(result.monitor.message, /额度/u);
  assert.equal((await env.get(otherRoom)).monitor.state, 'error');
  assert.equal(env.requests.length, 1);
  assert.deepEqual(result.records, []);
  assert.deepEqual(env.rounds(), [{at: origin, nextAt: origin + 120_000}]);
  env.status = 200;
  env.advance(120_000);
  await delay(550);
  assert.equal(env.requests.length, 1);
  const closing = env.hold('/analysis');
  await env.dispatch(second);
  await closing.wait;
  await env.close();
  closing.release();
  assert.deepEqual(await env.device(env.scope).get(otherRoom), {...empty, roomId: otherRoom});
});

test('不打开面板也会复核在播状态，取消已下播场次后继续处理排队任务', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const barrier = env.hold('/analysis');
  await env.dispatch(untilEnd);
  const response = await barrier.wait;
  await env.dispatch(second);
  env.view.rooms[0].status = 'END';
  env.advance(30_000);
  await until(() => response.destroyed, Boolean);
  await until(() => env.requests.length, count => count === 2);
  assert.deepEqual(env.requests.map(row => JSON.parse(row.input).经营目标), [start.goal, second.goal]);
  const first = await env.get(roomId);
  assertEnded(first.monitor, null);
  assert.deepEqual(first.records, []);
  barrier.release();
  await env.wait(otherRoom, row => row.records.length === 1);
  assert.deepEqual(await env.get(roomId), first);
});

test('分析返回复核时才收到下播时间，正常停止并丢弃该轮结果', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const barrier = env.hold('/analysis');
  await env.dispatch(untilEnd);
  await barrier.wait;
  await env.dispatch(second);
  env.view.rooms[0].endedAt = origin;
  barrier.release();
  await until(() => env.requests.length, count => count === 2);
  assert.deepEqual(env.activeRooms().map(row => row.roomId), [otherRoom]);
  const result = await env.get(roomId);
  assertEnded(result.monitor, null);
  assert.deepEqual(result.records, []);
  await env.wait(otherRoom, row => row.records.length === 1);
});

test('新鲜的零值和过期读数分别保存，清空不重复分析，目录过期时禁止读取', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const room = env.view.rooms[0];
  Object.assign(room, {orderCount: 0, sessionSpendFen: 0, ordersAt: origin - 600_000});
  await env.dispatch(start);
  const initial = await env.wait(roomId, row => row.records.length === 1);
  const [record] = initial.records;
  assert.deepEqual(record, {at: origin, text: record.text, orderCount: null, sessionSpendFen: 0, partial: true});
  env.advance(120_000);
  env.view.accounts[0].costAt = env.at - 300_000;
  const second = await env.wait(roomId, row => row.records.length === 2);
  const [latest] = second.records;
  assert.deepEqual(latest, {at: env.at, text: latest.text, orderCount: 0, sessionSpendFen: null, partial: true});
  const result = await env.dispatch(clear);
  assert.deepEqual(result.records, []);
  assert.equal(result.monitor.state, 'running');
  env.advance(120_000);
  env.view.accounts[0].costAt = env.at - 300_000;
  const unchanged = await env.wait(roomId, row => row.monitor.nextAt === env.at + 120_000);
  assert.deepEqual(unchanged.records, []);
  assert.equal(env.requests.length, 2);
  env.view.health.directoryAt = env.at - 300_000;
  await assert.rejects(env.get(roomId), {status: 409});
  env.view.health.directoryAt = env.at;
  const pending = await env.get(roomId);
  assert.partialDeepStrictEqual(pending.monitor, {state: 'running', waiting: true, nextAt: env.at + 120_000});
  assert.deepEqual(pending.records, []);
  env.advance(120_000);
  const recovered = await env.wait(roomId, row => row.records.length === 1);
  assert.equal(recovered.monitor.waiting, undefined);
  assert.equal(recovered.records[0].at, env.at);
  assert.equal(env.requests.length, 3);
});

test('同场授权多轮后保留最近 60 条分析记录，按采样时间倒序读取', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  let last;
  for (let n = 0; n <= 60; n++) {
    if (n) env.advance(120_000);
    env.view.rooms[0].orderCount = n;
    await env.dispatch({...start, durationMinutes: 120});
    last = await env.wait(roomId, row => row.records[0]?.at === env.at);
    await env.dispatch(stop);
  }
  assert.equal(env.requests.length, 61);
  assert.deepEqual(last.records.map(record => record.orderCount), Array.from({length: 60}, (_, index) => 60 - index));
  assert.deepEqual(last.records.map(record => record.at), Array.from({length: 60}, (_, index) => env.at - index * 120_000));
});

function roomWithDailyGaps(env, size) {
  const first = env.view.accounts[0];
  const room = env.view.rooms[0];
  const ids = [accountId, sharedAccount, id(42), id(52)].slice(0, size);
  const fen = size === 3 ? [15000, 0, 0] : [11000, 0, 0, 4000];
  Object.assign(room, {accountIds: ids, sessionSpendFen: 15000, observedAt: env.at - 1000,
    startedAt: origin - 120_000, partial: false,
    spendCoverage: 'confirmed', orderScope: 'anchorRoom', spendScope: 'selectedAccounts',
    spendByAccount: ids.map((accountId, i) => ({accountId, fen: fen[i], at: env.at - 1000 - i}))});
  const linked = ids.map((accountId, i) => ({...first, accountId, costAt: fen[i] ? env.at : null,
    costFen: fen[i] ? fen[i] + 1000 : null, stale: fen[i] === 0, detail: i ? null : first.detail}));
  env.view.accounts = [...linked, env.view.accounts.find(row => row.accountId === otherAccount)];
  return {room, linked};
}

test('四户监控只在核算数值变化时重新分析，同截止点迟单和消耗变化分别触发，重启后仍按数值去重', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  function observe(through, spendFen, orderCount) {
    const {room} = roomWithDailyGaps(env, 4);
    room.ordersAt = env.at - 40_000;
    room.costBasis = {firstAt: through - 5000, through, spendFen, orderCount, unmatchedSpendFen: room.sessionSpendFen - spendFen};
    return room.accountIds;
  }
  const accountIds = observe(origin - 75_000, 12500, 7);
  const request = {...start, accountIds};
  await env.dispatch(request);
  await env.wait(roomId, result => result.records.length === 1);
  const values = () => env.requests.map(({input}) => {
    assert.ok(accountIds.every(value => !input.includes(value)));
    const row = JSON.parse(input);
    return [row.本场消耗分, row.本场实单数, row.核算消耗分, row.核算实单数, row.核算后新增消耗分, row.核算截止时间毫秒];
  });
  const first = [15000, 10, 12500, 7, 2500, origin - 75_000];
  assert.deepEqual(values(), [first]);
  env.advance(120_000);
  const through = env.at - 75_000;
  observe(through, 12500, 7);
  await env.wait(roomId, result => result.monitor.nextAt === env.at + 120_000 && result.monitor.message.includes('未变化'));
  assert.deepEqual(values(), [first]);
  env.advance(120_000);
  observe(through, 12500, 8);
  await env.wait(roomId, result => result.records.length === 2);
  const late = [15000, 10, 12500, 8, 2500, through];
  assert.deepEqual(values(), [first, late]);
  env.advance(120_000);
  observe(env.at - 75_000, 14000, 8);
  const latest = await env.wait(roomId, result => result.records.length === 3);
  const changed = [15000, 10, 14000, 8, 1000, env.at - 75_000];
  assert.deepEqual(values(), [first, late, changed]);
  assert.deepEqual(latest.records.map(row => [row.at, row.orderCount, row.sessionSpendFen, row.partial]),
    [origin + 360_000, origin + 240_000, origin].map(at => [at, 10, 15000, false]));
  await env.close();
  env.advance(120_000);
  observe(env.at - 75_000, 14000, 8);
  const restarted = env.device(env.scope);
  const resumed = await restarted.dispatch(request);
  assert.match(resumed.monitor.message, /未变化/u);
  assert.deepEqual(resumed.records, latest.records);
  assert.deepEqual(values(), [first, late, changed]);
});

test('只读监控对部分选择、未核实数据和过期配对省略核算值，完整核算零单不使用最新实单补足', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  for (const scenario of ['部分选择', '报表不全', '核算过期', '核算零单']) {
    const {room} = roomWithDailyGaps(env, 4);
    const through = env.at - 30_000;
    room.costBasis = {firstAt: through - 1000, through, spendFen: 500, orderCount: 0, unmatchedSpendFen: 14500};
    if (scenario === '报表不全') room.spendByAccount.pop();
    if (scenario === '核算过期') Object.assign(room.costBasis, {firstAt: env.at - 300_000, through: env.at - 290_000});
    const accountIds = scenario === '部分选择' ? [accountId] : room.accountIds;
    await env.dispatch({...start, accountIds, goal: start.goal + '，检查' + scenario});
    const response = await env.wait(roomId, row => row.records[0]?.at === env.at);
    const data = JSON.parse(env.requests.at(-1).input);
    assert.equal(data.本场实单数, scenario === '部分选择' ? null : 10);
    if (scenario === '核算零单') {
      assert.equal(data.核算实单数, 0);
      assert.equal(data.核算消耗分, 500);
      assert.equal(data.核算后新增消耗分, 14500);
      assert.match(response.records[0].text, /实单为零.*无法计算实单成本/u);
    } else {
      assert.ok(!Object.keys(data).some(field => /^(?:核算|最早采样)/u.test(field)), scenario);
    }
    await env.dispatch(stop);
    env.advance(120_000);
  }
  assert.equal(env.requests.length, 4);
});

test('三户一份日报和四户两份日报，缺报户均有本场官方零值时保存完整消耗，部分选择仍省略整场数值', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  for (const size of [3, 4]) {
    const {room} = roomWithDailyGaps(env, size);
    room.spendByAccount.reverse();
    const ids = [...room.accountIds.slice(1), room.accountIds[0]];
    await env.dispatch({...start, accountIds: ids});
    const full = await env.wait(roomId, row => row.records[0]?.at === env.at);
    const input = JSON.parse(env.requests.at(-1).input);
    assert.equal(input.本场消耗分, 15000);
    assert.equal(input.本场实单数, 10);
    assert.equal(input.关联广告户数, size);
    assert.ok(ids.every(value => !env.requests.at(-1).input.includes(value)));
    const [saved] = full.records;
    assert.deepEqual(saved, {at: env.at, text: saved.text, orderCount: 10, sessionSpendFen: 15000, partial: false});
    await env.dispatch(stop);
    env.advance(120_000);
  }
  const {room} = roomWithDailyGaps(env, 4);
  await env.dispatch({...start, accountIds: room.accountIds.filter(value => value !== sharedAccount)});
  const subset = await env.wait(roomId, row => row.records[0]?.at === env.at);
  assert.equal(JSON.parse(env.requests.at(-1).input).本场消耗分, null);
  assert.deepEqual(subset.records.map(row => [row.at, row.sessionSpendFen, row.orderCount, row.partial]),
    [[env.at, null, null, true], [env.at - 120_000, 15000, 10, false]]);
  assert.equal(env.requests.length, 3);
  await env.close();
  const restored = await env.device(env.scope).get(roomId);
  assert.deepEqual(restored.records, subset.records);
  assert.equal(restored.monitor, null);
});

test('日报缺行时逐户核对官方证据，缺失、重复、过期、范围或金额矛盾时保留实单并标明消耗缺失', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const cases = [
    ['无官方明细', room => { delete room.spendByAccount; }],
    ['官方缺行', room => { room.spendByAccount.pop(); }],
    ['重复户', room => { room.spendByAccount[2].accountId = sharedAccount; }],
    ['非关联户', room => { room.spendByAccount[2].accountId = otherAccount; }],
    ['额外户', room => { room.spendByAccount.push({accountId: otherAccount, fen: 0, at: room.observedAt}); }],
    ['非完整场次', room => { room.partial = true; }],
    ['开播前', room => { room.startedAt = env.at - 120_000; room.spendByAccount[1].at = room.startedAt - 1; }],
    ['晚于在播观测', room => { room.spendByAccount[1].at = room.observedAt + 1; }],
    ['满五分钟', room => { room.startedAt = env.at - 600_000; room.spendByAccount[0].at = env.at - 300_000; }],
    ['缺报户有消耗', room => { room.spendByAccount[0].fen--; room.spendByAccount[2].fen++; }],
    ['缺报户留有正日报值', (_, linked) => { linked[1].costFen = 1; }],
    ['金额字符串', room => { room.spendByAccount[1].fen = '0'; }],
    ['明细与合计不符', room => { room.spendByAccount[0].fen--; }],
    ['无有效合计', room => { room.sessionSpendFen = null; }],
  ];
  for (const [index, [reason, change]] of cases.entries()) {
    const {room, linked} = roomWithDailyGaps(env, 3);
    room.orderCount = index;
    change(room, linked);
    await env.dispatch({...start, accountIds: room.accountIds});
    const result = await env.wait(roomId, row => row.records[0]?.at === env.at || row.monitor.state === 'error');
    assert.equal(result.monitor.state, 'running', reason);
    const input = JSON.parse(env.requests.at(-1).input);
    assert.equal(input.本场消耗分, null, reason);
    assert.equal(input.本场实单数, index, reason);
    const [saved] = result.records;
    assert.deepEqual(saved, {at: env.at, text: saved.text, orderCount: index, sessionSpendFen: null, partial: true}, reason);
    await env.dispatch(stop);
    env.advance(120_000);
  }
  assert.equal(env.requests.length, cases.length);
});

function extraRoom(view, index) {
  const code = offset => String(80000000000000000000000000000000n + BigInt(index * 3 + offset));
  const roomId = code(1), accountId = code(2), awemeId = 'local-host-' + index;
  const room = {...view.rooms[0], roomId, anchorId: code(3), awemeId, accountIds: [accountId], orderCount: index + 1};
  view.rooms.push(room);
  view.accounts.push({...view.accounts[0], accountId, awemes: [{awemeId}], detail: null});
  return {...start, roomId, accountIds: [accountId]};
}

test('3 次手动分析与 30 场监控共享 32 次限额，超额场次等最早额度释放，其他场次保持运行', {timeout: 20_000}, async t => {
  const env = await fixture(t);
  for (let i = 1; i <= 3; i++) {
    await env.submit({...start, goal: '手工分析第' + i + '次'}, env.lifetime);
    env.advance(4000);
  }
  const grants = Array.from({length: 30}, (_, index) => extraRoom(env.view, index));
  const last = grants.at(-1);
  for (const grant of grants) await env.dispatch(grant);
  const queued = await env.wait(last.roomId, row => row.monitor.state !== 'running' || row.monitor.message.includes('本机排队'));
  assert.equal(queued.monitor.state, 'running');
  assert.equal(queued.monitor.nextAt, origin + 60_000);
  assert.equal(Object.hasOwn(queued.monitor, 'localRetryMs'), false);
  assert.deepEqual(queued.records, []);
  assert.equal(env.requests.length, 32);
  assert.deepEqual(env.rounds(), Array.from({length: 29}, () => ({at: origin + 12_000, nextAt: origin + 132_000})));
  const reads = env.reads.length;
  env.advance(47_999);
  await delay(1100);
  assert.equal(env.requests.length, 32);
  assert.equal(env.reads.length - reads, 1);
  env.view.rooms.at(-1).orderCount = 173;
  env.advance(1);
  const admitted = await env.wait(last.roomId, row => row.records.length === 1);
  assert.equal(admitted.monitor.nextAt, origin + 180_000);
  assert.equal(admitted.records[0].at, origin + 60_000);
  assert.equal(admitted.records[0].orderCount, 173);
  assert.equal(JSON.parse(env.requests.at(-1).input).本场实单数, 173);
  for (const [index, grant] of grants.entries()) {
    const result = await env.get(grant.roomId);
    assert.equal(result.monitor.state, 'running');
    assert.deepEqual(result.records.map(row => row.orderCount), [grant === last ? 173 : index + 1]);
  }
  assert.equal(env.requests.length, 33);
  assert.equal(env.rounds().length, 30);
});

test('手工分析占用本机时按 3 秒间隔排队，保留提交次数和最新可用数据', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const barrier = env.hold('/analysis');
  const manual = env.submit(second, env.lifetime);
  await barrier.wait;
  await env.dispatch(start);
  const queued = await env.wait(roomId, row => row.monitor.message.includes('本机排队'));
  assert.equal(queued.monitor.nextAt, origin + 3000);
  assert.deepEqual(env.rounds(), []);
  const reads = env.reads.length;
  env.advance(2999);
  await delay(1100);
  assert.equal(env.reads.length, reads);
  env.advance(1);
  const waiting = await env.wait(roomId, row => row.monitor.nextAt === origin + 6000);
  assert.equal(waiting.monitor.state, 'running');
  assert.deepEqual(env.rounds(), []);
  assert.equal(env.requests.length, 1);
  barrier.release();
  await manual;
  env.view.rooms[0].sessionSpendFen = 17650;
  env.advance(3000);
  const completed = await env.wait(roomId, row => row.records.length === 1);
  assert.equal(completed.records[0].sessionSpendFen, 17650);
  assert.equal(completed.records[0].at, origin + 6000);
  assert.equal(JSON.parse(env.requests.at(-1).input).本场消耗分, 17650);
  assert.equal(env.requests.length, 2);
  assert.deepEqual(env.rounds(), [{at: origin + 6000, nextAt: origin + 126_000}]);
});

test('手动提交的相同分析处于去重期时仅本场等待，排队期间关闭不持久化未发送的预留', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  await env.submit(start, env.lifetime);
  env.advance(17_000);
  await env.dispatch(start);
  const queued = await env.wait(roomId, row => row.monitor.message.includes('本机排队'));
  assert.equal(queued.monitor.nextAt, origin + 60_000);
  assert.deepEqual(env.rounds(), []);
  await env.dispatch(second);
  await env.wait(otherRoom, row => row.records.length === 1);
  assert.equal((await env.get(roomId)).monitor.state, 'running');
  assert.equal(env.requests.length, 2);
  await env.close();
  const restarted = env.device(env.scope);
  assert.deepEqual(await restarted.get(roomId), empty);
  await restarted.dispatch({...start, goal: '检查订单变化'});
  const admitted = await restarted.wait(roomId, row => row.records.length === 1);
  assert.equal(admitted.records[0].at, origin + 17_000);
  assert.equal(env.requests.length, 3);
});

test('排队期间下播、撤权、主动停止或授权到期后均不再提交', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  const grants = Array.from({length: 4}, (_, index) => extraRoom(env.view, index));
  for (const grant of grants) {
    await env.submit(grant, env.lifetime);
    await env.dispatch({...grant, durationMinutes: grant === grants[3] ? 1 : null});
    await env.wait(grant.roomId, row => row.monitor.message.includes('本机排队'));
  }
  assert.deepEqual(env.rounds(), []);
  const [ended, revoked, stopped, expired] = grants;
  await env.dispatch({action: 'stop', roomId: stopped.roomId});
  env.view.rooms.find(room => room.roomId === ended.roomId).status = 'END';
  const account = env.view.accounts.find(row => row.accountId === revoked.accountIds[0]);
  const handles = account.awemes;
  account.awemes = [];
  env.advance(60_000);
  await delay(600);
  await assert.rejects(env.get(revoked.roomId), {status: 403});
  account.awemes = handles;
  assertEnded((await env.get(ended.roomId)).monitor, null);
  assert.equal((await env.get(revoked.roomId)).monitor.state, 'error');
  assert.equal((await env.get(stopped.roomId)).monitor.state, 'stopped');
  assert.equal((await env.get(expired.roomId)).monitor.state, 'stopped');
  assert.equal(env.requests.length, 4);
  assert.deepEqual(env.rounds(), []);
});

test('模型请求发出后连接中断且无法确认能否重试时保留去重记录，停止后不自动重发', {timeout: 15_000}, async t => {
  const env = await fixture(t);
  env.interruptAnalysis = true;
  await env.dispatch(start);
  const result = await env.wait(roomId, row => row.monitor.state === 'error');
  assert.equal(result.monitor.nextAt, null);
  assert.deepEqual(result.records, []);
  assert.deepEqual(env.rounds(), [{at: origin, nextAt: origin + 120_000}]);
  env.interruptAnalysis = false;
  env.advance(120_000);
  await delay(550);
  assert.equal((await env.get(roomId)).monitor.state, 'error');
  assert.equal(env.requests.length, 1);
});
