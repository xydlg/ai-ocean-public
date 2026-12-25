import assert from 'node:assert/strict';
import test from 'node:test';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {createOperatorCatalog} from '../src/orgbravo/operator-catalog.mjs';
import {buildOperatorEpisodes} from '../src/orgbravo/operator-episodes.mjs';
import {operatorKind, validOperatorLessons} from '../src/orgbravo/operator-reader.mjs';
import {episodeLedger} from './orgbravo-operator-episodes-fixture.mjs';

const minute = 60_000;
const startedAt = Date.parse('2024-04-10T09:00:00+08:00');
const stamp = m => startedAt + m * minute;
const at = seconds => stamp(40) + seconds * 1000;
const samples = Array.from({length: 104}, (_, i) => [i + 1, (i + 1) * 100, i + 1]);
const bid = (seconds, from, to) => ({at: at(seconds), objectType: '项目', objectId: '92',
  title: '修改项目出价', changes: ['修改 项目出价: ' + from + ' -> ' + to]});
const first = bid(0, 200, 220), second = bid(390, 220, 240);
const statuses = row => row.windows.map(w => w.status);
const ledgerOf = (t, options) => episodeLedger(t, {startedAt, samples, ...options});
const build = (data, from) => buildOperatorEpisodes({...data, room: {...data.room, operatorCorrectionFrom: from}});

function readPage(ledger, {room, at}, viewName = 'episodes') {
  const catalog = createOperatorCatalog(ledger);
  ledger.db.exec('PRAGMA query_only=ON');
  const request = {action: 'operatorLessons', view: viewName};
  const page = catalog.read({sessions: [room], reference: null, asOf: at, request, admin: true});
  const view = {company: 'orgbravo', version: '2.0', rooms: [], asOf: at,
    accounts: room.accountIds.map(accountId => ({accountId, awemes: [{awemeId: room.awemeId}]})),
    health: {directoryReady: true, directoryAt: at, ordersEnabled: true,
      knowledge: {read: true, admin: true, local: true, revision: '1'.repeat(64)}}};
  const verify = value => validOperatorLessons(value, request, view, at);
  assert.equal(verify(JSON.parse(JSON.stringify(page))), true);
  assert.doesNotMatch(JSON.stringify(page), /operatorCorrectionFrom|targetId|objectId|合成投手|requestHash/u);
  function reject(mutate) {
    const copy = structuredClone(page);
    mutate(copy.rows[0], copy.coverage, copy.rows);
    assert.equal(verify(copy), false, String(mutate));
  }
  return {...page, reject};
}

test('同项目 09:40:00 和 09:46:30 两次提价共用首笔前、末笔后的窗口，桌面逐笔核对金额衔接', t => {
  const ledger = ledgerOf(t, {logs: [[first, second], []]});
  const data = ledger.read(), original = structuredClone(data);
  const [row] = buildOperatorEpisodes(data);
  assert.deepEqual(data, original);
  assert.deepEqual([row.at, row.until, operatorKind(row)], [at(0), at(391), 'bidUp']);
  assert.deepEqual(row.changes.map(c => [c.previous, c.next]), [[20000, 22000], [22000, 24000]]);
  assert.deepEqual(statuses(row), Array(5).fill('ready'));
  assert.deepEqual(row.windows[2], {minutes: 10, status: 'ready',
    before: {from: stamp(29), through: stamp(39), spendFen: 1000, orders: 10},
    after: {from: stamp(47), through: stamp(57), spendFen: 1000, orders: 10}});
  const {rows, coverage, reject} = readPage(ledger, data);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, row.id);
  assert.partialDeepStrictEqual(coverage, {episodes: 1, actions: 2, comparable: 1});
  reject(row => { row.changes[1].previous++; });
  reject(row => { row.changes[1].edition = 'marketing'; });
  reject(row => { row.changes[1].source = 'manual'; });
  reject(row => { row.at = row.changes[0].at = at(-42); });
});

