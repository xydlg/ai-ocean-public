import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createChatGPT} from '../orgalpha/src/dashboard/chatgpt.mjs';
import {readAnalysis} from '../orgalpha/src/dashboard/chatgpt-protocol.mjs';
import {analysisRequest, analysisRequestContent, authorizeAnalysisResult, buildAnalysis, collectAnalysis,
  formatAnalysis, loadAnalysisReferences, requestAnalysis} from '../orgalpha/src/orgalpha/client-analysis.mjs';
import {expertEvents} from '../orgalpha/src/orgalpha/expert-audit.mjs';
import {createLearning} from '../orgalpha/src/orgalpha/learning.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {expertSnapshot} from './v382-expert-snapshot.mjs';

const accountIds = ['80381101', '80381102'], roomId = '70381101', awemeId = 'local38111';
const at = Date.parse('2026-12-22T10:15:00+08:00'), now = () => at;
const input = analysisRequest({roomId, accountIds, model: 'local-analysis', history: true, crossAccount: true});
const token = 'a1'.repeat(8), version = 'a'.repeat(64);

function snapshot() {
  const room = {company: 'orgalpha', roomId, accountIds, anchorId: '90381101', awemeId, anchorName: '测试主播',
    startedAt: at - 900_000, observedAt: at, endedAt: null, status: 'LIVING', partial: false, adEligible: true,
    learningKey: 'e'.repeat(64), spendByAccount: accountIds.map(accountId => ({accountId, at, fen: 1600}))};
  room.adSamples = room.spendByAccount.map(row => ({...row, paid: 0}));
  room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room', targetCostFen: 1000, targetCount: 20}, at);
  const accounts = accountIds.map(accountId => ({accountId, awemes: [{awemeId}], costAt: at, costFen: 1600, stale: false,
    detailAt: at, detailPartial: false, detailOmitted: false, detail: {standard: [{id: '60003811', projectId: '60003811',
      awemeId, enabled: true, spendFen: 1600, paid: 0}], tasks: [], materials: [], marketing: [], partial: false}}));
  return {company: 'orgalpha', version: '2.0', rooms: [room], accounts, controlAccountIds: accountIds, asOf: at,
    health: {directoryReady: true, ordersEnabled: false, directoryAt: at, knowledgeAccountIds: accountIds,
      knowledge: {admin: true, local: true, read: true, revision: 'b'.repeat(64)},
      expert: expertSnapshot('orgalpha', version, room,
        [{code: 'delay', token, level: 'risk', stage: 'opening', condition: 'zero'}], accountIds)}};
}

function issueTicket(t, view, evidence) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const book = createLearning({db, scope: 'c'.repeat(64), now, demo: false});
  book.observe(view);
  const ticket = book.begin({...input, room: view.rooms[0], kind: 'analysis', accountId: null,
    edition: 'room', paired: true, input: evidence.input});
  assert.equal(ticket.canReferenceReviews(), true);
  return ticket;
}

test('企业甲普通分析仅命中专家时保留完整核算、逐条建议校验和匿名回执', async t => {
  const view = snapshot();
  const original = buildAnalysis(view, input, at);
  const ticket = issueTicket(t, view, original);
  const joined = await loadAnalysisReferences(null, original, ticket, t.signal, undefined, input);
  ticket.checkReferences();
  const request = analysisRequestContent(joined, ticket, () => view);
  await request.beforeSend(t.signal);
  const {专家复核项: items, ...data} = JSON.parse(request.input);
  assert.deepEqual(data, JSON.parse(original.input));
  assert.equal(items.length, 1);
  assert.equal(data.orderAnalysis.count, 0);
  assert.equal(data.orderAnalysis.costFen, null);
  assert.match(request.instructions, /expertUse/u);
  assert.doesNotMatch(request.input, /实际成交|企业乙|实单|测试主播|roomId|accountId|anchorId|awemeId/u);
  for (const id of [...accountIds, roomId, awemeId, token, version]) assert.ok(!request.input.includes(id));
  const event = {type: 'response.output_text.delta', delta: JSON.stringify({text: '核对广告归因回传。', advice: [
    {alias: original.references[0].alias, action: 'create', reason: 'delivery', recheck: 'metrics'}],
    expertUse: [{token: items[0].token, status: 'used', basis: 'delay'}]})};
  const reply = await readAnalysis(new Response('data: ' + JSON.stringify(event) + '\n\ndata: {"type":"response.completed"}\n\n',
    {headers: {'content-type': 'text/event-stream'}}));
  const before = expertEvents().events.length;
  const result = formatAnalysis(joined, request.input, reply, ticket);
  assert.equal(expertEvents().events.length, before);
  assert.ok(result.advice[0].missing);
  const approved = authorizeAnalysisResult(view, input, joined, result);
  authorizeAnalysisResult(view, input, joined, result);
  assert.equal(expertEvents().events.length, before + 1);
  assert.match(approved.text, /1 条匿名专家复核项/u);
  assert.ok(!JSON.stringify(approved).includes(items[0].token));
  const receipt = expertEvents().events.find(row => row.usage.items.some(item => item.token === items[0].token));
  assert.equal(receipt.phase, 'returned');
  assert.equal(receipt.usage.items[0].status, 'used');
  assert.equal(receipt.usage.items[0].basis, 'delay');
  assert.throws(() => formatAnalysis(joined, request.input, {expertUse: reply.expertUse}), /未返回分析内容/u);
});

