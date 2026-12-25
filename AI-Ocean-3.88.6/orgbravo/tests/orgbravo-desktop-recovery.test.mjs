import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {once} from 'node:events';
import {chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync,
  rmSync, statSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {createRequire} from 'node:module';
import {createServer as portServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {acquireSqliteOwner} from '../src/dashboard/dashboard-owner.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {projectListAddress} from '../src/orgbravo/desktop-address.mjs';
import {createDeskOperations} from '../src/orgbravo/desk-ops.mjs';
import {createDesktopBrowser, desktopBrowserDiagnostic} from '../src/orgbravo/desktop-browser.mjs';
import {desktopRecovery} from '../src/orgbravo/desktop-recovery.mjs';

const sandbox = process.env.OCEANENGINE_TEST_PROJECT_DIR;
const offline = sandbox && process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH;
const profileId = '合成档案-49', accountId = '91000000000000000301', projectId = '91000000000000000302';
const requestId = '99321876543210987', roomId = '91000000000000000303';
const day = beijingDay(Date.now());
const signal = new AbortController().signal;
const recheck = async active => active.throwIfAborted();
const input = {accountId, edition: 'standard', projectId, id: projectId, day, signal, recheck};
const digest = text => createHash('sha256').update(text).digest('hex');
const browserURL = new URL('../src/orgbravo/desktop-browser.mjs', import.meta.url).href;

function local(t) {
  const root = mkdtempSync(join(tmpdir(), 'td-recovery-'));
  const {PATH, CODEX_HOME} = process.env;
  const dataDirectory = join(root, 'client');
  mkdirSync(dataDirectory, {mode: 0o700});
  process.env.CODEX_HOME = root;
  process.env.PATH = root;
  const slots = join(root, 'oceanengine-ad-monitor-public', 'orgbravo-browser');
  const locks = join(slots, '..', 'ego-spaces');
  const clients = [];
  function client(profile, directory) {
    const desktop = createDesktopBrowser({now: Date.now, profileId: profile, dataDirectory: directory});
    clients.push(desktop);
    return desktop;
  }
  t.after(async () => {
    await Promise.all(clients.map(browser => browser.close()));
    process.env.CODEX_HOME = CODEX_HOME;
    process.env.PATH = PATH;
    rmSync(root, {recursive: true, force: true});
  });
  return {root, dataDirectory, slots, locks, client, desktop: client(profileId, dataDirectory)};
}

function diagnostic(stage) {
  return error => {
    const value = desktopBrowserDiagnostic(error);
    assert.equal(value?.stage, stage, error.message);
    assert.deepEqual(Object.keys(value).sort(), ['message', 'stage']);
    assert.equal(error.status, 503);
    assert.equal(value.message, error.message);
    for (const part of [profileId, accountId, projectId, requestId, 'https:', '私有信息', tmpdir()]) {
      assert.equal(JSON.stringify(value).includes(part), false);
    }
    return true;
  };
}

test('只读诊断按户核验权限，缺失证明、非私有目录和陌生链接均阻断浏览器', {
  skip: !sandbox && '仅在隔离环境运行',
}, async t => {
  const {root, dataDirectory, slots, desktop} = local(t);
  const foreign = join(root, 'foreign');
  const folder = join(dataDirectory, 'desktop-recovery');
  mkdirSync(foreign, {mode: 0o700});
  assert.equal(await desktop.diagnose(input), null);
  assert.deepEqual(readdirSync(dataDirectory), []);
  assert.equal(existsSync(slots), false);
  assert.equal(desktopBrowserDiagnostic({stage: '账号不符', message: '私有信息'}), null);
  await assert.rejects(desktop.diagnose({...input, recheck: async () => false}), {status: 403});
  symlinkSync(foreign, folder);
  await assert.rejects(desktop.inspect(input), diagnostic('工作区待核'));
  assert.deepEqual(readdirSync(foreign), []);
  unlinkSync(folder);
  mkdirSync(folder, {mode: 0o700});
  chmodSync(folder, 0o755);
  await assert.rejects(desktop.inspect(input), diagnostic('工作区待核'));
  chmodSync(folder, 0o700);
  const journal = desktopRecovery({dataDirectory, slots, profileId, accountId, create: false});
  journal.start(process.pid, {spaceName: '企业乙只读核对 · 12345678-1234-4234-8234-123456789012'}, input);
  const before = readFileSync(journal.path + '.json');
  await assert.rejects(desktop.inspect(input), diagnostic('工作区待核'));
  assert.equal((await desktop.diagnose(input)).stage, '工作区待核');
  assert.deepEqual(readFileSync(journal.path + '.json'), before);
  assert.equal(await desktop.diagnose({...input, accountId: accountId + '1'}), null);
  assert.equal(desktop.stats().running, 0);
});

async function chromiumDirectory(endpoint, dbPath, playwright) {
  const {createRequire} = await import('node:module');
  const {DatabaseSync} = await import('node:sqlite');
  const {chromium} = createRequire(import.meta.url)(playwright);
  const db = new DatabaseSync(dbPath);
  const browser = await chromium.connectOverCDP(endpoint);
  const [context] = browser.contexts();
  const target = async page => {
    const session = await context.newCDPSession(page);
    try { return (await session.send('Target.getTargetInfo')).targetInfo.targetId; }
    finally { await session.detach(); }
  };
  const listTaskSpaces = () => db.prepare('SELECT * FROM spaces ORDER BY id').all();
  async function taskSpace(value, options) {
    let spaceId = value;
    if (typeof value === 'string') {
      const page = await context.newPage();
      const result = db.prepare("INSERT INTO spaces(name,profileId,ownership,createdBy,pinned) VALUES (?,?,'agent','agent',0)")
        .run(value, options.profileId);
      spaceId = result.lastInsertRowid;
      db.prepare("INSERT INTO tabs VALUES (?,?,'p1','agent')").run(spaceId, await target(page));
    }
    const {name, profileId, ownership} = db.prepare('SELECT * FROM spaces WHERE id=?').get(spaceId);
    const pages = new Map();
    for (const page of context.pages()) pages.set(await target(page), page);
    const rows = () => db.prepare('SELECT * FROM tabs WHERE spaceId=?').all(spaceId);
    const current = label => pages.get(rows().find(row => row.label === label).targetId);
    return {spaceId, name, profileId, ownership,
      tabs: () => rows().map(row => ({...row, url: current(row.label).url()})),
      page: current,
      async finish({keep}) {
        if (keep.length) throw new Error('回收参数异常');
        for (const {label} of rows()) await current(label).close();
        db.prepare('DELETE FROM tabs WHERE spaceId=?').run(spaceId);
        db.prepare('DELETE FROM spaces WHERE id=?').run(spaceId);
        db.prepare('INSERT INTO closed VALUES (?)').run(spaceId);
      }};
  }
  try {
    db.prepare('INSERT INTO workers VALUES (?)').run(process.pid);
    const source = await Array.fromAsync(process.stdin.setEncoding('utf8'));
    globalThis.directory = {listTaskSpaces, taskSpace};
    const code = 'const {listTaskSpaces,taskSpace}=globalThis.directory;\n' + source.join('');
    await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  } finally {
    await browser.close();
    db.close();
  }
}

function tlsIdentity() {
  const {privateKey, publicKey} = generateKeyPairSync('ec', {namedCurve: 'prime256v1'});
  const der = (tag, ...fields) => {
    const value = Buffer.concat(fields), n = value.length;
    const size = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
    return Buffer.concat([Buffer.from([tag, ...size]), value]);
  };
  const seq = (...fields) => der(0x30, ...fields);
  const time = offset => der(0x18, Buffer.from(new Date(Date.now() + offset).toISOString().slice(0, 19).replace(/[-T:]/gu, '') + 'Z'));
  const name = seq(der(0x31, seq(der(6, Buffer.from('550403', 'hex')), der(12, Buffer.from('127.0.0.1')))));
  const algorithm = seq(der(6, Buffer.from('2a8648ce3d040302', 'hex')));
  const data = seq(der(2, Buffer.from([1])), algorithm, name, seq(time(-60_000), time(3_600_000)), name,
    publicKey.export({format: 'der', type: 'spki'}));
  const cert = seq(data, algorithm, der(3, Buffer.from([0]), sign('sha256', data, privateKey)));
  return {cert: '-----BEGIN CERTIFICATE-----\n' + cert.toString('base64').match(/.{1,64}/gu).join('\n') +
    '\n-----END CERTIFICATE-----\n', key: privateKey.export({type: 'pkcs8', format: 'pem'})};
}

function listing(mode) {
  const account = mode === '账号不符' ? accountId + '1' : accountId;
  const title = mode === '登录失效' ? '请重新登录' : '合成列表';
  const header = mode === '等待' ? 'waiting' : 'navigator-ocean-navigator-user-account-info-description-default';
  return `<!DOCTYPE html><meta charset="utf-8"><title>${title} 私有信息</title>
    <div class="${header}">ID：${account}</div>
    <div class="oc-promotion-tool-bar"><input placeholder="请选择开始日期" value="${day}">
      <input placeholder="请选择结束日期" value="${day}"></div>
    <section class="${mode === '页面结构变化' ? 'changed' : 'common-table-root'}">
      <input placeholder="输入项目ID或名称后回车搜索"><div class="oc-row-cascader"><input readonly value="不限"></div>
      <div data-e2e="project_more_filter__promotionMoreFilter"><button>更多筛选</button></div>
      <div class="ovui-table__head-wrapper"><table><thead><tr>
        <th class="ovui-th">项目名称</th><th class="ovui-th">开关</th></tr></thead></table></div>
      <div class="ovui-table__body-wrapper"><table><tbody><tr>
        <td><span class="oc-promotion-product-adinfo-id-wrap">ID：${projectId}</span></td>
        <td class="td-switch"><div data-auto-id="oc-switch">
          <button class="ovui-switch" data-e2e="switch" onclick="fetch('/click',{method:'POST'})">
            <span class="ovui-switch__thumb--to-unchecked">关闭</span></button></div></td>
      </tr></tbody></table></div>
      <div class="ovui-pagination"><span class="ovui-page-total">共 1 条记录</span>
        <span class="ovui-page-select"><input value="1 条"></span><span class="ovui-page-turner__item--active">1</span>
        <ul class="ovui-page-turner"><li class="ovui-page-turner__item--disabled">
          <span class="ovui-page-turner__next-icon">下一页</span></li></ul></div>
    </section>`;
}

async function fixture(t) {
  const host = local(t);
  const {root, dataDirectory} = host;
  const dbPath = join(root, 'workspaces.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE spaces(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, profileId TEXT, ownership TEXT,
      createdBy TEXT, pinned INTEGER);
    INSERT INTO spaces VALUES (1,'他人工作区','保留档案','user','user',1);
    CREATE TABLE tabs(spaceId INTEGER, targetId TEXT, label TEXT, openedBy TEXT);
    CREATE TABLE closed(id INTEGER PRIMARY KEY);
    CREATE TABLE workers(pid INTEGER);`);
  const requests = [];
  let mode = '正常', browser, connection;
  const server = createServer(tlsIdentity(), (req, res) => {
    if (req.url === '/favicon.ico') return res.writeHead(204).end();
    requests.push([req.method, req.url, req.socket.remoteAddress]);
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'}).end(listing(mode));
  });
  t.after(async () => {
    await connection?.close();
    await browser?.close();
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    db.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = portServer();
  port.listen(0, '127.0.0.1');
  await once(port, 'listening');
  const number = port.address().port;
  await new Promise(done => port.close(done));
  const endpoint = 'http://127.0.0.1:' + number;
  const require = createRequire(import.meta.url);
  browser = await require(process.env.PLAYWRIGHT_PATH).chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-quic', '--no-proxy-server',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + number, '--ignore-certificate-errors',
    '--host-resolver-rules=MAP ad.oceanengine.com 127.0.0.1:' + server.address().port + ', MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  connection = await require(process.env.OFFLINE_PLAYWRIGHT_PACKAGE).chromium.connectOverCDP(endpoint);
  const [context] = connection.contexts();
  const original = await context.newPage();
  const args = [endpoint, dbPath, process.env.OFFLINE_PLAYWRIGHT_PACKAGE];
  symlinkSync(process.execPath, join(root, 'node'));
  writeFileSync(join(root, 'ego-browser'), '#!/usr/bin/env node\nawait (' + chromiumDirectory + ')(...' +
    JSON.stringify(args) + ');\n', {flag: 'wx', mode: 0o700});
  const folder = join(dataDirectory, 'desktop-recovery');
  const path = join(folder, digest(JSON.stringify(accountId)) + '.proof');
  const invocations = () => db.prepare('SELECT count(*) AS n FROM workers').get().n;
  const closed = () => db.prepare('SELECT id FROM closed ORDER BY id').all().map(row => row.id);
  const active = () => db.prepare('SELECT id FROM spaces ORDER BY id').all().map(row => row.id);
  function verify() {
    assert.equal(original.isClosed(), false);
    assert.equal(original.url(), 'about:blank');
    assert.deepEqual(active(), [1]);
    assert.deepEqual(readdirSync(folder), []);
    assert.deepEqual(requests, requests.map(() => ['GET', new URL(projectListAddress(accountId, day)).href.slice(
      'https://ad.oceanengine.com'.length), '127.0.0.1']));
  }
  return {...host, db, context, folder, path, requests, invocations, closed, active, verify, setMode: next => { mode = next; }};
}

async function waitUntil(read) {
  const end = performance.now() + 15_000;
  while (performance.now() < end) {
    const result = read();
    if (result) return result;
    await delay(20);
  }
  throw new Error('等待隔离执行器超时');
}

async function interrupt(f, during) {
  f.setMode('等待');
  const source = `
    import {createDesktopBrowser} from ${JSON.stringify(browserURL)};
    const desktop = createDesktopBrowser({now: Date.now, profileId: ${JSON.stringify(profileId)},
      dataDirectory: ${JSON.stringify(f.dataDirectory)}});
    await desktop.inspect({... ${JSON.stringify(input)}, signal: new AbortController().signal,
      recheck: async active => active.throwIfAborted()});
  `;
  const parent = spawn(process.execPath, ['--input-type=module'], {stdio: ['pipe', 'pipe', 'pipe']});
  let output = '', executor;
  for (const stream of [parent.stdout, parent.stderr]) stream.setEncoding('utf8').on('data', chunk => { output += chunk; });
  parent.stdin.end(source);
  const exit = once(parent, 'close');
  const address = projectListAddress(accountId, day);
  try {
    const record = await waitUntil(() => {
      assert.equal(parent.signalCode, null, output);
      assert.equal(parent.exitCode, null, output);
      if (!existsSync(f.path)) return;
      const {record} = JSON.parse(readFileSync(f.path + '.json'));
      return record.address === digest(JSON.stringify(address)) && record;
    });
    executor = record.executor;
    assert.equal(executor, record.pid);
    process.kill(executor, 'SIGSTOP');
    assert.equal(parent.kill('SIGKILL'), true);
    assert.deepEqual(await exit, [null, 'SIGKILL']);
    const page = f.context.pages().find(tab => tab.url() === address);
    assert.ok(page);
    await during(page);
    await page.evaluate(() => {
      document.querySelector('.waiting').className = 'navigator-ocean-navigator-user-account-info-description-default';
    });
    f.setMode('正常');
    return page;
  } finally {
    if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
    if (executor) {
      process.kill(executor, 'SIGKILL');
      await waitUntil(() => {
        try { process.kill(executor, 0); }
        catch (error) { return error.code === 'ESRCH'; }
      });
    }
    await exit;
  }
}

test('强杀后同户复查权限并回收原标签，保留他人页面、不同档案及未退出执行器', {
  skip: !offline && '需要隔离 Chromium', timeout: 60_000,
}, async t => {
  const f = await fixture(t);
  const {desktop, slots, locks, path, folder, client, dataDirectory} = f;
  const page = await interrupt(f, async page => {
    assert.equal((await desktop.diagnose(input)).stage, '执行器待核');
    await assert.rejects(desktop.inspect(input), diagnostic('执行器待核'));
    assert.equal(page.isClosed(), false);
    assert.deepEqual(f.closed(), []);
    assert.equal(f.invocations(), 1);
  });
  assert.equal(statSync(folder).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(path + '.json').mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(path + '.json', 'utf8'), /token|channel|secret|permit|enabled|expected|https:|99321876543210987/iu);
  const files = readdirSync(folder);
  const foreign = join(f.root, 'copy');
  cpSync(dataDirectory, foreign, {recursive: true});
  await assert.rejects(client(profileId, foreign).inspect(input), diagnostic('工作区待核'));
  await assert.rejects(client('其他档案', dataDirectory).inspect(input), diagnostic('工作区待核'));
  assert.equal((await desktop.diagnose(input)).stage, '工作区待核');
  const original = readFileSync(path);
  const link = join(f.root, 'link');
  linkSync(path, link);
  await assert.rejects(desktop.inspect(input), diagnostic('工作区待核'));
  unlinkSync(link);
  renameSync(path, link);
  symlinkSync(link, path);
  await assert.rejects(desktop.inspect(input), diagnostic('工作区待核'));
  unlinkSync(path);
  renameSync(link, path);
  writeFileSync(path, JSON.stringify({...JSON.parse(original), targetId: 'abc'}));
  await assert.rejects(desktop.inspect(input), diagnostic('工作区待核'));
  writeFileSync(path, original);
  const lock = join(locks, digest(accountId) + '.lock');
  const occupy = filenames => filenames.map(name => acquireSqliteOwner(name, '锁异常'));
  for (const group of [[lock], [join(slots, '0.lock'), join(slots, '1.lock')]]) {
    const owners = occupy(group);
    try { await assert.rejects(desktop.inspect({...input, recheck: assert.fail}), {status: 429}); }
    finally { owners.forEach(release => release()); }
  }
  const refused = async () => { throw Object.assign(new Error('拒绝授权'), {status: 403}); };
  await assert.rejects(desktop.inspect({...input, recheck: refused}), {status: 403});
  assert.equal(desktop.run, undefined);
  assert.equal(f.invocations(), 1);
  assert.deepEqual(readdirSync(folder), files);
  let checks = 0;
  const result = await desktop.inspect({...input, recheck: async active => {
    checks++;
    active.throwIfAborted();
    for (const name of [lock, join(slots, '0.lock')]) assert.throws(() => occupy([name]), {errcode: 5});
  }});
  assert.equal(checks, 1);
  assert.deepEqual(result, {enabled: false, rate: null, taskBidFen: null, parentBidFen: null});
  assert.equal(page.isClosed(), true);
  assert.deepEqual(f.closed(), [2, 3]);
  assert.equal(f.invocations(), 6);
  assert.equal(await desktop.diagnose(input), null);
  f.verify();
});

test('回收前复查原户权限，撤销后不打开浏览器，工作区保留至下次明确核对', {
  skip: !offline && '需要隔离 Chromium', timeout: 45_000,
}, async t => {
  const f = await fixture(t);
  const page = await interrupt(f, async page => assert.equal(page.isClosed(), false));
  const controller = new AbortController();
  await assert.rejects(f.desktop.inspect({...input, signal: controller.signal,
    recheck: async () => controller.abort()}), {status: 409});
  assert.equal(f.invocations(), 1);
  assert.equal(page.isClosed(), false);
  assert.deepEqual(f.closed(), []);
  assert.equal((await f.desktop.inspect(input)).enabled, false);
  assert.equal(page.isClosed(), true);
  assert.deepEqual(f.closed(), [2, 3]);
  f.verify();
});

test('原工作区被接管、网址变化或存在未保存编辑时保留页面，仅复查归属', {
  skip: !offline && '需要隔离 Chromium', timeout: 70_000,
}, async t => {
  const f = await fixture(t);
  const {desktop, db} = f;
  for (const change of ['接管', '地址', '编辑']) {
    const previous = f.closed();
    const page = await interrupt(f, async current => assert.equal(current.isClosed(), false));
    const {spaceId} = JSON.parse(readFileSync(f.path));
    if (change === '接管') db.prepare("UPDATE spaces SET ownership='user' WHERE id=?").run(spaceId);
    if (change === '地址') await page.evaluate(() =>
      history.replaceState(null, '', location.href + '&uuid=12345678-1234-4234-8234-123456789012'));
    if (change === '编辑') await page.evaluate(() => document.body.setAttribute('data-unsaved', 'true'));
    await assert.rejects(desktop.inspect(input), diagnostic('工作区待核'));
    assert.deepEqual(f.active(), [1, spaceId]);
    assert.equal(page.isClosed(), false);
    assert.deepEqual(f.closed(), previous);
    const calls = f.invocations();
    db.prepare("UPDATE spaces SET ownership='agent' WHERE id=?").run(spaceId);
    await page.evaluate(url => {
      document.body.removeAttribute('data-unsaved');
      history.replaceState(null, '', url);
    }, projectListAddress(accountId, day));
    await assert.rejects(desktop.inspect(input), diagnostic('工作区待核'));
    assert.equal(f.invocations(), calls + 1);
    assert.deepEqual(f.closed(), previous);
    assert.equal(page.isClosed(), false);
    await page.close();
    db.prepare('DELETE FROM tabs WHERE spaceId=?').run(spaceId);
    db.prepare('DELETE FROM spaces WHERE id=?').run(spaceId);
    assert.equal((await f.client(profileId, f.dataDirectory).inspect(input)).enabled, false);
    assert.equal(f.invocations(), calls + 5);
    assert.equal(f.closed().at(-1), spaceId + 1);
    f.verify();
  }
});

test('登录失效、错户和页面结构变化保留现场，仅输出固定故障阶段和恢复方法', {
  skip: !offline && '需要隔离 Chromium', timeout: 60_000,
}, async t => {
  const f = await fixture(t);
  const {desktop, db} = f;
  for (const stage of ['登录失效', '账号不符', '页面结构变化']) {
    f.setMode(stage);
    await assert.rejects(desktop.inspect(input), diagnostic(stage));
    const {spaceId} = JSON.parse(readFileSync(f.path));
    assert.deepEqual(f.active(), [1, spaceId]);
    const tab = f.context.pages().find(page => page.url() === projectListAddress(accountId, day));
    assert.ok(tab);
    assert.equal(tab.isClosed(), false);
    assert.deepEqual(f.closed(), []);
    await tab.close();
    db.prepare('DELETE FROM tabs WHERE spaceId=?').run(spaceId);
    db.prepare('DELETE FROM spaces WHERE id=?').run(spaceId);
  }
  f.setMode('正常');
  assert.deepEqual(await desktop.inspect(input), {enabled: false, rate: null, taskBidFen: null, parentBidFen: null});
  assert.deepEqual(f.closed(), [5]);
  f.verify();
});

test('桌面只读核对向网页提供登录恢复提示，错误详情和页面私有信息留在隔离环境', {
  skip: !offline && '需要隔离 Chromium', timeout: 30_000,
}, async t => {
  const f = await fixture(t);
  const room = {roomId, anchorId: '91000000000000000304', awemeId: 'Local_919', accountIds: [accountId],
    startedAt: Date.now() - 5000, observedAt: Date.now(), status: 'LIVING', endedAt: null};
  const {awemeId} = room;
  const detail = {accountId, partial: false, standard: [{id: projectId, projectId, awemeId, enabled: false}]};
  const asOf = Date.now();
  const view = {company: 'orgbravo', version: '2.0', asOf, health: {directoryReady: true},
    accounts: [{accountId, awemes: [{awemeId}], stale: false, detailAt: asOf, detail}],
    rooms: [{...room, partial: false}], controlAccountIds: []};
  f.db.exec('CREATE TABLE snapshots(accountId TEXT PRIMARY KEY, body TEXT)');
  f.db.prepare('INSERT INTO snapshots VALUES (?, ?)').run(accountId, JSON.stringify(view));
  const read = f.db.prepare('SELECT body FROM snapshots WHERE accountId=?');
  const readState = (id, active) => {
    active.throwIfAborted();
    return JSON.parse(read.get(id).body);
  };
  const desk = createDeskOperations({now: Date.now, profileId, readState, lifetime: signal, send: assert.fail, chat: assert.fail});
  t.after(desk.close);
  f.setMode('登录失效');
  const target = {accountId, roomId, edition: 'standard', id: projectId};
  await assert.rejects(desk.inspection(target, signal), error => {
    assert.equal(error.status, 503);
    assert.match(error.message, /浏览器核对失败（登录失效）。请在指定浏览器档案中重新登录/u);
    assert.doesNotMatch(error.message, /私有信息|合成档案|https:|9100000|\.mjs/u);
    return true;
  });
  assert.deepEqual(f.closed(), []);
  assert.deepEqual(f.active(), [1, 2]);
  assert.equal(f.requests.length, 1);
  assert.equal(desk.stats().pending, 0);
});
