import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {createServer} from 'node:https';
import {createServer as createHttpServer} from 'node:http';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {desktopFiles, readSources, writeRelease} from '../scripts/orgbravo-release-files.mjs';
import {openAccountSpace} from '../support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs';
import {rememberCreatedWorkspace} from '../support/oceanengine-ad-monitor-egolite/scripts/workspace-retirement.mjs';
import {beijingDay} from '../src/simple/today-live-rooms-time.mjs';
import {matchesDatedProjectList, projectListAddress} from '../src/orgbravo/desktop-address.mjs';
import {createDesktopBrowser, inspectionReply} from '../src/orgbravo/desktop-browser.mjs';
import {checkWorkspace, inspect, retire, workspaceGone} from '../src/orgbravo/desktop-browser-worker.mjs';
import {acquireSqliteOwner} from '../src/dashboard/dashboard-owner.mjs';

const offline = process.env.OFFLINE_PLAYWRIGHT_PACKAGE && process.env.PLAYWRIGHT_PATH && process.env.OCEANENGINE_TEST_PROJECT_DIR;
const accountId = '92000000000000000001';
const projectId = '92000000000000000002';
const taskId = '92000000000000000005';
const uuid = '12345678-90ab-4567-8abc-123456789012';
const roomId = '92000000000000000003';
const requestId = '99999999999999999999999999999999';
const target = {roomId, accountId, id: projectId, enabled: true, edition: 'standard'};

function expectedList(day) {
  const date = '%2522' + day + '%2522';
  return '/ad/web/std/manage?aadvid=' + accountId + '&filter=%7B%7D&st=' + date + '&et=' + date;
}

function taskAddresses(day) {
  const base = 'https://ad.oceanengine.com/ad/web/std/manage';
  const date = '%2522' + day + '%2522';
  return {
    drawer: base + '/std-drawer/control/' + projectId + '/target?uuid=' + uuid + '&filter={}&aadvid=' +
      accountId + '&st=' + date + '&et=' + date,
    list: base + '?aadvid=' + accountId + '&uuid=' + uuid + '&st=' + date + '&et=' + date + '&filter={}',
  };
}

test('智擎列表固定使用北京时间当日，起止日期按平台规则双重编码且仅接受完整户号', () => {
  const day = beijingDay(Date.now());
  const address = projectListAddress(accountId, day);
  assert.equal(address, 'https://ad.oceanengine.com' + expectedList(day));
  const params = new URL(address).searchParams;
  assert.deepEqual([...params], [['aadvid', accountId], ['filter', '{}'],
    ['st', '%22' + day + '%22'], ['et', '%22' + day + '%22']]);
  assert.ok(matchesDatedProjectList(address, accountId, day));
  const marked = address + '&uuid=' + uuid;
  assert.ok(matchesDatedProjectList(marked, accountId, day));
  for (const invalid of [marked + '&uuid=' + uuid, marked + '&key=1', marked + '&aadvid=' + accountId,
    marked.replace(uuid, 'invalid'), marked.replace('https:', 'http:'), marked.replace('ad.oceanengine.com', 'example.invalid'),
    marked.replace('https://', 'https://x@'), marked + '#other', marked.replace(accountId, accountId + '1'),
    marked.replaceAll('%2522', '%22'), marked.replace('&filter=%7B%7D', ''), marked.replace('%7B%7D', 'other'),
    marked.replaceAll(day, '2000-01-01'), marked.replace(day, '2000-01-01'), marked.split('&st=')[0],
    marked.split('&et=')[0], marked + '&et=%2522' + day + '%2522', marked + '&st=%2522' + day + '%2522']) {
    assert.equal(matchesDatedProjectList(invalid, accountId, day), false);
  }
  for (const id of [Number(accountId), '0', '01', '1'.repeat(33), accountId + '&filter=1', 'https://example.invalid/']) {
    assert.throws(() => projectListAddress(id, day), /完整户号/u);
  }
  for (const value of [beijingDay(Date.now() - 86_400_000), beijingDay(Date.now() + 86_400_000),
    undefined, day + '&et=1', '%22' + day + '%22', [day]]) {
    assert.throws(() => projectListAddress(accountId, value), /统计日/u);
  }
  assert.throws(() => projectListAddress(accountId, day, 'https://example.invalid/'), /完整户号/u);
});

