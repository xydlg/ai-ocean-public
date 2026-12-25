import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {homedir} from 'node:os';
import {test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {specification} from '../scripts/orgalpha-mac-build.mjs';
import {desktopFiles, readSources, writeRelease} from '../scripts/orgalpha-release-files.mjs';
import {buildOrder, inspect} from '../scripts/orgalpha-upgrade.mjs';
import {menuStatus} from '../scripts/orgalpha-mac-session.mjs';
import {inspectClient, localClientPort} from '../src/orgalpha/client-config.mjs';
import {legacyClientStatus} from '../src/orgalpha/update-idle.mjs';
import {releaseBuild, releaseVersion} from '../src/orgalpha/version.mjs';
import manifest from '../tools/inputs.json' with {type: 'json'};
import {testOutput} from './test-output.mjs';

const project = resolve(import.meta.dirname, '..');
const outputs = resolve(project, '../../outputs');
const stage = join(testOutput, 'release');
const go = process.env.ORGALPHA_BUILD_GO || join(homedir(), '.local/share/ai-ocean/releases/desktop-build-go1.27.5/go/bin/go');
const oldHashes = {
  'macOS-arm64': 'c5bdb07de7032308afa14114331ef316dfae74aeec60705fe82d1df66c0aa293',
  'Windows-x64': 'a25039cee0618fd63567ca9ef85a257a84f6c6372ff536647fde680f5d95b4aa',
};
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex');
function load(root, subpath, build) {
  const url = pathToFileURL(join(root, subpath));
  if (build) url.searchParams.set('build', build);
  return import(url);
}
const token = () => randomBytes(32).toString('base64url');
const save = (path, data) => writeFileSync(path, JSON.stringify(data), {mode: 0o600});

function isolated(t) {
  mkdirSync(stage, {recursive: true, mode: 0o700});
  const work = mkdtempSync(join(stage, 'upgrade-'));
  const home = join(work, '隔离用户');
  mkdirSync(home, {mode: 0o700});
  const original = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (original === undefined) delete process.env.HOME;
    else process.env.HOME = original;
    rmSync(work, {recursive: true, force: true});
  });
  assert.equal(homedir(), home);
  const env = {HOME: home, TMPDIR: home, CFFIXED_USER_HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin'};
  function run(file, args, status = 0) {
    const result = spawnSync(file, args, {cwd: project, env, encoding: 'utf8', timeout: 720_000});
    assert.equal(result.status, status, result.error?.message || result.stderr || result.stdout);
    return (result.stdout || result.stderr).trim();
  }
  function legacy(platform) {
    const zip = join(outputs, '企业甲投放工作台-2.2.1-正式版', 'Orgalpha-2.2.1-' + platform + '.zip');
    assert.equal(digest(zip), oldHashes[platform]);
    const directory = join(work, '旧版');
    run('/usr/bin/ditto', ['-x', '-k', zip, directory]);
    return directory;
  }
  return {work, home, run, legacy};
}

