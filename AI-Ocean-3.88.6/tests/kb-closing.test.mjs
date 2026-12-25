import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createSessionArchive} from '../orgbravo/src/orgbravo/archive.mjs';
import {createKnowledgeRooms} from '../orgbravo/src/orgbravo/knowledge-rooms.mjs';

const minute = 60_000;
const startedAt = Date.parse('2026-12-09T20:00:00+08:00');
const stamp = m => startedAt + Math.round(m * minute);
const accountId = '51001', accountIds = [accountId], awemeId = 'closing_test';
const accounts = [{accountId, name: null, awemes: [{awemeId, name: '复盘测试'}]}];
const changes = {pause: '状态: 正常 -> 暂停', enable: '状态: 暂停 -> 正常',
  up: '出价: 45 -> 48', budget: '日预算: 800 -> 900'};
const batch = n => Array.from({length: n}, (_, i) => [0, 'pause', i]);
const rating = row => [row.strategy, row.outcome, row.risk];
const observed = ['closing', 'observed', 'neutral'];

function spend(m, before, after) {
  if (m <= 61) return Math.floor(m * before / 10);
  const origin = Math.floor(61 * before / 10);
  let from = 0, value = 0;
  for (const [i, end] of [3, 5, 10, 20, 30].entries()) {
    if (m <= 61 + end) {
      return origin + value + Math.round((after[i] - value) * (m - 61 - from) / (end - from));
    }
    from = end;
    value = after[i];
  }
  return origin + value;
}

async function engine(company) {
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {createCenterStore} = await load('center-store');
  const {createActivityStore} = await load('center-activity-store');
  const {createRoster} = await load('roster');
  const {createKnowledgeActivity} = await load('knowledge-activity');
  const {createOperatorCatalog} = await load('operator-catalog');
  const {buildOperatorSequences} = await load('operator-sequences');
  const {buildOperatorEpisodes} = await load('operator-episodes');
  const {applyClosing} = await load('operator-closing');
  const {validSequence} = await load('operator-sequence-reader');
  const {buildOperatorStrategies} = await load('operator-strategies');

  function read(t, {remaining, logs, before, after, paid = false, throughMinute, pausedMinute}) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    let at = startedAt, full;
    const now = () => at;
    const td = company === 'orgbravo';
    const end = 60 + remaining, endedAt = stamp(end);
    const live = {roomId: '61001', anchorId: '71001', awemeId, accountIds, startedAt, status: 'LIVING', endedAt: null};
    createCenterStore(db).directory(accounts, at);
    const roster = createRoster({db, now, orderNames: {[awemeId]: '测试主播'}, orderAnchorIds: {'81001': '测试主播'},
      anchorLabels: {[awemeId]: '复盘测试'}});
    const {orderBinding, label} = roster;
    const activity = createKnowledgeActivity({db});
    const store = createActivityStore(db);
    const archive = td ? createSessionArchive({db, now, orderBinding}) : createAdArchive(db);
    const library = td ? createKnowledgeRooms({db, now, orderBinding, label}) : null;
    const catalog = createOperatorCatalog({db, now, activity, roster, library});
    const marketing = batch(8).map(([, , i]) => ({id: String(200 + i), projectId: '100', awemeId}));
    store.remember(live, accountId, {standard: [], marketing, tasks: []}, stamp(1));
    const closed = {...live, status: 'END', endedAt};
    const rows = logs.map(([offset, action, object]) => ({at: stamp(60 + offset), operator: '测试投手',
      objectType: '单元', objectId: marketing[object].id, objectName: '测试单元', title: '修改', changes: [changes[action]]}));
    const last = endedAt + 5 * minute;
    store.save(closed, accountId, rows, {through: endedAt - 1, reconciled: last, last, status: 'ok', complete: true});
    function record(m, final) {
      const through = stamp(m), fen = spend(m, before, after), count = paid ? Math.floor(m) : 0;
      at = through + (final ? 15 * minute : 5000);
      const item = {...(final ? closed : live), observedAt: at};
      if (m === pausedMinute) item.status = 'PAUSE';
      if (td) {
        Object.assign(item, {partial: false, sessionSpendFen: fen, orderCount: count, ordersAt: at,
          orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
          spendByAccount: [{accountId, at, fen}], costBasis: {through, firstAt: through, spendFen: fen,
            orderCount: count, unmatchedSpendFen: 0}});
      } else {
        item.adEligible = true;
        item.adSamples = [{accountId, at: final ? at : through, fen, paid: count}];
        item.orderAnalysis = resolveOrderAnalysis(item, {mode: 'ad', adScope: 'room', targetCostFen: 200, targetCount: 80}, at);
      }
      full = {company, version: '2.0', asOf: at, accounts, rooms: [item], health: {directoryReady: true,
        directoryAt: at, ordersEnabled: td, directory: {accounts: 1, rooms: 1, awemes: 1}}};
      if (td) archive.record(full);
      else if (final) archive.record([item], at);
      (library ?? catalog).record(full);
    }
    for (let m = 29; m < end && m <= (throughMinute ?? end); m++) record(m, false);
    record(end, true);
    db.exec('PRAGMA query_only=ON');
    const [session] = td ? library.reviewSessions(full, accountIds).sessions :
      catalog.history(full, accountIds, at, {}, true).visible;
    assert.ok(session?.mature);
    const room = {...session, evidenceAt: at};
    const facts = td ? library.history(room) : room.facts;
    assert.ok(facts?.length);
    const source = activity.decisions(td ? {...room, orderBinding: orderBinding(room)} : room, new Set(accountIds), at);
    if (!td) source.interference.push(...room.interruptions);
    assert.equal(source.complete, true);
    assert.equal(source.events.length, logs.length);
    const input = {room, source, facts, at};
    return {...input, sequences: buildOperatorSequences(input), episodes: buildOperatorEpisodes(input)};
  }
  return {read, applyClosing, validSequence, buildOperatorStrategies};
}

