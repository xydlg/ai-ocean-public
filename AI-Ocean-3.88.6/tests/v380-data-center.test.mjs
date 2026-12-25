import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {constants, DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const minute = 60_000;
const day = '2026-12-18';
const token = () => randomBytes(32).toString('base64url');
const device = (id, key, accountIds) => ({id, accountIds, tokenHash: createHash('sha256').update(key).digest('hex')});

async function center(t, company, initialAt, openedAt) {
  const {demoAccounts, demoAnchorLabels, startDemoSources} = await import(`../${company}/scripts/${company}-demo-data.mjs`);
  const source = `../${company}/src/${company}/`;
  const {startCenter} = await import(source + 'server.mjs');
  const {oceanPaths} = await import(source + 'ocean-data.mjs');
  const {centerConnection} = await import(source + 'client-config.mjs');
  const {centerState, callCenter, centerArchive} = await import(source + 'client-center.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'v380-data-' + company + '-'));
  const admin = token(), reader = token();
  const ids = demoAccounts.map(row => row.accountId);
  const devices = [device('admin', admin, ids), device('reader', reader, ids.slice(0, 1))];
  const reads = [];
  let service, data, at = initialAt;
  const now = () => at;
  t.after(async () => {
    await service?.close();
    await data?.close();
    await rm(directory, {recursive: true, force: true, maxRetries: 5});
  });
  data = await startDemoSources({now, openedAt, standalone: true, observe(path, params) {
    if (path === oceanPaths.rooms) reads.push(params);
  }});
  const signal = AbortSignal.timeout(30_000);
  const connection = key => centerConnection(service.url, key);
  async function start(time) {
    await service?.close();
    at = time;
    service = await startCenter({directory, host: '127.0.0.1', port: 0, now, devices, collectionAccountIds: ids,
      adminDeviceIds: ['admin'], liveSelection: true, ocean: data.ocean, intervalMs: 3_600_000,
      anchorLabels: demoAnchorLabels, ...(company === 'orgbravo' ? {orders: data.orders, orderNames: demoAnchorLabels} :
        {adScope: 'account'})});
    await service.center.tick();
  }
  async function selection(request) {
    await callCenter(connection(admin), '/api/control', {action: 'workspace', domain: 'selection', request}, signal);
    await service.center.tick();
  }
  await start(initialAt);
  await selection({action: 'refresh', all: true});
  return {ids, reads, start, now, hosts: demoAccounts.map(row => row.host),
    state: (key = admin) => centerState(connection(key), signal, 'summary'),
    detail: id => centerState(connection(admin), signal, id),
    archive: (date, key = admin) => centerArchive(connection(key), date, signal, now),
    reader, db: () => service.db,
    choose(version, {awemeId}, accountIds) {
      at += 1000;
      return selection({action: 'save', version, awemeId, enabled: accountIds.length > 0, accountIds});
    }};
}

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 同户仅过滤已停投广告不阻断，停投依据不全、明细截断均保留未知', async t => {
    const root = `../${company}/src/${company}/`;
    const {createCenterStore, flags} = await import(root + 'center-store.mjs');
    const {updateAccount} = await import(root + 'center.mjs');
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const store = createCenterStore(db);
    const accountId = '73001', awemeId = 'live_account', other = 'other_account';
    const handles = [awemeId, other].map(id => ({awemeId: id, name: id}));
    const at = Date.parse(day + 'T10:00:00+08:00');
    store.directory([{accountId, name: '单户预算'}], at, new Set([accountId]));
    const [account] = store.accounts();
    Object.assign(account, {liveAwemes: new Set([awemeId]), selectedAwemes: new Set([awemeId])});
    updateAccount(store, account, 'awemes', handles, at, day, false);
    store.save(account, flags.awemes);
    const standard = {id: '801', projectId: '801', enabled: true, awemeId, spendFen: 200};
    const secondary = {id: '802', projectId: '802', enabled: false, awemeId: other, spendFen: 0};
    const marketing = {id: '803', projectId: '804', enabled: true, parentEnabled: false, awemeId: other, spendFen: 0};
    const raw = {partial: false, standard: [standard, secondary], marketing: [marketing], tasks: [], materials: []};
    for (const [i, [enabled, parentEnabled, truncated, expected]] of [
      [false, false, false, 'confirmed'], [true, false, false, 'incomplete'],
      [false, true, false, 'incomplete'], [false, null, false, 'unknown'],
      [null, false, false, 'unknown'], [false, false, true, 'unknown'],
    ].entries()) {
      secondary.enabled = enabled;
      marketing.parentEnabled = parentEnabled;
      updateAccount(store, account, 'detail', {...raw, truncated}, at + i, day, false);
      store.save(account, flags.detail);
      assert.equal(store.data(accountId).detail.budgetCoverage, expected);
      assert.doesNotMatch(JSON.stringify(store.detail(accountId)), /other_account|802|803|804/u);
    }
  });

  test(company + ' 单户预算覆盖按授权回执核实，被筛掉的在投项目不得遗漏或向客户端披露', async t => {
    const at = Date.parse(day + 'T12:00:00+08:00');
    const f = await center(t, company, at, at - 20 * minute);
    const [a, b] = f.ids, [host] = f.hosts;
    await f.choose(0, host, [a, b]);
    const one = await f.detail(a);
    const shared = one.accounts.find(row => row.accountId === a);
    assert.equal(shared.detailPartial, false);
    assert.equal(shared.detail.standard.length, 1);
    assert.equal(shared.detail.standard[0].awemeId, host.awemeId);
    assert.equal(shared.budgetCoverage, 'incomplete');
    assert.doesNotMatch(JSON.stringify(one), /秋月|demo_qiuyue/u);
    const sole = (await f.detail(b)).accounts.find(row => row.accountId === b);
    assert.equal(sole.detailPartial, false);
    assert.equal(sole.budgetCoverage, 'confirmed');
    const full = await f.detail();
    const db = f.db();
    let summary;
    db.setAuthorizer?.((op, table, field) => op === constants.SQLITE_READ &&
      table === 'td_center_detail' && field === 'detail' ? constants.SQLITE_DENY : constants.SQLITE_OK);
    try { summary = await f.state(); }
    finally { db.setAuthorizer?.(null); }
    assert.deepEqual(summary.accounts, full.accounts.map(row =>
      row.detail ? {...row, detail: null, detailOmitted: true} : row));
    assert.deepEqual(one.accounts, summary.accounts.map(row => row.accountId === a ? shared : row));
    assert.deepEqual(summary.accounts.filter(row => row.budgetCoverage).map(row => [row.accountId, row.budgetCoverage]),
      [[a, 'incomplete'], [b, 'confirmed']]);
    const restricted = await f.state(f.reader);
    assert.deepEqual(restricted.accounts, summary.accounts.filter(row => row.accountId === a));
    assert.ok(!JSON.stringify(restricted).includes(b));
    assert.doesNotMatch(JSON.stringify(summary), /budgetEvidence|秋月|demo_qiuyue/u);

    const saved = db.prepare('SELECT data FROM td_center_account WHERE accountId=?').get(b).data;
    const save = db.prepare('UPDATE td_center_account SET data=? WHERE accountId=?');
    for (const change of [
      data => delete data.detail.budgetEvidence,
      data => { data.awemes.scopeChangedAt = f.now(); },
      data => { data.awemes.rows.push({awemeId: 'extra_authorized', name: '新增授权'}); },
    ]) {
      const data = JSON.parse(saved);
      change(data);
      assert.equal(save.run(JSON.stringify(data), b).changes, 1);
      for (const view of [await f.state(), await f.detail(b)]) {
        assert.equal(view.accounts.find(row => row.accountId === b).budgetCoverage, 'unknown');
        assert.equal(view.accounts.find(row => row.accountId === a).budgetCoverage, 'incomplete');
      }
    }
  });
}

