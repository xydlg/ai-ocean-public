import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {test} from 'node:test';
import {identifier, inspect, nodeHash} from '../scripts/orgalpha-upgrade.mjs';
import {updatePublicKey} from '../scripts/orgalpha-update-key.mjs';
import {startCenter} from '../src/orgalpha/server.mjs';
import {createOcean} from '../src/orgalpha/ocean.mjs';
import {createOrgalphaCore} from '../src/orgalpha/ocean-core.mjs';
import {releaseBuild, releaseVersion} from '../src/orgalpha/version.mjs';
import {testOutput} from './test-output.mjs';

const root = resolve(import.meta.dirname, '..');
const output = join(testOutput, 'release');
const application = `企业甲投放工作台 ${releaseVersion}.app`;
const nextBuild = `${releaseVersion}.${Number(releaseBuild.split('.').at(-1)) + 1}`;
const sha256 = data => createHash('sha256').update(data).digest('hex');
const token = () => randomBytes(32).toString('base64url');
const save = (path, data) => writeFileSync(path, JSON.stringify(data), {mode: 0o600});

function command(env, file, args, expected = 0) {
  const result = spawnSync(file, args, {cwd: root, env, encoding: 'utf8', timeout: 720_000});
  assert.equal(result.status, expected, result.error?.message || result.stderr || result.stdout);
  return expected ? result.stderr || result.stdout : result.stdout;
}

function launch(env, file, args) {
  const child = spawn(file, args, {cwd: env.HOME, env, timeout: 60_000});
  const exited = once(child, 'close');
  const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  return {
    line: async () => (await lines.next()).value,
    send: text => child.stdin.write(text),
    async close() {
      if (args.includes('--diagnose')) child.kill('SIGTERM');
      else child.stdin.end();
      assert.deepEqual(await exited, [0, null]);
    },
  };
}

