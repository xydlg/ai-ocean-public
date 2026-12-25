import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {inspect} from 'node:util';
import {createDataReads} from '../src/distribution/reads.mjs';

const first = {company: 'orgalpha', accountId: '1234567890123456789'};
const second = {company: 'orgbravo', accountId: '1234567890123456790'};
const observedAt = Date.parse('2026-12-10T10:00:00+08:00');
const diagnostic = 'fixture-private-upstream-diagnostic';

function reportFrame(scope) {
  const totals = {spendFen: 131, impressions: 18, clicks: 3, conversions: 0};
  const details = (edition, level) => ({
    rows: [{id: level === 'ad' ? '9234567890123456791' : '9234567890123456792', name: '夹具明细', ...totals}],
    total: 1, page: 1, pageSize: 20, pagesRead: 1, sampledRows: 1, complete: true,
    dataTopic: edition === 'standard' ? 'STD_BASIC_DATA' : 'BASIC_DATA', idField: 'id', idLabel: 'ID', sortField: 'id',
  });
  const groups = Object.fromEntries(['standard', 'marketing'].map(edition => [edition, {
    totals: {...totals}, dailyReadAt: observedAt, adReadAt: observedAt, status: 'ok', errors: {},
    apiReports: {ad: details(edition, 'ad'), ...(edition === 'marketing' && {material: details(edition, 'material')})},
    ...(edition === 'standard' ? {skippedReports: ['material']} : {materialReadAt: observedAt}),
  }]));
  return {
    ...scope, source: 'oceanengine-api', statDate: '2026-12-10', reportEdition: 'both',
    sampledAt: observedAt, completedAt: observedAt, editionReports: groups, collectionStatus: 'ok',
    platformAt: null, platformTime: null, paid: null, spendFen: null, impressions: null, clicks: null,
    conversions: null, projects: [], projectCount: null, deltaSpendFen: null, deltaPaid: null,
    empty: false, apiReports: {},
  };
}

function officialSnapshot(scope) {
  const identity = {handle: 'fixture-operator', anchorId: '7234567890123456789'};
  return {version: 1, ...scope, observedAt, status: 'ok', identities: [identity], rooms: [{
    ...identity, roomId: '8234567890123456789', startedAt: observedAt - 60_000, endedAt: null, state: 'LIVING',
  }]};
}

const directory = {
  accounts: [{...first, name: '夹具账户甲'}, {...second, name: '夹具账户乙'}], errors: {},
  authoritativeCompanies: ['orgalpha', 'orgbravo'], conflictingAccountIds: [],
};

function unexpectedDirectoryRead() { assert.fail('单户读取不调用抖音号目录来源'); }

function setup(t, {listAccounts = () => directory, checkAccess = () => true, captureApi = reportFrame,
  readRooms = officialSnapshot, readDirectory = unexpectedDirectoryRead, close = () => {}, maxConcurrent} = {}) {
  const calls = [];
  function scoped(operation, implementation) {
    return async ({company, accountId, signal}) => {
      assert.ok(signal instanceof AbortSignal, '数据源操作会收到取消信号');
      const scope = {company, accountId};
      calls.push({operation, scope});
      return implementation(scope, signal);
    };
  }
  const reads = createDataReads({clock: () => observedAt, maxConcurrent, sources: {
    async listAccounts(options) { calls.push({operation: 'accounts'}); return listAccounts(options); },
    checkAccess: scoped('access', checkAccess), captureApi: scoped('report', captureApi), close,
    captureBrowser() { assert.fail('分发读服务不调用浏览器'); },
  }, readRooms: scoped('rooms', readRooms), readDirectory: scoped('directory', readDirectory),
  readTodayRooms() { assert.fail('单户读取不调用今日批量来源'); }});
  t.after(() => reads.close());
  return {reads, calls};
}

function rejectsStatus(task, status) {
  return assert.rejects(task, error => {
    assert.equal(error?.status, status);
    assert.ok(!inspect(error, {depth: 5}).includes(diagnostic), '响应应隐藏上游诊断');
    return true;
  });
}

test('分发读服务保留授权目录、双版报表和同账户官方直播快照', async t => {
  const {reads, calls} = setup(t);
  assert.deepEqual(await reads.handle('accounts', {}), directory);
  assert.deepEqual(await reads.handle('access', first), {allowed: true});
  assert.deepEqual(await reads.handle('report', first), reportFrame(first));
  assert.deepEqual(await reads.handle('rooms', second), {snapshot: officialSnapshot(second)});
  assert.deepEqual(calls, [
    {operation: 'accounts'},
    {operation: 'access', scope: first},
    {operation: 'access', scope: first}, {operation: 'report', scope: first}, {operation: 'access', scope: first},
    {operation: 'access', scope: second}, {operation: 'rooms', scope: second}, {operation: 'access', scope: second},
  ]);
});

