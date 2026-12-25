import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {createDataReads} from '../src/distribution/reads.mjs';

const alpha = {company: 'orgalpha', accountId: '100000000000000001'};
const beta = {company: 'orgbravo', accountId: '100000000000000002'};
const gamma = {company: 'orgalpha', accountId: '100000000000000003'};
const absent = {company: 'orgbravo', accountId: '100000000000000004'};
const anchorId = '200000000000000001';
const roomId = '300000000000000001';
const nickname = '合成直播间';
const date = '2026-12-09';
const startingAt = Date.parse(date + 'T15:00:00+08:00');
const refreshId = '00000000-0000-4000-8000-000000000001';
const key = ({company, accountId}) => `${company}/${accountId}`;

function todayReceipt({company, accountId}, observedAt, live = true) {
  return {
    snapshot: {version: 1, company, accountId, observedAt, status: 'ok',
      identities: live ? [{handle: 'synthetic_host', anchorId}] : [],
      rooms: live ? [{handle: null, anchorId, roomId, state: 'LIVING', startedAt: observedAt - 10_000, endedAt: null}] : []},
    names: live ? [{anchorId, nickname}] : [],
  };
}

function fixture(t, options = {}) {
  const started = performance.now();
  let offset = 0;
  const clock = () => startingAt + Math.trunc(performance.now() - started) + offset;
  const directory = {accounts: [alpha, beta, gamma], errors: {}, authoritativeCompanies: ['orgalpha', 'orgbravo'],
    conflictingAccountIds: []};
  const calls = {list: 0, access: [], rooms: [], today: [], directory: []};
  const sources = {
    async listAccounts({includeAuthorization = false} = {}) {
      calls.list++;
      const {accounts, errors, ...authorization} = structuredClone(directory);
      return {accounts: accounts.map(scope => ({...scope, name: '合成企业目录户'})), errors,
        ...(includeAuthorization && authorization)};
    },
    async checkAccess(scope) { calls.access.push(key(scope)); return !options.denied?.has(key(scope)); },
  };
  const reads = createDataReads({sources, clock, maxConcurrent: 2,
    async readRooms(scope) {
      calls.rooms.push(key(scope));
      return todayReceipt(scope, clock()).snapshot;
    },
    async readTodayRooms(scope) {
      calls.today.push(key(scope));
      const observedAt = clock();
      return options.today ? options.today(scope, observedAt) : todayReceipt(scope, observedAt, key(scope) === key(alpha));
    },
    async readDirectory(scope) {
      calls.directory.push(key(scope));
      return {version: 1, company: scope.company, accountId: scope.accountId, observedAt: clock(), status: 'ok',
        identities: [{handle: 'synthetic_directory', nickname: null}]};
    },
  });
  t.after(() => reads.close());
  return {handle: (operation, input) => reads.handle(operation, input, AbortSignal.timeout(5000)), calls, directory,
    advance: seconds => { offset += seconds * 1000; }};
}

async function until(read, ready) {
  const deadline = performance.now() + 3500;
  do {
    const result = await read();
    if (ready(result)) return result;
    await delay(10);
  } while (performance.now() < deadline);
  assert.fail('批量读取未在测试时限内取得预期回执');
}

test('今日场次按需读取授权户，保留直播间和昵称，不读取未请求户', async t => {
  const env = fixture(t);
  const wrongCompany = {...gamma, company: 'orgbravo'};
  await delay(25);
  assert.equal(env.calls.list, 0);
  assert.deepEqual([env.calls.rooms, env.calls.today, env.calls.directory], [[], [], []]);

  const input = {accounts: [alpha, beta, wrongCompany, absent]};
  const result = await until(() => env.handle('today', input), value => value.pending === 0);
  assert.equal(result.total, 4);
  assert.equal(result.failed, 2);
  assert.deepEqual(result.snapshots.map(row => [key(row), row.status, row.rooms.length]).sort(),
    [[key(alpha), 'ok', 1], [key(beta), 'ok', 0]].sort());
  assert.equal(result.snapshots.find(row => key(row) === key(alpha)).rooms[0].roomId, roomId);
  assert.deepEqual(result.names, [{...alpha, anchorId, nickname}]);
  const companyResult = await until(() => env.handle('company-today', {company: alpha.company, accounts: [alpha]}),
    value => value.pending === 0);
  assert.equal(companyResult.total, 1);
  assert.equal(companyResult.failed, 0);
  assert.deepEqual(companyResult.snapshots.map(key), [key(alpha)]);
  assert.deepEqual(companyResult.names, [{...alpha, anchorId, nickname}]);

  env.advance(6 * 60 * 60);
  const callsAfterRequest = [...env.calls.today];
  await delay(40);
  assert.deepEqual(env.calls.today, callsAfterRequest);
  assert.deepEqual([...new Set(env.calls.today)].sort(), [key(alpha), key(beta)].sort());
  assert.deepEqual([env.calls.rooms, env.calls.directory], [[], []]);
});

