import assert from 'node:assert/strict';
import test from 'node:test';
import {collectionHealth, materialRule} from '../src/simple/collection-health.mjs';

const metrics = {spendFen: 5721, impressions: 370, clicks: 32};
const materials = [{...metrics, paid: 0}, {spendFen: 1000, impressions: 8, clicks: 1, paid: 1}];
const materialSelection = {...materialRule, scannedCount: 5, selectedCount: materials.length};
const project = {id: '301', ...metrics, materialCount: 5, materials, materialSelection};
const health = row => collectionHealth({
  source: 'oceanengine-browser',
  browserEditions: {
    standard: {status: 'ok', projects: [row], projectCount: 1},
    marketing: {status: 'empty', projects: [], projectCount: 0},
  },
  inventory: {complete: true, projects: []},
});

test('全量核对后少于平台总数的入选素材和已核实零入选均是完整读取', () => {
  assert.deepEqual(health(project), {status: 'ok', issues: []});
  assert.deepEqual(health({...project, materials: [], materialSelection: {...materialSelection, selectedCount: 0}}),
    {status: 'ok', issues: []});
});

test('扫描行数、入选回执与实际返回的素材数分别核验', () => {
  const incomplete = health({...project, materialSelection: {...materialSelection, scannedCount: 4}});
  assert.equal(incomplete.status, 'partial');
  assert.match(incomplete.issues[0], /素材已核对 4 \/ 5 条/u);
  const truncated = health({...project, materials: materials.slice(0, 1)});
  assert.equal(truncated.status, 'partial');
  assert.match(truncated.issues[0], /预计入选 2 条，已返回 1 条/u);
  const invalid = health({...project, materialSelection: {...materialSelection, minSpendExclusiveFen: 999}});
  assert.equal(invalid.status, 'partial');
  assert.match(invalid.issues[0], /未核实素材扫描或筛选回执/u);
});

test('新记录保留素材付费或指标缺口，历史无筛选记录沿用旧核验', () => {
  const partial = health({...project, materials: [{...materials[0], paid: null, clicks: null}, materials[1]]});
  assert.equal(partial.status, 'partial');
  assert.match(partial.issues[0], /素材缺少点击数（1 条）、付费次数（1 条）/u);
  const historical = {id: '301', ...metrics, materialCount: 2, materials: [metrics, metrics]};
  assert.deepEqual(health(historical), {status: 'ok', issues: []});
  assert.match(health({...historical, materialCount: 5}).issues[0], /素材明细已读 2 \/ 5 条/u);
  assert.deepEqual(health({...historical, materialCoverage: 'live_only', materialCount: null, materials: []}),
    {status: 'ok', issues: []});
});
