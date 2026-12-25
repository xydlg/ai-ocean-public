import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer as createHttp} from 'node:http';
import {createServer as createUnix} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createCenter} from '../src/orgbravo/center.mjs';
import {createOcean, createOrgbravoGet} from '../src/orgbravo/ocean.mjs';
import {amountFen, oceanPaths as paths} from '../src/orgbravo/ocean-data.mjs';
import {createOceanThrottle, OceanRateLimitError} from '../src/orgbravo/ocean-throttle.mjs';
import {createOceanTransport, createOrgbravoReadThrottle, parseOceanJson, validOceanGrant} from '../src/orgbravo/ocean-transport.mjs';
import {orgbravoAppId as appId} from '../src/orgbravo/spi-protocol.mjs';

const token = 'synthetic-v2-ocean-test-token';
const company = '示例乙企业有限公司';
const workbench = '8800010000000000001';
const otherWorkbench = '8800010000000000002';
const account = '8800010000000100001';
const other = '8800010000000100002';
const day = '2026-12-11';
const raw = value => JSON.rawJSON(value);

test('智擎清单仅把三个辅助字段的整数 -1 视作未设置，保留项目长编号和金额原文', () => {
  const decode = (path, row) => parseOceanJson(Buffer.from(JSON.stringify({list: [row]})), path).list[0];
  const project = '9223372036854775806';
  const input = {advertiser_id: raw(account), project_id: raw(project), budget: raw('100.10'),
    brand_name_id: -1, cdp_brand_id: -1, yuntu_category_id: -1};
  assert.deepEqual(decode(paths.standard, input), {advertiser_id: account, project_id: project, budget: '100.10',
    brand_name_id: null, cdp_brand_id: null, yuntu_category_id: null});
  for (const field of ['brand_name_id', 'cdp_brand_id', 'yuntu_category_id']) {
    assert.equal(decode(paths.standard, {[field]: raw(project)})[field], project);
    for (const value of [-2, raw('-1.0'), raw('-1e0')]) {
      assert.throws(() => decode(paths.standard, {[field]: value}), /长整数无法精确读取/u);
    }
    for (const path of [null, paths.marketing, paths.report]) {
      assert.throws(() => decode(path, {[field]: -1}), /长整数无法精确读取/u);
    }
  }
  for (const field of ['id', 'advertiser_id', 'project_id', 'aweme_id', 'anchor_id', 'material_id', 'other_id']) {
    assert.throws(() => decode(paths.standard, {...input, [field]: -1}), /长整数无法精确读取/u);
  }
});

test('管理清单拒绝重复的对象 ID、预算、出价和开关字段', () => {
  for (const path of [paths.standard, paths.marketing, paths.parents, paths.audience]) {
    for (const field of ['project_id', 'budget', 'cpa_bid', 'opt_status']) {
      const source = Buffer.from('{"list":[{"' + field + '":1,"' + field + '":2}]}');
      assert.throws(() => parseOceanJson(source, path), /字段重复/u);
    }
  }
});

test('企业乙中心只信任正式应用，拒绝旧应用、错配和非字符串编号', () => {
  const now = Date.now();
  const grant = {app_id: appId, access_token: token, access_token_expires_at: now + 60_000};
  assert.equal(appId, '9000000000000102');
  assert.ok(validOceanGrant(grant, appId, now));
  for (const id of ['9000000000000199', String(BigInt(appId) + 1n), Number(appId)]) {
    const other = {...grant, app_id: id};
    assert.equal(validOceanGrant(other, appId, now), false);
    assert.equal(validOceanGrant(grant, id, now), false);
    assert.equal(validOceanGrant(other, id, now), false);
    assert.throws(() => createOrgbravoGet({socketPath: '/run/oe-delivery-orgbravo.sock', appId: id}), /企业乙应用/u);
  }
});

function apiResult(response, data, code = 0) {
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify({code, data}));
}

function page(params, rows, field = 'list', withoutTotal = false) {
  const query = params.has('page_info') ? JSON.parse(params.get('page_info')) : {
    page: Number(params.get('page')), page_size: Number(params.get('page_size')),
  };
  return {
    page_info: {
      ...query, total_page: Math.ceil(rows.length / query.page_size),
      ...(!withoutTotal && {total_number: rows.length}),
    },
    [field]: rows.slice((query.page - 1) * query.page_size, query.page * query.page_size),
  };
}

function parseIds(value) {
  assert.match(value, /^\[\d+(?:,\d+)*\]$/u);
  return value.slice(1, -1).split(',');
}

async function local(t, route, limits) {
  const dir = await mkdtemp(join(tmpdir(), 'tio-'));
  const unixSockets = new Set();
  const socketPath = join(dir, 't.sock');
  const calls = [];
  const issues = [];
  const unexpected = [];
  const control = {
    projection: () => ({app_id: raw(appId), access_token: token, access_token_expires_at: Date.now() + 30_000}),
  };
  const broker = createUnix(async socket => {
    unixSockets.add(socket);
    socket.on('close', () => unixSockets.delete(socket));
    socket.on('error', () => {});
    const projection = await control.projection();
    if (projection !== undefined && !socket.destroyed) socket.end(JSON.stringify(projection));
  });
  const service = createHttp(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      const path = url.pathname.slice('/open_api/'.length);
      const params = url.searchParams;
      calls.push({path, params, method: request.method});
      assert.equal(request.method, 'GET');
      if (path === paths.grants) {
        assert.ok(params.get('access_token') === token);
        assert.equal(request.headers['access-token'], undefined);
      } else {
        assert.ok(request.headers['access-token'] === token);
        assert.equal(params.has('access_token'), false);
      }
      await route(path, params, response);
    } catch (error) {
      unexpected.push(error);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  t.after(async () => {
    service.closeAllConnections();
    for (const socket of unixSockets) socket.destroy();
    await Promise.all([service, broker].map(server => new Promise(resolve => server.close(resolve))));
    await rm(dir, {recursive: true, force: true});
    assert.deepEqual(unexpected, []);
  });
  await Promise.all([[broker, socketPath], [service, 0, '127.0.0.1']].map(([server, ...args]) =>
    new Promise((resolve, reject) => server.once('error', reject).listen(...args, resolve))));
  const get = createOceanTransport({
    appId, socketPath, root: 'http://127.0.0.1:' + service.address().port + '/open_api/',
    apiTimeoutMs: 3000, grantTimeoutMs: 1000, maxResponseBytes: 1024 * 1024,
    onIssue: issue => issues.push(issue), ...limits,
  });
  return {get, calls, issues, control, socketPath};
}

function directoryRoutes(path, params, ids, valid = true) {
  if (path === paths.grants) return {list: [
    {account_name: company, account_id: raw(workbench), account_type: 'PLATFORM_ROLE_ENTERPRISE_BP_ADMIN', is_valid: valid},
    {account_name: '其他授权组织', account_id: raw(otherWorkbench), account_type: 'PLATFORM_ROLE_ENTERPRISE_BP_ADMIN', is_valid: true},
    {account_name: company, account_id: raw(otherWorkbench), account_type: 'ADVERTISER', is_valid: true},
  ]};
  if (path === paths.enterprise) {
    assert.equal(params.get('enterprise_organization_id'), workbench);
    assert.equal(params.get('account_type'), 'AD');
    assert.equal(params.get('query_type'), 'TRAVERSE');
    const offset = Number(params.get('cursor') ?? 0);
    const accounts = ids.slice(offset, offset + 110).map((id, i) => ({
      account_id: raw(id), name: '合成广告户' + (offset + i),
    }));
    return {accounts, ...(offset + 110 < ids.length && {cursor: String(offset + 110)})};
  }
  if (path === paths.advertiser) {
    const requested = JSON.parse(params.get('advertiser_ids'));
    assert.ok(requested.length <= 100 && requested.every(id => ids.includes(id)));
    assert.deepEqual(JSON.parse(params.get('fields')), ['id', 'company']);
    return requested.map(id => ({id: raw(id), company: id === other ? '其他开户主体' : company}));
  }
  return undefined;
}

test('企业目录按企业乙授权组织分页，核对 304 个广告户，授权失效后停止读取', async t => {
  const ids = [account, ...Array.from({length: 303}, (_, i) => (8800010000010000000n + BigInt(i)).toString())];
  let valid = true;
  const {get, calls} = await local(t, (path, params, response) => {
    const data = directoryRoutes(path, params, [...ids, other], valid);
    assert.ok(data !== undefined);
    apiResult(response, data);
  });
  const ocean = createOcean({get});
  const rows = await ocean.directory();
  assert.deepEqual(rows.map(row => row.accountId), ids);
  assert.equal(rows[0].name, '合成广告户0');
  assert.equal(calls.filter(call => call.path === paths.enterprise).length, 3);
  assert.equal(calls.filter(call => call.path === paths.advertiser).length, 4);
  const batches = calls.filter(call => call.path === paths.advertiser).map(row => JSON.parse(row.params.get('advertiser_ids')));
  assert.deepEqual(batches.map(batch => batch.length), [100, 100, 100, 5]);
  assert.deepEqual(batches.flat(), [...ids, other]);
  const before = calls.length;
  await assert.rejects(ocean.awemes(other), /未通过企业乙授权/u);
  assert.equal(calls.length, before);
  valid = false;
  await assert.rejects(ocean.directory(), /企业乙工作台授权缺失或已失效/u);
  await assert.rejects(ocean.costs([account], day), /未通过企业乙授权/u);
  assert.equal(calls.length, before + 1);
});

test('企业乙 2000 户按生产频控完整核对 20 页目录与 20 批开户主体，并发请求只产生一轮读取',
  {timeout: 32_000}, async t => {
    const ids = Array.from({length: 2000}, (_, i) => String(8800010000010000000n + BigInt(i)));
    const throttle = createOrgbravoReadThrottle();
    const pages = [], batches = [];
    const busy = new Set();
    const last = Promise.withResolvers(), resume = Promise.withResolvers();
    t.after(resume.resolve);
    const {get, calls} = await local(t, async (path, params, response) => {
      if (path === paths.grants) return apiResult(response, directoryRoutes(path, params, ids));
      if (path === paths.awemes) return apiResult(response, page(params, []));
      assert.ok(!busy.has(path));
      busy.add(path);
      try {
        if (path === paths.enterprise) {
          assert.equal(params.get('enterprise_organization_id'), workbench);
          assert.equal(params.get('account_type'), 'AD');
          assert.equal(params.get('query_type'), 'TRAVERSE');
          const offset = 100 * pages.length;
          assert.equal(params.get('cursor'), offset ? String(offset) : null);
          pages.push(performance.now());
          const accounts = ids.slice(offset, offset + 100).map(id => ({account_id: raw(id), account_type: 'AD'}));
          assert.equal(accounts.length, 100);
          return apiResult(response, {accounts, ...(offset + 100 < ids.length && {cursor: String(offset + 100)})});
        }
        assert.equal(path, paths.advertiser);
        const requested = JSON.parse(params.get('advertiser_ids'));
        assert.deepEqual(requested, ids.slice(batches.length * 100, batches.length * 100 + 100));
        assert.equal(requested.length, 100);
        batches.push(performance.now());
        if (batches.length === 20) {
          last.resolve();
          await resume.promise;
        }
        apiResult(response, directoryRoutes(path, params, ids));
      } finally {
        busy.delete(path);
      }
    }, {throttle});
    const ocean = createOcean({get});
    const start = performance.now();
    const requests = [ocean.directory(), ocean.directory(), ocean.awemes(ids[0])];
    const result = Promise.all(requests);
    await Promise.race([last.promise, result]);
    assert.equal(calls.filter(row => row.path === paths.awemes).length, 0);
    resume.resolve();
    const [first, second, awemes] = await result;
    assert.deepEqual(first.map(row => row.accountId), ids);
    assert.deepEqual(second, first);
    assert.deepEqual(awemes, []);
    assert.equal(pages.length, 20);
    assert.equal(batches.length, 20);
    assert.equal(calls.length, 42);
    assert.equal(throttle.intervalMs(paths.enterprise), 220);
    assert.equal(throttle.intervalMs(paths.advertiser), 220);
    assert.ok(pages.at(-1) - start >= 19 * 220);
    assert.ok(batches.at(-1) - start >= 19 * 220);
    t.diagnostic(JSON.stringify({完整核对毫秒: Math.round(performance.now() - start),
      第一次主体查询时目录页数: pages.filter(time => time <= batches[0]).length}));
  });

test('续期最后一页送达前首户主体变更，完整核对后拒绝首户，保留同工作台的其他合法广告户', async t => {
  const ids = Array.from({length: 301}, (_, i) => String(8800010000010000000n + BigInt(i)));
  let renewing = false, changed = false;
  const {get, calls} = await local(t, (path, params, response) => {
    if (path === paths.awemes) {
      assert.equal(params.get('advertiser_id'), ids[1]);
      return apiResult(response, page(params, []));
    }
    const data = directoryRoutes(path, params, ids);
    if (renewing && path === paths.enterprise && !data.cursor) changed = true;
    if (changed && path === paths.advertiser && JSON.parse(params.get('advertiser_ids'))[0] === ids[0]) {
      data[0].company = '合成非授权主体';
    }
    apiResult(response, data);
  });
  const ocean = createOcean({get});
  assert.deepEqual((await ocean.directory()).map(row => row.accountId), ids);
  renewing = true;
  const renewed = await ocean.directory();
  assert.equal(changed, true);
  assert.deepEqual(renewed.map(row => row.accountId), ids.slice(1));
  await assert.rejects(ocean.awemes(ids[0]), /未通过企业乙授权/u);
  assert.deepEqual(await ocean.awemes(ids[1]), []);
  assert.equal(calls.filter(row => row.path === paths.awemes).length, 1);
  assert.equal(calls.filter(row => row.path === paths.advertiser).length, 8);
});

test('企业目录断页、重复户号和游标循环不发布残缺范围，并发调用均收到原始错误', async t => {
  const ids = Array.from({length: 301}, (_, i) => String(8800010000010000000n + BigInt(i)));
  let failure;
  const {get, calls} = await local(t, (path, params, response) => {
    const data = directoryRoutes(path, params, ids);
    if (path === paths.enterprise && params.get('cursor') === '110') {
      if (failure === 'missing') delete data.accounts;
      if (failure === 'duplicate') data.accounts.at(-1).account_id = raw(ids[0]);
      if (failure === 'cursor') data.cursor = '110';
      if (failure === 'limit') return apiResult(response, {}, 40110);
      if (failure === 'access') return apiResult(response, {}, 40103);
    }
    apiResult(response, data);
  });
  const ocean = createOcean({get});
  for (const [fault, reason] of [['missing', /缺少 accounts 列表/u], ['duplicate', /重复广告主/u],
    ['cursor', /游标无效或重复/u], ['limit', {kind: 'business', code: 40110, statusCode: 429}],
    ['access', {kind: 'business', code: 40103}]]) {
    failure = null;
    assert.equal((await ocean.directory()).length, ids.length);
    const start = calls.length;
    failure = fault;
    const pending = [ocean.directory(), ocean.directory(), ocean.awemes(ids[0])];
    await Promise.all(pending.map(request => assert.rejects(request, reason)));
    await assert.rejects(ocean.awemes(ids[0]), /未通过企业乙授权/u);
    assert.equal(calls.slice(start).filter(call => call.path === paths.grants).length, 1);
    assert.equal(calls.slice(start).filter(call => call.path === paths.enterprise).length, 2);
    assert.equal(calls.slice(start).filter(call => call.path === paths.awemes).length, 0);
  }
});

test('失效的目录核对会撤销正在读取的旧账户范围', async t => {
  let valid = true;
  let finish;
  let entered;
  const requested = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { finish = resolve; });
  t.after(finish);
  const {get, issues} = await local(t, async (path, params, response) => {
    if (path === paths.awemes) {
      entered();
      await blocked;
      apiResult(response, page(params, []));
      return;
    }
    apiResult(response, directoryRoutes(path, params, [account], valid));
  });
  const ocean = createOcean({get});
  await ocean.directory();
  const read = assert.rejects(ocean.awemes(account), /授权范围已变化/u);
  await requested;
  try {
    valid = false;
    await assert.rejects(ocean.directory(), /授权缺失或已失效/u);
  } finally {
    finish();
  }
  await read;
  assert.deepEqual(issues, [{path: paths.awemes, category: 'directoryChange', code: null}]);
});

