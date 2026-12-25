import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {managedSettingsFixture} from './managed-settings-fixture.mjs';

const ids = ['387061', '387062'];
const values = {maxValueFen: '3500.15', maxIncreaseBps: '12.30', maxIncreaseFen: '100.01',
  maxRoomIncreaseFen: '400', maxAccountIncreaseFen: '260.90'};
const amounts = {maxValueFen: 350015, maxIncreaseBps: 1230, maxIncreaseFen: 10001,
  maxRoomIncreaseFen: 40000, maxAccountIncreaseFen: 26090};
const cap = {...amounts, maxIncreaseBps: 10000, maxIncreaseFen: 15000, maxRoomIncreaseFen: 50000, maxAccountIncreaseFen: 30000};
const authorized = {managedLimits: {budgetFen: cap, bidFen: cap}};
const empty = Object.fromEntries(Object.keys(values).map(key => [key, '']));
const read = {action: 'read'};

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name);
  const {limitPreview} = await load('web/preferences.js');
  const open = await managedSettingsFixture(tenant);

  function settings(t, limits) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    return open(t, {db, now: Date.now, accountIds: ids}, {actions: ['budgetFen', 'bidFen'],
      maxBudgetFen: 300000, maxBidFen: 1500, ...limits}).send;
  }

  test(tenant + ' 企业设置逐项预览和真实保存回读一致，清空任一项恢复固定上限，旧版本不可重提', t => {
    const send = settings(t, authorized);
    const first = send(read);
    assert.equal(first.days, 60);
    assert.deepEqual(first.defaults, {});
    const budget = limitPreview(first, 'budgetFen', values);
    const bid = limitPreview(first, 'bidFen', {...values, maxValueFen: '8.99', maxIncreaseFen: '0.01'});
    assert.deepEqual(budget.manual, amounts);
    assert.deepEqual(budget.clipped, ['调整后上限']);
    assert.equal(budget.effective.maxValueFen, 300000);
    assert.equal(bid.effective.maxValueFen, 899);
    assert.equal(bid.effective.maxIncreaseFen, 1);
    const save = {action: 'save', version: first.version, manual: {budgetFen: budget.manual, bidFen: bid.manual}};
    let saved = send(save);
    assert.deepEqual(saved.effective, {budgetFen: budget.effective, bidFen: bid.effective});
    assert.deepEqual(limitPreview(saved, 'budgetFen', values).changed, []);
    assert.throws(() => send(save), {status: 409});
    for (const key of Object.keys(values)) {
      const partial = limitPreview(saved, 'budgetFen', {...values, [key]: ''});
      assert.deepEqual(partial.missing, []);
      assert.deepEqual(partial.effective, {...budget.effective, [key]: first.bounds.budgetFen[key]});
      assert.ok(!Object.hasOwn(partial.manual, key));
      saved = send({action: 'save', version: saved.version, manual: {budgetFen: partial.manual, bidFen: bid.manual}});
      assert.deepEqual(saved.effective, {budgetFen: partial.effective, bidFen: bid.effective});
      assert.deepEqual(send(read).manual, saved.manual);
    }
    assert.deepEqual(first.manual, {});
    assert.deepEqual(first.effective, first.bounds);
  });

  test(tenant + ' 仅完整项目上限能补齐空项，未授权组保留手工值但无生效额度', t => {
    const send = settings(t, {managedLimits: {budgetFen: amounts}});
    const first = send(read);
    assert.equal(first.bounds.bidFen, null);
    const cleared = limitPreview(first, 'budgetFen', empty);
    assert.deepEqual(cleared.manual, {});
    assert.deepEqual(cleared.effective, first.effective.budgetFen);
    const budget = limitPreview(first, 'budgetFen', {...empty, maxIncreaseBps: '2.05', maxIncreaseFen: '200'});
    assert.deepEqual(budget.manual, {maxIncreaseBps: 205, maxIncreaseFen: 20000});
    assert.equal(budget.effective.maxIncreaseFen, amounts.maxIncreaseFen);
    const bid = limitPreview(first, 'bidFen', values);
    assert.equal(bid.effective, undefined);
    const saved = send({action: 'save', version: first.version, manual: {budgetFen: budget.manual, bidFen: bid.manual}});
    assert.deepEqual(saved.effective, {budgetFen: budget.effective});
    assert.deepEqual(saved.manual.bidFen, amounts);
    assert.equal(limitPreview(saved, 'budgetFen', empty).effective.maxIncreaseBps, amounts.maxIncreaseBps);
    assert.deepEqual(send({action: 'save', version: saved.version, manual: {}}).effective, first.effective);
  });

  test(tenant + ' 空白手工值不补金额，百分比按基点换算，错误格式、非正值和不精确的金额不能生成生效预览', t => {
    const send = settings(t, authorized);
    const first = send(read);
    for (const kind of ['budgetFen', 'bidFen']) {
      const blank = limitPreview(first, kind, empty);
      assert.deepEqual(blank.manual, {});
      assert.deepEqual(blank.missing, []);
      assert.deepEqual(blank.effective, first.bounds[kind]);
      for (const key of Object.keys(values)) {
        const bad = ['-1', '0', '1.234', '5e1', '10%', '0.1元', null, undefined, '70368744177664'];
        if (key === 'maxIncreaseBps') bad.push('100.01');
        for (const value of bad) {
          const invalid = limitPreview(first, kind, {...values, [key]: value});
          assert.deepEqual(invalid.errors, [key]);
          assert.equal(invalid.effective, undefined);
        }
      }
      for (const [text, amount] of [['0.01', 1], ['1.2', 120], ['100', 10000]]) {
        assert.equal(limitPreview(first, kind, {...values, maxIncreaseBps: text}).effective.maxIncreaseBps, amount);
      }
    }
    assert.equal(send(read).version, first.version);
  });
}
