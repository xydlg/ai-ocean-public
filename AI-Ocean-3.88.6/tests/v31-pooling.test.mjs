import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {beijingDay, beijingMidnight} from '../orgbravo/src/simple/today-live-rooms-time.mjs';
import {createSessionArchive} from '../orgbravo/src/orgbravo/archive.mjs';
import {createKnowledgeRooms} from '../orgbravo/src/orgbravo/knowledge-rooms.mjs';
import {createExperienceLibrary} from '../orgbravo/src/orgbravo/experience-library.mjs';
import {buildOperatorSequences} from '../orgbravo/src/orgbravo/operator-sequences.mjs';
import {buildOperatorStrategies} from '../orgbravo/src/orgbravo/operator-strategies.mjs';
import {episodeSession} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const start = Date.parse('2026-12-01T09:00:00+08:00'), minute = 60_000, day = 1440 * minute;
const bid = '出价: 45 -> 48', budget = '日预算: 800 -> 900';
const accounts = [1, 2].map(i => ({accountId: String(7810010 + i), name: null,
  awemes: [{awemeId: 'pool_anchor_' + i, name: '测试主播' + i}]}));
const ids = accounts.map(account => account.accountId);
const prefix = '场景复核｜中段｜放量｜已有转化｜';
const suffix = (row, expected) => {
  assert.equal(row.summary.split('场景复核｜').length, expected ? 2 : 1);
  if (expected) assert.ok(row.summary.endsWith(' ' + prefix + expected), row.summary);
  assert.ok(row.summary.length <= 1024);
  assert.doesNotMatch(row.summary, /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]|pool_anchor_|测试|\d{7}|anchorId|accountId|roomId/u);
};

