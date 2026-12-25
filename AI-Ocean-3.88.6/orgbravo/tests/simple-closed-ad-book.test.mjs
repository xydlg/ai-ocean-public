import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {promisify} from 'node:util';
import {createClosedAdBook} from '../src/simple/closed-ad-book.mjs';

const account = {company: 'orgbravo', accountId: '1234567890123456789', edition: 'marketing'};
const scope = {requestId: 'create-1', anchorId: 'anchor-42', ...account};
const intent = {...scope, templateId: '张潇 直播模板', templateRevision: 'a'.repeat(64), purpose: 'test'};
const ids = {project: '950000000000000011', promotion: '950000000000000022'};
const opts = {checkAllowed: () => true};
const receipt = (request, source, status, id = request.id) => ({company: request.company, accountId: request.accountId,
  edition: request.edition, layer: request.layer, parentId: request.parentId, id, requestKey: request.requestKey, source, status});

function plan(request) {
  const {company, accountId, edition, templateId, templateRevision} = request;
  return {company, accountId, edition, templateId, templateRevision, status: 'ready', closedOnCreate: true,
    readById: true, deleteById: true, reconcileByKey: true, layers: edition === 'marketing' ? ['project', 'promotion'] : ['project'],
    sourceIds: ['301', '302']};
}

function fixture(t, {createId = layer => ids[layer]} = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'simple-closed-ad-'));
  const books = new Set(), objects = new Map(), calls = [];
  let at = 20_000;
  const clock = () => at;
  const platform = {
    prepare(request) {
      calls.push(['prepare', request.templateRevision]);
      assert.equal(request.enabled, false);
      return plan(request);
    },
    async createLayer(request, {checkAllowed}) {
      calls.push(['create', request.layer, request.requestKey, request.parentId]);
      assert.equal(request.enabled, false);
      assert.equal(request.prepared.templateRevision, request.templateRevision);
      assert.equal(await checkAllowed(), true);
      const id = createId(request.layer);
      objects.set(id, {enabled: false});
      return {...receipt(request, 'create_response', 'created', id), platformRequestId: `platform-${request.layer}`};
    },
    reconcileCreate(request) {
      calls.push(['reconcile_create', request.layer, request.requestKey]);
      return null;
    },
    readLayer(request) {
      calls.push(['read', request.layer, request.id, request.parentId]);
      const object = objects.get(request.id);
      const children = request.layer === 'project' ? {
        childrenComplete: true, childIds: objects.has(ids.promotion) ? [ids.promotion] : [],
      } : {};
      return {...receipt(request, 'readback', object ? 'present' : 'absent'), ...children,
        complete: true, observedAt: clock(), enabled: object?.enabled ?? null,
        budgetFen: request.layer === 'project' ? 20_000 : 8_900};
    },
    async deleteLayer(request, {checkAllowed}) {
      calls.push(['delete', request.layer, request.id, request.parentId, request.requestKey]);
      assert.equal(await checkAllowed(), true);
      assert.equal(request.id, ids[request.layer]);
      if (request.edition === 'marketing' && request.layer === 'project') {
        assert.equal(request.requireEmptyChildren, true);
        assert.equal(objects.has(ids.promotion), false);
      }
      objects.delete(request.id);
      return receipt(request, 'delete_response', 'accepted');
    },
  };
  function open(adapter = platform) {
    const book = createClosedAdBook({directory, platform: adapter, clock});
    books.add(book);
    return book;
  }
  function close(book) {
    books.delete(book);
    book.close();
  }
  t.after(() => {
    for (const book of books) close(book);
    rmSync(directory, {recursive: true, force: true});
  });
  return {book: open(), open, close, platform, calls, objects, directory, advance: (ms = 1) => { at += ms; }};
}

test('按父项目和新单元顺序关闭创建，并反向按完整 ID 删除及独立回读', async t => {
  const {book, objects, calls, open, close} = fixture(t);
  objects.set('8801', {enabled: true, name: intent.templateId});
  const created = await book.create(intent, opts);
  assert.equal(created.status, 'verified');
  assert.equal(created.projectId, ids.project);
  assert.equal(created.promotionId, ids.promotion);
  assert.deepEqual(created.layers.map(l => [l.layer, l.enabled, l.verifiedAt]), [
    ['project', false, 20_000], ['promotion', false, 20_000],
  ]);
  assert.deepEqual(calls.filter(([method]) => method !== 'prepare').map(call => call.slice(0, 2)), [
    ['create', 'project'], ['read', 'project'], ['create', 'promotion'], ['read', 'promotion'],
  ]);
  assert.equal(calls.find(([method, layer]) => method === 'create' && layer === 'promotion')[3], ids.project);
  const callCount = calls.length;
  close(book);
  const restarted = open();
  assert.deepEqual(await restarted.create(intent, opts), created);
  assert.equal(calls.length, callCount);
  assert.deepEqual(restarted.list({anchorId: scope.anchorId, ...account}), [created]);
  const cleaned = await restarted.cleanup(scope, opts);
  assert.equal(cleaned.status, 'cleaned');
  assert.equal(cleaned.verifiedAt, null);
  assert.deepEqual(calls.slice(callCount).map(call => call.slice(0, 2)), [
    ['read', 'promotion'], ['delete', 'promotion'], ['read', 'promotion'],
    ['read', 'project'], ['delete', 'project'], ['read', 'project'],
  ]);
  assert.deepEqual([...objects], [['8801', {enabled: true, name: intent.templateId}]]);
  assert.deepEqual(restarted.testExclusions(account), {projectIds: [ids.project], promotionIds: [ids.promotion], blocked: false});
  assert.deepEqual(restarted.testExclusions({...account, edition: 'standard'}), {projectIds: [], promotionIds: [], blocked: false});
  assert.deepEqual(await restarted.cleanup(scope, opts), cleaned);
  assert.deepEqual(await restarted.create(intent, opts), cleaned);
  assert.equal(calls.filter(([method]) => method === 'delete').length, 2);
});

