import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {demoAccounts} from '../scripts/orgbravo-demo-data.mjs';
import {analysisFailure, analysisRequestContent, attachAnalysisReviews, authorizeAnalysisResult, buildAnalysis, collectAnalysis,
  markAnalysisError}
  from '../src/orgbravo/client-analysis.mjs';
import {centerState} from '../src/orgbravo/client-center.mjs';
import {createAnalysisHistory} from '../src/orgbravo/client.mjs';
import {createKnowledgeSync} from '../src/orgbravo/knowledge-sync.mjs';
import {createLearning} from '../src/orgbravo/learning.mjs';
import {operatorScenario} from './orgbravo-knowledge-operator-fixture.mjs';
import {centerRecords, operatorStudy} from './orgbravo-learning-operator-history-fixture.mjs';

const {roomId, awemeId, anchorId, name: anchorName} = demoAccounts[0].host;
const accountIds = demoAccounts.slice(0, 2).map(row => row.accountId);
const input = {roomId, accountIds, goal: '目标实单成本 50.00 元/单，目标出单量 100 单。', model: 'test-analysis'};
const result = {text: '在下一次回传时核对消耗和实单。', advice: []};
const signal = () => AbortSignal.timeout(5000);
const reference = {action: 'sessionReviews', referenceRoomId: roomId, limit: 40};

async function center(t) {
  const scenario = operatorScenario(Date.parse('2026-12-14T09:00:00+08:00'));
  const {db, center, call, tokens, now} = await scenario.fixture(t, scenario.points);
  const admin = {url: new URL(center.url), token: tokens.admin};
  const ready = AbortSignal.timeout(15_000);
  for (;;) {
    const snapshot = await centerState(admin, ready, 'summary');
    if (snapshot.rooms.some(row => row.roomId === roomId && row.costBasis) &&
        accountIds.every(id => snapshot.accounts.some(row => row.accountId === id && row.detailAt && !row.stale))) break;
    await center.center.tick();
    await delay(25, null, {signal: ready});
  }
  const start = Date.parse('2026-12-06T10:00:00+08:00');
  const {view} = operatorStudy({start, accountIds, anchorId, anchorName, awemeId});
  const {record} = centerRecords(db, start);
  for (const [day, spend] of [[1, 14000], [2, 9200], [3, 100], [4, 8100], [5, 9200], [9, 9200], [10, 0]]) {
    record(view(day, 55, spend, spend ? 10 : 0));
  }

  async function grant(ids, deviceId = 'viewer') {
    const {version, operators} = await call('admin', {action: 'permissions'}, 200);
    const {confirmation} = operators.find(row => row.deviceId === deviceId);
    await call('admin', {action: 'grant', deviceId, accountIds: ids, confirmation, version}, 200);
  }

  async function load(device) {
    const connection = {url: new URL(center.url), token: tokens[device]};
    const scope = randomBytes(32).toString('hex');
    const sync = createKnowledgeSync({connection, scope, lifetime: signal()});
    const readState = (detail, active, budget) => centerState(connection, active, detail, budget);
    const confirm = active => readState('summary', active);
    const evidence = await collectAnalysis(readState, input, signal(), now);
    const state = evidence.reviewState();
    const reviews = await sync.request(reference, state, signal());
    return {state, scope, evidence, confirm, reviews, readState};
  }
  return {grant, load, now};
}

test('中心查看权限即可提供匿名开场参考，兼顾最近场、同开播时段的已验证经验和反例，撤权后不得发送或展示', async t => {
  const {grant, load} = await center(t);
  await grant(accountIds);
  const {state, evidence, confirm, reviews} = await load('viewer');
  assert.equal(evidence.reviewAccess.local, false);
  assert.equal(state.health.agentContribution, undefined);
  assert.equal(reviews.rows.length, 8);
  const joined = attachAnalysisReviews(evidence, reviews);
  const {instructions, input: content, beforeSend} = analysisRequestContent(joined, undefined, confirm);
  const {开场参考: history, ...current} = JSON.parse(content);
  assert.deepEqual(current, JSON.parse(evidence.input));
  assert.equal(history.length, 5);
  assert.deepEqual(history.slice(0, 3).map(row => row.整场消耗分), reviews.rows.slice(0, 3).map(row => row.sessionSpendFen));
  assert.ok(history.every(row => row.开播时段可比 && row.复盘 && row.复查重点));
  assert.deepEqual(history.map(row => row.跨场验证.等级), ['单场观察', '待验证', '有争议，存在反例，暂停引用', '初步支持，仍待验证', '已验证']);
  assert.equal(history[0].跨场验证.判断, null);
  assert.equal(history[2].跨场验证.反例场数, 1);
  assert.ok(history[4].跨场验证.支持场数 >= 3);
  assert.match(instructions, /反例.*暂停引用.*已验证.*开播时段可比.*不授权调控/u);
  for (const secret of [roomId, anchorId, anchorName, awemeId, ...accountIds, ...reviews.rows.map(row => row.roomId),
    evidence.learningRoom().learningKey, state.health.knowledge.revision, 'supportRoomIds', 'binding']) {
    assert.ok(!content.includes(secret));
  }
  await beforeSend(signal());
  assert.match(authorizeAnalysisResult(state, input, joined, result).text, /开场参考 · .*5 场匿名复盘/u);
  assert.equal(evidence.wording('开场参考 · 已提供 20 场复盘。'), null);
  await grant([]);
  await assert.rejects(beforeSend(signal()), cause => {
    const error = markAnalysisError(new Error('分析中断'), cause);
    assert.equal(error.status, 409);
    assert.match(error.message, /开场参考权限/u);
    assert.equal(analysisFailure(error), null);
    return true;
  });
  const revoked = await confirm(signal());
  assert.throws(() => authorizeAnalysisResult(revoked, input, joined, result), {status: 409});
  await grant(accountIds);
  const restored = await confirm(signal());
  assert.equal(restored.health.knowledge.read, true);
  assert.throws(() => authorizeAnalysisResult(restored, input, joined, result), {status: 409});
});

