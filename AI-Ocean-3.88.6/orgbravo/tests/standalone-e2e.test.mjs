import assert from 'node:assert/strict';
import {mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as pause} from 'node:timers/promises';
import {serveDataGateway} from '../src/distribution/gateway.mjs';
import {createOrderReads} from '../src/distribution/orders.mjs';
import {createDataReads} from '../src/distribution/reads.mjs';
import {createDataSources} from '../src/simple/data.mjs';
import {serveSimple} from '../src/simple/server.mjs';
import {openSharedAccess} from '../src/simple/shared-center-access.mjs';
import {loadSession} from '../src/personal/storage.mjs';
import {startClient} from '../src/standalone/client.mjs';
import {openDevice} from '../src/standalone/device.mjs';

const minute = 60_000;
const day = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});
const account = {company: 'orgbravo', accountId: '900000000000000001'};
const otherAccount = {company: 'orgalpha', accountId: '900000000000000002'};
const projectId = '900000000000000003';
const promotionId = '900000000000000004';
const newProjectId = '900000000000000005';
const host = 'center.example.invalid';
const deviceUrl = 'https://' + host + '/ai-ocean-data/device/';
const orderEndpoint = 'https://orders.example.invalid/api/example/orders/orgbravo-data/query';
const orderCredential = 'offline-order-credential-marker';
const templateId = 'offline-template-marker';
const model = 'offline-model-marker';
const primaryName = '离线完整主播甲';
const secondaryName = '离线完整主播乙';
const totals = (spendFen, conversions = 0) => ({spendFen, impressions: 100, clicks: 10, conversions});
const editionSpend = {standard: 1200, marketing: 2300};

function loopback(origin, path, {method = 'GET', headers = {}, body, signal} = {}) {
  const url = new URL(path, origin);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.protocol, 'http:');
  return new Promise((resolve, reject) => {
    const req = request(url, {method, headers, agent: false,
      signal: AbortSignal.any([AbortSignal.timeout(5000), signal].filter(Boolean))}, async incoming => {
      try {
        const buffers = [];
        for await (const chunk of incoming) buffers.push(chunk);
        const noBody = [204, 304].includes(incoming.statusCode);
        resolve(new Response(noBody ? null : Buffer.concat(buffers),
          {status: incoming.statusCode, headers: incoming.headers}));
      } catch (error) { reject(error); }
    });
    req.once('error', reject);
    req.end(body);
  });
}

async function json(response, expected = 200) {
  const body = await response.json();
  assert.equal(response.status, expected, JSON.stringify(body));
  return body;
}

async function poll(read, description) {
  const end = Date.now() + 5000;
  do {
    const value = await read();
    if (value) return value;
    await pause(10);
  } while (Date.now() < end);
  assert.fail(description);
}

function reportClient(scope, reportCalls) {
  return {
    async listReportAccounts() {
      return {advertisers: [{advertiserId: scope.accountId, name: '离线广告户 ' + scope.company}]};
    },
    async checkSharedAccounts(ids) { return ids.length === 1 && ids[0] === scope.accountId; },
    async readReportRange(accountId, date, _end, {edition}) {
      reportCalls.push({...scope, accountId, edition, date});
      return {days: [{date}], totals: totals(editionSpend[edition], 99)};
    },
    async readReportDetails({advertiserId, page, edition, level}) {
      assert.equal(advertiserId, scope.accountId);
      const standard = edition === 'standard', spend = editionSpend[edition];
      const rows = level === 'ad' ? [{id: standard ? projectId : promotionId, name: '离线报表明细',
        ...totals(spend, 99)}] : [];
      return {rows, page, pageSize: 100, total: rows.length, idField: standard ? 'cdp_project_id' : 'cdp_promotion_id',
        dataTopic: standard ? 'STD_BASIC_DATA' : 'BASIC_DATA'};
    },
  };
}

function orderEvent(id, name, businessAt) {
  return {id, source_system: 'orgbravo_crm', product_sn: 'SN00000001-001', business_status: 0,
    received_at: new Date(businessAt + 1000).toISOString(), order_time: new Date(businessAt).toISOString(),
    external_user_id: '123', order_no: 'offline-order-detail-' + id,
    order_detail: {operation: {anchorName: name}}, real_name: 'offline-customer-marker'};
}

