import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {appendFileSync, cpSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {homedir, machine, tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';

const company = 'orgbravo';
const name = '企业乙';
const native = process.platform === 'win32';
const profileId = '投手 甲';
const load = (app, path) => import(pathToFileURL(join(app, path)));
const binary = app => join(dirname(app), name + '投放工作台.exe');
const identity = config => ({...config, gptSource: 'local'});
const buildInfo = app => load(app, 'src/orgbravo/client-config.mjs');
const launcher = app => load(app, 'scripts/orgbravo-windows.mjs');

function check(label, detail) {
  const line = [new Date().toISOString(), label, detail ?? ''].join(' ');
  console.log(line);
  const log = process.env.ORGBRAVO_QA_LOG;
  if (log) appendFileSync(log, line + '\n');
}

function stageDemo(demo, app, home) {
  const root = join(home, '离线中心', 'app');
  cpSync(join(demo, 'src'), join(root, 'src'), {recursive: true, filter(path) {
    const info = lstatSync(path);
    return info.isDirectory() || info.isFile() && path.endsWith('.mjs');
  }});
  for (const file of ['scripts/orgbravo-demo-data.mjs', 'src/personal/storage.mjs']) {
    cpSync(join(file.startsWith('scripts/') ? demo : app, file), join(root, file));
  }
  cpSync(binary(app), binary(root));
  return root;
}

function localFetch(origin, path, body) {
  assert.equal(new URL(origin).hostname, '127.0.0.1');
  return fetch(origin + path, {method: body ? 'POST' : 'GET', redirect: 'error',
    signal: AbortSignal.timeout(90000), headers: {connection: 'close',
      ...(path.startsWith('/api/') && {origin, 'x-orgbravo': '2.0', 'content-type': 'application/json'}),
      ...(path === '/api/state' && {'x-orgbravo-detail': 'summary'})}, body: JSON.stringify(body)});
}

async function request(origin, path, body) {
  const res = await localFetch(origin, path, body);
  const result = await res.json();
  assert.equal(res.status, 200, path + ' ' + result.error);
  return result;
}

async function checkLogin(origin, cancel) {
  const status = await request(origin, '/api/gpt');
  assert.equal(status.connected, false);
  assert.deepEqual(status.models, []);
  assert.ok(!status.pending && !status.url);
  const {url} = await request(origin, '/api/gpt/login', {});
  const login = new URL(url);
  assert.equal(login.protocol, 'https:');
  assert.equal(login.searchParams.has('login_hint'), false);
  const callback = new URL(login.searchParams.get('redirect_uri'));
  assert.equal(callback.hostname, '127.0.0.1');
  if (cancel) {
    assert.equal((await request(origin, '/api/gpt/logout', {})).ok, true);
    check('personal GPT login start and cancel', login.hostname);
  }
  return Number(callback.port);
}

async function listen(port) {
  const server = createServer();
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const bound = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return bound;
}

async function released(port) {
  for (let round = 0; ; round++) {
    try { return await listen(port); }
    catch (error) {
      if (error.code !== 'EADDRINUSE' || round >= 100) throw error;
      await wait(100);
    }
  }
}

async function interrupt(app, config, work) {
  const {clientBuild, inspectClient} = await buildInfo(app);
  const child = spawn(native ? binary(app) : process.execPath, native ? ['--no-browser'] : [import.meta.filename, app],
    {cwd: homedir(), windowsHide: true, stdio: 'ignore'});
  const done = once(child, 'exit');
  let callback;
  try {
    await once(child, 'spawn');
    const deadline = Date.now() + 120000;
    let url;
    while (child.exitCode == null && child.signalCode == null && Date.now() < deadline) {
      const current = await inspectClient(identity(config));
      if (current?.build === clientBuild && current.url) { url = current.url; break; }
      await wait(100);
    }
    assert.ok(url, clientBuild + ' 未在原端口启动同一设备和档案');
    await work(url);
    callback = await checkLogin(url, false);
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
  } finally {
    if (child.pid && child.exitCode == null && child.signalCode == null) child.kill('SIGKILL');
    await done;
    await released(config.port);
    if (callback) await released(callback);
  }
  check('interrupted and released workbench and login ports', clientBuild);
}

async function device(app, config, args) {
  if (native) {
    const result = spawnSync(binary(app), args, {cwd: homedir(), windowsHide: true, encoding: 'utf8', timeout: 120000});
    assert.equal(result.status, 0, args[0] + ' 执行失败');
    assert.ok(!result.stdout.includes(config.token) && !result.stderr.includes(config.token));
  } else {
    const {deviceCommand} = await load(app, 'scripts/orgbravo-win-import.mjs');
    assert.equal((await deviceCommand(args)).state, 'configured');
  }
  const actual = (await buildInfo(app)).readClientConfig();
  assert.ok(actual.centerUrl === config.centerUrl && actual.token === config.token, '设备凭据发生变化');
  assert.equal(actual.profileId, args[1] ?? null);
}

async function history(app, config) {
  const {openPrivateDb} = await load(app, 'src/runtime/private-db.mjs');
  const {readLearningLog} = await load(app, 'src/orgbravo/learning-store.mjs');
  const {deviceScope, centerConnection} = await buildInfo(app);
  const scope = deviceScope(centerConnection(config.centerUrl, config.token), 'learning');
  const db = openPrivateDb(config.directory, 'learning.sqlite', {readOnly: true});
  assert.ok(db, '未找到旧版历史库');
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    const rows = [...readLearningLog({db, scope, kinds: ['session', 'setting'], at: Number.MAX_SAFE_INTEGER})];
    assert.ok(rows.some(row => row.kind === 'session' && row.value.status === 'END'));
    return rows;
  } finally { db.close(); }
}

async function setting(origin, roomId, before, change) {
  const find = view => view.settings.find(row => row.roomId === roomId);
  const row = find(await request(origin, '/api/learning', {action: 'overview'}));
  assert.equal(row?.history, before);
  if (!change) return;
  const result = await request(origin, '/api/learning', {action: 'settings', roomId, history: !before,
    roomToken: row.roomToken, updatedAt: row.updatedAt});
  assert.equal(find(result)?.history, !before);
}

async function workbench(url, version, bound) {
  const page = await (await localFetch(url, '/')).text();
  assert.ok(page.includes('<title>企业乙 ' + version + ' 投放工作台 · Windows</title>'));
  for (const file of ['app.js', 'style.css', 'learning.js', 'maintenance.js']) {
    const res = await localFetch(url, '/' + file);
    assert.equal(res.status, 200);
    assert.ok((await res.text()).length > 100);
  }
  check('workbench assets');
  const live = await request(url, '/api/state');
  assert.ok(live.rooms.some(row => row.status === 'LIVING'));
  assert.equal(live.health.desktop.inspection === true, bound);
  check('authorized rooms', live.rooms.length);
}

function mcp(app, build, checkTools) {
  const input = [{id: 1, method: 'initialize', params: {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'windows-test', version: '1'}}},
    {method: 'notifications/initialized'}, {id: 2, method: 'tools/list', params: {}}];
  const child = spawnSync(process.execPath, [join(app, 'scripts/orgbravo-mcp.mjs')], {encoding: 'utf8',
    input: input.map(row => JSON.stringify({jsonrpc: '2.0', ...row}) + '\n').join(''), timeout: 120000});
  assert.equal(child.status, 0, child.stderr);
  const replies = child.stdout.trim().split('\n').map(line => JSON.parse(line));
  const {tools} = replies[1].result;
  assert.equal(replies[0].result.serverInfo.version, build);
  assert.equal(tools.length, 17);
  checkTools(replies[0].result.serverInfo, tools, build);
  check('MCP tools', tools.length);
}

