import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {channel} from 'node:diagnostics_channel';
import {join} from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {openPrivateDb, privateDirectory} from '../src/runtime/private-db.mjs';
import {createAgentClient} from '../src/orgbravo/agent-client.mjs';
import {createAgentOutbox} from '../src/orgbravo/agent-outbox.mjs';
import {centerConnection, deviceScope} from '../src/orgbravo/client-config.mjs';
import {operatorScenario} from './orgbravo-knowledge-operator-fixture.mjs';

const scenario = operatorScenario(Date.UTC(2026, 11, 1));
const event = () => ({id: randomUUID(), kind: 'decision', roomId: scenario.room.roomId,
  accountIds: scenario.pair, at: scenario.stamp(5), model: 'demo-v2', action: 'hold', reason: '维持本场投放。'});

async function fixture(t) {
  const {center, directory, now, db, tokens} = await scenario.fixture(t, scenario.points);
  const connection = centerConnection(center.url, tokens.admin);
  const signal = AbortSignal.timeout(15_000);
  const home = join(directory, 'desktop');
  const client = createAgentClient({connection, directory: home, now, lifetime: signal});
  t.after(client.close);
  const submit = item => client.submit(item, signal);
  const read = async id => (await client.request({action: 'agentResult', id}, signal)).row;
  return {client, submit, read, db, home, now, signal, connection};
}

test('回读只确认相同的规范化事件，既核对选填字段的值，也核对是否提供', async t => {
  const {submit, db} = await fixture(t);
  const prior = event();
  assert.equal((await submit(prior)).accepted, true);
  const item = {...event(), kind: 'review', referenceId: prior.id, requestId: randomUUID(), subjectId: '123',
    targetOrders: 5, targetCostFen: 1000, expectedSpendFen: 500, expectedOrders: 0};
  const receipt = await submit(item);
  assert.equal(receipt.accepted, true);
  const replay = {...item, accountIds: item.accountIds.toReversed(), source: 'mcp', reason: '  ' + item.reason + ' '};
  assert.deepEqual(await submit(replay), {...receipt, duplicate: true});
  const replace = db.prepare('UPDATE td_knowledge_agent_events SET event=? WHERE id=?');
  for (const change of [{kind: 'experience'}, {at: item.at + 1}, {model: 'other'}, {action: 'pause'},
    {reason: '旧判断依据。'}, {source: 'desktop'}, {subjectId: '124'}, {requestId: randomUUID()},
    {referenceId: randomUUID()}, {targetCostFen: 1001}, {targetOrders: 6}, {expectedSpendFen: 0},
    {expectedOrders: undefined}]) {
    assert.equal(replace.run(JSON.stringify({...item, source: 'mcp', ...change}), item.id).changes, 1);
    await assert.rejects(submit(replay), {status: 409}, Object.keys(change)[0]);
  }
  replace.run(JSON.stringify({...prior, source: 'mcp', expectedOrders: 0}), prior.id);
  await assert.rejects(submit(prior), {status: 409});
});

test('接收时间异常时，重复回读和新目录的直接上传都不能确认，修复后可重试', async t => {
  const {submit, db, home, now, signal, connection} = await fixture(t);
  const item = event();
  const receipt = await submit(item);
  const change = db.prepare('UPDATE td_knowledge_agent_events SET receivedAt=? WHERE id=?');
  for (const time of [-1, Number.MAX_SAFE_INTEGER, 0]) {
    change.run(time, item.id);
    assert.equal((await submit(item)).accepted, false);
  }
  const other = createAgentClient({connection, directory: join(home, 'new'), now, lifetime: signal});
  t.after(other.close);
  assert.equal((await other.submit(item, signal)).accepted, false);
  assert.equal(other.status().pending, 1);
  change.run(receipt.receivedAt, item.id);
  assert.deepEqual(await other.submit(item, signal), {...receipt, duplicate: true});
});

test('并发提交逐条分派成功和拒收，同号调用共享接收时间，重试保留拒收原因', async t => {
  const {submit, read, client} = await fixture(t);
  const first = event(), denied = {...event(), accountIds: scenario.pair.slice(1)}, last = event();
  const [a, , b, same] = await Promise.all([submit(first), assert.rejects(submit(denied), {status: 403}),
    submit(last), submit({...last, accountIds: last.accountIds.toReversed()})]);
  for (const [item, receipt] of [[first, a], [last, b], [last, same]]) {
    const row = await read(item.id);
    assert.equal(receipt.id, item.id);
    assert.equal(receipt.accepted, true);
    assert.equal(receipt.receivedAt, row.receivedAt);
  }
  await assert.rejects(submit(denied), {status: 403});
  assert.equal(client.status().blocked, 1);
  assert.equal(client.status().pending, 0);
});