test('只读分析默认带开场参考，保持本机复核、托管和创建权限，显式关闭后旧请求也不得再引用', async t => {
  const {load, grant, now} = await center(t);
  await grant(accountIds, 'desk');
  const {state, scope, evidence, confirm, reviews} = await load('desk');
  assert.deepEqual(state.controlAccountIds.toSorted(), accountIds.toSorted());
  assert.equal(evidence.reviewAccess.local, true);
  using db = new DatabaseSync(':memory:');
  const service = createLearning({db, scope, now, demo: false});
  service.observe(state);
  const options = {accountId: null, edition: 'room', model: input.model,
    room: evidence.learningRoom(), paired: !!evidence.sample.paired, input: evidence.input};
  const history = createAnalysisHistory();
  assert.ok(history.authorize(evidence.reviewAccess));
  const begin = () => history.begin(service, options);
  const ticket = begin();
  assert.equal(ticket.canReferenceReviews(), true);
  assert.equal(attachAnalysisReviews(evidence, reviews), evidence);
  const joined = attachAnalysisReviews(evidence, reviews, ticket);
  const request = analysisRequestContent(joined, ticket, confirm);
  assert.ok(JSON.parse(request.input).开场参考.length);
  assert.match(request.instructions, /assessment/u);
  assert.equal(JSON.parse(ticket.analysisInput).开场参考, undefined);
  for (const kind of ['managed', 'creation']) {
    const other = service.begin({...options, kind, targetCostFen: 5000, targetOrders: 100});
    assert.ok(other);
    assert.equal(other.canReferenceReviews, undefined);
    assert.equal(attachAnalysisReviews(evidence, reviews, other), evidence);
  }
  const apply = body => service.request(body, {view: state, signal: signal()});
  const settings = async history => {
    const overview = await apply({action: 'overview'});
    const {roomToken, updatedAt} = overview.settings.find(row => row.roomId === roomId);
    return apply({action: 'settings', roomId, history, roomToken, updatedAt});
  };
  await request.beforeSend(signal());
  await ticket.compare({action: 'observe', index: null, edition: 'room', signal: signal()});
  ticket.record({action: 'observe', phase: 'observed', reason: result.text, reviewCount: joined.reviews.length});
  const {decisions: [saved]} = await apply({action: 'detail', roomId});
  assert.match(saved.comparison, /5 场匿名复盘作开场参考/u);
  assert.doesNotMatch(saved.comparison, /未发送历史/u);
  assert.equal(JSON.parse(saved.input).开场参考, undefined);
  await settings(false);
  await assert.rejects(request.beforeSend(signal()), {status: 409});
  assert.throws(() => authorizeAnalysisResult(state, input, joined, result), {status: 409});
  const disabled = begin();
  assert.equal(disabled.canReferenceReviews(), false);
  assert.equal(attachAnalysisReviews(evidence, reviews, disabled), evidence);
  const independent = analysisRequestContent(evidence, disabled, confirm);
  assert.equal(independent.beforeSend, undefined);
  assert.equal(independent.input, disabled.analysisInput);
  await settings(true);
  assert.equal(ticket.canReferenceReviews(), false);
  const enabled = begin();
  assert.equal(enabled.canReferenceReviews(), true);
  const current = attachAnalysisReviews(evidence, reviews, enabled);
  assert.ok(current.reviews.length);
  history.authorize(null);
  assert.equal(begin(), undefined);
  history.authorize(evidence.reviewAccess);
  assert.equal(enabled.canReferenceReviews(), false);
  assert.throws(() => authorizeAnalysisResult(state, input, current, result), {status: 409});
  assert.ok(begin().canReferenceReviews());
});

