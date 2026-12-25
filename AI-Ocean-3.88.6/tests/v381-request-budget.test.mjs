import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createServerOrders} from '../orgbravo/src/orgbravo/server-orders.mjs';

const day = '2026-12-21', start = Date.parse(day + 'T00:10:00+08:00');
const ids = ['38101', '38102'], [first, second] = ids;
const awemeId = 'budget_check', names = {[awemeId]: '测试主播'};

for (const company of ['orgbravo', 'orgalpha']) {
  const td = company === 'orgbravo';
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createCenter, updateAccount} = await load('center');
  const {createCenterStore, flags} = await load('center-store');
  const {createSelection, awemeVerificationMs} = await load('selection');
  const {createOcean} = await load('ocean');
  const {oceanPaths: paths} = await load('ocean-data');
  const {readLimit} = await load('ocean-throttle');
  const transport = await load('ocean-transport');
  const appId = (await load('spi-protocol'))[company + 'AppId'];
  const createThrottle = td ? transport.createOrgbravoReadThrottle : transport.createOrgalphaReadThrottle;

  async function setup(t, now) {
    const db = new DatabaseSync(':memory:');
    const store = createCenterStore(db);
    store.directory(ids.map(accountId => ({accountId, name: null})), start);
    for (const row of store.accounts()) {
      updateAccount(store, row, 'awemes', [{awemeId: row.accountId === first ? awemeId : 'other'}], start, day);
      store.save(row, flags.awemes);
    }
    const throttle = createThrottle();
    const get = transport.createOceanTransport({throttle, appId, socketPath: '', root: 'http://127.0.0.1:1/open_api/',
      apiTimeoutMs: 1000, grantTimeoutMs: 1000, maxResponseBytes: 1024});
    const ocean = createOcean({get, readAccounts: async () => store.snapshotAccounts()});
    const selection = createSelection({db, now});
    const orders = td && createServerOrders({now, tokenFile: join(tmpdir(), randomUUID())});
    const center = createCenter({db, now, ocean, selection, orders: orders ? orders.read : null, adScope: 'room'});
    t.after(async () => {
      await center.close();
      if (orders) await orders.close();
      db.close();
    });
    await center.tick();
    assert.equal(center.health().directoryReady, true);
    function restrict(accountId, code) {
      const limit = readLimit(paths.awemes, accountId, code, {'retry-after': '12', 'x-ratelimit-retryin': '90'});
      assert.equal(limit.retryAfterMs, 90_000);
      throttle.coolDown(limit.retryAfterMs, paths.awemes, accountId, limit.cooldownScope, limit.code);
    }
    const stats = () => ocean.readStats().paths[paths.awemes];
    return {db, store, center, ocean, throttle, restrict, stats};
  }

  test(company + ' 巨量限流时反复查询专家经验版本、昨日复盘和投手经验，不新增采集请求或改变队列', async t => {
    const now = () => start;
    const {db, store, center, ocean, restrict} = await setup(t, now);
    const scope = new Set(ids);
    const roster = (await load('roster')).createRoster({db, now, orderNames: names, anchorLabels: names});
    const team = (await load('team')).createTeam({db, now, collection: scope, label: roster.label});
    const devices = (await load('server-config')).normalizeDevices([
      {id: 'desk', accountIds: ids, tokenHash: randomBytes(32).toString('hex')}], false);
    team.configure(devices, ['desk'], null, []);
    const grant = team.byId('desk');
    const archive = (await load('archive')).createSessionArchive({db, now, orderBinding: roster.orderBinding});
    (await load('control-store')).controlStore(db);
    (await load('center-activity-store')).createActivityStore(db);
    const knowledge = (await load('knowledge-center')).createKnowledgeCenter({db, now, team, roster, collectingLogs: false});
    const {dispatchWorkspace} = await load('workspace');
    const summary = scope => center.snapshot(grant.id, [...scope], 'summary');
    const endedAt = start - 960_000;
    const room = {company, roomId: '38103', accountIds: [first], anchorId: '38104', awemeId, status: 'END',
      startedAt: endedAt - 3_600_000, endedAt, observedAt: start, partial: false};
    const full = {...summary(scope), rooms: [room]};
    if (td) {
      Object.assign(room, {ordersAt: start, orderCount: 5, sessionSpendFen: 1000,
        spendByAccount: [{accountId: first, at: start, fen: 1000}],
        costBasis: {firstAt: endedAt, through: endedAt, spendFen: 1000, orderCount: 5, unmatchedSpendFen: 0}});
      archive.record(full);
    } else {
      Object.assign(room, {adEligible: true, adSamples: [{accountId: first, at: start, fen: 1000, paid: 5}]});
      room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room', targetCostFen: 200, targetCount: 80}, start);
      createAdArchive(db).record(full.rooms, start);
    }
    knowledge.record(full);
    restrict(first, 40100);
    store.request(first, flags.detail);
    const before = store.accounts();
    const read = request => dispatchWorkspace({grant, team, center, scope, summary, allowedIds: ids, active: true,
      available: true, knowledge: context => knowledge.dispatch({...context, ready: true}),
      body: {action: 'workspace', domain: 'knowledge', request}});
    db.exec('PRAGMA query_only=ON');
    for (let i = 0; i < 3; i++) {
      const [central, reviews, lessons, patterns, expert] = await Promise.all([
        read({action: 'central'}), read({action: 'sessionReviews', roomId: room.roomId}),
        read({action: 'operatorLessons', view: 'episodes', roomId: room.roomId}), read({action: 'experiencePatterns'}),
        read({action: 'expertStatus'}),
      ]);
      assert.deepEqual(expert, {company, version: '', entries: []});
      assert.deepEqual(central.rooms.map(item => item.roomId), [room.roomId]);
      assert.deepEqual(reviews.rows.map(item => item.roomId), [room.roomId]);
      assert.equal(lessons.coverage.sessions, 1);
      assert.equal(patterns.coverage.sessions, 1);
    }
    assert.deepEqual(store.accounts(), before);
    assert.equal(center.awemeRefreshStatus().pending, 0);
    for (const entry of Object.values(ocean.readStats().paths)) {
      assert.equal(entry.requests, 0);
      assert.equal(entry.cooldownRejected, 0);
    }
  });

  test(company + ' 同轮同户授权请求合并，异户和后续轮次独立，失败后释放在途请求', async t => {
    const {ocean, restrict, stats} = await setup(t, () => start);
    restrict(first, 40100);
    const read = id => assert.rejects(ocean.awemes(id), {kind: 'cooldown', cooldownScope: 'readPath', cooldownPath: paths.awemes});
    await Promise.all([read(first), read(second), read(first), read(second), read(first)]);
    assert.equal(stats().cooldownRejected, 2);
    await read(first);
    assert.equal(stats().cooldownRejected, 3);
    assert.equal(stats().requests, 0);
  });

  test(company + ' 授权缓存到期才排队，单户限流不阻塞其他户，反复刷新不能绕过退避', async t => {
    let at = start + awemeVerificationMs - 1;
    const {center, store, restrict, stats, throttle} = await setup(t, () => at);
    restrict(first, 40130);
    assert.equal(center.requestAwemeRefresh([first, first]).succeeded, 1);
    assert.equal(stats().cooldownRejected, 0);
    at++;
    for (let i = 0; i < 8; i++) assert.equal(center.requestAwemeRefresh([first]).pending, 1);
    await Promise.all([center.tick(), center.tick(), center.tick()]);
    assert.equal(center.awemeRefreshStatus().failed, 1);
    assert.equal(stats().cooldownRejected, 1);
    const failure = store.data(first).awemes;
    assert.equal(failure.limited, true);
    assert.equal(failure.failures, 1);
    assert.ok(failure.retryAt > at + 60_000 && failure.retryAt <= at + 90_000);
    assert.equal(center.health().throttled, false);
    assert.equal(store.readLimits().awemes, undefined);
    throttle.check(paths.awemes, second);
    throttle.check(paths.rooms, first);
    at = failure.retryAt - 1;
    assert.equal(center.requestAwemeRefresh([first]).pending, 1);
    await center.tick();
    assert.deepEqual(store.data(first).awemes, failure);
    assert.equal(stats().cooldownRejected, 1);
    at++;
    await center.tick();
    assert.equal(stats().cooldownRejected, 2);
    assert.equal(store.data(first).awemes.failures, 2);
    assert.equal(stats().requests, 0);
  });
}