test('启动补传期间加入的提交逐条收到结果，手动补传仍返回批次统计', async t => {
  const {connection, home, signal, now, read} = await fixture(t);
  privateDirectory(home, {create: true});
  const db = openPrivateDb(home, 'agent-outbox.sqlite');
  t.after(() => db.close());
  const outbox = createAgentOutbox({db, scope: deviceScope(connection, 'learning'), now});
  const first = event(), second = event(), third = event();
  outbox.enqueue(first);
  const client = createAgentClient({connection, directory: home, now, lifetime: signal});
  t.after(client.close);
  const [receipt] = await Promise.all([client.submit(second, signal),
    assert.rejects(client.submit({...event(), accountIds: scenario.pair.slice(1)}, signal), {status: 403})]);
  assert.equal((await read(first.id)).id, first.id);
  assert.deepEqual(receipt, {accepted: true, duplicate: false, id: second.id, receivedAt: (await read(second.id)).receivedAt});
  outbox.enqueue(third);
  const fourth = event();
  const [stats, result] = await Promise.all([client.flush(signal), client.submit(fourth, signal)]);
  assert.deepEqual(stats, {accepted: 2, duplicates: 0, deferred: 0, blocked: 0});
  assert.deepEqual(result, {accepted: true, duplicate: false, id: fourth.id, receivedAt: (await read(fourth.id)).receivedAt});
  assert.equal(outbox.status().pending, 0);
});

test('取消一个已入队的提交不影响其他调用，取消前未入队的事件不发送', async t => {
  const {submit, client, read} = await fixture(t);
  const first = event(), second = event(), cancelled = event();
  const controller = new AbortController();
  const pending = client.submit(first, controller.signal);
  const waiting = submit(second);
  controller.abort();
  await assert.rejects(pending, {name: 'AbortError'});
  await assert.rejects(client.submit(cancelled, controller.signal), {name: 'AbortError'});
  assert.equal((await waiting).accepted, true);
  assert.equal((await read(first.id)).id, first.id);
  await assert.rejects(read(cancelled.id), {status: 404});
  assert.equal(client.status().pending, 0);
});

test('同目录的另一进程先完成补传，本进程丢失首条回执仍能逐条回读确认', {timeout: 15_000}, async t => {
  const {client, submit, read, home, connection, now} = await fixture(t);
  const outgoing = channel('http.client.request.start');
  const paused = Promise.withResolvers();
  function capture({request}) {
    if (request.path !== '/api/control') return;
    outgoing.unsubscribe(capture);
    request.socket.pause();
    paused.resolve(request.socket);
  }
  outgoing.subscribe(capture);
  t.after(() => outgoing.unsubscribe(capture));
  const first = event(), second = event();
  const pending = Promise.all([submit(first), submit(second)]);
  const socket = await paused.promise;
  const program = `
    import {createAgentClient} from '${new URL('../src/orgbravo/agent-client.mjs', import.meta.url)}';
    import {centerConnection} from '${new URL('../src/orgbravo/client-config.mjs', import.meta.url)}';
    const [directory, url, token, time] = process.argv.slice(1);
    const lifetime = AbortSignal.timeout(5000);
    const client = createAgentClient({connection: centerConnection(url, token), directory, now: () => Number(time), lifetime});
    try { await client.flush(lifetime); } finally { await client.close(); }
  `;
  try {
    assert.equal(client.status().pending, 2);
    await promisify(execFile)(process.execPath, ['--input-type=module', '-e', program, home, connection.url.href,
      connection.token, String(now())], {timeout: 8000});
    assert.equal(client.status().pending, 0);
  } finally { socket.destroy(); }
  const receipts = await pending;
  for (const [index, item] of [first, second].entries()) {
    assert.equal(receipts[index].id, item.id);
    assert.equal(receipts[index].accepted, true);
    assert.equal(receipts[index].receivedAt, (await read(item.id)).receivedAt);
  }
});
