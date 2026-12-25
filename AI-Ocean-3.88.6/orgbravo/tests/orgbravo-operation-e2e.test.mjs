import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer, request as httpRequest} from 'node:http';
import {createRequire} from 'node:module';
import {createServer as createUnixServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
import {DatabaseSync} from 'node:sqlite';
import {buffer, json} from 'node:stream/consumers';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {createChatGPT} from '../src/dashboard/chatgpt.mjs';
import {resource, shareScope} from '../src/dashboard/chatgpt-protocol.mjs';
import {startClient} from '../src/orgbravo/client.mjs';
import {inspectManaged, managedRequest} from '../src/orgbravo/managed-policy.mjs';
import {createOcean} from '../src/orgbravo/ocean.mjs';
import {oceanLogPaths, oceanPaths} from '../src/orgbravo/ocean-data.mjs';
import {createOceanTransport} from '../src/orgbravo/ocean-transport.mjs';
import {assertRoomCurrent, roomIdentity} from '../src/orgbravo/room-managed.mjs';
import {roomPlan} from '../src/orgbravo/room-plan.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {parseServerJson} from '../src/orgbravo/server-config.mjs';
import {orgbravoAppId as appId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';

const [first, second] = demoAccounts;
const {accountId, host: {roomId}} = first;
const projectId = '999106000000000001';
const unitId = '999107000000000001';
const smartId = '999105000000000001';
const taskId = '999109000000000001';
const missingId = '999102000000000099';
const nextRoomId = '999104000000000099';
const unit = {accountId, roomId, edition: 'marketing', id: unitId, enabled: false};
const task = {accountId, roomId, edition: 'task', id: taskId, enabled: false};
const project = {accountId, roomId, edition: 'standard', id: smartId, enabled: false};
const writePaths = new Map([
  ['/open_api/v3.0/promotion/status/update/', ['promotion', unitId]],
  ['/open_api/v3.0/project/status/update/', ['project', projectId]],
  ['/open_api/v3.0/promotion/budget/update/', ['budget', unitId]],
  ['/open_api/v3.0/promotion/bid/update/', ['bid', unitId]],
  ['/open_api/v3.0/std_project/update/', ['standard', smartId]],
  ['/open_api/v3.0/oc_project/tools_audience/status/update/', ['schedule', taskId]],
  ['/open_api/v3.0/oc_project/tools_audience/update/', ['task', taskId]],
]);
const amountTarget = ({edition, id}, field, fen) => ({accountId, roomId, edition, id, [field]: fen});
const prepare = target => ({action: 'prepare', target});
const confirm = requestId => ({action: 'confirm', requestId, confirmParentId: null});
const review = requestId => ({action: 'review', requestId});
const cancel = requestId => ({action: 'cancel', requestId});
const history = {action: 'history', accountId};
const beijingTime = ms => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ');
const requestKey = () => (BigInt('0x' + randomBytes(13).toString('hex')) + 1n).toString();
const manual = target => ({...prepare(target), requestId: requestKey(), source: 'manual'});
const model = 'orgbravo-isolated-model';
const allowedUnit = {edition: 'marketing', id: unitId, enable: false, pause: true};
const claim = () => ({action: 'claimManaged', roomId, accountId, leaseId: requestKey(),
  maxActions: 2, durationMinutes: 5, targets: [allowedUnit]});
const leaseAction = (action, {roomId, accountId, leaseId}) => ({action, roomId, accountId, leaseId});
const renew = lease => leaseAction('renewManaged', lease);
const release = lease => leaseAction('releaseManaged', lease);
const managedPrepare = (target, {leaseId}) => ({...manual(target), source: 'managed', leaseId});
const commit = requestId => ({action: 'commit', requestId, confirmParentId: null});
const authorization = {action: 'start', accountId, roomId, model, targetCostFen: 10_000, targetOrders: 100,
  maxActions: 1, durationMinutes: 5, targets: [allowedUnit]};
const stopManaged = {action: 'stop', roomId, accountId};
const rateTarget = rate => ({accountId, roomId, edition: 'task', id: taskId, rate});
const rateScope = (from, to) => ({edition: 'task', id: taskId, rateLimit: {from, to}});
const rateAuthorization = to => ({...authorization, targets: [rateScope(25, to)]});
const rateLease = (from, to) => ({...claim(), maxActions: 1, targets: [rateScope(from, to)]});
const pauseLease = ({edition, id}) => ({...claim(), maxActions: 1, targets: [{edition, id, enable: false, pause: true}]});
const enableLease = ({edition, id}) => ({...claim(), targets: [{edition, id, enable: true, pause: true}]});
const roomReports = [{accountId, fen: 4000}, {accountId: second.accountId, fen: 1234}];
const adjusted = rate => ({layer: 'rate', id: taskId, rate});
const adjust = {action: 'adjust', index: 1};
const yuan = fen => Math.trunc(fen / 100) + '.' + String(fen % 100).padStart(2, '0');
const jsonHeaders = {'Content-Type': 'application/json'};
const require = createRequire(import.meta.url);
let playwright;
try { playwright = require(process.env.PLAYWRIGHT_PATH || 'playwright'); }
catch (error) {
  if (process.env.PLAYWRIGHT_PATH || error.code !== 'MODULE_NOT_FOUND') throw error;
}

async function request(url, body, headers) {
  const response = await fetch(url, {method: body ? 'POST' : 'GET', headers: {...jsonHeaders, ...headers},
    body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(10_000)});
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return {status: response.status, data: await response.json(), clockLead: response.headers.get('x-orgbravo-clock-lead-ms')};
}

async function control(url, token, body, headers) {
  const req = httpRequest(url + '/api/control', {method: 'POST', agent: false, signal: AbortSignal.timeout(10_000),
    headers: {...jsonHeaders, Authorization: 'Bearer ' + token, ...headers}});
  const reply = once(req, 'response');
  req.end(JSON.stringify(body));
  const [res] = await reply;
  assert.equal(res.headers['cache-control'], 'no-store');
  let raw = '';
  for await (const chunk of res) raw += chunk;
  return {status: res.statusCode, data: JSON.parse(raw)};
}

async function success(pending) {
  const {status, data} = await pending;
  assert.equal(status, 200, data.error);
  assert.equal(data.ok, true);
  return data;
}

async function denied(pending, expected) {
  const {status, data} = await pending;
  assert.equal(status, expected);
  assert.deepEqual(Object.keys(data), ['error']);
  assert.match(data.error, /[\p{Script=Han}]/u);
}

async function state(origin) {
  const {status, data} = await request(origin + '/api/state', undefined, {});
  assert.equal(status, 200, data.error);
  assert.equal(data.company, 'orgbravo');
  assert.equal(data.version, '2.0');
  return data;
}

function local(origin, path, body, headers) {
  return request(origin + path, body, {Origin: origin, 'X-Orgbravo': '2.0', ...headers});
}

function operation(origin, body) {
  return local(origin, '/api/operation', body, {});
}

function managed(origin, body) {
  return local(origin, '/api/managed', body, {});
}

async function eventually(check, message) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, message);
    await delay(10);
  }
}

async function leaseReceipt(f, index, body, expiresAt) {
  const {accountId, roomId, leaseId} = body;
  const result = await success(f.control(index, body));
  const {leaseUntil} = result;
  if (body.action === 'releaseManaged') assert.equal(leaseUntil, null);
  else {
    assert.ok(Number.isSafeInteger(leaseUntil) && leaseUntil > f.now());
    assert.ok(leaseUntil <= Math.min(f.now() + 90_000, expiresAt));
  }
  assert.deepEqual(result, {ok: true, accountId, roomId, leaseId, leaseUntil});
  return leaseUntil;
}

function ticket(receipt, target, expected, previous) {
  assert.equal(receipt.ok, true);
  assert.match(receipt.requestId, /^[1-9]\d{0,31}$/u);
  assert.deepEqual(receipt.target, target);
  assert.equal(receipt.projectId, target.edition === 'marketing' ? projectId : smartId);
  assert.equal(receipt.state, expected);
  assert.equal(receipt.route, 'api');
  assert.equal(Object.hasOwn(receipt, 'permitUntil'), false);
  assert.equal(receipt.previous, previous);
  assert.equal(typeof receipt.parentRequired, 'boolean');
  assert.ok(Number.isSafeInteger(receipt.expiresAt));
  assert.match(receipt.message, /[\p{Script=Han}]/u);
  return receipt;
}

function writable(ticket, now) {
  assert.ok(ticket.expiresAt > now() && ticket.expiresAt <= now() + 90_000);
  assert.equal(ticket.parentRequired, false);
}

async function startPlatform(directory, now, source) {
  const db = new DatabaseSync(join(directory, 'platform.sqlite'));
  db.exec('CREATE TABLE ad(id TEXT PRIMARY KEY, enabled INTEGER NOT NULL, rate INTEGER, bidFen INTEGER, budgetFen INTEGER) STRICT');
  const insert = db.prepare('INSERT INTO ad VALUES(?,1,?,?,?)');
  for (const id of [projectId, unitId, smartId]) insert.run(id, null, 3800, 150_000);
  insert.run(taskId, 25, 4750, 28_000);
  const byId = db.prepare('SELECT enabled,rate,bidFen,budgetFen FROM ad WHERE id=?');
  const saveSwitch = db.prepare('UPDATE ad SET enabled=? WHERE id=?');
  const saveRate = db.prepare('UPDATE ad SET rate=?,bidFen=? WHERE id=?');
  const saveBid = db.prepare('UPDATE ad SET bidFen=? WHERE id=?');
  const saveBudget = db.prepare('UPDATE ad SET budgetFen=? WHERE id=?');
  const all = db.prepare('SELECT * FROM ad ORDER BY id');
  const original = all.all();
  const events = [], writes = [], failures = [];
  const roomSpend = new Map();
  let gate, outage = false, interrupt = false, listed = true, endedAt = null, settingType = 'RATIO';
  let nextStart = null, rejectParent = false;
  let deferBid = false, delayedBid = null, deepRate = null, missingTaskMetric = null, taskSpendFen = null;
  const token = randomBytes(32).toString('base64url');
  const socketPath = join(directory, 'local.sock');
  const broker = createUnixServer(socket => {
    socket.on('error', error => failures.push(error));
    const expiresAt = Math.max(Date.now(), now()) + 600_000;
    socket.end(JSON.stringify({app_id: appId, access_token: token, access_token_expires_at: expiresAt}));
  });

  async function holdAt(kind) {
    if (!gate?.waiting.delete(kind)) return;
    if (!gate.waiting.size) gate.ready.resolve();
    if (gate.kind === kind) await gate.release.promise;
  }

  function hold(kind) {
    assert.equal(gate, undefined);
    const waiting = new Set([kind]);
    if (kind === '读取单元') waiting.add('读取单元父项目');
    if (kind === '读取项目') waiting.add('读取任务');
    if (kind === '读取任务') waiting.add('读取项目');
    gate = {kind, waiting, ready: Promise.withResolvers(), release: Promise.withResolvers()};
    return {ready: gate.ready.promise, reached: () => waiting.size === 0,
      release() { gate.release.resolve(); gate = undefined; }};
  }

  async function deliver(res, data) {
    await holdAt('写入');
    if (interrupt) {
      interrupt = false;
      outage = true;
      res.destroy();
      return;
    }
    res.end(JSON.stringify({code: 0, request_id: requestKey(), data}));
  }

  function writeAmount(res, body, layer, id) {
    const advertiser_id = BigInt(accountId);
    const data = id === unitId ? body.data[0] : body;
    const budget = Object.hasOwn(data, 'budget');
    const value = budget ? data.budget : id === taskId ? data.delivery_setting.cpa_bid :
      id === unitId ? data.bid : data.cpa_bid;
    assert.ok(Number.isFinite(value) && value > 0);
    const fen = Math.round(value * 100);
    const change = budget ? {budget_mode: id === taskId ? 'BUDGET_MODE_SET' : 'BUDGET_MODE_DAY', budget: value}
      : id === unitId ? {bid: value} : {cpa_bid: value};
    let reply;
    if (id === unitId) {
      assert.equal(layer, budget ? 'budget' : 'bid');
      assert.deepEqual(body, {advertiser_id, data: [{promotion_id: BigInt(unitId), ...change}]});
      reply = {promotion_ids: [JSON.rawJSON(id)], errors: []};
    } else if (id === smartId) {
      assert.deepEqual(body, {advertiser_id, project_id: BigInt(smartId), ...change});
      reply = {project_id: JSON.rawJSON(id)};
    } else {
      if (!budget) assert.equal(settingType, 'ABSOLUTE');
      assert.deepEqual(body, {advertiser_id, schedule_id: BigInt(taskId),
        ...(budget ? change : {delivery_setting: change})});
      reply = {};
    }
    assert.equal((budget ? saveBudget : saveBid).run(fen, id).changes, 1);
    writes.push({id, [budget ? 'budgetFen' : 'bidFen']: fen});
    events.push('写入');
    return deliver(res, reply);
  }

  async function writeAd(req, res) {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    assert.ok(req.headers['access-token'] === token);
    assert.ok(writePaths.has(req.url), '平台写入接口超出范围');
    const [layer, defaultId] = writePaths.get(req.url);
    const body = JSON.parse(raw, (key, value, context) => {
      if (typeof value !== 'number') return value;
      if (!['budget', 'cpa_bid', 'bid'].includes(key)) return BigInt(context.source);
      assert.match(context.source, /^\d+(?:\.\d{1,2})?$/u);
      return value;
    });
    const id = layer === 'project' && body.data[0].project_id === BigInt(smartId) ? smartId : defaultId;
    if (layer === 'task' && Object.hasOwn(body.delivery_setting ?? {}, 'cpa_bid_rate')) {
      const rate = Number(body.delivery_setting.cpa_bid_rate);
      assert.ok(Number.isSafeInteger(rate) && rate >= 5 && rate <= 50);
      assert.equal(settingType, 'RATIO');
      assert.deepEqual(body, {advertiser_id: BigInt(accountId), schedule_id: BigInt(id),
        delivery_setting: {cpa_bid_rate: BigInt(rate)}});
      const original = byId.get(id);
      const parent = byId.get(smartId);
      const nextBid = parent.bidFen * (100 + rate) / 100;
      assert.equal(original.bidFen, Math.round(parent.bidFen * (100 + original.rate) / 100));
      assert.ok(Number.isSafeInteger(nextBid) && nextBid > 0);
      assert.equal(delayedBid, null);
      if (deferBid) delayedBid = nextBid;
      assert.equal(saveRate.run(rate, deferBid ? original.bidFen : nextBid, id).changes, 1);
      deferBid = false;
      writes.push({layer: 'rate', id, rate});
      events.push('写入');
      return deliver(res, {});
    }
    if (['standard', 'task', 'bid', 'budget'].includes(layer)) return writeAmount(res, body, layer, id);
    const opt_status = body.data[0].opt_status;
    assert.ok(['ENABLE', 'DISABLE'].includes(opt_status));
    const reference = layer === 'schedule' ? {schedule_ids: [BigInt(id)]} : {[layer + '_id']: BigInt(id)};
    assert.deepEqual(body, {advertiser_id: BigInt(accountId), data: [{...reference, opt_status}]});
    const enabled = opt_status === 'ENABLE';
    if (id === projectId) assert.equal(enabled, true);
    writes.push({layer, id, enabled});
    events.push('写入');
    if (id === projectId && rejectParent) {
      rejectParent = false;
      const errors = [{project_id: JSON.rawJSON(id), error_message: '合成平台拒绝开启父项目'}];
      return res.end(JSON.stringify({code: 0, request_id: requestKey(), data: {errors}}));
    }
    assert.equal(saveSwitch.run(Number(enabled), id).changes, 1);
    await deliver(res, {[layer + '_ids']: [JSON.rawJSON(id)]});
  }

  async function readAds(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    assert.ok(url.pathname.startsWith('/open_api/'));
    const path = url.pathname.slice('/open_api/'.length);
    assert.ok(Object.values(oceanPaths).includes(path) || path === oceanLogPaths.list);
    const params = Object.fromEntries(url.searchParams);
    assert.ok((path === oceanPaths.grants ? params.access_token : req.headers['access-token']) === token);
    delete params.access_token;
    for (const key of ['page', 'page_size', 'page_info', 'dimensions', 'filtering']) {
      if (key in params && !(key === 'filtering' && path === oceanPaths.audience)) params[key] = JSON.parse(params[key]);
    }
    const targeted = params.advertiser_id === accountId;
    if (targeted && path === oceanPaths.parents) await holdAt('读取单元父项目');
    if (targeted && path === oceanPaths.standard) {
      events.push('读取项目');
      await holdAt('读取项目');
    }
    if (targeted && path === oceanPaths.marketing) {
      events.push(outage ? '读取失败' : '读取单元');
      await holdAt('读取单元');
      if (outage) return res.writeHead(503).end();
    }
    if (targeted && path === oceanPaths.audience && outage) {
      events.push('读取任务失败');
      return res.writeHead(503).end();
    }
    const demo = new URL(source.url);
    demo.pathname = '/' + path;
    demo.searchParams.set('params', JSON.stringify(params));
    const reply = await fetch(demo, {redirect: 'error', signal: AbortSignal.timeout(3_000)});
    if (path === oceanLogPaths.list) {
      assert.deepEqual(Object.keys(params).sort(), ['advertiser_id', 'end_time', 'page', 'page_size', 'start_time']);
      assert.ok([accountId, second.accountId].includes(params.advertiser_id));
      assert.equal(params.page, 1);
      assert.equal(params.page_size, 20);
      assert.ok(params.start_time <= params.end_time && params.end_time < beijingTime(now()));
      assert.equal(reply.status, 400);
      const body = await reply.json();
      assert.deepEqual(body, {error: '演示数据请求无效'});
      return res.writeHead(reply.status).end(JSON.stringify(body));
    }
    assert.equal(reply.status, 200);
    const data = await reply.json();
    if (targeted && path === oceanPaths.report && (missingTaskMetric || taskSpendFen !== null)) {
      for (const row of data.rows) {
        if (row.dimensions.audience_adjustment_id !== taskId) continue;
        if (missingTaskMetric) delete row.metrics[missingTaskMetric];
        if (taskSpendFen !== null) row.metrics.stat_cost = yuan(taskSpendFen);
      }
    }
    if (path === oceanPaths.enterprise && !listed) {
      data.accounts = data.accounts.filter(row => row.account_id !== accountId);
    }
    if (path === oceanPaths.rooms) {
      for (const row of data.list.filter(row => row.room_id === roomId)) {
        const fen = roomSpend.get(params.advertiser_id);
        if (fen !== undefined) row.fields = {...row.fields, std_ad_cost_amount_td: yuan(fen)};
        if (endedAt !== null) Object.assign(row, {room_status: 'END', room_finish_time: beijingTime(endedAt)});
        if (nextStart !== null) Object.assign(row, {room_id: nextRoomId, room_create_time: beijingTime(nextStart)});
      }
    }
    if (targeted && [oceanPaths.marketing, oceanPaths.parents, oceanPaths.standard].includes(path)) {
      for (const row of data.list) {
        const ad = byId.get(row.promotion_id ?? row.project_id);
        if (ad) row.opt_status = ad.enabled ? 'ENABLE' : 'DISABLE';
        if (ad && path !== oceanPaths.parents) {
          if (path === oceanPaths.marketing) {
            delete row.cpa_bid;
            row.bid = yuan(ad.bidFen);
          } else row.cpa_bid = yuan(ad.bidFen);
          row.budget_mode = 'BUDGET_MODE_DAY';
          row.budget = yuan(ad.budgetFen);
        }
      }
    }
    if (targeted && path === oceanPaths.audience) {
      for (const row of data.list) {
        await holdAt('读取任务');
        const ad = byId.get(row.schedule_id);
        row.second_status = ad.enabled ? [] : ['DISABLE'];
        row.delivery_setting.setting_type = settingType;
        if (settingType === 'ABSOLUTE') delete row.delivery_setting.cpa_bid_rate;
        else row.delivery_setting.cpa_bid_rate = ad.rate + '%';
        row.budget_mode = 'BUDGET_MODE_SET';
        row.delivery_setting.cpa_bid = yuan(ad.bidFen);
        if (deepRate !== null) row.delivery_setting.deep_bid_rate = deepRate + '%';
        row.budget = yuan(ad.budgetFen);
        events.push('读取任务');
      }
    }
    res.end(JSON.stringify({code: 0, data}));
  }

  async function serve(req, res) {
    res.setHeader('Content-Type', 'application/json');
    try {
      if (req.method === 'POST') return await writeAd(req, res);
      assert.equal(req.method, 'GET');
      await readAds(req, res);
    } catch (error) {
      failures.push(error);
      res.writeHead(422).end();
    }
  }
  const requests = new Set();
  const server = createServer((req, res) => {
    const pending = serve(req, res).finally(() => requests.delete(pending));
    requests.add(pending);
  });
  async function close() {
    gate?.release.resolve();
    await Promise.all([server, broker].map(service => new Promise(resolve => service.close(resolve))));
    await Promise.all(requests);
    db.close();
    assert.deepEqual(failures, []);
  }
  let get, write;
  try {
    broker.listen(socketPath);
    await once(broker, 'listening');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    get = createOceanTransport({appId, socketPath, root: 'http://127.0.0.1:' + port + '/open_api/',
      apiTimeoutMs: 5_000, grantTimeoutMs: 2_000, maxResponseBytes: 1_048_576, onIssue: null, throttle: null});
    write = createLoopbackWriter({appId, socketPath, port, now});
  } catch (error) {
    await close();
    throw error;
  }

  return {
    ocean: createOcean({get}), write, writes, events, hold, close,
    interruptReceipt() { interrupt = true; },
    recover() { outage = false; },
    delist() { listed = false; },
    setPricingMode(mode) { settingType = mode; },
    setDeepRate(rate) { deepRate = rate; },
    omitTaskMetric(field) { missingTaskMetric = field; },
    setTaskSpend(fen) { taskSpendFen = fen; },
    setBid(id, fen) { assert.equal(saveBid.run(fen, id).changes, 1); },
    setBudget(id, fen) { assert.equal(saveBudget.run(fen, id).changes, 1); },
    delayTaskBid() { deferBid = true; },
    publishTaskBid() {
      assert.ok(Number.isSafeInteger(delayedBid));
      assert.equal(saveBid.run(delayedBid, taskId).changes, 1);
      delayedBid = null;
    },
    declineParent() { rejectParent = true; },
    reportRoomSpend(id, fen) { roomSpend.set(id, fen); },
    omitRoomSpend(id) { roomSpend.delete(id); },
    nextRoom() { nextStart = now(); },
    end() { endedAt = now(); },
    setSwitch(id, enabled) { assert.equal(saveSwitch.run(Number(enabled), id).changes, 1); },
    read: id => byId.get(id),
    verifyOriginal() {
      assert.equal(settingType, 'RATIO');
      assert.equal(deepRate, null);
      assert.equal(missingTaskMetric, null);
      assert.equal(taskSpendFen, null);
      assert.equal(delayedBid, null);
      assert.deepEqual(all.all(), original);
    },
    checkPrivate(text) { assert.ok(!text.includes(token), '合成平台授权字段进入浏览器'); },
  };
}

const defaultReads = new Map([['overview', 'read'], ['maintenance', 'list'], ['safety', 'list']]);

