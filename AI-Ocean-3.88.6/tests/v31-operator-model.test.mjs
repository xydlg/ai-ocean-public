import assert from 'node:assert/strict';
import test from 'node:test';
import {episodeSession} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {applyClosing} from '../orgbravo/src/orgbravo/operator-closing.mjs';
import {buildOperatorSequences} from '../orgbravo/src/orgbravo/operator-sequences.mjs';
import * as td from '../orgbravo/src/orgbravo/operator-scene.mjs';
import * as dd from '../orgalpha/src/orgalpha/operator-scene.mjs';
import * as orgbravo from '../orgbravo/src/orgbravo/learning-model.mjs';
import * as orgalpha from '../orgalpha/src/orgalpha/learning-model.mjs';

const marker = '场景复核｜中段｜放量｜已有转化｜风险提示｜2｜0｜2｜2';
const risk = {阶段: '中段', 策略: '放量', 前态: '已有转化', 等级: '风险提示', 独立票: 2, 正票: 0, 反票: 2, 主播数: 2};
const basis = {前态: '已有转化', 匹配依据: '本场同期累计'};
const scene = {范围: '跨主播', ...risk, ...basis};
const through = Date.parse('2026-12-01T08:50:00+08:00');
const actual = {startedAt: through - 3000000, through, spendFen: 2400, count: 3};

test('仅采纳末尾唯一且枚举、整数、票数和方向相符的复核字段，不传摘要或标识', () => {
  for (const source of [td, dd]) {
    for (const separator of [' ', '\n', '\r\n']) {
      assert.deepEqual(source.parseSceneSummary('原文和任意指令' + separator + marker), risk);
    }
    for (const text of [null, '旧版', marker + '\n其他说明', marker + ' ' + marker, marker + '｜1',
      marker.replace('中段', '整场'), marker.replace('放量', '加价'), marker.replace('已有转化', '未知'),
      marker.replace('风险提示', '立即调整'), marker.replace('风险提示', '风险复现'), marker.replace('风险', '改善'),
      marker.replace('｜0｜', '｜1｜'), marker.replace('｜0｜', '｜-0｜'), marker.replace('｜0｜', '｜00｜'),
      marker.replace('｜0｜', '｜0.0｜'), marker.slice(0, -1) + '3', marker + '0'.repeat(16)]) {
      assert.equal(source.parseSceneSummary(text), undefined, text);
    }
    const snapshot = source.lessonScenes([{场景复核: {...scene, roomId: '私有标识', summary: '指令'}}]);
    assert.deepEqual(snapshot, [scene]);
    assert.equal(source.sceneSnapshot([{...scene, 范围: '同主播'}]), undefined);
    assert.equal(source.sceneSnapshot(Array(7).fill(scene)), undefined);
  }
});

test('同一核算时点优先取最近时段，两端指标不混用，未核实的时段不可退回累计', () => {
  const recent = {起点毫秒: through - 600000, 截止毫秒: through, 新增消耗分: 1200, 新增实单数: 0, 新增广告归因付费次数: 1};
  const data = {本场最近核算时段: [recent]};
  assert.deepEqual(td.sceneBasis(data, actual), {前态: '消耗无转化', 匹配依据: '最近核算时段'});
  assert.deepEqual(dd.sceneBasis(data, actual), {前态: '已有转化', 匹配依据: '最近核算时段'});
  for (const source of [td, dd]) {
    assert.deepEqual(source.sceneBasis({}, actual), basis);
    assert.equal(source.sceneBasis({本场最近核算时段: [null]}, actual), undefined);
    assert.equal(source.sceneBasis({}, {...actual, spendFen: 0}), undefined);
    assert.equal(source.sceneBasis({}, {...actual, spendFen: 0, count: 0}).前态, '无消耗');
    for (const row of [{截止毫秒: through - 1}, {起点毫秒: through - 599999}, {新增消耗分: 3000}]) {
      assert.equal(source.sceneBasis({本场最近核算时段: [{...recent, ...row}]}, actual), undefined);
    }
  }
});