test('准实时消耗每批最多 100 户，账户和钱包逐日无损去重，缺行保持缺失', async t => {
  const ids = [account, ...Array.from({length: 100}, (_, i) => (8800010000010000000n + BigInt(i)).toString())];
  const first = {account_id: raw(account), date: day, shared_wallet_id: raw('9223372036854775701'), cost: raw('0.12')};
  const base = {account_id: raw(account), date: day, shared_wallet_id: 0, cost: raw('1.01')};
  const list = [base, ...Array.from({length: 99}, (_, i) => ({
    account_id: raw(account), date: day, shared_wallet_id: raw((9223372036854775000n + BigInt(i)).toString()), cost: raw('0.01'),
  })), first, base, first];
  let conflicting = false;
  const {get, calls} = await local(t, (path, params, response) => {
    if (path !== paths.costs) {
      apiResult(response, directoryRoutes(path, params, ids));
      return;
    }
    assert.equal(params.get('start_date'), day);
    assert.equal(params.get('end_date'), day);
    const batch = parseIds(params.get('account_ids'));
    assert.deepEqual(batch, batch[0] === account ? ids.slice(0, 100) : ids.slice(100));
    const costs = batch[0] === account ? [...list, ...(conflicting ? [{...first, cost: raw('2.77')}] : [])]
      : [{account_id: raw(ids.at(-1)), date: day, cost: 0}];
    apiResult(response, page(params, costs));
  });
  const ocean = createOcean({get});
  assert.deepEqual(await ocean.costs([...ids, account], day), [
    {accountId: account, spendFen: 212}, {accountId: ids.at(-1), spendFen: 0},
  ]);
  assert.equal(calls.filter(call => call.path === paths.costs).length, 3);
  conflicting = true;
  await assert.rejects(ocean.costs(ids, day), /消耗记录发生冲突/u);
});

test('直播报表合并查询参数被拒后按授权单号读取，跨北京时间午夜关联，发现串号后拒绝返回', async t => {
  const primary = 'td_anchor-A';
  const secondary = 'td_anchor-B';
  const room = '9223372036854775701';
  const anchor = '9223372036854775711';
  let spill = false;
  let listed = true;
  const {get, calls} = await local(t, (path, params, response) => {
    if (path === paths.awemes) {
      assert.equal(params.get('advertiser_id'), account);
      assert.deepEqual(JSON.parse(params.get('filtering')), {auth_status: ['AUTHRIZED']});
      apiResult(response, page(params, [primary, secondary].map((name, i) => ({
        aweme_id: name, aweme_name: '授权主播' + i, auth_status: 'AUTHRIZED',
      }))));
    } else if (path === paths.rooms) {
      assert.equal(params.get('start_time'), '2026-12-09 00:00:00');
      assert.equal(params.get('end_time'), '2026-12-11 23:59:59');
      const {aweme_ids: handles} = JSON.parse(params.get('filtering'));
      if (handles.length > 1) {
        assert.deepEqual(handles, [primary, secondary]);
        return apiResult(response, {}, 40000);
      }
      assert.equal(handles.length, 1);
      const live = {
        room_id: raw(room), anchor_id: raw(anchor), room_status: 'LIVING',
        room_create_time: '2026-12-10 23:59:00', room_finish_time: params.get('end_time'),
      };
      const rows = handles[0] === primary ? [
        {...live, anchor_nick: '跨夜主播（ID：' + primary + '）'},
        {...live, room_id: raw('9223372036854775702'), room_status: 'END',
          room_create_time: '2026-12-10 21:00:00', room_finish_time: '2026-12-10 23:58:00'},
      ] : spill ? [live] : [{
        ...live, room_id: raw('9223372036854775703'), anchor_id: raw('9223372036854775712'),
        room_status: 'PAUSE', room_create_time: '2026-12-11 01:00:00',
      }];
      apiResult(response, page(params, rows, 'list', true));
    } else {
      apiResult(response, directoryRoutes(path, params, listed ? [account] : []));
    }
  });
  const ocean = createOcean({get});
  assert.deepEqual(await ocean.awemes(account), [
    {awemeId: primary, name: '授权主播0'}, {awemeId: secondary, name: '授权主播1'},
  ]);
  assert.deepEqual(await ocean.rooms(account, [primary, secondary], day), [
    {roomId: room, anchorId: anchor, awemeId: primary, status: 'LIVING', name: '跨夜主播',
      startedAt: Date.parse('2026-12-10T23:59:00+08:00'), endedAt: null},
    {roomId: '9223372036854775703', anchorId: '9223372036854775712', awemeId: secondary,
      status: 'PAUSE', name: '授权主播1', startedAt: Date.parse('2026-12-11T01:00:00+08:00'), endedAt: null},
  ]);
  const roomQueries = () => calls.filter(call => call.path === paths.rooms)
    .map(({params}) => JSON.parse(params.get('filtering')).aweme_ids);
  const fallback = [[primary, secondary], [primary], [secondary]];
  assert.deepEqual(roomQueries(), fallback);
  await assert.rejects(ocean.rooms(account, ['not-authorized'], day), /超出当前广告户授权/u);
  assert.deepEqual(roomQueries(), fallback);
  spill = true;
  await assert.rejects(ocean.rooms(account, [primary, secondary], day), /无法唯一对应/u);
  assert.deepEqual(roomQueries(), [...fallback, ...fallback]);
  spill = false;
  const manual = await ocean.rooms(account, [primary, secondary], day, undefined, undefined, new Set([secondary]));
  assert.deepEqual(manual.map(row => row.awemeId), [primary]);
  assert.deepEqual((await ocean.rooms(account, [secondary], day)).map(row => row.awemeId), [secondary]);
  const authRequests = () => calls.filter(call => call.path === paths.awemes).length;
  const before = authRequests();
  await ocean.directory();
  await ocean.rooms(account, [primary], day);
  assert.equal(authRequests(), before);
  listed = false;
  assert.deepEqual(await ocean.directory(), []);
  await assert.rejects(ocean.rooms(account, [primary], day), /未通过企业乙授权/u);
  assert.equal(authRequests(), before);
  listed = true;
  await ocean.directory();
  await ocean.rooms(account, [primary], day);
  assert.equal(authRequests(), before + 1);
});

