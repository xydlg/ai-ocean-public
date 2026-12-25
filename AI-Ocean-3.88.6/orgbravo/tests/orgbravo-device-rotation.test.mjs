import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {isDeepStrictEqual, promisify} from 'node:util';
import {demoAccounts, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {verifyDevice} from '../scripts/orgbravo-import.mjs';
import {prepareDevice} from '../src/orgbravo/device-admin.mjs';
import {readServerConfig} from '../src/orgbravo/server-config.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';
import {orgbravoAppId} from '../src/orgbravo/spi-protocol.mjs';
import {createLoopbackWriter} from '../src/orgbravo/writer.mjs';

const execute = promisify(execFile);
const accounts = demoAccounts.map(row => row.accountId);
const [a, b, c] = accounts;
const hour = 3_600_000;
const expiresAt = Math.floor(Date.now() / 1000) * 1000 + hour;
const token = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('hex');
const iso = time => new Date(time).toISOString();
const put = (path, value) => writeFile(path, JSON.stringify(value), {mode: 0o600});
const same = (actual, expected) => assert.ok(isDeepStrictEqual(actual, expected), '私有文件内容与预期不一致');
const change = (action, config, id, old) => [action, '--config', config, '--id', id, '--expected-file', old];
const rotate = (config, id, old, issued) => [...change('rotate', config, id, old), '--device-file', issued];
const list = {action: 'list'};

async function read(path) {
  const info = await stat(path);
  assert.equal(info.mode & 0o7777, 0o600);
  assert.equal(info.nlink, 1);
  return JSON.parse(await readFile(path, 'utf8'));
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-rotation-')));
  let app, sources;
  t.after(async () => {
    try {
      await app?.close();
      await sources?.close();
    } finally {
      await rm(root, {recursive: true, force: true});
    }
  });
  const config = join(root, 'center.json'), old = join(root, 'old.json'), file = join(root, 'device.json');
  const out = join(root, 'candidate.json');
  const adminToken = token(), deskToken = token(), otherToken = token();
  const admin = {id: 'admin', tokenHash: hash(adminToken), accountIds: accounts, expiresAt};
  const desk = {id: 'desk', tokenHash: hash(deskToken), accountIds: [a, b], controlAccountIds: [a, b], expiresAt};
  const other = {id: 'other', tokenHash: hash(otherToken), accountIds: [b, c], controlAccountIds: [b, c], expiresAt};
  const next = {id: desk.id, tokenHash: hash(token()), accountIds: [a], expiresAt: expiresAt + hour};
  const base = {directory: join(root, 'data'), port: 19231, intervalMs: hour, devices: [admin, desk, other],
    adminDeviceIds: [admin.id], collectionAccountIds: accounts, stopLossAccountIds: accounts,
    orderTokenFile: join(root, 'reserved')};
  await put(config, base);
  await put(old, desk);
  await put(file, next);
  const hidden = [root, adminToken, deskToken, otherToken, ...base.devices.map(row => row.tokenHash), next.tokenHash];
  function safe(text) {
    assert.ok(!hidden.some(value => text.includes(value)), '输出泄露设备或文件资料');
    assert.doesNotMatch(text, /tokenHash|principal|orderTokenFile/u);
  }
  async function run(script, args) {
    const entry = join(import.meta.dirname, '../scripts/orgbravo-' + script + '.mjs');
    const result = await execute(process.execPath, [entry, ...args], {
      cwd: root, env: {HOME: root, CODEX_HOME: root, TMPDIR: root}, timeout: 15_000,
    }).then(output => ({...output, code: 0}), error => error);
    const {stdout, stderr, code} = result;
    safe(stdout + stderr);
    assert.ok(code === 0 ? !stderr && stdout.trim() : code === 1 && !stdout && /^[^\n]{1,150}\n$/u.test(stderr));
    return {code, stdout, stderr};
  }
  const cli = args => run('device', args);
  async function ok(...args) {
    const reply = await cli(args);
    assert.equal(reply.code, 0, reply.stderr);
    return reply.stdout;
  }
  async function reject(...args) {
    const reply = await cli(args);
    assert.equal(reply.code, 1, '命令应拒绝此输入');
    return reply.stderr;
  }
  async function issue(id, ids) {
    const dir = join(root, 'signed-' + id);
    const reply = await run('release', ['--device', id, '--accounts', ids.join(','), '--expires', iso(next.expiresAt),
      '--center', 'https://127.0.0.1/orgbravo/v2/', '--out', dir]);
    assert.equal(reply.code, 0);
    const path = join(dir, 'device.json');
    const record = await read(path);
    const client = await read(join(dir, 'client.json'));
    hidden.push(client.token, record.tokenHash);
    safe(reply.stdout);
    same(record, {...next, id, accountIds: ids, tokenHash: hash(client.token)});
    return {path, record, token: client.token};
  }
  async function center() {
    const clock = {at: null};
    const now = () => clock.at ?? Date.now();
    sources = await startDemoSources({now, openedAt: now() - 60_000});
    const write = createLoopbackWriter({appId: orgbravoAppId, socketPath: join(root, 'unused.sock'),
      port: Number(new URL(sources.url).port), now});
    app = await startCenter({...await readServerConfig(config), ocean: sources.ocean, orders: sources.orders,
      port: 0, now, write, requireManagedPolicy: true});
    await app.center.tick();
    async function load(path) {
      const settings = await readServerConfig(path);
      app.replaceDevices(settings.devices, write, settings);
      assert.equal(app.db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
    }
    async function api(key, body, status) {
      const response = await fetch(app.url + (body ? '/api/control' : '/api/state'), {
        method: body ? 'POST' : 'GET', headers: {Authorization: 'Bearer ' + key, 'Content-Type': 'application/json'},
        body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      const text = await response.text();
      safe(text);
      assert.equal(response.status, status);
      return JSON.parse(text);
    }
    const state = (key, status) => api(key, null, status);
    const workspace = async (key, domain, request, status) =>
      (await api(key, {action: 'workspace', domain, request}, status)).data;
    const overview = key => workspace(key, 'overview', {action: 'read'}, 200);
    const rights = async key => (await workspace(key, 'safety', list, 200)).permissions;
    return {app, clock, load, state, workspace, rights, overview};
  }
  return {root, config, old, file, out, base, admin, desk, other, next, adminToken, deskToken, otherToken,
    hidden, cli, ok, reject, issue, center};
}

async function managedAdmins(t) {
  const lab = await fixture(t);
  const {admin, other, desk, base} = lab;
  const owner = {...admin, tokenHash: admin.tokenHash.toUpperCase()};
  const second = {...other, accountIds: accounts, controlAccountIds: []};
  const grant = ({id, tokenHash}, accountIds) =>
    ({deviceId: id, devicePrincipal: hash(id + ':' + tokenHash.toLowerCase()), accountIds});
  const retained = grant(second, [b, c]);
  const original = {...base, devices: [second, owner, desk], adminDeviceIds: [second.id, owner.id],
    stopLossAccountIds: [a, b], adminManagedGrants: [retained, grant(owner, [a, b])]};
  lab.hidden.push(owner.tokenHash, ...original.adminManagedGrants.map(row => row.devicePrincipal));
  await put(lab.config, original);
  await put(lab.old, owner);
  return {...lab, owner, second, retained, original};
}

test('管理员同号换证、异号交接和撤销均只移除原设备的逐场托管授权', async t => {
  const {root, config, old, out, owner, second, desk, original, retained, adminToken, otherToken, ok, issue, center} =
    await managedAdmins(t);
  const {state, rights, overview, load} = await center();
  assert.deepEqual((await rights(adminToken)).managedAccountIds, [a, b]);
  for (const id of [owner.id, 'successor']) {
    const signed = await issue(id, accounts);
    const args = [...change('handover-admin', config, owner.id, old), '--new-id', id, '--device-file', signed.path];
    const code = (await ok('check', ...args)).trim().split(' ').at(-1);
    const path = join(root, id + '.json');
    await ok(...args, '--confirm', code, '--out', path);
    same(await read(path), {...original, devices: [second, signed.record, desk], adminDeviceIds: [second.id, id],
      adminManagedGrants: [retained]});
    await load(path);
    await state(adminToken, 401);
    assert.equal((await overview(signed.token)).admin, true);
    const current = await rights(signed.token);
    assert.deepEqual(current.managedAccountIds, []);
    assert.deepEqual(current.controlAccountIds, []);
    assert.deepEqual((await rights(otherToken)).managedAccountIds, [b, c]);
  }
  await ok(...change('revoke', config, owner.id, old), '--out', out);
  same(await read(out), {...original, devices: [second, desk], adminDeviceIds: [second.id], adminManagedGrants: [retained]});
  same(await read(config), original);
});

test('管理员有逐场托管授权时不能按只读续期，清空调控后可续期，普通调控名单不能恢复托管', async t => {
  const {root, config, old, out, owner, second, desk, original, retained, adminToken, otherToken, ok, reject, center} =
    await managedAdmins(t);
  const {load, rights} = await center();
  const renew = source => [...change('renew', source, owner.id, old), '--expires', iso(expiresAt + hour)];
  assert.match(await reject('check', ...renew(config)), /托管/u);
  await reject(...renew(config), '--out', out);
  await ok(...change('control', config, owner.id, old), '--clear', '--out', out);
  const cleared = {...owner, controlAccountIds: []};
  const candidate = {...original, devices: [second, cleared, desk], adminManagedGrants: [retained]};
  same(await read(out), candidate);
  await load(out);
  assert.deepEqual((await rights(adminToken)).managedAccountIds, []);
  assert.deepEqual((await rights(otherToken)).managedAccountIds, [b, c]);
  await put(old, cleared);
  const renewed = join(root, 'renewed.json');
  await ok(...renew(out), '--out', renewed);
  same(await read(renewed), {...candidate, devices: [second, {...cleared, expiresAt: expiresAt + hour}, desk]});
  const controlled = join(root, 'controlled.json');
  await ok(...change('control', out, owner.id, old), '--accounts', c, '--out', controlled);
  same(await read(controlled), {...candidate, devices: [second, {...cleared, controlAccountIds: [c]}, desk]});
  await load(controlled);
  assert.deepEqual((await rights(adminToken)).managedAccountIds, []);
  assert.deepEqual((await rights(adminToken)).controlAccountIds, []);
});

test('过期管理员可撤销，普通设备换机保留原托管范围与恢复时间', async t => {
  const {root, config, old, file, out, owner, second, desk, next, original, retained, ok} = await managedAdmins(t);
  const expired = {...owner, expiresAt: Date.now() - 1};
  const restored = {...retained, restoredAt: expired.expiresAt - hour};
  const source = {...original, devices: [second, expired, desk], adminManagedGrants: [restored, original.adminManagedGrants[1]]};
  await put(config, source);
  await put(old, desk);
  await ok(...rotate(config, desk.id, old, file), '--out', out);
  same(await read(out), {...source, devices: [second, expired, next], stopLossAccountIds: []});
  same((await readServerConfig(out)).adminManagedGrants, [restored]);
  await put(old, expired);
  const removed = join(root, 'removed.json');
  await ok(...change('revoke', out, expired.id, old), '--out', removed);
  same(await read(removed), {...original, devices: [second, next], stopLossAccountIds: [],
    adminDeviceIds: [second.id], adminManagedGrants: [restored]});
});

test('同编号换机只替换原设备，重载后旧令牌失效，新令牌仅能读取缩小后的范围并按时失效', async t => {
  const {root, config, old, base, desk, admin, other, deskToken, otherToken, out, ok, reject, issue, center} = await fixture(t);
  const signed = await issue(desk.id, [a]);
  const args = rotate(config, desk.id, old, signed.path);
  const {app, state, load, workspace, rights, clock} = await center();
  assert.deepEqual((await rights(deskToken)).stopLossAccountIds, [a, b]);
  const before = await readdir(root);
  assert.match(await ok('check', ...args), /校验通过/u);
  assert.deepEqual(await readdir(root), before);
  await ok(...args, '--out', out);
  same(await read(out), {...base, devices: [admin, signed.record, other], stopLossAccountIds: [b, c]});
  same(await read(config), base);
  same(await read(old), desk);
  same(await read(signed.path), signed.record);
  await state(signed.token, 401);
  await state(deskToken, 200);
  await load(out);
  await state(deskToken, 401);
  assert.deepEqual(await verifyDevice({centerUrl: app.url, token: signed.token}), {accounts: 1});
  const view = await state(signed.token, 200);
  assert.deepEqual(view.accounts.map(row => row.accountId), [a]);
  assert.deepEqual(view.controlAccountIds, []);
  const permissions = await rights(signed.token);
  for (const field of ['adminAccountIds', 'controlAccountIds', 'managedAccountIds', 'stopLossAccountIds']) {
    assert.deepEqual(permissions[field], []);
  }
  await workspace(signed.token, 'team', list, 403);
  assert.deepEqual((await rights(otherToken)).stopLossAccountIds, [b, c]);
  const replay = rotate(out, desk.id, old, signed.path);
  assert.match(await reject('check', ...replay), /完整授权记录/u);
  await reject(...replay, '--out', join(root, 'replay'));
  clock.at = signed.record.expiresAt;
  await state(signed.token, 401);
  await workspace(signed.token, 'overview', {action: 'read'}, 401);
});

test('已有托管策略的同编号换证保持暂停，管理员重新预检并按新证授权后可读，显式换号移除原身份', async t => {
  const {root, config, old, out, desk, deskToken, adminToken, ok, reject, issue, center} = await fixture(t);
  const {state, load, workspace, rights, overview} = await center();
  const save = {action: 'save', version: 0, deviceId: desk.id, name: '合成投手', expiresAt: null,
    viewIds: [a], controlIds: [a], managedIds: [a]};
  await workspace(adminToken, 'team', save, 200);
  assert.deepEqual((await rights(deskToken)).managedAccountIds, [a]);
  const first = await issue(desk.id, [a]);
  await ok(...rotate(config, desk.id, old, first.path), '--out', out);
  await load(out);
  await state(deskToken, 401);
  await state(first.token, 403);
  assert.equal((await overview(first.token)).operator.status, 'suspended');
  await workspace(adminToken, 'team', {...save, version: 1}, 403);
  const readOnly = {...save, version: 1, controlIds: [], managedIds: []};
  await workspace(adminToken, 'team', readOnly, 409);
  await workspace(adminToken, 'team', {...readOnly, action: 'preflight', viewIds: [a, b]}, 403);
  const preview = await workspace(adminToken, 'team', {...readOnly, action: 'preflight'}, 200);
  assert.equal(preview.retainedHiddenCount, 0);
  function assertReadOnly(operator) {
    assert.deepEqual(operator.viewIds, [a]);
    assert.deepEqual(operator.controlIds, []);
    assert.deepEqual(operator.managedIds, []);
  }
  assertReadOnly(preview.operator);
  await state(first.token, 403);
  assert.equal((await workspace(adminToken, 'team', list, 200)).version, 1);
  const saved = await workspace(adminToken, 'team', readOnly, 200);
  assert.equal(saved.version, 2);
  assertReadOnly(saved.operators.find(row => row.deviceId === desk.id));
  await state(deskToken, 401);
  assert.deepEqual((await state(first.token, 200)).accounts.map(row => row.accountId), [a]);
  const permissions = await rights(first.token);
  for (const key of ['adminAccountIds', 'controlAccountIds', 'managedAccountIds', 'stopLossAccountIds']) {
    assert.deepEqual(permissions[key], []);
  }
  const second = await issue('next-desk', [a]);
  const args = rotate(out, desk.id, first.path, second.path);
  await reject('check', ...args);
  await reject('check', ...args, '--new-id', 'wrong');
  const target = join(root, 'second.json');
  await ok(...args, '--new-id', second.record.id, '--out', target);
  await load(target);
  await state(first.token, 401);
  await state(second.token, 200);
  const current = await overview(second.token);
  assert.equal(current.admin, false);
  assert.equal(current.operator.deviceId, second.record.id);
  assert.deepEqual(current.operator.viewIds, [a]);
  assert.deepEqual(current.operator.controlIds, []);
  assert.deepEqual(current.operator.managedIds, []);
  const {operators} = await workspace(adminToken, 'team', list, 200);
  assert.ok(!operators.some(row => row.deviceId === desk.id));
});

test('只读管理员手动续期只改到期时间，过原期限后仍能管理，到新期限时失效，重复续期须重读旧记录', async t => {
  const {root, config, old, admin, adminToken, desk, other, base, out, ok, reject, center} = await fixture(t);
  const {app, load, clock, state, workspace, overview} = await center();
  const until = expiresAt + hour + 123;
  const expires = iso(until + 8 * hour).replace('Z', '+08:00');
  const args = [...change('renew', config, admin.id, old), '--expires', expires];
  await put(old, admin);
  await ok('check', ...args);
  await ok(...args, '--out', out);
  const extended = {...admin, expiresAt: until};
  same(await read(out), {...base, devices: [extended, desk, other]});
  same(await read(config), base);
  assert.equal((await overview(adminToken)).operator.expiresAt, expiresAt);
  await load(out);
  clock.at = expiresAt;
  await app.center.tick();
  const current = await overview(adminToken);
  assert.equal(current.admin, true);
  assert.equal(current.operator.expiresAt, until);
  await workspace(adminToken, 'team', list, 200);
  clock.at = until;
  await state(adminToken, 401);
  await workspace(adminToken, 'team', list, 401);
  const replay = [...change('renew', out, admin.id, old), '--expires', iso(until + hour)];
  assert.match(await reject(...replay, '--out', join(root, 'replay.json')), /完整授权记录/u);
  await put(old, extended);
  await ok('check', ...replay);
});

test('管理员交接须独立预检并核对全部输入，切换后仅新管理员可管理，清除原设备独占的止损', async t => {
  const {root, config, old, admin, adminToken, other, base, out, ok, reject, issue, center} = await fixture(t);
  const owner = {...admin, controlAccountIds: [a]};
  const original = {...base, devices: [owner, other]};
  await put(config, original);
  await put(old, owner);
  const signed = await issue('successor', [c, a, b]);
  const {load, state, workspace, rights, overview} = await center();
  const args = [...change('handover-admin', config, owner.id, old), '--device-file', signed.path, '--new-id', signed.record.id];
  const target = ['--out', out];
  const preview = async () => {
    const text = await ok('check', ...args);
    assert.match(text, /校验通过.*--confirm [a-f0-9]{64}\n$/u);
    return text.trim().split(' ').at(-1);
  };
  await reject('check', ...rotate(config, owner.id, old, signed.path), '--new-id', signed.record.id);
  await reject(...args, ...target);
  const code = await preview();
  await reject('check', ...args, '--confirm', code);
  await reject(...args, '--confirm', '0'.repeat(64), ...target);
  await reject(...args, '--confirm', code, '--confirm', code, ...target);
  for (const [path, value] of [[config, original], [old, owner], [signed.path, signed.record]]) {
    const stale = await preview();
    await put(path, value);
    assert.match(await reject(...args, '--confirm', stale, ...target), /预检/u);
  }
  const stale = await preview();
  await put(config, {...original, intervalMs: 60_000});
  await reject(...args, '--confirm', stale, ...target);
  await put(config, original);
  await assert.rejects(stat(out), {code: 'ENOENT'});
  await ok(...args, '--confirm', await preview(), ...target);
  same(await read(out), {...original, devices: [signed.record, other], adminDeviceIds: [signed.record.id],
    stopLossAccountIds: [b, c]});
  same(await read(config), original);
  assert.equal((await overview(adminToken)).admin, true);
  await state(signed.token, 401);
  await load(out);
  await state(adminToken, 401);
  await workspace(adminToken, 'team', list, 401);
  assert.equal((await overview(signed.token)).admin, true);
  await workspace(signed.token, 'team', list, 200);
  const current = await rights(signed.token);
  assert.deepEqual(current.adminAccountIds.toSorted(), accounts);
  assert.deepEqual(current.controlAccountIds, []);
  assert.deepEqual(current.managedAccountIds, []);
  assert.deepEqual(current.stopLossAccountIds, []);
  await reject(...args.map(value => value === config ? out : value), '--confirm', code, '--out', join(root, 'again'));
});

test('调控收缩和撤销同步清理独占、过期止损与管理员引用，保留其他有效设备的权限', async t => {
  const {root, config, old, base, admin, desk, other, adminToken, deskToken, otherToken, out, ok, reject, center} = await fixture(t);
  const expired = {...other, id: 'expired', tokenHash: hash(token()), accountIds: [a], controlAccountIds: [a],
    expiresAt: Date.now() - 1};
  const original = {...base, devices: [...base.devices, expired]};
  await put(config, original);
  const {load, state, rights, overview} = await center();
  const reduce = [...change('control', config, desk.id, old), '--accounts', b];
  await ok('check', ...reduce);
  await ok(...reduce, '--out', out);
  const reduced = {...desk, controlAccountIds: [b]};
  same(await read(out), {...original, devices: [admin, reduced, other, expired], stopLossAccountIds: [b, c]});
  await load(out);
  assert.deepEqual((await rights(deskToken)).stopLossAccountIds, [b]);
  const clear = join(root, 'clear.json');
  await put(old, reduced);
  await ok(...change('control', out, desk.id, old), '--clear', '--out', clear);
  await load(clear);
  assert.deepEqual((await rights(deskToken)).stopLossAccountIds, []);
  assert.deepEqual((await rights(otherToken)).stopLossAccountIds, [b, c]);
  await put(old, {...desk, controlAccountIds: []});
  assert.match(await reject('check', ...change('control', clear, desk.id, old), '--accounts', b), /独立暂停/u);
  const removed = join(root, 'removed.json');
  await put(old, other);
  await ok(...change('revoke', clear, other.id, old), '--out', removed);
  await load(removed);
  await state(otherToken, 401);
  assert.deepEqual((await readServerConfig(removed)).stopLossAccountIds, []);
  assert.equal((await overview(adminToken)).admin, true);
  const revoked = join(root, 'revoked.json');
  await put(old, admin);
  await ok(...change('revoke', removed, admin.id, old), '--out', revoked);
  await load(revoked);
  await state(adminToken, 401);
  await state(deskToken, 200);
  assert.deepEqual((await readServerConfig(revoked)).adminDeviceIds, []);
  await put(old, expired);
  await ok('check', ...change('revoke', revoked, expired.id, old));
  same(await read(config), original);
});

test('换机校验完整旧记录、令牌唯一性、签发格式、双重户范围与管理员身份，拒绝过期和越权', async t => {
  const {config, old, file, out, base, admin, desk, other, next, hidden, ok, reject} = await fixture(t);
  const args = rotate(config, desk.id, old, file);
  const target = ['--out', out];
  const extra = token();
  hidden.push(extra, desk.tokenHash.toUpperCase(), other.tokenHash.toUpperCase());
  for (const patch of [{tokenHash: desk.tokenHash}, {tokenHash: desk.tokenHash.toUpperCase()},
    {tokenHash: other.tokenHash.toUpperCase()}, {tokenHash: '0'.repeat(63)}, {accountIds: [c]}, {accountIds: []},
    {accountIds: [a, a]}, {accountIds: [a, '0']}, {accountIds: [Number(a)]}, {accountIds: [a, b, c]},
    {controlAccountIds: []}, {managedAccountIds: [a]}, {stopLossAccountIds: [a]}, {admin: true}, {token: extra},
    {expiresAt: Date.now() - 1}, {expiresAt: Number.MAX_SAFE_INTEGER}, {expiresAt: String(expiresAt)}]) {
    await put(file, {...next, ...patch});
    await reject('check', ...args);
    await reject(...args, ...target);
  }
  await writeFile(file, JSON.stringify(next).replace('"id":', '"i\\u0064":"ignored","id":'));
  await reject('check', ...args);
  await put(file, {...next, id: other.id});
  await reject('check', ...args, '--new-id', other.id);
  await put(file, next);
  for (const patch of [{expiresAt: expiresAt + 1}, {accountIds: [b, a]}, {controlAccountIds: [b, a]},
    {controlAccountIds: undefined}, {tokenHash: next.tokenHash}, {id: admin.id}, {extra}]) {
    await put(old, {...desk, ...patch});
    assert.match(await reject('check', ...args), /完整授权记录/u);
  }
  await put(old, desk);
  await put(config, {...base, collectionAccountIds: [b, c], stopLossAccountIds: [b]});
  await reject('check', ...args);
  const expired = {...desk, expiresAt: Date.now() - 1};
  await put(config, {...base, devices: [admin, expired, other]});
  await put(old, expired);
  await reject('check', ...args);
  await ok('check', ...change('revoke', config, desk.id, old));
  await put(config, base);
  await put(old, desk);
  const handover = id => [...change('handover-admin', config, id, old), '--device-file', file, '--new-id', 'successor'];
  const successor = {...next, id: 'successor', accountIds: accounts};
  await put(file, successor);
  await reject('check', ...handover(desk.id));
  await put(old, admin);
  const replace = handover(admin.id);
  for (const patch of [{accountIds: [a, b]}, {controlAccountIds: []}, {id: 'alternative'},
    {tokenHash: admin.tokenHash}, {expiresAt: Date.now() - 1}]) {
    await put(file, {...successor, ...patch});
    await reject('check', ...replace);
  }
  await put(file, successor);
  for (const patch of [{adminDeviceIds: ['gone']}, {stopLossAccountIds: ['99']}, {collectionAccountIds: undefined},
    {devices: [{...admin, accountIds: [a]}, desk, other]}]) {
    await put(config, {...base, ...patch});
    await reject('check', ...replace);
  }
  await assert.rejects(stat(out), {code: 'ENOENT'});
});

test('续期拒绝非管理员、有调控权或到期设备，严格校验日期、时区、精度、期限与重复混用参数', async t => {
  const {config, old, file, out, base, admin, desk, other, ok, reject} = await fixture(t);
  const args = change('renew', config, admin.id, old);
  const valid = ['--expires', iso(expiresAt + hour)];
  const target = ['--out', out];
  await reject('check', ...change('renew', config, desk.id, old), ...valid);
  await put(old, admin);
  for (const value of ['', iso(expiresAt), iso(expiresAt - 1), String(expiresAt + hour), '2099-01-01',
    '2099-02-29T11:45:00Z', '2099-02-28T24:00:00Z', '2099-03-01T11:45:60Z', '2099-01-01T12:00:00',
    '2099-03-01 11:45:00Z', '2099-01-01T12:00:00Z\n', '2099-01-01T12:00:00.0001Z',
    '2099-03-01T11:45:00+14:01', '2099-03-01T11:45:00-15:00', '2099-03-01T11:45:00+01:60']) {
    await reject(...args, '--expires', value, ...target);
  }
  await ok('check', ...args, '--expires', '2096-02-29T11:45:00.1-04:00');
  await ok('check', ...args, '--expires', iso(expiresAt + 1));
  for (const extra of [valid, ['--auto'], ['--new-id', admin.id], ['--accounts', a], ['--clear'], ['--device-file', file],
    ['--id', admin.id], ['--expected-file', old], ['--confirm', 'unused'], target]) {
    await reject(...args, ...valid, ...extra, ...target);
  }
  await reject(...args, ...target);
  const transfer = [...change('handover-admin', config, admin.id, old), '--device-file', file, '--new-id', 'to'];
  await put(file, {...admin, id: 'to', tokenHash: hash(token()), expiresAt: expiresAt + hour});
  await reject('check', ...transfer.slice(0, -2));
  await reject('check', ...transfer, '--new-id', 'to');
  await reject('check', ...transfer, ...target);
  for (const patch of [{controlAccountIds: [a]}, {expiresAt: Date.now() - 1}]) {
    const owner = {...admin, ...patch};
    await put(config, {...base, devices: [owner, desk, other]});
    await put(old, owner);
    await reject('check', ...args, ...valid);
    if (owner.expiresAt < Date.now()) await reject('check', ...transfer);
  }
  await assert.rejects(stat(out), {code: 'ENOENT'});
});

test('新签发文件校验私有路径和权限，拒绝保留路径、参数混用和覆盖，并发输出只有一份成功', async t => {
  const {root, config, old, file, out, base, admin, desk, other, next, cli, reject} = await fixture(t);
  const args = rotate(config, desk.id, old, file);
  const target = ['--out', out];
  const alias = join(root, 'alias');
  const directory = join(root, 'shared');
  await mkdir(directory, {mode: 0o700});
  const replace = path => rotate(config, desk.id, old, path);
  await chmod(file, 0o640);
  await reject(...args, ...target);
  await chmod(file, 0o400);
  await symlink(root, alias);
  await reject('check', ...replace(join(alias, 'device.json')));
  await unlink(alias);
  for (const create of [symlink, link]) {
    await create(file, alias);
    await reject(...replace(alias), ...target);
    await unlink(alias);
  }
  const copy = join(directory, 'device.json');
  await put(copy, next);
  await chmod(directory, 0o755);
  await reject('check', ...replace(copy));
  await reject(...args, '--out', join(directory, 'candidate.json'));
  await chmod(directory, 0o700);
  await symlink(config, out);
  await reject(...args, ...target);
  await unlink(out);
  await put(base.orderTokenFile, next);
  await mkdir(base.directory, {mode: 0o700});
  const reserved = join(base.directory, 'orgbravo-v2.sqlite-wal');
  await put(reserved, next);
  for (const path of [base.orderTokenFile, reserved, old, config, 'device.json']) await reject('check', ...replace(path));
  for (const path of [config, old, file, join(base.directory, 'orgbravo-v2.sqlite-shm')]) await reject(...args, '--out', path);
  for (const extra of [['--device-file', file], ['--new-id', desk.id, '--new-id', desk.id], ['--new-id', ''],
    ['--confirm', 'unused'], ['--expires', iso(expiresAt + hour)], ['--accounts', a], ['--clear'], ['--']]) {
    await reject(...args, ...extra, ...target);
  }
  const results = await Promise.all([cli([...args, ...target]), cli([...args, ...target])]);
  assert.deepEqual(results.map(row => row.code).sort(), [0, 1]);
  assert.match(results.find(row => row.code === 1).stderr, /已存在/u);
  same(await read(config), base);
  same(await read(old), desk);
  same(await read(out), {...base, devices: [admin, next, other], stopLossAccountIds: [b, c]});
  assert.ok(!(await readdir(root)).some(name => name.startsWith('.orgbravo-admin-')));
});

test('同编号管理员换令牌也须走独立交接，保留其他管理员，拒绝按原记录重放', async t => {
  const {config, old, out, base, admin, desk, other, adminToken, issue, center, ok, reject} = await fixture(t);
  const second = {...other, accountIds: accounts, controlAccountIds: []};
  const original = {...base, devices: [second, admin, desk], adminDeviceIds: [second.id, admin.id],
    stopLossAccountIds: [a, b]};
  await put(config, original);
  await put(old, admin);
  const signed = await issue(admin.id, accounts);
  const {load, state, overview} = await center();
  await reject('check', ...rotate(config, admin.id, old, signed.path));
  const transfer = source => [...change('handover-admin', source, admin.id, old),
    '--new-id', admin.id, '--device-file', signed.path];
  const code = (await ok('check', ...transfer(config))).trim().split(' ').at(-1);
  await ok(...transfer(config), '--confirm', code, '--out', out);
  same(await read(out), {...original, devices: [second, signed.record, desk]});
  await load(out);
  await state(adminToken, 401);
  assert.equal((await overview(signed.token)).admin, true);
  assert.match(await reject('check', ...transfer(out)), /完整授权记录/u);
});

test('从校验到发布之间旧授权、新授权或最后一个独立暂停授权到期，拒绝发布且回收临时文件', async t => {
  const {root, config, old, file, out, base, admin, desk, other, next} = await fixture(t);
  const request = {action: 'rotate', id: desk.id, recordPath: old, devicePath: file, newId: null};
  const before = (await readdir(root)).sort();
  for (const [source, replacement, remaining, pattern] of [
    [desk, next, other, /设备授权已过期/u],
    [{...desk, expiresAt: expiresAt + hour}, {...next, expiresAt}, other, /设备授权已过期/u],
    [{...desk, expiresAt: expiresAt + hour}, next, other, /独立暂停授权已过期/u],
  ]) {
    const original = {...base, devices: [admin, source, remaining]};
    await put(config, original);
    await put(old, source);
    await put(file, replacement);
    let at = expiresAt - 1;
    const now = () => {
      queueMicrotask(() => { at = expiresAt; });
      return at;
    };
    await assert.rejects(prepareDevice({configPath: config, output: out, request, now}), pattern);
    same(await read(config), original);
    assert.deepEqual((await readdir(root)).sort(), before);
  }
});
