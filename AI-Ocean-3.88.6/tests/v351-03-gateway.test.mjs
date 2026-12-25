import assert from 'node:assert/strict';
import {cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {Worker} from 'node:worker_threads';
import {authorizeRequest} from '../../oceanengine-core-3.88.6/api/control.mjs';
import {loadRuntime} from '../../oceanengine-core-3.88.6/api/orgbravo-runtime.mjs';
import {bindEvidence, openTenantLedger} from '../../oceanengine-core-3.88.6/api/control-ledger.mjs';
import {verifiedProjectPolicy} from '../../oceanengine-core-3.88.6/api/control-project.mjs';

const runtime = await loadRuntime();
const core = new URL('../../oceanengine-core-3.88.6/', import.meta.url);
const policyVersion = 'a'.repeat(64), approvalDigest = 'b'.repeat(64);
const roomId = '871', accountId = '872';
const bidFen = {maxValueFen: 1500, maxIncreaseBps: 2500, maxIncreaseFen: 300,
  maxAccountIncreaseFen: 340, maxRoomIncreaseFen: 400};
const budgetFen = {...bidFen, maxValueFen: 100000, maxIncreaseFen: 12500, maxRoomIncreaseFen: 25000,
  maxAccountIncreaseFen: 25000};
const setup = {policyVersion, collectionPaused: false, actions: ['bidFen', 'budgetFen', 'rate'],
  maxBudgetFen: 2 ** 46 * 100 - 1, maxBidFen: 50000};
const managedLimits = {bidFen, budgetFen};

function folder(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'gate-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function request(requestId, id, target, account, room) {
  const rate = 'rate' in target, projectId = rate ? '890' : id;
  const edition = rate ? 'task' : 'standard', layer = rate ? 'task' : 'project';
  const switches = {projectId, enabled: true, parentEnabled: rate ? true : null, related: []};
  const settings = {budgetMode: 'BUDGET_MODE_DAY', bidField: 'cpa_bid'};
  const before = rate ? {...switches, rate: 20, parentBidFen: 1200, bidFen: 1440, budgetFen: 10000,
    parentBudgetFen: 50000, parentBudgetMode: 'BUDGET_MODE_DAY', parentBidField: 'cpa_bid', budgetMode: 'BUDGET_MODE_SET'} :
    {...switches, budgetFen: 50000, bidFen: 1200, ...settings};
  const command = {accountId: account, edition, id, projectId, layer, ...target};
  if ('budgetFen' in target) command.budgetMode = settings.budgetMode;
  if ('bidFen' in target) command.bidField = settings.bidField;
  const evidence = {source: 'managed', awemeId: 'live_0351', before, layers: [layer], confirmParentId: null};
  if (room) evidence.roomId = room;
  return {requestId, step: 1, command, evidence, policyVersion, approvalDigest, deadlineAt: Date.now() + 9000};
}

const bound = row => ({...row, command: bindEvidence(row.command, row.evidence), now: Date.now()});
const forbidden = {status: 403};
const ledgerFile = new URL('api/control-ledger.mjs', core).href;

async function compete(tenant, file, policy, row) {
  const worker = new Worker(`
    import {parentPort, workerData} from 'node:worker_threads';
    import {openTenantLedger} from '${ledgerFile}';
    const {tenant, file, row, policy} = workerData;
    const ledger = openTenantLedger(tenant, file);
    try {
      parentPort.postMessage(ledger.reserve(row, policy).fresh);
    } catch (error) {
      if (error.status !== 403) throw error;
      parentPort.postMessage(false);
    } finally { ledger.close(); }
  `, {eval: true, workerData: {tenant, file, row, policy}});
  return new Promise((resolve, reject) => {
    worker.once('error', reject);
    let result;
    worker.once('message', value => { result = value; });
    worker.once('exit', code => code ? reject(new Error('并发领单进程失败')) : resolve(result));
  });
}

test('两家中心与独立网关使用同一份金额计算规则', () => {
  const shared = readFileSync(new URL('api/managed-limits.mjs', core), 'utf8');
  for (const tenant of ['orgbravo', 'orgalpha']) {
    assert.equal(readFileSync(new URL('../' + tenant + '/src/' + tenant + '/managed-limits.mjs', import.meta.url), 'utf8'), shared);
  }
});

for (const tenant of ['orgbravo', 'orgalpha']) {
  const verify = update => verifiedProjectPolicy(tenant, runtime.isAmountFen, {tenant, ...setup, ...update});
  const policy = verify({managedLimits});

  test(tenant + ' 网关独立复算单笔上限、调幅换算价及旧项目权限，人工与托管共用项目限额', async t => {
    const dir = folder(t);
    let authorize = authorizeRequest.bind(null, runtime);
    if (tenant === 'orgalpha') {
      symlinkSync(core, join(dir, 'core'), 'dir');
      cpSync(new URL('gateway/', core), join(dir, 'gateway'), {recursive: true});
      ({authorizeRequest: authorize} = await import(join(dir, 'gateway/src/orgalpha/read-service.mjs')));
    }
    assert.throws(() => verify({managedLimits: {bidFen: {...bidFen, maxAccountIncreaseFen: -1}}}));
    assert.throws(() => verify({managedLimits: {...managedLimits, rate: bidFen}}));
    const path = tenant === 'orgbravo' ? '/control' : '/write';
    const check = (p, body) => authorize(p, true, 'POST', path, body);
    const bid = value => request('878', '879', {bidFen: value}, accountId, roomId);
    const amount = value => request('875', '876', {budgetFen: value}, accountId, roomId);
    assert.deepEqual(check(policy, bid(1500)).ids, [accountId]);
    assert.throws(() => check(policy, bid(1501)), forbidden);
    assert.throws(() => check(policy, amount(5000000)), forbidden);
    assert.throws(() => check(policy, amount(62501)), forbidden);
    assert.deepEqual(check(policy, amount(62500)).ids, [accountId]);
    const rate = request('880', '881', {rate: 25}, accountId, roomId);
    assert.deepEqual(check(policy, rate).ids, [accountId]);
    assert.throws(() => check(verify({managedLimits, maxBidFen: 1499}), rate), forbidden);
    assert.throws(() => check(verify({managedLimits: {bidFen: {...bidFen, maxIncreaseFen: 59}}}), rate), forbidden);
    assert.throws(() => check(policy, request('880', '881', {rate: 25}, accountId, null)), forbidden);
    const old = verify({});
    const declared = (value, limits) => {
      const row = bid(value);
      row.evidence.managedLimits = limits;
      return row;
    };
    const newRule = {bidFen: {...bidFen, maxIncreaseFen: 150}};
    assert.throws(() => check(old, declared(1350, newRule)), forbidden);
    assert.deepEqual(check(policy, declared(1350, newRule)).ids, [accountId]);
    assert.throws(() => check(policy, declared(1351, newRule)), forbidden);
    assert.throws(() => check(old, declared(1351, newRule)), forbidden);
    assert.throws(() => check(old, declared(1350, {bidFen: {maxIncreaseFen: 150}})), forbidden);
    assert.throws(() => check(policy, declared(1350, {bidFen: {...bidFen, maxValueFen: 1501}})), forbidden);
    assert.throws(() => check(verify({maxBidFen: 1349}), declared(1350, newRule)), forbidden);
    const f = join(dir, 'dynamic.sqlite');
    const dynamic = openTenantLedger(tenant, f);
    try {
      const small = {bidFen: {...bidFen, maxRoomIncreaseFen: 200}};
      const row = declared(1350, small);
      row.command.accountId = '873';
      assert.throws(() => dynamic.reserve(bound(row), old), forbidden);
      assert.ok(dynamic.reserve(bound(row), policy).fresh);
      assert.throws(() => dynamic.reserve(bound({...declared(1251, small), requestId: '237'}), policy), forbidden);
      assert.ok(dynamic.reserve(bound({...declared(1250, small), requestId: '238'}), policy).fresh);
    } finally { dynamic.close(); }
    for (const input of [rate, bid(1201), amount(50001)]) assert.throws(() => check(old, input), forbidden);
    for (const input of [bid(1199), amount(49999), request('880', '881', {rate: 19}, accountId, null)]) {
      delete input.evidence.roomId;
      assert.deepEqual(check(old, input).ids, [accountId]);
    }
    const manual = bid(1501);
    manual.evidence.source = 'manual';
    assert.throws(() => check(policy, manual), forbidden);
    const exact = bid(1500);
    exact.evidence.source = 'manual';
    assert.deepEqual(check(policy, exact).ids, [accountId]);
    delete exact.evidence.roomId;
    assert.throws(() => check(policy, exact), forbidden);
    assert.throws(() => check(verify({managedLimits, maxBidFen: 1500}), manual), forbidden);
    assert.throws(() => check(policy, {...manual, policyVersion: 'd'.repeat(64)}));
  });

  test(tenant + ' 网关不同连接并发占用同场额度只有一笔通过，取消后释放，重启后待核与已发均计入', async t => {
    const file = join(folder(t), 'receipts.sqlite');
    const first = bound(request('87101', '8891', {bidFen: 1500}, accountId, roomId));
    const second = bound(request('87102', '8892', {bidFen: 1500}, '873', roomId));
    const results = await Promise.all([first, second].map(row => compete(tenant, file, policy, row)));
    assert.deepEqual(results.toSorted(), [false, true]);
    const ledger = openTenantLedger(tenant, file);
    try {
      const winner = results[0] ? first : second;
      assert.equal(ledger.reserve(winner, policy).fresh, false);
      assert.equal(ledger.cancel({...winner, now: Date.now()}).state, 'cancelled');
      const active = bound(request('87103', '8893', {bidFen: 1500}, accountId, roomId));
      assert.ok(ledger.reserve(active, policy).fresh);
      assert.equal(ledger.markSending({...active, now: Date.now()}, policy).phase, 'sending');
    } finally { ledger.close(); }
    const again = openTenantLedger(tenant, file);
    try {
      const overRoom = bound(request('87104', '8894', {bidFen: 1301}, '873', roomId));
      const overAccount = bound(request('87105', '8895', {bidFen: 1241}, accountId, '879'));
      assert.throws(() => again.reserve(overRoom, policy), forbidden);
      assert.throws(() => again.reserve(overAccount, policy), forbidden);
      const active = again.details({requestId: '87103', step: 1});
      again.settle({...active, state: 'verified', receipt: {source: 'center', observedAt: Date.now(), value: {bidFen: 1500}},
        now: Date.now()});
      assert.throws(() => again.reserve(overRoom, policy), forbidden);
      assert.throws(() => again.reserve(overAccount, policy), forbidden);
      const exact = bound(request('87106', '8896', {bidFen: 1240}, accountId, roomId));
      assert.ok(again.reserve(exact, policy).fresh);
      const rate = bound(request('87107', '8897', {rate: 25}, '873', roomId));
      assert.ok(again.reserve(rate, policy).fresh);
      const extra = bound(request('87108', '8898', {bidFen: 1201}, '874', roomId));
      assert.throws(() => again.reserve(extra, policy), forbidden);
      const down = bound(request('87109', '8899', {bidFen: 1199}, '874', roomId));
      assert.ok(again.reserve(down, policy).fresh);
    } finally { again.close(); }
  });
}