test('版本排序及构建范围仅允许已发行的企业甲旧版和 3.88 系列', () => {
  const builds = ['2.2.1', '2.7.0', '2.7.1', '2.7.9999', '2.8.0', '2.8.1', '2.8.9', '2.8.10', '2.8.9999',
    '3.1.0', '3.1.9999', '3.2.0', '3.2.9999', '3.3.0', '3.3.1', '3.3.9999', '3.5.0', '3.5.1', '3.5.9999',
    '3.80.0', '3.80.9999', '3.81.0', '3.81.1', '3.81.9', '3.81.10', '3.81.9999', '3.82.0', '3.82.1', '3.82.9', '3.82.10', '3.82.9999', '3.83.0', '3.83.1', '3.83.9', '3.83.10', '3.83.9999',
    '3.84.0', '3.84.1', '3.84.9', '3.84.10', '3.84.9999', '3.85.0', '3.85.1', '3.85.9', '3.85.10', '3.85.9999',
    '3.86.0', '3.86.1', '3.86.9', '3.86.10', '3.86.9999',
    '3.87.0', '3.87.1', '3.87.9', '3.87.10', '3.87.9999',
    '3.88.0', '3.88.1', '3.88.5', '3.88.6', '3.88.9', '3.88.10', '3.88.9999'];
  for (let i = 1; i < builds.length; i++) assert.ok(buildOrder(builds[i]) > buildOrder(builds[i - 1]));
  const options = ['--desktop', 'Desktop', '--out', 'Mac'];
  assert.equal(releaseVersion, '3.88');
  assert.equal(releaseBuild, '3.88.6');
  assert.equal(specification(options).build, releaseBuild);
  for (const bad of ['2.2.0', '2.2.2', '2.6.1', '2.8', '2.8.00', '2.8.01', '2.8.10000', '2.8.1-beta', '2.9.0',
    '3.0.0', '3.2.00', '3.2.10000', '3.3.00', '3.3.10000', '3.4.0', '3.5.00', '3.5.10000', '3.6.0', '3.8.0',
    '3.80.00', '3.80.10000', '3.81', '3.81.00', '3.81.01', '3.81.10000', '3.81.1-beta', '3.82.00', '3.82.01', '3.82.10000', '3.82.1beta', '3.83.00', '3.83.01', '3.83.10000', '3.83.1beta',
    '3.84.00', '3.84.01', '3.84.10000', '3.84.1beta', '3.85.00', '3.85.01', '3.85.10000', '3.85.1beta',
    '3.86.00', '3.86.01', '3.86.10000', '3.86.1beta',
    '3.87.00', '3.87.01', '3.87.10000', '3.87.1beta',
    '3.88.00', '3.88.01', '3.88.10000', '3.88.1beta', '3.89.0']) {
    assert.throws(() => buildOrder(bad));
    assert.throws(() => specification([...options, '--version', bad]));
  }
  assert.throws(() => specification([...options, '--version', '2.2.1']));
});

async function macDesktop(work) {
  const contents = join(work, 'Contents');
  const desktop = join(contents, 'Resources/Desktop');
  mkdirSync(dirname(desktop), {recursive: true});
  await writeRelease(desktop, await desktopFiles(await readSources([])));
  const plist = join(contents, 'Info.plist');
  const options = ['--desktop', desktop, '--out', join(work, 'Mac')];
  return {desktop, plist, options};
}

test('企业甲 Mac 客户端读取 3.80 至 3.88 手动构建的版本，拒绝非规范或未发行版本', async t => {
  const {work, run} = isolated(t);
  const {desktop, plist, options} = await macDesktop(work);
  const config = 'src/orgalpha/client-config.mjs';
  const current = specification(options).plist;
  writeFileSync(plist, current);
  const launch = run(process.execPath, [join(desktop, 'scripts/orgalpha-release-launch.mjs'), '--version']);
  assert.deepEqual(JSON.parse(launch), {version: releaseVersion, build: releaseBuild, protocol: '2.0'});
  assert.equal(run(process.execPath, [join(desktop, 'scripts/orgalpha-mcp.mjs'), '--version']), releaseBuild);
  for (const build of ['3.80.0', '3.80.9999', '3.81.0', '3.81.9999', '3.82.0', '3.82.1', '3.82.9', '3.82.10', '3.82.9999', '3.83.0', '3.83.1', '3.83.9', '3.83.10', '3.83.9999',
    '3.84.0', '3.84.1', '3.84.9', '3.84.10', '3.84.9999', '3.85.0', '3.85.1', '3.85.9', '3.85.10', '3.85.9999',
    '3.86.0', '3.86.1', '3.86.9', '3.86.10', '3.86.9999',
    '3.87.0', '3.87.1', '3.87.9', '3.87.10', '3.87.9999',
    '3.88.0', '3.88.1', '3.88.9', '3.88.10', '3.88.9999']) {
    const spec = specification([...options, '--version', build]);
    assert.equal(spec.build, build);
    assert.match(spec.plist, /<key>OrgalphaUpdateMode<\/key><string>manual<\/string>/u);
    writeFileSync(plist, spec.plist);
    const api = await load(desktop, config, build);
    assert.equal(api.clientVersion, build.slice(0, build.lastIndexOf('.')));
    assert.equal(api.clientBuild, build);
    assert.equal(api.clientProtocol, '2.0');
  }
  for (const bad of ['3.80.00', '3.80.10000', '3.81.00', '3.81.01', '3.81.10000', '3.82.00', '3.82.01', '3.82.10000', '3.82.1beta', '3.83.00', '3.83.01', '3.83.10000', '3.83.1beta',
    '3.84.00', '3.84.01', '3.84.10000', '3.84.1beta', '3.85.00', '3.85.01', '3.85.10000', '3.85.1beta',
    '3.86.00', '3.86.01', '3.86.10000', '3.86.1beta',
    '3.87.00', '3.87.01', '3.87.10000', '3.87.1beta',
    '3.88.00', '3.88.01', '3.88.10000', '3.88.1beta', '3.89.0']) {
    writeFileSync(plist, current.replace(releaseBuild, bad));
    await assert.rejects(load(desktop, config, bad), /无法识别企业甲客户端构建版本/u);
  }
});

