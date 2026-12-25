import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {validateEvidence as orgbravoEvidence} from '../../oceanengine-core-3.88.6/api/control-evidence.mjs';
import {bindEvidence, openTenantLedger} from '../../oceanengine-core-3.88.6/api/control-ledger.mjs';
import {checkGuardBudget, verifiedProjectPolicy} from '../../oceanengine-core-3.88.6/api/control-project.mjs';
import {createReconciliation} from '../../oceanengine-core-3.88.6/api/control-reconciliation.mjs';
import {loadRuntime} from '../../oceanengine-core-3.88.6/api/orgbravo-runtime.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const core = new URL('../../oceanengine-core-3.88.6/', import.meta.url);
const accountId = '381', roomId = '382', projectId = '383', anchorId = '384', awemeId = 'test_380';
const names = {[awemeId]: '本地验收'};
const random = () => randomBytes(32).toString('hex');

async function prepare(root, tenant, load, trial, growth, ids, funding) {
  const {loadProject, releaseVersion, versionDirectory, projectFilename} = await load('project-policy');
  const policy = {tenant, collectionPaused: false, collectionAccountIds: ids, controlAccountIds: ids,
    stopLossAccountIds: ids, actions: ['enable', 'disable'], maxBudgetFen: 0, maxBidFen: 0};
  if (trial) policy.coldTrial = {accountIds: ids, maxBudgetFen: 60_000, maxDurationMinutes: 10};
  if (growth) {
    policy.actions.push('budgetFen', 'bidFen');
    policy.maxBudgetFen = 100_000;
    policy.maxBidFen = 5000;
    policy.managedLimits = {budgetFen: {maxValueFen: 100_000, maxIncreaseBps: 1000, maxIncreaseFen: 5000,
      maxRoomIncreaseFen: 10_000, maxAccountIncreaseFen: 8000}, bidFen: {maxValueFen: 5000, maxIncreaseBps: 500,
      maxIncreaseFen: 50, maxRoomIncreaseFen: 100, maxAccountIncreaseFen: 100}};
  }
  Object.assign(policy, funding);
  const config = {directory: root, collectionAccountIds: ids, stopLossAccountIds: ids, port: 4328,
    devices: [{id: 'desk', tokenHash: random(), accountIds: ids, controlAccountIds: ids, expiresAt: Date.now() + 3 * 86400_000}]};
  const publication = {actor: 'local', publishedAt: Date.now(), previousPolicyVersion: null, previewDigest: random()};
  policy.policyVersion = releaseVersion(policy, config, publication);
  const file = join(root, projectFilename), folder = versionDirectory(file, policy.policyVersion);
  mkdirSync(folder, {recursive: true, mode: 0o700});
  for (const [path, body] of [[file, policy], [join(folder, 'config.json'), config], [join(folder, 'publication.json'), publication]]) {
    writeFileSync(path, JSON.stringify(body), {mode: 0o400});
  }
  const {projectPolicy} = loadProject(file);
  const runtime = await loadRuntime(new URL('orgbravo-runtime/', core));
  const controls = verifiedProjectPolicy(tenant, runtime.isAmountFen, policy);
  if (tenant === 'orgbravo') {
    return {projectPolicy, controls, file, validateEvidence: input => orgbravoEvidence({...input, runtime})};
  }
  symlinkSync(core, join(root, 'core'), 'dir');
  cpSync(new URL('gateway/', core), join(root, 'gateway'), {recursive: true});
  const {validateEvidence} = await import(join(root, 'gateway/src/orgalpha/gateway-evidence.mjs'));
  return {projectPolicy, controls, file, validateEvidence};
}