async function exercise({app, demo, legacy, baseline, home, resources, checkTools}) {
  const {clientBuild, clientVersion, clientProtocol, inspectClient, readClientConfig, productionCenter} = await buildInfo(app);
  const {releaseBuild, releaseVersion} = await load(demo, 'src/orgbravo/version.mjs');
  assert.equal(clientBuild, baseline ? '3.88.5' : releaseBuild);
  assert.equal(clientVersion, baseline ? '3.88' : releaseVersion);
  assert.equal(clientProtocol, '2.0');
  assert.equal(readClientConfig().token, undefined);
  if (native) {
    const {privateDirectory} = await load(app, 'src/runtime/private-db.mjs');
    assert.throws(() => privateDirectory(home), /当前系统用户独占/);
    check('reject inherited directory permissions');
  }
  const previous = legacy && await buildInfo(legacy);
  const from = previous?.clientBuild;
  if (baseline) assert.equal(from, '3.88.0');
  const migration = from === '3.88.0' || from === '3.88.5';
  if (legacy) {
    assert.notEqual(from, clientBuild);
    assert.equal(previous.clientProtocol, clientProtocol);
    if (migration) assert.ok(clientBuild.startsWith('3.88.') && Number(from.split('.')[2]) < Number(clientBuild.split('.')[2]));
    else assert.ok(['2.2.1', '2.3.0', '2.4.0', '2.5.0', '2.6.0', '2.6.1', '2.7.0', '2.8.0', '3.1.0', '3.2.0', '3.3.0',
      '3.3.1', '3.5.0', '3.5.1', '3.80.0', '3.81.0', '3.82.0', '3.83.0', '3.83.1', '3.84.0', '3.84.1', '3.85.0',
      '3.85.1', '3.86.0', '3.87.0'].includes(from));
  }
  const {launch} = await launcher(app);
  const {deviceCommand} = await load(app, 'scripts/orgbravo-win-import.mjs');
  const install = migration ? (await load(legacy, 'scripts/orgbravo-win-import.mjs')).deviceCommand : deviceCommand;
  const issued = join(home, '我的设备 (1).json');
  const token = randomBytes(32).toString('base64url');
  const signed = JSON.stringify({centerUrl: productionCenter, token});
  writeFileSync(issued, signed, {mode: 0o600});
  assert.equal((await install(['--config', issued])).state, 'imported');
  assert.equal((await deviceCommand(['--config', issued])).state, 'unchanged');
  const config = readClientConfig();
  assert.ok(config.token === token && config.gptSource === 'local');
  if (!baseline) await device(app, config, ['--bind-profile', profileId]);
  check('personal device import');

  const offline = stageDemo(demo, app, home);
  const {demoAccounts, demoAnchorLabels, startDemoSources} = await load(offline, 'scripts/orgbravo-demo-data.mjs');
  const {startCenter} = await load(offline, 'src/orgbravo/server.mjs');
  const source = await startDemoSources({now: Date.now, standalone: true, openedAt: Date.now() - 1800000});
  resources.defer(source.close);
  const accountIds = demoAccounts.map(account => account.accountId);
  const roomId = demoAccounts[0].host.roomId;
  const devices = [{id: 'win-test', tokenHash: createHash('sha256').update(token).digest('hex'), accountIds}];
  const center = await startCenter({directory: join(home, 'center'), host: '127.0.0.1', port: 0, devices,
    detailDirectory: join(home, 'detail'), now: Date.now, ocean: source.ocean, anchorLabels: demoAnchorLabels,
    adminDeviceIds: ['win-test'],
    orders: source.orders, orderNames: demoAnchorLabels,
    collectionAccountIds: accountIds, intervalMs: 3600000});
  resources.defer(center.close);
  await center.center.tick();
  check('isolated center and SQLite');
  const local = join(dirname(config.directory), 'client.json');
  const original = JSON.stringify({centerUrl: center.url, token, gptSource: company, port: await listen(0),
    profileId: baseline ? profileId : readClientConfig().profileId});
  writeFileSync(local, original);
  const saved = readClientConfig();
  assert.equal(saved.profileId, profileId);
  assert.ok(saved.token === token);
  const unchanged = () => {
    assert.ok(readFileSync(local, 'utf8') === original, '本机配置发生变化');
    assert.ok(readFileSync(issued, 'utf8') === signed, '签发配置发生变化');
  };
  const origin = 'http://127.0.0.1:' + saved.port;
  let oldRows;
  if (legacy) {
    const occupied = async url => {
      assert.deepEqual(await inspectClient(identity(saved)), {build: from, url: null});
      await assert.rejects(launch(saved), /端口已占用/u);
      const page = await (await localFetch(url, '/')).text();
      assert.ok(page.includes((previous.clientVersion ?? from) + ' 投放工作台 · Windows'));
      unchanged();
    };
    if (migration) {
      await interrupt(legacy, saved, async url => {
        await occupied(url);
        await setting(url, roomId, false, true);
      });
      oldRows = await history(legacy, previous.readClientConfig());
      assert.deepEqual(await history(app, saved), oldRows);
      check('old process conflict, profile and SQLite history', from + ' → ' + clientBuild);
    } else {
      const prior = await (await launcher(legacy)).launch(saved);
      try { await occupied(prior.url); } finally { await prior.close(); }
    }
  }

  const client = await launch(readClientConfig());
  try {
    assert.equal(client.url, origin);
    unchanged();
    if (legacy) check(from + ' configuration and port preserved');
    await workbench(origin, clientVersion, true);
    if (migration) await setting(origin, roomId, true, true);
    await checkLogin(origin, true);
    assert.equal((await launch(readClientConfig())).url, origin);
    check('duplicate launch');
    mcp(app, clientBuild, checkTools);
  } finally { await client.close(); }

  if (native || migration) {
    await interrupt(app, saved, async url => {
      await workbench(url, clientVersion, true);
      if (migration) await setting(url, roomId, false, false);
    });
    unchanged();
    if (native) check('native EXE start', clientBuild);
  }
  if (migration) {
    const latest = await history(app, saved);
    assert.deepEqual(latest.filter(row => row.kind === 'setting').map(row => row.value.history), [true, false]);
    const earlier = oldRows.filter(row => row.kind === 'session');
    assert.deepEqual(latest.filter(row => row.kind === 'session').slice(0, earlier.length), earlier);
    assert.deepEqual(await history(legacy, previous.readClientConfig()), latest);
    const rollback = await (await launcher(legacy)).launch(previous.readClientConfig());
    try {
      assert.equal(rollback.url, origin);
      await setting(origin, roomId, false, false);
      await checkLogin(origin, true);
    } finally { await rollback.close(); }
    const restart = await launch(readClientConfig());
    try {
      assert.equal(restart.url, origin);
      await setting(origin, roomId, false, false);
      await checkLogin(origin, true);
    } finally { await restart.close(); }
    unchanged();
    assert.deepEqual((await history(app, readClientConfig())).filter(row => row.kind === 'setting'),
      latest.filter(row => row.kind === 'setting'));
    check('rollback and restart preserved latest history and device', from + ' → ' + clientBuild);
  }
  if (!baseline) {
    await device(app, saved, ['--unbind-profile']);
    const unbound = await launch(readClientConfig());
    try { await workbench(unbound.url, clientVersion, false); } finally { await unbound.close(); }
    assert.ok(readFileSync(issued, 'utf8') === signed);
    check('browser profile bind, restart and unbind');
  }
}

