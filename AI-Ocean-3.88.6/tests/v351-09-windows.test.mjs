import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate as drain} from 'node:timers/promises';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const minute = 60_000, day = 1440 * minute, start = Date.parse('2026-12-18T09:00:00+08:00');
const accountIds = ['75109001', '75109002'], anchorId = '73510933', awemeId = 'local_room_09';
const roomId = '73510988', anchorName = '账本主播', learningKey = 'ab'.repeat(32);
const identity = {accountIds, anchorId, awemeId, anchorName, roomId, startedAt: start};
const settings = {mode: 'ad', adScope: 'room', ordersEnabled: false, targetCostFen: 1000, targetCount: 30};
const goal = {targetCostFen: settings.targetCostFen, targetOrders: settings.targetCount};
const consent = {history: true, crossAccount: true};
const request = {roomId, accountIds, model: 'local-sqlite', ...consent};
const grant = {action: 'start', ...request, ...goal};

for (const company of ['orgbravo', 'orgalpha']) {
  const td = company === 'orgbravo';
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {buildAnalysis, analysisRequestContent, loadAnalysisReferences, managedAnalysisReferences, requestAnalysis} = await load('client-analysis');
  const {createLearning} = await load('learning');
  const {createLearningStore} = await load('learning-store');
  const {recentPairedEvidence} = await load('learning-operator-windows');
  const {roomPlan} = await load('room-plan');
  const {verifiedJudgment} = await load('advice');
  const countName = td ? '新增实单数' : '新增广告归因付费次数';
  const costName = td ? '实单成本分' : '广告归因付费成本分';
  const scope = 'c'.repeat(64);
  const managed = td ? {action: 'start', roomId, accountIds, model: grant.model, ...goal} : grant;

  function view(through, spendFen, count, past) {
    const at = past ? through + 16 * minute : through;
    const room = {company, ...identity, ...(past ?? {learningKey}), endedAt: past ? through : null, partial: false,
      status: past ? 'END' : 'LIVING', observedAt: at, name: anchorName,
      spendByAccount: accountIds.map((accountId, i) => ({accountId, fen: td && i ? 0 : spendFen, at}))};
    if (td) {
      Object.assign(room, {spendCoverage: 'confirmed', orderScope: 'anchorRoom', spendScope: 'selectedAccounts',
        sessionSpendFen: spendFen, orderCount: count, ordersAt: at,
        costBasis: {firstAt: through, through, spendFen, orderCount: count, unmatchedSpendFen: 0}});
    } else {
      room.adEligible = true;
      room.adSamples = room.spendByAccount.map(sample => ({...sample, paid: count}));
      room.orderAnalysis = resolveOrderAnalysis(room, settings, at);
      room.adAttribution = room.orderAnalysis.adAttribution;
      delete room.adSamples;
    }
    const accounts = accountIds.map((accountId, i) => {
      const id = '7551090' + i;
      const project = {id, projectId: id, awemeId, enabled: true, spendFen: 800, paid: 17, shows: 25, clicks: 4,
        budgetMode: 'BUDGET_MODE_DAY', budgetFen: 20000, bidFen: 1900, bidField: 'cpa_bid'};
      return {accountId, name: null, awemes: [{awemeId, name: anchorName}], detailAt: at, costAt: at, costFen: spendFen,
        detailPartial: false, detailOmitted: false, stale: false,
        detail: {standard: [project], tasks: [], marketing: [], materials: [], partial: false}};
    });
    return {company, version: '2.0', rooms: [room], accounts, controlAccountIds: accountIds, asOf: at,
      health: {directoryReady: true, directoryAt: at, ordersEnabled: td, safetyEnabled: true,
        directory: {accounts: 2, rooms: 2, awemes: 2}, knowledge: {admin: true, local: true, read: true, revision: '5'.repeat(64)}}};
  }

  function notebook(t) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    let state;
    const now = () => state.asOf;
    const learning = createLearning({db, now, scope, demo: false});
    const store = createLearningStore({db, scope});
    function record(m, spend, count, extra) {
      state = view(start + m * minute, spend, count);
      Object.assign(state.rooms[0], extra);
      learning.observe(state);
    }
    function begin(mode, input) {
      return learning.begin({room: state.rooms[0], kind: mode, accountId: null, edition: mode === 'analysis' ? 'room' : 'mixed',
        paired: true, model: request.model, ...consent, ...goal, input});
    }
    function read() {
      const evidence = buildAnalysis(state, request, now());
      const ticket = begin('analysis', evidence.input);
      return {ticket, evidence, ...analysisRequestContent(evidence, ticket)};
    }
    function series() {
      record(4.5, 500, 1);
      record(5, 550, 1);
      record(14.75, 1800, 3);
      record(19.5, 2300, 6);
      record(25, 2801, 6);
    }
    return {db, now, record, store, learning, begin, read, series, get state() { return state; }};
  }

  test(company + ' 整场初判和分析复用同一截止的真实增量，旧两段相邻，零次与零消耗均无均价', async t => {
    const f = notebook(t);
    f.series();
    const {input, instructions, ticket, evidence} = f.read();
    const data = JSON.parse(input);
    const windows = data.本场同截止增量窗口;
    assert.deepEqual(windows.map(row => [row.窗口分钟, row.实际时长毫秒, row.新增消耗分, row[countName], row[costName]]),
      [[5, 330000, 501, 0, null], [10, 615000, 1001, 3, 334], [20, 1200000, 2251, 5, 450]]);
    assert.ok(windows.every(row => row.截止毫秒 === f.now() && row.实际时长毫秒 === row.截止毫秒 - row.起点毫秒));
    const [latest, previous] = data.本场最近核算时段;
    assert.equal(latest.起点毫秒, previous.截止毫秒);
    assert.equal(previous.起点毫秒, start + 4.5 * minute);
    assert.equal(previous.新增消耗分, 1300);
    assert.equal(previous[countName], 2);
    const plan = roomPlan(f.state, managed, f.now(), []);
    const primary = f.begin('managed', plan.input);
    const {本场最近核算时段, 本场同截止增量窗口, ...base} = JSON.parse(primary.managedInput);
    assert.deepEqual(本场同截止增量窗口, windows);
    assert.deepEqual(本场最近核算时段, [latest, previous]);
    assert.deepEqual(base, JSON.parse(plan.input));
    if (!td) assert.ok(base.广告户.every(row => row.本场消耗分 === null));
    for (const prompt of [instructions, primary.instructions(plan.instructions)]) {
      assert.match(prompt, /实际时长毫秒.*重叠.*分摊.*辅助.*不能/u);
    }
    for (const payload of [input, primary.managedInput]) {
      for (const value of [roomId, anchorId, awemeId, ...accountIds, learningKey, anchorName, '75510900']) assert.ok(!payload.includes(value));
      if (!td) assert.doesNotMatch(payload, /实单|订单|企业乙|crm/iu);
    }
    const query = f.db.prepare(`SELECT '最近约' || cast(round(json_extract(value,'$.实际时长毫秒') / 60000.0) as integer)
      || '分钟新增消耗' || printf('%.2f',json_extract(value,'$.新增消耗分') / 100.0)
      || '元，新增' || ?2 || json_extract(value,?3) || ?4 || '。' AS text
      FROM json_each(?1,'$.本场同截止增量窗口') WHERE json_extract(value,'$.窗口分钟')=?5`);
    for (const m of [5, 20]) {
      const analyze = ({input}) => ({...query.get({'?1': input, '?2': td ? '实单' : '广告归因付费',
        '?3': '$.' + countName, '?4': td ? '单' : '次', '?5': m})});
      const result = await requestAnalysis({analyze}, request.model, evidence, t.signal, ticket);
      const claim = analyze({input}).text;
      assert.ok(result.text.includes(claim), result.text);
      for (const invalid of [claim.replace(/新增消耗[\d.]+元/u, '新增消耗99元'), claim.replace(/约\d+分钟/u, '约3分钟')]) {
        assert.notEqual(invalid, claim);
        assert.match(verifiedJudgment(evidence.wording(invalid, null, latest, windows), input), /^本机核对/u);
      }
    }
    f.record(30, 2801, 8);
    const [zero] = JSON.parse(f.read().input).本场同截止增量窗口;
    assert.deepEqual([zero.窗口分钟, zero.新增消耗分, zero[countName], zero[costName]], [5, 0, 2, null]);
  });

  test(company + ' 没有合格起点就省略该窗口，回退、暂停、缺读、错户、错场、未来和超时读数不拼接', t => {
    const f = notebook(t);
    const windows = () => JSON.parse(f.read().input).本场同截止增量窗口;
    f.record(1, 200, 1);
    f.record(4, 300, 2);
    assert.equal(windows(), undefined);
    f.record(6, 400, 3);
    assert.deepEqual(windows().map(row => row.窗口分钟), [5]);
    f.record(14, 600, 4);
    assert.deepEqual(windows().map(row => row.窗口分钟), [10]);
    const session = f.store.get('session', roomId);
    const facts = f.store.list('session', {roomId, versions: true});
    const startPoint = facts.at(-2);
    for (const extra of [{binding: '错组'}, {roomId: '7999'}, {anchorId: '7722'}, {company: 'other'},
      {accountIds: [accountIds[0], '7733']}, {accountIds: undefined}, {identified: false}, {evidenceAt: f.now() + 1}, {status: 'PAUSE'}, {paired: null},
      {complete: false}, {corrected: true}, {reportRegressed: true}]) {
      const result = recentPairedEvidence(session, [session, {...startPoint, ...extra}], f.now());
      assert.deepEqual(result, {recent: [], trends: []}, JSON.stringify(extra));
    }
    assert.deepEqual(recentPairedEvidence(session, facts, f.now() + 120001).trends, []);
    f.record(15, 700, 5, {status: 'PAUSE'});
    f.record(19, 800, 6);
    assert.equal(windows(), undefined);
    f.record(20, 900, 7, td ? {costBasis: null} : {adConflict: true});
    f.record(24, 1000, 8);
    assert.equal(windows(), undefined);
    f.record(29, 800, 7);
    f.record(34, 1900, 11);
    assert.equal(windows(), undefined);
  });

  test(company + ' 中途换户或采集时间回退的读数被拒绝，恢复后从新起点重新累计', t => {
    for (const change of [{accountIds: [accountIds[0]]}, {observedAt: start + minute}]) {
      const f = notebook(t);
      f.record(2, 100, 1);
      f.record(4, 200, 2, change);
      f.record(7, 300, 3);
      const data = JSON.parse(f.read().input);
      assert.equal(data.本场同截止增量窗口, undefined, JSON.stringify(change));
      f.record(12, 500, 5);
      const next = JSON.parse(f.read().input);
      assert.equal(next.本场最近核算时段, undefined);
      assert.deepEqual(next.本场同截止增量窗口.map(row => [row.窗口分钟, row.起点毫秒]), [[5, start + 7 * minute]]);
    }
  });

  test(company + ' 体积接近上限时保留完整广告和原始字段，新增窗口不挤掉授权对象', t => {
    const f = notebook(t);
    f.series();
    const plan = roomPlan(f.state, managed, f.now(), []);
    const {本场最近核算时段} = JSON.parse(f.begin('managed', plan.input).managedInput);
    const base = {...JSON.parse(plan.input), 证据提示: ''};
    const limit = 256 * 1024;
    base.证据提示 = '甲'.repeat(limit - JSON.stringify(base).length);
    const input = JSON.stringify(base);
    assert.equal(input.length, limit);
    assert.equal(f.begin('managed', input).managedInput, input);
    base.证据提示 = base.证据提示.slice(0, 1 - JSON.stringify({本场最近核算时段}).length);
    const reduced = f.begin('managed', JSON.stringify(base)).managedInput;
    assert.equal(reduced.length, limit);
    assert.deepEqual(JSON.parse(reduced), {...base, 本场最近核算时段});
  });

  test(company + ' 有新增次数但整场消耗为零时不报均价，不能据窗口改变授权', t => {
    const f = notebook(t);
    f.record(1, 0, 1);
    f.record(6, 0, 2);
    const plan = roomPlan(f.state, managed, f.now(), []);
    const data = JSON.parse(f.begin('managed', plan.input).managedInput);
    assert.equal(data[td ? '核算实单成本分' : '本场付费成本分'], null);
    assert.equal(data.本场同截止增量窗口[0][costName], null);
    assert.deepEqual(data.广告户, JSON.parse(plan.input).广告户);
    assert.throws(() => plan.decide({text: JSON.stringify({action: 'create', index: 1})}));
  });

  async function openHistory(f) {
    const {db} = f;
    let state = view(start - 6 * day, 0, 0);
    const now = () => state.asOf;
    (await load('center-store')).createCenterStore(db).directory(state.accounts, now());
    (await load('control-store')).controlStore(db);
    (await load('center-activity-store')).createActivityStore(db);
    const names = {[awemeId]: anchorName};
    const roster = (await load('roster')).createRoster({db, now, orderNames: names, anchorLabels: names});
    const archive = (await load('archive')).createSessionArchive({db, now, orderBinding: roster.orderBinding});
    const ad = !td && createAdArchive(db);
    const scope = new Set(accountIds);
    const team = (await load('team')).createTeam({db, now, collection: scope, label: roster.label});
    const devices = (await load('server-config')).normalizeDevices([{id: 'local', accountIds, tokenHash: randomBytes(32).toString('hex')}], false);
    team.configure(devices, ['local'], null, []);
    const grant = team.byId('local');
    const center = (await load('knowledge-center')).createKnowledgeCenter({db, now, team, roster});
    for (let i = 0; i < 10; i++) {
      const startedAt = start - (5 - Math.floor(i / 2)) * day + (i % 2) * 40 * minute;
      const past = {roomId: String(86109000 + i), startedAt};
      state = view(startedAt + 30 * minute, 3000, i % 2 ? 4 : 3, past);
      if (td) archive.record(state);
      else ad.record(state.rooms, now());
      center.record(state);
    }
    state = f.state;
    const {admin, read, revision} = center.describe(grant, scope, accountIds);
    state.health.knowledge = {admin, read, revision, local: true};
    f.learning.observe(state);
    return {async request(request, current, signal) {
      signal.throwIfAborted();
      return center.dispatch({request, grant, scope, allowedIds: current.controlAccountIds, ready: true, summary: () => current});
    }};
  }

  async function initialRequest(t, f, sync) {
    const {createSafety} = await load('safety');
    const {createManaged} = await load('managed');
    const {initialPolicy, scopeOf} = await load('team-policy');
    const deviceId = 'local';
    const limit = {deviceId, principal: deviceId, maxViewIds: accountIds, maxControlIds: accountIds, deviceExpiresAt: null};
    const policy = initialPolicy(limit, false);
    const scopeFor = id => id === deviceId && {...scopeOf(limit, policy, new Map()), operatorId: id};
    const {db, now, learning} = f;
    const readDetail = id => f.state.accounts.find(row => row.accountId === id).detail;
    const readState = () => f.state;
    const safety = createSafety({db, now, readDetail, scopeFor, snapshot: readState});
    const evaluate = db.prepare(`SELECT CASE WHEN json_extract(?1,'$.允许放量') AND
      json_extract(?1,'$.本场消耗分') > 30000 THEN json_object('action','pause','index',1)
      ELSE json_object('action','hold') END AS text`);
    const calls = [];
    const manager = createManaged({now, readState, lifetime: t.signal,
      learning: {...learning, managedReferences: args => managedAnalysisReferences({...args, now, sync})},
      async send({request}, signal) {
        signal.throwIfAborted();
        return {ok: true, data: await safety.dispatch(deviceId, request)};
      },
      async chat({input, instructions, signal, beforeSend}) {
        await beforeSend(signal);
        signal.throwIfAborted();
        calls.push({input, instructions});
        return {...evaluate.get({'?1': input})};
      },
    });
    try {
      await manager.dispatch(managed, t.signal);
      await drain();
      const {sessions: [row]} = await manager.dispatch({action: 'status'}, t.signal);
      assert.equal(row.state, 'running', row.message);
      assert.match(row.message, /维持/u);
      assert.equal(calls.length, 1);
      return calls[0];
    } finally {
      await manager.close();
      await safety.close();
    }
  }

  test(company + ' 3.86 单户初判仅在户组授权和历史开关都可用时读取同期增量', async t => {
    const f = notebook(t);
    f.series();
    const options = {view:f.state, signal:t.signal};
    const {settings:[setting]} = await f.learning.request({action:'overview'},options);
    const {roomToken, updatedAt} = setting;
    const plan = roomPlan(f.state, managed, f.now(), []);
    const begin = crossAccount => f.learning.begin({kind:'managed', room:f.state.rooms[0], accountId:accountIds[0],
      edition:'standard', model:request.model, ...goal, input:plan.input, history:true, crossAccount});
    assert.equal(begin(!td).managedInput,undefined);
    await f.learning.request({action:'settings',roomId,roomToken,updatedAt,history:true},options);
    const ticket = begin(!td);
    assert.equal(JSON.parse(ticket.managedInput).本场最近核算时段.length,2);
    assert.ok(ticket.roomEvidence);
    if (!td && accountIds.length > 1) assert.equal(begin(false).managedInput,undefined);
  });

  test(company + ' 经验试验两组读取同一单户当期增量，仅历史引用权限不同', async t => {
    const data = [];
    for (const group of ['control', 'assisted']) {
      const f = notebook(t);
      f.series();
      const options = {view: f.state, signal: t.signal};
      const {settings: [{roomToken, updatedAt}]} = await f.learning.request({action: 'overview'}, options);
      await f.learning.request({action: 'settings', roomId, roomToken, updatedAt, history: true, trial: true}, options);
      const {binding, startedAt} = f.store.get('session', roomId);
      f.store.transaction(() => f.store.append('trial', roomId, {roomId, binding, group, startedAt, assignedAt: startedAt}, startedAt));
      const {input} = roomPlan(f.state, managed, f.now(), []);
      const ticket = f.learning.begin({kind: 'managed', room: f.state.rooms[0], accountId: accountIds[0],
        edition: 'standard', model: request.model, ...goal, input, ...consent});
      assert.equal(ticket.canReferencePatterns(), group === 'assisted');
      const summary = JSON.parse(ticket.managedInput);
      assert.equal(summary.本场最近核算时段.length, 2);
      assert.equal(summary.本场同截止增量窗口.length, 3);
      data.push(summary);
      ticket.primary({text: '{"action":"hold"}'}, {action: 'hold'});
      await ticket.compare({action: 'hold', edition: 'standard', index: null, signal: t.signal});
      ticket.record({action: 'hold', phase: 'hold', reason: '本轮维持'});
      const [row] = f.store.list('decision');
      assert.partialDeepStrictEqual(row.exposure, {assignment: group, initial: true, windows: true, expert: false,
        historyEligible: group === 'assisted', history: false});
    }
    assert.deepEqual(data[0], data[1]);
  });

  test(company + ' 开启历史后只读分析和整场初判最终输入均保留同截止增量、原相邻时段及匿名经验', async t => {
    const f = notebook(t);
    f.series();
    const sync = await openHistory(f);
    const options = {view: f.state, signal: t.signal};
    const {settings: [setting]} = await f.learning.request({action: 'overview'}, options);
    const {roomToken, updatedAt} = setting;
    await f.learning.request({action: 'settings', roomId, roomToken, updatedAt, history: true}, options);
    const {ticket, evidence, input} = f.read();
    assert.equal(ticket.canReferenceReviews(), true);
    const joined = await loadAnalysisReferences(sync, evidence, ticket, t.signal, undefined, request);
    const read = analysisRequestContent(joined, ticket, () => f.state);
    await read.beforeSend(t.signal);
    assert.ok(JSON.parse(read.input).开场参考?.length > 0);
    const plan = roomPlan(f.state, managed, f.now(), []);
    const primary = f.begin('managed', plan.input);
    assert.equal(primary.canReferencePatterns(), true);
    const reference = await managedAnalysisReferences({sync, ...options, room: f.state.rooms[0], grant: managed,
      ticket: primary, input: primary.managedInput, instructions: primary.instructions(plan.instructions), now: f.now});
    assert.ok(reference);
    reference.check(f.state);
    const sent = await initialRequest(t, f, sync);
    assert.equal(sent.input, reference.input);
    for (const result of [read, sent]) {
      assert.ok(result.input.length <= 256 * 1024 && result.instructions.length <= 16 * 1024);
      const data = JSON.parse(result.input);
      assert.ok(data.经验归纳?.length > 0);
      assert.deepEqual(data.本场同截止增量窗口, JSON.parse(input).本场同截止增量窗口);
      assert.deepEqual(data.本场最近核算时段, JSON.parse(input).本场最近核算时段);
      assert.match(result.instructions, /同截止增量窗口/u);
      assert.ok(!result.input.includes(learningKey));
    }
    const revoked = structuredClone(f.state);
    revoked.health.knowledge.revision = '9'.repeat(64);
    assert.throws(() => reference.check(revoked), {status: 409});
  });
}