test('稳定请求键冻结主播、企业、完整户号、版本、模板修订、用途和场次', async t => {
  const {book, calls} = fixture(t);
  await book.create(intent, opts);
  for (const changed of [{anchorId: 'other'}, {company: 'orgalpha'}, {accountId: '555'}, {edition: 'standard'},
    {templateId: '同户另一个模板'}, {templateRevision: 'b'.repeat(64)}, {templateRevision: 1},
    {purpose: 'production'}, {sessionId: 'session-1'}]) {
    await assert.rejects(book.create({...intent, ...changed}, opts), {status: 409});
  }
  await assert.rejects(book.inspect({...scope, accountId: '555'}, opts), {status: 404});
  await assert.rejects(book.cleanup({...scope, anchorId: 'other'}, opts), {status: 404});
  assert.throws(() => book.get({...scope, edition: ['marketing']}), {status: 400});
  for (const templateRevision of ['', '\u0000版本', ' x ', 'x'.repeat(257), 0, 1.5, {}]) {
    await assert.rejects(book.create({...intent, requestId: 'another', templateRevision}, opts), {status: 400});
  }
  assert.equal(calls.filter(([method]) => method === 'create').length, 2);
});

test('停用要独立回读同户、同版、同层和新 ID，模板回显不能用于继续建单', async t => {
  const {book, platform, calls} = fixture(t);
  const goodRead = platform.readLayer;
  for (const invalid of [
    {company: 'orgalpha'}, {accountId: '77'}, {edition: 'standard'}, {parentId: '112'},
    {id: '123456'}, {source: 'create_response'}, {observedAt: 19_999}, {complete: false},
  ]) {
    platform.readLayer = request => ({...goodRead(request), ...invalid});
    const pending = await book.create(intent, opts);
    assert.equal(pending.status, 'awaiting_readback');
    assert.equal(pending.projectId, ids.project);
    assert.equal(pending.promotionId, null);
  }
  platform.readLayer = request => ({...goodRead(request), enabled: true});
  assert.equal((await book.create(intent, opts)).status, 'unsafe');
  platform.readLayer = goodRead;
  assert.equal((await book.inspect(scope, opts)).status, 'awaiting_readback');
  assert.equal(calls.filter(([method]) => method === 'create').length, 1);
  assert.equal((await book.create(intent, opts)).status, 'verified');
  assert.equal(calls.filter(([method]) => method === 'create').length, 2);
});

test('超时重启后只按原请求查回执，拒绝同名、模板来源及改键的结果', async t => {
  const {book, open, close, platform, calls, objects} = fixture(t);
  const submit = platform.createLayer;
  platform.createLayer = async request => {
    await submit(request, {checkAllowed: request.checkAllowed});
    throw new Error('response lost');
  };
  assert.equal((await book.create(intent, opts)).status, 'uncertain');
  close(book);
  const recovered = open();
  assert.deepEqual(recovered.testExclusions(account), {projectIds: [], promotionIds: [], blocked: true});
  const requestKey = recovered.get(scope).layers[0].requestKey;
  for (const fake of [{source: 'same_name'}, {requestKey: 'different-key'}, {id: '301'}, {id: Number(ids.project)}]) {
    platform.reconcileCreate = request => ({...receipt(request, 'request_receipt', 'created', ids.project), ...fake});
    const pending = await recovered.create(intent, opts);
    assert.equal(pending.status, 'uncertain');
    assert.equal(pending.projectId, null);
  }
  assert.equal(calls.filter(([method]) => method === 'create').length, 1);
  platform.reconcileCreate = request => {
    assert.equal(request.requestKey, requestKey);
    assert.equal(request.layer, 'project');
    return receipt(request, 'request_receipt', 'created', ids.project);
  };
  assert.equal((await recovered.inspect(scope, opts)).projectId, ids.project);
  assert.equal(recovered.testExclusions(account).blocked, false);
  assert.equal(objects.has(ids.promotion), false);
  platform.createLayer = submit;
  assert.equal((await recovered.create(intent, opts)).status, 'verified');
});

