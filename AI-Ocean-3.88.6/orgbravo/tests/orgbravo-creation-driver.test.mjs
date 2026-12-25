import assert from 'node:assert/strict';
import {hash, randomBytes} from 'node:crypto';
import {chmod, link, mkdtemp, readFile, rm, unlink, writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createCreationDriver, createLoopbackCreationDriver} from '../src/orgbravo/creation-driver.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {installCreationFixture} from './orgbravo-creation-driver-fixture.test.mjs';

const scope = {accountId: '900719925474099301', awemeId: 'td-host-01', edition: 'standard'};
const original = {anchorId: '700012345678900001', requestId: '1001', roomId: '900719925474099311'};
const now = Date.now;

async function folder(t) {
  const directory = await mkdtemp(join(tmpdir(), 'td-create-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  return directory;
}

async function fixture(t, changes) {
  const directory = await folder(t);
  const installed = await installCreationFixture(t, {directory, ...scope, ...changes});
  const {db, template} = installed;
  db.exec('CREATE TABLE consent(requestId TEXT PRIMARY KEY, layer TEXT, parentId TEXT) STRICT');
  const grant = db.prepare('INSERT OR IGNORE INTO consent VALUES (?,?,?)');
  const beforeSubmit = ({requestId, layer, parentId}) => layer === 'project' && parentId === null &&
    grant.run(requestId, layer, parentId).changes === 1;
  const intent = {...scope, ...template, ...original};
  return {...installed, directory, intent, input: {...intent, beforeSubmit}};
}

test('企业乙私有目录缺失配置、宽权限、硬链接、凭据注入、跨主体或模块修订不符均不提供驱动', async t => {
  const empty = await folder(t);
  const unconfigured = createCreationDriver({directory: empty, now});
  assert.deepEqual(await unconfigured.list(scope), []);
  assert.deepEqual(await unconfigured.list({...scope, edition: 'marketing'}), []);
  for (const extra of [{port: 8080}, {env: {}}, {directory: '.'}, {now: null}, {fetchImpl: fetch}]) {
    assert.throws(() => createCreationDriver({directory: empty, now, ...extra}));
  }
  assert.throws(() => createLoopbackCreationDriver({directory: empty, now, port: 123, socketPath: '/run/oe-delivery-orgbravo.sock'}));
  const {directory, filename, driver, config, configure, rows, state} = await fixture(t);
  const configPath = join(directory, 'creation.json');
  const extra = join(directory, 'copy');
  const denied = async () => assert.deepEqual(await driver.list(scope), []);
  for (const path of [configPath, filename]) {
    await chmod(path, 0o644);
    await denied();
    await chmod(path, 0o600);
    await link(path, extra);
    await denied();
    await unlink(extra);
  }
  const account = config.accounts[0];
  for (const fields of [{company: 'another'}, {tokenEnv: 'OTHER'}, {relay: {}},
    {verifiedDriver: {...account.verifiedDriver, tokenEnv: 'OTHER'}}, {verifiedDriver: {sha256: 'f'.repeat(64)}}]) {
    config.accounts = [{...account, ...fields}];
    await configure();
    await denied();
  }
  config.accounts = [account, account];
  await configure();
  await denied();
  await writeFile(configPath, '{"mode":"read",' + JSON.stringify({...config, accounts: [account]}).slice(1));
  await denied();
  assert.deepEqual(state.calls, ['catalog']);
  assert.equal(rows().length, 0);
});

test('已审核智擎模块仅能读专用 worker 文件且不继承服务环境，独立复核保持同一新 ID', async t => {
  const {driver, input, config, configure, filename, rows, state} = await fixture(t, {bidFen: null});
  const source = await readFile(filename, 'utf8');
  const guard = "if (process.permission.has('fs.read', process.cwd()) || process.permission.has('fs.write') || " +
    "process.permission.has('child') || process.env.HOME || process.env.NODE_OPTIONS) throw new Error();\n";
  await writeFile(filename, guard + source);
  config.accounts[0].verifiedDriver.sha256 = hash('sha256', guard + source);
  await configure();
  const [card] = await driver.list(scope);
  assert.notEqual(card.fingerprint, input.fingerprint);
  assert.equal((await driver.execute({...input, requestId: '400'})).state, 'failed');
  const request = {...input, ...card};
  const result = await driver.execute(request);
  assert.equal(result.state, 'verified');
  assert.equal(result.projectId, rows()[0].id);
  assert.equal(result.promotionId, null);
  assert.equal(result.enabled, false);
  assert.equal(rows()[0].bid, null);
  assert.deepEqual(state.calls.slice(-3), ['prepare', 'createLayer', 'readLayer']);
  config.mode = 'read';
  await configure();
  assert.deepEqual(await driver.list(scope), []);
  const reviewed = await driver.review(request);
  assert.equal(reviewed.state, 'verified');
  assert.equal(reviewed.projectId, result.projectId);
  assert.equal(state.calls.filter(name => name === 'createLayer').length, 1);
});

test('不同抖音号、预算、出价、受审修订或凭据范围不匹配时，不得调用创建', async t => {
  const {driver, input, config, configure, card, rows, state, db} = await fixture(t);
  let id = 10;
  for (const change of [{company: 'other'}, {accountId: '010'}, {awemeId: 'another'}, {budgetFen: 20001},
    {bidFen: null}, {bidFen: 5001}, {budgetFen: 0}, {templateId: 'two'}, {fingerprint: 'a'.repeat(64)},
    {roomId: 1}, {anchorId: '01'}, {beforeSubmit: null}, {signal: AbortSignal.abort()}]) {
    const response = await driver.execute({...input, ...change, requestId: String(++id)});
    assert.equal(response.state, 'failed');
  }
  const account = config.accounts[0];
  const [approved] = account.templates;
  for (const change of [{budgetFen: 0}, {budgetFen: 30000}, {bidFen: 1}, {awemeId: 'other'},
    {reviewedRevision: '0'.repeat(64)}]) {
    account.templates = [{...approved, ...change}];
    await configure();
    assert.deepEqual(await driver.list(scope), []);
  }
  account.templates = [approved];
  await configure();
  card.awemeId = 'other';
  assert.deepEqual(await driver.list(scope), []);
  assert.equal(db.prepare('SELECT count(*) n FROM consent').get().n, 0);
  assert.equal(state.calls.includes('createLayer'), false);
  assert.equal(rows().length, 0);
});

test('智擎仅兑换一次最终许可，并发、重启和原请求参数替换不会再次提交', async t => {
  const {driver, directory, input, intent, rows, state} = await fixture(t);
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  const started = driver.execute({...input, beforeSubmit: async event => {
    ready.resolve();
    await release.promise;
    return input.beforeSubmit(event);
  }});
  await ready.promise;
  assert.equal(rows().length, 0);
  const reopened = createCreationDriver({directory, now});
  assert.equal((await reopened.execute(input)).state, 'pending');
  release.resolve();
  const result = await started;
  assert.equal(result.state, 'verified');
  assert.deepEqual(await reopened.execute(input), result);
  for (const change of [{roomId: '2'}, {anchorId: '2'}, {awemeId: 'other'}, {budgetFen: 3}, {bidFen: null}]) {
    const response = await reopened.review({...intent, ...change});
    assert.equal(response.state, 'failed');
    assert.equal(response.projectId, null);
  }
  assert.equal(rows().length, 1);
  assert.equal(state.calls.filter(action => action === 'createLayer').length, 1);
});

test('许可撤回及中断保持终态，同一请求恢复授权后也不重发', async t => {
  const {driver, input, rows, state} = await fixture(t);
  const controller = new AbortController();
  for (const [index, beforeSubmit] of [() => false, () => { throw new Error(); },
    () => { controller.abort(); return true; }].entries()) {
    const request = {...input, requestId: String(index + 1)};
    const result = await driver.execute({...request, signal: controller.signal, beforeSubmit});
    assert.notEqual(result.state, 'verified');
    assert.notEqual((await driver.execute(request)).state, 'verified');
  }
  assert.equal(state.calls.includes('createLayer'), false);
  assert.equal(rows().length, 0);
});

test('断开后只按原键找回结果，独立复核必须命中原账户、抖音号、出价、日预算和开关', async t => {
  const {driver, input, intent, state, directory, rows, db} = await fixture(t);
  state.lostReceipt = true;
  const first = await driver.execute(input);
  assert.equal(first.state, 'pending');
  assert.equal(first.projectId, null);
  assert.equal(rows().length, 1);
  const reopened = createCreationDriver({directory, now});
  assert.equal((await reopened.execute(input)).state, 'pending');
  assert.equal((await reopened.review(intent)).state, 'pending');
  state.lostReceipt = false;
  state.pending = true;
  const partial = await reopened.review(intent);
  assert.equal(partial.state, 'pending');
  assert.equal(partial.projectId, rows()[0].id);
  state.pending = false;
  for (const update of ["aweme='other'", "account='1'", 'budget=1', 'bid=1', 'enabled=1']) {
    db.exec('SAVEPOINT changed; UPDATE projects SET ' + update);
    const review = await reopened.review(intent);
    assert.equal(review.state, 'pending');
    assert.equal(review.projectId, partial.projectId);
    db.exec('ROLLBACK TO changed; RELEASE changed');
  }
  assert.equal((await reopened.review(intent)).state, 'verified');
  assert.equal(rows().length, 1);
  assert.equal(state.calls.filter(action => action === 'createLayer').length, 1);
  assert.equal(state.calls.filter(action => action === 'reconcileCreate').length, 2);
});

test('智擎凭据须显式指定企业乙应用与变量名，仅从隔离套接字读取有效授权', async t => {
  const {directory, filename, config, configure, input, state} = await fixture(t);
  const token = randomBytes(32).toString('hex');
  const tokenEnv = 'AI_OCEAN_CLOSED_AD_STANDARD_TOKEN';
  const grant = {app_id: JSON.rawJSON(orgbravoAppId), access_token: token, access_token_expires_at: Date.now() + 60_000};
  const path = join(directory, 'auth.sock');
  let deliveries = 0;
  const broker = createServer(socket => {
    deliveries++;
    socket.end(JSON.stringify(grant));
  });
  await new Promise((resolve, reject) => broker.once('error', reject).listen(path, resolve));
  t.after(() => new Promise(resolve => broker.close(resolve)));
  const driver = createLoopbackCreationDriver({directory, now, socketPath: path, port: 1});
  const source = "import {hash} from 'node:crypto'; if (hash('sha256',process.env." + tokenEnv + ") !== '" +
    hash('sha256', token) + "') throw new Error();" + await readFile(filename, 'utf8');
  await writeFile(filename, source);
  const verified = config.accounts[0].verifiedDriver;
  Object.assign(verified, {sha256: hash('sha256', source), tokenEnv, appId: '1'});
  await configure();
  assert.deepEqual(await driver.list(scope), []);
  assert.equal(deliveries, 0);
  verified.appId = orgbravoAppId;
  await configure();
  const [card] = await driver.list(scope);
  assert.ok(card);
  const created = await driver.execute({...input, ...card});
  assert.equal(created.state, 'verified');
  assert.equal(JSON.stringify([card, created]).includes(token), false);
  grant.app_id = '1';
  assert.deepEqual(await driver.list(scope), []);
  grant.app_id = orgbravoAppId;
  grant.access_token_expires_at = Date.now() - 1;
  assert.deepEqual(await driver.list(scope), []);
  assert.equal(deliveries, 4);
  assert.equal(state.calls.filter(action => action === 'createLayer').length, 1);
});

test('最终许可拒绝时不向模块下发创建指令，即使模块遗漏 IPC 授权请求也没有写入', async t => {
  const {filename, config, configure, driver, input, state, rows} = await fixture(t);
  const source = (await readFile(filename, 'utf8')).replace('!await checkAllowed()', 'false');
  await writeFile(filename, source);
  config.accounts[0].verifiedDriver.sha256 = hash('sha256', source);
  await configure();
  const [card] = await driver.list(scope);
  const denied = await driver.execute({...input, ...card, beforeSubmit: () => false});
  assert.equal(denied.state, 'failed');
  assert.equal(state.calls.includes('prepare'), true);
  assert.equal(state.calls.includes('createLayer'), false);
  assert.equal(rows().length, 0);
});

test('受审模块在请求执行与只读回查之间被替换时，禁止将原请求键交给不同的模块', async t => {
  const {filename, config, configure, driver, input, intent, state, rows} = await fixture(t);
  state.lostReceipt = true;
  assert.equal((await driver.execute(input)).state, 'pending');
  const before = [...state.calls];
  const source = await readFile(filename, 'utf8') + '\n';
  await writeFile(filename, source);
  config.accounts[0].verifiedDriver.sha256 = hash('sha256', source);
  await configure();
  state.lostReceipt = false;
  const response = await driver.review(intent);
  assert.equal(response.state, 'pending');
  assert.equal(response.projectId, null);
  assert.deepEqual(state.calls, before);
  assert.equal(rows().length, 1);
});

test('用户许可兑换后在实际提交前仍可撤权，未知状态不重发', async t => {
  const {input, driver, state, rows} = await fixture(t);
  const submitted = await driver.execute({...input, checkActive: () => false});
  assert.equal(submitted.state, 'pending');
  assert.equal((await driver.execute(input)).state, 'pending');
  assert.equal(rows().length, 0);
  assert.equal(state.calls.includes('createLayer'), false);
});