test('企业甲 3.88 识别同设备的 3.80.0 回环服务并拒绝复用', async t => {
  const {work, home} = isolated(t);
  const {desktop, plist, options} = await macDesktop(work);
  writeFileSync(plist, specification([...options, '--version', '3.80.0']).plist);
  const {startClient} = await load(desktop, 'src/orgalpha/client.mjs');
  const settings = {directory: join(home, 'data'), centerUrl: 'http://127.0.0.1:1', port: 0, token: token()};
  const service = await startClient(settings);
  try {
    const config = {...settings, port: Number(new URL(service.url).port)};
    assert.deepEqual(await inspectClient(config), {url: null, build: '3.80.0'});
    assert.equal(await inspectClient({...config, token: token()}), null);
  } finally { await service.close(); }
});

test('企业甲 3.88 桌面和中心分发白名单分别限定专家模块，生产中心与离线中心一致', async () => {
  const production = JSON.parse(readFileSync(join(project, '../profiles/production/orgalpha/files.json'), 'utf8'));
  const desktop = new Map(await desktopFiles(await readSources([])));
  const client = ['expert-reference', 'expert-scope', 'expert-use', 'expert-audit', 'expert-call', 'learning-session-cache'];
  for (const name of [...client, 'expert-catalog']) {
    const file = 'src/orgalpha/' + name + '.mjs';
    const onClient = client.includes(name);
    assert.equal(manifest.Desktop.filter(path => path === file).length, Number(onClient), file);
    assert.equal(desktop.has(file), onClient, file);
    for (const center of [manifest.Center, production]) {
      assert.equal(center.filter(path => path === file).length, Number(!onClient || name === 'expert-scope'), file);
    }
    await load(project, file);
  }
});

test('菜单及旧服务状态检查拒绝保留端口、远端与非规范地址', async () => {
  assert.equal(localClientPort('http://127.0.0.1:4329'), 4329);
  for (const origin of ['http://127.0.0.1:4328', 'http://127.0.0.1:4338', 'http://127.0.0.1:0',
    'http://127.0.0.1:04329', 'http://127.0.0.1:65536', 'http://127.0.0.1:4329/path', 'http://example.invalid']) {
    assert.equal(localClientPort(origin), null);
    assert.equal((await legacyClientStatus(origin)).unknown, true);
    assert.equal((await menuStatus(origin, new AbortController().signal)).issue, 'center');
  }
});

test('通用分发与设备离线分发逐文件相同，中心计算模块不进入桌面包', async t => {
  const {work, run} = isolated(t);
  run('/usr/bin/python3', ['-B', 'tools/pack.py', work]);
  const desktop = join(work, 'Desktop');
  const files = new Map(await desktopFiles(await readSources([])));
  const names = readdirSync(desktop, {recursive: true, withFileTypes: true}).filter(item => item.isFile());
  assert.equal(names.length, files.size);
  for (const [name, bytes] of files) assert.deepEqual(readFileSync(join(desktop, name)), bytes, name);
  for (const name of ['operator-catalog', 'operator-episodes', 'operator-sequences', 'operator-strategies', 'operator-window-ad']) {
    const file = 'src/orgalpha/' + name + '.mjs';
    assert.equal(files.has(file), false);
    assert.ok(existsSync(join(work, 'Center', file)));
  }
  for (const name of ['experience-reader', 'operator-reader', 'operator-sequence-reader', 'operator-model']) {
    assert.ok(files.has('src/orgalpha/' + name + '.mjs'));
  }
  assert.ok(existsSync(join(work, 'Demo/体验企业甲2.8.command')));
  const version = run(process.execPath, [join(desktop, 'scripts/orgalpha-release-launch.mjs'), '--version']);
  assert.deepEqual(JSON.parse(version), {version: releaseVersion, build: releaseBuild, protocol: '2.0'});
  await load(join(work, 'Center'), 'src/orgalpha/server.mjs');
  await load(join(work, 'Demo'), 'src/orgalpha/client.mjs');
  const file = join(desktop, 'src/orgalpha/web/index.html');
  writeFileSync(file, readFileSync(file, 'utf8').replace(releaseVersion, '2.2.1'));
  assert.match(run(process.execPath, ['tools/mac.mjs', desktop, join(work, 'bad')], 1), /不一致/u);
  assert.equal(existsSync(join(work, 'bad')), false);
});