function browserFrame(scope, now) {
  const statDate = day.format(now);
  const browserEditions = Object.fromEntries(Object.entries(editionSpend).map(([edition, spend]) => {
    const id = edition === 'standard' ? projectId : promotionId;
    return [edition, {status: 'ok', statDate, capturedAt: now, platformAt: now, platformTime: new Date(now).toISOString(),
      projectCount: 1, paid: 0, ...totals(spend), projects: [{id, name: '离线浏览器明细',
        ...totals(spend), paid: 0, enabled: true, materialCount: 0, materials: []}]}];
  }));
  return {source: 'oceanengine-browser', ...scope, statDate, sampledAt: now, completedAt: now, collectionStatus: 'ok',
    browserEditions, inventory: {complete: true, projectCount: 1, targetTaskCount: 0, projects: []}};
}

function fakePlatform(calls) {
  const capabilities = {available: true, canCreate: true, canRead: true, canDelete: true,
    canTest: true, layers: ['project']};
  const budgetMode = 'BUDGET_MODE_DAY', budgetFen = 30_000;
  let present = false;
  function target({company, accountId, edition, layer, parentId, id, requestKey}) {
    return {company, accountId, edition, layer, parentId, id, requestKey};
  }
  return {
    async capabilities() { return capabilities; },
    async listTemplates(scope) {
      calls.push({action: 'templates', scope});
      return {templates: [{id: templateId, name: '离线模板', ready: true, revision: 'v1'}], capabilities};
    },
    async prepare({company, accountId, edition, templateId, templateRevision}) {
      return {company, accountId, edition, templateId, templateRevision, status: 'ready', closedOnCreate: true,
        readById: true, deleteById: true, reconcileByKey: true, layers: ['project'],
        budgetFen, budgetMode, sourceIds: [projectId]};
    },
    async createLayer(input) {
      assert.equal(input.enabled, false);
      assert.equal(await input.checkAllowed(), true);
      assert.equal(present, false);
      present = true;
      calls.push({action: 'create', id: newProjectId, enabled: input.enabled});
      return {...target(input), id: newProjectId, status: 'created', source: 'create_response',
        platformRequestId: 'offline-platform-create'};
    },
    async reconcileCreate() { return null; },
    async readLayer(input) {
      assert.equal(input.id, newProjectId);
      const status = present ? 'present' : 'absent';
      calls.push({action: 'read', id: input.id, status});
      return {...target(input), source: 'readback', status, complete: true,
        observedAt: input.readStartedAt, budgetFen, budgetMode, ...(present ? {enabled: false} : {deleted: true})};
    },
    async deleteLayer(input) {
      assert.equal(await input.checkAllowed(), true);
      assert.equal(input.id, newProjectId);
      assert.equal(present, true);
      present = false;
      calls.push({action: 'delete', id: input.id});
      return {...target(input), source: 'delete_response', status: 'accepted', platformRequestId: 'offline-platform-delete'};
    },
  };
}

