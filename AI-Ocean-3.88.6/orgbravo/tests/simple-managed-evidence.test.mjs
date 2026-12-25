import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createAnchorLedger} from '../src/simple/anchor-ledger.mjs';
import {compareManagedEvidence, managedEvidence, managedLedgerSpend} from '../src/simple/managed-evidence.mjs';
import {createManagedLearning} from '../src/simple/managed-learning.mjs';

const from = Date.parse('2026-12-10T20:00:00+08:00');
const atMinute = minute => from + minute * 60_000;
const first = {company: 'orgalpha', accountId: '123456789012345678'};
const second = {company: 'orgbravo', accountId: '123456789012345678'};
const api = 'oceanengine-api';
const createWindow = (to, count, asOf = to, extra = {}) => ({from, to, count, asOf, status: 'ready', partial: false, ...extra});

function view({asOf = atMinute(6), amount = 4500, other = 1500, count = 3, scan = asOf, windows, extra, spend} = {}) {
  return {id: '主播1', activeSession: {id: 'show-1', startedAt: from, endedAt: null}, accounts: [first, second],
    managedPolicy: {...first, targetCostFen: 2000, targetOrderCount: 3},
    metrics: {sessionSpendFen: amount + other, sessionPaid: 900, partial: true, todayPartial: true},
    managedSpend: {from, asOf, basis: 'certified-business-clock-v1', complete: true,
      accounts: [{...first, spendFen: amount}, {...second, spendFen: other}], ...spend},
    managedOrderWindows: windows ?? [createWindow(asOf, count, scan)], ...extra};
}

test('按整场汇总两户分开可控消耗，精确比较成本并保留进度', () => {
  const at = atMinute(8);
  const exact = managedEvidence(view(), at);
  assert.equal(exact.complete, true);
  assert.equal(exact.scope, 'anchor_live_session');
  assert.equal(exact.spendFen, 6000);
  assert.equal(exact.controlledSpendFen, 4500);
  assert.equal(exact.otherSpendFen, 1500);
  assert.equal(exact.orders, 3);
  assert.equal(exact.costStatus, 'met');
  assert.equal(exact.orderStatus, 'met');
  const rounded = managedEvidence(view({amount: 4501}), at);
  assert.equal(rounded.costPerOrderFen, 2000);
  assert.equal(rounded.costStatus, 'above');
  const more = managedEvidence(view({count: 4}), at);
  assert.equal(more.orderStatus, 'above');
  assert.equal(more.remainingOrders, 0);
  assert.equal(more.costStatus, 'met');
  const fewer = managedEvidence(view({count: 2}), at);
  assert.equal(fewer.costStatus, 'above');
  assert.equal(fewer.orderStatus, 'below');
  assert.equal(fewer.remainingOrders, 1);
  const large = view({amount: Number.MAX_SAFE_INTEGER - 1500, count: Number.MAX_SAFE_INTEGER});
  assert.equal(managedEvidence(large, at).costStatus, 'met');
});

test('已核实零单保留已花金额和缺口，缺订单或缺户时暂缓配对', () => {
  const at = atMinute(8);
  const zero = managedEvidence(view({count: 0}), at);
  assert.equal(zero.complete, true);
  assert.equal(zero.spendFen, 6000);
  assert.equal(zero.orders, 0);
  assert.equal(zero.remainingOrders, 3);
  assert.equal(zero.costPerOrderFen, null);
  const missing = managedEvidence(view({windows: [createWindow(atMinute(6), 0, at, {partial: true})]}), at);
  assert.equal(missing.complete, false);
  assert.equal(missing.orders, null);
  assert.equal(missing.costPerOrderFen, null);
  const partialSpend = managedEvidence(view({spend: {accounts: [{...first, spendFen: 4500}]}}), at);
  assert.equal(partialSpend.complete, false);
  assert.equal(partialSpend.controlledSpendFen, null);
  assert.equal(partialSpend.orders, 3);
  assert.equal(partialSpend.orderAsOf, atMinute(6));
  assert.equal(partialSpend.costPerOrderFen, null);
  const raw = managedEvidence(view({extra: {managedSpend: null, businessOrders: {
    count: 0, asOf: at, status: 'ready', partial: false,
  }}}), at);
  assert.equal(raw.complete, false);
  assert.equal(raw.orders, 0);
  assert.equal(raw.remainingOrders, 3);
  assert.equal(raw.costPerOrderFen, null);
  assert.equal(managedEvidence(view({spend: {accounts: [{...first, spendFen: 20}, {...first, spendFen: 20}]}}), at).complete, false);
});

