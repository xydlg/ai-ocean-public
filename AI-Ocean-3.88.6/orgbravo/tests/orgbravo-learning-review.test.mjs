import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {deriveCards} from '../src/orgbravo/learning-cards.mjs';
import {learningDirectory, learningFact, pointContext, windowSamples} from '../src/orgbravo/learning-evidence.mjs';
import {cardRelations, scoreCard, staleMs} from '../src/orgbravo/learning-policy.mjs';
import {candidateCards, learningDiagnostics, learningHealth, reviewProposal, reviewSession} from '../src/orgbravo/learning-review.mjs';
import {createLearningStore} from '../src/orgbravo/learning-store.mjs';
import {createLearning} from '../src/orgbravo/learning.mjs';

const minute = 60_000;
const start = Date.UTC(2026, 11, 10);
const accountId = '98765432101234567001', roomId = '98765432101234567002';
const awemeId = '合成主播甲';
const goals = {product: '组套甲', promotion: false, targetCostFen: 1000, targetOrders: 5, manual: false};
const observe = {accountId: null, edition: 'room', action: 'observe'};

function evidence(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createLearningStore({db, scope: 'e'.repeat(64)});
  const facts = [], points = [];
  for (const [offset, sessionSpendFen, orderCount] of [[5, 1000, 1], [15, 1850, 2], [25, 2850, 3], [40, 4000, 4]]) {
    const through = start + offset * minute, endedAt = offset === 40 ? through : null;
    const at = through + (endedAt ? 15 * minute : 0);
    const room = {roomId, awemeId, anchorId: '801', accountIds: [accountId], startedAt: start, endedAt,
      observedAt: at, ordersAt: at, partial: false, status: endedAt ? 'END' : 'LIVING', sessionSpendFen, orderCount,
      spendByAccount: [{accountId, at, fen: sessionSpendFen}],
      orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
      costBasis: {firstAt: through, through, orderCount, spendFen: sessionSpendFen, unmatchedSpendFen: 0}};
    const directory = learningDirectory({company: 'orgbravo', version: '2.0', asOf: at, rooms: [room],
      health: {directoryReady: true, ordersEnabled: true}, controlAccountIds: [],
      accounts: [{accountId, awemes: [{awemeId}]}]}, at);
    const fact = learningFact({room, directory, at, previous: facts.at(-1), digest: store.digest});
    assert.ok(fact?.complete);
    facts.push(fact);
    if (!endedAt && offset < 25) points.push({...pointContext({...fact, ...goals}, observe), at, id: 'p' + offset});
  }
  const session = {...facts.at(-1), ...goals};
  const at = session.evidenceAt;
  const samples = windowSamples({session, facts, points, decisions: [], at});
  assert.equal(samples.length, 2);
  store.transaction(() => {
    for (const row of samples) store.append('sample', row.id, row, at);
  });
  return {db, session, points, at, store, samples: store.list('sample', {roomId}).reverse()};
}

function decision(point, phase) {
  return {roomId, kind: 'managed', id: 'd' + point.id, pointId: point.id, at: point.at, phase, action: point.action,
    initialAction: point.action, forecast: null, offered: [], adopted: []};
}

function finalTotals(session, sessionSpendFen, orderCount) {
  const paired = {...session.paired, spendFen: sessionSpendFen, orderCount};
  return {...session, sessionSpendFen, orderCount, paired};
}

test('复盘建议从当时的证据还原条件，旧版缺少定位或证据不再有效时不预填', t => {
  const data = evidence(t);
  const original = data.samples[0];
  const review = {proposal: '核对本场同期窗口', proposalPosition: 0};
  const {draft} = reviewProposal(data, review, []);
  assert.equal(draft.stance, 'within');
  assert.equal(draft.condition.stage, 'opening');
  for (const [key, value] of Object.entries(draft.condition)) assert.equal(value, original[key], key);
  assert.equal('binding' in draft.condition, false);
  assert.equal(reviewProposal(data, {proposal: review.proposal}, []), null);
  original.confounded = true;
  assert.equal(reviewProposal(data, review, []), null);
});

