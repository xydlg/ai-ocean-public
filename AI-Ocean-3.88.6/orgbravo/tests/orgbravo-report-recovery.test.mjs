import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {oceanPaths} from '../src/orgbravo/ocean-data.mjs';
import {createOceanThrottle, readLimit} from '../src/orgbravo/ocean-throttle.mjs';

test('报表慢于单户间隔时，读完后登记的 40130 仍只限制原户', async () => {
  const {report} = oceanPaths;
  const throttle = createOceanThrottle({concurrency: 2, queueLimit: 8, waitMs: 3000,
    pathIntervalMs: 2, reportIntervalMs: 3, accountIntervalMs: 8});
  const read = id => throttle.run(report, AbortSignal.timeout(3000), async begin => {
    begin();
    await delay(30);
    return readFile(new URL(import.meta.url));
  }, id);
  const first = await read('1001');
  const limit = readLimit(report, '1001', 40130, {'retry-after': '5'});
  throttle.coolDown(limit.retryAfterMs, report, '1001', limit.cooldownScope, limit.code);
  assert.equal(throttle.intervalMs(report, '1001'), 16);
  assert.equal(throttle.intervalMs(report, '1002'), 8);
  assert.equal(throttle.intervalMs(report), 3);
  await assert.rejects(read('1001'), {cooldownScope: 'reportAccount', kind: 'cooldown'});
  assert.deepEqual(await read('1002'), first);
});

test('智擎清单短期再次限流后跨户保留两倍间隔，复发窗口结束才恢复原速', async () => {
  const {standard, marketing, rooms} = oceanPaths;
  const throttle = createOceanThrottle({concurrency: 2, queueLimit: 8, waitMs: 2000,
    pathIntervalMs: 5, repeatWindowsMs: {[standard]: 1800}});
  const deadline = AbortSignal.timeout(8000);
  const starts = [];
  const read = id => throttle.run(standard, deadline, async begin => {
    begin();
    starts.push(performance.now());
    return readFile(new URL(import.meta.url));
  }, id);
  const limit = readLimit(standard, '101', 40100, {'retry-after': '0.04'});
  for (const multiple of [2, 4]) {
    const ms = throttle.coolDown(limit.retryAfterMs, standard, '101', limit.cooldownScope);
    assert.equal(throttle.intervalMs(standard), multiple * 5);
    await assert.rejects(read('102'), {cooldownScope: 'readPath', kind: 'cooldown'});
    await delay(ms + 5);
    for (let i = 0; i < 8; i++) await read(i % 2 ? '101' : '102');
  }
  for (let i = 0; i < 16; i++) await read(i % 2 ? '101' : '102');
  assert.equal(throttle.intervalMs(standard), 10);
  assert.equal(throttle.intervalMs(standard, '103'), 10);
  assert.ok(starts.at(-1) - starts.at(-8) >= 69);
  assert.equal(throttle.intervalMs(marketing), 5);
  assert.equal(throttle.intervalMs(rooms), 5);
  await delay(1810);
  assert.equal(throttle.intervalMs(standard), 5);
});

test('同一户短期再次受限，报表恢复保留两倍间隔至窗口结束，其他户和直播不受影响', async () => {
  const {report, rooms} = oceanPaths;
  const throttle = createOceanThrottle({concurrency: 3, queueLimit: 8, waitMs: 3000,
    pathIntervalMs: 2, reportIntervalMs: 3, accountIntervalMs: 8, repeatWindowsMs: {[report]: 2500}});
  const id = '1001';
  const deadline = AbortSignal.timeout(10_000);
  const interval = () => throttle.intervalMs(report, id);
  const starts = [];
  const read = () => throttle.run(report, deadline, async markStart => {
    markStart();
    starts.push(performance.now());
    return readFile(new URL(import.meta.url));
  }, id);
  const cool = () => {
    const limit = readLimit(report, id, 40130, {'retry-after': '0.05'});
    return throttle.coolDown(limit.retryAfterMs, report, id, limit.cooldownScope);
  };
  async function batch(ms) {
    for (let i = 0; i < 8; i++) {
      assert.equal(interval(), ms);
      await read();
    }
  }
  await read();
  await delay(cool() + 5);
  await batch(16);
  assert.equal(interval(), 8);
  await read();
  const remaining = cool();
  const until = performance.now() + remaining + 2500;
  await assert.rejects(read(), {cooldownScope: 'reportAccount', kind: 'cooldown'});
  assert.equal(throttle.intervalMs(report, '1002'), 8);
  assert.equal(throttle.intervalMs(report), 3);
  assert.equal(throttle.intervalMs(rooms, id), 2);
  await delay(remaining + 5);
  await batch(32);
  await batch(16);
  await batch(16);
  assert.ok(starts.at(-1) - starts.at(-8) >= 7 * 16 - 1);
  await delay(Math.max(1, Math.ceil(until - performance.now())) + 10);
  assert.equal(interval(), 8);
  await read();
  cool();
  assert.equal(interval(), 16);
});
