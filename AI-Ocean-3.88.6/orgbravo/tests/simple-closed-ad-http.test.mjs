import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {createDataSources} from '../src/simple/data.mjs';
import {serveSimple} from '../src/simple/server.mjs';

const account = {company: 'orgalpha', accountId: '810000001'};
const other = {company: 'orgbravo', accountId: '810000002'};
const originalProjectId = '1234567890000000101';
const originalParentId = '1234567890000000201';
const originalPromotionId = '1234567890000000301';
const templateRevision = 'a3'.repeat(32);
const projectBudgetFen = 30_000;
const minute = 60_000;
const startTime = Date.parse('2026-12-08T12:00:00+08:00');
const beijing = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});
const sameAccount = (a, b) => a.company === b.company && a.accountId === b.accountId;
const changeOfMode = ({id, revision, activeSession, ai}, mode) => ({id, revision,
  sessionId: activeSession?.id ?? null, modeVersion: ai.version, mode});
const forEdition = ({id, revision}, edition, scope = account) => ({id, revision, ...scope, edition});

async function eventually(check, message) {
  const until = Date.now() + 6000;
  do {
    const value = await check();
    if (value) return value;
    await delay(20);
  } while (Date.now() < until);
  assert.fail(typeof message === 'function' ? await message() : message);
}

function originalAds() {
  return [
    {...account, edition: 'standard', layer: 'project', id: originalProjectId, name: '原智擎广告',
      enabled: true, spendFen: 1800},
    {...account, edition: 'marketing', layer: 'project', id: originalParentId, name: '原标准版父项目',
      enabled: true, spendFen: 0},
    {...account, edition: 'marketing', layer: 'promotion', id: originalPromotionId, parentId: originalParentId,
      name: '原标准版广告', enabled: true, spendFen: 340},
    {...other, edition: 'standard', layer: 'project', id: '1234567890000000102', name: '另一户原广告',
      enabled: false, spendFen: 0},
  ];
}

function platformFixture({canTest = true} = {}) {
  const objects = originalAds();
  const initial = structuredClone(objects);
  const calls = [], receipts = new Map(), deleted = new Set(), pairWrites = [];
  const faults = {loseCreateLayer: null, recoverCreateReceipt: false, beforeCreate: null};
  let nextId = 1234567890000000400n, clock = () => startTime;
  const layersOf = edition => edition === 'standard' ? ['project'] : ['project', 'promotion'];
  const sameScope = (row, scope) => sameAccount(row, scope) && row.edition === scope.edition;
  const target = ({company, accountId, edition, layer, parentId, id, requestKey}) =>
    ({company, accountId, edition, layer, parentId, id, requestKey});
  const template = ({company, accountId, edition}) => ({company, accountId, edition, id: `fixture-${edition}`,
    revision: templateRevision, name: '已审核离线模板', ready: true, reason: null,
    budgetMode: 'BUDGET_MODE_DAY', budgetFen: projectBudgetFen, bidFen: 1800, materialCount: 2});
  const find = request => objects.find(row => sameScope(row, request) && row.layer === request.layer &&
    row.id === request.id && (row.parentId ?? null) === request.parentId);
  const closedAdPlatform = {
    async capabilities({edition}) {
      return {available: true, canCreate: true, canRead: true, canDelete: true, canTest, layers: layersOf(edition),
        code: 'ready', reason: null, testReason: canTest ? null : '原请求回执无法按键恢复'};
    },
    async listTemplates(request) { return [template(request)]; },
    async prepare(request) {
      calls.push({type: 'prepare', requestId: request.requestId});
      const {company, accountId, edition, templateId, templateRevision} = request;
      const selected = template(request);
      assert.equal(templateId, selected.id);
      assert.equal(templateRevision, selected.revision);
      return {company, accountId, edition, templateId, templateRevision, status: 'ready', closedOnCreate: true,
        readById: true, deleteById: true, reconcileByKey: canTest, layers: layersOf(edition),
        budgetFen: projectBudgetFen, budgetMode: 'BUDGET_MODE_DAY',
        sourceIds: initial.filter(row => sameScope(row, request)).map(row => row.id)};
    },
    async createLayer(request) {
      const scope = target(request);
      await faults.beforeCreate?.(request);
      if (await request.checkAllowed() !== true) {
        calls.push({type: 'create-denied', ...scope});
        return {...scope, source: 'create_response', status: 'not_sent'};
      }
      const id = String(++nextId);
      calls.push({type: 'create', ...scope, outputId: id, enabled: request.enabled});
      assert.equal(request.enabled, false);
      assert.ok(!receipts.has(request.requestKey), '同一提交键不应第二次发送到平台');
      if (request.layer === 'promotion') {
        assert.equal(find({...request, layer: 'project', id: request.parentId, parentId: null})?.enabled, false);
      }
      const {company, accountId, edition, layer, parentId} = scope;
      objects.push({company, accountId, edition, layer, parentId, id, name: '离线新建广告', enabled: false, spendFen: 0,
        budgetFen: projectBudgetFen});
      const receipt = {...scope, id, status: 'created', source: 'create_response', platformRequestId: `create-${id}`};
      receipts.set(request.requestKey, receipt);
      if (faults.loseCreateLayer === request.layer) throw new Error('模拟平台已创建，但原始响应丢失');
      return receipt;
    },
    async reconcileCreate(request) {
      calls.push({type: 'reconcile', ...target(request)});
      if (!faults.recoverCreateReceipt) return null;
      const receipt = receipts.get(request.requestKey);
      return receipt && {...receipt, source: 'request_receipt'};
    },
    async readLayer(request) {
      const row = find(request);
      const status = row ? 'present' : 'absent';
      calls.push({type: 'read', ...target(request), status, enabled: row?.enabled});
      const children = row?.edition === 'marketing' && row.layer === 'project'
        ? {childrenComplete: true, childIds: objects.filter(child => sameScope(child, row) && child.parentId === row.id)
          .map(child => child.id)} : {};
      return {...target(request), source: 'readback', status, enabled: row?.enabled,
        complete: true, observedAt: request.readStartedAt, budgetFen: row?.budgetFen, budgetMode: 'BUDGET_MODE_DAY',
        deleted: deleted.has(request.id), ...children};
    },
    async deleteLayer(request) {
      if (await request.checkAllowed() !== true) return {...target(request), source: 'delete_response', status: 'not_sent'};
      calls.push({type: 'delete', ...target(request)});
      const row = find(request);
      assert.ok(row && !initial.some(original => original.id === row.id), '测试回收只能删除新对象');
      if (request.layer === 'project') assert.ok(!objects.some(child => child.parentId === row.id));
      objects.splice(objects.indexOf(row), 1);
      deleted.add(row.id);
      return {...target(request), source: 'delete_response', status: 'accepted', platformRequestId: `delete-${request.id}`};
    },
  };
  const marketingPairBrowser = {
    async readPair({company, accountId, edition, projectId, promotionId}) {
      assert.equal(edition, 'marketing');
      const scope = {company, accountId, edition};
      const parent = find({...scope, layer: 'project', id: projectId, parentId: null});
      const child = find({...scope, layer: 'promotion', id: promotionId, parentId: projectId});
      if (!parent || !child) return null;
      return {...scope, projectId, promotionId, projectEnabled: parent.enabled, promotionEnabled: child.enabled,
        projectBudgetFen: parent.budgetFen, promotionBudgetFen: child.budgetFen, observedAt: clock(),
        childIds: objects.filter(row => sameScope(row, scope) && row.parentId === projectId).map(row => row.id),
        childrenComplete: true};
    },
    async setPairLayerEnabled(request) {
      const snapshot = await marketingPairBrowser.readPair(request);
      assert.ok(snapshot, '同户同版新父子必须均在位');
      const {projectEnabled, promotionEnabled} = snapshot;
      assert.deepEqual(request.expected, {projectEnabled, promotionEnabled});
      if (await request.checkAllowed() !== true || await request.beforeClick(snapshot) !== true) {
        return {status: 'skipped', note: '离线浏览器未取得本次点击许可', snapshot};
      }
      const {layer, enabled, projectId, promotionId} = request;
      const id = layer === 'project' ? projectId : promotionId;
      const row = find({...request, id, parentId: layer === 'project' ? null : projectId});
      assert.ok(row && !initial.some(item => item.id === id), '接管应使用该场真实生成的新 ID');
      row.enabled = enabled;
      pairWrites.push({layer, id, enabled});
      return {status: 'verified', snapshot: await marketingPairBrowser.readPair(request)};
    },
  };
  return {objects, initial, calls, faults, closedAdPlatform, marketingPairBrowser, pairWrites,
    useClock(value) { clock = value; },
    writes: () => calls.filter(call => call.type === 'create' || call.type === 'delete')};
}