test('已有创建记录的新 ID 不可被另一请求认领或删除', async t => {
  const {book, platform, calls, objects} = fixture(t);
  const production = {...intent, purpose: 'production', sessionId: 'live-1'};
  assert.equal((await book.create(production, opts)).status, 'verified');
  const trial = {...intent, requestId: 'test-duplicate-id'};
  platform.createLayer = request => receipt(request, 'create_response', 'created', ids.project);
  assert.equal((await book.create(trial, opts)).status, 'uncertain');
  assert.equal((await book.cleanup(trial, opts)).status, 'cleanup_pending');
  assert.deepEqual(book.list({anchorId: scope.anchorId}).map(row => [row.status, row.projectId]), [
    ['cleanup_pending', null], ['verified', ids.project],
  ]);
  assert.equal(calls.some(([method]) => method === 'delete'), false);
  assert.deepEqual([...objects.keys()], [ids.project, ids.promotion]);
});

test('测试排除结果由本次账本提交决定，调用方改写回包不影响后续读取', async t => {
  const {book, open} = fixture(t);
  const peer = open();
  const empty = {projectIds: [], promotionIds: [], blocked: false};
  const complete = {projectIds: [ids.project], promotionIds: [ids.promotion], blocked: false};
  for (const reader of [book, peer]) assert.deepEqual(reader.testExclusions(account), empty);
  await book.create(intent, opts);
  for (const reader of [book, peer]) {
    const first = reader.testExclusions(account);
    assert.deepEqual(first, complete);
    first.projectIds.pop();
    const next = reader.testExclusions(account);
    assert.deepEqual(next, complete);
    next.promotionIds.push('999');
    next.blocked = true;
    assert.deepEqual(reader.testExclusions(account), complete);
    assert.deepEqual(reader.testExclusions({...account, edition: 'standard'}), empty);
  }
  await peer.cleanup(intent, opts);
  assert.deepEqual(book.testExclusions(account), complete);
  assert.equal(book.testObjectConflict(account, ids.project), 'matched');
  assert.equal(book.testObjectConflict(account, '0', ids.promotion), 'matched');
  assert.equal(book.testObjectConflict(account, ids.promotion, ids.project), null);
  assert.equal(book.testObjectConflict({...account, edition: 'standard'}, ids.project), null);
  assert.equal(book.testObjectConflict({...account, company: 'orgalpha'}, ids.project), null);
  assert.equal(book.testObjectConflict({...account, accountId: '100'}, ids.project), null);
});

test('两连接并发只发一次，清理请求会封住尚未提交的子层', async t => {
  const {book, open, close, platform, calls} = fixture(t);
  const second = open();
  const blocked = {...intent, requestId: 'another-operation'};
  const released = Promise.withResolvers(), started = Promise.withResolvers();
  const submit = platform.createLayer;
  platform.createLayer = async (request, options) => {
    const reply = await submit(request, options);
    started.resolve();
    await released.promise;
    return reply;
  };
  const first = book.create(intent, opts);
  await started.promise;
  try {
    assert.equal((await second.create(intent, opts)).status, 'uncertain');
    assert.deepEqual(second.testExclusions(account), {projectIds: [], promotionIds: [], blocked: true});
    assert.equal(second.testObjectConflict(account, '123'), 'pending');
    await assert.rejects(second.create(blocked, opts), {status: 409, message: /待核实或待清理/u});
    assert.equal((await second.cleanup(scope, opts)).status, 'cleanup_pending');
    assert.equal(calls.filter(([method]) => method === 'delete').length, 0);
  } finally {
    released.resolve();
  }
  assert.equal((await first).status, 'cleanup_pending');
  assert.equal(second.testObjectConflict(account, '123'), null);
  assert.deepEqual(second.testExclusions(account), {projectIds: [ids.project], promotionIds: [], blocked: false});
  assert.equal((await second.cleanup(scope, opts)).status, 'cleaned');
  assert.deepEqual(book.testExclusions(account), {projectIds: [ids.project], promotionIds: [], blocked: false});
  close(book);
  close(second);
  const restarted = open();
  await assert.rejects(restarted.create(blocked, opts), {status: 409, message: /同版.*测试.*回收/u});
  assert.equal(restarted.get(blocked).status, 'failed');
  assert.deepEqual(calls.filter(([method]) => method === 'create').map(([, layer]) => layer), ['project']);
  assert.deepEqual(calls.filter(([method]) => method === 'delete').map(([, layer]) => layer), ['project']);
});

