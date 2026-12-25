import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {cp, mkdtemp, readFile, rm, stat, symlink, writeFile} from 'node:fs/promises';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {verifiedProjectPolicy} from '../../../oceanengine-core-3.88.6/api/control-project.mjs';
import {createAccountScope} from '../src/orgalpha/account-scope.mjs';
import {controlPolicy, canControl, readOnly} from '../src/orgalpha/gateway-policy.mjs';
import {bindEvidence, openControlLedger} from '../src/orgalpha/gateway-ledger.mjs';
import {createOrgalphaCore, directoryAuthority} from '../src/orgalpha/ocean-core.mjs';
import {OceanAccessError, oceanPaths} from '../src/orgalpha/ocean-data.mjs';
import {createOceanTransport, deliverySocket} from '../src/orgalpha/ocean-transport.mjs';
import {isAdjustment, isAmountFen, matches, operationPlan, readEvidence, writeInput} from '../src/orgalpha/operations-evidence.mjs';
import {approvedReceipt, operationsStore, writeReceipt} from '../src/orgalpha/operations-receipts.mjs';
import {authorizeRequest, createReadService, listenReadService, readAccounts, scopeAllows} from '../src/orgalpha/read-service.mjs';
import {orgalphaAppId} from '../src/orgalpha/spi-protocol.mjs';
import {controlReceipt, controlRequest, createOrgalphaWriter, createLoopbackWriter} from '../src/orgalpha/writer.mjs';

const accountId = '9007199254740993001', roomId = '9007199254740993002', awemeId = 'dd_test';
const parentId = '9007199254740993003', standardId = '9007199254740993004';
const unitId = '9007199254740993005', taskId = '9007199254740993006';
const requestId = '12345678901234567890123456789012';
const limits = {controlAccountIds: [accountId], actions: ['enable', 'disable', 'rate', 'budgetFen', 'bidFen'],
  maxBudgetFen: 120_000, maxBidFen: 4000};
const input = {collectionAccountIds: [accountId, '91'], ...limits};
const policy = controlPolicy(input);
const denied = {status: 403}, invalid = {status: 400}, conflict = {status: 409};
const now = Date.UTC(2026, 10, 12, 3);
const standard = {edition: 'standard', id: standardId};
const marketing = {edition: 'marketing', id: unitId};
const task = {edition: 'task', id: taskId};

function example(at = now) {
  const unit = {projectId: parentId, awemeId, enabled: false, parentEnabled: false, parentDeliveryType: 'NORMAL',
    budgetMode: 'BUDGET_MODE_TOTAL', budgetFen: 50_000, bidField: 'bid', bidFen: 350};
  const detail = {partial: false, materials: [],
    marketing: [{...unit, id: unitId}, {...unit, id: '1011'}],
    standard: [{id: standardId, projectId: standardId, awemeId, enabled: true, bidField: 'cpa_bid',
      bidFen: 2000, budgetFen: 80_000, budgetMode: 'BUDGET_MODE_DAY'}],
    tasks: [{id: taskId, projectId: standardId, enabled: true, status: 'ADJUSTING', reasons: [],
      budgetFen: 30_000, budgetMode: 'BUDGET_MODE_SET', bidFen: 2400, bidField: null, settingType: 'RATIO',
      rate: 20, cpaBidRate: 20, deepBidRate: null, cpaRateOnly: true}]};
  const account = {accountId, awemes: [{awemeId}], detail, detailAt: at, stale: false};
  const room = {roomId, anchorId: '43', accountIds: [accountId], awemeId, status: 'LIVING',
    startedAt: at - 60_000, endedAt: null, observedAt: at};
  return {company: 'orgalpha', version: '2.0', asOf: at, accounts: [account], rooms: [room]};
}

function operation(view, target, step) {
  const plan = operationPlan(view, {accountId, roomId, ...target}, 'manual', view.asOf);
  const {signal, ...command} = writeInput(plan, plan.layers[step - 1], undefined);
  return {command, ...writeReceipt(plan, requestId, step, plan.parentRequired ? plan.before.projectId : null)};
}

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ddg-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  return dir;
}

