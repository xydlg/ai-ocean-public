import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {learningDirectory, learningFact} from '../src/orgbravo/learning-evidence.mjs';
import {historicalEvidence, operatorEvidence, operatorWindows, recentPairedWindows, validOperatorEvidence, validOperatorWindow,
  validOperatorWindows} from '../src/orgbravo/learning-operator-windows.mjs';
import {createLearningStore} from '../src/orgbravo/learning-store.mjs';

const minute = 60_000;
const startedAt = Date.parse('2026-12-08T23:40:00+08:00');
const when = m => startedAt + m * minute;
const accountIds = ['975310123456780001', '975310123456780002'];
const roomId = '986510987654320001', awemeId = '窗口核算合成场';

function ledger(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createLearningStore({db, scope: 'b'.repeat(64)});
  const latest = () => store.get('session', roomId);
  function record(m, {delay, spend = m * 100, orders = m, status = 'LIVING', extra = 0, skew = 0} = {}) {
    const through = when(m), endedAt = delay === undefined ? null : through;
    const at = endedAt === null ? through + (extra ? 20_000 : 0) : through + delay * minute;
    const room = {roomId, awemeId, anchorId: '98765432', accountIds, startedAt, endedAt,
      status: endedAt ? 'END' : status, observedAt: at, ordersAt: at, partial: false, learningKey: 'a'.repeat(64),
      sessionSpendFen: spend + extra, orderCount: orders + Number(extra > 0),
      spendByAccount: accountIds.map((accountId, i) => ({accountId, at: at - (i ? skew : 0), fen: i ? 0 : spend + extra})),
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      costBasis: {firstAt: through - skew, through, spendFen: spend, orderCount: orders, unmatchedSpendFen: extra}};
    const directory = learningDirectory({company: 'orgbravo', version: '2.0', asOf: at, rooms: [room],
      accounts: accountIds.map(accountId => ({accountId, awemes: [{awemeId}]})), controlAccountIds: accountIds,
      health: {directoryReady: true, ordersEnabled: true, directoryAt: at}}, at);
    const fact = learningFact({room, directory, previous: latest(), at, digest: store.digest});
    assert.ok(fact?.paired);
    store.transaction(() => store.append('session', roomId, fact, at));
    return fact;
  }
  function read(events, interference = []) {
    const session = latest(), facts = store.list('session', {roomId, versions: true});
    return {session, facts, events, interference, complete: true, at: session.evidenceAt};
  }
  return {record, read};
}

function action(m, changes = {}) {
  return {id: 'action-' + m, roomId, accountId: accountIds[0], source: 'manual', edition: 'standard',
    at: when(m), until: when(m) + 1000, targetId: '876543210987654321', action: 'budget', previous: 9000, next: 10000, ...changes};
}

function settled(t) {
  const book = ledger(t);
  for (const m of [9, 19, 21, 31, 33, 43, 45, 55]) book.record(m);
  book.record(60, {delay: 15});
  return book.read([action(20)]);
}

test('按同一场次四个真实核算截止计算跨日对照，最新未配对差额、操作过程中的变化与无关字段不混入', t => {
  const book = ledger(t);
  book.record(9, {spend: 981, orders: 5});
  book.record(19, {extra: 25, spend: 1982, orders: 7});
  book.record(20, {skew: 20_000, spend: 2190, orders: 9});
  book.record(21, {skew: 20_000, spend: 2489, orders: 10});
  book.record(32, {spend: 4122, orders: 13});
  book.record(60, {delay: 15});
  const event = action(20, {at: when(20) - 10_000, operator: '合成投手', changes: ['改动']});
  const input = book.read([event]), saved = structuredClone(input);
  const data = operatorEvidence(input);
  assert.deepEqual(input, saved);
  assert.equal(data.complete, true);
  const [row] = data.windows;
  assert.equal(row.status, 'ready');
  assert.equal(row.provisional, true);
  assert.match(row.reason, /订单回传延迟/u);
  assert.deepEqual([row.through, row.spendFen, row.orders, row.stage], [when(19), 1982, 7, 'opening']);
  assert.deepEqual(row.before, {from: when(9), through: when(19), durationMs: 10 * minute, spendFen: 1001, orders: 2, costFen: 501});
  assert.deepEqual(row.after, {from: when(21), through: when(32), durationMs: 11 * minute, spendFen: 1633, orders: 3, costFen: 544});
  assert.doesNotMatch(JSON.stringify(data), /合成投手|changes|operator|binding|anchorId|learningKey/u);
  assert.ok(validOperatorEvidence(JSON.parse(JSON.stringify(data)), input.session, input.at));
  assert.deepEqual(operatorWindows({...input, facts: input.facts.toReversed(), events: data.windows}), data.windows);
});

