import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {openDiscovery} from './discovery-backend-fixture.mjs';

const version = '1a'.repeat(32);
const first = {action: 'discover', page: 1};
const next = {action: 'discover', page: 2, version};

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {startClient} = await load('client');
  const {validDiscoveryReply} = await load('client-workspace');
  const other = tenant === 'orgbravo' ? 'orgalpha' : 'orgbravo';

  test(tenant + ' 本机企业目录只读接口拒绝跨企业、重复字段、无版本翻页和额外参数', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'discover-client-'));
    let client;
    t.after(async () => {
      await client?.close();
      await rm(directory, {recursive: true, force: true});
    });
    client = await startClient({directory, port: 0});
    async function check(request, status, company = tenant) {
      const response = await fetch(client.url + '/api/workspace', {method: 'POST',
        headers: {Origin: client.url, ['X-' + company]: '2.0', 'Content-Type': 'application/json'},
        body: typeof request === 'string' ? request : JSON.stringify({domain: 'selection', request})});
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(request));
      assert.deepEqual(Object.keys(result), ['error']);
      if (status === 503) assert.match(result.error, /请先配置.*中心/u);
    }
    for (const request of [first, next, {...next, page: 82}, {action: 'catalog'}, {action: 'status'}]) {
      await check(request, 503);
    }
    await check(first, 403, other);
    await check('{"domain":"selection","request":{"action":"discover","page":2,"page":1}}', 400);
    for (const request of [{action: 'discover'}, {...first, version}, {...first, version: null},
      {...first, tenant}, {...first, admin: true}, {...first, pageSize: 50}, {...first, all: true},
      {...first, accountIds: ['100']}, {...first, page: 2}, {action: 'catalog', page: 1}]) await check(request, 400);
    for (const page of [0, -1, 1.1, '1', [1], true, null, 83, Number.MAX_SAFE_INTEGER]) await check({...next, page}, 400);
    for (const value of [1, null, [version], version.toUpperCase(), version.slice(1), version + '0', 'z'.repeat(64)]) {
      await check({...next, version: value}, 400);
    }
  });

  test(tenant + ' 本机逐页核对企业、快照版本、完整户号、核验时间与关联，拒绝越权字段', async t => {
    const {run, publish, catalog} = await openDiscovery(t, tenant);
    const {generatedAt, accounts} = catalog;
    const aweme = {awemeId: '主播_01', name: '昵称'};
    const account = {accountId: '9007199254740993100', name: '广告户', previousName: '原名称',
      changedAt: generatedAt, verifiedAt: generatedAt + 5000, failed: true, awemes: [aweme]};
    await publish({...catalog, accounts: [...accounts.slice(0, 50), account]});
    const page = await run(first);
    assert.ok(validDiscoveryReply(page, first));
    const second = {...next, version: page.version};
    const last = await run(second);
    assert.ok(validDiscoveryReply(last, second));
    assert.deepEqual(last.accounts, [{...account, inProject: false}]);
    assert.ok(!validDiscoveryReply({...page, accounts: page.accounts.slice(1)}, first));
    assert.ok(!validDiscoveryReply({...page, accounts: [...page.accounts.slice(1), page.accounts[1]]}, first));
    for (const invalid of [{tenant: other}, {version}, {version: version.toUpperCase()}, {page: 1}, {total: 4097},
      {total: 50, accounts: []}, {total: 51.5}, {accounts: []}, {generatedAt: 0}, {expiresAt: generatedAt},
      {expiresAt: generatedAt + 45 * 60_000 + 1001}, {controlAccountIds: []}, {headers: {}}]) {
      assert.ok(!validDiscoveryReply({...last, ...invalid}, second), JSON.stringify(invalid));
    }
    const validRow = change => validDiscoveryReply({...last, accounts: [{...last.accounts[0], ...change}]}, second);
    for (const invalid of [{accountId: 123}, {accountId: '01'}, {name: null}, {name: ' 户名'}, {previousName: ''},
      {name: '户'.repeat(1025)}, {previousName: '旧\u0000名'}, {inProject: 1}, {failed: 'false'}, {verifiedAt: null},
      {changedAt: generatedAt + 1}, {verifiedAt: -1}, {awemes: null}, {awemes: [aweme, aweme]}, {enabled: true}]) {
      assert.ok(!validRow(invalid), JSON.stringify(invalid));
    }
    for (const invalid of [{awemeId: 1}, {awemeId: 'a b'}, {name: null}, {name: ''}, {valid: true}, {token: 'x'}]) {
      assert.ok(!validRow({awemes: [{...aweme, ...invalid}]}), JSON.stringify(invalid));
    }
    const awemes = Array.from({length: 1200}, (_, i) => ({awemeId: 'id' + i, name: '昵称'}));
    assert.ok(validRow({awemes}));
    assert.ok(!validRow({awemes: [...awemes, aweme]}));
  });

  test(tenant + ' 4096 户目录末页保留 46 户，换版拒绝旧分页并允许空目录', async t => {
    const {run, publish, catalog} = await openDiscovery(t, tenant);
    const accounts = Array.from({length: 4096}, (_, i) => ({
      accountId: String(9007199254740993100n + BigInt(i)), name: '广告户' + i, previousName: null,
      changedAt: null, verifiedAt: null, failed: false, awemes: [],
    }));
    await publish({...catalog, accounts});
    await assert.rejects(run(first, 'operator'), {status: 403});
    const page = await run(first);
    assert.ok(validDiscoveryReply(page, first));
    const tail = {action: 'discover', page: 82, version: page.version};
    const last = await run(tail);
    assert.ok(validDiscoveryReply(last, tail));
    assert.deepEqual(last.accounts, accounts.slice(4050).map(row => ({...row, inProject: false})));
    await publish({...catalog, accounts: []});
    await assert.rejects(run(tail), {status: 409});
    assert.ok(validDiscoveryReply(await run(first), first));
  });
}
