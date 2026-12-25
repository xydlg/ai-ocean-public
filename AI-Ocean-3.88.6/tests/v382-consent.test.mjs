import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {expertSnapshot} from './v382-expert-snapshot.mjs';

const start = Date.parse('2026-12-22T10:00:00+08:00'), minute = 60_000;
const accountId = '38241001', accountIds = [accountId], awemeId = 'offline_approval', anchorId = '38241002';
const goal = {model: 'offline', targetOrders: 20, targetCostFen: 1000};
const example = {code: 'budget', token: 'c'.repeat(16), level: 'risk', stage: 'any', condition: 'any'};
const creation = {...goal, accountId, awemeId, edition: 'standard', budgetFen: 20000, bidFen: 1200};
const reply = {text: '优先核对回传。', advice: []};

for (const [company, label] of [['orgalpha', '企业甲'], ['orgbravo', '企业乙']]) {
  const td = company === 'orgbravo';
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createAnalysisHistory} = await load('client');
  const {analysisRequest, analysisRequestContent, authorizeAnalysisResult, collectAnalysis,
    formatAnalysis, loadAnalysisReferences, knowledgeRole} = await load('client-analysis');
  const {createLearning} = await load('learning');
  const {createLearningStore} = await load('learning-store');
  const {experienceGroup} = await load('learning-evaluation');
  const {creationAnalysis} = await load('creation-client');
  const {inspectCreation} = await load('creation-client-policy');
  const {createCenterStore} = await load('center-store');
  const {createSessionArchive} = await load('archive');
  const {createRoster} = await load('roster');
  const {createTeam} = await load('team');
  const {normalizeDevices} = await load('server-config');
  const {createKnowledgeCenter} = await load('knowledge-center');
  const {clearExpertEvents, expertEvents} = await load('expert-audit');

  function setup(t) {
    const db = new DatabaseSync(':memory:'), central = new DatabaseSync(':memory:');
    t.after(() => { clearExpertEvents(); db.close(); central.close(); });
    const scope = new Set(accountIds), key = 'c'.repeat(64);
    let current, at = start;
    const now = () => at, latest = () => current;
    const store = createLearningStore({db, scope: key});
    const learning = createLearning({db, scope: key, now, demo: false});
    const reader = createAnalysisHistory();
    createCenterStore(central).directory([{accountId, name: null}], at);
    const roster = createRoster({db: central, now});
    createSessionArchive({db: central, now, orderBinding: roster.orderBinding});
    const team = createTeam({db: central, now, collection: scope, label: roster.label});
    team.configure(normalizeDevices([{id: 'owner', accountIds, tokenHash: 'd'.repeat(64)}], false), ['owner'], null, []);
    const grant = team.byId('owner');
    const center = createKnowledgeCenter({db: central, now, team, roster, collectingLogs: false});
    const calls = [];
    const sync = {async request(query, view, signal) {
      signal.throwIfAborted();
      calls.push(query.action);
      const request = query.action === 'sessionReviews' ? query : {...query, replay: 32};
      return center.dispatch({request, grant, scope, allowedIds: accountIds, ready: true, summary: () => view});
    }};

    function observe({roomId, startedAt}, elapsed, count) {
      at = startedAt + elapsed;
      const room = {company, roomId, startedAt, accountIds, anchorId, awemeId, learningKey: 'a'.repeat(64),
        observedAt: at, status: 'LIVING', endedAt: null, partial: false, sessionSpendFen: 1600,
        spendByAccount: [{accountId, at, fen: 1600}]};
      if (td) Object.assign(room, {ordersAt: at, orderCount: count,
        orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
        costBasis: {firstAt: at, through: at, spendFen: 1600, orderCount: count, unmatchedSpendFen: 0}});
      else {
        room.adEligible = true;
        const adSamples = [{accountId, at, fen: 1600, paid: count}];
        room.orderAnalysis = resolveOrderAnalysis({...room, adSamples}, {mode: 'ad', adScope: 'room',
          targetCostFen: goal.targetCostFen, targetCount: goal.targetOrders, ordersEnabled: false}, at);
      }
      const accounts = [{accountId, awemes: [{awemeId}], stale: false, costAt: at, costFen: 1600,
        detailAt: at, detailPartial: false, detailOmitted: false,
        detail: {partial: false, standard: [], tasks: [], materials: [], marketing: []}}];
      const {admin, read, revision, knowledgeAccountIds} = center.describe(grant, scope, accountIds);
      current = {company, version: '2.0', asOf: at, accounts, rooms: [room], controlAccountIds: accountIds,
        health: {directoryReady: true, directoryAt: at, ordersEnabled: td, directory: {accounts: 1, awemes: 1, rooms: 1},
          knowledgeAccountIds, knowledge: {admin, read, revision, local: true},
          expert: expertSnapshot(company, 'e'.repeat(64), room, [example], knowledgeAccountIds)}};
      assert.ok(reader.authorize(knowledgeRole(current)));
      learning.observe(current);
      return current;
    }

    async function configure(history, trial) {
      const options = {view: current, signal: t.signal};
      const {settings: [{roomId, roomToken, updatedAt}]} = await learning.request({action: 'overview'}, options);
      await learning.request({action: 'settings', roomId, roomToken, updatedAt, history, trial}, options);
    }

    async function prepare(crossAccount) {
      const input = analysisRequest({roomId: current.rooms[0].roomId, accountIds, model: goal.model, history: true, crossAccount});
      const base = await collectAnalysis(null, input, t.signal, now, current);
      const begin = () => reader.begin(learning, {...input, accountId: null, room: base.learningRoom(), edition: 'room',
        paired: !!base.sample.paired, input: base.input});
      const load = ticket => loadAnalysisReferences(sync, base, ticket, t.signal, reader.readSignal, input);
      return {input, base, begin, load};
    }

    function create() {
      const [room] = current.rooms;
      const grant = {...creation, roomId: room.roomId};
      const {input} = inspectCreation(current, grant, at);
      const ticket = learning.begin({kind: 'creation', room, input, ...grant});
      return creationAnalysis({view: current, room, input, ticket, at});
    }
    return {observe, configure, prepare, create, calls, store, latest, learning};
  }

  const initial = {roomId: '38241003', startedAt: start};

  test(label + ' 同户组换主播后只接受本轮并且票据明确授权的跨主播分析，独立创建不引用', async t => {
    const f = setup(t);
    const view = f.observe(initial, 15 * minute, 2);
    view.health.expert = expertSnapshot(company, 'e'.repeat(64),
      {anchorId: '38241004', awemeId: 'another_live', accountIds}, [example], accountIds);
    await f.configure(true, false);
    const local = await f.prepare(false);
    assert.equal((await local.load(local.begin())).expert, undefined);
    assert.equal(f.create().referenced, false);
    const request = await f.prepare(true);
    assert.equal((await request.load(local.begin())).expert, undefined);
    const ticket = request.begin();
    const evidence = await request.load(ticket);
    if (td) {
      assert.equal(request.input.crossAccount, undefined);
      assert.equal(evidence.expert, undefined);
      return;
    }
    assert.ok(evidence.expert);
    const packet = analysisRequestContent(evidence, ticket, f.latest);
    await packet.beforeSend(t.signal);
    assert.doesNotMatch(packet.input, /38241004|another_live/u);
    request.input.crossAccount = false;
    await assert.rejects(packet.beforeSend(t.signal), {status: 409});
  });

  for (const trial of [false, true]) {
    test(label + (trial ? '预采样对照组' : '本机关闭历史') + '缺少票据时不读历史，仍可正常分析本场', async t => {
      const f = setup(t);
      f.observe(initial, 10 * minute, 2);
      await f.configure(trial, trial);
      const next = Array.from({length: 40}, (_, i) => ({roomId: String(38242000 + i), startedAt: start + 60 * minute}))
        .find(row => experienceGroup(row) === 'control');
      f.observe(next, 10 * minute, 2);
      const {input, base, begin, load} = await f.prepare(false);
      const original = begin();
      assert.equal(original.canReferenceReviews(), false);
      assert.equal(await load(original), base);
      if (trial) assert.equal(f.store.get('trial', next.roomId).group, 'control');
      const current = f.observe(next, 11 * minute, 2);
      if (td) f.learning.clearDirectory();
      const missing = begin();
      assert.equal(missing, undefined);
      for (const ticket of [missing, null, true]) assert.equal(await load(ticket), base);
      assert.deepEqual(f.calls, []);
      const packet = analysisRequestContent(base, missing, f.latest);
      await packet.beforeSend?.(t.signal);
      assert.doesNotMatch(packet.input + packet.instructions, /专家复核项|expertUse/u);
      const answer = formatAnalysis(base, packet.input, reply, missing);
      const returned = authorizeAnalysisResult(current, input, base, answer);
      assert.doesNotMatch(returned.text, /专家复核项/u);
      assert.deepEqual(expertEvents().events, []);
    });
  }

  for (const boundary of [0, 30, 120]) {
    test(label + (boundary ? '跨过第' + boundary + '分钟' : '零转化变为有转化') + '后本机新观测使旧提示失效', async t => {
      const f = setup(t), elapsed = (boundary || 15) * minute - 1000;
      const view = f.observe(initial, elapsed, boundary ? 2 : 0);
      await f.configure(true, false);
      const {input, begin, load} = await f.prepare(false);
      const ticket = begin();
      const evidence = await load(ticket);
      assert.ok(evidence.expert);
      ticket.checkReferences();
      const packet = analysisRequestContent(evidence, ticket, f.latest);
      await packet.beforeSend(t.signal);
      const [item] = JSON.parse(packet.input).专家复核项;
      const answer = formatAnalysis(evidence, packet.input, {...reply,
        expertUse: [{token: item.token, status: 'used', basis: 'cost'}]}, ticket);
      const creation = boundary && f.create();
      if (creation) assert.equal(creation.referenced, true);
      const current = f.observe(initial, elapsed + 1000, 2);
      await assert.rejects(packet.beforeSend(t.signal), {status: 409});
      assert.throws(() => authorizeAnalysisResult(view, input, evidence, answer), {status: 409});
      const [event] = expertEvents().events;
      assert.deepEqual([event.phase, event.usage.items[0].status], ['skipped', 'unknown']);
      if (creation) {
        assert.throws(() => creation.check(view), {status: 409});
        assert.throws(() => creation.check(current), {status: 409});
        assert.equal(f.create().referenced, true);
      }
      const fresh = await f.prepare(false);
      assert.ok((await fresh.load(fresh.begin())).expert);
    });
  }
}
