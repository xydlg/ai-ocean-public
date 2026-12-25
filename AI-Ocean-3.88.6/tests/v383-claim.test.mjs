import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate as flush, setTimeout as delay} from 'node:timers/promises';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const day = '2026-12-22', origin = Date.parse(day + 'T11:00:00+08:00');
const roomId = '401', accountId = '402', awemeId = 'claim_383', anchorId = '403', id = '404';
const names = {[awemeId]: '本地验收'}, device = 'desk';
const grant = {action: 'start', roomId, accountId, targets: [{edition: 'standard', id, enable: false, pause: true}],
  durationMinutes: 3, maxActions: 1, targetCostFen: 1200, targetOrders: 25, model: 'local-sqlite'};

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createCenterStore, flags} = await load('center-store');
  const {updateAccount} = await load('center');
  const {roomGroups, visibleRooms, orderSamples, saveOrders, hasAwemes} = await load('center-rooms');
  const coverage = company === 'orgbravo' ? await load('center-coverage') : null;
  const {createManaged, managedLimitMessage} = await load('managed');
  const {inspectManaged} = await load('managed-policy');
  const {createSafety} = await load('safety');
  const {createLearning} = await load('learning');
  const {managedAnalysisReferences} = await load('client-analysis');
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {createOperations} = await load('operations');
  const {createLoopbackWriter} = await load('writer');
  const protocol = await load('spi-protocol');
  const ordersEnabled = company === 'orgbravo';

  function session(t, age, zeroAge) {
    const ids = zeroAge === undefined ? [accountId] : [accountId, '405'];
    let at = origin, rights = ids;
    const now = () => at;
    const db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    store.directory(ids.map(accountId => ({accountId, name: '本地广告户' + accountId})), at);
    function zero(stamp) {
      if (ids.length === 1) return;
      const row = store.accounts()[1];
      updateAccount(store, row, 'awemes', [{awemeId, name: names[awemeId]}], at, day);
      updateAccount(store, row, 'cost', undefined, stamp, day);
      updateAccount(store, row, 'rooms', [{roomId, anchorId, awemeId, status: 'LIVING', endedAt: null,
        startedAt: origin - 600_000, reportedSpendFen: 0, reportedPaid: 0}], at, day, false);
      store.save(row, 0);
    }
    if (ids.length > 1) zero(at - zeroAge);
    let [account] = store.accounts();
    updateAccount(store, account, 'awemes', [{awemeId, name: names[awemeId]}], at, day);
    updateAccount(store, account, 'cost', 1200, at, day);
    updateAccount(store, account, 'rooms', [{roomId, anchorId, awemeId, status: 'LIVING', endedAt: null,
      startedAt: origin - 600_000, reportedSpendFen: 1200, reportedPaid: 2}], at, day, false);
    const ad = {id, projectId: id, awemeId, enabled: true, shows: 150, clicks: 8, spendFen: 1200, paid: 2,
      budgetFen: 50000, bidFen: 1000, bidField: 'cpa_bid', budgetMode: 'BUDGET_MODE_DAY'};
    function detail(stamp, settingsAt) {
      updateAccount(store, account, 'detail', {partial: false, standard: [{...ad}], tasks: [], marketing: [], materials: [],
        ...(settingsAt && {settingsAt, materialsAt: stamp, issues: []})}, stamp, day);
      store.save(account, flags.detail);
    }
    if (age === null) store.save(account, 0);
    else detail(at - age);
    function orders() {
      if (!ordersEnabled) return;
      const groups = roomGroups(store.accounts(), at, names);
      const rows = groups.map(({query}) => ({...query, count: 2, partial: false, basis: {through: at, count: 2}}));
      saveOrders(store, groups, {rows, asOf: at, partial: false}, at, groups.map(group => orderSamples(group, at)));
      [account] = store.accounts();
    }
    orders();
    function collectAt(stamp) {
      at = stamp;
      updateAccount(store, account, 'cost', 1200, at, day);
      updateAccount(store, account, 'rooms', [{roomId, anchorId, awemeId, status: 'LIVING', endedAt: null,
        startedAt: origin - 600_000, reportedSpendFen: 1200, reportedPaid: 2}], at, day, false);
      zero(at);
      detail(at);
      orders();
    }
    function snapshot() {
      const rooms = visibleRooms(store, roomGroups(store.accounts(), at, names), new Set(ids), names, at, ordersEnabled,
        coverage?.createSpendCoverage(store.accounts(), at, hasAwemes));
      if (!ordersEnabled) for (const room of rooms) {
        room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account', ordersEnabled,
          targetCostFen: grant.targetCostFen, targetCount: grant.targetOrders}, at);
        delete room.adSamples;
      }
      const accounts = store.accounts().map(({accountId, data, pending}) => ({accountId, awemes: data.awemes.rows,
        detailAt: data.detail.settingsAt ?? data.detail.at ?? null, detail: store.detail(accountId) ?? null, costFen: data.cost.value,
        ...(data.detail.issues && {metricsAt: data.detail.at, detailIssues: data.detail.issues}),
        ...(data.cost.noRecord ? {costAt: null, costQueriedAt: data.cost.at} : {costAt: data.cost.at}),
        detailPartial: false, detailOmitted: false, stale: !!pending || !data.detail.at}));
      return {company, version: '2.0', asOf: at, controlAccountIds: rights, accounts, rooms,
        health: {directoryReady: true, directoryAt: store.verifiedAt(), ordersEnabled, knowledgeAccountIds: rights,
          knowledge: {admin: true, local: true, read: true, revision: 'c'.repeat(64)}}};
    }
    const write = createLoopbackWriter({appId: protocol[company + 'AppId'], now, port: 1, socketPath: '/dev/null/unused.sock'});
    const refresh = (key, allowed, ids) => ids.forEach(id => {
      assert.equal(key, device);
      assert.ok(allowed.includes(id));
      store.request(id, flags.detail);
    });
    const operations = createOperations({db, now, snapshot, controlIdsFor: () => rights, readDetail: store.detail, write, refresh});
    const limit = {deviceId: device, principal: device, maxViewIds: rights, maxControlIds: rights, deviceExpiresAt: null};
    const scope = scopeOf(limit, initialPolicy(limit, false), new Map());
    const scopeFor = key => key === device && {...scope, operatorId: device};
    const safety = createSafety({db, now, snapshot, scopeFor, readDetail: store.detail});
    const learning = createLearning({db, scope: 'd'.repeat(64), now, demo: false});
    db.exec('CREATE TABLE inputs(at INTEGER, data TEXT) STRICT');
    const evaluate = db.prepare(`INSERT INTO inputs VALUES(?,?) RETURNING CASE
      WHEN json_extract(data, '$.当日授权对象[0].允许开启') THEN json_object('action','enable','index',1)
      WHEN json_extract(data, '$.本场消耗分') > coalesce(json_extract(data, '$.目标实单成本分'), json_extract(data, '$.目标付费成本分'))
        * coalesce(json_extract(data, '$.本场实单数'), json_extract(data, '$.本场归因付费次数'))
      THEN json_object('action','pause','index',1) ELSE json_object('action','hold') END AS text`);
    const pending = [], commands = [];
    const run = {ad, snapshot, pending, commands, now, detail, collectAt, learning, withdraw() { rights = []; },
      advance(ms) { at += ms; }, inputs: () => db.prepare('SELECT data FROM inputs').all().map(row => JSON.parse(row.data))};
    const manager = createManaged({lifetime: t.signal, now, readState: snapshot, learning: {
      begin: values => run.history && learning.begin(values),
      async managedReferences(options) {
        const reference = await managedAnalysisReferences({...options, now});
        run.history();
        return reference;
      }},
      async send(request) {
        commands.push(request.request?.action ?? request.action);
        if (request.action === 'workspace') return {ok: true, data: await safety.dispatch(device, request.request)};
        return operations.dispatch(device, request);
      },
      async chat({input, beforeSend, signal}) {
        await beforeSend(signal);
        const result = {...evaluate.get(at, input)};
        run.evaluated?.();
        return result;
      },
      async preflight(id, previous, signal, probe) {
        signal.throwIfAborted();
        pending.push([id, previous]);
        refresh(device, rights, [id]);
        await run.collect?.(probe);
        [account] = store.accounts();
        detail(at);
        const ready = probe(snapshot(), at);
        run.collected?.();
        return ready;
      }});
    t.after(async () => {
      await manager.close();
      await operations.close();
      await safety.close();
      assert.equal(db.prepare('SELECT count(*) n FROM td_control_receipt').get().n, 0);
      db.close();
    });
    run.dispatch = (body, signal) => manager.dispatch(body, signal);
    return run;
  }

  for (const age of [79_999, 80_000, 119_999, 120_000, 180_000]) {
    test(company + ' 单户申请时明细距今 ' + age + ' 毫秒，达到门槛只补本户一次并按新数据判断', async t => {
      const f = session(t, age);
      f.collect = () => { f.ad.spendFen++; f.advance(1000); };
      const {sessions: [job]} = await f.dispatch(grant, t.signal);
      await flush();
      assert.equal(job.expiresAt, origin + 180_000);
      assert.deepEqual(f.commands, ['claimManaged']);
      assert.deepEqual(f.pending, age < 80_000 ? [] : [[accountId, origin - age]]);
      assert.deepEqual(f.inputs().map(row => row.当日授权对象[0].当日消耗分), [age < 80_000 ? 1200 : 1201]);
    });
  }

  test(company + ' 原明细缺失时补齐后须重新核实，不能据空白原值授权', async t => {
    const f = session(t, null);
    await assert.rejects(f.dispatch(grant, t.signal), {status: 409, message: /补齐.*重新授权/u});
    assert.deepEqual(f.pending, [[accountId, null]]);
    assert.deepEqual(f.commands, []);
    assert.deepEqual(f.inputs(), []);
    assert.equal(f.snapshot().accounts[0].detailAt, origin);
  });

  for (const [reason, change, status] of [
    ['撤权', f => f.withdraw(), 403],
    ['预算改变', f => f.ad.budgetFen++, 409],
    ['出价改变', f => f.ad.bidFen++, 409],
    ['人工暂停', f => { f.ad.enabled = false; }, 409],
    ['消耗回退且预算改变', f => { f.ad.spendFen--; f.ad.budgetFen++; }, 409],
    ['消耗回退且付费回退', f => { f.ad.spendFen--; f.ad.paid--; }, 409],
    ['付费回退', f => f.ad.paid--, 409],
    ['等待满 25 秒', f => f.advance(25_000), 504],
  ]) {
    test(company + ' 过期补采期间' + reason + '，不申请、不分析、不重试', async t => {
      const f = session(t, 120_000);
      f.collect = () => change(f);
      await assert.rejects(f.dispatch(grant, t.signal), {status});
      assert.deepEqual(f.pending, [[accountId, origin - 120_000]]);
      assert.deepEqual(f.commands, []);
      assert.deepEqual(f.inputs(), []);
    });
  }

  test(company + ' 过期补采仅消耗回退，按峰值申请一次，预算只按实报抵扣', async t => {
    const f = session(t, 120_000);
    f.collect = () => { f.ad.spendFen--; };
    const {sessions: [job]} = await f.dispatch(grant, t.signal);
    await flush();
    assert.equal(job.expiresAt, origin + 180_000);
    assert.deepEqual(f.pending, [[accountId, origin - 120_000]]);
    assert.deepEqual(f.commands, ['claimManaged']);
    assert.deepEqual(f.inputs().map(row => row.当日授权对象[0].当日消耗分), [1200]);
    const {accounts, rooms} = f.snapshot();
    const [ad] = accounts[0].detail.standard;
    assert.equal(ad.spendFen, 1200);
    assert.equal(ad.deductibleSpendFen, 1199);
    assert.equal(rooms[0].reportRegressed, undefined);
    assert.equal(rooms[0].reportHold, undefined);
  });

  test(company + ' 首次回读已更新，独立复核再次回退仍不授权', async t => {
    const f = session(t, 180_000);
    f.collected = () => f.detail(origin - 1);
    await assert.rejects(f.dispatch(grant, t.signal), {status: 409});
    assert.deepEqual(f.commands, []);
    assert.deepEqual(f.inputs(), []);
  });

  test(company + ' 在途常规报表先更新指标，仍须等待设置更新后按新读数判断', async t => {
    const f = session(t, 120_000);
    f.collect = probe => {
      f.advance(1_000);
      f.ad.spendFen++;
      f.detail(f.now(), origin - 120_000);
      assert.equal(probe(f.snapshot(), f.now()), false);
      f.advance(1_000);
    };
    await f.dispatch(grant, t.signal);
    await flush();
    assert.deepEqual(f.inputs().map(row => row.当日授权对象[0].当日消耗分), [1201]);
    assert.deepEqual(f.pending, [[accountId, origin - 120_000]]);
    assert.deepEqual(f.commands, ['claimManaged']);
  });

  test(company + ' 申请时明细来自开播前，不补采或授予操作权限', async t => {
    const f = session(t, 600_001);
    await assert.rejects(f.dispatch(grant, t.signal), {status: 409});
    assert.deepEqual(f.pending, []);
    assert.deepEqual(f.commands, []);
  });

  test(company + ' 模型返回时原有证据满 120 秒，新采样同值也不沿用旧判断', async t => {
    const f = session(t, 70_000);
    f.evaluated = () => f.collectAt(origin + 50_000);
    await f.dispatch({...grant, targetCostFen: 500}, t.signal);
    await flush();
    const {sessions: [row]} = await f.dispatch({action: 'status'}, t.signal);
    assert.equal(row.state, 'running', row.message);
    assert.match(row.message, /依据已过期/u);
    assert.equal(row.actions, 0);
    assert.equal(f.inputs().length, 1);
    assert.deepEqual(f.commands.filter(action => action !== 'renewManaged'), ['claimManaged']);
  });

  test(company + ' 关联户确认无日报的查询时间满 120 秒，拒绝沿用原开启判断', async t => {
    const f = session(t, 0, 105_000);
    const launch = {...grant, targets: [{edition: 'standard', id, enable: true, pause: false}]};
    f.ad.enabled = false;
    f.detail(origin);
    const initial = f.snapshot();
    const prior = inspectManaged(initial, launch, origin);
    assert.equal(prior.objects[0].允许开启, false);
    assert.equal(prior.canIncrease, true);
    assert.equal(inspectManaged(initial, launch, origin + 14_999).canIncrease, true);
    assert.equal(inspectManaged(initial, launch, origin + 15_000).canIncrease, false);
    await assert.rejects(f.dispatch(launch, t.signal), {status: 409});
    assert.deepEqual(f.commands, []);
    assert.deepEqual(f.inputs(), []);
  });

  test(company + ' 关联户缺日报时保留暂停，调控明细满 120 秒后仍须重判', async t => {
    const f = session(t, 70_000, 70_000);
    f.evaluated = () => f.collectAt(origin + 50_000);
    await f.dispatch({...grant, targetCostFen: 500}, t.signal);
    await flush();
    const {sessions: [row]} = await f.dispatch({action: 'status'}, t.signal);
    assert.equal(row.state, 'running', row.message);
    assert.equal(f.inputs()[0].当日授权对象[0].允许开启, false);
    assert.equal(f.inputs()[0].当日授权对象[0].允许暂停, true);
    assert.match(row.message, /依据已过期/u);
    assert.equal(row.actions, 0);
    assert.deepEqual(f.commands.filter(action => action !== 'renewManaged'), ['claimManaged']);
  });

  test(company + ' 整场选户后定向补采期间原依据到期，不申请子租约且保留整场', async t => {
    const f = session(t, 70_000);
    f.evaluated = () => f.advance(40_000);
    f.collect = probe => {
      const pending = f.snapshot();
      assert.equal(pending.accounts[0].stale, true);
      assert.equal(probe(pending, f.now()), false);
      f.collectAt(origin + 50_000);
    };
    const {model, targetOrders} = grant;
    await f.dispatch({action: 'start', roomId, accountIds: [accountId], model, targetCostFen: 500, targetOrders}, t.signal);
    await flush();
    const {sessions: [row]} = await f.dispatch({action: 'status'}, t.signal);
    assert.equal(row.state, 'running', row.message);
    assert.match(row.message, /依据已过期/u);
    assert.equal(row.actions, 0);
    assert.deepEqual(f.pending, [[accountId, origin - 70_000]]);
    assert.deepEqual(f.commands, ['startRoom', 'renewRoom']);
  });

  test(company + ' 整场首轮读取历史经验时证据到期，保留明确的下轮时间并在新采样后恢复', {timeout: 9000}, async t => {
    const f = session(t, 65_000);
    const view = f.snapshot();
    f.learning.observe(view);
    const {settings: [{updatedAt, roomToken}]} = await f.learning.request({action: 'overview'}, {view, signal: t.signal});
    await f.learning.request({action: 'settings', roomId, roomToken, updatedAt, history: true, trial: false}, {view, signal: t.signal});
    let reads = 0;
    f.history = () => { if (++reads === 1) f.advance(55_000); };
    const {model, targetCostFen, targetOrders} = grant;
    await f.dispatch({action: 'start', roomId, accountIds: [accountId], model, targetCostFen, targetOrders,
      ...(!ordersEnabled && {history: true})}, t.signal);
    await flush();
    const status = async () => (await f.dispatch({action: 'status'}, t.signal)).sessions[0];
    const first = await status();
    assert.equal(reads, 1, first.message);
    assert.match(first.message, /依据已过期/u);
    assert.ok(Number.isSafeInteger(first.nextAt) && first.nextAt > f.now());
    assert.equal(f.inputs().length, 0);
    for (let at = f.now(); at < first.nextAt; at += 60_000) {
      const calls = f.commands.length;
      f.collectAt(at);
      while (f.commands.length === calls) await delay(20, undefined, {signal: t.signal});
      assert.equal(f.commands.at(-1), 'renewRoom');
    }
    f.collectAt(first.nextAt);
    while (!f.inputs().length) {
      const row = await status();
      assert.equal(row.state, 'running', row.message);
      await delay(20, undefined, {signal: t.signal});
    }
    assert.equal(f.inputs().length, 1);
    assert.equal((await status()).actions, 0);
  });

  test(company + ' 托管 422 仅透传完整、合理的采集容量提示', () => {
    const message = '本场含关联户需新增采集25户，当前预计可新增9户，请减少接管户数或稍后重试。';
    const fallback = '托管动作或金额超过当前项目限额，本次未提交。';
    assert.equal(managedLimitMessage(message), message);
    assert.equal(managedLimitMessage(message.replace('9户', '0户')), message.replace('9户', '0户'));
    for (const error of [null, '已超过限额', message + '账号12345', message + '\n', message.replace('25户', '4097户'),
      message.replace('25户', '012户'), message.replace('9户', '25户'), message.replace('25户', '1234567890户')]) {
      assert.equal(managedLimitMessage(error), fallback);
    }
  });
}