for (const pausedAt of ['权限校验', '模板准备']) {
  test(`同户同版已回收另一测试请求，拦住停在${pausedAt}的旧键`, async t => {
    const usedLayers = new Set();
    const {book, open, platform, calls} = fixture(t, {createId(layer) {
      if (usedLayers.has(layer)) return `${ids[layer]}1`;
      usedLayers.add(layer);
      return ids[layer];
    }});
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const stale = {...intent, requestId: 'paused-test'};
    const second = open({...platform, async prepare(request) {
      if (pausedAt === '模板准备') {
        entered.resolve();
        await release.promise;
      }
      return platform.prepare(request);
    }});
    const delayed = assert.rejects(second.create(stale, {async checkAllowed() {
      if (pausedAt === '权限校验') {
        entered.resolve();
        await release.promise;
      }
      return true;
    }}), {status: 409, message: /同版.*测试.*回收/u});
    try {
      await entered.promise;
      assert.equal((await book.create(intent, opts)).status, 'verified');
      assert.equal((await book.cleanup(scope, opts)).status, 'cleaned');
    } finally {
      release.resolve();
      await delayed;
    }

    const denied = second.get(stale);
    assert.equal(denied.status, 'failed');
    assert.equal(denied.projectId, null);
    assert.deepEqual(await book.create(stale, opts), denied);
    assert.deepEqual(calls.filter(([method]) => method === 'create').map(([, layer]) => layer), ['project', 'promotion']);

    const fresh = await book.create({...intent, requestId: 'fresh-test'}, opts);
    assert.equal(fresh.status, 'verified');
    assert.notEqual(fresh.projectId, ids.project);
  });
}

test('原请求仍在准备时，抢先重放其键也使用首次入账时的回收版本', async t => {
  const {book, open, platform, calls} = fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const stale = {...intent, requestId: 'paused-first-prepare'};
  const preparing = open({...platform, async prepare(request) {
    entered.resolve();
    await release.promise;
    return platform.prepare(request);
  }});
  const original = preparing.create(stale, opts);
  try {
    await entered.promise;
    assert.equal((await book.create(intent, opts)).status, 'verified');
    assert.equal((await book.cleanup(scope, opts)).status, 'cleaned');
    await assert.rejects(book.create(stale, opts), {status: 409, message: /同版.*测试.*回收/u});
  } finally {
    release.resolve();
    await original;
  }
  const failed = book.get(stale);
  assert.equal(failed.status, 'failed');
  assert.deepEqual(await original, failed);
  assert.deepEqual(calls.filter(([method]) => method === 'create').map(([, layer]) => layer), ['project', 'promotion']);
});

test('正在校验的新键遇到已提交测试单的回收时按同版状态处理', async t => {
  const {book, open, calls} = fixture(t);
  const second = open();
  assert.equal((await book.create(intent, opts)).status, 'verified');
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const next = {...intent, requestId: 'while-test-is-open'};
  const delayed = assert.rejects(second.create(next, {async checkAllowed() {
    entered.resolve();
    await release.promise;
    return true;
  }}), {status: 409, message: /同版.*测试.*回收/u});
  try {
    await entered.promise;
    assert.equal((await book.cleanup(scope, opts)).status, 'cleaned');
  } finally {
    release.resolve();
    await delayed;
  }
  assert.deepEqual(calls.filter(([method]) => method === 'create').map(([, layer]) => layer), ['project', 'promotion']);
});

test('同户另一版回收测试广告时，已在准备的请求可继续关闭创建', async t => {
  const {book, open, platform} = fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const second = open({...platform, async prepare(request) {
    entered.resolve();
    await release.promise;
    return platform.prepare(request);
  }});
  const creating = second.create({...intent, requestId: 'other-edition', edition: 'standard'}, opts);
  try {
    await entered.promise;
    assert.equal((await book.create(intent, opts)).status, 'verified');
    assert.equal((await book.cleanup(scope, opts)).status, 'cleaned');
  } finally {
    release.resolve();
  }
  assert.equal((await creating).status, 'verified');
});

test('提交认领后收到清理请求，最后许可会拦住尚未发出的创建', async t => {
  const {book, open, platform, calls} = fixture(t);
  const second = open();
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  const submit = platform.createLayer;
  platform.createLayer = async (request, options) => {
    waiting.resolve();
    await release.promise;
    return await options.checkAllowed() ? submit(request, options) : receipt(request, 'create_response', 'not_sent');
  };

  const creating = book.create(intent, opts);
  await waiting.promise;
  try {
    assert.equal((await second.cleanup(scope, opts)).status, 'cleanup_pending');
  } finally {
    release.resolve();
  }
  assert.equal((await creating).projectId, null);
  assert.equal((await second.cleanup(scope, opts)).status, 'cleaned');
  assert.equal(calls.some(([method]) => ['create', 'delete'].includes(method)), false);
});

