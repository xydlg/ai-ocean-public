import assert from 'node:assert/strict';
import test from 'node:test';
import {setImmediate, setTimeout as delay} from 'node:timers/promises';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {OceanAccessError, OceanDeadlineError, oceanLogPaths, oceanPaths} from '../src/orgbravo/ocean-data.mjs';
import {createLogDetailCache, operationLogBatch, operationLogDetail, operationLogPage, operationLogWindow, readOperationLogs,
  retainLogCursors} from '../src/orgbravo/ocean-logs.mjs';
import {createOceanThrottle, readLimit} from '../src/orgbravo/ocean-throttle.mjs';
import {OceanApiError, createOceanTransport, createOrgbravoReadThrottle, isOceanReadDenied,
  parseOceanJson} from '../src/orgbravo/ocean-transport.mjs';
import {isDirectoryChange} from '../src/orgbravo/ocean.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';

const account = '9223372036854775612';
const object = '9223372036854775613';
const large = '9223372036854775614';
const midnight = Date.parse('2026-12-14T16:00:00Z');
const range = operationLogWindow(midnight - 1000, midnight + 1000);
const log = {create_time: '2026-12-15 00:00:00', operator: '操作人甲', content_title: '修改预算',
  object_id: object, object_type: '项目', object_name: '测试项目', content_log: ['预算 100 → 200'],
  second_log_id: '0', opt_ip: '192.0.2.1', request_id: 'private'};
const row = {at: midnight, operator: '操作人甲', title: '修改预算', objectId: object, objectType: '项目',
  objectName: '测试项目', changes: ['预算 100 → 200']};

function page(logs, current, total) {
  return {page_info: {page: current, page_size: 20, total_number: total, total_page: Math.ceil(total / 20)}, logs};
}

function isolatedGet(throttle) {
  return createOceanTransport({appId: orgbravoAppId, socketPath: 'invalid', root: 'http://127.0.0.1:1/open_api/',
    apiTimeoutMs: 1000, grantTimeoutMs: 1000, maxResponseBytes: 8192, throttle});
}

function batchOptions() {
  const deadline = AbortSignal.timeout(5000);
  return {deadline, cutoff: deadline, cursors: new WeakMap()};
}

test('北京时间按闭区间取整秒，零点相邻两天和七天上限不受本地时区影响', () => {
  assert.deepEqual(operationLogWindow(midnight - 999, midnight + 999), {from: midnight, through: midnight, page: 1});
  const week = 7 * 86_400_000;
  assert.equal(operationLogWindow(midnight, midnight + week).through, midnight + week);
  for (const [from, through] of [[midnight, midnight + week + 1], [midnight, midnight - 1], [0.1, 1],
    [0, Infinity], [null, 1], [-1, 0], [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]]) {
    assert.throws(() => operationLogWindow(from, through), TypeError);
  }
  const data = page([{...log, create_time: '2026-12-14 23:59:59'}, log, {...log, create_time: '2026-12-15 00:00:01'}], 1, 3);
  const {entries, partial} = operationLogPage(data, account, range);
  assert.equal(partial, false);
  assert.deepEqual(entries.map(entry => entry.row.at), [midnight - 1000, midnight, midnight + 1000]);
});

test('同一秒完全相同的两次操作、系统和 API 记录均保留，输出只含展示字段', () => {
  const logs = [log, log, {...log, operator: '系统', object_id: 0}, {...log, operator: 'API', second_log_id: ''}];
  const result = operationLogPage(page(logs, 1, 4), account, range);
  assert.equal(result.partial, false);
  assert.deepEqual(result.entries.map(item => item.row), [row, row, {...row, operator: '系统', objectId: null},
    {...row, operator: 'API'}]);
  assert.ok(result.entries.every(item => item.secondId === null));
  assert.deepEqual(operationLogPage(page([], 1, 0), account, range), {entries: [], next: [], partial: false});
  assert.throws(() => operationLogPage({...page([], 1, 0), logs: null}, account, range));
});