test('复盘按已核算整场分别判断成本和单量，独立回读只证明设置，待核操作须按原请求核实', t => {
  const {session, points, samples} = evidence(t);
  const decisions = [decision(points[0], 'verified'), decision(points[1], 'unconfirmed'),
    {...decision(points[0], 'failed'), roomId: '888'}];
  const review = reviewSession({session, decisions, samples});
  assert.deepEqual(Object.keys(review), ['correct', 'incorrect', 'alternatives', 'confounders', 'invalidation']);
  assert.match(review.correct, /1 次操作经独立回读确认/);
  assert.match(review.correct, /整场实单成本约 10.00 元，未超过目标/);
  assert.match(review.incorrect, /4 单，距目标还差 1 单/);
  assert.doesNotMatch(review.incorrect, /操作未完成/);
  assert.match(review.alternatives, /按原请求核实/);
  assert.match(review.confounders, /互不重叠/);
  assert.match(review.confounders, /无法归因/);
  assert.match(review.invalidation, /订正/);
  assert.doesNotMatch(JSON.stringify(review), new RegExp([awemeId, accountId, roomId].join('|')));

  const over = reviewSession({session: finalTotals(session, 5001, 5), decisions: [], samples: []});
  assert.match(over.correct, /达到 5 单目标/);
  assert.match(over.incorrect, /按未舍入值超过目标/);
  assert.match(over.alternatives, /缩量/);
  const zero = reviewSession({session: {...finalTotals(session, 1010, 0), paid: 900}, decisions: [], samples: []});
  assert.match(zero.incorrect, /消耗 10.10 元，零单无法计算实单成本/);
  assert.doesNotMatch(zero.correct, /达到目标/);
});

test('核算未完成、待回传、无目标、缺口和人工干预不转为失败记录或可复用窗口', t => {
  const {session, samples} = evidence(t);
  for (const change of [{status: 'LIVING'}, {mature: false}, {complete: false}, {paired: null},
    {ordersAt: null}, {sessionSpendFen: 0}, {orderCount: 0}, {paired: {...session.paired, unmatchedSpendFen: 1}},
    {targetCostFen: null, targetOrders: null}, {targetOrders: Number.MAX_SAFE_INTEGER}]) {
    const row = {...session, ...change};
    const review = reviewSession({session: row, decisions: [], samples});
    assert.match(review.correct, /暂无/);
    assert.match(review.incorrect, /暂无/);
    assert.match(review.confounders, /暂无可比/);
    assert.deepEqual(candidateCards({session: row, samples}), []);
  }
  const manual = {...session, manual: true, promotion: true, corrected: true};
  const result = reviewSession({session: manual, decisions: [], samples});
  assert.match(result.confounders, /人工干预.*促销.*订正.*暂无可比/);
  assert.deepEqual(candidateCards({session: manual, samples}), []);
});

test('真实核算窗口经存储回读后按相同条件提取候选，重叠、重复、方向冲突和过小样本不重复强化', t => {
  const {session, samples, at, store} = evidence(t);
  const initial = structuredClone(samples);
  const [first, second] = samples;
  const cards = rows => candidateCards({session, samples: rows});
  const [card] = cards(samples);
  assert.deepEqual(card.condition, {...observe, stage: 'opening', band: 'within', binding: session.binding,
    targetCostFen: 1000, targetOrders: 5, promotion: false, product: '组套甲'});
  assert.equal(card.stance, 'within');
  assert.match(card.text, /2 个互不重叠/);
  assert.ok(card.text.length <= 180);
  assert.deepEqual(cards([second, first, first]), [card]);
  assert.deepEqual(samples, initial);
  assert.deepEqual(cards([first, first]), []);
  const overlap = {...second, at: first.at + minute, through: first.through + minute};
  assert.deepEqual(cards([first, overlap]), []);
  assert.deepEqual(cards([first, second, {...overlap, id: 'p6', orders: 0}]), []);
  assert.deepEqual(cards([{...first, orders: 0}]), []);
  const risk = cards([{...second, orders: 0}])[0];
  assert.equal(risk.stance, 'over');
  assert.match(risk.text, /有消耗但没有实单/);
  assert.equal(cards([{...second, orders: 2}])[0].stance, 'within');
  for (const time of [at, at + minute]) {
    store.transaction(() => deriveCards({store, session, samples, at: time}));
  }
  const saved = store.list('card', {versions: true});
  assert.equal(saved.length, 1);
  assert.equal(saved[0].sourceRoomId, roomId);
  assert.equal(saved[0].text, card.text);
  const scored = scoreCard({card: saved[0], at, samples});
  assert.deepEqual([scored.status, scored.independent, scored.eligible], ['candidate', 0, false]);
});

