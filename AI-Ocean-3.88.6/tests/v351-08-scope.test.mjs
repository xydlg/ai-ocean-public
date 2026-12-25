import assert from 'node:assert/strict';
import {createHmac, randomBytes} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {operatorStudy} from '../orgbravo/tests/orgbravo-learning-operator-history-fixture.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const at = Date.parse('2026-12-10T09:05:00+08:00');
const now = () => at;
const ids = ['85001001', '85001002'];
const model = 'local-analysis';
const signal = new AbortController().signal;
const identity = {start: at - 300_000, anchorId: '95001001', awemeId: 'Live351', anchorName: '甲主播',
  learningKey: 'c'.repeat(64)};
const reason = '参考异组样本后核对短窗。';
const verdict = {text: reason, assessment: {reason: 'risk', hold: null, chosen: null, review: 'next', sceneUse: [1]}};
const lessons = [{范围: '同主播', 阶段: '开场', 策略: '放量', 操作类别: '提高出价', 等级: '单次',
  支持数: 0, 反例数: 1, 案例: [{主窗口: {}}], 场景复核: {范围: '跨主播', 阶段: '开场', 策略: '放量',
    前态: '已有转化', 等级: '风险提示', 独立票: 2, 正票: 0, 反票: 2, 主播数: 2, 匹配依据: '本场同期累计'}}];
const sensitive = /sceneHits|sceneUse|sceneReviewReturned|匿名投手|匿名经验|场景复核|模型反馈|风险提示|异组样本|referenceAccountIds/u;

