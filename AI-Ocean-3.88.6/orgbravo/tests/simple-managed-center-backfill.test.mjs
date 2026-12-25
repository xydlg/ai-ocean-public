import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {createAnchorLedger} from '../src/simple/anchor-ledger.mjs';
import {managedEvidence} from '../src/simple/managed-evidence.mjs';
import {createManagedLearning} from '../src/simple/managed-learning.mjs';
import {serveSimple} from '../src/simple/server.mjs';

const first = {company: 'orgalpha', accountId: '123456789012345678'};
const second = {company: 'orgbravo', accountId: '123456789012345679'};
const opening = Date.parse('2026-12-08T20:00:00+08:00');
const before = opening + 60_000;
const middle = before + 60_000;
const closing = before + 120_000;
const endedAt = closing + 30_000;

function apiFrame(account, at, spendFen) {
  return {...account, source: 'oceanengine-api', statDate: '2026-12-08', sampledAt: at, completedAt: at,
    collectionStatus: 'ok', editionReports: {
      standard: {status: 'ok', dailyReadAt: at, totals: {spendFen}},
      marketing: {status: 'ok', dailyReadAt: at, totals: {spendFen: 0}},
    }};
}

async function until(read, predicate) {
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(15);
  }
  assert.fail('等待中台经验复查超时');
}