test('同向连续调整相隔最多七分钟、整组最多十分钟，异户、断价、反向或超时不得扩组', t => {
  const chain = [first, bid(420, 220, 240), bid(600, 240, 410), bid(601, 410, 420)];
  const rows = buildOperatorEpisodes(ledgerOf(t, {logs: [chain, []]}).read());
  assert.deepEqual(rows.map(row => row.changes.length), [3, 1]);
  assert.ok(rows.every(row => row.windows.every(w => w.status === 'interference')));
  for (const logs of [[[first], [second]], [[first, bid(390, 225, 240)], []],
    [[first, bid(390, 220, 200)], []], [[first, bid(421, 220, 240)], []]]) {
    const pair = buildOperatorEpisodes(ledgerOf(t, {logs}).read());
    assert.deepEqual(pair.map(x => x.changes.length), [1, 1]);
    assert.ok(pair.every(x => x.windows[2].status === 'interference'));
  }
});

test('两次调价之间的未知动作、直播暂停和其他来源均保留干扰，不能当成同组动作豁免', t => {
  const logs = [[first, second], []];
  for (const options of [
    {logs: [logs[0], [{at: at(140), operator: '系统'}]]},
    {logs, samples: samples.map(row => row[0] === 43 ? [43, null, null, 'PAUSE'] : row)},
    {logs, controls: [{at: at(140), source: 'manual', delay: 1100}]},
  ]) {
    const rows = buildOperatorEpisodes(ledgerOf(t, options).read());
    assert.equal(rows[0].changes.length, 2);
    assert.ok(rows.every(row => row.windows.every(w => w.status === 'interference')));
  }
});

test('提价七秒后加预算保留组合方向，约二十四分钟后的再加预算单列，只有长窗互相干扰', t => {
  const budget = (seconds, from, to) => ({...first, at: at(seconds), title: '修改项目预算',
    changes: ['修改前 ' + from, '修改后 ' + to]});
  const ledger = ledgerOf(t, {logs: [[bid(0, 190, 200), budget(7, 500000, 1000000), budget(1431, 1000000, 3000000)], []]});
  const {rows, coverage, reject} = readPage(ledger, ledger.read());
  assert.deepEqual(rows.map(row => [row.kind, row.changes.length]), [['budgetUp', 1], ['mixed', 2]]);
  assert.deepEqual(rows[1].changes.map(row => row.next), [20000, 100000000]);
  assert.equal(rows[1].until, at(8));
  assert.equal(coverage.comparable, 2);
  for (const row of rows) assert.deepEqual(statuses(row), ['ready', 'ready', 'ready', 'interference', 'interference']);
  reject((row, coverage) => { row.windows[3].status = 'ready'; coverage.windows[20]++; });
  reject((row, coverage, rows) => { rows[1].jointDirection = 'up'; });
});

test('连续调价后紧接同向预算调整时使用最后一次预算核实时间，反向调整不延长连续组', t => {
  const raised = [first, second], reduced = [bid(0, 240, 220), bid(390, 220, 200)];
  for (const [prices, amount] of [[raised, 600], [reduced, 400]]) {
    const finish = target => ({...first, at: at(397), title: '修改项目预算', changes: ['修改前 500', '修改后 ' + target]});
    const logs = [[...prices, finish(amount)], []];
    const ledger = ledgerOf(t, {logs});
    const {rows: [row], coverage} = readPage(ledger, ledger.read());
    assert.partialDeepStrictEqual(coverage, {actions: 3, episodes: 1, comparable: 1});
    assert.equal(row.kind, 'mixed');
    assert.equal(row.until, at(398));
    assert.equal(row.windows[2].after.from, stamp(47));
    const opposite = ledgerOf(t, {logs: [[...prices, finish(1000 - amount)], []]});
    const pair = buildOperatorEpisodes(opposite.read());
    assert.deepEqual(pair.map(item => item.changes.length), [2, 1]);
    assert.ok(pair.every(item => item.windows[2].status === 'interference'));
  }
});

