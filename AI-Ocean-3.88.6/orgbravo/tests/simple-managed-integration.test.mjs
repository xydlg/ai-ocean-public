import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {createAutonomousSwitch} from '../src/simple/autonomous-switch.mjs';
import {createDataSources} from '../src/simple/data.mjs';
import {serveSimple} from '../src/simple/server.mjs';

const minute = 60_000;
const startAt = Date.parse('2026-12-08T19:00:00+08:00');
const selected = {company: 'orgalpha', accountId: '1234567890123456789'};
const other = {company: 'orgbravo', accountId: '1234567890123456790'};
const projectId = '1234567890123456791';
const learnedText = '开场优先核对项目开关与整场实单';
const editedText = '开场先核对企业乙实单截止，再判断项目开关';
const policy = {strategy: 'autonomous', ...selected, targetCostFen: 1_250, targetOrderCount: 12};
const reference = ({id, version}) => ({id, version});

async function until(read, message) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(10);
  }
  assert.fail(message);
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'simple-managed-integration-'));
  const scheduled = new Set(), denied = new Set();
  const analyses = [], writes = [], orderTimes = [];
  let now = startAt, spendFen = 0, orderAsOf = startAt;
  let enabled = true, loseSwitchResponse = false, failReadback = false;
  let decide = () => ({summary: '等待整场消耗与企业乙实单更新', decisions: []});
  let app, csrf;
  const clock = () => now;
  const authorized = id => [selected.accountId, other.accountId].includes(id) && !denied.has(id);

  async function stop() {
    const server = app;
    app = undefined;
    await server?.close();
  }
  t.after(async () => {
    try { await stop(); }
    finally { await rm(directory, {recursive: true, force: true}); }
  });

  async function json(path, {body, token = csrf, headers = {}, status = 200} = {}) {
    const response = await fetch(new URL(path, app.url), {signal: AbortSignal.timeout(5_000),
      headers: {...headers, ...(body !== undefined && {'Content-Type': 'application/json', 'X-CSRF-Token': token})},
      ...(body !== undefined && {method: 'POST', body: JSON.stringify(body)})});
    const result = await response.json();
    assert.equal(response.status, status, `${path} ${JSON.stringify(result).slice(0, 500)}`);
    return result;
  }
  const state = () => json('/api/state?view=center');
  const post = (action, body, options) => json(`/api/${action}`, {body, ...options});
  const detail = async id => (await json(`/api/detail?${new URLSearchParams({id})}`)).anchor;
  const learning = (id, account = selected, options) => json(`/api/managed-learning?${new URLSearchParams({id, ...account})}`, options);

  function readings() {
    const metrics = amount => ({spendFen: amount, impressions: amount ? 100 : 0, clicks: amount ? 10 : 0, conversions: 0});
    const client = account => ({
      listReportAccounts: async () => ({advertisers: [{advertiserId: account.accountId, name: '离线广告户'}]}),
      checkSharedAccounts: async ids => ids.length === 1 && ids[0] === account.accountId && authorized(account.accountId),
      readReportRange: async (_id, date, _end, {edition}) => ({days: [{date}], totals: metrics(edition === 'standard' ? spendFen : 0)}),
      readReportDetails: async ({edition, level, page}) => {
        const smart = edition === 'standard';
        const rows = smart && level === 'ad' ? [{id: projectId, ...metrics(spendFen)}] : [];
        return {rows, page, pageSize: 100, total: rows.length, idField: smart ? 'cdp_project_id' : 'cdp_promotion_id',
          dataTopic: smart ? 'STD_BASIC_DATA' : 'BASIC_DATA'};
      },
    });
    const platform = {
      async captureInventory({company, accountId, statDate}) {
        const scope = {company, accountId, statDate, source: 'oceanengine-browser', edition: 'zhiqing', timeZone: 'Asia/Shanghai'};
        const switches = [{id: projectId, enabled, readAt: now}];
        return {...scope, startedAt: now, readAt: now, complete: true, projectComplete: true, projectCount: 1,
          targetTaskCount: 0, projects: [{id: projectId, targetTasks: []}], evidence: {projectList: {complete: true, total: 1}},
          projectSwitches: {listReadAt: now, rows: switches}};
      },
      async capture({company, accountId, browserEdition}) {
        const local = new Date(now + 8 * 60 * minute).toISOString();
        const date = local.slice(0, 10), updated = local.slice(5, 10) + ' ' + local.slice(11, 16) + '更新';
        const base = {company, accountId, capturedAt: new Date(now).toISOString(), fullData: true, spendFilterMinFen: 10};
        if (browserEdition === 'legacy') return {...base, date, edition: '旧版', totalCount: 0,
          summary: {spend: 0, shows: 0, clicks: 0}, units: []};
        const projects = spendFen ? [{id: projectId, name: '离线智擎项目', projectPage: 1, switchOn: enabled,
          spend: spendFen / 100, impr: 100, clicks: 10, materials: [], materialCount: 0}] : [];
        return {...base, day: date, updated, projects, listUpdates: [updated], pageUpdates: [{page: 1, updated}], stats: {projectPages: 1}};
      },
    };
    return createDataSources({clients: {[selected.company]: client(selected), [other.company]: client(other)},
      platform, clock, liveSessionFile: ''});
  }

  function snapshot(input) {
    assert.equal(input.company, selected.company);
    assert.equal(input.accountId, selected.accountId);
    assert.equal(input.adId, projectId);
    assert.equal(input.projectId, projectId);
    return {...selected, edition: 'standard', projectId, projectEnabled: enabled, observedAt: now};
  }
  const browser = {
    async list(input) {
      assert.equal(input.accountId, selected.accountId);
      return {...selected, edition: input.edition, readAt: now, complete: true,
        ads: input.edition === 'standard' ? [{id: projectId, enabled}] : []};
    },
    async inspect(input) {
      if (failReadback) throw new Error('离线夹具独立回读暂时中断');
      return snapshot(input);
    },
    async apply(input) {
      const {anchorId, sessionId, decisionKey, edition, layer, enabled: next} = input;
      // Read through the regular HTTP endpoint while the simulated platform still has its old setting.
      const {cases} = await learning(anchorId);
      assert.ok(cases.some(item => item.sessionId === sessionId && item.actions.some(action => action.key === decisionKey)),
        '平台收到点击前，案例必须按原开关键持久化');
      assert.equal(await input.beforeClick(snapshot(input)), true);
      writes.push({decisionKey, edition, layer, enabled: next});
      enabled = next;
      if (loseSwitchResponse) {
        loseSwitchResponse = false;
        failReadback = true;
        throw new Error('离线夹具模拟点击后响应丢失');
      }
      return {status: 'verified'};
    },
  };

  return {stop, state, post, detail, learning, analyses, writes, denied,
    get csrf() { return csrf; },
    propose(value) { decide = value; },
    loseResponse() { loseSwitchResponse = true; },
    restoreReadback() { failReadback = false; },
    reportLateOrder(businessAt) { orderTimes.push(businessAt); },
    receiptRows() {
      const db = new DatabaseSync(join(directory, 'autonomous-switches.sqlite3'), {readOnly: true});
      try { return db.prepare('SELECT key, state, project_sent FROM switches ORDER BY key').all().map(row => ({...row})); }
      finally { db.close(); }
    },
    async open() {
      app = await serveSimple({port: 0, directory, clock, sources: readings(), bridgeFactory: () => null,
        closedAdPlatform: {async listTemplates() { return {templates: [], capabilities: {code: 'not_configured'}}; }},
        controlFactory: () => ({release() {}, close() {}}),
        autonomousSwitchFactory: options => createAutonomousSwitch({...options, browser}),
        anchorSchedule(run, duration) { const timer = {run, at: now + duration}; scheduled.add(timer); return timer; },
        anchorUnschedule(timer) { scheduled.delete(timer); },
        preferences: {read: () => ({model: 'offline-model'}), close() {}},
        orders: {start() {}, close() {}, state(_name, session) {
          if (!session) return null;
          const end = Math.min(session.endedAt ?? now, orderAsOf);
          const count = orderTimes.filter(at => at >= session.startedAt && at < end).length;
          return {count, status: 'ready', partial: false, asOf: orderAsOf, day: '2026-12-08'};
        }},
        ai: {
          status: async () => ({connected: true, sharing: true, pending: false, error: null}),
          cachedModels: () => ['offline-model'],
          analyze: async ({input}) => {
            const view = JSON.parse(input);
            analyses.push(view);
            return decide(view);
          },
          close() {},
        },
      });
      const ready = await until(async () => {
        const current = await state();
        return !current.directory.loading && current.accounts.length && current;
      }, '授权账户目录未加载');
      csrf = ready.csrf;
      assert.equal(ready.features.managedLearning, true);
      return ready;
    },
    async add(name, accounts = [selected]) {
      const row = (await post('anchor', {name, accounts})).anchors.find(item => item.name === name);
      assert.ok(row);
      return row;
    },
    async change(action, row, input = {}) {
      const {id, revision, activeSession, ai} = row;
      const request = {id, revision, ...(action !== 'start' && {sessionId: activeSession.id}),
        ...(action === 'mode' && {mode: 'managed', modeVersion: ai.version, managedPolicy: policy}), ...input};
      return (await post(action, request)).anchors.find(item => item.id === id);
    },
    async collect(id, {advance = 0, spend = spendFen, orders} = {}) {
      now += advance;
      spendFen = spend;
      orderAsOf = now;
      if (orders !== undefined) {
        const {activeSession} = await detail(id);
        assert.ok(activeSession && now > activeSession.startedAt);
        const existing = orderTimes.filter(at => at >= activeSession.startedAt).length;
        assert.ok(orders >= existing);
        orderTimes.push(...Array(orders - existing).fill(now - 1));
      }
      await post('collect', {id});
      return until(async () => {
        const row = await detail(id);
        return row.readings.length && row.readings.every(account => ['api', 'browser'].every(source =>
          !account[source].loading && !account[source].error && account[source].data?.sampledAt === now)) && row;
      }, '新一轮双版日报与浏览器数据未到齐');
    },
    tick() {
      const due = [...scheduled].filter(timer => timer.at <= now);
      assert.equal(due.length, 1, '每个测试时点应只触发一次主播轮询');
      for (const timer of due) { scheduled.delete(timer); timer.run(); }
    },
    async finished(id, rounds) {
      return until(async () => {
        const {ai} = await detail(id);
        assert.equal(ai.error, null);
        return analyses.length === rounds && ai.lastAnalysis && !ai.running && ai.lastAnalysis;
      }, `第 ${rounds} 次托管模型决策未完成`);
    },
  };
}