test('户组、身份、时序或跨场举证异常时只分析本场，不透传中心返回的原始标识和自由字段', async t => {
  const {grant, load, now} = await center(t);
  await grant(accountIds);
  const {evidence, reviews, state, readState} = await load('viewer');
  const partial = await collectAnalysis(readState, {...input, accountIds: [accountIds[0]]}, signal(), now);
  assert.equal(partial.reviewAccess, undefined);
  assert.equal(attachAnalysisReviews(partial, reviews), partial);
  const joined = attachAnalysisReviews(evidence, reviews);
  const past = reviews.rows.findIndex(row => row.validation.status === 'validated');
  assert.ok(past >= 0);
  for (const change of [
    row => { row.roomId = roomId; },
    row => { row.roomId = reviews.rows[0].roomId; },
    row => { row.anchorId = '1234567'; },
    row => { row.awemeId = 'other'; },
    row => { row.accountIds = accountIds.slice(0, 1); },
    row => { row.accountIds = [accountIds[0], '12345678']; },
    row => { row.mature = false; },
    row => { row.endedAt = evidence.learningRoom().startedAt + 1; },
    row => { row.validation.supportRoomIds[0] = row.roomId; },
    row => { row.validation.supportRoomIds[0] = roomId; },
    row => { row.validation.supportRoomIds[0] = row.validation.supportRoomIds[1]; },
    row => { row.validation.support--; },
    row => { row.validation.status = 'candidate'; },
  ]) {
    const copy = structuredClone(reviews);
    change(copy.rows[past]);
    assert.equal(attachAnalysisReviews(evidence, copy), evidence, String(change));
  }
  const stale = {...reviews, asOf: now() - 300_000};
  assert.equal(attachAnalysisReviews(evidence, stale), evidence);
  const boundary = structuredClone(reviews);
  boundary.rows[0].endedAt = evidence.learningRoom().startedAt - 15 * 60_000;
  assert.equal(attachAnalysisReviews(evidence, boundary), evidence);
  boundary.rows[0].endedAt--;
  assert.ok(attachAnalysisReviews(evidence, boundary).reviews);
  const changed = {...state, rooms: state.rooms.map(row => row.roomId === roomId ?
    {...row, learningKey: randomBytes(32).toString('hex')} : row)};
  assert.throws(() => authorizeAnalysisResult(changed, input, joined, result), {status: 409});
  const hidden = {...state, health: {...state.health, knowledge: {...state.health.knowledge, read: false}}};
  assert.equal(buildAnalysis(hidden, input, now()).reviewAccess, undefined);
  const copy = structuredClone(reviews);
  copy.rows[past].validation.claim = anchorName;
  copy.rows[0].startedAt -= 6 * 3_600_000;
  copy.rows[0].endedAt -= 6 * 3_600_000;
  Object.assign(copy.rows[0], {accountIds: accountIds.toReversed(), summary: 'https://example.invalid', lesson: anchorName,
    description: '不应出现的原始备注', stages: ['secret=private-value'], operatorSummary: accountIds[0]});
  const {input: content} = analysisRequestContent(attachAnalysisReviews(evidence, copy));
  assert.equal(JSON.parse(content).开场参考.length, 5);
  assert.equal(JSON.parse(content).开场参考[0].开播时段可比, false);
  assert.equal(JSON.parse(content).开场参考.find(row => row.跨场验证.等级 === '已验证').跨场验证.判断, null);
  assert.doesNotMatch(content, /不应出现|private-value|example\.invalid|演示主播/u);
  assert.ok(!content.includes(accountIds[0]));
});

test('整场随机对照按既有分组保留独立判断，只有辅助组可以引用开场参考', async () => {
  using db = new DatabaseSync(':memory:');
  const {view} = operatorStudy({start: Date.parse('2026-11-01T09:00:00+08:00'), accountIds, awemeId, anchorId,
    anchorName, learningKey: 'f'.repeat(64)});
  let state = view(1, 5, 1200, 2);
  const service = createLearning({db, scope: 'a'.repeat(64), now: () => state.asOf, demo: false});
  const apply = body => service.request(body, {view: state, signal: signal()});
  const [setting] = (await apply({action: 'overview'})).settings;
  await apply({action: 'settings', roomId: setting.roomId, roomToken: setting.roomToken, history: true, trial: true, updatedAt: 0});
  const groups = new Set();
  for (let day = 2; day <= 16 && groups.size < 2; day++) {
    state = view(day, 5, 1200, 2);
    const [room] = state.rooms;
    const {session} = await apply({action: 'detail', roomId: room.roomId});
    groups.add(session.trial);
    const ticket = service.begin({kind: 'analysis', room, accountId: null, edition: 'room', model: input.model,
      paired: true, input: buildAnalysis(state, {...input, roomId: room.roomId}, state.asOf).input});
    assert.equal(ticket.canReferenceReviews(), session.trial === 'assisted');
  }
  assert.deepEqual(groups, new Set(['control', 'assisted']));
});
