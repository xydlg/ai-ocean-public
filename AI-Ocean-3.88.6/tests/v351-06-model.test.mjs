import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import test from 'node:test';
import {demoAccounts} from '../orgbravo/scripts/orgbravo-demo-data.mjs';
import {createActivityStore} from '../orgbravo/src/orgbravo/center-activity-store.mjs';
import {centerState} from '../orgbravo/src/orgbravo/client-center.mjs';
import {createKnowledgeSync} from '../orgbravo/src/orgbravo/knowledge-sync.mjs';
import {operatorNotice, readOperatorLessons} from '../orgbravo/src/orgbravo/operator-model.mjs';
import {operatorScenario} from '../orgbravo/tests/orgbravo-knowledge-operator-fixture.mjs';
import {centerRecords, minute, operatorStudy, targetId} from '../orgbravo/tests/orgbravo-learning-operator-history-fixture.mjs';

const day = 1440 * minute;
const {host: {anchorId, awemeId, roomId, name: anchorName}} = demoAccounts[0];

function archive(db, start, accountIds, samples) {
  const {record} = centerRecords(db, start);
  const {view, firstAction} = operatorStudy({start, accountIds, awemeId, anchorId, anchorName});
  const store = createActivityStore(db);
  for (const [n, cost, received] of samples) {
    let room;
    for (const [m, spend, count] of [[5, 1000, 1], [15, 3000, 3], [17, 3400, 4], [28, 5500, 8], [55, 9300, 12]]) {
      const state = view(n, m, spend * cost / 1000, count);
      [room] = state.rooms;
      room.startedAt -= 50 * minute;
      record(state);
    }
    store.remember({...room, status: 'LIVING', endedAt: null}, accountIds[0],
      {marketing: [{id: targetId, awemeId}]}, room.startedAt + minute);
    const change = {at: firstAction(n), operator: '匿名验收投手', objectType: '单元', objectId: targetId,
      title: '修改', changes: ['修改 出价: 360 -> 380']};
    const at = received ?? room.ordersAt;
    for (const id of accountIds) store.save(room, id, id === accountIds[0] ? [change] : [],
      {through: room.endedAt - 1, reconciled: at, last: at, status: 'ok', complete: true});
  }
}

test('企业乙中心归档经知识库同步到模型，晚到日志不能补票，变更本场目标后独立核验', async t => {
  const start = Date.parse('2026-12-14T09:00:00+08:00');
  const {pair, fixture} = operatorScenario(start);
  const {center, db, now, tokens} = await fixture(t, [], [[], []]);
  center.center.watch('admin', pair, pair);
  await center.center.tick();
  const connection = {url: new URL(center.url), token: tokens.admin};
  const signal = AbortSignal.timeout(15_000);
  const sync = createKnowledgeSync({connection, now, lifetime: signal, scope: randomBytes(32).toString('hex')});
  const view = await centerState(connection, signal);
  const room = view.rooms.find(row => row.roomId === roomId);
  const {through, spendFen, orderCount} = room.costBasis;
  const input = JSON.stringify({核算截止时间毫秒: through, 核算消耗分: spendFen, 核算实单数: orderCount});
  const low = 1000, high = 8000, target = 5000;
  const same = spendFen <= orderCount * target ? low : high;
  const other = same === low ? high : low;
  archive(db, start - 6 * day, pair, [[1, other], [2, other], [3, other], [4, same, room.startedAt], [7, other], [8, same]]);
  const options = {sync, view, room, signal, now, input, allowPath: true, crossAccount: false};
  const single = await readOperatorLessons({...options, target});
  assert.equal(single.rows.length, 1);
  const [row] = single.rows;
  assert.partialDeepStrictEqual(row, {等级: '稳定', 操作组数: 5, 支持数: 5,
    同条件证据: {核验完整: true, 匹配组数: 1, 独立票: 1, 支持数: 1, 反例数: 0, 等级: '仅观察'}});
  assert.match(row.用途, /仅提示复查/u);
  assert.equal(row.场景复核, undefined);
  assert.equal(row.案例.length, 2);
  assert.match(operatorNotice(single.rows), /同条件1票支持、0票反例，仅观察/u);
  assert.doesNotMatch(JSON.stringify(single.rows), /匿名验收投手|roomId|episodeId|anchorId|awemeId|accountId/u);
  const all = await readOperatorLessons({...options, target: 100_000});
  assert.partialDeepStrictEqual(all.rows[0], {同条件证据: {核验完整: true, 支持数: 5, 等级: '稳定'},
    用途: '核实本场条件后辅助判断'});
  assert.equal(single.valid(await centerState(connection, signal, 'summary'), now()), true);
});
