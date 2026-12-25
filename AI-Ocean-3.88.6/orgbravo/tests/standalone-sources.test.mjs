import assert from 'node:assert/strict';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createStandaloneBridge, createStandaloneSources} from '../src/standalone/sources.mjs';

const scope = {company: 'orgalpha', accountId: '123456789012345678'};
const now = Date.parse('2026-12-10T12:00:00+08:00');
const snapshot = {...scope, version: 1, observedAt: now, status: 'ok', rooms: [], identities: []};

test('报表只发送企业和完整户号，账户错配与浏览器撤权均拒绝', async t => {
  const calls = [];
  const sources = createStandaloneSources({clock: () => now, platform: {capture() { assert.fail('撤权后不能调用浏览器'); }},
    async call(op, input) {
      calls.push([op, input]);
      if (op === 'accounts') return {accounts: [{...scope, name: '测试', extra: '忽略'}]};
      if (op === 'access') return {allowed: false};
      return {...scope, accountId: '1', source: 'oceanengine-api', sampledAt: now, completedAt: now,
        statDate: '2026-12-10', editionReports: {}};
    }});
  t.after(() => sources.close());
  const local = {...scope, anchorId: '本机编号', anchorName: '本机昵称'};
  assert.deepEqual((await sources.listAccounts()).accounts, [{...scope, name: '测试'}]);
  await assert.rejects(sources.captureApi(local), /账户/);
  await assert.rejects(sources.captureBrowser(local), {status: 403});
  assert.deepEqual(calls, [['accounts', {}], ['report', scope], ['access', scope]]);
});

test('绑定只触发只读房间轮询，解绑取消回执，今日场次及目录沿用校验', async t => {
  const calls = [], seen = [];
  let signal, finish;
  const bridge = createStandaloneBridge({clock: () => now, onLiveRooms: (account, value) => seen.push(value),
    async call(op, body, stop) {
      calls.push([op, body]);
      if (op === 'rooms') {
        signal = stop;
        await new Promise(resolve => { finish = resolve; });
        return {snapshot};
      }
      const counts = {pending: 0, failed: 0, total: 1};
      if (op === 'directory') return {...counts, rows: [{...scope, observedAt: now, identities: []}]};
      if (op === 'overview') return {company: scope.company, date: '2026-12-10', authorizationGeneration: 'a',
        accounts: [{accountId: scope.accountId, status: 'pending', observedAt: null}], sources: []};
      return {...counts, snapshots: [snapshot], names: []};
    }});
  t.after(() => { finish?.(); return bridge.close(); });
  const accounts = [{...scope, name: '不发送'}];
  bridge.setAccounts(accounts);
  await delay(20);
  bridge.setAccounts([]);
  assert.equal(signal.aborted, true);
  finish();
  assert.deepEqual((await bridge.todayLiveRooms(accounts)).snapshots, [snapshot]);
  assert.deepEqual((await bridge.todayLiveRooms(accounts, undefined, scope.company)).snapshots, [snapshot]);
  assert.equal((await bridge.awemeDirectory(accounts)).rows.length, 1);
  assert.equal((await bridge.todayLiveOverview(accounts, undefined, scope.company, [scope.accountId])).accounts.length, 1);
  assert.deepEqual(seen, []);
  assert.deepEqual(calls, [['rooms', scope], ['today', {accounts: [scope]}],
    ['company-today', {company: scope.company, accounts: [scope]}], ['directory', {accounts: [scope]}],
    ['overview', {company: scope.company, accounts: [scope], priorityAccountIds: [scope.accountId]}]]);
});

function clockFixture(t, at = now, fixed = false) {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: at});
  const observedAt = at + 9;
  const reply = {company: scope.company, date: '2026-12-10', authorizationGeneration: 'verified',
    accounts: [{accountId: scope.accountId, status: 'ready', observedAt: at + 5, authorizedSince: at + 5}],
    sources: [{accountId: scope.accountId, anchorId: '124', roomId: '125', handle: 'fixture', nickname: null,
      state: 'LIVING', startedAt: at - 60_000, endedAt: null, observedAt, firstActivityAt: observedAt, lastActiveAt: observedAt}]};
  let calls = 0;
  const bridge = createStandaloneBridge({clock: fixed ? () => at : Date.now, call(op) {
    assert.equal(op, 'overview');
    calls++;
    return structuredClone(reply);
  }});
  t.after(() => bridge.close());
  return {reply, calls: () => calls, read: signal => bridge.todayLiveOverview([scope], signal, scope.company)};
}

test('场次总览只取一次，等本机赶上领先 9 毫秒的房间回执后按原时间交付', async t => {
  const env = clockFixture(t);
  let settled = false;
  const work = env.read().then(value => { settled = true; return value; }, error => { settled = true; return {error}; });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(8);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  t.mock.timers.tick(2);
  assert.deepEqual(await work, env.reply);
  assert.equal(env.calls(), 1);
});

test('仅授权起点略快时等待本机实际走时，不修改起点或重复请求', async t => {
  const started = Date.now(), clock = () => now + Date.now() - started;
  let calls = 0, proof;
  const bridge = createStandaloneBridge({clock, call() {
    calls++;
    proof = clock() + 9;
    return {company: scope.company, date: '2026-12-10', authorizationGeneration: 'new-authority',
      accounts: [{accountId: scope.accountId, status: 'pending', observedAt: null, authorizedSince: proof}], sources: []};
  }});
  t.after(() => bridge.close());
  const result = await bridge.todayLiveOverview([scope], undefined, scope.company);
  assert.equal(calls, 1);
  assert.ok(clock() >= proof);
  assert.equal(result.accounts[0].authorizedSince, proof);
});

test('场次总览拒绝大幅未来、错户和撤权回执，并可取消毫秒等待', async t => {
  for (const scenario of ['超限', '错企', '错户', '撤权', '取消', '固定时钟', '跨日']) {
    await t.test(scenario, async st => {
      const at = scenario === '跨日' ? Date.parse('2026-12-10T23:59:59.980+08:00') : now;
      const env = clockFixture(st, at, scenario === '固定时钟');
      const row = env.reply.accounts[0], room = env.reply.sources[0];
      if (scenario === '超限') room.lastActiveAt = room.firstActivityAt = room.observedAt = at + 251;
      if (scenario === '错企') env.reply.company = 'orgbravo';
      if (scenario === '错户') row.accountId = '99';
      if (scenario === '撤权') env.reply.accounts = [{accountId: scope.accountId, status: 'denied', observedAt: null}];
      const controller = new AbortController();
      const work = env.read(controller.signal);
      const checked = assert.rejects(work, error => scenario === '取消' ? controller.signal.aborted :
        error.status === (scenario === '跨日' ? 409 : 502));
      await new Promise(resolve => setImmediate(resolve));
      if (scenario === '取消') controller.abort();
      else if (scenario === '跨日') st.mock.timers.tick(25);
      else if (scenario === '固定时钟') st.mock.timers.tick(10);
      await checked;
      assert.equal(env.calls(), 1);
    });
  }
});
