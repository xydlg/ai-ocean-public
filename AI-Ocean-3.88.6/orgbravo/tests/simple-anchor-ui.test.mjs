import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
let playwright;
try { playwright = require(process.env.PLAYWRIGHT_PATH || 'playwright'); }
catch (error) { if (process.env.PLAYWRIGHT_PATH || error.code !== 'MODULE_NOT_FOUND') throw error; }

const options = {skip: !playwright && '设置 PLAYWRIGHT_PATH 运行离线浏览器验收', timeout: 30_000};
const now = Date.parse('2026-12-08T18:04:05+08:00');
const origin = 'http://127.0.0.1:44118';
const csrf = 'fixture-csrf';
const a = {company: 'orgbravo', accountId: '90071992547409931'};
const b = {company: 'orgalpha', accountId: '90071992547409932'};
const c = {company: 'orgbravo', accountId: '90071992547409933'};
const d = {company: 'orgalpha', accountId: '90071992547409934'};
const anchorIdentity = 'douyin:fixture_anchor_mapping';
const firstActivity = {observedAt: Date.parse('2026-12-08T10:05:00+08:00'),
  previousZeroAt: Date.parse('2026-12-08T10:03:00+08:00'), edition: 'standard', source: 'oceanengine-api'};
const secondActivity = {observedAt: Date.parse('2026-12-08T10:09:00+08:00'),
  previousZeroAt: null, edition: 'marketing', source: 'oceanengine-browser'};
const sharedId = '91071992547409931';
const unsafeName = '<img src="/unwanted" onerror="window.unsafe=1"> 零消耗夹具';
const secrets = {source: 'fixture-browser-cookie', analysis: 'fixture-bearer-token'};
const metrics = {spendFen: 0, paid: 0, conversions: 0, impressions: null, clicks: 0};
const closedSession = {id: 'morning-1', startSource: 'spend', startedAt: now - 3600_000, endedAt: now - 1800_000,
  businessOrders: {count: 3, status: 'ready'},
  metrics: {sessionSpendFen: 90000, sessionPaid: 3, costPerOrderFen: 30000, partial: false}};
const earlierSession = {id: 'prior-day', startedAt: now - 86_400_000, endedAt: now - 82_800_000,
  businessOrders: {count: 0, status: 'ready'},
  metrics: {sessionSpendFen: 0, sessionPaid: 0, costPerOrderFen: null, partial: false}};
const report = rows => ({rows, total: rows.length, complete: true});
const snapshot = (data, error = null) => ({data, loading: false, updatedAt: now, error, status: 'ok'});
const awemeRow = ({company, accountId}, ...identities) => ({company, accountId, observedAt: now, identities});
function awemeReply(rows, {accounts = [a, b, c, d], progress = {}} = {}) {
  const companies = Object.fromEntries(['orgalpha', 'orgbravo'].map(company => {
    const total = accounts.filter(account => account.company === company).length;
    const cached = rows.filter(row => row.company === company && accounts.some(account =>
      account.company === company && account.accountId === row.accountId)).length;
    const status = progress[company]?.status ?? (cached && cached === total ? 'complete' : 'idle');
    return [company, {total, cached, status, startedAt: status === 'idle' ? null : now - 1000,
      lastCompletedAt: status === 'complete' ? now : null, pending: status === 'running' ? total : 0, failed: 0,
      ...progress[company]}];
  }));
  const sum = key => Object.values(companies).reduce((total, company) => total + company[key], 0);
  return {rows, companies, total: sum('total'), pending: sum('pending'), failed: sum('failed')};
}

function fullReadings(target, accountIndex) {
  const mkRows = prefix => Array.from({length: 31}, (_, i) => ({...metrics,
    id: i === 0 ? sharedId : (BigInt(sharedId) + BigInt(i)).toString(), name: prefix + (i + 1)}));
  const apiGroup = (edition, ad) => ({status: 'ok', totals: {...metrics, spendFen: 145000, conversions: 99},
    dailyReadAt: now, adReadAt: now, materialReadAt: now, apiReports: {
      ad: report(mkRows('API ' + edition + ' ' + ad + ' ' + accountIndex + ' / ')),
      material: report(mkRows('API ' + edition + ' 素材 ' + accountIndex + ' / '))
    }});
  const project = (name, materialName, enabled) => ({...metrics, id: sharedId, name, enabled,
    materialCount: 31, materials: mkRows(materialName)});
  const browserGroup = project => ({...metrics, status: 'ok', platformAt: now, capturedAt: now,
    funnelColumns: {missing: ['进入直播间人数']},
    projectCount: 1, projects: [project]});
  return {...target,
    api: snapshot({statDate: '2026-12-08', collectionStatus: 'ok',
      editionReports: {standard: apiGroup('智擎', '项目'), marketing: apiGroup('标准', '单元')}}),
    browser: snapshot({statDate: '2026-12-08', collectionStatus: 'ok',
      inventory: {complete: true, projectCount: 1, targetTaskCount: 1, projects: [{id: sharedId,
        targetTasks: [{id: '76101', name: '只读溢价任务', detail: null,
          pricing: {pricingMode: 'percent', rate: '30', parentBidFen: 36000, taskBidFen: 46800}}]}]},
      browserEditions: {
        standard: browserGroup(project(accountIndex === 1 ? unsafeName : '浏览器智擎项目 ' + accountIndex, '浏览器智擎素材 ' + accountIndex + ' / ', true)),
        marketing: browserGroup(project('浏览器标准单元 ' + accountIndex, '浏览器标准素材 ' + accountIndex + ' / ', false))
      }}, accountIndex === 2 ? '授权连接中断，cookie=' + secrets.source : null)
  };
}

function initialState() {
  const anchors = [
    {id: 'anchor A', name: '第一位主播', revision: 4, accounts: [a, b],
      deliveryUnits: {count: 6, complete: true, marketingUnits: 2, standardProjects: 1, targetTasks: 3},
      activeSession: {id: 'afternoon-2', startedAt: now - 900_000, platformSessionId: 'platform-live-009'},
      live: {canStartManually: true, canEndManually: true}, sessionNotice: '平台暂未提供下播证据',
      metrics: {todaySpendFen: 145000, sessionSpendFen: 13862, sessionPaid: 8, costPerOrderFen: 1733,
        sessionPartial: true,
        partial: true, issues: ['unobserved_boundary'], sources: {todaySpend: ['oceanengine-api']}},
      businessOrders: {day: '2026-12-08', count: 8, asOf: now, status: 'stale', loading: false,
        partial: false, error: '业务单上游暂未响应'},
      ai: {mode: 'off', version: 0, lastAnalysis: null}, history: [closedSession],
      readings: [{...fullReadings(a, 1), spendActivity: firstActivity}, {...fullReadings(b, 2), spendActivity: secondActivity}]},
    {id: 'second', name: '第二位主播', revision: 2, accounts: [c], platformAnchorId: anchorIdentity,
      activeSession: null, live: {canStartManually: true},
      metrics: {todaySpendFen: 0, sessionSpendFen: null, sessionPaid: null, costPerOrderFen: null, partial: false},
      businessOrders: {day: '2026-12-08', count: 0, asOf: now, status: 'ready', loading: false, partial: false},
      ai: {mode: 'off', version: 0, lastAnalysis: null}, history: [], readings: []}
  ];
  return {csrf, version: '1.01', features: {managedPolicy: true, autonomousManagement: true, manualAwemeDirectory: true}, accounts: [a, b, c, d].map((account, i) => ({...account, name: '授权广告户 ' + (i + 1)})),
    connection: {connected: true, sharing: true}, directory: {loading: false, errors: {}},
    collector: {status: 'ready', accounts: [{...a, access: 'authorized', gap: {reason: 'retention'}, lastSampleAt: now}]}, anchors};
}

let browser;
test.after(async () => browser?.close());

async function newPage(t, viewport = {width: 1370, height: 950}) {
  browser ??= await playwright.chromium.launch({channel: 'chrome', args: ['--disable-background-networking']});
  const page = await browser.newPage({viewport, timezoneId: 'America/New_York'});
  t.after(() => page.close());
  // Live state polls every three seconds. Allow several ticks when a browser capture is also running.
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.clock.setFixedTime(new Date(now));
  return page;
}

async function fixture(t, {viewport, deferHistory = false, extraAnchors = 0, extraAccounts = 0, activeSession = true,
  manualAwemeDirectory = true} = {}) {
  const page = await newPage(t, viewport);
  const data = initialState();
  if (!activeSession) data.anchors[0].activeSession = null;
  if (!manualAwemeDirectory) delete data.features.manualAwemeDirectory;
  for (let i = 0; i < extraAnchors; i++) {
    data.anchors.push({id: randomUUID(), name: '负载主播 ' + (i + 1), revision: 1, accounts: [c],
      activeSession: null, readings: [{...c, api: {data: {}}}], ai: {mode: 'off', version: 0}, history: []});
  }
  for (let i = 0; i < extraAccounts; i++) {
    data.accounts.push({company: i % 2 === 0 ? 'orgbravo' : 'orgalpha',
      accountId: (93071992547409900n + BigInt(i)).toString(), name: '目录夹具广告户 ' + (i + 1)});
  }
  const reads = [], writes = [];
  const gates = new Map();
  const creates = new Set();
  const flags = {offline: false, failDetail: false, conflict: false, dropCreateReply: false, notModified: false};
  const assets = new Map([['/', ['index.html', 'text/html']], ['/app.js', ['app.js', 'text/javascript']], ['/style.css', ['style.css', 'text/css']]]);
  function compact() {
    const view = structuredClone(data);
    if (deferHistory) for (const anchor of view.anchors) {
      Object.assign(anchor, {historyDeferred: true, history: [], historyNextBefore: null});
    }
    for (const anchor of view.anchors) for (const reading of anchor.readings) {
      delete reading.spendActivity;
      for (const kind of ['api', 'browser']) if (reading[kind] && !anchor.name.startsWith('负载主播 ')) reading[kind].data = null;
    }
    return view;
  }
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    const asset = assets.get(url.pathname);
    if (asset) {
      const [file, type] = asset;
      return route.fulfill({contentType: type + '; charset=utf-8',
        body: await readFile(new URL('../src/simple/web/' + file, import.meta.url))});
    }
    const path = url.pathname.replace('/api/', '');
    const anchor = data.anchors.find(item => item.id === url.searchParams.get('id'));
    const ok = json => route.fulfill({json});
    if (req.method() === 'GET') {
      reads.push({path, query: Object.fromEntries(url.searchParams)});
      if (flags.offline) return route.abort('failed');
      if (path === 'state') return flags.notModified && req.headers()['if-none-match'] === '"fixture"' ?
        route.fulfill({status: 304}) : route.fulfill({json: compact(), headers: {ETag: '"fixture"'}});
      if (path === 'aweme-directory') {
        const reply = flags.awemeDirectory === undefined ? awemeReply([], {accounts: data.accounts}) : flags.awemeDirectory;
        const gate = gates.get(path);
        if (gate) {
          gate.started.resolve();
          await gate.release.promise;
        }
        if (reply) return ok(reply);
        const status = flags.awemeStatus ?? 404;
        return route.fulfill({status, json: {error: status === 503 ?
          '暂时无法读取 Ubuntu 抖音号目录，请稍后重试' : '抖音号目录暂不可用'}});
      }
      if (path === 'detail') {
        if (flags.failDetail) return route.fulfill({status: 503, json: {error: '明细暂不可用'}});
        return ok({anchor, csrf});
      }
      if (path === 'history') {
        const gate = gates.get('history-preview');
        if (gate) {
          gate.started.resolve();
          await gate.release.promise;
        }
        if (flags.failHistory) return route.abort('timedout');
        if (deferHistory && (flags.hideHistory || anchor.id !== data.anchors[0].id)) {
          return ok({sessions: [], nextBefore: null, csrf: data.csrf});
        }
        const preview = flags.historyPreview ?? closedSession;
        return ok(url.searchParams.get('before') ? {sessions: [earlierSession], nextBefore: null, csrf: data.csrf} :
          {sessions: [preview], nextBefore: preview.id, csrf: data.csrf});
      }
      if (path === 'session') {
        const gate = gates.get('session');
        if (gate) {
          gate.started.resolve();
          await gate.release.promise;
        }
        const selected = url.searchParams.get('sessionId') === closedSession.id ? closedSession : earlierSession;
        const pendingOrders = flags.pendingSessionOnce;
        flags.pendingSessionOnce = false;
        return ok({csrf, session: {...selected, ...(pendingOrders && {businessOrders: {count: null, status: 'pending'}}),
          accounts: [{...a, editions: [{edition: 'standard', statDate: '2026-12-08', spendFen: 90000, paid: 3,
            spendSource: 'oceanengine-browser', measuredFrom: closedSession.startedAt, measuredTo: closedSession.endedAt, issues: []}]}]}});
      }
      return route.fulfill({status: 404, json: {error: '夹具未定义该路径'}});
    }
    const body = req.postDataJSON();
    writes.push({path, body, csrf: req.headers()['x-csrf-token']});
    await gates.get(path)?.promise;
    if (flags.offline) return route.abort('failed');
    if (path === 'aweme-directory/refresh') {
      if (flags.awemeRefreshError) return route.fulfill({status: flags.awemeRefreshError, json: {error: '更新目录请求失败'}});
      if (!flags.awemeRefresh) throw new Error('夹具未授权更新抖音号目录');
      return route.fulfill({status: 202, json: flags.awemeRefresh(body)});
    }
    const owner = data.anchors.find(item => item.id === body.id);
    if (path === 'anchor-goals') {
      if (owner.businessGoals.revision !== body.revision) return route.fulfill({status: 409, json: {error:'目标已变化'}});
      owner.businessGoals = {revision: body.revision + 1, targetCostFen: body.targetCostFen, spendAlertFen: body.spendAlertFen};
      return ok(compact());
    }
    if (path === 'accounts' || path === 'collect') return ok(compact());
    if (path === 'confirm-room') {
      const room = owner.liveRoomMonitor.roomChoices.find(item => item.roomId === body.roomId);
      owner.activeSession = {...owner.activeSession, platformSessionId: room.roomId, startedAt: room.startedAt, startSource: 'platform'};
      if (body.scope === 'anchor') owner.platformAnchorId = body.platformAnchorId;
      owner.liveRoomMonitor = {state: 'living', observedAt: now, roomId: room.roomId};
      owner.revision++;
      return ok(compact());
    }
    if (path === 'anchor') {
      if (flags.conflict) {
        flags.conflict = false;
        owner.revision++;
        owner.name = '第二位主播（另页已改）';
        return route.fulfill({status: 409, json: {error: '主播信息已更新'}});
      }
      if (owner) Object.assign(owner, body, {revision: owner.revision + 1});
      else if (!creates.has(body.requestId)) {
        const {requestId, ...record} = body;
        creates.add(requestId);
        data.anchors.push({...record, id: 'new-anchor', revision: 1, activeSession: null, readings: [],
          metrics: {}, ai: {mode: 'off', version: 0}, history: []});
        if (flags.dropCreateReply) {
          flags.dropCreateReply = false;
          return route.abort('failed');
        }
      }
      return ok(compact());
    }
    if (path === 'mode') {
      if (body.revision !== owner.revision || body.modeVersion !== owner.ai.version ||
          body.sessionId !== (owner.activeSession?.id ?? null)) return route.fulfill({status: 409, json: {error: '场次已变化'}});
      owner.ai = {mode: body.mode, version: owner.ai.version + 1, lastAnalysis: body.mode === 'off' ? null : {
        at: now, summary: '人工复核较早场次。Authorization: Bearer ' + secrets.analysis,
        actions: [{at: now, ...a, projectId: sharedId, action: 'pause', status: 'verified', reason: '夹具回读可核实'}]
      }};
      if (body.mode === 'analysis') Object.assign(owner.ai, flags.analysisState);
      if (body.mode === 'managed') owner.ai.managedPolicy = body.managedPolicy;
      return ok(compact());
    }
    if (path === 'start' || path === 'end') {
      owner.activeSession = path === 'start' ? {id: 'manual-2', startedAt: now} : null;
      owner.revision++;
      owner.ai = {mode: 'off', version: owner.ai.version + 1, lastAnalysis: null};
      return ok(compact());
    }
    return route.fulfill({status: 404, json: {error: '夹具未定义该操作'}});
  });
  await page.goto(origin + '/');
  await page.getByRole('button', {name: data.anchors[0].name, exact: true}).waitFor();
  return {page, data, reads, writes, flags, gates,
    row: name => page.locator('.anchor-row').filter({has: page.getByRole('button', {name, exact: true})})};
}

