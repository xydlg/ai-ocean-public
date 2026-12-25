import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
let playwright;
try { playwright = require(process.env.PLAYWRIGHT_PATH || 'playwright'); }
catch (error) { if (process.env.PLAYWRIGHT_PATH || error.code !== 'MODULE_NOT_FOUND') throw error; }

const options = {skip: !playwright && '设置 PLAYWRIGHT_PATH 运行离线浏览器验收', timeout: 30_000};
const origin = 'http://127.0.0.1:44159';
const apiPath = '/api/today-live-rooms';
const date = '2026-12-09';
const now = Date.parse(date + 'T18:04:05+08:00');
const a = {company: 'orgbravo', accountId: '90071992547409931'};
const b = {company: 'orgalpha', accountId: '90071992547409932'};
const c = {company: 'orgalpha', accountId: '90071992547409933'};
const resources = {'/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css']};
function response(options = {}) {
  const {coverage = {total: 1, ready: 1, pending: 0, failed: 0}, observedAt = now} = options;
  return {scope: 'authorized', company: 'orgalpha', date, observedAt, coverage, checkedToday: coverage.ready,
    oldestObservedAt: coverage.ready ? observedAt : null, rooms: [], ...options};
}
const room = (index, state, nickname, options = {}) => ({
  roomId: '9107199254740993' + index, anchorId: '9207199254740993' + index,
  nickname, handle: 'fixture_' + index, startedAt: now - 3600_000, endedAt: null, observedAt: now, state, accounts: [b], ...options,
});

let browser;
test.after(async () => browser?.close());

async function fixture(t, {width = 1360, hasTouch = false, ignoreAbort = false, accounts = [a, b], fragment = '',
  initialReply = response(), initialAnchors = [], stateGate, todayRoomGenerations} = {}) {
  browser ??= await playwright.chromium.launch({channel: 'chrome', args: ['--disable-background-networking']});
  const page = await browser.newPage({viewport: {width, height: 850}, timezoneId: 'America/New_York', hasTouch});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.clock.setFixedTime(now);
  if (ignoreAbort) {
    await page.addInitScript(path => {
      // Deliver held responses even after abort so the test also exercises the UI's result ownership check.
      const fetchReal = window.fetch.bind(window);
      window.todayFixture = {aborts: 0, replies: 0};
      window.fetch = async (url, init) => {
        if (new URL(url, location.href).pathname !== path) return fetchReal(url, init);
        const onAbort = () => { window.todayFixture.aborts++; };
        init.signal.addEventListener('abort', onAbort, {once: true});
        const res = await fetchReal(url, {...init, signal: undefined});
        const json = res.json.bind(res);
        res.json = async () => {
          const result = await json();
          init.signal.removeEventListener('abort', onAbort);
          window.todayFixture.replies++;
          return result;
        };
        return res;
      };
      window.setFixtureVisibility = value => {
        Object.defineProperty(document, 'visibilityState', {configurable: true, value});
        document.dispatchEvent(new Event('visibilitychange'));
      };
    }, apiPath);
  }
  const state = {csrf: 'fixture', version: '1.01', accounts, anchors: initialAnchors,
    directory: {version: 1, todayRoomGenerations}, connection: {connected: false, sharing: false}};
  const flags = {replies: {orgalpha: initialReply, orgbravo: response({company: 'orgbravo'})}, next: null, offline: false, error: false};
  const reads = [];
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    const asset = resources[url.pathname];
    if (asset) {
      const [file, type] = asset;
      return route.fulfill({contentType: type + '; charset=utf-8',
        body: await readFile(new URL('../src/simple/web/' + file, import.meta.url))});
    }
    if (url.pathname === '/favicon.ico') return route.fulfill({status: 204});
    if (url.pathname === '/api/state') {
      if (stateGate) {
        stateGate.started.resolve();
        await stateGate.release.promise;
      }
      if (flags.offline) return route.fulfill({status: 503, json: {error: 'offline fixture'}});
      const tag = '"' + state.directory.version + '"';
      const headers = {ETag: tag, ...(flags.deviceUnverified && {'X-AI-Ocean-Online': '0'})};
      return req.headers()['if-none-match'] === tag ? route.fulfill({status: 304, headers}) :
        route.fulfill({json: state, headers});
    }
    if (url.pathname === '/api/detail') {
      return route.fulfill({json: {csrf: state.csrf, anchor: state.anchors.find(item => item.id === url.searchParams.get('id'))}});
    }
    if (url.pathname === apiPath) {
      const company = url.searchParams.get('company');
      reads.push({method: req.method(), search: url.search, company});
      if (!Object.hasOwn(flags.replies, company)) return route.fulfill({status: 400, json: {error: '缺少测试企业'}});
      if (flags.error) return route.fulfill({status: flags.error === true ? 503 : flags.error,
        json: {error: '内部夹具错误', ...(flags.authorizationUncertain && {authorizationUncertain: true})}});
      const next = flags.next;
      if (next?.reply.company === company) {
        flags.next = null;
        next.started.resolve();
        await next.release.promise;
        return route.fulfill({json: next.reply});
      }
      return route.fulfill({json: flags.replies[company], headers: flags.deviceUnverified ? {'X-AI-Ocean-Online': '0'} : {}});
    }
    return route.fulfill({status: 404, json: {error: 'fixture route not found'}});
  });
  await page.goto(origin + '/' + fragment);
  if (!fragment) {
    if (initialAnchors.length) await page.getByRole('button', {name: initialAnchors[0].name, exact: true}).waitFor();
    else await page.getByText('暂无主播。添加主播并绑定广告户后可在这里查看投放数据。', {exact: true}).waitFor();
  }
  const tab = page.getByRole('tab', {name: '今日直播场次'});
  const panel = page.getByRole('tabpanel', {name: '今日直播场次'});
  return {page, flags, state, reads, tab, panel, refresh: panel.getByRole('button', {name: '刷新场次'}),
    companies: panel.getByRole('group', {name: '企业'}),
    hold(reply) {
      const next = {reply, started: Promise.withResolvers(), release: Promise.withResolvers()};
      flags.next = next;
      t.after(() => next.release.resolve());
      return next;
    }};
}

const bindingPath = '/api/today-live-room-binding';
const bindingAnchorId = 'chrome-room-binding-fixture';
const newBinding = {id: bindingAnchorId, activeSession: null, accounts: [], ai: {mode: 'off'}, readings: [], history: []};
const bindingCompany = 'orgalpha';
const bindingGeneration = 'chromium-binding-generation';
const bindingAccount = (scope, name, options = {}) => ({...scope, name, selectable: true, ...options});
const checkboxFor = (dialog, {accountId}) => dialog.getByRole('checkbox', {name: new RegExp(accountId, 'u')});
const sameScope = (left, right) => left.company === right.company && left.accountId === right.accountId;

async function roomBindingFixture(page, state, currentRoom, candidates, {incomplete = false, resolvedHandle} = {}) {
  const {roomId, anchorId, handle, nickname} = currentRoom;
  const query = {company: bindingCompany, roomId, date, generation: bindingGeneration};
  const todayRoom = {...query, anchorId, handle};
  const reads = [], writes = [];
  let nextSave;
  const currentAnchor = () => state.anchors.find(item => item.id === bindingAnchorId);
  await page.route(`**${bindingPath}?*`, route => {
    const request = route.request();
    reads.push({method: request.method(), query: Object.fromEntries(new URL(request.url()).searchParams)});
    const current = currentAnchor();
    const anchor = current ? {id: current.id, name: current.name, revision: current.revision,
      activeSession: Boolean(current.activeSession)} : null;
    return route.fulfill({json: {company: bindingCompany, roomId, date, anchorId, handle, nickname, anchor, incomplete,
      ...(resolvedHandle !== undefined && {resolvedHandle}),
      accounts: candidates.map(account => ({...account, selected: current?.accounts.some(scope => sameScope(scope, account)) ?? false}))}});
  });
  await page.route('**/api/anchor', route => {
    const request = route.request(), input = request.postDataJSON();
    writes.push({method: request.method(), token: request.headers()['x-csrf-token'], input});
    const result = nextSave;
    nextSave = null;
    if (result?.error) return route.fulfill({status: 409, json: {error: result.error}});
    if (result?.abort && !result.committed) return route.abort('failed');
    const prior = currentAnchor() ?? newBinding;
    const saved = {...prior, name: input.name, accounts: input.accounts, revision: (prior.revision ?? 0) + 1,
      platformAnchorId: prior.platformAnchorId ?? (handle === null ? `ocean-anchor:${anchorId}` : `aweme:${handle}`)};
    state.anchors = [...state.anchors.filter(anchor => anchor.id !== saved.id), saved];
    state.directory.version++;
    return result?.abort ? route.abort('failed') : route.fulfill({json: state});
  });
  return {reads, writes, todayRoom, query,
    rejectNextSave(error) { nextSave = {error}; },
    loseNextSaveResponse(committed) { nextSave = {abort: true, committed}; },
  };
}