async function fixture(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'standalone-e2e-'));
  const accessDirectory = join(directory, 'data-access');
  const access = openSharedAccess(accessDirectory);
  const unexpectedFetches = [], invalidDeviceRequests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    unexpectedFetches.push(String(url));
    throw new Error('端到端测试只允许注入的本机网络');
  });
  let gateway, client;
  t.after(async () => {
    try { await client?.close(); }
    finally {
      await gateway?.close();
      access.close();
      await rm(directory, {recursive: true, force: true});
    }
    assert.deepEqual(unexpectedFetches, []);
    assert.deepEqual(invalidDeviceRequests, []);
  });

  const startAt = Date.parse(day.format(Date.now()) + 'T10:00:00+08:00');
  const finishAt = startAt + 2 * minute;
  let now = startAt - minute;
  const clock = () => now;
  const reportCalls = [], orderScans = [], wire = [];
  const sources = createDataSources({clock, liveSessionFile: '', clients: {
    orgbravo: reportClient(account, reportCalls), orgalpha: reportClient(otherAccount, reportCalls),
  }});
  const reads = createDataReads({sources, clock, readRooms: async scope => ({version: 1, company: scope.company,
    accountId: scope.accountId, observedAt: clock(), status: 'ok', identities: [], rooms: []}),
  readTodayRooms() { assert.fail('本测试不向官方直播上游取数'); },
  readDirectory() { assert.fail('本测试不向官方抖音目录上游取数'); }});
  const tokenFile = join(directory, 'offline-orders.token');
  await writeFile(tokenFile, orderCredential + '\n', {mode: 0o600});
  const events = [
    orderEvent('before', primaryName, startAt - 1),
    orderEvent('first', primaryName, startAt),
    orderEvent('inside', primaryName, startAt + minute),
    orderEvent('end', primaryName, finishAt),
    orderEvent('other', primaryName + '（同前缀）', startAt + minute),
  ];
  const orders = createOrderReads({clock, tokenFile, async fetchImpl(url, init) {
    assert.equal(url, orderEndpoint);
    assert.equal(init.headers.Authorization, 'Bearer ' + orderCredential);
    assert.equal(init.method, 'POST');
    const params = JSON.parse(init.body);
    orderScans.push(params);
    const items = events.filter(event => Date.parse(event.received_at) >= Date.parse(params.received_from) &&
      Date.parse(event.received_at) < Date.parse(params.received_to))
      .sort((a, b) => b.received_at.localeCompare(a.received_at) || b.id.localeCompare(a.id));
    return Response.json({success: true, data: {page: params.page, page_size: params.page_size,
      total: items.length, has_more: false, items}});
  }});
  gateway = await serveDataGateway({directory: accessDirectory, port: 0, reads, orders});

  function gatewayRequest(path, headers, body, signal) {
    return loopback(gateway.url, path, {method: 'POST', headers: {Host: host, ...headers}, body, signal});
  }

  async function launch(invite, operator) {
    assert.equal(client, undefined, '同一进程中的环境隔离需要顺序启动');
    const root = join(directory, operator);
    const browserCalls = [], gptCalls = [], platformCalls = [], warnings = [];
    let startedUrl, revoked = false, browserClosed = false, chatClosed = false;
    client = await startClient({invite, root, now: clock, onRevoked() { revoked = true; },
      warn(message) { warnings.push(message); },
      async send(url, init) {
        const route = url.slice(deviceUrl.length);
        try {
          assert.ok(url.startsWith(deviceUrl), '客户端只能向设备端点发送请求');
          assert.equal(init.method, 'POST');
          assert.equal(init.headers.Origin, 'null');
          assert.equal(init.headers['X-AI-Ocean-Client'], 'desktop-v1');
          assert.equal(init.credentials, 'omit');
          assert.match(route, /^(?:redeem|api\/(?:session|accounts|access|report|rooms|today|company-today|overview|directory|orders))$/u);
          if (route === 'redeem') assert.equal(init.headers.Authorization, undefined);
          else assert.match(init.headers.Authorization, /^Bearer [A-Za-z0-9_-]{43}$/u);
          wire.push({operator, route, body: JSON.parse(init.body)});
        } catch (error) {
          invalidDeviceRequests.push(error.message);
          throw error;
        }
        return gatewayRequest('/device/' + route, init.headers, init.body, init.signal);
      },
      async launch(url) { startedUrl = url; },
      async browserFactory(options) {
        assert.equal(options.directory, join(root, 'browser'));
        return {async close() { browserClosed = true; }};
      },
      chatFactory(options) {
        assert.equal(options.directory, join(root, 'connection'));
        let connected = false;
        return {
          async status() { return {connected, sharing: connected, pending: false}; },
          async begin() { connected = true; gptCalls.push({action: 'connect'}); return {pending: false}; },
          cachedModels() { return [model]; },
          async analyze(input) {
            gptCalls.push({action: 'analyze', model: input.model, input: JSON.parse(input.input)});
            return {summary: '离线模型响应', decisions: []};
          },
          close() { chatClosed = true; },
        };
      },
      boardFactory(options) {
        assert.equal(options.directory, join(root, 'workspace'));
        return serveSimple({...options, sources: {...options.sources,
          async captureBrowser({company, accountId, anchorId}) {
            browserCalls.push({company, accountId, anchorId});
            return browserFrame({company, accountId}, clock());
          },
          async releaseBrowser() {},
        }, closedAdPlatform: fakePlatform(platformCalls), controlFactory: () => ({close() {}, async release() {}})});
      },
    });

    assert.equal(client.url, startedUrl);
    const url = new URL(client.url);
    assert.equal(url.hostname, '127.0.0.1');
    assert.match(url.hash, /^#open=[A-Za-z0-9_-]{43}$/u);
    const api = (path, {input, headers} = {}) => loopback(url.origin, path, {
      method: input === undefined ? 'GET' : 'POST',
      headers: {...(input !== undefined && {Origin: url.origin, 'Content-Type': 'application/json'}), ...headers},
      body: input === undefined ? undefined : JSON.stringify(input),
    });
    assert.match(await (await api('/')).text(), /src="\/local\.js"/u);
    assert.equal((await api('/api/state?view=center')).status, 403);
    const opening = {input: {token: url.hash.slice('#open='.length)}};
    const {token} = await json(await api('/open', opening));
    assert.equal((await api('/open', opening)).status, 403);
    const authenticated = {'X-AI-Ocean-Local': token};
    const state = async () => json(await api('/api/state?view=center', {headers: authenticated}));
    const initial = await poll(async () => {
      const value = await state();
      return !value.directory.loading && value;
    }, '本机看板授权目录尚未就绪');
    const post = async (name, input) => json(await api('/api/' + name, {input,
      headers: {...authenticated, 'X-CSRF-Token': initial.csrf}}));
    const query = async path => json(await api(path, {headers: authenticated}));
    return {initial, post, query, state, api, token, root, browserCalls, gptCalls, platformCalls, warnings,
      isRevoked: () => revoked,
      async close() {
        await client.close();
        client = undefined;
        assert.equal(browserClosed, true);
        assert.equal(chatClosed, true);
      }};
  }

  return {access, clock, startAt, finishAt, launch, gatewayRequest, wire, reportCalls, orderScans,
    advance(to) { now = to; }};
}