test('两版明细关联完整 ID、平台状态、暂停原因、价格和素材，任务金额只归入任务本身', async t => {
  const project = '9223372036854775000';
  const zeroProject = '9223372036854775001';
  const parent = '9223372036854775002';
  const promo = '9223372036854775003';
  const task = '9223372036854775111';
  const deleted = '9223372036854775112';
  const noMetrics = '9223372036854775113';
  const reportOnly = '9223372036854775114';
  const material = '9223372036854775200';
  const metrics = (spend, paid) => ({stat_cost: raw(spend), show_cnt: 100, click_cnt: 20, convert_cnt: 11, game_pay_count: paid});
  const reportRow = (dimensions, spend, paid) => ({dimensions, metrics: metrics(spend, paid)});
  const promos = Array.from({length: 21}, (_, i) => ({
    promotion_id: raw(i === 0 ? promo : (9223372036854775300n + BigInt(i)).toString()),
    advertiser_id: raw(account), project_id: raw(parent), promotion_name: '标准版单元' + i,
    opt_status: i === 0 ? 'ENABLE' : 'DISABLE', status_first: 'PROMOTION_STATUS_DISABLE',
    budget: raw('39.22'), budget_mode: 'BUDGET_MODE_TOTAL', bid: raw('1.23'),
    ...(i === 0 && {native_setting: {aweme_id: 'td_native'}}),
  }));
  let incomplete = false;
  const {get, calls} = await local(t, (path, params, response) => {
    const directory = directoryRoutes(path, params, [account]);
    if (directory !== undefined) {
      apiResult(response, directory);
      return;
    }
    assert.equal(params.get('advertiser_id'), account);
    if (path === paths.standard) {
      assert.equal(params.get('page_size'), '100');
      apiResult(response, page(params, [
        {project_id: raw(project), name: '智擎项目', opt_status: 'DISABLE', status_first: 'PROJECT_STATUS_DISABLE',
          aweme_id: 'td_anchor', budget_mode: 'BUDGET_MODE_DAY', budget: raw('101.23'), cpa_bid: raw('9.10')},
        {project_id: raw(zeroProject), name: '未消耗项目', opt_status: 'ENABLE', status_first: 'PROJECT_STATUS_DONE'},
      ]));
    } else if (path === paths.marketing) {
      assert.equal(params.get('page_size'), '20');
      if (params.has('fields')) apiResult(response, {}, 40000);
      else apiResult(response, page(params, promos));
    } else if (path === paths.parents) {
      assert.equal(params.get('page_size'), '100');
      apiResult(response, page(params, [{project_id: raw(parent), opt_status: 'DISABLE', native_setting: {aweme_id: 'td_parent'}}]));
    } else if (path === paths.tools) {
      assert.deepEqual(parseIds(params.get('project_ids')), [project, zeroProject]);
      apiResult(response, {project_adjust_info: [project, zeroProject].map(project_id => ({
        project_id: raw(project_id), audience_adjust_info: {if_audience: false, quota: 0},
      }))});
    } else if (path === paths.audience) {
      assert.equal(JSON.parse(params.get('page_info')).page_size, 100);
      assert.equal(params.has('page_size'), false);
      const filter = params.get('filtering');
      assert.match(filter, /"first_status":"ALL_INCLUDE_DELETED"/u);
      const taskProject = /"project_id":(\d+)/u.exec(filter)[1];
      assert.ok([project, zeroProject].includes(taskProject));
      const values = taskProject === zeroProject ? [] : [
        {project_id: raw(project), schedule_id: raw(task), name: '父项目暂停', first_status: 'UNADJUSTED',
          second_status: ['PROJECT_PAUSED'], delivery_setting: {setting_type: 'RATIO', cpa_bid_rate: 17.5, cpa_bid: raw('12.09')},
          audience_type: 'AGE', age_audience: ['AGE_18_23'], budget: raw('33.33'), budget_mode: 'BUDGET_MODE_SET'},
        {project_id: raw(project), schedule_id: raw(deleted), first_status: 'DELETED',
          second_status: ['ADJUST_DELETED'], budget_mode: 'BUDGET_MODE_INFINITE',
          delivery_setting: {setting_type: 'ABSOLUTE', deep_bid: raw('11.27')}},
        {project_id: raw(project), schedule_id: raw(noMetrics), first_status: 'UNADJUSTED',
          second_status: ['PROJECT_PAUSED', 'DISABLE'], audience_type: 'DISTRICT',
          delivery_setting: {deep_bid_rate: '20%'},
          district_audience: {city: [raw('9223372036854775800')], district: 'REGION'}},
      ];
      apiResult(response, page(params, values));
    } else if (path === paths.report) {
      assert.equal(params.get('page_size'), '100');
      const dimensions = JSON.parse(params.get('dimensions'));
      const topic = params.get('data_topic');
      assert.equal(params.get('start_time'), day + ' 00:00:00');
      assert.equal(params.get('end_time'), day + ' 23:59:59');
      assert.deepEqual(JSON.parse(params.get('metrics')), ['stat_cost', 'show_cnt', 'click_cnt', 'convert_cnt', 'game_pay_count']);
      const projectDim = {cdp_project_id: raw(project)};
      const taskRow = reportRow({...projectDim, audience_adjustment_id: raw(task)}, '11.02', 5);
      const byTopic = {
        STD_BASIC_DATA: dimensions.length === 1 ? [reportRow(projectDim, '22.36', 7)] : [
          taskRow, taskRow, reportRow({...projectDim, audience_adjustment_id: 0}, '10.25', 2),
          reportRow({...projectDim, audience_adjustment_id: raw(deleted)}, '1.09', 3),
          ...(incomplete ? [reportRow({...projectDim, audience_adjustment_id: raw(reportOnly)}, '2.12', 4)] : []),
        ],
        BASIC_DATA: [reportRow({cdp_promotion_id: raw(promo)}, '5.25', 2)],
        STD_MATERIAL_DATA: [reportRow({material_id: raw(material), ...projectDim}, '9.22', 1)],
        MATERIAL_DATA: [reportRow({material_id: raw(material), cdp_promotion_id: raw(promo)}, '2.37', 2)],
      };
      if (topic === 'STD_MATERIAL_DATA' && incomplete) apiResult(response, {}, 50000);
      else apiResult(response, page(params, byTopic[topic], 'rows'));
    } else {
      assert.fail('出现额外路径 ' + path);
    }
  });
  const ocean = createOcean({get});
  const detail = await ocean.detail(account, day);
  assert.equal(detail.partial, false);
  assert.deepEqual(detail.standard, [{
    id: project, projectId: project, name: '智擎项目', awemeId: 'td_anchor', enabled: false,
    status: 'PROJECT_STATUS_DISABLE', budgetMode: 'BUDGET_MODE_DAY', budgetFen: 10123, bidFen: 910, bidField: 'cpa_bid',
    spendFen: 2236, shows: 100, clicks: 20, paid: 7,
  }, {
    id: zeroProject, projectId: zeroProject, name: '未消耗项目', awemeId: null, enabled: true,
    status: 'PROJECT_STATUS_DONE', budgetMode: null, budgetFen: null, bidFen: null, bidField: null,
    spendFen: 0, shows: 0, clicks: 0, paid: 0,
  }]);
  assert.equal(detail.marketing.length, 21);
  assert.equal(calls.filter(call => call.path === paths.marketing).length, 2);
  assert.deepEqual(detail.marketing[0], {id: promo, projectId: parent, name: '标准版单元0', awemeId: 'td_native',
    enabled: true, parentEnabled: false, parentDeliveryType: null, status: 'PROMOTION_STATUS_DISABLE',
    budgetMode: 'BUDGET_MODE_TOTAL', budgetFen: 3922, bidFen: 123, bidField: 'bid', spendFen: 525, shows: 100, clicks: 20, paid: 2});
  assert.equal(detail.marketing.at(-1).spendFen, 0);
  assert.equal(detail.marketing.at(-1).awemeId, 'td_parent');
  assert.deepEqual(detail.tasks[0], {id: task, projectId: project, name: '父项目暂停', enabled: true,
    status: 'UNADJUSTED', reasons: ['PROJECT_PAUSED'], settingType: 'RATIO', cpaBidRate: 17.5, deepBidRate: null,
    cpaRateOnly: false, rate: 17.5, bidFen: 1209, bidField: null, budgetFen: 3333,
    budgetMode: 'BUDGET_MODE_SET', audience: {type: 'AGE', ages: ['AGE_18_23']},
    spendFen: 1102, shows: 100, clicks: 20, paid: 5});
  assert.equal(detail.tasks[1].status, 'DELETED');
  assert.equal(detail.tasks[1].spendFen, 109);
  assert.equal(detail.tasks[1].settingType, 'ABSOLUTE');
  assert.equal(detail.tasks[1].cpaRateOnly, false);
  assert.equal(detail.tasks[1].bidFen, 1127);
  assert.equal(detail.tasks[1].bidField, null);
  assert.equal(detail.tasks[1].rate, null);
  assert.equal(detail.tasks[2].enabled, false);
  assert.equal(detail.tasks[2].settingType, null);
  assert.equal(detail.tasks[2].cpaRateOnly, false);
  assert.equal(detail.tasks[2].cpaBidRate, null);
  assert.equal(detail.tasks[2].deepBidRate, 20);
  assert.equal(detail.tasks[2].rate, 20);
  assert.deepEqual(detail.tasks[2].reasons, ['PROJECT_PAUSED', 'DISABLE']);
  assert.equal(detail.tasks[2].spendFen, null);
  assert.deepEqual(detail.tasks[2].audience.cities, ['9223372036854775800']);
  assert.deepEqual(detail.materials, [
    {id: material, edition: 'standard', projectId: project, adId: project, spendFen: 922, shows: 100, clicks: 20, paid: 1},
    {id: material, edition: 'marketing', projectId: parent, adId: promo, spendFen: 237, shows: 100, clicks: 20, paid: 2},
  ]);
  incomplete = true;
  const partial = await ocean.detail(account, day);
  assert.equal(partial.partial, true);
  assert.equal(partial.materials.length, 1);
  const unmatched = partial.tasks.find(row => row.id === reportOnly);
  assert.equal(unmatched.status, null);
  assert.equal(unmatched.enabled, null);
  assert.equal(unmatched.settingType, null);
  assert.equal(unmatched.cpaBidRate, null);
  assert.equal(unmatched.deepBidRate, null);
  assert.equal(unmatched.cpaRateOnly, false);
  assert.equal(unmatched.spendFen, 212);
});

test('单一转化出价增幅保留百分数，修正浮点误差，排除绝对值、深度出价和并发目标', async t => {
  const project = '9223372036854775400';
  const base = {
    setting_type: 'RATIO', cpa_bid_rate: 30, cpa_bid: raw('487.50'), deep_bid: null, deep_bid_rate: null,
    roi_goal: null, roi_goal_rate: null, first_roi_goal: null, first_roi_goal_rate: null,
    seven_roi_goal: null, seven_roi_goal_rate: null,
  };
  const eligible = [
    base,
    {...base, cpa_bid_rate: 20, cpa_bid: raw('450')},
    {...base, cpa_bid_rate: raw('7.000000000000001'), cpa_bid: raw('401.25')},
    {...base, cpa_bid_rate: '5%', cpa_bid: raw('393.75')},
    {...base, cpa_bid_rate: 50, cpa_bid: raw('562.50')},
  ];
  const excluded = [
    {cpa_bid_rate: 7.00000000001}, {cpa_bid_rate: 7.5}, {cpa_bid_rate: 4}, {cpa_bid_rate: 51},
    {setting_type: 'ABSOLUTE'}, {setting_type: null}, {cpa_bid_rate: null}, {deep_bid_rate: 20},
    {deep_bid: 1}, {deep_bid: 0}, {roi_goal_rate: 0}, {roi_goal: 1.5}, {first_roi_goal: 2},
    {first_roi_goal_rate: 10}, {seven_roi_goal: 2}, {seven_roi_goal_rate: 10}, {other_goal: 20},
  ].map(overrides => ({...base, ...overrides}));
  const tasks = [...eligible, ...excluded].map((delivery_setting, index) => ({
    project_id: raw(project), schedule_id: raw(String(BigInt(project) + BigInt(index + 1))),
    first_status: 'ADJUSTING', second_status: [], delivery_setting,
  }));
  tasks[1].first_status = 'UNADJUSTED';
  tasks[1].second_status = ['DISABLE'];
  for (const [first_status, second_status] of [
    ['FINISH', ['DISABLE']], ['DELETED', ['ADJUST_DELETED']], ['TERMINAL', ['ADJUST_TERMINATED']],
    ['UNADJUSTED', ['DISABLE', 'PROJECT_TERMINATED']], ['UNKNOWN', ['DISABLE']],
  ]) {
    tasks.push({...tasks[0], schedule_id: raw(String(BigInt(project) + BigInt(tasks.length + 1))), first_status, second_status});
  }
  const {get} = await local(t, (path, params, response) => {
    const directory = directoryRoutes(path, params, [account]);
    if (directory !== undefined) return apiResult(response, directory);
    assert.equal(params.get('advertiser_id'), account);
    if (path === paths.standard) return apiResult(response, page(params, [
      {project_id: raw(project), opt_status: 'ENABLE', cpa_bid: raw('375')},
    ]));
    if (path === paths.marketing || path === paths.parents) return apiResult(response, page(params, []));
    if (path === paths.report) return apiResult(response, page(params, [], 'rows'));
    if (path === paths.tools) return apiResult(response, {project_adjust_info: [{project_id: raw(project)}]});
    assert.equal(path, paths.audience);
    assert.equal(params.get('filtering'), '{"project_id":' + project + ',"first_status":"ALL_INCLUDE_DELETED"}');
    apiResult(response, page(params, tasks));
  });
  const detail = await createOcean({get}).detail(account, day);
  assert.equal(detail.partial, false);
  assert.equal(detail.standard[0].bidFen, 37500);
  assert.equal(detail.tasks.length, tasks.length);
  assert.deepEqual(detail.tasks.slice(0, eligible.length).map(row =>
    [row.cpaRateOnly, row.cpaBidRate, row.rate, row.bidFen]), [
    [true, 30, 30, 48750], [true, 20, 20, 45000], [true, 7, 7, 40125],
    [true, 5, 5, 39375], [true, 50, 50, 56250],
  ]);
  const other = detail.tasks.slice(eligible.length);
  assert.equal(other[0].rate, 7.00000000001);
  assert.equal(other[1].rate, 7.5);
  assert.ok(other.every(row => row.cpaRateOnly === false));
});