test('Chrome 场次绑定弹窗取消后重读，新建不预勾并精确保留长 ID，编辑后回显已选户', options, async t => {
  const currentRoom = room(1, 'LIVING', '离线待加入主播', {handle: null, accounts: [b, c]});
  const {page, tab, panel, state, flags} = await fixture(t, {accounts: [b, c]});
  flags.replies.orgalpha = response({authorizationGeneration: bindingGeneration, rooms: [currentRoom],
    coverage: {total: 2, ready: 2, pending: 0, failed: 0}});
  const mock = await roomBindingFixture(page, state, currentRoom, [bindingAccount(b, '离线首选广告户'), bindingAccount(c, '离线备用广告户')]);
  await tab.click();
  const card = panel.getByRole('listitem').filter({has: page.getByRole('heading', {name: currentRoom.nickname, exact: true})});
  const add = card.getByRole('button', {name: '加入主播消耗中台', exact: true});
  const edit = card.getByRole('button', {name: '编辑', exact: true});
  const dialog = page.getByRole('dialog');
  const name = dialog.getByRole('textbox', {name: '主播名称', exact: true});
  const cancel = dialog.getByRole('button', {name: '取消', exact: true});
  const save = dialog.getByRole('button', {name: '保存', exact: true});
  const first = checkboxFor(dialog, b), second = checkboxFor(dialog, c);
  const noSelections = async () => {
    await first.waitFor();
    assert.equal(await name.inputValue(), currentRoom.nickname);
    assert.equal(await first.isChecked(), false);
    assert.equal(await second.isChecked(), false);
  };

  await add.click({timeout: 6_000});
  await dialog.getByRole('heading', {name: '加入主播消耗中台', exact: true}).waitFor();
  await dialog.getByText(new RegExp(`直播间 ID ${currentRoom.roomId}`, 'u')).waitFor();
  await noSelections();
  await first.check();
  await name.fill('取消后应丢弃的名称');
  await cancel.click();
  await dialog.waitFor({state: 'hidden'});
  assert.equal(mock.writes.length, 0);

  await add.click();
  await noSelections();
  await first.check();
  await name.fill('已保存的离线主播');
  await save.click();
  await dialog.waitFor({state: 'hidden'});
  await page.getByText('已保存「已保存的离线主播」的主播信息。', {exact: true}).waitFor();
  const [{method, token, input}] = mock.writes;
  assert.equal(method, 'POST');
  assert.equal(token, state.csrf);
  assert.match(input.requestId, /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu);
  assert.deepEqual(input, {name: '已保存的离线主播', accounts: [b], todayRoom: mock.todayRoom, requestId: input.requestId});

  await edit.click();
  await first.waitFor();
  assert.equal(await first.isChecked(), true);
  assert.equal(await second.isChecked(), false);
  await first.uncheck();
  await second.check();
  await name.fill('已修改的离线主播');
  await save.click();
  await dialog.waitFor({state: 'hidden'});
  assert.deepEqual(mock.writes, [{method, token, input}, {method, token, input: {id: bindingAnchorId, revision: 1,
    name: '已修改的离线主播', accounts: [c], todayRoom: mock.todayRoom}}]);

  await edit.click();
  await second.waitFor();
  assert.equal(await name.inputValue(), '已修改的离线主播');
  assert.equal(await first.isChecked(), false);
  assert.equal(await second.isChecked(), true);
  assert.deepEqual(mock.reads, Array.from({length: 4}, () => ({method: 'GET', query: mock.query})));
  await cancel.click();
});

test('Chrome 部分目录按身份找到无同户的主播，在播可勾选，保留历史户并提示占用和重读', options, async t => {
  const currentRoom = room(2, 'LIVING', '重名的官方主播', {accounts: [b, c]});
  const owner = {...newBinding, name: '现有在播主播', revision: 7, accounts: [a],
    platformAnchorId: `ocean-anchor:${currentRoom.anchorId}`, activeSession: {id: 'browser-current-session', startedAt: now - 30_000}};
  const other = {...newBinding, id: 'browser-same-name', name: currentRoom.nickname, revision: 4,
    platformAnchorId: 'aweme:unrelated_fixture', accounts: [c]};
  const {page, tab, panel, state, flags} = await fixture(t, {width: 390, accounts: [b, c], initialAnchors: [owner, other]});
  flags.replies.orgalpha = response({authorizationGeneration: bindingGeneration, directoryIncomplete: true, rooms: [currentRoom],
    coverage: {total: 2, ready: 2, pending: 0, failed: 0}});
  const reason = '已绑定其他主播';
  const mock = await roomBindingFixture(page, state, currentRoom, [bindingAccount(a, '历史广告户', {selectable: false}),
    bindingAccount(b, '已核实广告户'), bindingAccount(c, '占用广告户', {selectable: false, reason})], {incomplete: true});
  await tab.click();
  const card = panel.getByRole('listitem').filter({has: page.getByRole('heading', {name: currentRoom.nickname, exact: true})});
  const edit = card.getByRole('button', {name: '编辑', exact: true});
  await edit.click({timeout: 6_000});
  const dialog = page.getByRole('dialog', {name: '编辑主播'});
  const name = dialog.getByRole('textbox', {name: '主播名称', exact: true});
  const historical = checkboxFor(dialog, a), eligible = checkboxFor(dialog, b), occupied = checkboxFor(dialog, c);
  await dialog.getByRole('status').getByText(/授权目录不完整/u).waitFor();
  await dialog.getByText(/监控户变更从保存时起计入本场/u).waitFor();
  assert.equal(await name.inputValue(), owner.name);
  assert.equal(await historical.isChecked(), true);
  assert.equal(await occupied.isChecked(), false);
  assert.equal(await occupied.isDisabled(), true);
  await dialog.getByText(reason, {exact: true}).waitFor();
  await eligible.check();
  await name.fill('在播换户后的主播');
  const reload = dialog.getByRole('button', {name: '重新读取', exact: true});
  await Promise.all([
    page.waitForResponse(reply => new URL(reply.url()).pathname === bindingPath && reply.request().method() === 'GET', {timeout: 6_000}),
    reload.click({timeout: 6_000}),
  ]);
  await eligible.waitFor();
  assert.equal(await eligible.isChecked(), true);
  assert.equal(await historical.isChecked(), true);
  assert.equal(await name.inputValue(), '在播换户后的主播');
  assert.equal(mock.writes.length, 0);

  const retryMessage = '广告户授权范围已变化，请重新读取。';
  mock.rejectNextSave(retryMessage);
  const save = dialog.getByRole('button', {name: '保存', exact: true});
  await save.click();
  await dialog.getByRole('alert').getByText(retryMessage, {exact: true}).waitFor();
  assert.equal(mock.writes.length, 1);
  assert.deepEqual(state.anchors.find(anchor => anchor.id === owner.id), owner);
  await reload.click();
  await eligible.waitFor();
  assert.equal(await eligible.isChecked(), true);
  assert.equal(await historical.isChecked(), true);
  assert.equal(await name.inputValue(), '在播换户后的主播');
  await save.click();
  await dialog.waitFor({state: 'hidden'});
  assert.deepEqual(mock.reads, Array.from({length: 3}, () => ({method: 'GET', query: mock.query})));
  assert.deepEqual(mock.writes, Array.from({length: 2}, () => ({method: 'POST', token: state.csrf,
    input: {id: owner.id, revision: owner.revision, name: '在播换户后的主播', accounts: [a, b], todayRoom: mock.todayRoom}})));
  assert.equal(state.anchors.find(anchor => anchor.id === owner.id).activeSession.id, owner.activeSession.id);
  assert.equal(state.anchors.length, 2);
});

test('Chrome 首笔 POST 网络中断后核对保存结果，按原请求重试或确认已保存', options, async t => {
  for (const [committed, title] of [[false, '尚未保存时用同一 UUID 和资料重试'], [true, '已保存时回读后关闭且只提交一次']]) {
    await t.test(title, async child => {
      const currentRoom = room(3, 'LIVING', '回执中断夹具');
      const {page, tab, panel, state, flags} = await fixture(child);
      flags.replies.orgalpha = response({authorizationGeneration: bindingGeneration, rooms: [currentRoom]});
      const mock = await roomBindingFixture(page, state, currentRoom, [bindingAccount(b, '回执测试广告户')]);
      await tab.click();
      await panel.getByRole('button', {name: '加入主播消耗中台', exact: true}).click({timeout: 6_000});
      const dialog = page.getByRole('dialog', {name: '加入主播消耗中台'});
      const name = dialog.getByRole('textbox', {name: '主播名称', exact: true});
      const checkbox = checkboxFor(dialog, b);
      const savedName = '回执核对主播';
      await checkbox.check();
      await name.fill(savedName);

      mock.loseNextSaveResponse(committed);
      const networkFailure = page.waitForEvent('requestfailed', {timeout: 8_000,
        predicate: request => request.method() === 'POST' && new URL(request.url()).pathname === '/api/anchor'});
      const readback = committed ? page.waitForResponse(async result => {
        if (new URL(result.url()).pathname !== '/api/state' || result.status() !== 200) return false;
        const snapshot = await result.json();
        return snapshot.anchors.some(anchor => anchor.name === savedName && anchor.id === bindingAnchorId);
      }, {timeout: 8_000}) : undefined;
      const [failed] = await Promise.all([networkFailure, readback, dialog.getByRole('button', {name: '保存', exact: true}).click()]);
      assert.ok(failed.failure(), '浏览器应真实收到网络错误');
      assert.equal(mock.writes.length, 1);
      const [original] = mock.writes;
      assert.match(original.input.requestId, /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu);
      assert.deepEqual(original.input, {name: savedName, accounts: [b], todayRoom: mock.todayRoom,
        requestId: original.input.requestId});

      if (!committed) {
        assert.deepEqual(state.anchors, []);
        await dialog.getByRole('button', {name: '核对保存结果', exact: true}).click();
        await dialog.getByRole('status').getByText('尚未读到保存结果。可以按原请求重试。', {exact: true}).waitFor();
        assert.equal(mock.reads.length, 2);
        assert.equal(mock.writes.length, 1);
        assert.equal(await name.inputValue(), savedName);
        assert.equal(await checkbox.isChecked(), true);
        await dialog.getByRole('button', {name: '按原请求重试', exact: true}).click();
      }

      await dialog.waitFor({state: 'hidden'});
      await page.getByText(`已保存「${savedName}」的主播信息。`, {exact: true}).waitFor();
      assert.deepEqual(mock.writes, committed ? [original] : [original, original]);
      assert.equal(state.anchors.length, 1);
      assert.deepEqual(state.anchors[0].accounts, [b]);
    });
  }
});

