import assert from 'node:assert/strict';
import test from 'node:test';
import {expertArm} from '../core/src/company/expert-trial.mjs';

const clusters = Object.freeze({'81001': 'cluster-1', '81002': 'cluster-1', '81003': 'cluster-3', '81004': 'cluster-8'});
const trial = Object.freeze({company: 'orgbravo', experimentId: 'expert-v1', accountIds: Object.freeze(['81001']), clusters});

test('共享广告户簇的单户、子集、重复户与不同顺序始终得到相同分组', () => {
  for (const company of ['orgbravo', 'orgalpha']) {
    const arm = company === 'orgbravo' ? 'control' : 'assisted';
    for (const accountIds of [['81001'], ['81002'], ['81002', '81001'], ['81001', '81002', '81001']]) {
      assert.equal(expertArm({...trial, company, accountIds: Object.freeze(accountIds)}), arm);
    }
    const renamed = Object.assign(Object.create(null), {'89000': 'cluster-1'});
    assert.equal(expertArm({...trial, company, accountIds: ['89000'], clusters: renamed}), arm);
  }
});

test('固定样例按公司、实验和簇稳定分配，仅返回组名', () => {
  assert.equal(expertArm(trial), 'control');
  assert.equal(expertArm({...trial, company: 'orgalpha'}), 'assisted');
  assert.equal(expertArm({...trial, experimentId: 'expert-v2'}), 'assisted');
  assert.equal(expertArm({...trial, accountIds: ['81003']}), 'assisted');
  assert.equal(expertArm({...trial, experimentId: 'expert-v1:a', clusters: {'81001': 'b13'}}), 'control');
  assert.equal(expertArm({...trial, clusters: {'81001': 'a:b13'}}), 'assisted');
  assert.equal(expertArm(trial), 'control');
});

test('只要有未知户或跨簇就不分组，即使两个簇单独分配时同组', () => {
  assert.equal(expertArm({...trial, accountIds: ['81004']}), 'control');
  for (const accountIds of [['81001', '81004'], ['81001', '81003'], ['81001', '99999'], ['99999'], ['toString']]) {
    assert.equal(expertArm({...trial, accountIds}), null);
  }
});

test('缺少实验信息、无效广告户或非普通映射均不分组', () => {
  assert.equal(expertArm(), null);
  assert.equal(expertArm(null), null);
  for (const value of [undefined, null, '', '  ', 'unknown']) {
    assert.equal(expertArm({...trial, company: value}), null);
  }
  for (const value of [undefined, null, '', '  ', 123, {}, []]) {
    assert.equal(expertArm({...trial, experimentId: value}), null);
    assert.equal(expertArm({...trial, clusters: {'81001': value}}), null);
  }
  for (const accountIds of [undefined, '81001', [], [81001], [null], [''], ['81001', , '81002']]) {
    assert.equal(expertArm({...trial, accountIds}), null);
  }
  for (const invalid of [undefined, null, [], new Map(), Object.create(clusters), {get 81001() { throw new Error(); }}]) {
    assert.equal(expertArm({...trial, clusters: invalid}), null);
  }
});
