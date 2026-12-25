import assert from 'node:assert/strict';
import {expertSnapshot} from './v382-expert-snapshot.mjs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createChatGPT} from '../orgbravo/src/dashboard/chatgpt.mjs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {operatorStudy} from '../orgbravo/tests/orgbravo-learning-operator-history-fixture.mjs';
import {createSessionArchive} from '../orgbravo/src/orgbravo/archive.mjs';
import {createActivityStore} from '../orgbravo/src/orgbravo/center-activity-store.mjs';
import {createCenterStore} from '../orgbravo/src/orgbravo/center-store.mjs';
import {createKnowledgeCenter} from '../orgbravo/src/orgbravo/knowledge-center.mjs';
import {createRoster} from '../orgbravo/src/orgbravo/roster.mjs';
import {normalizeDevices} from '../orgbravo/src/orgbravo/server-config.mjs';
import {createTeam} from '../orgbravo/src/orgbravo/team.mjs';
import {createLearning} from '../orgbravo/src/orgbravo/learning.mjs';
import {createLearningStore} from '../orgbravo/src/orgbravo/learning-store.mjs';
import {expertEvents} from '../orgbravo/src/orgbravo/expert-audit.mjs';
import {analysisRequestContent, authorizeAnalysisResult, buildAnalysis, collectAnalysis,
  formatAnalysis, loadAnalysisReferences, requestAnalysis} from '../orgbravo/src/orgbravo/client-analysis.mjs';

const ids = ['38110001', '38110002'];
const start = Date.parse('2026-12-21T08:00:00+08:00');
const source = 'fe'.repeat(8);
const version = 'ac'.repeat(32);
const model = 'local-analysis';
const text = '先核对本场新增消耗与实单。';

function setup(t) {
  const db = new DatabaseSync(':memory:');
  const local = new DatabaseSync(':memory:');
  t.after(() => { db.close(); local.close(); });
  const {view} = operatorStudy({start, accountIds: ids, awemeId: 'td381_test', anchorId: '38110003',
    anchorName: '离线主播', learningKey: 'a'.repeat(64)});
  const state = view(1, 5, 2000, 3);
  const now = () => state.asOf;
  const [room] = state.rooms;
  const {roomId, accountIds} = room;
  const input = {roomId, accountIds, model, goal: ''};
  createCenterStore(db).directory(state.accounts.map(row => ({...row, name: null})), now());
  createActivityStore(db);
  const roster = createRoster({db, now});
  createSessionArchive({db, now, orderBinding: roster.orderBinding});
  const scope = new Set(ids);
  const team = createTeam({db, now, collection: scope, label: roster.label});
  team.configure(normalizeDevices([{id: 'desk', accountIds, tokenHash: 'd'.repeat(64)}], false), ['desk'], null, []);
  const grant = team.byId('desk');
  const center = createKnowledgeCenter({db, now, team, roster});
  const {admin, read, revision, knowledgeAccountIds} = center.describe(grant, scope, ids);
  Object.assign(state.health, {knowledge: {admin, read, revision, local: true}, knowledgeAccountIds,
    directory: {accounts: 2, rooms: 2, awemes: 2}, expert: expertSnapshot('orgbravo', version, room,
      [{code: 'cost', token: source, stage: 'opening', condition: 'positive', level: 'check'}], knowledgeAccountIds)});
  const config = {db: local, scope: 'b'.repeat(64)};
  const learning = createLearning({...config, now, demo: false});
  learning.observe(state);
  const store = createLearningStore(config);
  const calls = [];
  async function request(query, full, signal) {
    signal.throwIfAborted();
    calls.push(query.action);
    const body = query.action === 'sessionReviews' ? query : {...query, replay: 32};
    return center.dispatch({request: body, grant, scope, allowedIds: ids, ready: true, summary: () => full});
  }
  const apply = body => learning.request(body, {view: state, signal: t.signal});
  async function enable(history) {
    const {settings} = await apply({action: 'overview'});
    const {roomToken, updatedAt} = settings.find(row => row.roomId === roomId);
    await apply({action: 'settings', roomId, roomToken, history, updatedAt});
  }
  async function load(periodic = false) {
    calls.length = 0;
    const evidence = periodic ? await collectAnalysis(undefined, input, t.signal, now, state) : buildAnalysis(state, input, now());
    const ticket = learning.begin({room, accountId: null, model, kind: 'analysis', edition: 'room',
      input: evidence.input, paired: !!evidence.sample.paired});
    const joined = await loadAnalysisReferences({request}, evidence, ticket, t.signal);
    return {evidence, joined, ticket, content: analysisRequestContent(joined, ticket)};
  }
  return {enable, load, state, room, input, calls, store};
}