test('大日志编号和对象编号按完整十进制解析，详情核对时间、账户和对象并替换摘要', () => {
  const id = JSON.rawJSON(large);
  const summary = {...log, object_id: JSON.rawJSON(object), second_log_id: id, search_log_id: JSON.rawJSON(account)};
  const data = page([summary, {...summary, second_log_id: 0, search_log_id: id}], 1, 2);
  const decoded = parseOceanJson(Buffer.from(JSON.stringify(data)), oceanLogPaths.list);
  const {entries} = operationLogPage(decoded, account, range);
  assert.deepEqual(entries, [{row, secondId: large}, {row, secondId: large}]);
  assert.deepEqual(operationLogPage(page([{...log, second_log_id: Number(large)}], 1, 1), account, range),
    {entries: [{row, secondId: null}], partial: true, next: []});
  const detail = {...log, second_log_id: large, content_log: ['修改前 100', '修改后 200']};
  assert.deepEqual(operationLogDetail({log: detail}, account, entries[0]),
    {row: {...row, changes: detail.content_log}, partial: false});
  for (const change of [{advertiser_id: object}, {object_id: account}, {operator: '其他人'},
    {second_log_id: account}, {create_time: '2026-12-15 00:00:01'}, {content_log: null}]) {
    assert.throws(() => operationLogDetail({log: {...detail, ...change}}, account, entries[0]));
  }
});

test('正常翻页使用同一时段和总数，缺行、换页、总数变化及跨户响应均不当作空数据', () => {
  const first = page(Array(20).fill(log), 1, 21);
  const result = operationLogPage(first, account, range);
  assert.deepEqual(result.next, [{...range, page: 2, total: 21}]);
  const [next] = result.next;
  assert.deepEqual(operationLogPage(page([log], 2, 21), account, next),
    {entries: [{row, secondId: null}], next: [], partial: false});
  for (const data of [page([], 2, 21), page([log, log], 2, 22), page([], 1, 0),
    {logs: []}, {...page([log], 2, 21), advertiser_id: object}]) {
    assert.throws(() => operationLogPage(data, account, next));
  }
  const invalid = [{...log, advertiser_id: object}, {...log, create_time: '2026-12-15 00:00:02'},
    {...log, create_time: '2026-02-30 00:00:00'}, {...log, object_id: Number(object)}, {...log, content_log: [{}]}];
  assert.deepEqual(operationLogPage(page([log, ...invalid], 1, invalid.length + 1), account, range),
    {entries: [{row, secondId: null}], partial: true, next: []});
});

test('达到 2000 条后舍弃探测页，拆分的闭区间无重叠也无遗漏，单秒仍饱和时标记不完整', () => {
  const first = page(Array(20).fill(log), 1, 2000);
  const {entries, next, partial} = operationLogPage(first, account, range);
  assert.equal(partial, false);
  assert.deepEqual(entries, []);
  assert.deepEqual(next, [operationLogWindow(midnight - 1000, midnight), operationLogWindow(midnight + 1000, midnight + 1000)]);
  const inaccurate = {...first, page_info: {...first.page_info, total_number: 2030}};
  assert.deepEqual(operationLogPage(inaccurate, account, next[0]).next,
    [operationLogWindow(midnight - 1000, midnight - 1000), operationLogWindow(midnight, midnight)]);
  const second = operationLogWindow(midnight, midnight);
  const saturated = operationLogPage(first, account, second);
  assert.equal(saturated.partial, true);
  assert.equal(saturated.entries.length, 20);
  const capped = operationLogPage(inaccurate, account, second);
  assert.equal(capped.partial, true);
  assert.equal(capped.entries.length, 20);
  const last = operationLogPage(page(Array(20).fill(log), 100, 2001), account, {...second, page: 100, total: 2001});
  assert.equal(last.partial, true);
  assert.deepEqual(last.next, []);
});

