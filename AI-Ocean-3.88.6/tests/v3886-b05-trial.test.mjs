import assert from 'node:assert/strict';
import test from 'node:test';
import {openGuard} from './v380-guard-safety-fixture.mjs';

const linked = {accountId: '385', projectId: '386', enabled: true, budgetFen: 5000, spendFen: 0};
const ids = ['381', linked.accountId];
const conflict = {status: 409};
const trial = f => ({...f.grant, action: 'trial', enabled: true, limitFen: f.grant.budgetFen, durationMinutes: 2});
const configure = (f, roomLimitFen, limits) => f.funds({...f.configure, roomLimitFen, ...limits});
const peer = f => f.snapshot('desk', ids, linked.accountId).accounts.find(row => row.accountId === linked.accountId);

async function running(f, body) {
  const {trials: [opening]} = await f.funds(body);
  assert.equal(opening.state, 'opening');
  await f.safety.idle();
  const [row] = (await f.list()).trials;
  assert.equal(row.state, 'running', JSON.stringify(row));
  assert.equal(row.accountId, body.accountId);
  const saved = f.db.prepare('SELECT sample FROM td_cold_trial WHERE trialId=?').get(row.trialId);
  return JSON.parse(saved.sample).commitments;
}

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {createCenterStore, flags} = await load('center-store');
  const {updateAccount} = await load('center');
  const {beijingDay} = await load('../simple/today-live-rooms-time');
  const open = (t, other, options) => openGuard(t, tenant, {enabled: false, spendFen: 0, orders: 0, budgetFen: 5000,
    linked: {...linked, ...other}, ...options});

  function collectDetail(f, detail, at) {
    const store = createCenterStore(f.db);
    const account = store.accounts().find(row => row.accountId === linked.accountId);
    updateAccount(store, account, 'detail', detail, at, beijingDay(at));
    store.save(account, flags.detail);
  }

  test(tenant + ' 同场另户可再消耗 90 元，试投 50 元须余量足额，本户限额单独核对', async t => {
    const f = await open(t, {budgetFen: 10_000, spendFen: 1000});
    const view = f.snapshot('desk', ids, ids[0]);
    assert.deepEqual(view.rooms[0].accountIds, ids);
    assert.equal(view.accounts[1].detailOmitted, true);
    assert.equal(view.rooms[0].sessionSpendFen, 1000);
    for (const [cap, limits] of [[11_000], [14_999], [15_000, {noOrderSpendFen: 14_999}],
      [15_000, {accountLimitFen: 4999}]]) {
      await configure(f, cap, limits);
      await assert.rejects(f.funds(trial(f)), conflict);
    }
    assert.deepEqual((await f.list()).trials, []);
    assert.deepEqual(f.writes(), []);
    await configure(f, 15_000, {accountLimitFen: 5000, noOrderSpendFen: 15_000});
    assert.deepEqual(await running(f, trial(f)), {roomHeldFen: 14_000, accountHeldFen: 5000});
    assert.deepEqual(f.writes().map(row => row.command.accountId), [ids[0]]);
  });

  test(tenant + ' 只计拟启对象剩余预算，同一父项目多任务共用额度，已停父项目下单元不占用', async t => {
    const f = await open(t, {budgetFen: 8000}, {spendFen: 1000});
    const detail = f.read(linked.accountId), [ad] = detail.standard;
    detail.tasks = ['390', '391'].map(id => ({...ad, id, status: 'ADJUSTING', reasons: ['ENABLE'],
      budgetMode: 'BUDGET_MODE_SET', budgetFen: 7000, settingType: 'ABSOLUTE', cpaRateOnly: false}));
    detail.marketing = [{...ad, id: '392', projectId: '393', parentEnabled: true, budgetFen: 2000},
      {...ad, id: '394', projectId: '395', parentEnabled: false, budgetFen: 8000}];
    f.set(detail, linked.accountId);
    f.report();
    assert.equal(peer(f).detail.tasks.length, 2);
    await configure(f, 14_999);
    await assert.rejects(f.funds(trial(f)), conflict);
    await configure(f, 15_000);
    assert.deepEqual(await running(f, trial(f)), {roomHeldFen: 14_000, accountHeldFen: 4000});
  });

  test(tenant + ' 另户明细不全、无限预算或过期时，即使没有配置场次上限也不能试投', async t => {
    const f = await open(t);
    const original = f.read(linked.accountId);
    const [ad] = original.standard;
    for (const detail of [{...original, partial: true}, {...original, standard: [
      {...ad, budgetMode: 'BUDGET_MODE_INFINITE', budgetFen: null}]}]) {
      f.set(detail, linked.accountId);
      f.report();
      await assert.rejects(f.funds(trial(f)), conflict);
    }
    f.set(original, linked.accountId);
    f.report();
    f.report({advanceMs: 120_000, skipDetailIds: [linked.accountId]});
    assert.equal(f.now() - peer(f).detailAt, 120_000);
    await assert.rejects(f.funds(trial(f)), conflict);
    f.report();
    assert.equal(peer(f).detailAt, f.now());
    f.db.prepare('DELETE FROM td_center_detail WHERE accountId=?').run(linked.accountId);
    assert.equal(peer(f).detail, null);
    await assert.rejects(f.funds(trial(f)), conflict);
    assert.deepEqual(f.writes(), []);
    assert.deepEqual((await f.list()).trials, []);
    f.report();
    await running(f, trial(f));
  });

  test(tenant + ' 两户同时申请使用同一笔余额，只有一条进入发送和独立回读', async t => {
    const f = await open(t, {enabled: false});
    await configure(f, 5000);
    const other = {...trial(f), accountId: linked.accountId, projectId: linked.projectId, id: linked.projectId};
    const [first, second] = await Promise.allSettled([f.funds(other), f.funds(trial(f))]);
    assert.equal(first.status, 'fulfilled');
    assert.equal(second.status, 'rejected');
    assert.equal(second.reason.status, 409);
    await f.safety.idle();
    assert.deepEqual((await f.list()).trials.map(row => [row.accountId, row.state]), [[linked.accountId, 'running']]);
    assert.deepEqual(f.writes().map(row => row.command.accountId), [linked.accountId]);
    assert.equal(f.read().standard[0].enabled, false);
    assert.equal(f.read(linked.accountId).standard[0].enabled, true);
  });

  test(tenant + ' 其他户的整场上限和无单消耗阈值共同约束试投，分户限额不跨户使用', async t => {
    const f = await open(t, {spendFen: 1000});
    const other = {accountId: linked.accountId, accountLimitFen: 5000};
    await configure(f, 20_000);
    await configure(f, 9999, other);
    await assert.rejects(f.funds(trial(f)), conflict);
    await configure(f, 20_000, {...other, noOrderSpendFen: 9999});
    await assert.rejects(f.funds(trial(f)), conflict);
    await configure(f, 20_000, {...other, noOrderSpendFen: 10_000});
    assert.deepEqual(await running(f, trial(f)), {roomHeldFen: 9000, accountHeldFen: 5000});
  });

  test(tenant + ' 运行中另一户明细时间倒退，即使尚在两分钟内也只暂停本次试投广告', async t => {
    const f = await open(t);
    await running(f, trial(f));
    const original = f.read(linked.accountId), firstAt = f.now();
    f.advance(1000);
    collectDetail(f, original, f.now());
    f.safety.tick();
    await f.safety.idle();
    assert.equal((await f.list()).trials[0].state, 'running');
    collectDetail(f, original, firstAt);
    assert.equal(peer(f).detailAt, firstAt);
    f.safety.tick();
    await f.safety.idle();
    assert.equal((await f.list()).trials[0].state, 'stopped');
    assert.equal(f.read(linked.accountId).standard[0].enabled, true);
    assert.deepEqual(f.writes().map(({command}) => [command.accountId, command.enabled]), [[ids[0], true], [ids[0], false]]);
  });

  test(tenant + ' 试投授权后仅另户预算增加一分，发送事务必须重新核对整场', async t => {
    const f = await open(t);
    await configure(f, 10_000);
    const pending = f.funds(trial(f));
    assert.ok(f.db.prepare("SELECT 1 FROM td_cold_trial WHERE state='opening'").get());
    const detail = f.read(linked.accountId);
    detail.standard[0].budgetFen++;
    f.set(detail, linked.accountId);
    f.advance(1);
    collectDetail(f, detail, f.now());
    assert.equal(peer(f).detail.standard[0].budgetFen, 5001);
    await pending;
    await f.safety.idle();
    assert.deepEqual((await f.list()).trials.map(row => [row.state, row.sentAt]), [['failed', null]]);
    assert.deepEqual(f.writes(), []);
    assert.equal(f.read().standard[0].enabled, false);
  });

  test(tenant + ' 另户正在上调及已回读但盘点尚未覆盖时不释放额度，新旧预算只占一次', async t => {
    const f = await open(t, {}, {growth: true});
    f.rights.get('desk').manualAccountIds = ids;
    await configure(f, 10_000);
    const requestId = '3886051', target = {roomId: f.grant.roomId, accountId: linked.accountId,
      edition: 'standard', id: linked.projectId, budgetFen: 5500};
    const before = f.read(linked.accountId);
    const send = body => f.operations.dispatch('desk', body);
    assert.equal((await send({action: 'prepare', source: 'manual', requestId, target})).state, 'prepared');
    await assert.rejects(f.funds(trial(f)), conflict);
    assert.equal((await send({action: 'commit', requestId, confirmParentId: null})).state, 'verified');
    collectDetail(f, before, f.now());
    assert.equal(peer(f).stale, false);
    assert.equal(peer(f).detail.standard[0].budgetFen, 5000);
    assert.equal(f.read(linked.accountId).standard[0].budgetFen, 5500);
    await assert.rejects(f.funds(trial(f)), conflict);
    assert.deepEqual((await f.list()).trials, []);
    await configure(f, 10_500);
    assert.deepEqual(await running(f, trial(f)), {roomHeldFen: 10_500, accountHeldFen: 5000});
    f.report();
    f.safety.tick();
    await f.safety.idle();
    assert.equal((await f.list()).trials[0].state, 'running');
    assert.deepEqual(f.writes().map(row => row.command.accountId), [linked.accountId, ids[0]]);
  });
}