async function controlGateway(t) {
  const dir = await workspace(t);
  const source = new URL('../../../oceanengine-core-3.88.6/', import.meta.url);
  await symlink(source, join(dir, 'core'), 'dir');
  await cp(new URL('gateway/', source), join(dir, 'gateway'), {recursive: true});
  const base = join(dir, 'gateway/src/orgalpha');
  const {authorizeRequest} = await import(join(base, 'read-service.mjs'));
  const {validateEvidence, verifyControl} = await import(join(base, 'gateway-evidence.mjs'));
  const {controlRequest} = await import(join(base, 'writer.mjs'));
  return {authorizeRequest, validateEvidence, verifyControl, controlRequest};
}

function approvedOperation(view, target, project) {
  const at = view.asOf;
  const plan = operationPlan(view, {accountId, roomId, ...target}, 'manual', at);
  plan.policyVersion = project.policyVersion;
  if (isAdjustment(target)) Object.assign(plan, {managedRoomId: roomId, managedLimits: project.managedLimits});
  const {signal, ...command} = writeInput(plan, plan.layers[0], undefined);
  const db = new DatabaseSync(':memory:');
  try {
    const store = operationsStore(db);
    store.reserve(requestId, 'desk', store.owner, plan, at, at + 60_000);
    assert.ok(store.claim(requestId, store.owner, at));
    assert.ok(store.send(requestId, store.owner, 0, at, at + 9000));
    return {command, ...approvedReceipt(store.get(requestId), plan.parentRequired ? plan.before.projectId : null)};
  } finally { db.close(); }
}

async function post(socketPath, path, content) {
  const outgoing = request({socketPath, path, method: 'POST', agent: false, signal: AbortSignal.timeout(3000),
    headers: {'Content-Type': 'application/json'}});
  outgoing.end(typeof content === 'string' ? content : JSON.stringify(content));
  const [response] = await once(outgoing, 'response');
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return {status: response.statusCode, body: JSON.parse(Buffer.concat(chunks))};
}

test('旧采集配置和缺项权限保持只读，完整权限只允许受控户、指定动作和精确分值', () => {
  for (const fields of [{}, {controlAccountIds: [accountId]}, {...limits, maxBidFen: undefined}]) {
    const config = controlPolicy({collectionAccountIds: [accountId], ...fields});
    assert.equal(canControl(config, accountId), false);
    assert.deepEqual(config.actions, []);
  }
  for (const change of [{controlAccountIds: ['88']}, {actions: ['disable', 'disable']}, {actions: ['create']},
    {maxBudgetFen: 0}, {maxBidFen: 1.5}, {collectionAccountIds: [accountId, accountId]}, {unexpected: true}]) {
    assert.throws(() => controlPolicy({...input, ...change}));
  }
  const scoped = controlPolicy({...input, actions: ['disable', 'budgetFen'], maxBidFen: 0});
  assert.ok(canControl(scoped, accountId, {enabled: false}));
  assert.ok(canControl(scoped, accountId, {budgetFen: limits.maxBudgetFen}));
  assert.equal(canControl(scoped, '91'), false);
  for (const value of [{enabled: true}, {enabled: false, rate: 10}, {bidFen: 100}, {enabled: 0},
    {enabled: false, accountId: '91'}, {enabled: false, company: 'other'}, {budgetFen: 120001},
    {budgetFen: 0}, {budgetFen: 1.5}, {budgetFen: '1'}]) {
    assert.equal(canControl(scoped, accountId, value), false);
  }
  assert.throws(() => policy.actions.push('other'));
  const params = {advertiser_id: accountId, page: 1, page_size: 50};
  assert.deepEqual(readAccounts(scoped, oceanPaths.standard, params), [accountId]);
  assert.throws(() => readAccounts(scoped, oceanPaths.standard, {...params, advertiser_id: '88'}), denied);
  assert.throws(() => readAccounts(scoped, 'v3.0/project/status/update/', params), denied);
  assert.throws(() => readAccounts(scoped, oceanPaths.costs, {account_ids: '[' + accountId + ',88]',
    start_date: '2026-12-15', end_date: '2026-12-15', page: 1, page_size: 50}), denied);
});