test('候选只取本场同目标的成熟有效窗口，每场最多三条，文本不携带身份或商品自由文本', t => {
  const {session, samples} = evidence(t);
  const row = {...samples[0], orders: 2};
  const cards = samples => candidateCards({session, samples});
  for (const change of [{binding: '其他主播'}, {roomId: '888'}, {startedAt: start - 1}, {endedAt: session.endedAt + 1},
    {accountId: '222'}, {targetOrders: 4}, {targetCostFen: 900}, {promotion: true}, {product: '组套乙'},
    {mature: false}, {confounded: true}, {band: 'unknown'}, {durationMs: 599999}, {durationMs: 720001},
    {orders: 9}, {spendFen: 4001}, {spendFen: 0}, {orders: null}, {action: 'invalid'}]) {
    assert.deepEqual(cards([{...row, ...change}]), []);
  }
  const choices = ['hold', 'enable', 'pause', 'adjust'].map((action, i) =>
    ({...row, accountId, edition: 'task', action, id: 'w' + i, ...(action === 'adjust' && {rateDelta: 2})}));
  const limited = cards(choices);
  assert.equal(limited.length, 3);
  assert.deepEqual(cards(choices.toReversed()), limited);
  for (const card of limited) {
    assert.doesNotMatch(card.text, new RegExp([awemeId, roomId, accountId, session.product].join('|')));
    assert.ok(card.text.length <= 180);
  }
});

test('自动调幅卡按有符号百分点分组，旧样本不参与，重复复盘不新增版本', t => {
  const {session, samples, at, store} = evidence(t);
  const rows = [-2, 2, 1, undefined, 0].map((rateDelta, i) =>
    ({...samples[0], accountId, action: 'adjust', edition: 'task', id: 'r' + i, rateDelta, orders: 2}));
  for (const time of [at, at + minute]) {
    store.transaction(() => deriveCards({store, session, samples: rows, at: time}));
  }
  const cards = store.list('card', {versions: true});
  assert.deepEqual(cards.map(card => card.condition.rateDelta).sort((a, b) => a - b), [-2, 1, 2]);
  for (const card of cards) {
    const delta = card.condition.rateDelta;
    assert.ok(card.text.includes((delta > 0 ? '上调' : '下调') + ' ' + Math.abs(delta) + ' 个百分点'));
    assert.equal(card.version, 1);
  }
});

test('有人工干预时仅采用已核实的独立操作窗口，缩权期间不改写相应卡片', t => {
  const {session, samples, at, store} = evidence(t);
  const manual = {...session, manual: true};
  const operation = {...samples[0], operator: true, operatorSource: 'manual', operatorId: '操作甲',
    operatorAt: samples[0].at, action: 'pause', edition: 'standard', accountId, orders: 2};
  const regular = {...samples[0], action: 'pause', edition: 'standard', accountId, spendFen: 1000, orders: 0};
  const candidates = rows => candidateCards({session: manual, samples: rows});
  for (const fields of [{confounded: true}, {mature: false}, {operator: false}, {orders: 1}, {durationMs: null}]) {
    assert.deepEqual(candidates([regular, {...operation, ...fields}]), []);
  }
  const [card] = candidates([regular, operation]);
  assert.equal(card.operator, true);
  assert.equal(card.stance, 'within');
  assert.equal(card.condition.operator, undefined);
  assert.match(card.text, /投手暂停智擎项目。预计随后约 10 分钟整场实单成本不超过目标/);
  assert.doesNotMatch(card.text, /操作甲|尚需.*验证/);
  assert.match(reviewSession({session: manual, decisions: [], samples: [operation]}).confounders, /无法归因/);
  const [platform] = candidates([{...operation, operatorSource: 'platform'}]);
  assert.match(platform.text, /平台记录显示，暂停智擎项目/);
  assert.deepEqual(candidateCards({session, samples: [regular, operation]}).map(row => row.stance).sort(), ['over', 'within']);
  const write = (samples, includeOperators, offset) => store.transaction(() =>
    deriveCards({store, session: manual, samples, includeOperators, at: at + offset}));
  write([operation], false, 0);
  assert.equal(store.list('card').length, 0);
  write([operation], true, 1);
  write([operation], true, 2);
  write([], false, 3);
  assert.equal(store.list('card', {versions: true}).length, 1);
  assert.equal(store.list('card')[0].operator, true);
  assert.equal(store.list('card')[0].mode, 'auto');
  write([], true, 4);
  assert.equal(store.list('card')[0].mode, 'paused');
});