async function history(t, company) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createCenterStore} = await load('center-store');
  const {createActivityStore} = await load('center-activity-store');
  const {createKnowledgeActivity} = await load('knowledge-activity');
  const {createRoster} = await load('roster');
  const {createOperatorCatalog} = await load('operator-catalog');
  const {validOperatorLessons} = await load('operator-reader');
  const td = company === 'orgbravo';
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = start, index = 0, nextDay;
  const now = () => at;
  createCenterStore(db).directory(accounts, at);
  const store = createActivityStore(db);
  const roster = createRoster({db, now, orderNames: {pool_anchor_1: '甲', pool_anchor_2: '乙'},
    orderAnchorIds: {'91201': '甲', '91202': '乙'}, anchorLabels: {}});
  const context = {db, now, roster, activity: createKnowledgeActivity({db})};
  const archive = td ? createSessionArchive({db, now, orderBinding: roster.orderBinding}) : createAdArchive(db);
  const library = td && createKnowledgeRooms({db, now, orderBinding: roster.orderBinding, label: roster.label});
  const catalog = td ? createExperienceLibrary({...context, library}) : createOperatorCatalog(context);

  function view(rooms) {
    return {company, version: '2.0', asOf: at, accounts, rooms, health: {ordersEnabled: td, directoryReady: true,
      directoryAt: at, directory: {accounts: 2, rooms: 2, awemes: 2},
      knowledge: {admin: false, local: false, read: true, revision: 'a'.repeat(64)}}};
  }

  function report(room, m, positive, targetCount) {
    const through = room.startedAt + minute * m;
    const fen = 150 * m, count = Math.min(41, m) + (positive ? 2 * Math.max(0, m - 41) : 0);
    const [accountId] = room.accountIds;
    if (td) return {...room, observedAt: at, ordersAt: at, partial: false, orderCount: count,
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      sessionSpendFen: fen, spendByAccount: [{accountId, at, fen}],
      costBasis: {firstAt: through, through, spendFen: fen, orderCount: count, unmatchedSpendFen: 0}};
    const item = {...room, adEligible: true, observedAt: at, adSamples: [{accountId, at: room.endedAt ? at : through, fen, paid: count}]};
    const settings = {mode: 'ad', adScope: 'room', targetCostFen: 200, targetCount};
    return {...item, orderAnalysis: resolveOrderAnalysis(item, settings, at)};
  }

  function live(startedAt, anchor) {
    return {company, startedAt, endedAt: null, status: 'LIVING', accountIds: [ids[anchor]],
      roomId: String(8320000 + ++index), anchorId: String(9310000 + anchor), awemeId: accounts[anchor].awemes[0].awemeId};
  }

  function close(startedAt, anchor, change, positive, targetCount = 80) {
    const room = live(startedAt, anchor), [accountId] = room.accountIds;
    const endedAt = startedAt + 100 * minute, last = endedAt + 5 * minute;
    const closed = {...room, status: 'END', endedAt};
    const marketing = [{id: '91', projectId: '90', awemeId: room.awemeId}];
    store.remember(room, accountId, {standard: [], marketing, tasks: []}, startedAt + minute);
    store.save(closed, accountId, [{at: startedAt + 40 * minute, operator: '测试投手', objectType: '单元',
      objectId: '91', objectName: '测试广告', title: '修改', changes: [change]}],
    {through: endedAt - 1, reconciled: last, last, status: 'ok', complete: true});
    for (let m = 28; m <= 52; m++) {
      at = startedAt + m * minute + 5000;
      const full = view([report(room, m, positive, targetCount)]);
      if (td) archive.record(full);
      (td ? library : catalog).record(full);
    }
    at = endedAt + 15 * minute;
    const full = view([report(closed, 100, positive, targetCount)]);
    if (td) archive.record(full);
    else archive.record(full.rooms, at);
    (td ? library : catalog).record(full);
    nextDay = beijingMidnight(beijingDay(at)) + day;
    return {roomId: room.roomId, availableAt: at};
  }

  function read({allowed = ids, referenceAt, scope, referenceId, targetCount = 80, ...filters} = {}) {
    const current = referenceAt && live(referenceAt, 0);
    at = Math.max(at, nextDay, current ? current.startedAt + 41 * minute : 0);
    const full = view(current ? [report(current, Math.floor((at - referenceAt) / minute), true, targetCount)] : []);
    const id = referenceId ?? current?.roomId;
    const request = {action: 'operatorLessons', view: 'strategies', ...(id && {referenceRoomId: id}),
      ...(scope && {scope}), ...filters};
    const page = td ? catalog.operatorLessons(full, allowed, false, request) :
      catalog.read({full, accountIds: allowed, request, admin: false});
    const authorized = {...full, accounts: accounts.filter(a => allowed.includes(a.accountId))};
    assert.equal(validOperatorLessons(JSON.parse(JSON.stringify(page)), request, authorized, at), true);
    return page;
  }

  return {close, read, seal() {
    db.exec('PRAGMA query_only=ON');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  }};
}

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 跨路径风险独立于精确策略，限定权限、目标与开播前已到证据，原版客户端可读', async t => {
    const h = await history(t, company);
    const first = h.close(start, 0, bid, false);
    const second = h.close(start + day, 1, budget, false);
    h.seal();
    const all = h.read();
    assert.equal(all.total, 2);
    for (const row of all.rows) {
      assert.deepEqual([row.tier, row.scope, row.against, row.support], ['single', 'personal', 1, 0]);
      suffix(row, '风险提示｜2｜0｜2｜2');
    }
    const referenceAt = start + 2 * day;
    const shared = h.read({referenceAt});
    assert.deepEqual(shared.sources.map(s => s.roomId), [first.roomId]);
    assert.equal(shared.rows.length, 1);
    suffix(shared.rows[0], '风险提示｜2｜0｜2｜2');
    assert.ok(!JSON.stringify(shared).includes(second.roomId));
    for (const opts of [{scope: 'personal', referenceAt}, {allowed: ids.slice(0, 1), referenceAt},
      {referenceAt: second.availableAt}, {referenceAt: second.availableAt - 1}]) {
      const {rows} = h.read(opts);
      assert.equal(rows.length, 1);
      suffix(rows[0], '');
      assert.doesNotMatch(rows[0].summary, /团队|其他主播/u);
    }
    assert.equal(h.read({referenceId: first.roomId}).total, 0);
    if (company === 'orgalpha') assert.equal(h.read({referenceAt, targetCount: 99}).total, 0);
  });

  test(company + ' 同日多路径不增票，个人、团队各自分级，精确策略仍按原规则判级', async t => {
    const h = await history(t, company);
    h.close(start, 0, bid, false);
    h.close(start + 180 * minute, 0, budget, false);
    for (const row of h.read().rows) suffix(row, '');
    h.close(start + day, 0, bid, false);
    h.close(start + 2 * day, 1, budget, false);
    h.seal();
    const own = h.read({scope: 'personal', referenceAt: start + 3 * day});
    assert.equal(own.rows.length, 2);
    for (const row of own.rows) suffix(row, '风险提示｜2｜0｜2｜1');
    assert.equal(own.rows.find(row => row.kind === 'bidUp').tier, 'disputed');
    const shared = h.read({referenceAt: start + 3 * day});
    assert.equal(shared.rows.length, 3);
    for (const row of shared.rows) suffix(row, '风险复现｜3｜0｜3｜2');
    assert.equal(h.read({scope: 'team'}).rows.length, 1);
  });

  test(company + ' 改善、反向与同日冲突分别处理，翻页和筛选不改变场景分级', async t => {
    const h = await history(t, company);
    h.close(start, 0, bid, true);
    h.close(start + day, 0, budget, true);
    for (const row of h.read().rows) suffix(row, '改善提示｜2｜2｜0｜1');
    h.close(start + 2 * day, 0, bid, true);
    for (const opts of [{limit: 1}, {limit: 1, offset: 1}, {kind: 'budgetUp'}, {kind: 'bidUp'}]) {
      const {rows} = h.read(opts);
      assert.equal(rows.length, 1);
      suffix(rows[0], '改善复现｜3｜3｜0｜1');
    }
    h.close(start + 3 * day, 0, budget, false);
    h.close(start + 3 * day + 180 * minute, 0, bid, true);
    h.seal();
    for (const row of h.read().rows) suffix(row, '存在分歧｜3｜3｜0｜1');
  });
}

