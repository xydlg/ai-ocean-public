import assert from 'node:assert/strict';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {expertSnapshot} from './v382-expert-snapshot.mjs';

const position = {item_id: 'msg_local', output_index: 0, content_index: 0};
const delta = text => ({type: 'response.output_text.delta', ...position, delta: text});
const done = text => ({type: 'response.output_text.done', ...position, text});
const part = text => ({type: 'output_text', text});
const partDone = text => ({type: 'response.content_part.done', ...position, part: part(text)});
const item = (...texts) => ({type: 'message', id: position.item_id, role: 'assistant',
  status: 'completed', content: texts.map(part)});
const itemDone = message => ({type: 'response.output_item.done', output_index: 0, item: message});
const completed = (...output) => ({type: 'response.completed',
  response: {id: 'resp_local', status: 'completed', object: 'response', output}});
const end = {type: 'response.completed'};
const headers = {'content-type': 'text/event-stream'};
const line = event => 'data: ' + (typeof event === 'string' ? event : JSON.stringify(event)) + '\r\n\r\n';
const stream = events => new Response(events.map(line).join(''), {headers});

function managedView(company, at, accountId, roomId, id) {
  const td = company === 'orgbravo', awemeId = 'offline_382', accountIds = [accountId];
  const room = {company, accountIds, roomId, awemeId, anchorId: '38213', startedAt: at - 900_000,
    observedAt: at, status: 'LIVING', endedAt: null, partial: false, sessionSpendFen: 1600,
    spendByAccount: [{accountId, at, fen: 1600}]};
  if (td) Object.assign(room, {ordersAt: at, orderCount: 2, ordersPartial: false,
    costBasis: {firstAt: at, through: at, spendFen: 1600, orderCount: 2, unmatchedSpendFen: 0}});
  else {
    room.adEligible = true;
    room.adSamples = [{accountId, at, fen: 1600, paid: 2}];
    room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room', ordersEnabled: false}, at);
  }
  const ad = {id, projectId: id, awemeId, enabled: true, spendFen: 1600, paid: 2, shows: 100, clicks: 6,
    budgetMode: 'BUDGET_MODE_DAY', budgetFen: 20000, bidFen: 1200, bidField: 'cpa_bid'};
  const accounts = [{accountId, awemes: [{awemeId}], costAt: at, costFen: 1600, stale: false, detailAt: at,
    detailPartial: false, detailOmitted: false, detail: {partial: false, standard: [ad], tasks: [], marketing: [], materials: []}}];
  return {company, asOf: at, version: '2.0', accounts, rooms: [room], controlAccountIds: accountIds,
    health: {ordersEnabled: td, directoryReady: true, directoryAt: at, knowledgeAccountIds: accountIds,
      knowledge: {read: true, admin: true, local: true, revision: 'a'.repeat(64)},
      expert: expertSnapshot(company, 'b'.repeat(64), room, [{token: 'e'.repeat(16), code: 'budget', level: 'risk',
        stage: 'opening', condition: 'positive'}], accountIds)}};
}