test('同条件投手与普通经验分别建卡，跨来源不可合并，编辑和拆分保留来源及权限约束', async t => {
  const {db, session, samples, at, store} = evidence(t);
  const base = {...samples[0], accountId, action: 'pause', edition: 'standard', orders: 2};
  const operation = {...base, id: '操作窗口', operator: true, operatorAt: base.at, operatorId: '操作甲', operatorSource: 'manual'};
  for (const rows of [[base, operation], [operation, base]]) {
    store.transaction(() => deriveCards({store, session, samples: rows, at, includeOperators: true}));
  }
  assert.equal(store.list('card', {versions: true}).length, 2);
  const library = createLearning({db, scope: 'e'.repeat(64), now: () => at, demo: false});
  const room = {...session, costBasis: session.paired, partial: false, spendByAccount: [{accountId, at, fen: session.sessionSpendFen}]};
  const view = {company: 'orgbravo', version: '2.0', asOf: at, rooms: [room], controlAccountIds: [accountId],
    health: {directoryReady: true, ordersEnabled: true}, accounts: [{accountId, awemes: [{awemeId}]}]};
  const request = body => library.request(body, {view, signal: AbortSignal.timeout(2000)});
  const {cards} = await request({action: 'overview'});
  const operator = cards.find(row => row.operator), regular = cards.find(row => !row.operator);
  const {id, version, condition, stance} = operator;
  assert.match(regular.text, /若暂停智擎项目，预计随后约 10 分钟/);
  assert.deepEqual(condition, regular.condition);
  assert.equal(stance, regular.stance);
  await assert.rejects(request({action: 'merge', id, version, otherId: regular.id, otherVersion: regular.version}), {status: 400});
  view.controlAccountIds = [];
  await assert.rejects(request({action: 'versions', id}), {status: 403});
  view.health.knowledge = {admin: true, local: true};
  assert.equal((await request({action: 'versions', id})).versions.length, 1);
  await assert.rejects(request({action: 'pause', id, version}), {status: 409});
  view.controlAccountIds = [accountId];
  const fields = {id, version, stance, text: '暂停后关注整场实单成本。'};
  const split = await request({...fields, action: 'split', condition: {...condition, weekGroup: 'weekday'}});
  assert.equal(split.cards.find(row => row.splitFrom?.id === id).operator, true);
  const edited = await request({...fields, action: 'edit', condition});
  assert.equal(edited.cards.find(row => row.id === id).operator, true);
  assert.deepEqual((await request({action: 'versions', id})).versions.map(row => row.version), [2, 1]);
});

test('人工调幅卡仅接受有效幅度，旧卡须补齐方向并按新版本验证', async t => {
  const {db, session, at, store} = evidence(t);
  const library = createLearning({db, scope: 'e'.repeat(64), now: () => at, demo: false});
  const room = {...session, costBasis: session.paired, partial: false, spendByAccount: [{accountId, at, fen: session.sessionSpendFen}]};
  const view = {company: 'orgbravo', version: '2.0', asOf: at, rooms: [room], controlAccountIds: [accountId],
    health: {directoryReady: true, ordersEnabled: true}, accounts: [{accountId, awemes: [{awemeId}]}]};
  const request = body => library.request(body, {view, signal: AbortSignal.timeout(2000)});
  const {roomToken} = (await request({action: 'overview'})).sessions[0];
  const condition = {accountId, action: 'adjust', edition: 'task', stage: 'opening', band: 'within',
    product: goals.product, promotion: false, targetCostFen: goals.targetCostFen, targetOrders: goals.targetOrders};
  const content = {text: '跟踪后续窗口成本。', stance: 'within'};
  const create = fields => request({action: 'create', roomId, roomToken, ...content, condition: {...condition, ...fields}});
  for (const fields of [{}, {rateDelta: null}, {rateDelta: 0}, {rateDelta: '2'}, {rateDelta: 1.2},
    {rateDelta: -6}, {rateDelta: 6}, {action: 'hold', rateDelta: -1}]) {
    await assert.rejects(create(fields), {status: 400});
  }
  const {cards: [first]} = await create({rateDelta: -5});
  assert.equal(first.condition.rateDelta, -5);
  const {id, version} = first;
  const split = await request({action: 'split', id, version, ...content, condition: {...condition, rateDelta: 5}});
  assert.equal(split.cards.length, 2);
  const legacy = store.get('card', id);
  delete legacy.condition.rateDelta;
  store.transaction(() => store.append('card', id, {...legacy, version: 2}, at));
  const old = (await request({action: 'overview'})).cards.find(card => card.id === id);
  assert.equal(old.status, 'paused');
  assert.equal(old.eligible, false);
  await assert.rejects(request({action: 'restore', id, version: 2}), {status: 409, message: /补齐调幅/u});
  const edited = await request({action: 'edit', id, version: 2, ...content, condition: {...condition, rateDelta: 1}});
  const restored = edited.cards.find(card => card.id === id);
  assert.deepEqual([restored.version, restored.condition.rateDelta, restored.independent, restored.eligible], [3, 1, 0, false]);
});