test('点击分析立即在本主播行显示核验，模型开始后显示分析，托管表单按本场选择广告户', options, async t => {
  const {page, data, row, flags, gates} = await fixture(t);
  const anchor = data.anchors[0];
  anchor.live.openingProjectCount = 0;
  await page.reload();
  const first = row(anchor.name);
  const second = row(data.anchors[1].name);
  const mode = label => first.getByRole('button', {name: label, exact: true});
  const opening = /开播前(?:核实项目|已确认开启的原有智擎项目) 0 个/u;
  await mode('分析').waitFor();
  assert.doesNotMatch(await first.innerText(), opening);
  await mode('托管').click();
  const managed = page.getByRole('dialog', {name: '本场托管条件'});
  await managed.getByLabel('本场托管广告户').waitFor();
  await managed.getByRole('button', {name: '取消'}).click();

  const gate = Promise.withResolvers();
  gates.set('mode', gate);
  flags.analysisState = {running: true, phase: 'verifying', lastAnalysis: null, error: '较早一轮的错误'};
  const waiting = first.getByRole('table', {name: '本轮广告建议', exact: true})
    .getByRole('cell', {name: /等待首次分析结果/u});
  try {
    await mode('分析').click();
    await first.getByRole('status').filter({hasText: '正在核验…'}).waitFor();
    await waiting.waitFor();
    assert.doesNotMatch(await second.innerText(), /正在核验|等待首次分析结果/u);
    assert.equal(await mode('分析').getAttribute('aria-pressed'), 'false');
  } finally {
    gate.resolve();
    gates.delete('mode');
  }
  await first.getByRole('button', {name: '分析', exact: true, pressed: true}).waitFor();
  await first.getByText('正在核验…', {exact: true}).waitFor();
  assert.equal(await waiting.isVisible(), true);
  assert.doesNotMatch(await first.innerText(), /较早一轮的错误|开播前核实项目 0 个/u);
  anchor.ai.phase = 'analyzing';
  await first.getByText('正在分析…', {exact: true}).waitFor();
  assert.equal(await waiting.isVisible(), true);
  assert.doesNotMatch(await first.innerText(), opening);
  Object.assign(anchor.ai, {running: false, phase: null, error: '本轮模型请求失败'});
  await first.getByText('本轮模型请求失败', {exact: true}).waitFor();
  assert.equal(await waiting.isVisible(), true);
  assert.doesNotMatch(await first.innerText(), /正在核验|正在分析/u);
  await mode('监控').click();
  await first.getByRole('button', {name: '监控', exact: true, pressed: true}).waitFor();
  assert.equal(await waiting.count(), 0);
  assert.doesNotMatch(await first.innerText(), opening);
});

test('切入分析时若场次变化，显示服务端原因并结束本地核验提示', options, async t => {
  const {page, data, row, gates} = await fixture(t);
  const anchor = data.anchors[0], first = row(anchor.name);
  const gate = Promise.withResolvers();
  gates.set('mode', gate);
  try {
    await first.getByRole('button', {name: '分析', exact: true}).click();
    await first.getByText('正在核验…', {exact: true}).waitFor();
    anchor.revision++;
  } finally {
    gate.resolve();
    gates.delete('mode');
  }
  await page.getByText('场次已变化', {exact: true}).waitFor();
  await first.getByText('正在核验…', {exact: true}).waitFor({state: 'detached'});
  assert.equal(await first.getByRole('button', {name: '监控', exact: true}).getAttribute('aria-pressed'), 'true');
});

test('旧后台未返回阶段时，仅在有本轮已提交输入后显示正在分析', options, async t => {
  const {page, data, row} = await fixture(t);
  const anchor = data.anchors[0];
  Object.assign(anchor.ai, {mode: 'analysis', running: true, lastInput: {submitted: true, at: now - 5000},
    lastAnalysis: {at: now - 1000, summary: '上一轮分析'}});
  await page.reload();
  const first = row(anchor.name);
  await first.getByText('正在核验…', {exact: true}).waitFor();
  anchor.ai.lastInput.at = now;
  await first.getByText('正在分析…', {exact: true}).waitFor();
});

test('分析等待首份读数时区分采集与授权，提供下次分析时间且经营目标可用', options, async t => {
  const {page, data, row, writes} = await fixture(t);
  const anchor = data.anchors[0], first = row(anchor.name);
  anchor.businessGoals = {revision: 0, targetCostFen: null, spendAlertFen: null};
  Object.assign(anchor.ai, {mode: 'analysis', nextAnalysisAt: now + 120_000,
    error: '等待主播名下广告户的当日采集数据和有效授权',
    lastInput: {at: now - 1000, submitted: false, accounts: anchor.accounts.map(account => ({...account, permission: 'authorized'}))}});
  const api = anchor.readings[0].api;
  Object.assign(api, {status: 'ok', updatedAt: now, statDate: '2026-12-08', stale: true});
  await page.reload();
  await first.getByText(/上轮分析未取得当日有效读数 · 下次分析/u).waitFor();
  await first.getByRole('button', {name: anchor.name + '的经营目标'}).click();
  const dialog = page.getByRole('dialog', {name: '主播经营目标'});
  await dialog.waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  api.stale = false;
  await first.getByText(/已收到新的当日采集数据 · 下次分析/u).waitFor();
  anchor.ai.lastInput.accounts[0].permission = 'unavailable';
  await first.getByText(/上轮分析有 1 个广告户的读取授权待核 · 下次分析/u).waitFor();
  anchor.ai.error = '模型连接失败';
  await first.getByText('模型连接失败', {exact:true}).waitFor();
  assert.deepEqual(writes, []);
});

test('主播明细可从同时在播的房间选择并确认，仅提交用户选定的本场范围', options, async t => {
  const {page, data, writes} = await fixture(t);
  const anchor = data.anchors[0];
  anchor.platformAnchorId = null;
  anchor.activeSession = {id: 'spend-session', startSource: 'spend', startedAt: now - 100_000};
  anchor.liveRoomMonitor = {state: 'unconfigured', observedAt: now, roomChoices: [
    {handle: 'hostA', nickname: '甲直播间', roomId: '11111', startedAt: now - 240_000},
    {handle: 'hostB', nickname: '乙直播间', roomId: '22222', startedAt: now - 190_000},
  ]};
  await page.reload();
  await page.getByRole('button', {name: anchor.name, exact: true}).click();
  await page.getByRole('heading', {name: '按官方开播时间核对本场'}).waitFor();
  assert.equal(await page.getByRole('button', {name: '仅关联本场'}).count(), 2);
  await page.getByText('甲直播间', {exact: true}).waitFor();
  const secondRoom = page.locator('[data-room-id="22222"]');
  page.once('dialog', dialog => dialog.dismiss());
  await secondRoom.filter({hasText: '关联本场并设为常用'}).click();
  assert.ok(!writes.some(call => call.path === 'confirm-room'));
  page.once('dialog', dialog => dialog.accept());
  await secondRoom.filter({hasText: '仅关联本场'}).click();
  await page.getByText('平台已报开播', {exact: true}).waitFor();
  const confirmed = writes.filter(call => call.path === 'confirm-room');
  assert.equal(confirmed.length, 1);
  assert.deepEqual(confirmed[0].body, {id: anchor.id, revision: 4, sessionId: 'spend-session',
    roomId: '22222', platformAnchorId: 'aweme:hostB', scope: 'session'});
});

