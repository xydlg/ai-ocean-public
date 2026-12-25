import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 管理员目录管理统一选户，旧客户端隐藏独立调控开关，暂停与恢复同步更新', async t => {
    const {demoAccounts, startDemoSources, demoAnchorLabels} = await import('../' + company + '/scripts/' + company + '-demo-data.mjs');
    const {preferenceWorkspace} = await import('../' + company + '/scripts/' + company + '-preferences.mjs');
    const {startCenter} = await import('../' + company + '/src/' + company + '/server.mjs');
    const directory = await mkdtemp(join(tmpdir(), 'v33-controls-'));
    const accountIds = demoAccounts.map(row => row.accountId);
    const [a, b, c] = accountIds;
    const {awemeId} = demoAccounts[0].host;
    const token = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(token).digest('hex');
    const operatorToken = randomBytes(32).toString('base64url');
    let source, center;
    t.after(async () => {
      await center?.close();
      await source?.close();
      await rm(directory, {recursive: true, force: true});
    });
    source = await startDemoSources({now: Date.now, openedAt: Date.now() - 600_000, standalone: true});
    center = await startCenter({directory: join(directory, 'center'), devices: [
      {id: 'admin', tokenHash, accountIds},
      {id: 'operator', tokenHash: createHash('sha256').update(operatorToken).digest('hex'), accountIds, controlAccountIds: accountIds}],
      collectionAccountIds: accountIds, adminDeviceIds: ['admin'], ocean: source.ocean, orders: source.orders,
      orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels, intervalMs: 3_600_000, liveSelection: true});
    await center.center.tick();
    const workspace = preferenceWorkspace({directory, token, centerUrl: center.url});
    const call = async (domain, request) => (await workspace.dispatch({domain, request}, AbortSignal.timeout(5000), {})).data;
    const selection = request => call('selection', request);
    const preferences = request => call('preferences', request);
    async function checkOperator(visible, expected) {
      const {operators, accounts} = await call('team', {action: 'list'});
      const personal = operators.find(row => row.deviceId === 'operator');
      assert.deepEqual(accounts.map(row => row.accountId), visible);
      assert.deepEqual(personal.viewIds, visible);
      for (const key of ['controlIds', 'managedIds', 'maxControlIds']) assert.deepEqual(personal[key], expected);
      assert.deepEqual(operators.find(row => row.deviceId === 'admin').controlIds, []);
    }
    await selection({action: 'refresh', all: true});
    await center.center.tick();
    const initial = await selection({action: 'catalog'});
    assert.equal(initial.version, 0);
    assert.deepEqual(initial.entries, []);
    assert.deepEqual(initial.accounts.map(row => row.accountId), accountIds);
    const blank = await preferences({action: 'list'});
    assert.equal(blank.canManage, true);
    assert.equal(blank.canSetControls, false);
    assert.deepEqual(blank.rows, []);
    assert.deepEqual(blank.accounts.map(entry => entry.accountId), accountIds);
    assert.deepEqual(blank.candidates.find(row => row.awemeId === awemeId).accountIds, [a, b]);
    await checkOperator([], []);
    const operator = preferenceWorkspace({directory, token: operatorToken, centerUrl: center.url});
    await assert.rejects(operator.dispatch({domain: 'preferences', request: {action: 'list'}},
      AbortSignal.timeout(5000), {}), {status: 403});
    await assert.rejects(preferences({action: 'monitor', version: 0, awemeId, enabled: true,
      accountIds: [a], controlAccountIds: [a]}), {status: 400});
    assert.deepEqual(await selection({action: 'list'}), {version: 0, entries: []});
    await assert.rejects(selection({action: 'controls'}), {status: 400});
    const request = {action: 'save', awemeId, accountIds: [a, c], enabled: true, manualAccountIds: [c]};
    const save = (version, changes) => selection({...request, version, ...changes});
    for (const controlAccountIds of [[a, a], [c], [b], [123], a, null]) {
      await assert.rejects(save(0, {controlAccountIds}), {status: 400});
    }
    const row = {awemeId, accountIds: [a, c], enabled: true, manualAccountIds: [c]};
    assert.deepEqual(await save(0), {version: 1, entries: [row]});
    await assert.rejects(save(0, {controlAccountIds: [a]}), {status: 409});
    await assert.rejects(selection({action: 'save', version: 1, awemeId, enabled: true,
      accountIds: [a, c], controlAccountIds: [c]}), {status: 400});
    assert.deepEqual(await save(1, {controlAccountIds: []}), {version: 1, entries: [row]});
    await checkOperator([a, c], [a]);
    const view = await preferences({action: 'list'});
    assert.equal(view.canSetControls, false);
    assert.deepEqual(view.rows.find(item => item.awemeId === awemeId).accounts.map(row => row.accountId), [a, b]);
    assert.deepEqual(view.rows.find(item => item.awemeId === awemeId).monitorIds, [a, c]);
    assert.ok(view.rows.every(item => !Object.hasOwn(item, 'controlAccountIds')));
    const shared = initial.accounts.find(item => item.accountId === a).awemes.find(item => item.awemeId !== awemeId).awemeId;
    const other = {awemeId: shared, accountIds: [a], enabled: true};
    assert.deepEqual((await selection({action: 'save', version: 1, ...other})).entries, [row, other]);
    const saved = await save(2, {accountIds});
    assert.deepEqual(saved, await selection({action: 'list'}));
    assert.ok(saved.entries.every(item => !Object.hasOwn(item, 'controlAccountIds')));
    await checkOperator(accountIds, [a, b]);
    await assert.rejects(save(3, {enabled: false, controlAccountIds: [a]}), {status: 400});
    await save(3, {enabled: false, accountIds});
    await checkOperator([a], [a]);
    await save(4, {accountIds});
    await checkOperator(accountIds, [a, b]);
    await save(5, {accountIds: [c]});
    await checkOperator([a, c], [a]);
    await selection({action: 'save', version: 6, ...other, enabled: false});
    await checkOperator([c], []);
    await save(7);
    await checkOperator([a, c], [a]);
    await save(8, {enabled: false});
    await checkOperator([], []);
    const catalog = await selection({action: 'catalog'});
    assert.equal(catalog.version, 9);
    assert.deepEqual(catalog.accounts.map(item => item.accountId), accountIds);
    await selection({action: 'save', version: 9, ...other});
    await checkOperator([a], [a]);
    await selection({action: 'save', version: 10, ...other, enabled: false});
    await checkOperator([], []);
  });
}