test('健康汇总按场次、决策和卡片关系分别去重，合计只含同口径下播值，保留真实零单和修订', t => {
  const {session, samples, points, at} = evidence(t);
  const sessions = [session, {...finalTotals(session, 500, 0), roomId: '222', mature: false, corrected: true, manual: true},
    {...session, roomId: '333', status: 'PAUSE'}, {...session, roomId: '444', orderCount: null}];
  const decisions = [{...decision(points[0], 'verified'), offered: [{id: 'a'}, {id: 'b'}], adopted: ['a', 'b']},
    {...decision(points[1], 'decided'), roomId: '222', kind: 'manual'}, decision(points[1], 'unconfirmed')];
  const [source] = candidateCards({session, samples});
  const raw = ['a', 'b', 'c'].map(id => ({...source, id, updatedAt: at - staleMs - 1,
    lastValidatedAt: id === 'a' ? at : null, independent: id === 'a' ? 3 : 0, eligible: id === 'a',
    stance: id === 'c' ? 'over' : 'within'}));
  const relations = cardRelations(raw);
  const cards = raw.map(card => ({...card, ...relations.get(card.id)}));
  assert.deepEqual(learningHealth({sessions, decisions, points, samples, cards, at}), {
    rooms: 4, complete: 2, mature: 1, decisions: 3, verified: 1, unconfirmed: 2, manual: 1,
    offered: 1, adopted: 1, eligible: 1, cards: 3, validated: 1, conflicts: 2, duplicates: 1, stale: 2,
    spendFen: 4500, orders: 4, zeroOrderRooms: 1, forecastCount: 0, spendMaeFen: null, ordersMae: null, corrected: 1,
  });
  const empty = learningHealth({sessions: [], decisions: [], points: [], samples: [], cards: [], at});
  assert.deepEqual([empty.spendFen, empty.orders, empty.zeroOrderRooms, empty.forecastCount], [null, null, 0, 0]);
  const large = finalTotals(session, Number.MAX_SAFE_INTEGER, 2);
  const total = learningHealth({sessions: [session, large], decisions: [], points: [], samples: [], cards: [], at});
  assert.equal(total.spendFen, null);
  assert.equal(total.orders, 6);
});

test('模型误差仅对照实际采用的冻结方案，十分钟归一，零增量可比，未决、受干扰、未来和覆盖订正不重复计数', t => {
  const {session, samples, points, at} = evidence(t);
  const actual = [{...samples[0], action: 'hold', durationMs: 12 * minute, spendFen: 1200, orders: 3},
    {...samples[1], action: 'enable'}];
  const paired = [{...points[0], action: 'hold'}, {...points[1], action: 'enable'}];
  const forecast = {hold: {spendFen: 950, orders: 2}, chosen: {spendFen: 750, orders: 1}};
  const hold = {...decision(paired[0], 'hold'), initialAction: 'enable', forecast};
  const verified = {...decision(paired[1], 'verified'), forecast};
  const errors = (decisions, samples) => {
    const result = learningHealth({sessions: [session], decisions, points: paired, samples, cards: [], at});
    return [result.forecastCount, result.spendMaeFen, result.ordersMae];
  };
  assert.deepEqual(errors([hold, verified, verified], actual), [2, 150, 0.25]);
  assert.deepEqual(errors([verified], [{...actual[1], spendFen: 0, orders: 0}]), [1, 750, 1]);
  for (const phase of ['skipped', 'decided', 'unconfirmed', 'failed']) {
    assert.deepEqual(errors([{...verified, phase}], actual), [0, null, null]);
  }
  for (const change of [{availableAt: at + 1}, {mature: false}, {confounded: true}, {edition: 'task'},
    {roomId: '222'}, {at: at + 1}, {id: 'p111'}, {durationMs: 1}, {orders: null}]) {
    assert.deepEqual(errors([verified], [{...actual[1], ...change}]), [0, null, null]);
  }
  assert.deepEqual(errors([verified], [{...actual[1], availableAt: at - 1}, {...actual[1], confounded: true}]),
    [0, null, null]);
  assert.deepEqual(errors([verified], [actual[1], {...actual[1], orders: 0}]), [0, null, null]);
});

test('人工干预只含已核实、提交待核或用户实际标注，未提交及已撤销记录不排除窗口', t => {
  const {session, samples, points, at} = evidence(t);
  const estimate = {spendFen: 900, orders: 1};
  const observed = {...decision(points[0], 'observed'), kind: 'analysis', forecastSource: 'model', model: 'GPT-A',
    forecast: {chosen: estimate, hold: null}};
  for (const phase of ['failed', 'skipped', 'decided', 'unconfirmed', 'verified']) {
    const decisions = [observed, {...decision(points[1], phase), kind: 'manual', action: 'pause'}];
    const input = {sessions: [session], samples, points, decisions, at, facts: [], cards: []};
    const manual = ['unconfirmed', 'verified'].includes(phase);
    const health = learningHealth(input);
    assert.equal(health.manual, Number(manual));
    assert.equal(health.forecastCount, Number(!manual));
    assert.equal(learningDiagnostics(input).bias.length, Number(!manual));
    assert.equal(reviewSession({session, samples, decisions}).confounders.includes('人工干预'), manual);
  }
});

