import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, readFile, readdir, realpath, rm, stat, symlink, unlink, writeFile} from 'node:fs/promises';
import {request} from 'node:http';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {publishScope} from '../orgalpha-runtime/publish-scope.mjs';
import {createAccountScope, readCollection} from '../orgalpha-runtime/src/orgalpha/account-scope.mjs';
import {coreSocket, createOrgalphaCore} from '../orgalpha-runtime/src/orgalpha/ocean-core.mjs';
import {oceanPaths, OceanAccessError} from '../orgalpha-runtime/src/orgalpha/ocean-data.mjs';
import {createReadService, listenReadService, readAccounts} from '../orgalpha-runtime/src/orgalpha/read-service.mjs';
import {orgalphaAppId} from '../orgalpha-runtime/src/orgalpha/spi-protocol.mjs';

const id = '90071992547409931234';
const policy = {collectionAccountIds: [id], oceanReadQuotas: {[oceanPaths.standard]: {qpm: 30}}};
const params = {advertiser_id: id, page: 1, page_size: 10};

async function workspace(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dd-')));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const collection = join(dir, 'collection.json');
  const snapshotPath = join(dir, 'accounts.json');
  await writeFile(collection, JSON.stringify(policy), {mode: 0o600});
  await publishScope(dir, dir);
  return {dir, collection, snapshotPath};
}

test('独立名单只发布采集户，原子替换后立即撤户，满 90 秒及未来时间均拒绝', async t => {
  const {dir, collection, snapshotPath} = await workspace(t);
  const {generatedAtMs, accounts} = JSON.parse(await readFile(snapshotPath));
  assert.deepEqual(accounts, {orgalpha: {[id]: [[null, null]]}, orgbravo: {}});
  const file = await stat(snapshotPath);
  assert.equal(file.mode & 0o777, 0o600);
  const scope = createAccountScope({snapshotPath});
  assert.deepEqual(await scope.inventory('orgalpha'), new Set([id]));
  assert.equal(await scope.allowAccount('orgbravo', id), false);
  for (const age of [-1, 89999, 90000]) {
    const check = createAccountScope({snapshotPath, now: () => generatedAtMs + age});
    assert.equal(await check.allowAccount('orgalpha', id), age === 89999);
  }
  await writeFile(collection, JSON.stringify({collectionAccountIds: ['2']}));
  await publishScope(dir, dir);
  assert.notEqual((await stat(snapshotPath)).ino, file.ino);
  assert.equal(await scope.allowAccount('orgalpha', id), false);
  assert.equal(await scope.allowAccount('orgalpha', '2'), true);
  await unlink(snapshotPath);
  assert.equal(await scope.allowAccount('orgalpha', '2'), false);
});

test('名单损坏、含调控权限或配额无效时不刷新旧快照', async t => {
  const {dir, collection, snapshotPath} = await workspace(t);
  const previous = await readFile(snapshotPath);
  for (const value of [
    '{"collectionAccountIds":["1"],"collectionAccountIds":["2"]}',
    '{"collectionAccountIds":[1]}', '{"collectionAccountIds":[]}', '{"collectionAccountIds":["1","1"]}',
    '{"collectionAccountIds":["123456789012345678901"]}', '{"collectionAccountIds":["01"]}',
    JSON.stringify({...policy, controlAccountIds: [id]}), JSON.stringify({...policy, actions: []}),
    JSON.stringify({...policy, oceanReadQuotas: {[oceanPaths.standard]: {qpm: 0}}}),
  ]) {
    await writeFile(collection, value);
    await assert.rejects(publishScope(dir, dir));
  }
  await unlink(collection);
  await symlink(snapshotPath, collection);
  await assert.rejects(publishScope(dir, dir));
  assert.deepEqual(await readFile(snapshotPath), previous);
  assert.deepEqual((await readdir(dir)).sort(), ['accounts.json', 'collection.json']);
});

test('原只读路径和参数保持有效，拒绝新增路径、跨户和调控', () => {
  assert.deepEqual(readAccounts(policy, 'directory', {}), []);
  assert.deepEqual(readAccounts(policy, oceanPaths.standard, params), [id]);
  assert.deepEqual(readAccounts(policy, oceanPaths.costs, {account_ids: '[' + id + ']',
    start_date: '2026-01-01', end_date: '2026-01-01', page: 1, page_size: 10}), [id]);
  assert.throws(() => readAccounts(policy, oceanPaths.standard, {...params, advertiser_id: '1'}), {status: 403});
  assert.throws(() => readAccounts(policy, oceanPaths.standard, {...params, budget: 1}), {status: 400});
  assert.throws(() => readAccounts(policy, 'v3.0/project/update/', params), {status: 403});
  assert.throws(() => createReadService({...policy, actions: ['pause']}));
});

async function post(socketPath, path, content) {
  const outgoing = request({socketPath, path, method: 'POST', agent: false, signal: AbortSignal.timeout(3000),
    headers: {'Content-Type': 'application/json'}});
  outgoing.end(content);
  const [response] = await once(outgoing, 'response');
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return {status: response.statusCode, body: JSON.parse(Buffer.concat(chunks))};
}