test('目录保留已确认企业的账户，隐藏另一企业的内部读取诊断', async t => {
  const partial = {...directory, accounts: [directory.accounts[0]], authoritativeCompanies: ['orgalpha'],
    errors: {orgbravo: diagnostic}};
  const {reads} = setup(t, {listAccounts: () => partial});
  const result = await reads.handle('accounts', {});
  assert.deepEqual(result.accounts, partial.accounts);
  assert.deepEqual(result.authoritativeCompanies, partial.authoritativeCompanies);
  assert.deepEqual(Object.keys(result.errors), ['orgbravo']);
  assert.equal(typeof result.errors.orgbravo, 'string');
  assert.ok(result.errors.orgbravo.length > 0);
  assert.ok(!JSON.stringify(result).includes(diagnostic));
});

test('报表隐藏采集诊断并保留已完成的日报和明细', async t => {
  const frame = reportFrame(first);
  frame.collectionStatus = 'partial';
  const standard = frame.editionReports.standard;
  standard.status = 'partial';
  standard.errors.ad = diagnostic;
  standard.apiReports.ad.complete = false;
  const failed = reportFrame(second);
  failed.collectionStatus = 'error';
  failed.error = diagnostic;
  for (const [edition, group] of Object.entries(failed.editionReports)) {
    group.status = 'error';
    group.totals = null;
    group.apiReports = {};
    group.errors = {daily: diagnostic, ad: diagnostic, ...(edition === 'marketing' && {material: diagnostic})};
  }

  const {reads} = setup(t, {captureApi: scope => scope.company === first.company ? frame : failed});
  const partial = await reads.handle('report', first);
  assert.equal(partial.collectionStatus, 'partial');
  assert.deepEqual(partial.editionReports.marketing, frame.editionReports.marketing);
  assert.deepEqual(partial.editionReports.standard.totals, standard.totals);
  assert.deepEqual(partial.editionReports.standard.apiReports, standard.apiReports);
  assert.deepEqual(Object.keys(partial.editionReports.standard.errors), ['ad']);
  assert.equal(typeof partial.editionReports.standard.errors.ad, 'string');
  assert.ok(!JSON.stringify(partial).includes(diagnostic));

  const fullyFailed = await reads.handle('report', second);
  assert.equal(fullyFailed.collectionStatus, 'error');
  assert.equal(typeof fullyFailed.error, 'string');
  assert.ok(!JSON.stringify(fullyFailed).includes(diagnostic));
});

test('不支持的操作及异常请求参数不触发任何数据源', async t => {
  const {reads, calls} = setup(t);
  await rejectsStatus(async () => reads.handle('setBindings', {accounts: [first]}), 404);
  for (const [operation, body] of [
    ['accounts', {company: 'orgalpha'}], ['access', null], ['access', [first]],
    ['access', {...first, accountId: Number(first.accountId)}], ['report', {...first, company: 'unrelated'}],
    ['report', {...first, date: '2026-12-10'}], ['rooms', {...second, accountId: 'wrong'}],
  ]) await rejectsStatus(async () => reads.handle(operation, body), 400);
  assert.deepEqual(calls, []);
});

test('读前明确失权返回拒绝，报表和直播来源均未被调用', async t => {
  const {reads, calls} = setup(t, {checkAccess: () => false});
  assert.deepEqual(await reads.handle('access', first), {allowed: false});
  await rejectsStatus(async () => reads.handle('report', first), 403);
  await rejectsStatus(async () => reads.handle('rooms', second), 403);
  assert.deepEqual(calls, [first, first, second].map(scope => ({operation: 'access', scope})));
});

test('真值对象不能作为账户授权', async t => {
  const {reads, calls} = setup(t, {checkAccess: () => ({allowed: true})});
  const access = await Promise.resolve().then(() => reads.handle('access', first)).catch(error => {
    assert.ok([403, 503].includes(error?.status));
    return {allowed: false};
  });
  assert.deepEqual(access, {allowed: false});
  for (const operation of ['report', 'rooms']) {
    await assert.rejects(async () => reads.handle(operation, first), error => [403, 503].includes(error?.status));
  }
  assert.ok(calls.every(({operation}) => operation === 'access'));
});