test('同场多次操作跨户统一检查，独立时段保留，重叠、相邻干预和未知来源操作不能用于验证', t => {
  const input = settled(t);
  const second = action(44, {accountId: accountIds[1], action: 'pause', previous: true, next: false, source: 'platform'});
  const events = [second, ...input.events, second];
  const pair = operatorWindows({...input, events});
  assert.deepEqual(pair.map(row => [row.at, row.status, row.stage]),
    [[when(44), 'ready', 'steady'], [when(20), 'ready', 'opening']]);
  assert.ok(validOperatorWindows(pair, input.session, input.at));
  const inconsistent = [{...pair[0], spendFen: 3000}, pair[1]];
  assert.ok(validOperatorWindow(inconsistent[0], input.session, input.at));
  assert.equal(validOperatorWindows(inconsistent, input.session, input.at), false);
  for (const m of [9, 16, 20, 22, 30]) {
    const data = operatorEvidence({...input, events, interference: [{at: when(m), until: when(m) + 1}]});
    assert.deepEqual(data.windows.map(row => row.status), ['ready', 'confounded']);
    assert.ok(data.windows[1].before && data.windows[1].after);
    assert.ok(validOperatorEvidence(data, input.session, input.at));
  }
  const borders = [{at: when(8), until: when(9)}, {at: when(31), until: when(32)}];
  assert.equal(operatorWindows({...input, interference: borders})[0].status, 'ready');
  const close = operatorWindows({...input, events: [action(20), action(24, {accountId: accountIds[1]})]});
  assert.ok(close.every(row => row.status === 'confounded'));
  const book = ledger(t);
  for (const m of [9, 19, 21, 24, 31, 34, 36, 46]) book.record(m);
  book.record(60, {delay: 16});
  const overlap = operatorWindows(book.read([action(20), action(35)]));
  assert.ok(overlap.every(row => row.before && row.after && row.status === 'confounded' && /重叠/u.test(row.reason)));
});

test('采集晚于操作的读数不能回填操作前状态，多户采样不得跨界，缺少端点不摊补整场总量', t => {
  const input = settled(t);
  const readings = input.facts.filter(row => row.status === 'LIVING');
  function replace(m, change) {
    const facts = readings.map(row => row.paired.through === when(m) ? {...row, ...change(row)} : row);
    return operatorWindows({...input, facts})[0];
  }
  const delayed = replace(19, () => ({evidenceAt: when(20) + 1}));
  assert.deepEqual([delayed.before, delayed.through, delayed.spendFen, delayed.orders], [null, null, null, null]);
  const mixed = replace(21, row => ({paired: {...row.paired, firstAt: when(20)}}));
  assert.equal(mixed.after, null);
  assert.equal(mixed.status, 'unavailable');
  const missing = operatorWindows({...input, facts: []})[0];
  assert.equal(missing.status, 'unavailable');
  assert.deepEqual([missing.before, missing.after], [null, null]);
  assert.match(missing.reason, /缺少/u);
  for (const change of [{binding: '其他'}, {roomId: '12'}, {startedAt: when(1)}, {evidenceAt: input.at + 1}]) {
    assert.equal(replace(19, () => change).before, null);
  }
});

