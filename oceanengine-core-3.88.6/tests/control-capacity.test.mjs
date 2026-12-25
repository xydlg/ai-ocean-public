import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {cp, mkdtemp, realpath, rm, symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {after, test} from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {createControlCapacity, isEmergencyControl} from '../api/control-capacity.mjs';
import {verifyControl as verifyOrgbravo} from '../api/control-evidence.mjs';
import {bindEvidence, openTenantLedger} from '../api/control-ledger.mjs';
import {projectReadQuotas} from '../api/control-read.mjs';
import {loadRuntime} from '../api/orgbravo-runtime.mjs';

const root = await mkdtemp(join(await realpath(tmpdir()), 'capacity-'));
after(() => rm(root, {recursive: true, force: true}));
await symlink(new URL('../', import.meta.url), join(root, 'core'), 'dir');
await cp(new URL('../gateway/', import.meta.url), join(root, 'gateway'), {recursive: true});
const orgalpha = name => import(join(root, 'gateway/src/orgalpha', name + '.mjs'));
const runtime = await loadRuntime();
const evidence = await orgalpha('gateway-evidence');
const {createOrgalphaReadThrottle} = await orgalpha('ocean-transport');
const {oceanPaths} = await orgalpha('ocean-data');
const accountId = '789', awemeId = 'host', revision = 'a'.repeat(64);
const capacityError = {status: 409, kind: 'capacity'};
const tenants = [
  ['orgbravo', runtime.oceanPaths, runtime.createOrgbravoReadThrottle, input => verifyOrgbravo({...input, runtime})],
  ['orgalpha', oceanPaths, createOrgalphaReadThrottle, input =>
    evidence.verifyControl(input.get, evidence.validateEvidence(input), 1, input.signal)],
];

function pause(edition) {
  const projectId = '100', marketing = edition === 'marketing';
  const layer = marketing ? 'promotion' : 'project';
  const command = {accountId, edition, projectId, id: marketing ? '500' : projectId, layer, enabled: false};
  const before = {projectId, enabled: true, parentEnabled: marketing ? true : null, related: []};
  const createdAt = Date.now();
  const guard = {grantId: randomUUID(), roomId: '599', budgetFen: 25_000, limitFen: 30_000,
    createdAt, expiresAt: createdAt + 120_000};
  return {step: 1, command, evidence: {before, source: 'safety', awemeId, layers: [layer], confirmParentId: null, guard}};
}

function inventory(t, paths, throttle, delayMs) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE inventory(path TEXT, pos INTEGER, row TEXT, PRIMARY KEY(path, pos)) STRICT');
  const insert = db.prepare('INSERT INTO inventory VALUES(?,?,?)');
  const select = db.prepare('SELECT row FROM inventory WHERE path=? ORDER BY pos LIMIT ? OFFSET ?');
  const count = db.prepare('SELECT COUNT(*) AS total FROM inventory WHERE path=?');
  const shared = {aweme_id: awemeId, advertiser_id: accountId, opt_status: 'ENABLE', budget: 250, budget_mode: 'BUDGET_MODE_DAY'};
  function fill(path, total) {
    for (let i = 0; i < total; i++) insert.run(path, i, JSON.stringify({...shared,
      project_id: String(100 + i), ...(path === paths.marketing && {promotion_id: String(500 + i)})}));
  }
  function page(path, params) {
    const {page, page_size} = params.page_info ?? params;
    const {total} = count.get(path);
    const rows = select.all(path, page_size, (page - 1) * page_size);
    return {page_info: {page, page_size, total_number: total, total_page: Math.ceil(total / page_size)},
      list: rows.filter(item => item.row).map(item => JSON.parse(item.row))};
  }
  const get = (path, params, signal) => throttle.run(path, signal, async start => {
    start();
    if (delayMs) await sleep(delayMs, undefined, {signal});
    return page(path, params);
  }, params.advertiser_id, false, true);
  return {db, fill, get, page};
}

test('两家正式配额在真实 SQLite 清单上完整核验 800 项目，授权复核仍有余量', async t => {
  await Promise.all(tenants.map(async ([tenant, p, create, verify]) => {
    const throttle = create(projectReadQuotas(tenant, p));
    const source = inventory(t, p, throttle, 0);
    source.fill(p.standard, 800);
    const request = pause('standard');
    const capacity = createControlCapacity(p, throttle.readTiming, true);
    const params = {advertiser_id: accountId, page: 1, page_size: 100};
    capacity.observe({revision, path: p.standard, params, data: source.page(p.standard, params), startedAt: Date.now()});
    const startedAt = Date.now(), deadlineAt = startedAt + 8_500, signal = AbortSignal.timeout(8_500);
    const get = capacity.admit({get: source.get, command: request.command, deadlineAt, revision});
    assert.deepEqual(await verify({...request, get, signal}), request.evidence.before);
    const reads = throttle.readStats().paths;
    assert.equal(reads[p.standard].requests, 8);
    assert.equal(reads[p.audience].requests, 1);
    for (let i = 0; i < 2; i++) await throttle.run(p.grants, signal, async start => {
      start();
      assert.equal(source.db.prepare('SELECT COUNT(*) n FROM inventory').get().n, 800);
    }, null, false, true);
    assert.ok(Date.now() < deadlineAt);
    t.diagnostic(tenant + ' 清单、任务及两次授权调度用时 ' + (Date.now() - startedAt) + ' ms');
  }));
});

