import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const minute = 60_000;
const stamp = m => Date.parse('2026-12-08T08:00:00+08:00') + m * minute;
const accountId = '81201', awemeId = 'edition_32', projectId = '81301', unitId = '81302';
const accounts = [{accountId, awemes: [{awemeId}], name: null}];
const detail = {marketing: [{id: unitId, projectId, awemeId}]};
const at = stamp(110), endedAt = stamp(90);
const knowledge = {admin: true, read: true, local: true, revision: 'a'.repeat(64)};
const bid = {objectType: '项目', objectId: projectId, objectName: '同名', operator: '投手甲', title: '修改项目出价',
  at: stamp(40), changes: ['修改 项目出价: 100 -> 120']};

function point(m) {
  const through = stamp(m);
  return {firstAt: through, through, spendFen: m * 100, orderCount: m + Math.max(0, m - 41), unmatchedSpendFen: 0};
}

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createActivityStore} = await load('center-activity-store');
  const {createCenterStore} = await load('center-store');
  const {createKnowledgeActivity} = await load('knowledge-activity');
  const {buildOperatorEpisodes} = await load('operator-episodes');
  const {buildOperatorSequences} = await load('operator-sequences');
  const {gradeDecision} = await load('decision-grade');
  const {operatorEvidence, validOperatorEvidence} = await load('learning-operator-windows');
  const {validOperatorChange, validOperatorLessons} = await load('operator-reader');
  const {page} = await load('operator-results');
  const td = company === 'orgbravo';
  const identity = {roomId: '81401', binding: 'local', startedAt: stamp(0)};
  const room = {...identity, company, anchorId: '81501', awemeId, accountIds: [accountId], status: 'END',
    endedAt, availableAt: at, evidenceAt: at, observedAt: at, ordersAt: at, identified: true, complete: true,
    settled: true, mature: true, paired: point(90), sessionSpendFen: point(90).spendFen, orderCount: point(90).orderCount,
    ...(td ? {source: 'archive'} : {orderAnalysis: {source: 'ad', scope: 'room', targetCostFen: 5000, targetCount: 3}})};
  const state = {company, version: '2.0', accounts, rooms: [room], asOf: at,
    health: {knowledge, directoryReady: true, directoryAt: at, ordersEnabled: td}};
  const facts = Array.from({length: 89}, (_, i) => {
    const paired = point(i + 1), evidenceAt = paired.through + 1000;
    return {...identity, paired, evidenceAt, observedAt: evidenceAt, ordersAt: evidenceAt, status: 'LIVING', complete: true};
  });
  const readings = td ? facts : facts.map(({paired, evidenceAt}) =>
    ({through: paired.through, evidenceAt, spendFen: paired.spendFen, payments: paired.orderCount}));

  function setup(t, logs) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    createCenterStore(db).directory(accounts, room.startedAt);
    const store = createActivityStore(db), activity = createKnowledgeActivity({db});
    store.remember({...room, endedAt: null, status: 'LIVING'}, accountId, detail, stamp(1));
    store.save(room, accountId, logs, {through: endedAt - 1, last: stamp(95), reconciled: stamp(95), status: 'ok'});
    const read = () => ({room, source: activity.decisions(room, new Set(room.accountIds), at), facts: readings, at});
    const owners = rows => db.prepare('UPDATE td_activity_session SET owners=?').run(JSON.stringify(rows));
    return {read, owners};
  }

  test(company + ' 营销项目仅凭本场已核归属进入窗口、评级和复盘，缺版别仍保留相同日志和组号', t => {
    const {read, owners} = setup(t, [bid]);
    const input = read(), [sequence] = buildOperatorSequences(input);
    assert.equal(sequence.changes[0].edition, 'marketingProject');
    assert.equal(sequence.quality, 'comparable');
    assert.equal(gradeDecision(room, sequence).level, 'positive');
    assert.equal(sequence.outcome, 'support');
    const evidence = operatorEvidence({...input.source, session: room, at, facts});
    assert.equal(evidence.windows[0].status, 'ready');
    assert.ok(validOperatorEvidence(evidence, room, at));
    for (const source of ['manual', 'managed']) {
      const change = {...sequence.changes[0], source};
      assert.equal(validOperatorChange(change), false);
      assert.equal(gradeDecision(room, {...sequence, changes: [change]}).level, 'path');
      assert.equal(validOperatorEvidence({...evidence, windows: [{...evidence.windows[0], source}]}, room, at), false);
    }
    const episodes = buildOperatorEpisodes(input);
    for (const view of ['episodes', 'sequences', 'lessons', 'strategies']) {
      const request = {action: 'operatorLessons', replay: 32, view};
      const rows = ['episodes', 'lessons'].includes(view) ? episodes : [sequence];
      const result = page([{...room, episodes: rows}], null, at, request, true);
      assert.equal(result.coverage.comparable, 1);
      assert.ok(validOperatorLessons(result, request, state, at), view);
      if (view === 'lessons' || view === 'strategies') assert.match(result.rows[0].summary, /营销项目/u);
    }
    owners([[projectId, awemeId]]);
    const old = read(), [unknown] = buildOperatorSequences(old);
    assert.deepEqual(old.source.events, [{...input.source.events[0], edition: 'project'}]);
    assert.equal(unknown.id, sequence.id);
    assert.deepEqual(unknown.objects, sequence.objects);
    assert.deepEqual(unknown.changes, [{...sequence.changes[0], edition: 'project'}]);
    assert.ok(unknown.windows.every(w => w.status === 'uncertain'));
    assert.equal(unknown.outcome, 'observed');
    assert.equal(gradeDecision(room, unknown).level, 'path');
    assert.equal(operatorEvidence({...old.source, session: room, at, facts}).windows[0].status, 'unavailable');
  });

  test(company + ' 同秒同名项目逐对象判定，组内仍有待核项目时整组不评级', t => {
    const {read, owners} = setup(t, [bid, {...bid, objectId: '81303'}]);
    owners([[projectId, awemeId, 'marketingProject'], ['81303', awemeId]]);
    const [sequence] = buildOperatorSequences(read());
    assert.deepEqual(sequence.changes.map(c => c.edition), ['marketingProject', 'project']);
    assert.deepEqual(sequence.objects, [1, 2]);
    assert.equal(sequence.quality, 'observed');
    assert.equal(gradeDecision(room, sequence).level, 'path');
  });

  test(company + ' 补全版别保留原始分组、时间、对象编号、动作顺序及标注用的 ID', t => {
    const {read, owners} = setup(t, [bid, {...bid, at: stamp(44), changes: ['修改 项目出价: 120 -> 140']}]);
    const current = read();
    owners([[projectId, awemeId]]);
    const old = read();
    for (const build of [buildOperatorEpisodes, buildOperatorSequences]) {
      const original = build(old), updated = build(current);
      assert.equal(updated.length, build === buildOperatorEpisodes ? 2 : 1);
      const core = ({at, until, id, stage, objects, changes}) => ({at, until, id, stage, objects, changes});
      assert.ok(original.every(e => e.changes.every(c => c.edition === 'project')));
      assert.deepEqual(updated.map(core), original.map(e => ({...core(e),
        changes: e.changes.map(c => ({...c, edition: 'marketingProject'}))})));
    }
  });
}