test('默认中台恢复 A 场原开关回执，B 场继承已观察案例及经验版本', async t => {
  const f = await fixture(t);
  await f.open();
  const anchor = await f.add('跨场离线主播');
  const {id} = anchor;
  const read = () => f.learning(id);
  const save = body => f.learning(id, selected, {body}).then(result => result.card);
  const original = await save({baseVersion: 0, text: learnedText, active: true});
  await f.collect(id);
  const firstScene = (await f.change('start', anchor)).activeSession.id;
  const firstBaseline = await f.collect(id, {advance: minute, spend: 1_100, orders: 2});
  assert.equal(firstBaseline.metrics.sessionSpendFen, 1_100);
  assert.equal(firstBaseline.metrics.partial, false);

  f.loseResponse();
  f.propose(() => ({summary: '暂停智擎项目并观察整场变化',
    decisions: [{action: 'pause', edition: 'standard', adId: projectId, reason: '夹具选择暂停项目'}],
    usedExperiences: [reference(original)]}));
  await f.change('mode', firstBaseline);
  const first = await f.finished(id, 1);
  assert.equal(first.actions[0]?.status, 'uncertain');
  const stored = (await read()).cases.find(item => item.sessionId === firstScene);
  assert.ok(stored);
  assert.deepEqual(stored.references.map(reference), [reference(original)]);
  assert.equal(stored.references[0].text, learnedText);
  assert.notEqual(stored.review?.status, 'observed');
  assert.deepEqual([stored.evidence.complete, stored.evidence.spendFen, stored.evidence.orders], [true, 1_100, 2], stored.evidence.note);
  const [action] = stored.actions;
  assert.deepEqual([action.edition, action.action, action.adId, action.projectId], ['standard', 'pause', projectId, projectId]);
  assert.equal(action.outcome?.status, 'uncertain');
  assert.deepEqual(f.writes, [{decisionKey: action.key, edition: 'standard', layer: 'project', enabled: false}]);
  assert.deepEqual(f.receiptRows(), [{key: action.key, state: 'uncertain', project_sent: 1}]);

  const oldToken = f.csrf;
  await f.stop();
  const restarted = await f.open();
  const resumed = restarted.anchors.find(item => item.id === id);
  assert.equal(resumed.activeSession.id, firstScene);
  assert.equal(resumed.ai.mode, 'off');
  assert.equal(resumed.ai.managedPolicy, null);
  await f.post('mode', {id, revision: resumed.revision, sessionId: firstScene, mode: 'managed', managedPolicy: policy},
    {token: oldToken, status: 403});
  const originalCase = (await read()).cases.find(item => item.id === stored.id);
  assert.partialDeepStrictEqual(originalCase, {sessionId: stored.sessionId, summary: stored.summary, evidence: stored.evidence,
    references: stored.references, actions: stored.actions});
  assert.equal(f.analyses.length, 1);
  assert.equal(f.writes.length, 1);

  f.restoreReadback();
  // One newly visible order belongs before the frozen decision cutoff. Only the other order advances the observation.
  f.reportLateOrder(stored.evidence.asOf - 2);
  f.propose(() => ({summary: '复核原请求后维持现有投法', decisions: []}));
  const advanced = await f.collect(id, {advance: 2 * minute, spend: 1_500, orders: 4});
  assert.equal(advanced.ai.mode, 'off');
  assert.equal(f.analyses.length, 1);
  await f.change('mode', advanced);
  const recovery = await f.finished(id, 2);
  assert.equal(recovery.actions.find(item => item.action === 'readback')?.status, 'verified');
  assert.deepEqual(f.receiptRows(), [{key: action.key, state: 'verified', project_sent: 1}]);
  assert.equal(f.writes.length, 1, '原键回读不能再次点击');
  const observed = (await read()).cases.find(item => item.id === stored.id);
  assert.equal(observed?.review?.status, 'observed', JSON.stringify(observed?.review));
  assert.equal(observed.actions[0].key, action.key);
  assert.equal(observed.actions[0].outcome?.status, 'verified');
  assert.deepEqual(observed.evidence, stored.evidence);
  assert.equal(observed.review.baselineOrderRevision, 1);
  assert.deepEqual([observed.review.deltaSpendFen, observed.review.deltaOrders], [400, 1]);
  const candidate = (await read()).cards.find(card => card.sourceCaseId === stored.id);
  assert.ok(candidate?.active);
  assert.equal(candidate.source, 'automatic');

  const ended = await f.change('end', await f.detail(id));
  const secondScene = (await f.change('start', ended)).activeSession.id;
  assert.notEqual(secondScene, firstScene);
  const secondBaseline = await f.collect(id, {advance: minute, spend: 1_700, orders: 1});
  f.propose(view => ({summary: '保留当前投法并采纳已读经验', decisions: [],
    usedExperiences: view.learning.cards.filter(card => card.id === candidate.id).map(reference)}));
  await f.change('mode', secondBaseline);
  await f.finished(id, 3);
  const secondInput = f.analyses[2].learning;
  const carried = secondInput.cases.find(item => item.id === stored.id && item.sessionId === firstScene);
  const firstSceneReview = (await read()).cases.find(item => item.id === stored.id)?.review;
  assert.equal(carried?.review.status, 'observed', `B 场收到 ${JSON.stringify(secondInput.cases)}；A 场复查 ${JSON.stringify(firstSceneReview)}`);
  assert.ok(secondInput.cards.some(card => card.id === candidate.id && card.version === candidate.version));
  assert.deepEqual(secondInput.cards.filter(item => item.id === original.id).map(item => [item.version, item.text]),
    [[original.version, learnedText]]);
  const inherited = (await read()).cases.find(item => item.sessionId === secondScene);
  assert.ok(inherited);
  assert.deepEqual(inherited.actions, []);
  assert.deepEqual(inherited.references.map(reference), [reference(candidate)]);
  assert.equal(inherited.references[0].text, candidate.text);

  const revised = await save({id: candidate.id, baseVersion: candidate.version, text: editedText, active: true});
  assert.ok(revised.version > candidate.version);
  await f.collect(id, {advance: 2 * minute, spend: 1_800, orders: 2});
  f.tick();
  const adoptedRevision = await f.finished(id, 4);
  assert.deepEqual(adoptedRevision.usedExperiences, [reference(revised)]);
  assert.deepEqual(f.analyses[3].learning.cards.filter(item => item.id === candidate.id).map(item => [item.version, item.text]),
    [[revised.version, editedText]]);
  assert.ok(f.analyses[3].learning.cases.every(item => item.sessionId !== secondScene));

  const withdrawn = await save({id: revised.id, baseVersion: revised.version, text: editedText, active: false});
  assert.equal(withdrawn.active, false);
  await f.collect(id, {advance: 2 * minute, spend: 1_900, orders: 3});
  f.tick();
  const afterWithdrawal = await f.finished(id, 5);
  assert.deepEqual(afterWithdrawal.usedExperiences, []);
  assert.ok(f.analyses[4].learning.cards.every(item => item.id !== candidate.id));
  const history = await read();
  assert.deepEqual(history.cases.find(item => item.id === inherited.id).references, inherited.references);
  assert.deepEqual(history.cases.find(item => item.id === stored.id).references, stored.references);
  assert.equal(history.cards.find(item => item.id === candidate.id).active, false);
  assert.equal(f.writes.length, 1);
});

