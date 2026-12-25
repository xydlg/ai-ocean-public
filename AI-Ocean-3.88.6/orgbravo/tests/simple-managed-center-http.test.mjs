import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {serveSimple} from '../src/simple/server.mjs';

const first = {company: 'orgalpha', accountId: '123456789012345678'};
const second = {company: 'orgbravo', accountId: '123456789012345679'};
const accountKey = ({company, accountId}) => `${company}/${accountId}`;
const path = '/api/managed-learning';
const update = (text, changes = {}) => ({baseVersion: 0, text, active: true, ...changes});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'simple-managed-center-http-'));
  const configured = [first, second];
  const accessDenied = new Set();
  let catalog = configured;
  let app, csrf, accessGate;
  t.after(async () => {
    try { await app?.close(); }
    finally { await rm(directory, {recursive: true, force: true}); }
  });
  const sources = {
    async listAccounts() {
      return {accounts: catalog.map(account => ({...account, name: '离线账户 ' + account.accountId})), errors: {}};
    },
    async checkAccess(scope) {
      if (accessGate?.key === accountKey(scope)) {
        const gate = accessGate;
        accessGate = undefined;
        gate.entered.resolve();
        await gate.blocked.promise;
      }
      return catalog.some(account => accountKey(account) === accountKey(scope)) && !accessDenied.has(accountKey(scope));
    },
    async captureApi() { return null; },
    async captureBrowser() { return null; },
    close() {},
  };
  async function start() {
    app = await serveSimple({port: 0, directory, sources, closedAdPlatform: {}, bridgeFactory: () => null,
      ai: {status: async () => ({connected: false}), close() {}}, preferences: {read: () => ({}), close() {}}});
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline) {
      const {value} = await request('/api/state?view=center');
      if (!value.directory.loading && value.accounts.length === catalog.length) {
        csrf = value.csrf;
        return;
      }
      await delay(15);
    }
    assert.fail('授权账户目录未加载');
  }
  async function request(route, {input, headers, token = csrf} = {}) {
    const writing = input !== undefined;
    const response = await fetch(new URL(route, app.url), {method: writing ? 'POST' : 'GET',
      headers: {...writing && {'Content-Type': 'application/json', ...token && {'X-CSRF-Token': token}}, ...headers},
      body: writing ? JSON.stringify(input) : undefined, signal: AbortSignal.timeout(5_000)});
    return {status: response.status, value: await response.json(), route};
  }
  const scoped = (id, scope) => `${path}?${new URLSearchParams({id, ...scope})}`;
  const postAnchor = async input => accepted(await request('/api/anchor', {input})).anchors.find(row => row.name === input.name);
  await start();
  return {
    request,
    read(id, scope, headers) { return request(scoped(id, scope), {headers}); },
    write(id, scope, input, options) { return request(scoped(id, scope), {...options, input}); },
    postAnchor,
    async setCatalog(next) { catalog = next; accepted(await request('/api/accounts', {input: {}})); },
    setAccess(scope, allowed) { if (allowed) accessDenied.delete(accountKey(scope)); else accessDenied.add(accountKey(scope)); },
    holdAccess(scope) {
      const entered = Promise.withResolvers(), blocked = Promise.withResolvers();
      accessGate = {key: accountKey(scope), entered, blocked};
      return {entered: entered.promise, release: blocked.resolve};
    },
    async restart() { await app.close(); await start(); },
  };
}

function accepted({status, value, route}, expected = 200) {
  assert.equal(status, expected, `${route}: ${JSON.stringify(value)}`);
  return value;
}

test('下播主播可维护经验，版本冲突仅提交一次，撤回和恢复跨重启保留', {timeout: 15_000}, async t => {
  const f = await fixture(t);
  const {id, activeSession} = await f.postAnchor({name: '下播主播', accounts: [first]});
  assert.equal(activeSession, null);
  const before = accepted(await f.read(id, first));
  assert.deepEqual(before.cards, []);
  assert.deepEqual(before.cases, []);
  const {card: created} = accepted(await f.write(id, first, update('先核对同一业务截止的整场证据')));
  assert.equal(typeof created.id, 'string');
  assert.equal(created.version, 1);
  assert.equal(created.active, true);
  assert.equal(created.source, 'manual');
  assert.equal(created.text, '先核对同一业务截止的整场证据');

  const edits = await Promise.all(['加上同期优惠记录', '加上商品范围记录'].map(text =>
    f.write(id, first, update(text, {id: created.id, baseVersion: created.version}))));
  assert.deepEqual(edits.map(result => result.status).sort(), [200, 409]);
  const {card: edited} = accepted(edits.find(result => result.status === 200));
  assert.equal(edited.version, 2);
  assert.match(accepted(edits.find(result => result.status === 409), 409).error, /经验|版本|更新|刷新/u);

  const {card: withdrawn} = accepted(await f.write(id, first,
    update(edited.text, {id: edited.id, baseVersion: edited.version, active: false})));
  assert.equal(withdrawn.version, 3);
  assert.equal(withdrawn.active, false);
  await f.restart();
  const {cards: inactive} = accepted(await f.read(id, first));
  assert.equal(inactive.length, 1);
  assert.partialDeepStrictEqual(inactive[0], {id: edited.id, version: 3, text: edited.text, active: false});
  const {card: restored} = accepted(await f.write(id, first,
    update(withdrawn.text, {id: withdrawn.id, baseVersion: withdrawn.version})));
  const {cards} = accepted(await f.read(id, first));
  assert.partialDeepStrictEqual(restored, {id: edited.id, version: 4, text: edited.text, active: true});
  assert.equal(cards.length, 1);
  assert.partialDeepStrictEqual(cards[0], {id: restored.id, version: 4, text: restored.text, active: true});
});