test('只配对同一业务截止，采集时钟和整场显示值不会替代业务边界', () => {
  const at = atMinute(8);
  const input = view({windows: [], extra: {businessOrders: {asOf: at, count: 4, status: 'ready', partial: false}}});
  const mismatch = managedEvidence(input, at);
  assert.equal(mismatch.complete, false);
  assert.equal(mismatch.orderAsOf, at);
  assert.equal(mismatch.orders, 4);
  assert.equal(mismatch.costPerOrderFen, null);
  input.managedOrderWindows.push(createWindow(atMinute(6), 3, at));
  const aligned = managedEvidence(input, at);
  assert.equal(aligned.complete, true);
  assert.equal(aligned.asOf, atMinute(6));
  assert.equal(aligned.orders, 3);
  assert.equal(aligned.orderStatus, 'met');
  assert.deepEqual(aligned.latestOrderProgress, {asOf: at, orders: 4, orderStatus: 'above', remainingOrders: 0});
  input.managedOrderWindows.push(createWindow(atMinute(6), 4, at));
  input.managedOrderWindows.push(createWindow(atMinute(6), 3, at));
  assert.equal(managedEvidence(input, at).complete, false);
  assert.equal(managedEvidence(view({scan: atMinute(9)}), at).complete, false);
  assert.equal(managedEvidence(view({spend: {from: from - 1}}), at).complete, false);
  const orderFrom = view({extra: {activeSession: {id: 'show-1', startedAt: from, orderFrom: from - 1}}});
  assert.equal(managedEvidence(orderFrom, at).complete, false);
});

test('已收场的企业乙扫描只覆盖到截止前时，允许同次扫描配对已覆盖的短窗', () => {
  const cutoff = atMinute(6), at = atMinute(9);
  const partial = view({asOf: cutoff, windows: [createWindow(cutoff, 3)], extra: {
    activeSession: null, session: {id: 'show-1', startedAt: from, endedAt: atMinute(8)},
    businessOrders: {status: 'stale', partial: false, count: 3, asOf: cutoff},
  }});
  assert.equal(managedEvidence(partial, at).complete, true);
});

test('成熟阈值按接收扫描与业务截止之差判断，省略时标为暂定', () => {
  const asOf = atMinute(6), config = {managedOrderMaturityMs: 120_000};
  const waiting = managedEvidence(view({asOf, scan: atMinute(7), extra: config}), atMinute(12));
  assert.equal(waiting.orderMaturity, 'pending');
  assert.equal(waiting.complete, false);
  assert.equal(waiting.orders, 3);
  const mature = managedEvidence(view({asOf, scan: atMinute(8), extra: config}), atMinute(12));
  assert.equal(mature.orderMaturity, 'lag_elapsed');
  assert.equal(mature.complete, true);
  assert.equal(managedEvidence(view({asOf}), atMinute(12)).orderMaturity, 'provisional');
});

test('按同次企业乙扫描重读旧边界，迟到旧订单归回基线，重复截止不新增窗口', () => {
  const original = atMinute(6), next = atMinute(12), scan = atMinute(14);
  const before = managedEvidence(view({asOf: original, count: 3}), original);
  const revised = managedEvidence(view({asOf: original, count: 4, scan}), scan);
  assert.equal(compareManagedEvidence(before, before).status, 'pending');
  assert.equal(compareManagedEvidence(before, revised).baselineOrderRevision, 1);
  const after = managedEvidence(view({asOf: next, amount: 6200, other: 1800,
    windows: [createWindow(original, 4, scan), createWindow(next, 5, scan)]}), scan);
  const review = compareManagedEvidence(before, after);
  assert.equal(review.status, 'observed');
  assert.equal(review.baselineOrderRevision, 1);
  assert.equal(review.deltaOrders, 1);
  assert.equal(review.deltaSpendFen, 2000);
  assert.equal(review.deltaControlledSpendFen, 1700);
  assert.equal(review.deltaOtherSpendFen, 300);
  assert.equal(review.deltaCostFen, 2000);
  assert.match(review.note, /动作贡献待核/u);
  assert.equal(before.orders, 3);
  const stalePrefix = managedEvidence(view({asOf: next, amount: 6200,
    windows: [createWindow(original, 4, scan - 1), createWindow(next, 5, scan)]}), scan);
  assert.equal(compareManagedEvidence(before, stalePrefix).status, 'pending');
  const revision = managedEvidence(view({asOf: next, amount: 6200, other: 1800,
    windows: [createWindow(original, 5, scan + 1), createWindow(next, 5, scan + 1)]}), scan + 1);
  assert.equal(compareManagedEvidence(before, revision).deltaOrders, 0);
  assert.equal(compareManagedEvidence(before, revision).deltaCostFen, null);
});