for (const operation of ['report', 'rooms']) {
  test(`${operation} 读取期间失权会丢弃已取得的数据`, async t => {
    let checks = 0;
    const {reads, calls} = setup(t, {checkAccess: () => ++checks === 1});
    await rejectsStatus(async () => reads.handle(operation, first), 403);
    assert.deepEqual(calls, ['access', operation, 'access'].map(operation => ({operation, scope: first})));
  });
}

test('上游返回不同账户的报表或直播快照时丢弃回复', async t => {
  for (const wrongScope of [{...first, company: second.company}, {...first, accountId: second.accountId}]) {
    const {reads} = setup(t, {captureApi: () => reportFrame(wrongScope), readRooms: () => officialSnapshot(wrongScope)});
    await rejectsStatus(async () => reads.handle('report', first), 502);
    await rejectsStatus(async () => reads.handle('rooms', first), 502);
  }
});

test('报表帧格式无效返回 502，上游不可用返回 503', async t => {
  const frame = reportFrame(first);
  frame.editionReports.standard = null;
  const {reads} = setup(t, {captureApi(scope) {
    if (scope.company === first.company) return frame;
    throw new Error(diagnostic);
  }});
  await rejectsStatus(() => reads.handle('report', first), 502);
  await rejectsStatus(() => reads.handle('report', second), 503);
});

test('企业目录缺户、归属错误或重复时不访问该户的报表或直播', async t => {
  const advertisers = {orgalpha: [first.accountId], orgbravo: [second.accountId]};
  const directoryReads = [], accountReads = [];
  const reads = createDataReads({
    reportUpstream: {createCompanyReportClient: company => ({
      async listReportAccounts() {
        directoryReads.push(company);
        return {advertisers: advertisers[company].map(advertiserId => ({advertiserId, name: '合成企业目录户'}))};
      },
      readReportRange() { accountReads.push('report'); assert.fail('未授权户不应取报表'); },
    })},
    async readRooms({company, accountId}) {
      accountReads.push({company, accountId});
      return officialSnapshot({company, accountId});
    },
  });
  t.after(() => reads.close());

  const absent = {...first, accountId: '1234567890123456799'};
  const wrongCompany = {...second, company: first.company};
  for (const scope of [absent, wrongCompany]) {
    assert.deepEqual(await reads.handle('access', scope), {allowed: false});
    await rejectsStatus(() => reads.handle('report', scope), 403);
    await rejectsStatus(() => reads.handle('rooms', scope), 403);
  }
  assert.deepEqual(accountReads, []);
  assert.deepEqual(await reads.handle('rooms', first), {snapshot: officialSnapshot(first)});

  advertisers.orgbravo.push(first.accountId);
  assert.deepEqual(await reads.handle('access', first), {allowed: false});
  await rejectsStatus(() => reads.handle('rooms', first), 403);
  advertisers.orgbravo.pop();
  advertisers.orgalpha = [];
  assert.deepEqual(await reads.handle('access', first), {allowed: false});
  await rejectsStatus(() => reads.handle('rooms', first), 403);
  assert.deepEqual(accountReads, [first]);
  assert.equal(directoryReads.filter(company => company === first.company).length,
    directoryReads.filter(company => company === second.company).length);
});

test('暂时无法核权或上游限流返回脱敏错误', async t => {
  const {reads, calls} = setup(t, {
    checkAccess(scope) { if (scope.company === first.company) throw new Error(diagnostic); return true; },
    captureApi() { throw Object.assign(new Error(diagnostic), {status: 429}); },
  });
  await rejectsStatus(async () => reads.handle('access', first), 503);
  await rejectsStatus(async () => reads.handle('report', first), 503);
  await rejectsStatus(async () => reads.handle('report', second), 429);
  assert.deepEqual(calls.filter(({operation}) => operation === 'report'), [{operation: 'report', scope: second}]);
});

test('请求取消发生在读取前或读取中均不返回数据', {timeout: 3000}, async t => {
  const started = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const controller = new AbortController();
  const {reads, calls} = setup(t, {captureApi(_scope, signal) { started.resolve(signal); return gate.promise; }});

  await rejectsStatus(async () => reads.handle('rooms', first, AbortSignal.abort(new Error(diagnostic))), 499);
  assert.deepEqual(calls, []);

  const pending = rejectsStatus(async () => reads.handle('report', first, controller.signal), 499);
  const forwarded = await started.promise;
  controller.abort(new Error(diagnostic));
  assert.equal(forwarded.aborted, true);
  gate.resolve(reportFrame(first));
  await pending;
});