test('企业乙中心按选择采集，新增协投户不重复计算主播实单，归档覆盖证据损坏时降为未知', async t => {
  const at = Date.parse(day + 'T11:00:00+08:00');
  const f = await center(t, 'orgbravo', at, at - 20 * minute);
  const {ids: [a, b, c], hosts: [host, , closed]} = f;
  await f.choose(0, host, [a]);
  const [single] = (await f.state()).rooms;
  assert.partialDeepStrictEqual(single, {roomId: host.roomId, accountIds: [a], orderScope: 'anchorRoom',
    spendScope: 'selectedAccounts', spendCoverage: 'incomplete'});
  assert.ok(single.sessionSpendFen > 0 && single.orderCount > 0);
  assert.ok(f.reads.length && f.reads.every(item => item.advertiser_id === a &&
    item.filtering.aweme_ids.length === 1 && item.filtering.aweme_ids[0] === host.awemeId));
  await f.choose(1, host, [a, b]);
  const [pair] = (await f.state()).rooms;
  assert.partialDeepStrictEqual(pair, {spendCoverage: 'confirmed', orderCount: single.orderCount, accountIds: [a, b]});
  assert.ok(pair.sessionSpendFen > single.sessionSpendFen);
  const restricted = await f.state(f.reader);
  assert.ok(restricted.rooms.every(row => row.spendCoverage !== 'confirmed' && !row.accountIds.includes(b)));
  await f.choose(2, closed, [c]);
  const [archived] = (await f.archive(day)).rows;
  assert.partialDeepStrictEqual(archived, {roomId: closed.roomId, accountIds: [c], spendCoverage: 'confirmed',
    spendScope: 'selectedAccounts', orderScope: 'anchorRoom', orderCount: 21});
  assert.deepEqual((await f.archive(day, f.reader)).rows, []);
  await f.start(f.now() + 1000);
  assert.equal((await f.archive(day)).rows[0].spendCoverage, 'confirmed');
  assert.equal(f.db().prepare("UPDATE td_session_measurement SET digest='invalid'").run().changes, 1);
  const [unverified] = (await f.archive(day)).rows;
  assert.partialDeepStrictEqual(unverified, {spendCoverage: 'unknown', orderCount: archived.orderCount,
    sessionSpendFen: archived.sessionSpendFen});
});