test('最近的读数缺少远端时仍检查两分钟内的合格组合，优先靠近操作且不缩短干扰检查范围', t => {
  const book = ledger(t);
  for (const m of [6, 18, 19, 21, 22, 34]) book.record(m);
  book.record(60, {delay: 15});
  const input = book.read([action(20)]);
  const [row] = operatorWindows(input);
  assert.equal(row.status, 'ready');
  assert.deepEqual([row.before.from, row.through, row.after.from, row.after.through], [6, 18, 22, 34].map(when));
  assert.deepEqual([row.spendFen, row.orders], [1800, 18]);
  for (const m of [6, 19, 21, 33]) {
    const [blocked] = operatorWindows({...input, interference: [{at: when(m), until: when(m) + 1}]});
    assert.equal(blocked.status, 'confounded');
  }
  const other = ledger(t);
  for (const m of [6, 9, 18, 19, 21, 22, 31, 34]) other.record(m);
  other.record(60, {delay: 15});
  const [nearest] = operatorWindows(other.read([action(20)]));
  assert.deepEqual([nearest.before.from, nearest.through, nearest.after.from, nearest.after.through], [9, 19, 21, 31].map(when));
});

test('实单成熟前不计入验证，按原下播截止补单后不再沿用历史分段，缺页和冲突同样退出', t => {
  const book = ledger(t);
  for (const m of [9, 19, 21, 31]) book.record(m);
  const read = () => book.read([action(20)]);
  const result = () => operatorWindows(read())[0];
  assert.equal(result().status, 'pending');
  book.record(60, {delay: 14});
  assert.equal(result().status, 'pending');
  book.record(60, {delay: 15});
  assert.equal(result().status, 'ready');
  const input = read();
  const incomplete = operatorWindows({...input, complete: false})[0];
  assert.equal(incomplete.status, 'unavailable');
  assert.ok(incomplete.before && incomplete.after);
  const other = input.facts.find(row => row.paired.through === when(19));
  const conflict = {...other, paired: {...other.paired, orderCount: 18}, orderCount: 18};
  assert.equal(operatorWindows({...input, facts: [...input.facts, conflict]})[0].status, 'confounded');
  book.record(60, {delay: 16, orders: 61});
  const changed = result();
  assert.equal(changed.status, 'confounded');
  assert.deepEqual([changed.before, changed.after], [null, null]);
  assert.equal(operatorEvidence(read()).complete, false);
  const review = historicalEvidence(read());
  assert.equal(review.complete, false);
  assert.ok(review.windows[0].before && review.windows[0].after);
  assert.match(review.windows[0].reason, /仅反映当时的观测/u);
});

test('独立历史复盘按订正断点分段，后续同期读数只供本场比较，订正前记录不重算也不进入经验和实时判断', t => {
  const book = ledger(t);
  for (const m of [9, 19, 21, 31]) book.record(m);
  book.record(32, {orders: 30});
  for (const m of [33, 43, 45, 55]) book.record(m);
  const events = [action(20), action(44)];
  const live = book.read(events);
  assert.deepEqual(recentPairedWindows(live.session, live.facts, live.at), []);
  book.record(60, {delay: 15});
  const input = book.read(events), before = structuredClone(input);
  const {session, at} = input;
  const review = historicalEvidence(input);
  assert.deepEqual(input, before);
  assert.equal(review.complete, true);
  assert.deepEqual(review.windows.map(row => row.status), ['unavailable', 'ready']);
  const [observed, verified] = review.windows;
  assert.ok(observed.before && observed.after);
  assert.match(observed.reason, /订正/u);
  assert.deepEqual([verified.before.from, verified.before.through, verified.after.from, verified.after.through],
    [33, 43, 45, 55].map(when));
  assert.deepEqual([verified.before.spendFen, verified.before.orders, verified.after.spendFen, verified.after.orders],
    [1000, 10, 1000, 10]);
  assert.equal(validOperatorEvidence(review, session, at), false);
  assert.equal(validOperatorWindow(verified, session, at), false);
  const original = operatorEvidence(input);
  assert.equal(original.complete, false);
  assert.ok(original.windows.every(row => row.status !== 'ready'));
  assert.deepEqual(original.windows[1].after, verified.after);
  assert.ok(validOperatorEvidence(original, session, at));
  assert.deepEqual(historicalEvidence({...input, facts: input.facts.toReversed()}), review);
  for (const changes of [
    {facts: input.facts.filter(row => row.evidenceAt !== when(32))},
    {facts: input.facts.map(row => row.evidenceAt === when(33) ? {...row, revision: 0} : row)},
    {session: {...session, revisedAt: when(31)}},
    {session: {...session, revision: 2}},
    {session: {...session, ordersAt: when(74)}},
    {facts: input.facts.map(row => row.evidenceAt === when(33) ? {...row, paired: {...row.paired, firstAt: when(32)}} : row)},
    {facts: input.facts.map(row => row.evidenceAt === when(43) ? {...row, ordersPartial: true} : row)},
    {facts: input.facts.map(row => row.evidenceAt === when(45) ? {...row, paired: {...row.paired, firstAt: when(44)}} : row)},
    {interference: [{at: when(41), until: when(42)}]},
    {complete: false},
  ]) assert.ok(historicalEvidence({...input, ...changes}).windows.every(row => row.status !== 'ready'));
});