test('今日场次丢弃从官方读入口返回的错企业回执及关联昵称', async t => {
  const env = fixture(t, {today: (scope, at) => todayReceipt({...scope, company: beta.company}, at)});
  const result = await until(() => env.handle('today', {accounts: [alpha]}), value => value.pending === 0);
  assert.deepEqual(result, {snapshots: [], names: [], pending: 0, failed: 1, total: 1});
  assert.deepEqual(env.calls.today, [key(alpha)]);
});

test('概览在相同授权范围内保持代际，撤权后不返回已缓存的房间', async t => {
  const env = fixture(t);
  const read = (accounts, priorityAccountIds) => env.handle('overview', {company: alpha.company, accounts,
    ...(priorityAccountIds && {priorityAccountIds})});
  const complete = await until(() => read([alpha, gamma]), value => value.sources.length === 1 &&
    value.accounts.every(row => row.status === 'ready'));
  assert.equal(complete.company, alpha.company);
  assert.equal(complete.date, date);
  assert.ok(complete.authorizationGeneration);
  assert.equal(complete.sources[0].roomId, roomId);
  assert.equal(complete.sources[0].nickname, nickname);

  const same = await read([gamma, alpha], [alpha.accountId]);
  assert.equal(same.authorizationGeneration, complete.authorizationGeneration);
  assert.equal(same.sources[0].roomId, roomId);
  env.directory.accounts = [beta, gamma];
  env.advance(61);
  const revoked = await until(() => read([alpha, gamma]), value =>
    value.accounts.find(row => row.accountId === alpha.accountId)?.status === 'denied');
  assert.notEqual(revoked.authorizationGeneration, complete.authorizationGeneration);
  assert.deepEqual(revoked.sources, []);
});

test('333 户混合概览只调度一次，保留同一批次各户的待查和失败状态', async t => {
  const accounts = Array.from({length: 333}, (_, index) => ({company: alpha.company, accountId: String(index + 1)}));
  let clockCalls = 0;
  const reads = createDataReads({
    clock() { clockCalls++; return startingAt; },
    reportUpstream: {createCompanyReportClient: company => ({listReportAccounts: async () => ({
      advertisers: company === alpha.company ? accounts.map(({accountId}) => ({advertiserId: accountId, name: accountId})) : [],
    })})},
    async readTodayRooms(scope) {
      assert.equal(scope.accountId, accounts[0].accountId);
      return {snapshot: {...todayReceipt(scope, startingAt, false).snapshot, status: 'unknown'}, names: []};
    },
  });
  t.after(() => reads.close());
  const overview = () => reads.handle('overview', {company: alpha.company, accounts});
  const pending = await overview();
  assert.ok(pending.accounts.every(row => row.status === 'pending'));
  await new Promise(resolve => setImmediate(resolve));
  clockCalls = 0;
  const mixed = await overview();
  assert.equal(mixed.accounts[0].status, 'failed');
  assert.ok(mixed.accounts.slice(1).every(row => row.status === 'pending'));
  assert.ok(clockCalls < accounts.length, `批量已取得各户状态，本次仍触发 ${clockCalls} 次时钟读取`);
});