test('意外退出已提交 SQLite 检查点，重启不发送第二笔', async t => {
  const {open, calls, directory} = fixture(t);
  const candidate = {...intent, requestId: 'crashed-process'};
  const module = new URL('../src/simple/closed-ad-book.mjs', import.meta.url).href;
  const script = `
    import {createClosedAdBook} from ${JSON.stringify(module)};
    const plan = ${JSON.stringify(plan(candidate))};
    const book = createClosedAdBook({directory: process.argv[1], platform: {
      prepare: () => plan, createLayer: () => process.exit(29), reconcileCreate() {}, readLayer() {}, deleteLayer() {},
    }});
    await book.create(JSON.parse(process.argv[2]), {checkAllowed: () => true});
  `;
  await assert.rejects(promisify(execFile)(process.execPath, ['--input-type=module', '-e', script,
    directory, JSON.stringify(candidate)]), {code: 29});
  const fresh = open();
  assert.equal(fresh.get(candidate).status, 'uncertain');
  assert.equal((await fresh.create(candidate, opts)).status, 'uncertain');
  assert.deepEqual(calls.map(([method]) => method), ['reconcile_create']);
});

test('删除超时后须有原删除确认或墓碑，按完整 ID 返回暂缺不能封账', async t => {
  const {book, platform, calls} = fixture(t);
  const originalDelete = platform.deleteLayer;
  await book.create(intent, opts);
  platform.deleteLayer = async (request, options) => {
    await originalDelete(request, options);
    throw new Error('delete reply lost');
  };
  assert.equal((await book.cleanup(scope, opts)).status, 'cleanup_pending');
  assert.equal((await book.cleanup(scope, opts)).status, 'cleanup_pending');
  assert.equal((await book.inspect(scope, opts)).status, 'cleanup_pending');
  assert.deepEqual(calls.filter(([method]) => method === 'delete').map(([, layer]) => layer), ['promotion']);
  platform.reconcileDelete = request => receipt(request, 'request_receipt', 'accepted');
  platform.deleteLayer = originalDelete;
  assert.equal((await book.cleanup(scope, opts)).status, 'cleaned');
  assert.deepEqual(calls.filter(([method]) => method === 'delete').map(([, layer]) => layer), ['promotion', 'project']);
});

test('有外部子单元或缺完整子单元清单时保留父项目，证实清空后才删除', async t => {
  const {book, platform, calls, objects} = fixture(t);
  await book.create(intent, opts);
  const goodRead = platform.readLayer;
  platform.readLayer = request => ({...goodRead(request), ...(request.layer === 'project' && {childIds: ['912345']})});
  assert.equal((await book.cleanup(scope, opts)).status, 'cleanup_pending');
  assert.equal(objects.has(ids.project), true);
  assert.equal(objects.has(ids.promotion), false);
  platform.readLayer = request => ({...goodRead(request), childrenComplete: false});
  assert.equal((await book.cleanup(scope, opts)).status, 'cleanup_pending');
  assert.equal(calls.filter(([method, layer]) => method === 'delete' && layer === 'project').length, 0);
  platform.readLayer = goodRead;
  assert.equal((await book.cleanup(scope, opts)).status, 'cleaned');
});

test('父删除在最终授权等待中遇到另一连接核实的新单元时停止，重新清空后可继续', async t => {
  const {book, open, platform, objects} = fixture(t);
  await book.create(intent, opts);
  const other = open();
  const originalRead = platform.readLayer;
  const originalDelete = platform.deleteLayer;
  let foreignChild = false;
  platform.readLayer = request => {
    const state = originalRead(request);
    return request.layer === 'project' && foreignChild ? {...state, childIds: ['912345']} : state;
  };
  platform.deleteLayer = async (request, options) => {
    if (request.layer !== 'project') return originalDelete(request, options);
    foreignChild = true;
    await other.inspect(scope, opts);
    if (!await options.checkAllowed()) return receipt(request, 'delete_response', 'not_sent');
    return originalDelete(request, options);
  };
  const pending = await book.cleanup(scope, opts);
  assert.equal(pending.status, 'cleanup_pending');
  assert.equal(pending.layers.find(layer => layer.layer === 'project').deleteStatus, 'failed');
  assert.equal(objects.has(ids.project), true);
  assert.equal(objects.has(ids.promotion), false);

  foreignChild = false;
  platform.deleteLayer = originalDelete;
  assert.equal((await book.cleanup(scope, opts)).status, 'cleaned');
});

test('准备、回读、恢复、删除和响应交付均重核授权，撤权仍保存已收到的新 ID', async t => {
  const {book, platform, calls} = fixture(t);
  await assert.rejects(book.create(intent, {checkAllowed: ({action}) => action !== 'prepare'}), {status: 403});
  assert.deepEqual(calls, []);
  const submit = platform.createLayer;
  let access = true;
  platform.createLayer = async (request, options) => {
    const reply = await submit(request, options);
    access = false;
    return reply;
  };
  await assert.rejects(book.create(intent, {checkAllowed: () => access}), {status: 403});
  assert.equal(book.get(scope).projectId, ids.project);
  assert.equal(calls.some(([method]) => method === 'read'), false);
  const callsBefore = calls.length;
  await assert.rejects(book.inspect(scope, {checkAllowed: ({action}) => action !== 'read'}), {status: 403});
  await assert.rejects(book.cleanup(scope, {checkAllowed: ({action}) => action !== 'delete'}), {status: 403});
  assert.deepEqual(calls.slice(callsBefore).map(([method, layer]) => [method, layer]), [['read', 'project']]);
  assert.equal((await book.cleanup(scope, opts)).status, 'cleaned');
});