test('Chrome 从仅有数字身份的原卡编辑跨企业识别出的已有主播', options, async t => {
  const currentRoom = room(4, 'LIVING', '企业甲数字身份场次', {handle: null});
  const resolvedHandle = 'other_company_host';
  const companion = room(5, 'END', '企业乙抖音号场次', {handle: resolvedHandle, anchorId: currentRoom.anchorId,
    accounts: [a], startedAt: now - 7200_000, endedAt: now - 4200_000});
  const owner = {...newBinding, name: '原工作台抖音主播', revision: 6, accounts: [a], platformAnchorId: `aweme:${resolvedHandle}`};
  const {page, tab, panel, companies, state, flags} = await fixture(t, {initialAnchors: [owner]});
  flags.replies.orgalpha = response({authorizationGeneration: bindingGeneration, rooms: [currentRoom]});
  flags.replies.orgbravo = response({company: a.company, rooms: [companion]});
  const mock = await roomBindingFixture(page, state, currentRoom, [bindingAccount(a, '企业乙已绑定户'),
    bindingAccount(b, '企业甲可选户')], {resolvedHandle});
  await tab.click();
  const card = panel.getByRole('listitem').filter({has: page.getByRole('heading', {name: currentRoom.nickname, exact: true})});
  await card.getByRole('button', {name: /^(加入主播消耗中台|编辑)$/u}).click({timeout: 6_000});
  const dialog = page.getByRole('dialog', {name: '编辑主播'});
  const name = dialog.getByRole('textbox', {name: '主播名称', exact: true});
  const selected = checkboxFor(dialog, a), candidate = checkboxFor(dialog, b);
  await selected.waitFor({timeout: 6_000});
  assert.equal(await name.inputValue(), owner.name);
  assert.equal(await selected.isChecked(), true);
  assert.equal(await candidate.isChecked(), false);
  await candidate.check();
  const updatedName = '从企业甲场次修改的原主播';
  await name.fill(updatedName);
  await dialog.getByRole('button', {name: '保存', exact: true}).click();
  await dialog.waitFor({state: 'hidden'});
  await page.getByText(`已保存「${updatedName}」的主播信息。`, {exact: true}).waitFor();

  assert.equal(await companies.getByRole('radio', {name: '企业甲'}).isChecked(), true);
  assert.equal(await panel.getByRole('heading', {name: companion.nickname, exact: true}).count(), 0);
  assert.deepEqual(mock.reads, [{method: 'GET', query: mock.query}]);
  assert.deepEqual(mock.writes, [{method: 'POST', token: state.csrf,
    input: {id: owner.id, revision: owner.revision, name: updatedName, accounts: [a, b], todayRoom: {...mock.todayRoom, handle: null}}}]);
  assert.deepEqual(state.anchors.map(({id, platformAnchorId}) => [id, platformAnchorId]), [[owner.id, owner.platformAnchorId]]);
});

test('三页键盘可达，手机按官方状态与开播降序展示长 ID 和北京时间', options, async t => {
  const {page, flags, reads, panel, tab, refresh, companies} = await fixture(t, {width: 320, hasTouch: true, accounts: [a, b, c]});
  const unsafe = '<img src="/unsafe" onerror="window.unsafe=1"> 假名夹具';
  const crossDay = Date.parse('2026-12-08T23:59:07+08:00');
  flags.replies.orgalpha = response({coverage: {total: 4, ready: 2, pending: 1, failed: 1}, rooms: [
    room(1, 'LIVING', unsafe, {accounts: [b, c]}),
    room(2, 'PREPARING', '正在准备', {startedAt: now - 7200_000}),
    room(3, 'PAUSE', '暂停测试', {startedAt: now - 10800_000}),
    room(4, 'UNKNOWN', null, {handle: null, startedAt: now - 14400_000}),
    room(5, 'END', '已经下播', {startedAt: now - 18000_000, endedAt: now - 14400_000}),
    room(6, 'LIVING', null, {startedAt: crossDay}),
  ]});
  flags.replies.orgbravo = response({company: 'orgbravo', rooms: [room(1, 'LIVING', '企业乙键盘场次', {accounts: [a]})]});

  const board = page.getByRole('tab', {name: '主播消耗中台'});
  const mapping = page.getByRole('tab', {name: '主播与广告户'});
  assert.deepEqual(await page.getByRole('tab').allTextContents(), ['主播消耗中台', '主播与广告户', '今日直播场次']);
  await board.focus();
  await board.press('ArrowRight');
  assert.equal(await mapping.getAttribute('aria-selected'), 'true');
  assert.deepEqual(reads, []);
  await mapping.press('ArrowRight');
  const living = panel.getByRole('region', {name: '在播 2 场', exact: true});
  await living.waitFor();
  assert.equal(await tab.getAttribute('aria-selected'), 'true');
  assert.deepEqual(await living.getByRole('heading', {level: 4}).allTextContents(), [unsafe, '抖音号 fixture_6']);
  await living.getByText('直播间 ID 91071992547409931', {exact: true}).waitFor();
  await living.getByText('主播 ID 92071992547409931', {exact: true}).waitFor();
  await living.getByText('关联广告户 2 户', {exact: true}).waitFor();
  const start = living.locator('time[datetime="' + new Date(crossDay).toISOString() + '"]');
  assert.equal(await start.textContent(), '2026-12-08 23:59:07');
  await panel.getByRole('region', {name: '已结束 1 场'}).getByText('14:04:05', {exact: true}).waitFor();
  const other = panel.getByRole('region', {name: '其他状态 3 场'});
  for (const label of ['开播准备中', '已暂停', '状态待核']) await other.getByText(label, {exact: true}).waitFor();
  await other.getByRole('heading', {name: '主播 ID 92071992547409934', exact: true}).waitFor();
  for (const label of ['范围为已授权广告户', '共 4 户', '已读取 2 户', '待读取 1 户', '读取失败 1 户']) {
    await panel.getByText(label, {exact: true}).waitFor();
  }
  assert.equal(await panel.locator('img').count(), 0);
  for (const width of [320, 512, 1360]) {
    await page.setViewportSize({width, height: 850});
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, '视口宽 ' + width);
  }
  assert.ok(reads.length);
  assert.deepEqual(new Set(reads.map(({method, search}) => method + search)), new Set(['GET?company=orgalpha']));
  const orgalpha = companies.getByRole('radio', {name: '企业甲'});
  const orgbravo = companies.getByRole('radio', {name: '企业乙'});
  assert.equal(await orgalpha.isChecked(), true);
  await tab.focus();
  await page.keyboard.press('Tab');
  assert.equal(await panel.evaluate(node => document.activeElement === node), true);
  await page.keyboard.press('Tab');
  assert.equal(await orgalpha.evaluate(node => document.activeElement === node), true);
  await page.keyboard.press('ArrowRight');
  assert.equal(await orgbravo.isChecked(), true);
  await panel.getByRole('heading', {name: '企业乙键盘场次'}).waitFor();
  assert.equal(await orgbravo.evaluate(node => document.activeElement === node), true);
  await page.keyboard.press('Tab');
  assert.equal(await refresh.evaluate(node => document.activeElement === node), true);
  await tab.press('ArrowRight');
  assert.equal(await board.getAttribute('aria-selected'), 'true');
  assert.equal(await page.getByRole('tabpanel').count(), 1);
  await board.press('End');
  await panel.getByRole('heading', {name: '企业乙键盘场次'}).waitFor();
  await companies.getByText('企业甲', {exact: true}).tap();
  await living.waitFor();
  await tab.press('Home');
  assert.equal(await board.getAttribute('aria-selected'), 'true');
});

