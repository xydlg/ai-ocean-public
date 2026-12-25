import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {cp, mkdtemp, realpath, rm, symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {after, test} from 'node:test';
import {promisify} from 'node:util';
import {validateEvidence} from '../../oceanengine-core-3.88.6/api/control-evidence.mjs';
import {bindEvidence, openTenantLedger} from '../../oceanengine-core-3.88.6/api/control-ledger.mjs';
import {createReconciliation} from '../../oceanengine-core-3.88.6/api/control-reconciliation.mjs';
import {loadRuntime} from '../../oceanengine-core-3.88.6/api/orgbravo-runtime.mjs';

const core = new URL('../../oceanengine-core-3.88.6/', import.meta.url);
const root = await mkdtemp(join(await realpath(tmpdir()), 'original-receipt-'));
after(() => rm(root, {recursive: true, force: true}));
await symlink(core, join(root, 'core'), 'dir');
await cp(new URL('gateway/', core), join(root, 'gateway'), {recursive: true});
const orgalpha = name => import(join(root, 'gateway/src/orgalpha', name + '.mjs'));
const runtime = await loadRuntime();
const orgalphaRuntime = Object.assign({}, ...await Promise.all(
  ['gateway-evidence', 'ocean-data', 'ocean-detail', 'operations-evidence'].map(orgalpha)));
const accountId = '88001', projectId = '88002', awemeId = 'live_88003', roomId = '88004';
const policyVersion = 'e'.repeat(64);
const before = {projectId, enabled: true, parentEnabled: null, related: []};
const target = {accountId, id: projectId, roomId, edition: 'standard', enabled: false};
const current = {...before, enabled: false};
const command = {accountId, id: projectId, projectId, edition: 'standard', enabled: false, layer: 'project'};
const evidence = {before, awemeId, layers: ['project'], source: 'managed', confirmParentId: null};
const conflict = {status: 409};

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {operationsStore, approvedReceipt, ticket} = await load('operations-receipts');
  const {countsAsAttributable, countsAsCharge} = await load('receipt-state');
  const driver = tenant === 'orgbravo' ? runtime : orgalphaRuntime;
  const official = tenant === 'orgbravo' ?
    {officialRequestId: 'accepted-88001', ok: true, code: 0, objectId: projectId} :
    {requestId: 'accepted-88001', accepted: true, code: 0, objectId: projectId, responseHash: 'f'.repeat(64)};

  function open(t, requestId) {
    const database = new DatabaseSync(join(root, 'center-' + tenant + requestId));
    const store = operationsStore(database);
    const path = join(root, 'gateway-' + tenant + requestId);
    const ledger = openTenantLedger(tenant, path);
    const verify = createReconciliation({ledger, bindEvidence,
      validateEvidence: tenant === 'orgbravo' ? data => validateEvidence({...data, runtime}) : orgalphaRuntime.validateEvidence,
      readControlDetail: driver.readControlDetail, readEvidence: driver.readEvidence,
      matches: driver.matches, oceanPaths: driver.oceanPaths});
    t.after(() => { verify.stop(); ledger.close(); database.close(); });
    const plan = {source: 'managed', policyVersion, identity: {...target, company: tenant, projectId, awemeId},
      before, target, route: 'api', layers: ['project'], parentRequired: false};
    const at = Date.now();
    store.reserve(requestId, 'device', store.owner, plan, at, at + 90_000);
    assert.ok(store.claim(requestId, store.owner, at));
    assert.ok(store.send(requestId, store.owner, 0, at, at + 9_500));
    const receipt = approvedReceipt(store.get(requestId), null);
    assert.deepEqual(receipt.evidence, evidence);
    const input = {...receipt, command: bindEvidence(command, evidence), now: Date.now()};
    const query = {requestId, step: 1, approvalDigest: input.approvalDigest, version: 2};
    const accounting = () => ({...database.prepare('SELECT ' + countsAsAttributable + ' AS success,' +
      countsAsCharge + ' AS occupied FROM td_control_receipt').get()});
    function begin() {
      assert.equal(ledger.reserve(input).fresh, true);
      ledger.markSending({...input, now: Date.now()});
      return ledger.track(input);
    }
    function observe() {
      const startedAt = Date.now(), revision = 'b'.repeat(64);
      const page = {page: 1, page_size: 100};
      const list = [{advertiser_id: accountId, project_id: projectId, aweme_id: awemeId, opt_status: 'DISABLE'}];
      verify.observe({path: driver.oceanPaths.standard, startedAt, revision, params: {advertiser_id: accountId, ...page},
        data: {list, page_info: {...page, total_number: 1, total_page: 1}}});
      verify.observe({path: driver.oceanPaths.audience, startedAt, revision,
        params: {advertiser_id: accountId, page_info: page,
          filtering: '{"project_id":' + projectId + ',"first_status":"ALL_INCLUDE_DELETED"}'},
        data: {list: [], page_info: {...page, total_number: 0, total_page: 0}}});
      const observed = {observedAt: Date.now(), value: current};
      store.observe(requestId, 1, observed);
      return {...query, observed, command, evidence};
    }
    return {path, input, ledger, store, verify, query, accounting, begin, observe};
  }

  test(tenant + ' 原号收到平台逐对象受理，客户端超时后按完整回读归因且只占一笔', async t => {
    const f = open(t, '88010');
    const tracker = f.begin();
    tracker.observer.delivered();
    tracker.observer.capture(official);
    tracker.preserve();
    const prior = f.ledger.receipt(f.query);
    assert.equal(prior.state, 'accepted');
    assert.equal(prior.platform.accepted, true);
    assert.equal(prior.attribution, 'unknown');
    assert.ok(prior.transportAt >= prior.sentAt);
    assert.deepEqual(f.accounting(), {success: 0, occupied: 1});
    const proof = f.observe();
    const verified = await f.verify.handle('/verify', proof);
    assert.equal(verified.state, 'verified');
    assert.equal(verified.attribution, 'official');
    assert.ok(f.store.settle(f.input.requestId, 1, 'verified', proof.observed, null, verified));
    assert.equal(ticket(f.store.get(f.input.requestId)).attribution, 'official');
    assert.deepEqual(f.accounting(), {success: 1, occupied: 1});
    assert.equal(f.ledger.reserve(f.input).fresh, false);
    assert.equal(f.ledger.listPending().length, 0);
  });

  test(tenant + ' 超时后人工改为同值，只保存读数，原号锁与额度不自动释放', async t => {
    const f = open(t, '88011');
    const tracker = f.begin();
    tracker.observer.delivered();
    assert.throws(() => f.ledger.settle({...f.input, now: Date.now(), state: 'rejected', receipt: {notSent: true}}), conflict);
    tracker.preserve();
    const proof = f.observe();
    const unresolved = await f.verify.handle('/verify', proof);
    assert.equal(unresolved.state, 'uncertain');
    assert.equal(unresolved.attribution, 'unknown');
    assert.deepEqual(f.ledger.details(f.query).observation, {source: 'center', ...proof.observed});
    assert.equal(f.store.active(accountId).requestId, f.input.requestId);
    assert.deepEqual(f.accounting(), {success: 0, occupied: 1});
    assert.throws(() => f.ledger.reserve({...f.input, now: Date.now(), requestId: '88012'}), conflict);
    assert.equal((await f.verify.handle('/cancel', f.query)).state, 'uncertain');
    assert.equal(f.ledger.listPending().length, 1);
  });

  test(tenant + ' 响应对象不符、非零码或缺少逐对象证据时保留原占用，同值也不能判成功或释放额度', async t => {
    const rejected = {...official, [tenant === 'orgbravo' ? 'ok' : 'accepted']: false};
    const invalid = [{...official, objectId: '88101'}, {...official, code: 40100}, {...rejected, code: 40100},
      {...rejected, objectId: '88102'}, {...official, implicit: true}, {...rejected, objectId: null}];
    for (const [i, reply] of invalid.entries()) {
      const f = open(t, String(88110 + i));
      const tracker = f.begin();
      tracker.observer.delivered();
      tracker.observer.capture(reply);
      tracker.preserve();
      const proof = f.observe();
      const row = await f.verify.handle('/verify', proof);
      assert.equal(row.state, 'uncertain');
      assert.equal(row.attribution, 'unknown');
      assert.equal(row.rejectionConfirmed, false);
      assert.equal(row.platform, undefined);
      assert.deepEqual(f.ledger.details(f.query).submission, reply);
      assert.deepEqual(f.accounting(), {success: 0, occupied: 1});
      assert.equal(f.ledger.reserve(f.input).fresh, false);
      assert.equal(f.ledger.listPending().length, 1);
    }
  });

  test(tenant + ' HTTP 交付记录遇到真实 SQLite 写锁时原回执保留，不能签发未发送证明', t => {
    const f = open(t, '88013');
    const tracker = f.begin();
    const peer = new DatabaseSync(f.path);
    try {
      peer.exec('BEGIN IMMEDIATE');
      tracker.observer.delivered();
      tracker.observer.capture(official);
      assert.throws(() => tracker.result(), conflict);
    } finally {
      if (peer.isTransaction) peer.exec('ROLLBACK');
      peer.close();
    }
    tracker.preserve();
    assert.equal(f.ledger.receipt(f.query).state, 'uncertain');
    assert.deepEqual(f.ledger.details(f.query).submission, official);
    assert.throws(() => f.ledger.settle({...f.input, now: Date.now(), state: 'rejected', receipt: {notSent: true}}), conflict);
    assert.equal(f.ledger.reserve(f.input).fresh, false);
    assert.equal(f.ledger.listPending().length, 1);
  });

  test(tenant + ' 发送许可落库后进程被终止，跨日原号核销需要有效证据且不释放当笔风险额度', async t => {
    const f = open(t, '88014');
    const child = [
      'const {openTenantLedger} = await import(process.argv[1]);',
      'const ledger = openTenantLedger(process.argv[2], process.argv[3]);',
      'const input = JSON.parse(process.argv[4]);',
      'ledger.reserve({...input, now:Date.now()});',
      'ledger.markSending({...input, now:Date.now()});',
      'process.kill(process.pid,"SIGKILL");',
    ].join('\n');
    await assert.rejects(promisify(execFile)(process.execPath, ['--input-type=module', '-e', child,
      new URL('api/control-ledger.mjs', core).href, tenant, f.path, JSON.stringify(f.input)]), {signal: 'SIGKILL'});
    const now = Date.now() + 30 * 86_400_000;
    assert.equal(f.ledger.cancel({...f.query, now}).state, 'pending');
    assert.equal(f.ledger.reserve({...f.input, now}).fresh, false);
    const pending = f.ledger.receipt(f.query);
    assert.equal(pending.transportAt, undefined);
    const review = {officialRecord: 'case-88014', disposition: 'notExecuted', reasonHash: 'c'.repeat(64),
      reviewId: randomUUID(), reviewer: 'd'.repeat(64), checkedAt: now - 5000};
    const input = {...f.input, expectedUpdatedAt: pending.updatedAt, now, review,
      observed: {observedAt: now - 1, source: 'center', value: before}};
    for (const change of [{review: {...review, officialRecord: f.input.requestId}}, {review: {...review, officialRecord: '._-'}},
      {review: {...review, disposition: 'unknown'}}, {review: {...review, checkedAt: now - 60_000}},
      {review: {...review, reviewer: ''}}, {expectedUpdatedAt: pending.updatedAt + 1},
      {approvalDigest: 'f'.repeat(64)}, {command: {...input.command, id: '1'}}]) {
      assert.throws(() => f.ledger.resolve({...input, ...change}), conflict);
      assert.equal(f.ledger.listPending().length, 1);
    }
    const result = f.ledger.resolve(input);
    assert.equal(result.state, 'resolved');
    assert.equal(result.attribution, 'manual');
    assert.ok(f.store.settle(f.input.requestId, 1, 'skipped', input.observed, null, result));
    assert.deepEqual(f.accounting(), {success: 0, occupied: 1});
    assert.equal(f.store.active(accountId), undefined);
    assert.throws(() => f.ledger.resolve(input), conflict);
    f.ledger.close();
    const reopened = openTenantLedger(tenant, f.path);
    t.after(() => reopened.close());
    assert.deepEqual(reopened.receipt(f.query), result);
    assert.equal(reopened.reserve({...f.input, now}).fresh, false);
    assert.equal(reopened.listPending().length, 0);
  });
}