test('收场后的订单回补追加整场观察，并按旧场涉及的广告户隔离案例和自动卡', {timeout: 20_000}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'simple-managed-center-backfill-'));
  let now = opening, orderScanAt = before + 5_000, secondAuthorized = true, app, csrf;
  const clock = () => now;
  t.after(async () => {
    try { await app?.close(); }
    finally { await rm(directory, {force: true, recursive: true}); }
  });

  const ledger = createAnchorLedger({directory, clock, includeAttribution: false});
  let anchor;
  try {
    const {id, revision} = ledger.save({name: '整场跨户复查', accounts: [first, second]});
    anchor = ledger.start({id, revision});
    for (const [at, amounts] of [[opening, [100, 40]], [before, [150, 90]], [middle, [250, 140]], [closing, [350, 190]]]) {
      now = at;
      assert.ok(ledger.record(apiFrame(first, at, amounts[0])));
      assert.ok(ledger.record(apiFrame(second, at, amounts[1])));
    }
  } finally { ledger.close(); }

  const scope = {anchorId: anchor.id, ...first};
  const sessionId = anchor.activeSession.id;
  const store = createManagedLearning({directory, clock});
  const forecast = {horizonMinutes: 2, hold: {spendFen: [200, 300], orders: [1, 2]},
    proposed: {spendFen: [250, 350], orders: [1, 3]}, reviewWhen: '收场后确认企业乙实单'};
  const targets = {targetCostFen: 90, targetOrderCount: 4};
  try {
    now = before + 10_000;
    const card = store.save(scope, {baseVersion: 0, text: '先核对旧时点用过的经验', active: true});
    const sample = {id: anchor.id, session: anchor.activeSession,
      accounts: [first, second], managedSpend: {from: opening, asOf: before, complete: true,
        basis: 'oceanengine-api-ledger-observation-v1', accounts: [{...first, spendFen: 50}, {...second, spendFen: 50}]},
      managedOrderWindows: [{from: opening, to: before, asOf: orderScanAt, count: 1, status: 'ready', partial: false}]};
    const evidence = managedEvidence({...sample, managedPolicy: {...first, ...targets}}, now);
    assert.equal(evidence.complete, true);
    const references = [{id: card.id, version: card.version}];
    store.record(scope, {id: 'closing-decision', sessionId, at: now, evidence, summary: '等待收场观察整场变动', references,
      decisionContext: {...targets, promptVersion: '离线回补测试', offeredReferences: references, offeredCases: []}, forecast, actions: []});
    now = closing + 5_000;
    store.save(scope, {id: card.id, baseVersion: card.version, text: '现行经验已经更新', active: false});
    const secondEvidence = managedEvidence({...sample, managedPolicy: second}, now);
    store.record({anchorId: anchor.id, ...second}, {id: 'decision-after-last-report', sessionId, at: now,
      evidence: secondEvidence, summary: '日报最后读点之后的决定仍待观察', references: [], actions: []});
  } finally { store.close(); }

  const lookupWindows = [];
  const orders = {
    start() {}, close() {},
    state(name, session) {
      const cutoff = session?.endedAt ?? now;
      if (name && session) lookupWindows.push({start: session.startedAt, cutoff, orderScanAt});
      const paidThrough = Math.min(cutoff, orderScanAt);
      return {status: session?.endedAt != null && orderScanAt < cutoff ? 'stale' : 'ready',
        partial: false, loading: false, asOf: orderScanAt,
        count: paidThrough >= endedAt ? 5 : paidThrough >= closing ? 4 : paidThrough >= middle ? 3 : orderScanAt > closing ? 2 : 1};
    },
  };
  const sources = {
    async listAccounts() { return {accounts: secondAuthorized ? [first, second] : [first]}; },
    async checkAccess(account) { return account.accountId === first.accountId || secondAuthorized; },
    async captureApi() { return null; },
    async captureBrowser() { return null; },
    close() {},
  };
  async function startApp() {
    app = await serveSimple({port: 0, directory, clock, sources, orders, closedAdPlatform: {}, bridgeFactory: () => null,
      ai: {status: async () => ({connected: false}), close() {}}, preferences: {read: () => ({}), close() {}}});
    const status = await until(() => get('/api/state?view=center'), value => !value.directory.loading && value.accounts.length > 0);
    csrf = status.csrf;
  }
  async function get(path, input) {
    const response = await fetch(new URL(path, app.url), {signal: AbortSignal.timeout(3_000), ...(input !== undefined && {
      method: 'POST', headers: {'Content-Type': 'application/json', 'X-CSRF-Token': csrf}, body: JSON.stringify(input),
    })});
    const value = await response.json();
    assert.equal(response.status, 200, JSON.stringify(value));
    return value;
  }
  const experience = (account = first) => get(`/api/managed-learning?${new URLSearchParams({id: anchor.id, ...account})}`);

  await startApp();
  const pending = await until(experience, value => value.cases[0]?.review);
  assert.notEqual(pending.cases[0].review.status, 'observed');

  // Both advertising editions now have newer receipts than the order scan.
  // The center must use the latest proved cutoff covered by the order scan.
  now = closing + 20_000;
  orderScanAt = middle + 5_000;
  await get('/api/accounts', {});
  const lagged = await until(experience, value => value.cases[0]?.review?.status === 'observed');
  assert.equal(lagged.cases[0].review.evidence.asOf, middle);
  assert.equal(lagged.cases[0].review.deltaSpendFen, 150);

  now = endedAt + 5_000;
  await get('/api/end', {id: anchor.id, revision: anchor.revision, sessionId, endedAt});

  await app.close();
  now = endedAt + 60_000;
  orderScanAt = now;
  await startApp();
  const observed = await until(experience, value => value.cases[0]?.review?.evidence?.asOf === closing);
  const [decision] = observed.cases;
  assert.equal(decision.evidence.asOf, before);
  assert.equal(decision.review.deltaSpendFen, 300);
  assert.equal(decision.review.deltaOrders, 2);
  assert.equal(decision.review.revisedBaselineOrders, 2);
  assert.partialDeepStrictEqual(decision.review.evidence, {...targets, costPerOrderFen: 100, costStatus: 'above', orderStatus: 'met'});
  assert.equal(decision.review.evidence.orders, 4);
  assert.match(decision.review.evidence.note, /下播前余段待核/u);
  const late = await until(() => experience(second), value => value.cases[0]?.review?.evidence?.asOf === closing);
  assert.equal(late.cases[0].review.status, 'pending');
  assert.equal(late.cases[0].review.deltaOrders, null);
  assert.deepEqual(late.cards, []);
  assert.deepEqual(decision.forecast, forecast);
  assert.equal(decision.references[0].version, 1);
  assert.equal(decision.references[0].text, '先核对旧时点用过的经验');
  const automatic = observed.cards.find(card => card.source === 'automatic');
  assert.equal(automatic.sourceSessionId, sessionId);
  assert.ok(lookupWindows.some(window => window.start === opening && window.cutoff === closing && window.orderScanAt > closing));

  await app.close();
  await startApp();
  const afterRestart = await experience();
  assert.deepEqual(afterRestart.cases, observed.cases);
  assert.deepEqual(afterRestart.cards, observed.cards);

  secondAuthorized = false;
  await get('/api/accounts', {});
  const hidden = await experience();
  assert.deepEqual(hidden.cases, []);
  assert.deepEqual(hidden.cards.map(card => card.source), ['manual']);
});
