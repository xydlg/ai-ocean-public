import assert from 'node:assert/strict';
import {expertSnapshot} from './v382-expert-snapshot.mjs';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {text} from 'node:stream/consumers';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const at = Date.parse('2026-12-22T10:15:00+08:00'), now = () => at;
const accountId = '38127002', roomId = '38127001', awemeId = 'wire_38127', anchorId = '38127003', id = '38127004';
const accountIds = [accountId], model = 'local-wire', source = 'ae'.repeat(8), version = 'db'.repeat(32);
const grant = {roomId, accountId, awemeId, model, edition: 'standard', targetCostFen: 1000,
  targetOrders: 20, budgetFen: 20000, bidFen: 1200};
const hold = {text: '{"action":"hold"}', assessment: {reason: 'risk', hold: null, chosen: null, review: 'next'}};
const proof = Symbol.for('ai-ocean.expert-proof');
const digest = body => createHash('sha256').update(body).digest('hex');

function stream(output) {
  const content = typeof output === 'string' ? output : JSON.stringify(output);
  const chunks = [content.slice(0, 7), content.slice(7)].map(delta => ({type: 'response.output_text.delta', delta}));
  chunks.push({type: 'response.completed', response: {status: 'completed'}});
  return chunks.map(row => 'event: ' + row.type + '\r\ndata: ' + JSON.stringify(row) + '\r\n\r\n').join('');
}