test('订正后重新采样不能补齐跨断点的操作，暂停与多次回退分别核对', t => {
  const book = ledger(t);
  for (const m of [9, 19]) book.record(m);
  book.record(20, {orders: 18});
  for (const m of [21, 31]) book.record(m);
  book.record(32, {spend: 3000});
  for (const m of [33, 43, 45, 47, 49, 55]) book.record(m, {status: m === 47 ? 'PAUSE' : 'LIVING'});
  book.record(60, {delay: 15});
  const input = book.read([action(20), action(44)]);
  const data = historicalEvidence(input);
  assert.equal(input.session.revision, 2);
  assert.equal(data.windows[0].after, null);
  assert.ok(data.windows[1].before && data.windows[1].after);
  assert.equal(data.windows[1].status, 'confounded');
  assert.match(data.windows[1].reason, /中断/u);
  assert.deepEqual(data.interference, [{at: when(47), until: when(49)}]);
  const unknown = historicalEvidence({...input, facts: input.facts.filter(row => row.evidenceAt !== when(20))});
  assert.equal(unknown.complete, false);
  assert.ok(unknown.windows.every(row => !row.before && !row.after));
});

test('十至十二分钟按实际时长，零单成本为空，零消耗、版本待核及过晚回读保留证据并说明限制', t => {
  for (const spend of [2100, 3300]) {
    const book = ledger(t);
    for (const m of [7, 19, 21]) book.record(m);
    book.record(33, {delay: 15, orders: 21, spend});
    const input = book.read([action(20)]);
    const [row] = operatorWindows(input);
    assert.equal(row.before.durationMs, 12 * minute);
    assert.equal(row.after.durationMs, 12 * minute);
    assert.equal(row.after.orders, 0);
    assert.equal(row.after.costFen, null);
    assert.equal(row.status, spend === 2100 ? 'unavailable' : 'ready');
    assert.ok(validOperatorWindow(row, input.session, input.at));
  }
  const input = settled(t);
  const [unresolved] = operatorWindows({...input, events: [action(20, {source: 'platform', edition: 'project'})]});
  assert.ok(unresolved.before && unresolved.after);
  assert.equal(unresolved.status, 'unavailable');
  assert.match(unresolved.reason, /版本/u);
  const [delayed] = operatorWindows({...input, events: [action(20, {until: when(23)})]});
  assert.equal(delayed.status, 'unavailable');
  assert.match(delayed.reason, /2 分钟/u);
});