test('限制文本与变更条数，截断要标明数据不全，控制字符不进入展示值', () => {
  const long = '文'.repeat(8200);
  const largeLog = {...log, operator: long, content_title: long, object_name: long, object_type: long,
    content_log: ['旧\n新', ...Array(128).fill(long)]};
  const {entries, partial} = operationLogPage(page([largeLog], 1, 1), account, range);
  assert.equal(partial, true);
  const {operator, title, objectName, objectType, changes} = entries[0].row;
  assert.deepEqual([operator.length, title.length, objectName.length, objectType.length, changes.length, changes[1].length],
    [256, 1024, 1024, 128, 128, 8192]);
  assert.equal(changes[0], '旧 新');
});

test('原始长日志在批次字符上限内完整保存，超限仍标记缺页', () => {
  for (const length of [8193, 9206, 13413, 16_384, 16_385]) {
    const value = '字'.repeat(length);
    const {entries, partial} = operationLogPage(page([{...log, content_log: [value]}], 1, 1), account, range);
    assert.equal(partial, length > 16_384);
    assert.equal(entries[0].row.changes[0], value.slice(0, 16_384));
  }
});

test('一次最多四个请求，每页仍取二十条，下一轮从第五页续读', () => {
  const options = batchOptions();
  const batch = operationLogBatch(account, range, options);
  let step = batch.next();
  for (let n = 1; n <= 4; n++) {
    assert.equal(step.value.path, oceanLogPaths.list);
    assert.equal(step.value.params.page, n);
    assert.equal(step.value.params.page_size, 20);
    step = batch.next(page(Array(20).fill(log), n, 81));
  }
  assert.equal(step.done, true);
  assert.equal(step.value.rows.length, 80);
  assert.equal(step.value.partial, true);
  const resume = operationLogBatch(account, range, {...options, next: step.value.next});
  assert.equal(resume.next().value.params.page, 5);
  assert.deepEqual(resume.next(page([log], 5, 81)), {done: true, value: {rows: [row], partial: false}});
});

test('详情与列表共用四次预算，续读只补未读详情，限流后保留原大日志编号', () => {
  const options = batchOptions();
  const batch = operationLogBatch(account, range, options);
  const logs = ['51', '52', '53', large].map(second_log_id => ({...log, second_log_id}));
  assert.equal(batch.next().value.path, oceanLogPaths.list);
  let step = batch.next(page(logs, 1, 4));
  for (const item of logs.slice(0, 3)) {
    assert.deepEqual(step.value, {path: oceanLogPaths.detail,
      params: {advertiser_id: account, second_log_id: item.second_log_id}});
    step = batch.next({log: item});
  }
  assert.equal(step.done, true);
  assert.deepEqual(step.value.rows, [row, row, row]);
  const resume = operationLogBatch(account, range, {...options, next: step.value.next});
  assert.equal(resume.next().value.params.second_log_id, large);
  assert.deepEqual(resume.next({log: logs[3]}).value, {rows: [row], partial: false});

  const limited = operationLogBatch(account, range, options);
  limited.next();
  limited.next(page([logs[3]], 1, 1));
  const error = readLimit(oceanLogPaths.detail, account, 40130, {'retry-after': '31'});
  const result = limited.throw(error).value;
  assert.deepEqual(result.rows, []);
  assert.equal(result.limited, true);
  assert.equal(result.retryAfterMs, 31_000);
  const pending = operationLogBatch(account, range, {...options, next: result.next});
  assert.equal(pending.next().value.params.second_log_id, large);
  assert.throws(() => pending.throw(error), {statusCode: 429, retryAfterMs: 31_000});
});

const summary = {...log, second_log_id: large};
const expanded = {...summary, content_log: ['完整变更']};

function readPage(logDetails, accountId, logs, window) {
  const batch = operationLogBatch(accountId, window, {...batchOptions(), logDetails});
  const first = batch.next();
  assert.equal(first.value.path, oceanLogPaths.list);
  assert.equal(first.value.params.advertiser_id, accountId);
  return {batch, step: batch.next(page(logs, 1, logs.length))};
}