test('链接直达今日场次，授权查完自动呈现场次并把未提供开播时间的房间放在组尾', options, async t => {
  const pending = response({directoryPending: true, observedAt: null, coverage: {total: 0, ready: 0, pending: 0, failed: 0}});
  const {page, flags, panel, tab, refresh} = await fixture(t, {width: 390, fragment: '#today-live-rooms', initialReply: pending});
  const pendingNotice = panel.getByText('正在核实广告户授权，完成后自动显示场次', {exact: true});
  await pendingNotice.waitFor();
  assert.equal(await tab.getAttribute('aria-selected'), 'true');
  assert.equal(await page.getByRole('tabpanel').count(), 1);
  assert.equal(await panel.locator('.today-room-group').count(), 0);
  assert.equal(await panel.getByText('共 0 户', {exact: true}).count(), 0);
  assert.equal(await panel.getByText('企业甲暂无授权广告户。', {exact: true}).count(), 0);

  flags.replies.orgalpha = response({rooms: [
    room(1, 'LIVING', '未提供开播时间的直播', {startedAt: null}),
    room(2, 'LIVING', '较晚开播的直播'),
    room(3, 'LIVING', '较早开播的直播', {startedAt: now - 7200_000}),
    room(4, 'END', '只提供下播时间的直播', {startedAt: null, endedAt: now - 10800_000}),
  ]});
  const living = panel.getByRole('region', {name: '在播 3 场', exact: true});
  await living.waitFor();
  assert.deepEqual(await living.getByRole('heading', {level: 4}).allTextContents(),
    ['较晚开播的直播', '较早开播的直播', '未提供开播时间的直播']);
  await living.getByText('17:04:05', {exact: true}).waitFor();
  const unknownStart = living.locator('.today-room').last();
  await unknownStart.getByText('未提供', {exact: true}).waitFor();
  await unknownStart.getByText('直播间 ID 91071992547409931', {exact: true}).waitFor();
  await unknownStart.getByText('在播', {exact: true}).waitFor();
  const ended = panel.getByRole('region', {name: '已结束 1 场', exact: true});
  await ended.getByText('未提供', {exact: true}).waitFor();
  await ended.getByText('15:04:05', {exact: true}).waitFor();
  await pendingNotice.waitFor({state: 'detached'});

  flags.replies.orgalpha = pending;
  await refresh.click();
  await pendingNotice.waitFor();
  assert.equal(await panel.locator('.today-room-group').count(), 0);
  assert.equal(await panel.getByText('共 0 户', {exact: true}).count(), 0);
});

test('两家企业同一房间各显示一次并独立计数，几十户也只显示合计', options, async t => {
  const orgalphaAccounts = Array.from({length: 64}, (_, index) => ({
    company: 'orgalpha',
    accountId: (90071992547409910n + BigInt(index)).toString(),
  }));
  const accounts = [...orgalphaAccounts, a];
  const {flags, state, tab, panel, companies} = await fixture(t, {width: 320, accounts});
  flags.replies.orgalpha = response({
    coverage: {total: 64, ready: 64, pending: 0, failed: 0},
    rooms: [
      room(1, 'LIVING', '两家都查到的主播', {accounts: orgalphaAccounts}),
      room(2, 'LIVING', '企业甲第二位在播主播', {accounts: orgalphaAccounts.slice(0, 3), startedAt: now - 7200_000}),
      room(3, 'LIVING', '企业甲第三位在播主播', {accounts: [orgalphaAccounts[2]], startedAt: now - 10800_000}),
    ],
  });
  flags.replies.orgbravo = response({company: 'orgbravo', rooms: [
    room(1, 'END', '两家都查到的主播', {accounts: [a], endedAt: now - 600_000}),
    room(4, 'LIVING', '企业乙在播主播', {accounts: [a]}),
  ]});
  await tab.click();

  const living = panel.getByRole('region', {name: '在播 3 场', exact: true});
  const sharedRoom = panel.locator('.today-room').filter({hasText: '直播间 ID 91071992547409931'});
  const headings = living.getByRole('heading', {level: 4});
  await headings.last().waitFor();
  assert.deepEqual(await headings.evaluateAll(nodes => nodes.map(node => {
    const {top, bottom} = node.getBoundingClientRect();
    return top >= 0 && bottom <= innerHeight;
  })), [true, true, true]);
  await panel.getByText('共 64 户', {exact: true}).waitFor();
  assert.equal(await sharedRoom.count(), 1);
  await sharedRoom.getByText('关联广告户 64 户', {exact: true}).waitFor();
  assert.equal(await panel.locator('details, summary, [title], [role="tooltip"]').count(), 0);
  const orgalphaHtml = await panel.innerHTML();
  assert.equal(accounts.some(({accountId}) => orgalphaHtml.includes(accountId)), false);

  await companies.getByText('企业乙', {exact: true}).click();
  const ended = panel.getByRole('region', {name: '已结束 1 场', exact: true});
  await ended.getByRole('heading', {name: '两家都查到的主播'}).waitFor();
  await panel.getByRole('region', {name: '在播 1 场', exact: true}).getByRole('heading', {name: '企业乙在播主播'}).waitFor();
  assert.equal(await sharedRoom.count(), 1);
  await sharedRoom.getByText('关联广告户 1 户', {exact: true}).waitFor();
  await panel.getByText('共 1 户', {exact: true}).waitFor();
  assert.equal(await panel.getByText('企业甲第二位在播主播', {exact: true}).count(), 0);
  assert.equal(await panel.locator('details, summary, [title], [role="tooltip"]').count(), 0);
  const orgbravoHtml = await panel.innerHTML();
  assert.equal(accounts.some(({accountId}) => orgbravoHtml.includes(accountId)), false);

  state.accounts = orgalphaAccounts;
  state.directory.version++;
  flags.replies.orgbravo = response({company: 'orgbravo', coverage: {total: 0, ready: 0, pending: 0, failed: 0}});
  await panel.getByRole('status').getByText('企业乙暂无授权广告户。', {exact: true}).waitFor();
  assert.equal(await companies.getByRole('radio', {name: '企业乙'}).isChecked(), true);
  assert.equal(await sharedRoom.count(), 0);
  await companies.getByText('企业甲', {exact: true}).click();
  await living.getByRole('heading', {name: '企业甲第三位在播主播'}).waitFor();
  await sharedRoom.getByText('关联广告户 64 户', {exact: true}).waitFor();
});

test('初次仅企业乙有授权时默认企业乙，企业甲仍可切换并显示零授权', options, async t => {
  const initialReply = response({coverage: {total: 0, ready: 0, pending: 0, failed: 0}});
  const {flags, reads, tab, panel, companies} = await fixture(t, {accounts: [a], initialReply});
  flags.replies.orgbravo = response({company: 'orgbravo', rooms: [room(1, 'LIVING', '仅企业乙授权场次', {accounts: [a]})]});
  await tab.click();
  await panel.getByRole('heading', {name: '仅企业乙授权场次'}).waitFor();
  assert.deepEqual(new Set(reads.map(({company}) => company)), new Set(['orgbravo']));
  assert.equal(await companies.getByRole('radio', {name: '企业乙'}).isChecked(), true);
  await companies.getByText('企业甲', {exact: true}).click();
  await panel.getByRole('status').getByText('企业甲暂无授权广告户。', {exact: true}).waitFor();
  assert.equal(await panel.locator('.today-room').count(), 0);
});

test('切换企业立即清除旧读数，切回后也舍弃两个迟到回复', options, async t => {
  const {page, flags, tab, panel, companies, refresh, hold} = await fixture(t, {ignoreAbort: true});
  flags.replies.orgalpha = response({rooms: [room(1, 'LIVING', '切换前的企业甲场次')]});
  await tab.click();
  await panel.getByRole('heading', {name: '切换前的企业甲场次'}).waitFor();
  const lateOrgalpha = hold(response({rooms: [room(1, 'LIVING', '迟到的企业甲场次')]}));
  await refresh.click();
  await lateOrgalpha.started.promise;

  const lateOrgbravo = hold(response({company: 'orgbravo', rooms: [room(1, 'LIVING', '迟到的企业乙场次', {accounts: [a]})]}));
  await companies.getByText('企业乙', {exact: true}).click();
  await lateOrgbravo.started.promise;
  assert.equal(await companies.getByRole('radio', {name: '企业乙'}).isChecked(), true);
  assert.equal(await panel.locator('.today-room').count(), 0);
  assert.equal((await panel.locator('#today-live-coverage').textContent()).trim(), '');
  assert.equal(await page.evaluate(() => window.todayFixture.aborts), 1);

  flags.replies.orgalpha = response({rooms: [room(1, 'LIVING', '切回后的企业甲场次')]});
  await companies.getByText('企业甲', {exact: true}).click();
  const current = panel.getByRole('heading', {name: '切回后的企业甲场次'});
  await current.waitFor();
  assert.equal(await page.evaluate(() => window.todayFixture.aborts), 2);
  const replies = await page.evaluate(() => window.todayFixture.replies);
  lateOrgalpha.release.resolve();
  lateOrgbravo.release.resolve();
  await page.waitForFunction(previous => window.todayFixture.replies >= previous + 2, replies);
  assert.equal(await current.count(), 1);
  assert.equal(await panel.getByRole('heading', {name: /迟到的.*场次/u}).count(), 0);
});