test('只读传输拒绝重定向、超时和超量响应，保持长整数与十进制金额并隐藏令牌', async t => {
  let scenario = 'precision';
  const {get, calls, issues, control, socketPath} = await local(t, (path, params, response) => {
    assert.equal(path, paths.costs);
    assert.equal(params.get('account_ids'), '[9223372036854775800]');
    if (scenario === 'redirect') {
      response.writeHead(302, {Location: '/open_api/' + paths.rooms}).end();
    } else if (scenario === 'missing') {
      response.writeHead(404).end(token);
    } else if (scenario === 'timeout') {
      response.flushHeaders();
    } else if (scenario === 'oversize') {
      response.write('x'.repeat(600));
      response.end('y'.repeat(600));
    } else if (scenario === 'echo') {
      apiResult(response, {name: token});
    } else if (scenario === 'business') {
      response.end(JSON.stringify({code: 40000, message: token}));
    } else {
      apiResult(response, {id: raw('9223372036854775800'), cost: raw('70368744177664.01'),
        std_ad_cost_amount_td: raw('70368744177664.04'),
        extra: [raw('9223372036854775801')]});
    }
  }, {apiTimeoutMs: 250, grantTimeoutMs: 250, maxResponseBytes: 1024});
  const args = {account_ids: '[9223372036854775800]'};
  const exact = await get(paths.costs, args);
  assert.deepEqual(exact, {
    id: '9223372036854775800', cost: '70368744177664.01', std_ad_cost_amount_td: '70368744177664.04',
    extra: ['9223372036854775801'],
  });
  assert.equal(amountFen(exact.std_ad_cost_amount_td), 7036874417766404);
  await assert.rejects(get('https://127.0.0.1/anything', {}), /白名单/u);
  for (const path of ['project/status/update', 'promotion/status/update', 'oc_project/tools_audience/status/update',
    'oc_project/tools_audience/update']) {
    await assert.rejects(get('v3.0/' + path + '/', {}), /白名单/u);
  }
  await assert.rejects(get(paths.costs, {account_ids: [Number.MAX_SAFE_INTEGER + 1]}), /长整数 ID/u);
  await assert.rejects(get(paths.costs, {access_token: '覆盖值'}), /不能覆盖/u);
  for (const [name, reason] of [
    ['redirect', /302/u], ['missing', /404/u], ['timeout', /超时/u], ['oversize', /大小上限/u],
    ['echo', /响应无效/u], ['business', /40000/u],
  ]) {
    scenario = name;
    await assert.rejects(get(paths.costs, args), error => {
      assert.match(error.message, reason);
      assert.ok(!JSON.stringify(error).includes(token) && !error.message.includes(token));
      return true;
    });
  }
  assert.equal(calls.length, 7);
  assert.deepEqual(issues.filter(issue => issue.code !== null), [
    {path: paths.costs, category: 'http', code: 302},
    {path: paths.costs, category: 'http', code: 404},
    {path: paths.costs, category: 'business', code: 40000},
  ]);
  assert.ok(!JSON.stringify(issues).includes(token));
  assert.throws(() => createOrgbravoGet({socketPath, appId: Number(appId)}), /企业乙应用/u);
  control.projection = () => ({app_id: appId, access_token: token, access_token_expires_at: Date.now() - 1});
  await assert.rejects(createOrgbravoGet({socketPath, appId})(paths.costs, args), /交付授权无效、过期/u);
  control.projection = () => ({app_id: String(BigInt(appId) + 1n), access_token: token, access_token_expires_at: Date.now() + 10_000});
  await assert.rejects(get(paths.costs, args), /交付授权无效/u);
  control.projection = () => undefined;
  await assert.rejects(get(paths.costs, args), /无法读取/u);
  assert.deepEqual(issues.slice(-2), [
    {path: paths.costs, category: 'authorization', code: null},
    {path: paths.costs, category: 'unavailable', code: null},
  ]);
  assert.equal(calls.length, 7);
});

test('回环请求验证并发峰值、同路径发送间隔和排队截止', async t => {
  const sent = new Map();
  let active = 0;
  let peak = 0;
  const throttle = createOceanThrottle({concurrency: 2, pathIntervalMs: 60, waitMs: 500, queueLimit: 12});
  const {get, calls} = await local(t, async (path, params, response) => {
    assert.equal(params.get('queued'), null);
    const times = sent.get(path) ?? [];
    times.push(performance.now());
    sent.set(path, times);
    peak = Math.max(peak, ++active);
    await delay(90);
    active--;
    apiResult(response, {});
  }, {throttle});
  const work = [paths.costs, paths.costs, paths.rooms, paths.awemes, paths.costs];
  const replies = work.map(path => get(path, {}));
  await assert.rejects(get(paths.marketing, {queued: true}, AbortSignal.timeout(15)), /采集超时/u);
  await Promise.all(replies);
  assert.equal(peak, 2);
  assert.equal(calls.length, work.length);
  const same = sent.get(paths.costs);
  assert.equal(same.length, 3);
  assert.ok(same.every((time, i) => i === 0 || time - same[i - 1] >= 55));
});

test('抖音授权接口 40100 仅暂停该接口，HTTP 429 触发全局退避，复用已验证的企业乙授权范围', async t => {
  let outcome = 'ok';
  const throttle = createOceanThrottle({concurrency: 2, pathIntervalMs: 10, waitMs: 500, queueLimit: 12});
  const {get, calls} = await local(t, (path, params, response) => {
    if (path === paths.costs) {
      assert.deepEqual(parseIds(params.get('account_ids')), [account]);
      return apiResult(response, page(params, [{account_id: raw(account), date: day, cost: raw('8.23')}]));
    }
    if (path !== paths.awemes) {
      apiResult(response, directoryRoutes(path, params, [account]));
      return;
    }
    if (outcome === 'business') {
      response.setHeader('Retry-After', '1');
      apiResult(response, {}, 40100);
    } else if (outcome === 'http') {
      response.writeHead(429, {'Retry-After': '1'}).end();
    } else {
      apiResult(response, page(params, []));
    }
  }, {throttle});
  const ocean = createOcean({get});
  await ocean.directory();
  outcome = 'business';
  const target = {statusCode: 429, cooldownScope: 'readPath', cooldownPath: paths.awemes};
  await assert.rejects(ocean.awemes(account), {...target, code: 40100, retryAfterMs: 1000});
  const before = calls.length;
  await assert.rejects(ocean.awemes(account), {...target, kind: 'cooldown'});
  assert.equal(calls.length, before);
  assert.deepEqual(await ocean.costs([account], day), [{accountId: account, spendFen: 823}]);
  assert.equal(calls.length, before + 1);
  await delay(1100);
  outcome = 'http';
  await assert.rejects(ocean.awemes(account), {kind: 'http', statusCode: 429, retryAfterMs: 1000});
  await assert.rejects(ocean.costs([account], day), {kind: 'cooldown', statusCode: 429});
  assert.equal(calls.length, before + 2);
  await delay(1100);
  outcome = 'ok';
  assert.deepEqual(await ocean.awemes(account), []);
  assert.equal(calls.filter(call => call.path === paths.grants).length, 1);
});

test('生产读端按接口和广告户限制自定义报表启动频率，等待同户时放行其他户和直播请求', async t => {
  const throttle = createOrgbravoReadThrottle();
  assert.equal(throttle.intervalMs(paths.report), 450);
  assert.equal(throttle.intervalMs(paths.report, account), 650);
  for (const path of Object.values(paths).filter(path => path !== paths.report)) {
    assert.equal(throttle.intervalMs(path, account), path === paths.standard ? 550 : 220);
  }
  const sent = [];
  const {get} = await local(t, (path, params, response) => {
    sent.push({path, id: params.get('advertiser_id'), at: performance.now()});
    apiResult(response, {});
  }, {throttle});
  const start = performance.now();
  const work = [account, account, other, account].map((advertiser_id, i) => get(paths.report, {advertiser_id,
    data_topic: i % 2 ? 'MATERIAL_DATA' : 'STD_BASIC_DATA', dimensions: i === 3 ? ['audience_adjustment_id'] : []}));
  await get(paths.rooms, {advertiser_id: account});
  await Promise.all(work);
  const reports = sent.filter(row => row.path === paths.report);
  assert.deepEqual(reports.map(row => row.id), [account, other, account, account]);
  assert.ok(sent.find(row => row.path === paths.rooms).at < reports[1].at);
  assert.ok(reports[1].at - start >= 450 && reports[2].at - start >= 900 && reports[3].at - start >= 1550);
  assert.ok(reports[2].at - reports[1].at >= 440 && reports[3].at - reports[2].at >= 640);
});

test('生产智擎项目列表跨户至少间隔 550 毫秒，取消时关闭在途连接并移除排队请求，直播及报表独立发送',
  {timeout: 6000}, async t => {
    const throttle = createOrgbravoReadThrottle();
    const entered = Promise.withResolvers(), closed = Promise.withResolvers();
    const sent = [];
    const {get} = await local(t, (path, params, response) => {
      const id = params.get('advertiser_id');
      sent.push({path, id, at: performance.now()});
      if (path === paths.standard && id === account) {
        response.once('close', () => closed.resolve(response.writableFinished));
        entered.resolve();
        return;
      }
      apiResult(response, {available: true});
    }, {throttle});
    const lifetime = new AbortController();
    const start = performance.now();
    const active = assert.rejects(get(paths.standard, {advertiser_id: account}, lifetime.signal), /采集超时/u);
    await entered.promise;
    const queued = assert.rejects(get(paths.standard, {advertiser_id: account}, lifetime.signal), /采集超时/u);
    const next = get(paths.standard, {advertiser_id: other});
    const live = get(paths.rooms, {advertiser_id: account});
    const report = get(paths.report, {advertiser_id: account});
    lifetime.abort();
    await Promise.all([active, queued]);
    assert.equal(await closed.promise, false);
    assert.deepEqual(await Promise.all([live, report, next]), Array.from({length: 3}, () => ({available: true})));
    assert.deepEqual(sent.filter(row => row.path === paths.standard).map(row => row.id), [account, other]);
    assert.deepEqual(sent.slice(1, -1).map(row => row.path).sort(), [paths.rooms, paths.report].sort());
    assert.equal(sent.at(-1).path, paths.standard);
    assert.ok(sent.at(-1).at - start >= 550);
    assert.equal(throttle.intervalMs(paths.standard), 550);
  });

test('生产智擎项目列表遇 40100 后间隔加倍，连续八次成功恢复至 550 毫秒，其他路径保持原值',
  {timeout: 24_000}, async t => {
    const throttle = createOrgbravoReadThrottle();
    const sent = [];
    const {get} = await local(t, (path, params, response) => {
      if (path !== paths.standard) return apiResult(response, {available: true});
      sent.push(performance.now());
      if (sent.length === 1) {
        response.setHeader('Retry-After', '1');
        return apiResult(response, {}, 40100);
      }
      apiResult(response, {advertiser_id: raw(params.get('advertiser_id'))});
    }, {throttle});
    const read = advertiser_id => get(paths.standard, {advertiser_id});
    const scope = {cooldownScope: 'readPath', cooldownPath: paths.standard};
    const start = performance.now();
    await assert.rejects(read(account), {...scope, kind: 'business', code: 40100, retryAfterMs: 1000});
    await assert.rejects(read(other), {...scope, kind: 'cooldown', code: 429});
    assert.equal(throttle.intervalMs(paths.standard), 1100);
    assert.equal(throttle.intervalMs(paths.marketing), 220);
    assert.equal(throttle.intervalMs(paths.report), 450);
    assert.equal(throttle.intervalMs(paths.report, account), 650);
    assert.deepEqual(await get(paths.rooms, {advertiser_id: account}), {available: true});
    await delay(1020);
    assert.equal(sent.length, 1);
    for (let i = 1; i <= 8; i++) {
      const advertiser_id = i % 2 ? other : account;
      assert.equal(throttle.intervalMs(paths.standard, advertiser_id), 1100);
      assert.deepEqual(await read(advertiser_id), {advertiser_id});
      assert.ok(sent[i] - start >= i * 1100);
    }
    assert.equal(throttle.intervalMs(paths.standard), 550);
    assert.equal(throttle.intervalMs(paths.standard, other), 550);
    assert.deepEqual(await read(other), {advertiser_id: other});
    assert.equal(sent.length, 10);
    assert.ok(sent.at(-1) - start >= 8 * 1100 + 550);
  });

