import assert from 'node:assert/strict';
import {channel} from 'node:diagnostics_channel';
import {chmod, rename, symlink, truncate, unlink, utimes, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {openDiscovery} from './discovery-backend-fixture.mjs';

const first = {action: 'discover', page: 1};
const next = version => ({action: 'discover', page: 2, version});
const unavailable = {status: 503, message: ''};

for (const tenant of ['orgbravo', 'orgalpha']) {
  test(tenant + ' 管理员分页读取整份企业目录，只合并同户较新的授权历史，保留旧名且不发请求、不写入', async t => {
    const {run, db, ids, catalog, selection, team, center} = await openDiscovery(t, tenant);
    const network = ['http.client.request.start', 'undici:request:create'].map(channel);
    let requests = 0;
    const observe = () => requests++;
    for (const event of network) event.subscribe(observe);
    t.after(() => network.forEach(event => event.unsubscribe(observe)));
    const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
    const original = await run({action: 'catalog'});
    const before = changes();
    const results = await Promise.all([run(first), run(first), run(first)]);
    const data = results[0];
    assert.deepEqual(results[1], data);
    assert.deepEqual(results[2], data);
    assert.match(data.version, /^[0-9a-f]{64}$/u);
    assert.deepEqual(data, {tenant, version: data.version, page: 1, total: 51,
      generatedAt: catalog.generatedAt, expiresAt: catalog.expiresAt, accounts: data.accounts});
    assert.equal(data.accounts.length, 50);
    const tail = await run(next(data.version));
    assert.equal(tail.version, data.version);
    assert.equal(tail.page, 2);
    assert.deepEqual([...data.accounts, ...tail.accounts].map(row => row.accountId), catalog.accounts.map(row => row.accountId));
    const [a, b, c, d] = data.accounts;
    const history = new Map(original.accounts.map(row => [row.accountId, row]));
    assert.deepEqual(a, {...catalog.accounts[0], inProject: true, verifiedAt: history.get(ids[0]).verifiedAt,
      failed: false, awemes: [{awemeId: 'current', name: 'current'}]});
    assert.equal(history.get(ids[1]).awemes[0].valid, false);
    assert.deepEqual(b, {...catalog.accounts[1], previousName: '项目户1', inProject: true, verifiedAt: history.get(ids[1]).verifiedAt,
      awemes: [{awemeId: 'history', name: '历史昵称'}]});
    assert.deepEqual(c, {...catalog.accounts[2], previousName: '项目户2', inProject: true});
    assert.deepEqual(d, {...catalog.accounts[3], inProject: false, awemes: [{awemeId: 'outside', name: 'outside'}]});
    assert.equal(data.accounts.some(row => row.accountId === ids[3]), false);
    assert.deepEqual(await run({action: 'catalog'}), original);
    assert.equal(changes(), before);
    assert.equal(requests, 0);
    assert.deepEqual(center.awemeRefreshStatus(), original.refresh);
    assert.equal(selection.pairs().size, 0);
    assert.equal(selection.controlPairs().size, 0);
    assert.deepEqual(team.viewIds(team.byId('operator')), []);
    for (const row of [b, c, d]) {
      await assert.rejects(run({action: 'save', version: 0, enabled: true, awemeId: row.awemes[0].awemeId,
        accountIds: [row.accountId]}), {status: 403});
    }
    assert.equal(selection.version(), 0);
  });

  test(tenant + ' 拒绝普通设备、异步读取期间的撤权、作用域变化以及请求中的额外字段', async t => {
    const {run, configure, scope, ids} = await openDiscovery(t, tenant);
    await assert.rejects(run(first, 'operator'), {status: 403});
    const {version} = await run(first);
    await assert.rejects(run(next(version), 'operator'), {status: 403});
    for (const request of [{action: 'discover'}, {...first, tenant}, {...first, directory: '/tmp'}, {...first, version},
      {...first, page: 0}, {...first, page: 1.5}, {...first, page: '1'}, {...first, page: 2}, next('A'.repeat(64)),
      {...next(version), page: 3}, {...next(version), page: 83}]) {
      await assert.rejects(run(request), {status: 400});
    }
    const removed = run(next(version));
    scope.delete(ids[1]);
    await assert.rejects(removed, {status: 403});
    await assert.rejects(run(next(version)), {status: 409});
    assert.equal((await run(first)).accounts[1].inProject, false);
    scope.add(ids[1]);
    const pending = run(first);
    configure([]);
    await assert.rejects(pending, {status: 403});
    await assert.rejects(run(first), {status: 403});
  });

  test(tenant + ' 企业快照原子换版或项目改选时拒绝旧分页，空目录允许读首页', async t => {
    const {run, publish, catalog, ids} = await openDiscovery(t, tenant);
    const original = await run(first);
    await publish(catalog);
    assert.equal((await run(next(original.version))).version, original.version);
    catalog.accounts.at(-1).name = '已更名';
    await publish(catalog);
    await assert.rejects(run(next(original.version)), {status: 409});
    const updated = await run(first);
    assert.equal((await run(next(updated.version))).accounts[0].name, '已更名');
    await run({action: 'save', version: 0, enabled: true, awemeId: 'current', accountIds: [ids[0]]});
    await assert.rejects(run(next(updated.version)), {status: 409});
    await publish({...catalog, accounts: []});
    const empty = await run(first);
    assert.equal(empty.total, 0);
    assert.deepEqual(empty.accounts, []);
    await assert.rejects(run(next(empty.version)), {status: 400});
  });

  test(tenant + ' 目录异常、软链接、组写、其他用户可写和未来文件均被拒绝，原选户接口正常', async t => {
    const {run, path, directory, publish, catalog} = await openDiscovery(t, tenant);
    const original = await run({action: 'catalog'});
    await run(first);
    const target = join(directory, 'other.json');
    await rename(path, target);
    await assert.rejects(run(first), unavailable);
    await symlink(target, path);
    await assert.rejects(run(first), unavailable);
    await unlink(path);
    await rename(target, path);
    await symlink(directory, join(directory, 'link'));
    await assert.rejects(run(first, 'admin', join(directory, 'link')), unavailable);
    await chmod(directory, 0o770);
    await assert.rejects(run(first), unavailable);
    await chmod(directory, 0o750);
    for (const mode of [0o660, 0o642]) {
      await chmod(path, mode);
      await assert.rejects(run(first), unavailable);
    }
    await chmod(path, 0o640);
    for (const delta of [60_000, -3_600_000]) {
      const time = new Date(Date.now() + delta);
      await utimes(path, time, time);
      await assert.rejects(run(first), unavailable);
    }
    await writeFile(path, '{"tenant":');
    await assert.rejects(run(first), unavailable);
    await writeFile(path, '{"tenant":"' + tenant + '",' + JSON.stringify(catalog).slice(1));
    await assert.rejects(run(first), unavailable);
    await truncate(path, 32 * 1024 * 1024 + 1);
    await assert.rejects(run(first), unavailable);
    assert.deepEqual(await run({action: 'catalog'}), original);
    await publish(catalog);
    assert.equal((await run(first)).total, 51);
  });

  test(tenant + ' 项目内历史关联同样遵守单户上限，空昵称回退至抖音号', async t => {
    const {run, db, ids} = await openDiscovery(t, tenant);
    const update = db.prepare("UPDATE td_center_account SET data=json_set(data,'$.awemes.rows',json(?)) WHERE accountId=?");
    const rows = Array.from({length: 1201}, (_, index) => ({awemeId: 'history_' + index, name: '  '}));
    update.run(JSON.stringify(rows), ids[0]);
    await assert.rejects(run(first), unavailable);
    update.run(JSON.stringify(rows.slice(0, 1200)), ids[0]);
    const current = (await run(first)).accounts[0];
    assert.equal(current.awemes.length, 1200);
    assert.equal(current.awemes[0].name, 'history_0');
  });

  test(tenant + ' 企业隔离与整份文件校验覆盖末页、时间、重复项和大小边界', async t => {
    const {run, publish, catalog} = await openDiscovery(t, tenant);
    const [row] = catalog.accounts;
    const link = row.awemes[0];
    for (const mismatch of [{tenant: tenant === 'orgbravo' ? 'orgalpha' : 'orgbravo'}, {other: true},
      {expiresAt: Date.now() - 1}, {expiresAt: catalog.generatedAt + 2_701_001}, {generatedAt: Date.now() + 60_000},
      {accounts: [...catalog.accounts, row]}, {accounts: Array(4097).fill(row)}]) {
      await publish({...catalog, ...mismatch});
      await assert.rejects(run(first), unavailable);
    }
    for (const mismatch of [{accountId: 1234}, {inProject: true}, {name: null}, {changedAt: Date.now() + 60_000},
      {verifiedAt: Date.now() + 60_000}, {verifiedAt: null}, {failed: 1}, {awemes: [link, link]},
      {awemes: [{...link, awemeId: 1}]}, {awemes: [{...link, valid: true}]}, {awemes: Array(1201).fill(link)}]) {
      await publish({...catalog, accounts: [...catalog.accounts.slice(1), {...row, ...mismatch}]});
      await assert.rejects(run(first), unavailable);
    }
    const accounts = Array.from({length: 4096}, (_, index) => ({...catalog.accounts.at(-1), accountId: String(index + 1)}));
    await publish({...catalog, accounts});
    const max = await run(first);
    assert.equal(max.total, 4096);
    assert.equal((await run({...next(max.version), page: 82})).accounts.length, 46);
    const awemes = Array.from({length: 1200}, (_, index) => ({awemeId: 'dy' + index, name: '播'.repeat(960)}));
    await publish({...catalog, accounts: accounts.slice(0, 5).map(account => ({...account, verifiedAt: Date.now(), awemes}))});
    await assert.rejects(run(first), unavailable);
  });
}

test('相同选户版本的核验变化在同轮分页保持一致，短暂复用到期后旧页返回冲突', async t => {
  const {run, verify, ids} = await openDiscovery(t, 'orgalpha');
  const {version} = await run(first);
  verify(ids[0], Date.now(), [{awemeId: 'replacement', name: '新主播'}]);
  assert.equal((await run(next(version))).version, version);
  await delay(5100);
  await assert.rejects(run(next(version)), {status: 409});
  assert.equal((await run(first)).accounts[0].awemes[0].awemeId, 'replacement');
});