test('正式智擎项目按原直播场次冻结，测试广告不进入本场授权', async t => {
  const {book, platform, objects} = fixture(t);
  await book.create(intent, opts);
  await assert.rejects(book.freezeForSession({...scope, sessionId: 'live-1'}, opts), {status: 409});
  const zhiqing = {...intent, requestId: 'standard-1', edition: 'standard', templateRevision: 5,
    purpose: 'production', sessionId: 'live-1'};
  const created = await book.create(zhiqing, opts);
  assert.equal(created.promotionId, null);
  assert.equal(created.templateRevision, 5);
  assert.equal(created.frozenSessionId, null);
  await assert.rejects(book.freezeForSession({...zhiqing, sessionId: 'live-2'}, opts), {status: 409});
  const goodRead = platform.readLayer;
  platform.readLayer = request => ({...goodRead(request), enabled: true});
  await assert.rejects(book.freezeForSession(zhiqing, opts), {status: 409});
  assert.deepEqual(book.frozenForSession(zhiqing), []);
  platform.readLayer = goodRead;
  await book.inspect(zhiqing, opts);
  const frozen = await book.freezeForSession(zhiqing, opts);
  assert.equal(frozen.frozenSessionId, 'live-1');
  assert.equal(frozen.budgetFen, 20_000);
  assert.deepEqual(book.frozenForSession(zhiqing).map(row => row.projectId), [ids.project]);
  assert.deepEqual(book.frozenForSession({...zhiqing, sessionId: 'live-2'}), []);
  assert.deepEqual(book.testExclusions({...account, edition: 'standard'}), {projectIds: [], promotionIds: [], blocked: false});
  // The injected fixture uses the same number in separate editions, but exclusion and freeze are scoped.
  objects.set(ids.project, {enabled: true});
  assert.equal((await book.inspect(zhiqing, opts)).status, 'enabled');
  assert.deepEqual(book.frozenForSession(zhiqing), [frozen]);
});

test('缺安全回收、独立核验或原请求查证能力时根本不发创建', async t => {
  const {book, calls, platform} = fixture(t);
  for (const field of ['closedOnCreate', 'readById', 'deleteById', 'reconcileByKey']) {
    platform.prepare = input => ({...plan(input), [field]: false});
    assert.equal((await book.create(intent, opts)).status, 'blocked');
  }
  assert.deepEqual(calls, []);
  assert.equal((await book.cleanup(scope, opts)).status, 'cleaned');
  assert.deepEqual(calls, []);
});

test('正式建单允许原生创建没有按键查询能力，丢失回执仍锁住提交', async t => {
  const {book, calls, platform} = fixture(t);
  const officialPrepare = request => ({...plan(request), reconcileByKey: false});
  platform.prepare = officialPrepare;
  assert.equal((await book.create(intent, opts)).status, 'blocked');
  const submit = platform.createLayer;
  platform.createLayer = async (...args) => {
    await submit(...args);
    throw new Error('write reply interrupted');
  };
  const production = {...intent, requestId: 'production-2', purpose: 'production', sessionId: 'live-2'};
  assert.equal((await book.create(production, opts)).status, 'uncertain');
  assert.equal((await book.create(production, opts)).status, 'uncertain');
  assert.equal(calls.filter(([method]) => method === 'create').length, 1);
  assert.equal(book.testExclusions(account).blocked, false);
});

test('同一模板修订的已核实正式备单按主播、户和版别拒绝新键，接管后允许重新备单', async t => {
  let nextId = 1_000;
  const {book, calls} = fixture(t, {createId: () => String(nextId++)});
  const staged = {...intent, purpose: 'production'};
  const original = await book.create(staged, opts);
  assert.equal(original.status, 'verified');
  const duplicate = {...staged, requestId: 'another-key'};
  const before = calls.length;
  await assert.rejects(book.create(duplicate, opts), {status: 409, message: /已核实.*尚未接管/u});
  assert.throws(() => book.get(duplicate), {status: 404});
  assert.deepEqual(await book.create(staged, opts), original);
  assert.equal(calls.length, before);

  const otherScopes = [
    {anchorId: 'another-anchor'}, {company: 'orgalpha'}, {accountId: '1234567890123456790'}, {edition: 'standard'},
    {templateId: '另一个模板'}, {templateRevision: 'b'.repeat(64)}, {sessionId: 'live-1'},
  ];
  for (const [index, changes] of otherScopes.entries()) {
    const created = await book.create({...staged, requestId: 'other-scope-' + index, ...changes}, opts);
    assert.equal(created.status, 'verified');
  }

  await book.freezeForSession({...staged, sessionId: 'live-1', expectedBudgetFen: original.budgetFen}, opts);
  const next = await book.create(duplicate, opts);
  assert.equal(next.status, 'verified');
  assert.notEqual(next.projectId, original.projectId);
  assert.equal((await book.create({...intent, requestId: 'test-with-same-template'}, opts)).status, 'verified');
});