// The report client and browser fixtures share the simulated platform's object list.
// The real collection, workspace, scene and creation ledgers consume their results.
function readings({objects, canAccess, clock}) {
  const ads = (accountId, edition) => objects.filter(row => row.accountId === accountId && row.edition === edition &&
    row.layer === (edition === 'standard' ? 'project' : 'promotion'));
  const metrics = spendFen => ({spendFen, impressions: spendFen === 0 ? 0 : 100, clicks: spendFen === 0 ? 0 : 10,
    conversions: 0});
  function client(scope) {
    return {
      listReportAccounts: async () => ({advertisers: [{advertiserId: scope.accountId, name: '离线广告户'}]}),
      checkSharedAccounts: async ids => ids.length === 1 && ids[0] === scope.accountId && canAccess(scope),
      readReportRange: async (accountId, date, _endDate, {edition}) => ({days: [{date}],
        totals: metrics(ads(accountId, edition).reduce((sum, row) => sum + row.spendFen, 0))}),
      readReportDetails: async ({advertiserId, level, page, edition}) => {
        const rows = level === 'ad' ? ads(advertiserId, edition).map(row => ({id: row.id, name: row.name,
          ...metrics(row.spendFen)})) : [];
        const standard = edition === 'standard';
        return {rows, page, pageSize: 100, total: rows.length, idField: standard ? 'cdp_project_id' : 'cdp_promotion_id',
          dataTopic: standard ? 'STD_BASIC_DATA' : 'BASIC_DATA'};
      },
    };
  }
  const platform = {
    async captureInventory({company, accountId, statDate}) {
      const readAt = clock();
      const rows = ads(accountId, 'standard').map(({id, enabled, budgetFen = projectBudgetFen}) =>
        ({id, enabled, readAt, budgetFen, budget: `${budgetFen / 100}元`}));
      return {company, accountId, statDate, source: 'oceanengine-browser', edition: 'zhiqing', timeZone: 'Asia/Shanghai',
        startedAt: readAt, readAt, projectComplete: true, complete: true, projectCount: rows.length, targetTaskCount: 0,
        evidence: {projectList: {complete: true, total: rows.length}}, projects: rows.map(({id, budgetFen, budget}) =>
          ({id, budgetFen, budget, targetTasks: []})),
        projectSwitches: {listReadAt: readAt, rows}};
    },
    async capture({company, accountId, browserEdition}) {
      const at = clock(), day = beijing.format(at), capturedAt = new Date(at).toISOString();
      const local = new Date(at + 8 * 60 * minute).toISOString();
      const updated = local.slice(5, 10) + ' ' + local.slice(11, 16) + '更新';
      const base = {company, accountId, capturedAt, fullData: true, spendFilterMinFen: 10};
      if (browserEdition === 'legacy') return {...base, edition: '旧版', date: day, totalCount: 0,
        summary: {spend: 0, shows: 0, clicks: 0}, units: []};
      const projects = ads(accountId, 'standard').filter(row => row.spendFen >= 10).map(row => ({id: row.id, name: row.name,
        projectPage: 1, switchOn: row.enabled, spend: row.spendFen / 100, impr: 100, clicks: 10,
        materials: [], materialCount: 0}));
      return {...base, day, updated, projects, listUpdates: [updated], pageUpdates: [{page: 1, updated}],
        stats: {projectPages: 1}};
    },
  };
  return createDataSources({clients: {[account.company]: client(account), [other.company]: client(other)},
    platform, clock, liveSessionFile: ''});
}

