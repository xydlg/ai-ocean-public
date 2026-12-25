import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setImmediate as tick} from 'node:timers/promises';
import {createCenterWorkspace} from '../src/simple/center-workspace.mjs';

const account = {company: 'orgalpha', accountId: '123456789012345678'};
const totals = {spendFen: 1200, impressions: 100, clicks: 8, conversions: 1};
const empty = {spendFen: 0, impressions: 0, clicks: 0, conversions: 0};

async function fixture(t, {localApi, ordersFactory} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'standalone-sources-'));
  let now = Date.parse('2026-12-08T11:00:00+08:00'), access = true;
  const clock = () => now;
  const reports = [], bindings = [], stopped = [], effects = [];
  const base = source => ({...account, source, statDate: '2026-12-08', sampledAt: now, completedAt: now, collectionStatus: 'ok'});
  const sources = {
    listAccounts: async () => ({accounts: [account]}),
    async checkAccess() {
      if (access instanceof Error) throw access;
      return access;
    },
    async captureApi({company, accountId}) {
      reports.push({company, accountId});
      return {...base('oceanengine-api'), reportEdition: 'both', ...totals, editionReports: {
        standard: {status: 'ok', totals, errors: {}, apiReports: {}},
        marketing: {status: 'ok', totals: empty, errors: {}, apiReports: {}},
      }};
    },
    async captureBrowser() {
      const group = {status: 'ok', projectCount: 0, capturedAt: now, platformAt: now, ...empty, paid: 0, projects: []};
      return {...base('oceanengine-browser'), browserEditions: {standard: group, marketing: group}};
    },
    close() { stopped.push('sources'); },
  };
  const workspace = createCenterWorkspace({directory, sources, clock, ordersFactory,
    selection: {read: () => null}, goals: {get: () => ({revision: 0, targetCostFen: null, spendAlertFen: null})},
    ai: {status: async () => ({connected: true, sharing: true}), cachedModels: () => ['fake-model'],
      analyze() { effects.push('analyze'); }},
    preferences: {read: () => ({model: 'fake-model'})},
    closedAdPlatform: {}, controlFactory: () => ({close() {}, release() {}, apply() { effects.push('apply'); }}),
    bridgeFactory: () => ({...(localApi !== undefined && {localApi}), roomAvailability: () => true,
      setAccounts(accounts) { bindings.push(accounts); }, state: () => ({status: 'ready'}),
      close() { stopped.push('bridge'); }}),
  });
  let closing;
  const close = () => closing ??= workspace.close();
  t.after(async () => {
    try { await close(); }
    finally { await rm(directory, {recursive: true, force: true}); }
  });
  await workspace.start();
  async function add() {
    await workspace.command('anchor', {name: '模拟主播', accounts: [account]});
    const [row] = (await workspace.state()).anchors;
    return row;
  }
  return {workspace, add, bindings, reports, clock, close, stopped, effects,
    advance() { now += 1000; }, setAccess(value) { access = value; }};
}

for (const localApi of [undefined, true]) {
  test(localApi ? '单机直播桥接保留绑定户本地 API 采集' : '原远端桥接不重复采集绑定户的本地 API', async t => {
    const f = await fixture(t, {localApi});
    const {id} = await f.add();
    assert.deepEqual(f.bindings.at(-1), [account]);
    for (let round = 1; round <= 2; round++) {
      if (round === 2) {
        f.advance();
        await f.workspace.command('collect', {id});
      }
      await tick();
      const {api} = f.workspace.detail(id).anchor.readings[0];
      assert.equal(api.loading, false);
      assert.equal(api.error, null);
      if (localApi) {
        assert.deepEqual(f.reports, Array(round).fill(account));
        assert.equal(api.data.sampledAt, f.clock());
        assert.equal(api.data.spendFen, totals.spendFen);
      } else {
        assert.deepEqual(f.reports, []);
        assert.equal(api.data, null);
      }
    }
  });
}

test('注入数据源后仍启用订单工厂，实时获取主播名称和时钟，退出时清理', async t => {
  const calls = [], reads = [];
  let context;
  const f = await fixture(t, {localApi: true, ordersFactory(options) {
    context = options;
    calls.push('factory');
    return {
      start() { calls.push('start'); },
      state(name, session) {
        if (!session) return {status: 'ready'};
        reads.push({name, startedAt: session.startedAt});
        return {status: 'ready', count: 3, asOf: options.clock(), partial: false};
      },
      close() { calls.push('close'); },
    };
  }});
  assert.deepEqual(calls, ['factory', 'start']);
  assert.equal(context.clock, f.clock);
  assert.deepEqual(context.getAnchorNames(), []);
  const {id, revision} = await f.add();
  assert.deepEqual(context.getAnchorNames(), ['模拟主播']);
  await f.workspace.command('anchor', {id, revision, name: '更名主播', accounts: [account]});
  assert.deepEqual(context.getAnchorNames(), ['更名主播']);
  const current = f.workspace.detail(id).anchor;
  await f.workspace.command('start', {id, revision: current.revision});
  f.advance();
  const active = f.workspace.detail(id).anchor;
  assert.deepEqual(reads.at(-1), {name: '更名主播', startedAt: active.activeSession.startedAt});
  assert.equal(active.businessOrders.asOf, f.clock());
  assert.equal(active.metrics.sessionPaid, 3);
  assert.equal(active.metrics.paidBasis, 'orgbravo-orders');
  await f.close();
  assert.deepEqual(calls, ['factory', 'start', 'close']);
  assert.deepEqual(f.stopped.sort(), ['bridge', 'sources']);
});

for (const access of [false, new Error('模拟授权服务不可用')]) {
  test('单机广告户授权' + (access ? '核实抛错' : '已撤销') + '时不启用托管', async t => {
    const f = await fixture(t, {localApi: true});
    const {id, revision} = await f.add();
    await f.workspace.command('start', {id, revision});
    await tick();
    const row = f.workspace.detail(id).anchor;
    f.setAccess(access);
    await assert.rejects(f.workspace.command('mode', {id, revision: row.revision, mode: 'managed',
      modeVersion: row.ai.version, sessionId: row.activeSession.id}), access ? /模拟授权服务不可用/ : {status: 403});
    assert.equal(f.workspace.detail(id).anchor.ai.mode, 'off');
    assert.deepEqual(f.effects, []);
  });
}