test('Mac 版构建、签名、设备隔离、启动及手动替换', {timeout: 1_500_000}, async t => {
  mkdirSync(output, {mode: 0o700, recursive: true});
  const work = mkdtempSync(join(output, '验收 '));
  t.after(() => rmSync(work, {recursive: true, force: true}));
  const home = join(work, '用户目录');
  const legacy = join(home, '.local/share/ai-ocean-public/2.0/client.json');
  const device = join(home, '.local/share/ai-ocean-public/orgalpha/2.0/client.json');
  const profile = join(home, 'client.json');
  const cache = join(output, 'cache');
  mkdirSync(cache, {mode: 0o700, recursive: true});
  mkdirSync(dirname(legacy), {mode: 0o700, recursive: true});
  const env = {HOME: home, TMPDIR: home, AI_OCEAN_PUBLIC_20_CONFIG: legacy, PATH: '/usr/bin:/bin:/usr/sbin:/sbin'};
  const run = (file, args, expected) => command(env, file, args, expected);
  const desktop = resolve(process.env.ORGALPHA_TEST_DESKTOP || join(work, 'Desktop'));
  if (!process.env.ORGALPHA_TEST_DESKTOP) run('/usr/bin/python3', ['-B', 'tools/pack.py', work, 'Desktop']);
  const build = (version, dir) => run(process.execPath, ['tools/mac.mjs', '--desktop', desktop, '--out', join(work, dir),
    '--version', version, '--module-cache', cache]);
  const archive = join(work, `Mac/Orgalpha-${releaseBuild}-macOS-arm64.zip`);
  const current = join(work, '安装', application);
  const candidate = join(work, '更新', application);
  const contents = join(current, 'Contents');
  const entry = join(contents, 'MacOS/Orgalpha');
  const node = join(contents, 'Helpers/node');
  const resources = join(contents, 'Resources/Desktop');
  const session = join(resources, 'scripts/orgalpha-mac-session.mjs');
  const invoke = (args, expected) => JSON.parse(run(node, [session, ...args], expected));
  const log = build(releaseBuild, 'Mac');
  run('/usr/bin/ditto', ['-x', '-k', archive, dirname(current)]);
  const initial = inspect(current);
  const original = join(work, 'Mac', application);

  await t.test('解压包与应用摘要相符，内置 Node 和签名有效', () => {
    assert.equal(initial.build, releaseBuild);
    assert.equal(initial.team, '');
    assert.deepEqual(initial, inspect(original));
    assert.ok(log.includes(initial.sha256) && log.includes(sha256(readFileSync(archive))));
    const plist = JSON.parse(run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(contents, 'Info.plist')]));
    assert.equal(plist.CFBundleIdentifier, identifier);
    assert.equal(plist.CFBundleVersion, releaseBuild);
    assert.equal(plist.CFBundleShortVersionString, releaseVersion);
    assert.equal(plist.CFBundleDisplayName + '.app', application);
    assert.equal(plist.OrgalphaProtocol, '2.0');
    assert.equal(plist.OrgalphaUpdateMode, 'manual');
    assert.equal(plist.CFBundleExecutable, 'Orgalpha');
    assert.equal(plist.CFBundleIconFile, 'Orgalpha.icns');
    assert.equal(readFileSync(join(contents, 'Resources/Orgalpha.icns')).subarray(0, 4).toString(), 'icns');
    assert.equal(sha256(readFileSync(node)), nodeHash);
    assert.equal(run(node, ['--version']).trim(), 'v24.24.0');
    assert.equal(run(node, [join(resources, 'scripts/orgalpha-mcp.mjs'), '--version']).trim(), releaseBuild);
    assert.equal(existsSync(join(contents, 'Resources/LICENSE')), true);
  });

  await t.test('手动版无公钥和更新脚本，在线安装入口拒绝执行', () => {
    assert.equal(updatePublicKey, null);
    const scripts = readdirSync(join(resources, 'scripts'));
    assert.equal(scripts.some(path => /^orgalpha-(?:online|update-|sign-)/u.test(path)), false);
    assert.equal(initial.updateMode, 'manual');
    for (const name of ['online', 'sign-update', 'update-package']) {
      assert.equal(existsSync(join(resources, 'scripts', 'orgalpha-' + name + '.mjs')), false);
    }
    assert.deepEqual(invoke(['--install-online', nextBuild], 1), {state: 'error', reason: 'upgrade'});
  });

  await t.test('忽略共用配置，拒绝其他企业，企业甲授权仅写入专属目录', () => {
    const foreign = {centerUrl: 'https://center.example.invalid/orgbravo/v2/', token: token()};
    save(legacy, foreign);
    const before = sha256(readFileSync(legacy));
    assert.match(run(entry, ['--check']), /尚未配置企业甲设备/u);
    save(profile, foreign);
    assert.deepEqual(invoke(['--import', profile], 1), {state: 'error', reason: 'import'});
    assert.equal(existsSync(device), false);
    save(profile, {centerUrl: 'https://center.example.invalid/orgalpha/v2/', token: token()});
    assert.deepEqual(invoke(['--import', profile]), {state: 'imported'});
    assert.equal(lstatSync(device).mode & 0o777, 0o600);
    assert.equal(lstatSync(dirname(device)).mode & 0o777, 0o700);
    assert.equal(sha256(readFileSync(legacy)), before);
    save(device, foreign);
    assert.match(run(entry, ['--check'], 1), /设备配置无效/u);
  });

  const offline = {centerUrl: 'http://127.0.0.1:1', token: token(), port: 0};
  save(device, offline);
  await t.test('原生启动真实本机服务，仅复用同一设备，退出时释放端口', async () => {
    const owner = launch(env, entry, ['--background', '--diagnose']);
    try {
      const line = await owner.line();
      assert.match(line, /^后台服务已就绪 \d+ http:\/\/127\.0\.0\.1:\d+$/u);
      const origin = line.split(' ').at(-1);
      const page = await fetch(origin, {signal: AbortSignal.timeout(4000)});
      assert.equal(page.status, 200);
      assert.match(await page.text(), /企业甲/u);
      const port = Number(new URL(origin).port);
      save(device, {...offline, port});
      assert.match(run(entry, ['--check']), /已核实本机已有的企业甲服务/u);
      save(device, {...offline, token: token(), port});
      assert.match(run(entry, ['--check'], 1), /端口已被占用/u);
      save(device, {...offline, port});
    } finally { await owner.close(); }
    assert.match(run(entry, ['--check']), /已启动并关闭本次创建的企业甲服务/u);
    assert.equal(existsSync(join(dirname(device), 'orgalpha-client')), true);
    assert.equal(existsSync(join(dirname(legacy), 'orgalpha-client')), false);
    assert.equal(existsSync(join(dirname(device), 'mac-updates')), false);
  });

  await t.test('菜单仅查询当前看板，中心离线时正确显示告警', async () => {
    const menu = launch(env, node, [session, '--menu']);
    try {
      assert.equal(JSON.parse(await menu.line()).state, 'owner');
      menu.send('+!?I');
      assert.deepEqual(JSON.parse(await menu.line()), {issue: 'center', pending: 0, unread: 0, risks: 0});
    } finally { await menu.close(); }
  });

  await t.test('菜单连接真实回环中心，设备授权撤销后显示授权异常', async () => {
    const core = createOrgalphaCore({socketPath: join(work, 'offline.sock')});
    const ocean = createOcean({get: core.get, readAccounts: core.readAccounts});
    const devices = [{id: 'mac-test', tokenHash: sha256(offline.token), accountIds: []}];
    const center = await startCenter({directory: join(work, '中心'), devices, ocean, collectionAccountIds: ['9007199254740993001']});
    try {
      save(device, {...offline, centerUrl: center.url});
      const menu = launch(env, node, [session, '--menu']);
      try {
        assert.equal(JSON.parse(await menu.line()).state, 'owner');
        menu.send('?');
        assert.equal(JSON.parse(await menu.line()).issue, 'ok');
        center.replaceDevices([]);
        menu.send('?');
        assert.equal(JSON.parse(await menu.line()).issue, 'credential');
      } finally { await menu.close(); }
    } finally {
      await center.close();
      save(device, offline);
    }
  });

  const newer = build(nextBuild, '更新');
  const {sha256: digest} = inspect(candidate);
  assert.ok(newer.includes(digest));
  await t.test('拒绝错误摘要、同版和其他企业的有效本地签名应用', () => {
    const reject = {state: 'error', reason: 'upgrade'};
    assert.deepEqual(invoke(['--check-update', candidate, '0'.repeat(64)], 1), reject);
    assert.deepEqual(invoke(['--check-update', original, initial.sha256], 1), reject);
    const foreign = join(work, '其他应用.app');
    cpSync(candidate, foreign, {recursive: true});
    const plist = join(foreign, 'Contents/Info.plist');
    writeFileSync(plist, readFileSync(plist, 'utf8').replace(identifier, 'net.example.other'));
    run('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', foreign]);
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', foreign]);
    assert.throws(() => inspect(foreign), /应用标识/u);
    assert.deepEqual(inspect(current), initial);
  });

  await t.test('本地校验、替换、回退均保留设备，新版启动失败时恢复原包', () => {
    const before = sha256(readFileSync(device));
    assert.deepEqual(invoke(['--check-update', candidate, digest]), {state: 'available', build: nextBuild, sha256: digest});
    assert.deepEqual(invoke(['--install', candidate, digest]), {state: 'updated', build: nextBuild});
    assert.equal(inspect(current).sha256, digest);
    assert.deepEqual(invoke(['--rollback']), {state: 'updated', build: releaseBuild});
    assert.deepEqual(inspect(current), initial);
    assert.equal(sha256(readFileSync(device)), before);
    save(device, {});
    assert.deepEqual(invoke(['--install', candidate, digest], 1), {state: 'error', reason: 'upgrade'});
    assert.deepEqual(inspect(current), initial);
  });
});