async function capture(t, company) {
  const {createChatGPT} = await import('../' + company + '/src/dashboard/chatgpt.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'ocean-wire-'));
  const packets = [], urls = [], files = [];
  const server = createServer(async (req, res) => {
    packets.push({method: req.method, path: req.url, headers: req.headers, body: await text(req)});
    res.writeHead(200, {'Content-Type': 'text/event-stream'});
    res.end(files.shift());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const chat = createChatGPT({directory, now, fetch(url, options) {
    urls.push(String(url));
    return fetch(origin + new URL(url).pathname, options);
  }});
  t.after(async () => {
    chat.close();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, {recursive: true, force: true});
  });
  const db = new DatabaseSync(join(directory, 'chatgpt', 'session.sqlite'));
  try {
    const session = {access: 'local-only', expires: at + 600000, scopes: ['chatgpt.tokens.use.direct'],
      catalog: {at, slugs: [model], efforts: {[model]: ['high']}}};
    db.prepare("INSERT INTO registrations(client, subject, email, session) VALUES('wire','local','',?)").run(JSON.stringify(session));
    db.exec("UPDATE local_host SET selected='wire' WHERE id=1");
  } finally { db.close(); }
  function check(count) {
    assert.deepEqual(urls, Array(count).fill('https://api.openai.com/v1/responses'));
    assert.equal(packets.length, count);
    for (const {method, path, headers} of packets) {
      assert.equal(method, 'POST');
      assert.equal(path, '/v1/responses');
      assert.equal(headers['content-type'], 'application/json');
      assert.equal(headers.accept, 'text/event-stream');
      assert.equal(headers.authorization, 'Bearer local-only');
    }
  }
  return {chat, packets, files, check};
}

function snapshot(company) {
  const td = company === 'orgbravo';
  const room = {company, roomId, accountIds, anchorId, awemeId, anchorName: '本地测试主播', learningKey: 'a'.repeat(64),
    partial: false, startedAt: at - 900000, observedAt: at, status: 'LIVING', endedAt: null,
    spendByAccount: [{accountId, at, fen: 1600}]};
  if (td) Object.assign(room, {ordersAt: at, orderCount: 2, sessionSpendFen: 1600,
    orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
    costBasis: {firstAt: at, through: at, spendFen: 1600, orderCount: 2, unmatchedSpendFen: 0}});
  else {
    room.adEligible = true;
    room.adSamples = [{accountId, at, fen: 1600, paid: 2}];
    room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room', targetCostFen: 1000, targetCount: 20}, at);
    room.adAttribution = room.orderAnalysis.adAttribution;
  }
  const ad = {id, projectId: id, awemeId, enabled: true, spendFen: 1600, paid: 2, shows: 80, clicks: 4,
    budgetMode: 'BUDGET_MODE_DAY', budgetFen: 20000, bidFen: 1200, bidField: 'cpa_bid'};
  const accounts = [{accountId, awemes: [{awemeId}], costAt: at, costFen: 1600, stale: false, detailAt: at,
    detailPartial: false, detailOmitted: false, detail: {partial: false, standard: [ad], tasks: [], marketing: [], materials: []}}];
  return {company, version: '2.0', rooms: [room], accounts, asOf: at, controlAccountIds: accountIds,
    health: {directoryAt: at, directoryReady: true, ordersEnabled: td, knowledgeAccountIds: accountIds,
      knowledge: {local: true, read: true, admin: true, revision: 'c'.repeat(64)},
      expert: expertSnapshot(company, version, room, [{code: 'cost', token: source, level: 'risk', stage: 'opening', condition: 'positive'}], accountIds)}};
}

function checkBody(packet, request, company) {
  const body = JSON.parse(packet.body);
  assert.deepEqual(body, {model, instructions: request.instructions, input: [{role: 'user', content: request.input}],
    ...(request.reasoningEffort && {reasoning: {effort: request.reasoningEffort}}), store: false, stream: true});
  for (const secret of [accountId, roomId, anchorId, awemeId, id, source, version, '本地测试主播', 'local-only']) {
    assert.ok(!packet.body.includes(secret), secret);
  }
  const {专家复核项: items, ...original} = JSON.parse(body.input[0].content);
  if (items) {
    assert.equal(items.length, 1);
    assert.deepEqual(Object.keys(items[0]).sort(), ['level', 'token', '核对']);
    assert.match(items[0].token, /^[a-f0-9]{16}$/u);
    assert.match(items[0].核对, company === 'orgbravo' ? /实单/u : /广告归因/u);
    assert.match(body.instructions, /最外层.*expertUse/u);
    assert.doesNotMatch(body.instructions, /外层仅含 text 和 assessment。|外层除 text 和 advice 外仅增加 assessment。/u);
  } else assert.doesNotMatch(body.instructions, /expertUse/u);
  return original;
}

for (const company of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {createLearning} = await load('learning');
  const {creationAnalysis} = await load('creation-client');
  const {inspectCreation} = await load('creation-client-policy');
  const {expertEvents, clearExpertEvents} = await load('expert-audit');
  const {expertResult} = await load('expert-use');
  const {expertReference} = await load('expert-reference');

  async function prepare(t) {
    const view = snapshot(company), [room] = view.rooms;
    const db = new DatabaseSync(':memory:');
    clearExpertEvents();
    t.after(() => { db.close(); clearExpertEvents(); });
    const learning = createLearning({db, scope: 'd'.repeat(64), now, demo: false});
    learning.observe(view);
    const request = body => learning.request(body, {view, signal: t.signal});
    const {settings: [{roomToken, updatedAt}]} = await request({action: 'overview'});
    await request({action: 'settings', roomId, roomToken, updatedAt, history: true});
    return {view, room, db, learning};
  }

  test(company + ' 创建请求只发一次，实际字节摘要关联本机采纳记录，无经验保持原协议', async t => {
    const {view, room, learning} = await prepare(t);
    const {chat, packets, files, check} = await capture(t, company);
    const {input} = inspectCreation(view, grant, at);
    const ticket = learning.begin({kind: 'creation', room, input, ...grant});
    const base = creationAnalysis({view: {...view, health: {...view.health, expert: null}}, room, input, ticket, at});
    const joined = creationAnalysis({view, room, input, ticket, at});
    assert.equal(base.referenced, false);
    assert.equal(joined.referenced, true);
    const [{token}] = JSON.parse(joined.input).专家复核项;
    const expertUse = [{token, status: 'used', basis: 'cost'}];
    files.push(stream(hold), stream({...hold, expertUse}));
    const plain = await chat.analyze({model, input: base.input, instructions: base.instructions, signal: t.signal});
    check(1);
    assert.equal(plain[proof], undefined);
    assert.deepEqual(checkBody(packets[0], base, company), JSON.parse(input));
    const request = {model, input: joined.input, instructions: joined.instructions, signal: t.signal,
      beforeSend: () => joined.check(view), reasoningEffort: 'high'};
    const raw = await chat.analyze(request);
    check(2);
    assert.deepEqual(checkBody(packets[1], request, company), JSON.parse(input));
    assert.equal(raw[proof], digest(packets[1].body));
    assert.equal(Object.prototype.propertyIsEnumerable.call(raw, proof), false);
    assert.equal(joined.decide(raw), 'hold');
    joined.audit('returned', at);
    const {events} = expertEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0].usage.proof, digest(packets[1].body));
    assert.equal(events[0].usage.items[0].status, 'used');
    assert.equal(events[0].usage.items[0].token, token);
    delete view.health.expert;
    await assert.rejects(chat.analyze(request), {status: 409});
    check(2);
  });

  test(company + ' SSE 回执仅认顶层，嵌套、重放与中断不误计采纳或重试', async t => {
    const {view, room} = await prepare(t);
    const {chat, packets, files, check} = await capture(t, company);
    const {input} = inspectCreation(view, grant, at);
    const options = {view, room, kind: 'creation', input, instructions: '只返回 JSON。', now: at};
    const expert = expertReference(options);
    const [{token}] = expert.items;
    const expertUse = [{token, status: 'used', basis: 'risk'}];
    const ignored = [{token, status: 'ignored', basis: 'none'}];
    const nested = {text: JSON.stringify({action: 'hold', expertUse}), assessment: {...hold.assessment, expertUse},
      advice: [{expertUse}]};
    const send = () => chat.analyze({model, input: expert.input, instructions: expert.instructions, signal: t.signal});
    files.push(stream(nested), stream({...nested, expertUse: ignored}), stream({...hold, expertUse}),
      'data: ' + JSON.stringify({type: 'response.output_text.delta', delta: JSON.stringify({...hold, expertUse})}) + '\n\n');
    const hidden = expertResult(await send(), expert);
    assert.deepEqual(hidden.reply, nested);
    assert.equal(hidden.usage.items[0].status, 'unknown');
    assert.equal(hidden.usage.proof, digest(packets[0].body));
    const conflict = expertResult(await send(), expert);
    assert.deepEqual(conflict.reply, nested);
    assert.equal(conflict.usage.items[0].status, 'ignored');
    const raw = await send();
    assert.equal(expertResult(raw, expertReference(options)).usage.items[0].status, 'unknown');
    assert.equal(expertResult(raw, null).usage, null);
    await assert.rejects(send(), /未收到完成事件/u);
    check(4);
  });

  test(company + ' 重复的顶层 expertUse 不得用末值将冲突回执记为采纳', async t => {
    const {view, room} = await prepare(t);
    const {chat, files, check} = await capture(t, company);
    const {input} = inspectCreation(view, grant, at);
    const expert = expertReference({view, room, kind: 'creation', input, instructions: '只返回 JSON。', now: at});
    const [{token}] = expert.items;
    const use = JSON.stringify([{token, status: 'used', basis: 'cost'}]);
    const ignored = JSON.stringify([{token, status: 'ignored', basis: 'none'}]);
    files.push(stream('{"text":"核对","expertUse":' + ignored + ',"expertUse":' + use + '}'));
    let raw;
    try {
      raw = await chat.analyze({model, input: expert.input, instructions: expert.instructions, signal: t.signal});
    } catch (error) {
      assert.match(error.message, /重复|JSON|格式/u);
    }
    check(1);
    if (raw) assert.equal(expertResult(raw, expert).usage.items[0].status, 'unknown');
  });

  test(company + ' 普通字段值和嵌套同名字段不构成专家请求凭证', async t => {
    const {chat, files, check} = await capture(t, company);
    const results = [];
    for (const data of [{经营目标: '专家复核项'}, {其他: {专家复核项: []}}]) {
      files.push(stream({text: '已核对'}));
      const raw = await chat.analyze({model, input: JSON.stringify(data), signal: t.signal});
      assert.equal(expertResult(raw, null).usage, null);
      results.push(Object.hasOwn(raw, proof));
    }
    check(2);
    assert.deepEqual(results, [false, false]);
  });

  test(company + ' 单户托管只走原模型请求，外层字段约束与专家回执一致', {timeout: 5000}, async t => {
    const {view, db, learning} = await prepare(t);
    const {chat, packets, files, check} = await capture(t, company);
    const {createManaged} = await load('managed');
    const {createOperations} = await load('operations');
    const {createLoopbackWriter} = await load('writer');
    const appId = (await load('spi-protocol'))[company + 'AppId'];
    const write = createLoopbackWriter({appId, now, port: 1, socketPath: '/dev/null/unused.sock'});
    const readDetail = key => view.accounts.find(row => row.accountId === key).detail;
    const operations = createOperations({db, now, snapshot: () => view, readDetail, refresh: readDetail, write,
      controlIdsFor: () => accountIds});
    const done = Promise.withResolvers(), commands = [];
    const manager = createManaged({now, learning, lifetime: t.signal, chat: chat.analyze,
      readState: () => structuredClone(view), recordDecision: event => done.resolve(event),
      send(body) {
        commands.push(body.action);
        assert.ok(['claimManaged', 'releaseManaged'].includes(body.action));
        if (body.action === 'releaseManaged') done.resolve(null);
        return operations.dispatch('local', body);
      }});
    files.push(stream(hold));
    try {
      await manager.dispatch({action: 'start', roomId, accountId, model, targetCostFen: 1000, targetOrders: 20,
        ...(company === 'orgalpha' && {history: true}), maxActions: 1, durationMinutes: 10,
        targets: [{edition: 'standard', id, enable: false, pause: true}]}, t.signal);
      const event = await done.promise;
      const {sessions: [row]} = await manager.dispatch({action: 'status'}, t.signal);
      assert.equal(event?.action, 'hold', row.message);
      check(1);
      assert.deepEqual(commands, ['claimManaged']);
      const [packet] = packets;
      const body = JSON.parse(packet.body);
      const [receipt] = expertEvents().events;
      assert.equal(receipt.usage.items[0].status, 'unknown');
      assert.equal(receipt.usage.proof, digest(packet.body));
      const input = body.input[0].content;
      assert.equal(JSON.parse(input).专家复核项[0].token, receipt.usage.items[0].token);
      checkBody(packet, {input, instructions: body.instructions}, company);
    } finally {
      await manager.close();
      await operations.close();
    }
  });
}