test('生产直播间接口遇 40110 后跨户按 440 毫秒发送，连续八次成功后先按 330 毫秒发送',
  {timeout: 15_000}, async t => {
    const throttle = createOrgbravoReadThrottle();
    const sent = [];
    const {get} = await local(t, (path, params, response) => {
      if (path !== paths.rooms) return apiResult(response, {available: true});
      sent.push(performance.now());
      if (sent.length === 1) {
        response.setHeader('X-RateLimit-RetryIn', '0.6');
        return apiResult(response, {}, 40110);
      }
      apiResult(response, {advertiser_id: raw(params.get('advertiser_id'))});
    }, {throttle});
    const read = advertiser_id => get(paths.rooms, {advertiser_id});
    const scope = {cooldownScope: 'readPath', cooldownPath: paths.rooms};
    assert.equal(throttle.intervalMs(paths.rooms), 220);
    await assert.rejects(read(account), {...scope, kind: 'business', code: 40110, retryAfterMs: 600});
    await assert.rejects(read(other), {...scope, kind: 'cooldown', code: 429});
    assert.deepEqual(await get(paths.awemes, {advertiser_id: account}), {available: true});
    assert.equal(throttle.intervalMs(paths.awemes), 220);
    await delay(620);
    assert.equal(sent.length, 1);
    for (let i = 1; i <= 8; i++) {
      const id = i % 2 ? other : account;
      assert.equal(throttle.intervalMs(paths.rooms, id), 440);
      assert.deepEqual(await read(id), {advertiser_id: id});
      assert.ok(sent[i] - sent[0] >= 600 + (i - 1) * 440);
    }
    assert.equal(throttle.intervalMs(paths.rooms), 330);
    await Promise.all([read(other), read(account), read(other)]);
    assert.equal(sent.length, 12);
    assert.ok(sent.at(-1) - sent[8] >= 3 * 330 - 10);
    assert.equal(throttle.intervalMs(paths.rooms, account), 330);
  });

test('直播间共享限流后排除迟到成功，失败中断连续计数，过渡期间再次限流重新加倍', {timeout: 8000}, async t => {
  const throttle = createOceanThrottle({concurrency: 3, pathIntervalMs: 10, waitMs: 2000, queueLimit: 12});
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(release.resolve);
  let code = 40100;
  let first = true;
  const {get} = await local(t, async (path, params, response) => {
    if (first) {
      first = false;
      entered.resolve();
      await release.promise;
      return apiResult(response, {});
    }
    response.setHeader('X-RateLimit-RetryIn', '0.1');
    apiResult(response, {}, code);
  }, {throttle});
  const read = advertiser_id => get(paths.rooms, {advertiser_id});
  const successes = async (count, interval) => {
    for (let i = 0; i < count; i++) {
      assert.equal(throttle.intervalMs(paths.rooms), interval);
      await read(i % 2 ? account : other);
    }
  };
  const late = read(account);
  await entered.promise;
  await assert.rejects(read(other), {code, cooldownScope: 'readPath'});
  release.resolve();
  await late;
  await delay(120);
  code = 0;
  await successes(7, 20);
  assert.equal(throttle.intervalMs(paths.rooms), 20);
  code = 50000;
  await assert.rejects(read(other), {code});
  code = 0;
  await successes(8, 20);
  await successes(8, 15);
  assert.equal(throttle.intervalMs(paths.rooms), 15);
  code = 40110;
  await assert.rejects(read(account), {code, cooldownScope: 'readPath'});
  await assert.rejects(read(other), {kind: 'cooldown', cooldownScope: 'readPath'});
  assert.equal(throttle.intervalMs(paths.rooms), 30);
  await delay(120);
  code = 0;
  await successes(8, 30);
  assert.equal(throttle.intervalMs(paths.rooms), 15);
});

test('直播间单户 40130 连续八次成功后恢复原速，HTTP 429 保持全局冷却', async t => {
  const throttle = createOceanThrottle({concurrency: 2, pathIntervalMs: 10, waitMs: 1000, queueLimit: 12});
  let code = 40130;
  const {get, calls} = await local(t, (path, params, response) => {
    if (code === 429) return response.writeHead(429, {'Retry-After': '1'}).end();
    response.setHeader('X-RateLimit-RetryIn', '0.1');
    apiResult(response, {}, code);
  }, {throttle});
  const read = advertiser_id => get(paths.rooms, {advertiser_id});
  await assert.rejects(read(account), {code, cooldownScope: 'readAccount'});
  await assert.rejects(read(account), {kind: 'cooldown', cooldownScope: 'readAccount'});
  assert.equal(throttle.intervalMs(paths.rooms, other), 10);
  code = 0;
  await read(other);
  await delay(120);
  for (let i = 0; i < 8; i++) {
    assert.equal(throttle.intervalMs(paths.rooms, account), 20);
    await read(account);
  }
  assert.equal(throttle.intervalMs(paths.rooms, account), 10);
  code = 429;
  await assert.rejects(read(account), {code, kind: 'http'});
  await assert.rejects(get(paths.awemes, {advertiser_id: other}), {kind: 'cooldown'});
  assert.equal(throttle.intervalMs(paths.rooms), 10);
  assert.equal(calls.length, 11);
});

test('40130 仅拒绝同一户排队及后续报表，其他户可在途，退避结束后由新请求恢复', async t => {
  const throttle = createOceanThrottle({concurrency: 3, pathIntervalMs: 5, reportIntervalMs: 10, accountIntervalMs: 20,
    waitMs: 1000, queueLimit: 12});
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(release.resolve);
  let limited = true;
  const {get, calls} = await local(t, async (path, params, response) => {
    if (limited && path === paths.report && params.get('advertiser_id') === account) {
      entered.resolve();
      await release.promise;
      response.setHeader('Retry-After', '1');
      return apiResult(response, {}, 40130);
    }
    apiResult(response, {accepted: true});
  }, {throttle});
  const report = id => get(paths.report, {advertiser_id: id});
  const failure = assert.rejects(report(account), {kind: 'business', code: 40130, cooldownScope: 'reportAccount',
    statusCode: 429, retryAfterMs: 1000});
  await entered.promise;
  const queued = assert.rejects(report(account), {kind: 'cooldown', cooldownScope: 'reportAccount'});
  assert.deepEqual(await report(other), {accepted: true});
  await delay(30);
  assert.equal(calls.length, 2);
  release.resolve();
  await Promise.all([failure, queued]);
  limited = false;
  await assert.rejects(report(account), {kind: 'cooldown', cooldownScope: 'reportAccount'});
  assert.equal(throttle.intervalMs(paths.report, account), 40);
  assert.equal(throttle.intervalMs(paths.report, other), 20);
  assert.equal(throttle.intervalMs(paths.report), 10);
  assert.deepEqual(await report(other), {accepted: true});
  for (const path of [paths.costs, paths.rooms, paths.reportConfig, paths.awemes]) {
    assert.deepEqual(await get(path, {advertiser_id: account}), {accepted: true});
  }
  await delay(1020);
  assert.equal(calls.filter(row => row.path === paths.report && row.params.get('advertiser_id') === account).length, 1);
  for (let i = 0; i < 8; i++) {
    assert.equal(throttle.intervalMs(paths.report, account), 40);
    assert.deepEqual(await report(account), {accepted: true});
  }
  assert.equal(throttle.intervalMs(paths.report, account), 20);
});

test('报表 40110 阻止所有户排队和授权读取中的报表，连续 8 次成功后才恢复原间隔', async t => {
  const throttle = createOceanThrottle({concurrency: 3, pathIntervalMs: 5, reportIntervalMs: 10, accountIntervalMs: 15,
    waitMs: 1000, queueLimit: 12});
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const reading = Promise.withResolvers();
  const grant = Promise.withResolvers();
  t.after(release.resolve);
  t.after(grant.resolve);
  let code = 40110;
  const {get, calls, control} = await local(t, async (path, params, response) => {
    if (path !== paths.report) return apiResult(response, {});
    if (code === 40110) {
      entered.resolve();
      await release.promise;
      response.setHeader('Retry-After', '1');
    }
    apiResult(response, {}, code);
  }, {throttle, grantTimeoutMs: 2500});
  const report = id => get(paths.report, {advertiser_id: id});
  const original = assert.rejects(report(account), {code: 40110, cooldownScope: 'report', retryAfterMs: 1000});
  await entered.promise;
  const projection = control.projection;
  control.projection = () => {
    reading.resolve();
    return grant.promise;
  };
  const preparing = assert.rejects(report(other), {kind: 'cooldown', cooldownScope: 'report'});
  await reading.promise;
  const queued = assert.rejects(report(account), {kind: 'cooldown', cooldownScope: 'report'});
  release.resolve();
  await Promise.all([original, queued, preparing]);
  control.projection = projection;
  await assert.rejects(report(other), {kind: 'cooldown', cooldownScope: 'report'});
  assert.deepEqual(await get(paths.rooms, {}), {});
  assert.equal(throttle.intervalMs(paths.report), 20);
  assert.equal(throttle.intervalMs(paths.rooms), 5);
  await delay(1020);
  grant.resolve(projection());
  assert.equal(calls.filter(row => row.path === paths.report).length, 1);
  code = 0;
  for (let i = 0; i < 7; i++) await report(account);
  code = 50000;
  await assert.rejects(report(other), {code: 50000});
  code = 0;
  for (let i = 0; i < 8; i++) {
    assert.equal(throttle.intervalMs(paths.report), 20);
    await report(i % 2 ? account : other);
  }
  assert.equal(throttle.intervalMs(paths.report), 10);
});

test('明细保留自定义报表业务限流范围和长退避，已失败的数据不降级为有效明细', async t => {
  for (const code of [40100, 40110, 40130]) {
    const throttle = createOceanThrottle({concurrency: 5, pathIntervalMs: 10, waitMs: 500, queueLimit: 16});
    const {get, calls, issues} = await local(t, (path, params, response) => {
      const directory = directoryRoutes(path, params, [account]);
      if (directory) return apiResult(response, directory);
      if (path === paths.report && params.get('advertiser_id') === account) {
        response.setHeader('Retry-After', '91');
        return apiResult(response, {}, code);
      }
      if (path === paths.report) return apiResult(response, {available: true});
      assert.ok([paths.marketing, paths.parents, paths.standard, paths.awemes].includes(path));
      apiResult(response, page(params, []));
    }, {throttle});
    const ocean = createOcean({get});
    const scope = code === 40130 ? 'reportAccount' : 'report';
    await assert.rejects(ocean.detail(account, day), error => {
      assert.ok(error instanceof OceanRateLimitError);
      assert.equal(error.cooldownScope, scope);
      assert.equal(error.statusCode, 429);
      assert.ok(error.retryAfterMs > 90_000 && error.retryAfterMs <= 91_000);
      return true;
    });
    assert.equal(calls.filter(call => call.path === paths.report).length, 1);
    assert.equal(issues.filter(issue => issue.category === 'business' && issue.code === code).length, 1);
    await assert.rejects(get(paths.report, {advertiser_id: account}), {kind: 'cooldown', cooldownScope: scope});
    if (code === 40130) assert.deepEqual(await get(paths.report, {advertiser_id: other}), {available: true});
    else await assert.rejects(get(paths.report, {advertiser_id: other}), {kind: 'cooldown', cooldownScope: scope});
    assert.deepEqual(await ocean.awemes(account), []);
    assert.equal(calls.filter(call => call.path === paths.report && call.params.get('advertiser_id') === account).length, 1);
  }
});

test('HTTP 429、未知业务限流、目录、报表配置及户号不唯一的 40130 都保留全局退避', async t => {
  const single = {advertiser_id: account};
  for (const [path, params, code] of [
    [paths.report, single, 429], [paths.report, single, 40199], [paths.reportConfig, single, 40110],
    [paths.rooms, {advertiser_id: account, account_ids: [other]}, 40130], [paths.rooms, {}, 40130],
    [paths.report, {}, 40130], [paths.report, {advertiser_id: [account]}, 40130],
    [paths.grants, {}, 40100], [paths.advertiser, single, 40130], [paths.enterprise, {}, 40110],
    [paths.customer, {}, 40100], [paths.costs, {account_ids: [account, other]}, 40130],
    [paths.costs, {account_ids: [account]}, 40130], [paths.standard, {advertiser_id: '0'}, 40130],
    [paths.marketing, single, 40198], [paths.standard, single, 429], [paths.audience, single, 429],
    [paths.report, {...single, advertiser_ids: [account, other]}, 40130],
  ]) {
    const throttle = createOceanThrottle({concurrency: 1, pathIntervalMs: 5, waitMs: 500, queueLimit: 5});
    const {get, calls} = await local(t, (_path, _params, response) => {
      if (code === 429) return response.writeHead(429, {'Retry-After': '91'}).end();
      apiResult(response, {}, code);
    }, {throttle});
    const rejection = kind => error => {
      assert.ok(error instanceof OceanRateLimitError);
      assert.equal(error.kind, kind);
      assert.equal(error.statusCode, 429);
      assert.equal(Object.hasOwn(error, 'cooldownScope'), false);
      assert.equal(Object.hasOwn(error, 'cooldownPath'), false);
      const expected = code === 429 ? 91_000 : 15_000;
      if (kind === 'cooldown') assert.ok(error.retryAfterMs > expected - 1000 && error.retryAfterMs <= expected);
      else {
        assert.equal(error.code, code);
        assert.equal(error.retryAfterMs, expected);
      }
      return true;
    };
    await Promise.all([
      assert.rejects(get(path, params), rejection(code === 429 ? 'http' : 'business')),
      assert.rejects(get(paths.awemes, {}), rejection('cooldown')),
    ]);
    await assert.rejects(get(paths.report, {advertiser_id: other}), rejection('cooldown'));
    await assert.rejects(get(paths.costs, {}), rejection('cooldown'));
    assert.equal(calls.length, 1);
  }
});