function isolatedHome(t) {
  const directory = mkdtempSync(join(tmpdir(), 'td-desktop-'));
  const {CODEX_HOME, PATH} = process.env;
  process.env.CODEX_HOME = directory;
  process.env.PATH = directory;
  t.after(() => {
    if (CODEX_HOME === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = CODEX_HOME;
    process.env.PATH = PATH;
    rmSync(directory, {recursive: true, force: true});
  });
  return {directory, PATH};
}

test('只读子进程严格识别两路输出的唯一行首回执，异常和未知阶段仅保留固定分类', () => {
  const mark = 'TD_12345678-90ab-4567-8abc-123456789012 ';
  const value = {enabled: false, rate: null, parentBidFen: null, taskBidFen: null};
  const line = mark + JSON.stringify(value);
  const sensitive = '隔离环境内的私有详情 ' + accountId + ' https://example.invalid/';
  for (const output of [[line + '\n', sensitive], [sensitive, sensitive + '\r\n' + line + '\r\n']]) {
    assert.deepEqual(inspectionReply(output, mark, 0), value);
  }
  for (const [output, code, stage] of [
    [[line, ''], 1, '子进程退出'], [[line, line], 0, '重复回执'], [['', sensitive], 0, '缺少回执'],
    [['', sensitive + line], 0, '回执未从行首开始'], [[mark + sensitive, ''], 0, '回执格式'],
    [['', mark + JSON.stringify({failure: sensitive})], 0, '未知阶段'],
    ...['创建工作区', '读取创建记录', '标签归属', '项目表格', '任务设置', '保留现场', '关闭工作区'].map(stage =>
      [['', mark + JSON.stringify({failure: stage})], 0, stage]),
  ]) {
    assert.throws(() => inspectionReply(output, mark, code), {stage, message: '本机页面核对未完成。'});
  }
});

test('只读失败的本机标准错误只有固定中文分类，标准输出及页面错误不含环境或原始异常', {
  skip: !process.env.OCEANENGINE_TEST_PROJECT_DIR && '仅在离线沙箱运行',
}, t => {
  const {directory} = isolatedHome(t);
  const module = new URL('../src/orgbravo/desktop-browser.mjs', import.meta.url);
  const scope = {accountId, id: projectId, projectId, day: beijingDay(Date.now()), edition: 'standard'};
  const source = `
    import assert from 'node:assert/strict';
    import {createDesktopBrowser} from ${JSON.stringify(module.href)};
    const desktop = createDesktopBrowser({now: Date.now, profileId: '私有合成浏览器档案'});
    const signal = new AbortController().signal;
    const inspect = recheck => desktop.inspect({...${JSON.stringify(scope)}, signal, recheck});
    try {
      await assert.rejects(inspect(async () => {
        throw Object.assign(new Error(process.cwd() + ' https://example.invalid/'), {status: 403, stage: '原始敏感文本'});
      }), {status: 403, message: '当前广告户的核对权限已变化。'});
      await assert.rejects(inspect(async active => active.throwIfAborted()),
        {status: 503, message: '本机页面核对未完成，请检查浏览器登录或工作区状态。'});
    } finally { await desktop.close(); }
  `;
  const child = spawnSync(process.execPath, ['--input-type=module'], {
    cwd: directory, env: {HOME: directory, CODEX_HOME: directory, PATH: directory, TMPDIR: directory},
    input: source, encoding: 'utf8', timeout: 8000,
  });
  assert.equal(child.status, 0);
  assert.equal(child.stdout, '');
  assert.equal(child.stderr, '企业乙只读核对失败 · 出列复查\n企业乙只读核对失败 · 命令缺失\n');
  assert.deepEqual(readdirSync(directory).filter(name => name.startsWith('td-project-')), []);
});

test('桌面浏览器不提供调控入口，读取前检查本机档案', async t => {
  const {directory} = isolatedHome(t);
  const desktop = createDesktopBrowser({now: Date.now, profileId: null});
  t.after(desktop.close);
  assert.deepEqual(desktop.stats(), {running: 0, queued: 0, capacity: 1, oldestWaitMs: 0,
    completed: 0, failed: 0, p95WaitMs: 0, p95RunMs: 0});
  assert.equal(desktop.run, undefined);
  const worker = await import('../src/orgbravo/desktop-browser-worker.mjs');
  assert.equal(worker.execute, undefined);
  assert.equal(worker.runProjectPage, undefined);
  for (const profileId of ['', '  ', 'a\nb', ' sid', true, 1, 'a'.repeat(181)]) {
    assert.throws(() => createDesktopBrowser({now: Date.now, profileId}), /配置/u);
  }
  assert.deepEqual(readdirSync(directory), []);
});

test('只读核对须明确指定档案和当前项目，入口互斥且拒绝点击许可、导航和工作区参数', async t => {
  const {directory} = isolatedHome(t);
  const desktop = createDesktopBrowser({now: Date.now, profileId: 'local-test'});
  const unconfigured = createDesktopBrowser({now: Date.now, profileId: null});
  t.after(desktop.close);
  t.after(unconfigured.close);
  const scope = {accountId, projectId, edition: 'standard', id: projectId, day: beijingDay(Date.now())};
  const input = {...scope, signal: new AbortController().signal, recheck: assert.fail};
  await assert.rejects(unconfigured.inspect(input), {status: 403});
  for (const change of [
    {edition: 'marketing'}, {id: taskId}, {edition: 'task'}, {accountId: 1}, {projectId: 1}, {id: '01'},
    {day: '2000-01-01'}, {signal: null}, {recheck: null}, {channel: {}}, {expected: true}, {enabled: true},
    {receipt: {target, requestId}}, {permit: assert.fail}, {action: 'execute'}, {requestId}, {target}, {inspection: false},
    {label: 'p1'}, {spaceName: '用户标签'}, {url: 'about:blank'}, {script: '1'}, {profileId: 'new'}, {path: directory},
  ]) await assert.rejects(desktop.inspect({...input, ...change}), {status: 400});
  const work = {...scope, spaceName: '合成工作区', path: join(directory, 'proof'), profileId: 'local-test'};
  const events = [];
  await assert.rejects(inspect(null, {...work, day: '2000-01-01'}, stage => events.push(stage)), /已保留/u);
  assert.deepEqual(events, ['输入参数', '统计日期']);
  for (const change of [{channel: {}}, {expected: false}, {edition: 'task'}, {action: 'execute'}, {profileId: null}]) {
    await assert.rejects(inspect(null, {...work, ...change}), /已保留/u);
  }
  assert.deepEqual(desktop.stats(), unconfigured.stats());
  assert.deepEqual(readdirSync(directory), []);
});

test('与既有采集器共用 SQLite 户锁，已占用时直接拒绝，释放后再独立核验授权', {
  skip: !process.env.OCEANENGINE_TEST_PROJECT_DIR && '在离线沙箱运行采集器锁测试',
}, async t => {
  const {directory, PATH} = isolatedHome(t);
  process.env.PATH = PATH;
  const lease = await openAccountSpace(accountId);
  process.env.PATH = directory;
  const desktop = createDesktopBrowser({now: Date.now, profileId: 'local-test'});
  const signal = new AbortController().signal;
  const input = {accountId, projectId, edition: 'standard', id: projectId, day: beijingDay(Date.now()), signal};
  t.after(desktop.close);
  try {
    await assert.rejects(desktop.inspect({...input, recheck: assert.fail}), {status: 429});
    assert.equal(desktop.stats().running, 0);
    assert.equal(desktop.stats().queued, 0);
  } finally { await lease.release(); }
  await assert.rejects(desktop.inspect({...input, recheck: async () => false}), {status: 403});
  assert.equal(desktop.stats().failed, 2);
  assert.equal(desktop.stats().running, 0);
  assert.equal(desktop.stats().completed, 0);
});

test('出列复查持有本机和账户两把 SQLite 锁，断开及关停均撤销 HTTP 并释放锁', {
  skip: !process.env.OCEANENGINE_TEST_PROJECT_DIR && '只在隔离环境运行', timeout: 12_000,
}, async t => {
  const {directory} = isolatedHome(t);
  const desktop = createDesktopBrowser({now: Date.now, profileId: 'local-test'});
  const other = createDesktopBrowser({now: Date.now, profileId: 'other-test'});
  const server = createHttpServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = 'http://127.0.0.1:' + server.address().port;
  const scope = {accountId, projectId, edition: 'task', id: taskId, day: beijingDay(Date.now())};
  const path = join(directory, 'oceanengine-ad-monitor-public', 'ego-spaces');
  const slot = index => acquireSqliteOwner(join(path, '..', 'orgbravo-browser', index + '.lock'), '文件错误');
  const locks = ['orgbravo-inspection.lock', createHash('sha256').update(accountId).digest('hex') + '.lock'];
  const scratch = () => readdirSync(tmpdir()).filter(name => name.startsWith('td-project-')).sort();
  const before = scratch();
  let checks = 0;
  const recheck = async signal => {
    checks++;
    await fetch(address, {signal});
  };
  try {
    for (const [interrupt, status] of [['断开', 409], ['关停', 503]]) {
      const controller = new AbortController();
      const input = {...scope, signal: controller.signal, recheck};
      const received = once(server, 'request');
      const stopped = assert.rejects(desktop.inspect(input), {status});
      const [req, response] = await received;
      assert.equal(req.method, 'GET');
      const closed = once(response, 'close');
      assert.equal(desktop.stats().running, 1);
      assert.throws(() => slot(0), {errcode: 5});
      slot(1)();
      for (const name of locks) {
        assert.throws(() => acquireSqliteOwner(join(path, name), '文件错误'), {errcode: 5});
      }
      await assert.rejects(desktop.inspect(input), {status: 429});
      await assert.rejects(other.inspect(input), {status: 429});
      await assert.rejects(other.inspect({...input, accountId: accountId + '1'}), {status: 429});
      if (interrupt === '断开') controller.abort();
      if (interrupt === '关停') await desktop.close();
      await Promise.all([closed, stopped]);
      assert.equal(desktop.stats().running, 0);
      assert.equal(desktop.stats().queued, 0);
      slot(0)();
      for (const name of locks) acquireSqliteOwner(join(path, name), '文件错误')();
    }
    assert.equal(checks, 2);
    const input = {...scope, signal: new AbortController().signal};
    const releaseFirst = slot(0), releaseSecond = slot(1);
    try {
      await assert.rejects(other.inspect({...input, recheck: assert.fail}), {status: 429});
      for (const name of locks) acquireSqliteOwner(join(path, name), '文件错误')();
      releaseSecond();
      await assert.rejects(other.inspect({...input, recheck: async () => {
        assert.throws(() => slot(1), {errcode: 5});
        return false;
      }}), {status: 403});
    } finally {
      releaseFirst();
      releaseSecond();
    }
    await assert.rejects(other.inspect({...input, recheck: async () => {
      throw Object.assign(new Error('私有错误详情'), {status: 403});
    }}), {status: 403, message: '当前广告户的核对权限已变化。'});
    await assert.rejects(other.inspect({...input, recheck: async active => active.throwIfAborted()}),
      {status: 503, message: '本机页面核对未完成，请检查浏览器登录或工作区状态。'});
    assert.deepEqual(scratch(), before);
  } finally {
    await Promise.all([desktop.close(), other.close()]);
    const closed = new Promise(done => server.close(done));
    server.closeAllConnections();
    await closed;
  }
});

test('专用工作区限定原编号、唯一标签和本机配置，保护接管、固定和同名工作区', () => {
  const proof = {spaceId: 123, spaceName: '隔离工作区', profileId: 'local', label: 'p1', targetId: 'abc'};
  const entry = {id: proof.spaceId, name: proof.spaceName, profileId: proof.profileId, ownership: 'agent', createdBy: 'agent'};
  const tab = {label: 'p1', targetId: 'abc', openedBy: 'agent',
    url: 'https://ad.oceanengine.com/ad/web/std/manage?aadvid=' + accountId + '&filter=%7B%7D'};
  const scope = {accountId, day: beijingDay(Date.now())};
  checkWorkspace([entry], [tab], proof, scope, false);
  assert.equal(workspaceGone([entry], proof), false);
  const system = {id: 0, name: '系统目录'};
  assert.equal(workspaceGone([system], proof), true);
  assert.equal(workspaceGone([system, entry], proof), false);
  assert.throws(() => workspaceGone([system], {...proof, spaceId: 0}), /已保留/u);
  assert.equal(workspaceGone([{...entry, id: 124, name: '用户原工作区'}], proof), true);
  for (const spaces of [null, [{}], [system, system], [{...system, name: proof.spaceName}], [{...system, id: -1}],
    [{...system, id: '0'}], [{...system, name: null}], [entry, entry], [{...entry, id: 124}], [{...entry, name: '接管后改名'}],
    [{...entry, ownership: 'user'}], [{...entry, pinned: true}], [{...entry, profileId: 'other'}]]) {
    assert.throws(() => workspaceGone(spaces, proof), /已保留/u);
  }
  const failures = [];
  for (const other of [{url: 'about:blank'}, {targetId: 'changed'}, {url: 'https://example.invalid/'}]) {
    assert.throws(() => checkWorkspace([entry], [{...tab, ...other}], proof, scope, false, stage => failures.push(stage)), /已保留/u);
  }
  assert.deepEqual(failures, ['页面仍为空白', '标签归属', '页面地址']);
  const task = {...scope, projectId, id: taskId, inspection: true, edition: 'task'};
  const date = '%2522' + scope.day + '%2522';
  const drawer = tab.url.replace('manage?', 'manage/std-drawer/task/' + projectId + '/list?') +
    '&st=' + date + '&et=' + date;
  checkWorkspace([entry], [tab], proof, task, false);
  checkWorkspace([entry], [{...tab, url: drawer}], proof, task, false);
  for (const address of Object.values(taskAddresses(scope.day))) {
    checkWorkspace([system, entry], [{...tab, url: address}], proof, task, false);
    for (const url of [address + '&uuid=' + uuid, address + '&filter={}', address.replace('{}', '{"a":1}'),
      address.replaceAll(scope.day, '2000-01-01'), address.replace(accountId, accountId + '1')]) {
      assert.throws(() => checkWorkspace([system, entry], [{...tab, url}], proof, task, false), /已保留/u);
    }
  }
  for (const other of [{inspection: false}, {edition: 'standard', id: projectId}, {projectId: projectId + '1'},
    {id: projectId}, {id: null}]) {
    assert.throws(() => checkWorkspace([entry], [{...tab, url: drawer}], proof, {...task, ...other}, false), /已保留/u);
  }
  for (const url of [drawer.replace(accountId, accountId + '1'), drawer.replace(projectId, projectId + '1'),
    drawer.replaceAll(scope.day, '2000-01-01'), drawer.replace('std-drawer', 'other'), drawer + '#unsafe',
    drawer + '&aadvid=' + accountId, drawer + '&st=' + date, drawer + '&other=1', drawer.replace('https:', 'http:'),
    drawer.replace('ad.oceanengine.com', 'example.invalid'), drawer.replace('%7B%7D', 'other')]) {
    assert.throws(() => checkWorkspace([entry], [{...tab, url}], proof, task, false), /已保留/u);
  }
  checkWorkspace([entry], [{...tab, url: 'about:blank'}], proof, scope, true);
  for (const other of [{ownership: 'user'}, {createdBy: 'user'}, {pinned: true}, {id: 124}, {profileId: 'new'}, {name: '新名称'}]) {
    assert.throws(() => checkWorkspace([{...entry, ...other}], [tab], proof, scope, false), /已保留/u);
  }
  for (const other of [{openedBy: 'user'}, {label: 'p2'}, {targetId: 'def'}, {url: tab.url + '&aadvid=3'},
    {url: tab.url.replace(accountId, accountId + '0')}, {url: 'about:blank'}]) {
    assert.throws(() => checkWorkspace([entry], [{...tab, ...other}], proof, scope, false), /已保留/u);
  }
  assert.throws(() => checkWorkspace([entry, {...entry, id: 450}], [tab], proof, scope, false), /已保留/u);
  assert.throws(() => checkWorkspace([entry], [tab, tab], proof, scope, false), /已保留/u);
  assert.throws(() => checkWorkspace([entry], [tab], proof, scope, true), /已保留/u);
});

async function checkRetirement({directory, context, day, inspection, route, worker}) {
  const key = inspection + '-' + route;
  const dbPath = join(directory, 'directory-' + key + '.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE spaces(id INTEGER PRIMARY KEY, name TEXT, profileId TEXT, ownership TEXT, createdBy TEXT, pinned INTEGER);
    INSERT INTO spaces VALUES(0, '系统目录', NULL, NULL, NULL, NULL);
    INSERT INTO spaces VALUES(1, '本次专用工作区', 'local', 'agent', 'agent', 0);
    INSERT INTO spaces VALUES(2, '用户保留工作区', 'personal', 'user', 'user', 1);`);
  const observer = new DatabaseSync(dbPath, {readOnly: true});
  const list = observer.prepare('SELECT * FROM spaces ORDER BY id');
  const tab = await context.newPage();
  async function tabs() {
    return Promise.all(context.pages().map(async (current, index) => {
      const session = await context.newCDPSession(current);
      try {
        const {targetInfo} = await session.send('Target.getTargetInfo');
        return {label: 'p' + (index + 1), openedBy: 'agent', targetId: targetInfo.targetId, url: current.url()};
      } finally { await session.detach(); }
    }));
  }
  const entry = list.all().find(row => row.id === 1);
  const path = join(directory, 'workspace-' + key + '.json');
  const browserDirectory = {
    listTaskSpaces: list.all.bind(list),
    taskSpace(spaceId) {
      const {name, profileId, ownership} = observer.prepare('SELECT * FROM spaces WHERE id=?').get(spaceId);
      assert.equal(spaceId, entry.id);
      return {spaceId, name, profileId, ownership, tabs,
        page(label) { return context.pages()[Number(label.slice(1)) - 1]; },
        async finish({keep}) {
          assert.deepEqual(keep, []);
          assert.equal(context.pages().length, 1);
          db.exec('BEGIN IMMEDIATE');
          assert.equal(db.prepare('DELETE FROM spaces WHERE id=?').run(spaceId).changes, 1);
          await context.pages()[0].close();
        },
      };
    },
  };
  try {
    const task = browserDirectory.taskSpace(entry.id);
    await rememberCreatedWorkspace(path, task, entry, (await task.tabs())[0]);
    const proof = JSON.parse(readFileSync(path, 'utf8'));
    const request = {accountId, day, projectId, id: route ? taskId : projectId, edition: route ? 'task' : 'standard', inspection, path, proof,
      spaceName: entry.name, profileId: entry.profileId};
    await tab.goto(projectListAddress(accountId, day));
    if (route) {
      const addresses = taskAddresses(day);
      await tab.evaluate(url => history.pushState(null, '', url), addresses.drawer);
      assert.equal(tab.url(), addresses.drawer);
      await assert.rejects(retire(browserDirectory, {...request, projectId: projectId + '1'}), /已保留/u);
      await assert.rejects(retire(browserDirectory, {...request, inspection: false}), /已保留/u);
      if (route === 'list') {
        await tab.evaluate(url => history.replaceState(null, '', url), addresses.list);
        assert.equal(tab.url(), addresses.list);
      }
    }
    await assert.rejects(retire(browserDirectory, {...request, proof: {...proof, targetId: 'other'}}), /已保留/u);
    await assert.rejects(retire(browserDirectory, {...request, accountId: accountId + '1'}), /已保留/u);
    const extra = await context.newPage();
    await assert.rejects(retire(browserDirectory, request), /已保留/u);
    assert.equal(extra.isClosed(), false);
    await extra.close();
    assert.equal(tab.isClosed(), false);
    assert.equal(await retire(browserDirectory, request), 'finished');
    assert.equal(tab.isClosed(), true);
    assert.equal(workspaceGone(list.all(), proof), false);
    const mark = 'TD_' + uuid + ' ';
    const source = `
      import {DatabaseSync} from 'node:sqlite';
      import {confirmRetired} from ${JSON.stringify(worker)};
      const db = new DatabaseSync(${JSON.stringify(dbPath)}, {readOnly: true});
      const rows = db.prepare('SELECT * FROM spaces ORDER BY id');
      const listTaskSpaces = rows.all.bind(rows);
      let stage;
      try {
        const confirmed = await confirmRetired({listTaskSpaces}, ${JSON.stringify(request)}, name => { stage = name; });
        console.error(${JSON.stringify(mark)} + JSON.stringify(confirmed));
      } catch {
        console.error(${JSON.stringify(mark)} + JSON.stringify({failure: stage}));
      } finally { db.close(); }
    `;
    function confirm() {
      const child = spawnSync(process.execPath, ['--input-type=module'], {input: source, encoding: 'utf8',
        cwd: directory, env: {HOME: directory, CODEX_HOME: directory, TMPDIR: directory, PATH: directory}, timeout: 5000});
      assert.equal(child.stdout, '');
      return inspectionReply([child.stdout, child.stderr], mark, child.status);
    }
    assert.throws(confirm, {stage: '回收后仍存在'});
    db.exec('COMMIT');
    assert.equal(confirm(), true);
    assert.deepEqual(list.all().map(row => row.id), [0, 2]);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), proof);
  } finally {
    if (!tab.isClosed()) await tab.close();
    observer.close();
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

function projectsHtml(enabled, name) {
  const day = beijingDay(Date.now());
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>本机合成项目</title>
    <div class="navigator-ocean-navigator-user-account-info-description-default">ID：${name}</div>
    <div class="oc-promotion-tool-bar"><input placeholder="请选择开始日期">
      <input placeholder="请选择结束日期"></div>
    <section class="common-table-root">
      <input placeholder="输入项目ID或名称后回车搜索"><div class="oc-row-cascader"><input readonly value="不限"></div>
      <div data-e2e="project_more_filter__promotionMoreFilter"><button>更多筛选</button></div>
      <div class="ovui-table__head-wrapper"><table><thead><tr>
        <th class="ovui-th">项目名称</th><th class="ovui-th">开关</th></tr></thead></table></div>
      <div class="ovui-table__body-wrapper"><table><tbody><tr>
        <td><span class="oc-promotion-product-adinfo-id-wrap">ID：${projectId}1</span></td>
        <td class="td-switch"><div data-auto-id="oc-switch">
          <button class="ovui-switch" data-e2e="switch"></button></div></td>
      </tr></tbody></table></div>
      <div class="ovui-pagination"><span class="ovui-page-total">共 2 条记录</span>
        <span class="ovui-page-select"><input value="1 条"></span><span class="ovui-page-turner__item--active">1</span>
        <ul class="ovui-page-turner"><li><span class="ovui-page-turner__next-icon">下一页</span></li></ul></div>
    </section>
    <script>
      const tracked = new URL(location.href);
      if (tracked.searchParams.has('st')) {
        tracked.searchParams.set('uuid', '${uuid}');
        history.replaceState(null, '', tracked);
      }
      const local = new Intl.DateTimeFormat('sv-SE').format(Date.parse('${day}T08:00:00+08:00'));
      document.body.dataset.localDay = local;
      const search = new URL(location.href).searchParams;
      const selected = key => search.has(key) ? JSON.parse(decodeURIComponent(search.get(key))) : local;
      document.querySelector('[placeholder="请选择开始日期"]').value = selected('st');
      document.querySelector('[placeholder="请选择结束日期"]').value = selected('et');
      const button = document.querySelector('[data-e2e="switch"]');
      const marker = document.querySelector('.oc-promotion-product-adinfo-id-wrap');
      function draw(on) {
        button.classList.toggle('ovui-switch--checked', on);
        button.innerHTML = on ? '开启' : '<span class="ovui-switch__thumb--to-unchecked">关闭</span>';
      }
      draw(${enabled});
      document.querySelector('li').onclick = event => {
        marker.textContent = 'ID：${projectId}';
        document.querySelector('.ovui-page-turner__item--active').textContent = '2';
        event.currentTarget.classList.add('ovui-page-turner__item--disabled');
      };
      button.onclick = async () => {
        button.disabled = true;
        const response = await fetch(location.pathname, {method:'POST',
          body:JSON.stringify({accountId:'${name}', id:marker.textContent.slice(3), expected:${enabled}})});
        if (response.ok) draw(!${enabled});
        button.disabled = false;
      };
    </script></html>`;
}

test('隔离 Chromium 只读核对第二页完整项目 ID，回收只读及历史工作区，禁止写入', {
  skip: !offline && '需要隔离 Chromium', timeout: 45_000,
}, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'td-desktop-e2e-'));
  let browser;
  const errors = [];
  const server = createServer(tlsIdentity(), async (req, res) => {
    try {
      if (req.url === '/favicon.ico') return res.writeHead(204).end();
      assert.equal(req.headers.host, 'ad.oceanengine.com');
      assert.equal(req.socket.remoteAddress, '127.0.0.1');
      if (req.method === 'GET') {
        assert.equal(req.url, expectedList(beijingDay(Date.now())));
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'"});
        return res.end(projectsHtml(false, accountId));
      }
      assert.fail('只读核对禁止提交');
    } catch (error) {
      errors.push(error);
      res.writeHead(400).end();
    }
  });
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      const closed = new Promise(done => server.close(done));
      server.closeAllConnections();
      await closed;
      rmSync(directory, {recursive: true, force: true});
    }
  });
  const release = join(directory, '本机分发目录');
  await writeRelease(release, await desktopFiles(await readSources([])));
  const load = relative => import(pathToFileURL(join(release, 'src', relative)).href);
  const worker = await load('orgbravo/desktop-browser-worker.mjs');
  assert.equal(worker.execute, undefined);
  assert.equal(worker.runProjectPage, undefined);
  const {createBrowserQueue} = await load('orgbravo/control-queue.mjs');
  const {runInspectionPage} = await load('orgbravo/desktop-inspection.mjs');
  const packaged = await load('orgbravo/desktop-browser.mjs');
  await packaged.createDesktopBrowser({now: Date.now, profileId: null}).close();
  await load('dashboard/dashboard-owner.mjs');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {chromium} = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH);
  browser = await chromium.launch({channel: 'chrome', headless: true, args: [
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-quic', '--no-proxy-server',
    '--host-resolver-rules=MAP ad.oceanengine.com 127.0.0.1:' + server.address().port + ', MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]});
  const context = await browser.newContext({serviceWorkers: 'block', ignoreHTTPSErrors: true, timezoneId: 'America/Chicago'});
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === 'https://ad.oceanengine.com') return route.continue();
    errors.push(new Error('访问了测试范围之外的地址'));
    return route.abort();
  });
  const day = beijingDay(Date.now()), previousDay = beijingDay(Date.now() - 86_400_000);
  async function checkDates(page) {
    assert.equal(page.url(), 'https://ad.oceanengine.com' + expectedList(day) + '&uuid=' + uuid);
    assert.deepEqual(await page.evaluate(() => [
      Intl.DateTimeFormat().resolvedOptions().timeZone, document.body.dataset.localDay,
      ...[...document.querySelectorAll('.oc-promotion-tool-bar input')].map(input => input.value),
    ]), ['America/Chicago', previousDay, day, day]);
  }
  for (const [inspection, route] of [[true, null], [false, null], [true, 'drawer'], [true, 'list']]) {
    await checkRetirement({directory, context, day, inspection, route,
      worker: pathToFileURL(join(release, 'src/orgbravo/desktop-browser-worker.mjs')).href});
    assert.equal(context.pages().length, 0);
  }
  const queue = createBrowserQueue({openBrowser: () => context.newPage()});
  const scope = {accountId, projectId, id: projectId, edition: 'standard', day: beijingDay(Date.now())};
  const request = {kind: 'inspect', accountId};
  try {
    const page = await queue.submit(request, page => runInspectionPage(page, scope));
    assert.deepEqual(page, {enabled: false, rate: null, parentBidFen: null, taskBidFen: null});
    assert.equal(context.pages().length, 0);
    const caller = new AbortController();
    const started = Promise.withResolvers();
    const reading = queue.submit({...request, signal: caller.signal}, async (page, active) => {
      const result = await runInspectionPage(page, scope);
      started.resolve(page);
      await delay(5000, undefined, {signal: active});
      return result;
    });
    const interrupted = assert.rejects(reading, {name: 'AbortError'});
    const activePage = await started.promise;
    assert.equal(activePage.isClosed(), false);
    await checkDates(activePage);
    caller.abort();
    await interrupted;
    assert.equal(activePage.isClosed(), true);
    assert.equal(queue.stats().running, 0);
    assert.equal(queue.stats().completed, 1);
    assert.equal(queue.stats().failed, 1);
    assert.equal(context.pages().length, 0);
    assert.deepEqual(errors, []);
  } finally {
    await queue.close();
  }
  await context.close();
  assert.equal(browser.contexts().length, 0);
});