test('场次、订单定义、户集合变更和消耗回退均中止比较', () => {
  const before = managedEvidence(view(), atMinute(6));
  const asOf = atMinute(10);
  const read = ({extra, amount, other, spend}) => managedEvidence(view({asOf, extra, amount, other, spend,
    windows: [createWindow(atMinute(6), 3, asOf), createWindow(asOf, 4)]}), asOf);
  assert.equal(compareManagedEvidence(before, read({extra: {managedOrderBasis: 'other-products'}})).status, 'incomparable');
  assert.equal(compareManagedEvidence(before, read({extra: {activeSession: {id: 'another', startedAt: from}}})).status, 'incomparable');
  assert.equal(compareManagedEvidence(before, read({amount: 4499, other: 2000})).status, 'incomparable');
  const accounts = [first];
  const removed = read({extra: {accounts}, spend: {accounts: [{...first, spendFen: 6100}]}});
  assert.equal(compareManagedEvidence(before, removed).status, 'incomparable');
});

test('异步日报观察以采集范围呈现，同一次订单扫描给出增量范围', () => {
  const [left, lowEnd, highStart, right, scan] = [6, 7, 11, 12, 14].map(atMinute);
  const before = managedEvidence(view({spend: {asOf: null, coverage: {from: left, to: lowEnd}, complete: false},
    windows: [createWindow(left, 2, lowEnd), createWindow(lowEnd, 3)]}), lowEnd);
  assert.equal(before.complete, false);
  assert.equal(before.asOf, null);
  assert.deepEqual(before.coverage, {from: left, to: lowEnd, ordersFrom: 2, ordersTo: 3, orderScanAsOf: lowEnd});
  const windows = [createWindow(left, 3, scan), createWindow(lowEnd, 4, scan),
    createWindow(highStart, 5, scan), createWindow(right, 6, scan)];
  const after = managedEvidence(view({amount: 6500, spend: {asOf: null, coverage: {from: highStart, to: right},
    complete: false}, windows}), scan);
  const review = compareManagedEvidence(before, after);
  assert.equal(review.status, 'incomparable');
  assert.equal(review.deltaOrders, null);
  assert.equal(review.deltaSpendFen, null);
  assert.deepEqual(review.approximate.orderRange, [1, 3]);
  assert.equal(review.approximate.readbackSpendChangeFen, 2000);
  const unverified = managedEvidence(view({amount: 6500, spend: {complete: false, coverage: {from: highStart, to: right}},
    windows: windows.slice(2)}), scan);
  assert.equal(compareManagedEvidence(before, unverified).approximate.orderRange, null);
});

const statDate = time => new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'}).format(time);

function ledgerFixture(t, opening = from) {
  const directory = mkdtempSync(join(tmpdir(), 'managed-evidence-'));
  let clock = opening - 1;
  const ledger = createAnchorLedger({directory, clock: () => clock, includeAttribution: false});
  t.after(() => { ledger.close(); rmSync(directory, {recursive: true, force: true}); });
  const saved = ledger.save({name: '整场账本', accounts: [first]});
  clock = opening;
  let row = ledger.start({id: saved.id, revision: saved.revision});
  const sessionId = row.activeSession.id;
  function take(sampledAt, standard, marketing, skew = 0) {
    clock = sampledAt + skew;
    assert.equal(ledger.record({...first, source: api, statDate: statDate(sampledAt), sampledAt, completedAt: clock,
      editionReports: {standard: {status: 'ok', dailyReadAt: sampledAt, totals: {spendFen: standard}},
        ...(marketing !== null && {marketing: {status: 'ok', dailyReadAt: clock, totals: {spendFen: marketing}}})}}), true);
  }
  function confirmFirstDay() {
    row = ledger.confirmFirstDaySpend({id: saved.id, sessionId, revision: row.revision});
    return row;
  }
  function end(at) {
    clock = at;
    return ledger.end({id: saved.id, sessionId, revision: row.revision});
  }
  return {directory, take, confirmFirstDay, end, detail: asOf => ledger.managedSpend({id: saved.id, sessionId, asOf})};
}

