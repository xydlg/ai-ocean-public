import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {chmodSync, closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {openSharedAccess} from '../src/simple/shared-center-access.mjs';

const moduleUrl = new URL('../src/simple/shared-center-access.mjs', import.meta.url);
const cliPath = fileURLToPath(moduleUrl);
const database = 'shared-center-access.sqlite3';
const start = Date.UTC(2026, 0, 1);
const day = 86_400_000;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ocean-shared-access-'));
  const directory = join(root, 'private');
  let time = start;
  const stores = [];
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(root, {recursive: true, force: true});
  });
  return {root, directory, changeTime: value => { time = value; }, open() {
    const store = openSharedAccess(directory, {now: () => time});
    stores.push(store);
    return store;
  }};
}

function assertCredential(value) {
  assert.equal(value.length, 43);
  const bytes = Buffer.from(value, 'base64url');
  assert.equal(bytes.length, 32);
  assert.equal(bytes.toString('base64url'), value);
}

test('重启后可兑换或校验，账本只保存摘要，清单仅返回非秘密元数据', t => {
  const setup = fixture(t);
  let access = setup.open();
  const {id, token, expiresAt} = access.issue('  合成操作员 A  ');
  const file = join(setup.directory, database);
  assert.equal(statSync(setup.directory).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(expiresAt, start + day);
  assertCredential(token);
  assert.equal(access.authorize(token), null);
  assert.deepEqual(access.list(), [{id, label: '合成操作员 A', issuedAt: start, expiresAt, redeemedAt: null,
    sessionExpiresAt: null, revokedAt: null}]);
  assert.equal(readFileSync(file).includes(token), false);
  access.close();

  access = setup.open();
  setup.changeTime(start + 1000);
  const {session, expiresAt: sessionExpiresAt} = access.redeem(token);
  assertCredential(session);
  assert.notEqual(session, token);
  assert.equal(sessionExpiresAt, start + 1000 + 30 * day);
  assert.equal(access.redeem(token), null);
  assert.equal(access.redeem(session), null);
  assert.equal(readFileSync(file).includes(session), false);
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    const row = db.prepare('SELECT invite_digest AS invite, session_digest AS session FROM operator_access WHERE id=?').get(id);
    assert.equal(row.invite, null);
    assert.equal(row.session.length, 32);
    assert.equal(Buffer.from(row.session).equals(Buffer.from(session, 'base64url')), false);
  } finally {
    db.close();
  }
  access.close();

  access = setup.open();
  assert.deepEqual(access.authorize(session), {id, label: '合成操作员 A'});
  assert.deepEqual(access.list(), [{id, label: '合成操作员 A', issuedAt: start, expiresAt, redeemedAt: start + 1000,
    sessionExpiresAt, revokedAt: null}]);
});

test('邀请和会话在有效期精确截止，重启不延长有效期', t => {
  const setup = fixture(t);
  const access = setup.open();
  const old = access.issue('先签发');
  setup.changeTime(start + 1);
  const fresh = access.issue('后签发', {permanent: false});
  setup.changeTime(old.expiresAt);
  assert.equal(access.redeem(old.token), null);
  const {session, expiresAt} = access.redeem(fresh.token);
  setup.changeTime(expiresAt - 1);
  assert.equal(access.authorize(session)?.id, fresh.id);
  setup.changeTime(expiresAt);
  assert.equal(access.authorize(session), null);
  access.close();
  const reopened = setup.open();
  assert.equal(reopened.authorize(session), null);
  assert.equal(reopened.redeem(old.token), null);
});

test('永久邀请跨多年仍可兑换，重启后会话继续有效，邀请和会话均可撤销', t => {
  const setup = fixture(t);
  let access = setup.open();
  const permanent = access.issue('长期使用', {permanent: true});
  const pending = access.issue('提前撤销', {permanent: true});
  assert.equal(permanent.expiresAt, Number.MAX_SAFE_INTEGER);
  assert.equal(pending.expiresAt, Number.MAX_SAFE_INTEGER);
  access.close();

  setup.changeTime(Date.UTC(2036, 0, 1));
  access = setup.open();
  assert.equal(access.revoke(pending.id), true);
  assert.equal(access.redeem(pending.token), null);
  const {session, expiresAt} = access.redeem(permanent.token);
  assert.equal(expiresAt, Number.MAX_SAFE_INTEGER);
  assert.equal(access.list().find(row => row.id === permanent.id).sessionExpiresAt, expiresAt);
  assert.equal(access.redeem(permanent.token), null);
  access.close();

  setup.changeTime(Date.UTC(2076, 0, 1));
  access = setup.open();
  assert.deepEqual(access.authorize(session), {id: permanent.id, label: '长期使用'});
  const writer = setup.open();
  assert.equal(writer.revoke(permanent.id), true);
  assert.equal(access.authorize(session), null);
  assert.equal(writer.revoke(permanent.id), false);
  assert.equal(access.redeem(permanent.token), null);
});

