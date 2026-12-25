import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash, generateKeyPairSync, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {createReadStream} from 'node:fs';
import {chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile} from 'node:fs/promises';
import {createServer} from 'node:https';
import {join, resolve} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {readSources, writeRelease} from '../scripts/orgalpha-release-files.mjs';
import {application, verifyManifest} from '../scripts/orgalpha-update-package.mjs';
import {inspect} from '../scripts/orgalpha-upgrade.mjs';

const run = promisify(execFile);
const root = resolve(import.meta.dirname, '..');
const save = (path, bytes) => writeFile(path, bytes, {mode: 0o600, flag: 'wx'});
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function identity(work, name) {
  const {privateKey, publicKey} = generateKeyPairSync('ed25519');
  const der = publicKey.export({type: 'spki', format: 'der'});
  const path = join(work, name);
  await save(path, privateKey.export({type: 'pkcs8', format: 'pem'}));
  return {path, base64: der.toString('base64'), hash: digest(der)};
}

async function gateway(work, options, release, token) {
  const key = join(work, 'tls.key'), cert = join(work, 'tls.crt'), conf = join(work, 'tls.conf');
  await save(conf, '[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\n');
  await run('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-config', conf, '-keyout', key, '-out', cert], options);
  const files = new Map();
  for (const name of ['latest-2.8.json', 'Orgalpha-2.8.1-macOS-arm64.zip']) {
    const path = join(release, name);
    files.set('/orgalpha/mac/' + name, {path, size: (await stat(path)).size,
      type: name.endsWith('.json') ? 'application/json' : 'application/zip'});
  }
  const server = createServer({key: await readFile(key), cert: await readFile(cert)}, (request, response) => {
    if (request.headers.authorization !== 'Bearer ' + token) return response.writeHead(401).end();
    const file = files.get(request.url);
    if (request.method !== 'GET' || !file) return response.writeHead(404).end();
    response.writeHead(200, {'Content-Type': file.type, 'Content-Length': file.size});
    createReadStream(file.path).pipe(response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {server, cert, centerUrl: 'https://127.0.0.1:' + server.address().port + '/orgalpha/v2/'};
}

test('Mac 2.8 临时签名包通过本地 HTTPS 下载、复核、安装、回退并避免重复自动安装', {timeout: 900_000}, async t => {
  const work = await mkdtemp(join(import.meta.dirname, '28-updates-mac-'));
  t.after(() => rm(work, {recursive: true, force: true}));
  const home = await mkdtemp(join(work, 'home-'));
  const source = join(work, 'source');
  const inputs = await readSources(['deploy/orgalpha-v2/mac/main.swift', 'deploy/orgalpha-v2/mac/Icon.swift',
    'scripts/orgalpha-mac-session.mjs', 'scripts/orgalpha-online.mjs', 'scripts/orgalpha-update-key.mjs',
    'scripts/orgalpha-update-package.mjs']);
  for (const path of ['tools/inputs.json', 'tools/pack.py', 'scripts/orgalpha-mac-build.mjs',
    'scripts/orgalpha-release-files.mjs', 'scripts/orgalpha-sign-update.mjs']) {
    inputs.set(path, await readFile(join(root, path)));
  }
  await writeRelease(source, [...inputs]);
  const options = {cwd: source, timeout: 420_000, env: {HOME: home, TMPDIR: work, CFFIXED_USER_HOME: home,
    CODEX_HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'en_US.UTF-8', OPENSSL_CONF: '/dev/null'}};
  const owner = await identity(work, 'owner.key'), other = await identity(work, 'other.key');
  const node = (script, args) => run(process.execPath, [join(source, 'scripts', script), ...args], options);
  const cache = await mkdtemp(join(work, 'cache-'));
  await run('/usr/bin/python3', ['-B', 'tools/pack.py', work, 'Desktop'], options);
  const build = (out, args) => node('orgalpha-mac-build.mjs', ['--desktop', join(work, 'Desktop'), '--out', out,
    '--module-cache', cache, ...args]);
  const manual = join(work, 'offline');
  await build(manual, ['--version', '2.8.0']);
  const offline = join(manual, application);
  assert.equal(inspect(offline).updateMode, 'manual');
  const offlineFiles = await readdir(join(offline, 'Contents/Resources/Desktop/scripts'));
  assert.ok(offlineFiles.every(name => !/^orgalpha-(?:online|sign-|update-)/u.test(name)));
  await assert.rejects(node('orgalpha-sign-update.mjs', ['--directory', manual, '--key', owner.path, '--notes', '禁止签名']),
    error => /未启用签名更新/u.test(error.stderr));
  const current = join(work, 'current'), release = join(work, 'new');
  for (const [out, version] of [[current, '2.8.0'], [release, '2.8.1']]) {
    await build(out, ['--version', version, '--update-public-key', owner.base64, '--excluded-key-sha256', other.hash]);
  }
  const installed = join(current, application), candidate = join(release, application);
  const initial = inspect(installed), next = inspect(candidate);
  assert.equal(initial.build, '2.8.0');
  assert.equal(initial.updateMode, 'signed');
  assert.equal(next.build, '2.8.1');
  const scripts = join(installed, 'Contents/Resources/Desktop/scripts');
  assert.equal((await readdir(scripts)).includes('orgalpha-sign-update.mjs'), false);
  const sign = key => node('orgalpha-sign-update.mjs', ['--directory', release, '--key', key, '--notes', '企业甲更新测试']);
  await assert.rejects(sign(other.path), error => /公钥不匹配/u.test(error.stderr));
  await chmod(owner.path, 0o644);
  await assert.rejects(sign(owner.path), error => /私钥/u.test(error.stderr));
  await chmod(owner.path, 0o600);
  await sign(owner.path);
  await assert.rejects(sign(owner.path), error => /已存在更新清单/u.test(error.stderr));
  const receipt = await readFile(join(release, 'latest-2.8.json'));
  const manifest = verifyManifest(receipt, owner.base64, Date.now());
  assert.equal(manifest.sha256, next.sha256);
  const token = randomBytes(32).toString('base64url');
  const {server, cert, centerUrl} = await gateway(work, options, release, token);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const data = join(home, '.local/share/ai-ocean-public/orgalpha/2.0');
  await mkdir(data, {mode: 0o700, recursive: true});
  const config = join(data, 'client.json');
  const settings = JSON.stringify({centerUrl, token, port: 0});
  await save(config, settings);
  const runtime = join(installed, 'Contents/Helpers/node');
  const online = join(scripts, 'orgalpha-online.mjs'), session = join(scripts, 'orgalpha-mac-session.mjs');
  const execute = async (...args) => JSON.parse((await run(runtime, args, options)).stdout);
  await assert.rejects(execute(online, '--check'));
  options.env.NODE_EXTRA_CA_CERTS = cert;
  assert.deepEqual(await execute(online, '--check'), {update: 'ready', build: next.build, notes: manifest.notes});
  const cached = join(data, 'mac-updates/ready/latest.json');
  assert.deepEqual(await readFile(cached), receipt);
  await writeFile(cached, Buffer.from(receipt.toString().replace('企业甲更新测试', '改写')));
  await assert.rejects(execute(session, '--install-online', next.build));
  assert.deepEqual(inspect(installed), initial);
  assert.equal((await execute(online, '--retry')).update, 'ready');
  assert.deepEqual(await execute(session, '--install-online', next.build), {state: 'updated', build: next.build});
  assert.deepEqual(inspect(installed), next);
  assert.equal((await execute(online, '--check')).update, 'current');
  assert.deepEqual(await execute(session, '--rollback'), {state: 'updated', build: initial.build});
  assert.deepEqual(inspect(installed), initial);
  assert.equal((await execute(online, '--check')).update, 'skipped');
  assert.equal(await readFile(config, 'utf8'), settings);
  assert.deepEqual(await readdir(join(home, '.local/share/ai-ocean-public')), ['orgalpha']);
});