test('智擎项目列表 40100 阻断明细，退避期内授权核对、直播场次和准实时消耗仍能读取', async t => {
  const throttle = createOceanThrottle({concurrency: 5, pathIntervalMs: 5, waitMs: 1000, queueLimit: 32});
  const aweme = 'td_live';
  const roomId = '9223372036854775555';
  const {get, calls} = await local(t, (path, params, response) => {
    const directory = directoryRoutes(path, params, [account]);
    if (directory) return apiResult(response, directory);
    if (path === paths.costs) return apiResult(response, page(params,
      [{account_id: raw(account), date: day, cost: raw('232.47')}]));
    assert.equal(params.get('advertiser_id'), account);
    if (path === paths.standard) {
      response.setHeader('X-RateLimit-RetryIn', '70');
      return apiResult(response, {}, 40100);
    }
    if (path === paths.awemes) return apiResult(response, page(params, [{aweme_id: aweme, auth_status: 'AUTHRIZED'}]));
    if (path === paths.rooms) return apiResult(response, page(params, [{
      room_id: raw(roomId), anchor_id: raw('9223372036854775556'), room_status: 'LIVING',
      room_create_time: day + ' 01:03:20', anchor_nick: '主播（ID：' + aweme + '）',
    }]));
    assert.ok([paths.report, paths.marketing, paths.parents].includes(path));
    apiResult(response, page(params, [], path === paths.report ? 'rows' : 'list'));
  }, {throttle});
  const ocean = createOcean({get});
  const scope = {cooldownScope: 'readPath', cooldownPath: paths.standard, statusCode: 429};
  await assert.rejects(ocean.detail(account, day), {...scope, kind: 'business', code: 40100, retryAfterMs: 70_000});
  await assert.rejects(ocean.detail(account, day), {...scope, kind: 'cooldown'});
  assert.deepEqual(await ocean.costs([account], day), [{accountId: account, spendFen: 23247}]);
  const rows = await ocean.rooms(account, [aweme], day);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].roomId, roomId);
  assert.equal(rows[0].status, 'LIVING');
  assert.deepEqual((await ocean.directory()).map(({accountId}) => accountId), [account]);
  assert.equal(calls.filter(row => row.path === paths.standard).length, 1);
});

test('八个业务只读接口按实际路径处理 40100、40110 和单户 40130，直播与报表各自独立', async t => {
  for (const target of [paths.standard, paths.marketing, paths.parents, paths.tools, paths.audience,
    paths.rooms, paths.awemes, paths.costs]) {
    const params = id => target === paths.costs ? {account_ids: [id]} : {advertiser_id: id};
    for (const code of target === paths.costs ? [40100, 40110] : [40100, 40110, 40130]) {
      const throttle = createOceanThrottle({concurrency: 3, pathIntervalMs: 5, waitMs: 500, queueLimit: 8});
      const {get, calls} = await local(t, (path, query, response) => {
        if (path === target && query.get('advertiser_id') !== other) {
          response.setHeader('Retry-After', '7');
          response.setHeader('X-RateLimit-RetryIn', '91');
          return apiResult(response, {}, code);
        }
        apiResult(response, {available: true});
      }, {throttle});
      const expected = {statusCode: 429, cooldownScope: code === 40130 ? 'readAccount' : 'readPath', cooldownPath: target};
      await assert.rejects(get(target, params(account)),
        {...expected, kind: 'business', code, retryAfterMs: 91_000});
      await assert.rejects(get(target, params(account)), {...expected, kind: 'cooldown', code: 429});
      assert.equal(throttle.intervalMs(target, account), 10);
      if (code === 40130) {
        assert.equal(throttle.intervalMs(target, other), 5);
        assert.deepEqual(await get(target, params(other)), {available: true});
      } else {
        assert.equal(throttle.intervalMs(target, other), 10);
        await assert.rejects(get(target, params(other)), {...expected, kind: 'cooldown', code: 429});
      }
      for (const unrelated of [paths.report, target === paths.rooms ? paths.standard : paths.rooms]) {
        assert.equal(throttle.intervalMs(unrelated, account), 5);
        assert.deepEqual(await get(unrelated, {advertiser_id: account}), {available: true});
      }
      assert.equal(calls.filter(call => call.path === target).length, code === 40130 ? 2 : 1);
    }
  }
});

test('读取等待选择最长有效值，分钟级频控缺少有效值时退避 300 秒，HTTP 429 始终全局退避', async t => {
  const qpm = {'X-RateLimit-Dimension': 'developer_qpm'};
  for (const [headers, code, expected] of [
    [{...qpm, 'Retry-After': '106', 'X-RateLimit-RetryIn': '73'}, 40110, 106_000],
    [{...qpm, 'Retry-After': '0', 'X-RateLimit-RetryIn': 'bad'}, 40110, 300_000],
    [{...qpm, 'X-RateLimit-RetryIn': '119.25'}, 40110, 119_250],
    [{'X-RateLimit-RetryIn': '120', 'Retry-After': '20'}, 429, 120_000],
    [qpm, 429, 300_000],
    [{'X-RateLimit-RetryIn': '-10', 'Retry-After': 'invalid'}, 40100, 15_000],
    ['date', 40100, null],
  ]) {
    const throttle = createOceanThrottle({concurrency: 2, pathIntervalMs: 5, waitMs: 500, queueLimit: 8});
    const date = new Date(Date.now() + 120_000).toUTCString();
    const {get, calls} = await local(t, (_path, _params, response) => {
      if (code === 429) return response.writeHead(429, headers).end();
      const values = headers === 'date' ? {'Retry-After': date, 'X-RateLimit-RetryIn': '91'} : headers;
      for (const [key, value] of Object.entries(values)) response.setHeader(key, value);
      apiResult(response, {}, code);
    }, {throttle});
    const start = Date.now();
    await assert.rejects(get(paths.standard, {advertiser_id: account}), error => {
      assert.ok(error instanceof OceanRateLimitError);
      assert.equal(error.code, code);
      assert.equal(error.cooldownScope, code === 429 ? undefined : 'readPath');
      assert.equal(error.cooldownPath, code === 429 ? undefined : paths.standard);
      if (expected === null) {
        assert.ok(error.retryAfterMs >= Date.parse(date) - Date.now() && error.retryAfterMs <= Date.parse(date) - start);
      } else assert.equal(error.retryAfterMs, expected);
      return true;
    });
    await assert.rejects(get(code === 429 ? paths.costs : paths.standard, {}), error => {
      assert.equal(error.kind, 'cooldown');
      assert.ok(error.retryAfterMs >= (expected === null ? Date.parse(date) : start + expected) - Date.now() - 1);
      return true;
    });
    assert.equal(calls.length, 1);
  }
});

test('同范围排队及读取授权中的请求立即取消，单户受限时其他户按原顺序发送', async t => {
  for (const [path, code] of [[paths.standard, 40100], [paths.rooms, 40130]]) {
    const throttle = createOceanThrottle({concurrency: 3, pathIntervalMs: 5, waitMs: 800, queueLimit: 8});
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const reading = Promise.withResolvers(), grant = Promise.withResolvers();
    t.after(release.resolve);
    t.after(grant.resolve);
    const {get, calls, control} = await local(t, async (_path, params, response) => {
      if (params.get('advertiser_id') === account) {
        entered.resolve();
        await release.promise;
        return apiResult(response, {}, code);
      }
      apiResult(response, {available: true});
    }, {throttle, grantTimeoutMs: 1200});
    const read = id => get(path, {advertiser_id: id});
    const scope = {cooldownScope: code === 40130 ? 'readAccount' : 'readPath', cooldownPath: path};
    const original = assert.rejects(read(account), {...scope, code});
    await entered.promise;
    const projection = control.projection;
    control.projection = () => {
      reading.resolve();
      return grant.promise;
    };
    const preparing = assert.rejects(read(code === 40130 ? account : other), {...scope, kind: 'cooldown'});
    await reading.promise;
    const queued = assert.rejects(read(account), {...scope, kind: 'cooldown'});
    const next = code === 40130 ? read(other) : assert.rejects(read(other), {...scope, kind: 'cooldown'});
    control.projection = projection;
    release.resolve();
    const result = await Promise.all([original, preparing, queued, next]);
    if (code === 40130) assert.deepEqual(result.at(-1), {available: true});
    grant.resolve(projection());
    assert.deepEqual(calls.map(call => call.params.get('advertiser_id')), code === 40130 ? [account, other] : [account]);
  }
});

test('同一接口的在途短退避不得缩短长退避，同轮限流只降低一次启动频率', async t => {
  const throttle = createOceanThrottle({concurrency: 3, pathIntervalMs: 5, waitMs: 800, queueLimit: 8});
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(release.resolve);
  const {get, calls} = await local(t, async (_path, params, response) => {
    if (params.get('advertiser_id') === account) {
      entered.resolve();
      await release.promise;
      response.setHeader('Retry-After', '1');
    } else response.setHeader('X-RateLimit-RetryIn', '127');
    apiResult(response, {}, 40110);
  }, {throttle});
  const read = advertiser_id => get(paths.standard, {advertiser_id});
  const long = error => {
    assert.equal(error.cooldownPath, paths.standard);
    assert.equal(error.cooldownScope, 'readPath');
    assert.ok(error.retryAfterMs > 126_000 && error.retryAfterMs <= 127_000);
    return true;
  };
  const first = assert.rejects(read(account), long);
  await entered.promise;
  await assert.rejects(read(other), {code: 40110, retryAfterMs: 127_000});
  release.resolve();
  await first;
  await assert.rejects(read(account), long);
  assert.equal(throttle.intervalMs(paths.standard), 10);
  assert.equal(calls.length, 2);
});

test('单户和接口独立逐步恢复，反复限流最多升至四倍间隔，每连续八次成功减半', async t => {
  for (const code of [40130, 40110]) {
    const throttle = createOceanThrottle({concurrency: 2, pathIntervalMs: 5, waitMs: 800, queueLimit: 8});
    let limited = true;
    const {get, calls} = await local(t, (_path, _params, response) => {
      if (limited) response.setHeader('X-RateLimit-RetryIn', '0.04');
      apiResult(response, {}, limited ? code : 0);
    }, {throttle});
    const read = () => get(paths.standard, {advertiser_id: account});
    for (const interval of [10, 20, 20]) {
      await assert.rejects(read(), {code, retryAfterMs: 40, cooldownPath: paths.standard});
      assert.equal(throttle.intervalMs(paths.standard, account), interval);
      assert.equal(throttle.intervalMs(paths.standard, other), code === 40130 ? 5 : interval);
      await delay(50);
    }
    limited = false;
    for (const interval of [20, 10]) {
      for (let index = 0; index < 8; index++) {
        assert.equal(throttle.intervalMs(paths.standard, account), interval);
        await read();
      }
    }
    assert.equal(throttle.intervalMs(paths.standard, account), 5);
    assert.equal(calls.length, 19);
  }
});

test('队列饱和、主动取消和等待超时均不发送过期请求，结束后可复用队列', async t => {
  const throttle = createOceanThrottle({concurrency: 1, pathIntervalMs: 5, waitMs: 80, queueLimit: 1});
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(release.resolve);
  const {get, calls} = await local(t, async (path, params, response) => {
    if (path === paths.report) {
      entered.resolve();
      await release.promise;
    }
    apiResult(response, {done: true});
  }, {throttle});
  const first = get(paths.report, {advertiser_id: account});
  await entered.promise;
  const cancel = new AbortController();
  const queued = assert.rejects(get(paths.report, {advertiser_id: account}, cancel.signal), /采集超时/u);
  await assert.rejects(get(paths.costs, {}), /队列已满/u);
  cancel.abort();
  await queued;
  await assert.rejects(get(paths.report, {advertiser_id: other}), /请求等待超时/u);
  assert.equal(calls.length, 1);
  const next = get(paths.rooms, {});
  release.resolve();
  assert.deepEqual(await Promise.all([first, next]), [{done: true}, {done: true}]);
  assert.deepEqual(calls.map(row => row.path), [paths.report, paths.rooms]);
});