test('两个创建请求先后入账，先核实的正式备单会拦住另一连接领取项目提交许可', async t => {
  const {book, open, platform, calls} = fixture(t);
  const staged = {...intent, purpose: 'production'};
  const duplicate = {...staged, requestId: 'delayed-key'};
  const prepared = Promise.withResolvers(), release = Promise.withResolvers();
  const second = open({...platform, async prepare(request) {
    prepared.resolve();
    await release.promise;
    return platform.prepare(request);
  }});
  const rejected = assert.rejects(second.create(duplicate, opts), {status: 409, message: /已核实.*尚未接管/u});
  try {
    await prepared.promise;
    assert.equal(second.get(duplicate).status, 'blocked');
    assert.equal((await book.create(staged, opts)).status, 'verified');
  } finally {
    release.resolve();
    await rejected;
  }

  const denied = second.get(duplicate);
  assert.equal(denied.status, 'failed');
  assert.equal(denied.projectId, null);
  assert.deepEqual(await second.create(duplicate, opts), denied);
  assert.equal((await second.inspect(staged, opts)).status, 'verified');
  assert.deepEqual(calls.filter(([method]) => method === 'create').map(([, layer]) => layer), ['project', 'promotion']);
});

test('正式标准版保留本场父子 ID 和关闭时预算，在当前开关变更后仍能读取冻结证明', async t => {
  const {book, platform, advance, open, close} = fixture(t);
  const marketing = {...intent, purpose: 'production', sessionId: 'live-1'};
  const read = platform.readLayer;
  platform.readLayer = request => ({...read(request), budgetFen: null});
  assert.equal((await book.create(marketing, opts)).status, 'verified');
  await assert.rejects(book.freezeForSession(marketing, opts), {status: 409});
  platform.readLayer = read;
  advance(100);
  const frozen = await book.freezeForSession(marketing, opts);
  assert.equal(frozen.budgetFen, 20_000);
  assert.deepEqual(frozen.layers.map(l => [l.id, l.enabled, l.budgetFen, l.verifiedAt]), [
    [ids.project, false, 20_000, 20_100], [ids.promotion, false, 8_900, 20_100],
  ]);
  assert.deepEqual(book.frozenForSession({...marketing, edition: 'standard'}), []);
  platform.readLayer = request => ({...read(request), enabled: true, budgetFen: 19_999});
  advance(600);
  assert.equal((await book.inspect(marketing, opts)).budgetFen, 19_999);
  close(book);
  const restarted = open();
  assert.deepEqual(restarted.frozenForSession(marketing), [frozen]);
  assert.deepEqual(await restarted.freezeForSession(marketing, opts), frozen);
  await assert.rejects(restarted.freezeForSession({...marketing, sessionId: 'wrong-session'}, opts), {status: 409});
});

test('旧账本升级保留回执及冻结证明，缺少原回收版本的测试请求须重新确认', async t => {
  const {book, directory, open, close, platform} = fixture(t);
  await book.create(intent, opts);
  const ready = {...intent, requestId: 'legacy-test-that-never-submitted'};
  await assert.rejects(book.create(ready, opts), {status: 409, message: /待核实或待清理/u});
  assert.equal(book.get(ready).status, 'ready');
  const archived = await book.cleanup(intent, opts);
  const production = {...intent, requestId: 'legacy-production', accountId: '3210987654321098765',
    sessionId: 'live-1', purpose: 'production'};
  await book.create(production, opts);
  const proof = await book.freezeForSession(production, opts);
  const pending = {...intent, requestId: 'legacy-receipt-lost'};
  platform.createLayer = () => null;
  assert.equal((await book.create(pending, opts)).status, 'uncertain');
  close(book);

  const db = new DatabaseSync(join(directory, 'closed-ad-book.sqlite3'));
  try {
    db.exec(`DROP TRIGGER closed_ad_advance_test_cleanup;
      DROP TABLE closed_ad_test_cleanup;
      ALTER TABLE closed_ad_operations DROP COLUMN test_cleanup_generation;
      DROP INDEX closed_ad_pending_account;
      DROP INDEX closed_ad_test_account;
      DROP INDEX closed_ad_frozen_account;
      DROP INDEX closed_ad_claimed_layer;
      DROP INDEX closed_ad_submitting_layer;
      CREATE INDEX closed_ad_by_account ON closed_ad_operations(company,account_id,edition);
      CREATE INDEX closed_ad_by_session ON closed_ad_operations(anchor_id,frozen_session_id)
        WHERE frozen_session_id IS NOT NULL;`);
  } finally {
    db.close();
  }

  const migrated = open();
  assert.equal(migrated.testCleanupGeneration(account), 0);
  assert.deepEqual(migrated.get(intent), archived);
  assert.deepEqual(await migrated.create(intent, opts), archived);
  assert.equal((await migrated.create(pending, opts)).status, 'uncertain');
  await assert.rejects(migrated.create(ready, opts), {status: 409, message: /旧测试请求.*重新确认/u});
  assert.equal(migrated.get(ready).status, 'failed');
  assert.deepEqual(migrated.testExclusions(account), {projectIds: [ids.project], promotionIds: [ids.promotion], blocked: true});
  assert.equal(migrated.testObjectConflict(account, ids.project, ids.promotion), 'pending');
  assert.equal(migrated.testObjectConflict({...account, company: 'orgalpha'}, ids.project, ids.promotion), null);
  assert.deepEqual(migrated.testExclusions({...account, company: 'orgalpha'}), {projectIds: [], promotionIds: [], blocked: false});
  assert.deepEqual(migrated.frozenForSession(production), [proof]);
  assert.deepEqual(migrated.frozenForSession({...production, accountId: account.accountId}), []);
  await assert.rejects(migrated.create({...intent, requestId: 'legacy-second-proposal'}, opts), {status: 409});
});