for (const periodic of [false, true]) {
  test('企业乙' + (periodic ? '定时' : '普通') + '分析仅命中专家时复用原请求，回包通过授权后只记一次', async t => {
    const f = setup(t);
    await f.enable(true);
    const {expert} = f.state.health;
    delete f.state.health.expert;
    const baseline = await f.load(periodic);
    const previous = [...f.calls];
    assert.ok(previous.includes('sessionReviews'));
    assert.equal(baseline.joined, baseline.evidence);
    assert.equal(baseline.content.beforeSend, undefined);
    f.state.health.expert = expert;
    const {joined, content, ticket} = await f.load(periodic);
    assert.deepEqual(f.calls, previous);
    const {专家复核项: items, ...original} = JSON.parse(content.input);
    assert.deepEqual(original, JSON.parse(baseline.content.input));
    assert.equal(items.length, 1);
    assert.match(content.instructions, /assessment.*expertUse/su);
    assert.doesNotMatch(content.input, /td381_test|3811000[123]|离线主播|fefefefefefefefe|acacacacacacacac/u);
    await content.beforeSend(t.signal);
    const {token} = items[0];
    const before = expertEvents().events.length;
    const result = formatAnalysis(joined, content.input, {text, advice: [],
      ...(!periodic && {expertUse: [{token, status: 'used', basis: 'cost'}]})}, ticket);
    assert.equal(expertEvents().events.length, before);
    const approved = authorizeAnalysisResult(f.state, f.input, joined, result);
    assert.match(approved.text, /匿名专家复核项/u);
    assert.ok(!JSON.stringify(approved).includes(token));
    authorizeAnalysisResult(f.state, f.input, joined, result);
    const {events} = expertEvents();
    assert.equal(events.length, before + 1);
    const event = events.find(row => row.usage.items.some(item => item.token === token));
    assert.equal(event.phase, 'returned');
    assert.equal(event.usage.items[0].status, periodic ? 'unknown' : 'used');
  });
}

test('企业乙未主动开启、关闭、对照、无查看权和核算不全时均不发送专家项', async t => {
  const f = setup(t);
  const absent = async () => {
    const {joined, content} = await f.load();
    assert.equal(joined.expert, undefined);
    assert.doesNotMatch(content.input + content.instructions, /专家复核项|expertUse/u);
  };
  await absent();
  await f.enable(false);
  await absent();
  assert.deepEqual(f.calls, []);
  await f.enable(true);
  f.room.partial = true;
  await absent();
  f.room.partial = false;
  f.state.health.knowledgeAccountIds = [ids[0]];
  await absent();
  assert.deepEqual(f.calls, []);
  f.state.health.knowledgeAccountIds = ids;
  const {roomId} = f.room;
  const {binding} = f.store.get('session', roomId);
  f.store.transaction(() => f.store.append('trial', roomId, {roomId, binding, group: 'control'}, f.state.asOf));
  await absent();
  assert.deepEqual(f.calls, []);
});

test('企业乙专家版本变化、授权收回和订单不完整均阻止回显，旧回执不计采纳', async t => {
  const f = setup(t);
  await f.enable(true);
  const {joined, content, ticket} = await f.load();
  const [{token}] = JSON.parse(content.input).专家复核项;
  const result = formatAnalysis(joined, content.input, {text, expertUse: [{token, status: 'used', basis: 'cost'}]}, ticket);
  for (const change of [
    state => { state.health.expert.version = 'd'.repeat(64); },
    state => { state.health.knowledgeAccountIds = []; },
    state => { state.rooms[0].ordersPartial = true; },
  ]) {
    const latest = structuredClone(f.state);
    change(latest);
    assert.throws(() => authorizeAnalysisResult(latest, f.input, joined, result), {status: 409});
  }
  assert.ok(!expertEvents().events.some(row => row.usage.items.some(item => item.token === token && item.status === 'used')));
  await f.enable(false);
  await assert.rejects(content.beforeSend(t.signal), {status: 409});
});

test('企业乙模型未连接时保留原错误，审计只记录未知', async t => {
  const f = setup(t);
  await f.enable(true);
  const {joined, ticket} = await f.load();
  const directory = await mkdtemp(join(tmpdir(), 'td381-analysis-'));
  const chat = createChatGPT({directory, now: () => f.state.asOf});
  t.after(async () => { chat.close(); await rm(directory, {recursive: true, force: true}); });
  await assert.rejects(requestAnalysis(chat, model, joined, t.signal, ticket), /连接|登录|授权/u);
  const [event] = expertEvents().events;
  assert.equal(event.phase, 'failed');
  assert.equal(event.usage.items[0].token, joined.expert.items[0].token);
  assert.equal(event.usage.items[0].status, 'unknown');
});