test('企业甲历史取数与实时调控分别核对查询期间及当前归属，撤户立即生效', async t => {
  const snapshotPath = join(await workspace(t), 'accounts.json');
  const membership = createAccountScope({snapshotPath});
  const install = orgalpha => writeFile(snapshotPath, JSON.stringify({version: 1, generatedAtMs: Date.now(),
    accounts: {orgalpha, orgbravo: {[accountId]: [[null, '2020-01-02']]}}}));
  await install({[accountId]: [['2020-01-02', null]]});
  const rooms = start => authorizeRequest(policy, false, 'POST', '/read', {path: oceanPaths.rooms, params: {
    advertiser_id: accountId, page: 1, page_size: 100, filtering: {aweme_ids: [awemeId]},
    start_time: start, end_time: '2020-01-03 23:59:59'}});
  const old = rooms('2020-01-01 00:00:00');
  const owned = rooms('2020-01-02 00:00:00');
  const write = authorizeRequest(policy, true, 'POST', '/write', operation(example(), {...standard, enabled: false}, 1));
  assert.equal(await scopeAllows(membership, old.ids, old.range), false);
  assert.equal(await scopeAllows(membership, owned.ids, owned.range), true);
  assert.equal(await scopeAllows(membership, write.ids, write.range), true);
  assert.throws(() => rooms('2020-01-03'), invalid);
  await install({});
  assert.equal(await scopeAllows(membership, write.ids, write.range), false);
  assert.equal(await scopeAllows(membership, owned.ids, owned.range), false);
});

test('客户端仅在授权目录和状态代次、到期时间与控制范围一致时报告 canWrite', async () => {
  const auth = {revision: 'local', expiresAt: Date.now() + 120_000};
  const directory = {...auth, data: [{accountId, name: '验收账户'}, {accountId: '91', name: '只读账户'}]};
  const status = {...auth, data: {ready: true, ...limits}};
  assert.throws(() => directoryAuthority({...directory, data: [{accountId, name: null}]}, status), OceanAccessError);
  const {canWrite} = directoryAuthority(directory, status);
  assert.ok(canWrite(accountId));
  assert.ok(canWrite(accountId, {rate: 50, edition: 'task'}));
  assert.ok(canWrite(accountId, {bidFen: limits.maxBidFen}));
  assert.equal(canWrite('91'), false);
  assert.equal(canWrite(accountId, {rate: 51}), false);
  assert.equal(canWrite(accountId, {bidFen: limits.maxBidFen + 1}), false);
  assert.equal(directoryAuthority(directory, {...auth, data: {ready: true, ...readOnly}}), null);
  assert.throws(() => directoryAuthority(directory, {...status, revision: 'changed'}), OceanAccessError);
  assert.throws(() => directoryAuthority(directory, {...status, expiresAt: auth.expiresAt + 1}), OceanAccessError);
  assert.throws(() => directoryAuthority(directory, {...status, data: {...status.data, controlAccountIds: ['88']}}));
  const expiresAt = Date.now() + 100;
  const short = directoryAuthority({...directory, expiresAt}, {...status, expiresAt});
  await delay(120);
  assert.equal(short.canWrite(accountId), false);
});