test('投放经验读写均复核真实 HTTP 账户授权、当前绑定及基础版本', async t => {
  const f = await fixture(t);
  await f.open();
  const anchor = await f.add('权限测试主播');
  const neighbor = await f.add('相邻权限主播', [other]);
  const input = {baseVersion: 0, text: learnedText, active: true};
  const {card} = await f.learning(anchor.id, selected, {body: input});
  const change = {id: card.id, baseVersion: card.version, text: editedText, active: false};
  const wrongCompany = {...selected, company: other.company};
  const wrongAccount = {...selected, accountId: '9999999999999999999'};
  for (const account of [other, wrongCompany, wrongAccount]) {
    await f.learning(anchor.id, account, {status: 403});
    await f.learning(anchor.id, account, {body: input, status: 403});
  }
  await f.learning(neighbor.id, selected, {status: 403});
  await f.learning(neighbor.id, selected, {body: change, status: 403});
  const empty = await f.learning(neighbor.id, other);
  assert.deepEqual([empty.cards, empty.cases], [[], []]);
  await f.learning(anchor.id, selected, {body: change, token: 'wrong-csrf', status: 403});
  await f.learning(anchor.id, selected, {headers: {'Sec-Fetch-Site': 'cross-site'}, status: 403});

  const current = (await f.learning(anchor.id, selected, {body: {...change, active: true}})).card;
  await f.learning(anchor.id, selected, {body: change, status: 409});
  assert.deepEqual((await f.learning(anchor.id)).cards.find(item => item.id === card.id), current);

  f.denied.add(selected.accountId);
  await f.learning(anchor.id, selected, {status: 403});
  await f.learning(anchor.id, selected, {body: {...change, baseVersion: current.version}, status: 403});
  assert.deepEqual((await f.learning(neighbor.id, other)).cards, []);

  f.denied.delete(selected.accountId);
  await f.post('accounts', {});
  assert.deepEqual((await f.learning(anchor.id)).cards.find(item => item.id === card.id), current);
});