test('回执企业或关联广告户与当前授权不符时舍弃场次与覆盖数', options, async t => {
  const {flags, tab, panel, refresh} = await fixture(t);
  const valid = response({rooms: [room(1, 'LIVING', '当前企业已确认场次')]});
  const invalid = [
    response({company: 'orgbravo', rooms: [room(1, 'LIVING', '另一企业的回执', {accounts: [a]})]}),
    response({rooms: [room(1, 'LIVING', '关联另一企业广告户的回执', {accounts: [b, a]})]}),
    response({rooms: [room(1, 'LIVING', '关联本企业已无权限广告户的旧回执', {accounts: [c]})]}),
  ];
  flags.replies.orgalpha = valid;
  await tab.click();
  const current = panel.getByRole('heading', {name: '当前企业已确认场次'});
  for (const reply of invalid) {
    await current.waitFor();
    flags.replies.orgalpha = reply;
    await refresh.click();
    await current.waitFor({state: 'detached'});
    await panel.getByRole('status').getByText('直播场次读取失败。', {exact: true}).waitFor();
    assert.equal(await panel.locator('.today-room').count(), 0);
    assert.equal((await panel.locator('#today-live-coverage').textContent()).trim(), '');
    flags.replies.orgalpha = valid;
    await refresh.click();
  }
  await current.waitFor();
});

test('目录刷新开始或另一家企业撤权时，已有本企场次和在途请求保留', options, async t => {
  const {page, flags, state, reads, tab, panel, refresh, hold} = await fixture(t, {ignoreAbort: true});
  const current = panel.getByRole('heading', {name: '已核实的企业甲场次'});
  flags.replies.orgalpha = response({rooms: [room(1, 'LIVING', '已核实的企业甲场次')]});
  await tab.click();
  await current.waitFor();
  const delayed = hold(response({rooms: [room(1, 'LIVING', '续读后的企业甲场次')]}));
  await refresh.click();
  await delayed.started.promise;
  const requested = reads.length;

  async function advanceDirectory(changes, loading) {
    changes();
    state.directory.version++;
    // The header label confirms the browser applied the corresponding state reply.
    state.connection.pending = loading;
    await page.getByRole('button', {name: loading ? '等待 ChatGPT 登录…' : '连接 ChatGPT', exact: true}).waitFor();
    assert.equal(await current.isVisible(), true);
    await panel.getByText('已读取 1 户', {exact: true}).waitFor();
    assert.equal(await page.evaluate(() => window.todayFixture.aborts), 0);
    assert.equal(reads.length, requested);
  }

  await advanceDirectory(() => { state.directory.loading = true; }, true);
  await advanceDirectory(() => {
    state.directory.loading = false;
    state.accounts = [b];
    state.directory.errors = {orgbravo: '夹具撤权'};
  }, false);
  delayed.release.resolve();
  await panel.getByRole('heading', {name: '续读后的企业甲场次'}).waitFor();
  assert.equal(await current.count(), 0);
});

test('只在选中时自动读场次，区分待读取、部分覆盖、无场次和请求失败', options, async t => {
  const {page, flags, reads, tab, panel, refresh} = await fixture(t);
  const covered = (ready, pending, failed) => response({scope: 'bound',
    coverage: {total: ready + pending + failed, ready, pending, failed}, observedAt: ready ? now : null});
  flags.replies.orgalpha = covered(0, 2, 0);
  await tab.click();
  await panel.getByRole('status').getByText('直播场次尚未读取。', {exact: true}).waitFor();
  flags.replies.orgalpha = covered(1, 0, 1);
  await panel.getByRole('status').getByText('已读取的广告户暂无直播场次。', {exact: true}).waitFor();
  await panel.getByText('范围为已绑定广告户', {exact: true}).waitFor();
  await panel.getByText('读取失败 1 户', {exact: true}).waitFor();
  flags.replies.orgalpha = covered(0, 0, 2);
  await refresh.click();
  await panel.getByText('尚未读到可用场次数据，存在读取失败的广告户。', {exact: true}).waitFor();
  flags.replies.orgalpha = covered(2, 0, 0);
  await refresh.click();
  await panel.getByText('今日暂无直播场次。', {exact: true}).waitFor();
  flags.error = true;
  await refresh.click();
  await panel.getByText('直播场次读取失败。', {exact: true}).waitFor();
  assert.equal(await panel.getByText('内部夹具错误').count(), 0);
  flags.error = false;
  flags.replies.orgalpha = covered(0, 0, 0);
  await refresh.click();
  await panel.getByText('企业甲暂无可读取的已绑定广告户。', {exact: true}).waitFor();
  await page.getByRole('tab', {name: '主播与广告户'}).click();
  const stopped = reads.length;
  await page.waitForResponse(res => res.url().startsWith(origin + '/api/state?') && res.status() === 304);
  assert.equal(reads.length, stopped);
  assert.deepEqual(new Set(reads.map(({method}) => method)), new Set(['GET']));
});

test('授权目录待核时说明覆盖边界，并逐步展示已返回的直播场次', options, async t => {
  const {flags, tab, panel, refresh} = await fixture(t);
  const warning = panel.getByText('企业甲授权目录待核，仅统计已核实广告户', {exact: true});
  const empty = panel.getByText('今日暂无直播场次。', {exact: true});
  flags.replies.orgalpha = response({directoryIncomplete: true, observedAt: null,
    coverage: {total: 2, ready: 0, pending: 2, failed: 0}});
  await tab.click();
  await warning.waitFor();
  await panel.getByText('直播场次尚未读取。', {exact: true}).waitFor();
  assert.equal(await panel.getByText(/最近观测/u).count(), 0);
  assert.equal(await empty.count(), 0);

  flags.replies.orgalpha = response({directoryIncomplete: true, coverage: {total: 2, ready: 1, pending: 1, failed: 0},
    rooms: [room(1, 'LIVING', '已返回的在播场次')]});
  await refresh.click();
  await panel.getByRole('heading', {name: '已返回的在播场次'}).waitFor();
  await panel.getByText('部分广告户尚未读到可用场次数据。', {exact: true}).waitFor();
  await warning.waitFor();

  flags.replies.orgalpha = response({directoryIncomplete: true});
  await refresh.click();
  await panel.getByText('已读取的广告户暂无直播场次。', {exact: true}).waitFor();
  await panel.getByText('已读取 1 户', {exact: true}).waitFor();
  assert.equal(await empty.count(), 0);
  await warning.waitFor();

  flags.replies.orgalpha = response();
  await refresh.click();
  await empty.waitFor();
  await warning.waitFor({state: 'detached'});
});

test('仅从身份与授权户相符的场次定位主播，重复手动刷新合并为一次请求', options, async t => {
  const sameId = {company: 'orgbravo', accountId: b.accountId};
  const {page, flags, state, reads, tab, panel, refresh, hold, companies} = await fixture(t, {accounts: [sameId, b, c]});
  state.anchors = [{id: 'desk-1', name: '工作台主播', platformAnchorId: 'aweme:fixture_1',
    accounts: [b], activeSession: null, ai: {mode: 'off'}, readings: [], history: []}];
  state.directory.version++;
  flags.replies.orgalpha = response({rooms: [room(1, 'LIVING', '官方昵称'), room(2, 'END', '工作台主播', {handle: 'fixture_1', accounts: [c]}),
    room(3, 'END', '官方昵称')]});
  flags.replies.orgbravo = response({company: 'orgbravo', rooms: [room(1, 'LIVING', '企业乙同户号', {accounts: [sameId]})]});
  await page.locator('[data-action="detail"]').waitFor();
  await tab.click();
  const link = panel.getByRole('button', {name: '查看工作台主播的主播中台'});
  await link.waitFor();
  assert.equal(await link.count(), 1);

  await companies.getByText('企业乙', {exact: true}).click();
  await panel.getByRole('heading', {name: '企业乙同户号'}).waitFor();
  assert.equal(await link.count(), 0);
  await companies.getByText('企业甲', {exact: true}).click();
  await link.waitFor();
  const during = hold(flags.replies.orgalpha);
  await refresh.click();
  await during.started.promise;
  const started = reads.length;
  const pending = panel.getByRole('button', {name: '刷新中…'});
  assert.equal(await pending.getAttribute('aria-busy'), 'true');
  await pending.click();
  assert.equal(reads.length, started);
  during.release.resolve();
  await refresh.waitFor();
  await link.click();
  const target = page.getByRole('button', {name: '工作台主播', exact: true});
  assert.equal(await target.getAttribute('aria-expanded'), 'true');
  assert.equal(await target.evaluate(node => node === document.activeElement), true);
  assert.equal(await page.getByRole('tab', {name: '主播消耗中台'}).getAttribute('aria-selected'), 'true');
});