test('企业甲定时预采样按提交授权加入复核项，沿用真实学习票据和发送前、返回后校验', async t => {
  const view = snapshot();
  const prepared = await collectAnalysis(null, {...input, history: false, crossAccount: false}, t.signal, now, view);
  const ticket = issueTicket(t, view, prepared);
  const access = new AbortController();
  const joined = await loadAnalysisReferences(null, prepared, ticket, t.signal, access.signal, input);
  ticket.checkReferences();
  const latest = structuredClone(view);
  let reads = 0;
  const request = analysisRequestContent(joined, ticket, () => { reads++; return latest; });
  assert.equal(reads, 0);
  await request.beforeSend(t.signal);
  assert.equal(reads, 1);
  assert.match(request.instructions, /assessment 和 expertUse/u);
  const result = formatAnalysis(joined, request.input, {text: '优先核对回传。', advice: [],
    assessment: {reason: 'risk', hold: null, chosen: null, review: 'next'}}, ticket);
  const sent = JSON.parse(request.input).专家复核项[0].token;
  authorizeAnalysisResult(view, input, joined, result);
  const event = expertEvents().events.find(row => row.usage.items.some(item => item.token === sent));
  assert.equal(event.usage.items[0].status, 'unknown');
  for (const change of [{history: false}, {crossAccount: false}, {model: 'other'}]) {
    assert.throws(() => authorizeAnalysisResult(view, {...input, ...change}, joined, result), {status: 409});
  }
  latest.health.expert.version = 'f'.repeat(64);
  await assert.rejects(request.beforeSend(t.signal), {status: 409});
  assert.throws(() => authorizeAnalysisResult(latest, input, joined, result), {status: 409});
  access.abort();
  assert.throws(() => authorizeAnalysisResult(view, input, joined, result), {status: 409});
  assert.equal(reads, 2);
});

test('企业甲缺少授权、部分户、来源不符、对照组和未命中均原样返回', async t => {
  const view = snapshot();
  const base = buildAnalysis(view, input, at);
  const ticket = issueTicket(t, view, base);
  for (const change of [{history: false}, {crossAccount: false}, {accountIds: accountIds.slice(1)}]) {
    const request = {...input, ...change}, evidence = buildAnalysis(view, request, at);
    assert.equal(await loadAnalysisReferences(null, evidence, ticket, t.signal, undefined, request), evidence);
  }
  assert.equal(await loadAnalysisReferences(null, base, undefined, t.signal, undefined, input), base);
  assert.equal(await loadAnalysisReferences(null, base, true, t.signal), base);
  assert.equal(await loadAnalysisReferences(null, base, {control: true}, t.signal, undefined, input), base);
  for (const change of [
    v => { delete v.health.expert; }, v => { v.health.expert.company = 'orgbravo'; },
    v => { v.health.expert.items[0].condition = 'positive'; }, v => { v.health.knowledgeAccountIds = accountIds.slice(1); },
    v => { v.rooms[0].orderAnalysis.source = 'crm'; }, v => { v.rooms[0].orderAnalysis.scope = 'window'; },
    v => { v.rooms[0].corrected = true; }, v => { v.rooms[0].orderAnalysis.covered = 1; },
  ]) {
    const state = snapshot();
    change(state);
    const evidence = buildAnalysis(state, input, at);
    assert.equal(await loadAnalysisReferences(null, evidence, ticket, t.signal, undefined, input), evidence);
  }
});

test('本机未连接模型时保留原失败并仅记未确认反馈', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dd-381-'));
  const chat = createChatGPT({directory, now});
  t.after(async () => { chat.close(); await rm(directory, {recursive: true, force: true}); });
  const view = snapshot();
  const base = buildAnalysis(view, input, at);
  const ticket = issueTicket(t, view, base);
  const evidence = await loadAnalysisReferences(null, base, ticket, t.signal, undefined, input);
  await assert.rejects(requestAnalysis(chat, input.model, evidence, t.signal, ticket), /连接|登录|授权/u);
  const sent = JSON.parse(evidence.input).专家复核项[0].token;
  const event = expertEvents().events.find(row => row.usage.items.some(item => item.token === sent));
  assert.equal(event.phase, 'failed');
  assert.equal(event.usage.items[0].status, 'unknown');
});