test('平台只接受整秒操作，人工按毫秒回读，逐项核实动作、原值和新值并拒绝同编号冲突', t => {
  const input = settled(t);
  const valid = [
    {action: 'enable', previous: false, next: true},
    {action: 'pause', previous: true, next: false},
    {action: 'budget', previous: 50000, next: 60001},
    {action: 'bid', previous: 500, next: 499, edition: 'marketing'},
    {action: 'adjust', previous: 10, next: 5, edition: 'task'},
  ];
  for (const change of valid) {
    const manual = action(20, {...change, at: when(20) + 1});
    const platform = action(20, {...change, source: 'platform'});
    for (const event of [manual, platform]) {
      const data = operatorEvidence({...input, events: [event]});
      assert.equal(data.windows[0].status, 'ready');
      assert.ok(validOperatorEvidence(data, input.session, input.at));
    }
    const notAligned = {...platform, at: platform.at + 1};
    const incorrect = {...platform, until: platform.until + 1};
    for (const item of [notAligned, incorrect, {...manual, edition: 'project'}]) {
      assert.deepEqual(operatorEvidence({...input, events: [item]}), {complete: false, windows: [], interference: []});
    }
    assert.deepEqual(operatorEvidence({...input, events: [manual, platform]}), {complete: false, windows: [], interference: []});
  }
  assert.deepEqual(operatorWindows({...input, session: {...input.session, demo: true}}), []);
});

test('暂停时段和回执干扰经裁剪传递，复用本机读数仍不能跳过，超限时整场退出验证', t => {
  const book = ledger(t);
  for (const m of [9, 19, 21, 25, 28, 31]) book.record(m, {status: m === 25 ? 'PAUSE' : 'LIVING'});
  book.record(60, {delay: 16});
  const input = book.read([action(20)], [{at: when(-1), until: when(1), secret: '不外传'}, {at: when(57), until: when(70)}]);
  const data = operatorEvidence(input);
  assert.ok(data.complete);
  assert.deepEqual(data.interference, [{at: startedAt, until: when(1)}, {at: when(57), until: when(60)}, {at: when(25), until: when(28)}]);
  assert.equal(data.windows[0].status, 'confounded');
  assert.ok(validOperatorEvidence(data, input.session, input.at));
  const recomputed = operatorWindows({...input, facts: input.facts.filter(row => row.status !== 'PAUSE'),
    events: data.windows, interference: data.interference});
  assert.deepEqual(recomputed, data.windows);
  const large = operatorEvidence({...input, interference: Array(4095).fill(input.interference[0])});
  assert.equal(large.complete, false);
  assert.equal(large.windows[0].status, 'unavailable');
  assert.equal(operatorEvidence({...input, events: Array(129).fill(action(20))}).complete, false);
});

test('缺少同期核算的暂停与恢复独立生效，恢复按实际观测时间，暂停始终保留为无摘要干扰', t => {
  const input = settled(t);
  const status = (m, value) => ({roomId, binding: input.session.binding, startedAt, status: value, paired: null,
    evidenceAt: when(m), observedAt: when(m), partial: true, requestHash: 'c'.repeat(64)});
  const evaluate = (...rows) => operatorEvidence({...input, facts: [...input.facts, ...rows]});
  const paused = status(24, 'PAUSE'), resumed = status(26, 'LIVING');
  const data = evaluate(paused, resumed);
  assert.equal(data.complete, true);
  assert.equal(data.windows[0].status, 'confounded');
  assert.deepEqual(data.interference, [{at: when(24), until: when(26)}]);
  assert.ok(validOperatorEvidence(data, input.session, input.at));
  const early = evaluate(status(2, 'PAUSE'), status(8, 'LIVING'));
  assert.deepEqual(early.interference, [{at: when(2), until: when(8)}]);
  assert.equal(early.windows[0].status, 'ready');
  const old = input.facts.find(row => row.paired.through === when(31));
  const stale = {...old, observedAt: when(32), evidenceAt: when(32)};
  const facts = [...input.facts.filter(row => row !== old), paused, stale];
  assert.deepEqual(operatorEvidence({...input, facts}).interference, [{at: when(24), until: when(32)}]);
  const delayed = {...old, status: 'PAUSE', observedAt: when(32), evidenceAt: when(32)};
  const statusOnly = status(32, 'PAUSE');
  for (const readings of [[delayed, statusOnly], [statusOnly, delayed]]) {
    const facts = [...input.facts.filter(row => row !== old), ...readings];
    assert.deepEqual(operatorEvidence({...input, facts}).interference, [{at: when(31), until: when(33)}]);
  }
  assert.equal(evaluate({...paused, observedAt: when(25)}).complete, false);
  assert.deepEqual(evaluate(status(57, 'PAUSE')).interference, [{at: when(57), until: when(60)}]);
});

