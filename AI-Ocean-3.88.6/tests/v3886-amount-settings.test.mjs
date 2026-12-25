import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {managedSettingsFixture} from './managed-settings-fixture.mjs';

const ids = ['38860801', '38860802'];
const read = {action: 'read'};
const budgetFen = {maxValueFen: 305000, maxIncreaseBps: 1000, maxIncreaseFen: 8000,
  maxRoomIncreaseFen: 25000, maxAccountIncreaseFen: 13000};
const bidFen = {maxValueFen: 1750, maxIncreaseBps: 800, maxIncreaseFen: 120,
  maxRoomIncreaseFen: 500, maxAccountIncreaseFen: 300};
const inputs = rule => Object.fromEntries(Object.entries(rule).map(([key, value]) => [key, (value / 100).toFixed(2)]));

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = file => import('../' + tenant + '/src/' + tenant + '/' + file);
  const open = await managedSettingsFixture(tenant);
  const {managedCeiling} = await load('managed-limits.mjs');
  const {validLimitReply} = await load('client-workspace.mjs');
  const {limitPreview} = await load('web/preferences.js');

  function setup(t, overrides) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    return open(t, {db, now: Date.now, accountIds: ids}, {actions: ['budgetFen', 'bidFen', 'rate'],
      maxBudgetFen: 300000, maxBidFen: 1800, ...overrides});
  }

  test(tenant + ' 只有项目绝对限额时，预算与出价手工五项均可留存但不能授予上调权限', t => {
    const {send, project, store} = setup(t, {});
    const first = send(read);
    assert.deepEqual(first.bounds, {budgetFen: null, bidFen: null});
    const manual = {budgetFen, bidFen};
    for (const [field, values] of Object.entries(manual)) {
      const preview = limitPreview(first, field, inputs(values));
      assert.deepEqual(preview.manual, values);
      assert.equal(preview.effective, undefined);
    }
    const saved = send({action: 'save', version: first.version, manual});
    assert.deepEqual(saved.manual, manual);
    assert.deepEqual(send(read).effective, {});
    assert.equal(store.effective(), undefined);
    assert.equal(validLimitReply({...saved, effective: manual}, read), false);
    let latest = saved;
    for (const key of Object.keys(budgetFen)) {
      const partial = limitPreview(latest, 'budgetFen', {...inputs(budgetFen), [key]: ''});
      assert.equal(partial.effective, undefined);
      assert.ok(!Object.hasOwn(partial.manual, key));
      latest = send({action: 'save', version: latest.version, manual: {budgetFen: partial.manual, bidFen}});
      assert.deepEqual(latest.effective, {});
      assert.deepEqual(send(read).manual, latest.manual);
    }
    const projection = {...project, managedLimits: store.effective()};
    for (const action of project.actions) assert.equal(managedCeiling(projection, action, 1000), 1000);
  });

  test(tenant + ' 仅有调幅动作且未授权出价上限时，不生成等效出价上调额度', t => {
    const {send, store} = setup(t, {managedLimits: {bidFen}, actions: ['rate'], maxBudgetFen: 0, maxBidFen: 0});
    const first = send(read);
    assert.equal(first.bounds.bidFen, null);
    assert.equal(limitPreview(first, 'bidFen', inputs(bidFen)).effective, undefined);
    assert.deepEqual(send({action: 'save', version: first.version, manual: {bidFen}}).effective, {});
    assert.equal(store.effective(), undefined);
  });

  test(tenant + ' 两类五项分别按项目绝对值、固定上限和手工值从严生效，历史设置篡改立即失效', t => {
    const {send, store, db} = setup(t, {managedLimits: {budgetFen, bidFen}});
    const first = send(read);
    assert.deepEqual(first.effective, {budgetFen: {...budgetFen, maxValueFen: 300000}, bidFen});
    const manual = {
      budgetFen: {maxValueFen: 400000, maxIncreaseBps: 500, maxIncreaseFen: 8001,
        maxRoomIncreaseFen: 24999, maxAccountIncreaseFen: 13001},
      bidFen: {maxValueFen: 1749, maxIncreaseBps: 801, maxIncreaseFen: 119,
        maxRoomIncreaseFen: 501, maxAccountIncreaseFen: 299},
    };
    const effective = {
      budgetFen: {...budgetFen, maxValueFen: 300000, maxIncreaseBps: 500, maxRoomIncreaseFen: 24999},
      bidFen: {...bidFen, maxValueFen: 1749, maxIncreaseFen: 119, maxAccountIncreaseFen: 299},
    };
    for (const key of Object.keys(manual)) {
      assert.deepEqual(limitPreview(first, key, inputs(manual[key])).effective, effective[key]);
    }
    const saved = send({action: 'save', version: first.version, manual});
    assert.deepEqual(saved.effective, effective);
    assert.ok(!validLimitReply({...saved, effective: first.effective}, read));
    db.exec("UPDATE td_managed_limits SET manual='{}' WHERE revision=1");
    assert.throws(() => store.effective(), {status: 503});
    assert.throws(() => store.version(), {status: 503});
  });

  test(tenant + ' 金额单位混入、非整数分、精度越界和比例超过一万基点均不落库', t => {
    const {send, db} = setup(t, {managedLimits: {budgetFen, bidFen}});
    const {version} = send(read);
    for (const field of ['budgetFen', 'bidFen']) {
      for (const key of Object.keys(budgetFen)) {
        const bad = ['0.01', '100元', '2%', 0.01, -1, 0, 2 ** 46 * 100, Number.MAX_SAFE_INTEGER, 2 ** 53];
        if (key === 'maxIncreaseBps') bad.push(10001);
        for (const value of bad) {
          const manual = {[field]: {[key]: value}};
          assert.throws(() => send({action: 'save', version, manual}), {status: 400});
        }
      }
    }
    assert.equal(db.prepare('SELECT count(*) n FROM td_managed_limits').get().n, 0);
    assert.equal(send(read).version, version);
  });
}