for (const [tenant, p, create, verify] of tenants) {
  const fresh = () => create(projectReadQuotas(tenant, p));
  test(tenant + ' 写前独立回读识别智擎项目提价关联的溢价任务，保留降价、固定价和暂停任务', async t => {
    const throttle = fresh(), source = inventory(t, p, throttle, 0);
    const capacity = createControlCapacity(p, throttle.readTiming, true);
    const projectId = '100', taskId = '301';
    source.fill(p.standard, 1);
    source.db.prepare("UPDATE inventory SET row=json_set(row,'$.cpa_bid',20) WHERE path=?").run(p.standard);
    const save = source.db.prepare('INSERT OR REPLACE INTO inventory VALUES(?,0,?)');
    const ratio = {setting_type: 'RATIO', cpa_bid: 24, cpa_bid_rate: 20};
    const fixed = {setting_type: 'ABSOLUTE', cpa_bid: 24};
    function task(enabled, delivery_setting) {
      save.run(p.audience, JSON.stringify({project_id: projectId, schedule_id: taskId, delivery_setting,
        first_status: enabled ? 'ADJUSTING' : 'UNADJUSTED', second_status: [enabled ? 'ENABLE' : 'DISABLE'],
        budget_mode: 'BUDGET_MODE_SET', budget: 200}));
    }
    async function check(sourceType, bidFen, enabled) {
      const before = {projectId, enabled: true, parentEnabled: null, related: [[taskId, enabled]],
        bidFen: 2_000, bidField: 'cpa_bid', budgetFen: 25_000, budgetMode: 'BUDGET_MODE_DAY'};
      const command = {accountId, edition: 'standard', id: projectId, projectId, layer: 'project', bidFen, bidField: 'cpa_bid'};
      const evidence = {before, source: sourceType, awemeId, layers: ['project'], confirmParentId: null, roomId: '599'};
      const get = capacity.admit({command, get: source.get, revision, deadlineAt: Date.now() + 8_500});
      const observed = await verify({step: 1, command, evidence, get, signal: AbortSignal.timeout(8_500)});
      assert.deepEqual(observed, before);
    }
    for (const sourceType of ['manual', 'managed']) {
      task(true, fixed);
      await check(sourceType, 2_200, true);
      task(true, ratio);
      await assert.rejects(check(sourceType, 2_200, true), {status: 409});
      await check(sourceType, 1_900, true);
      task(true, {...fixed, deep_bid_rate: 10});
      await assert.rejects(check(sourceType, 2_200, true), {status: 409});
      task(false, ratio);
      await check(sourceType, 2_200, false);
    }
  });

  test(tenant + ' 旧的大户估算过期后重新读完整单元清单，父项目和关联开关均须匹配', async t => {
    const throttle = fresh(), source = inventory(t, p, throttle, 0);
    const request = pause('marketing'), capacity = createControlCapacity(p, throttle.readTiming, true);
    source.fill(p.marketing, 781);
    source.fill(p.parents, 1);
    const params = {advertiser_id: accountId, page: 1, page_size: 20};
    capacity.observe({path: p.marketing, params, revision, data: source.page(p.marketing, params),
      startedAt: Date.now() - 121_000});
    source.db.prepare('DELETE FROM inventory WHERE path=? AND pos>=41').run(p.marketing);
    source.db.prepare("UPDATE inventory SET row=json_set(row,'$.project_id','100') WHERE path=? AND pos=40").run(p.marketing);
    request.evidence.before.related = [['540', true]];
    const get = capacity.admit({command: request.command, get: source.get, revision, deadlineAt: Date.now() + 8_500});
    assert.deepEqual(await verify({...request, get, signal: AbortSignal.timeout(8_500)}), request.evidence.before);
    const reads = throttle.readStats().paths;
    assert.equal(reads[p.marketing].requests, 3);
    assert.equal(reads[p.parents].requests, 1);
  });

  test(tenant + ' 大清单从第一页停止，后续同范围预先拒绝，取消请求不可重发', async t => {
    const ledger = openTenantLedger(tenant, join(root, tenant + '.sqlite'));
    t.after(() => ledger.close());
    const policyVersion = 'b'.repeat(64), approvalDigest = 'c'.repeat(64);
    const policy = {policyVersion, actions: ['disable'], stopLossAccountIds: [accountId]};
    for (const [edition, amount] of [['standard', 801], ['marketing', 780], ['marketing', 781]]) {
      const throttle = fresh(), path = p[edition];
      const source = inventory(t, p, throttle, 0);
      source.fill(path, amount);
      if (edition === 'marketing') source.fill(p.parents, 1);
      const request = pause(edition);
      const {command, evidence} = request;
      const capacity = createControlCapacity(p, throttle.readTiming, true);
      const deadlineAt = Date.now() + 8_500;
      const record = {...request, command: bindEvidence(command, evidence), requestId: String(amount),
        policyVersion, approvalDigest, deadlineAt, now: Date.now()};
      assert.equal(ledger.reserve(record, policy).fresh, true);
      const get = capacity.admit({get: source.get, command, deadlineAt, revision});
      await assert.rejects(verify({...request, get, signal: AbortSignal.timeout(8_500)}), capacityError);
      assert.equal(throttle.readStats().paths[path].requests, 1);
      assert.equal(ledger.cancel({...record, now: Date.now()}).phase, 'cancelled');
      assert.equal(ledger.reserve({...record, now: Date.now()}, policy).fresh, false);
      assert.throws(() => ledger.markSending({...record, now: Date.now()}, policy), {status: 409});
      const retry = {get: source.get, command, deadlineAt: Date.now() + 8_500, revision};
      assert.throws(() => capacity.admit(retry), capacityError);
      const params = {advertiser_id: accountId, filtering: '{}', page: 1, page_size: edition === 'standard' ? 100 : 20};
      capacity.observe({path, revision, params, startedAt: Date.now(), data: source.page(path, params)});
      assert.throws(() => capacity.admit(retry), capacityError);
      assert.doesNotThrow(() => capacity.admit({...retry, revision: 'd'.repeat(64)}));
    }
  });

  test(tenant + ' 更小清单叠加时延及时停止，未授权的分页、清单缺行和重复对象均拒绝', async t => {
    const request = pause('marketing'), {command} = request;
    for (const reason of ['slow', 'missing', 'duplicate', 'expired']) {
      const throttle = fresh();
      const source = inventory(t, p, throttle, reason === 'slow' ? 550 : reason === 'expired' ? 900 : 0);
      source.fill(p.marketing, reason === 'slow' ? 340 : 21);
      source.fill(p.parents, 1);
      if (reason === 'missing') source.db.prepare('UPDATE inventory SET row=NULL WHERE path=? AND pos=20').run(p.marketing);
      if (reason === 'duplicate') source.db.prepare('UPDATE inventory SET row=(SELECT row FROM inventory WHERE path=? AND pos=0) WHERE path=? AND pos=20')
        .run(p.marketing, p.marketing);
      const capacity = createControlCapacity(p, throttle.readTiming, true);
      const deadlineAt = Date.now() + (reason === 'expired' ? 1_200 : 8_500);
      const get = capacity.admit({get: source.get, command, deadlineAt, revision});
      const signal = AbortSignal.timeout(8_500);
      await assert.rejects(get(p.standard, {advertiser_id: accountId}, signal), capacityError);
      const check = verify({...request, get, signal});
      if (reason === 'slow' || reason === 'expired') {
        await assert.rejects(check, capacityError);
        assert.equal(throttle.readStats().paths[p.marketing].requests, 1);
      } else {
        await assert.rejects(check, reason === 'missing' ? /行数与总数不一致/u : /重复对象/u);
        assert.equal(throttle.readStats().paths[p.marketing].requests, 2);
      }
    }
  });

  test(tenant + ' 紧急暂停和下调预留读取并发，不能绕过原户冷却或挤占别户冷却范围', async t => {
    assert.ok(isEmergencyControl(pause('standard')));
    assert.ok(isEmergencyControl({command: {budgetFen: 10}, evidence: {before: {budgetFen: 20}}}));
    assert.equal(isEmergencyControl({command: {bidFen: 30}, evidence: {before: {bidFen: 20}}}), false);
    const throttle = fresh();
    const source = inventory(t, p, throttle, 0);
    const signal = AbortSignal.timeout(4_000), done = Promise.withResolvers(), entered = [];
    const paths = [p.marketing, p.parents, p.audience, p.tools, p.grants, p.standard];
    const ordinary = paths.map(path => throttle.run(path, signal, async start => {
      start();
      entered.push(path);
      await done.promise;
    }, accountId));
    try {
      assert.deepEqual(entered, paths.slice(0, 5));
      await throttle.run(p.standard, signal, async start => {
        start();
        assert.equal(source.db.prepare('SELECT count(*) n FROM inventory').get().n, 0);
      }, accountId, false, true);
      assert.equal(entered.length, 5);
    } finally {
      done.resolve();
      await Promise.all(ordinary);
    }
    throttle.coolDown(15_000, p.standard, accountId, 'readAccount', 40130);
    const capacity = createControlCapacity(p, throttle.readTiming, true);
    const request = {command: pause('standard').command, get: source.get, deadlineAt: Date.now() + 8_500, revision};
    assert.throws(() => capacity.admit(request), capacityError);
    assert.doesNotThrow(() => capacity.admit({...request, command: {...request.command, accountId: '999'}}));
  });
}