test('各阶段、策略和前态分别归纳，后到证据、异企和过期样本不能补票', t => {
  const pause = '状态: 正常 -> 暂停', enable = '状态: 暂停 -> 正常', down = '出价: 48 -> 45';
  const variants = [
    [20, '开场｜放量｜无消耗', [enable], 0, 0],
    [40, '中段｜放量｜消耗无转化', [bid], 2000, 0],
    [125, '尾段｜控耗｜已有转化', [down], 2000, 2],
    [40, '中段｜切换｜已有转化', [pause, enable], 2000, 2, true],
    [40, '中段｜恢复｜已有转化', [pause, enable], 2000, 2],
    [40, '中段｜回调｜已有转化', [bid, down], 2000, 2],
    [40, '中段｜试投｜已有转化', [enable, pause], 2000, 2],
  ];
  let index = 0;
  for (const [m, scene, changes, spend, count, switchObject] of variants) {
    const sessions = [0, 1].map(i => {
      const startedAt = start + i * day, pivot = m + (changes.length === 1 ? 1 : 6);
      const logs = changes.map((change, step) => ({at: startedAt + (m + 5 * step) * minute, changes: [change],
        ...(step && switchObject && {objectType: '项目', objectId: '92'})}));
      const input = episodeSession(t, {startedAt, endedMinutes: m + 60, roomId: String(8300000 + ++index), logs: [logs, []],
        samples: [[m - 11, 0, 0], [m - 1, spend, count], [pivot, spend + 300, count], [pivot + 10, spend + 1800, count + 3]]});
      return {...input.room, episodes: buildOperatorSequences(input)};
    });
    const [first, second] = sessions;
    const at = second.evidenceAt;
    const [card] = buildOperatorStrategies({sessions, at});
    assert.ok(card.summary.endsWith(' 场景复核｜' + scene + '｜改善提示｜2｜2｜0｜1'), card.summary);
    assert.deepEqual([card.tier, card.support], ['emerging', 2]);
    for (const other of [{...second, company: 'orgalpha'}, {...second, evidenceAt: at + 1},
      {...second, availableAt: at + 1}, {...second, recheckedAt: at + 1}]) {
      assert.deepEqual(buildOperatorStrategies({sessions: [first, other], at}), buildOperatorStrategies({sessions: [first], at}));
    }
    const [expired] = buildOperatorStrategies({sessions, at: at + 61 * day});
    suffix(expired, '');
    assert.deepEqual(buildOperatorStrategies({sessions, reference: first, personalOnly: false, at}), []);
  }
});