test('直接从真实场次账本取分版消耗，平段能对齐，正增长保留采集时间差', t => {
  const {take, detail} = ledgerFixture(t);
  take(from, 5000, 200);
  take(atMinute(1), 5500, 200, 1000);
  const aligned = detail();
  assert.equal(aligned.complete, true);
  assert.equal(aligned.asOf, atMinute(1));
  assert.equal(aligned.accounts[0].spendFen, 500);
  take(atMinute(2), 6000, 220, 1000);
  const approx = detail();
  assert.equal(approx.complete, false);
  assert.equal(approx.asOf, null);
  assert.equal(approx.accounts[0].spendFen, 1020);
  assert.deepEqual(approx.coverage, {from: atMinute(2), to: atMinute(2) + 1000});
  take(atMinute(12), 7000, null);
  assert.equal(detail().coverage, null);
});

test('订单慢于日报时回读订单扫描覆盖内已有的分版消耗', t => {
  const {take, detail} = ledgerFixture(t);
  take(from, 5000, 200);
  take(atMinute(1), 5500, 200, 1000);
  const orderScan = atMinute(1) + 15_000;
  take(atMinute(2), 6000, 220, 1000);
  take(atMinute(3), 6500, 235, 1000);
  assert.ok(detail().coverage.from > orderScan);
  const spend = detail(orderScan);
  const evidence = managedEvidence(view({asOf: spend.asOf, spend,
    windows: [createWindow(spend.asOf, 2, orderScan)], extra: {accounts: [first]}}), atMinute(3) + 1000);
  assert.equal(evidence.complete, true);
  assert.equal(evidence.asOf, atMinute(1));
  assert.equal(evidence.spendFen, 500);
  assert.equal(evidence.orders, 2);
});

test('首场确认日累计后，经营证据仍按已核实的开播基线计算', t => {
  const {take, detail, confirmFirstDay} = ledgerFixture(t);
  take(from, 900, 500);
  take(atMinute(1), 1300, 700);
  const row = confirmFirstDay();
  assert.equal(row.metrics.sessionSpendFen, 2000);
  const spend = detail();
  assert.equal(spend.complete, true);
  assert.equal(spend.accounts[0].spendFen, 600);
  const evidence = managedEvidence(view({asOf: spend.asOf, count: 3, spend, extra: {
    activeSession: row.activeSession, accounts: [first], metrics: row.metrics,
  }}), atMinute(1));
  assert.equal(evidence.costPerOrderFen, 200);
});

test('首场只核实日累计时，展示消耗可见，整场成本等待开播基线', t => {
  const {take, detail, confirmFirstDay} = ledgerFixture(t);
  take(atMinute(1), 1300, 700);
  const row = confirmFirstDay();
  assert.equal(row.metrics.sessionSpendFen, 2000);
  const spend = detail();
  assert.equal(spend.complete, false);
  assert.equal(spend.accounts[0].spendFen, null);
  const evidence = managedEvidence(view({asOf: atMinute(1), count: 3, spend, extra: {
    activeSession: row.activeSession, accounts: [first], metrics: row.metrics,
  }}), atMinute(1));
  assert.equal(evidence.complete, false);
  assert.equal(evidence.orders, 3);
  assert.equal(evidence.costPerOrderFen, null);
  assert.match(evidence.note, /开播后可比消耗的范围待核/u);
});