async function device(desktop, home) {
  const config = await load(desktop, 'src/orgalpha/client-config.mjs');
  assert.equal(config.clientBuild, '2.2.1');
  const file = join(home, '.local/share/ai-ocean-public/orgalpha/2.0/client.json');
  assert.equal(config.clientRoot(), dirname(file));
  mkdirSync(dirname(file), {recursive: true, mode: 0o700});
  const settings = {centerUrl: 'http://127.0.0.1:1', token: token(), profileId: '专属档案', gptSource: 'local'};
  save(file, settings);
  assert.equal(config.readClientConfig().port, 4329);
  const {directory} = config.readClientConfig();
  mkdirSync(directory, {mode: 0o700});
  const scope = config.deviceScope(config.centerConnection(settings.centerUrl, settings.token), 'learning');
  const record = {accountId: '1', source: 'ad', scope: 'room', payments: 4};
  async function data(app, build, initialize) {
    const api = await load(app, 'src/orgalpha/client-config.mjs', build);
    assert.equal(api.clientBuild, build);
    assert.equal(api.clientProtocol, '2.0');
    assert.equal(api.defaultPort, 4329);
    assert.equal(api.clientRoot(), dirname(file));
    const current = api.readClientConfig();
    assert.equal(current.directory, directory);
    assert.equal(current.profileId, settings.profileId);
    assert.equal(api.deviceScope(api.centerConnection(current.centerUrl, current.token), 'learning'), scope);
    const {openPrivateDb} = await load(app, 'src/runtime/private-db.mjs', build);
    const {createLearningStore} = await load(app, 'src/orgalpha/learning-store.mjs', build);
    const db = openPrivateDb(directory, 'learning.sqlite');
    try {
      const book = createLearningStore({db, scope});
      if (initialize) book.transaction(() => book.append('account', '1', record, Date.now()));
      assert.deepEqual(book.get('account', '1'), record);
      const other = api.deviceScope(api.centerConnection(current.centerUrl, token()), 'learning');
      assert.equal(createLearningStore({db, scope: other}).get('account', '1'), null);
    } finally { db.close(); }
    return current;
  }
  await data(desktop, '2.2.1', true);
  save(file, {...settings, port: 0});
  return {file, settings, data};
}

test(`Windows 2.2.1 与 ${releaseBuild} 分目录解包，验证旧进程拒绝复用、设备与 SQLite 回退`, async t => {
  const {work, home, run, legacy} = isolated(t);
  const prior = join(legacy('Windows-x64'), '企业甲投放工作台 2.2.1/app');
  const zip = process.env.ORGALPHA_TEST_WINDOWS_ZIP || join(work, 'windows.zip');
  if (!process.env.ORGALPHA_TEST_WINDOWS_ZIP) {
    run('/usr/bin/python3', ['-B', 'tools/windows.py', '--node', process.execPath, '--go', go, '--output', zip]);
  }
  run('/usr/bin/ditto', ['-x', '-k', resolve(zip), join(work, '新版')]);
  const next = join(work, `新版/企业甲投放工作台 ${releaseBuild}/app`);
  const old = await load(prior, 'scripts/orgalpha-windows.mjs');
  const current = await load(next, 'scripts/orgalpha-windows.mjs');
  const api = await load(next, 'src/orgalpha/client-config.mjs');
  const {deviceCommand} = await load(next, 'scripts/orgalpha-win-import.mjs');
  const {settings, file, data} = await device(prior, home);
  const service = await old.launch(api.readClientConfig());
  try {
    const port = Number(new URL(service.url).port);
    save(file, {...settings, port});
    const config = api.readClientConfig();
    assert.deepEqual(await api.inspectClient(config), {url: null, build: '2.2.1'});
    assert.equal(await api.inspectClient({...config, token: token()}), null);
    assert.equal(await api.inspectClient({...config, profileId: null}), null);
    await assert.rejects(current.launch(config), /2\.2\.1.*退出/u);
    await assert.rejects(deviceCommand(['--unbind-profile']), /退出/u);
  } finally { await service.close(); }
  const before = digest(file);
  for (const [app, launcher, build, display] of [[next, current, releaseBuild, releaseVersion], [prior, old, '2.2.1', '2.2.1']]) {
    const config = await data(app, build);
    const running = await launcher.launch(config);
    try {
      assert.equal(running.url, service.url);
      assert.ok((await (await fetch(running.url)).text()).includes('企业甲 ' + display + ' 投放工作台 · Windows'));
    } finally { await running.close(); }
    assert.equal(digest(file), before);
  }
});