test('撤权、切走、页面隐藏和断线立即清掉场次并舍弃迟到回复', options, async t => {
  const {page, flags, state, reads, tab, panel, refresh, hold} = await fixture(t, {ignoreAbort: true, accounts: [a, b, c]});
  const snapshot = (nickname, account) => response({
    coverage: {total: 1, ready: 1, pending: 0, failed: 0},
    rooms: [room(1, 'LIVING', nickname, {accounts: [account]})],
  });
  const rows = page.locator('#today-live-groups .today-room');
  async function releaseLate(gate, nickname, aborted) {
    const replied = await page.evaluate(() => window.todayFixture.replies);
    gate.release.resolve();
    await page.waitForFunction(previous => window.todayFixture.replies > previous, replied);
    assert.equal(await page.getByText(nickname, {exact: true}).count(), 0);
    assert.equal(await page.evaluate(() => window.todayFixture.aborts), aborted);
  }
  flags.replies.orgalpha = snapshot('撤权前场次', b);
  await tab.click();
  await panel.getByText('撤权前场次', {exact: true}).waitFor();
  const oldScope = hold(snapshot('撤权迟到场次', b));
  await refresh.click();
  await oldScope.started.promise;
  state.accounts = [a, c];
  state.directory.version++;
  flags.replies.orgalpha = snapshot('当前授权场次', c);
  await panel.getByText('当前授权场次', {exact: true}).waitFor();
  assert.equal(await page.getByText('撤权前场次', {exact: true}).count(), 0);
  await releaseLate(oldScope, '撤权迟到场次', 1);

  const oldTab = hold(snapshot('离页迟到场次', c));
  await refresh.click();
  await oldTab.started.promise;
  await page.getByRole('tab', {name: '主播消耗中台'}).click();
  assert.equal(await rows.count(), 0);
  flags.replies.orgalpha = snapshot('重新进入读到的场次', c);
  await tab.click();
  await panel.getByText('重新进入读到的场次', {exact: true}).waitFor();
  await releaseLate(oldTab, '离页迟到场次', 2);

  const oldVisibility = hold(snapshot('后台迟到场次', c));
  await refresh.click();
  await oldVisibility.started.promise;
  await page.evaluate(() => window.setFixtureVisibility('hidden'));
  assert.equal(await rows.count(), 0);
  const stopped = reads.length;
  await page.waitForResponse(res => res.url().startsWith(origin + '/api/state?') && res.status() === 304);
  assert.equal(reads.length, stopped);
  flags.replies.orgalpha = snapshot('回到前台读到的场次', c);
  await page.evaluate(() => window.setFixtureVisibility('visible'));
  await panel.getByText('回到前台读到的场次', {exact: true}).waitFor();
  await releaseLate(oldVisibility, '后台迟到场次', 3);

  const oldConnection = hold(snapshot('断线迟到场次', c));
  await refresh.click();
  await oldConnection.started.promise;
  flags.offline = true;
  await page.getByText('工作台连接中断，正在重试。', {exact: true}).waitFor();
  assert.equal(await rows.count(), 0);
  assert.equal(await refresh.isDisabled(), true);
  await releaseLate(oldConnection, '断线迟到场次', 4);
  flags.offline = false;
  flags.replies.orgalpha = snapshot('重连后的场次', c);
  await page.getByRole('button', {name: '重试连接'}).click();
  await panel.getByText('重连后的场次', {exact: true}).waitFor();
});

test('北京时间换日后清理前一日快照并取消在途读取', options, async t => {
  const {page, flags, tab, panel, refresh, hold} = await fixture(t, {ignoreAbort: true});
  flags.replies.orgalpha = response({rooms: [room(1, 'LIVING', '前一天的在播列表')]});
  await tab.click();
  await panel.getByText('前一天的在播列表', {exact: true}).waitFor();
  const prior = hold(response({rooms: [room(1, 'LIVING', '换日后的迟到回复')]}));
  await refresh.click();
  await prior.started.promise;
  flags.replies.orgalpha = response({
    date: '2026-12-10', observedAt: Date.parse('2026-12-10T00:00:01+08:00'),
    rooms: [room(1, 'LIVING', '换日后仍在播', {observedAt: Date.parse('2026-12-10T00:00:01+08:00')})],
  });
  await page.clock.setFixedTime(flags.replies.orgalpha.observedAt);
  await panel.getByText('换日后仍在播', {exact: true}).waitFor();
  await panel.getByText('2026-12-09 17:04:05', {exact: true}).waitFor();
  assert.equal(await page.getByText('前一天的在播列表', {exact: true}).count(), 0);
  assert.equal(await page.evaluate(() => window.todayFixture.aborts), 1);
  const replies = await page.evaluate(() => window.todayFixture.replies);
  prior.release.resolve();
  await page.waitForFunction(previous => window.todayFixture.replies > previous, replies);
  assert.equal(await page.getByText('换日后的迟到回复', {exact: true}).count(), 0);
});

test('首页状态仍在等待时直接呈现场次，逐场区分新鲜观测、待核实和已结束', options, async t => {
  const stateGate = {started: Promise.withResolvers(), release: Promise.withResolvers()};
  t.after(() => stateGate.release.resolve());
  const knownAt = now - 20_000;
  const snapshot = response({authorizationGeneration: 'generation-1', coverage: {total: 2, ready: 1, pending: 0, failed: 1}, rooms: [
    room(1, 'LIVING', '近期确认在播', {observedAt: knownAt}),
    room(2, 'LIVING', '过期待核实在播', {observedAt: now - 120_000}),
    room(3, 'PAUSE', '过期待核实暂停', {observedAt: now - 240_000}),
    room(4, 'END', '已确认结束', {observedAt: now - 840_000, endedAt: now - 900_000, accounts: [b, c, b]}),
  ]});
  const {page, panel, refresh, reads, hold} = await fixture(t, {fragment: '#today-live-rooms', stateGate, initialReply: snapshot});
  await stateGate.started.promise;
  const living = panel.getByRole('region', {name: '在播 1 场', exact: true});
  const title = living.getByRole('heading', {name: '近期确认在播', exact: true});
  await title.waitFor();
  assert.equal(reads.length, 1);
  const observed = living.locator('.today-room-times div').filter({hasText: '最后观测'}).locator('time');
  assert.equal(await observed.textContent(), '18:03:45');
  assert.equal(await observed.getAttribute('datetime'), new Date(knownAt).toISOString());
  const pending = panel.getByRole('region', {name: '当前待核实 2 场', exact: true});
  await pending.getByText('上次确认在播，当前待核实', {exact: true}).waitFor();
  await pending.getByText('上次确认暂停，当前待核实', {exact: true}).waitFor();
  const ended = panel.getByRole('region', {name: '已结束 1 场', exact: true});
  await ended.getByText('17:50:05', {exact: true}).waitFor();
  await ended.getByText('关联广告户 2 户', {exact: true}).waitFor();

  const delayed = hold(snapshot);
  await refresh.click();
  await delayed.started.promise;
  await page.clock.setFixedTime(knownAt + 120_000);
  await panel.getByRole('region', {name: '当前待核实 3 场', exact: true}).getByRole('heading', {name: '近期确认在播'}).waitFor();
  assert.equal(await panel.getByRole('region', {name: /^在播/u}).count(), 0);
  assert.equal(await ended.isVisible(), true);
  delayed.release.resolve();
  stateGate.release.resolve();
});

test('旧回执无逐场观测时点时保留记录，部分历史待核时不宣告今日无场次', options, async t => {
  const {flags, tab, panel, refresh} = await fixture(t);
  const oldRoom = room(1, 'LIVING', '兼容旧回执', {observedAt: undefined});
  flags.replies.orgalpha = response({rooms: [oldRoom], checkedToday: undefined, oldestObservedAt: undefined, roomDataIncomplete: true});
  await tab.click();
  const pending = panel.getByRole('region', {name: '当前待核实 1 场', exact: true});
  await pending.getByRole('heading', {name: '兼容旧回执'}).waitFor();
  await pending.getByText('上次确认在播，当前待核实', {exact: true}).waitFor();
  const observed = pending.locator('.today-room-times div').filter({hasText: '最后观测'});
  await observed.getByText('未提供', {exact: true}).waitFor();
  const issues = panel.getByRole('status').getByText('部分场次记录待核实。', {exact: true});
  await issues.waitFor();

  flags.replies.orgalpha = response({roomDataIncomplete: true});
  await refresh.click();
  await pending.waitFor({state: 'detached'});
  assert.equal(await issues.isVisible(), true);
  assert.equal(await panel.getByText('今日暂无直播场次。', {exact: true}).count(), 0);
});

test('今日累计核对和最早观测分别显示，全范围新鲜核实后才确认无场次', options, async t => {
  const {flags, tab, panel, refresh} = await fixture(t);
  const coverage = {total: 2, ready: 2, pending: 0, failed: 0};
  flags.replies.orgalpha = response({coverage, oldestObservedAt: now - 240_000});
  await tab.click();
  const empty = panel.getByText('今日暂无直播场次。', {exact: true});
  const uncertain = panel.getByText('上次核对暂未发现直播场次，当前待核实。', {exact: true});
  await uncertain.waitFor();
  await panel.getByText('今日已核对 2 户', {exact: true}).waitFor();
  await panel.getByText('覆盖最早观测 18:00:05', {exact: true}).waitFor();
  await panel.getByText('最近观测 18:04:05（北京时间）', {exact: true}).waitFor();
  assert.equal(await empty.count(), 0);

  flags.replies.orgalpha = response({coverage, checkedToday: undefined, oldestObservedAt: undefined});
  await refresh.click();
  await panel.getByText(/^覆盖最早观测/u).waitFor({state: 'detached'});
  assert.equal(await uncertain.isVisible(), true);

  flags.replies.orgalpha = response({coverage, oldestObservedAt: now - 60_000});
  await refresh.click();
  await empty.waitFor();
});