function checkDefaultRead(body, center) {
  const domain = body?.domain;
  const action = defaultReads.get(domain);
  assert.ok(action, '工作台默认读取超出范围');
  assert.deepEqual(body, {...(center && {action: 'workspace'}), domain, request: {action}});
}

async function startModelDesk(directory, now, centerUrl, token) {
  const access = randomBytes(32).toString('base64url');
  const commands = [], queries = [], failures = [], workspaceReads = [];
  const refreshes = [], checks = [];
  const started = performance.now();
  const receivedBy = new Map();
  const decision = Promise.withResolvers();
  let legacySnapshot = false;
  function checkPrivate(text) {
    assert.ok(!text.includes(access) && !text.includes(token), '设备或模型令牌进入页面或模型输入');
    assert.ok(!text.includes('leaseId') && !commands.some(row => row.leaseId && text.includes(row.leaseId)),
      '托管租约泄露到页面或模型输入');
  }

  async function handle(req, res) {
    let raw = '';
    for await (const part of req) raw += part;
    if (req.url === '/v1/responses') {
      assert.equal(req.method, 'POST');
      assert.ok(req.headers.authorization === 'Bearer ' + access);
      checkPrivate(raw);
      assert.ok([accountId, roomId, first.host.awemeId, first.host.anchorId, projectId, unitId, taskId, smartId,
        second.accountId].every(id => !raw.includes(id)), '模型请求包含完整的业务 ID');
      const body = JSON.parse(raw);
      assert.equal(body.model, model);
      assert.equal(body.store, false);
      assert.equal(body.stream, true);
      assert.equal(body.input.length, 1);
      assert.equal(body.input[0].role, 'user');
      queries.push(JSON.parse(body.input[0].content));
      const choice = await decision.promise;
      if (res.destroyed) return;
      if (choice === null) {
        res.writeHead(429, jsonHeaders).end(JSON.stringify({error: {code: 'rate_limit_exceeded'}}));
        return;
      }
      const text = JSON.stringify(choice);
      const events = [{type: 'response.output_text.delta', delta: JSON.stringify({text})}, {type: 'response.completed'}];
      res.writeHead(200, {'Content-Type': 'text/event-stream'}).end(
        events.map(row => 'data: ' + JSON.stringify(row) + '\n\n').join(''));
      return;
    }
    assert.ok(['/api/state', '/api/refresh', '/api/watch', '/api/control'].includes(req.url));
    assert.ok(req.headers.authorization === 'Bearer ' + token);
    if (req.url === '/api/control') {
      const command = parseServerJson(Buffer.from(raw));
      if (command.action === 'workspace') {
        assert.equal(req.method, 'POST');
        assert.equal(req.headers.origin, undefined);
        assert.equal(req.headers['content-type'], 'application/json');
        if (command.domain === 'safety' && ['startRoom', 'renewRoom', 'stopRoom'].includes(command.request.action)) {
          commands.push(command.request);
        } else {
          checkDefaultRead(command, true);
          workspaceReads.push(command);
        }
      } else if (command.action === 'creation' && command.operation === 'list' && command.roomLeaseId) {
        assert.equal(command.roomLeaseId, commands[0].leaseId);
        assert.equal(command.roomId, roomId);
        assert.ok(commands[0].accountIds.includes(command.accountId));
        assert.ok(['standard', 'marketing'].includes(command.edition));
      } else {
        receivedBy.set(command, now() + Math.ceil(performance.now() - started));
        commands.push(command);
      }
    }
    const headers = {...req.headers, host: new URL(centerUrl).host};
    const outbound = httpRequest(centerUrl + req.url, {method: req.method, headers, agent: false,
      signal: AbortSignal.timeout(10_000)});
    const reply = once(outbound, 'response');
    res.once('close', () => outbound.destroy());
    outbound.end(raw);
    const [response] = await reply;
    if (req.url === '/api/refresh') {
      assert.equal(req.method, 'POST');
      refreshes.push({at: now(), body: JSON.parse(raw), status: response.statusCode});
    }
    if (refreshes.length && !legacySnapshot && req.url === '/api/state' && response.statusCode === 200) {
      const bytes = await buffer(response);
      const {accounts, controlAccountIds} = JSON.parse(bytes);
      const scope = req.headers['x-orgbravo-detail'];
      const row = accounts.find(item => item.accountId === scope);
      checks.push({scope, at: now(), detailAt: row?.detailAt, stale: row?.stale,
        controlled: controlAccountIds.includes(scope), commands: commands.length});
      res.writeHead(response.statusCode, response.headers).end(bytes);
      return;
    }
    if (legacySnapshot && req.url === '/api/state' && response.statusCode === 200) {
      const snapshot = await json(response);
      for (const room of snapshot.rooms) delete room.costBasis;
      const replyHeaders = {...response.headers};
      delete replyHeaders['content-length'];
      res.writeHead(response.statusCode, replyHeaders).end(JSON.stringify(snapshot));
      return;
    }
    res.writeHead(response.statusCode, response.headers);
    response.pipe(res);
  }
  const server = createServer((req, res) => {
    handle(req, res).catch(error => {
      failures.push(error);
      res.writeHead(500).end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  function chatFetch(address, init) {
    assert.equal(address, resource + '/responses');
    return fetch(origin + '/v1/responses', {...init, redirect: 'error'});
  }
  let client;
  async function close() {
    try { await client?.close(); }
    finally {
      decision.resolve({action: 'hold'});
      await new Promise(resolve => server.close(resolve));
    }
    assert.deepEqual(failures, []);
  }
  try {
    client = await startClient({directory, port: 0, now, token, centerUrl: origin, chatFetch});
    createChatGPT({directory, now}).close();
    const db = new DatabaseSync(join(directory, 'chatgpt', 'session.sqlite'));
    try {
      const session = {access, scopes: [shareScope], expires: now() + 600_000, catalog: {at: now(), slugs: [model]}};
      db.prepare('INSERT INTO registrations(client,subject,email,session) VALUES(?,?,?,?)')
        .run('local-test', 'isolated', 'operator@example.invalid', JSON.stringify(session));
      db.prepare('UPDATE local_host SET selected=? WHERE id=1').run('local-test');
    } finally {
      db.close();
    }
  } catch (error) {
    await close();
    throw error;
  }
  return {url: client.url, close, checkPrivate, commands, workspaceReads, receivedBy, queries, refreshes, checks, answer: decision.resolve,
    useLegacySnapshot() { legacySnapshot = true; },
    exhaustQuota() { decision.resolve(null); }};
}

function setup(t) {
  return setupRoom(t, [], 0);
}

function setupRoom(t, reports, elapsedMs) {
  return setupRoomAt(t, reports, elapsedMs, Date.parse('2026-12-15T12:00:00+08:00'));
}

async function setupRoomAt(t, reports, elapsedMs, at) {
  const directory = await mkdtemp(join(tmpdir(), 'td-operations-'));
  const tokens = Array.from({length: 3}, () => randomBytes(32).toString('base64url'));
  const devices = tokens.map((token, index) => ({
    id: 'device-' + index, tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds: [accountId, second.accountId, missingId],
    ...(index < 2 && {controlAccountIds: [accountId, missingId]}),
  }));
  const clients = [], browsers = [];
  let startedAt;
  const now = () => at + (startedAt === undefined ? 0 : Math.floor(performance.now() - startedAt));
  let center, source, platform, modelDesk;
  const daily = new Map(reports.map(row => [row.accountId, row.dailyFen]));
  const extraSpendFen = new Map();
  async function stop() {
    try { await Promise.all(clients.splice(0).map(client => client.close())); }
    finally { await center?.close(); }
  }
  t.after(async () => {
    const cleanup = [...browsers.map(browser => () => browser.close()), stop, () => platform?.close(),
      () => source?.close(), () => rm(directory, {recursive: true, force: true})];
    const errors = [];
    for (const close of cleanup) {
      try { await close(); }
      catch (error) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, '隔离服务清理失败');
  });
  source = await startDemoSources({now, openedAt: at - elapsedMs,
    spendFen: ({sampleFen, accountId: id}) => (daily.get(id) ?? sampleFen) + (extraSpendFen.get(id) ?? 0)});
  platform = await startPlatform(directory, now, source);
  for (const {accountId: id, fen} of reports) platform.reportRoomSpend(id, fen);

  const collection = [accountId, second.accountId];
  async function start(collectionAccountIds) {
    center = await startCenter({directory: join(directory, 'center'), devices, ocean: platform.ocean,
      collectionAccountIds,
      orderNames: {[first.host.awemeId]: first.host.name}, anchorLabels: {[first.host.awemeId]: first.host.name},
      write: platform.write, orders: source.orders, port: 0, host: '127.0.0.1', spiTasks: [], now, intervalMs: 3_600_000});
    await center.center.tick();
    for (const [index, token] of [...tokens, tokens[0]].entries()) {
      clients.push(await startClient({directory: join(directory, 'desk-' + index), token, port: 0, now,
        centerUrl: center.url, demo: index === tokens.length}));
    }
  }
  await start(collection);

  async function collectAccount() {
    await success(local(clients[0].url, '/api/refresh', {accountIds: [accountId]}, {}));
    await center.center.tick();
    const view = await state(clients[0].url);
    return view.accounts.find(row => row.accountId === accountId);
  }

  async function refresh() {
    const account = await collectAccount();
    assert.equal(account.stale, false);
    assert.equal(account.detailPartial, false);
    assert.equal(account.detail.partial, false);
    return account.detail;
  }

  return {
    now, platform, refresh, collectAccount, advance(ms) { at += ms; },
    runClock() { startedAt ??= performance.now(); },
    addSpend(id, fen) { extraSpendFen.set(id, (extraSpendFen.get(id) ?? 0) + fen); },
    trackBrowser(browser) { browsers.push(browser); },
    get urls() { return clients.map(client => client.url); },
    get modelDesk() { return modelDesk; },
    get center() { return center; },
    control(index, input) {
      return control(center.url, tokens[index], input, {});
    },
    browserControl(headers, body) { return control(center.url, tokens[0], body, headers); },
    async connectModel() {
      modelDesk = await startModelDesk(join(directory, 'model-desk'), now, center.url, tokens[0]);
      clients.push(modelDesk);
      return modelDesk;
    },
    async closeModel() {
      assert.equal(clients.at(-1), modelDesk);
      await clients.pop().close();
    },
    allowRoom(index) {
      center.replaceDevices(devices.map((device, offset) => offset === index ?
        {...device, controlAccountIds: [accountId, second.accountId]} : device));
    },
    revoke() {
      center.replaceDevices([{...devices[0], controlAccountIds: []}, ...devices.slice(1)]);
    },
    async restart() { await stop(); await start(collection); },
    async narrow() { await stop(); await start([second.accountId]); },
    checkPrivate(text) {
      platform.checkPrivate(text);
      modelDesk?.checkPrivate(text);
      assert.ok(!tokens.some(token => text.includes(token)), '设备令牌进入浏览器');
    },
  };
}

async function spendFixture(t, reports, operator) {
  const f = await setup(t);
  f.allowRoom(operator);
  f.addSpend(accountId, 5000);
  f.addSpend(second.accountId, 1234);
  for (const {accountId: id, fen} of reports) f.platform.reportRoomSpend(id, fen);
  return f;
}

async function startOperation(fixture, target, previous) {
  const receipt = ticket(await success(operation(fixture.urls[0], prepare(target))), target, 'prepared', previous);
  writable(receipt, fixture.now);
  return receipt.requestId;
}

async function submit(fixture, target, previous) {
  const {events, writes} = fixture.platform;
  const count = writes.length;
  const id = await startOperation(fixture, target, previous);
  assert.equal(writes.length, count);
  const before = events.length;
  const result = ticket(await success(operation(fixture.urls[0], confirm(id))), target, 'verified', previous);
  assert.equal(result.requestId, id);
  assert.equal(writes.length, count + 1);
  const read = {standard: '读取项目', marketing: '读取单元', task: '读取任务'}[target.edition];
  const evidence = events.slice(before).filter(event => event === read || event === '写入');
  assert.deepEqual(evidence, [read, '写入', read]);
  return id;
}

function promotion(enabled) {
  return {layer: 'promotion', id: unitId, enabled};
}

test('工作台按设备和线上目录取交集，只读设备及演示仅能预演，拒绝跨域和越权', {timeout: 30_000}, async t => {
  const f = await setup(t);
  const [operator, peer, observer, demo] = f.urls;
  const callsBefore = f.platform.events.length;
  for (const url of [operator, peer, observer, demo]) {
    const view = await state(url);
    assert.deepEqual(view.accounts.map(row => row.accountId), [accountId, second.accountId]);
    assert.deepEqual(view.controlAccountIds, [operator, peer].includes(url) ? [accountId] : []);
    assert.equal(view.rooms.find(row => row.roomId === roomId).status, 'LIVING');
    assert.equal(view.accounts[0].stale, false);
    for (const target of [unit, task, project]) {
      const preview = await success(local(url, '/api/control', {action: 'preview', ...target}, {}));
      assert.equal(preview.executable, false);
      assert.equal(preview.route, 'api');
      assert.match(preview.message, /证据已核实/u);
    }
    await denied(local(url, '/api/control', manual(unit), {}), 403);
  }
  assert.equal(f.platform.events.length, callsBefore);
  assert.equal((await state(demo)).demo, true);
  await denied(operation(demo, prepare(unit)), 403);
  await denied(operation(observer, prepare(unit)), 403);
  await denied(f.control(2, manual(unit)), 403);
  await denied(f.control(2, history), 403);
  const outside = {...unit, accountId: second.accountId, id: '999107000000000002'};
  await denied(operation(operator, prepare(outside)), 403);
  await denied(f.control(0, manual(outside)), 403);
  await denied(f.control(0, manual({...unit, accountId: missingId})), 403);
  await denied(local(operator, '/api/operation', prepare(unit), {Origin: observer}), 403);
  await denied(local(operator, '/api/operation', prepare(unit), {'X-Orgbravo': '1.01'}), 403);
  await denied(request(f.center.url + '/api/control', manual(unit), {}), 401);
  await denied(local(f.center.url, '/api/control', manual(unit), {}), 403);
  await denied(f.browserControl({Origin: operator}, manual(unit)), 403);
  await denied(f.browserControl({'Sec-Fetch-Site': 'same-origin'}, manual(unit)), 403);
  assert.deepEqual(await success(f.control(0, history)), {ok: true, rows: []});
  for (const body of [manual(unit), {...prepare(unit), source: 'managed'}, {action: 'permit', requestId: '1', observed: true},
    {action: 'commit', requestId: '1', confirmParentId: null}, {...history, deviceId: 'device-1'}]) {
    await denied(operation(operator, body), 400);
  }
  for (const target of [{...unit, id: Number(unitId)}, {...unit, budgetFen: 42}, {...task, enabled: true, rate: 30},
    {...rateTarget(30), bidFen: 4900}, {...amountTarget(project, 'budgetFen', 130_000), bidFen: 3900},
    amountTarget(unit, 'budgetFen', -1), amountTarget(project, 'bidFen', 12.5), amountTarget(task, 'bidFen', '4800'),
    amountTarget(project, 'budgetFen', Number.MAX_SAFE_INTEGER + 1), amountTarget(unit, 'bidFen', 0),
    {...unit, enabled: 0}, {accountId, roomId, edition: 'task', id: taskId, rate: 30.1},
    {accountId, roomId, edition: 'marketing', id: unitId, rate: 30}]) {
    await denied(operation(operator, prepare(target)), 400);
    await denied(f.control(0, manual(target)), 400);
  }
  await denied(operation(operator, prepare({...unit, roomId: '999104000000000003'})), 409);
  await denied(operation(operator, prepare({...project, id: '999108000000000001'})), 409);
  const status = {action: 'status'};
  assert.deepEqual(await success(local(operator, '/api/managed', status, {})), {ok: true, sessions: []});
  await denied(local(demo, '/api/managed', status, {}), 403);
  await denied(local(operator, '/api/managed', {action: 'start', roomId, accountId}, {}), 400);
  assert.deepEqual(await success(operation(operator, history)), {ok: true, rows: []});
  assert.equal(f.center.db.prepare('SELECT COUNT(*) AS n FROM td_control_receipt').get().n, 0);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('两设备同时申请同户不同对象，只保留一笔，其他设备无权确认、复核或取消', {timeout: 30_000}, async t => {
  const f = await setup(t);
  const urls = f.urls.slice(0, 2);
  const targets = [unit, task];
  const results = await Promise.all(urls.map((url, index) => operation(url, prepare(targets[index]))));
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
  assert.equal(f.center.db.prepare("SELECT COUNT(*) AS n FROM td_control_receipt WHERE state='granted'").get().n, 1);
  const index = results.findIndex(result => result.status === 200);
  const owner = urls[index], other = urls[1 - index];
  const receipt = ticket(results[index].data, targets[index], 'prepared', true);
  writable(receipt, f.now);
  const {requestId} = receipt;
  assert.deepEqual((await success(operation(owner, history))).rows, [receipt]);
  assert.deepEqual((await success(operation(other, history))).rows, []);
  await denied(operation(other, confirm(requestId)), 409);
  for (const body of [review(requestId), cancel(requestId), {action: 'commit', requestId, confirmParentId: null}]) {
    await denied(f.control(1 - index, body), 403);
  }
  await denied(operation(owner, {...confirm(requestId), confirmParentId: projectId}), 400);
  ticket(await success(operation(owner, cancel(requestId))), receipt.target, 'cancelled', true);
  await denied(operation(owner, confirm(requestId)), 409);
  const next = ticket(await success(operation(other, prepare(unit))), unit, 'prepared', true);
  assert.notEqual(next.requestId, requestId);
  f.advance(next.expiresAt - f.now() + 1);
  await denied(operation(other, confirm(next.requestId)), 409);
  ticket(await success(operation(other, review(next.requestId))), unit, 'expired', true);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('启停仅在一次明确确认后写入，写前核实和写后回读均走平台接口，按完整 ID 恢复', {timeout: 30_000}, async t => {
  const f = await setup(t);
  const [url] = f.urls;
  const original = await f.refresh();
  const initial = {...unit, enabled: true};
  const unchanged = ticket(await success(operation(url, prepare(initial))), initial, 'unchanged', true);
  await denied(operation(url, confirm(unchanged.requestId)), 409);
  assert.deepEqual(f.platform.writes, []);

  const requestId = await submit(f, unit, true);
  await denied(operation(url, confirm(requestId)), 409);
  const replay = await success(f.control(0, {action: 'commit', requestId, confirmParentId: null}));
  ticket(replay, unit, 'verified', true);
  assert.deepEqual(f.platform.writes, [promotion(false)]);
  const stopped = await f.refresh();
  assert.deepEqual(stopped, {...original, marketing: [{...original.marketing[0], enabled: false}]});
  assert.notEqual(await submit(f, initial, false), requestId);
  assert.deepEqual(await f.refresh(), original);

  await submit(f, task, true);
  const detail = await f.refresh();
  assert.deepEqual(detail, {...original, tasks: [{...original.tasks[0], enabled: false, reasons: ['DISABLE']}]});
  await submit(f, {...task, enabled: true}, false);
  assert.deepEqual(await f.refresh(), original);
  assert.deepEqual(f.platform.writes, [promotion(false), promotion(true),
    {layer: 'schedule', id: taskId, enabled: false}, {layer: 'schedule', id: taskId, enabled: true}]);
  f.platform.verifyOriginal();
});

test('平台已写入时并发确认、原请求重放、回执丢失及中心重启均不重发，按原请求只读复核', {
  timeout: 30_000,
}, async t => {
  const f = await setup(t);
  const [url, peer] = f.urls;
  const {platform} = f;
  const original = await f.refresh();
  const requestId = await startOperation(f, unit, true);
  const commit = {action: 'commit', requestId, confirmParentId: null};
  const gate = platform.hold('写入');
  platform.interruptReceipt();
  const firstConfirm = operation(url, confirm(requestId));
  try {
    assert.equal(await Promise.race([gate.ready, firstConfirm]), undefined);
    assert.equal(platform.read(unitId).enabled, 0);
    assert.deepEqual(platform.writes, [promotion(false)]);
    const row = f.center.db.prepare('SELECT accountId,state,step,sentAt FROM td_control_receipt WHERE requestId=?').get(requestId);
    assert.deepEqual({...row}, {accountId, state: 'pending', step: 1, sentAt: f.now()});
    await denied(operation(url, confirm(requestId)), 409);
    await denied(operation(peer, prepare(task)), 409);
    await denied(f.control(1, commit), 403);
    ticket(await success(f.control(0, commit)), unit, 'pending', true);
    ticket(await success(operation(url, review(requestId))), unit, 'pending', true);
    assert.deepEqual(platform.writes, [promotion(false)]);
  } finally {
    gate.release();
  }
  ticket(await success(firstConfirm), unit, 'pending', true);
  await denied(operation(url, cancel(requestId)), 409);
  await denied(operation(url, prepare(task)), 409);
  const index = platform.events.length;
  ticket(await success(operation(url, review(requestId))), unit, 'pending', true);
  assert.ok(platform.events.slice(index).includes('读取失败'));
  ticket(await success(f.control(0, commit)), unit, 'pending', true);
  platform.recover();
  f.advance(100_000);
  await f.restart();
  const [restored, other] = f.urls;
  const {rows} = await success(operation(restored, history));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].requestId, requestId);
  ticket(rows[0], unit, 'pending', true);
  assert.deepEqual((await success(operation(other, history))).rows, []);
  await denied(operation(restored, confirm(requestId)), 409);
  await denied(operation(other, prepare(task)), 409);
  const before = platform.events.length;
  const verified = await success(operation(restored, review(requestId)));
  ticket(verified, unit, 'verified', true);
  assert.equal(verified.requestId, requestId);
  assert.ok(platform.events.slice(before).includes('读取单元'));
  assert.deepEqual(platform.writes, [promotion(false)]);
  assert.equal((await f.refresh()).marketing[0].enabled, false);
  await submit(f, {...unit, enabled: true}, false);
  assert.deepEqual(await f.refresh(), original);
  assert.deepEqual(platform.writes, [promotion(false), promotion(true)]);
  platform.verifyOriginal();
});

test('确认已进入独立核实时撤回设备权限，原请求和后续提交均无法写入', {timeout: 30_000}, async t => {
  const f = await setup(t);
  const [url, other] = f.urls;
  const requestId = await startOperation(f, unit, true);
  const gate = f.platform.hold('读取单元');
  const pending = operation(url, confirm(requestId));
  try {
    assert.equal(await Promise.race([gate.ready, pending]), undefined);
    f.revoke();
    assert.deepEqual((await state(url)).controlAccountIds, []);
    assert.deepEqual((await state(other)).controlAccountIds, [accountId]);
  } finally {
    gate.release();
  }
  await denied(pending, 401);
  const view = await state(url);
  assert.deepEqual(view.controlAccountIds, []);
  await denied(operation(url, prepare(unit)), 403);
  await denied(operation(url, prepare(task)), 403);
  assert.equal(view.health.desktop.pending, 1);
  await denied(operation(url, review(requestId)), 403);
  await denied(f.control(0, manual(unit)), 403);
  await denied(f.control(0, {action: 'commit', requestId, confirmParentId: null}), 403);
  const fresh = await f.connectModel();
  await denied(operation(fresh.url, prepare(unit)), 403);
  assert.deepEqual(fresh.queries, []);
  assert.deepEqual(fresh.commands, []);
  const next = ticket(await success(operation(other, prepare(unit))), unit, 'prepared', true);
  ticket(await success(operation(other, cancel(next.requestId))), unit, 'cancelled', true);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('网页在写入前断开确认请求，中心取消原授权并且不提交', {timeout: 30_000}, async t => {
  const f = await setup(t);
  const [url] = f.urls;
  const requestId = await startOperation(f, unit, true);
  const gate = f.platform.hold('读取单元');
  const caller = new AbortController();
  const pending = fetch(url + '/api/operation', {method: 'POST', redirect: 'error',
    headers: {...jsonHeaders, Origin: url, 'X-Orgbravo': '2.0'}, body: JSON.stringify(confirm(requestId)),
    signal: AbortSignal.any([caller.signal, AbortSignal.timeout(5_000)])});
  try {
    assert.equal(await Promise.race([gate.ready, pending]), undefined);
    caller.abort();
    await assert.rejects(pending, {name: 'AbortError'});
    await eventually(async () => {
      const {rows} = await success(f.control(0, history));
      return rows[0].state === 'cancelled';
    }, '中心未取消已断开连接的确认请求');
  } finally {
    gate.release();
  }
  const replay = await success(f.control(0, {action: 'commit', requestId, confirmParentId: null}));
  ticket(replay, unit, 'cancelled', true);
  assert.equal(replay.sentAt, null);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('线上目录移除在播户后，原设备配置仍保留的控制权立即失效', {timeout: 30_000}, async t => {
  const f = await setup(t);
  const [url] = f.urls;
  const requestId = await startOperation(f, unit, true);
  f.platform.delist();
  f.advance(60_001);
  await f.center.center.tick();
  const hidden = await state(url);
  assert.equal(hidden.health.directoryReady, false);
  assert.deepEqual(hidden.accounts, []);
  assert.deepEqual(hidden.controlAccountIds, []);
  await denied(operation(url, confirm(requestId)), 403);
  await denied(f.control(0, {action: 'commit', requestId, confirmParentId: null}), 403);
  await denied(f.control(1, manual(unit)), 403);
  await f.narrow();
  const view = await state(f.urls[0]);
  assert.equal(view.health.directoryReady, true);
  assert.deepEqual(view.accounts.map(row => row.accountId), [second.accountId]);
  assert.deepEqual(view.controlAccountIds, []);
  await denied(f.control(0, {action: 'commit', requestId, confirmParentId: null}), 403);
  await denied(f.control(1, manual(unit)), 403);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('写前读数返回前已下播，中心终止已确认的原请求，拒绝同一旧场次的新请求', {timeout: 30_000}, async t => {
  const f = await setup(t);
  const [url] = f.urls;
  const requestId = await startOperation(f, unit, true);
  const gate = f.platform.hold('读取单元');
  const pending = operation(url, confirm(requestId));
  try {
    assert.equal(await Promise.race([gate.ready, pending]), undefined);
    f.advance(25_000);
    f.platform.end();
    await f.center.center.tick();
    const room = (await state(url)).rooms.find(row => row.roomId === roomId);
    assert.equal(room.status, 'END');
    assert.equal(room.endedAt, f.now());
  } finally {
    gate.release();
  }
  ticket(await success(pending), unit, 'failed', true);
  await denied(operation(url, prepare(unit)), 409);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('智擎项目写前核实原值，拒绝旧浏览器许可与跨设备确认，提交后只读复核并按原 ID 恢复', {
  timeout: 30_000,
}, async t => {
  const f = await setup(t);
  const [url, peer] = f.urls;
  const original = await f.refresh();
  const firstKey = await startOperation(f, project, true);
  f.platform.setSwitch(smartId, false);
  ticket(await success(operation(url, confirm(firstKey))), project, 'failed', true);
  ticket(await success(operation(url, review(firstKey))), project, 'failed', true);
  assert.deepEqual(f.platform.writes, []);
  f.platform.setSwitch(smartId, true);
  await submit(f, task, true);
  await f.refresh();

  const requestId = await startOperation(f, project, true);
  const permit = {action: 'permit', requestId, observed: true};
  await denied(operation(url, permit), 400);
  await denied(local(url, '/api/control', permit, {}), 403);
  await denied(f.control(0, permit), 400);
  await denied(f.control(1, commit(requestId)), 403);
  await denied(f.control(0, {...commit(requestId), confirmParentId: smartId}), 400);
  const gate = f.platform.hold('写入');
  const before = f.platform.events.length;
  const pending = operation(url, confirm(requestId));
  try {
    assert.equal(await Promise.race([gate.ready, pending]), undefined);
    const stored = f.center.db.prepare('SELECT state,step,sentAt FROM td_control_receipt WHERE requestId=?').get(requestId);
    assert.deepEqual({...stored}, {state: 'pending', step: 1, sentAt: f.now()});
    await denied(operation(peer, prepare(unit)), 409);
    await denied(operation(url, confirm(requestId)), 409);
    ticket(await success(f.control(0, commit(requestId))), project, 'pending', true);
    ticket(await success(operation(url, review(requestId))), project, 'pending', true);
    assert.equal(f.platform.read(smartId).enabled, 0);
  } finally {
    gate.release();
  }
  const verified = ticket(await success(pending), project, 'verified', true);
  assert.equal(verified.requestId, requestId);
  assert.deepEqual(f.platform.events.slice(before).filter(event => event !== '读取任务'), ['读取项目', '写入', '读取项目']);
  assert.deepEqual(await success(operation(url, review(requestId))), verified);
  assert.deepEqual(await success(f.control(0, commit(requestId))), verified);
  assert.equal((await f.refresh()).standard.find(ad => ad.id === smartId).enabled, false);
  await submit(f, {...project, enabled: true}, false);
  await f.refresh();
  await submit(f, {...task, enabled: true}, false);
  assert.deepEqual(await f.refresh(), original);
  assert.deepEqual(f.platform.writes, [
    {layer: 'schedule', id: taskId, enabled: false}, {layer: 'project', id: smartId, enabled: false},
    {layer: 'project', id: smartId, enabled: true}, {layer: 'schedule', id: taskId, enabled: true},
  ]);
  f.platform.verifyOriginal();
});

for (const [object, label] of [[project, '智擎项目'], [unit, '标准版单元'], [task, '定向溢价任务']]) {
  test('人工修改' + label + '预算及出价，只提交所选金额，按原对象核实并恢复', {timeout: 30_000}, async t => {
    const f = await setup(t);
    const {id, edition} = object;
    const group = edition === 'task' ? 'tasks' : edition;
    const initial = await f.refresh();
    const writes = [];
    let before = initial;
    for (const [field, fen] of [['budgetFen', object === task ? 25_601 : 140_001], ['bidFen', 3917]]) {
      const target = amountTarget(object, field, fen);
      if ((object === project || object === task) && field === 'bidFen') {
        await denied(operation(f.urls[0], prepare(target)), 409);
        await denied(f.control(0, manual(target)), 400);
        assert.deepEqual(f.platform.writes, writes);
        f.platform.setPricingMode('ABSOLUTE');
        before = await f.refresh();
      }
      const previous = before[group].find(row => row.id === id)[field];
      const restore = amountTarget(object, field, previous);
      ticket(await success(operation(f.urls[0], prepare(restore))), restore, 'unchanged', previous);
      await denied(operation(f.urls[2], prepare(target)), 403);
      await denied(f.control(2, manual(target)), 403);
      const requestId = await submit(f, target, previous);
      ticket(await success(f.control(0, commit(requestId))), target, 'verified', previous);
      writes.push({id, [field]: fen});
      assert.deepEqual(f.platform.writes, writes);
      const rows = before[group].map(row => row.id === id ? {...row, [field]: fen} : row);
      assert.deepEqual(await f.refresh(), {...before, [group]: rows});
      assert.notEqual(await submit(f, restore, fen), requestId);
      writes.push({id, [field]: previous});
      assert.deepEqual(f.platform.writes, writes);
      assert.deepEqual(await f.refresh(), before);
    }
    if (object === task || object === project) f.platform.setPricingMode('RATIO');
    assert.deepEqual(await f.refresh(), initial);
    f.platform.verifyOriginal();
  });
}

test('预算原值变动一分即终止，写后差一分仅可复核，核实后按原 ID 恢复', {timeout: 30_000}, async t => {
  const f = await setup(t);
  const [url] = f.urls;
  const initial = await f.refresh();
  const target = amountTarget(project, 'budgetFen', 140_001);
  const first = await startOperation(f, target, 150_000);
  f.platform.setBudget(smartId, 149_999);
  ticket(await success(operation(url, confirm(first))), target, 'failed', 150_000);
  assert.deepEqual(f.platform.writes, []);
  f.platform.setBudget(smartId, 150_000);
  const requestId = await startOperation(f, target, 150_000);
  const gate = f.platform.hold('写入');
  const pending = operation(url, confirm(requestId));
  try {
    assert.equal(await Promise.race([gate.ready, pending]), undefined);
    assert.equal(f.platform.read(smartId).budgetFen, target.budgetFen);
    f.platform.setBudget(smartId, 140_000);
  } finally {
    gate.release();
  }
  ticket(await success(pending), target, 'pending', 150_000);
  ticket(await success(f.control(0, commit(requestId))), target, 'pending', 150_000);
  ticket(await success(operation(url, review(requestId))), target, 'pending', 150_000);
  await denied(operation(f.urls[1], prepare(project)), 409);
  f.platform.setBudget(smartId, target.budgetFen);
  ticket(await success(operation(url, review(requestId))), target, 'verified', 150_000);
  assert.deepEqual(f.platform.writes, [{id: smartId, budgetFen: target.budgetFen}]);
  await f.refresh();
  await submit(f, amountTarget(project, 'budgetFen', 150_000), target.budgetFen);
  assert.deepEqual(await f.refresh(), initial);
  f.platform.verifyOriginal();
});

test('核对后平台改为固定出价，确认时禁止切换模式，缺少托管租约不得申请调幅', {timeout: 30_000}, async t => {
  const f = await setup(t);
  const [url] = f.urls;
  const target = {accountId, roomId, edition: 'task', id: taskId, rate: 30};
  const initial = (await f.refresh()).tasks[0];
  assert.equal(initial.settingType, 'RATIO');
  assert.equal(initial.cpaRateOnly, true);
  assert.equal(initial.cpaBidRate, 25);
  for (const rate of [4, 51]) {
    await denied(operation(url, prepare({...target, rate})), 400);
    await denied(f.control(0, manual({...target, rate})), 400);
  }
  await denied(f.control(0, {...manual(target), source: 'managed'}), 400);
  const requestId = await startOperation(f, target, 25);
  f.platform.setPricingMode('ABSOLUTE');
  ticket(await success(operation(url, confirm(requestId))), target, 'failed', 25);
  const changed = (await f.refresh()).tasks[0];
  assert.deepEqual(changed, {...initial, settingType: 'ABSOLUTE', cpaRateOnly: false, rate: null, cpaBidRate: null, bidField: 'cpa_bid'});
  await denied(operation(url, prepare(target)), 409);
  await denied(f.control(0, manual(target)), 400);
  f.platform.setPricingMode('RATIO');
  assert.deepEqual((await f.refresh()).tasks[0], initial);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('人工调幅按项目基价独立核实任务出价，恢复原比例后基价和预算保持不变', {timeout: 30_000}, async t => {
  const f = await setup(t);
  const [url] = f.urls;
  const initial = await f.refresh();
  const target = {accountId, roomId, edition: 'task', id: taskId, rate: 30};
  assert.equal(initial.standard.find(row => row.id === smartId).bidFen, 3800);
  assert.equal(initial.tasks[0].bidFen, 4750);
  const requestId = await submit(f, target, 25);
  const {rows} = await success(operation(url, history));
  assert.equal(rows.length, 1);
  const result = ticket(rows[0], target, 'verified', 25);
  assert.equal(result.requestId, requestId);
  assert.deepEqual(await f.refresh(), {...initial, tasks: [{...initial.tasks[0], rate: 30, cpaBidRate: 30, bidFen: 4940}]});
  await submit(f, {...target, rate: result.previous}, 30);
  assert.deepEqual(await f.refresh(), initial);
  assert.deepEqual(f.platform.writes, [{layer: 'rate', id: taskId, rate: 30}, {layer: 'rate', id: taskId, rate: 25}]);
  f.platform.verifyOriginal();
});

test('调幅接受原出价四舍五入到分，拒绝原值不符、目标非整分、深度并行及确认前基价变动', {timeout: 30_000}, async t => {
  const f = await setup(t);
  f.allowRoom(0);
  const [url] = f.urls;
  const original = await f.refresh();
  const target = rateTarget(30);
  async function refuse() {
    await f.refresh();
    await denied(operation(url, prepare(target)), 409);
    await denied(f.control(0, manual(target)), 400);
    await denied(f.control(0, rateLease(25, 20)), 409);
  }
  f.platform.setBid(taskId, 4751);
  await refuse();
  f.platform.setBid(smartId, 3801);
  await refuse();
  f.platform.setBid(smartId, 3810);
  f.platform.setBid(taskId, 4763);
  await f.refresh();
  const rounded = await startOperation(f, target, 25);
  ticket(await success(operation(url, cancel(rounded))), target, 'cancelled', 25);
  f.platform.setBid(smartId, 3800);
  f.platform.setBid(taskId, 4750);
  f.platform.setDeepRate(10);
  await refuse();
  f.platform.setDeepRate(null);
  assert.deepEqual(await f.refresh(), original);
  const requestId = await startOperation(f, target, 25);
  f.platform.setBid(smartId, 4000);
  f.platform.setBid(taskId, 5000);
  const refused = ticket(await success(operation(url, confirm(requestId))), target, 'failed', 25);
  assert.equal(refused.sentAt, null);
  f.platform.setBid(smartId, 3800);
  f.platform.setBid(taskId, 4750);
  assert.deepEqual(await f.refresh(), original);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('单次调幅只能授权一个任务及一个精确目标，本机和中心拒绝混合启停、超幅、重复或伪造参数',
  {timeout: 30_000}, async t => {
    const f = await setup(t);
    f.allowRoom(0);
    const desk = await f.connectModel();
    const scope = rateScope(25, 20);
    const start = rateAuthorization(20);
    const lease = rateLease(25, 20);
    const invalid = [
      [allowedUnit, scope], [scope, rateScope(25, 24)], [{...scope, enable: false, pause: true}],
      [{...scope, edition: 'standard', id: smartId}], [{...scope, rate: 20}], [{...scope, bidFen: 4560}],
      [{...scope, rateLimit: {from: 25, to: 20, extra: 1}}], [{...scope, rateLimit: {to: 20}}],
      [rateScope('25', 20)], [rateScope(25, '20')], [rateScope(25, 25)], [rateScope(25, 19)],
      [rateScope(25, 31)], [rateScope(25, 24.5)], [rateScope(4, 5)], [rateScope(50, 51)],
    ];
    for (const targets of invalid) {
      await denied(managed(desk.url, {...start, targets}), 400);
      await denied(f.control(0, {...lease, targets}), 400);
    }
    await denied(managed(desk.url, {...start, maxActions: 2}), 400);
    await denied(f.control(0, {...lease, maxActions: 2}), 400);
    await denied(managed(desk.url, {...start, leaseId: lease.leaseId}), 400);
    await denied(operation(desk.url, prepare({...rateTarget(20), rateLimit: scope.rateLimit})), 400);
    await denied(operation(desk.url, managedPrepare(rateTarget(20), lease)), 400);
    await denied(f.control(0, managedPrepare(rateTarget(20), lease)), 409);
    await denied(f.control(0, rateLease(24, 20)), 409);
    await denied(f.control(2, lease), 403);
    assert.deepEqual(desk.queries, []);
    assert.deepEqual(desk.commands, []);
    assert.deepEqual((await success(f.control(0, history))).rows, []);
    assert.deepEqual(f.platform.writes, []);
    f.platform.verifyOriginal();
  });

test('同一溢价任务的启停与调幅租约互斥，中心绑定设备、任务、原比例、精确目标及原请求', {timeout: 30_000}, async t => {
  const f = await setup(t);
  f.allowRoom(0);
  const [url, peer] = f.urls;
  const target = rateTarget(20);
  const toggle = {...claim(), targets: [{edition: 'task', id: taskId, enable: false, pause: true}]};
  const lease = rateLease(25, 20);
  const expiry = f.now() + 300_000;
  await leaseReceipt(f, 0, toggle, expiry);
  await denied(f.control(0, managedPrepare(target, toggle)), 409);
  await denied(f.control(1, lease), 409);
  await leaseReceipt(f, 0, release(toggle), null);
  await leaseReceipt(f, 0, lease, expiry);
  const stored = f.center.db.prepare('SELECT accountId,roomId,scope,maxActions,leaseUntil FROM td_managed_lease WHERE leaseId=?')
    .get(lease.leaseId);
  const scope = JSON.parse(stored.scope);
  assert.equal(stored.accountId, accountId);
  assert.equal(stored.roomId, roomId);
  assert.equal(stored.maxActions, 1);
  assert.equal(stored.leaseUntil, f.now() + 90_000);
  assert.equal(scope.targets.length, 1);
  const [record] = scope.targets;
  assert.equal(record.id, taskId);
  assert.equal(record.projectId, smartId);
  assert.deepEqual(record.rateLimit, {from: 25, to: 20});
  assert.equal(record.before.bidFen, 4750);
  assert.equal(record.before.parentBidFen, 3800);
  await denied(f.control(1, managedPrepare(target, lease)), 409);
  await denied(operation(url, prepare(target)), 409);
  await denied(operation(peer, prepare(task)), 409);
  for (const altered of [task, unit, rateTarget(21), rateTarget(24), rateTarget(30), {...target, id: smartId}]) {
    await denied(f.control(0, managedPrepare(altered, lease)), 409);
  }
  const command = managedPrepare(target, lease);
  const prepared = ticket(await success(f.control(0, command)), target, 'prepared', 25);
  assert.equal(prepared.source, 'managed');
  assert.equal(prepared.parentRequired, false);
  const {requestId} = prepared;
  const persisted = f.center.db.prepare('SELECT plan,state,sentAt FROM td_control_receipt WHERE requestId=?').get(requestId);
  assert.equal(persisted.state, 'granted');
  assert.equal(persisted.sentAt, null);
  const plan = JSON.parse(persisted.plan);
  assert.deepEqual(plan.target, target);
  assert.equal(plan.leaseId, lease.leaseId);
  assert.equal(plan.before.parentBidFen, 3800);
  assert.equal(plan.before.bidFen, 4750);
  assert.equal(plan.before.rate, 25);
  assert.deepEqual(await success(f.control(0, command)), prepared);
  await denied(f.control(0, {...command, target: rateTarget(21)}), 409);
  await denied(f.control(0, {...manual(target), requestId}), 409);
  await denied(operation(url, confirm(requestId)), 409);
  await denied(f.control(1, commit(requestId)), 403);
  await denied(f.control(0, {...commit(requestId), rate: 20}), 400);
  await denied(f.control(0, {...commit(requestId), confirmParentId: smartId}), 400);
  await leaseReceipt(f, 0, release(lease), null);
  await denied(f.control(0, commit(requestId)), 409);
  ticket(await success(operation(url, review(requestId))), target, 'cancelled', 25);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('同主播换场及中心重启后旧授权均失效，历史记录不可恢复确认权', {timeout: 30_000}, async t => {
  const f = await setup(t);
  const [url] = f.urls;
  const requestId = await startOperation(f, unit, true);
  f.advance(25_000);
  f.platform.nextRoom();
  await f.center.center.tick();
  const current = (await state(url)).rooms.filter(row => row.status === 'LIVING');
  assert.deepEqual(current.map(row => [row.roomId, row.awemeId, row.startedAt]), [[nextRoomId, first.host.awemeId, f.now()]]);
  await denied(operation(url, confirm(requestId)), 409);
  ticket(await success(operation(url, review(requestId))), unit, 'cancelled', true);
  const next = {...unit, roomId: nextRoomId};
  const pendingId = await startOperation(f, next, true);
  await f.restart();
  const [restored] = f.urls;
  const saved = await success(operation(restored, history));
  assert.deepEqual(saved.rows.map(row => [row.requestId, row.state, row.target.roomId]),
    [[pendingId, 'cancelled', nextRoomId], [requestId, 'cancelled', roomId]]);
  await denied(operation(restored, confirm(pendingId)), 409);
  const replay = await success(f.control(0, {action: 'commit', requestId: pendingId, confirmParentId: null}));
  ticket(replay, next, 'cancelled', true);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('单元开启后父项目被拒绝，保留部分完成回执，恢复父项目需要重新授权', {timeout: 30_000}, async t => {
  const f = await setup(t);
  const [url] = f.urls;
  const original = await f.refresh();
  const target = {...unit, enabled: true};
  f.platform.setSwitch(unitId, false);
  f.platform.setSwitch(projectId, false);
  await f.refresh();
  const first = ticket(await success(operation(url, prepare(target))), target, 'prepared', false);
  assert.equal(first.parentRequired, true);
  f.platform.declineParent();
  const approval = {...confirm(first.requestId), confirmParentId: projectId};
  const partial = ticket(await success(operation(url, approval)), target, 'partial', false);
  assert.equal(partial.requestId, first.requestId);
  assert.deepEqual((await f.refresh()).marketing, [{...original.marketing[0], parentEnabled: false}]);
  await denied(operation(url, approval), 409);
  assert.deepEqual(await success(operation(url, review(first.requestId))), partial);
  const parent = {layer: 'project', id: projectId, enabled: true};
  assert.deepEqual(f.platform.writes, [promotion(true), parent]);
  const next = ticket(await success(operation(url, prepare(target))), target, 'prepared', true);
  assert.equal(next.parentRequired, true);
  assert.notEqual(next.requestId, first.requestId);
  const completed = await success(operation(url, {...confirm(next.requestId), confirmParentId: projectId}));
  ticket(completed, target, 'verified', true);
  assert.deepEqual(f.platform.writes, [promotion(true), parent, parent]);
  assert.deepEqual(await f.refresh(), original);
  f.platform.verifyOriginal();
});

test('托管授权排斥本机和异机的人工准备，限制场次、户、方向、设备及网页字段，释放后恢复人工操作',
  {timeout: 30_000}, async t => {
    const f = await setup(t);
    const [url, peer] = f.urls;
    f.allowRoom(1);
    const grants = [claim(), claim()];
    const other = {...claim(), accountId: second.accountId, targets: [{...allowedUnit, id: '999107000000000002'}]};
    const otherUnit = {...unit, accountId: second.accountId, id: other.targets[0].id};
    const lease = grants[0];
    for (const body of [lease, renew(lease), release(lease)]) {
      await denied(f.browserControl({Origin: url}, body), 403);
      await denied(local(url, '/api/control', body, {}), 403);
      await denied(operation(url, body), 400);
      await denied(managed(url, body), 400);
    }
    await denied(operation(url, {...prepare(unit), leaseId: lease.leaseId}), 400);
    await denied(managed(url, {...authorization, leaseId: lease.leaseId}), 400);
    await denied(f.control(2, lease), 403);
    for (const body of [{...manual(unit), leaseId: lease.leaseId}, {...manual(unit), source: 'managed'},
      {...lease, leaseId: '0'}, {...lease, leaseId: '1'.repeat(33)}, {...lease, durationMinutes: 121},
      {...lease, maxActions: 0}, {...lease, targets: []}, {...lease, targets: [allowedUnit, allowedUnit]},
      {...lease, targets: [{...allowedUnit, pause: false}]}, {...lease, targets: [{...allowedUnit, rate: 30}]}]) {
      await denied(f.control(0, body), 400);
    }
    const id = await startOperation(f, unit, true);
    await denied(f.control(0, lease), 409);
    await denied(f.control(1, other), 409);
    ticket(await success(operation(url, cancel(id))), unit, 'cancelled', true);
    const results = await Promise.all(grants.map((body, index) => f.control(index, body)));
    assert.deepEqual(results.map(row => row.status).sort(), [200, 409]);
    const winner = results.findIndex(row => row.status === 200);
    const active = grants[winner];
    assert.equal(results[winner].data.leaseId, active.leaseId);
    const expiry = f.now() + active.durationMinutes * 60_000;
    await denied(f.control(1, other), 409);
    await denied(operation(peer, prepare(otherUnit)), 409);
    for (const origin of [url, peer]) {
      await denied(operation(origin, prepare(task)), 409);
      const preview = await success(local(origin, '/api/control', {action: 'preview', ...task}, {}));
      assert.equal(preview.executable, false);
    }
    for (const body of [renew(active), release(active), managedPrepare(unit, active)]) {
      await denied(f.control(1 - winner, body), 409);
    }
    await denied(f.control(winner, managedPrepare(task, active)), 409);
    await denied(f.control(winner, managedPrepare({...unit, enabled: true}, active)), 409);
    await denied(f.control(winner, managedPrepare(rateTarget(30), active)), 409);
    const row = ticket(await success(f.control(winner, managedPrepare(unit, active))), unit, 'prepared', true);
    assert.equal(row.source, 'managed');
    assert.ok(row.expiresAt <= results[winner].data.leaseUntil);
    await denied(operation(f.urls[winner], confirm(row.requestId)), 409);
    const logs = await success(operation(f.urls[winner], history));
    assert.deepEqual(logs.rows[0], row);
    assert.ok(!JSON.stringify(logs).includes(active.leaseId));
    ticket(await success(f.control(winner, cancel(row.requestId))), unit, 'cancelled', true);
    await leaseReceipt(f, winner, release(active), null);
    await denied(f.control(winner, renew(active)), 409);
    await denied(f.control(winner, active), 409);
    await denied(f.control(winner, managedPrepare(unit, active)), 409);
    await leaseReceipt(f, 1, other, expiry);
    await leaseReceipt(f, 1, release(other), null);
    const handoff = ticket(await success(operation(peer, prepare(unit))), unit, 'prepared', true);
    ticket(await success(operation(peer, cancel(handoff.requestId))), unit, 'cancelled', true);
    assert.deepEqual(f.platform.writes, []);
    f.platform.verifyOriginal();
  });

test('托管不可续过用户截止时间，超期、撤权、中心重启和下播后原授权均失效', {timeout: 30_000}, async t => {
  const f = await setup(t);
  const short = {...claim(), durationMinutes: 1};
  const expiry = f.now() + 60_000;
  assert.equal(await leaseReceipt(f, 0, short, expiry), expiry);
  f.advance(30_000);
  await f.center.center.tick();
  assert.equal(await leaseReceipt(f, 0, renew(short), expiry), expiry);
  const before = await success(f.control(0, managedPrepare(unit, short)));
  assert.equal(before.expiresAt, expiry);
  f.advance(30_000);
  await f.center.center.tick();
  for (const body of [short, renew(short), managedPrepare(unit, short), commit(before.requestId)]) {
    await denied(f.control(0, body), 409);
  }
  const interrupted = claim();
  await leaseReceipt(f, 0, interrupted, f.now() + 300_000);
  await f.restart();
  await denied(f.control(0, renew(interrupted)), 409);
  await denied(f.control(0, interrupted), 409);
  const revoked = claim();
  await leaseReceipt(f, 0, revoked, f.now() + 300_000);
  f.revoke();
  await denied(f.control(0, renew(revoked)), 403);
  await denied(operation(f.urls[0], prepare(unit)), 403);
  const handoff = ticket(await success(operation(f.urls[1], prepare(unit))), unit, 'prepared', true);
  ticket(await success(operation(f.urls[1], cancel(handoff.requestId))), unit, 'cancelled', true);
  const ending = claim();
  await leaseReceipt(f, 1, ending, f.now() + 300_000);
  f.advance(25_000);
  f.platform.end();
  await f.center.center.tick();
  assert.equal((await state(f.urls[1])).rooms.find(row => row.roomId === roomId).status, 'END');
  await denied(f.control(1, renew(ending)), 409);
  await denied(f.control(1, managedPrepare(unit, ending)), 409);
  await denied(f.control(1, claim()), 409);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('本户明细满 90 秒时中心拒绝首次申请，已获授权可续期，补采后才允许重新申请', {timeout: 30_000}, async t => {
  const f = await setup(t);
  const detail = () => f.center.db.prepare('SELECT at FROM td_center_detail WHERE accountId=?').get(accountId).at;
  const original = detail();
  assert.equal(original, f.now());
  f.advance(89_999);
  const active = claim();
  const expires = f.now() + 300_000;
  assert.equal(await leaseReceipt(f, 0, active, expires), f.now() + 90_000);
  f.advance(1);
  assert.equal(f.now() - detail(), 90_000);
  assert.equal(await leaseReceipt(f, 0, renew(active), expires), f.now() + 90_000);
  await leaseReceipt(f, 0, release(active), null);
  const rejected = claim();
  await denied(f.control(0, rejected), 409);
  assert.equal(f.center.db.prepare('SELECT 1 FROM td_managed_lease WHERE leaseId=?').get(rejected.leaseId), undefined);
  assert.equal(detail(), original);
  await f.refresh();
  assert.equal(detail(), f.now());
  const next = claim();
  assert.equal(await leaseReceipt(f, 0, next, f.now() + 300_000), f.now() + 90_000);
  await leaseReceipt(f, 0, release(next), null);
  assert.deepEqual((await success(f.control(0, history))).rows, []);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('北京时间零点前一毫秒可申请托管，零点起前日明细不足 90 秒也不得重新申请', {timeout: 30_000}, async t => {
  const f = await setupRoomAt(t, [], 0, Date.parse('2026-12-15T23:59:00+08:00'));
  const detail = () => f.center.db.prepare('SELECT at FROM td_center_detail WHERE accountId=?').get(accountId).at;
  assert.equal(detail(), f.now());
  f.advance(59_999);
  const active = claim();
  assert.equal(await leaseReceipt(f, 0, active, f.now() + 300_000), f.now() + 90_000);
  await leaseReceipt(f, 0, release(active), null);
  f.advance(1);
  assert.equal(f.now(), Date.parse('2026-12-16T00:00:00+08:00'));
  assert.equal(f.now() - detail(), 60_000);
  const rejected = claim();
  await denied(f.control(0, rejected), 409);
  assert.equal(f.center.db.prepare('SELECT 1 FROM td_managed_lease WHERE leaseId=?').get(rejected.leaseId), undefined);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('五分钟授权缺少续期，90 秒后旧设备失去确认权且不能用相同编号重新取得租约', {timeout: 30_000}, async t => {
  const f = await setup(t);
  const active = claim();
  const until = await leaseReceipt(f, 0, active, f.now() + 300_000);
  assert.equal(until, f.now() + 90_000);
  f.advance(60_000);
  await f.refresh();
  const row = ticket(await success(f.control(0, managedPrepare(unit, active))), unit, 'prepared', true);
  assert.equal(row.expiresAt, until);
  f.advance(29_999);
  await denied(operation(f.urls[1], prepare(unit)), 409);
  f.advance(1);
  await denied(f.control(0, renew(active)), 409);
  await denied(f.control(0, active), 409);
  await denied(f.control(0, commit(row.requestId)), 409);
  ticket(await success(f.control(0, review(row.requestId))), unit, 'expired', true);
  const handoff = ticket(await success(operation(f.urls[1], prepare(unit))), unit, 'prepared', true);
  ticket(await success(operation(f.urls[1], cancel(handoff.requestId))), unit, 'cancelled', true);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

for (const target of [unit, project]) {
  const action = target === unit ? '提交单元调控' : '提交智擎项目调控';
  test('托管在独立回读期间停止，已核对的请求不得继续' + action, {timeout: 30_000}, async t => {
    const f = await setup(t);
    const grant = {...claim(), targets: [{...allowedUnit, edition: target.edition, id: target.id}]};
    await leaseReceipt(f, 0, grant, f.now() + 300_000);
    const {requestId} = ticket(await success(f.control(0, managedPrepare(target, grant))), target, 'prepared', true);
    const body = commit(requestId);
    const gate = f.platform.hold(target === unit ? '读取单元' : '读取项目');
    const pending = f.control(0, body);
    try {
      assert.equal(await Promise.race([gate.ready, pending]), undefined);
      await denied(f.control(1, claim()), 409);
      await leaseReceipt(f, 0, release(grant), null);
    } finally {
      gate.release();
    }
    const cancelled = ticket(await success(pending), target, 'cancelled', true);
    assert.equal(cancelled.sentAt, null);
    assert.ok(!Object.hasOwn(cancelled, 'permitUntil'));
    await denied(f.control(0, body), 409);
    ticket(await success(f.control(0, review(requestId))), target, 'cancelled', true);
    assert.deepEqual(f.platform.writes, []);
    f.platform.verifyOriginal();
  });
}

test('托管写入时释放租约，待核请求继续阻止异机托管及手动操作，按原请求只读复核后恢复',
  {timeout: 30_000}, async t => {
    const f = await setup(t);
    const grant = claim();
    const original = await f.refresh();
    await leaseReceipt(f, 0, grant, f.now() + 300_000);
    const {requestId} = ticket(await success(f.control(0, managedPrepare(unit, grant))), unit, 'prepared', true);
    const gate = f.platform.hold('写入');
    f.platform.interruptReceipt();
    const writing = f.control(0, commit(requestId));
    try {
      assert.equal(await Promise.race([gate.ready, writing]), undefined);
      assert.deepEqual(f.platform.writes, [promotion(false)]);
      await leaseReceipt(f, 0, release(grant), null);
      await denied(f.control(1, claim()), 409);
      await denied(operation(f.urls[1], prepare(task)), 409);
    } finally {
      gate.release();
    }
    ticket(await success(writing), unit, 'pending', true);
    ticket(await success(f.control(0, commit(requestId))), unit, 'pending', true);
    ticket(await success(operation(f.urls[0], review(requestId))), unit, 'pending', true);
    await denied(f.control(1, claim()), 409);
    f.platform.recover();
    f.advance(100_000);
    await f.restart();
    const [url, peer] = f.urls;
    await denied(operation(peer, prepare(task)), 409);
    await denied(f.control(1, claim()), 409);
    const {rows} = await success(operation(url, history));
    ticket(rows[0], unit, 'pending', true);
    assert.equal(rows[0].source, 'managed');
    assert.equal(rows[0].requestId, requestId);
    const before = f.platform.events.length;
    ticket(await success(operation(url, review(requestId))), unit, 'verified', true);
    assert.ok(f.platform.events.slice(before).includes('读取单元'));
    assert.deepEqual(f.platform.writes, [promotion(false)]);
    await f.refresh();
    await submit(f, {...unit, enabled: true}, false);
    assert.deepEqual(await f.refresh(), original);
    f.platform.verifyOriginal();
  });

test('同户托管操作间隔及总次数由中心执行，跨设备重新授权仍需满 120 秒', {timeout: 30_000}, async t => {
  const f = await spendFixture(t, roomReports, 1);
  f.advance(45_000);
  const original = await f.refresh();
  await denied(f.control(0, enableLease(unit)), 409);
  const firstLease = claim();
  const nextLease = pauseLease(task);
  const reopen = {...unit, enabled: true};
  await leaseReceipt(f, 0, firstLease, f.now() + 300_000);
  const row = ticket(await success(f.control(0, managedPrepare(unit, firstLease))), unit, 'prepared', true);
  const paused = ticket(await success(f.control(0, commit(row.requestId))), unit, 'verified', true);
  assert.equal(paused.sentAt, f.now());
  await f.refresh();
  await leaseReceipt(f, 0, release(firstLease), null);
  const expiry = f.now() + 300_000;
  await leaseReceipt(f, 1, nextLease, expiry);
  await denied(f.control(1, managedPrepare(reopen, nextLease)), 409);
  await denied(f.control(1, managedPrepare(task, nextLease)), 409);
  async function advance(ms) {
    f.advance(ms);
    await f.refresh();
    await leaseReceipt(f, 1, renew(nextLease), expiry);
  }
  for (const duration of [30_000, 30_000, 30_000, 29_999]) await advance(duration);
  assert.equal(f.now() - paused.sentAt, 119_999);
  await denied(f.control(1, managedPrepare(reopen, nextLease)), 409);
  await denied(f.control(1, managedPrepare(task, nextLease)), 409);
  assert.deepEqual(f.platform.writes, [promotion(false)]);
  f.advance(1);
  await f.refresh();
  const peer = await state(f.urls[1]);
  assert.deepEqual(peer.controlAccountIds, [accountId, second.accountId]);
  const room = peer.rooms.find(item => item.roomId === roomId);
  assert.deepEqual(room.spendByAccount, [{...roomReports[0], at: f.now()}, {...roomReports[1], at: f.now() - 1}]);
  assert.deepEqual(room.costBasis, {firstAt: f.now() - 1, through: f.now(), spendFen: 5234, orderCount: 3, unmatchedSpendFen: 0});
  await denied(f.control(1, managedPrepare(reopen, nextLease)), 409);
  const next = ticket(await success(f.control(1, managedPrepare(task, nextLease))), task, 'prepared', true);
  const stopped = ticket(await success(f.control(1, commit(next.requestId))), task, 'verified', true);
  assert.equal(stopped.sentAt - paused.sentAt, 120_000);
  for (let i = 0; i < 4; i++) await advance(30_000);
  f.platform.setSwitch(taskId, true);
  await f.refresh();
  await denied(f.control(1, managedPrepare(task, nextLease)), 409);
  await denied(f.control(1, managedPrepare(unit, nextLease)), 409);
  f.platform.setSwitch(taskId, false);
  await leaseReceipt(f, 1, release(nextLease), null);
  const schedule = {layer: 'schedule', id: taskId, enabled: false};
  assert.deepEqual(f.platform.writes, [promotion(false), schedule]);
  await f.refresh();
  await submit(f, {...task, enabled: true}, false);
  await f.refresh();
  await submit(f, reopen, false);
  assert.deepEqual(f.platform.writes, [promotion(false), schedule, {...schedule, enabled: true}, promotion(true)]);
  assert.deepEqual(await f.refresh(), original);
  f.platform.verifyOriginal();
});

async function modelRequest(f, desk, grant) {
  await eventually(async () => {
    if (desk.queries.length) return true;
    const {sessions} = await success(managed(desk.url, {action: 'status'}));
    assert.equal(sessions[0].state, 'running', sessions[0].message);
    return false;
  }, '未收到工作台提交的本场模型请求');
  assert.equal(desk.queries.length, 1);
  const [lease] = desk.commands;
  assert.match(lease.leaseId, /^[1-9]\d{0,31}$/u);
  if (grant.accountIds) {
    assert.deepEqual(lease, {action: 'startRoom', roomId, accountIds: grant.accountIds, leaseId: lease.leaseId,
      targetCostFen: grant.targetCostFen, targetOrders: grant.targetOrders});
  } else {
    assert.deepEqual(lease, {action: 'claimManaged', roomId, accountId, leaseId: lease.leaseId,
      maxActions: grant.maxActions, durationMinutes: grant.durationMinutes, targets: grant.targets});
  }
  const [input] = desk.queries;
  f.checkPrivate(JSON.stringify(input));
  assert.equal(input.目标实单成本分, grant.targetCostFen);
  assert.equal(input.目标订单量, grant.targetOrders);
  assert.equal(desk.commands.length, 1);
  assert.deepEqual(f.platform.writes, []);
  return {input, lease};
}

async function inspectModel(f, desk, grant) {
  const {input, lease} = await modelRequest(f, desk, grant);
  assert.equal(input.当日授权对象.length, 1);
  const [ad] = input.当日授权对象;
  assert.equal(ad.序号, 1);
  assert.equal(ad.已开启, true);
  const {rateLimit} = grant.targets[0];
  if (rateLimit) {
    assert.deepEqual(Object.keys(ad).sort(), ['序号', '类型', '已开启', '父项目开启', '当日消耗分', '当日平台归因付费数',
      '允许单次调幅', '调幅方向'].sort());
    assert.equal(ad.类型, '定向溢价任务');
    assert.equal(ad.父项目开启, true);
    assert.equal(ad.允许单次调幅, true);
    assert.equal(ad.调幅方向, rateLimit.to > rateLimit.from ? '上调' : '下调');
    assert.ok(Number.isSafeInteger(ad.当日消耗分) && ad.当日消耗分 >= 0);
    assert.ok(Number.isSafeInteger(ad.当日平台归因付费数) && ad.当日平台归因付费数 >= 0);
    assert.ok(!JSON.stringify(input).includes('rateLimit'));
  } else {
    assert.equal(ad.类型, '标准版单元');
    assert.equal(ad.允许开启, false);
    assert.equal(ad.允许暂停, true);
    assert.ok(!Object.hasOwn(ad, '允许单次调幅'));
  }
  return lease;
}

function checkSession(f, result, state, actions) {
  const raw = JSON.stringify(result);
  f.checkPrivate(raw);
  assert.ok([unitId, taskId, projectId, smartId].every(id => !raw.includes(id)), '托管状态返回了广告对象 ID');
  assert.deepEqual(Object.keys(result).sort(), ['ok', 'sessions']);
  assert.equal(result.sessions.length, 1);
  const [session] = result.sessions;
  assert.deepEqual(Object.keys(session).sort(),
    ['accountId', 'actions', 'expiresAt', 'maxActions', 'message', 'nextAt', 'roomId', 'state']);
  assert.equal(session.accountId, accountId);
  assert.equal(session.roomId, roomId);
  assert.equal(session.state, state, session.message);
  assert.equal(session.actions, actions);
  assert.equal(session.maxActions, authorization.maxActions);
  assert.ok(Number.isSafeInteger(session.expiresAt) && session.expiresAt > f.now());
  if (state !== 'running') assert.equal(session.nextAt, null);
}

async function waitForRelease(f, desk, lease) {
  await eventually(() => desk.commands.some(row => row.action === 'releaseManaged') &&
    !f.center.db.prepare('SELECT 1 FROM td_managed_lease WHERE leaseId=? AND leaseUntil IS NOT NULL').get(lease.leaseId),
  '工作台未释放中心托管授权');
  assert.deepEqual(desk.commands.at(-1), release(lease));
  assert.equal(desk.queries.length, 1);
}

async function expectRelease(f, desk, lease, expected, actions) {
  await waitForRelease(f, desk, lease);
  const status = await success(managed(desk.url, {action: 'status'}));
  checkSession(f, status, expected, actions);
}

async function pendingRefresh(t, during) {
  const f = await setupRoom(t, roomReports, 45_000);
  f.allowRoom(0);
  await pairedRoom(f, 1);
  const [url] = f.urls;
  const before = (await state(url)).accounts.find(row => row.accountId === accountId);
  assert.equal(before.detailAt, f.now());
  assert.equal(before.stale, false);
  assert.deepEqual((await success(f.control(0, history))).rows, []);
  const leases = f.center.db.prepare('SELECT leaseId,accountId,roomId,renewedAt,leaseUntil FROM td_managed_lease');
  const sample = f.center.db.prepare('SELECT at FROM td_center_detail WHERE accountId=?');
  const pending = f.center.db.prepare('SELECT accountId FROM td_center_account WHERE pending<>0');
  const firstRead = f.platform.events.length;
  f.advance(115_227);
  const desk = await f.connectModel();
  const refresh = {at: f.now(), body: {accountIds: [accountId]}, status: 200};
  const waiting = {scope: accountId, at: f.now(), detailAt: before.detailAt, stale: true, controlled: true, commands: 0};
  function unclaimed() {
    assert.deepEqual(desk.refreshes, [refresh]);
    assert.deepEqual(desk.commands, []);
    assert.deepEqual(desk.queries, []);
    assert.deepEqual(leases.all(), []);
    assert.deepEqual(f.platform.writes, []);
  }
  const starting = managed(desk.url, authorization);
  await eventually(() => desk.checks.length, '未收到本户刷新后的明细复查');
  assert.deepEqual(desk.checks, [waiting]);
  assert.equal(refresh.at - waiting.detailAt, 115_227);
  assert.deepEqual(pending.all().map(row => row.accountId), [accountId]);
  assert.deepEqual(await success(managed(desk.url, {action: 'status'})), {ok: true, sessions: []});
  unclaimed();
  f.advance(4_825);
  const gate = f.platform.hold('读取单元');
  const collecting = f.center.center.tick();
  try {
    assert.equal(await Promise.race([gate.ready, starting]), undefined);
    await eventually(() => desk.checks.some(row => row.at === f.now()), '旧明细超过时效时未继续等待补采');
    assert.deepEqual(desk.checks.at(-1), {...waiting, at: f.now()});
    assert.equal(f.now() - sample.get(accountId).at, 120_052);
    assert.deepEqual(await success(managed(desk.url, {action: 'status'})), {ok: true, sessions: []});
    unclaimed();
    await during(f, desk, starting);
    unclaimed();
  } finally {
    gate.release();
    await collecting;
  }
  await eventually(() => sample.get(accountId).at === f.now(), '补采明细未更新至中心数据库');
  assert.deepEqual(pending.all(), []);
  assert.deepEqual(f.platform.events.slice(firstRead).sort(), ['读取任务', '读取单元', '读取项目']);
  const fresh = {...waiting, at: f.now(), detailAt: f.now(), stale: false};
  return {f, desk, starting, before, leases, refresh, fresh, unclaimed};
}

test('本户明细满 80000 毫秒时仅刷新一次，首次回读发现开关变化立即终止，不再二次读取', {timeout: 30_000}, async t => {
  const f = await setupRoom(t, roomReports, 45_000);
  f.allowRoom(0);
  await pairedRoom(f, 1);
  const before = (await state(f.urls[0])).accounts.find(row => row.accountId === accountId);
  assert.equal(before.detail.marketing.find(row => row.id === unitId).enabled, true);
  f.advance(80_000);
  const desk = await f.connectModel();
  const starting = managed(desk.url, authorization);
  await eventually(() => desk.refreshes.length, '明细满 80 秒后未申请本户刷新');
  assert.equal(desk.refreshes[0].at - before.detailAt, 80_000);
  f.platform.setSwitch(unitId, false);
  await f.center.center.tick();
  const attempt = await starting;
  await denied(attempt, 409);
  assert.equal(attempt.data.error, '本场身份、授权或广告设置已变化，或采集读数异常，请重新核实托管。');
  const current = (await state(f.urls[0])).accounts.find(row => row.accountId === accountId);
  assert.equal(current.detailAt, f.now());
  assert.equal(current.detail.marketing.find(row => row.id === unitId).enabled, false);
  const fresh = {scope: accountId, at: f.now(), detailAt: f.now(), stale: false, controlled: true, commands: 0};
  assert.deepEqual(desk.checks, [fresh]);
  assert.deepEqual(desk.refreshes, [{at: f.now(), body: {accountIds: [accountId]}, status: 200}]);
  assert.deepEqual(desk.commands, []);
  assert.deepEqual(desk.queries, []);
  assert.deepEqual(f.platform.writes, []);
  assert.deepEqual(await success(managed(desk.url, {action: 'status'})), {ok: true, sessions: []});
  f.platform.setSwitch(unitId, true);
  assert.deepEqual(await f.refresh(), before.detail);
  f.platform.verifyOriginal();
});

test('首次核验明细已满 120 秒，仅定向刷新本户一次，等待期间撤权，补齐后也不获租约或调用模型',
  {timeout: 30_000}, async t => {
    const f = await setupRoom(t, roomReports, 45_000);
    f.allowRoom(0);
    await pairedRoom(f, 1);
    assert.deepEqual((await success(f.control(0, history))).rows, []);
    f.advance(120_000);
    const desk = await f.connectModel();
    const sample = f.center.db.prepare('SELECT at FROM td_center_detail WHERE accountId=?');
    const leases = f.center.db.prepare('SELECT count(*) AS n FROM td_managed_lease');
    const receipts = f.center.db.prepare('SELECT count(*) AS n FROM td_control_receipt');
    const refresh = {at: f.now(), body: {accountIds: [accountId]}, status: 200};
    function unclaimed() {
      assert.deepEqual(desk.refreshes, [refresh]);
      assert.deepEqual(desk.commands, []);
      assert.deepEqual(desk.queries, []);
      assert.equal(leases.get().n, 0);
      assert.equal(receipts.get().n, 0);
      assert.deepEqual(f.platform.writes, []);
    }
    const gate = f.platform.hold('读取单元');
    const collecting = f.center.center.tick();
    let starting;
    try {
      await eventually(gate.reached, '未进入本户明细采集');
      await collecting;
      const view = await state(f.urls[0]);
      const current = view.accounts.find(row => row.accountId === accountId);
      assert.equal(view.health.directoryAt, f.now());
      assert.deepEqual(view.controlAccountIds, [accountId, second.accountId]);
      assert.equal(current.costAt, f.now());
      assert.equal(current.stale, false);
      assert.equal(current.detailPartial, false);
      assert.equal(f.now() - current.detailAt, 120_000);
      await pairedRoom(f, 3);
      starting = managed(desk.url, authorization);
      await eventually(() => desk.checks.length, '首次核验满 120 秒后未定向复查本户明细');
      assert.deepEqual(desk.checks, [{scope: accountId, at: f.now(), detailAt: current.detailAt,
        stale: true, controlled: true, commands: 0}]);
      assert.equal(sample.get(accountId).at, current.detailAt);
      unclaimed();
      assert.deepEqual(await success(managed(desk.url, {action: 'status'})), {ok: true, sessions: []});
      f.revoke();
    } finally {
      gate.release();
      await collecting;
    }
    await eventually(() => sample.get(accountId).at === f.now(), '未完成已在执行的本户采集');
    await denied(starting, 403);
    assert.deepEqual(desk.checks.map(({scope, controlled, commands}) => [scope, controlled, commands]),
      [[accountId, true, 0], [accountId, false, 0]]);
    assert.deepEqual(await success(managed(desk.url, {action: 'status'})), {ok: true, sessions: []});
    unclaimed();
    f.platform.verifyOriginal();
  });

test('本机在明细距今 115227 毫秒时仅刷新本户一次，达到 120052 毫秒仍待补采，复核后获一份租约并可停止',
  {timeout: 30_000}, async t => {
    const {f, desk, starting, before, leases, refresh, fresh} = await pendingRefresh(t, async (f, desk) => {
      await denied(managed(desk.url, authorization), 409);
      assert.equal(f.platform.read(unitId).enabled, 1);
    });
    checkSession(f, await success(starting), 'running', 0);
    const lease = await inspectModel(f, desk, authorization);
    const summary = {scope: 'summary', at: f.now(), detailAt: undefined, stale: undefined, controlled: false, commands: 1};
    assert.deepEqual(desk.checks.filter(row => !row.stale), [fresh, fresh, {...fresh, commands: 1}, summary]);
    assert.deepEqual(leases.all().map(row => ({...row})), [{leaseId: lease.leaseId, accountId, roomId,
      renewedAt: f.now(), leaseUntil: f.now() + 90_000}]);
    assert.equal(desk.queries[0].本场实单数, 3);
    assert.equal(desk.queries[0].本场消耗分, 5234);
    assert.deepEqual((await state(f.urls[0])).accounts.find(row => row.accountId === accountId).detail, before.detail);
    checkSession(f, await success(managed(desk.url, stopManaged)), 'stopped', 0);
    await expectRelease(f, desk, lease, 'stopped', 0);
    assert.deepEqual(desk.commands, [lease, release(lease)]);
    assert.deepEqual(desk.refreshes, [refresh]);
    assert.equal(leases.get().leaseUntil, null);
    assert.deepEqual((await success(f.control(0, history))).rows, []);
    assert.deepEqual(f.platform.writes, []);
    f.platform.verifyOriginal();
  });

for (const revoke of [false, true]) {
  test('本户明细补采期间' + (revoke ? '撤销控制权' : '用户停止') + '，补采完成后仍无租约、模型调用和写入',
    {timeout: 30_000}, async t => {
      const {f, desk, before, unclaimed} = await pendingRefresh(t, async (f, desk, starting) => {
        if (revoke) {
          f.revoke();
          await denied(starting, 403);
          assert.equal(desk.checks.at(-1).controlled, false);
        } else {
          assert.deepEqual(await success(managed(desk.url, stopManaged)), {ok: true, sessions: []});
          await denied(starting, 409);
        }
      });
      const view = await state(f.urls[0]);
      assert.deepEqual(view.controlAccountIds, revoke ? [] : [accountId, second.accountId]);
      assert.deepEqual(view.accounts.find(row => row.accountId === accountId).detail, before.detail);
      assert.deepEqual(await success(managed(desk.url, {action: 'status'})), {ok: true, sessions: []});
      assert.equal(f.center.db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n, 0);
      unclaimed();
      f.platform.verifyOriginal();
    });
}

test('本机工作台在模型返回前关闭，立即释放托管授权，其他设备可申请同一场次', {timeout: 30_000}, async t => {
  const f = await setup(t);
  const desk = await f.connectModel();
  const started = await success(managed(desk.url, authorization));
  const lease = await inspectModel(f, desk, authorization);
  checkSession(f, started, 'running', 0);
  assert.deepEqual(desk.refreshes, []);
  await denied(f.control(1, claim()), 409);
  await f.closeModel();
  assert.deepEqual(desk.commands, [lease, release(lease)]);
  await denied(f.control(0, renew(lease)), 409);
  const next = claim();
  await leaseReceipt(f, 1, next, f.now() + 300_000);
  await leaseReceipt(f, 1, release(next), null);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

for (const interrupted of [false, true]) {
  const title = interrupted ? '回执丢失后释放租约，保留待核户锁' : '单次写入并独立核实，达到次数上限后释放租约';
  test('本机托管仅向中心传递白名单和授权编号，' + title, {timeout: 30_000}, async t => {
    const f = await setup(t);
    const desk = await f.connectModel();
    const original = await f.refresh();
    const [operator, peer] = f.urls;
    assert.deepEqual((await request(desk.url + '/api/gpt', undefined, {})).data, {connected: true, models: [model]});
    assert.deepEqual(desk.commands, []);
    const started = await success(managed(desk.url, authorization));
    const lease = await inspectModel(f, desk, authorization);
    checkSession(f, started, 'running', 0);
    await denied(operation(operator, prepare(unit)), 409);
    await denied(operation(peer, prepare(unit)), 409);
    await denied(f.control(1, claim()), 409);
    const before = f.platform.events.length;
    if (interrupted) f.platform.interruptReceipt();
    desk.answer({action: 'pause', index: 1});
    await expectRelease(f, desk, lease, interrupted ? 'error' : 'stopped', 1);
    const [, command] = desk.commands;
    const {requestId} = command;
    assert.match(requestId, /^[1-9]\d{0,31}$/u);
    assert.notEqual(requestId, lease.leaseId);
    assert.deepEqual(desk.commands, [lease, {action: 'prepare', requestId, source: 'managed', target: unit,
      leaseId: lease.leaseId}, commit(requestId), release(lease)]);
    assert.deepEqual(f.platform.writes, [promotion(false)]);
    const events = f.platform.events.slice(before).filter(row => ['读取单元', '写入'].includes(row));
    assert.deepEqual(events, interrupted ? ['读取单元', '写入'] : ['读取单元', '写入', '读取单元']);
    const {rows} = await success(operation(desk.url, history));
    f.checkPrivate(JSON.stringify(rows));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].requestId, requestId);
    assert.equal(rows[0].source, 'managed');
    ticket(rows[0], unit, interrupted ? 'pending' : 'verified', true);
    if (interrupted) {
      await denied(operation(peer, prepare(task)), 409);
      await denied(f.control(1, claim()), 409);
      f.platform.recover();
      ticket(await success(operation(desk.url, review(requestId))), unit, 'verified', true);
    }
    assert.deepEqual(f.platform.writes, [promotion(false)]);
    await f.refresh();
    await submit(f, {...unit, enabled: true}, false);
    assert.deepEqual(await f.refresh(), original);
    f.platform.verifyOriginal();
  });
}

async function startWithDecision(f, desk, grant) {
  const started = await success(managed(desk.url, grant));
  const lease = await inspectModel(f, desk, grant);
  checkSession(f, started, 'running', 0);
  return lease;
}

async function waitForPlatform(desk, gate) {
  await eventually(async () => {
    if (gate.reached()) return true;
    const {sessions} = await success(managed(desk.url, {action: 'status'}));
    assert.equal(sessions[0].state, 'running', sessions[0].message);
    return gate.reached();
  }, '托管请求未到达隔离平台');
}

async function sampleDecisions(f, desk) {
  const response = await local(desk.url, '/api/decisions', {roomId}, {});
  const log = await success(response);
  f.checkPrivate(JSON.stringify(log));
  assert.match(response.clockLead, /^(?:0|[1-9]\d{0,3})$/u);
  const lead = Number(response.clockLead);
  assert.ok(lead <= 5000);
  return {log, lead};
}

async function answerAdjustment(f, desk) {
  const {log, lead} = await sampleDecisions(f, desk);
  assert.deepEqual(log, {ok: true, roomId, records: []});
  const before = f.now() + lead;
  desk.answer(adjust);
  return before;
}

async function verifyAdjustmentCommands(f, desk, lease, state, before) {
  const {edition, id, rateLimit, budgetLimit, bidLimit} = lease.targets[0];
  const {from, to} = rateLimit ?? budgetLimit ?? bidLimit;
  const field = budgetLimit ? 'budgetFen' : 'bidFen';
  const target = rateLimit ? rateTarget(to) : amountTarget({edition, id}, field, to);
  await expectRelease(f, desk, lease, state === 'verified' ? 'stopped' : 'error', 1);
  const [, command] = desk.commands;
  const {requestId} = command;
  assert.match(requestId, /^[1-9]\d{0,31}$/u);
  assert.notEqual(requestId, lease.leaseId);
  assert.deepEqual(desk.commands, [lease, {action: 'prepare', source: 'managed', requestId, leaseId: lease.leaseId,
    target}, commit(requestId), release(lease)]);
  const {rows} = await success(operation(desk.url, history));
  f.checkPrivate(JSON.stringify(rows));
  assert.equal(rows.length, 1);
  const receipt = ticket(rows[0], target, state, from);
  assert.equal(receipt.requestId, requestId);
  assert.equal(receipt.source, 'managed');
  assert.equal(receipt.parentRequired, false);
  assert.equal(receipt.sentAt, f.now());
  if (state === 'verified') {
    assert.equal(receipt.attribution, 'unknown');
    assert.match(receipt.message, /未证实由原请求执行/u);
  }
  writable(receipt, f.now);
  assert.deepEqual(f.platform.writes, [rateLimit ? adjusted(to) : {id, [field]: to}]);
  const {log, lead} = await sampleDecisions(f, desk);
  assert.equal(log.records.length, 2);
  const [{at: resultAt}, {at: decidedAt}] = log.records;
  assert.ok(Number.isSafeInteger(decidedAt) && Number.isSafeInteger(resultAt));
  assert.ok(before <= decidedAt && decidedAt <= resultAt && resultAt < receipt.expiresAt);
  // 响应头的偏移量上限为 5 秒，两次落盘仍须早于对应请求到达隔离服务的单调计时上界。
  assert.ok(Math.min(resultAt - f.now(), 5000) <= lead);
  assert.ok(decidedAt <= desk.receivedBy.get(command));
  assert.ok(resultAt <= desk.receivedBy.get(desk.commands.at(-1)));
  const action = rateLimit ? 'adjust' : budgetLimit ? 'budget' : 'bid';
  const event = {accountId, action, edition, id, previous: from, next: to,
    orderCount: desk.queries[0].本场实单数, sessionSpendFen: desk.queries[0].本场消耗分,
    targetOrders: authorization.targetOrders, targetCostFen: authorization.targetCostFen};
  assert.deepEqual(log, {ok: true, roomId, records: [
    {...event, at: resultAt, phase: receipt.attribution === 'official' ? 'verified' : 'unconfirmed', requestId},
    {...event, at: decidedAt, phase: 'decided', requestId: null},
  ]});
  assert.deepEqual(await success(local(f.urls[1], '/api/decisions', {roomId}, {})), {ok: true, roomId, records: []});
  return requestId;
}

async function restoreRate(f, original, rate, bidFen) {
  const [originalTask] = original.tasks;
  assert.equal(originalTask.id, taskId);
  assert.equal(originalTask.rate, 25);
  assert.equal(originalTask.bidFen, 4750);
  assert.deepEqual(await f.refresh(), {...original, tasks: [{...originalTask, rate, cpaBidRate: rate, bidFen}]});
  await submit(f, rateTarget(originalTask.rate), rate);
  assert.deepEqual(f.platform.writes, [adjusted(rate), adjusted(originalTask.rate)]);
  assert.deepEqual(await f.refresh(), original);
  f.platform.verifyOriginal();
}

test('单次调幅拒绝关闭对象、耗尽预算、缺失日指标及零实单上调，未向模型发送数据', {timeout: 30_000}, async t => {
  const f = await setup(t);
  f.allowRoom(0);
  const desk = await f.connectModel();
  const original = await f.refresh();
  const room = (await state(desk.url)).rooms.find(item => item.roomId === roomId);
  assert.equal(room.partial, false);
  assert.equal(room.orderCount, 0);
  async function refuse(to) {
    await denied(managed(desk.url, rateAuthorization(to)), 409);
    await denied(f.control(0, rateLease(25, to)), 409);
  }
  await refuse(30);
  for (const [id, budget] of [[smartId, 150_000], [taskId, 28_000]]) {
    f.platform.setSwitch(id, false);
    await f.refresh();
    await refuse(20);
    f.platform.setSwitch(id, true);
    f.platform.setBudget(id, 1);
    await f.refresh();
    await refuse(20);
    f.platform.setBudget(id, budget);
  }
  for (const [metric, field] of [['game_pay_count', 'paid'], ['stat_cost', 'spendFen']]) {
    f.platform.omitTaskMetric(metric);
    const partial = await f.collectAccount();
    assert.equal(partial.stale, true);
    assert.equal(partial.detailPartial, true);
    assert.equal(partial.detail.partial, true);
    assert.equal(partial.detail.tasks[0][field], null);
    await refuse(20);
  }
  f.platform.omitTaskMetric(null);
  assert.deepEqual(await f.refresh(), original);
  assert.deepEqual(desk.commands, []);
  assert.deepEqual(desk.queries, []);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

function inspectIncrease(view, at, grant) {
  const {growth} = managedRequest({...roomGrant,
    growth: {policyVersion: 'ab'.repeat(32), settingsVersion: 'cd'.repeat(32), mode: 'manual', allowEnable: false,
      allowRate: true, allowBid: false, expiresAt: at + 90_000, maxRoomSpendFen: 700000, maxAccountRiskFen: 500000,
      maxIncreaseFen: 250, maxRoomIncreaseFen: 1000, maxAccountIncreaseFen: 500}});
  return inspectManaged(view, {...grant, durationMinutes: 2, roomLeaseId: '92301', growth}, at);
}

async function refuseAtCenter(f, index) {
  const view = await state(f.urls[index]);
  const detail = view.accounts.find(item => item.accountId === accountId).detail;
  const ad = detail.marketing.find(item => item.id === unitId);
  assert.equal(ad.enabled, false);
  assert.equal(ad.parentEnabled, true);
  const up = rateLease(25, 30);
  await denied(f.control(index, up), 409);
  await denied(f.control(index, renew(up)), 409);
  await denied(f.control(index, managedPrepare(rateTarget(30), up)), 409);
  const toggle = enableLease(unit);
  await denied(f.control(index, toggle), 409);
  const reopen = {...unit, enabled: true};
  const command = managedPrepare(reopen, toggle);
  await denied(f.control(index, command), 409);
  await denied(f.control(index, command), 409);
  await denied(f.control(index, managedPrepare(reopen, toggle)), 409);
  await denied(f.control(index, renew(toggle)), 409);
  assert.deepEqual((await success(f.control(index, history))).rows, []);
  assert.deepEqual(f.platform.writes, []);
}

async function refuseIncrease(f, desk, message) {
  const attempt = await managed(desk.url, rateAuthorization(30));
  await denied(attempt, 409);
  assert.match(attempt.data.error, /单户托管仅支持暂停或下调.*整场放量授权/u);
  const view = await state(desk.url);
  assert.throws(() => inspectIncrease(view, f.now(), rateAuthorization(30)), {status: 409, message});
  await refuseAtCenter(f, 0);
  assert.deepEqual(desk.commands, []);
  assert.deepEqual(desk.queries, []);
  assert.deepEqual(f.platform.writes, []);
  assert.deepEqual((await success(operation(desk.url, history))).rows, []);
  assert.deepEqual(await success(local(desk.url, '/api/decisions', {roomId}, {})), {ok: true, roomId, records: []});
  f.platform.setSwitch(unitId, true);
  assert.equal((await f.refresh()).marketing[0].enabled, true);
  f.platform.verifyOriginal();
}

for (const reports of [[], roomReports.slice(0, 1)]) {
  test('上调缺少' + (reports.length ? '协投户' : '全部关联户') + '的本场实报，日报差分与实单均可见仍拒绝', {timeout: 30_000}, async t => {
    const f = await spendFixture(t, reports, 0);
    f.platform.setSwitch(unitId, false);
    f.advance(45_000);
    await f.refresh();
    const desk = await f.connectModel();
    const room = (await state(desk.url)).rooms.find(item => item.roomId === roomId);
    assert.equal(room.partial, false);
    assert.deepEqual(room.accountIds, [accountId, second.accountId]);
    assert.equal(room.sessionSpendFen, 5234);
    assert.equal(room.orderCount, 1);
    assert.equal(room.ordersAt, f.now());
    assert.deepEqual(room.spendByAccount, reports.map(row => ({...row, at: f.now()})));
    assert.equal(room.costBasis, null);
    await refuseIncrease(f, desk, /按同一时段核算/u);
  });
}

test('上调时两个广告户均已实报，唯一实单发生在核算截止时间之后，拒绝以最新订单补足核算时段', {timeout: 30_000}, async t => {
  const f = await spendFixture(t, roomReports, 0);
  f.platform.setSwitch(unitId, false);
  f.advance(29_000);
  await f.refresh();
  const through = f.now();
  f.advance(16_000);
  await f.center.center.tick();
  const desk = await f.connectModel();
  const room = (await state(desk.url)).rooms.find(item => item.roomId === roomId);
  assert.equal(room.partial, false);
  assert.equal(room.sessionSpendFen, 5234);
  assert.equal(room.orderCount, 1);
  assert.equal(room.ordersAt, f.now());
  assert.deepEqual(room.spendByAccount, roomReports.map(row => ({...row, at: through})));
  assert.deepEqual(room.costBasis, {firstAt: through, through, spendFen: 5234, orderCount: 0, unmatchedSpendFen: 0});
  await refuseIncrease(f, desk, /上调.*同一时段实单/u);
});

test('上调时核算时段已有实单，后续新增消耗尚未核算，拒绝沿用此前的实单成本', {timeout: 30_000}, async t => {
  const f = await spendFixture(t, roomReports, 0);
  f.platform.setSwitch(unitId, false);
  f.advance(45_000);
  await f.refresh();
  const through = f.now();
  f.addSpend(accountId, 500);
  f.platform.reportRoomSpend(accountId, 4400);
  f.advance(10_000);
  await f.refresh();
  const desk = await f.connectModel();
  const room = (await state(desk.url)).rooms.find(item => item.roomId === roomId);
  assert.equal(room.partial, false);
  assert.equal(room.sessionSpendFen, 5634);
  assert.equal(room.orderCount, 1);
  assert.equal(room.ordersAt, through);
  assert.deepEqual(room.spendByAccount, [{accountId, fen: 4400, at: f.now()}, {...roomReports[1], at: through}]);
  assert.deepEqual(room.costBasis, {firstAt: through, through, spendFen: 5234, orderCount: 1, unmatchedSpendFen: 400});
  await refuseIncrease(f, desk, /上调.*同一时段实单/u);
});

async function pairedRoom(f, count) {
  const room = (await state(f.urls[0])).rooms.find(item => item.roomId === roomId);
  assert.equal(room.partial, false);
  assert.equal(room.ordersAt, f.now());
  assert.equal(room.orderCount, count);
  assert.equal(room.sessionSpendFen, 5234);
  assert.deepEqual(room.spendByAccount, roomReports.map(row => ({...row, at: f.now()})));
  assert.deepEqual(room.costBasis, {firstAt: f.now(), through: f.now(), spendFen: 5234,
    orderCount: count, unmatchedSpendFen: 0});
  return room;
}

async function inspectSwitchDirections(f, desk, active) {
  const targets = [{...allowedUnit, enable: true}, {edition: 'task', id: taskId, enable: false, pause: true}];
  const grant = {...authorization, targets};
  checkSession(f, await success(managed(desk.url, grant)), 'running', 0);
  const {lease, input} = await modelRequest(f, desk, {...grant, targets: [allowedUnit, targets[1]]});
  assert.equal(input.本场关联广告户数, 2);
  assert.equal(input.本场消耗分, 5234);
  assert.equal(input.本场实单数, 1);
  const options = input.当日授权对象.map(row => [row.序号, row.类型, row.已开启, row.允许开启, row.允许暂停]);
  assert.deepEqual(options, [[1, '标准版单元', active, false, active], [2, '定向溢价任务', true, false, true]]);
  return lease;
}

const restrictedRooms = [
  {reason: '旧快照缺少核算字段', legacy: true, operator: 0, message: /按同一时段核算/u},
  {reason: '协投户仅有查看权限', legacy: false, operator: 1, message: /全部关联广告户.*调控权限/u},
];

for (const {reason, legacy, operator, message} of restrictedRooms) {
  test('本机在' + reason + '时先于租约申请拒绝上调，启停托管仍可声明方向但禁止模型开启', {timeout: 30_000}, async t => {
    const f = await spendFixture(t, roomReports, operator);
    f.advance(45_000);
    const original = await f.refresh();
    f.platform.setSwitch(unitId, false);
    await f.refresh();
    const full = await pairedRoom(f, 1);
    const desk = await f.connectModel();
    if (legacy) desk.useLegacySnapshot();
    const view = await state(desk.url);
    const expected = {...full};
    if (legacy) delete expected.costBasis;
    assert.deepEqual(view.rooms.find(row => row.roomId === roomId), expected);
    assert.deepEqual(view.controlAccountIds, operator === 0 ? [accountId, second.accountId] : [accountId]);
    const attempt = await managed(desk.url, rateAuthorization(30));
    await denied(attempt, 409);
    assert.match(attempt.data.error, /单户托管仅支持暂停或下调.*整场放量授权/u);
    assert.throws(() => inspectIncrease(view, f.now(), rateAuthorization(30)), {status: legacy ? 409 : 403, message});
    assert.deepEqual(await success(managed(desk.url, {action: 'status'})), {ok: true, sessions: []});
    assert.deepEqual(desk.commands, []);
    assert.deepEqual(desk.queries, []);
    assert.deepEqual((await success(f.control(0, history))).rows, []);
    assert.equal(f.center.db.prepare('SELECT count(*) AS n FROM td_managed_lease').get().n, 0);
    const lease = await inspectSwitchDirections(f, desk, false);
    if (legacy) {
      for (const key of ['核算实单数', '核算实单成本分', '核算消耗分']) assert.equal(Object.hasOwn(desk.queries[0], key), false);
    }
    desk.answer({action: 'enable', index: 1});
    await expectRelease(f, desk, lease, 'error', 0);
    assert.deepEqual(desk.commands, [lease, release(lease)]);
    assert.deepEqual((await success(f.control(0, history))).rows, []);
    assert.deepEqual(f.platform.writes, []);
    assert.equal(f.platform.read(unitId).enabled, 0);
    f.platform.setSwitch(unitId, true);
    assert.deepEqual(await f.refresh(), original);
    f.platform.verifyOriginal();
  });
}

test('本机核实完整控权及配对实单后，单户仍禁止自动开启，模型仅可暂停并单次核实', {timeout: 30_000}, async t => {
  const f = await spendFixture(t, roomReports, 0);
  f.advance(45_000);
  const original = await f.refresh();
  f.platform.setSwitch(unitId, false);
  await f.refresh();
  await pairedRoom(f, 1);
  const desk = await f.connectModel();
  assert.deepEqual((await state(desk.url)).controlAccountIds, [accountId, second.accountId]);
  await refuseAtCenter(f, 0);
  await denied(managed(desk.url, {...authorization, targets: [{...allowedUnit, enable: true, pause: false}]}), 409);
  assert.deepEqual(desk.commands, []);
  assert.deepEqual(desk.queries, []);
  f.platform.setSwitch(unitId, true);
  assert.deepEqual(await f.refresh(), original);
  const lease = await inspectSwitchDirections(f, desk, true);
  assert.equal(desk.queries[0].核算实单成本分, 5234);
  desk.answer({action: 'pause', index: 1});
  await expectRelease(f, desk, lease, 'stopped', 1);
  const target = unit;
  const {requestId} = desk.commands[1];
  assert.deepEqual(desk.commands, [lease, {action: 'prepare', requestId, source: 'managed', leaseId: lease.leaseId,
    target}, commit(requestId), release(lease)]);
  const {rows} = await success(f.control(0, history));
  assert.equal(rows.length, 1);
  assert.equal(ticket(rows[0], target, 'verified', true).requestId, requestId);
  assert.deepEqual(f.platform.writes, [promotion(false)]);
  await f.refresh();
  await submit(f, {...unit, enabled: true}, false);
  assert.deepEqual(f.platform.writes, [promotion(false), promotion(true)]);
  assert.deepEqual(await f.refresh(), original);
  f.platform.verifyOriginal();
});

for (const [object, label, field, item, key, to] of [
  [project, '智擎项目', 'budgetFen', '预算', 'budgetLimit', 145_001],
  [unit, '标准版单元', 'bidFen', '出价', 'bidLimit', 3611],
]) {
  test('托管下调' + label + item + '只能按授权金额提交一次，核实后释放租约并由人工恢复', {timeout: 30_000}, async t => {
    const f = await spendFixture(t, roomReports, 0);
    f.advance(45_000);
    const original = await f.refresh();
    const desk = await f.connectModel();
    const {edition, id} = object;
    const ad = original[edition].find(row => row.id === id);
    const from = ad[field];
    const grant = {...authorization, targets: [{edition, id, [key]: {from, to}}]};
    checkSession(f, await success(managed(desk.url, grant)), 'running', 0);
    const {lease, input} = await modelRequest(f, desk, grant);
    assert.deepEqual(input.当日授权对象, [{序号: 1, 类型: label, 已开启: true, 父项目开启: ad.parentEnabled ?? null,
      当日消耗分: ad.spendFen, 当日平台归因付费数: ad.paid, 允许单次调整金额: true, 调整项: item, 原值分: from, 目标值分: to}]);
    const before = await answerAdjustment(f, desk);
    await verifyAdjustmentCommands(f, desk, lease, 'verified', before);
    const changed = await f.refresh();
    assert.deepEqual(changed[edition].find(row => row.id === id), {...ad, [field]: to});
    await submit(f, amountTarget(object, field, from), to);
    assert.deepEqual(await f.refresh(), original);
    f.platform.verifyOriginal();
  });
}

test('旧快照缺少核算字段时独立授权的单次下调仍可执行，原比例由人工确认恢复', {timeout: 30_000}, async t => {
  const f = await spendFixture(t, roomReports, 0);
  f.advance(45_000);
  const original = await f.refresh();
  await pairedRoom(f, 1);
  const desk = await f.connectModel();
  desk.useLegacySnapshot();
  const room = (await state(desk.url)).rooms.find(item => item.roomId === roomId);
  assert.equal(Object.hasOwn(room, 'costBasis'), false);
  const lease = await startWithDecision(f, desk, rateAuthorization(20));
  const before = await answerAdjustment(f, desk);
  await verifyAdjustmentCommands(f, desk, lease, 'verified', before);
  await restoreRate(f, original, 20, 4560);
});

test('中心核对同场全部关联户，设备虽能查看完整实报但仅可控制主投户，禁止托管上调和开启', {timeout: 30_000}, async t => {
  const f = await spendFixture(t, roomReports, 0);
  f.platform.setSwitch(unitId, false);
  f.advance(45_000);
  await f.refresh();
  const full = await pairedRoom(f, 1);
  const peer = await state(f.urls[1]);
  assert.deepEqual(peer.controlAccountIds, [accountId]);
  assert.deepEqual(peer.rooms.find(row => row.roomId === roomId).costBasis, full.costBasis);
  await refuseAtCenter(f, 1);
  f.platform.setSwitch(unitId, true);
  assert.equal((await f.refresh()).marketing[0].enabled, true);
  f.platform.verifyOriginal();
});

for (const renewFirst of [true, false]) {
  const stage = renewFirst ? '续租' : '预留';
  test('中心在整场调幅' + stage + '前发现协投户实报缺失，恢复采样后原授权仍失效', {timeout: 30_000}, async t => {
    const f = await spendFixture(t, roomReports, 0);
    f.advance(45_000);
    const original = await f.refresh();
    await pairedRoom(f, 1);
    await denied(f.control(0, rateLease(25, 30)), 409);
    const {accountIds, targetCostFen, targetOrders} = roomGrant;
    const scope = {roomId, accountIds, leaseId: requestKey()};
    const safety = request => f.control(0, {action: 'workspace', domain: 'safety', request});
    await success(safety({action: 'startRoom', ...scope, targetCostFen, targetOrders}));
    const lease = {...rateLease(25, 20), roomLeaseId: scope.leaseId, durationMinutes: 2};
    const command = managedPrepare(rateTarget(20), lease);
    await leaseReceipt(f, 0, lease, f.now() + 120_000);
    f.platform.omitRoomSpend(second.accountId);
    f.advance(30_000);
    await f.refresh();
    const stale = (await state(f.urls[0])).rooms.find(row => row.roomId === roomId);
    assert.equal(stale.orderCount, 1);
    assert.equal(stale.sessionSpendFen, 5234);
    assert.deepEqual(stale.spendByAccount, [{...roomReports[0], at: f.now()}]);
    assert.equal(stale.costBasis, null);
    await denied(f.control(0, renewFirst ? renew(lease) : command), 409);
    f.platform.reportRoomSpend(second.accountId, 1234);
    f.advance(30_000);
    assert.deepEqual(await f.refresh(), original);
    await pairedRoom(f, 2);
    for (const body of [lease, renew(lease), command]) await denied(f.control(0, body), 409);
    await success(safety({action: 'stopRoom', ...scope}));
    const fresh = rateLease(25, 20);
    await leaseReceipt(f, 0, fresh, f.now() + 300_000);
    await leaseReceipt(f, 0, release(fresh), null);
    assert.deepEqual((await success(f.control(0, history))).rows, []);
    assert.deepEqual(f.platform.writes, []);
    f.platform.verifyOriginal();
  });
}

async function duringManaged(f, target, update) {
  const rate = Object.hasOwn(target, 'rate');
  const budget = Object.hasOwn(target, 'budgetFen');
  const previous = rate ? 25 : budget ? 150_000 : true;
  await denied(f.control(0, rate ? rateLease(25, 30) : enableLease(target)), 409);
  const lease = rate ? rateLease(25, target.rate) : budget ? {...claim(), maxActions: 1,
    targets: [{edition: target.edition, id: target.id, budgetLimit: {from: previous, to: target.budgetFen}}]} : pauseLease(target);
  const until = await leaseReceipt(f, 0, lease, f.now() + 300_000);
  const command = managedPrepare(target, lease);
  const row = ticket(await success(f.control(0, command)), target, 'prepared', previous);
  assert.equal(row.parentRequired, false);
  assert.equal(row.sentAt, null);
  assert.equal(row.expiresAt, until);
  assert.equal(row.source, 'managed');
  const {result, body} = await duringReadback(f, row, update);
  return {result, previous, lease, body};
}

async function duringReadback(f, {requestId, target}, update) {
  const body = commit(requestId);
  const gate = f.platform.hold({task: '读取任务', standard: '读取项目', marketing: '读取单元'}[target.edition]);
  const pending = f.control(0, body);
  try {
    assert.equal(await Promise.race([gate.ready, pending]), undefined);
    const checking = f.center.db.prepare('SELECT state,sentAt,step FROM td_control_receipt WHERE requestId=?').get(requestId);
    assert.deepEqual({...checking}, {state: 'checking', sentAt: null, step: 0});
    await update();
    assert.deepEqual(f.platform.writes, []);
  } finally {
    gate.release();
  }
  const result = await success(pending);
  assert.equal(result.requestId, requestId);
  return {result, body};
}

async function stoppedManaged(f, target, expected, update) {
  const {result, previous, lease, body} = await duringManaged(f, target, update);
  ticket(result, target, expected, previous);
  assert.equal(result.sentAt, null);
  assert.equal(Object.hasOwn(result, 'permitUntil'), false);
  await denied(f.control(0, body), 409);
  await denied(f.control(0, renew(lease)), 409);
  await denied(f.control(0, managedPrepare(target, lease)), 409);
  assert.deepEqual(await success(f.control(0, review(result.requestId))), result);
  assert.deepEqual((await success(f.control(0, history))).rows, [result]);
  assert.deepEqual(f.platform.writes, []);
}

test('中心独立回读期间主投户停止实报，撤销调幅预留并保留原请求', {timeout: 30_000}, async t => {
  const f = await spendFixture(t, roomReports, 0);
  f.advance(45_000);
  const original = await f.refresh();
  await pairedRoom(f, 1);
  await stoppedManaged(f, rateTarget(20), 'cancelled', async () => {
    f.platform.omitRoomSpend(accountId);
    f.advance(10_000);
    await f.refresh();
    const room = (await state(f.urls[0])).rooms.find(item => item.roomId === roomId);
    assert.equal(room.sessionSpendFen, 5234);
    assert.equal(room.orderCount, 1);
    assert.equal(room.costBasis, null);
    assert.deepEqual(room.spendByAccount, [{...roomReports[1], at: f.now() - 10_000}]);
  });
  f.platform.reportRoomSpend(accountId, 4000);
  f.advance(30_000);
  assert.deepEqual(await f.refresh(), original);
  await pairedRoom(f, 1);
  f.platform.verifyOriginal();
});

test('中心独立回读期间仅任务日消耗增加，整场核算一致仍撤销单次调幅', {timeout: 30_000}, async t => {
  const f = await spendFixture(t, roomReports, 0);
  f.advance(90_000);
  const original = await f.refresh();
  const before = await pairedRoom(f, 2);
  await stoppedManaged(f, rateTarget(20), 'cancelled', async () => {
    const spendFen = original.tasks[0].spendFen + 1;
    f.platform.setTaskSpend(spendFen);
    f.advance(10_000);
    const current = await f.refresh();
    assert.deepEqual(current, {...original, tasks: [{...original.tasks[0], spendFen}]});
    const room = (await state(f.urls[0])).rooms.find(item => item.roomId === roomId);
    assert.equal(room.sessionSpendFen, before.sessionSpendFen);
    assert.deepEqual(room.costBasis, before.costBasis);
  });
  f.platform.setTaskSpend(null);
  const [task] = original.tasks;
  assert.deepEqual(await f.refresh(), {...original, tasks: [{...task, spendFen: task.spendFen + 1, deductibleSpendFen: task.spendFen}]});
  f.platform.verifyOriginal();
});

test('中心独立回读期间累计新增消耗未纳入核算，禁止提交托管单元暂停', {timeout: 30_000}, async t => {
  const f = await spendFixture(t, roomReports, 0);
  f.advance(45_000);
  await f.refresh();
  const before = await pairedRoom(f, 1);
  await stoppedManaged(f, unit, 'cancelled', async () => {
    f.addSpend(accountId, 500);
    f.platform.reportRoomSpend(accountId, 4400);
    f.advance(10_000);
    const detail = await f.refresh();
    assert.equal(detail.marketing[0].enabled, true);
    const room = (await state(f.urls[0])).rooms.find(item => item.roomId === roomId);
    assert.equal(room.sessionSpendFen, 5634);
    assert.deepEqual(room.costBasis, {...before.costBasis, unmatchedSpendFen: 400});
  });
  assert.equal(f.platform.read(unitId).enabled, 1);
  assert.equal((await f.refresh()).marketing[0].enabled, true);
  f.platform.verifyOriginal();
});

test('托管暂停智擎项目前核算实单数变化，禁止提交或重放原请求', {timeout: 30_000}, async t => {
  const f = await spendFixture(t, roomReports, 0);
  f.platform.setSwitch(taskId, false);
  f.advance(75_000);
  await f.refresh();
  await pairedRoom(f, 1);
  f.advance(22_000);
  await stoppedManaged(f, project, 'cancelled', async () => {
    f.advance(8000);
    await f.refresh();
    await pairedRoom(f, 2);
  });
  assert.equal(f.platform.read(smartId).enabled, 1);
  assert.equal(f.platform.read(taskId).enabled, 0);
  f.platform.setSwitch(taskId, true);
  const restored = await f.refresh();
  assert.equal(restored.standard.find(item => item.id === smartId).enabled, true);
  assert.equal(restored.tasks[0].enabled, true);
  f.platform.verifyOriginal();
});

test('中心快照未变，独立回读发现智擎项目预算已变，拒绝托管调额并停止原授权', {timeout: 30_000}, async t => {
  const f = await spendFixture(t, roomReports, 0);
  f.advance(45_000);
  const original = await f.refresh();
  const budget = original.standard.find(row => row.id === smartId).budgetFen;
  assert.equal(budget, 150_000);
  f.platform.setSwitch(taskId, false);
  const paused = await f.refresh();
  await pairedRoom(f, 1);
  await stoppedManaged(f, amountTarget(project, 'budgetFen', 145001), 'failed', async () => {
    f.platform.setBudget(smartId, budget - 1);
    assert.equal(f.platform.read(smartId).budgetFen, budget - 1);
    const view = await state(f.urls[0]);
    assert.deepEqual(view.accounts.find(row => row.accountId === accountId).detail, paused);
  });
  f.platform.setBudget(smartId, budget);
  assert.equal(f.platform.read(smartId).enabled, 1);
  f.platform.setSwitch(taskId, true);
  assert.deepEqual(await f.refresh(), original);
  f.platform.verifyOriginal();
});

test('人工确认智擎项目启用后预算少一分，独立回读列出变动，原请求复核与重放均不写入', {timeout: 30_000}, async t => {
  const f = await spendFixture(t, roomReports, 0);
  f.advance(45_000);
  const original = await f.refresh();
  f.platform.setSwitch(smartId, false);
  f.platform.setSwitch(taskId, false);
  const paused = await f.refresh();
  await pairedRoom(f, 1);
  await denied(f.control(0, enableLease(project)), 409);
  const target = {...project, enabled: true};
  const row = ticket(await success(f.control(0, manual(target))), target, 'prepared', false);
  assert.equal(row.activation.budgetFen, 150_000);
  assert.equal(row.activation.budgetMode, 'BUDGET_MODE_DAY');
  assert.equal(row.activation.bidFen, 3800);
  assert.equal(row.parentRequired, false);
  assert.equal(row.sentAt, null);
  const {result, body} = await duringReadback(f, row, async () => {
    f.platform.setBudget(smartId, 149_999);
    assert.equal(f.platform.read(smartId).budgetFen, 149_999);
    const view = await state(f.urls[0]);
    assert.deepEqual(view.accounts.find(item => item.accountId === accountId).detail, paused);
  });
  ticket(result, target, 'failed', false);
  assert.match(result.message, /预算 1500\.00 元 → 1499\.99 元.*本次未启用.*请刷新后重新确认/u);
  assert.equal(result.sentAt, null);
  assert.deepEqual(await success(f.control(0, body)), result);
  assert.deepEqual(await success(f.control(0, review(row.requestId))), result);
  assert.deepEqual((await success(f.control(0, history))).rows, [result]);
  assert.deepEqual(f.platform.writes, []);
  assert.equal(f.platform.read(smartId).enabled, 0);
  f.platform.setBudget(smartId, 150_000);
  f.platform.setSwitch(smartId, true);
  f.platform.setSwitch(taskId, true);
  assert.deepEqual(await f.refresh(), original);
  f.platform.verifyOriginal();
});

test('中心核实调幅期间仅采样时间前进，分户、实单和日指标相同仍可单次提交并恢复', {timeout: 30_000}, async t => {
  const f = await spendFixture(t, roomReports, 0);
  f.advance(90_000);
  const original = await f.refresh();
  await pairedRoom(f, 2);
  f.advance(22_000);
  const target = rateTarget(20);
  const {result, body, lease} = await duringManaged(f, target, async () => {
    f.advance(8000);
    assert.deepEqual(await f.refresh(), original);
    await pairedRoom(f, 2);
  });
  ticket(result, target, 'verified', 25);
  assert.equal(result.sentAt, f.now());
  assert.deepEqual(await success(f.control(0, body)), result);
  assert.deepEqual(f.platform.writes, [adjusted(20)]);
  await denied(f.control(0, manual(rateTarget(25))), 409);
  await leaseReceipt(f, 0, release(lease), null);
  await restoreRate(f, original, 20, 4560);
});

test('实单覆盖本场消耗并满足目标后，单户仍拒绝自动上调，仅按授权下调到 20%，核实 4560 分并恢复', {timeout: 30_000}, async t => {
  const f = await spendFixture(t, roomReports, 0);
  f.advance(45_000);
  const original = await f.refresh();
  const desk = await f.connectModel();
  const room = (await state(desk.url)).rooms.find(item => item.roomId === roomId);
  assert.equal(room.partial, false);
  assert.equal(room.orderCount, 1);
  assert.equal(room.ordersAt, f.now());
  assert.ok(room.sessionSpendFen > 1 && room.sessionSpendFen <= authorization.targetCostFen);
  assert.equal(room.sessionSpendFen, 5234);
  assert.deepEqual(room.accountIds, [accountId, second.accountId]);
  assert.deepEqual(room.spendByAccount, roomReports.map(row => ({...row, at: f.now()})));
  assert.deepEqual(room.costBasis, {firstAt: f.now(), through: f.now(), spendFen: 5234, orderCount: 1, unmatchedSpendFen: 0});
  const view = await state(desk.url);
  const up = rateAuthorization(30);
  const over = {...up, targetCostFen: 1, targetOrders: room.sessionSpendFen + 1};
  await denied(managed(desk.url, over), 409);
  await denied(managed(desk.url, up), 409);
  await denied(f.control(0, rateLease(25, 30)), 409);
  assert.throws(() => inspectIncrease(view, f.now(), over), {status: 409, message: /核算成本和最新实单成本均不超过目标/u});
  assert.equal(inspectIncrease(view, f.now(), up).objects[0].调幅方向, '上调');
  const grant = rateAuthorization(20);
  assert.deepEqual(desk.commands, []);
  assert.deepEqual(desk.queries, []);
  const lease = await startWithDecision(f, desk, grant);
  const initial = f.platform.events.length;
  assert.equal(desk.queries[0].本场实单数, 1);
  assert.equal(desk.queries[0].本场消耗分, room.sessionSpendFen);
  assert.equal(desk.queries[0].最早采样时间毫秒, f.now());
  assert.equal(desk.queries[0].核算截止时间毫秒, room.ordersAt);
  assert.equal(desk.queries[0].核算消耗分, 5234);
  assert.equal(desk.queries[0].核算实单数, 1);
  assert.equal(desk.queries[0].核算后新增消耗分, 0);
  assert.equal(desk.queries[0].核算实单成本分, 5234);
  const beforeDecision = await answerAdjustment(f, desk);
  const requestId = await verifyAdjustmentCommands(f, desk, lease, 'verified', beforeDecision);
  const evidence = f.platform.events.slice(initial);
  assert.equal(evidence.length, 5);
  assert.deepEqual(evidence.slice(0, 2).sort(), ['读取任务', '读取项目']);
  assert.equal(evidence[2], '写入');
  assert.deepEqual(evidence.slice(3).sort(), ['读取任务', '读取项目']);
  ticket(await success(f.control(0, commit(requestId))), rateTarget(20), 'verified', 25);
  await denied(f.control(0, managedPrepare(rateTarget(20), lease)), 409);
  await restoreRate(f, original, 20, 4560);
});

for (const [reason, decision] of [
  ['模型擅自指定百分比', {...adjust, rate: 20}], ['模型指定未授权序号', {...adjust, index: 2}],
  ['模型尝试暂停任务', {action: 'pause', index: 1}], ['模型服务返回额度限制', null],
  ['启停托管收到调幅指令', adjust],
]) {
  test('托管拒绝越权或异常响应，立即释放授权且不重试写入，' + reason, {timeout: 30_000}, async t => {
    const f = await setup(t);
    f.allowRoom(0);
    const desk = await f.connectModel();
    const grant = decision === adjust ? authorization : rateAuthorization(20);
    const lease = await startWithDecision(f, desk, grant);
    if (decision === null) desk.exhaustQuota();
    else desk.answer(decision);
    await expectRelease(f, desk, lease, 'error', 0);
    f.advance(121_000);
    await f.refresh();
    await delay(600);
    assert.deepEqual(desk.commands, [lease, release(lease)]);
    assert.equal(desk.queries.length, 1);
    assert.deepEqual((await success(f.control(0, history))).rows, []);
    assert.deepEqual(f.platform.writes, []);
    f.platform.verifyOriginal();
  });
}

test('模型选择维持时单次调幅继续等待，投手停止后无调控请求', {timeout: 30_000}, async t => {
  const f = await setup(t);
  f.allowRoom(0);
  const desk = await f.connectModel();
  const lease = await startWithDecision(f, desk, rateAuthorization(20));
  desk.answer({action: 'hold'});
  await eventually(async () => {
    const status = await success(managed(desk.url, {action: 'status'}));
    checkSession(f, status, 'running', 0);
    return status.sessions[0].message.includes('维持');
  }, '维持判断未生效');
  assert.deepEqual(desk.commands, [lease]);
  checkSession(f, await success(managed(desk.url, stopManaged)), 'stopped', 0);
  await expectRelease(f, desk, lease, 'stopped', 0);
  assert.deepEqual(desk.commands, [lease, release(lease)]);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('模型判断期间基价和任务价格同时变化，原比例相同仍须终止单次调幅', {timeout: 30_000}, async t => {
  const f = await setup(t);
  f.allowRoom(0);
  const desk = await f.connectModel();
  const original = await f.refresh();
  const lease = await startWithDecision(f, desk, rateAuthorization(20));
  f.platform.setBid(smartId, 4000);
  f.platform.setBid(taskId, 5000);
  const changed = await f.refresh();
  assert.equal(changed.tasks[0].rate, 25);
  assert.equal(changed.tasks[0].bidFen, 5000);
  desk.answer(adjust);
  await expectRelease(f, desk, lease, 'error', 0);
  assert.deepEqual(desk.commands, [lease, release(lease)]);
  f.platform.setBid(smartId, 3800);
  f.platform.setBid(taskId, 4750);
  assert.deepEqual(await f.refresh(), original);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('单次调幅写入前独立回读发现原出价失配，失败后原请求和旧租约均不能重新提交', {timeout: 30_000}, async t => {
  const f = await setup(t);
  f.allowRoom(0);
  const desk = await f.connectModel();
  const lease = await startWithDecision(f, desk, rateAuthorization(20));
  const gate = f.platform.hold('读取任务');
  desk.answer(adjust);
  try {
    await waitForPlatform(desk, gate);
    const [, prepared] = desk.commands;
    assert.equal(prepared.action, 'prepare');
    assert.deepEqual(prepared.target, rateTarget(20));
    await denied(f.control(1, claim()), 409);
    await denied(f.control(0, managedPrepare(rateTarget(20), lease)), 409);
    f.platform.setBid(taskId, 4751);
  } finally {
    gate.release();
  }
  await expectRelease(f, desk, lease, 'error', 1);
  const [, prepared] = desk.commands;
  const {requestId} = prepared;
  assert.deepEqual(desk.commands, [lease, prepared, commit(requestId), release(lease)]);
  const {rows} = await success(operation(desk.url, history));
  assert.equal(rows.length, 1);
  const receipt = ticket(rows[0], rateTarget(20), 'failed', 25);
  assert.equal(receipt.sentAt, null);
  assert.equal(receipt.requestId, requestId);
  f.platform.setBid(taskId, 4750);
  await denied(f.control(0, renew(lease)), 409);
  await denied(f.control(0, managedPrepare(rateTarget(20), lease)), 409);
  await denied(f.control(0, commit(requestId)), 409);
  ticket(await success(operation(desk.url, review(requestId))), rateTarget(20), 'failed', 25);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('单次调幅在写前回读期间撤回控制权，禁止提交、复用租约及查看本机决策', {timeout: 30_000}, async t => {
  const f = await setup(t);
  f.allowRoom(0);
  const desk = await f.connectModel();
  const lease = await startWithDecision(f, desk, rateAuthorization(20));
  const gate = f.platform.hold('读取任务');
  desk.answer(adjust);
  try {
    await waitForPlatform(desk, gate);
    const log = await success(local(desk.url, '/api/decisions', {roomId}, {}));
    assert.equal(log.records.length, 1);
    assert.equal(log.records[0].phase, 'decided');
    assert.equal(log.records[0].requestId, null);
    assert.equal(log.records[0].next, 20);
    f.revoke();
  } finally {
    gate.release();
  }
  await waitForRelease(f, desk, lease);
  await denied(f.control(0, renew(lease)), 403);
  f.allowRoom(0);
  checkSession(f, await success(managed(desk.url, {action: 'status'})), 'error', 1);
  f.revoke();
  assert.deepEqual(await success(managed(desk.url, {action: 'status'})), {ok: true, sessions: []});
  const [, command] = desk.commands;
  assert.deepEqual(desk.commands, [lease, command, commit(command.requestId), release(lease)]);
  await denied(f.control(0, renew(lease)), 403);
  await denied(f.control(0, commit(command.requestId)), 403);
  await denied(local(desk.url, '/api/decisions', {roomId}, {}), 403);
  const receipt = f.center.db.prepare('SELECT sentAt,state FROM td_control_receipt WHERE requestId=?').get(command.requestId);
  assert.deepEqual({...receipt}, {sentAt: null, state: 'revoked'});
  const peer = f.urls[1];
  const next = ticket(await success(operation(peer, prepare(unit))), unit, 'prepared', true);
  ticket(await success(operation(peer, cancel(next.requestId))), unit, 'cancelled', true);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

for (const delayed of [true, false]) {
  const reason = delayed ? '目标比例已生效但计算出价尚未更新' : '平台写入后回执丢失';
  test('单次调幅' + reason + '，重启保留待核锁，只按原请求复核并恢复原价', {timeout: 30_000}, async t => {
    const f = await setup(t);
    f.allowRoom(0);
    const original = await f.refresh();
    const desk = await f.connectModel();
    const target = rateTarget(20);
    const lease = await startWithDecision(f, desk, rateAuthorization(20));
    if (delayed) f.platform.delayTaskBid();
    else f.platform.interruptReceipt();
    const gate = f.platform.hold('写入');
    const beforeDecision = await answerAdjustment(f, desk);
    try {
      await waitForPlatform(desk, gate);
      const [, prepared] = desk.commands;
      const stored = f.center.db.prepare('SELECT state,step,sentAt FROM td_control_receipt WHERE requestId=?')
        .get(prepared.requestId);
      assert.deepEqual({...stored}, {state: 'pending', step: 1, sentAt: f.now()});
      assert.equal(f.platform.read(taskId).rate, 20);
      assert.equal(f.platform.read(taskId).bidFen, delayed ? 4750 : 4560);
      assert.equal(f.platform.read(smartId).bidFen, 3800);
      await denied(operation(f.urls[1], prepare(task)), 409);
      ticket(await success(f.control(0, commit(prepared.requestId))), target, 'pending', 25);
    } finally {
      gate.release();
    }
    const requestId = await verifyAdjustmentCommands(f, desk, lease, 'pending', beforeDecision);
    await denied(operation(desk.url, confirm(requestId)), 409);
    await denied(f.control(1, claim()), 409);
    await denied(f.control(0, managedPrepare(target, lease)), 409);
    const before = f.platform.events.length;
    ticket(await success(operation(desk.url, review(requestId))), target, 'pending', 25);
    assert.ok(f.platform.events.slice(before).includes(delayed ? '读取任务' : '读取任务失败'));
    if (delayed) {
      f.platform.setBid(smartId, 4000);
      f.platform.setBid(taskId, 4800);
      ticket(await success(operation(desk.url, review(requestId))), target, 'pending', 25);
    } else {
      f.platform.recover();
    }
    f.advance(121_000);
    await f.restart();
    const [url, peer] = f.urls;
    const {rows} = await success(operation(url, history));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].requestId, requestId);
    ticket(rows[0], target, 'pending', 25);
    await denied(operation(peer, prepare(unit)), 409);
    await denied(f.control(0, renew(lease)), 409);
    ticket(await success(f.control(0, commit(requestId))), target, 'pending', 25);
    assert.deepEqual(f.platform.writes, [adjusted(20)]);
    if (delayed) {
      f.platform.setBid(smartId, 3800);
      f.platform.publishTaskBid();
    }
    const start = f.platform.events.length;
    const verified = ticket(await success(operation(url, review(requestId))), target, 'verified', 25);
    assert.equal(verified.requestId, requestId);
    assert.deepEqual(f.platform.events.slice(start).sort(), ['读取任务', '读取项目']);
    assert.deepEqual(f.platform.writes, [adjusted(20)]);
    await restoreRate(f, original, 20, 4560);
  });
}

async function browserPage(t, fixture, managedWrites) {
  const browser = await playwright.chromium.launch({channel: 'chrome', args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  fixture.trackBrowser(browser);
  const context = await browser.newContext({serviceWorkers: 'block', locale: 'zh-CN'});
  const errors = [], posts = [], forbidden = [], workspaceReads = [], modeReads = [];
  const demo = fixture.urls[3];
  const assets = new Map([['/app.js', 'text/javascript'], ['/style.css', 'text/css'],
    ['/archive.js', 'text/javascript'], ['/archive.css', 'text/css'],
    ['/strategy.js', 'text/javascript'], ['/strategy.css', 'text/css'],
    ['/desk.js', 'text/javascript'], ['/desk.css', 'text/css'],
    ['/insights.js', 'text/javascript'], ['/insights.css', 'text/css']]);
  const loaded = new Map();
  await context.route('**/*', route => {
    const req = route.request();
    const {origin, pathname} = new URL(req.url());
    const headers = req.headers();
    if (!fixture.urls.includes(origin) || headers.authorization ||
        !(req.method() === 'GET' || req.method() === 'POST' && headers.origin === origin)) {
      forbidden.push(pathname);
      return route.abort();
    }
    if (pathname === '/api/workspace' || pathname === '/api/modes' || pathname === '/api/personal') {
      try {
        assert.notEqual(origin, demo);
        assert.equal(req.url(), origin + pathname);
        assert.equal(req.method(), 'POST');
        assert.equal(headers.authorization, undefined);
        assert.equal(headers['x-orgbravo'], '2.0');
        assert.equal(headers['content-type'], 'application/json');
        const input = parseServerJson(req.postDataBuffer());
        if (pathname === '/api/personal') {
          assert.deepEqual(input, {action: 'get', roomId});
        } else if (pathname === '/api/modes' && input.action === 'stop') {
          assert.match(input.runId, /^[1-9]\d{0,31}$/u);
          assert.deepEqual(input, {action: 'stop', roomId, runId: input.runId});
          posts.push({path: pathname, input});
        } else if (pathname === '/api/modes') {
          if (Object.hasOwn(input, 'includeSessions')) {
            assert.ok(modeReads.some(row => row.origin === origin), '首次读取不应捎带会话');
            assert.deepEqual(input, {action: 'list', includeSessions: true});
          } else assert.deepEqual(input, {action: 'list'});
          modeReads.push({origin, input});
        } else {
          checkDefaultRead(input, false);
          workspaceReads.push({origin, input});
        }
      } catch (error) {
        errors.push(error.message);
        return route.abort();
      }
    } else if (req.method() === 'POST') posts.push({path: pathname, input: req.postDataJSON()});
    return route.continue();
  });
  const page = await context.newPage();
  await page.clock.setSystemTime(fixture.now());
  page.setDefaultTimeout(8_000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', reply => {
    const {pathname} = new URL(reply.url());
    if (assets.has(pathname)) loaded.set(pathname, [reply.status(), reply.headers()['content-type']?.split(';')[0]]);
  });
  t.after(() => {
    assert.deepEqual(errors, []);
    assert.deepEqual(forbidden, []);
    fixture.checkPrivate(JSON.stringify(posts));
    fixture.checkPrivate(JSON.stringify(workspaceReads));
    fixture.checkPrivate(JSON.stringify(modeReads));
    if (fixture.modelDesk) {
      const forwarded = workspaceReads.filter(row => row.origin === fixture.modelDesk.url)
        .map(({input}) => ({action: 'workspace', ...input}));
      const byDomain = (a, b) => a.domain.localeCompare(b.domain);
      assert.deepEqual(fixture.modelDesk.workspaceReads.toSorted(byDomain), forwarded.sort(byDomain));
    }
    for (const {path, input} of posts) {
      if (path === '/api/control') assert.equal(input.action, 'preview');
      else if (path === '/api/managed' || path === '/api/modes') {
        if (input.action === 'status') assert.deepEqual(input, {action: 'status'});
        else assert.deepEqual(input, managedWrites.shift());
      } else {
        assert.equal(path, '/api/operation');
        assert.ok(['prepare', 'cancel', 'confirm', 'review', 'history'].includes(input.action));
      }
    }
    assert.deepEqual(managedWrites, []);
  });
  async function open(origin) {
    loaded.clear();
    const before = workspaceReads.length;
    const modesBefore = modeReads.length;
    await page.goto(origin);
    for (const [path, type] of assets) assert.deepEqual(loaded.get(path), [200, type], path);
    assert.deepEqual(errors, []);
    await page.locator('#room-grid').getByRole('button', {name: /演示主播·春禾/u}).click();
    assert.equal(await page.locator('#desk-switch').inputValue(), roomId);
    assert.equal(await page.locator('#desk-room .room-item').getAttribute('data-room-id'), roomId);
    await page.locator('#room-insights').getByRole('heading', {name: '本场趋势', exact: true}).waitFor();
    const expected = origin === demo ? [] : [...defaultReads.keys()].sort();
    await eventually(() => workspaceReads.length >= before + expected.length, '工作台默认读取未完成');
    if (origin !== demo) await eventually(() => modeReads.length > modesBefore, '场次模式读取未完成');
    const current = workspaceReads.slice(before);
    assert.ok(current.every(row => row.origin === origin));
    assert.deepEqual(current.map(row => row.input.domain).sort(), expected);
    assert.deepEqual(modeReads.slice(modesBefore), origin === demo ? [] : [{origin, input: {action: 'list'}}]);
    fixture.checkPrivate(await page.content());
  }
  async function select(tab, id) {
    await page.getByRole('tab', {name: tab, exact: true}).click();
    const row = page.locator('#detail-data').getByRole('row').filter({hasText: id});
    await row.getByText(id, {exact: true}).waitFor();
    return row;
  }
  async function click(button, path, input) {
    const [reply] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === path &&
        response.request().postDataJSON().action === input.action),
      button.click(),
    ]);
    assert.equal(reply.status(), 200, reply.ok() ? undefined : (await reply.json()).error);
    const req = reply.request();
    assert.equal(req.headers().origin, new URL(reply.url()).origin);
    assert.equal(req.headers()['x-orgbravo'], '2.0');
    assert.deepEqual(req.postDataJSON(), input);
    const data = await reply.json();
    fixture.checkPrivate(JSON.stringify(data));
    assert.equal(data.ok, true);
    return data;
  }

  const dialog = page.locator('#operation-dialog');
  const execute = dialog.getByRole('button', {name: '确认执行'});
  const consent = dialog.locator('#confirm-impact');
  async function apply(row, target, previous, parentRequired) {
    const rate = Object.hasOwn(target, 'rate');
    const count = fixture.platform.writes.length;
    const field = ['budgetFen', 'bidFen'].find(key => Object.hasOwn(target, key));
    const label = field === 'budgetFen' ? '预算' : '出价';
    const name = field ? '修改' + label : rate ? '修改比例' : '正式启停';
    await row.getByRole('button', {name}).click();
    const check = dialog.getByRole('button', {name: '核对调控'});
    assert.ok(await check.isDisabled());
    const context = await dialog.locator('#operation-context').innerText();
    for (const id of [roomId, accountId, target.id]) assert.ok(context.includes(id));
    if (field) {
      const input = dialog.getByLabel('目标' + label + '（元）');
      for (const value of [yuan(previous), '39.105', '-1', '0']) {
        await input.fill(value);
        assert.ok(await check.isDisabled());
      }
      await input.fill(yuan(target[field]));
    } else if (rate) {
      const input = dialog.getByLabel('目标溢价比例（%）');
      for (const value of [String(previous), '25.5', '-5']) {
        await input.fill(value);
        assert.ok(await check.isDisabled());
      }
      await input.fill(String(target.rate));
    } else {
      const direction = dialog.getByRole('radio', {name: target.enabled ? '开启' : '暂停'});
      assert.equal(await direction.isChecked(), false);
      await direction.check();
    }
    const receipt = ticket(await click(check, '/api/operation', prepare(target)), target, 'prepared', previous);
    assert.equal(receipt.parentRequired, parentRequired);
    await dialog.getByText(receipt.requestId, {exact: true}).waitFor();
    await dialog.getByText('待确认', {exact: true}).waitFor();
    assert.equal(await consent.isChecked(), false);
    assert.ok(await execute.isDisabled());
    assert.equal(await dialog.locator('#confirm-parent').isVisible(), parentRequired);
    assert.equal(fixture.platform.writes.length, count);
    return receipt;
  }
  return {page, open, select, click, apply, dialog, consent, execute, posts};
}

const uiOptions = {skip: !playwright && '需设置 PLAYWRIGHT_PATH 运行浏览器验收', timeout: 75_000};

const roomGrant = {action: 'start', roomId, accountIds: [accountId, second.accountId], model,
  targetCostFen: 10_000, targetOrders: 100};
const stopRoom = runId => ({action: 'stop', roomId, runId});

async function roomWithoutPeerDetail(t) {
  const f = await setupRoom(t, [roomReports[0], {accountId: second.accountId, fen: 0, dailyFen: 0}], 150_000);
  f.allowRoom(0);
  const original = await f.refresh();
  f.center.db.prepare("UPDATE td_center_account SET data=json_set(data,'$.detail',json('{}')) WHERE accountId=?")
    .run(second.accountId);
  const row = (await state(f.urls[0])).accounts.find(item => item.accountId === second.accountId);
  assert.deepEqual([row.costFen, row.costAt, row.detailAt, row.stale], [0, f.now(), null, true]);
  return {f, original};
}

test('整场托管协投户本场和新鲜日报均为零且无明细时，无放量授权的主投户仅可降价并独立回读', {timeout: 30_000}, async t => {
  const {f, original} = await roomWithoutPeerDetail(t);
  f.runClock();
  const desk = await f.connectModel();
  const {sessions: [{runId}]} = await success(managed(desk.url, roomGrant));
  const {input} = await modelRequest(f, desk, roomGrant);
  assert.equal(input.允许放量, false);
  assert.equal(input.广告户[1].明细缺失, true);
  assert.deepEqual(input.广告户[1].当日广告, []);
  const ad = input.广告户[0].当日广告.find(item => item.类型 === '标准版单元');
  assert.ok(ad.允许操作.includes('bid'));
  assert.ok(ad.可调出价分.every(([, upper]) => upper < 3800));
  assert.ok(ad.可调出价分.some(([lower, upper]) => lower <= 3700 && upper >= 3700));
  desk.answer({action: 'bid', index: ad.序号, bidFen: 3700});
  await eventually(async () => {
    const {sessions: [room]} = await success(managed(desk.url, {action: 'status'}));
    assert.equal(room.state, 'running', room.message);
    return room.actions === 1 && desk.commands.at(-1)?.action === 'releaseManaged';
  }, '本场降价尚未核实或未释放单次授权');
  assert.deepEqual(f.platform.writes, [{id: unitId, bidFen: 3700}]);
  const [receipt] = (await success(f.control(0, history))).rows;
  ticket(receipt, amountTarget(unit, 'bidFen', 3700), 'verified', 3800);
  await success(local(desk.url, '/api/modes', stopRoom(runId), {}));
  await f.refresh();
  await submit(f, amountTarget(unit, 'bidFen', 3800), 3700);
  assert.deepEqual(await f.refresh(), original);
  f.platform.verifyOriginal();
});

test('中心拒绝无明细户作为提价对象，协投户日报有消耗、过期或回退也拒绝主投户提价', async t => {
  const {f} = await roomWithoutPeerDetail(t);
  const {accountIds, targetCostFen, targetOrders} = roomGrant;
  const roomLeaseId = requestKey();
  const safety = request => f.control(0, {action: 'workspace', domain: 'safety', request});
  const scope = {roomId, accountIds, leaseId: roomLeaseId};
  await success(safety({action: 'startRoom', ...scope, targetCostFen, targetOrders}));
  const adjustBid = (accountId, id, to) => ({action: 'claimManaged', roomId, accountId, roomLeaseId, leaseId: requestKey(),
    maxActions: 1, durationMinutes: 2, targets: [{edition: 'marketing', id, bidLimit: {from: 3800, to}}]});
  await denied(f.control(0, adjustBid(second.accountId, '999107000000000002', 3900)), 409);
  const initial = await state(f.urls[0]);
  const identity = roomIdentity(initial.rooms.find(row => row.roomId === roomId));
  const {baseline, canIncrease} = inspectManaged(initial, {...roomGrant, accountId, targets: []}, f.now());
  assert.equal(canIncrease, true);
  const plan = roomPlan(initial, roomGrant, f.now(), []);
  assertRoomCurrent(initial, roomGrant, identity, f.now(), plan.baseline);
  assert.equal(baseline.dailyReports.get(second.accountId).costFen, 0);
  const daily = f.center.db.prepare("UPDATE td_center_account SET data=json_set(data,'$.cost.value',?,'$.cost.at',?) WHERE accountId=?");
  for (const [fen, at] of [[1, f.now()], [0, f.now() - 120_000]]) {
    daily.run(fen, at, second.accountId);
    await denied(f.control(0, adjustBid(accountId, unitId, 3900)), 409);
    const invalid = await state(f.urls[0]);
    assert.throws(() => assertRoomCurrent(invalid, roomGrant, identity, f.now(), plan.baseline), {status: 409});
  }
  daily.run(0, f.now(), second.accountId);
  const up = adjustBid(accountId, unitId, 3900);
  await denied(f.control(0, up), 409);
  assertRoomCurrent(await state(f.urls[0]), roomGrant, identity, f.now(), plan.baseline);
  const ad = JSON.parse(plan.input).广告户[0].当日广告.find(item => item.类型 === '标准版单元');
  const decide = bidFen => plan.decide({text: JSON.stringify({action: 'bid', index: ad.序号, bidFen})});
  assert.throws(() => decide(3900), {status: 409, message: /出价超出本场可执行范围/u});
  assert.deepEqual(decide(3700).target, amountTarget(unit, 'bidFen', 3700));
  const lease = adjustBid(accountId, unitId, 3700);
  await leaseReceipt(f, 0, lease, f.now() + 120_000);
  daily.run(0, f.now() - 1, second.accountId);
  const regressed = await state(f.urls[0]);
  assert.throws(() => assertRoomCurrent(regressed, roomGrant, identity, f.now(), plan.baseline),
    {status: 409, message: /读数回退/u});
  await denied(f.control(0, renew(up)), 409);
  await denied(f.control(0, managedPrepare(amountTarget(unit, 'bidFen', 3900), lease)), 409);
  await leaseReceipt(f, 0, release(lease), null);
  await success(safety({action: 'stopRoom', ...scope}));
  assert.deepEqual(f.platform.writes, []);
});

async function roomGoals(page) {
  await page.locator('#desk-room [data-room-mode="managed"]:enabled').click();
  const panel = page.getByRole('dialog', {name: '整场托管'});
  await panel.waitFor();
  const scope = await panel.locator('#room-goal-context').innerText();
  assert.ok(scope.includes(roomId) && scope.includes('全部 2 个关联户'), scope);
  assert.deepEqual(await panel.locator('input, select, textarea').evaluateAll(nodes => nodes.map(node => node.id)),
    ['room-goal-cost', 'room-goal-orders']);
  const start = panel.getByRole('button', {name: '确定', exact: true});
  await panel.getByLabel(/目标实单成本/u).fill('100.00');
  assert.ok(await start.isDisabled());
  await panel.getByLabel(/目标出单量/u).fill('100');
  await panel.locator('#room-goal-start:enabled').waitFor();
  return start;
}

test('Chromium 协投户仅有查看权限时禁用整场托管，不能选择单户绕过限制', uiOptions, async t => {
  const f = await setupRoom(t, roomReports, 45_000);
  await pairedRoom(f, 1);
  f.runClock();
  const desk = await f.connectModel();
  const {page, open, select, posts} = await browserPage(t, f, []);
  await open(desk.url);
  await select('智擎项目', taskId);
  const button = page.locator('#desk-room [data-room-mode="managed"]');
  assert.ok(await button.isDisabled());
  assert.match(await button.getAttribute('title'), /部分关联户缺少托管权限/u);
  assert.ok(await page.locator('#desk-room [data-room-mode="analysis"]').isEnabled());
  assert.equal(await page.locator('#managed-account, #managed-start, #managed-rate-consent').count(), 0);
  await denied(managed(desk.url, roomGrant), 403);
  assert.deepEqual(posts.filter(row => row.input.action === 'start'), []);
  assert.deepEqual(desk.commands, []);
  assert.deepEqual(desk.queries, []);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('Chromium 旧快照缺少核算字段时整场托管停止，记录可查且未发送模型请求', uiOptions, async t => {
  const f = await setupRoom(t, roomReports, 45_000);
  f.allowRoom(0);
  const original = await f.refresh();
  f.platform.setSwitch(unitId, false);
  await f.refresh();
  await pairedRoom(f, 1);
  f.runClock();
  const desk = await f.connectModel();
  desk.useLegacySnapshot();
  const {page, open, click} = await browserPage(t, f, [roomGrant]);
  await open(desk.url);
  await click(await roomGoals(page), '/api/managed', roomGrant);
  await eventually(() => desk.commands.some(row => row.action === 'stopRoom'), '缺少核算数据时未释放整场托管');
  const {sessions} = await click(page.locator('#open-managed'), '/api/managed', {action: 'status'});
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].state, 'error');
  assert.deepEqual(sessions[0].accountIds, roomGrant.accountIds);
  assert.equal(sessions[0].message, '本场实单或同期消耗核算缺失、已过期或不一致，已停止托管。');
  const record = page.locator('#managed-sessions article');
  await record.getByText('托管异常', {exact: true}).waitFor();
  assert.ok((await record.innerText()).includes(sessions[0].message));
  assert.deepEqual(desk.commands.map(row => row.action), ['startRoom', 'stopRoom']);
  assert.deepEqual(desk.queries, []);
  assert.deepEqual(f.platform.writes, []);
  f.platform.setSwitch(unitId, true);
  assert.deepEqual(await f.refresh(), original);
  f.platform.verifyOriginal();
});

test('旧接口独立授权单次调幅，Chromium 核对托管记录和历史，恢复原值须重新人工确认', uiOptions, async t => {
  const f = await setupRoom(t, roomReports, 20_000);
  f.allowRoom(0);
  const original = await f.refresh();
  await pairedRoom(f, 0);
  const desk = await f.connectModel();
  const grant = rateAuthorization(20);
  const {page, open, select, click, apply, dialog, consent, execute, posts} = await browserPage(t, f, []);
  await open(desk.url);
  await select('智擎项目', taskId);
  const panel = page.locator('#managed-dialog[open]');
  await click(page.locator('#open-managed'), '/api/managed', {action: 'status'});
  assert.equal(await panel.locator('input, select, textarea').count(), 0);
  for (const rate of [25, 19, 31, 20.5, 30]) {
    await denied(managed(desk.url, rateAuthorization(rate)), rate === 30 ? 409 : 400);
  }
  assert.deepEqual(posts.filter(row => row.input.action === 'start'), []);
  assert.deepEqual(desk.commands, []);
  assert.deepEqual(f.platform.writes, []);
  const started = await success(managed(desk.url, grant));
  const lease = await inspectModel(f, desk, grant);
  checkSession(f, started, 'running', 0);
  await denied(operation(f.urls[1], prepare(task)), 409);
  const beforeDecision = await answerAdjustment(f, desk);
  const requestId = await verifyAdjustmentCommands(f, desk, lease, 'verified', beforeDecision);
  const stopped = await click(panel.locator('#managed-status'), '/api/managed', {action: 'status'});
  checkSession(f, stopped, 'stopped', 1);
  const sessions = panel.locator('#managed-sessions');
  await sessions.getByText(/已核实.*计算出价/u).waitFor();
  const response = await click(sessions.getByRole('button', {name: '调控历史'}), '/api/operation', history);
  ticket(response.rows[0], rateTarget(20), 'verified', 25);
  const logged = page.getByRole('dialog', {name: '调控历史'}).getByRole('article').filter({hasText: requestId});
  await logged.getByText('已核实', {exact: true}).waitFor();
  assert.match(await logged.innerText(), /25% → 20%/u);
  assert.equal(await logged.getByRole('button').count(), 0);
  assert.equal((await f.refresh()).tasks[0].bidFen, 4560);
  await open(desk.url);
  const restore = rateTarget(25);
  const next = await apply(await select('智擎项目', taskId), restore, 20, false);
  assert.notEqual(next.requestId, requestId);
  assert.match(await dialog.locator('#operation-context').innerText(), /45\.60/u);
  assert.match(await dialog.locator('#operation-receipt').innerText(), /20% → 25%/u);
  assert.deepEqual(f.platform.writes, [adjusted(20)]);
  await consent.check();
  ticket(await click(execute, '/api/operation', confirm(next.requestId)), restore, 'verified', 20);
  await dialog.getByText('已核实', {exact: true}).waitFor();
  assert.deepEqual(posts.filter(row => row.path === '/api/operation').map(row => row.input),
    [history, prepare(restore), confirm(next.requestId)]);
  assert.deepEqual(f.platform.writes, [adjusted(20), adjusted(25)]);
  assert.deepEqual(await f.refresh(), original);
  f.platform.verifyOriginal();
});

test('Chromium 两项目标启动整场托管，按场续期，分析期间停止后其他设备恢复手动调控', uiOptions, async t => {
  const f = await setupRoom(t, roomReports, 45_000);
  f.allowRoom(0);
  f.runClock();
  const desk = await f.connectModel();
  const peer = f.urls[1];
  const writes = [roomGrant];
  const {page, open, select, click, posts} = await browserPage(t, f, writes);
  await open(desk.url);
  await select('标准版单元', unitId);
  const start = await roomGoals(page);
  await start.dispatchEvent('click');
  assert.deepEqual(posts.filter(row => row.input.action === 'start'), []);
  assert.deepEqual(desk.queries, []);
  assert.deepEqual(desk.commands, []);
  const result = await click(start, '/api/managed', roomGrant);
  const {lease, input} = await modelRequest(f, desk, roomGrant);
  assert.equal(result.sessions.length, 1);
  const [session] = result.sessions;
  assert.equal(session.state, 'running', session.message);
  assert.equal(session.roomId, roomId);
  assert.deepEqual(session.accountIds, roomGrant.accountIds);
  assert.match(session.runId, /^[1-9]\d{0,31}$/u);
  assert.notEqual(session.runId, lease.leaseId);
  const stop = stopRoom(session.runId);
  writes.push(stop);
  assert.equal(session.expiresAt, null);
  assert.equal(session.actions, 0);
  assert.equal(Object.hasOwn(session, 'maxActions'), false);
  assert.deepEqual(input.广告户.map(row => row.本场消耗分), roomReports.map(row => row.fen));
  for (const {当日广告: ads} of input.广告户) {
    assert.deepEqual(ads.map(row => row.类型), ['智擎项目', '标准版单元', '定向溢价任务']);
    assert.equal(ads[2].父项目序号, ads[0].序号);
  }
  assert.deepEqual(input.广告户.flatMap(row => row.当日广告.map(ad => ad.序号)), [1, 2, 3, 4, 5, 6]);
  await denied(operation(peer, prepare(task)), 409);
  const mandate = f.center.db.prepare('SELECT createdAt, renewedAt FROM td_safety_room_lease WHERE leaseId=?');
  const initial = mandate.get(lease.leaseId);
  assert.equal(initial.renewedAt, initial.createdAt);
  f.advance(30_000);
  await page.clock.setSystemTime(f.now());
  await f.center.center.tick();
  await eventually(() => mandate.get(lease.leaseId)?.renewedAt >= initial.createdAt + 30_000, '工作台未在托管满 30 秒后续期');
  const scope = {roomId, accountIds: roomGrant.accountIds, leaseId: lease.leaseId};
  assert.deepEqual(desk.commands, [lease, {action: 'renewRoom', ...scope}]);
  await denied(f.control(1, claim()), 409);
  f.checkPrivate(await page.content());
  await click(page.locator('#open-managed'), '/api/managed', {action: 'status'});
  const record = page.locator('#managed-sessions article');
  await record.getByText('托管中', {exact: true}).waitFor();
  assert.ok((await record.innerText()).includes(roomGrant.accountIds.join('、')));
  const resultStop = await click(record.getByRole('button', {name: '停止托管'}), '/api/modes', stop);
  assert.deepEqual(resultStop.rooms, []);
  await record.getByText('已停止', {exact: true}).waitFor();
  assert.equal(mandate.get(lease.leaseId), undefined);
  assert.equal(desk.queries.length, 1);
  const manualRow = ticket(await success(operation(peer, prepare(unit))), unit, 'prepared', true);
  ticket(await success(operation(peer, cancel(manualRow.requestId))), unit, 'cancelled', true);
  assert.deepEqual(desk.commands, [lease, {action: 'renewRoom', ...scope}, {action: 'stopRoom', ...scope}]);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('Chromium 按设备和广告户区分预演与正式调控，核对项目和溢价后取消，托管默认关闭', uiOptions, async t => {
  const f = await setup(t);
  const [url, , observer, demo] = f.urls;
  const {page, open, select, click, apply, dialog, posts} = await browserPage(t, f, []);
  for (const origin of [demo, observer]) {
    await open(origin);
    const personal = page.locator('#room-insights [aria-controls="insight-personal"]');
    if (origin === demo) assert.equal(await personal.count(), 0);
    else assert.equal(await personal.getAttribute('aria-expanded'), 'false');
    const row = await select('标准版单元', unitId);
    assert.deepEqual(await row.getByRole('button').allTextContents(), ['预演启停']);
    assert.ok(await page.locator('#control-tools').isHidden());
    await row.getByRole('button', {name: /预演启停/u}).click();
    const preview = page.getByRole('dialog', {name: '预演启停'});
    await preview.getByRole('radio', {name: '关闭'}).check();
    const result = await click(preview.getByRole('button', {name: '查看预演'}), '/api/control', {action: 'preview', ...unit});
    assert.equal(result.executable, false);
    await preview.getByText(/未执行|仅供预演|未开放/u).first().waitFor();
    await preview.getByRole('button', {name: '关闭', exact: true}).click();
  }
  await open(url);
  await select('标准版单元', unitId);
  await page.getByLabel('当前广告户').selectOption(second.accountId);
  const other = await select('标准版单元', '999107000000000002');
  assert.deepEqual(await other.getByRole('button').allTextContents(), ['预演启停']);
  assert.equal(await page.locator('#control-access').innerText(), '只读');
  await page.getByLabel('当前广告户').selectOption(accountId);
  await select('标准版单元', unitId);
  const live = (await state(url)).rooms.find(room => room.roomId === roomId);
  assert.equal(live.anchorName, first.host.name);
  assert.equal(live.orderCount, 0);
  assert.equal(live.partial, false);
  const managed = page.locator('#managed-dialog[open]');
  const sessions = await click(page.locator('#open-managed'), '/api/managed', {action: 'status'});
  assert.deepEqual(sessions.sessions, []);
  await managed.getByText('本机暂无托管记录。', {exact: true}).waitFor();
  assert.equal(await managed.locator('input, select, textarea').count(), 0);
  assert.deepEqual(await managed.getByRole('button').allTextContents(), ['关闭', '刷新状态']);
  await managed.getByRole('button', {name: '关闭', exact: true}).click();

  const rate = {accountId, roomId, edition: 'task', id: taskId, rate: 30};
  for (const [target, previous] of [[project, true], [rate, 25]]) {
    const row = await select('智擎项目', target.id);
    const {requestId} = await apply(row, target, previous, false);
    const reply = await click(dialog.getByRole('button', {name: '取消授权'}), '/api/operation', cancel(requestId));
    ticket(reply, target, 'cancelled', previous);
    await dialog.getByText('已取消', {exact: true}).waitFor();
    await dialog.getByRole('button', {name: '关闭', exact: true}).click();
  }
  assert.deepEqual(posts.filter(row => row.path === '/api/operation').map(row => row.input.action),
    ['prepare', 'cancel', 'prepare', 'cancel']);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('Chromium 人工调整智擎预算和标准版出价，元转分后核对原值与目标，确认一次并恢复', uiOptions, async t => {
  const f = await setup(t);
  const [url] = f.urls;
  const initial = await f.refresh();
  const {open, select, apply, consent, execute, click, dialog, posts} = await browserPage(t, f, []);
  const writes = [];
  for (const [tab, object, field, from, to] of [['智擎项目', project, 'budgetFen', 150_000, 130_017],
    ['标准版单元', unit, 'bidFen', 3800, 3917]]) {
    for (const [previous, next] of [[from, to], [to, from]]) {
      await open(url);
      const target = amountTarget(object, field, next);
      const row = await select(tab, object.id);
      const {requestId} = await apply(row, target, previous, false);
      const summary = (await dialog.locator('#operation-receipt').innerText()).replaceAll(',', '');
      for (const text of [yuan(previous), '→', yuan(next), '中心 API']) assert.ok(summary.includes(text), summary);
      await consent.check();
      ticket(await click(execute, '/api/operation', confirm(requestId)), target, 'verified', previous);
      await dialog.getByText('已核实', {exact: true}).waitFor();
      writes.push({id: object.id, [field]: next});
      assert.deepEqual(f.platform.writes, writes);
      await f.refresh();
    }
  }
  assert.deepEqual(posts.filter(row => row.path === '/api/operation').map(row => row.input.action),
    writes.flatMap(() => ['prepare', 'confirm']));
  assert.deepEqual(await f.refresh(), initial);
  f.platform.verifyOriginal();
});

test('Chromium 明确确认后单次提交，丢失回执时从历史只读复核，再重新授权恢复同一单元', uiOptions, async t => {
  const f = await setup(t);
  const [url] = f.urls;
  const original = await f.refresh();
  const {page, open, select, click, apply, consent, execute, dialog, posts} = await browserPage(t, f, []);
  await open(url);
  const row = await select('标准版单元', unitId);
  const {requestId} = await apply(row, unit, true, false);
  await dialog.getByText('开启 → 关闭', {exact: true}).waitFor();
  await consent.check();
  assert.ok(await execute.isEnabled());
  assert.deepEqual(f.platform.writes, []);
  f.platform.interruptReceipt();
  ticket(await click(execute, '/api/operation', confirm(requestId)), unit, 'pending', true);
  await dialog.getByText('未决', {exact: true}).waitFor();
  assert.ok(await execute.isHidden());
  assert.deepEqual(f.platform.writes, [promotion(false)]);
  const record = await click(dialog.getByRole('button', {name: '查看调控历史'}), '/api/operation', history);
  assert.deepEqual(record.rows.map(row => [row.requestId, row.state]), [[requestId, 'pending']]);
  const panel = page.getByRole('dialog', {name: '调控历史'});
  const receipt = panel.getByRole('article').filter({hasText: requestId});
  await receipt.getByText('未决', {exact: true}).waitFor();
  const report = await receipt.innerText();
  for (const id of [roomId, projectId, unitId, requestId]) assert.ok(report.includes(id));
  assert.deepEqual(await receipt.getByRole('button').allTextContents(), ['只读复核']);
  f.platform.recover();
  const checked = await click(receipt.getByRole('button', {name: '只读复核'}), '/api/operation', review(requestId));
  ticket(checked, unit, 'verified', true);
  await receipt.getByText('已核实', {exact: true}).waitFor();
  assert.equal(await receipt.getByRole('button').count(), 0);
  assert.deepEqual(f.platform.writes, [promotion(false)]);
  await panel.getByRole('button', {name: '关闭', exact: true}).click();

  assert.equal((await f.refresh()).marketing[0].enabled, false);
  await open(url);
  const restore = {...unit, enabled: true};
  const next = await apply(await select('标准版单元', unitId), restore, false, false);
  assert.notEqual(next.requestId, requestId);
  await consent.check();
  ticket(await click(execute, '/api/operation', confirm(next.requestId)), restore, 'verified', false);
  await dialog.getByText('已核实', {exact: true}).waitFor();
  assert.deepEqual(posts.filter(row => row.input.action === 'confirm').map(row => row.input),
    [confirm(requestId), confirm(next.requestId)]);
  assert.deepEqual(f.platform.writes, [promotion(false), promotion(true)]);
  assert.deepEqual(await f.refresh(), original);
  f.platform.verifyOriginal();
});

test('Chromium 拦截非用户点击，确认期间撤权后关闭调控窗口并恢复只读', uiOptions, async t => {
  const f = await setup(t);
  const {page, open, select, apply, consent, execute, dialog, posts} = await browserPage(t, f, []);
  await open(f.urls[0]);
  const row = await select('标准版单元', unitId);
  const {requestId} = await apply(row, unit, true, false);
  await consent.check();
  await execute.dispatchEvent('click');
  assert.ok(await execute.isEnabled());
  assert.deepEqual(posts.map(row => row.input), [prepare(unit)]);

  const gate = f.platform.hold('读取单元');
  const response = page.waitForResponse(reply => new URL(reply.url()).pathname === '/api/operation' &&
    reply.request().postDataJSON().action === 'confirm');
  try {
    await execute.click();
    assert.equal(await Promise.race([gate.ready, response]), undefined);
    f.revoke();
  } finally {
    gate.release();
  }
  const denied = await response;
  assert.equal(denied.status(), 401);
  assert.deepEqual(denied.request().postDataJSON(), confirm(requestId));
  await dialog.waitFor({state: 'hidden'});
  await page.locator('#control-tools').waitFor({state: 'hidden'});
  await row.getByRole('button', {name: /预演启停/u}).waitFor();
  assert.deepEqual(await row.getByRole('button').allTextContents(), ['预演启停']);
  assert.deepEqual(posts.map(row => row.input), [prepare(unit), confirm(requestId)]);
  assert.deepEqual(f.platform.writes, []);
  f.platform.verifyOriginal();
});

test('Chromium 需单独确认标准版父项目完整 ID，依次开启单元和父项目并分别回读', uiOptions, async t => {
  const f = await setup(t);
  const [url] = f.urls;
  const original = await f.refresh();
  const target = {...unit, enabled: true};
  f.platform.setSwitch(unitId, false);
  f.platform.setSwitch(projectId, false);
  const {marketing: [stopped]} = await f.refresh();
  assert.deepEqual(stopped, {...original.marketing[0], enabled: false, parentEnabled: false});
  await denied(f.control(0, {...manual(target), source: 'managed'}), 400);
  const {open, select, apply, click, consent, execute, dialog} = await browserPage(t, f, []);
  await open(url);
  const {requestId} = await apply(await select('标准版单元', unitId), target, false, true);
  await consent.check();
  assert.ok(await execute.isDisabled());
  const parentConsent = dialog.getByRole('checkbox', {name: /另行授权开启父项目/u});
  assert.equal(await parentConsent.isChecked(), false);
  assert.ok((await dialog.locator('#parent-impact').innerText()).includes(projectId));
  for (const confirmParentId of [null, unitId]) {
    await denied(operation(url, {...confirm(requestId), confirmParentId}), 400);
    await denied(f.control(0, {action: 'commit', requestId, confirmParentId}), 400);
  }
  await parentConsent.check();
  assert.ok(await execute.isEnabled());
  assert.deepEqual(f.platform.writes, []);
  const before = f.platform.events.length;
  const result = await click(execute, '/api/operation', {...confirm(requestId), confirmParentId: projectId});
  ticket(result, target, 'verified', false);
  assert.equal(result.parentRequired, true);
  await dialog.getByText('已核实', {exact: true}).waitFor();
  assert.deepEqual(f.platform.writes, [promotion(true), {layer: 'project', id: projectId, enabled: true}]);
  assert.deepEqual(f.platform.events.slice(before),
    ['读取单元', '写入', '读取单元', '写入', '读取单元']);
  assert.deepEqual(await f.refresh(), original);
  f.platform.verifyOriginal();
});

test('整场判断选中一个广告，中心按该户执行一次并独立回读，其他关联户仍受同场间隔限制',
  {timeout: 30_000}, async t => {
    const f = await setupRoom(t, roomReports, 45_000);
    f.allowRoom(0);
    const original = await f.refresh();
    await pairedRoom(f, 1);
    f.runClock();
    const desk = await f.connectModel();
    const grant = {...roomGrant, targetCostFen: 3000, targetOrders: 1};
    const {sessions: [{runId}]} = await success(managed(desk.url, grant));
    const {input, lease} = await modelRequest(f, desk, grant);
    assert.equal(input.允许放量, false);
    const selected = input.广告户[0].当日广告.find(row => row.类型 === '标准版单元');
    assert.ok(selected.允许操作.includes('pause'));
    const before = f.platform.events.length;
    desk.answer({action: 'pause', index: selected.序号});
    await eventually(async () => {
      const {sessions: [room]} = await success(managed(desk.url, {action: 'status'}));
      assert.equal(room.state, 'running', room.message);
      return room.actions === 1 && desk.commands.at(-1)?.action === 'releaseManaged' &&
        !f.center.db.prepare('SELECT 1 FROM td_managed_lease WHERE leaseUntil IS NOT NULL').get();
    }, '本场选定的单次暂停未核实或未释放授权');
    const [, child, prepared] = desk.commands;
    const {leaseId} = child, {requestId} = prepared;
    assert.deepEqual(desk.commands, [lease,
      {action: 'claimManaged', roomId, accountId, roomLeaseId: lease.leaseId, leaseId,
        maxActions: 1, durationMinutes: 2, targets: [allowedUnit]},
      {action: 'prepare', requestId, source: 'managed', target: unit, leaseId}, commit(requestId), release(child)]);
    assert.deepEqual(f.platform.writes, [promotion(false)]);
    assert.deepEqual(f.platform.events.slice(before).filter(row => ['读取单元', '写入'].includes(row)),
      ['读取单元', '写入', '读取单元']);
    const [receipt] = (await success(f.control(0, history))).rows;
    ticket(receipt, unit, 'verified', true);
    assert.equal(receipt.requestId, requestId);
    const other = {...child, accountId: second.accountId, leaseId: requestKey(),
      targets: [{...allowedUnit, id: '999107000000000002'}]};
    await leaseReceipt(f, 0, other, f.now() + 120_000);
    await denied(f.control(0, managedPrepare({...unit, accountId: second.accountId, id: other.targets[0].id}, other)), 409);
    await leaseReceipt(f, 0, release(other), null);
    await success(local(desk.url, '/api/modes', stopRoom(runId), {}));
    assert.equal(desk.commands.at(-1).action, 'stopRoom');
    assert.equal(f.center.db.prepare('SELECT 1 FROM td_safety_room_lease').get(), undefined);
    assert.deepEqual(f.platform.writes, [promotion(false)]);
    await f.refresh();
    await submit(f, {...unit, enabled: true}, false);
    assert.deepEqual(await f.refresh(), original);
    f.platform.verifyOriginal();
  });