function saveDetail(logDetails, accountId, reply) {
  const {batch, step} = readPage(logDetails, accountId, [summary], range);
  assert.equal(step.value.path, oceanLogPaths.detail);
  return batch.next({log: reply}).value;
}

test('同户重叠时段复用成功详情，保留重复行，命中不占四次请求预算且结果相互独立', () => {
  const cache = createLogDetailCache({maxBytes: 8192, ttlMs: 60_000});
  const initial = readPage(cache, account, [summary, summary], range);
  assert.equal(initial.step.value.path, oceanLogPaths.detail);
  const resolved = initial.batch.next({log: expanded});
  const expected = {...row, changes: expanded.content_log};
  assert.deepEqual(resolved, {done: true, value: {rows: [expected, expected], partial: false}});
  resolved.value.rows[0].changes[0] = '调用方修改';
  assert.deepEqual(resolved.value.rows[1], expected);

  cache.retain(new Set([account]));
  const fresh = ['21', '22', '23'].map(second_log_id => ({...summary, second_log_id}));
  const {batch, step} = readPage(cache, account, [summary, ...fresh, summary], operationLogWindow(midnight, midnight));
  let next = step;
  for (const item of fresh) {
    assert.equal(next.value.params.second_log_id, item.second_log_id);
    next = batch.next({log: item});
  }
  assert.deepEqual(next, {done: true, value: {rows: [expected, row, row, row, expected], partial: false}});
});

test('同户另一窗口已读取详情时，续读命中缓存不再进入巨量限流队列', async () => {
  const logDetails = createLogDetailCache({maxBytes: 8192, ttlMs: 60_000});
  const options = {...batchOptions(), logDetails};
  const batch = operationLogBatch(account, operationLogWindow(midnight, midnight), options);
  const items = ['11', '12', '13'].map(second_log_id => ({...summary, second_log_id}));
  batch.next();
  let step = batch.next(page([...items, summary], 1, 4));
  for (const item of items) {
    assert.equal(step.value.params.second_log_id, item.second_log_id);
    step = batch.next({log: item});
  }
  assert.ok(step.value.next);
  const saved = saveDetail(logDetails, account, expanded);
  const throttle = createOrgbravoReadThrottle();
  throttle.coolDown(60_000, oceanLogPaths.detail, account, 'readPath', 40100);
  const result = await readOperationLogs(isolatedGet(throttle), account, operationLogWindow(midnight, midnight),
    {...options, next: step.value.next});
  assert.deepEqual(result, saved);
  const stats = throttle.readStats().paths[oceanLogPaths.detail];
  assert.equal(stats.requests, 0);
  assert.equal(stats.cooldownRejected, 0);
});

test('同一编号不跨户复用，原始摘要变化、被截断、详情缺失或未通过核验都要重读', () => {
  const cache = createLogDetailCache({maxBytes: 65536, ttlMs: 60_000});
  assert.equal(saveDetail(cache, account, expanded).partial, false);
  assert.equal(saveDetail(cache, object, summary).partial, false);
  const changed = {...summary, operator: summary.operator + ' '};
  const check = readPage(cache, account, [changed], range);
  assert.equal(check.step.value.path, oceanLogPaths.detail);
  assert.equal(check.batch.next({log: {...expanded, object_id: account}}).value.partial, true);
  assert.equal(saveDetail(cache, account, {...expanded, content_log: null}).partial, true);
  assert.equal(saveDetail(cache, account, {...expanded, content_log: ['字'.repeat(16_385)]}).partial, true);
  const truncated = {...summary, content_title: '甲'.repeat(1025)};
  for (let n = 0; n < 2; n++) {
    const {batch, step} = readPage(cache, account, [truncated], range);
    assert.equal(step.value.path, oceanLogPaths.detail);
    assert.equal(batch.next({log: expanded}).value.partial, true);
  }
  assert.equal(saveDetail(cache, account, expanded).partial, false);
  assert.deepEqual(readPage(cache, object, [summary], range).step.value, {rows: [row], partial: false});
});