function readbacks(t) {
  const {session, store} = evidence(t);
  const history = [];
  for (const [offset, orderCount] of [[0, 0], [3, 2], [7, 4], [15, 4]]) {
    const at = session.endedAt + offset * minute;
    const room = {...session, status: 'END', observedAt: at, ordersAt: at, orderCount};
    const directory = learningDirectory({company: 'orgbravo', version: '2.0', asOf: at, rooms: [room],
      health: {directoryReady: true, ordersEnabled: true}, controlAccountIds: [],
      accounts: [{accountId, awemes: [{awemeId}]}]}, at);
    const fact = learningFact({room, previous: history.at(-1), directory, at, archive: true, digest: store.digest});
    assert.ok(fact?.complete);
    const entry = {...fact, ...goals};
    history.push(entry);
    store.transaction(() => store.append('session', entry.roomId, entry, at));
  }
  const result = store.list('session', {roomId, versions: true}).reverse();
  assert.equal(result.at(-1).mature, true);
  assert.equal(result.at(-1).revision, 2);
  return result;
}

test('同核算截止的下播复读按场去重，零单和风险翻转分母分开，观测延迟截止最后修订而非成熟确认', t => {
  const original = readbacks(t);
  const [first, early, , last] = original;
  const unknown = [{...first, roomId: '2', targetCostFen: null, targetOrders: null}, {...last, roomId: '2'}];
  const stable = [{...finalTotals(first, 4000, 4), roomId: '3'}, {...last, roomId: '3'}];
  const risky = [{...finalTotals(first, 4000, 1), targetCostFen: 500, roomId: '4'},
    {...finalTotals(early, 4000, 4), roomId: '4'}, {...last, roomId: '4'}];
  const sessions = [last, unknown.at(-1), stable.at(-1), risky.at(-1)];
  const facts = [...original, ...unknown, ...stable, ...risky, ...original].reverse();
  const args = {sessions, facts, at: last.evidenceAt, points: [], samples: [], decisions: []};
  assert.deepEqual(learningDiagnostics(args).delay, {
    comparableRooms: 4, lateRooms: 3, initialZeroRooms: 2, zeroFlips: 2, riskRooms: 2, riskFlips: 1,
    p50Ms: 7 * minute, p90Ms: 15 * minute,
  });
  const before = {...first, status: 'LIVING', endedAt: null};
  const live = learningDiagnostics({...args, facts: [before, last]}).delay;
  assert.deepEqual([live.comparableRooms, live.zeroFlips, live.riskFlips], [1, 1, 1]);
});

test('不同截止的自然新增、改消耗、跨场、时序矛盾、单次读数及未成熟终值均不能算成补单', t => {
  const facts = readbacks(t);
  const first = facts[0], last = facts.at(-1);
  const args = {sessions: [last], at: last.evidenceAt, points: [], samples: [], decisions: []};
  const empty = {comparableRooms: 0, lateRooms: 0, initialZeroRooms: 0, zeroFlips: 0, riskRooms: 0, riskFlips: 0,
    p50Ms: null, p90Ms: null};
  for (const change of [{roomId: '3'}, {binding: '其他主播'}, {startedAt: start - 1},
    {paired: {...first.paired, through: first.endedAt - 1}}, {paired: null}, {complete: false},
    finalTotals(first, first.sessionSpendFen - 1, 0), {evidenceAt: last.evidenceAt}, {ordersAt: last.ordersAt}]) {
    assert.deepEqual(learningDiagnostics({...args, facts: [{...first, ...change}, last]}).delay, empty);
  }
  for (const input of [{facts: [last, last]}, {facts: [first, {...last, mature: false}]},
    {facts: [first, finalTotals(first, 4000, 2), last]}, {facts, at: last.evidenceAt - 1},
    {facts, sessions: [{...last, mature: false}]}]) {
    assert.deepEqual(learningDiagnostics({...args, ...input}).delay, empty);
  }
});