test('中心调控计划、网关写前证据和平台请求精确对应，拒绝跨户、额外参数及越限动作', async t => {
  const gateway = await controlGateway(t);
  const managedLimits = {
    budgetFen: {maxValueFen: 120_000, maxIncreaseFen: 40_000, maxIncreaseBps: 5000,
      maxRoomIncreaseFen: 40_000, maxAccountIncreaseFen: 40_000},
    bidFen: {maxValueFen: 4000, maxIncreaseFen: 600, maxIncreaseBps: 2500,
      maxRoomIncreaseFen: 600, maxAccountIncreaseFen: 600},
  };
  const project = verifiedProjectPolicy('orgalpha', isAmountFen, {tenant: 'orgalpha', collectionPaused: false,
    ...input, managedLimits, policyVersion: 'a'.repeat(64)}, true);
  const view = example(Date.now());
  view.health = {managedPolicy: {...project, rooms: {[roomId]: {startedAt: view.rooms[0].startedAt,
    accounts: {[accountId]: {budgetFen: 40_000, bidFen: 600}}}}}};
  for (const target of [{...standard, enabled: false}, {...marketing, enabled: true},
    {...standard, budgetFen: 120000}, {...task, budgetFen: 31000}, {...marketing, bidFen: 351},
    {...task, rate: 25}, {...task, enabled: false}]) {
    const unversioned = operation(view, target, 1);
    const legacy = patch => authorizeRequest(policy, true, 'POST', '/write', {...unversioned, ...patch});
    if (target.enabled === true || Object.hasOwn(target, 'rate')) assert.throws(() => legacy({}), invalid);
    else assert.equal(legacy({}).plan.identity.company, 'orgalpha');
    assert.throws(() => legacy({command: {...unversioned.command, accountId: '91'}}), denied);
    const body = approvedOperation(view, target, project);
    const submit = patch => gateway.authorizeRequest(project, true, 'POST', '/write', {...body, ...patch});
    const {plan} = submit({});
    assert.equal(plan.identity.company, 'orgalpha');
    assert.ok(matches(plan, 0, readEvidence(view.accounts[0].detail, plan.identity)));
    const input = {...body.command, signal: AbortSignal.timeout(5000)};
    const job = gateway.controlRequest(input);
    assert.deepEqual(job, controlRequest(input));
    assert.ok(job.body.includes('"advertiser_id":' + accountId));
    assert.ok(job.body.includes(target.id));
    assert.deepEqual(gateway.authorizeRequest(project, true, 'POST', '/control', body).plan, plan);
    assert.throws(() => gateway.authorizeRequest(project, false, 'POST', '/write', body), denied);
    assert.throws(() => gateway.authorizeRequest(project, true, 'POST', '/write', unversioned), denied);
    assert.throws(() => gateway.authorizeRequest(policy, true, 'POST', '/write',
      {...unversioned, command: {...body.command, accountId: '91'}}), denied);
    assert.throws(() => submit({policyVersion: 'b'.repeat(64)}), denied);
    assert.throws(() => submit({approvalDigest: null}), invalid);
    assert.throws(() => submit({command: {...body.command, extra: true}}), invalid);
    assert.throws(() => submit({command: {...body.command, bidFen: 4001}}), denied);
    assert.throws(() => submit({requestId: '01'}), invalid);
    assert.throws(() => submit({step: 0}), invalid);
    assert.throws(() => submit({evidence: {...body.evidence, source: 'safety'}}), invalid);
    assert.throws(() => submit({evidence: {...body.evidence, awemeId: ' '}}), invalid);
    assert.throws(() => submit({evidence: {...body.evidence, extra: true}}), invalid);
    assert.throws(() => submit({accountId}), invalid);
  }
  assert.throws(() => operation({...view, company: 'other'}, {...standard, enabled: false}, 1));
});

test('父项目二步开启需要逐笔确认，托管、兄弟单元已开和层级调换均拒绝', async t => {
  const {validateEvidence} = await controlGateway(t);
  const view = example();
  const first = operation(view, {...marketing, enabled: true}, 1);
  const second = operation(view, {...marketing, enabled: true}, 2);
  const plan = validateEvidence(first);
  assert.deepEqual(plan, validateEvidence(second));
  const {evidence} = first;
  for (const change of [{source: 'managed'}, {confirmParentId: null}, {confirmParentId: standardId},
    {layers: ['project', 'promotion']}, {before: {...evidence.before, related: [['1011', true]]}}]) {
    assert.throws(() => validateEvidence({...first, evidence: {...evidence, ...change}}), invalid);
  }
  assert.throws(() => validateEvidence({...first, step: 2}), invalid);
  assert.throws(() => validateEvidence({...second, step: 1}), invalid);
  const detail = view.accounts[0].detail;
  assert.equal(matches(plan, 1, readEvidence(detail, plan.identity)), false);
  detail.marketing[0].enabled = true;
  assert.equal(matches(plan, 1, readEvidence(detail, plan.identity)), true);
  detail.marketing[1].enabled = true;
  assert.equal(matches(plan, 1, readEvidence(detail, plan.identity)), false);
});