async function httpFixture(t, {objects, closedAdPlatform, marketingPairBrowser, autonomousSwitchFactory, useClock,
  analyze = () => ({summary: '离线分析', decisions: []})}) {
  const directory = await mkdtemp(join(tmpdir(), 'simple-closed-ad-http-'));
  const denied = new Set(), aiInputs = [], scheduled = new Set();
  const previousEnvironment = new Map();
  for (const [key, name] of [['CODEX_HOME', 'codex'], ['OCEANENGINE_KNOWLEDGE_DB', 'knowledge.sqlite3']]) {
    previousEnvironment.set(key, process.env[key]);
    process.env[key] = join(directory, name);
  }
  let app, csrf, now = startTime;
  const clock = () => now;
  useClock(clock);
  const canAccess = scope => !denied.has(scope.accountId);
  function anchorSchedule(run, duration) {
    const timer = {run, at: clock() + duration};
    scheduled.add(timer);
    return timer;
  }

  async function stop() {
    const running = app;
    app = undefined;
    await running?.close();
  }
  t.after(async () => {
    try { await stop(); }
    finally {
      for (const [key, value] of previousEnvironment) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(directory, {recursive: true, force: true});
    }
  });

  async function json(path, options = {}, status = 200) {
    const response = await fetch(new URL(path, app.url), {...options, signal: AbortSignal.timeout(8000)});
    const payload = await response.json();
    assert.equal(response.status, status, `${options.method ?? 'GET'} ${path} ${JSON.stringify(payload).slice(0, 700)}`);
    return payload;
  }
  const state = () => json('/api/state?view=center');
  const detail = async id => (await json(`/api/detail?id=${encodeURIComponent(id)}`)).anchor;
  const post = (path, body, status, token = csrf) => json(`/api/${path}`, {method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-CSRF-Token': token}, body: JSON.stringify(body)}, status);
  const postAnchor = async (path, anchor, input = {}, status) =>
    (await post(path, {id: anchor.id, revision: anchor.revision, ...input}, status)).anchors?.find(row => row.id === anchor.id);

  async function open() {
    const ai = {
      status: async () => ({connected: true, sharing: true, pending: false, error: null}),
      cachedModels: () => ['offline-model'],
      analyze: async ({input, ...fields}) => {
        const view = JSON.parse(input);
        aiInputs.push(view);
        return analyze(view, fields);
      },
      close() {},
    };
    const orders = {start() {}, close() {}, state(_name, session) {
      return session ? {status: 'ready', partial: false, count: 4, asOf: clock()} : null;
    }};
    app = await serveSimple({port: 0, directory, ai, orders, closedAdPlatform, marketingPairBrowser, autonomousSwitchFactory, clock,
      anchorSchedule, anchorUnschedule: timer => scheduled.delete(timer), bridgeFactory: () => null,
      preferences: {read: () => ({model: 'offline-model'}), close() {}}, sources: readings({objects, canAccess, clock})});
    const ready = await eventually(async () => {
      const value = await state();
      return !value.directory.loading && value.accounts.length === 2 && value;
    }, '没有载入离线广告户');
    csrf = ready.csrf;
    return ready;
  }

  return {open, stop, detail, post, postAnchor, aiInputs, denied,
    get now() { return now; },
    advance(duration = minute) { now += duration; },
    runScheduledAnalysis() {
      const due = [...scheduled].filter(timer => timer.at <= clock());
      assert.ok(due.length, '主播正式分析定时器未登记待执行轮次');
      for (const timer of due) {
        scheduled.delete(timer);
        timer.run();
      }
    },
    async anchor(accounts = [account], name = '离线建单主播') {
      const state = await post('anchor', {name, accounts});
      const row = state.anchors.find(row => row.name === name);
      assert.ok(row, '保存后应返回主播');
      return row;
    },
    async readings(anchor) {
      return eventually(async () => {
        const current = await detail(anchor.id);
        return current.readings.length === current.accounts.length && current.readings.every(reading =>
          ['api', 'browser'].every(source => !reading[source].loading && reading[source].data?.sampledAt === now)) && current;
      }, 'API 和浏览器两路采集没有更新');
    },
  };
}

async function selectTemplate(fixture, anchor, edition) {
  const scope = forEdition(anchor, edition);
  const {templates, capabilities} = await fixture.post('ad-templates', scope);
  assert.equal(capabilities.canCreate, true);
  assert.equal(capabilities.canRead, true);
  assert.equal(capabilities.canDelete, true);
  assert.equal(templates.length, 1);
  const {id: templateId, revision, ready} = templates[0];
  assert.equal(ready, true);
  assert.equal(revision, templateRevision);
  return {...scope, templateId, templateRevision: revision};
}

function assertIndependentRead(calls, id, operation, status, enabled) {
  const index = calls.findIndex(call => call.type === operation && (call.outputId ?? call.id) === id);
  assert.notEqual(index, -1, `缺少 ${operation} ${id} 的平台提交`);
  const read = calls.slice(index + 1).find(call => call.type === 'read' && call.id === id && call.status === status);
  assert.ok(read, `缺少 ${operation} 新 ID ${id} 后的独立 ${status} 回读`);
  assert.equal(read.enabled, enabled);
}

test('1.01 HTTP 只创建关闭的智擎测试广告，按独立新 ID 回读、回收和核实删除', async t => {
  const platform = platformFixture();
  const f = await httpFixture(t, platform);
  await f.open();
  const anchor = await f.anchor();
  const template = await selectTemplate(f, anchor, 'standard');
  const requestId = 'closed-test-project';
  const input = {...template, requestId, purpose: 'test'};
  await f.post('ad-create', input, 403, 'wrong-csrf');
  await f.post('ad-create', {...input, purpose: 'production'}, 403);
  await f.post('ad-create', {...input, revision: anchor.revision + 1}, 409);
  await f.post('ad-create', {...input, ...other}, 403);
  assert.deepEqual(platform.writes(), []);

  const {operation} = await f.post('ad-create', input);
  const {projectId} = operation;
  assert.equal(operation.status, 'verified');
  assert.equal(operation.requestId, requestId);
  assert.equal(operation.purpose, 'test');
  assert.equal(operation.frozenSessionId, null);
  assert.ok(projectId && !platform.initial.some(row => row.id === projectId));
  assert.deepEqual(platform.writes().map(({type, outputId, enabled}) => ({type, outputId, enabled})),
    [{type: 'create', outputId: projectId, enabled: false}]);
  assertIndependentRead(platform.calls, projectId, 'create', 'present', false);

  const scope = {...forEdition(anchor, 'standard'), requestId};
  const detail = await f.detail(anchor.id);
  assert.equal(detail.adCreation.operations[0].projectId, projectId);
  assert.equal(detail.adCreation.accounts.find(row => row.edition === 'standard').templates[0].id, input.templateId);
  assert.equal((await f.post('ad-create', input)).operation.projectId, projectId);
  assert.equal((await f.post('ad-reconcile', scope)).operation.status, 'verified');
  await f.post('ad-cleanup', {...scope, edition: 'marketing'}, 404);
  const {operation: cleaned} = await f.post('ad-cleanup', scope);
  assert.equal(cleaned.status, 'cleaned');
  assert.equal(cleaned.projectId, projectId);
  assert.equal((await f.post('ad-cleanup', scope)).operation.status, 'cleaned');
  assert.deepEqual(platform.writes().map(call => [call.type, call.outputId ?? call.id]),
    [['create', projectId], ['delete', projectId]]);
  assertIndependentRead(platform.calls, projectId, 'delete', 'absent', undefined);
  assert.deepEqual(platform.objects, platform.initial);
});

test('1.01 HTTP 保留标准版两层请求，重启后按原键核对丢失回执并按子父顺序回收', async t => {
  const platform = platformFixture();
  const f = await httpFixture(t, platform);
  await f.open();
  const anchor = await f.anchor();
  const template = await selectTemplate(f, anchor, 'marketing');
  const requestId = 'closed-test-parent-and-unit';
  const input = {...template, requestId, purpose: 'test'};
  platform.faults.loseCreateLayer = 'promotion';
  const {operation: uncertain} = await f.post('ad-create', input);
  assert.equal(uncertain.status, 'uncertain');
  assert.equal(uncertain.promotionId, null);
  const [parent, child] = platform.writes();
  assert.equal(uncertain.projectId, parent.outputId);
  assert.equal(child.parentId, parent.outputId);
  assert.equal(parent.enabled, false);
  assert.equal(child.enabled, false);
  assert.notEqual(child.outputId, parent.outputId);
  assert.equal(platform.writes().length, 2);
  assert.equal((await f.post('ad-create', input)).operation.status, 'uncertain');
  assert.equal(platform.writes().length, 2);

  await f.stop();
  await f.open();
  assert.equal((await f.detail(anchor.id)).adCreation.operations[0].status, 'uncertain');
  platform.faults.recoverCreateReceipt = true;
  const scope = {...forEdition(anchor, 'marketing'), requestId};
  const {operation: reconciled} = await f.post('ad-reconcile', scope);
  assert.equal(reconciled.status, 'verified');
  assert.equal(reconciled.projectId, parent.outputId);
  assert.equal(reconciled.promotionId, child.outputId);
  assert.ok(platform.calls.some(call => call.type === 'reconcile' && call.layer === 'promotion' &&
    call.requestKey === child.requestKey && call.parentId === parent.outputId));
  assertIndependentRead(platform.calls, parent.outputId, 'create', 'present', false);
  assertIndependentRead(platform.calls, child.outputId, 'create', 'present', false);

  await f.readings(anchor);
  const live = await f.postAnchor('start', anchor);
  const grant = {...changeOfMode(live, 'managed'), managedPolicy: {allowEnable: true, allowPause: true,
    targetCostFen: 3000, spendAlertFen: 100_000, takeoverExecution: 'live', takeoverProjects: [{...account,
      edition: 'marketing', requestId, projectId: parent.outputId, promotionId: child.outputId, budgetFen: projectBudgetFen}]}};
  await f.post('mode', grant, 409);
  assert.equal((await f.detail(anchor.id)).ai.mode, 'off');
  assert.deepEqual(platform.pairWrites, []);

  const {operation: cleaned} = await f.post('ad-cleanup', {...scope, revision: live.revision});
  assert.equal(cleaned.status, 'cleaned');
  assert.deepEqual(platform.writes().map(call => [call.type, call.outputId ?? call.id]),
    [['create', parent.outputId], ['create', child.outputId], ['delete', child.outputId], ['delete', parent.outputId]]);
  assertIndependentRead(platform.calls, child.outputId, 'delete', 'absent', undefined);
  assertIndependentRead(platform.calls, parent.outputId, 'delete', 'absent', undefined);
  assert.deepEqual(platform.objects, platform.initial);
});

function productionPolicy({company, accountId, edition, templateId, templateRevision}, {takeover, execution} = {}) {
  return {allowEnable: Boolean(takeover), allowPause: Boolean(takeover), targetCostFen: 3000, spendAlertFen: 100_000,
    createClosed: {company, accountId, edition, templateId, templateRevision, ...(takeover && {takeoverBudgetFen: projectBudgetFen})},
    ...(execution && {takeoverExecution: execution})};
}

function proposeCreation() {
  return {summary: '拟按已审核模板关闭建单', decisions: [{action: 'create_closed', reason: '本场使用已授权的关闭模板'}]};
}

async function nextProposal(f, anchor, action) {
  f.advance(2 * minute);
  await f.post('collect', {id: anchor.id});
  const collected = await f.readings(anchor);
  assert.equal(collected.metrics.partial, false, JSON.stringify(collected.metrics));
  f.runScheduledAnalysis();
  return eventually(async () => {
    const {ai} = await f.detail(anchor.id);
    const result = ai.lastAnalysis?.actions.find(result => result.action === action);
    return ai.lastAnalysis?.at === f.now && result && !ai.running && result;
  }, async () => `${action} 未完成。${JSON.stringify((await f.detail(anchor.id)).ai)}`);
}

for (const execution of [undefined, 'live']) {
  test(`1.01 HTTP 本场正式广告按关闭模式建单并${execution === 'live' ? '执行两层启停' : '默认影子接管'}`, async t => {
    const platform = platformFixture();
    let proposal;
    const f = await httpFixture(t, {...platform, analyze: () => proposal ?? proposeCreation()});
    await f.open();
    const anchor = await f.anchor();
    const template = await selectTemplate(f, anchor, 'marketing');
    const managedPolicy = productionPolicy(template, {takeover: true, execution});
    const beforeLive = await f.readings(anchor);
    await f.post('mode', {...changeOfMode(beforeLive, 'managed'), managedPolicy}, 409);
    const analysis = await f.postAnchor('mode', anchor, changeOfMode(beforeLive, 'analysis'));
    await eventually(() => f.aiInputs.some(view => view.mode === 'analysis' && view.activeSession === null), '开播前未运行分析');
    assert.equal(analysis.ai.mode, 'analysis');
    assert.deepEqual(platform.writes(), []);
    await f.postAnchor('mode', anchor, changeOfMode(analysis, 'off'));

    const live = await f.postAnchor('start', anchor);
    const sessionId = live.activeSession.id;
    f.advance();
    await f.post('collect', {id: anchor.id});
    const beforeGrant = await f.readings(anchor);
    assert.equal(beforeGrant.activeSession.id, sessionId);
    assert.equal(beforeGrant.metrics.partial, false, JSON.stringify(beforeGrant.metrics));
    const grant = {...changeOfMode(beforeGrant, 'managed'), managedPolicy};
    const enabled = await f.postAnchor('mode', beforeGrant, grant);
    assert.equal(enabled.ai.mode, 'managed');
    const verified = await eventually(async () => {
      const current = await f.detail(anchor.id);
      const frozen = current.adCreation.operations.find(op => op.status === 'verified' && op.frozenSessionId === sessionId);
      return frozen && !current.ai.running && {current, frozen};
    }, async () => {
      const {ai, adCreation} = await f.detail(anchor.id);
      return `正式关闭建单未核实并冻结到原场次。${JSON.stringify({actions: ai.lastAnalysis?.actions,
        error: ai.error, operations: adCreation.operations})}`;
    });
    const {frozen, current} = verified;
    const {projectId, promotionId, requestId} = frozen;
    const creationAction = current.ai.lastAnalysis.actions.find(action => action.action === 'create_closed');
    assert.deepEqual([creationAction.requestId, creationAction.status], [requestId, 'verified']);
    assert.ok(projectId && promotionId && projectId !== promotionId);
    const created = new Set([projectId, promotionId]);
    assert.ok(platform.initial.every(row => !created.has(row.id)));
    assert.equal(frozen.purpose, 'production');
    assert.equal(frozen.sessionId, sessionId);
    assert.equal(current.live.openingProjectCount, 1);
    for (const id of created) {
      assertIndependentRead(platform.calls, id, 'create', 'present', false);
      assert.equal(platform.objects.find(row => row.id === id).enabled, false);
    }
    assert.equal(platform.writes().length, 2);
    assert.deepEqual(platform.pairWrites, []);

    await f.post('ad-cleanup', {...forEdition(current, 'marketing'), requestId}, 403);
    const duplicate = await nextProposal(f, anchor, 'create_closed');
    assert.equal(duplicate.status, 'skipped');
    assert.equal(platform.writes().length, 2);
    proposal = {summary: '拟开启本场新建父子广告', decisions: [{action: 'enable_created', requestId, reason: '符合本场开启条件'}]};
    const opened = await nextProposal(f, anchor, 'enable_created');
    const takeoverInput = f.aiInputs.at(-1).accounts.find(value => sameAccount(value, account)).takeoverProjects;
    assert.equal(takeoverInput.length, 1);
    const [entry] = takeoverInput;
    assert.deepEqual([entry.requestId, entry.projectId, entry.promotionId, entry.budgetFen, entry.action, entry.ready],
      [requestId, projectId, promotionId, projectBudgetFen, 'enable_created', true]);
    if (execution === 'live') {
      assert.equal(opened.status, 'verified', JSON.stringify(opened));
      assert.deepEqual(platform.pairWrites, [{layer: 'promotion', id: promotionId, enabled: true},
        {layer: 'project', id: projectId, enabled: true}]);
      proposal = {summary: '拟暂停本场新建父子广告', decisions: [{action: 'pause_created', requestId, reason: '按本场授权暂停'}]};
      const paused = await nextProposal(f, anchor, 'pause_created');
      assert.equal(paused.status, 'verified', JSON.stringify(paused));
      assert.deepEqual(platform.pairWrites.slice(2), [{layer: 'project', id: projectId, enabled: false},
        {layer: 'promotion', id: promotionId, enabled: false}]);
    } else {
      assert.equal(opened.status, 'shadow', JSON.stringify(opened));
      assert.deepEqual(platform.pairWrites, []);
    }
    assert.ok(platform.objects.filter(row => created.has(row.id)).every(row => !row.enabled));
    assert.deepEqual(platform.objects.filter(row => !created.has(row.id)), platform.initial);

    f.advance();
    const closed = await f.postAnchor('end', current, {sessionId});
    assert.equal(closed.activeSession, null);
    assert.equal(closed.ai.mode, 'off');
    const next = await f.postAnchor('start', closed);
    assert.notEqual(next.activeSession.id, sessionId);
    assert.equal(next.ai.mode, 'off');
    await f.post('mode', {...grant, revision: next.revision, modeVersion: next.ai.version}, 409);
    assert.equal((await f.detail(anchor.id)).adCreation.operations[0].frozenSessionId, sessionId);
    assert.equal(platform.writes().length, 2);
  });
}

test('1.01 HTTP 开播前关闭备单，开播后按原键和日预算接管同一标准版父子广告', async t => {
  const platform = platformFixture({canTest: false});
  const requestId = 'staged-parent-and-unit';
  let action;
  const f = await httpFixture(t, {...platform, analyze: () => ({summary: '离线核对本场备单',
    decisions: action ? [{action, requestId, reason: '按原键核实的本场备单'}] : []})});
  await f.open();
  const anchor = await f.anchor();
  const template = await selectTemplate(f, anchor, 'marketing');
  const input = {...template, requestId, purpose: 'production'};
  await f.post('ad-stage', {...input, ...other}, 403);
  await f.post('ad-stage', {...input, purpose: 'test'}, 403);
  await f.post('ad-create', {...input, requestId: 'unsupported-test', purpose: 'test'}, 403);
  assert.deepEqual(platform.writes(), []);

  const {operation: staged} = await f.post('ad-stage', input);
  const {projectId, promotionId} = staged;
  const newIds = new Set([projectId, promotionId]);
  assert.equal(staged.requestId, requestId);
  assert.equal(staged.status, 'verified');
  assert.equal(staged.purpose, 'production');
  assert.equal(staged.sessionId, null);
  assert.equal(staged.frozenSessionId, null);
  assert.equal(staged.budgetFen, projectBudgetFen);
  assert.ok(projectId && promotionId && projectId !== promotionId);
  assert.ok(platform.initial.every(row => !newIds.has(row.id)));
  assertIndependentRead(platform.calls, projectId, 'create', 'present', false);
  assertIndependentRead(platform.calls, promotionId, 'create', 'present', false);
  const {operation: replayed} = await f.post('ad-stage', input);
  assert.deepEqual([replayed.requestId, replayed.projectId, replayed.promotionId], [requestId, projectId, promotionId]);
  const scope = {...forEdition(anchor, 'marketing'), requestId};
  const {operation: checked} = await f.post('ad-reconcile', scope);
  assert.equal(checked.status, 'verified');
  assert.deepEqual([checked.requestId, checked.projectId, checked.promotionId, checked.frozenSessionId],
    [requestId, projectId, promotionId, null]);
  const beforeLive = await f.detail(anchor.id);
  assert.equal(beforeLive.activeSession, null);
  assert.equal(beforeLive.ai.mode, 'off');
  assert.deepEqual(platform.writes().map(write => [write.layer, write.outputId, write.enabled]),
    [['project', projectId, false], ['promotion', promotionId, false]]);
  assert.deepEqual(platform.pairWrites, []);

  f.advance();
  await f.post('collect', {id: anchor.id});
  await f.readings(anchor);
  const live = await f.postAnchor('start', anchor);
  const sessionId = live.activeSession.id;
  assert.notEqual(sessionId, null);
  assert.equal((await f.detail(anchor.id)).adCreation.operations[0].frozenSessionId, null);
  await f.post('ad-stage', {...input, revision: live.revision, requestId: 'during-live'}, 409);
  const selection = {...account, edition: 'marketing', requestId, projectId, promotionId, budgetFen: projectBudgetFen};
  const takeoverPolicy = {allowEnable: true, allowPause: true, targetCostFen: 3000, spendAlertFen: 100_000,
    takeoverExecution: 'live', takeoverProjects: [selection]};
  const mode = changeOfMode(await f.detail(anchor.id), 'managed');
  await f.post('mode', {...mode, managedPolicy: {...takeoverPolicy,
    takeoverProjects: [{...selection, projectId: originalParentId, promotionId: originalPromotionId}]}}, 409);
  const afterRejection = await f.detail(anchor.id);
  await f.post('mode', {...changeOfMode(afterRejection, 'managed'), managedPolicy: {...takeoverPolicy,
    takeoverProjects: [{...selection, budgetFen: projectBudgetFen + 1}]}}, 409);
  assert.equal((await f.detail(anchor.id)).adCreation.operations[0].frozenSessionId, null);
  f.advance();
  await f.post('collect', {id: anchor.id});
  const beforeGrant = await f.readings(anchor);
  assert.equal(beforeGrant.metrics.partial, false, JSON.stringify(beforeGrant.metrics));
  const enabled = await f.postAnchor('mode', beforeGrant, {...changeOfMode(beforeGrant, 'managed'), managedPolicy: takeoverPolicy});
  assert.equal(enabled.ai.mode, 'managed');
  const frozen = await eventually(async () => {
    const current = await f.detail(anchor.id);
    const operation = current.adCreation.operations.find(operation => operation.requestId === requestId);
    return operation?.frozenSessionId === sessionId && !current.ai.running && current.ai.lastAnalysis && operation;
  }, async () => `原备单未冻结到本场。${JSON.stringify((await f.detail(anchor.id)).adCreation.operations)}`);
  assert.deepEqual([frozen.projectId, frozen.promotionId, frozen.budgetFen], [projectId, promotionId, projectBudgetFen]);

  action = 'enable_created';
  const opened = await nextProposal(f, anchor, action);
  assert.equal(opened.status, 'verified', JSON.stringify(opened));
  assert.deepEqual(platform.pairWrites, [{layer: 'promotion', id: promotionId, enabled: true},
    {layer: 'project', id: projectId, enabled: true}]);
  action = 'pause_created';
  const paused = await nextProposal(f, anchor, action);
  assert.equal(paused.status, 'verified', JSON.stringify(paused));
  assert.deepEqual(platform.pairWrites.slice(2), [{layer: 'project', id: projectId, enabled: false},
    {layer: 'promotion', id: promotionId, enabled: false}]);

  f.advance();
  const ended = await f.postAnchor('end', await f.detail(anchor.id), {sessionId});
  assert.equal(ended.ai.mode, 'off');
  const next = await f.postAnchor('start', ended);
  assert.notEqual(next.activeSession.id, sessionId);
  await f.post('mode', {...changeOfMode(next, 'managed'), managedPolicy: takeoverPolicy}, 409);
  const final = await f.detail(anchor.id);
  assert.equal(final.ai.mode, 'off');
  assert.deepEqual(final.adCreation.operations.map(operation => [operation.requestId, operation.frozenSessionId]),
    [[requestId, sessionId]]);
  assert.equal(platform.writes().length, 2);
  assert.equal(platform.pairWrites.length, 4);
  assert.deepEqual(platform.objects.filter(row => !newIds.has(row.id)), platform.initial);
});

for (const interruption of ['下播', '撤回户授权']) {
  test(`1.01 HTTP ${interruption}撤销在途正式建单的最后提交许可`, async t => {
    const platform = platformFixture();
    const entered = Promise.withResolvers(), readyToFinish = Promise.withResolvers();
    const f = await httpFixture(t, {...platform, analyze: proposeCreation});
    platform.faults.beforeCreate = async request => {
      entered.resolve(request);
      await readyToFinish.promise;
    };
    let ending;
    try {
      await f.open();
      const anchor = await f.anchor();
      const template = await selectTemplate(f, anchor, 'marketing');
      await f.readings(anchor);
      const live = await f.postAnchor('start', anchor);
      const sessionId = live.activeSession.id;
      const mode = {...changeOfMode(live, 'managed'), managedPolicy: productionPolicy(template)};
      assert.equal((await f.postAnchor('mode', live, mode)).ai.mode, 'managed');
      let pending;
      void entered.promise.then(request => { pending = request; });
      const request = await eventually(() => pending, async () => {
        const detail = await f.detail(anchor.id);
        return `正式建单未到达平台最后提交边界。${JSON.stringify(detail.ai.lastAnalysis ?? detail.ai.error)}`;
      });
      assert.equal(request.sessionId, sessionId);
      if (interruption === '下播') {
        f.advance();
        ending = f.postAnchor('end', live, {sessionId});
        void ending.catch(() => {});
        await eventually(async () => (await f.detail(anchor.id)).activeSession === null, '场次账本未登记下播');
      } else {
        f.denied.add(account.accountId);
        await f.post('ad-templates', forEdition(live, 'marketing'), 403);
        const detail = await f.detail(anchor.id);
        assert.equal(detail.ai.mode, 'off');
        assert.deepEqual(detail.adCreation.accounts, []);
        assert.deepEqual(detail.adCreation.operations, []);
      }
      assert.deepEqual(platform.writes(), []);
      readyToFinish.resolve();
      await ending;
      await eventually(() => platform.calls.some(call => call.type === 'create-denied' &&
        call.requestKey === request.requestKey), '到达平台写入前未撤回原提交许可');
      assert.deepEqual(platform.writes(), []);
      assert.deepEqual(platform.objects, platform.initial);
    } finally {
      readyToFinish.resolve();
      await ending?.catch(() => {});
    }
  });
}

test('双目标自主托管通过主播 HTTP 入口读取企业乙实单，按所选户执行双版开关和关闭建单', async t => {
  const platform = platformFixture(), switches = [];
  let malicious = false;
  const autonomousSwitchFactory = ({clock}) => ({
    async list(input) {
      assert.equal(input.accountId, account.accountId);
      assert.equal(await input.checkAllowed(), true);
      const ads = input.edition === 'standard' ? [{id: originalProjectId, enabled: true}] :
        [{id: originalPromotionId, projectId: originalParentId, enabled: false}];
      return {ads, complete: true, readAt: clock()};
    },
    async run(input) {
      assert.equal(input.accountId, account.accountId);
      assert.equal(input.roomBrowser.accountId, account.accountId);
      assert.equal(await input.checkAllowed(), true);
      switches.push([input.edition, input.adId, input.action, input.expected]);
      return {status: 'verified'};
    }, close() {},
  });
  const f = await httpFixture(t, {...platform, autonomousSwitchFactory, analyze(input) {
    const decisions = [
      {action: 'pause', edition: 'standard', adId: originalProjectId, reason: '调整本户投放组合'},
      {action: 'enable', edition: 'marketing', adId: originalPromotionId, reason: '试投标准版单元'},
      ...['standard','marketing'].map(edition => ({action: 'create_closed', edition,
        templateId: 'fixture-' + edition, templateRevision, reason: '准备下一轮素材'})),
    ];
    if (malicious) decisions[1].accountId = other.accountId;
    return {summary: '根据本场企业乙订单和两版业绩调整投放', decisions};
  }});
  await f.open();
  const anchor = await f.anchor([account, other]);
  await f.readings(anchor);
  const started = await f.postAnchor('start', anchor);
  const managedPolicy = {strategy: 'autonomous', ...account, targetCostFen: 1250, targetOrderCount: 12};
  const command = {...changeOfMode(started, 'managed'), managedPolicy};
  await f.post('mode', {...command, managedPolicy: {...managedPolicy, accountId: '123456789'}}, 403);
  await f.post('mode', {...command, managedPolicy: {...managedPolicy, targetOrderCount: 1.5}}, 400);
  await f.post('mode', command);
  const after = await eventually(async () => {
    const detail = await f.detail(anchor.id);
    if (detail.ai.error) throw new Error(detail.ai.error);
    return detail.ai.lastAnalysis && !detail.ai.running && detail;
  }, '首轮模型和操作回读未完成');
  const input = f.aiInputs[0];
  assert.deepEqual(input.managedPolicy, managedPolicy);
  assert.equal(input.account.accountId, account.accountId);
  assert.equal(input.progress.actualPaid, 4);
  assert.equal(input.progress.remainingToTarget, 8);
  assert.equal(input.progress.orderSource, 'orgbravo-orders');
  assert.deepEqual(switches, [['standard',originalProjectId,'pause',true],['marketing',originalPromotionId,'enable',false]]);
  assert.deepEqual(after.ai.lastAnalysis.actions.map(action => action.status), Array(4).fill('verified'));
  assert.deepEqual(after.ai.lastAnalysis.actions.slice(-2).map(row => [row.edition, Boolean(row.projectId)]),
    [['standard',true],['marketing',true]]);
  const before = platform.writes().length;
  // A later tick reading identical economic evidence cannot duplicate either platform creation.
  f.advance(2 * minute);
  f.runScheduledAnalysis();
  await eventually(async () => {
    const detail = await f.detail(anchor.id);
    return f.aiInputs.length === 2 && !detail.ai.running;
  }, '同一经营观测的下一轮未完成');
  assert.equal(platform.writes().length, before);
  malicious = true;
  f.advance(2 * minute);
  f.runScheduledAnalysis();
  const invalid = await eventually(async () => (await f.detail(anchor.id)).ai.error, '伪造跨户指令没有被拒绝');
  assert.match(invalid, /范围/);
  assert.equal(switches.length, 4, '整批校验通过后才能执行第一条');
  const ended = await f.postAnchor('end', after, {sessionId: after.activeSession.id});
  assert.equal(ended.ai.mode, 'off');
});
