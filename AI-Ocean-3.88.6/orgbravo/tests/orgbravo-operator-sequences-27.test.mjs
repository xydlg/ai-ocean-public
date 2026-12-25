import assert from 'node:assert/strict';
import test from 'node:test';
import {createOperatorCatalog} from '../src/orgbravo/operator-catalog.mjs';
import {validOperatorLessons, validOperatorRequest} from '../src/orgbravo/operator-reader.mjs';
import {buildOperatorSequences} from '../src/orgbravo/operator-sequences.mjs';
import {episodeLedger} from './orgbravo-operator-episodes-fixture.mjs';

const startedAt = Date.parse('2026-12-16T18:00:00+08:00');
const at = m => startedAt + m * 60000;
const samples = Array.from({length: 104}, (_, i) => [i + 1, (i + 1) * 100, i + 1]);
const bid = (m, a, b) => ({at: at(m), objectType: '项目', objectId: '92', title: '修改项目出价',
  changes: ['修改 项目出价: ' + a + ' -> ' + b]});
const toggle = (m, enabled) => ({at: at(m), changes: [enabled ? '修改 操作状态: 暂停 -> 正常' : '修改 操作状态: 正常 -> 暂停']});
const ledgerFor = (t, rows, more) => episodeLedger(t, {startedAt, samples, logs: [rows, []], ...more});
const timeline = (t, rows, more) => buildOperatorSequences(ledgerFor(t, rows, more).read());

test('同一项目连续决策保留调价前已经收到的订单与对象顺序，重复入库不加票', t => {
  const all = [bid(33, 360, 380), bid(47, 380, 400), bid(59, 400, 420), bid(74, 420, 430)];
  const flat = ledgerFor(t, all);
  const neutral = flat.read();
  const viewFlat = createOperatorCatalog(flat).read({sessions: [neutral.room], asOf: neutral.at,
    request: {action: 'operatorLessons', view: 'sequences'}, admin: true});
  assert.partialDeepStrictEqual(viewFlat.rows[0], {outcome: 'observed', risk: 'neutral'});
  const ledger = ledgerFor(t, all, {finalSpendFen: 13500, finalOrders: 105, samples: samples.map(([m, spend, orders]) =>
    [m, spend + Math.max(0, m - 75) * 100, orders])});
  const {room, at: now} = ledger.read();
  const catalog = createOperatorCatalog(ledger);
  const sessions = [room];
  catalog.record(sessions, now);
  const stored = () => ledger.db.prepare('SELECT * FROM td_knowledge_operator').all();
  const first = stored();
  catalog.record(sessions, now + 1);
  assert.deepEqual(stored(), first);
  const [record] = first;
  const value = JSON.parse(record.payload);
  assert.equal(value.sequences.length, 1);
  assert.equal(value.episodes.length, 4);
  const [row] = value.sequences;
  assert.equal(row.outcome, 'against');
  assert.deepEqual(row.changes.map(item => item.at), all.map(item => item.at));
  assert.deepEqual(row.objects, [1, 1, 1, 1]);
  assert.deepEqual(row.checkpoints.map(p => [p.step, p.orders]), [[2, 14], [3, 26], [4, 41]]);
  assert.equal(row.windows[2].during.orders, 43);
  assert.doesNotMatch(record.payload, /operatorName|accountId|sequenceMeta|合成投手|targetId|parentId/u);
  const view = {company: 'orgbravo', version: '2.0', rooms: [], asOf: now,
    accounts: room.accountIds.map(accountId => ({accountId, awemes: [{awemeId: room.awemeId}]})),
    health: {directoryReady: true, directoryAt: now, ordersEnabled: true,
      knowledge: {read: true, admin: true, local: true, revision: '1'.repeat(64)}}};
  for (const name of ['sequences', 'strategies']) {
    const request = {action: 'operatorLessons', view: name};
    const page = catalog.read({sessions, reference: null, asOf: now, request, admin: true});
    const verify = x => validOperatorLessons(x, request, view, now);
    assert.equal(verify(page), true);
    assert.equal(page.total, 1);
    if (name === 'strategies') assert.partialDeepStrictEqual(page.rows[0], {against: 1, observed: 0, adverse: 1});
    else assert.partialDeepStrictEqual(page.rows[0], {outcome: 'against', risk: 'adverse'});
    const edits = name === 'strategies' ? [
      r => { r.adverse = 0; }, r => { r.evidence[0].outcome = 'support'; },
    ] : [
      r => { r.checkpoints[0].orders = 99; }, r => { r.checkpoints[0].through = at(48); },
      r => { r.windows[2].during.from++; }, r => { r.changes[1].source = 'manual'; },
      r => { r.objects.pop(); }, r => { r.outcome = 'support'; }, r => { r.operator = '未知'; },
    ];
    for (const edit of edits) {
      const copy = structuredClone(page);
      edit(copy.rows[0]);
      assert.equal(verify(copy), false, String(edit));
    }
    assert.equal(verify({...page, sources: []}), false);
  }
});

test('连续决策服从投手、来源与户组边界，不能通过相邻时间无限串联', t => {
  const group = [toggle(31, true), toggle(40, false), bid(49, 360, 380)];
  assert.deepEqual(timeline(t, group).map(x => x.objects), [[1, 1, 2]]);
  assert.equal(timeline(t, [...group, toggle(53, true)]).length, 2);
  assert.equal(timeline(t, [group[0], {...group[1], operator: '另一个投手'}]).length, 2);
  assert.equal(timeline(t, [], {logs: [[group[0]], [group[1]]]}).length, 2);
  assert.equal(timeline(t, [toggle(31, true), toggle(47, false)]).length, 2);
  assert.equal(timeline(t, [toggle(31, true)], {controls: [{at: at(32), source: 'manual', delay: 1200}]}).length, 2);
});

test('暂停、恢复和换投要区分对象，预算和出价按整套同向放量比较', t => {
  const [same] = timeline(t, [toggle(31, false), toggle(37, true)]);
  assert.equal(same.strategy, 'recover');
  const [scale] = timeline(t, [bid(31, 330, 360), {at: at(37), title: '修改', changes: ['修改 预算: 1000 -> 1500']}]);
  assert.equal(scale.strategy, 'scale');
  assert.deepEqual(scale.changes.map(c => c.action), ['bid', 'budget']);
  assert.deepEqual(scale.objects, [1, 2]);
  assert.equal(scale.outcome, 'against');
  const [reverse] = timeline(t, [bid(31, 330, 360), bid(37, 360, 330)]);
  assert.equal(reverse.strategy, 'rollback');
});

test('跨时点缺数不填零，晚一分钟以内的采样保留观察且不能投票', t => {
  const late = samples.filter(([n]) => n !== 41 && n !== 42);
  const [row] = timeline(t, [toggle(40, true)], {samples: late});
  assert.equal(row.windows[2].status, 'uncertain');
  assert.equal(row.windows[2].after.from, at(43));
  assert.equal(row.outcome, 'observed');
  assert.equal(row.quality, 'observed');
  const [none] = timeline(t, [toggle(40, true)], {samples: []});
  assert.equal(none.windows[2].during, null);
  assert.equal(none.risk, 'neutral');
  assert.equal(none.quality, 'incomplete');
});

test('决策回放与策略归纳分离筛选权限', () => {
  for (const [view, key] of [['sequences', {scope: 'personal'}], ['strategies', {roomId: '123'}],
    ['sequences', {tier: 'reference'}], ['strategies', {quality: 'comparable'}]]) {
    assert.equal(validOperatorRequest({action: 'operatorLessons', view, ...key}), false);
  }
});