test('广告户移除、列表或详情被拒绝时清掉该户详情，旧请求的迟到结果不能恢复缓存', () => {
  for (const reason of ['removed', 'list', 'detail']) {
    const cache = createLogDetailCache({maxBytes: 8192, ttlMs: 60_000});
    saveDetail(cache, account, expanded);
    saveDetail(cache, object, expanded);
    const different = {...summary, second_log_id: '82'};
    const late = readPage(cache, account, [different], range);
    assert.equal(late.step.value.path, oceanLogPaths.detail);
    if (reason === 'removed') {
      cache.retain(new Set([object]));
    } else if (reason === 'list') {
      const denied = operationLogBatch(account, range, {...batchOptions(), logDetails: cache});
      denied.next();
      assert.throws(() => denied.throw(new OceanAccessError()), OceanAccessError);
    } else {
      const denied = readPage(cache, account, [{...summary, second_log_id: '83'}], range);
      assert.deepEqual(denied.batch.throw(new OceanApiError('business', 40113)).value, {rows: [row], partial: true});
    }
    cache.retain(new Set([account, object]));
    saveDetail(cache, account, expanded);
    late.batch.next({log: different});
    assert.equal(readPage(cache, account, [different], range).step.value.path, oceanLogPaths.detail);
    assert.equal(readPage(cache, object, [summary], range).step.done, true);
  }
});

test('详情按所有广告户共用的字节上限淘汰，超大详情不缓存，过期后重新获取', async () => {
  const cache = createLogDetailCache({maxBytes: 2048, ttlMs: 60_000});
  const big = {...expanded, content_log: ['a'.repeat(1200)]};
  saveDetail(cache, account, big);
  assert.equal(readPage(cache, account, [summary], range).step.done, true);
  saveDetail(cache, object, big);
  assert.equal(readPage(cache, account, [summary], range).step.value.path, oceanLogPaths.detail);
  saveDetail(cache, account, {...expanded, content_log: ['a'.repeat(4096)]});
  assert.equal(readPage(cache, account, [summary], range).step.value.path, oceanLogPaths.detail);
  assert.equal(readPage(cache, object, [summary], range).step.done, true);
  const short = createLogDetailCache({maxBytes: 8192, ttlMs: 10});
  saveDetail(short, account, expanded);
  await delay(20);
  assert.equal(readPage(short, account, [summary], range).step.value.path, oceanLogPaths.detail);
});

test('翻页限流和临时错误携带已读进度及退避时间，分页失效则停止续读', () => {
  const options = batchOptions();
  for (const [error, limited, retryAfterMs] of [
    [readLimit(oceanLogPaths.list, account, 40110, {'x-ratelimit-retryin': '68'}), true, 68_000],
    [new OceanApiError('http', 503), false, 10_000],
    [new OceanDeadlineError(), false, 10_000],
  ]) {
    const batch = operationLogBatch(account, range, options);
    batch.next();
    assert.equal(batch.next(page(Array(20).fill(log), 1, 21)).value.params.page, 2);
    const result = batch.throw(error).value;
    assert.equal(result.rows.length, 20);
    assert.equal(result.limited, limited);
    assert.equal(result.retryAfterMs, retryAfterMs);
    assert.equal(result.partial, true);
    const resume = operationLogBatch(account, range, {...options, next: result.next});
    assert.equal(resume.next().value.params.page, 2);
    assert.deepEqual(resume.next(page([log, log], 2, 22)), {done: true, value: {rows: [], partial: true}});
  }
});