test('首次目录回执排除已展示旧协议场次的广告户后立即清除场次', options, async t => {
  const stateGate = {started: Promise.withResolvers(), release: Promise.withResolvers()};
  t.after(() => stateGate.release.resolve());
  const initialReply = response({rooms: [room(1, 'LIVING', '目录核实前读到的旧场次', {accounts: [c]})]});
  const {panel, hold} = await fixture(t, {fragment: '#today-live-rooms', stateGate, initialReply});
  const prior = panel.getByRole('heading', {name: '目录核实前读到的旧场次', exact: true});
  await prior.waitFor();
  const authorized = hold(response({rooms: [room(2, 'LIVING', '目录核实后的场次')]}));
  stateGate.release.resolve();
  await authorized.started.promise;
  assert.equal(await prior.count(), 0);
  authorized.release.resolve();
  await panel.getByRole('heading', {name: '目录核实后的场次', exact: true}).waitFor();
});

test('热切回只复用同日同企同代际授权视图，隐藏和离页期间的重授清掉旧代际', options, async t => {
  const first = response({authorizationGeneration: 'orgalpha-1', rooms: [room(1, 'LIVING', '原授权场次')]});
  const next = response({authorizationGeneration: 'orgalpha-2', rooms: [room(2, 'LIVING', '重授后场次')]});
  const {page, flags, state, panel, tab, companies, hold, refresh} = await fixture(t, {
    ignoreAbort: true, todayRoomGenerations: {orgalpha: 'orgalpha-1', orgbravo: 'orgbravo-1'},
  });
  const board = page.getByRole('tab', {name: '主播消耗中台'});
  flags.replies.orgalpha = first;
  await tab.click();
  const prior = panel.getByRole('heading', {name: '原授权场次', exact: true});
  await prior.waitFor();

  await board.click();
  assert.equal(await page.locator('#today-live-groups .today-room').count(), 0);
  const sameTab = hold(first);
  await tab.click();
  await sameTab.started.promise;
  assert.equal(await prior.isVisible(), true);
  sameTab.release.resolve();

  await page.evaluate(() => window.setFixtureVisibility('hidden'));
  assert.equal(await page.locator('#today-live-groups .today-room').count(), 0);
  const foreground = hold(first);
  await page.evaluate(() => window.setFixtureVisibility('visible'));
  await foreground.started.promise;
  assert.equal(await prior.isVisible(), true);
  foreground.release.resolve();

  const orgbravo = response({company: 'orgbravo', authorizationGeneration: 'orgbravo-1',
    rooms: [room(1, 'LIVING', '仅属企业乙的场次', {accounts: [a]})]});
  const otherCompany = hold(orgbravo);
  await companies.getByText('企业乙', {exact: true}).click();
  await otherCompany.started.promise;
  assert.equal(await prior.count(), 0);
  otherCompany.release.resolve();
  await panel.getByRole('heading', {name: '仅属企业乙的场次', exact: true}).waitFor();
  const back = hold(first);
  await companies.getByText('企业甲', {exact: true}).click();
  await back.started.promise;
  assert.equal(await prior.isVisible(), true);
  back.release.resolve();

  await board.click();
  state.directory.todayRoomGenerations.orgalpha = 'orgalpha-2';
  state.directory.version++;
  state.connection.pending = true;
  await page.getByRole('button', {name: '等待 ChatGPT 登录…'}).waitFor();
  const changed = hold(next);
  await tab.click();
  await changed.started.promise;
  assert.equal(await prior.count(), 0);
  changed.release.resolve();
  const current = panel.getByRole('heading', {name: '重授后场次', exact: true});
  await current.waitFor();

  flags.replies.orgalpha = first;
  await refresh.click();
  await panel.getByRole('status').getByText('直播场次读取失败。', {exact: true}).waitFor();
  assert.equal(await prior.count(), 0);
  assert.equal(await current.count(), 0);
});

test('333 户从 6 场变为全失败、全 pending、部分成功空及连续 503 时，在原授权内限时展示上次场次', options, async t => {
  const generation = 'orgalpha-333';
  const accounts = Array.from({length: 333}, (_, index) => ({company: 'orgalpha', accountId: String(90100000000000000n + BigInt(index))}));
  const {page, flags, tab, panel, refresh} = await fixture(t, {accounts, todayRoomGenerations: {orgalpha: generation}});
  const rooms = ['LIVING', 'LIVING', 'PAUSE', 'END', 'END', 'END'].map((status, i) =>
    room(i + 1, status, '测试场次 ' + (i + 1), {accounts: [accounts[i]]}));
  const view = (ready, pending, failed, included = []) => response({authorizationGeneration: generation, authorizationUncertain: false,
    coverage: {total: 333, ready, pending, failed}, observedAt: ready ? now : null, rooms: included});
  const submit = async () => {
    await Promise.all([page.waitForResponse(res => new URL(res.url()).pathname === apiPath), refresh.click()]);
    await refresh.waitFor();
  };
  const pending = panel.getByRole('region', {name: '当前待核实 6 场', exact: true});
  const rows = panel.locator('.today-room');
  flags.replies.orgalpha = view(333, 0, 0, rooms);
  await tab.click();
  await panel.getByRole('region', {name: '在播 2 场', exact: true}).waitFor();
  for (const [ready, waiting, failed] of [[0, 0, 333], [0, 333, 0], [5, 328, 0]]) {
    flags.replies.orgalpha = view(ready, waiting, failed);
    await submit();
    await panel.getByText('读取失败 ' + failed + ' 户', {exact: true}).waitFor();
    await panel.getByText('已读取 ' + ready + ' 户', {exact: true}).waitFor();
    await panel.getByText('待读取 ' + waiting + ' 户', {exact: true}).waitFor();
    assert.equal(await pending.locator('.today-room').count(), 6);
    assert.equal(await pending.getByRole('button').count(), 0);
    assert.equal(await panel.getByRole('region', {name: /^(在播|已结束)/u}).count(), 0);
    assert.equal(await panel.getByText('今日暂无直播场次。', {exact: true}).count(), 0);
    await panel.getByRole('status').getByText(/上次读取的 6 场.*待核实/u).waitFor();
  }
  flags.replies.orgalpha = {...view(0, 0, 0), directoryPending: true, coverage: {total: 0, ready: 0, pending: 0, failed: 0}};
  await submit();
  await panel.getByRole('status').getByText(/正在核实广告户授权/u).waitFor();
  assert.equal(await pending.locator('.today-room').count(), 6);
  assert.equal((await panel.locator('#today-live-coverage').textContent()).trim(), '');
  await page.clock.setFixedTime(now + 118_000);
  for (const status of [429, 502, 504, 503, 503]) {
    flags.error = status;
    await submit();
    assert.equal(await pending.locator('.today-room').count(), 6);
    assert.equal((await panel.locator('#today-live-coverage').textContent()).trim(), '');
    await panel.getByRole('status').getByText(/直播场次读取失败/u).waitFor();
  }
  await page.clock.setFixedTime(now + 120_000);
  await submit();
  assert.equal(await rows.count(), 0);
  flags.error = false;
  flags.replies.orgalpha = {...view(333, 0, 0, rooms), observedAt: now + 120_000};
  await submit();
  assert.equal(await rows.count(), 6);
  flags.replies.orgalpha = {...view(333, 0, 0), oldestObservedAt: now + 120_000, observedAt: now + 120_000};
  await submit();
  await panel.getByText('今日暂无直播场次。', {exact: true}).waitFor();
  flags.replies.orgalpha = view(0, 0, 333);
  await submit();
  assert.equal(await rows.count(), 0);
});

