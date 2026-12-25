import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmod, readFile, stat, utimes, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {openDiscovery} from './discovery-backend-fixture.mjs';

const discover = {action: 'discover', page: 1};
const history = [{awemeId: 'history', name: '历史昵称'}];
const verification = (attemptedAt, succeededAt, failedAt) => ({source: 'discovery', attemptedAt, succeededAt, failedAt});
const failure = at => ({failed: true, verifiedAt: null, awemes: [], verification: verification(at, null, at)});

async function openVerification(t, tenant) {
  const fixture = await openDiscovery(t, tenant);
  const metadata = join(fixture.directory, 'verification.json');
  async function publish(catalog) {
    const records = {};
    const accounts = catalog.accounts.map(({verification, ...row}) => {
      if (verification !== undefined) records[row.accountId] = verification;
      return row;
    });
    await fixture.publish({...catalog, accounts});
    const {dev, ino, size, mtimeNs} = await stat(fixture.path, {bigint: true});
    const digest = createHash('sha256').update(await readFile(fixture.path)).digest('hex');
    const identity = [dev, ino, size, mtimeNs].join('/');
    await writeFile(metadata, JSON.stringify({tenant, digest, identity, accounts: records}), {mode: 0o600});
  }
  return {...fixture, metadata, publish, legacy: fixture.publish};
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {createCenter, readFailure} = await load('center');
  const {createCenterStore} = await load('center-store');
  const {validDiscoveryReply} = await load('client-workspace');
  const {dispatchWorkspace} = await load('workspace');
  const {createOcean} = await load('ocean');
  const {createOceanTransport} = await load('ocean-transport');
  const appId = (await load('spi-protocol'))[tenant + 'AppId'];

  test(tenant + ' 同步端超时、限流、翻页冲突、同刻成功和部分页均保留失败，后续完整成功方可消警', async t => {
    const {catalog, run, ids, verify, path, selection, directory} = await openDiscovery(t, tenant);
    const at = catalog.generatedAt, before = at - 2 * 86_400_000;
    verify(ids[1], before, history);
    verify(ids[2], before, []);
    execFileSync('/usr/bin/python3', ['-IB', join(import.meta.dirname, 'v3886-discovery-worker.py'), path]);
    const file = JSON.parse(await readFile(path, 'utf8'));
    assert.ok(file.accounts.every(row => !Object.hasOwn(row, 'verification')));
    const details = JSON.parse(await readFile(join(directory, 'verification.json'), 'utf8'));
    const {dev, ino, size, mtimeNs} = await stat(path, {bigint: true});
    assert.equal(details.identity, [dev, ino, size, mtimeNs].join('/'));
    assert.equal(details.digest, createHash('sha256').update(await readFile(path)).digest('hex'));
    assert.deepEqual(file.accounts.slice(1, 7).map(row => details.accounts[row.accountId]), [
      verification(at + 1, before, at + 1), verification(at + 2, null, at + 2), verification(at + 4, null, at + 4),
      verification(at + 6, at + 6, at + 5), verification(at + 7, at + 7, at + 7), verification(at + 9, null, at + 8),
    ]);
    const page = await run(discover);
    assert.ok(validDiscoveryReply(page, discover));
    assert.deepEqual(page.accounts.slice(1, 7).map(row => [row.failed, row.verifiedAt, row.awemes]), [
      [true, before, history], [true, before, []], [true, null, []],
      [false, at + 6, []], [true, null, []], [true, null, []],
    ]);
    const accounts = (await run({action: 'catalog'})).accounts;
    assert.equal(accounts.find(row => row.accountId === ids[1]).awemes[0].valid, false);
    assert.ok(accounts.every(row => !Object.hasOwn(row, 'verification')));
    await assert.rejects(run({action: 'save', version: 0, enabled: true, awemeId: 'history', accountIds: [ids[1]]}),
      {status: 403});
    assert.equal(selection.version(), 0);
  });

  test(tenant + ' 目录后发失败阻止用近期旧关联新增、手选或重启，停用不受影响且不会自动请求核验', async t => {
    const {catalog, run, ids, verify, publish, selection, center} = await openVerification(t, tenant);
    const at = Date.now() - 15_000, accountId = ids[1];
    const save = patch => run({action: 'save', version: selection.version(), enabled: true, awemeId: 'history',
      accountIds: [accountId], ...patch});
    const original = center.awemeRefreshStatus();
    Object.assign(catalog.accounts[1], failure(at));
    await publish(catalog);
    for (const success of [at - 1, at]) {
      verify(accountId, success, history);
      assert.equal((await run(discover)).accounts[1].failed, true);
      await assert.rejects(save({}), {status: 409});
      await assert.rejects(save({manualAccountIds: [accountId]}), {status: 409});
      await assert.rejects(save({accountIds: [ids[3]], manualAccountIds: [ids[3]]}), {status: 403});
      assert.equal(selection.version(), 0);
    }
    verify(accountId, at + 1, history);
    assert.equal((await run(discover)).accounts[1].failed, false);
    assert.equal((await save({})).version, 1);
    Object.assign(catalog.accounts[1], failure(at + 2));
    await publish(catalog);
    assert.equal((await save({enabled: false})).version, 2);
    await assert.rejects(save({}), {status: 409});
    assert.equal(selection.pairs().size, 0);
    assert.equal(selection.controlPairs().size, 0);
    assert.deepEqual(center.awemeRefreshStatus(), original);
  });

  test(tenant + ' 中心失败和限流按实测时间参与合并，同一版本首页重读立即看到失败及恢复', async t => {
    const {catalog, run, ids, verify, publish, db} = await openVerification(t, tenant);
    const store = createCenterStore(db);
    const at = catalog.generatedAt + 10_000;
    verify(ids[1], at - 2, history);
    const row = catalog.accounts[1];
    Object.assign(row, {verifiedAt: at, verification: verification(at, at, null)});
    await publish(catalog);
    assert.equal((await run(discover)).accounts[1].failed, false);
    const account = store.accounts().find(item => item.accountId === ids[1]);
    account.data.awemes = readFailure(account.data.awemes, at, new Error());
    store.save(account, 0);
    assert.equal((await run(discover)).accounts[1].failed, true);
    verify(ids[1], at, history);
    assert.equal((await run(discover)).accounts[1].failed, true);
    Object.assign(account.data.awemes, {failures: 0, limited: true, checkedAt: at + 1});
    store.save(account, 0);
    assert.equal((await run(discover)).accounts[1].failed, true);
    Object.assign(row, {verifiedAt: at + 2, verification: verification(at + 2, at + 2, null)});
    await publish(catalog);
    assert.equal((await run(discover)).accounts[1].failed, false);
    assert.equal((await run({action: 'catalog'})).accounts.find(item => item.accountId === ids[1]).awemes[0].valid, false);
    verify(ids[1], at + 60_000, history);
    assert.equal(store.data(ids[1]).awemes.failedAt, at + 1);
    assert.equal((await run(discover)).accounts[1].failed, false);
  });

  test(tenant + ' 显式核验遇到较新失败时不复用旧成功，离线交付套接字不可用时如实报告失败', async t => {
    const {db, ids, verify, directory, team, selection, scope, catalog, publish} = await openVerification(t, tenant);
    const stamp = Date.now() - 10_000;
    verify(ids[1], stamp, history);
    const get = createOceanTransport({socketPath: join(directory, 'offline.sock'), appId, root: 'http://127.0.0.1:1/open_api/',
      apiTimeoutMs: 1000, grantTimeoutMs: 1000, maxResponseBytes: 1024});
    const accounts = db.prepare('SELECT accountId, name FROM td_center_account');
    const ocean = createOcean({get, collectionAccountIds: ids, readAccounts: async () => accounts.all()});
    const center = createCenter({db, selection, ocean});
    t.after(() => center.close());
    await center.tick();
    assert.equal(center.health().directoryReady, true);
    const grant = team.byId('admin');
    const refresh = () => dispatchWorkspace({grant, selection, center, scope, team,
      body: {action: 'workspace', domain: 'selection', request: {action: 'refresh', accountIds: [ids[1]]}},
      summary: allowed => center.snapshot(grant.id, [...allowed], 'summary'), discoveryDirectory: directory,
      authorize: () => team.admin(grant, scope), available: center.health().directoryReady, active: !grant.suspended});
    assert.equal((await refresh()).refresh.succeeded, 1);
    Object.assign(catalog.accounts[1], failure(stamp + 1));
    await publish(catalog);
    assert.equal((await refresh()).refresh.pending, 1);
    assert.equal((await refresh()).refresh.pending, 1);
    await center.tick();
    const result = center.awemeRefreshStatus();
    assert.equal(result.failed, 1);
    assert.equal(result.succeeded, 0);
  });

  test(tenant + ' 旧文件清空成功时间时按发布时间保留失败，拒绝伪造来源、未来时间及相互矛盾的状态', async t => {
    const {catalog, run, ids, verify, publish, legacy, path} = await openVerification(t, tenant);
    const at = Math.floor((Date.now() - 10_000) / 1000) * 1000;
    const row = catalog.accounts[1];
    row.failed = true;
    await legacy(catalog);
    const stamp = new Date(at);
    await utimes(path, stamp, stamp);
    for (const success of [at - 1, at, at + 1]) {
      verify(ids[1], success, []);
      assert.equal((await run(discover)).accounts[1].failed, success <= at);
    }
    const valid = verification(at, null, at);
    for (const change of [{source: 'center'}, {succeededAt: at + 1}, {attemptedAt: at - 1}, {failedAt: null},
      {attemptedAt: Date.now() + 60_000}, {failedAt: 0}, {token: 'x'}]) {
      row.verification = {...valid, ...change};
      await publish(catalog);
      await assert.rejects(run(discover), {status: 503});
    }
  });

  test(tenant + ' 目录内容相同但文件已换代时不混入旧核验，元数据校验来源、摘要、户号及权限', async t => {
    const {catalog, run, ids, verify, publish, legacy, metadata, path} = await openVerification(t, tenant);
    const at = Date.now() - 20_000;
    verify(ids[1], at + 1, history);
    Object.assign(catalog.accounts[1], failure(at));
    await publish(catalog);
    assert.equal((await run(discover)).accounts[1].failed, false);
    await legacy(JSON.parse(await readFile(path, 'utf8')));
    assert.equal((await run(discover)).accounts[1].failed, true);
    await publish(catalog);
    const details = JSON.parse(await readFile(metadata, 'utf8'));
    for (const change of [{tenant: tenant === 'orgbravo' ? 'orgalpha' : 'orgbravo'}, {digest: '0'.repeat(64)},
      {accounts: {...details.accounts, [ids[3]]: verification(at, null, at)}}]) {
      await writeFile(metadata, JSON.stringify({...details, ...change}));
      await assert.rejects(run(discover), {status: 503});
    }
    await publish(catalog);
    await chmod(metadata, 0o660);
    await assert.rejects(run(discover), {status: 503});
    await assert.rejects(run({action: 'save', version: 0, enabled: true, awemeId: 'history', accountIds: [ids[1]]}),
      {status: 409});
  });
}