export async function runWindowsAcceptance(checkTools) {
  const {positionals, values} = parseArgs({allowPositionals: true, options: {
    'require-native': {type: 'boolean'}, baseline: {type: 'boolean'},
  }});
  if (native || values['require-native']) {
    assert.ok(native && process.arch === 'x64' && /^(?:x86_64|amd64|x64)$/iu.test(machine()), '原生验收必须使用 Windows x64');
  }
  assert.ok(positionals.length === 2 || positionals.length === 3, '请提供 Windows app、演示源码和可选的旧版 app 路径');
  const [app, demo, legacy] = positionals.map(path => resolve(path));
  const home = realpathSync(mkdtempSync(join(tmpdir(), '企业乙 测试-')));
  const resources = new AsyncDisposableStack();
  resources.defer(() => rmSync(home, {recursive: true, force: true, maxRetries: 5}));
  try {
    process.env.USERPROFILE = process.env.HOME = home;
    for (const key of Object.keys(process.env)) {
      if (/^(?:AI_OCEAN_|NODE_OPTIONS$|NODE_PATH$)/iu.test(key)) delete process.env[key];
    }
    assert.equal(homedir(), home);
    check('runtime', [process.platform, process.arch, process.version]);
    await exercise({app, demo, legacy, home, resources, baseline: values.baseline, checkTools});
  } finally { await resources.disposeAsync(); }
  check(native ? 'Windows x64 NATIVE PASS' : 'COMPATIBILITY PASS · 未执行 Windows x64 原生验收');
}

if (import.meta.main) {
  const app = resolve(process.argv[2]);
  const {centerConnection, readClientConfig} = await buildInfo(app);
  const config = readClientConfig();
  assert.ok(centerConnection(config.centerUrl, config.token)?.loopback);
  await (await launcher(app)).launch(config);
}