test('核实回执的请求摘要严格校验并随干扰裁剪传递，不能豁免投手窗口', t => {
  const input = settled(t);
  const {session, at} = input;
  const requestHash = '0123456789abcdef'.repeat(4);
  const block = {at: when(20), until: when(22), requestHash};
  const clipped = {at: when(-1), until: when(1), requestHash};
  const data = operatorEvidence({...input, interference: [{...block, requestId: '不外传'}, clipped]});
  assert.equal(data.complete, true);
  assert.equal(data.windows[0].status, 'confounded');
  assert.deepEqual(data.interference, [block, {...clipped, at: startedAt}]);
  assert.ok(validOperatorEvidence(JSON.parse(JSON.stringify(data)), session, at));
  assert.equal(validOperatorEvidence({...data, windows: operatorWindows(input)}, session, at), false);
  for (const invalid of [null, undefined, 1, '', requestHash.toUpperCase(), requestHash.slice(1), 'g'.repeat(64)]) {
    const interference = [{...block, requestHash: invalid}];
    assert.equal(validOperatorEvidence({...data, interference}, session, at), false);
    const result = operatorEvidence({...input, interference});
    assert.equal(result.complete, false);
    assert.notEqual(result.windows[0].status, 'ready');
    assert.deepEqual(result.interference, [{at: block.at, until: block.until}]);
  }
  assert.equal(validOperatorEvidence({...data, interference: [{...block, requestId: '原始请求号'}]}, session, at), false);
});

test('客户端校验严格限制动作、时段、数值和字段，拒收重复操作、跨户泄漏和干扰期间伪造的可用状态', t => {
  const input = settled(t);
  const {session, at} = input;
  const view = {...session};
  for (const key of ['status', 'complete', 'observedAt', 'ordersAt', 'paired', 'binding', 'evidenceAt']) delete view[key];
  const data = operatorEvidence(input);
  const [row] = data.windows;
  assert.ok(validOperatorEvidence(data, view, at));
  for (const change of [{roomId: '100'}, {accountId: '100'}, {source: 'other'}, {reason: '主观判断'}, {action: 'create'},
    {at: when(-1)}, {until: when(70)}, {until: when(20)}, {previous: row.next}, {previous: Number.MAX_SAFE_INTEGER},
    {targetId: 1}, {action: 'enable', previous: 0, next: 1}, {action: 'adjust', previous: 12, next: 13},
    {action: 'adjust', edition: 'task', previous: 30, next: 36}, {stage: 'late'}, {through: when(18)},
    {spendFen: 0}, {orders: -1}, {orders: 59}, {before: null}, {after: null}, {provisional: false}, {note: '备注'},
    {before: {...row.before, from: when(7)}}, {after: {...row.after, durationMs: 11 * minute}},
    {after: {...row.after, spendFen: -1}}, {after: {...row.after, costFen: 0}}, {after: {...row.after, extra: '越界字段'}}]) {
    assert.equal(validOperatorWindow({...row, ...change}, view, at), false, JSON.stringify(change));
  }
  assert.equal(validOperatorWindow(row, {...view, mature: false}, at), false);
  assert.equal(validOperatorWindow(row, {...view, corrected: true}, at), false);
  assert.equal(validOperatorWindows([row, row], view, at), false);
  assert.equal(validOperatorWindows([row, {...row, id: 'another'}], view, at), false);
  assert.equal(validOperatorEvidence({...data, interference: [{at: when(9), until: when(10)}]}, view, at), false);
  assert.equal(validOperatorEvidence({...data, interference: [{at: when(-1), until: when(1)}]}, view, at), false);
  assert.equal(validOperatorEvidence({...data, complete: false}, view, at), false);
  assert.equal(validOperatorEvidence({...data, raw: '原始内容'}, view, at), false);
});
