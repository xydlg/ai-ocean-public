import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {
  chmodSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync
} from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createChatGPT} from '../src/dashboard/chatgpt.mjs';
import {
  clearSession, loadSession, personalDirectory, privateDirectory, privateFile, saveSession
} from '../src/personal/storage.mjs';

const windows = process.platform === 'win32';
const session = () => ({id: randomUUID(), token: randomBytes(32).toString('base64url'), expiresAt: 1_900_000_000_000});
function fixture(t) {
  const root = mkdtempSync(join(os.tmpdir(), 'personal-storage-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const directory = privateDirectory(join(root, '个人连接 [test]'));
  return {root, directory, path: join(directory, 'device-session.json')};
}

test('个人目录以系统账户的主目录为准，设备会话、运行锁和 ChatGPT 库相互独立', async t => {
  const {root} = fixture(t);
  t.mock.method(os, 'userInfo', () => ({homedir: root}));
  t.mock.method(os, 'homedir', () => { throw new Error('不应读取环境指定的目录'); });
  const base = personalDirectory();
  assert.equal(base, join(root, '.ai-ocean-public-personal'));
  const directory = privateDirectory(join(base, 'connection'));
  const workspace = privateDirectory(join(base, 'workspace'));
  const codex = privateDirectory(join(base, 'codex'));
  const devices = privateDirectory(join(base, 'devices'));
  const first = session(), second = session();
  const left = privateDirectory(join(devices, first.id));
  const right = privateDirectory(join(devices, second.id));
  saveSession(left, first);
  saveSession(right, second);
  assert.deepEqual(loadSession(left), first);
  assert.equal(clearSession(left, first.token), true);
  assert.deepEqual(loadSession(right), second);
  assert.deepEqual(readdirSync(workspace), []);
  assert.deepEqual(readdirSync(codex), []);
  const lock = join(base, 'client.sqlite');
  assert.equal(privateFile(lock), lock);
  assert.equal(privateFile(lock), lock);
  const chat = createChatGPT({directory, fetch: () => { throw new Error('不得联网'); }});
  try {
    assert.equal((await chat.status()).connected, false);
    assert.equal(loadSession(directory), null);
    assert.ok(statSync(join(directory, 'chatgpt', 'session.sqlite')).isFile());
    if (!windows) {
      assert.equal(statSync(directory).mode & 0o777, 0o700);
      assert.equal(statSync(lock).mode & 0o777, 0o600);
      assert.equal(statSync(join(directory, 'chatgpt', 'session.sqlite')).mode & 0o777, 0o600);
    }
    // The existing dashboard only loads the storage module on Windows.
    assert.equal(createRequire(import.meta.url)('../src/personal/storage.mjs').privateFile, privateFile);
  } finally { chat.close(); }
});

test('原子替换设备会话，退出时不删除已轮换的会话', t => {
  const {directory, path} = fixture(t);
  const first = session(), next = {...session(), id: first.id};
  assert.equal(loadSession(directory), null);
  saveSession(directory, first);
  assert.deepEqual(loadSession(directory), first);
  if (!windows) assert.equal(statSync(path).mode & 0o777, 0o600);
  saveSession(directory, next);
  assert.deepEqual(readdirSync(directory), ['device-session.json']);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), next);
  assert.equal(clearSession(directory, first.token), false);
  assert.deepEqual(loadSession(directory), next);
  assert.equal(clearSession(directory, next.token), true);
  assert.equal(clearSession(directory, next.token), false);
  assert.equal(loadSession(directory), null);
});

test('拒绝非法、含额外字段和过大的设备会话，异常不泄露原文', t => {
  const {directory, path} = fixture(t);
  const value = session();
  saveSession(directory, value);
  for (const changes of [{id: '../other'}, {token: 'foo'}, {expiresAt: -1}, {email: 'private'}]) {
    assert.throws(() => saveSession(directory, {...value, ...changes}), /会话无效/);
  }
  assert.deepEqual(loadSession(directory), value);
  for (const body of [value.token, ' '.repeat(513), JSON.stringify({...value, other: true})]) {
    writeFileSync(path, body);
    assert.throws(() => loadSession(directory), error => !error.message.includes(value.token) && /会话无效/.test(error.message));
  }
});

test('拒绝设备文件和现有凭据库的硬链接', t => {
  const {directory, path} = fixture(t);
  saveSession(directory, session());
  linkSync(path, join(directory, 'other'));
  assert.throws(() => loadSession(directory), /独占/);
  assert.throws(() => saveSession(directory, session()), /独占/);
  const chatDir = privateDirectory(join(directory, 'chatgpt'));
  linkSync(path, join(chatDir, 'session.sqlite'));
  assert.throws(() => createChatGPT({directory}), /独占|权限/);
});

test('拒绝链接目录、链接文件和其他用户可读的设备数据', {skip: windows}, t => {
  const {root, directory, path} = fixture(t);
  const other = join(root, 'other');
  symlinkSync(directory, other);
  assert.throws(() => privateDirectory(other), /独占/);
  const file = privateFile(join(directory, 'source'));
  symlinkSync(file, path);
  assert.throws(() => loadSession(directory), /独占/);
  assert.throws(() => saveSession(directory, session()), /独占/);
  rmSync(path);
  saveSession(directory, session());
  chmodSync(path, 0o640);
  assert.throws(() => loadSession(directory), /独占/);
  chmodSync(directory, 0o750);
  assert.throws(() => privateDirectory(directory), /独占/);
});

test('Windows 拒绝继承宽松 ACL 的目录及目录联接', {skip: !windows}, t => {
  const {root, directory} = fixture(t);
  const junction = join(root, 'junction');
  symlinkSync(directory, junction, 'junction');
  assert.throws(() => privateDirectory(junction), /独占/);
  assert.throws(() => privateDirectory(join(junction, 'nested')), /独占/);
  assert.throws(() => privateDirectory(root), /独占/);
});