test('Mac 旧发行物使用新版升级器校验、替换和回退，拒绝倒装、摘要错误及损坏配置', async t => {
  const {work, home, run, legacy} = isolated(t);
  const current = join(legacy('macOS-arm64'), '企业甲投放工作台 2.2.app');
  const zip = process.env.ORGALPHA_TEST_MAC_ZIP || join(work, `Mac/Orgalpha-${releaseBuild}-macOS-arm64.zip`);
  if (!process.env.ORGALPHA_TEST_MAC_ZIP) {
    const cache = join(stage, 'cache');
    mkdirSync(cache, {mode: 0o700, recursive: true});
    run('/usr/bin/python3', ['-B', 'tools/pack.py', work, 'Desktop']);
    run(process.execPath, ['tools/mac.mjs', join(work, 'Desktop'), join(work, 'Mac'), '--module-cache', cache]);
  }
  run('/usr/bin/ditto', ['-x', '-k', resolve(zip), join(work, '候选')]);
  const candidate = join(work, `候选/企业甲投放工作台 ${releaseVersion}.app`);
  const desktop = app => join(app, 'Contents/Resources/Desktop');
  const node = app => join(app, 'Contents/Helpers/node');
  const before = inspect(current);
  const after = inspect(candidate);
  assert.equal(before.build, '2.2.1');
  assert.equal(after.build, releaseBuild);
  const cli = join(desktop(candidate), 'scripts/orgalpha-upgrade.mjs');
  const call = (args, code) => run(node(candidate), [cli, ...args], code);
  const legacySession = join(desktop(current), 'scripts/orgalpha-mac-session.mjs');
  assert.deepEqual(JSON.parse(run(node(current), [legacySession, '--check-update', candidate, after.sha256], 1)),
    {state: 'error', reason: 'upgrade'});
  const action = (flag, hash, code) => call([flag, '--current', current, '--candidate', candidate, '--sha256', hash], code);
  assert.match(call(['--check', '--current', candidate, '--candidate', current, '--sha256', before.sha256], 1), /更新的兼容版本/u);
  assert.match(action('--check', '0'.repeat(64), 1), /验证失败/u);
  assert.deepEqual(JSON.parse(action('--check', after.sha256)),
    {current: '2.2.1', available: releaseBuild, protocol: '2.0', sha256: after.sha256});
  const {settings, file, data} = await device(desktop(current), home);
  save(file, {...settings, port: 4328});
  assert.match(action('--install', after.sha256, 1), /已恢复原应用/u);
  assert.deepEqual(inspect(current), before);
  save(file, {...settings, port: 0});
  const hash = digest(file);
  assert.deepEqual(JSON.parse(action('--install', after.sha256)), {build: releaseBuild, previous: '2.2.1'});
  assert.deepEqual(inspect(current), after);
  assert.equal(digest(file), hash);
  await data(desktop(current), releaseBuild);
  const version = app => run(node(app), [join(desktop(app), 'scripts/orgalpha-release-launch.mjs'), '--version']);
  assert.equal(JSON.parse(version(current)).build, releaseBuild);
  const session = join(desktop(current), 'scripts/orgalpha-mac-session.mjs');
  assert.deepEqual(JSON.parse(run(node(current), [session, '--rollback'])), {state: 'updated', build: '2.2.1'});
  assert.deepEqual(inspect(current), before);
  assert.equal(JSON.parse(version(current)).build, '2.2.1');
  assert.equal(digest(file), hash);
  await data(desktop(current), '2.2.1');
  assert.match(call(['--rollback', '--current', current], 1), /回退副本/u);
});
