import assert from 'node:assert/strict';
import {createHash, randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../orgalpha/scripts/orgalpha-demo-data.mjs';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {createActivityStore} from '../orgalpha/src/orgalpha/center-activity-store.mjs';
import {callCenter, centerState} from '../orgalpha/src/orgalpha/client-center.mjs';
import {centerConnection, deviceScope} from '../orgalpha/src/orgalpha/client-config.mjs';
import {createKnowledgeActivity} from '../orgalpha/src/orgalpha/knowledge-activity.mjs';
import {createKnowledgeSync} from '../orgalpha/src/orgalpha/knowledge-sync.mjs';
import {createOperatorCatalog} from '../orgalpha/src/orgalpha/operator-catalog.mjs';
import {operatorNotice, readOperatorLessons} from '../orgalpha/src/orgalpha/operator-model.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createRoster} from '../orgalpha/src/orgalpha/roster.mjs';
import {startCenter} from '../orgalpha/src/orgalpha/server.mjs';

const minute = 60_000, day = 1440 * minute;
const openedAt = Date.parse('2026-12-14T09:00:00+08:00');
const settings = {mode: 'ad', targetCostFen: 2200, targetCount: 24};
const ids = demoAccounts.map(row => row.accountId), pair = ids.slice(0, 2);
const {host} = demoAccounts[0];

function archive(db, {accounts, health}, within) {
  let at;
  const now = () => at;
  const roster = createRoster({db, now, anchorLabels: demoAnchorLabels});
  const archive = createAdArchive(db), logs = createActivityStore(db);
  const catalog = createOperatorCatalog({db, now, roster, activity: createKnowledgeActivity({db})});
  for (const n of [19, 18, 17, 14, 13, 12, 11, 10, 7, 6, 5, 4, 3, 2]) {
    const startedAt = openedAt - n * day, endedAt = startedAt + 45 * minute;
    const rate = (n >= 13) === within ? 100 : 800;
    const improved = n !== 19 && n !== 3;
    const base = {company: 'orgalpha', roomId: String(913000 + n), anchorId: host.anchorId, awemeId: host.awemeId,
      anchorName: host.name, accountIds: pair, startedAt, adEligible: true, status: 'LIVING', endedAt: null};
    const change = {at: startedAt + 12.5 * minute, operator: '验收甲', title: '修改', objectType: '单元',
      objectId: '913501', changes: ['修改 出价: 20 -> 22']};
    logs.remember(base, pair[0], {marketing: [{id: change.objectId, awemeId: base.awemeId}]}, startedAt + minute);
    for (const m of [...Array.from({length: 23}, (_, i) => 2 * i), 45]) {
      const closed = m === 45;
      at = closed ? n === 2 ? openedAt : endedAt + 16 * minute : startedAt + m * minute;
      const paid = m <= 14 ? Math.floor(m / 5) : 2 + Math.floor((m - 14) / (improved ? 2 : 10));
      const room = {...base, observedAt: at, adSamples: pair.map((accountId, i) =>
        ({accountId, at, fen: i ? 0 : rate * m, paid: i ? 0 : paid}))};
      if (closed) {
        Object.assign(room, {status: 'END', endedAt});
        for (const [i, id] of pair.entries()) logs.save(room, id, i ? [] : [change],
          {status: 'ok', through: endedAt - 1, last: at, reconciled: at});
      }
      room.orderAnalysis = resolveOrderAnalysis(room, {...settings, adScope: 'account'}, at);
      const state = {company: 'orgalpha', asOf: at, accounts, health: {...health, directoryAt: at}, rooms: [room]};
      if (closed) {
        archive.record([room], at);
        catalog.record(state);
      } else catalog.sample(state);
    }
  }
}

test('企业甲广告归因经中心同步后，八组外的可比反例与支持优先给模型，等于开播时间的归档不补票', async () => {
  await using resources = new AsyncDisposableStack();
  const directory = await mkdtemp(join(tmpdir(), 'dd-operator-06-'));
  resources.defer(() => rm(directory, {recursive: true, force: true, maxRetries: 5}));
  const now = () => openedAt + 18 * minute;
  const sources = await startDemoSources({now, openedAt, standalone: true});
  resources.defer(sources.close);
  const token = randomBytes(32).toString('base64url');
  const devices = [{id: 'admin', accountIds: ids, tokenHash: createHash('sha256').update(token).digest('hex')}];
  const service = await startCenter({directory, port: 0, host: '127.0.0.1', now, devices, adminDeviceIds: ['admin'],
    collectionAccountIds: ids, adScope: 'account', ocean: sources.ocean, anchorLabels: demoAnchorLabels, intervalMs: 3_600_000});
  resources.defer(service.close);
  await service.center.tick();
  service.center.watch('admin', ids, ids);
  await service.center.tick();
  const connection = centerConnection(service.url, token);
  const signal = AbortSignal.timeout(15_000);
  await callCenter(connection, '/api/control', {action: 'workspace', domain: 'orderSettings',
    request: {action: 'save', ...settings}}, signal);
  await service.center.tick();
  const view = await centerState(connection, signal);
  const room = view.rooms.find(row => row.roomId === host.roomId);
  const {count, spendFen, targetCostFen} = room.orderAnalysis;
  assert.ok(count > 0 && spendFen > 0 && targetCostFen === settings.targetCostFen);
  archive(service.db, view, spendFen <= count * targetCostFen);
  const sync = createKnowledgeSync({connection, now, lifetime: signal, scope: deviceScope(connection, 'learning')});
  const result = await readOperatorLessons({sync, view, room, now, signal, crossAccount: false, input: '{}'});
  assert.equal(result.rows.length, 1);
  const [row] = result.rows;
  assert.partialDeepStrictEqual(row, {等级: '稳定', 操作组数: 13, 支持数: 11, 反例数: 2,
    同条件证据: {核验完整: true, 匹配组数: 5, 独立票: 5, 支持数: 4, 反例数: 1, 等级: '稳定'},
    用途: '核实本场条件后辅助判断'});
  assert.deepEqual(row.案例.map(item => item.结果), ['反例', '支持']);
  assert.ok(row.案例.every(item => item.同开播时段 && item.操作前状态 === item.本场核算状态));
  assert.equal(row.场景复核, undefined);
  assert.match(operatorNotice(result.rows), /同条件4票支持、1票反例，稳定/u);
  assert.doesNotMatch(JSON.stringify(result.rows), /实单|验收甲|913501|roomId|anchorId|episodeId|accountId/u);
  assert.equal(result.valid(await centerState(connection, signal, 'summary'), now()), true);
});