test('查询另一户观察到跨企归属冲突后，冲突解除也须重读原户场次', async t => {
  let at = startingAt, conflict = false;
  const reads = createDataReads({clock: () => at,
    reportUpstream: {createCompanyReportClient: company => ({listReportAccounts: async () => ({
      advertisers: (company === alpha.company ? [alpha, gamma] : conflict ? [alpha, beta] : [beta])
        .map(({accountId}) => ({advertiserId: accountId, name: accountId})),
    })})},
    readTodayRooms: scope => todayReceipt(scope, at),
  });
  t.after(() => reads.close());
  const overview = () => reads.handle('overview', {company: alpha.company, accounts: [alpha]});
  const before = await until(overview, value => value.sources.length === 1);
  at += 1000;
  conflict = true;
  assert.deepEqual(await reads.handle('access', gamma), {allowed: true});
  at += 1000;
  conflict = false;
  const restored = await overview();
  assert.deepEqual(restored.sources, []);
  assert.equal(restored.accounts[0].status, 'pending');
  assert.notEqual(restored.authorizationGeneration, before.authorizationGeneration);
  assert.equal(restored.accounts[0].authorizedSince, at);
  const reread = await until(overview, value => value.sources.length === 1);
  assert.equal(reread.accounts[0].observedAt, at);
});

test('本户今日房间回执的后置核权短暂 503 时只补核权，交付原始观测时间', async t => {
  let nextCheckFails = false, count = 0;
  const reads = createDataReads({clock: () => startingAt, sources: {
    listAccounts: async () => ({accounts: [{...alpha, name: '合成户'}], errors: {}}),
    checkAccess() {
      if (!nextCheckFails) return true;
      nextCheckFails = false;
      throw Object.assign(new Error('合成目录暂不可用'), {status: 503});
    },
  }, readTodayRooms(scope) {
    count++;
    nextCheckFails = true;
    return todayReceipt(scope, startingAt);
  }});
  t.after(() => reads.close());
  const overview = () => reads.handle('overview', {company: alpha.company, accounts: [alpha]});
  await overview();
  const complete = await until(overview, value => value.accounts[0].status !== 'pending');
  assert.equal(complete.accounts[0].status, 'ready');
  assert.deepEqual(complete.sources.map(({roomId, observedAt}) => [roomId, observedAt]), [[roomId, startingAt]]);
  assert.equal(count, 1);
});

test('抖音号目录仅释放所请求且当前获准的完整户号', async t => {
  const env = fixture(t, {denied: new Set([key(gamma)])});
  const wrongCompany = {...beta, company: alpha.company};
  const result = await until(() => env.handle('directory', {accounts: [alpha, gamma, wrongCompany, absent], refreshId}),
    value => value.pending === 0);
  assert.equal(result.total, 4);
  assert.equal(result.failed, 3);
  assert.deepEqual(result.rows.map(({observedAt, ...row}) => row), [{...alpha,
    identities: [{handle: 'synthetic_directory', nickname: null}]}]);
  assert.ok(result.rows[0].observedAt >= startingAt);
  assert.deepEqual(env.calls.directory, [key(alpha)]);
  assert.deepEqual([env.calls.today, env.calls.rooms], [[], []]);
});

test('批量请求提前拒绝额外字段、无效户号、跨企业混查和非法标识', async t => {
  const env = fixture(t);
  const today = {accounts: [alpha]};
  const scoped = {company: alpha.company, ...today};
  const bad = [
    ['today', null], ['today', {...today, extra: true}], ['today', {accounts: [{...alpha, accountId: 100}]}],
    ['today', {accounts: [{...alpha, extra: true}]}], ['today', {accounts: [alpha, alpha]}],
    ['company-today', {...scoped, accounts: [beta]}], ['company-today', {...scoped, company: 'other'}],
    ['overview', {...scoped, extra: true}], ['overview', {...scoped, priorityAccountIds: [beta.accountId]}],
    ['overview', {...scoped, accounts: [alpha, gamma], priorityAccountIds: [alpha.accountId, alpha.accountId]}],
    ['overview', {...scoped, priorityAccountIds: alpha.accountId}],
    ['directory', {...today, extra: true}], ['directory', {...today, refreshId: null}],
    ['directory', {...today, refreshId: 'invalid'}], ['directory', {...today, refreshId: refreshId + '\n'}],
  ];
  for (const [operation, input] of bad) {
    await assert.rejects(async () => env.handle(operation, input), {status: 400}, `${operation} ${JSON.stringify(input)}`);
  }
  assert.equal(env.calls.list, 0);
  assert.deepEqual([env.calls.rooms, env.calls.today, env.calls.directory], [[], [], []]);
});