test('企业甲关闭企业订单后，旧日收场复核在次日中心及授权客户端可见，撤选立即隐藏', async t => {
  const end = Date.parse(day + 'T23:50:00+08:00');
  const f = await center(t, 'orgalpha', end + minute, end + 14 * minute);
  const host = f.hosts[2], account = f.ids[2];
  await f.choose(0, host, [account]);
  const {health} = await f.state();
  assert.equal(health.ordersEnabled, false);
  assert.partialDeepStrictEqual(health.measurement, {rooms: 1, mature: 0, once: 1, pending: 1, comparableRooms: 0});
  await f.start(end + 15 * minute);
  const after = await f.state();
  assert.deepEqual(after.rooms, []);
  assert.partialDeepStrictEqual(after.health.measurement, {rooms: 1, mature: 1, pending: 0, comparableRooms: 1});
  assert.ok(f.reads.length >= 2 && f.reads.every(item => item.advertiser_id === account));
  const [archived] = (await f.archive(day)).rows;
  assert.partialDeepStrictEqual(archived, {roomId: host.roomId, accountIds: [account], endedAt: end,
    observedAt: f.now(), orderCount: null, orderAnalysis: {source: 'ad', count: 4}});
  assert.deepEqual((await f.archive('2026-12-19')).rows, []);
  assert.equal((await f.state(f.reader)).health.measurement?.rooms ?? 0, 0);
  await f.choose(1, host, []);
  assert.equal((await f.state()).health.measurement?.rooms ?? 0, 0);
});

test('企业乙昨日收场补查在原授权和日期内重验覆盖，不将未知延迟当作零', async t => {
  const end = Date.parse(day + 'T23:50:00+08:00');
  const f = await center(t, 'orgbravo', end + minute, end + 14 * minute);
  const host = f.hosts[2], account = f.ids[2];
  await f.choose(0, host, [account]);
  const [initial] = (await f.archive(day)).rows;
  assert.partialDeepStrictEqual(initial, {roomId: host.roomId, orderCount: 21, spendCoverage: 'confirmed'});
  f.reads.length = 0;
  await f.start(end + 15 * minute);
  assert.deepEqual((await f.state()).rooms, []);
  const [room] = (await f.archive(day)).rows;
  assert.partialDeepStrictEqual(room, {roomId: host.roomId, endedAt: end, accountIds: [account],
    orderCount: initial.orderCount, spendCoverage: 'confirmed', spendScope: 'selectedAccounts', orderScope: 'anchorRoom'});
  assert.equal(room.orderDelay, undefined);
  assert.ok(f.reads.some(row => row.end_time?.startsWith(day)) && f.reads.every(row => row.advertiser_id === account));
  assert.deepEqual((await f.archive('2026-12-19')).rows, []);
});
