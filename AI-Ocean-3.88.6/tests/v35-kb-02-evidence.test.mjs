import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';

const start = Date.parse('2026-12-01T08:00:00+08:00');
const minute = 60_000;
const accountId = '8101', awemeId = 'kb_review';
const bid = '修改 出价: 360 -> 380';

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createCenterStore} = await load('center-store');
  const {createActivityStore} = await load('center-activity-store');
  const {createKnowledgeActivity} = await load('knowledge-activity');
  const {buildOperatorSequences} = await load('operator-sequences');
  const {buildOperatorEpisodes} = await load('operator-episodes');
  const {buildOperatorStrategies, reviewedStrategy} = await load('operator-strategies');
  const {buildOperatorLessons} = await load('operator-lessons');
  const {applyClosing} = await load('operator-closing');
  const {gradeDecision, decisionSignal} = await load('decision-grade');
  const {decisionEffects} = await load('decision-effects');
  const {decisionSummary} = await load('decision-summary');
  const {decisionSteps} = await load('decision-steps');
  const {decisionHolds} = await load('decision-holds');
  const td = company === 'orgbravo', field = td ? 'orders' : 'payments', other = td ? 'payments' : 'orders';

  function read(t, day, {roomId = String(9101 + day), anchorId = '8201', end = 150, rate = 2, moves = [bid]} = {}) {
    const startedAt = start + day * 86400000, stamp = m => startedAt + m * minute;
    const endedAt = stamp(end), at = stamp(end + 15), pivot = 61 + (moves.length - 1) * 2;
    const point = m => ({firstAt: stamp(m), through: stamp(m), spendFen: m * 100,
      orderCount: Math.min(m, pivot) + rate * Math.max(m - pivot, 0), unmatchedSpendFen: 0});
    const id = {roomId, startedAt, binding: 'kb_local'};
    const final = point(end);
    const room = {...id, company, anchorId, awemeId, accountIds: [accountId], status: 'END',
      endedAt, observedAt: at, evidenceAt: at, availableAt: at, mature: true, complete: true, identified: true,
      ...(td ? {source: 'archive', ordersAt: at, paired: final, sessionSpendFen: final.spendFen, orderCount: final.orderCount}
        : {adEligible: true, orderAnalysis: {source: 'ad', scope: 'room', targetCostFen: 200, targetCount: 80,
          from: startedAt, through: endedAt, covered: 1, total: 1, spendFen: final.spendFen, count: final.orderCount}})};
    const facts = Array.from({length: end - 1}, (_, i) => {
      const paired = point(i + 1), evidenceAt = paired.through + 5000;
      return td ? {...id, paired, status: 'LIVING', complete: true, observedAt: evidenceAt, ordersAt: evidenceAt, evidenceAt}
        : {...id, through: paired.through, spendFen: paired.spendFen, payments: paired.orderCount, evidenceAt};
    });
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    createCenterStore(db).directory([{accountId, name: null, awemes: [{awemeId}]}], startedAt);
    const store = createActivityStore(db);
    store.remember({...room, status: 'LIVING', endedAt: null}, accountId,
      {marketing: [{id: '91', projectId: '90', awemeId}], standard: [], tasks: []}, stamp(1));
    store.save(room, accountId, moves.map((change, i) => ({objectType: '单元', objectId: '91', objectName: '单元甲',
      operator: '投手甲', title: '修改', at: stamp(60 + 2 * i), changes: [change]})),
    {through: endedAt - 1, reconciled: stamp(end + 5), last: stamp(end + 5), status: 'ok'});
    db.exec('PRAGMA query_only=ON');
    const source = createKnowledgeActivity({db}).decisions(room, new Set(room.accountIds), at);
    const input = {room, facts, source, at};
    const {sequences: episodes} = applyClosing({...input, sequences: buildOperatorSequences(input)});
    assert.equal(episodes.length, 1);
    assert.equal(episodes[0].quality, 'comparable');
    return {...input, episodes, episode: episodes[0]};
  }

  test(company + ' 缺读数与重复窗口不产生信号，实测零转化保留为反例', t => {
    const input = read(t, 0, {rate: 0});
    const {room, episode} = input;
    const grade = gradeDecision(room, episode);
    assert.equal(grade.level, 'negative');
    assert.match(decisionEffects(room, episode, grade).text, /10→0.*成本不可比/u);
    const {windows, primary} = episode;
    const signal = rows => decisionSignal('scale', rows, primary);
    assert.equal(signal(windows), 'adverse');
    assert.equal(signal(buildOperatorEpisodes(input)[0].windows), 'adverse');
    for (const [minutes, part, patch] of [[10, 'after', {[field]: null}], [20, 'after', {spendFen: undefined}],
      [10, 'before', {[other]: 0}], [10, 'during', {[field]: null}], [10, 'after', {through: episode.until + minute}]]) {
      const invalid = structuredClone(windows);
      Object.assign(invalid.find(w => w.minutes === minutes)[part], patch);
      assert.equal(signal(invalid), 'neutral');
      assert.equal(gradeDecision(room, {...episode, windows: invalid}).level, 'path');
    }
    assert.equal(signal([...windows, windows.find(w => w.minutes === primary)]), 'neutral');
    const missing = structuredClone(windows);
    delete missing.find(w => w.minutes === primary).during;
    assert.equal(signal(missing), 'neutral');
  });

  test(company + ' 同一房间归属冲突须在按主播拆分前排除，重复扫描与同日操作不增票', t => {
    const one = read(t, 0), two = read(t, 1), otherHost = read(t, 2, {roomId: one.room.roomId, anchorId: '8202'});
    const sameDay = read(t, 0.25, {roomId: '9199'});
    const sessions = list => list.map(({room, episodes}) => ({...room, episodes}));
    const cards = list => buildOperatorStrategies({sessions: sessions(list), at: otherHost.at});
    assert.match(cards([one, two])[0].summary, /改善提示｜2｜2｜0｜1/u);
    assert.deepEqual(cards([one, one, two]), cards([one, two]));
    assert.doesNotMatch(cards([one, sameDay])[0].summary, /场景复核/u);
    for (const row of cards([one, two, otherHost])) assert.doesNotMatch(row.summary, /场景复核/u);
    const otherAction = read(t, 2, {roomId: one.room.roomId, anchorId: '8202', moves: ['修改 出价: 380 -> 360']});
    for (const row of cards([one, two, otherAction])) assert.doesNotMatch(row.summary, /场景复核/u);
    const future = {...otherAction, room: {...otherAction.room, availableAt: otherHost.at + 1}};
    assert.deepEqual(cards([one, two, future]), cards([one, two]));
  });

  test(company + ' 精确策略和单项经验均按可见场次先排除归属冲突，再归组计票', t => {
    const a = read(t, 0), b = read(t, 1), conflict = read(t, 2, {roomId: a.room.roomId, anchorId: '8202'});
    const at = conflict.at;
    for (const build of [buildOperatorStrategies, buildOperatorLessons]) {
      const make = input => ({...input.room, episodes: build === buildOperatorStrategies ?
        input.episodes : buildOperatorEpisodes(input)});
      const [first, second, other] = [a, b, conflict].map(make);
      const select = sessions => build({sessions, at});
      assert.equal(select([first, second])[0].support, 2);
      assert.deepEqual(select([first, second, other]), select([second]));
      assert.deepEqual(select([other, second, first]), select([second]));
      assert.deepEqual(select([first, second, {...other, availableAt: at + 1}]), select([first, second]));
    }
  });

  test(company + ' 暂停又恢复的对照跨收尾只记录过程，精确策略不再加票', t => {
    const run = end => {
      const {room, episode, episodes, at} = read(t, 0, {moves: ['状态: 正常 -> 暂停', '状态: 暂停 -> 正常'], end});
      const current = reviewedStrategy(room, episode);
      const [card] = buildOperatorStrategies({sessions: [{...room, episodes}], at});
      return [current.outcome, card.support, card.observed];
    };
    assert.deepEqual(run(83), ['support', 1, 0]);
    assert.deepEqual(run(75), ['observed', 0, 1]);
  });

  test(company + ' 含暂停的组合主窗跨入收尾后不评价方向', t => {
    const {room, episode} = read(t, 0, {moves: ['状态: 正常 -> 暂停', '状态: 暂停 -> 正常'], end: 75});
    assert.equal(episode.strategy, 'recover');
    const grade = gradeDecision(room, episode);
    assert.equal(decisionEffects(room, episode, grade).kind, 'uncertain');
    assert.match(decisionSummary(room, [{episode, grade}], ''), /收尾/u);
    assert.equal(grade.level, 'closing');
    assert.deepEqual(grade.signals.windows, []);
    const boundary = read(t, 1, {moves: ['状态: 正常 -> 暂停', '状态: 暂停 -> 正常'], end: 83});
    assert.equal(gradeDecision(boundary.room, boundary.episode).level, 'positive');
  });

  test(company + ' 异企记录、口径错误和缺少操作依据时不沿用原评分', t => {
    const input = read(t, 0);
    const {room, episode} = input, grade = gradeDecision(room, episode);
    const foreign = {...episode, company: td ? 'orgalpha' : 'orgbravo'};
    const scope = td ? {ordersPartial: true} : {orderAnalysis: {...room.orderAnalysis, scope: 'account'}};
    const change = episode.changes[0];
    for (const [scene, row] of [[room, foreign], [{...room, ...scope}, episode],
      [room, {...episode, changes: [{...change, source: null}]}],
      [room, {...episode, changes: [{...change, at: episode.until}]}]]) {
      assert.equal(gradeDecision(scene, row).level, 'path');
      assert.equal(decisionEffects(scene, row, grade).kind, 'uncertain');
      assert.doesNotMatch(decisionSummary(scene, [{episode: row, grade}], ''), /单组支持/u);
    }
    assert.deepEqual(decisionSteps({...input, episode: foreign}), []);
    assert.deepEqual(decisionHolds({...input, episodes: [foreign]}), []);
  });

  test(company + ' 旧评分快照不能覆盖订正和相反读数，重复记录只展示一次', t => {
    const {room, episode} = read(t, 0);
    const grade = gradeDecision(room, episode);
    assert.equal(grade.level, 'positive');
    const row = {episode, grade};
    const summary = decisionSummary(room, [row], '');
    assert.match(summary, /单组支持/u);
    assert.equal(decisionSummary(room, [row, structuredClone(row)], ''), summary);
    const failed = read(t, 0, {rate: 0}).episode;
    assert.equal(gradeDecision(room, failed).level, 'negative');
    assert.doesNotMatch(decisionSummary(room, [{episode: failed, grade}], ''), /单组支持/u);
    assert.doesNotMatch(decisionSummary({...room, receiptCorrected: true}, [row], ''), /单组支持/u);
  });

  test(company + ' 旧快照不接纳超过操作期间总量或混用口径的检查点', t => {
    const {room, episode, at} = read(t, 0, {moves: [bid, '修改 日预算: 500 -> 600']});
    const main = episode.windows.find(w => w.minutes === episode.primary);
    const readSteps = episode => decisionSteps({room, episode, at});
    assert.equal(readSteps(episode)[1].status, 'checkpoint');
    for (const patch of [{[field]: main.during[field] + 1}, {spendFen: main.during.spendFen + 1}, {[other]: 0}]) {
      const invalid = {...episode, checkpoints: [{...episode.checkpoints[0], ...patch}]};
      assert.equal(readSteps(invalid)[1].checkpoint, null);
      assert.doesNotMatch(decisionSummary(room, [{episode: invalid, grade: gradeDecision(room, invalid)}], ''), /累计新增/u);
    }
    const duplicate = {...episode, checkpoints: [...episode.checkpoints, {...episode.checkpoints[0], [field]: 0}]};
    assert.equal(readSteps(duplicate)[1].checkpoint, null);
    assert.doesNotMatch(decisionSummary(room, [{episode: duplicate, grade: gradeDecision(room, duplicate)}], ''), /累计新增/u);
  });

  test(company + ' 未到可用时间的整场证据不用于未操作时段对照', t => {
    const input = read(t, 0);
    assert.equal(decisionHolds(input).length, 2);
    const room = {...input.room, availableAt: input.at + 1};
    assert.deepEqual(decisionHolds({...input, room}), []);
    assert.deepEqual(decisionHolds({...input, room, at: room.availableAt}), decisionHolds(input));
  });
}
