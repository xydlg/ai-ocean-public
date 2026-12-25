import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openPrivateDb } from '../src/runtime/private-db.mjs';
import { monitoredAwemes, readAwemeWatch, saveAwemeWatch } from '../src/orgbravo/aweme-watch.mjs';
import { createCenterStore } from '../src/orgbravo/center-store.mjs';
import { centerConnection, deviceScope } from '../src/orgbravo/client-config.mjs';
import { maxAccounts } from '../src/orgbravo/server-config.mjs';

const scopeFor = device => deviceScope(centerConnection('http://127.0.0.1/', device), 'aweme-watch');
const state = {
  accounts: [
    { accountId: '91', name: '共用户', awemes: [
      { awemeId: 'alpha', name: '同名', anchorName: '甲' }, { awemeId: 'beta', name: '同名' },
      { awemeId: 'expired', valid: false }, { awemeId: ' ' },
    ] },
    { accountId: '92', name: '关联户', awemes: [{ awemeId: 'alpha' }, { awemeId: 'gamma' }] },
    { accountId: 93, awemes: [{ awemeId: 'malformed' }] },
  ],
  rooms: [
    { roomId: '201', awemeId: 'alpha', name: '旧昵称', anchorName: '旧主播', accountIds: ['91', '92'] },
    { roomId: '202', awemeId: 'alpha', accountIds: ['91'] },
    { roomId: '203', awemeId: 'beta', anchorName: '乙', accountIds: ['91'] },
    { roomId: '204', awemeId: 'delta', name: '仅见于房间', accountIds: ['92'] },
    { roomId: '205', awemeId: 'expired', accountIds: ['91'] },
    { roomId: '206', awemeId: 'outside', accountIds: ['92', '93'] },
    { roomId: '207', awemeId: 'no-account', accountIds: [] },
    { roomId: '208', awemeId: 'bad id', accountIds: ['92'] },
  ],
  watch: ['91'],
};