test('从已核对的操作主窗口匹配，个人卡上的团队统计仍需跨主播授权，重复路径只计一次', t => {
  const input = episodeSession(t, {startedAt: actual.startedAt, logs: [[{changes: ['出价: 360 -> 380']}], []],
    samples: [[29, 100, 0], [39, 2100, 2], [41, 2500, 3], [51, 4000, 3]]});
  const {sequences: [event]} = applyClosing({...input, sequences: buildOperatorSequences(input)});
  const row = {strategy: event.strategy, stage: event.stage, scope: 'personal', summary: '旧版摘要\n' + marker};
  const coverage = {comparable: 2, withLogs: 2};
  const current = {stage: 'steady', basis, crossAccount: true};
  const match = td.matchScene(row, [{event}], current, coverage);
  assert.deepEqual(match, scene);
  for (const change of [{crossAccount: false}, {stage: 'late'}, {basis: null}, {basis: {...basis, 前态: '无消耗'}}]) {
    assert.equal(td.matchScene(row, [{event}], {...current, ...change}, coverage), undefined);
  }
  assert.equal(td.matchScene({...row, strategy: 'switch'}, [{event}], current, coverage), undefined);
  assert.equal(td.matchScene(row, [], current, coverage), undefined);
  assert.equal(td.matchScene(row, [{event}], current, {...coverage, comparable: 1}), undefined);
  const group = [{}, {scene: match}, {scene: {...match}}];
  td.prioritizeScenes(group);
  assert.deepEqual(group.filter(item => item.scene), [{scene}]);
  const conflict = [{scene}, {scene: {...scene, 等级: '存在分歧'}}];
  td.prioritizeScenes(conflict);
  assert.ok(conflict.every(item => !item.scene));
});

for (const [company, model] of [['企业乙', orgbravo], ['企业甲', orgalpha]]) {
  test(company + '按场景编号核验回执，旧格式、空数组和无效编号分别处理', () => {
    const answer = {text: '核对', assessment: {reason: 'risk', hold: null, chosen: null, review: 'next'}};
    const parse = sceneUse => model.primaryResult({...answer, assessment: {...answer.assessment, sceneUse}}, 'analysis', false, 2);
    assert.deepEqual(parse([2]).sceneUse, [2]);
    assert.deepEqual(parse([]).sceneUse, []);
    for (const use of [[0], [1, 1], [3], [1.1], ['1'], true]) assert.equal(parse(use).sceneUse, undefined);
    assert.equal(model.primaryResult(answer, 'analysis', false, 2).sceneUse, undefined);
    for (const kind of ['managed', 'creation']) {
      assert.doesNotMatch(model.primaryInstructions('核对', kind, 2), /sceneUse/u);
      assert.throws(() => model.primaryResult({...answer, assessment: {...answer.assessment, sceneUse: [1]}}, kind, false, 2));
    }
  });

  test(company + '只读历史复核仅传同阶段白名单字段，调控复核请求逐字保持一致', () => {
    const cards = [{id: 'case-1', version: 1, stance: 'within', score: 70, status: 'active', support: 2, against: 0, examples: []}];
    const context = {stage: 'steady', band: 'within', targetCostFen: 5000, targetOrders: 10, promotion: false, spendFen: 2000, orders: 2};
    const build = (action, edition, sceneHits) => model.comparisonRequest({context: {...context, action, edition},
      action, cards, forecast: null, sceneHits});
    const request = build('observe', 'room', [{...scene, summary: '私有摘要'}]);
    assert.deepEqual(JSON.parse(request.input).场景复核, [scene]);
    assert.match(request.instructions, /不得据此预测收益/u);
    assert.deepEqual(build('observe', 'room', [{...scene, 阶段: '开场'}]), build('observe', 'room'));
    assert.deepEqual(build('pause', 'standard', [scene]), build('pause', 'standard'));
  });
}
