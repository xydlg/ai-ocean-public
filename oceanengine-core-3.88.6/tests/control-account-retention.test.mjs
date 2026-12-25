import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {loadRuntime} from '../api/orgbravo-runtime.mjs';
import {oceanPaths} from '../gateway/src/orgalpha/ocean-data.mjs';
import {createOceanThrottle} from '../gateway/src/orgalpha/ocean-throttle.mjs';

const runtime = await loadRuntime();
for (const [tenant, paths, create] of [['orgbravo', runtime.oceanPaths, runtime.createOceanThrottle],
  ['orgalpha', oceanPaths, createOceanThrottle]]) {
  test(tenant + ' 读取时序与统计不清除原户退避，成功八次后恢复，其他户及紧急核验遵守原作用域', async () => {
    const throttle = create({concurrency: 6, reserveEmergency: true, pathIntervalMs: 3, waitMs: 2000,
      queueLimit: 32, repeatWindowsMs: {[paths.standard]: 5000}});
    const path = paths.standard, a = '3886201', b = '3886202';
    const read = (id, emergency) => throttle.run(path, AbortSignal.timeout(5000), async start => {
      start();
      const content = await readFile(new URL('../api/control-capacity.mjs', import.meta.url));
      assert.ok(content.byteLength);
    }, id, false, emergency);
    throttle.coolDown(350, path, a, 'readAccount', 40130);
    for (let i = 0; i < 3; i++) {
      assert.equal(throttle.readTiming(path, a).intervalMs, 6);
      assert.ok(throttle.readTiming(path, a).retryAfterMs > 0);
      assert.equal(throttle.readTiming(path, b).retryAfterMs, 0);
      assert.equal(throttle.readStats().paths[path].requests, 0);
    }
    await assert.rejects(read(a, true), {kind: 'cooldown'});
    await read(b, true);
    await sleep(370);
    assert.equal(throttle.readTiming(path, a).retryAfterMs, 0);
    assert.equal(throttle.readTiming(path, a).intervalMs, 6);
    assert.equal(throttle.readTiming(path, b).intervalMs, 3);
    for (let i = 0; i < 8; i++) {
      assert.equal(throttle.readStats().paths[path].recovering, true);
      await read(a, false);
    }
    const stats = throttle.readStats();
    assert.equal(stats.paths[path].recovering, false);
    assert.equal(stats.paths[path].requests, 9);
    assert.ok(!JSON.stringify(stats).includes(a));
    assert.equal(throttle.readTiming(path, a).intervalMs, 3);
    throttle.coolDown(15_000, path, a, 'readAccount', 40130);
    assert.equal(throttle.readTiming(path, a).intervalMs, 12);
    assert.equal(throttle.readTiming(path, b).intervalMs, 3);
  });
}