test('指令按户号定位主播，键盘取消返回原处，切换视图后可找回未提交的草稿', options, async t => {
  const {page, writes} = await fixture(t, {viewport: {width: 320, height: 800}});
  const second = page.getByRole('button', {name: '第二位主播', exact: true});
  const dialog = page.getByRole('dialog', {name: '工作台指令'});
  const query = dialog.getByRole('combobox');
  await second.focus();
  await page.keyboard.press('Control+k');
  await query.fill('未匹配的名称');
  assert.equal(await dialog.getByRole('option').count(), 0);
  await query.press('Enter');
  await dialog.getByText(/没有匹配的指令/u).waitFor();
  await query.press('Escape');
  assert.equal(await second.evaluate(node => node === document.activeElement), true);

  await page.getByLabel('查找主播').fill('第二位主播');
  await page.getByRole('button', {name: '指令', exact: true}).click();
  await query.fill('主播明细');
  await query.press('ArrowDown');
  assert.match(await dialog.getByRole('option', {selected: true}).innerText(), /第二位主播/u);
  await query.fill(b.accountId);
  assert.match(await dialog.getByRole('option', {selected: true}).innerText(), new RegExp(b.accountId));
  await query.press('Enter');
  const first = page.getByRole('button', {name: '第一位主播', exact: true});
  assert.equal(await page.getByLabel('查找主播').inputValue(), '');
  assert.equal(await first.getAttribute('aria-expanded'), 'true');
  assert.equal(await first.evaluate(node => node === document.activeElement), true);

  await page.keyboard.press('Meta+k');
  await query.fill('添加主播');
  await query.press('Enter');
  const name = page.getByLabel('主播名称', {exact: true});
  await name.fill('待确认的绑定');
  await page.getByRole('tab', {name: '主播消耗中台'}).click();
  await page.keyboard.press('Control+k');
  await query.fill('继续编辑');
  await dialog.getByRole('option').click();
  assert.equal(await name.inputValue(), '待确认的绑定');
  assert.equal(await name.evaluate(node => node === document.activeElement), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(writes, []);
});

test('指令已选主播从后台移除后，回车保留搜索且不会打开另一位主播', options, async t => {
  const {page, data, writes} = await fixture(t);
  await page.keyboard.press('Control+k');
  const dialog = page.getByRole('dialog', {name: '工作台指令'});
  const query = dialog.getByRole('combobox');
  await query.fill('主播明细');
  await dialog.getByRole('option', {name: /第一位主播/u, selected: true}).waitFor();
  data.anchors.shift();
  await dialog.getByRole('option', {name: /第一位主播/u}).waitFor({state: 'detached'});
  assert.equal(await dialog.getByRole('option', {selected: true}).count(), 0);
  await query.press('Enter');
  await query.press('ArrowDown');
  await dialog.getByRole('option', {name: /第二位主播/u, selected: true}).waitFor();
  await query.press('Enter');
  assert.equal(await page.getByRole('button', {name: '第二位主播', exact: true}).getAttribute('aria-expanded'), 'true');
  assert.deepEqual(writes, []);
});

test('投放单元在本场总消耗后按日展示已核实数量、下限或待核实，展开分项只用首页数据', options, async t => {
  const {page, data, row, reads} = await fixture(t);
  assert.deepEqual((await page.locator('.roster-head span').allTextContents()).slice(3, 6), ['本场总消耗', '投放单元', '本场总出单']);
  const first = row('第一位主播');
  const toggle = first.locator('summary[data-section="delivery-units"]');
  const breakdown = toggle.locator('..');
  await toggle.click();
  assert.match(await breakdown.innerText(), /今日消耗 > 0\.10 元/u);
  for (const detail of ['标准版单元 2', '智擎项目 1', '定向溢价任务 3']) await breakdown.getByText(detail, {exact: true}).waitFor();
  for (const width of [1061, 760, 320]) {
    await page.setViewportSize({width, height: 900});
    assert.ok(await first.locator('.line').evaluate(el => el.scrollWidth <= el.clientWidth));
  }
  await first.locator('.metric-label').filter({hasText: '投放单元'}).waitFor();
  data.anchors[0].deliveryUnits = {count: 4, complete: false, marketingUnits: 3, standardProjects: 1, targetTasks: null};
  data.anchors[1].deliveryUnits = {count: 0, complete: true, marketingUnits: 0, standardProjects: 0, targetTasks: 0};
  await page.reload();
  await first.getByLabel('投放单元 至少 4', {exact: true}).waitFor();
  await row('第二位主播').getByLabel('投放单元 0', {exact: true}).waitFor();
  await toggle.click();
  await breakdown.getByText('定向溢价任务 待核实', {exact: true}).waitFor();
  assert.ok(reads.every(({path}) => path === 'state'));
});

test('桌面与手机展开同户两路与两版明细，零值、缺口、大 ID 和第 31 条均可核对', options, async t => {
  const {page, row, reads, flags} = await fixture(t);
  const first = row('第一位主播');
  assert.deepEqual(reads.map(read => read.path), ['state']);
  assert.equal(reads[0].query.view, 'center');
  assert.deepEqual(await page.getByRole('tab').allTextContents(), ['主播消耗中台', '主播与广告户', '今日直播场次']);
  assert.match(await page.locator('#stat-date').innerText(), /2026-12-08.*北京时间/u);
  await page.locator('.roster-head').getByText('本场总出单', {exact: true}).waitFor();
  assert.deepEqual(await first.locator('.metric-value').allTextContents(), ['¥1,450.00', '¥138.62', '6', '8 单', '¥17.33']);
  assert.equal(await first.getByLabel('本场总消耗 ¥138.62').locator('..').locator('.meta').innerText(), '开下播边界采样待核');
  assert.doesNotMatch(await first.locator('.line-sources').innerText(), /开下播边界采样待核/u);
  const orders = first.getByLabel('本场总出单 8 单', {exact: true}).locator('..');
  assert.match(await orders.innerText(), /企业乙订单 API/u);
  assert.match(await orders.innerText(), /上次读数/u);
  assert.doesNotMatch(await orders.innerText(), /待核/u);
  assert.doesNotMatch(await first.locator('.line').innerText(), /窗口观测|巨量归因/u);
  assert.deepEqual(await row('第二位主播').locator('.metric-value').allTextContents(), ['¥0.00', '—', '待核实', '—', '—']);
  assert.match(await first.locator('.line-sources').innerText(), /远端样本已过保留期/u);
  await first.locator('.line-session').getByText('平台已报开播', {exact: true}).waitFor();
  assert.match(await first.locator('.line-session').innerText(), /平台暂未提供下播证据/u);
  await first.getByRole('button', {name: '登记下播', exact: true}).waitFor();

  flags.failDetail = true;
  await first.getByRole('button', {name: '第一位主播'}).click();
  await first.getByText('明细暂不可用', {exact: true}).waitFor();
  assert.equal(await first.locator('.spend-activity').count(), 0);
  flags.failDetail = false;
  await first.getByRole('button', {name: '重试明细'}).click();
  const account1 = first.locator('.account-detail').nth(0);
  const account2 = first.locator('.account-detail').nth(1);
  await account1.getByText('远端样本已过保留期', {exact: true}).waitFor();
  await account2.getByText(/cookie=［已隐藏］/u).waitFor();
  await account1.locator('.account-title').getByText('10:05 首次正消耗读数 · 智擎版 API（同版同来源上次零值 10:03）', {exact: true}).waitFor();
  const firstFrame = account2.locator('.spend-activity');
  await firstFrame.waitFor();
  assert.equal(await firstFrame.innerText(), '10:09 首次正消耗读数 · 标准版 浏览器');
  assert.match(await first.locator('.business-orders').innerText(), /本场订单（企业乙订单 API）\s+8 单\s+上次读数/u);
  assert.doesNotMatch(await first.locator('.business-orders').innerText(), /待核/u);
  assert.deepEqual(await first.locator('.metric-value').allTextContents(), ['¥1,450.00', '¥138.62', '6', '8 单', '¥17.33']);
  assert.doesNotMatch(await first.innerText(), new RegExp(secrets.source));
  const api = account1.locator('.source-panel').nth(0);
  const browserSource = account1.locator('.source-panel').nth(1);
  assert.match(await api.innerText(), /最近成功读取.*18:04:05/u);
  await api.locator('summary').filter({hasText: '智擎版'}).click();
  const adReport = api.locator('.source-section').filter({has: page.getByRole('heading', {name: '项目明细'})});
  await adReport.getByRole('button', {name: /查看更多/u}).click();
  await adReport.getByText('API 智擎 项目 1 / 31', {exact: true}).waitFor();
  const materialReport = api.locator('.source-section').filter({has: page.getByRole('heading', {name: '素材明细'})});
  await materialReport.getByRole('button', {name: /查看更多/u}).click();
  await materialReport.getByText('API 智擎 素材 1 / 31', {exact: true}).waitFor();
  await api.locator('summary').filter({hasText: '标准版'}).click();
  await api.getByText('API 标准 单元 1 / 1', {exact: true}).waitFor();

  await browserSource.locator('summary').filter({hasText: '智擎版'}).click();
  assert.doesNotMatch(await browserSource.innerText(), /缺少漏斗列|缺少.*进入直播间人数/u);
  await browserSource.locator('summary').filter({hasText: unsafeName}).click();
  assert.equal(await first.locator('img').count(), 0);
  assert.equal(await page.evaluate(() => window.unsafe), undefined);
  const project = browserSource.locator('.project-body');
  await project.getByRole('button', {name: /查看更多/u}).click();
  const finalMaterial = project.getByRole('row').filter({hasText: '浏览器智擎素材 1 / 31'});
  await finalMaterial.waitFor();
  assert.deepEqual((await finalMaterial.getByRole('cell').allTextContents()).slice(2), ['¥0.00', '未记录', '0']);
  await browserSource.locator('summary').filter({hasText: '标准版'}).click();
  const unit = browserSource.locator('summary').filter({hasText: '浏览器标准单元 1'});
  assert.match(await unit.innerText(), new RegExp(sharedId));
  await browserSource.getByText('浏览器标准素材 1 / 1', {exact: true}).waitFor({state: 'hidden'});
  await unit.click();
  await browserSource.getByText('浏览器标准素材 1 / 1', {exact: true}).waitFor();
  assert.equal(await account2.locator('details[open]').count(), 0);

  flags.pendingSessionOnce = true;
  await first.locator('summary').filter({hasText: '场次历史'}).click();
  await first.locator('.history summary').filter({hasText: '17:04:05'}).click();
  await first.getByText('浏览器采集', {exact: true}).last().waitFor();
  await first.locator('.history').getByText('¥900.00', {exact: true}).first().waitFor();
  await first.locator('.history').getByText('每单成本', {exact: true}).waitFor();
  await first.locator('.history').getByText('¥300.00', {exact: true}).waitFor();
  assert.doesNotMatch(await browserSource.innerText(), /归因付费|付费次数/u);
  await first.locator('.history').getByText('绑定户 API 消耗增加', {exact: true}).waitFor();
  await first.getByRole('button', {name: '加载更多场次'}).click();
  await first.getByRole('button', {name: '加载更多场次'}).click();
  await first.locator('.history summary').filter({hasText: '12/07'}).waitFor();
  assert.deepEqual(reads.filter(read => read.path === 'history').map(read => read.query.before), [undefined, closedSession.id]);

  await page.setViewportSize({width: 390, height: 844});
  await orders.getByText('本场总出单', {exact: true}).waitFor();
  await orders.getByText('8 单', {exact: true}).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const sourcePanels = await account1.locator('.source-panel').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
  assert.ok(sourcePanels[1] > sourcePanels[0], '窄屏时两路明细从同一广告户下纵向展开');
});

test('两版 API 日报和明细显示三项派生指标，手机可横滚至千次展示成本', options, async t => {
  const {page, row, data, reads, writes} = await fixture(t);
  const reading = data.anchors[0].readings[0];
  const {standard, marketing} = reading.api.data.editionReports;
  const complete = {spendFen: 123456, impressions: 10000, clicks: 468, conversions: 36,
    ctrPercent: 4.68, cpcFen: 264, cpmFen: 12346, costPerConversionFen: 3429};
  standard.totals = complete;
  standard.skippedReports = ['material'];
  delete standard.apiReports.material;
  Object.assign(standard.apiReports.ad.rows[0], complete);
  Object.assign(standard.apiReports.ad, {rows:standard.apiReports.ad.rows.slice(0, 1), sampledRows:31,
    total:32, complete:false, spendFilterMinFen:1});
  marketing.totals = {spendFen: 0, impressions: 200, clicks: 0, conversions: 0,
    ctrPercent: 0, cpcFen: null, cpmFen: 0};
  Object.assign(marketing.apiReports.ad.rows[0], complete, {cpmFen: null});
  delete marketing.apiReports.ad.rows[0].cpcFen;
  Object.assign(marketing.apiReports.material.rows[0], {spendFen: 0, impressions: 100, clicks: 40, conversions: 1,
    ctrPercent: 40, cpcFen: 0, cpmFen: 0});
  Object.assign(marketing.apiReports.material.rows[1], {spendFen: 0, impressions: 0, clicks: 0, conversions: 0,
    ctrPercent: null, cpcFen: null, cpmFen: null});
  const outsideRequests = [];
  page.on('request', request => {
    if (new URL(request.url()).origin !== origin) outsideRequests.push(request.url());
  });

  const first = row('第一位主播');
  await first.getByRole('button', {name: '第一位主播'}).click();
  const account = first.locator('.account-detail').first();
  const api = account.locator('.source-panel').first();
  const [smart, legacy] = [0, 1].map(index => api.locator('details.edition').nth(index));
  await smart.locator('summary').click();
  await legacy.locator('summary').click();
  await smart.getByText(/已读取 31 \/ 32 条 · 部分覆盖 · 今日有消耗 1 条/u).waitFor();
  assert.equal(await legacy.getByText(/今日有消耗/u).count(), 0);
  const headings = ['消耗', '展示', '点击', '平台转化', '点击率', '平均点击成本', '千次展示成本'];
  const completeText = ['¥1,234.56', '10,000', '468', '36', '4.68%', '¥2.64', '¥123.46'];
  const totals = edition => edition.locator('.edition-body > .facts > div').evaluateAll(nodes =>
    nodes.map(node => [node.querySelector('dt').textContent, node.querySelector('dd').textContent]));
  assert.deepEqual(await totals(smart), headings.map((label, i) => [label, completeText[i]]));
  const zeroText = ['¥0.00', '200', '0', '0', '0.00%', '—', '¥0.00'];
  assert.deepEqual(await totals(legacy), headings.map((label, i) => [label, zeroText[i]]));

  const displayRow = async (edition, heading, firstHeader, rowName) => {
    const report = edition.locator('.source-section').filter({has: page.getByRole('heading', {name: heading, exact: true})});
    assert.deepEqual(await report.getByRole('columnheader').allTextContents(), [firstHeader, ...headings]);
    const cells = report.getByRole('row').filter({has: page.getByText(rowName, {exact: true})}).getByRole('cell');
    return (await cells.allTextContents()).slice(1);
  };
  assert.deepEqual(await displayRow(smart, '项目明细', '项目', 'API 智擎 项目 1 / 1'), completeText);
  assert.equal(await smart.getByRole('heading', {name: '素材明细', exact: true}).count(), 0);
  assert.deepEqual(await displayRow(legacy, '单元明细', '单元', 'API 标准 单元 1 / 1'),
    [...completeText.slice(0, 5), '—', '—']);
  assert.deepEqual(await displayRow(legacy, '素材明细', '素材', 'API 标准 素材 1 / 1'),
    ['¥0.00', '100', '40', '1', '40.00%', '¥0.00', '¥0.00']);
  assert.deepEqual(await displayRow(legacy, '素材明细', '素材', 'API 标准 素材 1 / 2'),
    ['¥0.00', '0', '0', '0', '—', '—', '—']);
  assert.equal(await api.getByText('每次平台转化成本', {exact: true}).count(), 0);
  assert.equal(await api.getByText('¥34.29', {exact: true}).count(), 0);
  await first.getByLabel('每单成本 ¥17.33', {exact: true}).waitFor();

  const browserSource = account.locator('.source-panel').nth(1);
  await browserSource.locator('summary').filter({hasText: '智擎版'}).click();
  await browserSource.locator('summary').filter({hasText: unsafeName}).click();
  assert.deepEqual(await browserSource.getByRole('columnheader').allTextContents(), ['素材', '开关', '消耗', '展示', '点击']);
  await page.setViewportSize({width: 390, height: 844});
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const materialSection = legacy.locator('.source-section').filter({has: page.getByRole('heading', {name: '素材明细', exact: true})});
  const scroll = await materialSection.getByRole('region', {name: '明细表'}).evaluate(region => {
    region.scrollLeft = region.scrollWidth;
    const lastColumn = region.querySelector('th:last-child');
    return {offset: region.scrollLeft, lastHeading: lastColumn.textContent,
      rightColumnVisible: lastColumn.getBoundingClientRect().right <= region.getBoundingClientRect().right + 1};
  });
  assert.equal(scroll.lastHeading, '千次展示成本');
  assert.ok(scroll.offset > 0 && scroll.rightColumnVisible);
  const table = materialSection.getByRole('region', {name: '明细表'});
  await materialSection.getByRole('button', {name: /查看更多/u}).click();
  assert.equal(await table.evaluate(region => region.scrollLeft), scroll.offset);
  assert.equal(await table.evaluate(region => document.activeElement === region), true);
  const position = await page.evaluate(() => { window.scrollTo(0, 400); return window.scrollY; });
  // Click the sticky tab where the operator sees it. Locator.click() scrolls it back to its layout position first.
  const stickyTab = await page.getByRole('tab', {name: '主播与广告户'}).boundingBox();
  await page.mouse.click(stickyTab.x + stickyTab.width / 2, stickyTab.y + stickyTab.height / 2);
  await page.getByRole('tab', {name: '主播消耗中台'}).click();
  assert.equal(await page.evaluate(() => window.scrollY), position);
  assert.equal(await table.evaluate(region => region.scrollLeft), scroll.offset);
  assert.deepEqual([...new Set(reads.map(read => read.path))], ['state', 'detail']);
  assert.deepEqual(writes, []);
  assert.deepEqual(outsideRequests, []);
});

test('筛选素材明细展示核对和入选数量、平台素材付费次数与实测空态', options, async t => {
  const {page, row, data} = await fixture(t);
  const reading = data.anchors[0].readings[0];
  const {standard, marketing} = reading.browser.data.browserEditions;
  const original = standard.projects[0];
  const selection = {minSpendExclusiveFen: 1000, minPaidCount: 1, scannedCount: 7, selectedCount: 3};
  const emptySelection = {...selection, selectedCount: 0};
  standard.projects = [
    {...original, name: '已筛选项目', materialCount: 7, materialSelection: selection,
      materials: [
        {...original.materials[0], name: '超消耗门槛素材', spendFen: 1001, paid: 0},
        {...original.materials[1], name: '仅按付费入选素材', spendFen: 0, paid: 2},
        {...original.materials[2], name: '付费次数未记录素材', spendFen: 1500, paid: null},
      ]},
    {...original, id: '2202', name: '核对后零入选', materialCount: 7, materialSelection: emptySelection, materials: []},
    {...original, id: '2203', name: '未核对完零入选', materialCount: 7,
      materialSelection: {...emptySelection, scannedCount: 6}, materials: []},
  ];
  standard.projectCount = standard.projects.length;
  marketing.projects.push({...original, id: '2204', name: '仅有直播间画面', materialCoverage: 'live_only',
    materialCount: null, materials: []});
  const materialIssue = '素材明细 17.32 元，汇总 17.31 元，重读后仍未对齐';
  marketing.projects.push({...original, id: '2205', name: '单元素材待核实', materialCoverage: 'unverified',
    materialIssue, materialCount: null, materials: []});
  marketing.projects.push({...original, id: '2206', name: '单元素材参考',
    materialAccuracy: 'approximate', materialIssue, materialCount: 7,
    materialSelection: {...selection, scannedCount: 6, selectedCount: 1},
    materials: [{...original.materials[0], name: '按付费入选的参考素材', paid: 2}]});
  marketing.projectCount = marketing.projects.length;
  const apiStandard = reading.api.data.editionReports.standard;
  apiStandard.skippedReports = ['material'];
  apiStandard.errors = {material: '这条跳过的维度不应产生错误提示'};

  const first = row('第一位主播');
  await first.getByRole('button', {name: '第一位主播'}).click();
  const account = first.locator('.account-detail').first();
  const browserSource = account.locator('.source-panel').nth(1);
  const openProject = async name => {
    const summary = browserSource.locator('summary').filter({hasText: name});
    await summary.click();
    return summary.locator('xpath=..').locator('.project-body');
  };
  await browserSource.locator('summary').filter({hasText: '智擎版'}).click();
  const filtered = await openProject('已筛选项目');
  await filtered.getByText('已核对 7 / 7 条 · 入选 3 条 · 消耗 > ¥10.00 或付费次数 ≥ 1', {exact: true}).waitFor();
  await filtered.getByRole('columnheader', {name: '素材付费次数'}).waitFor();
  for (const [name, displayed] of [['超消耗门槛素材', '0'], ['仅按付费入选素材', '2'], ['付费次数未记录素材', '未记录']]) {
    const dataRow = filtered.getByRole('row').filter({hasText: name});
    assert.equal(await dataRow.getByRole('cell').last().textContent(), displayed);
  }
  assert.equal(await filtered.locator('tbody tr').count(), 3);
  const empty = await openProject('核对后零入选');
  await empty.getByText('没有符合条件的素材。', {exact: true}).waitFor();
  const incomplete = await openProject('未核对完零入选');
  await incomplete.getByText('尚未核实入选素材。', {exact: true}).waitFor();

  await browserSource.locator('summary').filter({hasText: '标准版'}).click();
  const live = await openProject('仅有直播间画面');
  await live.getByText('直播间画面，平台无独立素材明细。', {exact: true}).waitFor();
  assert.equal(await live.getByRole('table').count(), 0);
  const disputed = await openProject('单元素材待核实');
  await disputed.getByText(materialIssue, {exact: true}).waitFor();
  assert.equal(await disputed.getByRole('table').count(), 0);
  const approximate = await openProject('单元素材参考');
  await approximate.getByText('已读取 6 / 7 条 · 入选 1 条 · 消耗 > ¥10.00 或付费次数 ≥ 1', {exact: true}).waitFor();
  await approximate.getByText('参考读数 · ' + materialIssue, {exact: true}).waitFor();
  const approximateRow = approximate.getByRole('row').filter({hasText: '按付费入选的参考素材'});
  assert.equal(await approximateRow.getByRole('cell').last().textContent(), '2');
  const past = await openProject('浏览器标准单元 1');
  await past.getByText('已读取 31 / 31 条', {exact: true}).waitFor();
  assert.equal(await past.getByRole('columnheader', {name: '素材付费次数'}).count(), 0);

  const api = account.locator('.source-panel').first();
  await api.locator('summary').filter({hasText: '智擎版'}).click();
  await api.getByRole('heading', {name: '项目明细', exact: true}).waitFor();
  assert.equal(await api.getByRole('heading', {name: '素材明细', exact: true}).count(), 0);
  assert.equal(await api.getByText(/这条跳过的维度/u).count(), 0);
  assert.equal(await api.getByText('API 智擎 素材 1 / 1', {exact: true}).count(), 0);
  await api.locator('summary').filter({hasText: '标准版'}).click();
  await api.getByRole('heading', {name: '素材明细', exact: true}).waitFor();
  await api.getByText('API 标准 素材 1 / 1', {exact: true}).waitFor();
  assert.equal(await api.getByRole('columnheader', {name: '素材付费次数'}).count(), 0);
  await first.getByLabel('本场总出单 8 单', {exact: true}).waitFor();
});

test('浏览器参考读数保留已知缺项，打开来源查看差额和原始原因', options, async t => {
  const {row, data} = await fixture(t);
  data.collector = {mode: 'local'};
  const anchor = data.anchors[0];
  const [one, two] = anchor.readings;
  const materialIssue = '标准版 · 单元素材消耗合计差 0.15 元';
  const inventoryIssue = '智擎版 · 定向溢价任务盘点 · 任务列表暂缺';
  const apiIssue = '智擎版 · 广告明细 · 已读 4 / 5 条';
  const reference = {status: 'partial', referenceUsable: true, statDate: '2026-12-08',
    issues: [materialIssue, inventoryIssue]};
  Object.assign(one.browser, reference);
  Object.assign(one.api, {...reference, issues: [apiIssue]});
  two.browser = {status: 'error', statDate: reference.statDate, issues: ['两个版本均未取得数据']};
  const unauthorized = {company: 'orgbravo', accountId: '90071992547409935'};
  const old = data.anchors[1];
  old.accounts = [c, d, unauthorized];
  old.readings = [
    {...c, browser: {...reference, stale: true, updatedAt: now}},
    {...d, browser: {...reference, statDate: '2026-12-07'}},
    {...unauthorized, browser: reference},
  ];

  const first = row(anchor.name);
  const line = first.locator('.source-line').nth(1);
  await line.getByText('浏览器兜底 · 2 户明细待补读', {exact: true}).waitFor();
  await line.locator('summary').click();
  await line.getByText('智擎版 · 定向溢价任务待核（广告户 ' + a.accountId + '）', {exact: true}).waitFor();
  assert.doesNotMatch(await line.innerText(), /消耗合计差|任务列表暂缺|两个版本均未取得数据/u);
  await first.locator('.source-line').first().getByText(apiIssue + '（广告户 ' + a.accountId + '）', {exact: true}).waitFor();

  const oldLine = row(old.name).locator('.source-line').nth(1);
  await oldLine.getByText('浏览器兜底 · 2 户补充数据待更新、1 户广告户授权待核', {exact: true}).waitFor();
  await oldLine.locator('summary').click();
  await oldLine.getByText('上次浏览器读数 2026-12-07（广告户 ' + d.accountId + '）', {exact: true}).waitFor();

  await first.getByRole('button', {name: anchor.name}).click();
  const account = first.locator('.account-detail').first();
  const panel = account.locator('.source-panel').nth(1);
  const status = panel.locator('.source-head').getByText('可用（参考）', {exact: true});
  await status.waitFor();
  assert.doesNotMatch(await status.getAttribute('class'), /\bwarning\b/u);
  assert.equal(await panel.getByText(materialIssue, {exact: true}).count(), 0);
  await panel.locator('summary').filter({hasText: '读取原因（2 项）'}).click();
  await panel.getByText(materialIssue, {exact: true}).waitFor();
  await panel.getByText(inventoryIssue, {exact: true}).waitFor();
  await account.locator('.source-panel').first().getByText('部分可用', {exact: true}).waitFor();
  await first.locator('.account-detail').nth(1).locator('.source-panel').nth(1).getByText('暂不可用', {exact: true}).waitFor();

  one.browser.error = '浏览器本轮连接中断';
  await panel.locator('.source-head').getByText('部分可用', {exact: true}).waitFor();
  await panel.getByText('浏览器本轮连接中断', {exact: true}).waitFor();
});

test('报表可用时首页按户显示浏览器独有缺项，共用抽屉失败保留于来源明细', {...options, timeout:60_000}, async t => {
  const {data, row, page, flags} = await fixture(t);
  data.collector = {mode: 'local'};
  const anchor = data.anchors[0], one = anchor.readings[0];
  anchor.accounts = [a];
  anchor.readings = [one];
  Object.assign(one.api, {status: 'ok', statDate: '2026-12-08'});
  const dirty = '直播间标签有尚未核实的抽屉、编辑或确认状态。';
  const issues = ['智擎版 · 广告采集 · ' + dirty, '智擎版 · 定向溢价任务盘点 · ' + dirty];
  Object.assign(one.browser, {status: 'partial', statDate: '2026-12-08', issues, referenceUsable: true});
  const first = row(anchor.name), overview = first.locator('.line-sources');
  await overview.getByText('API · 可用', {exact:true}).waitFor();
  await overview.getByText('智擎版 · 广告设置、素材明细及付费次数、定向溢价任务待核', {exact:true}).waitFor();
  assert.doesNotMatch(await overview.innerText(), /部分可用|尚未核实的抽屉/u);
  assert.equal(await overview.locator('.warning').count(), 0);
  await first.getByRole('button', {name: anchor.name}).click();
  const details = first.locator('.source-panel').nth(1);
  await details.getByText('读取原因（2 项）', {exact:true}).click();
  for (const issue of issues) await details.getByText(issue, {exact:true}).waitFor();

  one.browser.issues = ['标准版 · 广告采集 · 素材_1（7000000000000040022） · 旧版单元素材：等待单元抽屉切换超时'];
  await overview.getByText('标准版 · 素材_1（7000000000000040022）的素材明细及付费次数待核', {exact:true}).waitFor();
  one.browser.issues = ['标准版 · 广告采集 · 素材_1（7000000000000040022） · 广告缺少点击数'];
  await overview.getByText('标准版 · 素材_1（7000000000000040022）的点击数（可核对 API 同广告明细）待核', {exact:true}).waitFor();
  Object.assign(one.api, {status:'partial', issues:['标准版 · 素材明细 · HTTP 502']});
  one.browser.issues = ['标准版 · 广告采集 · 读取单元 7000000000000040022 素材失败：单元第 1 页期望 7 条但渲染 5 条'];
  await overview.getByText('标准版 · 广告设置、素材明细及付费次数待核', {exact:true}).waitFor();
  await overview.getByText('标准版 · 素材明细 · HTTP 502', {exact:true}).waitFor();
  Object.assign(one.browser, {status:'ok', issues:[]});
  await overview.getByText('浏览器兜底 · 可参考已采素材的消耗、展示和点击', {exact:true}).waitFor();
  one.browser.status = 'partial';
  one.browser.issues = ['标准版 · 广告采集 · 素材_1（7000000000000040022） · 广告缺少点击数'];
  one.api.issues = [];
  one.api.status = 'empty';
  await overview.getByText('标准版 · 素材_1（7000000000000040022）的点击数待核', {exact:true}).waitFor();
  Object.assign(one.browser, {status:'ok', issues:[], referenceUsable:false});
  Object.assign(one.api, {status:'error', issues:['读取失败']});
  await overview.getByText('浏览器兜底 · 可参考已采广告的消耗、展示和点击', {exact:true}).waitFor();
  Object.assign(one.api, {status:'ok', issues:[]});
  await overview.getByText('API · 可用', {exact:true}).waitFor();
  flags.notModified = true;
  await page.clock.setFixedTime(new Date(now + 7 * 60_000));
  await overview.getByText('浏览器兜底 · 补充数据待更新', {exact:true}).waitFor();
  await overview.getByText('API · 报表待更新', {exact:true}).waitFor();
});

test('取数状态逐来源区分部分、全失败和有效空表，展开原因与旧数据时间，重试成功后清除提示', options, async t => {
  const {page, row, data} = await fixture(t);
  const anchor = data.anchors[0];
  const [one, two] = anchor.readings;
  const browserIssue = '标准版 · 单元素材消耗合计不一致，明细 8.19 元，汇总 8.04 元';
  const apiIssue = '智擎版 · 素材明细 · 分页出现 1 个重复 ID，已读 84 / 85 条';
  const retryAt = now - 15_000;
  data.collector = {mode: 'local'};
  Object.assign(one.browser, {status: 'partial', issues: [browserIssue, '智擎版 · 项目定向溢价任务表未能核实'], loading: true});
  Object.assign(one.api, {status: 'partial', issues: [apiIssue]});
  Object.assign(two.api, {status: 'empty', issues: []});
  two.browser = {status: 'error', issues: ['两个版本均读取失败'], attemptedAt: retryAt};
  data.anchors[1].readings = [{...c, api: one.api, browser: {...one.browser, loading: false, stale: true}}];
  const first = row('第一位主播');
  const [api, browser] = [0, 1].map(i => first.locator('.source-line').nth(i));
  await browser.getByText('浏览器兜底 · 2 户明细待补读', {exact:true}).waitFor();
  const single = row('第二位主播').locator('.line-sources');
  await single.getByText('API · 部分可用', {exact: true}).waitFor();
  await single.getByText(apiIssue, {exact: true}).waitFor();
  await single.getByText('浏览器兜底 · 补充数据待更新', {exact: true}).waitFor();
  await single.getByText('上次浏览器读数 18:04', {exact:true}).waitFor();
  assert.match(await api.innerText(), /API · 1 户部分可用、1 户可用/u);
  assert.match(await api.innerText(), /84 \/ 85 条/u);
  await browser.locator('summary').click();
  await browser.getByText('本户广告与素材的浏览器读数待核（广告户 ' + b.accountId + '）', {exact: true}).waitFor();
  assert.doesNotMatch(await browser.innerText(), /汇总 8.04|两个版本均读取失败/u);
  await first.getByRole('button', {name: anchor.name}).click();
  const panel = first.locator('.account-detail').first().locator('.source-panel').nth(1);
  await panel.getByText(browserIssue, {exact: true}).waitFor();
  await panel.getByText('正在重试', {exact: true}).waitFor();
  await panel.locator('summary').filter({hasText: '智擎版'}).click();
  await panel.locator('summary').filter({hasText: '已读溢价 1 / 1 项'}).click();
  const premium = panel.getByRole('row').filter({hasText: '只读溢价任务'});
  for (const price of ['30%', '¥360.00', '¥468.00']) await premium.getByText(price, {exact: true}).waitFor();
  const failed = first.locator('.account-detail').nth(1).locator('.source-panel').nth(1);
  await failed.getByText('暂不可用', {exact: true}).waitFor();
  await failed.getByText(/最近尝试.*18:03:50/u).waitFor();
  assert.doesNotMatch(await failed.innerText(), /最近成功读取/u);
  Object.assign(one.browser, {stale: true, loading: false, attemptedAt: now + 1000, issues: ['本轮浏览器连接中断']});
  await panel.getByText('本轮取数失败，下方为上次取得的数据。', {exact: true}).waitFor();
  await panel.getByText('等待自动重试', {exact: true}).waitFor();
  assert.match(await panel.innerText(), /最近尝试.*18:04:06/u);
  Object.assign(one.browser, {status: 'ok', stale: false, updatedAt: now + 3000, attemptedAt: now + 3000, issues: []});
  Object.assign(one.api, {status: 'ok', issues: []});
  await api.getByText('API · 2 户可用', {exact: true}).waitFor();
  await panel.getByText('可用', {exact: true}).waitFor();
  assert.doesNotMatch(await panel.innerText(), /连接中断|重试|上次取得/u);
  assert.doesNotMatch(await api.innerText(), /84 \/ 85/u);
  assert.doesNotMatch(await first.locator('.line-sources').innerText(), /0 \/ 1 户可用/u);
});

test('行内登记开下播、三态、单次提交、明细重取与断线恢复使用同一主播和版本', options, async t => {
  const {page, row, data, flags, writes, gates} = await fixture(t);
  const second = row('第二位主播');
  const stage = second.locator('.line-session');
  const start = stage.getByRole('button', {name: '登记开播', exact: true});
  const end = stage.getByRole('button', {name: '登记下播', exact: true});
  await stage.getByText('等待新增消耗', {exact: true}).waitFor();
  assert.equal(await second.getByRole('button', {name: '托管', exact: true}).isDisabled(), true);
  await second.getByRole('button', {name: '分析', exact: true}).click();
  await second.getByRole('button', {name: '分析', exact: true, pressed: true}).waitFor();
  await second.getByText('查看上次分析（旧格式）', {exact: true}).click();
  await second.getByText(/人工复核较早场次/u).waitFor();
  assert.doesNotMatch(await second.innerText(), new RegExp(secrets.analysis));
  const gate = Promise.withResolvers();
  gates.set('start', gate);
  await start.evaluate(button => {
    const row = button.closest('.anchor-row');
    button.click();
    button.click();
    row.querySelector('[data-action=start]').click();
  });
  assert.equal(await start.isDisabled(), true);
  gate.resolve();
  await stage.getByText('已登记开播', {exact: true}).waitFor();
  await second.getByLabel('本场总出单 0 单', {exact: true}).waitFor();
  await end.waitFor();
  const live = data.anchors[1];
  live.businessOrders = {...live.businessOrders, count: null, status: 'unavailable'};
  live.metrics = {...live.metrics, sessionPaid: 2, sessionSpendFen: 12000, costPerOrderFen: 6000};
  await second.getByRole('button', {name: '托管', exact: true}).click();
  const policy = page.getByRole('dialog', {name: '本场托管条件'});
  assert.equal(await policy.getByLabel('本场托管广告户').inputValue(), JSON.stringify([c.company, c.accountId]));
  await policy.getByLabel('目标实单成本').fill('38.95');
  await policy.getByLabel('目标出单量').fill('20');
  await policy.getByRole('button', {name: '开始本场托管'}).click();
  await second.getByRole('button', {name: '托管', exact: true, pressed: true}).waitFor();
  await second.getByLabel('本场总出单 —', {exact: true}).waitFor();
  await second.getByLabel('每单成本 —', {exact: true}).waitFor();
  assert.doesNotMatch(await second.innerText(), /巨量归因|还差 18 单/u);
  await second.getByText(/目标 20 单.*企业乙订单 API/u).waitFor();
  live.businessOrders = {...live.businessOrders, count: 5, partial: false, status: 'ready'};
  await second.getByText(/目标 20 单 · 还差 15 单/u).waitFor();
  live.businessOrders = {...live.businessOrders, count: 20};
  await second.getByText(/目标 20 单 · 已达目标/u).waitFor();
  await second.getByRole('button', {name: '第二位主播', exact: true}).click();
  live.ai.model = 'fixture-model';
  live.ai.lastInput = {at: now, submitted: true, actionableProjectCount: 0, accounts: [
    {...c, apiAt: now, browserAt: now, apiAdRows: 14, apiMaterialRows: 42, browserAdRows: 9,
      browserMaterialRows: 8, browserMaterialPaidRows: 7, adCount: 14, targetTaskRows: 3, targetTaskComplete: true, actionableProjectCount: 0, issues: ['缺少开播前的开关记录']}
  ]};
  await second.locator('summary').filter({hasText: '本轮 AI 依据与权限'}).click();
  await second.getByText('广告 14 · 素材 42', {exact: true}).waitFor();
  await second.getByText('广告 9 · 素材 8（含付费读数 7 条）', {exact: true}).waitFor();
  await second.getByText('定向溢价任务 3', {exact: true}).waitFor();
  await second.getByText('fixture-model', {exact: true}).waitFor();
  live.ai.lastAnalysis.actions = [{at: now, ...c, edition: 'marketing', projectId: '80000001', promotionId: '80000002',
    action: 'enable', status: 'verified', reason: '夹具回读可核实'}];
  await second.locator('summary').filter({hasText: '操作记录'}).click();
  await second.getByText('夹具回读可核实', {exact: true}).waitFor();
  await second.getByRole('cell', {name: /标准版 · 项目 80000001 · 单元 80000002/u}).waitFor();

  flags.offline = true;
  await page.getByText(/工作台连接中断/u).waitFor();
  assert.equal(await second.getByRole('button', {name: '监控', exact: true}).isDisabled(), true);
  assert.equal(await end.isDisabled(), true);
  flags.offline = false;
  await page.getByRole('button', {name: '重试连接'}).click();
  await second.getByRole('button', {name: '监控', exact: true}).click();
  await second.getByRole('button', {name: '监控', exact: true, pressed: true}).waitFor();
  await second.getByRole('button', {name: '立即取数', exact: true}).click();
  await end.click();
  await stage.getByText('等待新增消耗', {exact: true}).waitFor();
  await start.waitFor();
  assert.deepEqual(writes, [
    {path: 'mode', csrf, body: {id: 'second', revision: 2, sessionId: null, mode: 'analysis', modeVersion: 0}},
    {path: 'start', csrf, body: {id: 'second', revision: 2}},
    {path: 'mode', csrf, body: {id: 'second', revision: 3, sessionId: 'manual-2', mode: 'managed', modeVersion: 2,
      managedPolicy: {strategy: 'autonomous', ...c, targetCostFen: 3895, targetOrderCount: 20}}},
    {path: 'mode', csrf, body: {id: 'second', revision: 3, sessionId: 'manual-2', mode: 'off', modeVersion: 3}},
    {path: 'collect', csrf, body: {id: 'second'}},
    {path: 'end', csrf, body: {id: 'second', revision: 3, sessionId: 'manual-2'}}
  ]);
});

test('常用目标保存并带入本场，取消授权无写入，待下播可按北京时间补登记', options, async t => {
  const {page, row, data, writes} = await fixture(t, {viewport: {width: 390, height: 844}});
  const anchor = data.anchors[0], first = row(anchor.name);
  anchor.businessGoals = {revision: 0, targetCostFen: null, spendAlertFen: null};
  await page.getByRole('tab', {name: '主播与广告户'}).click();
  await page.getByRole('button', {name: anchor.name + '的经营目标'}).click();
  const goals = page.getByRole('dialog', {name: '主播经营目标'});
  await goals.getByLabel('目标实单成本').fill('32.58');
  await goals.getByLabel('本场消耗警戒线').fill('1200');
  await goals.getByRole('button', {name: '保存经营目标'}).click();
  await goals.waitFor({state: 'hidden'});
  assert.deepEqual(writes.map(w => w.path), ['anchor-goals']);
  await page.getByText('已保存' + anchor.name + '的常用经营目标。', {exact:true}).waitFor();
  await page.getByRole('tab', {name: '主播消耗中台'}).click();
  anchor.metrics = {...anchor.metrics, sessionSpendFen: 120000, partial: false, sessionPartial: false, costPerOrderFen: 15000};
  anchor.businessOrders = {...anchor.businessOrders, status: 'ready'};
  await first.getByText(/观测消耗已达警戒线 ¥1,200.00/).waitFor();
  await first.getByText('高于目标 ¥32.58', {exact: true}).waitFor();
  await first.getByRole('button', {name: '托管', exact: true}).click();
  const managed = page.getByRole('dialog', {name: '本场托管条件'});
  assert.equal(await managed.getByLabel('目标实单成本').inputValue(), '32.58');
  assert.equal(await managed.getByLabel('本场消耗警戒线').isVisible(), false);
  assert.equal(await managed.getByLabel('目标出单量').inputValue(), '');
  await managed.getByRole('button', {name: '取消'}).click();
  await first.getByRole('button', {name:'补登实际下播时间'}).waitFor();
  anchor.activeSession.spendIdle = {status:'pending_end', from:now - 700_000, through:now};
  await first.getByText('已停耗，待确认下播', {exact:true}).waitFor();
  await first.getByRole('button', {name:'补登实际下播时间'}).click();
  const dialog = page.getByRole('dialog', {name:'补登实际下播时间'});
  await dialog.getByLabel('实际下播时间（北京时间）').fill('2026-12-08T18:00:01');
  await dialog.getByRole('button', {name:'保存下播时间'}).click();
  await dialog.waitFor({state:'hidden'});
  assert.deepEqual(writes.map(w => w.path), ['anchor-goals','end']);
  assert.equal(writes[1].body.endedAt, Date.parse('2026-12-08T18:00:01+08:00'));
});

test('键盘切换绑定页，唯一归属、进行中锁定、解绑和版本冲突后保留草稿', options, async t => {
  const {page, writes, flags} = await fixture(t, {viewport: {width: 390, height: 844}});
  const mapping = page.getByRole('tabpanel', {name: '主播与广告户'});
  const name = mapping.getByLabel('主播名称', {exact: true});
  const handle = mapping.getByLabel('直播间抖音号', {exact: true});
  await page.getByRole('tab', {name: '主播消耗中台'}).focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.getByRole('tab', {name: '主播与广告户', selected: true}).count(), 1);
  assert.equal(await mapping.getByText(anchorIdentity).count(), 0);
  await page.getByRole('button', {name: '编辑 第一位主播'}).click();
  assert.equal(await page.getByRole('checkbox', {name: new RegExp(a.accountId)}).isDisabled(), true);
  assert.equal(await handle.isDisabled(), true);
  await page.getByRole('button', {name: '取消'}).click();
  await page.getByRole('button', {name: '添加主播'}).click();
  await name.fill('第三位主播');
  assert.equal(await handle.inputValue(), '');
  assert.equal(await handle.isEnabled(), true);
  assert.equal(await page.getByRole('checkbox', {name: new RegExp(a.accountId)}).isDisabled(), true);
  await page.getByLabel('搜索账户').fill(d.accountId);
  await page.getByRole('checkbox', {name: new RegExp(d.accountId)}).check();
  flags.dropCreateReply = true;
  await page.getByRole('button', {name: '保存', exact: true}).click();
  await page.getByText(/提交结果待确认/u).waitFor();
  await page.getByText('可按原请求重试以核对新增结果。', {exact: true}).waitFor();
  await mapping.getByRole('button', {name: '取消', exact: true}).click();
  await mapping.getByRole('button', {name: '恢复草稿'}).click();
  await page.getByText('可按原请求重试以核对新增结果。', {exact: true}).waitFor();
  await name.fill('不同的主播草稿');
  assert.equal(await page.getByRole('button', {name: '保存', exact: true}).isDisabled(), true);
  await name.fill('第三位主播');
  await page.getByRole('button', {name: '保存', exact: true}).click();
  await page.getByRole('button', {name: '编辑 第三位主播'}).waitFor();
  const requestId = writes[0].body.requestId;
  assert.match(requestId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
  assert.deepEqual(writes[0], {path: 'anchor', csrf, body: {name: '第三位主播', accounts: [d], requestId}});
  assert.deepEqual(writes[1], writes[0], '同一份新增草稿在结果不明后复用请求 ID');
  assert.equal(await page.getByRole('button', {name: '编辑 第三位主播'}).count(), 1);

  await page.getByRole('button', {name: '编辑 第二位主播', exact: true}).click();
  assert.equal(await handle.inputValue(), '');
  assert.equal(await mapping.getByText(anchorIdentity).count(), 0);
  await name.fill('第二位主播改名');
  await page.getByRole('checkbox', {name: new RegExp(c.accountId)}).uncheck();
  flags.conflict = true;
  await page.getByRole('button', {name: '保存', exact: true}).click();
  await page.getByRole('button', {name: '重新载入'}).waitFor();
  assert.deepEqual(writes[2], {path: 'anchor', csrf, body: {id: 'second', revision: 2,
    name: '第二位主播改名', accounts: []}});
  assert.equal(await name.inputValue(), '第二位主播改名');
  assert.equal(await page.getByRole('button', {name: '保存', exact: true}).isDisabled(), true);
  await page.getByRole('button', {name: '重新载入'}).click();
  assert.equal(await name.inputValue(), '第二位主播（另页已改）');
  await page.getByRole('checkbox', {name: new RegExp(c.accountId)}).uncheck();
  await page.getByRole('button', {name: '保存', exact: true}).click();
  await mapping.getByText('未绑定广告户', {exact: true}).waitFor();
  assert.deepEqual(writes.at(-1), {path: 'anchor', csrf, body: {id: 'second', revision: 3,
    name: '第二位主播（另页已改）', accounts: []}});
});

test('取消可恢复绑定草稿，保存预览遇到版本冲突时按服务端记录回退', options, async t => {
  const {page, writes, gates, flags} = await fixture(t, {extraAccounts: 40});
  await page.getByRole('tab', {name: '主播与广告户'}).click();
  const edit = page.getByRole('button', {name: '编辑 第二位主播', exact: true});
  const form = page.locator('#anchor-form');
  const name = form.getByLabel('主播名称');
  const account = form.getByRole('checkbox', {name: new RegExp(d.accountId)});
  await edit.click();
  await name.fill('更新后的称呼');
  await form.getByRole('button', {name: /显示更多账户/u}).click();
  assert.equal(await form.locator('#account-options input:focus').count(), 1);
  await form.getByLabel('搜索账户').fill(d.accountId);
  await account.check();
  assert.equal(await form.locator('#selected-account-count').innerText(), '已选 2 户');
  await form.getByRole('button', {name: '取消'}).click();
  const undo = page.getByRole('button', {name: '恢复草稿'});
  assert.equal(await undo.evaluate(node => node === document.activeElement), true);
  assert.equal(writes.length, 0);
  await undo.press('Enter');
  assert.equal(await name.inputValue(), '更新后的称呼');
  assert.equal(await form.getByLabel('搜索账户').inputValue(), d.accountId);
  assert.equal(await account.isChecked(), true);

  const gate = Promise.withResolvers();
  gates.set('anchor', gate);
  t.after(() => gate.resolve());
  flags.conflict = true;
  await form.getByRole('button', {name: '保存', exact: true}).click();
  const preview = page.locator('#mapping-list [aria-busy="true"]');
  await preview.getByText('更新后的称呼', {exact: true}).waitFor();
  assert.equal(await form.getByRole('button', {name: '取消'}).isDisabled(), true);
  gate.resolve();
  await form.getByRole('button', {name: '重新载入'}).waitFor();
  assert.equal(await preview.count(), 0);
  assert.equal(await name.inputValue(), '更新后的称呼');
  assert.equal(await account.isChecked(), true);
  await page.locator('#mapping-list').getByText('第二位主播（另页已改）', {exact: true}).waitFor();
  await form.getByRole('button', {name: '取消'}).click();
  await undo.click();
  assert.equal(await name.inputValue(), '更新后的称呼');
  assert.equal(await form.getByRole('button', {name: '保存', exact: true}).isDisabled(), true);
  assert.equal(writes.length, 1);
});

test('主播绑定页要求明确选择同户多个候选，换户和新建可手填抖音号', options, async t => {
  const {page, row, data, writes} = await fixture(t, {viewport: {width: 390, height: 844}});
  const anchor = data.anchors[1];
  const handles = ['first_number', 'second_number', '1234567', '场次号', 'fifth_number'];
  anchor.liveRoomMonitor = {state: 'unconfigured', candidates: [
    ...handles.map(handle => ({handle, anchorId: null, accounts: [c]})),
    {handle: 'unbound_number', anchorId: null, accounts: [d]},
  ]};
  await row(anchor.name).getByText('官方直播状态 · 待配置抖音号', {exact: true}).waitFor();
  await page.getByRole('tab', {name: '主播与广告户'}).click();
  const mapping = page.getByRole('tabpanel', {name: '主播与广告户'});
  const editor = mapping.locator('#anchor-form');
  const handle = editor.getByLabel('直播间抖音号', {exact: true});
  const candidates = editor.getByLabel('广告户返回的候选抖音号');
  const save = editor.getByRole('button', {name: '保存', exact: true});

  await mapping.getByRole('button', {name: '编辑 第二位主播'}).click();
  assert.equal(await handle.inputValue(), '');
  assert.equal(await candidates.inputValue(), '');
  assert.deepEqual(await candidates.locator('option').allTextContents(), [
    '请选择抖音号', ...handles.map(value => '企业乙 · ' + value + ' · 广告户 ' + c.accountId),
  ]);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.equal(await editor.getByText(anchorIdentity).count(), 0);
  await editor.getByText('已保留既有直播配置。填写抖音号可更新配置。', {exact: true}).waitFor();
  await candidates.selectOption({label: '企业乙 · fifth_number · 广告户 ' + c.accountId});
  assert.equal(await handle.inputValue(), 'fifth_number');
  await save.click();
  await editor.waitFor({state: 'hidden'});
  assert.deepEqual(writes.at(-1).body, {id: anchor.id, revision: 2, name: anchor.name,
    accounts: [c], platformAnchorId: 'aweme:fifth_number'});
  await mapping.getByText('抖音号 · fifth_number', {exact: true}).waitFor();

  await mapping.getByRole('button', {name: '编辑 第二位主播'}).click();
  assert.equal(await handle.inputValue(), 'fifth_number');
  await mapping.getByRole('checkbox', {name: new RegExp(d.accountId)}).check();
  await mapping.getByRole('checkbox', {name: new RegExp(c.accountId)}).uncheck();
  await candidates.waitFor({state: 'hidden'});
  assert.equal(await handle.inputValue(), 'fifth_number');
  await editor.getByRole('button', {name: '取消', exact: true}).click();

  await mapping.getByRole('button', {name: '添加主播'}).click();
  await editor.getByLabel('主播名称').fill('手填抖音号主播');
  await mapping.getByRole('checkbox', {name: new RegExp(d.accountId)}).check();
  await handle.fill('invalid handle');
  await save.click();
  await editor.getByRole('alert').getByText(/抖音号最多 128 个字符/u).waitFor();
  assert.equal(writes.length, 1);
  await handle.fill('new_douyin_number');
  await save.click();
  await editor.waitFor({state: 'hidden'});
  const {requestId, ...draft} = writes.at(-1).body;
  assert.match(requestId, /^[a-f0-9-]{36}$/u);
  assert.deepEqual(draft, {name: '手填抖音号主播', accounts: [d], platformAnchorId: 'aweme:new_douyin_number'});
  await mapping.getByText('抖音号 · new_douyin_number', {exact: true}).waitFor();
});

test('在手机上按企业和昵称查找同号，反查隔离并保留手工勾选', options, async t => {
  const {page, reads, writes, flags} = await fixture(t, {viewport: {width: 390, height: 844}});
  const shared = {handle: 'Shared_Official_01', nickname: '企业乙官方昵称'};
  const orgalpha = {...shared, nickname: '企业甲官方昵称'};
  const second = {handle: 'only_for_second', nickname: '第二直播号'};
  const oldAlias = {...awemeRow(b, {...shared, nickname: '历史昵称'}), observedAt: now - 1000};
  flags.awemeDirectory = awemeReply([awemeRow(a, shared), oldAlias, awemeRow(c, shared, second), awemeRow(d, orgalpha, second)]);
  const mapping = page.getByRole('tabpanel', {name: '主播与广告户'});
  await page.getByRole('tab', {name: '主播与广告户'}).click();
  assert.equal(reads.some(read => read.path === 'aweme-directory'), false);
  const editor = mapping.locator('#anchor-form');
  const search = editor.getByLabel('搜索抖音号', {exact: true});
  const results = editor.locator('#douyin-results');
  const enterprise = editor.getByLabel('企业', {exact: true});
  const platform = editor.getByRole('region', {name: '平台授权广告户'});
  const handle = editor.getByLabel('直播间抖音号', {exact: true});
  const save = editor.getByRole('button', {name: '保存', exact: true});
  await mapping.getByRole('button', {name: '添加主播'}).click();
  await editor.getByLabel('主播名称').fill('先选抖音号的新主播');
  await search.fill('历史昵称');
  await search.press('Enter');
  const orgalphaChoice = results.getByRole('region', {name: '企业甲', exact: true})
    .getByRole('button', {name: '企业甲 企业甲官方昵称 Shared_Official_01'});
  const orgbravoChoice = results.getByRole('region', {name: '企业乙', exact: true})
    .getByRole('button', {name: '企业乙 企业乙官方昵称 Shared_Official_01'});
  await orgalphaChoice.waitFor();
  assert.equal(await enterprise.inputValue(), 'all');
  assert.equal(await results.getByRole('button').count(), 1);
  assert.equal(writes.length, 0);
  await search.fill('ARED_OFFICIAL_01');
  await orgbravoChoice.waitFor();
  assert.equal(await results.getByRole('button').count(), 2);
  await orgalphaChoice.click();
  assert.equal(await orgalphaChoice.getAttribute('aria-pressed'), 'true');
  assert.equal(await orgbravoChoice.getAttribute('aria-pressed'), 'false');
  assert.equal(await handle.inputValue(), shared.handle);
  await editor.getByLabel('搜索账户').fill('没有此账户名');
  await platform.getByText('本地缓存已核实 2 户。', {exact: true}).waitFor();
  assert.deepEqual(await platform.locator('label span').allTextContents(), [
    '企业甲 · 授权广告户 2 · ' + b.accountId + '已绑定主播 第一位主播',
    '企业甲 · 授权广告户 4 · ' + d.accountId + '可选'
  ]);
  assert.equal(await platform.getByRole('checkbox', {name: new RegExp(b.accountId)}).isDisabled(), true);
  const available = platform.getByRole('checkbox', {name: new RegExp(d.accountId)});
  assert.equal(await available.isEnabled(), true);
  assert.equal(await available.isChecked(), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.equal(writes.length, 0);
  await available.check();
  await platform.getByText('本主播已选', {exact: true}).waitFor();
  await enterprise.selectOption('orgbravo');
  assert.equal(await orgalphaChoice.count(), 0);
  assert.equal(await available.isChecked(), true);
  await editor.getByText('当前按企业甲查询关联广告户。', {exact: true}).waitFor();
  await orgbravoChoice.click();
  assert.equal(await orgbravoChoice.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(await platform.locator('label span').allTextContents(), [
    '企业乙 · 授权广告户 1 · ' + a.accountId + '已绑定主播 第一位主播',
    '企业乙 · 授权广告户 3 · ' + c.accountId + '已绑定主播 第二位主播'
  ]);
  assert.equal(await platform.locator('input:checked').count(), 0);
  const manualOrgalpha = editor.locator('#account-options').getByRole('checkbox', {name: new RegExp(d.accountId)});
  assert.equal(await manualOrgalpha.isChecked(), true);
  await manualOrgalpha.click();
  await manualOrgalpha.waitFor({state: 'detached'});
  assert.equal(reads.filter(read => read.path === 'aweme-directory').length, 1);
  assert.deepEqual(writes, []);
  await save.click();
  await editor.waitFor({state: 'hidden'});
  const {requestId, ...payload} = writes[0].body;
  assert.match(requestId, /^[a-f0-9-]{36}$/u);
  assert.deepEqual(payload, {name: '先选抖音号的新主播', accounts: [], platformAnchorId: 'aweme:' + shared.handle});

  await mapping.getByRole('button', {name: '编辑 第二位主播'}).click();
  const choices = editor.getByLabel('广告户返回的候选抖音号');
  await choices.locator('option').filter({hasText: '第二直播号'}).waitFor({state: 'attached'});
  await choices.selectOption({label: '企业乙 · 第二直播号 · only_for_second · 广告户 ' + c.accountId});
  assert.equal(await platform.getByRole('checkbox', {name: new RegExp(c.accountId)}).isChecked(), true);
  assert.equal(await platform.getByRole('checkbox', {name: new RegExp(d.accountId)}).count(), 0);
  await choices.selectOption({label: '企业乙 · 企业乙官方昵称 · Shared_Official_01 · 广告户 ' + c.accountId});
  await editor.getByText('此抖音号已绑定主播 先选抖音号的新主播。', {exact: true}).waitFor();
  assert.equal(await save.isDisabled(), true);
  assert.equal(writes.length, 1);
  await editor.getByRole('button', {name: '取消', exact: true}).click();

  await mapping.getByRole('button', {name: '编辑 第一位主播'}).click();
  await orgalphaChoice.waitFor();
  assert.equal(await orgalphaChoice.isDisabled(), true);
  assert.equal(await handle.isDisabled(), true);
});

test('平台授权和工作台绑定按企业反查，同号切企业与撤权后清除旧关系', options, async t => {
  const {page, data, flags, writes} = await fixture(t, {extraAccounts: 1});
  const mixed = {handle: 'mixed_binding', nickname: '混合来源昵称'};
  const officialOnly = {handle: 'platform_only', nickname: '另一抖音号'};
  const localHandle = 'configured_only';
  const localName = '仅在工作台配置的主播';
  const {company, accountId} = data.accounts[4];
  const localAccount = {company, accountId};
  const sameNumber = {company: 'orgalpha', accountId, name: '另一企业同户号'};
  data.accounts.push(sameNumber);
  data.anchors[0].platformAnchorId = 'aweme:' + mixed.handle;
  data.anchors.push({...structuredClone(data.anchors[1]), id: 'local-only', name: localName,
    accounts: [localAccount], platformAnchorId: 'aweme:' + localHandle});
  flags.awemeDirectory = awemeReply([awemeRow(a, mixed), awemeRow(b), awemeRow(c), awemeRow(d, officialOnly),
    awemeRow(localAccount), awemeRow(sameNumber)], {accounts: data.accounts});

  await page.getByRole('tab', {name: '主播与广告户'}).click();
  await page.getByRole('button', {name: '编辑 ' + localName}).waitFor();
  await page.getByRole('button', {name: '添加主播'}).click();
  const editor = page.locator('#anchor-form');
  const directory = editor.locator('#douyin-results');
  const enterprise = editor.getByLabel('企业', {exact: true});
  const search = editor.getByLabel('搜索抖音号');
  const accountSearch = editor.getByLabel('搜索账户');
  const handle = editor.getByLabel('直播间抖音号', {exact: true});
  const platform = editor.getByRole('region', {name: '平台授权广告户'});
  const workspace = editor.getByRole('region', {name: '工作台绑定广告户'});
  const mixedChoice = directory.getByRole('button', {name: '企业乙 混合来源昵称 mixed_binding'});
  const mixedLocal = directory.getByRole('button', {name: '企业甲 第一位主播 mixed_binding · 工作台已配置'});
  const localChoice = directory.getByRole('button', {name: '企业乙 ' + localName + ' configured_only · 工作台已配置'});
  const otherChoice = directory.getByRole('button', {name: '企业甲 另一抖音号 platform_only'});
  await mixedChoice.waitFor();
  await mixedLocal.waitFor();
  assert.equal(await directory.getByRole('button', {name: /mixed_binding/u}).count(), 2);
  assert.equal(await directory.getByRole('button', {name: /fixture_anchor_mapping|第二位主播/u}).count(), 0);
  assert.equal(await directory.getByText(/本地缓存 3 \/ 3 户.*上次全量更新/u).count(), 2);
  await accountSearch.fill('其他账户都不匹配');
  await mixedChoice.click();
  assert.equal(await platform.getByRole('checkbox').count(), 1);
  await workspace.waitFor({state: 'hidden'});
  const orgbravoAccount = platform.getByRole('checkbox', {name: new RegExp('企业乙.*' + a.accountId + '.*已绑定主播 第一位主播', 'u')});
  assert.equal(await orgbravoAccount.isDisabled(), true);
  assert.equal(await orgbravoAccount.isChecked(), false);
  assert.equal(await editor.getByRole('checkbox', {name: new RegExp(a.accountId)}).count(), 1);
  assert.equal(await editor.getByRole('button', {name: '保存', exact: true}).isDisabled(), true);
  await enterprise.selectOption('orgalpha');
  assert.equal(await localChoice.count(), 0);
  await mixedLocal.click();
  const orgalphaAccount = workspace.getByRole('checkbox', {name: new RegExp('企业甲.*' + b.accountId + '.*已绑定主播 第一位主播', 'u')});
  assert.equal(await orgalphaAccount.isDisabled(), true);
  assert.equal(await orgalphaAccount.isChecked(), false);
  assert.equal(await platform.getByRole('checkbox').count(), 0);

  await enterprise.selectOption('all');
  await search.fill(localName);
  await localChoice.click();
  const localBound = workspace.getByRole('checkbox', {name: new RegExp('企业乙.*' + accountId + '.*' + localName, 'u')});
  assert.equal(await localBound.isDisabled(), true);
  assert.equal(await localBound.isChecked(), false);
  assert.equal(await workspace.getByRole('checkbox', {name: new RegExp(b.accountId)}).count(), 0);
  assert.equal(await platform.getByRole('checkbox').count(), 0);
  await editor.getByText('已选 0 户', {exact: true}).waitFor();

  await search.clear();
  await otherChoice.click();
  await workspace.waitFor({state: 'hidden'});
  await platform.getByRole('checkbox', {name: new RegExp(d.accountId)}).waitFor();
  await handle.fill(localHandle);
  await localBound.waitFor();
  data.directory.version = 1;
  data.accounts = data.accounts.filter(account => account.company !== company || account.accountId !== accountId);
  await localChoice.waitFor({state: 'detached'});
  await workspace.waitFor({state: 'hidden'});
  await accountSearch.fill(accountId);
  await editor.getByRole('checkbox', {name: new RegExp('企业甲.*另一企业同户号.*' + accountId, 'u')}).waitFor();
  assert.equal(await handle.inputValue(), localHandle);
  assert.deepEqual(writes, []);
});

test('637 户首次打开只读空缓存，主动更新全部企业后逐步显示本地进度', options, async t => {
  const {page, data, reads, writes, flags} = await fixture(t, {extraAccounts: 633});
  const accounts = data.accounts;
  const progressing = {orgalpha: {status: 'running'}, orgbravo: {status: 'running'}};
  flags.awemeRefresh = () => flags.awemeDirectory = awemeReply([], {accounts, progress: progressing});
  await page.getByRole('tab', {name: '主播与广告户'}).click();
  await page.getByRole('button', {name: '添加主播'}).click();
  const results = page.locator('#douyin-results');
  const orgalpha = results.getByRole('region', {name: '企业甲', exact: true});
  const orgbravo = results.getByRole('region', {name: '企业乙', exact: true});
  await orgalpha.getByText('已授权 318 户，首次请点击更新目录。').waitFor();
  await orgbravo.getByText('已授权 319 户，首次请点击更新目录。').waitFor();
  assert.deepEqual(writes, []);
  const update = page.getByRole('button', {name: '更新全部企业目录', exact: true});
  await update.click();
  await orgalpha.getByText(/正在更新，还有 318 户/u).waitFor();
  await orgbravo.getByText(/正在更新，还有 319 户/u).waitFor();
  assert.equal(await update.isDisabled(), true);
  const requestId = writes[0].body.requestId;
  assert.match(requestId, /^[a-f0-9-]{36}$/u);
  assert.deepEqual(writes, [{path: 'aweme-directory/refresh', body: {company: 'all', requestId}, csrf}]);

  const partial = accounts.filter(account => account.company === 'orgalpha').slice(0, 18).map((account, i) =>
    awemeRow(account, {handle: 'online_' + (i + 1), nickname: '夹具昵称 ' + (i + 1)}));
  flags.awemeDirectory = awemeReply(partial, {accounts, progress: {...progressing,
    orgalpha: {status: 'running', pending: 299, failed: 1}}});
  await orgalpha.getByText(/本地缓存 18 \/ 318 户.*最新数据.*300 户暂无缓存.*299 户.*1 户更新失败/u).waitFor();
  assert.equal(await orgalpha.getByRole('button', {name: /夹具昵称/u}).count(), 12);
  assert.equal(await orgbravo.getByRole('button', {name: /夹具昵称/u}).count(), 0);
  await orgalpha.getByRole('button', {name: '查看更多企业甲抖音号'}).click();
  await orgalpha.getByRole('button', {name: '企业甲 夹具昵称 18 online_18'}).waitFor();
  await page.getByLabel('搜索抖音号', {exact: true}).fill('online_17');
  await orgalpha.getByRole('button', {name: '企业甲 夹具昵称 17 online_17'}).click();
  await page.getByText('本地缓存已核实 1 户，目录覆盖尚不完整。').waitFor();

  flags.awemeDirectory = awemeReply(accounts.map(account => awemeRow(account)), {accounts});
  await page.getByLabel('搜索抖音号', {exact: true}).clear();
  await orgalpha.getByText(/本地缓存 318 \/ 318 户.*缓存中没有抖音号/u).waitFor();
  await orgbravo.getByText(/本地缓存 319 \/ 319 户.*缓存中没有抖音号/u).waitFor();
  assert.equal(await update.isEnabled(), true);
  assert.equal(await page.getByLabel('直播间抖音号', {exact: true}).inputValue(), 'online_17');
  assert.deepEqual(reads.filter(read => read.path === 'aweme-directory').map(read => read.query), [{}, {}, {}]);
  assert.equal(writes.length, 1);
});

test('目录暂时返回 503 时只重读本地一次，连续失败后可手动恢复', options, async t => {
  const {page, flags, reads, writes} = await fixture(t);
  const ready = awemeReply([awemeRow(a, {handle: 'recovered_01', nickname: '恢复后的候选'}), awemeRow(b), awemeRow(c), awemeRow(d)]);
  const countReads = () => reads.filter(read => read.path === 'aweme-directory').length;
  flags.awemeDirectory = null;
  flags.awemeStatus = 503;
  await page.getByRole('tab', {name: '主播与广告户'}).click();
  await page.getByRole('button', {name: '添加主播'}).click();
  const status = page.locator('#douyin-directory-status');
  const waiting = status.filter({hasText: '本地目录暂不可用，稍后重试读取。'});
  const failed = status.filter({hasText: '本地目录读取失败，可重读缓存。'});
  const candidate = page.getByRole('button', {name: '企业乙 恢复后的候选 recovered_01'});
  const reload = page.getByRole('button', {name: '重读缓存', exact: true});
  await waiting.waitFor();
  assert.equal(countReads(), 1);
  flags.awemeDirectory = ready;
  await candidate.waitFor();
  assert.equal(countReads(), 2);

  flags.awemeDirectory = null;
  await page.getByRole('button', {name: '取消', exact: true}).click();
  await page.getByRole('button', {name: '添加主播', exact: true}).click();
  await waiting.waitFor();
  await candidate.waitFor({state: 'detached'});
  await failed.waitFor();
  assert.equal(countReads(), 4);
  await page.clock.fastForward(6000);
  assert.equal(await reload.isEnabled(), true);
  assert.equal(countReads(), 4);

  flags.awemeDirectory = ready;
  await reload.click();
  await candidate.waitFor();
  assert.equal(countReads(), 5);
  assert.deepEqual(writes, []);
});

test('反复打开和筛选均只读，手动更新企业甲失败后仍显示此前授权缓存和草稿', options, async t => {
  const {page, flags, reads, writes} = await fixture(t);
  const oldRows = [awemeRow(a, {handle: 'orgbravo_old', nickname: '企业乙原昵称'}), awemeRow(b), awemeRow(c),
    awemeRow(d, {handle: 'orgalpha_old', nickname: '企业甲原昵称'})];
  const ready = awemeReply(oldRows);
  flags.awemeDirectory = ready;
  const editor = page.locator('#anchor-form');
  const enterprise = editor.getByLabel('企业', {exact: true});
  const search = editor.getByLabel('搜索抖音号', {exact: true});
  const add = page.getByRole('button', {name: '添加主播', exact: true});
  const candidate = editor.getByRole('button', {name: '企业甲 企业甲原昵称 orgalpha_old'});
  const other = editor.getByRole('region', {name: '企业乙', exact: true});
  const orgalpha = editor.getByRole('region', {name: '企业甲', exact: true});
  const name = editor.getByLabel('主播名称');
  const handle = editor.getByLabel('直播间抖音号', {exact: true});
  const account = editor.getByRole('region', {name: '平台授权广告户'}).getByRole('checkbox', {name: new RegExp(d.accountId)});
  await page.getByRole('tab', {name: '主播与广告户'}).click();
  for (let i = 0; i < 3; i++) {
    await add.click();
    await candidate.waitFor();
    await enterprise.selectOption('orgbravo');
    await search.fill('企业乙原昵称');
    await other.getByRole('button', {name: '企业乙 企业乙原昵称 orgbravo_old'}).waitFor();
    await editor.getByRole('button', {name: '取消', exact: true}).click();
  }
  assert.deepEqual(reads.filter(read => read.path === 'aweme-directory').map(read => read.query), [{}, {}, {}]);
  assert.deepEqual(writes, []);

  await add.click();
  await name.fill('更新失败仍可继续编辑');
  await candidate.click();
  await account.check();
  await enterprise.selectOption('orgalpha');
  flags.awemeRefresh = () => flags.awemeDirectory = awemeReply(oldRows, {progress: {
    orgalpha: {status: 'running', pending: 2, lastCompletedAt: now}
  }});
  const refresh = editor.getByRole('button', {name: '更新企业甲目录', exact: true});
  await refresh.click();
  await orgalpha.getByText(/本地缓存 2 \/ 2 户.*上次全量更新.*正在更新，还有 2 户/u).waitFor();
  const requestId = writes[0].body.requestId;
  assert.match(requestId, /^[a-f0-9-]{36}$/u);
  assert.deepEqual(writes[0], {path: 'aweme-directory/refresh', body: {company: 'orgalpha', requestId}, csrf});
  assert.equal(await candidate.getAttribute('aria-pressed'), 'true');
  assert.equal(await account.isChecked(), true);

  await enterprise.selectOption('all');
  await other.getByText(/本地缓存 2 \/ 2 户.*上次全量更新/u).waitFor();
  assert.equal(await other.getByText(/正在更新/u).count(), 0);
  flags.awemeDirectory = awemeReply(oldRows, {progress: {orgalpha: {status: 'partial', failed: 1, lastCompletedAt: now}}});
  await orgalpha.getByText(/部分更新失败，保留已有缓存/u).waitFor();
  await enterprise.selectOption('orgalpha');
  flags.awemeRefreshError = 403;
  flags.awemeDirectory = null;
  flags.awemeStatus = 503;
  await refresh.click();
  await editor.getByText('企业甲目录更新未获授权。 仍显示本地缓存。', {exact: true}).waitFor();
  await editor.getByText('本地目录暂不可用，稍后重试读取。', {exact: true}).waitFor();
  assert.equal(await candidate.getAttribute('aria-pressed'), 'true');
  assert.equal(await name.inputValue(), '更新失败仍可继续编辑');
  assert.equal(await handle.inputValue(), 'orgalpha_old');
  assert.equal(await account.isChecked(), true);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].body.company, 'orgalpha');
  assert.notEqual(writes[1].body.requestId, requestId);
});

test('旧版工作台缺少本地目录能力标志时，打开、筛选和打字不调用旧目录', options, async t => {
  const {page, reads, writes} = await fixture(t, {manualAwemeDirectory: false});
  await page.getByRole('tab', {name: '主播与广告户'}).click();
  await page.getByRole('button', {name: '添加主播', exact: true}).click();
  await page.getByText('本机服务升级后可读取抖音号目录。', {exact: true}).waitFor();
  await page.getByLabel('企业', {exact: true}).selectOption('orgalpha');
  await page.getByLabel('搜索抖音号').fill('缓存候选');
  assert.equal(await page.getByRole('button', {name: '更新企业甲目录', exact: true}).isDisabled(), true);
  assert.deepEqual(reads.filter(read => read.path === 'aweme-directory'), []);
  assert.deepEqual(writes, []);
});

test('本地目录读取被拒绝后清除官方候选，保留手工勾选和草稿', options, async t => {
  const {page, flags, reads, writes} = await fixture(t);
  const oldRows = [awemeRow(a), awemeRow(b), awemeRow(c), awemeRow(d, {handle: 'first_read', nickname: '已读取昵称'})];
  flags.awemeDirectory = awemeReply(oldRows, {progress: {orgalpha: {status: 'running', pending: 1}}});
  await page.getByRole('tab', {name: '主播与广告户'}).click();
  await page.getByRole('button', {name: '添加主播', exact: true}).click();
  const name = page.getByLabel('主播名称');
  await name.fill('等待授权后继续');
  const candidate = page.getByRole('button', {name: '企业甲 已读取昵称 first_read'});
  await candidate.click();
  const platform = page.getByRole('region', {name: '平台授权广告户'});
  const account = platform.getByRole('checkbox', {name: new RegExp(d.accountId)});
  await account.check();
  flags.awemeDirectory = null;
  flags.awemeStatus = 403;
  await page.getByText('未获目录读取权限。').waitFor();
  await candidate.waitFor({state: 'detached'});
  assert.equal(await platform.getByRole('checkbox').count(), 0);
  assert.equal(await name.inputValue(), '等待授权后继续');
  assert.equal(await page.getByLabel('直播间抖音号', {exact: true}).inputValue(), 'first_read');
  assert.equal(await page.locator('#account-options').getByRole('checkbox', {name: new RegExp(d.accountId)}).isChecked(), true);
  assert.equal(await page.getByRole('button', {name: '更新全部企业目录', exact: true}).isDisabled(), true);
  assert.equal(reads.filter(read => read.path === 'aweme-directory').length, 2);
  assert.deepEqual(writes, []);
});

test('撤回授权时丢弃待返回的目录数据，已保存账户仅展示为工作台绑定', options, async t => {
  const {page, data, flags, gates, writes} = await fixture(t);
  const anchor = data.anchors[1];
  const official = {handle: 'already_saved', nickname: '已存直播号'};
  anchor.platformAnchorId = 'aweme:' + official.handle;
  flags.awemeDirectory = awemeReply([awemeRow(a), awemeRow(b), awemeRow(c), awemeRow(d, official)], {progress: {
    orgalpha: {status: 'running', pending: 2}
  }});
  await page.getByRole('tab', {name: '主播与广告户'}).click();
  await page.getByText('抖音号 · already_saved', {exact: true}).waitFor();
  await page.getByRole('button', {name: '编辑 第二位主播'}).click();
  await page.getByRole('button', {name: '企业甲 已存直播号 already_saved'}).click();
  const platform = page.getByRole('region', {name: '平台授权广告户'});
  await platform.getByText('本地缓存已核实 1 户，目录覆盖尚不完整。', {exact: true}).waitFor();
  const added = platform.getByRole('checkbox', {name: new RegExp(d.accountId)});
  await added.check();
  const gate = {started: Promise.withResolvers(), release: Promise.withResolvers()};
  gates.set('aweme-directory', gate);
  t.after(() => gate.release.resolve());
  await gate.started.promise;
  const canceled = page.waitForEvent('requestfailed', {
    predicate: request => new URL(request.url()).pathname === '/api/aweme-directory'
  });
  data.directory.version = 1;
  data.accounts = data.accounts.filter(account => account.accountId !== d.accountId);
  flags.awemeDirectory = awemeReply(data.accounts.map(account => awemeRow(account)), {accounts: data.accounts});
  gates.delete('aweme-directory');
  assert.match((await canceled).failure().errorText, /ABORTED/u);
  gate.release.resolve();
  await platform.getByText('本地缓存中没有此抖音号的关联广告户。', {exact: true}).waitFor();
  assert.equal(await platform.getByRole('checkbox').count(), 0);
  assert.equal(await page.getByRole('button', {name: /已存直播号/u}).count(), 0);
  await page.getByRole('button', {name: '企业乙 第二位主播 already_saved · 工作台已配置'}).click();
  const saved = page.getByRole('region', {name: '工作台绑定广告户'});
  assert.equal(await saved.getByRole('checkbox', {name: new RegExp(c.accountId)}).isChecked(), true);
  assert.equal(await saved.getByRole('checkbox', {name: new RegExp(d.accountId)}).count(), 0);
  await page.getByText('有已选广告户当前不可绑定，请取消相应选择。', {exact: true}).waitFor();
  assert.equal(await page.getByRole('button', {name: '保存', exact: true}).isDisabled(), true);
  const revoked = page.getByRole('checkbox', {name: new RegExp(d.accountId)});
  await revoked.click();
  await revoked.waitFor({state: 'detached'});
  assert.equal(await page.getByRole('button', {name: '保存', exact: true}).isEnabled(), true);
  assert.deepEqual(writes, []);
});

test('关闭表单和离开绑定页都取消目录请求，手动重新打开后再查', options, async t => {
  const {page, flags, gates, reads, writes} = await fixture(t);
  flags.awemeDirectory = awemeReply([], {progress: {orgalpha: {status: 'running'}, orgbravo: {status: 'idle'}}});
  const mappingTab = page.getByRole('tab', {name: '主播与广告户'});
  await mappingTab.click();
  for (const stop of [
    () => page.getByRole('button', {name: '取消', exact: true}).click(),
    () => page.getByRole('tab', {name: '主播消耗中台'}).click()
  ]) {
    const gate = {started: Promise.withResolvers(), release: Promise.withResolvers()};
    gates.set('aweme-directory', gate);
    t.after(() => gate.release.resolve());
    await page.getByRole('button', {name: '添加主播'}).click();
    await gate.started.promise;
    const canceled = page.waitForEvent('requestfailed', {
      predicate: request => new URL(request.url()).pathname === '/api/aweme-directory'
    });
    await stop();
    assert.match((await canceled).failure().errorText, /ABORTED/u);
    gates.delete('aweme-directory');
    gate.release.resolve();
  }
  const before = reads.filter(read => read.path === 'aweme-directory').length;
  await page.clock.fastForward(6000);
  assert.equal(reads.filter(read => read.path === 'aweme-directory').length, before);
  await mappingTab.click();
  await page.getByText(/正在更新，还有 2 户/u).waitFor();
  assert.equal(reads.filter(read => read.path === 'aweme-directory').length, before + 1);
  assert.deepEqual(writes, []);
});

test('官方待核、待播、直播中与工作台开播识别和消耗分别显示', options, async t => {
  const {page, row, data, flags} = await fixture(t);
  const anchor = data.anchors[1];
  const second = row(anchor.name);
  anchor.platformAnchorId = 'aweme:known_number';
  anchor.liveRoomMonitor = {state: 'unknown', browserMode: 'off', observedAt: now, reason: '该广告户未返回此抖音号的直播状态'};
  anchor.metrics.todaySpendFen = 8123;
  await second.getByText('官方直播状态 · 状态待核', {exact: true}).waitFor();
  await second.getByText(/广告户未返回此抖音号的直播状态/u).waitFor();
  await second.getByText('开播识别', {exact: true}).waitFor();
  await second.getByText('等待开播识别', {exact: true}).waitFor();
  await second.getByText('浏览器自动采集 · 已暂停', {exact: true}).waitFor();
  await second.getByLabel('今日消耗 ¥81.23', {exact: true}).waitFor();
  assert.equal(await second.getByText('官方直播状态 · 待播', {exact: true}).count(), 0);

  anchor.liveRoomMonitor = {state: 'idle', browserMode: 'off', observedAt: now};
  await second.getByText('官方直播状态 · 待播', {exact: true}).waitFor();
  anchor.liveRoomMonitor = {state: 'preparing', browserMode: 'opening', observedAt: now};
  await second.getByText('官方直播状态 · 开播准备中', {exact: true}).waitFor();
  await second.getByText('浏览器自动采集 · 开播前盘点', {exact: true}).waitFor();
  anchor.liveRoomMonitor = {state: 'living', roomId: 'verified-room', browserMode: 'full', observedAt: now};
  anchor.activeSession = {id: 'official-live', platformSessionId: 'verified-room', startSource: 'platform', startedAt: now,
    spendIdle: {status: 'pending_end', from: now - 600_000, through: now}};
  await second.getByText('官方直播状态 · 直播中', {exact: true}).waitFor();
  await second.getByText('浏览器自动采集 · 已开启', {exact: true}).waitFor();
  await second.getByText('平台已报开播', {exact: true}).waitFor();
  assert.equal(await second.getByText('已停耗，待确认下播', {exact: true}).count(), 0);
  anchor.ai = {mode: 'managed', version: 1, managedPolicy: {allowPause: true}};
  await second.getByText('连续停耗，托管写入暂停', {exact: true}).waitFor();
  anchor.ai = {mode: 'managed', version: 2, managedPolicy: {strategy: 'autonomous', ...c, targetCostFen: 1500, targetOrderCount: 20}};
  await second.getByText(/目标 20 单/u).waitFor();
  assert.equal(await second.getByText('连续停耗，托管写入暂停', {exact: true}).count(), 0);

  flags.offline = true;
  await page.getByText(/工作台连接中断。页面保留上次读数/u).waitFor();
  await second.getByText('官方直播状态 · 状态待核', {exact: true}).waitFor();
  await second.getByText('平台已报开播', {exact: true}).waitFor();
});

test('旧后台可退出原托管，缺少自主能力时不提交双目标托管', options, async t => {
  const {page, row, data, writes} = await fixture(t);
  const anchor = data.anchors[0], first = row(anchor.name);
  delete data.features.autonomousManagement;
  anchor.ai = {mode: 'managed', version: 3, managedPolicy: {allowPause: true}};
  const notice = '请更新本机后台以启用自主托管。';
  await first.getByText(notice, {exact: true}).waitFor();
  const manage = first.getByRole('button', {name: '托管', exact: true});
  const off = first.getByRole('button', {name: '监控', exact: true});
  assert.equal(await manage.isDisabled(), true);
  await off.click();
  await first.getByRole('button', {name: '监控', exact: true, pressed: true}).waitFor();
  assert.equal(await manage.isDisabled(), true);
  assert.deepEqual(writes.map(w => w.body.mode), ['off']);
  data.features.autonomousManagement = true;
  await manage.click();
  const dialog = page.getByRole('dialog', {name: '本场托管条件'});
  await dialog.getByLabel('目标出单量').waitFor();
  data.features.autonomousManagement = false;
  await dialog.getByText(notice, {exact: true}).waitFor();
  assert.equal(await dialog.getByRole('button', {name: '开始本场托管'}).isDisabled(), true);
  await dialog.getByRole('button', {name: '取消'}).click();
  assert.deepEqual(writes.map(w => w.body.mode), ['off']);
});

test('已映射主播只在本场官方房间确认在播后可开托管，监控及旧映射入口保留', options, async t => {
  const {page, row, data, writes} = await fixture(t);
  const anchor = data.anchors[0];
  const first = row(anchor.name);
  const manage = first.getByRole('button', {name: '托管', exact: true});
  const off = first.getByRole('button', {name: '监控', exact: true});
  assert.equal(await manage.isEnabled(), true);
  anchor.platformAnchorId = 'aweme:verified_handle';
  anchor.liveRoomMonitor = {state: 'living', roomId: 'another-room'};
  anchor.ai.mode = 'analysis';
  await first.getByText('等待官方确认当前直播间在播', {exact: true}).waitFor();
  assert.equal(await manage.isDisabled(), true);
  assert.equal(await off.isEnabled(), true);

  anchor.liveRoomMonitor.roomId = anchor.activeSession.platformSessionId;
  await manage.click();
  const dialog = page.getByRole('dialog', {name: '本场托管条件'});
  await dialog.waitFor();
  const submit = dialog.getByRole('button', {name: '开始本场托管'});
  assert.equal(await submit.isEnabled(), true);
  anchor.liveRoomMonitor.state = 'paused';
  await submit.and(page.locator('button:disabled')).waitFor();
  assert.equal(writes.length, 0);
  await dialog.getByRole('button', {name: '取消', exact: true}).click();
  assert.equal(await off.isEnabled(), true);
});

test('刷新授权后清除该广告户的消耗提示、广告和历史，并取消未完成的场次请求', options, async t => {
  const {page, row, data, gates} = await fixture(t);
  const first = row('第一位主播');
  await first.getByRole('button', {name: '第一位主播', exact: true}).click();
  const api = first.locator('.source-panel').first();
  await api.locator('summary').filter({hasText: '智擎版'}).click();
  const oldAd = api.getByText('API 智擎 项目 1 / 1', {exact: true});
  await oldAd.waitFor();
  const firstNotice = first.locator('.account-detail').first().locator('.spend-activity');
  const secondNotice = first.locator('.account-detail').nth(1).locator('.spend-activity');
  await firstNotice.waitFor();
  await first.locator('summary').filter({hasText: '场次历史'}).click();
  await first.getByRole('button', {name: '加载更多场次'}).click();
  await first.getByRole('button', {name: '加载更多场次'}).click();
  const oldSession = first.locator('.history summary').filter({hasText: '12/07'});
  await oldSession.waitFor();

  const gate = {started: Promise.withResolvers(), release: Promise.withResolvers()};
  gates.set('session', gate);
  t.after(() => gate.release.resolve());
  await oldSession.click();
  await gate.started.promise;
  // Arm the cancellation check once the request is in flight and before revoking access.
  const canceled = page.waitForEvent('requestfailed', {
    predicate: req => req.url().includes('sessionId=' + earlierSession.id)
  });
  data.directory.version = 1;
  data.accounts = data.accounts.filter(account => account.accountId !== a.accountId);
  const anchor = data.anchors[0];
  anchor.history = [];
  anchor.historyNextBefore = null;
  anchor.activeSession = null;
  anchor.readings[0] = {...a, api: {data: null, updatedAt: null, error: '当前户授权待核'}, browser: {data: null},
    spendActivity: firstActivity};
  await api.getByText('当前户授权待核', {exact: true}).waitFor();
  await oldAd.waitFor({state: 'detached'});
  await oldSession.waitFor({state: 'detached'});
  await firstNotice.waitFor({state: 'detached'});
  await secondNotice.waitFor();
  assert.match((await canceled).failure().errorText, /ABORTED/u);
  gate.release.resolve();
  assert.equal(await first.getByText('¥900.00', {exact: true}).count(), 0);
});

test('首次正消耗提示仅展示北京时间当天，跨日后即使主表未变化也隐藏', options, async t => {
  const {page, row, data, flags} = await fixture(t);
  data.anchors[0].readings[1].spendActivity = {...secondActivity, observedAt: secondActivity.observedAt - 86_400_000};
  const first = row('第一位主播');
  await first.getByRole('button', {name: '第一位主播', exact: true}).click();
  const todayNotice = first.locator('.account-detail').first().locator('.spend-activity');
  await todayNotice.waitFor();
  assert.equal(await first.locator('.account-detail').nth(1).locator('.spend-activity').count(), 0);
  flags.notModified = true;
  await page.clock.setFixedTime(new Date('2026-12-09T00:01:00+08:00'));
  await page.getByText('2026-12-09 · 北京时间', {exact: true}).waitFor();
  await todayNotice.waitFor({state: 'detached'});
});

test('通过本机 HTTP 绑定广告户，同日 API 新增消耗触发开播并支持手动下播', options, async t => {
  const {serveSimple} = await import('../src/simple/server.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'anchor-browser-fixture-'));
  const touched = [];
  const captures = fullReadings(a, 1);
  let readAt = now;
  function frame(kind, account) {
    touched.push([kind, account.company, account.accountId]);
    const sample = structuredClone(captures[kind].data);
    if (kind === 'api') {
      for (const group of Object.values(sample.editionReports)) {
        group.dailyReadAt = group.adReadAt = group.materialReadAt = readAt;
      }
      const standard = sample.editionReports.standard;
      if (readAt > now) standard.totals.spendFen += 250;
      standard.apiReports.ad.rows[0].spendFen = standard.totals.spendFen;
    }
    return {source: 'oceanengine-' + kind, sampledAt: readAt, completedAt: readAt, ...a, ...sample};
  }
  let app;
  t.after(async () => {
    try { await app?.close(); }
    finally { await rm(directory, {recursive: true, force: true}); }
  });
  app = await serveSimple({port: 0, directory, clock: () => readAt, bridgeFactory: () => null,
    ai: {status: async () => ({connected: false, sharing: false}), close() {}},
    preferences: {read: () => ({}), close() {}},
    sources: {
      listAccounts: async () => ({accounts: [{...a, name: '本机验收账户'}], errors: {}}),
      checkAccess: async account => account.company === a.company && account.accountId === a.accountId,
      captureApi: async account => frame('api', account),
      captureBrowser: async account => frame('browser', account),
      close() {}
    }});
  const page = await newPage(t);
  await page.route('**/*', route => new URL(route.request().url()).origin === app.url ? route.continue() : route.abort());
  await page.goto(app.url);
  await page.getByRole('button', {name: '绑定广告户'}).click();
  assert.equal(await page.getByLabel('主播名称').evaluate(input => input === document.activeElement), true);
  await page.getByLabel('主播名称').fill('本机验收主播');
  await page.getByRole('checkbox', {name: new RegExp(a.accountId)}).check();
  await page.getByRole('button', {name: '保存', exact: true}).click();
  await page.getByRole('button', {name: '编辑 本机验收主播'}).waitFor();
  await page.getByRole('tab', {name: '主播消耗中台'}).click();
  await page.getByRole('button', {name: '本机验收主播', exact: true}).click();
  await page.locator('.account-title').getByText('18:04 首次正消耗读数 · 智擎版 API', {exact: true}).waitFor();
  const sourcePanel = page.locator('.source-panel').first();
  await sourcePanel.locator('summary').filter({hasText: '智擎版'}).click();
  await sourcePanel.getByText('API 智擎 项目 1 / 1', {exact: true}).waitFor();
  await page.getByText('等待新增消耗', {exact: true}).waitFor();
  readAt += 60_000;
  await page.getByRole('button', {name: '立即取数', exact: true}).click();
  await page.getByText('消耗触发开播', {exact: true}).waitFor();
  await page.getByLabel('本场总消耗 ¥2.50', {exact: true}).waitFor();
  assert.equal(await page.getByLabel('本场总消耗 ¥2.50', {exact: true}).locator('..').locator('.meta').count(), 0);
  const confirmFirst = page.getByRole('button', {name: '按今日首场补计', exact: true});
  page.once('dialog', dialog => dialog.dismiss());
  await confirmFirst.click();
  await page.getByLabel('本场总消耗 ¥2.50', {exact: true}).waitFor();
  let confirmMessage;
  page.once('dialog', dialog => { confirmMessage = dialog.message(); return dialog.accept(); });
  await confirmFirst.click();
  assert.match(confirmMessage, /2026-12-08 的首场，且所有绑定广告户当日的消耗都属于本场/u);
  assert.match(confirmMessage, /包含绑定前已发生的消耗/u);
  await page.getByLabel('本场总消耗 ¥2,902.50', {exact: true}).waitFor();
  await page.getByText(/已确认首场，开播当日按 API 日报累计/u).first().waitFor();
  await confirmFirst.waitFor({state: 'detached'});
  await page.getByRole('button', {name: '登记下播', exact: true}).click();
  await page.getByText('等待新增消耗', {exact: true}).waitFor();
  readAt += 60_000;
  await page.getByRole('button', {name: '登记开播', exact: true}).click();
  await page.getByText('已登记开播', {exact: true}).waitFor();
  assert.equal(await confirmFirst.count(), 0);
  await page.getByRole('button', {name: '登记下播', exact: true}).click();
  await page.getByText('等待新增消耗', {exact: true}).waitFor();
  assert.deepEqual(new Set(touched.map(([kind]) => kind)), new Set(['api', 'browser']));
  assert.ok(touched.every(([, company, accountId]) => company === a.company && accountId === a.accountId));
});

test('通过本机 HTTP 改名和换绑后，既有平台映射仍能在新广告户识别开播', options, async t => {
  const {serveSimple} = await import('../src/simple/server.mjs');
  const {createAnchorLedger} = await import('../src/simple/anchor-ledger.mjs');
  const {captureLiveSessionEvidence} = await import('../src/simple/live-session.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'anchor-mapping-fixture-'));
  let app;
  t.after(async () => {
    try { await app?.close(); }
    finally { await rm(directory, {recursive: true, force: true}); }
  });
  const ledger = createAnchorLedger({directory, clock: () => now - 60_000});
  let original;
  try {
    original = ledger.save({name: '已有映射的主播', accounts: [a], platformAnchorId: anchorIdentity});
  } finally {
    ledger.close();
  }
  const platformSessionId = 'platform-fixture-session';
  const records = [{...d, anchorIdentity, platformSessionId, startedAt: now, endedAt: null, platformAt: now}];
  const evidenceFile = join(directory, 'sessions.json');
  await writeFile(evidenceFile, JSON.stringify({version: 1, records}), {mode: 0o600});
  const captures = fullReadings(a, 1);
  const frame = (kind, {company, accountId}) => ({
    source: 'oceanengine-' + kind, sampledAt: now, completedAt: now, company, accountId, ...captures[kind].data
  });
  app = await serveSimple({port: 0, directory, clock: () => now, bridgeFactory: () => null,
    ai: {status: async () => ({connected: false, sharing: false}), close() {}},
    preferences: {read: () => ({}), close() {}},
    sources: {
      listAccounts: async () => ({accounts: [{...a, name: '原广告户'}, {...d, name: '新广告户'}], errors: {}}),
      checkAccess: async account => [a, d].some(candidate =>
        candidate.company === account.company && candidate.accountId === account.accountId),
      captureApi: async account => frame('api', account),
      captureBrowser: async account => {
        const observation = frame('browser', account);
        await captureLiveSessionEvidence(observation, evidenceFile);
        return observation;
      },
      close() {}
    }});
  const page = await newPage(t);
  await page.route('**/*', route => new URL(route.request().url()).origin === app.url ? route.continue() : route.abort());
  await page.goto(app.url);
  await page.getByText('等待新增消耗', {exact: true}).waitFor();
  const mapping = page.getByRole('tabpanel', {name: '主播与广告户'});
  await page.getByRole('tab', {name: '主播与广告户'}).click();
  await mapping.getByRole('button', {name: '编辑 已有映射的主播'}).click();
  assert.equal(await mapping.getByText(anchorIdentity).count(), 0);
  assert.equal(await mapping.getByLabel('直播间抖音号').inputValue(), '');
  await mapping.getByLabel('主播名称').fill('换绑后的主播');
  await mapping.getByRole('checkbox', {name: new RegExp(a.accountId)}).uncheck();
  await mapping.getByRole('checkbox', {name: new RegExp(d.accountId)}).check();
  const posted = page.waitForRequest(request => request.method() === 'POST' && request.url() === app.url + '/api/anchor');
  await mapping.getByRole('button', {name: '保存', exact: true}).click();
  await mapping.getByRole('button', {name: '编辑 换绑后的主播'}).waitFor();
  assert.deepEqual((await posted).postDataJSON(), {
    id: original.id, revision: original.revision, name: '换绑后的主播', accounts: [d]
  });
  await page.getByRole('tab', {name: '主播消耗中台'}).click();
  const renamed = page.locator('.anchor-row').filter({has: page.getByRole('button', {name: '换绑后的主播', exact: true})});
  await renamed.getByText('平台已报开播', {exact: true}).waitFor();
  const response = await page.request.get(app.url + '/api/detail?id=' + encodeURIComponent(original.id));
  assert.equal(response.status(), 200);
  const {anchor} = await response.json();
  assert.deepEqual(anchor.accounts, [d]);
  assert.equal(anchor.activeSession.startedAt, now);
  assert.equal(anchor.activeSession.platformSessionId, platformSessionId);
});

test('展开后只查询该主播，首页返回 304 时仍更新历史订单与迟到的场次消耗', options, async t => {
  const {row, data, reads, gates, flags} = await fixture(t, {deferHistory: true});
  const first = row('第一位主播');
  await first.getByRole('button', {name: '第一位主播', exact: true}).click();
  assert.ok(!reads.some(read => read.path === 'history'));
  const gate = {started: Promise.withResolvers(), release: Promise.withResolvers()};
  gates.set('history-preview', gate);
  flags.historyPreview = {...closedSession, businessOrders: {count: null, status: 'pending'}};
  try {
    await first.locator('summary').filter({hasText: '场次历史'}).click();
    await gate.started.promise;
    await first.getByText('正在读取场次历史…', {exact: true}).waitFor();
    assert.equal(await first.getByText('暂无场次记录。', {exact: true}).count(), 0);
  } finally {
    gates.delete('history-preview');
    gate.release.resolve();
  }
  const card = first.locator('.history summary').filter({hasText: '17:04:05'});
  await card.filter({hasText: '待采集'}).waitFor();
  flags.notModified = true;
  flags.historyPreview = {...closedSession, metrics: {...closedSession.metrics, sessionSpendFen: 90100}};
  await card.filter({hasText: /¥901\.00.*3 单/u}).waitFor();
  assert.ok(reads.filter(read => read.path === 'history').every(read => read.query.id === data.anchors[0].id));
  assert.ok(reads.filter(read => read.path === 'state').every(read => !Object.hasOwn(read.query, 'historyId')));
});

test('收起历史或切换 Tab 取消读取，重新展示可再查，撤权清除已读历史', options, async t => {
  const {page, row, data, gates, flags} = await fixture(t, {deferHistory: true});
  const first = row('第一位主播');
  await first.getByRole('button', {name: '第一位主播', exact: true}).click();
  const heading = first.locator('summary').filter({hasText: /^场次历史/u});
  for (const hide of [() => heading.click(), () => page.getByRole('tab', {name: '主播与广告户'}).click()]) {
    const gate = {started: Promise.withResolvers(), release: Promise.withResolvers()};
    gates.set('history-preview', gate);
    try {
      await heading.click();
      await gate.started.promise;
      const cancelled = page.waitForEvent('requestfailed', {predicate: request => new URL(request.url()).pathname === '/api/history'});
      await hide();
      assert.match((await cancelled).failure().errorText, /ABORTED/u);
    } finally {
      gates.delete('history-preview');
      gate.release.resolve();
    }
  }
  await page.getByRole('tab', {name: '主播消耗中台'}).click();
  const history = first.locator('.history summary').filter({hasText: '17:04:05'});
  await history.waitFor();
  data.accounts = data.accounts.filter(account => account.accountId !== a.accountId);
  flags.hideHistory = true;
  await history.waitFor({state: 'detached'});
});

test('历史请求超时后可以重试，空结果只在实际返回后显示', options, async t => {
  const {row, flags} = await fixture(t, {deferHistory: true, activeSession: false});
  const first = row('第一位主播');
  flags.failHistory = true;
  await first.getByRole('button', {name: '第一位主播', exact: true}).click();
  await first.locator('summary').filter({hasText: '场次历史'}).click();
  await first.getByText('暂时无法读取场次历史', {exact: true}).waitFor();
  assert.equal(await first.getByText('暂无场次记录。', {exact: true}).count(), 0);
  flags.failHistory = false;
  flags.hideHistory = true;
  await first.getByRole('button', {name: '查询场次历史'}).click();
  await first.getByText('暂无场次记录。', {exact: true}).waitFor();
});

test('超过 176 位主播展开历史仍限制并发，立即取数沿用短 POST 路径', options, async t => {
  const {page, row, data, reads, gates} = await fixture(t, {deferHistory: true, extraAnchors: 176});
  const gate = {started: Promise.withResolvers(), release: Promise.withResolvers()};
  gates.set('history-preview', gate);
  try {
    await page.evaluate(ids => {
      for (const id of ids) {
        const view = document.querySelector('[data-anchor="' + id + '"]');
        view.querySelector('[data-action="detail"]').click();
        view.querySelector('[data-section="history"]').click();
      }
    }, data.anchors.map(anchor => anchor.id));
    assert.equal(await page.locator('details.history[open]').count(), 178);
    await gate.started.promise;
    const request = page.waitForRequest(req => req.method() === 'POST' && new URL(req.url()).pathname === '/api/collect');
    await row('第一位主播').getByRole('button', {name: '立即取数', exact: true}).click();
    const posted = await request;
    assert.equal(posted.url(), origin + '/api/collect');
    assert.equal(posted.headers()['x-ai-ocean-history'], 'visible');
    assert.ok(reads.filter(read => read.path === 'history').length <= 4);
    assert.ok(reads.filter(read => read.path === 'state').every(read => !Object.hasOwn(read.query, 'historyId')));
    await page.getByRole('tab', {name: '主播与广告户'}).click();
  } finally {
    gates.delete('history-preview');
    gate.release.resolve();
  }
});

test('主播范围和关键词即时组合，筛掉主播后保留展开位置，刷新移走当前行时焦点回到查找框', options, async t => {
  const {page, data, row, writes} = await fixture(t, {viewport: {width: 390, height: 844}});
  const search = page.getByRole('searchbox', {name: '查找主播'});
  const filter = page.getByRole('combobox', {name: '显示范围'});
  const clear = page.getByRole('button', {name: '清除筛选'});
  const first = row('第一位主播');
  await first.getByRole('button', {name: '第一位主播'}).click();
  await first.locator('.account-title').first().waitFor();
  await search.fill(c.accountId);
  await row('第二位主播').waitFor();
  assert.equal(await first.count(), 0);
  await filter.selectOption('active');
  await page.getByText('没有符合条件的主播。可更换关键词或清除筛选。').waitFor();
  assert.equal(await page.getByRole('button', {name: '绑定广告户'}).count(), 0);
  await clear.focus();
  await page.keyboard.press('Enter');
  assert.equal(await search.evaluate(input => input === document.activeElement), true);
  assert.equal(await first.getByRole('button', {name: '第一位主播'}).getAttribute('aria-expanded'), 'true');

  await filter.selectOption('issues');
  await page.getByText('显示 1 / 2 位主播').waitFor();
  await first.waitFor();
  await filter.selectOption('active');
  await first.getByRole('button', {name: '第一位主播'}).focus();
  data.anchors[0].activeSession = null;
  await page.getByText('显示 0 / 2 位主播').waitFor();
  assert.equal(await search.evaluate(input => input === document.activeElement), true);
  await clear.click();
  await search.fill('ANCHOR A');
  await first.waitFor();
  assert.equal(await row('第二位主播').count(), 0);
  assert.deepEqual(writes, []);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

test('分析按广告和建议逐行展示，空结果说明原因，同名项目能按版本与户号区分', options, async t => {
  const {page, data, row} = await fixture(t, {viewport: {width: 390, height: 844}});
  const anchor = data.anchors[0];
  anchor.ai = {mode: 'analysis', lastAnalysis: {at: now, adAdvice: [
    {...a, edition: 'standard', adId: sharedId, adName: unsafeName, suggestion: '保留当前出价，下一轮复查点击变化。'},
    {...b, edition: 'marketing', adId: sharedId, adName: unsafeName, suggestion: '先核对素材付费次数。'}
  ]}};
  await page.reload();
  const table = row(anchor.name).getByRole('table', {name: '本轮广告建议'});
  await table.waitFor();
  assert.deepEqual(await table.getByRole('columnheader').allTextContents(), ['广告', '建议']);
  const labels = await table.getByRole('rowheader').allTextContents();
  assert.ok(labels[0].includes(a.accountId) && labels[0].includes('智擎版'));
  assert.ok(labels[1].includes(b.accountId) && labels[1].includes('标准版'));
  assert.deepEqual(await table.getByRole('cell').allTextContents(), anchor.ai.lastAnalysis.adAdvice.map(row => row.suggestion));
  assert.equal(await row(anchor.name).getByText(/其他广告建议/u).count(), 0);
  assert.equal(await table.locator('img').count(), 0);
  assert.ok(await table.evaluate(el => el.getBoundingClientRect().right <= document.documentElement.clientWidth));
  anchor.ai.lastAnalysis = {at: now, adAdvice: [], adviceNotice: '本轮缺少广告明细，等下次采集后再分析。'};
  await page.reload();
  await row(anchor.name).getByText(anchor.ai.lastAnalysis.adviceNotice, {exact: true}).waitFor();
  assert.equal(await table.count(), 0);
});

test('本轮优先展示三条广告建议，核验、分析和失败期间可继续阅读展开的建议，成功后原位更新', options, async t => {
  const {data, page, row, writes} = await fixture(t, {viewport: {width: 390, height: 844}});
  const anchor = data.anchors[0];
  const ads = ['80', '41', '96', '20', '13'].map(id => ({
    ...a, edition: 'standard', adId: id, suggestion: '继续观察广告 ' + id + ' 的下一轮点击。'
  }));
  anchor.ai = {mode: 'analysis', lastAnalysis: {at: now, adAdvice: ads}};
  await page.reload();
  const line = row(anchor.name).locator('.line');
  const table = line.getByRole('table', {name: '本轮广告建议', exact: true});
  await table.waitFor();
  assert.deepEqual(await table.getByRole('cell').allTextContents(), ads.slice(0, 3).map(ad => ad.suggestion));
  const more = line.getByText('其他广告建议（2 条）', {exact: true});
  const otherTable = {name: '其他广告建议', exact: true};
  assert.equal(await line.getByRole('table', otherTable).count(), 0);
  await more.focus();
  await page.keyboard.press('Enter');
  assert.equal(await more.evaluate(el => el === document.activeElement && el.parentElement.open), true);
  assert.deepEqual(await line.getByRole('table', otherTable).getByRole('cell').allTextContents(),
    ads.slice(3).map(ad => ad.suggestion));
  assert.ok(await line.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await line.getByRole('button', {name: anchor.name, exact: true}).click();
  const activity = row(anchor.name).locator('details.activity');
  await activity.locator('summary').first().click();
  const activityMore = activity.getByText('其他广告建议（2 条）', {exact: true});
  await activityMore.waitFor();
  assert.equal(await activity.getByRole('table', otherTable).count(), 0);

  const firstTable = await table.elementHandle();
  const expandedTable = line.getByRole('table', otherTable);
  const originalExpandedTable = await expandedTable.elementHandle();
  for (const [state, status] of [
    [{running: true, phase: 'verifying'}, '正在核验…'],
    [{running: true, phase: 'analyzing'}, '正在分析…'],
    [{running: false, phase: null, error: '本轮模型暂时不可用'}, '本轮模型暂时不可用'],
  ]) {
    Object.assign(anchor.ai, state);
    await line.getByText(status, {exact: true}).waitFor();
    assert.equal(await table.evaluate((current, original) => current === original, firstTable), true);
    assert.equal(await expandedTable.evaluate((current, original) => current === original, originalExpandedTable), true);
    assert.deepEqual(await table.getByRole('cell').allTextContents(), ads.slice(0, 3).map(ad => ad.suggestion));
    assert.deepEqual(await expandedTable.getByRole('cell').allTextContents(), ads.slice(3).map(ad => ad.suggestion));
  }
  const updated = ads.map(ad => ({...ad, suggestion: '新一轮复查广告 ' + ad.adId + ' 的消耗。'}));
  Object.assign(anchor.ai, {error: null, lastAnalysis: {at: now + 120_000, adAdvice: updated}});
  await expandedTable.getByText(updated[4].suggestion, {exact: true}).waitFor();
  assert.deepEqual(await table.getByRole('cell').allTextContents(), updated.slice(0, 3).map(ad => ad.suggestion));
  assert.deepEqual(await expandedTable.getByRole('cell').allTextContents(), updated.slice(3).map(ad => ad.suggestion));
  await activityMore.click();
  await more.click();
  assert.equal(await line.getByRole('table', otherTable).count(), 0);
  await activity.getByText(updated[4].suggestion, {exact: true}).waitFor();
  assert.deepEqual(writes, []);
});

test('漏回的广告单独列为待补，可核对身份，已有建议照常显示', options, async t => {
  const {data, page, row} = await fixture(t);
  const anchor = data.anchors[0];
  const missing = {...b, edition: 'marketing', adId: sharedId, adName: unsafeName};
  const returned = {...a, edition: 'standard', adId: sharedId, suggestion: '本轮点击成本持平，继续观察。'};
  anchor.ai = {mode: 'analysis', lastAnalysis: {at: now, adAdvice: [returned], missingAds: [missing],
    adviceNotice: '1 个广告尚未取得有效建议。'}};
  await page.reload();
  const line = row(anchor.name).locator('.line');
  await line.getByText(returned.suggestion, {exact: true}).waitFor();
  await line.getByText(anchor.ai.lastAnalysis.adviceNotice, {exact: true}).waitFor();
  assert.equal(await line.getByText(/其他广告建议/u).count(), 0);
  const pending = line.getByText('待补建议的广告（1 条）', {exact: true});
  await pending.click();
  const label = await line.getByRole('listitem').textContent();
  assert.ok([missing.adName, missing.adId, '标准版', missing.accountId].every(part => label.includes(part)));
  assert.equal(await line.locator('img').count(), 0);
  anchor.ai.lastAnalysis.adAdvice = [];
  await line.getByRole('table', {name: '本轮广告建议'}).waitFor({state: 'detached'});
  await line.getByText(anchor.ai.lastAnalysis.adviceNotice, {exact: true}).waitFor();
  await line.getByRole('listitem').waitFor();
});

test('重点排序未齐时只展开 AI 已选中的广告，其余已分析广告仍可查看', options, async t => {
  const {data, page, row} = await fixture(t);
  const anchor = data.anchors[0];
  const adAdvice = ['6', '5', '4', '3'].map(adId => ({...a, edition: 'standard', adId, suggestion: '建议观察 ' + adId}));
  const result = {at: now, focusCount: 1, adAdvice, adviceNotice: '本轮仅确认 1 条重点建议。'};
  anchor.ai = {mode: 'analysis', lastAnalysis: result};
  await page.reload();
  const line = row(anchor.name).locator('.line');
  const table = line.getByRole('table', {name: '本轮广告建议', exact: true});
  await table.waitFor();
  assert.deepEqual(await table.getByRole('cell').allTextContents(), [adAdvice[0].suggestion]);
  await line.getByText(result.adviceNotice, {exact: true}).waitFor();
  await line.getByText('其他广告建议（3 条）', {exact: true}).click();
  assert.deepEqual(await line.getByRole('table', {name: '其他广告建议'}).getByRole('cell').allTextContents(),
    adAdvice.slice(1).map(ad => ad.suggestion));
  Object.assign(result, {focusCount: 0, adviceNotice: '本轮尚未确认重点建议。'});
  await line.getByText(result.adviceNotice, {exact: true}).waitFor();
  assert.equal(await table.count(), 0);
  await line.getByText('其他广告建议（4 条）', {exact: true}).waitFor();
  assert.deepEqual(await line.getByRole('table', {name: '其他广告建议'}).getByRole('cell').allTextContents(),
    adAdvice.map(ad => ad.suggestion));
});

test('筛掉主播会取消其历史请求，恢复筛选后从原位置续读，长分析可按需展开', options, async t => {
  const {page, row, data, gates} = await fixture(t, {deferHistory: true});
  const first = row('第一位主播');
  const summary = '最近一轮分析。'.repeat(20) + '等待下一次核对。';
  data.anchors[0].ai.lastAnalysis = {summary};
  await first.getByRole('button', {name: '第一位主播'}).click();
  const gate = {started: Promise.withResolvers(), release: Promise.withResolvers()};
  gates.set('history-preview', gate);
  try {
    await first.locator('[data-section="history"]').click();
    await gate.started.promise;
    const aborted = page.waitForEvent('requestfailed', {predicate: req => new URL(req.url()).pathname === '/api/history'});
    await page.getByRole('searchbox', {name: '查找主播'}).fill(c.accountId);
    assert.match((await aborted).failure().errorText, /ABORTED/u);
  } finally {
    gates.delete('history-preview');
    gate.release.resolve();
  }
  await page.getByRole('button', {name: '清除筛选'}).click();
  await first.locator('.history[open] summary').filter({hasText: '17:04:05'}).waitFor();
  const analysis = first.locator('summary[data-section="analysis-summary"]');
  await analysis.waitFor();
  assert.equal(await first.getByText(summary, {exact: true}).count(), 0);
  await analysis.focus();
  await page.keyboard.press('Enter');
  await first.getByText(summary, {exact: true}).waitFor();
  assert.equal(await analysis.evaluate(control => control === document.activeElement), true);
});
