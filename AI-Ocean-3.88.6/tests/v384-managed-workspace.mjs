import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const day = '2026-12-22', origin = Date.parse(day + 'T12:00:00+08:00');
const deviceId = 'local', roomId = '384101', accountId = '384102', accountIds = [accountId], awemeId = 'offline_3841';
const id = '384103', names = {[awemeId]: '本地主播'};
const common = {action: 'start', model: 'local-sqlite', roomId, targetCostFen: 2000, targetOrders: 30};
const room = {...common, accountIds};
const single = {...common, accountId, targets: [{edition: 'standard', id, enable: false, pause: true}],
  durationMinutes: 20, maxActions: 1};

export async function managedWorkspace(t, company, {whole = true, delayed = false, detailAge = 0, budget = false,
  initial, targetOrders = common.targetOrders, shadow = false} = {}) {
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {createCenterStore, flags} = await load('center-store');
  const {updateAccount} = await load('center');
  const {onlyMaterialsMissing} = await load('center-reports');
  const {roomGroups, visibleRooms, saveOrders, orderSamples, hasAwemes} = await load('center-rooms');
  const coverage = company === 'orgbravo' ? await load('center-coverage') : null;
  const {initialPolicy, scopeOf} = await load('team-policy');
  const {createSafety} = await load('safety');
  const {createOperations} = await load('operations');
  const {createLoopbackWriter} = await load('writer');
  const protocol = await load('spi-protocol');
  const {createDeskOperations} = await load('desk-ops');
  const db = new DatabaseSync(':memory:');
  const store = createCenterStore(db);
  const ordersEnabled = company === 'orgbravo';
  const limit = {deviceId, principal: deviceId, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
  const rights = scopeOf(limit, initialPolicy(limit, false), new Map());
  const scopeFor = key => key === deviceId && {...rights, operatorId: key, stopLossAccountIds: []};
  let at = origin;
  const now = () => at;
  const groups = () => roomGroups(store.accounts(), at, names);
  function collect(elapsed, {spendFen = 1800, count = 2, paid = count, age = detailAge, issue} = {}) {
    at = origin + elapsed;
    store.directory([{accountId, name: '本地户'}], at);
    const [account] = store.accounts();
    updateAccount(store, account, 'awemes', [{awemeId, name: names[awemeId]}], at, day);
    updateAccount(store, account, 'cost', spendFen, at, day);
    updateAccount(store, account, 'rooms', [{roomId, awemeId, anchorId: '384104', startedAt: origin - 1_800_000,
      status: 'LIVING', endedAt: null, reportedSpendFen: spendFen, reportedPaid: paid}], at, day, false);
    const ad = {id, projectId: id, awemeId, enabled: true, budgetMode: 'BUDGET_MODE_DAY',
      budgetFen: 50_000, bidFen: 1200, bidField: 'cpa_bid', spendFen, paid, shows: 200, clicks: 30};
    const sampledAt = at - age;
    updateAccount(store, account, 'detail', {standard: [ad], tasks: [], marketing: [], materials: [], partial: !!issue,
      issues: issue ? [issue] : [], settingsAt: sampledAt, materialsAt: sampledAt}, sampledAt, day);
    store.save(account, flags.detail);
    if (!ordersEnabled) return;
    const batch = groups();
    const rows = batch.map(({query}) => ({...query, count, partial: false, basis: {through: at, count}}));
    assert.ok(saveOrders(store, batch, {rows, asOf: at, refreshAt: at + 80_000, partial: false}, at, batch.map(group => orderSamples(group, at))));
  }
  function snapshot(key, allowed, scope) {
    const {accountIds, controlAccountIds} = scopeFor(key);
    const visible = new Set(allowed.filter(id => accountIds.includes(id)));
    const rooms = visibleRooms(store, groups(), visible, names, at, ordersEnabled,
      coverage?.createSpendCoverage(store.accounts(), at, hasAwemes));
    if (!ordersEnabled) for (const row of rooms) {
      row.orderAnalysis = resolveOrderAnalysis(row, {mode: 'ad', adScope: 'account', ordersEnabled,
        targetCostFen: common.targetCostFen, targetCount: targetOrders}, at);
      delete row.adSamples;
    }
    const accounts = store.accounts().filter(row => visible.has(row.accountId)).map(({accountId, data}) => {
      const detailOmitted = scope !== undefined && scope !== accountId;
      return {accountId, name: '本地户', awemes: data.awemes.rows, costAt: data.cost.at, costFen: data.cost.value,
        detail: detailOmitted ? null : store.detail(accountId), detailAt: data.detail.settingsAt, detailOmitted,
        metricsAt: data.detail.at, materialsAt: data.detail.materialsAt, analysisCore: onlyMaterialsMissing(data.detail),
        detailIssues: data.detail.issues, detailPartial: data.detail.partial, stale: !data.detail.at || data.detail.partial};
    });
    return {company, version: '2.0', asOf: at, controlAccountIds, rooms, accounts,
      health: {directoryReady: true, directoryAt: store.verifiedAt(), ordersEnabled, safetyEnabled: true}};
  }
  collect(0, initial);
  const grant = {...(whole ? room : single), targetOrders};
  const versions = {policyVersion: '12'.repeat(32), settingsVersion: '34'.repeat(32)};
  const projectPolicy = shadow ? {...versions, actions: ['disable']} : undefined;
  if (shadow) grant.growth = {...versions, mode: 'shadow', expiresAt: origin + 1_800_000, maxRoomSpendFen: 60_000,
    maxAccountRiskFen: 55_000, maxIncreaseFen: 1000, maxRoomIncreaseFen: 2000, maxAccountIncreaseFen: 2000,
    allowBid: false, allowEnable: false, allowRate: false};
  const write = createLoopbackWriter({appId: protocol[company + 'AppId'], now, port: 1, socketPath: '/dev/null/unused.sock'});
  const deps = {db, now, snapshot, readDetail: store.detail, write};
  const safety = createSafety({...deps, scopeFor, projectPolicy});
  const ops = createOperations({...deps, safety, controlIdsFor: key => scopeFor(key).controlAccountIds,
    refresh: (key, allowed, ids) => ids.filter(id => allowed.includes(id) && scopeFor(key).accountIds.includes(id))
      .forEach(id => store.request(id, flags.detail))});
  const evaluate = db.prepare(`WITH ad AS (SELECT value FROM json_each(coalesce(
    json_extract(?1, '$.当日授权对象'), json_extract(?1, '$.广告户[0].当日广告'))) LIMIT 1)
    SELECT CASE WHEN json_type(?1,'$.本轮候选') = 'array'
      THEN json_object('candidateId', (SELECT json_extract(value,'$.id') FROM json_each(?1,'$.本轮候选')
        WHERE json_extract(value,'$.action') = 'hold'))
      WHEN ?2 AND 'budget' IN (SELECT value FROM json_each(ad.value, '$.允许操作'))
      THEN json_object('action','budget','index',1,'budgetFen',json_extract(value,'$.当日消耗分'))
      WHEN json_extract(value,'$.当日消耗分') > 4000 THEN json_object('action','pause','index',1)
      ELSE json_object('action','hold') END AS text FROM ad`);
  const answers = new EventEmitter();
  const requests = [], reads = [], commands = [];
  const desk = createDeskOperations({now, lifetime: t.signal,
    readState(scope, signal) {
      signal.throwIfAborted();
      reads.push(scope);
      return snapshot(deviceId, accountIds, scope);
    },
    async send(body, signal) {
      signal.throwIfAborted();
      const request = body.request ?? body;
      commands.push(request.action);
      assert.notEqual(request.action, 'commit');
      if (body.action === 'workspace') return {ok: true, data: await safety.dispatch(deviceId, request)};
      return ops.dispatch(deviceId, body);
    },
    async chat({input, instructions, signal, beforeSend}) {
      await beforeSend(signal);
      const reply = evaluate.get({'?1': input, '?2': Number(budget)});
      requests.push({at, signal, input: JSON.parse(input), instructions});
      if (delayed) await once(answers, 'ready', {signal});
      signal.throwIfAborted();
      return {...reply, ...(shadow && {assessment: {reason: 'insufficient', review: 'data', chosen: null, hold: null}})};
    }});
  const leases = db.prepare(whole ? 'SELECT renewedAt FROM td_safety_room_lease' :
    'SELECT renewedAt FROM td_managed_lease WHERE leaseUntil IS NOT NULL');
  const status = async () => (await desk.managed({action: 'status'}, t.signal)).sessions[0];
  async function until(ready) {
    for (;;) {
      const row = await status();
      if (ready(row)) return row;
      assert.equal(row.state, 'running', row.message);
      await delay(10, undefined, {signal: t.signal});
    }
  }
  async function advance(elapsed, sample) {
    collect(elapsed, sample);
    return until(() => leases.get()?.renewedAt === at);
  }
  t.after(async () => {
    await desk.close();
    await ops.close();
    await safety.close();
    const writes = db.prepare('SELECT count(*) AS n FROM td_control_receipt').get().n;
    db.close();
    assert.equal(writes, 0);
  });
  return {now, origin, collect, advance, status, until, desk, requests, reads, commands, view: () => snapshot(deviceId, accountIds),
    reply: () => answers.emit('ready'),
    leases: () => leases.all(), start: () => desk.managed(grant, t.signal)};
}