test('列表与详情分别跨户间隔至少一秒，两个端点串行且更严的接口和单户配额仍生效', async () => {
  const {list, detail} = oceanLogPaths;
  const throttle = createOrgbravoReadThrottle();
  const deadline = AbortSignal.timeout(5000);
  const starts = new Map([[list, []], [detail, []]]);
  let active = 0, peak = 0;
  await Promise.all([[list, account], [list, object], [detail, account], [detail, object]].map(([path, id]) =>
    throttle.run(path, deadline, async start => {
      start();
      starts.get(path).push(performance.now());
      peak = Math.max(peak, ++active);
      await delay(20);
      active--;
    }, id)));
  assert.equal(peak, 1);
  for (const [path, [first, second]] of starts) {
    assert.equal(throttle.intervalMs(path, account), 1000);
    assert.ok(second - first >= 995);
  }
  assert.ok(starts.get(detail)[0] < starts.get(list)[1]);
  const strict = createOrgbravoReadThrottle({[list]: {qpm: 10}, [detail]: {qps: 8, accountQps: 1}});
  assert.equal(strict.intervalMs(list), 8572);
  assert.equal(strict.intervalMs(detail), 1000);
  assert.equal(strict.intervalMs(detail, account), 1429);
});

test('日志排队超过期限一半也不能越过调控、核心报表和素材补充', async () => {
  const throttle = createOceanThrottle({concurrency: 1, pathIntervalMs: 1, waitMs: 1200, queueLimit: 18});
  const deadline = AbortSignal.timeout(4000);
  const gate = Promise.withResolvers();
  const sent = [];
  const run = (path, supplement) => throttle.run(path, deadline, async start => {
    start();
    sent.push(path);
    if (path === oceanPaths.standard) await gate.promise;
  }, account, supplement);
  const work = [run(oceanPaths.standard, false), run(oceanLogPaths.list, true)];
  await setImmediate();
  await delay(650);
  work.push(run(oceanPaths.reportConfig, true), run(oceanPaths.report, false), run(oceanPaths.rooms, false));
  await setImmediate();
  gate.resolve();
  await Promise.all(work);
  assert.deepEqual(sent, [oceanPaths.standard, oceanPaths.rooms, oceanPaths.report, oceanPaths.reportConfig, oceanLogPaths.list]);
});

test('只读传输允许两个日志路径，单户、开发者和 HTTP 限流都不暂停主采集', async () => {
  for (const path of Object.values(oceanLogPaths)) {
    assert.ok(!Object.values(oceanPaths).includes(path));
    const throttle = createOrgbravoReadThrottle();
    const get = isolatedGet(throttle);
    assert.equal(readLimit(path, account, 40130).cooldownScope, 'readAccount');
    assert.equal(readLimit(path, account, 40110).cooldownScope, 'readPath');
    throttle.coolDown(60_000, path, account, undefined, 429);
    await assert.rejects(get(path, {advertiser_id: account}), {kind: 'cooldown', cooldownScope: 'readPath'});
    await assert.rejects(get(path + 'update/', {}), /白名单/u);
    for (const core of Object.values(oceanPaths)) throttle.check(core, account);
    const stats = throttle.readStats();
    assert.equal(stats.globalRetryAt, null);
    assert.equal(stats.paths[path].cooldownRejected, 1);
  }
});

test('连续通过目录核对的同户可续读，跨户、跨时段、撤权后再授权及目录中断均不复用游标', async () => {
  const throttle = createOrgbravoReadThrottle();
  throttle.coolDown(60_000, oceanLogPaths.list, account, 'readPath', 40100);
  const get = isolatedGet(throttle);
  const options = {cursors: new WeakMap(), deadline: AbortSignal.timeout(5000), cutoff: AbortSignal.abort()};
  const first = await readOperationLogs(get, account, range, options);
  assert.equal(first.partial, true);
  assert.deepEqual(first.rows, []);
  assert.ok(first.next);
  const old = new Map([[account, options.cursors], [object, new WeakMap()]]);
  const fresh = retainLogCursors(new Set([account]), old);
  assert.deepEqual([...fresh.keys()], [account]);
  const resume = {...options, cursors: fresh.get(account), next: first.next, cutoff: options.deadline};
  await assert.rejects(readOperationLogs(get, account, range, resume), {kind: 'cooldown', statusCode: 429});
  await assert.rejects(readOperationLogs(get, account, range, {...resume, next: {}}), /续读/u);
  await assert.rejects(readOperationLogs(get, object, range, resume), /续读/u);
  await assert.rejects(readOperationLogs(get, account, {...range, from: midnight}, resume), /续读/u);
  const removed = retainLogCursors(new Set([object]), fresh);
  for (const previous of [removed, undefined]) {
    assert.equal(retainLogCursors(new Set([account]), previous).has(account), false);
  }
});