test('客户端仅接受有明确同向标记的混合归纳投票，拒绝字段误用、伪造等级和票数', t => {
  const budget = next => ({...first, at: at(7), title: '修改项目预算', changes: ['修改前 500', '修改后 ' + next]});
  for (const [direction, price, amount] of [['up', first, 600], ['down', bid(0, 220, 200), 240]]) {
    const ledger = ledgerOf(t, {logs: [[price, budget(amount)], []],
      samples: samples.map(([m, spend, orders]) => [m, spend + Math.max(0, m - 41) * 100, orders])});
    const {rows: [row], reject} = readPage(ledger, ledger.read(), 'lessons');
    assert.partialDeepStrictEqual(row, {kind: 'mixed', jointDirection: direction, actions: 2,
      episodes: 1, tier: 'single', observed: 0});
    assert.deepEqual([row.support, row.against], [0, 1]);
    reject(row => { delete row.jointDirection; });
    for (const value of [null, undefined, 'both', true, 1]) reject(row => { row.jointDirection = value; });
    reject(row => { row.kind = 'bidUp'; });
    reject((row, coverage) => { row.actions = coverage.actions = 1; });
    reject(row => { row.tier = 'reference'; });
    reject(row => { row.support++; });
    reject(row => { row.evidence[0].outcome = 'observed'; });
    reject(row => { row.direction = direction; });
  }
  const ledger = ledgerOf(t, {logs: [[first, budget(400)], []]});
  const {rows: [row], reject} = readPage(ledger, ledger.read(), 'lessons');
  assert.partialDeepStrictEqual(row, {kind: 'mixed', tier: 'observation', support: 0, against: 0, observed: 1});
  assert.equal(Object.hasOwn(row, 'jointDirection'), false);
  reject(row => {
    Object.assign(row, {observed: 0, support: 1, tier: 'single'});
    row.evidence[0].outcome = 'support';
  });
});

test('联调按同一底价核到分，拒绝伪造增幅或金额，未证实任务归属保留同秒干扰', t => {
  const entry = {objectType: '项目', objectId: '92', title: '修改定向调控任务: 93(31以上)',
    changes: ['修改 出价: 230.00 -> 214.00', '修改 出价增幅: 15% -> 7%']};
  const ledger = ledgerOf(t, {logs: [[entry], []]});
  const {rows, reject} = readPage(ledger, ledger.read());
  assert.equal(rows[0].quality, 'comparable');
  assert.equal(rows[0].changes.length, 1);
  reject(row => { row.changes[0].next++; });
  reject(row => { row.changes[0].rateBefore = 14; });
  reject(row => { delete row.changes[0].rateAfter; });
  for (const patch of [{title: '修改定向调控任务: 94(31以上)'},
    {changes: [...entry.changes, '修改 年龄: 24-30 -> 31以上']}]) {
    const unknown = ledgerOf(t, {logs: [[{...entry, ...patch}], []]}).read();
    assert.equal(unknown.source.interference.length, 1);
    assert.deepEqual(statuses(buildOperatorEpisodes(unknown)[0]), Array(5).fill('interference'));
  }
});

test('仅凭同户历史快照确认对象时保留操作路径，禁止比较、基线和伪造的本场核实标记', t => {
  const logs = [[bid(2100, 200, 220)], []];
  const confirmed = ledgerOf(t, {logs});
  const original = readPage(confirmed, confirmed.read());
  const [clean] = original.rows;
  assert.equal(clean.baseline.minutes, 10);
  assert.equal(Object.hasOwn(clean, 'ownerEvidence'), false);
  original.reject(row => { row.ownerEvidence = 'historical'; });

  const ledger = ledgerOf(t, {logs}), {db} = ledger;
  const {room} = ledger.read(), [accountId] = room.accountIds;
  db.prepare("UPDATE td_activity_session SET owners='[]' WHERE roomId=? AND accountId=?").run(room.roomId, accountId);
  assert.deepEqual(ledger.read().source.events, []);
  const activity = createActivityStore(db);
  const past = {...room, roomId: '9935', startedAt: stamp(-120), endedAt: null, status: 'LIVING'};
  activity.remember(past, accountId, {standard: [{id: '92', projectId: '92', awemeId: room.awemeId}]}, stamp(-100));
  activity.save({...past, endedAt: stamp(-30), status: 'END'}, accountId, [],
    {through: stamp(-30) - 1, reconciled: stamp(-20), last: stamp(-20), status: 'ok'});
  const data = ledger.read();
  assert.partialDeepStrictEqual(data.source, {ownerEvidence: 'historical', complete: false});
  const {rows: [row], coverage, reject} = readPage(ledger, data);
  assert.partialDeepStrictEqual(row, {id: clean.id, ownerEvidence: 'historical', complete: false, quality: 'observed'});
  assert.equal(Object.hasOwn(row, 'baseline'), false);
  assert.deepEqual(row.changes, clean.changes);
  assert.deepEqual(statuses(row), Array(5).fill('uncertain'));
  assert.deepEqual(coverage.windows, {3: 0, 5: 0, 10: 0, 20: 0, 30: 0});
  reject(row => { row.ownerEvidence = 'verified'; });
  reject(row => { row.complete = true; });
  reject(row => { row.baseline = clean.baseline; });
  reject((row, counts) => { Object.assign(row, clean); Object.assign(counts, original.coverage); });
  const [invalid] = buildOperatorEpisodes({...data, source: {...data.source, complete: true}});
  assert.equal(invalid.complete, false);
  assert.equal(invalid.quality, 'observed');
  assert.deepEqual(buildOperatorEpisodes({...data, source: {...data.source, ownerEvidence: 'other'}}), []);
});

