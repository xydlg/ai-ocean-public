import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {cp, mkdtemp, realpath, rename, rm, symlink, writeFile} from 'node:fs/promises';
import {request} from 'node:http';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {bindEvidence, openTenantLedger} from '../api/control-ledger.mjs';
import {verifiedProjectPolicy} from '../api/control-project.mjs';
import {authorizeRequest, createControlService} from '../api/control.mjs';
import {loadRuntime} from '../api/orgbravo-runtime.mjs';

const runtime = await loadRuntime();
const accountId = '9007199254740993123';
const policyVersion = 'a'.repeat(64);
const command = {accountId, id: '9', projectId: '9', layer: 'project', edition: 'standard', enabled: false};
const before = {projectId: '9', enabled: true, parentEnabled: null, related: []};
const evidence = {awemeId: '主播_01', source: 'manual', confirmParentId: null, layers: ['project'], before};
const empty = {ready: true, controlAccountIds: [], actions: [], maxBudgetFen: 0, maxBidFen: 0};
const directory = (path, accountIds) => ({path, params: {accountIds}});

for (const tenant of ['orgbravo', 'orgalpha']) {
  test(tenant + ' 仅使用请求户号，保留动作限额、对象证据、回执与真实凭据版本检查', async t => {
    const root = await mkdtemp(join(await realpath(tmpdir()), 'og-'));
    t.after(() => rm(root, {recursive: true, force: true}));
    const socketPath = join(root, 's'), api = join(root, 'a'), file = join(root, 'policy');
    const input = {tenant, policyVersion, collectionPaused: false, actions: ['disable', 'budgetFen'],
      maxBudgetFen: 50_000, maxBidFen: 0};
    const old = {...input, collectionAccountIds: ['701'], controlAccountIds: ['701']};
    const policy = verifiedProjectPolicy(tenant, runtime.isAmountFen, old);
    assert.deepEqual(policy, verifiedProjectPolicy(tenant, runtime.isAmountFen, input));
    for (const change of [{tenant: 'other'}, {policyVersion: '2'}, {actions: ['create']},
      {maxBudgetFen: 0}, {maxBidFen: 1}, {extra: null}, {controlAccountIds: ['1']}]) {
      assert.throws(() => verifiedProjectPolicy(tenant, runtime.isAmountFen, {...input, ...change}));
    }
    let appId = runtime.orgbravoAppId, service;
    let authorize = (...args) => authorizeRequest(runtime, ...args);
    if (tenant === 'orgalpha') {
      await symlink(new URL('../', import.meta.url), join(root, 'core'), 'dir');
      await cp(new URL('../gateway/', import.meta.url), join(root, 'gateway'), {recursive: true});
      const gateway = join(root, 'gateway/src/orgalpha');
      const mod = await import(join(gateway, 'read-service.mjs'));
      authorize = mod.authorizeRequest;
      ({orgalphaAppId: appId} = await import(join(gateway, 'spi-protocol.mjs')));
      service = mod.createReadService(null, {project: true, socketPath, isolatedFile: file});
    } else {
      service = createControlService({runtime, appId, project: true, socketPath, policyPath: file});
    }
    const issue = (path, body) => authorize(policy, true, 'POST', path, body);
    for (const path of ['directory', 'candidateDirectory']) {
      assert.deepEqual(issue('/read', directory(path, [accountId])).ids, [accountId]);
      for (const ids of [null, {}, [1], ['01'], ['9223372036854775808'], [accountId, accountId],
        Array.from({length: 4097}, (_, i) => String(i + 1))]) {
        assert.throws(() => issue('/read', directory(path, ids)), {status: 400});
      }
      assert.throws(() => issue('/read', {path, params: {}}), {status: 400});
    }
    const awemes = {path: runtime.oceanPaths.awemes, params: {advertiser_id: accountId, page: 1, page_size: 10,
      filtering: {auth_status: ['AUTHRIZED']}}};
    assert.deepEqual(issue('/read', awemes).ids, [accountId]);
    const write = {requestId: '811', step: 1, command, evidence, policyVersion, approvalDigest: 'b'.repeat(64),
      deadlineAt: Date.now() + 9_000};
    for (const path of tenant === 'orgbravo' ? ['/control'] : ['/control', '/write']) {
      assert.deepEqual(issue(path, write).ids, [accountId]);
      const {enabled, ...target} = command;
      assert.throws(() => issue(path, {...write, command: {...target, budgetFen: 50001}}), {status: 403});
      for (const change of [{command: {...command, enabled: true}}, {policyVersion: 'b'.repeat(64)},
        {command: {...command, projectId: '10'}}, {evidence: {...evidence, awemeId: ''}}]) {
        assert.throws(() => issue(path, {...write, ...change}));
      }
    }
    const ledger = openTenantLedger(tenant, join(root, 'receipts.sqlite3'));
    const record = {...write, command: bindEvidence(command, evidence)};
    assert.equal(ledger.reserve({...record, now: Date.now()}).fresh, true);
    assert.equal(ledger.cancel({...record, now: Date.now()}).state, 'cancelled');
    assert.equal(ledger.lookup(record).state, 'cancelled');
    ledger.close();
    const children = [];
    const projection = createServer(socket => {
      const child = spawn('python3', ['-ISB', 'deploy/project_grant.py', tenant, 'core'], {
        env: {...process.env, CREDENTIALS_DIRECTORY: root, OE_APP_ID: appId, OE_TENANT: tenant},
        stdio: [socket, socket, 'inherit'],
      });
      children.push(once(child, 'exit'));
      socket.destroy();
    });
    t.after(async () => {
      await Promise.all([service, projection].map(server => new Promise(resolve => server.close(resolve))));
      await Promise.all(children);
    });
    const install = async data => {
      await writeFile(join(root, 'new'), JSON.stringify(data), {mode: 0o600});
      await rename(join(root, 'new'), file);
    };
    await install(old);
    await writeFile(join(root, 'source'), JSON.stringify({app_id: appId, access_token: randomBytes(24).toString('hex'),
      access_token_expires_at: Date.now() + 600000}), {mode: 0o600});
    projection.listen(socketPath);
    service.listen(api);
    await Promise.all([once(projection, 'listening'), once(service, 'listening')]);
    async function call(path, body, expected) {
      const req = request({socketPath: api, path, method: body ? 'POST' : 'GET', agent: false,
        headers: {'X-Policy-Version': policyVersion, 'Content-Type': 'application/json'}, signal: AbortSignal.timeout(5000)});
      const result = once(req, 'response');
      req.end(body ? JSON.stringify(body) : undefined);
      const [res] = await result;
      const json = JSON.parse(await runtime.readBounded(res, 4096));
      assert.equal(res.statusCode, expected);
      if (expected === 200) {
        assert.match(json.revision, /^[0-9a-f]{64}$/u);
        assert.ok(json.expiresAt > Date.now());
      }
      return json.data;
    }
    assert.deepEqual(await call('/status', null, 200), empty);
    await call('/read', {path: 'directory', params: {}}, 400);
    await call('/control', write, 403);
    await install(input);
    for (const path of ['directory', 'candidateDirectory']) assert.deepEqual(await call('/read', directory(path, []), 200), []);
    assert.deepEqual(await call('/preview', null, 200), empty);
    await install({...input, maxBudgetFen: 50001});
    await call('/status', null, 503);
    await install({...input, manualLimits: {}});
    await call('/status', null, 503);
    await install({...input, policyVersion: 'c'.repeat(64)});
    await call('/status', null, 403);
    const manualLimits = {budgetFen: {maxValueFen: 50_000, maxIncreaseBps: 500, maxIncreaseFen: 1_000,
      maxRoomIncreaseFen: 2_000, maxAccountIncreaseFen: 2_000}};
    const split = {...old, policyVersion: 'd'.repeat(64), manualLimits};
    await install(split);
    await call('/status', null, 403);
    for (const patch of [{manualAccountLimits: {'701': manualLimits}}, {fundAccountMode: 'listed'},
      {manualLimits: {budgetFen: {...manualLimits.budgetFen, maxIncreaseFen: 999}}}]) {
      await install({...split, ...patch});
      await call('/status', null, 503);
    }
  });
}