test('任务调幅、任务预算上限与固定价模式在网关再次验证', async t => {
  const {validateEvidence} = await controlGateway(t);
  const view = example();
  const rate = operation(view, {...task, rate: 25}, 1);
  const managed = {...rate, evidence: {...rate.evidence, source: 'managed'}};
  validateEvidence(managed);
  for (const value of [4, 14, 20, 21.5, 26, 51]) {
    assert.throws(() => validateEvidence({...managed, command: {...managed.command, rate: value}}), invalid);
  }
  const budget = operation(view, {...task, budgetFen: 10000}, 1);
  for (const value of [9999, 80001]) {
    assert.throws(() => validateEvidence({...budget, command: {...budget.command, budgetFen: value}}), invalid);
  }
  Object.assign(view.accounts[0].detail.tasks[0], {settingType: 'ABSOLUTE', bidField: 'cpa_bid', rate: null,
    cpaBidRate: null, cpaRateOnly: false});
  const bid = operation(view, {...task, bidFen: 3000}, 1);
  validateEvidence(bid);
  assert.throws(() => validateEvidence({...bid, command: {...bid.command, bidFen: 30001}}), invalid);
});

test('平台金额精确到分，回执严格核对长编号、户号、成功数及重复字段', () => {
  const action = operation(example(), {...marketing, bidFen: 351}, 1);
  const job = controlRequest({...action.command, signal: AbortSignal.timeout(5000)});
  assert.ok(job.body.includes('"bid":3.51'));
  const bytes = data => Buffer.from(JSON.stringify({code: 0, message: 'OK', request_id: 'local-1', data}));
  const accepted = {advertiser_id: JSON.rawJSON(accountId), promotion_ids: [JSON.rawJSON(unitId)], errors: []};
  assert.deepEqual(controlReceipt(bytes(accepted), job), {ok: true});
  assert.deepEqual(controlReceipt(bytes({errors: [{promotion_id: unitId, error_message: '拒绝'}]}), job), {ok: false});
  for (const change of [{advertiser_id: '91'}, {promotion_ids: [JSON.rawJSON(taskId)]},
    {promotion_ids: [unitId, unitId]}, {errors: [{}]}, {unexpected: true}]) {
    assert.throws(() => controlReceipt(bytes({...accepted, ...change}), job));
  }
  assert.throws(() => controlReceipt(Buffer.from(bytes(accepted).toString().replace('"code":', '"code":0,"code":')), job));
});

test('临时 Unix 套接字实测无写配置时拒绝两个写入口，采集鉴权失败无回退', async t => {
  const dir = await workspace(t);
  const socketPath = join(dir, 'api.sock'), snapshotPath = join(dir, 'scope.json');
  const options = {socketPath: join(dir, 'absent.sock'), snapshotPath};
  const service = createReadService(input, options);
  await listenReadService(service, socketPath);
  t.after(() => new Promise(resolve => service.close(resolve)));
  assert.equal((await stat(socketPath)).mode & 0o777, 0o660);
  await assert.rejects(listenReadService(createReadService(input, options), socketPath), /已在运行/);
  const client = createOrgalphaCore({socketPath});
  assert.equal(client.canWrite(accountId), false);
  const body = operation(example(), {...standard, enabled: false}, 1);
  const {command, ...receipt} = body;
  const task = {...command, signal: AbortSignal.timeout(3000)};
  assert.deepEqual(await client.write(task, receipt), {ok: false});
  await assert.rejects(client.write(task, {...receipt, step: 0}), /步骤无效/);
  await assert.rejects(client.status());
  assert.equal(client.readOceanExpiry(), null);
  for (const path of ['/write', '/control', '/write?force=1', '/execute']) {
    assert.deepEqual(await post(socketPath, path, body), {status: 403, body: {kind: 'authorization', code: null}});
  }
  assert.equal((await post(socketPath, '/read', '{"path":"directory","path":"directory","params":{}}')).status, 400);
  assert.equal((await post(socketPath, '/write', '{"budgetFen":120000.0000000000001}')).status, 400);
  assert.equal((await post(socketPath, '/read', {path: 'directory', params: {}})).body.kind, 'unavailable');
  assert.equal((await post(socketPath, '/read', {path: oceanPaths.standard,
    params: {advertiser_id: '88', page: 1, page_size: 10}})).status, 403);
  assert.throws(() => createReadService(input, {...options, enabled: true, ledgerPath: join(dir, 'db')}), /专用授权/);
  await writeFile(snapshotPath, '{}');
  await assert.rejects(listenReadService(createReadService(input, options), snapshotPath), /已有其他服务/);
  assert.equal(await readFile(snapshotPath, 'utf8'), '{}');
});

