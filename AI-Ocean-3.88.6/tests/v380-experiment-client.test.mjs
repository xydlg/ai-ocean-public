import assert from 'node:assert/strict';
import {hash, randomUUID} from 'node:crypto';
import {mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {transaction} = await load('../runtime/transaction');
  const {createGrowthExperiment} = await load('experiment-center');
  const {startCenter} = await load('server');
  const {startClient} = await load('client');
  const {callCenter, centerState} = await load('client-center');
  const {demoAccounts, demoAnchorLabels, startDemoSources} = await import('../' + company + '/scripts/' + company + '-demo-data.mjs');

  test(company + ' 实验汇总经中心和本机工作台读取，拒绝跨设备版本和无权限读取', async () => {
    await using cleanup = new AsyncDisposableStack();
    const directory = await mkdtemp(join(await realpath(tmpdir()), 'growth-client-'));
    cleanup.defer(() => rm(directory, {recursive: true, force: true, maxRetries: 4}));
    const now = Date.now;
    const source = await startDemoSources({now, openedAt: now() - 20 * 60000, standalone: true});
    cleanup.defer(source.close);
    const ids = demoAccounts.map(row => row.accountId);
    const tokens = {desk: randomUUID(), viewer: randomUUID()};
    const devices = Object.entries(tokens).map(([id, token]) => ({id, tokenHash: hash('sha256', token),
      accountIds: ids, controlAccountIds: [], expiresAt: now() + 86400000}));
    const center = await startCenter({directory: join(directory, 'center'), now, host: '127.0.0.1', port: 0,
      adminDeviceIds: ['desk'], devices, intervalMs: 3600000, collectionAccountIds: ids, ocean: source.ocean,
      anchorLabels: demoAnchorLabels, ...(company === 'orgbravo' ? {orders: source.orders, orderNames: demoAnchorLabels} : {adScope: 'account'})});
    cleanup.defer(center.close);
    await center.center.tick();
    const connection = id => ({url: new URL(center.url), token: tokens[id]});
    const call = (id, domain, request) => callCenter(connection(id), '/api/control',
      {action: 'workspace', domain, request}, AbortSignal.timeout(15000));
    const targetCostFen = 2200, targetOrders = 24;
    if (company === 'orgalpha') await call('desk', 'orderSettings', {action: 'save', mode: 'ad', targetCostFen, targetCount: targetOrders});
    center.center.watch('desk', ids, ids);
    await center.center.tick();
    const view = await centerState(connection('desk'), AbortSignal.timeout(15000), 'summary');
    const {roomId, startedAt, accountIds} = view.rooms.find(row => row.status === 'LIVING');
    const {revision} = view.health.knowledge;
    const request = {action: 'growthTrialSummary', revision};
    await assert.rejects(call('desk', 'knowledge', {...request, unexpected: 1}), {status: 400});
    await assert.rejects(call('desk', 'knowledge', {...request, revision: 'f'.repeat(64)}), {status: 403});
    await assert.rejects(call('viewer', 'knowledge', request), {status: 403});
    assert.deepEqual((await call('desk', 'knowledge', request)).data.reports, []);
    const enroll = createGrowthExperiment(center.db).enroll;
    const growth = {mode: 'first', trial: 'aa', policyVersion: '1'.repeat(64)};
    const receipt = transaction(center.db, () => enroll({roomId, startedAt, accountIds, targetCostFen, targetOrders, at: now(), growth}));
    const {reports} = (await call('desk', 'knowledge', request)).data;
    const [report] = reports;
    const arm = receipt.group === 'assisted' ? report.treatment : report.control;
    assert.equal(arm.assigned, 1);
    assert.equal(arm.pending, 1);
    assert.equal(arm.lost, 0);
    assert.equal(report.comparison.recommendation, 'hold');
    assert.doesNotMatch(JSON.stringify(reports), /clusterId|roomId|accountIds|deviceId/u);
    const client = await startClient({directory: join(directory, 'client'), now, port: 0, centerUrl: center.url, token: tokens.desk});
    cleanup.defer(client.close);
    const result = await fetch(client.url + '/api/learning', {method: 'POST', signal: AbortSignal.timeout(15000),
      headers: {origin: client.url, ['x-' + company]: '2.0', 'content-type': 'application/json'},
      body: JSON.stringify({action: 'replay'})});
    assert.equal(result.status, 200);
    const page = await result.json();
    assert.equal(page.growthTrialUnavailable, undefined);
    assert.deepEqual(page.experimentStats, reports);
    const asset = await fetch(client.url + '/experiment-view.js');
    assert.equal(asset.status, 200);
    assert.match(await asset.text(), /首次预算上调/u);
  });
}
