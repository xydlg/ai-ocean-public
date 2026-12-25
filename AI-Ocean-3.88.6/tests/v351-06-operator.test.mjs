import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const minute = 60_000, day = 1440 * minute;
const start = Date.parse('2026-12-14T09:00:00+08:00');
const accountId = '750601', accountIds = [accountId], awemeId = 'test_values_06', anchorId = '750602';
const settings = {mode: 'ad', adScope: 'room', targetCostFen: 200, targetCount: 80};
const identity = {anchorId, awemeId, accountIds, binding: '本户组'};
const views = ['strategies', 'lessons', 'sequences', 'episodes'];

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createCenterStore} = await load('center-store');
  const {createActivityStore} = await load('center-activity-store');
  const {createKnowledgeActivity} = await load('knowledge-activity');
  const {buildOperatorSequences} = await load('operator-sequences');
  const {buildOperatorEpisodes} = await load('operator-episodes');
  const {buildOperatorStrategies} = await load('operator-strategies');
  const {buildOperatorLessons} = await load('operator-lessons');
  const {page} = await load('operator-results');
  const {validOperatorLessons} = await load('operator-reader');
  const td = company === 'orgbravo';
  const resolve = !td && (await load('order-analysis')).resolveOrderAnalysis;

  function live(startedAt) {
    const observedAt = startedAt + 45 * minute;
    const room = {...identity, company, roomId: '750603', startedAt, status: 'LIVING', observedAt, endedAt: null};
    if (td) return {...room, ordersAt: observedAt, partial: false, sessionSpendFen: 4500, orderCount: 45,
      costBasis: {firstAt: observedAt, through: observedAt, spendFen: 4500, orderCount: 45, unmatchedSpendFen: 0}};
    const ad = {...room, adEligible: true, adSamples: [{accountId, at: observedAt, paid: 45, fen: 4500}]};
    return {...ad, orderAnalysis: resolve(ad, settings, observedAt)};
  }

  function snapshot(reference) {
    return {company, version: '2.0', asOf: reference.observedAt, rooms: [reference],
      accounts: [{accountId, awemes: [{awemeId}]}], health: {directoryReady: true, directoryAt: reference.observedAt,
        ordersEnabled: td, knowledge: {admin: false, local: false, read: true, revision: 'a'.repeat(64)}}};
  }

  function history(id, endedAt, {positive = true, cost = 100, interference = false, reversal = false} = {}) {
    const startedAt = endedAt - 90 * minute, stamp = m => startedAt + m * minute;
    const at = stamp(105), roomId = String(751000 + id);
    const paired = m => ({firstAt: stamp(m), through: stamp(m),
      spendFen: (m + (reversal ? 3 * Math.max(m - 51, 0) : 0)) * cost, unmatchedSpendFen: 0,
      orderCount: Math.min(41, m) + (positive ? 2 * Math.max(0, m - 41) : 0)});
    const receipt = paired(90);
    const room = {...identity, company, roomId, status: 'END', startedAt, endedAt, observedAt: at, availableAt: at,
      evidenceAt: at, mature: true, settled: true, complete: true, identified: true, corrected: false,
      ...(td ? {ordersAt: at, paired: receipt, orderCount: receipt.orderCount, sessionSpendFen: receipt.spendFen,
        source: 'archive'} : {adEligible: true, orderAnalysis: {...settings, source: 'ad', scope: 'room',
        from: startedAt, through: endedAt, count: receipt.orderCount, spendFen: receipt.spendFen, covered: 1, total: 1}})};
    const facts = Array.from({length: 89}, (_, i) => {
      const point = paired(i + 1), evidenceAt = point.through + 1000;
      return td ? {roomId, startedAt, binding: room.binding, paired: point, evidenceAt, status: 'LIVING',
        observedAt: evidenceAt, ordersAt: evidenceAt, complete: true} :
        {through: point.through, evidenceAt, spendFen: point.spendFen, payments: point.orderCount};
    });
    using db = new DatabaseSync(':memory:');
    createCenterStore(db).directory([{accountId, name: null, awemes: [{awemeId}]}], startedAt);
    const store = createActivityStore(db);
    store.remember({...room, status: 'LIVING', endedAt: null}, accountId,
      {marketing: [{id: '91', projectId: '90', awemeId}]}, stamp(1));
    const bid = {at: Math.ceil(stamp(40) / 1000) * 1000, objectType: '单元', objectId: '91', operator: '投手甲', title: '修改', changes: ['修改 出价: 100 -> 110']};
    const logs = interference ? [bid, {...bid, at: stamp(42), operator: '系统', changes: ['修改 出价: 110 -> 120']}] : [bid];
    store.save(room, accountId, logs, {through: endedAt - 1, reconciled: stamp(95), last: stamp(95), status: 'ok'});
    db.exec('PRAGMA query_only=ON');
    const source = createKnowledgeActivity({db}).decisions(room, new Set(accountIds), at);
    const data = {room, source, facts, at};
    const sequences = buildOperatorSequences(data), episodes = buildOperatorEpisodes(data);
    assert.equal(sequences.length, 1);
    assert.equal(episodes.length, 1);
    return {...room, sequences, episodes};
  }

  const sessions = (rooms, view) => rooms.map(({sequences, ...room}) =>
    ['strategies', 'sequences'].includes(view) ? {...room, episodes: sequences} : room);
  const query = view => ({action: 'operatorLessons', view, referenceRoomId: '750603', replay: 32});
  const request = (rooms, view, reference) =>
    page(sessions(rooms, view), reference, reference.observedAt, query(view), false);

  test(company + ' 投手策略和旧经验逐场剔除四份过期支持，保留新反例及完整离线历史', () => {
    const rooms = [64, 63, 62, 61, 1].map((n, i) => history(i, start - n * day, {positive: n !== 1}));
    const reference = live(start), at = reference.observedAt;
    for (const [view, build] of [['strategies', buildOperatorStrategies], ['lessons', buildOperatorLessons]]) {
      const input = {sessions: sessions(rooms, view), at};
      const [all] = build(input);
      assert.deepEqual([all.support, all.against, all.tier], [4, 1, 'stable']);
      const [row] = build({...input, reference});
      assert.deepEqual([row.support, row.against, row.tier, row.episodes, row.days], [0, 1, 'single', 1, 1]);
      assert.deepEqual(row.evidence.map(e => e.roomId), [rooms.at(-1).roomId]);
      assert.deepEqual(build(input), [all]);
    }
    for (const view of views) {
      const {coverage, sources, rows, total} = request(rooms, view, reference);
      assert.deepEqual([coverage.sessions, coverage.episodes, coverage.actions, rows.length, total], [1, 1, 1, 1, 1]);
      assert.deepEqual(sources.map(row => row.roomId), [rooms.at(-1).roomId]);
    }
  });

  test(company + ' 从开播到历史下播恰满六十天保留，多一毫秒排除，翻页和后续复验仍按原开播时间', () => {
    const end = start - 60 * day, rooms = [history(1, end - 1), history(2, end), history(3, end + day)];
    const reference = live(start), full = snapshot(reference);
    for (const view of views) {
      const first = request(rooms, view, reference);
      assert.equal(first.coverage.sessions, 2);
      assert.equal(first.coverage.comparable, 2);
      assert.equal(validOperatorLessons(first, query(view), full, full.asOf), true);
      const later = live(start + 1);
      assert.equal(validOperatorLessons(first, query(view), snapshot(later), later.observedAt), false);
      assert.equal(request(rooms, view, later).coverage.sessions, 1);
      if (['strategies', 'lessons'].includes(view)) {
        assert.equal(first.rows[0].support, 2);
        if (view === 'strategies') assert.match(first.rows[0].summary, /改善提示｜2｜2｜0｜1$/u);
      } else {
        const slice = page(sessions(rooms, view), reference, full.asOf, {...query(view), limit: 1, offset: 1}, false);
        assert.equal(slice.rows[0].roomId, rooms[1].roomId);
        assert.equal(slice.truncated, false);
      }
    }
  });

  test(company + ' 逐笔核实开播前可见时间，同场、晚到回执及晚到标注不补票', () => {
    const a = history(1, start - day), b = history(2, start - 2 * day);
    const reference = live(start), at = reference.observedAt;
    for (const view of views) {
      const base = sessions([a, b], view);
      const result = list => page(list, reference, at, query(view), false);
      const [first, second] = base;
      const shifted = snapshot(live(start + 1));
      const checked = result(base);
      assert.equal(validOperatorLessons(checked, query(view), shifted, shifted.asOf, at), true);
      assert.equal(validOperatorLessons(checked, query(view), shifted, shifted.asOf, at, reference), false);
      const expected = result([first]);
      const late = {code: 'scale', updatedAt: start};
      for (const patch of [{roomId: reference.roomId}, {availableAt: start}, {evidenceAt: start},
        {observedAt: start}, {recheckedAt: start}, {ordersAt: start + 1},
        {partial: true}, {incomplete: true}, {ordersPartial: true}, {mature: false},
        {episodes: second.episodes.map(e => ({...e, availableAt: start}))},
        {episodes: second.episodes.map(e => ({...e, until: start}))},
        {episodes: second.episodes.map(e => ({...e, reason: late}))}]) {
        const list = [first, {...second, ...patch}];
        const value = result(list);
        assert.deepEqual(value.rows, expected.rows, JSON.stringify(patch));
        assert.deepEqual(value.sources, expected.sources);
        assert.equal(value.coverage.episodes, 1);
        if (['strategies', 'lessons'].includes(view)) {
          const build = view === 'strategies' ? buildOperatorStrategies : buildOperatorLessons;
          assert.deepEqual(build({sessions: list, reference, at}), build({sessions: [first], reference, at}));
        }
      }
      assert.equal(result([first, {...second, availableAt: start - 1}]).coverage.episodes, 2);
    }
  });

  const {canUseOperatorEvidence, operatorBasis, indexOperatorComparisons} = await load('operator-scene');

  function compare(rooms, {reference = live(start), data = {}, stage = 'steady', target = settings.targetCostFen,
    accounts = accountIds, legacy = false, limit = 50} = {}) {
    const full = snapshot(reference);
    function read(view, size) {
      const params = {...query(view), limit: size};
      const value = page(sessions(rooms, view), reference, full.asOf, params, false);
      assert.equal(validOperatorLessons(value, params, full, full.asOf), true);
      return value;
    }
    const detail = read(legacy ? 'episodes' : 'sequences', limit);
    const cards = read(legacy ? 'lessons' : 'strategies', 50);
    const row = cards.rows.find(item => item.scope === 'personal');
    const sources = new Map([...cards.sources, ...detail.sources].map(item => [item.roomId, item]));
    const events = new Map(detail.rows.map(item => [item.id, item]));
    const actual = {startedAt: reference.startedAt, through: reference.observedAt, spendFen: 4500, count: 45};
    const current = {room: reference, stage, target, accounts: accounts.toSorted().join(),
      ...operatorBasis(data, actual, target)};
    const comparison = indexOperatorComparisons(events, sources, current, detail.coverage);
    const {evidence, examples, sceneFor} = comparison(row);
    const selected = examples.filter(item => events.has(item.episodeId)).map(item => ({event: events.get(item.episodeId)}));
    return {row, evidence, examples, scene: sceneFor(selected), usable: canUseOperatorEvidence(row, evidence)};
  }

  test(company + ' 整组五票支持中仅一票符合本场，最近时段按实际增量重算，缺数和跨条件只观察', () => {
    const rooms = [3, 4, 5, 6, 7].map((n, i) => history(i, start - n * day, {cost: i ? 300 : 100}));
    for (const legacy of [false, true]) {
      const {row, evidence, scene, usable} = compare(rooms, {legacy});
      assert.deepEqual([row.support, row.tier], [5, 'stable']);
      assert.partialDeepStrictEqual(evidence, {匹配依据: '本场同期累计', 核验完整: true, 匹配组数: 1, 支持数: 1,
        独立票: 1, 反例数: 0, 等级: '仅观察', 最近可比距开播天数: 3, 半衰期天数: 30});
      assert.equal(scene, undefined);
      assert.equal(usable, false);
      const latest = {起点毫秒: start + 35 * minute, 截止毫秒: start + 45 * minute, 新增消耗分: 3000,
        [td ? '新增实单数' : '新增广告归因付费次数']: 10};
      const recent = compare(rooms, {legacy, data: {本场最近核算时段: [latest]}});
      assert.partialDeepStrictEqual(recent.evidence, {匹配依据: '最近核算时段', 核验完整: true, 匹配组数: 4,
        支持数: 4, 反例数: 0, 独立票: 4, 等级: '可参考'});
      assert.equal(recent.usable, true);
      for (const options of [{target: null}, {stage: 'late'}, {accounts: [...accountIds, '750609']},
        {reference: live(start + 7 * 60 * minute)}, {data: {本场最近核算时段: [{...latest, 新增消耗分: 6000}]}}]) {
        const check = compare(rooms, {...options, legacy});
        assert.equal(check.evidence.匹配组数, 0);
        assert.equal(check.usable, false);
      }
    }
  });

  test(company + ' 精选八组外的同条件正反例仍独立计票，明细不齐只观察，模型证据有界匿名', () => {
    const rooms = [3, 4, 5, 6, 7, 10, 11, 12, 13, 14, 17, 18, 19].map((n, i) =>
      history(i, start - n * day, {cost: i < 8 ? 300 : 100, positive: i !== 0 && i !== 12}));
    const {row, evidence, examples, usable} = compare(rooms);
    assert.equal(row.evidence.length, 8);
    assert.deepEqual(examples.slice(8).map(e => [e.roomId, e.outcome]),
      [[rooms[12].roomId, 'against'], [rooms[8].roomId, 'support']]);
    assert.deepEqual(row.evidence.map(e => e.roomId), rooms.slice(0, 8).map(r => r.roomId));
    assert.deepEqual([row.tier, row.support, row.against], ['stable', 11, 2]);
    assert.partialDeepStrictEqual(evidence, {核验完整: true, 匹配组数: 5, 支持数: 4, 反例数: 1, 独立票: 5,
      等级: '稳定', 最近可比距开播天数: 13});
    assert.equal(usable, true);
    assert.ok(JSON.stringify(evidence).length < 400);
    assert.doesNotMatch(JSON.stringify(evidence), /75060|75100|test_values|roomId|episodeId|投手甲/u);
    for (const options of [{limit: 8}, {legacy: true}]) {
      const partial = compare(rooms, options);
      assert.partialDeepStrictEqual(partial.evidence, {核验完整: false, 等级: '仅观察'});
      assert.equal(partial.usable, false);
    }
  });

  test(company + ' 同日方向冲突只计一票反例，干扰不计票，跨周末不合并，最近两票反例降级', () => {
    const rooms = [history(1, start - 3 * day), history(2, start - 3 * day + 120 * minute, {positive: false}),
      history(3, start - 4 * day, {positive: false}), history(4, start - 5 * day, {interference: true}),
      history(5, start - day), ...[6, 7, 10, 11, 12, 13, 14, 17].map(n => history(n, start - n * day))];
    const {evidence, usable} = compare(rooms);
    assert.partialDeepStrictEqual(evidence, {核验完整: true, 匹配组数: 12, 支持数: 8, 反例数: 2,
      同日冲突数: 1, 最近两票均为反例: true, 独立票: 10, 同期干扰组数: 1, 仅观察组数: 1, 等级: '仅观察'});
    assert.equal(usable, false);
  });

  test(company + ' 主窗口改善但较长窗口反向时记录分歧，不计支持或反例', () => {
    const rooms = [history(1, start - 3 * day, {reversal: true}), history(2, start - 4 * day)];
    const {row, evidence, usable} = compare(rooms);
    assert.deepEqual([row.support, row.observed], [1, 1]);
    assert.partialDeepStrictEqual(evidence, {核验完整: true, 匹配组数: 2, 已记录长短窗分歧组数: 1, 仅观察组数: 1,
      支持数: 1, 反例数: 0, 独立票: 1, 等级: '仅观察'});
    assert.equal(usable, false);
  });

  test(company + ' 样本时效从历史下播到本场开播计算，30天权重减半，60天权重四分之一', () => {
    for (const [reference, n, weight] of [[live(start), 60, 0.25], [live(start + 2 * day), 30, 0.5]]) {
      const end = reference.startedAt - n * day;
      const rooms = [history(1, end), history(2, reference.startedAt - 60 * day - 1, {positive: false})];
      const {evidence} = compare(rooms, {reference});
      assert.partialDeepStrictEqual(evidence, {核验完整: true, 匹配组数: 1, 支持数: 1, 反例数: 0, 独立票: 1,
        最近可比距开播天数: n, 加权支持: weight, 加权反例: 0, 等级: '仅观察'});
    }
    const {scene} = compare([history(1, start - 3 * day), history(2, start - 4 * day)]);
    assert.partialDeepStrictEqual(scene, {独立票: 2, 正票: 2, 反票: 0});
  });
}