const materialProjects = ['9223372036854775000', '9223372036854775001'];
const materialKey = i => String(999999999999999802n + BigInt(i >= 100 ? i - 1 : i));

async function materialFixture(t, count, throttle) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE materials(position INTEGER PRIMARY KEY, material TEXT, project TEXT, fen INTEGER,
    UNIQUE(material, project)) STRICT`);
  const put = db.prepare('INSERT INTO materials VALUES(?,?,?,?)');
  for (let i = 0; i < count; i++) put.run(i, materialKey(i), materialProjects[Number(i === 100)], i === 11 ? 190 : 200 - i);
  const byKey = 'length(material),material,length(project),project';
  const byIds = db.prepare('SELECT * FROM materials ORDER BY ' + byKey);
  const bySpend = db.prepare('SELECT * FROM materials ORDER BY fen DESC,' + byKey);
  const state = {fault: null, pages: [], plan: [], totals: [], keys: []};
  const metrics = fen => ({stat_cost: fen === null ? null : raw((fen / 100).toFixed(2)),
    show_cnt: 10, click_cnt: 5, convert_cnt: 2, game_pay_count: 1});
  const {get, calls} = await local(t, (path, params, response) => {
    const directory = directoryRoutes(path, params, [account]);
    if (directory) return apiResult(response, directory);
    if (path === paths.costs) {
      assert.deepEqual(parseIds(params.get('account_ids')), [account]);
      return apiResult(response, page(params, [{account_id: raw(account), date: day, cost: raw('123.45')}]));
    }
    assert.equal(params.get('advertiser_id'), account);
    if (path === paths.awemes) return apiResult(response,
      page(params, [{aweme_id: 'material_host', auth_status: 'AUTHRIZED'}]));
    if (path === paths.rooms) return apiResult(response, page(params, [{room_id: raw('8800050000000000001'),
      anchor_id: raw('8800050000000000002'), room_status: 'LIVING', aweme_id: 'material_host',
      room_create_time: day + ' 11:00:00', fields: {std_ad_cost_amount_td: raw('123.45')}}]));
    if (path === paths.standard) return apiResult(response,
      page(params, materialProjects.map(id => ({project_id: raw(id), opt_status: 'ENABLE'}))));
    if (path === paths.tools) return apiResult(response,
      {project_adjust_info: materialProjects.map(id => ({project_id: raw(id)}))});
    if (path === paths.audience) return apiResult(response, page(params, []), state.taskFailure ? 50000 : 0);
    if (path === paths.marketing) return apiResult(response,
      page(params, [{promotion_id: raw('8850000000000000001'), project_id: raw('8850000000000000002')}]));
    if (path === paths.parents) return apiResult(response, page(params, [{project_id: raw('8850000000000000002')}]));
    if (path === paths.reportConfig) {
      assert.equal(state.fault, 'dimension');
      assert.deepEqual(JSON.parse(params.get('data_topics')), ['STD_MATERIAL_DATA']);
      return apiResult(response, {list: [{data_topic: 'STD_MATERIAL_DATA',
        dimensions: [{field: 'material_id'}, {field: 'project_id'}]}]});
    }
    assert.equal(path, paths.report);
    assert.equal(params.get('page_size'), '100');
    const topic = params.get('data_topic');
    const dimensions = JSON.parse(params.get('dimensions'));
    const order = JSON.parse(params.get('order_by'));
    const cost = [{field: 'stat_cost', type: 'DESC'}];
    if (topic !== 'STD_MATERIAL_DATA') {
      assert.deepEqual(order, cost);
      assert.ok(['BASIC_DATA', 'STD_BASIC_DATA', 'MATERIAL_DATA'].includes(topic));
      if (topic === 'MATERIAL_DATA') assert.deepEqual(dimensions, ['material_id', 'cdp_promotion_id']);
      const rows = topic === 'MATERIAL_DATA' ? [{dimensions: {material_id: raw(materialKey(0)),
        cdp_promotion_id: raw('8850000000000000001')}, metrics: metrics(state.otherPartial ? null : 5)}] : [];
      if (topic === 'MATERIAL_DATA' && state.otherChange) {
        const size = params.get('page') === '1' ? 104 : 102;
        return apiResult(response, page(params, Array.from({length: size}, (_, i) => ({
          dimensions: {...rows[0].dimensions, material_id: raw(materialKey(i + 101))}, metrics: metrics(1),
        })), 'rows'));
      }
      return apiResult(response, page(params, rows, 'rows'));
    }
    const ordered = order[0].field === 'material_id';
    const payment = JSON.parse(params.get('metrics')).includes('game_pay_count');
    const owner = dimensions[1], number = Number(params.get('page'));
    const fault = state.plan[state.pages.length] ?? state.fault;
    assert.deepEqual(dimensions, ['material_id', fault === 'dimension' && owner === 'project_id' ? 'project_id' : 'cdp_project_id']);
    assert.deepEqual(order, ordered ? [{field: 'material_id', type: 'ASC'}, {field: 'cdp_project_id', type: 'ASC'}] : cost);
    state.pages.push([ordered, owner, payment, number]);
    if (ordered && ['sort', 'payment', 'dimension', 'fallbackDuplicate'].includes(fault) ||
        fault === 'payment' && payment || fault === 'dimension' && owner === 'cdp_project_id' ||
        fault === 'later40000' && number === 2) return apiResult(response, {}, 40000);
    if (fault === 'business') return apiResult(response, {}, 50000);
    if (fault === 'http') return response.writeHead(400).end();
    if (fault === 'revoked') return response.writeHead(403).end();
    if (fault === 'limit' && number === 2) {
      response.setHeader('Retry-After', '1');
      return apiResult(response, {}, 40110);
    }
    const rows = (ordered ? byIds : bySpend).all().map(({material, project, fen}) => {
      const row = {dimensions: {material_id: raw(material), [owner]: raw(project)}, metrics: metrics(fen)};
      if (!payment) delete row.metrics.game_pay_count;
      return row;
    });
    if (fault === 'duplicate' || fault === 'fallbackDuplicate') rows[100] = rows[99];
    if (fault === 'ownerOrder') [rows[99], rows[100]] = [rows[100], rows[99]];
    if (fault === 'idOrder') [rows[198], rows[199]] = [rows[199], rows[198]];
    if (fault === 'account') rows[100].dimensions.advertiser_id = raw(other);
    if (fault === 'unknownProject') rows.at(-1).dimensions[owner] = raw('9223372036854775002');
    if (fault === 'missingProject') delete rows[100].dimensions[owner];
    if (fault === 'missingMetric') delete rows[100].metrics.convert_cnt;
    if (fault === 'onePage') rows.length = 100;
    if (fault === 'threePages') {
      while (rows.length < 201) rows.push({dimensions: {material_id: raw(materialKey(rows.length)),
        [owner]: raw(materialProjects[0])}, metrics: metrics(1)});
    }
    if (fault === 'grow' && number === 1) {
      for (let i = 0; i < 2; i++) put.run(-rows.length - i, String(1000 + rows.length + i), materialProjects[0], 330 + i);
      db.exec('UPDATE materials SET fen=fen+1000 WHERE position=0');
    }
    if (fault === 'shrink' && number === 1) db.exec('DELETE FROM materials WHERE position=(SELECT MAX(position) FROM materials)');
    if (fault === 'move' && number === 1) db.exec('UPDATE materials SET fen=45678 WHERE position=100');
    if (fault === 'total' && number === 1) db.exec('DELETE FROM materials WHERE position>=102');
    const data = page(params, rows, 'rows');
    if (fault === 'short') data.rows.pop();
    if (fault === 'missingTotal') delete data.page_info.total_number;
    state.totals.push(data.page_info.total_number);
    state.keys.push(data.rows.map(row => JSON.stringify(row.dimensions)));
    apiResult(response, data);
  }, {throttle});
  const ocean = createOcean({get});
  await ocean.directory();
  return {calls, state, db, bySpend, ocean, read: claim => ocean.detail(account, day, claim)};
}

test('智擎素材按完整主键跨三页读取，消耗跨页上涨、同额、同素材多项目及相邻长 ID 不丢行', async t => {
  const {calls, state, db, bySpend, read} = await materialFixture(t, 201, null);
  state.fault = 'move';
  const result = await read();
  assert.equal(result.partial, false);
  assert.deepEqual(state.pages, [1, 2, 3].map(page => [true, 'cdp_project_id', true, page]));
  assert.deepEqual(calls.filter(row => row.path === paths.report).map(row => row.params.get('data_topic')).sort(),
    ['BASIC_DATA', 'MATERIAL_DATA', 'STD_BASIC_DATA', 'STD_BASIC_DATA', ...Array(3).fill('STD_MATERIAL_DATA')]);
  assert.equal(calls.filter(row => row.path === paths.reportConfig).length, 0);
  const records = result.materials.filter(row => row.edition === 'standard');
  assert.equal(records.length, 201);
  assert.deepEqual(records.map(row => [row.id, row.projectId, row.adId, row.spendFen]),
    bySpend.all().map(row => [row.material, row.project, row.project, row.fen]));
  assert.equal(records[0].spendFen, 45678);
  assert.deepEqual(records.filter(row => row.id === materialKey(99)).map(row => row.projectId), [...materialProjects].reverse());
  assert.deepEqual(result.materials.at(-1), {edition: 'marketing', id: materialKey(0), projectId: '8850000000000000002',
    adId: '8850000000000000001', spendFen: 5, shows: 10, clicks: 5, paid: 1});
  state.fault = null;
  db.exec('UPDATE materials SET fen=NULL WHERE position=1');
  const missing = await read();
  assert.equal(missing.partial, true);
  const materials = missing.materials.filter(row => row.edition === 'standard');
  assert.equal(materials.at(-2).spendFen, 0);
  assert.equal(materials.at(-1).spendFen, null);
});

test('智擎素材翻页总数从 104 变为 102 时保留缺口，下一轮重新核齐', async t => {
  const {state, read} = await materialFixture(t, 104, null);
  state.fault = 'total';
  const incomplete = await read();
  assert.equal(incomplete.partial, true);
  assert.deepEqual(incomplete.materials.map(row => row.edition), ['marketing']);
  assert.deepEqual(state.pages, [1, 2].map(page => [true, 'cdp_project_id', true, page]));
  state.fault = null;
  const complete = await read();
  assert.equal(complete.partial, false);
  assert.equal(complete.materials.filter(row => row.edition === 'standard').length, 102);
  assert.equal(state.pages.length, 4);
});

const materialPages = numbers => numbers.map(number => [true, 'cdp_project_id', true, number]);

test('单户在播有消耗时真实中心首轮保留素材缺口，后续总数再次变化只批准一次完整复查', async t => {
  const {ocean, calls, state, bySpend} = await materialFixture(t, 158, createOrgbravoReadThrottle());
  const db = new DatabaseSync(':memory:');
  let at = Date.parse(day + 'T12:00:00+08:00');
  const center = createCenter({db, ocean, now: () => at, roundBudgetMs: 12_000});
  t.after(async () => {
    await center.close();
    db.close();
  });
  const snapshot = () => center.snapshot('synthetic', [account]);
  const stored = () => JSON.parse(db.prepare('SELECT detail FROM td_center_detail WHERE accountId=?').get(account).detail);
  state.plan = ['grow', null, 'grow'];
  await center.tick();
  assert.equal(snapshot().accounts[0].costFen, 12345);
  assert.equal(snapshot().rooms.length, 1);
  assert.equal(snapshot().rooms[0].status, 'LIVING');
  assert.equal(snapshot().accounts[0].detailPartial, true);
  assert.equal(stored().partial, true);
  assert.deepEqual(stored().materials.map(row => row.edition), ['marketing']);
  assert.deepEqual(state.pages, materialPages([1, 2]));
  assert.deepEqual(state.totals, [158, 160]);
  assert.deepEqual(state.keys[0].slice(-2), state.keys[1].slice(0, 2));
  at += 20_000;
  await center.tick();
  assert.deepEqual(state.pages, materialPages([1, 2, 1, 2, 1, 2]));
  assert.deepEqual(state.totals, [158, 160, 160, 162, 162, 162]);
  assert.equal(snapshot().accounts[0].detailPartial, false);
  assert.equal(snapshot().accounts[0].detailAt, at);
  assert.equal(stored().partial, false);
  const rows = stored().materials.filter(row => row.edition === 'standard');
  assert.equal(rows.length, 162);
  assert.deepEqual(rows.map(row => [row.id, row.projectId, row.spendFen]),
    bySpend.all().map(row => [row.material, row.project, row.fen]));
  assert.equal(calls.filter(row => row.path === paths.report).length, 14);
  assert.equal(calls.filter(row => row.path === paths.standard).length, 2);
  assert.equal(calls.filter(row => row.path === paths.reportConfig).length, 0);
});

test('智擎素材总数减少后仅同步许可可独立读取两页，先前任一页均不复用', async t => {
  for (const approved of [false, 1, Promise.resolve(true), true]) {
    const {state, db, bySpend, calls, read} = await materialFixture(t, 104, null);
    let claims = 0;
    state.plan = ['total'];
    const result = await read(() => {
      claims++;
      assert.equal(calls.filter(row => row.path === paths.audience).length, 2);
      assert.equal(calls.filter(row => row.path === paths.report).length, 6);
      db.exec('UPDATE materials SET fen=fen+900 WHERE position=0 OR position=101');
      return approved;
    });
    assert.equal(claims, 1);
    const allowed = approved === true;
    assert.equal(result.partial, !allowed);
    assert.deepEqual(state.pages, materialPages(allowed ? [1, 2, 1, 2] : [1, 2]));
    assert.deepEqual(state.totals, allowed ? [104, 102, 102, 102] : [104, 102]);
    const rows = result.materials.filter(row => row.edition === 'standard');
    assert.deepEqual(rows.map(row => [row.id, row.projectId, row.spendFen]),
      allowed ? bySpend.all().map(row => [row.material, row.project, row.fen]) : []);
    assert.equal(calls.filter(row => row.path === paths.report).length, allowed ? 8 : 6);
  }
});

test('智擎素材正常读取、兼容降级、单独重复和其他主题变化不申请复查', async t => {
  for (const [plan, otherChange, pages, partial] of [
    [[], false, 2, false], [[], true, 2, true], [['sort', 'total'], false, 3, true],
    [[null, 'duplicate'], false, 2, true], [['ownerOrder', 'ownerOrder'], false, 2, true],
    [[null, 'later40000'], false, 2, true], [[null, 'threePages'], false, 2, true],
  ]) {
    const {state, read} = await materialFixture(t, 104, null);
    state.plan = plan;
    state.otherChange = otherChange;
    let claims = 0;
    const result = await read(() => { claims++; return true; });
    assert.equal(claims, 0);
    assert.equal(result.partial, partial);
    assert.equal(state.pages.length, pages);
  }
});

test('智擎素材两页总数变化遇字段缺失、分页异常、归属错误或首轮其他缺口均不消耗许可', async t => {
  for (const fault of ['missingTotal', 'short', 'missingMetric', 'missingProject', 'unknownProject', 'account',
    'duplicate', 'taskFailure', 'otherPartial']) {
    const {state, read} = await materialFixture(t, 104, null);
    state.plan = ['total', fault];
    state.taskFailure = fault === 'taskFailure';
    state.otherPartial = fault === 'otherPartial';
    let claims = 0;
    const result = await read(() => { claims++; return true; });
    assert.equal(claims, 0, fault);
    assert.equal(result.partial, true, fault);
    assert.deepEqual(state.pages, materialPages([1, 2]));
    assert.equal(result.materials.some(row => row.edition === 'standard'), false);
  }
});

test('智擎素材复查中再变动、超出两页、指标和归属异常均丢弃整批，不切换排序或重试', async t => {
  for (const [first, second, extra] of [
    ['shrink', null, 2], ['threePages', null, 1], ['onePage', null, 1], ['sort', null, 1],
    [null, 'later40000', 2], [null, 'missingMetric', 2], [null, 'missingTotal', 2],
    [null, 'unknownProject', 2], [null, 'account', 2], [null, 'duplicate', 2], ['ownerOrder', 'ownerOrder', 2],
  ]) {
    const {state, calls, read} = await materialFixture(t, 104, null);
    state.plan = ['total', null, first, second];
    let claims = 0;
    const result = await read(() => { claims++; return true; });
    assert.equal(claims, 1);
    assert.equal(result.partial, true);
    assert.deepEqual(state.pages, materialPages(extra === 1 ? [1, 2, 1] : [1, 2, 1, 2]));
    assert.deepEqual(result.materials.map(row => row.edition), ['marketing']);
    assert.equal(calls.filter(row => row.path === paths.reportConfig).length, 0);
    assert.equal(calls.filter(row => row.path === paths.report).length, 6 + extra);
  }
});

test('智擎素材首轮及复查遇到限流和撤权立即传播原始错误', async t => {
  for (const fault of ['limit', 'revoked']) {
    for (const recheck of [false, true]) {
      const {state, read} = await materialFixture(t, 158, null);
      state.plan = recheck ? ['grow', null, null, fault] : [null, fault];
      let claims = 0;
      await assert.rejects(read(() => { claims++; return true; }), fault === 'limit' ?
        {kind: 'business', code: 40110, cooldownScope: 'report'} : {kind: 'http', code: 403});
      assert.equal(claims, Number(recheck));
      assert.deepEqual(state.pages, materialPages(recheck ? [1, 2, 1, 2] : [1, 2]));
      if (fault === 'revoked') await assert.rejects(read(), /未通过企业乙授权/u);
    }
  }
});

test('智擎素材相同值重复、排序逆转、归属错误及非兼容性故障都不回退重读', async t => {
  const {state, calls, read} = await materialFixture(t, 201, null);
  for (const [fault, pageCount] of [['duplicate', 3], ['ownerOrder', 3], ['idOrder', 3],
    ['account', 3], ['missingProject', 3], ['unknownProject', 3], ['later40000', 2], ['business', 1], ['http', 1]]) {
    state.fault = fault;
    state.pages.length = 0;
    const result = await read();
    assert.equal(result.partial, true, fault);
    assert.deepEqual(state.pages, Array.from({length: pageCount}, (_, i) => [true, 'cdp_project_id', true, i + 1]), fault);
    assert.deepEqual(result.materials.filter(row => row.edition === 'marketing').map(row => row.spendFen), [5]);
    const rows = result.materials.filter(row => row.edition === 'standard');
    assert.equal(rows.length, fault === 'unknownProject' ? 200 : 0, fault);
    assert.ok(rows.every(row => materialProjects.includes(row.projectId)));
  }
  assert.equal(calls.filter(row => row.path === paths.reportConfig).length, 0);
});

test('智擎素材仅在首屏业务码 40000 后按原消耗排序、支付指标及归属维度依次兼容', async t => {
  const {state, calls, read} = await materialFixture(t, 104, null);
  const preferred = 'cdp_project_id';
  const ordered = [true, preferred, true, 1];
  const cost = [false, preferred, true, 1];
  const reduced = [false, preferred, false, 1];
  for (const [fault, requests, partial] of [
    ['sort', [ordered, cost, [false, preferred, true, 2]], false],
    ['payment', [ordered, cost, reduced, [false, preferred, false, 2]], true],
    ['dimension', [ordered, cost, reduced, [false, 'project_id', true, 1], [false, 'project_id', true, 2]], false],
    ['fallbackDuplicate', [ordered, cost, [false, preferred, true, 2]], true],
  ]) {
    state.fault = fault;
    state.pages.length = 0;
    const before = calls.length;
    const result = await read();
    assert.equal(result.partial, partial, fault);
    assert.deepEqual(state.pages, requests, fault);
    assert.equal(calls.slice(before).filter(row => row.path === paths.reportConfig).length, Number(fault === 'dimension'));
    const rows = result.materials.filter(row => row.edition === 'standard');
    assert.equal(rows.length, fault === 'fallbackDuplicate' ? 0 : 104);
    assert.ok(rows.every(row => materialProjects.includes(row.projectId) && row.paid === (fault === 'payment' ? null : 1)));
  }
});

test('智擎素材第二页限流后停止，冷却期不重发，恢复后新一轮从第一页读取，撤权不回退', async t => {
  const throttle = createOceanThrottle({concurrency: 6, pathIntervalMs: 5, reportIntervalMs: 15,
    accountIntervalMs: 20, waitMs: 2000, queueLimit: 16});
  const {state, calls, read} = await materialFixture(t, 126, throttle);
  const pages = [1, 2].map(page => [true, 'cdp_project_id', true, page]);
  state.fault = 'limit';
  await assert.rejects(read(), {kind: 'business', code: 40110, cooldownScope: 'report'});
  assert.deepEqual(state.pages, pages);
  state.fault = null;
  const count = calls.filter(row => row.path === paths.report).length;
  await assert.rejects(read(), {kind: 'cooldown', cooldownScope: 'report'});
  assert.equal(calls.filter(row => row.path === paths.report).length, count);
  await delay(1030);
  assert.deepEqual(state.pages, pages);
  const complete = await read();
  assert.equal(complete.partial, false);
  assert.equal(complete.materials.filter(row => row.edition === 'standard').length, 126);
  assert.deepEqual(state.pages, [...pages, ...pages]);
  state.fault = 'revoked';
  await assert.rejects(read(), {kind: 'http', code: 403});
  await assert.rejects(read(), /未通过企业乙授权/u);
  assert.deepEqual(state.pages, [...pages, ...pages, pages[0]]);
  assert.equal(calls.filter(row => row.path === paths.reportConfig).length, 0);
});

test('自定义报表以每页 100 行读取 201 条单元和素材，标准版单元列表保持 20，分页异常不产生有效零', async t => {
  const parent = '9223372036854775000';
  const ids = Array.from({length: 201}, (_, index) => String(9100000000000000000n + BigInt(index)));
  const promotions = ids.map(id => ({promotion_id: raw(id), project_id: raw(parent), opt_status: 'ENABLE'}));
  const reports = ids.map((id, i) => ({
    dimensions: {cdp_promotion_id: raw(id)},
    metrics: {stat_cost: raw(String(i + 1) + '.01'), show_cnt: 10, click_cnt: 5, convert_cnt: 3, game_pay_count: 1},
  }));
  const materials = reports.map(({dimensions, metrics}, i) => ({
    dimensions: {...dimensions, material_id: raw(String(9200000000000000000n + BigInt(i)))}, metrics,
  }));
  let failure;
  const {get, calls} = await local(t, (path, params, response) => {
    const directory = directoryRoutes(path, params, [account]);
    if (directory) return apiResult(response, directory);
    assert.equal(params.get('advertiser_id'), account);
    if (path === paths.report) {
      assert.equal(params.get('page_size'), '100');
      const topic = params.get('data_topic');
      const rows = {BASIC_DATA: reports, MATERIAL_DATA: materials, STD_BASIC_DATA: [], STD_MATERIAL_DATA: []}[topic];
      const data = page(params, rows, 'rows');
      if (topic === 'BASIC_DATA') {
        if (failure === 'short' && data.page_info.page === 2) data.rows.pop();
        if (failure === 'change' && data.page_info.page === 2) data.page_info.total_number++;
        if (failure === 'size') data.page_info.page_size = 20;
        if (failure === 'depth') Object.assign(data.page_info, {total_page: 1001, total_number: 100001});
      }
      return apiResult(response, data);
    }
    assert.equal(params.get('page_size'), path === paths.marketing ? '20' : '100');
    const lists = new Map([[paths.standard, []], [paths.parents, [{project_id: raw(parent), opt_status: 'ENABLE'}]],
      [paths.marketing, promotions]]);
    apiResult(response, page(params, lists.get(path)));
  });
  const ocean = createOcean({get});
  const result = await ocean.detail(account, day);
  assert.equal(result.partial, false);
  assert.deepEqual(result.marketing.map(row => row.id), ids);
  assert.deepEqual(result.materials.map(row => row.adId), ids);
  for (const rows of [result.marketing, result.materials]) {
    assert.deepEqual(rows.map(row => row.spendFen), ids.map((_, i) => (i + 1) * 100 + 1));
  }
  assert.equal(calls.filter(call => call.path === paths.marketing).length, 11);
  const pages = topic => calls.filter(call => call.path === paths.report && call.params.get('data_topic') === topic)
    .map(call => call.params.get('page'));
  assert.deepEqual(pages('BASIC_DATA'), ['1', '2', '3']);
  assert.deepEqual(pages('MATERIAL_DATA'), ['1', '2', '3']);
  for (failure of ['short', 'change', 'size', 'depth']) {
    calls.length = 0;
    const partial = await ocean.detail(account, day);
    assert.equal(partial.partial, true);
    assert.deepEqual(partial.marketing.map(row => row.id), ids);
    assert.ok(partial.marketing.every(row => row.spendFen === null && row.paid === null));
    assert.deepEqual(pages('BASIC_DATA'), ['short', 'change'].includes(failure) ? ['1', '2'] : ['1']);
  }
});