test('写前复核和本机写入器在授权缺失时停止，禁止使用其他应用和套接字', async t => {
  const {validateEvidence, verifyControl} = await controlGateway(t);
  const dir = await workspace(t);
  const socketPath = join(dir, 'absent.sock');
  const params = {socketPath, appId: orgalphaAppId, now: Date.now};
  const body = operation(example(), {...marketing, enabled: true}, 1);
  const signal = AbortSignal.timeout(4000);
  const get = createOceanTransport({...params, root: 'http://127.0.0.1:1/open_api/', apiTimeoutMs: 1000,
    grantTimeoutMs: 1000, maxResponseBytes: 20000});
  await assert.rejects(verifyControl(get, validateEvidence(body), 1, AbortSignal.abort()), {name: 'AbortError'});
  await assert.rejects(verifyControl(get, validateEvidence(body), 1, signal), OceanAccessError);
  assert.equal(deliverySocket, '/run/oe-core-grant-orgalpha.sock');
  assert.throws(() => createOrgalphaWriter(params));
  assert.throws(() => createOrgalphaWriter({...params, socketPath: deliverySocket, appId: 'other'}));
  assert.throws(() => createLoopbackWriter({...params, socketPath: deliverySocket, port: 1}));
  const writer = createLoopbackWriter({...params, port: 1});
  assert.deepEqual(await writer({...body.command, signal}), {ok: false});
});

test('多进程竞争同一 SQLite 请求只发放一次，重启仍保留待核记录与证据摘要', async t => {
  const path = join(await workspace(t), 'ledger.sqlite3');
  const {command, evidence} = operation(example(), {...marketing, enabled: true}, 1);
  const record = {requestId, step: 1, command: bindEvidence(command, evidence), now};
  const source = `
    const {openControlLedger} = await import(process.argv[1]);
    const ledger = openControlLedger(process.argv[2]);
    console.log(JSON.stringify(ledger.reserve(JSON.parse(process.argv[3]))));
    ledger.close();
  `;
  const module = new URL('../src/orgalpha/gateway-ledger.mjs', import.meta.url);
  const result = await Promise.all(Array.from({length: 5}, async () => {
    const {stdout} = await promisify(execFile)(process.execPath,
      ['--input-type=module', '-e', source, module.href, path, JSON.stringify(record)], {timeout: 10000});
    return JSON.parse(stdout);
  }));
  assert.equal(result.filter(row => row.fresh).length, 1);
  assert.ok(result.every(row => row.state === 'pending'));
  const ledger = openControlLedger(path);
  t.after(() => ledger.close());
  assert.deepEqual(ledger.reserve(record), {fresh: false, state: 'pending'});
  const changed = bindEvidence(command, {...evidence, awemeId: 'changed'});
  assert.throws(() => ledger.reserve({...record, command: changed}), conflict);
  const reordered = Object.fromEntries(Object.entries(evidence).reverse());
  assert.deepEqual(record.command, bindEvidence(command, reordered));
  const second = {...record, step: 2, command: {...record.command, layer: 'project'}};
  assert.throws(() => ledger.reserve(second), conflict);
  ledger.settle({...record, state: 'accepted'});
  assert.throws(() => ledger.reserve(second), conflict);
  ledger.settle({...record, state: 'verified'});
  assert.throws(() => ledger.reserve({...second, now: now + 60_001}), conflict);
  assert.throws(() => ledger.reserve({...second, command: {...second.command, accountId: '91'}}), conflict);
  assert.deepEqual(ledger.reserve(second), {fresh: true, state: 'pending'});
  ledger.settle({...second, state: 'uncertain'});
  ledger.close();
  const reopened = openControlLedger(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.reserve(second), {fresh: false, state: 'uncertain'});
  assert.throws(() => reopened.settle({...second, state: 'accepted'}), conflict);
  const bytes = await readFile(path);
  assert.equal(bytes.includes(awemeId), false);
  assert.equal(bytes.includes(accountId), false);
  assert.throws(() => openControlLedger(':memory:'), /持久化/);
});
