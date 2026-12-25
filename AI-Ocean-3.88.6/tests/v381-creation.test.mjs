import assert from 'node:assert/strict';
import {expertSnapshot} from './v382-expert-snapshot.mjs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const at = Date.parse('2026-12-22T10:15:00+08:00');
const roomId = '38114001', accountId = '38114002', awemeId = 'creation38114', anchorId = '38114003';
const grant = {roomId, accountId, awemeId, model: 'local-creation', edition: 'standard', targetCostFen: 1000,
  targetOrders: 20, budgetFen: 20000, bidFen: 1200};
const source = 'abcd'.repeat(4), version = 'e'.repeat(64);
const create = {action: 'create', index: 1};
const assessment = {reason: 'reserve', hold: null, chosen: null, review: 'next'};

for (const company of ['orgbravo', 'orgalpha']) {
  const td = company === 'orgbravo';
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createLearning} = await load('learning');
  const {creationInstructions, inspectCreation, creationRequest} = await load('creation-client-policy');
  const {creationAnalysis} = await load('creation-client');
  const {expertEvents} = await load('expert-audit');
  const {readAnalysis} = await import('../' + company + '/src/dashboard/chatgpt-protocol.mjs');

  async function prepare(t, history) {
    const accountIds = [accountId];
    const room = {company, roomId, accountIds, awemeId, anchorId, learningKey: 'b'.repeat(64), partial: false,
      startedAt: at - 900000, observedAt: at, status: 'LIVING', endedAt: null, spendByAccount: [{accountId, at, fen: 1600}]};
    if (td) {
      Object.assign(room, {ordersAt: at, orderCount: 2, sessionSpendFen: 1600,
        costBasis: {firstAt: at, through: at, spendFen: 1600, orderCount: 2, unmatchedSpendFen: 0}});
    } else {
      room.adEligible = true;
      room.adSamples = [{accountId, at, fen: 1600, paid: 2}];
      room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room', targetCostFen: 1000, targetCount: 20}, at);
      room.adAttribution = room.orderAnalysis.adAttribution;
    }
    const accounts = [{accountId, awemes: [{awemeId}], costAt: at, costFen: 1600, stale: false, detailAt: at,
      detailPartial: false, detailOmitted: false, detail: {partial: false, standard: [], tasks: [], marketing: [], materials: []}}];
    const view = {company, version: '2.0', rooms: [room], accounts, asOf: at, controlAccountIds: accountIds,
      health: {directoryAt: at, directoryReady: true, ordersEnabled: td, knowledgeAccountIds: accountIds,
        knowledge: {local: true, read: true, admin: true, revision: 'c'.repeat(64)},
        expert: expertSnapshot(company, version, room, [{code: 'budget', token: source, level: 'risk', stage: 'opening', condition: 'positive'}], accountIds)}};
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const learning = createLearning({db, scope: 'd'.repeat(64), now: () => at, demo: false});
    learning.observe(view);
    const request = body => learning.request(body, {view, signal: t.signal});
    async function setHistory(enabled) {
      const {settings: [{roomToken, updatedAt}]} = await request({action: 'overview'});
      await request({action: 'settings', roomId, roomToken, updatedAt, history: enabled});
    }
    if (history) await setHistory(true);
    const {input} = inspectCreation(view, grant, at);
    const ticket = learning.begin({kind: 'creation', room, input, ...grant});
    assert.ok(ticket);
    return {view, room, input, ticket, at, setHistory};
  }

  test(company + ' 独立创建只给已授权初判追加匿名复核项，保留模板并记录本机回执', async t => {
    const context = await prepare(t, true);
    assert.equal(context.ticket.canReferencePatterns?.(), true, '已授权的创建票据须提供 canReferencePatterns');
    const analysis = creationAnalysis(context);
    analysis.check(context.view);
    const {专家复核项: items, ...data} = JSON.parse(analysis.input);
    assert.deepEqual(data, JSON.parse(context.input));
    assert.equal(data.已授权模板[0].发布时开启, false);
    assert.equal(items.length, 1);
    assert.match(analysis.instructions, /assessment 和 expertUse/u);
    for (const id of [roomId, accountId, awemeId, anchorId, source, version]) assert.ok(!analysis.input.includes(id));
    const [{token}] = items;
    const delta = JSON.stringify({text: JSON.stringify(create), assessment, expertUse: [{token, status: 'used', basis: 'risk'}]});
    const response = new Response('data: ' + JSON.stringify({type: 'response.output_text.delta', delta}) +
      '\n\ndata: {"type":"response.completed"}\n\n', {headers: {'content-type': 'text/event-stream'}});
    assert.equal(analysis.decide(await readAnalysis(response)), 'create');
    assert.deepEqual(await context.ticket.compare({...create, edition: grant.edition, signal: t.signal}), {hold: false});
    analysis.check(context.view);
    context.ticket.checkComparison();
    analysis.audit('returned', at);
    analysis.audit('failed', at);
    const events = expertEvents().events.filter(row => row.usage.items.some(item => item.token === token));
    assert.equal(events.length, 1);
    const [event] = events;
    assert.deepEqual([event.kind, event.action, event.phase, event.usage.version], ['creation', 'create', 'returned', version]);
    assert.equal(event.usage.items[0].status, 'used');
  });

  test(company + ' 独立创建无历史许可、本地权限或户组覆盖时沿用原始输入和回复格式', async t => {
    const off = await prepare(t, false);
    const enabled = await prepare(t, true);
    for (const context of [off, {...enabled, ticket: undefined}, ...[
      view => { view.health.knowledge.local = false; }, view => { view.health.knowledgeAccountIds = []; },
      view => { view.controlAccountIds = []; }, view => { delete view.health.expert; },
      view => { view.health.expert.items[0].condition = 'zero'; },
    ].map(change => {
      const view = structuredClone(enabled.view);
      change(view);
      return {...enabled, view, room: view.rooms[0]};
    })]) {
      const a = creationAnalysis(context);
      assert.equal(a.input, context.input);
      assert.equal(a.instructions, context.ticket?.instructions(creationInstructions) ?? creationInstructions);
      assert.throws(() => a.decide({text: '{"action":"hold"}', expertUse: []}));
      assert.equal(a.decide({text: '{"action":"hold"}'}), 'hold');
    }
  });

  test(company + ' 独立创建在原有复查点拒绝换版、撤回、换户和本机历史授权失效', async t => {
    const context = await prepare(t, true);
    const a = creationAnalysis(context);
    assert.equal(a.decide({text: JSON.stringify(create)}), 'create');
    for (const change of [
      v => { v.health.expert.version = 'a'.repeat(64); }, v => { delete v.health.expert; },
      v => { v.health.knowledge.local = false; }, v => { v.health.knowledge.read = false; },
      v => { v.rooms[0].accountIds = [accountId, '38114004']; }, v => { v.health.knowledgeAccountIds = []; },
    ]) {
      const next = structuredClone(context.view);
      change(next);
      assert.throws(() => a.check(next), {status: 409});
    }
    await context.setHistory(false);
    assert.throws(() => a.check(context.view), {status: 409});
    a.audit('skipped', at);
    const token = JSON.parse(a.input).专家复核项[0].token;
    const event = expertEvents().events.find(row => row.usage.items[0].token === token);
    assert.deepEqual([event.phase, event.usage.items[0].status], ['skipped', 'unknown']);
  });

  test(company + ' 专家回执不扩大单次创建授权，模型不得更改动作、模板、金额或开启状态', async t => {
    const context = await prepare(t, true);
    const a = creationAnalysis(context);
    const token = JSON.parse(a.input).专家复核项[0].token;
    const expertUse = [{token, status: 'used', basis: 'risk'}];
    for (const choice of [{...create, index: 2}, {...create, budgetFen: 1}, {...create, enabled: true},
      {...create, expertUse}, {action: 'enable', index: 1}, {action: 'hold', index: 1}]) {
      assert.throws(() => a.decide({text: JSON.stringify(choice), expertUse}), {status: 409});
    }
    const text = JSON.stringify(create);
    assert.throws(() => a.decide({text, expertUse, budgetFen: 1}));
    assert.throws(() => a.decide({text, expertUse, assessment: {...assessment, expertUse}}));
    const start = {action: 'start', roomId, accountId, edition: grant.edition, requestId: '38114005', confirm: true};
    assert.deepEqual(creationRequest(start), start);
    assert.throws(() => creationRequest({...start, confirm: false}), {status: 400});
    assert.throws(() => creationRequest({...start, expertUse}), {status: 400});
    a.audit('failed', at);
    const event = expertEvents().events.find(row => row.usage.items[0].token === token);
    assert.deepEqual([event.phase, event.usage.items[0].status], ['failed', 'unknown']);
  });
}