test('停止分发读服务会取消执行中的读取并拒绝后续请求', {timeout: 3000}, async t => {
  const started = Promise.withResolvers();
  let sourceClosed = false;
  const {reads, calls} = setup(t, {
    captureApi(_scope, signal) {
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {once: true});
        started.resolve(signal);
      });
    },
    close() { sourceClosed = true; },
  });
  const pending = rejectsStatus(async () => reads.handle('report', first), 503);
  const forwarded = await started.promise;
  await reads.close();
  await pending;
  assert.equal(forwarded.aborted, true);
  assert.equal(sourceClosed, true);
  await rejectsStatus(async () => reads.handle('accounts', {}), 503);
  assert.deepEqual(calls.map(({operation}) => operation), ['access', 'report']);
});

test('官方直播读取占满并发时，同一目录刷新等待空位后成功', {timeout: 4000}, async t => {
  const roomSlots = new Map([first, second].map(({accountId}) => [accountId, {
    started: Promise.withResolvers(), release: Promise.withResolvers(),
  }]));
  const identities = [{handle: 'fixture_directory', nickname: null}];
  const input = {accounts: [first], refreshId: '00000000-0000-4000-8000-000000000003'};
  const {reads, calls} = setup(t, {
    maxConcurrent: 2,
    async readRooms(scope) {
      const {started, release} = roomSlots.get(scope.accountId);
      started.resolve();
      await release.promise;
      return officialSnapshot(scope);
    },
    readDirectory: scope => ({version: 1, ...scope, observedAt, status: 'ok', identities}),
  });

  const roomRequests = [];
  try {
    assert.deepEqual(await reads.handle('directory', input), {rows: [], pending: 1, failed: 0, total: 1});
    roomRequests.push(reads.handle('rooms', first), reads.handle('rooms', second));
    await Promise.all([...roomSlots.values()].map(({started}) => started.promise));
    await rejectsStatus(() => reads.handle('rooms', first), 503);

    // Let the already-queued directory dispatch reach admission while both reads hold their slots.
    await delay(10);
    assert.equal(calls.filter(({operation}) => operation === 'directory').length, 0);
    roomSlots.get(first.accountId).release.resolve();
    assert.deepEqual(await roomRequests[0], {snapshot: officialSnapshot(first)});

    let result;
    const deadline = performance.now() + 2000;
    do {
      result = await reads.handle('directory', input);
      if (result.pending) await delay(5);
    } while (result.pending && performance.now() < deadline);
    assert.deepEqual(result, {rows: [{...first, observedAt, identities}], pending: 0, failed: 0, total: 1});
    assert.deepEqual(calls.filter(({operation}) => operation === 'directory'), [{operation: 'directory', scope: first}]);

    roomSlots.get(second.accountId).release.resolve();
    assert.deepEqual(await roomRequests[1], {snapshot: officialSnapshot(second)});
  } finally {
    for (const {release} of roomSlots.values()) release.resolve();
    await Promise.allSettled(roomRequests);
  }
});

test('目录后置核权短暂失败时，同一刷新轮次恢复且不重复读取上游', {timeout: 4000}, async t => {
  const failureSeen = Promise.withResolvers();
  const identities = [{handle: 'fixture_directory', nickname: null}];
  const input = {accounts: [first], refreshId: '00000000-0000-4000-8000-000000000004'};
  let failNextCheck = false;
  const {reads, calls} = setup(t, {
    checkAccess() {
      if (!failNextCheck) return true;
      failNextCheck = false;
      failureSeen.resolve();
      throw Object.assign(new Error(diagnostic), {status: 503});
    },
    readDirectory(scope) {
      failNextCheck = true;
      return {version: 1, ...scope, observedAt, status: 'ok', identities};
    },
  });

  const pending = {rows: [], pending: 1, failed: 0, total: 1};
  assert.deepEqual(await reads.handle('directory', input), pending);
  await failureSeen.promise;
  assert.deepEqual(await reads.handle('directory', input), pending);
  let result;
  const deadline = performance.now() + 2000;
  do {
    await delay(20);
    result = await reads.handle('directory', input);
  } while (result.pending && performance.now() < deadline);
  assert.deepEqual(result, {rows: [{...first, observedAt, identities}], pending: 0, failed: 0, total: 1});
  assert.equal(calls.filter(({operation}) => operation === 'directory').length, 1);
});