test('直播前的正式备单须与本场授权日预算相符才能冻结，失败后保留原关闭广告与空来源场次', async t => {
  const {book, platform, calls, objects, advance} = fixture(t);
  const staged = {...intent, purpose: 'production'};
  const created = await book.create(staged, opts);
  assert.equal(created.budgetFen, 20_000);
  assert.equal(created.sessionId, null);
  const selection = {...scope, sessionId: 'live-1'};
  const before = calls.length;
  await assert.rejects(book.freezeForSession(selection, opts), {status: 409, message: /尚未授权/});
  await assert.rejects(book.freezeForSession({...selection, expectedBudgetFen: 0}, opts), {status: 400});
  assert.equal(calls.length, before);

  const read = platform.readLayer;
  advance(10);
  platform.readLayer = request => ({...read(request), ...(request.layer === 'project' && {budgetFen: 21_000})});
  await assert.rejects(book.freezeForSession({...selection, expectedBudgetFen: created.budgetFen}, opts),
    {status: 409, message: /预算与本场授权金额不符/});
  assert.deepEqual(calls.slice(before).map(call => call.slice(0, 2)), [['read', 'project'], ['read', 'promotion']]);
  const pending = book.get(scope);
  assert.equal(pending.budgetFen, 21_000);
  assert.equal(pending.sessionId, null);
  assert.equal(pending.frozenSessionId, null);
  assert.deepEqual(book.frozenForSession(selection), []);
  assert.deepEqual([...objects.values()], [{enabled: false}, {enabled: false}]);

  platform.readLayer = request => ({...read(request), ...(request.layer === 'project' && {budgetMode: 'BUDGET_MODE_TOTAL'})});
  await assert.rejects(book.freezeForSession({...selection, expectedBudgetFen: created.budgetFen}, opts),
    {status: 409, message: /日预算仍待核实/});
  assert.equal(book.get(scope).frozenSessionId, null);

  platform.readLayer = read;
  advance(10);
  const approved = {...selection, expectedBudgetFen: created.budgetFen};
  const frozen = await book.freezeForSession(approved, opts);
  assert.equal(frozen.sessionId, null);
  assert.equal(book.get(scope).sessionId, null);
  assert.equal(frozen.frozenSessionId, selection.sessionId);
  assert.equal(frozen.budgetFen, approved.expectedBudgetFen);
  assert.deepEqual(frozen.layers.map(layer => [layer.id, layer.verifiedAt]), [[ids.project, 20_020], [ids.promotion, 20_020]]);
  await assert.rejects(book.freezeForSession({...approved, expectedBudgetFen: 21_000}, opts), {status: 409});
  assert.deepEqual(book.frozenForSession(selection), [frozen]);
});

test('明确未发出的删除可按新尝试键补发，首次权威回执丢失时不补发', async t => {
  const {book, platform, calls} = fixture(t);
  await book.create(intent, opts);
  const deletion = platform.deleteLayer;
  let oldKey;
  platform.deleteLayer = (request) => {
    oldKey = request.requestKey;
    return receipt(request, 'delete_response', 'not_sent');
  };
  const pending = await book.cleanup(scope, opts);
  assert.equal(pending.status, 'cleanup_pending');
  assert.equal(pending.layers.find(l => l.layer === 'promotion').deleteStatus, 'failed');
  platform.deleteLayer = (...args) => deletion(...args);
  const cleaned = await book.cleanup(scope, opts);
  assert.equal(cleaned.status, 'cleaned');
  assert.notEqual(calls.find(([method, layer]) => method === 'delete' && layer === 'promotion')[4], oldKey);
});