test('撤销未兑换邀请和已兑换会话，重复撤销无副作用，另一个操作员仍有效', t => {
  const setup = fixture(t);
  const writer = setup.open();
  const reader = setup.open();
  const pending = writer.issue('待兑换');
  const active = writer.issue('待撤销');
  const other = writer.issue('保留');
  const {session} = reader.redeem(active.token);
  const otherSession = reader.redeem(other.token).session;
  assert.equal(reader.authorize(session)?.id, active.id);
  setup.changeTime(start + 1);
  assert.equal(writer.revoke(pending.id), true);
  assert.equal(writer.revoke(active.id), true);
  assert.equal(reader.redeem(pending.token), null);
  assert.equal(reader.redeem(active.token), null);
  assert.equal(reader.authorize(session), null);
  assert.equal(reader.authorize(otherSession)?.id, other.id);
  setup.changeTime(start + 2);
  assert.equal(writer.revoke(active.id), false);
  assert.equal(writer.revoke('00000000-0000-4000-8000-000000000000'), false);
  writer.close();
  reader.close();
  const reopened = setup.open();
  assert.equal(reopened.authorize(session), null);
  assert.equal(reopened.list().find(row => row.id === active.id).revokedAt, start + 1);
  assert.equal(reopened.redeem(pending.token), null);
});

test('拒绝无效标签、签发选项、凭据和撤销 ID', t => {
  const {open} = fixture(t);
  const access = open();
  const invalidLabels = [null, '', '   ', '换\n行', '控制\u001b', '方向\u202e', '\ud800', '字'.repeat(81), '😀'.repeat(81)];
  for (const label of invalidLabels) assert.throws(() => access.issue(label), /操作员标签/);
  for (const options of [null, true, [], {permanent: null}, {permanent: 'true'}, {permanent: 1}]) {
    assert.throws(() => access.issue('合成标签', options), TypeError);
  }
  const invalidCredentials = [null, 1, Buffer.alloc(32), {}, '', 'A'.repeat(42), 'A'.repeat(43) + '\n',
    'A'.repeat(43) + '=', 'A'.repeat(42) + 'B', 'A'.repeat(43)];
  for (const credential of invalidCredentials) {
    assert.equal(access.redeem(credential), null);
    assert.equal(access.authorize(credential), null);
  }
  assert.equal(access.revoke('00000000-0000-0000-0000-000000000000'), false);
  assert.equal(access.revoke(null), false);
  assert.deepEqual(access.list(), []);
});

test('拒绝非私有目录、有链接的数据库和权限过宽的数据库', t => {
  const {root} = fixture(t);
  assert.throws(() => openSharedAccess(' '), /数据目录/);
  assert.throws(() => openSharedAccess(root, {now: null}), /时钟/);
  const shared = join(root, 'shared');
  mkdirSync(shared, {mode: 0o700});
  chmodSync(shared, 0o750);
  assert.throws(() => openSharedAccess(shared), /仅当前用户/);
  assert.equal(existsSync(join(shared, database)), false);
  const real = join(root, 'real');
  mkdirSync(real, {mode: 0o700});
  const directoryLink = join(root, 'directory-link');
  symlinkSync(real, directoryLink);
  assert.throws(() => openSharedAccess(directoryLink + '/.'), /仅当前用户/);

  const target = join(root, 'other.sqlite3');
  const file = join(real, database);
  writeFileSync(target, '', {mode: 0o600});
  symlinkSync(target, file);
  assert.throws(() => openSharedAccess(real), {code: 'ELOOP'});
  rmSync(file);
  linkSync(target, file);
  assert.throws(() => openSharedAccess(real), /独占的普通文件/);
  rmSync(file);
  writeFileSync(file, '', {mode: 0o600});
  chmodSync(file, 0o640);
  assert.throws(() => openSharedAccess(real), /独占的普通文件/);
  assert.equal(statSync(target).size, 0);
});