test('收场后同一历史前缀仍可比，下播缺读数时保留最后日报前缀', t => {
  const {directory, take, detail, end} = ledgerFixture(t);
  take(from, 900, 500);
  take(atMinute(1), 1300, 700);
  const prefix = atMinute(1) + 15_000;
  const closing = atMinute(4) + 30_000;
  take(atMinute(4), 1350, 700);
  const open = detail(prefix);
  assert.equal(open.asOf, atMinute(1));
  assert.equal(open.accounts[0].spendFen, 600);
  end(closing);
  assert.deepEqual(detail(prefix), open);
  const last = detail(closing);
  assert.equal(last.complete, true);
  assert.equal(last.asOf, atMinute(4));
  assert.equal(last.accounts[0].spendFen, 650);
  const scan = atMinute(6);
  const scope = {anchorId: 'anchor-review', ...first};
  const before = managedEvidence(view({asOf: open.asOf, spend: open, count: 3,
    extra: {id: scope.anchorId, accounts: [first]}}), prefix);
  const after = managedEvidence(view({asOf: last.asOf, spend: last, extra: {id: scope.anchorId, accounts: [first],
    activeSession: {id: 'show-1', startedAt: from, endedAt: closing}},
    windows: [createWindow(open.asOf, 3, scan), createWindow(last.asOf, 4, scan)]}), scan);
  assert.equal(after.asOf, atMinute(4));
  assert.match(after.note, /已收场，证据覆盖至所列截止/u);
  assert.equal(compareManagedEvidence(before, after).deltaOrders, 1);
  assert.equal(compareManagedEvidence(after, after).status, 'pending');
  const learning = createManagedLearning({directory, clock: () => scan});
  try {
    learning.record(scope, {id: 'last-action', sessionId: before.sessionId, at: prefix, evidence: before,
      summary: '核对最后一次调控', references: [],
      actions: [{edition: 'standard', action: 'pause', key: 'last-action-key', adId: '123456789'}]});
    learning.outcome(scope, {id: 'last-action', key: 'last-action-key', status: 'dispatching', at: atMinute(4) + 10_000});
    learning.observe(scope, {sessionId: before.sessionId, at: scan, evidence: after});
    const review = learning.getCase(scope, 'last-action').review;
    assert.equal(review.status, 'pending');
    assert.equal(review.deltaOrders, null);
    assert.match(review.note, /截止推进到本轮/u);
  } finally { learning.close(); }
});

test('午夜半开查询在播或收场后只认前日完结读数，新日重新起算', t => {
  const midnight = atMinute(240);
  const {take, detail, end} = ledgerFixture(t, midnight - 120_000);
  take(midnight - 120_000, 900, 500);
  take(midnight - 1, 1300, 700);
  take(midnight, 0, 0);
  take(midnight + 60_000, 50, 20);
  const atMidnight = detail(midnight);
  assert.equal(atMidnight.asOf, midnight);
  assert.equal(atMidnight.accounts[0].spendFen, 600);
  assert.equal(atMidnight.complete, true);
  assert.equal(detail(midnight + 60_000).accounts[0].spendFen, 670);
  end(midnight + 120_000);
  assert.deepEqual(detail(midnight), atMidnight);

  const closedAtMidnight = ledgerFixture(t, midnight - 120_000);
  closedAtMidnight.take(midnight - 120_000, 900, 500);
  closedAtMidnight.take(midnight - 1, 1300, 700);
  closedAtMidnight.end(midnight);
  assert.deepEqual(closedAtMidnight.detail(midnight), atMidnight);
});

test('北京时间午夜按日结算，缺日尾或缺版时不得标为整场完整', () => {
  const midnight = atMinute(240);
  const row = (edition, measuredFrom, measuredTo, spendFen) => ({edition, statDate: statDate(measuredFrom),
    measuredFrom, measuredTo, spendFen, issues: [], spendSource: api});
  const entries = ['standard', 'marketing'].flatMap(edition => [
    row(edition, from, midnight - 1, 400), row(edition, midnight, midnight + 6000, 60),
  ]);
  const build = editions => managedLedgerSpend({startedAt: from, endedAt: null,
    accounts: [{...first, editions}], metrics: {sessionPartial: false}}, midnight + 6000);
  assert.equal(build(entries).complete, true);
  assert.equal(build(entries).accounts[0].spendFen, 920);
  assert.equal(build(entries.slice(0, 3)).complete, false);
  assert.equal(build(entries.map((row, i) => i ? row : {...row, measuredTo: midnight - 2})).coverage, null);
});