test('333 户授权待核与普通读取失败分别显示，混合回执保留本轮读数并校验授权计数', options, async t => {
  const {flags, panel, page, tab, refresh} = await fixture(t);
  const view = (coverage, authorizationCoverage, rooms = []) => response({coverage, authorizationCoverage, rooms, authorizationUncertain: true});
  const all = {total: 333, ready: 0, pending: 0, failed: 333};
  flags.replies.orgalpha = view(all, {unverified: 333, denied: 0});
  await tab.click();
  await panel.getByText('授权待核实 333 户', {exact: true}).waitFor();
  await panel.getByText('读取失败 0 户', {exact: true}).waitFor();
  assert.equal(await panel.getByText('读取失败 333 户', {exact: true}).count(), 0);
  assert.equal(await panel.getByText(/^已失去授权/u).count(), 0);
  const submit = async () => {
    await Promise.all([page.waitForResponse(res => new URL(res.url()).pathname === apiPath), refresh.click()]);
    await refresh.waitFor();
  };
  flags.replies.orgalpha = view({total: 333, ready: 11, pending: 7, failed: 315}, {unverified: 301, denied: 9},
    [room(1, 'END', '来自已核实广告户的场次')]);
  await submit();
  for (const label of ['共 333 户', '已读取 11 户', '待读取 7 户', '读取失败 5 户', '授权待核实 301 户', '已失去授权 9 户']) {
    await panel.getByText(label, {exact: true}).waitFor();
  }
  await panel.getByRole('heading', {name: '来自已核实广告户的场次'}).waitFor();
  flags.replies.orgalpha = response({coverage: all, authorizationUncertain: true});
  await submit();
  await panel.getByText('读取失败 333 户', {exact: true}).waitFor();
  assert.equal(await panel.getByText(/^授权待核实 \d/u).count(), 0);
  for (const split of [null, {unverified: 334, denied: 0}, {unverified: -1, denied: 0}, {unverified: 1, denied: 0.5}, {unverified: 3}]) {
    flags.replies.orgalpha = view(all, split);
    await submit();
    await panel.getByRole('status').getByText('直播场次读取失败。', {exact: true}).waitFor();
    assert.equal((await panel.locator('#today-live-coverage').textContent()).trim(), '');
  }
});

test('缓存遇到授权待核、明确撤权或完整零授权时立即清除，后续 503 不复现旧卡', options, async t => {
  const generation = 'orgalpha-authority';
  const {page, flags, panel, tab, refresh} = await fixture(t, {todayRoomGenerations: {orgalpha: generation}});
  const current = response({authorizationGeneration: generation, authorizationUncertain: false, rooms: [room(1, 'LIVING', '授权边界内的场次')]});
  const zero = {total: 0, ready: 0, pending: 0, failed: 0};
  await tab.click();
  const submit = async () => {
    await Promise.all([page.waitForResponse(res => new URL(res.url()).pathname === apiPath), refresh.click()]);
    await refresh.waitFor();
  };
  for (const invalid of [
    response({directoryPending: true, coverage: zero, observedAt: null}),
    response({authorizationGeneration: generation, authorizationUncertain: true, coverage: {total: 1, ready: 0, pending: 0, failed: 1}}),
    response({authorizationGeneration: generation, coverage: {total: 1, ready: 0, pending: 0, failed: 1}}),
    response({scope: 'bound', authorizationGeneration: generation, authorizationUncertain: false, coverage: {total: 1, ready: 0, pending: 1, failed: 0}}),
    response({authorizationGeneration: generation, authorizationUncertain: false, coverage: {total: 2, ready: 0, pending: 0, failed: 2}}),
    response({authorizationGeneration: generation, coverage: zero, observedAt: null}),
    401, 403, 409, 503,
  ]) {
    flags.error = false;
    flags.authorizationUncertain = false;
    flags.replies.orgalpha = current;
    await submit();
    await panel.getByRole('heading', {name: '授权边界内的场次'}).waitFor();
    if (typeof invalid === 'number') {
      flags.error = invalid;
      flags.authorizationUncertain = invalid === 503;
    } else flags.replies.orgalpha = invalid;
    await submit();
    assert.equal(await panel.locator('.today-room').count(), 0);
    if (invalid.authorizationUncertain) await panel.getByRole('status').getByText('企业甲广告户授权范围待核实。', {exact: true}).waitFor();
    flags.error = true;
    flags.authorizationUncertain = false;
    await submit();
    assert.equal(await panel.locator('.today-room').count(), 0);
  }
});

test('场次 503 后独立回读工作台授权，遇同户号新代际或移除的关联户均清除旧卡', options, async t => {
  for (const change of ['generation', 'account', 'device']) {
    await t.test(change, async t => {
      const generation = 'scope-before-' + change;
      const {page, state, flags, tab, panel, refresh} = await fixture(t, {todayRoomGenerations: {orgalpha: generation}});
      flags.replies.orgalpha = response({authorizationGeneration: generation, authorizationUncertain: false,
        rooms: [room(1, 'LIVING', '场次请求失败前的卡片')]});
      await tab.click();
      await panel.getByRole('heading', {name: '场次请求失败前的卡片'}).waitFor();
      flags.error = true;
      if (change === 'device') flags.deviceUnverified = true;
      else {
        if (change === 'generation') state.directory.todayRoomGenerations.orgalpha = 'new-scope';
        else state.accounts = [a];
        state.directory.version++;
      }
      await Promise.all([page.waitForResponse(res => new URL(res.url()).pathname === '/api/state' && res.status() === (change === 'device' ? 304 : 200)), refresh.click()]);
      await refresh.waitFor();
      assert.equal(await panel.locator('.today-room').count(), 0);
      if (change === 'device') {
        flags.error = false;
        await refresh.click();
        await panel.getByRole('status').getByText('设备授权待核实，暂时无法显示直播场次。', {exact: true}).waitFor();
        assert.equal(await panel.locator('.today-room').count(), 0);
      }
    });
  }
});

test('已打开的绑定弹窗在场次转为历史时立即锁定，切换企业或工作台掉线后清除待核卡', options, async t => {
  const current = room(1, 'LIVING', '仅供回查的场次');
  const {page, flags, state, tab, panel, refresh, companies} = await fixture(t, {todayRoomGenerations: {orgalpha: bindingGeneration}});
  const read = response({authorizationGeneration: bindingGeneration, authorizationUncertain: false, rooms: [current]});
  const failure = response({authorizationGeneration: bindingGeneration, authorizationUncertain: false,
    coverage: {total: 1, ready: 0, pending: 0, failed: 1}, observedAt: null});
  const mock = await roomBindingFixture(page, state, current, [bindingAccount(b, '测试户')]);
  flags.replies.orgalpha = read;
  await tab.click();
  await panel.getByRole('button', {name: '加入主播消耗中台'}).click();
  const dialog = page.getByRole('dialog');
  await checkboxFor(dialog, b).check();
  flags.replies.orgalpha = failure;
  const stale = panel.getByRole('region', {name: '当前待核实 1 场'});
  await stale.waitFor();
  assert.equal(await dialog.getByRole('button', {name: '保存'}).isDisabled(), true);
  assert.equal(await dialog.getByRole('button', {name: '重新读取'}).isDisabled(), true);
  assert.equal(mock.writes.length, 0);
  await dialog.getByRole('button', {name: '取消'}).click();
  await companies.getByText('企业乙', {exact: true}).click();
  assert.equal(await stale.count(), 0);
  await companies.getByText('企业甲', {exact: true}).click();
  await panel.getByText('读取失败 1 户', {exact: true}).waitFor();
  assert.equal(await stale.count(), 0);
  flags.replies.orgalpha = read;
  await refresh.click();
  await panel.getByRole('region', {name: '在播 1 场'}).waitFor();
  flags.replies.orgalpha = failure;
  await refresh.click();
  await stale.waitFor();
  flags.offline = true;
  await page.getByText('工作台连接中断，正在重试。', {exact: true}).waitFor();
  assert.equal(await stale.count(), 0);
});

test('真实 Chrome 衡量回到场次页到带时间的房间卡片显示', options, async t => {
  const snapshot = response({authorizationGeneration: 'performance-fixture', rooms: [room(1, 'LIVING', '场次首屏夹具')]});
  const {page, flags, tab, panel} = await fixture(t);
  flags.replies.orgalpha = snapshot;
  await tab.click();
  await panel.getByRole('heading', {name: '场次首屏夹具', exact: true}).waitFor();
  const warm = await page.evaluate(() => {
    const board = document.getElementById('tab-board');
    const tabButton = document.getElementById('tab-today-live-rooms');
    const groups = document.getElementById('today-live-groups');
    return Array.from({length: 20}, () => {
      board.click();
      const start = performance.now();
      tabButton.click();
      return {elapsed: performance.now() - start, shown: Boolean(groups.querySelector('.today-room-times div:last-child time'))};
    });
  });
  assert.ok(warm.every(sample => sample.shown));

  const cold = [];
  for (let trial = 1; trial <= 20; trial++) {
    await page.getByRole('tab', {name: '主播消耗中台'}).click();
    await page.clock.setFixedTime(now + trial * 3000);
    const sample = await page.evaluate(() => new Promise(resolve => {
      const groups = document.getElementById('today-live-groups');
      const hasObservation = () => Boolean(groups.querySelector('.today-room-times div:last-child time'));
      const observer = new MutationObserver(() => {
        if (!hasObservation()) return;
        observer.disconnect();
        resolve({elapsed: performance.now() - start, immediate});
      });
      observer.observe(groups, {childList: true});
      const start = performance.now();
      document.getElementById('tab-today-live-rooms').click();
      const immediate = hasObservation();
    }));
    cold.push(sample);
  }
  assert.ok(cold.every(sample => !sample.immediate));
  const p95 = samples => samples.map(sample => sample.elapsed).sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1].toFixed(1);
  t.diagnostic(`本地 Chrome 夹具各 20 次，点击至卡片含时间进入 DOM 的 P95：热切回 ${p95(warm)}ms，过窗口后经一次场次 GET ${p95(cold)}ms`);
});
