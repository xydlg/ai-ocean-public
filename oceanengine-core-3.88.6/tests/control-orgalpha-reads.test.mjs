import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {cp, mkdtemp, readFile, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {request} from 'node:http';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {verifiedProjectPolicy} from '../api/control-project.mjs';

const core = fileURLToPath(new URL('../', import.meta.url));
const dir = await mkdtemp(join(await realpath(tmpdir()), 'dd-q-'));
after(() => rm(dir, {recursive: true, force: true}));
await symlink(core, join(dir, 'core'), 'dir');
await cp(join(core, 'gateway'), join(dir, 'gateway'), {recursive: true});
const source = join(dir, 'gateway/src/orgalpha');
const {authorizeRequest, createReadService, readAccounts} = await import(join(source, 'read-service.mjs'));
const {createOrgalphaGet, createOrgalphaReadThrottle} = await import(join(source, 'ocean-transport.mjs'));
const {oceanPaths: p} = await import(join(source, 'ocean-data.mjs'));
const {isAmountFen} = await import(join(source, 'operations-evidence.mjs'));
const {orgalphaAppId} = await import(join(source, 'spi-protocol.mjs'));
const account = '9007199254740993123';
const input = {tenant: 'orgalpha', policyVersion: 'a'.repeat(64), collectionPaused: false,
  collectionAccountIds: [account], controlAccountIds: [], actions: [], maxBudgetFen: 0, maxBidFen: 0};
const active = verifiedProjectPolicy('orgalpha', isAmountFen, input);
const candidate = verifiedProjectPolicy('orgalpha', isAmountFen, input, true);
const legacy = {collectionAccountIds: [account]};
const page = {advertiser_id: account, page: 1, page_size: 20};
const filter = ids => '{"status_first":"PROMOTION_STATUS_ALL","ids":[' + ids + ']}';
const params = {...page, filtering: filter('123,456')};
const body = {path: p.marketing, params};
const row = (policy, fields) => readAccounts(policy, p.marketing, fields);
const quota = {[p.standard]: {qpm: 80}, [p.grants]: {qps: 3}, [p.report]: {qps: 3}};

test('企业甲只读补查保留长整数精度，兼容原清单与候选名单', () => {
  assert.equal(active.collectionAccountIds, undefined);
  for (const policy of [candidate, active, legacy]) {
    assert.deepEqual(row(policy, {...page, page: 2}), [account]);
    assert.deepEqual(readAccounts(policy, p.standard, {...page, page_size: 100}), [account]);
  }
  for (const policy of [candidate, active]) {
    for (const ids of ['1', '123,456', '9007199254740993123,9007199254740993124',
        Array.from({length: 20}, (_, i) => String(9999999999999999999n - BigInt(i))).join(',')]) {
      const payload = {...body, params: {...page, filtering: filter(ids)}};
      const op = authorizeRequest(policy, false, 'POST', '/read', payload);
      assert.equal(op.type, 'read');
      assert.equal(op.params.filtering, filter(ids));
      assert.deepEqual(op.ids, [account]);
    }
  }
});

test('拒绝重复、缺项、越界、非规范过滤、跨户、非项目模式和写入请求', () => {
  for (const ids of ['', '0', '01', '-1', '1.5', '1e2', '1,1', '1,2,1', '1, 2', '"123"', '1,', '1\n',
      '10000000000000000000', Array.from({length: 21}, (_, i) => String(i + 1)).join(',')]) {
    assert.throws(() => row(active, {...params, filtering: filter(ids)}), {status: 400});
  }
  for (const filtering of [null, undefined, 123, JSON.parse(params.filtering), [], '',
      '{"ids":[1],"status_first":"PROMOTION_STATUS_ALL"}', '{"status_first":"ALL","ids":[1]}',
      params.filtering + '\n', params.filtering + ' ', params.filtering.replace('}', ',"extra":1}')]) {
    assert.throws(() => row(active, {...page, filtering}), {status: 400});
  }
  for (const extra of [{page: 2}, {page: '1'}, {page_size: 10}, {page_size: '20'}, {fields: []}, {extra: null}]) {
    assert.throws(() => row(active, {...params, ...extra}), {status: 400});
  }
  for (const path of [p.parents, p.standard]) assert.throws(() => readAccounts(active, path, params), {status: 400});
  assert.throws(() => row(legacy, params), {status: 400});
  assert.throws(() => row(candidate, {...params, advertiser_id: '555'}), {status: 403});
  assert.throws(() => row(active, {...params, advertiser_id: '01'}), {status: 403});
  assert.throws(() => authorizeRequest({...active, collectionPaused: true}, false, 'POST', '/read', body), {status: 403});
  for (const path of ['/write', '/control']) assert.throws(() => authorizeRequest(active, true, 'POST', path, body));
});

test('真实企业甲网关和授权进程在本机套接字拒绝脱离选户目录的补查', async t => {
  const api = join(dir, 'api'), socketPath = join(dir, 'grant'), file = join(dir, 'policy');
  await writeFile(file, JSON.stringify(input), {mode: 0o600});
  await writeFile(join(dir, 'source'), JSON.stringify({app_id: orgalphaAppId,
    access_token: randomBytes(24).toString('hex'), access_token_expires_at: Date.now() + 300_000}), {mode: 0o600});
  const children = [];
  const grants = createServer(socket => {
    const child = spawn('python3', ['-ISB', 'deploy/project_grant.py', 'orgalpha', 'core'], {cwd: core,
      env: {...process.env, CREDENTIALS_DIRECTORY: dir, OE_APP_ID: orgalphaAppId, OE_TENANT: 'orgalpha'},
      stdio: [socket, socket, 'inherit']});
    children.push(once(child, 'exit'));
    socket.destroy();
  });
  const service = createReadService(null, {project: true, socketPath, isolatedFile: file});
  t.after(async () => {
    await Promise.all([service, grants].map(s => new Promise(done => s.close(done))));
    for (const child of children) assert.equal((await child)[0], 0);
  });
  const options = {socketPath, appId: orgalphaAppId, oceanReadQuotas: quota};
  const stats = createOrgalphaGet(options).readStats;
  assert.equal(stats().paths[p.standard].baseIntervalMs, 1072);
  assert.equal(stats().paths[p.grants].baseIntervalMs, 500);
  assert.equal(stats().paths[p.report].baseIntervalMs, 500);
  assert.throws(() => createOrgalphaGet({...options, oceanReadQuotas: undefined}), /共用/u);
  grants.listen(socketPath);
  service.listen(api);
  await Promise.all([once(grants, 'listening'), once(service, 'listening')]);
  const req = request({socketPath: api, path: '/read', method: 'POST', agent: false,
    headers: {'Content-Type': 'application/json', 'X-Policy-Version': active.policyVersion},
    signal: AbortSignal.timeout(5_000)});
  const result = once(req, 'response');
  req.end(JSON.stringify(body));
  const [res] = await result;
  let raw = '';
  for await (const bytes of res) raw += bytes;
  assert.equal(res.statusCode, 403, raw);
  assert.equal(JSON.parse(raw).kind, 'authorization');
  assert.equal(children.length, 1);
  for (const path of Object.values(stats().paths)) assert.equal(path.requests, 0);
});

test('项目模式真实调度器按路径跨户间隔限速，其他路径独立', async t => {
  const throttle = createOrgalphaReadThrottle(quota);
  const deadline = AbortSignal.timeout(8_000);
  const times = new Map();
  const paths = [p.standard, p.standard, p.report, p.rooms, p.marketing, p.standard, p.report];
  const results = await Promise.all(paths.map((path, i) => throttle.run(path, deadline, async begin => {
    const finish = begin({deferUntilSent: true});
    const data = await readFile(join(source, 'read-service.mjs'));
    finish();
    if (!times.has(path)) times.set(path, []);
    times.get(path).push(performance.now());
    return data.length;
  }, String(100 + i))));
  assert.equal(new Set(results).size, 1);
  for (const [path, ms] of [[p.standard, 1072], [p.report, 500], [p.rooms, 220], [p.marketing, 220]]) {
    assert.equal(throttle.intervalMs(path), ms);
    const at = times.get(path);
    assert.equal(at.length, paths.filter(p => p === path).length);
    const gaps = at.slice(1).map((v, i) => v - at[i]);
    assert.ok(gaps.every(gap => gap >= ms - 1));
    t.diagnostic(path + ' ' + JSON.stringify(gaps));
  }
  throttle.coolDown(15_000, p.standard, '100', 'readPath', 40100);
  assert.throws(() => throttle.check(p.standard, '101'), {kind: 'cooldown'});
  assert.equal(throttle.intervalMs(p.standard), 2144);
  for (const path of [p.report, p.marketing, p.rooms]) throttle.check(path, '101');
});