function snapshot(company, accountIds) {
  const state = operatorStudy({...identity, accountIds}).view(0, 5, 1200, 2);
  const [room] = state.rooms;
  state.company = company;
  state.health.directory = {accounts: 2, rooms: 2, awemes: 2};
  state.controlAccountIds = ids;
  if (accountIds.length === 1) state.accounts.push({accountId: ids[1], awemes: [{awemeId: 'Live352'}]});
  if (company === 'orgalpha') {
    state.health.ordersEnabled = false;
    Object.assign(room, {company, adEligible: true, partial: true, orderCount: null, ordersAt: null,
      sessionSpendFen: null, costBasis: null, learningKey: null,
      adSamples: accountIds.map(accountId => ({accountId, at, paid: 2, fen: 1200}))});
    room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'auto', ordersEnabled: false, adScope: 'room',
      targetCostFen: 1000, targetCount: 4}, at);
  }
  return state;
}

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createKnowledgeCenter} = await load('knowledge-center');
  const {createCenterStore} = await load('center-store');
  const {createActivityStore} = await load('center-activity-store');
  const {createSessionArchive} = await load('archive');
  const {controlStore} = await load('control-store');
  const {createTeam} = await load('team');
  const {createRoster} = await load('roster');
  const {normalizeDevices} = await load('server-config');
  const {createLearning} = await load('learning');
  const {createLearningStore} = await load('learning-store');
  const {createAnalysisHistory} = await load('client');
  const {reviewStamp} = await load('learning-review');
  const {createPersonal, personalActivity} = await load('personal');
  const {adviceStorage} = await load('advice');
  const {analysisRequestContent, authorizeAnalysisResult, buildAnalysis, knowledgeRole, loadAnalysisReferences,
    managedAnalysisReferences} = await load('client-analysis');
  const {createAdArchive} = company === 'orgalpha' ? await load('ad-archive') : {};

  function fixture(t, accountIds) {
    const dir = mkdtempSync(join(import.meta.dirname, 'scope08-'));
    const scope = randomBytes(32).toString('hex');
    const collection = new Set(ids);
    const devices = normalizeDevices(['admin', 'desk'].map(id => ({id, accountIds: ids,
      controlAccountIds: id === 'desk' ? ids : [], tokenHash: randomBytes(32).toString('hex')})), false);
    const state = snapshot(company, accountIds);
    const [room] = state.rooms;
    const {roomId} = room;
    let centerDb, db, team, center, book, store, archive, log, clock = at;
    const time = () => clock;
    function close() {
      db?.close();
      centerDb?.close();
    }
    t.after(() => { close(); rmSync(dir, {recursive: true, force: true}); });
    function restartCenter() {
      centerDb?.close();
      centerDb = new DatabaseSync(join(dir, 'center.sqlite'));
      createCenterStore(centerDb).directory(state.accounts.map(row => ({...row, name: null})), at);
      controlStore(centerDb);
      log = createActivityStore(centerDb);
      const roster = createRoster({db: centerDb, now: time, orderNames: {Live351: '甲', Live352: '乙'},
        orderAnchorIds: {'95001001': '甲', '95001002': '乙'}, anchorLabels: {}});
      archive = createSessionArchive({db: centerDb, now: time, orderBinding: roster.orderBinding});
      if (createAdArchive) archive = createAdArchive(centerDb);
      team = createTeam({db: centerDb, now, collection, label: roster.label});
      team.configure(devices, ['admin'], null, []);
      center = createKnowledgeCenter({db: centerDb, now: time, team, roster});
      assert.deepEqual(team.byId('desk').controlAccountIds, ids);
    }
    function restart() {
      restartCenter();
      db?.close();
      db = new DatabaseSync(join(dir, 'local.sqlite'));
      book = createLearning({db, scope, now, demo: false});
      store = createLearningStore({db, scope});
    }
    restart();
    const admin = request => center.dispatch({grant: team.byId('admin'), scope: collection, allowedIds: ids,
      request, summary: () => state, ready: true});
    function grant(accountIds) {
      const {version, operators} = admin({action: 'permissions'});
      const {deviceId, confirmation} = operators.find(row => row.deviceId === 'desk');
      admin({action: 'grant', version, confirmation, deviceId, accountIds});
    }
    function view() {
      const desk = team.byId('desk');
      const {admin, read, revision, knowledgeAccountIds} = center.describe(desk, collection, ids);
      const current = {...state, controlAccountIds: desk.controlAccountIds, health: {...state.health,
        knowledge: {admin, read, local: true, revision}, knowledgeAccountIds}};
      assert.deepEqual(knowledgeRole(current), current.health.knowledge);
      return current;
    }
    function begin() {
      const current = view();
      book.observe(current);
      const input = {roomId, accountIds, model, history: true, crossAccount: true, goal: ''};
      const evidence = buildAnalysis(current, input, at);
      return book.begin({...input, room: evidence.learningRoom(), kind: 'analysis', accountId: null,
        edition: 'room', paired: true, input: evidence.input});
    }
    const detail = current => book.request({action: 'detail', roomId}, {view: current, signal});
    const activity = current => book.activity(current, roomId);
    async function request(query, full, active) {
      active.throwIfAborted();
      const request = ['operatorLessons', 'experiencePatterns'].includes(query.action) ? {...query, replay: 32} : query;
      const data = center.dispatch({request, grant: team.byId('desk'), scope: collection, allowedIds: ids, ready: true, summary: () => full});
      return {ok: true, ...data};
    }
    function recordHistory() {
      const minute = 60_000;
      for (const [index, accountId] of ids.entries()) {
        const startedAt = room.startedAt - (2 - index) * 86_400_000, endedAt = startedAt + 60 * minute;
        const awemeId = state.accounts[index].awemes[0].awemeId;
        const live = {company, roomId: String(98001001 + index), startedAt, status: 'LIVING', endedAt: null,
          accountIds: [accountId], anchorId: String(95001001 + index), awemeId};
        const closed = {...live, status: 'END', endedAt};
        log.remember(live, accountId, {standard: [], marketing: [{id: '91', projectId: '90', awemeId}], tasks: []}, startedAt + minute);
        const last = endedAt + 5 * minute;
        log.save(closed, accountId, [{at: startedAt + 16 * minute, operator: '测试投手', objectType: '单元',
          objectId: '91', objectName: '离线样例', title: '修改', changes: [index ? '日预算: 800 -> 900' : '出价: 45 -> 48']}],
        {through: endedAt - 1, reconciled: last, last, status: 'ok', complete: true});
        for (const m of [...Array.from({length: 25}, (_, i) => i + 4), 60]) {
          const through = startedAt + m * minute, fen = m * 150, count = Math.min(17, m);
          clock = m === 60 ? endedAt + 15 * minute : through + 5000;
          const entry = {...(m === 60 ? closed : live), observedAt: clock};
          if (company === 'orgbravo') {
            Object.assign(entry, {partial: false, sessionSpendFen: fen, orderCount: count, ordersAt: clock,
              orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
              spendByAccount: [{accountId, at: clock, fen}],
              costBasis: {firstAt: through, through, spendFen: fen, orderCount: count, unmatchedSpendFen: 0}});
          } else {
            Object.assign(entry, {adEligible: true, adSamples: [{accountId, at: m === 60 ? clock : through, fen, paid: count}]});
            entry.orderAnalysis = resolveOrderAnalysis(entry,
              {mode: 'auto', ordersEnabled: false, adScope: 'room', targetCostFen: 1000, targetCount: 4}, clock);
          }
          const full = {...state, asOf: clock, rooms: [entry], health: {...state.health, directoryAt: clock}};
          if (company === 'orgbravo') archive.record(full);
          else if (m === 60) archive.record(full.rooms, clock);
          center.record(full);
        }
      }
      clock = at;
    }
    return {grant, view, restart, restartCenter, detail, activity, begin, room, request, recordHistory, scope, get db() { return db; },
      get store() { return store; }, get book() { return book; }};
  }

  for (const group of [ids, [ids[0]]]) {
    test(company + (group.length === 2 ? ' 本场双户' : ' 本场单户、外部主播参与') + ' 保持调控，部分和全部收回读权，重启按完整来源复验', async t => {
      const f = fixture(t, group);
      f.grant(ids);
      const initial = f.view();
      const ticket = f.begin();
      ticket.primary(verdict, undefined, lessons);
      ticket.record({phase: 'observed', action: 'observe', reason, operatorLessons: lessons});
      const regular = f.begin();
      regular.primary({text: '本场实测。'});
      regular.record({phase: 'observed', action: 'observe', reason: '本场实测。'});
      const visible = async current => {
        const result = await f.detail(current);
        assert.equal(result.decisions.length, 2);
        const saved = result.decisions.find(row => row.sceneHits);
        assert.deepEqual(saved.sceneUse, [1]);
        assert.match(saved.comparison, /风险提示.*模型反馈/u);
        assert.doesNotMatch(JSON.stringify(result), /referenceAccountIds/u);
        assert.match(JSON.stringify(f.activity(current)), /异组样本/u);
      };
      await visible(initial);
      f.restart();
      assert.notEqual(f.view().health.knowledge.revision, initial.health.knowledge.revision);
      await visible(f.view());
      for (const allowed of [[ids[0]], []]) {
        f.grant(allowed);
        for (const reopen of [false, true]) {
          if (reopen) f.restart();
          const current = f.view();
          assert.equal(current.health.knowledge.read, !!allowed.length);
          assert.deepEqual(current.controlAccountIds, ids);
          const result = await f.detail(current);
          assert.equal(result.decisions.length, 2);
          assert.doesNotMatch(JSON.stringify(result.decisions), sensitive);
          assert.doesNotMatch(JSON.stringify(f.activity(current)), sensitive);
          assert.match(JSON.stringify(result.decisions), /本场实测/u);
          assert.equal(result.session.roomId, f.room.roomId);
          assert.deepEqual(current.health.knowledgeAccountIds, allowed);
        }
      }
      f.grant(ids);
      await visible(f.view());
    });
  }

  test(company + ' 中心跨主播汇总仅列本场户的来源案例，发送、回执与入库均核对未列出的户', async t => {
    const f = fixture(t, [ids[0]]);
    f.recordHistory();
    f.grant(ids);
    const state = f.view();
    const {roomId, accountIds} = f.room;
    const query = {action: 'operatorLessons', view: 'strategies', referenceRoomId: roomId};
    const page = await f.request(query, state, signal);
    assert.deepEqual(page.sources.map(row => row.accountIds), [accountIds]);
    assert.match(page.rows[0].summary, /场景复核.*风险提示.*2$/u);
    const input = {roomId, accountIds, model, history: true, crossAccount: true, goal: ''};
    const evidence = buildAnalysis(state, input, at);
    const ticket = f.begin();
    const joined = await loadAnalysisReferences(f, evidence, ticket, signal, undefined, input);
    const request = analysisRequestContent(joined, ticket, async () => f.view());
    assert.equal(JSON.parse(request.input).投手经验[0].场景复核.范围, '跨主播');
    assert.doesNotMatch(request.input, /8500100[12]|Live35|9500100|knowledgeAccountIds|referenceAccountIds/u);
    await request.beforeSend(signal);
    const different = structuredClone(state);
    different.health.knowledgeAccountIds = [ids[0]];
    assert.throws(() => authorizeAnalysisResult(different, input, joined, verdict), {status: 409});
    await assert.rejects(analysisRequestContent(joined, ticket, async () => different).beforeSend(signal), {status: 409});
    ticket.primary(verdict, undefined, joined.operatorLessons);
    const event = {action: 'observe', phase: 'observed', reason, operatorLessons: joined.operatorLessons};
    ticket.record(event);
    const delayed = f.begin();
    delayed.primary(verdict, undefined, joined.operatorLessons);
    const pending = f.detail(state);
    f.grant([ids[0]]);
    const reduced = f.view();
    assert.doesNotMatch(JSON.stringify(f.activity(reduced).records), sensitive);
    f.book.observe(reduced);
    assert.doesNotMatch(JSON.stringify((await pending).decisions), sensitive);
    await assert.rejects(request.beforeSend(signal), {status: 409});
    assert.throws(() => authorizeAnalysisResult(reduced, input, joined, verdict), {status: 409});
    assert.throws(() => delayed.checkComparison(), {status: 409});
    await assert.rejects(delayed.compare({action: 'observe', edition: 'room', signal}), {status: 409});
    delayed.record(event);
    assert.equal(f.store.list('decision').length, 1);
    assert.doesNotMatch((await f.request(query, reduced, signal)).rows[0].summary, /场景复核/u);
    const fresh = f.begin();
    const latest = await loadAnalysisReferences(f, buildAnalysis(reduced, input, at), fresh, signal, undefined, input);
    assert.doesNotMatch(analysisRequestContent(latest).input, /场景复核/u);
    assert.ok(latest.operatorLessons.length);
    fresh.primary({text: '仅本场户。'}, undefined, latest.operatorLessons);
    fresh.record({...event, operatorLessons: latest.operatorLessons, reason: '仅本场户。'});
    const [recent] = f.store.list('decision');
    assert.deepEqual(recent.referenceAccountIds, [ids[0]]);
    const detail = await f.detail(reduced);
    assert.match(detail.decisions.find(row => row.id === recent.id).reason, /仅本场户/u);
    assert.doesNotMatch(JSON.stringify(detail), /场景复核|异组样本/u);
    f.grant(ids);
    f.book.observe(f.view());
    assert.throws(() => delayed.primary(verdict, undefined, joined.operatorLessons), {status: 409});
    delayed.record(event);
    assert.equal(f.store.list('decision').length, 2);
  });

  test(company + ' 中心单独重启后保留授权内旧记录，失效的分析凭据在重新授权后仍然拒绝迟到响应', async t => {
    const f = fixture(t, [ids[0]]);
    f.grant(ids);
    const history = createAnalysisHistory();
    const observe = () => {
      const view = f.view();
      f.book.observe(view);
      assert.equal(history.authorize(knowledgeRole(view)), true);
      return view;
    };
    const view = observe();
    const {roomId, accountIds} = f.room;
    const evidence = buildAnalysis(view, {roomId, accountIds, model, history: true, crossAccount: true, goal: ''}, at);
    const begin = () => history.begin(f.book, {room: evidence.learningRoom(), accountId: null, edition: 'room',
      model, history: true, crossAccount: true, paired: true, input: evidence.input});
    const event = {phase: 'observed', action: 'observe', reason, operatorLessons: lessons};
    const completed = begin();
    completed.primary(verdict, undefined, lessons);
    completed.record(event);
    const pending = begin();
    pending.checkReferences();
    const first = history.signal;
    f.restartCenter();
    const reopened = observe();
    assert.notEqual(reopened.health.knowledge.revision, view.health.knowledge.revision);
    assert.equal(first.aborted, true);
    assert.equal((await f.detail(reopened)).decisions[0].sceneHits.length, 1);
    assert.throws(() => pending.primary(verdict, undefined, lessons), {status: 409});
    pending.record(event);
    const second = begin();
    second.primary(verdict, undefined, lessons);
    const revision = history.signal;
    f.grant([ids[0]]);
    observe();
    assert.equal(revision.aborted, true);
    f.grant(ids);
    observe();
    for (const check of [second.checkReferences, second.checkComparison, second.explanation, second.operatorInsight]) {
      assert.throws(check, {status: 409});
    }
    second.record(event);
    assert.equal(f.store.list('decision').length, 1);
  });

  test(company + ' 托管引用跨主播场景时，撤权后禁止再次发送和保存迟到决定', async t => {
    const f = fixture(t, [ids[0]]);
    f.recordHistory();
    f.grant(ids);
    const view = f.view();
    const room = f.room;
    const {roomId, accountIds} = room;
    const {roomToken} = (await f.detail(view)).session;
    await f.book.request({action: 'settings', history: true, roomId, roomToken, updatedAt: 0}, {view, signal});
    const grant = {roomId, accountIds, model, history: true, crossAccount: true, targetCostFen: 1000, targetOrders: 4};
    const input = buildAnalysis(view, {...grant, goal: ''}, at).input;
    const begin = () => f.book.begin({...grant, room, kind: 'managed', accountId: null, edition: 'mixed', input});
    const ticket = begin();
    assert.equal(ticket.canReferencePatterns(), true);
    const reference = await managedAnalysisReferences({sync: f, view, room, grant, ticket, input, instructions: '', now, signal});
    assert.equal(JSON.parse(reference.input).投手经验[0].场景复核.范围, '跨主播');
    ticket.checkReferences();
    reference.check(view);
    const hold = {action: 'hold'};
    const event = {...hold, phase: 'hold', reason, operatorLessons: reference.operatorLessons};
    ticket.primary({text: JSON.stringify(hold)}, hold);
    ticket.record(event);
    assert.match((await f.detail(view)).decisions[0].comparison, /场景复核/u);
    const delayed = begin();
    delayed.checkReferences();
    delayed.primary({text: JSON.stringify(hold)}, hold);
    f.grant([ids[0]]);
    const reduced = f.view();
    f.book.observe(reduced);
    assert.throws(() => reference.check(reduced), {status: 409});
    assert.throws(() => delayed.checkReferences(), {status: 409});
    assert.throws(() => delayed.record({...event, phase: 'decided'}), {status: 409});
    delayed.record(event);
    assert.equal(f.store.list('decision').length, 1);
    assert.doesNotMatch(JSON.stringify((await f.detail(reduced)).decisions), sensitive);
    assert.doesNotMatch(JSON.stringify(f.activity(reduced)), sensitive);
  });

  test(company + ' 旧场景无来源、证明损坏或目录不完整时，明细、活动、统计和缓存都不能还原引用', async t => {
    const f = fixture(t, [ids[0]]);
    f.grant(ids);
    const current = f.view();
    assert.deepEqual(Object.keys(current.health.knowledge).sort(), ['admin', 'local', 'read', 'revision']);
    const extended = structuredClone(current);
    extended.health.knowledge.accountIds = ids;
    assert.equal(knowledgeRole(extended), null);
    const ticket = f.begin();
    ticket.primary(verdict, undefined, lessons);
    ticket.record({phase: 'observed', action: 'observe', reason, operatorLessons: lessons});
    const [original] = f.store.list('decision');
    const {roomId, id, binding} = original;
    assert.deepEqual(original.referenceAccountIds, ids);
    const initial = await f.detail(current);
    const stamp = reviewStamp(f.store, {session: {...initial.session, binding}, decisions: [original],
      samples: [], operatorWindows: initial.operatorWindows});
    const row = {...original, operatorReference: {reviewed: true, used: true, text: reason}, reviewUnavailable: true,
      initialReason: reason, originalForecast: {review: reason}, forecast: {review: reason}, sceneReviewReturned: true,
      offered: [{id, operator: true, text: reason}], adopted: [id]};
    f.store.transaction(() => {
      f.store.append('review', roomId, {roomId, binding, stamp, result: {summary: reason}}, at);
      f.store.append('input', id, {roomId, binding, input: reason}, at);
      f.store.append('decision', id, row, at);
    });
    const overview = view => f.book.request({action: 'overview'}, {view, signal});
    assert.equal((await f.detail(current)).session.aiReview.summary, reason);
    assert.equal((await overview(current)).health.adopted, 1);
    async function hidden(view) {
      const data = await f.detail(view);
      assert.equal(data.session.aiReview, null);
      assert.equal(data.decisions.length, 1);
      const [decision] = data.decisions;
      assert.equal(decision.input, null);
      assert.equal(decision.comparison, '');
      assert.equal(decision.forecast, null);
      assert.equal(decision.operatorReference, undefined);
      assert.deepEqual(decision.offered, []);
      assert.deepEqual(decision.adopted, []);
      assert.doesNotMatch(JSON.stringify(data), sensitive);
      assert.doesNotMatch(JSON.stringify(f.activity(view)), sensitive);
      const summary = await overview(view);
      assert.equal(summary.health.adopted, 0);
      assert.equal(summary.health.offered, 0);
      assert.doesNotMatch(JSON.stringify(summary), sensitive);
    }
    for (const claimed of [undefined, null, [], [ids[0]], [ids[0], ids[0]], [...ids, '85001003']]) {
      const next = structuredClone(current);
      if (claimed === undefined) delete next.health.knowledgeAccountIds;
      else next.health.knowledgeAccountIds = claimed;
      await hidden(next);
    }
    assert.equal((await f.detail(current)).session.aiReview.summary, reason);
    for (const proof of [undefined, null, [], [ids[1]], [ids[0], ids[0]]]) {
      const previous = {...row, referenceAccountIds: proof};
      if (proof === undefined) delete previous.referenceAccountIds;
      f.store.transaction(() => f.store.append('decision', id, previous, at));
      await hidden(current);
    }
    const legacy = {...row};
    for (const key of ['referenceAccountIds', 'sceneHits', 'sceneUse', 'sceneReviewReturned']) delete legacy[key];
    f.store.transaction(() => f.store.append('decision', id, legacy, at));
    f.restart();
    await hidden(f.view());
  });

  test(company + ' 本机周期报告与活动重开按完整来源核验，旧场景和逐条建议不随普通指标返回', async t => {
    const f = fixture(t, [ids[0]]);
    f.grant(ids);
    const {scope, room: {roomId, anchorId, awemeId, accountIds, startedAt}} = f;
    const key = values => createHmac('sha256', scope).update(JSON.stringify(values)).digest('hex');
    const access = key(['history', key(['anchor', anchorId, awemeId]), roomId, startedAt, accountIds]);
    const vault = adviceStorage(scope);
    const hidden = '本轮涉及的知识库资料超出当前授权范围。';
    const ordinary = '本场实测，继续观察。';
    const goal = {targetCostFen: 1000, targetOrders: 4};
    const text = reason + '\n\n开场参考 · 已向模型提供场景复核。';
    async function history() {
      const service = createPersonal({db: f.db, now, scope, readState: f.view, lifetime: signal});
      try { return await service.dispatch({action: 'get', roomId}, signal); }
      finally { await service.close(); }
    }
    const activity = () => personalActivity(f.db, scope, f.view(), roomId, at);
    assert.deepEqual((await history()).records, []);
    const save = f.db.prepare('INSERT INTO personal_history(access,at,text,orderCount,sessionSpendFen,partial,fingerprint) VALUES(?,?,?,?,?,?,?)');
    const advice = f.db.prepare('INSERT INTO personal_advice VALUES(?,?,?)');
    const report = {accountIds: ids, local: true, text};
    for (const [index, value] of [hidden, hidden, text, ordinary].entries()) {
      const time = at - index;
      save.run(access, time, value, 2, 1200, 0, key([time]));
      const payload = vault.seal(access, time, {goal, textOnly: index === 1,
        advice: [{reason: value === ordinary ? ordinary : reason}], ...(index < 2 && {referenceReport: report})});
      assert.doesNotMatch(Buffer.from(payload).toString(), sensitive);
      advice.run(access, time, payload);
    }
    const before = await history();
    assert.equal(before.records[0].text, text);
    assert.equal(before.records[0].advice[0].reason, reason);
    assert.equal(before.missingAdvice[0].advice[0].reason, reason);
    assert.equal(before.records[2].text, hidden);
    assert.equal(activity()[0].reason, text);
    for (const allowed of [[ids[0]], []]) {
      f.grant(allowed);
      f.restart();
      const result = await history();
      assert.deepEqual(result.records.map(row => row.text), [hidden, hidden, hidden, ordinary]);
      assert.deepEqual(result.records[0].goal, goal);
      assert.equal(result.records[0].sessionSpendFen, 1200);
      assert.equal(result.records[0].advice, undefined);
      assert.equal(result.missingAdvice, undefined);
      assert.equal(result.records[3].advice[0].reason, ordinary);
      assert.doesNotMatch(JSON.stringify(result), sensitive);
      assert.deepEqual(activity().map(row => row.reason), [hidden, hidden, hidden, ordinary]);
    }
    f.grant(ids);
    assert.deepEqual(await history(), before);
  });
}