const confirmed = {
  orgbravo: {remaining: 11.5, logs: batch(6), before: 18884, after: [3024, 3037, 3041, 3041, 3041]},
  orgalpha: {remaining: 33.2, logs: [...batch(2), [28, 'pause', 2]], before: 26663, after: [3359, 3421, 3514, 3867, 4080]},
};

for (const company of ['orgbravo', 'orgalpha']) {
  const {read, applyClosing, validSequence, buildOperatorStrategies} = await engine(company);
  test(company + ' 用户核实的下播前关停，保留五档同期读数与原编号，取消支持票', t => {
    const data = confirmed[company];
    const input = read(t, data);
    const {room, sequences, episodes, at} = input;
    const [first] = sequences;
    assert.equal((room.endedAt - first.changes.at(-1).at) / minute, data.remaining);
    assert.equal(first.windows[2].before.spendFen, data.before);
    assert.deepEqual(first.windows.map(w => w.after.spendFen), data.after);
    assert.deepEqual(rating(first), ['control', 'observed', 'neutral']);
    const original = structuredClone({sequences, episodes});
    const result = applyClosing(input);
    assert.deepEqual({sequences, episodes}, original);
    assert.deepEqual(result.sequences.map(row => row.id), sequences.map(row => row.id));
    assert.deepEqual(result.episodes.map(row => row.id), episodes.map(row => row.id));
    assert.ok(result.sequences.length && result.episodes.length);
    for (const row of result.sequences) {
      assert.deepEqual(rating(row), observed);
      assert.equal(row.closing, true);
      assert.ok(validSequence(row, room));
    }
    assert.ok(result.episodes.every(row => row.closing));
    const cards = buildOperatorStrategies({sessions: [{...room, episodes: result.sequences}], reference: null, at});
    assert.ok(cards.length && cards.every(row => row.strategy === 'closing' && !row.support && !row.against && !row.favorable));
    assert.deepEqual(applyClosing({...input, ...result}), result);
    const {facts, ...archived} = room;
    assert.deepEqual(applyClosing({room: archived, sequences, episodes}), result);
  });

  test(company + ' 单个对象临近下播后几乎停耗，单独读取和归档窗口复核一致', t => {
    const input = read(t, {remaining: 19.3, logs: batch(1), before: 24583, after: [1506, 1545, 1598, 1694, 1694]});
    const result = applyClosing(input);
    assert.deepEqual(rating(result.sequences[0]), observed);
    assert.ok(result.episodes[0].closing);
    const {room, sequences, episodes} = input;
    assert.deepEqual(applyClosing({room, sequences}), {sequences: result.sequences, episodes: []});
    assert.deepEqual(applyClosing({room, episodes}), {sequences: [], episodes: result.episodes});
  });

  test(company + ' 较早的局部暂停后持续投放并有成交，不能被临近下播的第二次暂停覆盖', t => {
    const input = read(t, {remaining: 68.2, logs: [...batch(1), [56, 'pause', 1]], paid: true,
      before: 14850, after: [6114, 7047, 10712, 20099, 37887]});
    assert.equal(input.sequences.length, 2);
    const result = applyClosing(input);
    assert.deepEqual(rating(result.sequences[0]), ['control', 'support', 'favorable']);
    assert.deepEqual(result.sequences[0], input.sequences[0]);
    assert.deepEqual(result.episodes[0], input.episodes[0]);
  });

  test(company + ' 暂停后虽有成交但主窗口进入下播前十分钟，不把延迟回传算作止损成功', t => {
    const data = read(t, {remaining: 15, logs: batch(2), before: 10000, paid: true,
      after: [1200, 2000, 4000, 8000, 12000]});
    const [row] = applyClosing(data).sequences;
    assert.ok(row.ambiguousPause && !row.closing);
    assert.deepEqual(rating(row), ['control', 'observed', 'neutral']);
  });
  test(company + ' 只有停耗或降耗且零成交，保留原策略和人工原因，不得计作成功', t => {
    for (const after of [[0, 0, 0, 0, 0], [1200, 2000, 4000, 8000, 12000]]) {
      const input = read(t, {remaining: 60, logs: batch(1), before: 10000, after});
      const reason = {code: 'stopLoss', updatedAt: input.at};
      input.episodes[0].reason = reason;
      input.sequences[0].reason = reason;
      assert.deepEqual(rating(input.sequences[0]), ['control', 'observed', 'neutral']);
      const {sequences: [row], episodes: [episode]} = applyClosing(input);
      assert.deepEqual(rating(row), ['control', 'observed', 'neutral']);
      assert.ok(row.ambiguousPause && episode.ambiguousPause);
      assert.equal(row.reason, reason);
      assert.equal(episode.reason, reason);
      assert.ok(!row.closing && !episode.closing);
    }
  });

  test(company + ' 多对象暂停后又开启、提价或加预算，排除下播收尾并保留后续调整', t => {
    for (const action of ['enable', 'up', 'budget']) {
      const input = read(t, {remaining: 29, logs: [...batch(3), [16, action, 0]],
        before: 10000, after: [1000, 1010, 1015, 1030, 1045]});
      const result = applyClosing(input);
      assert.equal(input.sequences.length, 2);
      assert.deepEqual(rating(result.sequences[0]), ['control', 'observed', 'neutral']);
      assert.ok(result.episodes[0].ambiguousPause);
      assert.deepEqual(result.sequences[1], input.sequences[1]);
      assert.deepEqual(result.episodes[1], input.episodes[1]);
    }
  });

  test(company + ' 后续耗速自行恢复，即使没有显式开启操作也排除收尾', t => {
    const input = read(t, {remaining: 29, logs: batch(3), before: 10000,
      after: [1000, 1010, 1015, 1030, 12000]});
    const result = applyClosing(input);
    assert.deepEqual(rating(result.sequences[0]), ['control', 'observed', 'neutral']);
    assert.ok(result.episodes[0].ambiguousPause);
  });

  test(company + ' 同组先停再开保留恢复策略，距下播十分钟的原始收尾规则保留', t => {
    const logs = [[0, 'pause', 0], [1, 'enable', 0]];
    const input = read(t, {remaining: 24, logs, before: 10000, after: [1200, 2000, 4000, 8000, 12000], paid: true});
    assert.equal(input.sequences[0].strategy, 'recover');
    assert.deepEqual(applyClosing(input), {sequences: input.sequences, episodes: input.episodes});
    const ending = read(t, {remaining: 10, logs: batch(1), before: 10000, after: [3000, 5000, 10000, 20000, 30000]});
    const result = applyClosing(ending);
    assert.deepEqual(rating(result.sequences[0]), observed);
    assert.ok(result.sequences[0].closing && result.episodes[0].closing);
  });

  test(company + ' 同一场暂停前后仍有持续消耗和成交，保留明确的正反结果', t => {
    for (const [after, outcome, risk] of [
      [[1500, 2500, 5000, 10000, 15000], 'support', 'favorable'],
      [[4500, 7500, 15000, 30000, 45000], 'against', 'adverse'],
    ]) {
      const input = read(t, {remaining: 21, logs: batch(2), paid: true, before: 10000, after});
      const result = applyClosing(input);
      assert.deepEqual(rating(result.sequences[0]), ['control', outcome, risk]);
      assert.deepEqual(result, {sequences: input.sequences, episodes: input.episodes});
    }
  });

  test(company + ' 直播中断或末段证据不足，不补零也不归为收尾', t => {
    const data = {remaining: 29, logs: batch(2), before: 10000, after: [1200, 1200, 1200, 1200, 1200]};
    const interrupted = read(t, {...data, pausedMinute: 68});
    const inadequate = read(t, {...data, throughMinute: 71});
    const {facts, ...archived} = inadequate.room;
    for (const input of [interrupted, {room: archived, sequences: inadequate.sequences, episodes: inadequate.episodes}]) {
      const result = applyClosing(input);
      assert.deepEqual(rating(result.sequences[0]), ['control', 'observed', 'neutral']);
      assert.ok(result.episodes[0].ambiguousPause && !result.episodes[0].closing);
    }
    const resumed = read(t, {...data, pausedMinute: 32});
    assert.deepEqual(rating(applyClosing(resumed).sequences[0]), observed);
  });

  test(company + ' 多次暂停分为两个操作组，只有一个连续决策，两类记录均标记收尾', t => {
    const input = read(t, {remaining: 24, logs: [[0, 'pause', 0], [4, 'pause', 1]],
      before: 10000, after: [1200, 1300, 1300, 1300, 1300]});
    assert.equal(input.sequences.length, 1);
    assert.equal(input.episodes.length, 2);
    const result = applyClosing(input);
    assert.deepEqual(rating(result.sequences[0]), observed);
    assert.ok(result.episodes.every(row => row.closing));
  });
}
