import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate as drain} from 'node:timers/promises';

const day = '2026-12-22', origin = Date.parse(day + 'T12:00:00+08:00');
const deviceId = 'room-readiness';

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {demoAccounts, demoAnchorLabels, startDemoSources} = await import(`../${company}/scripts/${company}-demo-data.mjs`);
  const {createCenter, updateAccount} = await load('center');
  const {createCenterStore, flags} = await load('center-store');
  const {roomGroups, orderSamples, saveOrders} = await load('center-rooms');
  const {assertRoomCurrent, inspectRoom, roomIdentity} = await load('room-managed');
  const {roomPlan} = await load('room-plan');
  const {inspectManaged} = await load('managed-policy');
  const {createManaged} = await load('managed');
  const {createSafety} = await load('safety');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const accountIds = demoAccounts.slice(0, 2).map(row => row.accountId);
  const [a, b] = accountIds;
  const {roomId} = demoAccounts[0].host;
  const grant = {action: 'start', roomId, accountIds, targetCostFen: 5000, targetOrders: 100, model: 'offline'};

  async function workspace(t) {
    let at = origin;
    const now = () => at;
    const source = await startDemoSources({now, openedAt: at - 600_000, standalone: true});
    assert.equal(new URL(source.url).hostname, '127.0.0.1');
    const db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    const center = createCenter({db, now, ocean: source.ocean, roundBudgetMs: 10_000, ...(company === 'orgbravo'
      ? {orders: source.orders, orderNames: demoAnchorLabels} : {adScope: 'account'})});
    const limit = {deviceId, principal: deviceId, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
    const rights = scopeOf(limit, initialPolicy(limit, false), new Map());
    const scopeFor = id => id === deviceId && {...rights, operatorId: id};
    const safety = createSafety({db, now, scopeFor, snapshot: center.snapshot, readDetail: store.detail});
    const reads = [], requests = [];
    function readState(scope, signal) {
      signal.throwIfAborted();
      reads.push(scope);
      return {...center.snapshot(deviceId, rights.accountIds, scope), controlAccountIds: rights.controlAccountIds};
    }
    function refreshRoom(ids, signal) {
      signal.throwIfAborted();
      requests.push(ids);
      return center.refresh(deviceId, rights.accountIds, ids, {coalesce: true});
    }
    const send = async ({request}, signal) => {
      signal.throwIfAborted();
      return {ok: true, data: await safety.dispatch(deviceId, request)};
    };
    const desk = createManaged({now, lifetime: t.signal, readState, refreshRoom, send});
    t.after(async () => {
      await desk.close();
      await safety.close();
      await center.close();
      await source.close();
      const writes = db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n;
      db.close();
      assert.equal(writes, 0);
    });
    await center.tick();
    const lookup = id => store.accounts().find(row => row.accountId === id);
    for (const id of accountIds) assert.equal(lookup(id)?.data.detail.at, origin, '等待本地中心完成首次明细采集');
    const view = scope => readState(scope, t.signal);
    function job() {
      const roomSummary = readState('summary', t.signal);
      const identity = roomIdentity(roomSummary.rooms.find(row => row.roomId === roomId));
      return {grant, controller: new AbortController(), roomSummary, identity};
    }
    function detail(id, issues, time) {
      const account = lookup(id);
      updateAccount(store, account, 'detail', {...store.detail(id), partial: !!issues.length, issues,
        settingsAt: time, materialsAt: time}, time, day);
      store.save(account, flags.detail);
    }
    function cost(id, fen, time) {
      const account = lookup(id);
      updateAccount(store, account, 'cost', fen, time, day);
      store.save(account, flags.cost);
    }
    function zeroSpendRoom() {
      const details = new Map(accountIds.map(id => [id, store.detail(id)]));
      store.directory([], at);
      store.directory(demoAccounts.slice(0, 2), at);
      const {host} = demoAccounts[0];
      for (const account of store.accounts()) {
        const main = account.accountId === a;
        updateAccount(store, account, 'awemes', [{awemeId: host.awemeId, name: host.name}], at, day);
        updateAccount(store, account, 'rooms', [{...host, startedAt: at - 600_000, endedAt: null, status: 'LIVING',
          reportedSpendFen: main ? 5500 : 0, reportedPaid: main ? 2 : 0}], at, day, false);
        updateAccount(store, account, 'cost', main ? 5500 : undefined, at, day);
        updateAccount(store, account, 'detail', details.get(account.accountId), at, day);
        store.save(account, 0);
      }
      if (company === 'orgbravo') {
        const batch = roomGroups(store.accounts(), at, demoAnchorLabels);
        const rows = batch.map(({query}) => ({...query, partial: false, count: 2, basis: {through: at, count: 2}}));
        saveOrders(store, batch, {asOf: at, rows, partial: false}, at, batch.map(group => orderSamples(group, at)));
      }
    }
    const inspect = current => inspectRoom({readState, refreshRoom, now}, current);
    return {at: elapsed => { at = origin + elapsed; }, now, tick: center.tick, reads, requests, lookup, detail, cost,
      view, job, inspect, rights, desk, safety, zeroSpendRoom};
  }

  test(company + ' 归属待核只查摘要，不带动同场户刷新，持续两个采集周期后明确停止', async t => {
    const f = await workspace(t);
    f.detail(b, ['marketingOwner'], origin);
    const job = f.job();
    for (const elapsed of [0, 30_000, 60_000, 90_000, 120_000]) {
      f.at(elapsed);
      if (elapsed && elapsed % 60_000 === 0) {
        await f.tick();
        f.detail(b, ['marketingOwner'], f.now());
      }
      if (elapsed === 120_000) {
        await assert.rejects(f.inspect(job), {status: 409, message: /标准版单元归属待核.*停止/u});
        break;
      }
      assert.equal(await f.inspect(job), null);
      assert.match(job.roomWait.message, new RegExp(b + '.*标准版单元归属待核', 'u'));
      assert.equal(job.roomWait.nextAt, f.now() + 30_000);
    }
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.reads, Array(5).fill('summary'));
  });

  test(company + ' 整场接管仅补采已过期户一次，连续缺读退避，恢复后重读两户', async t => {
    const f = await workspace(t);
    f.detail(a, [], origin - 120_000);
    const job = f.job();
    assert.equal(await f.inspect(job), null);
    assert.deepEqual(f.requests, [[a]]);
    assert.ok(f.lookup(a).pending);
    assert.equal(f.lookup(b).pending, 0);
    assert.equal(job.roomWait.nextAt, origin + 5_000);
    assert.equal(await f.inspect(f.job()), null);
    assert.deepEqual(f.requests, [[a]]);
    f.at(5_000);
    assert.equal(await f.inspect(job), null);
    assert.equal(job.roomWait.nextAt, origin + 15_000);
    await f.tick();
    f.at(15_000);
    const ready = await f.inspect(job);
    assert.equal(JSON.parse(ready.input).广告户.length, 2);
    assert.equal(job.roomWait, null);
    assert.deepEqual(f.requests, [[a]]);
    assert.deepEqual(f.reads, ['summary', 'summary', 'summary', 'summary', undefined]);
  });

  test(company + ' 等待中的缺读户和原因轮换，仍按首次等待时间在三分钟内停止', async t => {
    const f = await workspace(t);
    f.cost(b, null, origin);
    const job = f.job();
    const checks = [0, 5_000, 15_000, 35_000, 65_000, 95_000, 125_000, 155_000, 180_000];
    for (const [i, elapsed] of checks.entries()) {
      f.at(elapsed);
      if (elapsed === 65_000 || elapsed === 125_000) {
        await f.tick();
        f.detail(a, elapsed === 65_000 ? ['materialsMarketing'] : [], f.now());
        f.cost(b, elapsed === 65_000 ? 5_500 : null, f.now());
      }
      if (elapsed === 180_000) {
        await assert.rejects(f.inspect(job), {status: 409, message: /当日消耗待核.*等待超时/u});
        break;
      }
      assert.equal(await f.inspect(job), null);
      assert.equal(job.roomWait.code, elapsed >= 65_000 && elapsed < 125_000 ? 'materials' : 'cost');
      assert.equal(job.roomWait.nextAt, origin + checks[i + 1]);
    }
    assert.deepEqual(f.reads, Array(checks.length).fill('summary'));
    assert.deepEqual(f.requests, []);
  });

  test(company + ' 仅素材缺失可只读分析，不能借健康同伴、已过期户或错峰更新绕开整场核验', async t => {
    const f = await workspace(t);
    f.detail(a, ['materialsMarketing'], origin);
    f.detail(b, [], origin - 140_000);
    const job = f.job();
    assert.equal(await f.inspect(job), null);
    assert.match(job.roomWait.message, /仅支持只读分析/u);
    assert.throws(() => roomPlan(f.view(), grant, origin, []), {status: 409});
    f.at(5_000);
    f.detail(a, [], f.now());
    assert.equal(await f.inspect(job), null);
    f.at(15_000);
    f.detail(b, [], f.now());
    const ready = await f.inspect(job);
    assert.equal(ready.readyUntil, origin + 120_000);
    assert.deepEqual(f.requests, []);
    assert.equal(ready.baseline.dailyReports.get(a).detailAt, origin + 5_000);
    assert.equal(ready.baseline.dailyReports.get(b).detailAt, origin + 15_000);
  });

  test(company + ' 80 秒先等在途更新，复核按两户最早时点截止，日报同刻冲突时拒绝', async t => {
    const f = await workspace(t);
    f.detail(b, [], origin - 80_000);
    const job = f.job();
    assert.equal(await f.inspect(job), null);
    assert.equal(job.roomWait.code, 'expiring');
    f.at(5_000);
    const ready = await f.inspect(job);
    assert.equal(ready.readyUntil, origin + 40_000);
    job.evidence = ready.baseline;
    f.cost(a, f.lookup(a).data.cost.value + 1, origin);
    await assert.rejects(f.inspect(job), {status: 409, message: /同一时点/u});
    assert.deepEqual(f.requests, []);
  });

  test(company + ' 定向复核保留另一户摘要，最早到期前一毫秒有效，到期后不得提交', async t => {
    const f = await workspace(t);
    f.detail(b, [], origin - 70_000);
    const job = f.job(), ready = await f.inspect(job);
    assert.equal(ready.readyUntil, origin + 50_000);
    const current = () => assertRoomCurrent(f.view(a), grant, job.identity, f.now(), ready.baseline);
    f.at(49_999);
    assert.doesNotThrow(current);
    f.at(50_000);
    assert.throws(current, {status: 409});
    f.detail(b, ['marketingOwner'], f.now());
    assert.throws(current, {status: 409});
    f.detail(b, [], f.now());
    assert.doesNotThrow(current);
    assert.deepEqual(f.requests, []);
  });

  test(company + ' 旧摘要虽在两分钟内，仍不得回退已核实的整场读数', async t => {
    const f = await workspace(t);
    const older = f.view(a);
    f.at(60_000);
    await f.tick();
    for (const account of older.accounts) {
      f.detail(account.accountId, [], account.detailAt);
      f.cost(account.accountId, account.costFen, account.costAt);
    }
    const job = f.job(), ready = await f.inspect(job);
    assert.ok(older.asOf < ready.baseline.asOf);
    assert.throws(() => assertRoomCurrent(older, grant, job.identity, f.now(), ready.baseline),
      {status: 409, message: /整场.*回退/u});
    assert.deepEqual(f.requests, []);
  });

  test(company + ' 本场零消耗且日报确认无行才允许独立只读，金额无效或无行证据过期均不能放量', async t => {
    const f = await workspace(t);
    f.zeroSpendRoom();
    const first = f.job(), ready = await f.inspect(first);
    const data = JSON.parse(ready.input);
    const current = () => assertRoomCurrent(f.view(a), grant, first.identity, f.now(), ready.baseline);
    const template = {accountId: a, awemeId: ready.room.awemeId, edition: 'standard', templateId: 'offline',
      fingerprint: 'a'.repeat(64), budgetFen: 20000, bidFen: 1200, expiresAt: origin + 60_000};
    const plan = () => roomPlan(f.view(), grant, origin, [template]);
    const qualified = () => inspectManaged(f.view(), {...grant, accountId: a, targets: []}, origin).canIncrease;
    assert.equal(qualified(), true);
    assert.equal(data.允许放量, false);
    assert.ok(data.广告户.every(row => row.当日广告.every(ad => !ad.允许操作.includes('enable'))));
    assert.equal(data.广告户[1].日报缺失, true);
    assert.ok(data.广告户[1].当日广告.every(row => !row.允许操作.length));
    assert.equal(JSON.parse(plan().input).已授权模板.length, 1);
    assert.doesNotThrow(current);
    f.cost(b, undefined, origin - 1);
    assert.throws(current, {status: 409, message: /回退/u});
    for (const [value, time] of [[null, origin], [undefined, origin - 120_000]]) {
      f.cost(b, value, time);
      const job = f.job();
      assert.equal(await f.inspect(job), null);
      assert.equal(job.roomWait.code, 'cost');
      assert.throws(current, {status: 409});
      const blocked = JSON.parse(plan().input);
      assert.equal(qualified(), false);
      assert.equal(blocked.允许放量, false);
      assert.deepEqual(blocked.已授权模板, []);
    }
    assert.deepEqual(f.requests, []);
  });

  test(company + ' 非目标户日报无行，独立复核按查询时刻截止，跨过截止点不得提交', async t => {
    const f = await workspace(t);
    f.zeroSpendRoom();
    f.cost(b, undefined, origin - 70_000);
    const job = f.job(), ready = await f.inspect(job);
    assert.equal(ready.readyUntil, origin + 50_000);
    const current = () => assertRoomCurrent(f.view(a), grant, job.identity, f.now(), ready.baseline);
    f.at(49_999);
    assert.doesNotThrow(current);
    f.at(50_000);
    assert.throws(current, {status: 409});
    assert.deepEqual(f.requests, []);
  });

  test(company + ' 归属恢复后任一户撤权仍立即拒绝，取消的等待不再读取', async t => {
    const f = await workspace(t);
    f.detail(a, ['tasksOwner'], origin);
    const job = f.job();
    assert.equal(await f.inspect(job), null);
    assert.match(job.roomWait.message, /定向溢价任务归属待核/u);
    f.at(30_000);
    f.detail(a, [], f.now());
    f.rights.controlAccountIds = [a];
    await assert.rejects(f.inspect(job), {status: 403});
    job.controller.abort();
    await assert.rejects(f.inspect(job), {name: 'AbortError'});
    assert.deepEqual(f.reads, ['summary', 'summary']);
    assert.deepEqual(f.requests, []);
  });

  test(company + ' 整场真实租约等待归属期间不调模型、不申请动作，人工停止后释放所有户', async t => {
    const f = await workspace(t);
    f.detail(a, ['standardOwner'], origin);
    await f.desk.dispatch(grant, t.signal);
    await drain();
    const {sessions: [session]} = await f.desk.dispatch({action: 'status'}, t.signal);
    assert.equal(session.state, 'running', session.message);
    assert.match(session.message, /智擎项目归属待核/u);
    assert.equal(session.actions, 0);
    assert.equal(session.nextAt, origin + 30_000);
    assert.deepEqual(f.safety.roomAccounts(f.now()), new Set(accountIds));
    await f.desk.stopRoom(roomId);
    assert.equal(f.safety.roomAccounts(f.now()).size, 0);
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.reads, ['summary']);
  });
}