test('本机知识库总览使用首次观测时已知的目标，后续补录和改目标不会改写初始风险', async t => {
  const facts = readbacks(t);
  const first = facts[0];
  const before = first.evidenceAt - minute;
  const live = {...first, observedAt: before, ordersAt: before, evidenceAt: before, endedAt: null, status: 'LIVING',
    paired: {...first.paired, firstAt: before, through: before}};
  for (const known of [true, false]) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    let at = before;
    const library = createLearning({db, scope: 'b'.repeat(64), now: () => at, demo: false});
    function view(fact) {
      at = fact.evidenceAt;
      const room = {...fact, costBasis: fact.paired, partial: false,
        spendByAccount: [{accountId, at, fen: fact.sessionSpendFen}]};
      return {company: 'orgbravo', version: '2.0', asOf: at, rooms: [room],
        health: {directoryReady: true, ordersEnabled: true}, controlAccountIds: [],
        accounts: [{accountId, awemes: [{awemeId}]}]};
    }
    library.observe(view(live));
    if (known) library.saveGoal(roomId, goals);
    library.observe(view(first));
    library.saveGoal(roomId, {...goals, targetCostFen: known ? 500 : 1000});
    for (const fact of facts.slice(1)) library.observe(view(fact));
    const result = await library.request({action: 'overview'}, {view: view(facts.at(-1)), signal: AbortSignal.timeout(2000)});
    const {delay} = result.diagnostics;
    assert.equal(result.warning, null);
    assert.equal(delay.riskRooms, Number(known));
    assert.equal(delay.riskFlips, Number(known));
    assert.equal(delay.zeroFlips, 1);
    assert.equal(delay.p50Ms, 7 * minute);
    assert.equal(Object.hasOwn(result.sessions[0], 'goalAtObservation'), false);
  }
});

test('按实际维持方案区分初判、复核及程序外推，按十分钟计算方向偏差，零单不推算实单成本', t => {
  const {session, samples, points, at} = evidence(t);
  const final = {...points[1], id: 'p25', through: start + 25 * minute, at: start + 25 * minute,
    action: 'enable', spendFen: 2000, orders: 1};
  const paired = [{...points[0], action: 'hold'}, {...points[1], action: 'hold'}, final];
  const actual = [{...samples[0], action: 'hold', spendFen: 1200}, {...samples[1], action: 'hold'},
    {...samples[1], ...final, durationMs: 12 * minute, spendFen: 1200, orders: 3}];
  const chosen = {spendFen: 0, orders: 100};
  const reviewed = {...decision(paired[0], 'hold'), initialAction: 'enable', model: 'GPT-A', forecastSource: 'comparison',
    originalForecast: {hold: {spendFen: 1200, orders: 1}, chosen}, forecast: {hold: {spendFen: 600, orders: 2}, chosen}};
  const original = {...decision(paired[1], 'hold'), model: 'GPT-A', forecastSource: 'model',
    forecast: {hold: {spendFen: 0, orders: 0}, chosen}};
  const baseline = {...decision(final, 'verified'), model: 'GPT-A', forecastSource: 'baseline',
    forecast: {hold: null, chosen: {spendFen: 1200, orders: 3}}};
  const input = {sessions: [session], at, points: paired, samples: actual, facts: []};
  const {bias} = learningDiagnostics({...input, decisions: [reviewed, original, baseline, reviewed]});
  assert.equal(bias.length, 3);
  const common = {awemeId, anchorName: session.anchorName, model: 'GPT-A', stage: 'opening', rooms: 1};
  assert.deepEqual(bias.find(row => row.source === 'comparison'), {...common, source: 'comparison',
    count: 1, overOrders: 1, ordersBias: 1, costCount: 1, underCost: 1, costBiasFen: -900,
    holdWithin: 1, holdWorse: 1, comparisonCount: 1, comparisonWorse: 1});
  assert.deepEqual(bias.find(row => row.source === 'model'), {...common, source: 'model',
    count: 2, overOrders: 0, ordersBias: -0.5, costCount: 1, underCost: 0, costBiasFen: 0,
    holdWithin: 2, holdWorse: 1, comparisonCount: 0, comparisonWorse: 0});
  assert.deepEqual(bias.find(row => row.source === 'baseline'), {...common, source: 'baseline', model: null,
    count: 1, overOrders: 1, ordersBias: 0.5, costCount: 1, underCost: 0, costBiasFen: 0,
    holdWithin: 0, holdWorse: 0, comparisonCount: 0, comparisonWorse: 0});
  const [zero] = learningDiagnostics({...input, decisions: [original]}).bias;
  assert.deepEqual([zero.costCount, zero.costBiasFen], [0, null]);
  const [only] = learningDiagnostics({...input, decisions: [{...reviewed, originalForecast: {hold: null, chosen}}]}).bias;
  assert.equal(only.comparisonCount, 0);
  for (const change of [{forecastSource: null}, {binding: '其他主播'}, {phase: 'failed'}, {recordedAt: at + 1}]) {
    assert.deepEqual(learningDiagnostics({...input, decisions: [{...reviewed, ...change}]}).bias, []);
  }
});