test('跨批次处理已读取的同秒日志时保留次数和真实缺口，暂时未读完不计入最后一次的缺口', async () => {
  const get = isolatedGet(createOrgbravoReadThrottle());
  const full = {...log, content_log: Array(128).fill('中'.repeat(8192))};
  for (const partial of [false, true]) {
    const cursors = new WeakMap(), next = {};
    const {entries} = operationLogPage(page([full, full], 1, 2), account, range);
    cursors.set(next, {accountId: account, window: range, pending: [], entries, partial, skipDetails: false});
    const options = {cursors, next, deadline: AbortSignal.timeout(5000), cutoff: AbortSignal.timeout(4000)};
    const first = await readOperationLogs(get, account, range, options);
    assert.equal(first.rows.length, 1);
    assert.equal(first.partial, true);
    assert.ok(first.next);
    const last = await readOperationLogs(get, account, range, {...options, next: first.next});
    assert.deepEqual(last, {rows: first.rows, partial});
  }
});

test('后续列表页遇到授权失败仍抛出鉴权错误，详情单独失败保留摘要与缺口', async () => {
  const get = isolatedGet(createOrgbravoReadThrottle());
  const cursors = new WeakMap(), next = {};
  const options = {cursors, next, deadline: AbortSignal.timeout(5000), cutoff: AbortSignal.timeout(4000)};
  const state = {accountId: account, window: range, partial: false, skipDetails: false};
  cursors.set(next, {...state, pending: [{...range, page: 2, total: 21}], entries: [{row, secondId: null}]});
  await assert.rejects(readOperationLogs(get, account, range, options), error =>
    error instanceof OceanAccessError && isOceanReadDenied(error));
  cursors.set(next, {...state, pending: [], entries: [{row, secondId: large}]});
  assert.deepEqual(await readOperationLogs(get, account, range, options), {rows: [row], partial: true});
  assert.ok(isOceanReadDenied(new OceanApiError('business', 40113)));
  assert.equal(isOceanReadDenied(readLimit(oceanLogPaths.list, account, 40130)), false);
});

test('演示服务未提供日志时保持同户采集，刷新目录会中止旧目录下的日志读取', async t => {
  const sent = [];
  const source = await startDemoSources({now: Date.now, openedAt: midnight, observe: (path, params) => sent.push({path, params})});
  t.after(() => source.close());
  const {ocean} = source;
  const {accountId} = demoAccounts[0];
  await ocean.directory();
  const read = signal => ocean.operationLogs(accountId, midnight - 1, midnight + 1999, signal);
  await assert.rejects(read(), /HTTP 400/u);
  assert.deepEqual(sent.at(-1), {path: '2/tools/log_search/', params: {advertiser_id: accountId,
    start_time: '2026-12-15 00:00:00', end_time: '2026-12-15 00:00:01', page: 1, page_size: 20}});
  assert.ok((await ocean.awemes(accountId)).length > 0);
  assert.equal(sent.filter(({path}) => path === oceanPaths.grants).length, 1);
  await assert.rejects(read(AbortSignal.abort()), OceanDeadlineError);
  await assert.rejects(ocean.operationLogs(account, midnight, midnight), OceanAccessError);
  const changed = error => isDirectoryChange(ocean, error) && !isOceanReadDenied(error);
  await assert.rejects(ocean.operationLogs(accountId, midnight, midnight, undefined, {}), TypeError);
  const interrupted = assert.rejects(read(), changed);
  await Promise.all([interrupted, ocean.directory()]);
  assert.ok((await ocean.awemes(accountId)).length > 0);
});