test('独立看板读取绑定户两版报表、动态及封场实单，GPT 和平台请求留在本机', {timeout: 20_000}, async t => {
  const f = await fixture(t);
  const invite = f.access.issue('离线设备甲');
  const a = await f.launch(invite, 'operator-a');
  const accounts = [account, otherAccount].map(row => ({...row, name: '离线广告户 ' + row.company}));
  assert.deepEqual(a.initial.accounts, accounts.sort((x, y) => x.company.localeCompare(y.company)));
  assert.deepEqual(a.initial.anchors, []);
  assert.equal(a.initial.connection.connected, false);

  const {anchors: [created]} = await a.post('anchor', {name: primaryName, accounts: [account]});
  const detail = async () => (await a.query('/api/detail?id=' + created.id)).anchor;
  const ready = await poll(async () => {
    const row = await detail();
    return row.readings[0]?.api.data?.editionReports && row;
  }, '本机看板没有显示双版报表');
  assert.deepEqual(ready.accounts, [account]);
  const {api} = ready.readings[0];
  assert.equal(api.data.editionReports.standard.totals.spendFen, editionSpend.standard);
  assert.equal(api.data.editionReports.marketing.totals.spendFen, editionSpend.marketing);
  assert.equal(api.data.editionReports.standard.apiReports.ad.rows[0].id, projectId);
  assert.equal(api.data.editionReports.marketing.apiReports.ad.rows[0].id, promotionId);
  assert.deepEqual(new Set(f.reportCalls.map(({edition}) => edition)), new Set(['standard', 'marketing']));
  assert.ok(f.reportCalls.every(row => row.company === account.company && row.accountId === account.accountId));
  assert.deepEqual(a.browserCalls, []);

  const scope = {...account, id: created.id, revision: ready.revision, edition: 'standard'};
  const {templates} = await a.post('ad-templates', scope);
  assert.equal(templates[0].id, templateId);
  assert.deepEqual(a.platformCalls, [{action: 'templates', scope: {...account, edition: 'standard'}}]);
  const requestId = 'offline-test-project';
  const {operation} = await a.post('ad-create', {...scope, requestId, templateId, templateRevision: 'v1', purpose: 'test'});
  assert.equal(operation.status, 'verified');
  assert.equal(operation.projectId, newProjectId);
  const {operation: cleaned} = await a.post('ad-cleanup', {...scope, requestId});
  assert.equal(cleaned.status, 'cleaned');
  const writes = a.platformCalls.filter(row => ['create', 'delete'].includes(row.action));
  assert.deepEqual(writes, [{action: 'create', id: newProjectId, enabled: false}, {action: 'delete', id: newProjectId}]);
  const [createdAt, deletedAt] = writes.map(row => a.platformCalls.indexOf(row));
  assert.ok(a.platformCalls.slice(createdAt + 1, deletedAt).some(row => row.action === 'read' && row.status === 'present'));
  assert.ok(a.platformCalls.slice(deletedAt + 1).some(row => row.action === 'read' && row.status === 'absent'));
  assert.deepEqual(await a.post('connect', {}), {pending: false});
  assert.equal((await a.state()).connection.connected, true);

  f.advance(f.startAt);
  await a.post('start', {id: created.id, revision: ready.revision});
  const running = await poll(async () => {
    const row = await detail();
    return row.metrics.sessionPaid === 0 && row.readings[0]?.browser.data?.browserEditions && row;
  }, '本场开始后没有显示实测零单及本机浏览器采样');
  assert.equal(running.activeSession.startedAt, f.startAt);
  assert.ok(a.browserCalls.some(row => row.anchorId === created.id && row.accountId === account.accountId));

  f.advance(f.startAt + 11 * minute);
  const updated = await poll(async () => {
    const row = await detail();
    return row.metrics.sessionPaid === 3 && row;
  }, '动态场次没有重新读取三笔实单');
  assert.equal(updated.businessOrders.asOf, f.clock());
  assert.equal(updated.metrics.paidBasis, 'orgbravo-orders');
  await a.post('collect', {id: created.id});
  const collected = await poll(async () => {
    const row = await detail();
    return row.readings[0]?.api.data?.sampledAt === f.clock() && row.readings[0]?.browser.data?.sampledAt === f.clock() && row;
  }, '进入分析前没有重新采集两类数据');
  const managed = await a.post('mode', {id: created.id, revision: collected.revision, mode: 'managed', modeVersion: collected.ai.version,
    sessionId: collected.activeSession.id});
  assert.equal(managed.anchors[0].ai.mode, 'managed');
  const analysis = await poll(() => a.gptCalls.find(call => call.action === 'analyze'), '本机 GPT 未收到离线分析请求');
  assert.equal(analysis.model, model);
  assert.equal(analysis.input.mode, 'managed');
  assert.equal(analysis.input.activeSession.id, updated.activeSession.id);
  assert.equal(analysis.input.metrics.sessionPaid, 3);

  await a.post('end', {id: created.id, revision: collected.revision,
    sessionId: collected.activeSession.id, endedAt: f.finishAt});
  const closed = await poll(async () => {
    const {session} = await a.query('/api/session?id=' + created.id + '&sessionId=' + collected.activeSession.id);
    return session.metrics.sessionPaid === 2 && session;
  }, '封场后没有显示半开窗口内的两笔实单');
  assert.equal(closed.endedAt, f.finishAt);
  assert.equal(closed.businessOrders.asOf, f.clock());
  const queries = f.wire.filter(row => row.route === 'api/orders').flatMap(({body}) => body.queries);
  assert.ok(queries.some(query => query.name === primaryName && query.from === f.startAt && query.to === null));
  assert.ok(queries.some(query => query.name === primaryName && query.from === f.startAt && query.to === f.finishAt));
  assert.ok(f.orderScans.length >= 2);
  assert.ok(f.wire.some(row => row.route === 'api/rooms'));
  const outbound = JSON.stringify(f.wire);
  for (const value of [a.token, a.initial.csrf, created.id, collected.activeSession.id, a.root]) {
    assert.ok(!outbound.includes(value), '本机票据、路径及记录编号不得发给数据网关');
  }
  assert.doesNotMatch(JSON.stringify({outbound, closed}),
    /offline-order-detail-|offline-customer-marker|offline-order-credential-marker|offline-model-marker|offline-template-marker|offline-test-project|offline-platform-/u);
  await a.close();
  assert.deepEqual(a.warnings, []);
});