test('仅终值订正保留整组较早的全部窗口，使用终值的完整窗口和提前下播短窗均不可升级', t => {
  const early = ledgerOf(t, {logs: [[first, second], []]});
  const input = early.settle(16, 21026, 210);
  const [clean] = build(input, input.room.endedAt);
  assert.equal(clean.corrected, false);
  assert.deepEqual(statuses(clean), Array(5).fill('ready'));
  const ledger = ledgerOf(t, {endedMinutes: 61, finalSpendFen: 6100, finalOrders: 60, unmatchedOrders: 0});
  const corrected = ledger.settle(16, 6126, 60);
  const {rows: [row], coverage, reject} = readPage(ledger, corrected);
  assert.equal(row.corrected, true);
  assert.deepEqual(statuses(row), ['ready', 'ready', 'ready', 'corrected', 'corrected']);
  assert.deepEqual([row.primary, row.quality], [10, 'comparable']);
  assert.deepEqual(coverage.windows, {3: 1, 5: 1, 10: 1, 20: 0, 30: 0});
  assert.deepEqual(row.windows[3].after, {from: stamp(41), through: stamp(61), spendFen: 2026, orders: 19});
  assert.deepEqual(row.windows[4].after, row.windows[3].after);
  reject(row => { row.corrected = false; });
  reject(row => { row.operatorCorrectionFrom = stamp(61); });
  reject(row => { row.windows[4].status = 'partial'; });
  reject((row, coverage) => { row.windows[0].status = 'corrected'; coverage.windows[3]--; });
  reject((row, coverage) => { row.windows[3].status = 'ready'; coverage.windows[20]++; });
});

test('订正以实际读数截止为界，含边界当毫秒，缺失、越界和非安全时间戳保持整场保护', t => {
  const ledger = ledgerOf(t, {samples: samples.filter(([m]) => m !== 51 && m !== 52)});
  const data = ledger.settle(16, 21026, 210);
  const [before] = build(data, stamp(53) + 1), [same] = build(data, stamp(53));
  assert.equal(before.windows[2].after.through, stamp(53));
  assert.deepEqual([before.primary, before.quality], [10, 'comparable']);
  assert.deepEqual([same.primary, same.quality], [5, 'observed']);
  assert.deepEqual(statuses(same), ['ready', 'ready', 'corrected', 'corrected', 'corrected']);
  for (const from of [undefined, null, NaN, '123', stamp(53) + 0.5, stamp(-1), stamp(106), Number.MAX_SAFE_INTEGER + 1]) {
    const [row] = build(data, from);
    assert.equal(row.id, before.id);
    assert.deepEqual(statuses(row), Array(5).fill('corrected'));
    assert.equal(row.quality, 'observed');
  }
});

test('直播读数回退仍隔断跨段计算，较早窗口可保留，不得伪造更晚断点放行后续组', t => {
  const ledger = ledgerOf(t, {samples: samples.map(row => row[0] === 61 ? [61, 5900, 59] : row),
    logs: [[first, bid(2400, 220, 240)], []]});
  const data = ledger.read();
  const point = data.facts.find(row => row.corrected);
  assert.equal(point.paired.through, stamp(61));
  const [early, late] = build(data, point.paired.through);
  assert.equal(early.quality, 'comparable');
  assert.equal(early.windows[2].status, 'ready');
  assert.equal(early.windows[3].after, null);
  assert.deepEqual(statuses(late), Array(5).fill('corrected'));
  assert.ok(build(data, data.room.endedAt).every(row => row.windows.every(w => w.status === 'corrected')));
});