export async function openGuard(t, tenant, {enabled = true, budgetFen = 50_000, spendFen = 100,
  orders = 2, trial = true, deliveryMs = 0, growth = false, linked, funding} = {}) {
  const load = module => import('../' + tenant + '/src/' + tenant + '/' + module + '.mjs');
  const {createCenterStore, flags} = await load('center-store');
  const {createOperations} = await load('operations');
  const {createCenter, updateAccount} = await load('center');
  const {roomGroups, visibleRooms, saveOrders, orderSamples, hasAwemes} = await load('center-rooms');
  const coverage = tenant === 'orgbravo' ? await load('center-coverage') : null;
  const {beijingDay, beijingMidnight} = await load('../simple/today-live-rooms-time');
  const {createSafety} = await load('safety');
  const {readEvidence, matches} = await load('operations-evidence');
  const {oceanPaths} = await load('ocean-data');
  const {readControlDetail} = await load('ocean-detail');
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'guard-'));
  const db = new DatabaseSync(join(root, 'center.sqlite')), source = new DatabaseSync(join(root, 'ads.sqlite'));
  const ledger = openTenantLedger(tenant, join(root, 'ledger.sqlite'));
  let safety, gateway, operations, center, orderSource, ocean;
  t.after(async () => {
    await operations?.close();
    await safety?.close();
    await center?.close();
    await orderSource?.close();
    gateway?.stop();
    ledger.close();
    source.close();
    db.close();
    rmSync(root, {recursive: true, force: true});
    if (ocean) assert.ok(Object.values(ocean.readStats().paths).every(path => path.requests === 0));
  });
  const ids = linked ? [accountId, linked.accountId] : [accountId];
  const {projectPolicy: policy, controls, file, validateEvidence} = await prepare(root, tenant, load, trial, growth, ids, funding);
  const store = createCenterStore(db), ads = createCenterStore(source);
  const day = beijingDay(Date.now() + 86400_000);
  let at = beijingMidnight(day) + 10 * 3600_000;
  const now = () => at, startedAt = at - 120_000;
  const directory = ids.map(accountId => ({accountId, name: '本地验收'}));
  for (const item of [store, ads]) item.directory(directory, at);
  let projectPolicy = policy, settings;
  if (growth) {
    const {createManagedSettings} = await load('managed-settings');
    const {operationCounts} = await load('project-runtime');
    settings = createManagedSettings({db, now, project: policy,
      accounts: () => store.accounts().map(row => row.accountId),
      busy: time => Object.values(operationCounts(db, time)).some(Boolean)});
    projectPolicy = Object.freeze({...policy, fundingSnapshot: settings.fundingSnapshot,
      get settingsVersion() { return settings.version(); },
      get managedLimits() { return settings.effective(); }});
  }
  const read = (id = accountId) => ads.detail(id);
  const set = (detail, id = accountId) => ads.setDetail(id, at, JSON.stringify(detail));
  set({partial: false, standard: [{id: projectId, projectId, awemeId, enabled, spendFen, paid: orders,
    budgetFen, budgetMode: 'BUDGET_MODE_DAY', bidField: 'cpa_bid', bidFen: 1000, shows: growth ? 25_000 : 200, clicks: 20}],
    tasks: [], marketing: [], materials: []});
  if (linked) {
    const detail = read();
    Object.assign(detail.standard[0], {id: linked.projectId, projectId: linked.projectId, enabled: linked.enabled,
      spendFen: linked.spendFen, budgetFen: linked.budgetFen, paid: 0});
    set(detail, linked.accountId);
  }
  const groups = () => roomGroups(store.accounts(), at, names);
  const hasOrders = tenant === 'orgbravo';
  function report({spendFen: amount = spendFen, orders: count = orders, advanceMs = 1000, liveAwemes, skipDetailIds = [],
    ended = false} = {}) {
    at += advanceMs;
    spendFen = amount;
    orders = count;
    store.directory(directory, at);
    const detail = read();
    if (detail.standard[0]) Object.assign(detail.standard[0], {spendFen, paid: orders});
    set(detail);
    for (const account of store.accounts()) {
      const id = account.accountId;
      const current = id === accountId ? detail : read(id);
      const cost = id === accountId ? spendFen : current.standard[0].spendFen;
      const handles = new Set([awemeId]);
      if (liveAwemes) {
        account.liveAwemes = new Set(liveAwemes);
        for (const ad of [...current.standard, ...current.marketing]) if (ad.awemeId) handles.add(ad.awemeId);
      }
      updateAccount(store, account, 'awemes', [...handles].map(id => ({awemeId: id, name: names[id] ?? id})), at, day);
      updateAccount(store, account, 'cost', cost, at, day);
      updateAccount(store, account, 'rooms', [{roomId, awemeId, anchorId, startedAt, status: ended ? 'END' : 'LIVING',
        endedAt: ended ? at : null, reportedSpendFen: cost, reportedPaid: id === accountId ? orders : 0}], at, day, false);
      if (!skipDetailIds.includes(id)) updateAccount(store, account, 'detail', current, at, day);
      store.save(account, 0);
    }
    if (!hasOrders) return;
    const batch = groups();
    const rows = batch.map(({query}) => ({...query, count, partial: false, basis: {through: at, count}}));
    saveOrders(store, batch, {asOf: at, partial: false, rows}, at, batch.map(group => orderSamples(group, at)));
  }
  report({advanceMs: 0});
  if (linked) {
    const {createOcean} = await load('ocean');
    const {createCoreRead} = await load('ocean-transport');
    ocean = createOcean({get: createCoreRead({}), readAccounts: async () => store.snapshotAccounts()});
    if (hasOrders) orderSource = (await load('server-orders')).createServerOrders({now, tokenFile: join(root, 'offline')});
    center = createCenter({db, now, ocean, orders: orderSource?.read, orderNames: names, adScope: 'account'});
    await center.tick();
  }
  const snapshot = center?.snapshot ?? function (deviceId, allowed) {
    const rooms = visibleRooms(store, groups(), new Set(allowed), names, at, hasOrders,
      coverage?.createSpendCoverage(store.accounts(), at, hasAwemes));
    if (!hasOrders) for (const room of rooms) {
      room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account', ordersEnabled: false}, at);
      delete room.adSamples;
    }
    const accounts = store.accounts().filter(row => allowed.includes(row.accountId)).map(({accountId, data}) => ({
      accountId, awemes: data.awemes.rows, detail: store.detail(accountId), detailAt: data.detail.at, stale: false,
      budgetCoverage: data.detail.budgetCoverage, metricsAt: data.detail.at,
      costAt: data.cost.at, costFen: data.cost.value, detailPartial: data.detail.partial, detailOmitted: false,
    }));
    return {company: tenant, version: '2.0', asOf: at, rooms, accounts,
      health: {directoryReady: true, directoryAt: store.verifiedAt(), ordersEnabled: hasOrders}};
  };
  gateway = createReconciliation({ledger, bindEvidence, validateEvidence, readControlDetail, readEvidence, matches, oceanPaths, now});
  const reconciliation = {lookup: gateway.handle.bind(null, '/receipt'), verify: gateway.handle.bind(null, '/verify'),
    cancel: gateway.handle.bind(null, '/cancel'), proof: gateway.handle.bind(null, '/receipt-proof'),
    resolve: gateway.handle.bind(null, '/receipt-review')};
  function write({signal, ...command}, deviceId, receipt) {
    signal.throwIfAborted();
    assert.equal(deviceId, 'desk');
    const plan = validateEvidence({command, ...receipt});
    const detail = read(command.accountId);
    checkGuardBudget(plan, detail);
    assert.ok(matches(plan, 0, readEvidence(detail, plan.identity)));
    const request = {...receipt, command: bindEvidence(command, receipt.evidence), now: at};
    assert.equal(ledger.reserve(request, controls).fresh, true);
    at += deliveryMs;
    ledger.markSending({...request, now: at}, controls);
    const collection = command.edition === 'task' ? 'tasks' : command.edition;
    const i = detail[collection].findIndex(row => row.id === command.id && row.projectId === command.projectId);
    const field = ['budgetFen', 'bidFen', 'enabled'].find(key => Object.hasOwn(command, key));
    assert.ok(field);
    const target = {...detail[collection][i], [field]: command[field]};
    if (collection === 'tasks' && field === 'enabled') Object.assign(target, command.enabled ? {status: 'ADJUSTING', reasons: ['ENABLE']} :
      {status: 'UNADJUSTED', reasons: ['DISABLE']});
    const changed = source.prepare(`UPDATE td_center_detail SET detail=json_set(detail,?,json(?))
      WHERE accountId=? AND detail=?`)
      .run('$.' + collection + '[' + i + ']', JSON.stringify(target), command.accountId, JSON.stringify(detail));
    assert.equal(changed.changes, 1);
    const value = readEvidence(read(command.accountId), plan.identity);
    assert.equal(matches(plan, 1, value), true);
    ledger.settle({...request, now: at, state: 'verified', receipt: {source: 'gateway', observedAt: at, value}});
    return {ok: ledger.lookup(request).state === 'verified'};
  }
  const rights = new Map([['desk', {operatorId: 'desk', accountIds: ids, managedAccountIds: ids,
    controlAccountIds: ids, stopLossAccountIds: ids}], ['admin', {operatorId: 'admin', accountIds: ids, adminAccountIds: ids}]]);
  safety = createSafety({db, now, snapshot, readDetail: ads.detail, scopeFor: rights.get.bind(rights),
    monitoringSnapshot: center && ((id, allowed) => center.snapshot(id, allowed, 'summary', {monitoringBatch: true})),
    write, trialWrite: write, projectPolicy, reconciliation});
  operations = createOperations({db, now, safety, snapshot, readDetail: ads.detail, projectPolicy, reconciliation,
    controlIdsFor: id => rights.get(id).controlAccountIds, write: (input, receipt) => write(input, 'desk', receipt),
    deviceExpiresAt: null, refresh: (id, allowed, keys) => keys.filter(key => allowed.includes(key))
      .forEach(key => store.request(key, flags.detail))});
  const funds = body => safety.dispatch('desk', body);
  const configure = {action: 'configure', accountId, roomId, roomLimitFen: 100_000, accountLimitFen: 100_000,
    maxCostFen: 100_000, noOrderMinutes: 120, durationMinutes: 25};
  const grant = {action: 'grant', accountId, roomId, edition: 'standard', id: projectId, projectId, enabled: false,
    budgetFen, limitFen: 1000, durationMinutes: 5};
  const writes = () => db.prepare("SELECT requestId,step FROM td_control_receipt WHERE sentAt IS NOT NULL ORDER BY rowid")
    .all().map(key => ledger.details(key)).filter(row => row?.sentAt != null);
  return {db, source, ledger, safety, operations, funds, report, read, set, rights, now, projectPolicy, settings, file, grant, configure,
    list: () => funds({action: 'list'}), writes, advance(ms) { at += ms; }, snapshot, reconciliation};
}
