import assert from 'node:assert/strict';
import test from 'node:test';

for (const tenant of ['orgbravo', 'orgalpha']) {
  const {demoAccounts, startDemoSources} = await import(`../${tenant}/scripts/${tenant}-demo-data.mjs`);
  const {oceanPaths, OceanAwemeChangeError, OceanDeadlineError} = await import(`../${tenant}/src/${tenant}/ocean-data.mjs`);
  const {isDirectoryChange} = await import(`../${tenant}/src/${tenant}/ocean.mjs`);
  const {beijingDay} = await import(`../${tenant}/src/simple/today-live-rooms-time.mjs`);
  const [{accountId, host}, other] = demoAccounts;

  async function open(t) {
    const calls = [];
    const source = await startDemoSources({now: Date.now, openedAt: Date.now() - 300_000,
      observe(path, params) { calls.push([path, params.advertiser_id]); }});
    t.after(() => source.close());
    const {ocean} = source;
    await ocean.directory();
    const count = (path, id) => calls.filter(([p, advertiser]) => p === path && advertiser === id).length;
    const rooms = signal => ocean.rooms(accountId, [host.awemeId], beijingDay(Date.now()), signal);
    return {ocean, count, rooms};
  }

  test(tenant + ' 同轮同户只查一次授权，场次各自读取，下一次主动核验仍读新值', async t => {
    const {ocean, count, rooms} = await open(t);
    const [a, b, first, second, otherRows] = await Promise.all([
      ocean.awemes(accountId), ocean.awemes(accountId), rooms(), rooms(), ocean.awemes(other.accountId),
    ]);
    assert.equal(count(oceanPaths.awemes, accountId), 1);
    assert.equal(count(oceanPaths.awemes, other.accountId), 1);
    assert.equal(count(oceanPaths.rooms, accountId), 2);
    assert.ok(first.length && otherRows.length);
    assert.deepEqual(first, second);
    assert.deepEqual(a, b);
    a[0].awemeId = 'changed';
    assert.notEqual(a[0].awemeId, b[0].awemeId);
    assert.deepEqual(await ocean.awemes(accountId), b);
    assert.equal(count(oceanPaths.awemes, accountId), 2);
  });

  test(tenant + ' 同一取消信号下共享核验，独立信号隔离，已开始的读取不能替代下一轮', async t => {
    const {ocean, count, rooms} = await open(t);
    const shared = new AbortController(), independent = new AbortController();
    await Promise.all([rooms(shared.signal), rooms(shared.signal), rooms(independent.signal)]);
    assert.equal(count(oceanPaths.awemes, accountId), 2);
    assert.equal(count(oceanPaths.rooms, accountId), 3);
    const first = ocean.awemes(accountId);
    await Promise.resolve();
    await Promise.all([first, ocean.awemes(accountId)]);
    assert.equal(count(oceanPaths.awemes, accountId), 4);
  });

  test(tenant + ' 场次与明细共享同一轮授权查询，明细仍核对完整抖音号列表', async t => {
    const {ocean, count, rooms} = await open(t);
    const signal = AbortSignal.timeout(3000);
    const day = beijingDay(Date.now());
    const policy = {scope: tenant, force: true, at: Date.now(), awemeIds: [host.awemeId]};
    const mismatch = ocean.detail(accountId, day, undefined, signal, [host.awemeId], policy);
    const [, rows] = await Promise.all([assert.rejects(mismatch, OceanAwemeChangeError), rooms(signal)]);
    assert.ok(rows.length);
    assert.equal(count(oceanPaths.awemes, accountId), 1);
    assert.equal(count(oceanPaths.report, accountId), 0);
  });

  test(tenant + ' 目录切换拒绝旧轮，取消不影响独立核验', async t => {
    const {ocean, rooms} = await open(t);
    const old = [ocean.awemes(accountId), ocean.awemes(accountId)].map(pending =>
      assert.rejects(pending, error => isDirectoryChange(ocean, error)));
    await Promise.all([...old, ocean.directory()]);
    const cancel = new AbortController();
    const cancelled = assert.rejects(rooms(cancel.signal), OceanDeadlineError);
    const valid = rooms(new AbortController().signal);
    cancel.abort();
    const [, rows] = await Promise.all([cancelled, valid]);
    assert.ok(rows.length);
  });
}