function context(t) {
  const directory = mkdtempSync(join(tmpdir(), 'td-aweme-watch-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, scope: scopeFor('first'), monitoredAwemes: monitoredAwemes(state, undefined) };
}

const save = (options, version, awemeIds) => saveAwemeWatch({ ...options, body: { version, awemeIds } });
const empty = { watchAwemeIds: [], watchRevision: 0 };

test('授权目录仅合并可见房间，同号跨户跨房去重，同名与同户多号独立，严格使用配置顺序', () => {
  const rows = monitoredAwemes(state, undefined);
  assert.deepEqual(rows, [
    { awemeId: 'alpha', name: '同名', anchorName: '甲' },
    { awemeId: 'beta', name: '同名', anchorName: '乙' },
    { awemeId: 'gamma', name: 'gamma' },
    { awemeId: 'delta', name: '仅见于房间' },
  ]);
  assert.deepEqual(monitoredAwemes(state, []), []);
  assert.deepEqual(monitoredAwemes(state, ['delta', 'outside', 'beta', 'beta']), [rows[3], rows[1]]);
});

test('中心监控清单优先于本机历史配置，暂停后保留原关注，旧中心仍可按本机或场次回退', t => {
  const options = context(t);
  const accounts = state.accounts.map(row => ({ ...row, collectionStatus: 'live' }));
  const snapshot = { accounts, rooms: state.rooms.filter(room => room.awemeId === 'beta') };
  const local = ['alpha'];
  const scope = monitoredAwemeIds => ({
    ...options, monitoredAwemes: monitoredAwemes({ ...snapshot, monitoredAwemeIds }, local),
  });
  const ids = options => options.monitoredAwemes.map(row => row.awemeId);
  assert.deepEqual(ids(scope(undefined)), local);
  assert.deepEqual(monitoredAwemes(snapshot, undefined).map(row => row.awemeId), ['beta']);
  save(scope(undefined), 0, local);
  const changed = scope(['beta']);
  assert.deepEqual(ids(changed), ['beta']);
  assert.deepEqual(readAwemeWatch(changed), { watchAwemeIds: [], watchRevision: 1 });
  assert.throws(() => save(changed, 1, local), { status: 403 });
  save(changed, 1, ['beta']);
  assert.deepEqual(ids(scope([])), []);
  assert.deepEqual(readAwemeWatch(scope([])), { watchAwemeIds: [], watchRevision: 2 });
  assert.deepEqual(readAwemeWatch(scope(['alpha', 'beta'])), { watchAwemeIds: ['beta', 'alpha'], watchRevision: 2 });
});

test('首次读取不创建文件，按完整抖音号和设备隔离保存，旧广告户关注保持原值', t => {
  const options = context(t);
  const { directory } = options;
  const db = openPrivateDb(directory, 'center.sqlite');
  t.after(() => db.close());
  const store = createCenterStore(db);
  store.directory(state.accounts.slice(0, 2), Date.now());
  store.replace('first', new Set(state.watch));
  assert.deepEqual(readAwemeWatch(options), empty);
  assert.deepEqual(readdirSync(directory), ['center.sqlite']);
  assert.deepEqual(save(options, 0, ['beta']), { ok: true });
  if (process.platform !== 'win32') assert.equal(statSync(join(directory, 'aweme-watch.sqlite')).mode & 0o077, 0);
  const other = { ...options, scope: scopeFor('second') };
  assert.deepEqual(readAwemeWatch(other), empty);
  save(other, 0, ['alpha']);
  assert.deepEqual(readAwemeWatch(options), { watchAwemeIds: ['beta'], watchRevision: 1 });
  assert.deepEqual(readAwemeWatch(other), { watchAwemeIds: ['alpha'], watchRevision: 1 });
  assert.deepEqual(store.subscriptions('first', new Set(['91', '92'])), ['91']);
});

test('撤权后隐藏且禁止写入，清空只作用于仍可见的范围，恢复授权可再次看到原关注', t => {
  const options = context(t);
  save(options, 0, ['beta', 'alpha']);
  const limited = { ...options, monitoredAwemes: monitoredAwemes(state, ['alpha', 'gamma']) };
  assert.deepEqual(readAwemeWatch(limited), { watchAwemeIds: ['alpha'], watchRevision: 1 });
  assert.deepEqual(readAwemeWatch({ ...options, monitoredAwemes: [] }), { watchAwemeIds: [], watchRevision: 1 });
  assert.throws(() => save(limited, 1, ['beta']), { status: 403 });
  assert.throws(() => save(limited, 0, ['alpha']), { status: 409 });
  save(limited, 1, []);
  assert.deepEqual(readAwemeWatch(limited), { watchAwemeIds: [], watchRevision: 2 });
  assert.deepEqual(readAwemeWatch(options), { watchAwemeIds: ['beta'], watchRevision: 2 });
  save(options, 2, []);
  assert.deepEqual(readAwemeWatch(options), { watchAwemeIds: [], watchRevision: 3 });
});

test('同一提交重试不增加版本，过期、未来版本及并发写入均不能覆盖原选择', t => {
  const options = context(t);
  save(options, 0, ['alpha']);
  assert.deepEqual(save(options, 0, ['alpha']), { ok: true });
  assert.throws(() => save(options, 0, ['beta']), { status: 409 });
  assert.throws(() => save(options, 2, ['alpha']), { status: 409 });
  assert.deepEqual(readAwemeWatch(options), { watchAwemeIds: ['alpha'], watchRevision: 1 });
  const db = openPrivateDb(options.directory, 'aweme-watch.sqlite');
  try {
    db.exec('BEGIN IMMEDIATE');
    assert.throws(() => save(options, 1, ['beta']), { status: 409 });
    db.exec('ROLLBACK');
  } finally { db.close(); }
  save(options, 1, ['beta']);
  assert.throws(() => save(options, 0, ['alpha']), { status: 409 });
  assert.deepEqual(readAwemeWatch(options), { watchAwemeIds: ['beta'], watchRevision: 2 });
});

test('拒绝旧请求、额外字段、非字符串、重复、空号和超限，版本必须为非负安全整数', t => {
  const options = context(t);
  const ids = Array.from({ length: maxAccounts + 1 }, (_, index) => String(index + 1));
  options.monitoredAwemes = ids.map(awemeId => ({ awemeId, name: awemeId }));
  for (const body of [null, [], {}, { accountIds: ['91'] }, { awemeIds: [] }, { version: 0 },
    { awemeIds: [], version: 0, accountIds: [] }, { awemeIds: [], version: 0, scope: options.scope }]) {
    assert.throws(() => saveAwemeWatch({ ...options, body }), { status: 400 });
  }
  for (const version of [null, '0', false, 0.1, -1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => save(options, version, []), { status: 400 });
  }
  for (const values of [undefined, null, '1', [1], [''], [' '], ['1 '], ['1', '1'], ['a'.repeat(129)], Array(1), ids]) {
    assert.throws(() => save(options, 0, values), { status: 400 });
  }
  assert.throws(() => save(options, 0, ['outside']), { status: 403 });
  assert.throws(() => save({ ...options, scope: '' }, 0, []), { status: 503 });
  assert.deepEqual(readdirSync(options.directory), []);
  save(options, 0, ids.slice(1));
  assert.deepEqual(readAwemeWatch(options).watchAwemeIds, ids.slice(1));
});

test('数据库记录不可解析或格式异常时明确失败，禁止按空选择覆盖', t => {
  const options = context(t);
  save(options, 0, ['beta']);
  const db = openPrivateDb(options.directory, 'aweme-watch.sqlite');
  t.after(() => db.close());
  for (const selected of ['[', 'null', '[1]', '["beta","beta"]']) {
    db.prepare('UPDATE aweme_watch SET selected=?').run(selected);
    assert.throws(() => readAwemeWatch(options), { status: 503 });
    assert.throws(() => save(options, 1, []), { status: 503 });
    assert.equal(db.prepare('SELECT selected FROM aweme_watch').get().selected, selected);
  }
});

test('已有文件缺少关注表时禁止默认为空或重建覆盖，数据目录失效时报告不可用', t => {
  const options = context(t);
  const db = openPrivateDb(options.directory, 'aweme-watch.sqlite');
  t.after(() => db.close());
  db.exec('CREATE TABLE original (value TEXT)');
  for (const source of [options, { ...options, directory: join(options.directory, 'missing') }]) {
    assert.throws(() => readAwemeWatch(source), { status: 503 });
    assert.throws(() => save(source, 0, ['beta']), { status: 503 });
  }
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name), ['original']);
});