test('经验读写校验同源、CSRF、企业户和主播当前绑定及授权', {timeout: 15_000}, async t => {
  const f = await fixture(t);
  const one = await f.postAnchor({name: '绑定甲户', accounts: [first]});
  const two = await f.postAnchor({name: '绑定乙户', accounts: [second]});
  const empty = await f.postAnchor({name: '未绑定', accounts: []});
  const {card} = accepted(await f.write(one.id, first, update('甲户场次经验')));
  const {card: other} = accepted(await f.write(two.id, second, update('乙户场次经验')));
  const change = update('越权写入', {id: card.id, baseVersion: card.version});

  for (const headers of [{Origin: 'https://external.example'}, {'Sec-Fetch-Site': 'cross-site'}]) {
    accepted(await f.read(one.id, first, headers), 403);
    accepted(await f.write(one.id, first, change, {headers}), 403);
  }
  for (const token of [null, 'invalid']) accepted(await f.write(one.id, first, change, {token}), 403);
  accepted(await f.request(path), 400);
  accepted(await f.request(path, {input: change}), 400);
  accepted(await f.request(`${path}?id=${one.id}&company=orgalpha&company=orgbravo&accountId=${first.accountId}`), 400);
  accepted(await f.read(one.id, {company: 'unknown', accountId: first.accountId}), 400);
  accepted(await f.read(one.id, {company: first.company, accountId: 'invalid'}), 400);
  accepted(await f.read('00000000-0000-4000-8000-000000000001', first), 404);
  accepted(await f.write(one.id, first, {...change, ...second}), 400);

  const wrongCompany = {...first, company: second.company};
  for (const [id, scope] of [[one.id, second], [one.id, wrongCompany], [two.id, first], [empty.id, first]]) {
    accepted(await f.read(id, scope), 403);
    accepted(await f.write(id, scope, update('跨户经验')), 403);
  }
  accepted(await f.write(two.id, second, change), 409);
  accepted(await f.write(two.id, second, {...change, baseVersion: 0}), 409);

  f.setAccess(first, false);
  accepted(await f.read(one.id, first), 403);
  accepted(await f.write(one.id, first, change), 403);
  await f.setCatalog([second]);
  accepted(await f.read(one.id, first), 403);
  accepted(await f.write(one.id, first, change), 403);
  assert.deepEqual(accepted(await f.read(two.id, second)).cards.map(({id, version}) => [id, version]), [[other.id, 1]]);

  f.setAccess(first, true);
  await f.setCatalog([first, second]);
  assert.deepEqual(accepted(await f.read(one.id, first)).cards.map(({id, version}) => [id, version]), [[card.id, 1]]);
  const access = f.holdAccess(first);
  const writing = f.write(one.id, first, change);
  let unbound;
  try {
    await Promise.race([access.entered, writing.then(() => assert.fail('经验写入须重新核实广告户授权'))]);
    unbound = await f.postAnchor({id: one.id, revision: one.revision, name: one.name, accounts: []});
    await f.postAnchor({id: empty.id, revision: empty.revision, name: empty.name, accounts: [first]});
  } finally {
    access.release();
    await writing;
  }
  accepted(await writing, 403);
  accepted(await f.read(one.id, first), 403);
  accepted(await f.write(one.id, first, change), 403);
  const newOwner = accepted(await f.read(empty.id, first));
  assert.deepEqual(newOwner.cards, []);
  assert.deepEqual(newOwner.cases, []);
  const liveOwner = accepted(await f.request(`/api/detail?id=${empty.id}`)).anchor;
  await f.postAnchor({id: empty.id, revision: liveOwner.revision, name: empty.name, accounts: []});
  await f.postAnchor({id: one.id, revision: unbound.revision, name: one.name, accounts: [first]});
  assert.deepEqual(accepted(await f.read(one.id, first)).cards.map(({id, version}) => [id, version]), [[card.id, 1]]);
});

test('经验列表的翻页游标保持同户范围，并可更新较早的版本', {timeout: 15_000}, async t => {
  const f = await fixture(t);
  const one = await f.postAnchor({name: '分页主账号', accounts: [first]});
  const two = await f.postAnchor({name: '分页旁账号', accounts: [second]});
  const {card: older} = accepted(await f.write(one.id, first, update('首条经验')));
  for (let i = 1; i <= 30; i++) accepted(await f.write(one.id, first, update(`第 ${i + 1} 条经验`)));
  const firstPage = accepted(await f.read(one.id, first));
  assert.equal(firstPage.cards.length, 30);
  assert.equal(typeof firstPage.nextBefore, 'string');
  assert.ok(firstPage.cards.every(card => card.id !== older.id));
  const page = (id, scope, before) => f.request(`${path}?${new URLSearchParams({id, ...scope, before})}`);
  const secondPage = accepted(await page(one.id, first, firstPage.nextBefore));
  assert.deepEqual(secondPage.cards, [older]);
  assert.equal(secondPage.nextBefore, null);
  assert.deepEqual(accepted(await page(two.id, second, firstPage.nextBefore)).cards, []);
  accepted(await page(one.id, first, 'invalid.cursor'), 400);
  const {card: edited} = accepted(await f.write(one.id, first,
    update('更新原来的首条经验', {id: older.id, baseVersion: older.version})));
  assert.equal(edited.version, 2);
  assert.deepEqual(accepted(await page(one.id, first, firstPage.nextBefore)).cards, [edited]);
});
