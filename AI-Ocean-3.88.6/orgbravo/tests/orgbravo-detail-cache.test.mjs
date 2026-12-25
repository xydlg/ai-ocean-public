import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer as createHttpServer} from 'node:http';
import {createServer as createSocketServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {createOcean} from '../src/orgbravo/ocean.mjs';
import {OceanAccessError, OceanAwemeChangeError, OceanDeadlineError, oceanPaths as paths} from '../src/orgbravo/ocean-data.mjs';
import {detailIssues} from '../src/orgbravo/ocean-detail-cache.mjs';
import {OceanRateLimitError, createOceanThrottle} from '../src/orgbravo/ocean-throttle.mjs';
import {createOceanTransport, createOrgbravoReadThrottle} from '../src/orgbravo/ocean-transport.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';

const day = '2026-12-14';
const start = Date.parse(day + 'T12:00:00+08:00');
const {accountId, host: {awemeId}} = demoAccounts[1];
const full = [paths.standard, paths.marketing, paths.parents, paths.audience, paths.tools,
  'STD_BASIC_DATA', 'STD_BASIC_DATA', 'BASIC_DATA', 'MATERIAL_DATA', 'STD_MATERIAL_DATA'].sort();
const stats = ['BASIC_DATA', 'STD_BASIC_DATA', 'STD_BASIC_DATA'];
const policy = seconds => ({at: start + seconds * 1000, scope: '场次一', force: false});
const key = (path, params) => path === paths.report ? params.data_topic : path;

async function openDemo(t) {
  let at = start;
  const calls = [];
  const demo = await startDemoSources({now: () => at, openedAt: start,
    observe(path, params) { calls.push(key(path, params)); }});
  t.after(demo.close);
  const {ocean} = demo;
  await ocean.directory();
  await ocean.awemes(accountId);
  calls.length = 0;
  function read(seconds, fields) {
    at = policy(seconds).at;
    return ocean.detail(accountId, day, undefined, undefined, [awemeId], {...policy(seconds), ...fields});
  }
  return {ocean, read, take: () => calls.splice(0).sort()};
}

test('同场每轮只更新三份核心报表，成功清单、任务和素材分别到期，沿用原时间且不共享可变对象', async t => {
  const {read, take, ocean} = await openDemo(t);
  const first = await read(0);
  assert.equal(first.partial, false);
  assert.deepEqual(first.issues, []);
  assert.deepEqual(take(), full);
  assert.equal(first.settingsAt, start);
  assert.equal(first.materialsAt, start);
  const materials = structuredClone(first.materials);
  first.materials[0].spendFen = 0;
  first.tasks[0].audience.ages.length = 0;
  await ocean.directory();
  take();
  const second = await read(60);
  assert.deepEqual(take(), stats);
  for (const kind of ['standard', 'marketing', 'tasks']) assert.ok(second[kind][0].spendFen > first[kind][0].spendFen);
  assert.deepEqual(second.materials, materials);
  assert.deepEqual(second.tasks[0].audience.ages, ['AGE_25_34']);
  assert.equal(second.settingsAt, start);
  assert.equal(second.materialsAt, start);
  assert.equal((await read(180)).settingsAt, start);
  assert.deepEqual(take(), [...stats, paths.tools, paths.audience].sort());
  const refreshed = await read(240);
  assert.deepEqual(take(), full.filter(item => item !== paths.tools && item !== paths.audience));
  assert.equal(refreshed.settingsAt, start + 180_000);
  assert.equal(refreshed.materialsAt, start + 240_000);
  assert.notDeepEqual(refreshed.materials, materials);
  const forced = await read(241, {force: true});
  assert.deepEqual(take(), full);
  assert.equal(forced.settingsAt, start + 241_000);
  assert.equal(forced.materialsAt, forced.settingsAt);
});

test('裸读、未提供在播号、调控回读各自直连，跨户、改选、换日、时钟回退和取消均隔离缓存', async t => {
  const {read, take, ocean} = await openDemo(t);
  const detail = await read(0);
  take();
  for (const args of [[], [undefined, undefined, [awemeId]], [undefined, undefined, undefined, policy(1)]]) {
    const raw = await ocean.detail(accountId, day, ...args);
    assert.deepEqual(take(), full);
    assert.equal(Object.hasOwn(raw, 'settingsAt'), false);
  }
  const id = detail.standard[0].id;
  const target = {edition: 'standard', accountId, id, projectId: id, awemeId};
  for (let index = 0; index < 2; index++) {
    const independent = await ocean.controlDetail(accountId, day, target, AbortSignal.timeout(3_000));
    assert.deepEqual(take(), [paths.standard, paths.audience].sort());
    assert.equal(independent.standard[0].spendFen, null);
    assert.equal(independent.settingsAt, undefined);
  }
  await assert.rejects(ocean.detail(accountId, day, undefined, AbortSignal.abort(), [awemeId], policy(1)), OceanDeadlineError);
  await assert.rejects(read(1, {force: 'false'}), TypeError);
  assert.deepEqual(take(), []);
  const other = await ocean.detail(demoAccounts[0].accountId, day, undefined, undefined, [awemeId], policy(1));
  assert.notEqual(other.standard[0].id, id);
  assert.deepEqual(take(), full);
  await read(60);
  assert.deepEqual(take(), stats);
  for (const [seconds, scope] of [[61, '场次二'], [62, '场次一'], [10, '场次一']]) {
    assert.equal((await read(seconds, {scope})).settingsAt, start + seconds * 1000);
    assert.deepEqual(take(), full);
  }
  await ocean.detail(accountId, '2026-12-15', undefined, undefined, [awemeId], policy(65));
  assert.deepEqual(take(), full);
});

test('手选只在目录内按号查房和明细，不扩充真实关联缓存，重新核对关联后旧策略失效', async t => {
  const {ocean, take} = await openDemo(t);
  const account = demoAccounts[1], original = account.host;
  const other = demoAccounts[2].host;
  const manualAwemeIds = new Set([other.awemeId]);
  const selection = {...policy(1), awemeIds: [awemeId], manualAwemeIds};
  const read = options => ocean.detail(accountId, day, undefined, undefined, [other.awemeId], options);
  const rooms = id => ocean.rooms(id, [other.awemeId], day, undefined, undefined, manualAwemeIds);
  await assert.rejects(rooms('999102000000000004'), OceanAccessError);
  await assert.rejects(ocean.detail('999102000000000004', day, undefined, undefined, [other.awemeId], selection), OceanAccessError);
  await assert.rejects(ocean.rooms(accountId, [other.awemeId], day, undefined, undefined, [other.awemeId]), TypeError);
  await assert.rejects(read({...selection, awemeIds: undefined}), TypeError);
  await assert.rejects(read({...selection, manualAwemeIds: new Set([''])}), TypeError);
  await assert.rejects(read({...selection, manualAwemeIds: new Set([awemeId])}), OceanAwemeChangeError);
  await assert.rejects(read({...selection, awemeIds: [awemeId, other.awemeId]}), OceanAwemeChangeError);
  assert.deepEqual(take(), []);
  assert.deepEqual(await rooms(accountId), []);
  assert.deepEqual(take(), [paths.rooms]);
  account.host = other;
  try {
    const rows = await rooms(accountId);
    assert.deepEqual(rows.map(row => [row.roomId, row.awemeId]), [[other.roomId, other.awemeId]]);
    const detail = await read(selection);
    assert.deepEqual(take(), [...full, paths.rooms].sort());
    assert.deepEqual(detail.standard.map(row => row.awemeId), [other.awemeId]);
    assert.deepEqual(detail.marketing.map(row => row.awemeId), [other.awemeId]);
    assert.equal(detail.tasks.length, 1);
    assert.equal(detail.partial, false);
    await assert.rejects(read({...selection, manualAwemeIds: undefined}), OceanAwemeChangeError);
    assert.deepEqual(await ocean.awemes(accountId), [{awemeId: other.awemeId, name: other.name}]);
    await assert.rejects(read(selection), OceanAwemeChangeError);
    assert.deepEqual(take(), [paths.awemes]);
    assert.equal((await read({...selection, awemeIds: [other.awemeId]})).partial, false);
    assert.deepEqual(take(), full);
  } finally {
    account.host = original;
  }
});

async function platform(t, throttle) {
  const dir = await mkdtemp(join(tmpdir(), 'td-layers-'));
  const socketPath = join(dir, 'read.sock');
  const token = randomUUID();
  const backend = await startDemoSources({now: () => start, openedAt: start});
  const state = {calls: [], totals: [], errors: new Map(), holds: new Map()};
  const failures = [];
  const broker = createSocketServer(socket => {
    socket.once('error', error => {
      if (error.code !== 'EPIPE' || !state.directReadRejected) failures.push(error);
    });
    socket.end(JSON.stringify({app_id: orgbravoAppId, access_token: token, access_token_expires_at: Date.now() + 30_000}));
  });
  const server = createHttpServer(async (request, response) => {
    try {
      assert.equal(request.method, 'GET');
      const url = new URL(request.url, 'http://127.0.0.1');
      const path = url.pathname.slice('/open_api/'.length);
      const params = Object.fromEntries(url.searchParams);
      assert.equal(path === paths.grants ? params.access_token : request.headers['access-token'], token);
      delete params.access_token;
      for (const name of ['page', 'page_size', 'page_info', 'dimensions']) {
        if (params[name] !== undefined) params[name] = JSON.parse(params[name]);
      }
      const source = key(path, params);
      state.calls.push(source);
      const failure = params.dimensions?.includes('audience_adjustment_id') && state.taskLimit || state.errors.get(source);
      if (failure === 403 || failure === 429) return response.writeHead(failure).end();
      if (failure) return response.end(JSON.stringify({code: failure}));
      const foreign = demoAccounts[0].accountId;
      if (path === paths.reportConfig && state.config) {
        const dimensions = [{field: 'material_id'}, {field: 'project_id'}];
        const data = {list: [{data_topic: 'STD_MATERIAL_DATA', dimensions}]};
        const owner = {header: data, topic: data.list[0], dimension: dimensions[1]};
        owner[state.config].advertiser_id = foreign;
        return response.end(JSON.stringify({code: 0, data}));
      }
      const target = new URL('/' + path, backend.url);
      assert.equal(target.origin, backend.url);
      const enlarged = source === 'STD_MATERIAL_DATA' && state.totals.length > 0;
      target.searchParams.set('params', JSON.stringify(enlarged ? {...params, page: 1} : params));
      const result = await fetch(target, {redirect: 'error', signal: AbortSignal.timeout(3_000)});
      assert.equal(result.status, 200);
      const data = await result.json();
      const gate = state.holds.get(source);
      if (gate) {
        gate.entered.resolve();
        await gate.release.promise;
      }
      if (state.newTask) {
        if (path === paths.audience) data.list[0].schedule_id = state.newTask;
        if (params.dimensions?.includes('audience_adjustment_id')) {
          data.rows[0].dimensions.audience_adjustment_id = state.newTask;
        }
      }
      if (state.newUnit) {
        if (path === paths.marketing) data.list[0].promotion_id = state.newUnit;
        if (params.dimensions?.includes('cdp_promotion_id')) data.rows[0].dimensions.cdp_promotion_id = state.newUnit;
      }
      if (state.parentConflict && path === paths.parents) data.list[0].native_setting.aweme_id = 'another_owner';
      if (state.taskConflict && path === paths.audience) data.list[0].aweme_id = 'another_owner';
      if (state.noOwner && [paths.parents, paths.marketing, paths.standard].includes(path)) {
        delete data.list[0].native_setting;
      }
      if (path === paths.tools && state.missingTool) data.project_adjust_info.length = 0;
      if (enlarged) {
        const total = state.totals.shift();
        const {page, page_size: size} = params;
        assert.equal(size, 100);
        const offset = (page - 1) * size;
        const sample = data.rows[0];
        data.rows = Array.from({length: Math.min(size, total - offset)}, (_, index) => ({...sample,
          dimensions: {...sample.dimensions, material_id: String(9100000000000000000n + BigInt(offset + index))}}));
        if (state.duplicate) data.rows[1] = data.rows[0];
        if (state.repeated) data.rows[2] = data.rows[0];
        if (state.reverse) [data.rows[1], data.rows[0]] = [data.rows[0], data.rows[1]];
        if (state.foreign) data.rows[0].dimensions.advertiser_id = foreign;
        if (state.header) data.advertiser_id = foreign;
        if (state.row || state.recheck && !state.totals.length) data.rows[0].advertiser_id = foreign;
        Object.assign(data.page_info, {page, total_page: Math.ceil(total / size), total_number: total});
      }
      response.end(JSON.stringify({code: 0, data}));
    } catch (error) {
      failures.push(error);
      response.writeHead(500).end();
    }
  });
  t.after(async () => {
    for (const gate of state.holds.values()) gate.release.resolve();
    server.closeAllConnections();
    await Promise.all([server, broker].map(service => new Promise(resolve => service.close(resolve))));
    await backend.close();
    await rm(dir, {recursive: true, force: true});
    assert.deepEqual(failures, []);
  });
  server.listen(0, '127.0.0.1');
  broker.listen(socketPath);
  await Promise.all([once(server, 'listening'), once(broker, 'listening')]);
  const get = createOceanTransport({socketPath, appId: orgbravoAppId, apiTimeoutMs: 4_000, grantTimeoutMs: 1_000, throttle,
    root: 'http://127.0.0.1:' + server.address().port + '/open_api/', maxResponseBytes: 2 ** 20});
  const ocean = createOcean({get});
  await ocean.directory();
  state.calls.length = 0;
  function hold(source) {
    const gate = {entered: Promise.withResolvers(), release: Promise.withResolvers()};
    state.holds.set(source, gate);
    return gate;
  }
  return {state, ocean, hold, get, take: () => state.calls.splice(0),
    read: (seconds, force, claim, signal) => ocean.detail(accountId, day, claim, signal, [awemeId], {...policy(seconds), force})};
}

test('最低可用分钟配额下，首次采集和无缓存直读均按真实间隔读齐三份核心报表与两版素材',
  {timeout: 30_000}, async t => {
    await Promise.all(['qpm', 'accountQpm'].map(async field => {
      const throttle = createOrgbravoReadThrottle({[paths.report]: {[field]: 16}});
      const {ocean, read, take} = await platform(t, throttle);
      const before = performance.now();
      const detail = field === 'qpm' ? await read(0, false) : await ocean.detail(accountId, day);
      assert.ok(performance.now() - before >= 4 * 5455);
      assert.equal(detail.partial, false);
      assert.deepEqual(take().sort(), full);
      assert.equal(ocean.readStats().paths[paths.report].requests, 5);
    }));
  });

test('受众接口 51010 与调控配置缺行均保留缺口，恢复时只补缺项，日报出现新任务、新单元时独立复读', async t => {
  const {state, read, take} = await platform(t);
  state.errors.set(paths.audience, 51010);
  const incomplete = await read(0, false);
  assert.equal(incomplete.partial, true);
  assert.deepEqual(incomplete.issues, ['tasksList', 'tasksOwner']);
  assert.equal(incomplete.tasks[0].enabled, null);
  assert.ok(incomplete.tasks[0].spendFen > 0);
  take();
  state.errors.clear();
  assert.equal((await read(60, false)).partial, false);
  assert.deepEqual(take().sort(), [...stats, paths.audience].sort());
  state.newTask = '9223372036854775801';
  assert.equal((await read(65, false)).tasks[0].id, state.newTask);
  assert.deepEqual(take().sort(), [...stats, paths.tools, paths.audience].sort());
  state.newUnit = '9223372036854775802';
  const unit = await read(70, false);
  assert.equal(unit.partial, false);
  assert.equal(unit.marketing[0].id, state.newUnit);
  assert.equal(unit.materials.at(-1).adId, state.newUnit);
  assert.deepEqual(take().sort(), [...stats, paths.marketing, paths.parents, 'MATERIAL_DATA'].sort());
  state.missingTool = true;
  assert.deepEqual((await read(75, true)).issues, ['tasksTools']);
  take();
  state.missingTool = false;
  assert.equal((await read(80, false)).partial, false);
  assert.deepEqual(take().sort(), [...stats, paths.tools].sort());
  state.errors.set('STD_BASIC_DATA', 50000);
  const failed = await read(85, false);
  assert.deepEqual(failed.issues, ['standardReport', 'tasksReport']);
  assert.equal(failed.standard[0].spendFen, null);
  assert.equal(failed.tasks[0].spendFen, null);
});

test('单元与父项目、溢价任务与父项目显式抖音号冲突时不发布且不缓存，缺声明沿用唯一授权', async t => {
  const {state, read, take, ocean} = await platform(t);
  await ocean.awemes(accountId);
  state.parentConflict = state.taskConflict = true;
  const partial = await read(0, false);
  assert.equal(partial.partial, true);
  assert.ok(partial.issues.includes('marketingOwner'));
  assert.ok(partial.issues.includes('tasksOwner'));
  assert.deepEqual(partial.tasks, []);
  assert.deepEqual(partial.marketing, []);
  assert.deepEqual(partial.materials.map(row => row.edition), ['standard']);
  take();
  state.parentConflict = state.taskConflict = false;
  const restored = await read(60, false);
  assert.equal(restored.partial, false);
  assert.equal(restored.tasks.length, 1);
  assert.equal(restored.marketing.length, 1);
  assert.deepEqual(take().sort(), [...stats, paths.parents, paths.marketing, paths.audience, 'MATERIAL_DATA'].sort());
  state.noOwner = true;
  const single = await read(120, true);
  assert.equal(single.partial, false);
  assert.equal(single.tasks.length, 1);
  assert.equal(single.marketing.length, 1);
  assert.equal(single.standard[0].awemeId, null);
});

test('同户有未关联的手选号时，无归属项目保留原始缺口，不按唯一授权号读取任务', async t => {
  const {state, ocean, take} = await platform(t);
  state.noOwner = true;
  const extra = demoAccounts[2].host.awemeId;
  const read = manualAwemeIds => ocean.detail(accountId, day, undefined, undefined, [awemeId],
    {...policy(0), awemeIds: [awemeId], manualAwemeIds});
  const detail = await read(new Set([extra]));
  assert.equal(detail.standard[0].awemeId, null);
  assert.equal(detail.marketing[0].awemeId, null);
  assert.ok(detail.standard[0].spendFen > 0 && detail.marketing[0].spendFen > 0);
  assert.deepEqual(detail.tasks, []);
  assert.ok(!take().includes(paths.audience));
  assert.deepEqual((await read(new Set([awemeId]))).tasks, []);
  assert.ok(!take().includes(paths.audience));
  const linked = await read(undefined);
  assert.equal(linked.tasks.length, 1);
  assert.ok(take().includes(paths.audience));
});

test('素材限流仅在核心齐备时返回原始退避信息，不复用强刷前旧素材；核心限流和撤权始终抛出', async t => {
  const {state, read, take, ocean} = await platform(t);
  await read(0, false);
  take();
  for (const code of [40130, 40110, 429]) {
    state.errors.set('STD_MATERIAL_DATA', code);
    const partial = await read(60, true);
    assert.ok(partial.materialLimit instanceof OceanRateLimitError);
    assert.equal(partial.materialLimit.code, code);
    assert.equal(partial.partial, true);
    assert.deepEqual(partial.issues, ['materialsStandard', 'materialsLimit']);
    assert.deepEqual(partial.materials.map(row => row.edition), ['marketing']);
    assert.ok(partial.standard[0].spendFen > 0);
    assert.equal(take().at(-1), 'STD_MATERIAL_DATA');
    state.errors.clear();
    assert.equal((await read(65, false)).partial, false);
    assert.deepEqual(take().sort(), [...stats, 'STD_MATERIAL_DATA'].sort());
  }
  state.errors.set('BASIC_DATA', 40130);
  await assert.rejects(read(70, false), {code: 40130, cooldownScope: 'reportAccount'});
  state.errors.clear();
  state.errors.set('STD_MATERIAL_DATA', 403);
  await assert.rejects(read(75, true), OceanAccessError);
  await assert.rejects(read(76, false), OceanAccessError);
  state.errors.clear();
  await ocean.directory();
  take();
  assert.equal((await read(80, false)).settingsAt, start + 80_000);
  assert.deepEqual(take().sort(), full);
});

test('受众报表仅在两版基础指标之后采集，受限时保留基础指标、停止发报表并阻断完整性判定', async t => {
  const {state, read, take, ocean} = await platform(t);
  for (const code of [40130, 40110, 429]) {
    state.taskLimit = code;
    const result = await read(0, true);
    assert.ok(result.taskLimit instanceof OceanRateLimitError);
    assert.equal(result.taskLimit.code, code);
    assert.equal(result.materialLimit, undefined);
    assert.equal(result.partial, true);
    assert.ok(result.issues.includes('tasksReport'));
    assert.ok(result.issues.includes('materialsStandard') && result.issues.includes('materialsMarketing'));
    assert.equal(result.materialsAt, null);
    assert.equal(result.settingsAt, start);
    assert.ok(result.standard[0].spendFen > 0 && result.marketing[0].spendFen > 0);
    if (code !== 429) assert.equal(result.tasks[0].spendFen, null);
    const reports = take().filter(source => source.includes('DATA'));
    assert.deepEqual(reports.slice(0, 2).sort(), ['BASIC_DATA', 'STD_BASIC_DATA']);
    assert.deepEqual(reports.slice(2), ['STD_BASIC_DATA']);
    state.taskLimit = null;
    assert.equal((await read(45, false)).partial, false);
    take();
  }
  state.taskLimit = 40130;
  await assert.rejects(ocean.detail(accountId, day), {code: 40130});
  state.directReadRejected = true;
  state.taskLimit = 403;
  await assert.rejects(read(90, false), OceanAccessError);
  take();
  await assert.rejects(read(91, false), OceanAccessError);
  assert.deepEqual(take(), []);
});

test('局部素材排队超时不抹去已读取的核心指标，外部取消仍终止整轮', async t => {
  const throttle = createOceanThrottle({concurrency: 6, pathIntervalMs: 5, waitMs: 500, queueLimit: 32});
  const {read, get, hold} = await platform(t, throttle);
  const task = hold(paths.audience);
  const pending = read(0, true);
  await task.entered.promise;
  const material = hold('MATERIAL_DATA');
  const busy = get(paths.report, {advertiser_id: accountId, page: 1, page_size: 100, data_topic: 'MATERIAL_DATA',
    start_time: day + ' 00:00:00', dimensions: ['material_id', 'cdp_promotion_id']});
  await material.entered.promise;
  task.release.resolve();
  const result = await pending;
  assert.deepEqual(result.issues, ['materialsStandard', 'materialsMarketing']);
  assert.equal(result.materialsAt, null);
  assert.equal(result.partial, true);
  assert.ok(result.standard[0].spendFen > 0);
  material.release.resolve();
  await busy;
  const next = hold('MATERIAL_DATA'), controller = new AbortController();
  const aborted = assert.rejects(read(10, true, undefined, controller.signal), OceanDeadlineError);
  await next.entered.promise;
  controller.abort();
  next.release.resolve();
  await aborted;
  assert.equal((await read(20, false)).settingsAt, start + 20_000);
});

test('素材跨页总量变化只复查一次且两页全部重读，缺页不入缓存，重复、错序和跨户分别标识', async t => {
  const {state, read, take} = await platform(t);
  state.totals.push(158, 160);
  const first = await read(0, false);
  assert.deepEqual(first.issues, ['materialsStandard', 'materialsChanged']);
  assert.deepEqual(first.materials.map(row => row.edition), ['marketing']);
  take();
  state.totals.push(160, 162, 162, 162);
  let claims = 0;
  const complete = await read(60, false, () => ++claims === 1);
  assert.equal(claims, 1);
  assert.equal(complete.partial, false);
  assert.equal(complete.materialsAt, start);
  assert.equal(complete.materials.length, 163);
  assert.deepEqual(take().sort(), [...stats, ...Array(4).fill('STD_MATERIAL_DATA')].sort());
  assert.equal((await read(120, false)).materials.length, 163);
  assert.deepEqual(take().sort(), stats);
  for (const [field, expected] of [['duplicate', ['materialsDuplicate', 'standardOwner']],
    ['repeated', ['materialsDuplicate', 'standardOwner']],
    ['reverse', ['materialsOrder']], ['foreign', ['standardOwner']], ['header', ['standardOwner']], ['row', ['standardOwner']]]) {
    state[field] = true;
    state.totals.push(10);
    const broken = await read(180, true);
    assert.equal(broken.partial, true);
    assert.deepEqual(broken.issues, ['materialsStandard', ...expected]);
    assert.ok(broken.issues.every(issue => detailIssues.includes(issue)));
    assert.deepEqual(broken.materials.map(row => row.edition), ['marketing']);
    state[field] = false;
  }
});

test('素材配置、配置维度或两页复查混入他户时标记归属失败，不当成普通素材缺失', async t => {
  const {state, read} = await platform(t);
  state.errors.set('STD_MATERIAL_DATA', 40000);
  for (const field of ['header', 'topic', 'dimension']) {
    state.config = field;
    const result = await read(0, true);
    assert.deepEqual(result.issues, ['materialsStandard', 'standardOwner']);
  }
  state.errors.clear();
  state.recheck = true;
  state.totals.push(160, 162, 162, 162);
  const result = await read(60, true, () => true);
  assert.equal(result.partial, true);
  assert.ok(result.issues.includes('standardOwner'));
  assert.deepEqual(result.materials.map(row => row.edition), ['marketing']);
});