test('各自保存本机看板和会话，撤销一人后网关拒绝设备且另一人仍可用', {timeout: 20_000}, async t => {
  const f = await fixture(t);
  const inviteA = f.access.issue('离线邀请甲'), inviteB = f.access.issue('离线邀请乙');
  const a = await f.launch(inviteA, 'operator-a');
  const {anchors: [first]} = await a.post('anchor', {name: primaryName, accounts: [account]});
  const directoryA = join(a.root, 'devices', inviteA.id);
  const savedA = loadSession(directoryA);
  assert.equal(savedA.id, inviteA.id);
  await a.close();

  const b = await f.launch(inviteB, 'operator-b');
  assert.deepEqual(b.initial.anchors, []);
  assert.notEqual(b.token, a.token);
  assert.equal((await b.api('/api/state?view=center', {headers: {'X-AI-Ocean-Local': a.token}})).status, 403);
  const {anchors: [second]} = await b.post('anchor', {name: secondaryName, accounts: [account]});
  assert.notEqual(second.id, first.id);
  const savedB = loadSession(join(b.root, 'devices', inviteB.id));
  assert.notEqual(savedB.token, savedA.token);
  await b.close();

  const aAgain = await f.launch(inviteA, 'operator-a');
  assert.deepEqual(aAgain.initial.anchors.map(row => [row.id, row.name]), [[first.id, primaryName]]);
  let probeRequests = 0;
  const probe = await openDevice({directory: directoryA, invite: inviteA, now: f.clock,
    send() { probeRequests += 1; assert.fail('本地拦截应在发送之前完成'); }});
  t.after(() => probe.close());
  for (const [op, body] of [
    ['mode', {mode: 'managed'}], ['model', {model}], ['browser', {command: 'read'}],
    ['report', {...account, browserCommand: 'read'}], ['accounts', {model}],
  ]) await assert.rejects(probe.call(op, body), {status: 400});
  assert.equal(probeRequests, 0);
  const headers = {Origin: 'null', 'X-AI-Ocean-Client': 'desktop-v1', 'Content-Type': 'application/json',
    Authorization: 'Bearer ' + savedA.token};
  for (const [op, body] of [
    ['mode', {mode: 'managed'}], ['model', {model}], ['browser', {command: 'read'}],
    ['report', {...account, browserCommand: 'read'}], ['accounts', {model}],
  ]) {
    const response = await f.gatewayRequest('/device/api/' + op, headers, JSON.stringify(body));
    assert.equal(response.status, ['report', 'accounts'].includes(op) ? 400 : 404);
    await response.arrayBuffer();
  }

  assert.equal(f.access.revoke(inviteA.id), true);
  await aAgain.api('/api/accounts', {input: {}, headers: {'X-AI-Ocean-Local': aAgain.token,
    'X-CSRF-Token': aAgain.initial.csrf}}).catch(error => {
    if (!aAgain.isRevoked()) throw error;
  });
  await poll(aAgain.isRevoked, '设备收到 401 后没有停止本机看板');
  await aAgain.close();
  assert.equal(loadSession(directoryA), null);
  assert.equal((await f.gatewayRequest('/device/api/accounts', headers, '{}')).status, 401);

  const bAgain = await f.launch(inviteB, 'operator-b');
  assert.deepEqual(bAgain.initial.anchors.map(row => [row.id, row.name]), [[second.id, secondaryName]]);
  assert.ok((await bAgain.state()).accounts.some(row => row.accountId === account.accountId));
  assert.deepEqual(bAgain.warnings, []);
  assert.deepEqual(f.wire.filter(row => row.route === 'redeem').map(row => row.operator), ['operator-a', 'operator-b']);
  await bAgain.close();
});