test('零消耗有实单仅统计单量偏差，不评价成本、维持效果和经验采纳收益', t => {
  const {session, samples, points, at} = evidence(t);
  const point = {...points[0], action: 'hold'};
  const sample = {...samples[0], action: 'hold', spendFen: 0, orders: 2};
  const card = {id: '经验甲', version: 1, condition: {binding: session.binding}};
  const reviewed = {...decision(point, 'hold'), model: 'GPT-A', forecastSource: 'comparison',
    originalForecast: {hold: {spendFen: 900, orders: 1}}, forecast: {hold: {spendFen: 800, orders: 3}},
    offered: [card], adopted: [card.id]};
  const {bias, adoptions} = learningDiagnostics({sessions: [session], decisions: [reviewed], points: [point],
    samples: [sample], cards: [card], facts: [], at});
  assert.deepEqual(bias.map(row => row.ordersBias).sort(), [-1, 1]);
  for (const row of bias) {
    assert.deepEqual([row.costCount, row.costBiasFen, row.holdWithin, row.comparisonCount], [0, null, 0, 0]);
  }
  assert.deepEqual(adoptions, []);
});

test('不同主播、模型版本与开播阶段分别统计，同组独立场次只按房间计数', t => {
  const {session, points, samples, at} = evidence(t);
  const data = {sessions: [], decisions: [], points: [], samples: [], facts: [], at};
  for (const [host, model, stage] of [['甲', 'A', 'opening'], ['甲', 'A', 'opening'], ['甲', 'B', 'opening'],
    ['乙', 'A', 'opening'], ['甲', 'A', 'steady']]) {
    const roomId = String(101 + data.sessions.length), scope = {roomId, binding: '主播组' + host};
    const through = stage === 'opening' ? points[0].through : start + 30 * minute;
    const point = {...points[0], ...scope, stage, at: through, through};
    data.sessions.push({...session, ...scope, anchorId: host === '甲' ? '301' : '302', awemeId: host, anchorName: host});
    data.points.push(point);
    data.samples.push({...samples[0], ...scope, stage, at: through, through, orders: 0});
    data.decisions.push({...decision(point, 'observed'), ...scope, model, kind: 'analysis', forecastSource: 'model',
      forecast: {chosen: {spendFen: 500, orders: 1}, hold: null}});
  }
  const {bias} = learningDiagnostics(data);
  assert.equal(bias.length, 4);
  assert.deepEqual(bias.map(row => [row.awemeId, row.model, row.stage, row.rooms, row.count]).sort(),
    [['乙', 'A', 'opening', 1, 1], ['甲', 'A', 'opening', 2, 2], ['甲', 'A', 'steady', 1, 1], ['甲', 'B', 'opening', 1, 1]]);
  assert.ok(bias.every(row => row.costCount === 0 && row.costBiasFen === null && row.overOrders === row.count));
  assert.doesNotMatch(JSON.stringify(bias), /anchorId|binding|accountId|roomId/);
});

test('单卡复核按模型与版本分组，同场多次只占一场权重，排除共同提供、未采用及已撤权经验', t => {
  const {session, points, samples, at} = evidence(t);
  const id = '同一经验', text = '当时判断';
  const data = {sessions: [], decisions: [], points: [], samples: [], facts: [], at,
    cards: [{id, condition: {binding: session.binding}}]};
  function add(n, count, model, version, improved, changes = {}) {
    const roomId = String(n);
    const shifted = {...session, roomId};
    data.sessions.push(shifted);
    for (let i = 0; i < count; i++) {
      const point = {...points[i], roomId};
      const measured = {...samples[i], roomId, spendFen: 1000, orders: 1};
      const exact = {chosen: {spendFen: 1000, orders: 1}}, missed = {chosen: {spendFen: 500, orders: 0}};
      data.points.push(point);
      data.samples.push(measured);
      data.decisions.push({...decision(point, 'observed'), roomId, kind: 'analysis', forecastSource: 'comparison',
        model, offered: [{id, version, text}], adopted: [id], forecast: improved ? exact : missed,
        originalForecast: improved ? missed : exact, ...changes});
    }
  }
  add(1, 2, '模型甲', 1, true);
  add(2, 1, '模型甲', 1, false);
  add(3, 1, '模型乙', 1, true);
  add(4, 1, '模型甲', 2, false);
  add(5, 1, '模型甲', 2, true, {adopted: []});
  add(6, 1, '模型甲', 2, true, {offered: [{id, version: 2, text}, {id: '其他'}]});
  const {adoptions} = learningDiagnostics(data);
  assert.equal(adoptions.length, 3);
  assert.deepEqual(adoptions.find(row => row.count === 3), {id, text, model: '模型甲', version: 1, rooms: 2,
    improved: 1, worse: 1, delta: 0, count: 3});
  assert.ok(adoptions.find(row => row.version === 2).delta < 0);
  assert.ok(adoptions.find(row => row.model === '模型乙').delta > 0);
  assert.deepEqual(learningDiagnostics({...data, cards: []}).adoptions, []);
});