function redemptionProcess(t, directory) {
  const source = `
    import {text} from 'node:stream/consumers';
    import {openSharedAccess} from ${JSON.stringify(moduleUrl.href)};
    const access = openSharedAccess(process.argv[1], {now: () => ${start}});
    try {
      console.log('ready');
      console.log(JSON.stringify(access.redeem(await text(process.stdin))));
    } finally { access.close(); }
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source, directory],
    {stdio: ['pipe', 'pipe', 'inherit']});
  const closed = once(child, 'close');
  const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  return {ready: lines.next(), async redeem(token) {
    child.stdin.end(token);
    const {value} = await lines.next();
    assert.deepEqual(await closed, [0, null]);
    return JSON.parse(value);
  }};
}

test('两个独立进程同时兑换，同一邀请只有一个会话成功提交', {timeout: 10_000}, async t => {
  for (const permanent of [false, true]) {
    await t.test(permanent ? '永久邀请' : '普通邀请', async t => {
      const setup = fixture(t);
      const access = setup.open();
      const {id, token} = access.issue('并发操作员', {permanent});
      const processes = [redemptionProcess(t, setup.directory), redemptionProcess(t, setup.directory)];
      const readiness = await Promise.all(processes.map(child => child.ready));
      assert.deepEqual(readiness.map(line => line.value), ['ready', 'ready']);
      const results = await Promise.all(processes.map(child => child.redeem(token)));
      assert.equal(results.filter(result => result === null).length, 1);
      const {session, expiresAt} = results.find(Boolean);
      assert.equal(expiresAt, permanent ? Number.MAX_SAFE_INTEGER : start + 30 * day);
      assert.deepEqual(access.authorize(session), {id, label: '并发操作员'});
      assert.equal(access.redeem(token), null);
    });
  }
});

function runCli(args, stdout = 'pipe') {
  const result = spawnSync(process.execPath, [cliPath, ...args], {stdio: ['ignore', stdout, 'pipe'], encoding: 'utf8', timeout: 8000});
  if (result.error) throw result.error;
  return result;
}

function issueInPipe(args, {broken = false} = {}) {
  // Python's subprocess.PIPE creates a POSIX pipe. Node's child capture can be a socket pair.
  const source = `
import os
import subprocess
import sys

broken = sys.argv[1] == 'broken'
output = subprocess.PIPE
if broken:
    reader, output = os.pipe()
    os.close(reader)
try:
    result = subprocess.run(sys.argv[2:], stdin=subprocess.DEVNULL,
                            stdout=output, stderr=subprocess.PIPE, timeout=8)
finally:
    if broken:
        os.close(output)
sys.stdout.buffer.write(result.stdout or b'')
sys.stderr.buffer.write(result.stderr)
sys.exit(result.returncode)
`;
  const result = spawnSync('python3', ['-ISB', '-c', source, broken ? 'broken' : 'working', process.execPath, cliPath, ...args],
    {encoding: 'utf8', timeout: 10_000});
  if (result.error) throw result.error;
  return result;
}

test('CLI 拒绝缺少全工作台确认、重复或额外参数及非管道输出，拒绝时未签发', t => {
  const {directory, root} = fixture(t);
  const request = ['issue', '--directory', directory, '--label', '合成 CLI 操作员'];
  const confirmed = [...request, '--confirm-full-workspace'];
  const rejected = [
    [issueInPipe(request), /授予整个工作台/],
    [issueInPipe([...confirmed, '--label', '额外标签']), /用法/],
    [issueInPipe([...confirmed, '--permanent']), /用法/],
    [runCli(['list', '--directory', directory, '--label', '额外参数']), /用法/],
    [runCli(['revoke', '--directory', directory, '--id', 'invalid']), /有效的操作员 ID/],
  ];
  for (const [result, message] of rejected) {
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, message);
  }

  const redirected = join(root, 'redirected');
  const output = openSync(redirected, 'w', 0o600);
  try {
    const result = runCli(confirmed, output);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /非终端管道/);
  } finally {
    closeSync(output);
  }
  assert.equal(statSync(redirected).size, 0);
  assert.equal(existsSync(directory), false);
});

test('CLI 真管道签发单行凭据，清单省略秘密，撤销立即对已打开连接生效', t => {
  const {directory} = fixture(t);
  const args = ['--directory', directory];
  const result = issueInPipe(['issue', ...args, '--label', '合成管道操作员', '--confirm-full-workspace']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^[^\r\n]+\n$/u);
  const invitation = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(invitation).sort(), ['expiresAt', 'id', 'token']);
  assertCredential(invitation.token);
  const access = openSharedAccess(directory);
  t.after(() => access.close());
  const {session} = access.redeem(invitation.token);
  assert.deepEqual(access.authorize(session), {id: invitation.id, label: '合成管道操作员'});

  const listing = runCli(['list', ...args]);
  assert.equal(listing.status, 0, listing.stderr);
  assert.equal(listing.stdout.includes(invitation.token) || listing.stdout.includes(session), false);
  assert.deepEqual(JSON.parse(listing.stdout), access.list());
  const revoke = ['revoke', ...args, '--id', invitation.id];
  assert.deepEqual(JSON.parse(runCli(revoke).stdout), {revoked: true});
  assert.equal(access.authorize(session), null);
  assert.deepEqual(JSON.parse(runCli(revoke).stdout), {revoked: false});
});

test('CLI 管道读端提前关闭时撤回已签发的邀请', t => {
  const {directory} = fixture(t);
  const result = issueInPipe(['issue', '--directory', directory, '--label', '断开的管道', '--confirm-full-workspace'],
    {broken: true});
  assert.equal(result.status, 1);
  assert.match(result.stderr, /已撤销本次邀请/);
  assert.equal(result.stdout, '');
  const access = openSharedAccess(directory);
  t.after(() => access.close());
  const [entry] = access.list();
  assert.equal(entry.label, '断开的管道');
  assert.equal(entry.redeemedAt, null);
  assert.ok(entry.revokedAt >= entry.issuedAt);
});
