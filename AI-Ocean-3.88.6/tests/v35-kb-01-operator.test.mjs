import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const minute = 60_000;
const stamp = m => Date.parse('2026-12-07T08:00:00+08:00') + m * minute;
const accountId = '73501', awemeId = 'host_a';
const identity = {roomId: '73502', startedAt: stamp(0), binding: 'local'};
const at = stamp(110), endedAt = stamp(90);
const paired = m => ({firstAt: stamp(m), through: stamp(m), spendFen: 100 * m, orderCount: m, unmatchedSpendFen: 0});
const facts = Array.from({length: 89}, (_, i) => {
  const point = paired(i + 1), evidenceAt = point.through + 1000;
  return {...identity, paired: point, status: 'LIVING', complete: true, observedAt: evidenceAt, ordersAt: evidenceAt, evidenceAt};
});
const ad = facts.map(({paired, evidenceAt}) => ({firstAt: paired.firstAt, through: paired.through, evidenceAt,
  spendFen: paired.spendFen, payments: paired.orderCount}));
const bid = {at: stamp(61), operator: '甲', objectType: '单元', objectId: '73503', title: '修改',
  changes: ['修改 出价: 100 -> 120']};
const created = {...bid, at: stamp(58), objectId: '73504', title: '新建', changes: ['抖音UID: 73505']};
const audit = {...created, at: stamp(59), operator: '系统审核', title: '审核', changes: ['广告审核状态: 通过']};
const main = episode => episode.windows.find(w => w.minutes === 10);

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createCenterStore} = await load('center-store');
  const {createActivityStore} = await load('center-activity-store');
  const {createKnowledgeActivity} = await load('knowledge-activity');
  const {operatorEvidence, validOperatorEvidence} = await load('learning-operator-windows');
  const {buildOperatorEpisodes} = await load('operator-episodes');
  const {buildOperatorSequences} = await load('operator-sequences');
  const td = company === 'orgbravo';
  const room = {...identity, company, accountIds: [accountId], anchorId: '73506', awemeId, status: 'END',
    endedAt, identified: true, complete: true, mature: true, settled: true, observedAt: at, ordersAt: at, evidenceAt: at,
    paired: paired(90), sessionSpendFen: 9000, orderCount: 90, ...(td ? {source: 'archive'} :
      {orderAnalysis: {source: 'ad', scope: 'room', targetCostFen: 5000, targetCount: 3, count: 90, spendFen: 9000}})};

  function source(session, logs) {
    using db = new DatabaseSync(':memory:');
    createCenterStore(db).directory(session.accountIds.map(accountId => ({accountId, name: null})), session.startedAt);
    const store = createActivityStore(db);
    store.remember({...session, status: 'LIVING', endedAt: null}, accountId,
      {marketing: [{id: bid.objectId, projectId: '73507', awemeId}]}, stamp(1));
    for (const id of session.accountIds) {
      store.save(session, id, id === accountId ? logs : [],
        {through: endedAt - 1, reconciled: stamp(95), last: stamp(95), status: 'ok'});
    }
    const activity = createKnowledgeActivity({db});
    db.exec('PRAGMA query_only=ON');
    const result = activity.decisions(session, new Set(session.accountIds), at);
    assert.equal(result.complete, true);
    assert.equal(result.events.length, 1);
    return result;
  }

  test(company + ' 新建单元的外部 UID 与同条本场身份冲突时保留新建和审核干扰', () => {
    for (const conflict of [false, true]) {
      const changes = [...created.changes, conflict ? '抖音号: ' + awemeId : '广告名称: 乙'];
      const activity = source(room, [bid, {...created, changes}, audit]);
      const input = {room, source: activity, facts: td ? facts : ad, at};
      assert.deepEqual(activity.interference.map(b => b.at), conflict ? [created.at, audit.at] : []);
      for (const build of [buildOperatorEpisodes, buildOperatorSequences]) {
        const [item] = build(input);
        assert.equal(main(item).status, conflict ? 'interference' : 'ready');
        assert.equal(main(item).after[td ? 'orders' : 'payments'], 10);
      }
    }
  });

  test(company + ' 同场同绑定的另一企业或另一户读数不能补齐操作后的端点', () => {
    const activity = source(room, [bid]);
    const input = {session: room, ...activity, at};
    const clean = operatorEvidence({...input, facts});
    assert.equal(clean.windows[0].status, 'ready');
    assert.ok(validOperatorEvidence(clean, room, at));
    for (const patch of [{company: td ? 'orgalpha' : 'orgbravo'}, {accountId: '999'}, {accountIds: ['999']}]) {
      const change = rows => rows.map(row => (row.paired ?? row).through >= stamp(62) ? {...row, ...patch} : row);
      const [window] = operatorEvidence({...input, facts: change(facts)}).windows;
      assert.equal(window.status, 'unavailable', JSON.stringify(patch));
      assert.equal(window.after, null);
      for (const build of [buildOperatorEpisodes, buildOperatorSequences]) {
        const [item] = build({room, source: activity, facts: change(td ? facts : ad), at});
        assert.equal(main(item).after, null, JSON.stringify(patch));
      }
    }
  });

  test(company + ' 操作前晚到或操作后缺指标不能用于比较，实测零值原样保留', () => {
    const input = {session: room, ...source(room, [bid]), at};
    const selected = facts.filter(row => [50, 60, 62, 72].map(stamp).includes(row.paired.through));
    const windows = rows => operatorEvidence({...input, facts: rows}).windows[0];
    const late = selected.map((p, i) => i === 1 ? {...p, evidenceAt: bid.at + 1} : p);
    assert.equal(windows(late).before, null);
    for (const orderCount of [null, 62]) {
      const changed = selected.map((p, i) => i === 3 ? {...p, paired: {...p.paired, orderCount}} : p);
      const result = windows(changed);
      assert.equal(result.status, orderCount === null ? 'confounded' : 'ready');
      assert.equal(result.after?.orders, orderCount === null ? undefined : 0);
      if (result.after) assert.equal(result.after.costFen, null);
    }
  });

  test(company + ' 明确标为不完整的采样不能参与投手操作和操作组比较', () => {
    const activity = source(room, [bid]);
    for (const build of [buildOperatorEpisodes, buildOperatorSequences]) {
      for (const patch of [{partial: true}, {incomplete: true}, {complete: false}]) {
        const values = (td ? facts : ad).map(row => (row.paired ?? row).through === stamp(62) ? {...row, ...patch} : row);
        const [item] = build({room, facts: values, source: activity, at});
        assert.notEqual(main(item).status, 'ready', JSON.stringify(patch));
      }
    }
  });

  if (!td) {
    const multi = {...room, accountIds: [accountId, '73508']};
    test('企业甲多户首个采样时间缺失时不把汇总截止当作已核实的操作后起点', () => {
      const activity = source(multi, [bid]);
      const unknown = ad.map(({firstAt, ...value}) => value);
      for (const build of [buildOperatorEpisodes, buildOperatorSequences]) {
        const read = facts => build({room: multi, source: activity, facts, at})[0];
        assert.equal(main(read(ad)).status, 'ready');
        assert.notEqual(main(read(unknown)).status, 'ready');
        assert.notEqual(read(unknown).quality, 'comparable');
        const gap = ad.map(p => p.through === stamp(79) ? {...p, firstAt: undefined} : p);
        const item = read(gap);
        assert.equal(main(item).status, 'ready');
        assert.equal(item.windows.find(w => w.minutes === 20).status, 'uncertain');
      }
    });

    test('企业甲各户返回同一份整场汇总可沿用单一截止，分户相加则须核实每户起点', async () => {
      const {resolveOrderAnalysis} = await load('order-analysis');
      for (const adScope of ['room', 'account']) {
        const amount = adScope === 'room' ? 90 : 45;
        const adSamples = multi.accountIds.map(accountId => ({accountId, at, fen: amount * 100, paid: amount}));
        const aggregate = {...multi, adEligible: true, adSamples};
        const orderAnalysis = resolveOrderAnalysis(aggregate, {mode: 'ad', adScope, targetCount: 3, targetCostFen: 5000}, at);
        assert.deepEqual([orderAnalysis.count, orderAnalysis.spendFen, orderAnalysis.adAttribution.scope], [90, 9000, adScope]);
        const scope = {...aggregate, orderAnalysis};
        const activity = source(scope, [bid]);
        for (const build of [buildOperatorEpisodes, buildOperatorSequences]) {
          const read = facts => main(build({room: scope, source: activity, facts, at})[0]).status;
          assert.equal(read(ad), 'ready');
          assert.equal(read(ad.map(({firstAt, ...row}) => row)), adScope === 'room' ? 'ready' : 'uncertain');
        }
      }
    });

    test('企业甲较早的无操作对照须涵盖分户采样起点，保留恰好在起点结束的干扰边界', () => {
      const samples = ad.map(p => p.through === stamp(30) ? {...p, firstAt: stamp(29.5)} : p);
      for (const until of [stamp(29.5), stamp(29.5) + 1]) {
        const activity = source(multi, [bid]);
        activity.interference.push({at: stamp(29), until});
        for (const build of [buildOperatorEpisodes, buildOperatorSequences]) {
          const [item] = build({room: multi, source: activity, facts: samples, at});
          assert.equal(main(item).status, 'ready');
          assert.equal(main(item).before.from, stamp(50));
          assert.equal(item.baseline?.before.from, until === stamp(29.5) ? stamp(30) : undefined);
        }
      }
    });
  }
}