test('真实中台投影、Unix 套接字和原客户端验证只读状态、授权更新与越权拒绝', async t => {
  const {dir, collection, snapshotPath} = await workspace(t);
  const socketPath = join(dir, 'grant.sock');
  const api = join(dir, 'api.sock');
  const script = fileURLToPath(new URL('../deploy/project_grant.py', import.meta.url));
  const projection = createServer(channel => {
    const child = spawn(process.env.PYTHON ?? 'python3', ['-ISB', script, 'orgalpha', 'core'], {
      stdio: [channel, channel, 'inherit'],
      env: {PATH: process.env.PATH, CREDENTIALS_DIRECTORY: dir, OE_TENANT: 'orgalpha', OE_APP_ID: orgalphaAppId},
    });
    child.once('close', () => channel.destroy());
  });
  projection.listen(socketPath);
  await once(projection, 'listening');
  t.after(() => projection.close());
  const source = join(dir, 'source');
  const writeProjection = expires => writeFile(source, JSON.stringify({app_id: orgalphaAppId,
    access_token: randomBytes(32).toString('hex'), access_token_expires_at: expires}), {mode: 0o600});
  const expires = Date.now() + 120_000;
  await writeProjection(expires);
  const service = createReadService(await readCollection(dir), {socketPath, snapshotPath});
  await listenReadService(service, api);
  t.after(() => service.close());
  assert.equal((await stat(api)).mode & 0o777, 0o660);
  assert.equal(coreSocket, '/run/oe-control-orgalpha/api.sock');
  const client = createOrgalphaCore({socketPath: api});
  const status = await client.status();
  assert.deepEqual(status.data, {ready: true, controlAccountIds: [], actions: [], maxBudgetFen: 0, maxBidFen: 0});
  assert.equal(client.canWrite(), false);
  assert.equal(client.readOceanExpiry(), expires);
  await assert.rejects(listenReadService(createReadService(policy, {socketPath, snapshotPath}), api), /已在运行/u);
  assert.equal((await client.status()).revision, status.revision);
  await writeProjection(expires + 1000);
  assert.notEqual((await client.status()).revision, status.revision);
  assert.equal(client.readOceanExpiry(), expires + 1000);
  await assert.rejects(client.get(oceanPaths.standard, {...params, advertiser_id: '2'}), OceanAccessError);
  for (const path of ['/execute', '/control', '/write', '/read?control=1']) {
    assert.deepEqual(await post(api, path, '{}'), {status: 403, body: {kind: 'authorization', code: null}});
  }
  assert.equal((await post(api, '/read', '{"path":"directory","path":"directory","params":{}}')).status, 400);
  await writeFile(collection, JSON.stringify({collectionAccountIds: ['2']}));
  await publishScope(dir, dir);
  const revoked = await post(api, '/read', JSON.stringify({path: 'directory', params: {}}));
  assert.equal(revoked.status, 403);
  assert.equal(revoked.body.kind, 'authorization');
  await unlink(snapshotPath);
  assert.notEqual((await post(api, '/read', JSON.stringify({path: 'directory', params: {}}))).status, 200);
  await writeProjection(Date.now() - 1);
  await assert.rejects(client.status());
});

test('套接字路径冲突保留原文件', async t => {
  const {collection} = await workspace(t);
  await assert.rejects(listenReadService(createReadService(policy), collection));
  assert.deepEqual(JSON.parse(await readFile(collection)), policy);
});

test('独立单元仅使用中台路径，通过版本软链接启动，缺少运行条件时退出', async t => {
  const {dir} = await workspace(t);
  const deployment = new URL('../deploy/independent/', import.meta.url);
  const current = join(dir, 'independent-current');
  await symlink(fileURLToPath(new URL('../', import.meta.url)), current);
  for (const name of ['oe-control-orgalpha', 'oe-scope-orgalpha']) {
    const unit = await readFile(new URL(name + '.service', deployment), 'utf8');
    const options = Object.fromEntries(unit.split('\n').filter(line => line.includes('='))
      .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
    assert.equal(options.User, 'oe-report-orgalpha');
    assert.equal(options.LoadCredential, 'collection.json:/etc/oceanengine-core/orgalpha/collection.json');
    assert.equal(options.RuntimeDirectory, name);
    assert.equal(options.WorkingDirectory, '/opt/oceanengine-core/independent-current');
    assert.equal(options.UMask, '0077');
    if (name === 'oe-control-orgalpha') {
      assert.equal(options.Group, 'ai-orgalpha');
      assert.equal(options.RuntimeDirectoryMode, '0710');
      assert.ok(options.After.split(' ').includes('oe-scope-orgalpha.service'));
      assert.ok(options.Wants.split(' ').includes('oe-scope-orgalpha.timer'));
    } else {
      assert.equal(options.RuntimeDirectoryMode, '0700');
      assert.equal(options.RuntimeDirectoryPreserve, 'yes');
      assert.equal(options.PrivateNetwork, 'yes');
    }
    assert.doesNotMatch(unit.replace(/^InaccessiblePaths=.*$/gm, ''), /ads-daily|ai-ocean-|oceanengine-query/);
    const [node, script] = options.ExecStart.split(' ');
    assert.equal(node, '/opt/oceanengine-core/runtime/bin/node');
    assert.ok(script.startsWith(options.WorkingDirectory + '/orgalpha-runtime/'));
    const result = spawnSync(process.execPath, [script.replace(options.WorkingDirectory, current)],
      {env: {}, timeout: 3000, encoding: 'utf8'});
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^企业甲.*失败\n$/u);
  }
  const timer = await readFile(new URL('oe-scope-orgalpha.timer', deployment), 'utf8');
  assert.match(timer, /^OnUnitActiveSec=20s$/m);
});