for (const company of ['orgbravo', 'orgalpha']) {
  const {readAnalysis} = await import(`../${company}/src/dashboard/chatgpt-protocol.mjs`);
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {markAnalysisError, analysisFailure} = await load('client-analysis');
  const {managedRequest, inspectManaged, managedInstructions} = await load('managed-policy');
  const {reviewManagedDecision} = await load('managed');
  const {expertReference} = await load('expert-reference');
  const {expertResult} = await load('expert-use');

  test(company + ' 单户托管仅接收各阶段同一份判断和专家回执，冲突正文不进入评审', async () => {
    const now = Date.parse('2026-12-22T10:15:00+08:00'), accountId = '38211', roomId = '38212', id = '38214';
    const view = managedView(company, now, accountId, roomId, id);
    const grant = managedRequest({action: 'start', roomId, accountId, model: 'offline', durationMinutes: 10,
      maxActions: 1, targetCostFen: 1000, targetOrders: 20, targets: [{edition: 'standard', id, enable: false, pause: true}]});
    const checked = inspectManaged(view, grant, now);
    const expert = expertReference({view, room: view.rooms[0], input: checked.input,
      instructions: managedInstructions(grant), kind: 'managed', now});
    assert.equal(expert?.items.length, 1);
    const [{token}] = expert.items;
    const decision = (text, status) => JSON.stringify({text, expertUse: [{token, status, basis: 'risk'}]});
    const pause = decision('{"action":"pause","index":1}', 'used'), hold = decision('{"action":"hold"}', 'conflict');
    const changed = decision('{"action":"pause","index":1}', 'conflict');
    const raw = await readAnalysis(stream([delta(pause), done(pause), completed(item(pause))]));
    const {reply, usage} = expertResult(raw, expert);
    assert.equal(usage.items[0].status, 'used');
    assert.equal(reviewManagedDecision(reply, grant, checked, checked).decision.target.enabled, false);
    for (const events of [
      [delta(pause), done(hold), completed(item(hold))],
      [delta(hold), done(pause), completed(item(pause))],
      [delta(pause), done(hold), completed(item(pause))],
      [delta(pause), done(pause), completed(item(hold))],
      [delta(pause), completed(item(changed))],
      [done(hold), completed(item(pause))],
      [delta(pause), partDone(hold), end],
      [delta(pause), itemDone(item(hold)), end],
      [delta(pause), done(''), end],
      [delta(pause), completed(item(null))],
    ]) await assert.rejects(readAnalysis(stream(events)), error => {
      assert.equal(error.message, '分析结果格式异常');
      assert.deepEqual(analysisFailure(markAnalysisError(new Error(), error)),
        {message: 'ChatGPT 返回的正文格式无效', recoverable: true});
      return true;
    });
  });

  test(company + ' 同一条消息按内容顺序核对多段增量、完成副本和最终正文，兼容简化流', async () => {
    const texts = ['{"说明":"核对', '后维持"}'], result = {说明: '核对后维持'};
    const reasoning = {type: 'reasoning', id: 'rs_local', summary: []};
    const events = [{type: 'response.created', response: {id: 'resp_local', status: 'in_progress'}},
      {type: 'response.output_item.added', output_index: 0, item: reasoning}, itemDone(reasoning),
      {type: 'response.output_item.added', output_index: 1, item: {...item(), status: 'in_progress'}}];
    for (const [index, text] of texts.entries()) {
      const added = {...partDone(''), type: 'response.content_part.added'};
      for (const event of [added, delta(text.slice(0, 2)), delta(text.slice(2)), done(text), partDone(text)]) {
        events.push({...event, output_index: 1, content_index: index});
      }
    }
    events.push({...itemDone(item(...texts)), output_index: 1}, completed(reasoning, item(...texts)));
    const wire = events.map((event, sequence_number) =>
      'event: ' + event.type + '\r\n' + line({...event, sequence_number})).join('') + ': ping\n\ndata: [DONE]';
    const bytes = Buffer.from(wire);
    const body = new ReadableStream({start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    }});
    assert.deepEqual(await readAnalysis(new Response(body)), result);
    assert.deepEqual(await readAnalysis(stream([completed(reasoning, item(...texts))])), result);
    const legacy = texts.map(delta => ({type: 'response.output_text.delta', delta}));
    for (const final of [end, completed(), completed(item(texts.join('')))]) {
      assert.deepEqual(await readAnalysis(stream([...legacy, final])), result);
    }
  });

  test(company + ' 单个回车同样分隔 SSE 事件，心跳后不能漏掉失败或相反的完成正文', async () => {
    const text = '{"action":"pause"}';
    const parse = event => readAnalysis(new Response(line(delta(text)) + ': ping\r\r' +
      line(event).replaceAll('\r\n', '\r') + '\n\n' + line(end), {headers}));
    assert.deepEqual(await parse(done(text)), {action: 'pause'});
    await assert.rejects(parse(done('{"action":"hold"}')), {message: '分析结果格式异常'});
    await assert.rejects(parse({type: 'response.failed'}), {message: 'ChatGPT 未完成本轮分析'});
  });

  test(company + ' 跨消息、跨响应、内容错位、混合终态和截断均拒收', async () => {
    const text = '{"action":"pause"}', first = delta(text.slice(0, 5)), last = delta(text.slice(5));
    const other = {...item(text), id: 'msg_other'};
    const refusal = {type: 'refusal', refusal: '不得回显的上游文本'};
    for (const events of [
      [first, {...last, item_id: other.id}, end],
      [first, {...last, output_index: 1}, end],
      [first, {...last, content_index: 2}, end],
      [first, {...last, content_index: '0'}, end],
      [first, {...last, item_id: null}, end],
      [delta(text), {...done(text), item_id: other.id}, end],
      [delta(text), {...done(text), content_index: 1}, end],
      [delta(text), completed(other)],
      [delta(text), completed({type: 'reasoning'}, item(text))],
      [completed(item(first.delta), {...other, content: [part(last.delta)]})],
      [delta(text), completed({...item(text), role: 'user'})],
      [delta(text), completed({...item(text), status: 'incomplete'})],
      [delta(text), {...end, output: [item('{"action":"hold"}')]}],
      [delta(text), {...end, status: 'failed'}],
      [delta(text), {...end, response: {status: 'completed', error: {message: '不得回显'}}}],
      [delta(text), {...end, response: {output_text: '{"action":"hold"}'}}],
      [delta(text), {...partDone(text), part: refusal}, end],
      [delta(text), itemDone({...item(text), content: [refusal]}), end],
      [{type: 'response.output_text.delta', delta: text}, itemDone(refusal), end],
      [delta(text), {type: 'response.created', response: {id: 'resp_other'}}, end],
      [delta(text), {type: 'response.in_progress', response: {status: 'cancelled'}}, end],
      [{type: 'response.created', response: {id: 'resp_other'}}, delta(text), completed(item(text))],
      [{...first, sequence_number: 2}, {...last, sequence_number: 1}, end],
      [delta(text), done(text), delta(' '), end],
      [delta(text), end, completed(item(text))],
      [delta(text), end, delta(' ')],
      [delta(text), end, '[DONE]', done(text)],
      [delta(text), '[DONE]', end],
      [delta(text), {type: 'response.cancelled'}, end],
      [done(text), end],
      [delta(text), done(text), '[DONE]'],
    ]) await assert.rejects(readAnalysis(stream(events)),
      {message: /^(?:分析结果格式异常|ChatGPT 未完成本轮分析|ChatGPT 分析中断，未收到完成事件)$/u}, JSON.stringify(events));
  });
}
