import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync, readFileSync, readdirSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {promisify} from 'node:util';
import {openPrivateDb} from '../src/runtime/private-db.mjs';
import {createAgentOutbox} from '../src/orgbravo/agent-outbox.mjs';
import {callCenter} from '../src/orgbravo/client-center.mjs';
import {centerConnection, deviceScope} from '../src/orgbravo/client-config.mjs';

const filename = 'outbox.sqlite';
const begin = Date.UTC(2026, 11, 16, 1);
const empty = {pending: 0, blocked: 0, lastError: null};
const idle = {accepted: 0, duplicates: 0, deferred: 0, blocked: 0};
const rejection = '合成的业务拒绝私文';
const event = () => ({
  id: randomUUID(), kind: 'decision', roomId: '951275678901234567890', accountIds: ['921275678901234567890', '81345678901234567890'],
  at: begin, model: 'synthetic-model', action: 'hold', reason: '合成的判断依据，待下轮复核。',
  targetCostFen: 2000, targetOrders: 10, expectedSpendFen: 100, expectedOrders: 0,
  subjectId: '918765432109876543210', requestId: randomUUID(), referenceId: randomUUID(), source: 'mcp',
});

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'td-agent-outbox-'));
  const inbox = new DatabaseSync(':memory:');
  inbox.exec('CREATE TABLE received (device TEXT, id TEXT, body TEXT NOT NULL, PRIMARY KEY(device,id)) STRICT');
  const accept = inbox.prepare('INSERT INTO received VALUES(?,?,?) ON CONFLICT(device,id) DO NOTHING');
  const prior = inbox.prepare('SELECT body FROM received WHERE device=? AND id=?');
  const received = [], faults = [], errors = [], handles = [];
  async function receive(req, res) {
    let body = '';
    for await (const chunk of req) body += chunk;
    const {request} = JSON.parse(body);
    received.push(request.event);
    const reply = (status, data) => res.writeHead(status, {'Content-Type': 'application/json'}).end(JSON.stringify(data));
    const fault = faults.shift();
    if (Number.isInteger(fault)) return reply(fault, {error: rejection});
    if (fault === '等待超时') return;
    const device = req.headers.authorization;
    const duplicate = accept.run(device, request.event.id, body).changes === 0;
    if (duplicate && prior.get(device, request.event.id).body !== body) return reply(409, {error: rejection});
    if (fault === '断线') return res.destroy();
    if (fault?.entered) {
      fault.entered.resolve();
      await fault.release.promise;
    }
    const data = fault === '回执不全' ? {accepted: true} : {accepted: true, duplicate};
    reply(200, {ok: true, data});
  }
  const server = createServer((req, res) => receive(req, res).catch(error => { errors.push(error); res.destroy(); }));
  t.after(async () => {
    for (const db of handles) if (db.isOpen) db.close();
    inbox.close();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    rmSync(directory, {recursive: true, force: true});
    assert.deepEqual(errors, []);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const connection = centerConnection(url, randomUUID()), peer = centerConnection(url, randomUUID());
  const scope = deviceScope(connection, 'agent-outbox');
  const second = deviceScope(peer, 'agent-outbox');
  const signal = new AbortController().signal;
  let at = begin;
  const now = () => at;
  function open(owner = scope) {
    const db = openPrivateDb(directory, filename);
    handles.push(db);
    return {db, ...createAgentOutbox({db, scope: owner, now})};
  }
  const sender = target => async (event, active) => {
    const body = {action: 'workspace', domain: 'agent', request: {action: 'append', event}};
    return (await callCenter(target, '/api/control', body, active)).data;
  };
  function privateFiles(values) {
    for (const file of readdirSync(directory)) {
      const bytes = readFileSync(join(directory, file));
      for (const value of values) assert.equal(bytes.includes(value), false);
    }
  }
  return {scope, second, directory, signal, received, faults, open, privateFiles,
    send: sender(connection), sendSecond: sender(peer), advance(ms) { at += ms; }};
}

test('同库设备隔离，密文重启可读，按事件编号和内容幂等，确认后只留摘要', async t => {
  const f = await fixture(t);
  const a = f.open(), b = f.open(f.second), first = event();
  const other = {...first, source: 'desktop', reason: '另一台设备的判断依据。'};
  assert.deepEqual(a.enqueue(first), {duplicate: false});
  assert.deepEqual(b.status(), empty);
  b.enqueue(other);
  const reversed = Object.fromEntries(Object.entries(first).reverse());
  assert.deepEqual(a.enqueue({...reversed, accountIds: first.accountIds.toReversed()}), {duplicate: true});
  assert.throws(() => a.enqueue({...first, reason: other.reason}), {status: 409});
  assert.deepEqual(a.status(), {...empty, pending: 1});
  a.db.close();
  b.db.close();
  f.privateFiles([f.scope, f.second, first.id, first.reason, first.model, first.roomId, ...first.accountIds,
    first.subjectId, first.requestId, first.referenceId, other.reason]);
  const resumed = f.open(), isolated = f.open(f.second);
  assert.deepEqual(await resumed.flush(f.send, f.signal), {...idle, accepted: 1});
  assert.deepEqual(f.received, [first]);
  assert.deepEqual(resumed.status(), empty);
  assert.deepEqual(isolated.status(), {...empty, pending: 1});
  assert.deepEqual(await isolated.flush(f.sendSecond, f.signal), {...idle, accepted: 1});
  assert.deepEqual(f.received, [first, other]);
  assert.equal(isolated.db.prepare('SELECT count(*) AS n FROM agent_outbox').get().n, 0);
  resumed.db.close();
  const reopened = f.open();
  assert.deepEqual(reopened.enqueue(first), {duplicate: true});
  assert.throws(() => reopened.enqueue({...first, expectedOrders: 1}), {status: 409});
  assert.deepEqual(reopened.status(), empty);
});

test('未规范事件、额外执行或效果声明和未独立提交的写入均不入队', async t => {
  const f = await fixture(t), q = f.open(), item = event();
  for (const fields of [{id: '1'}, {referenceId: '1'}, {accountIds: ['1', '1']}, {roomId: 1},
    {subjectId: 1}, {expectedOrders: 0.5}, {source: 'other'}, {outcome: {status: 'within'}}, {executed: true}]) {
    assert.throws(() => q.enqueue({...item, ...fields}), {status: 400});
  }
  q.db.exec('BEGIN');
  assert.throws(() => q.enqueue(item), {status: 503});
  q.db.exec('ROLLBACK');
  assert.deepEqual(q.status(), empty);
});

test('中心入库后断线、限流和回执不完整均保留，退避跨重启，中心确认重复才出队', async t => {
  const f = await fixture(t), q = f.open(), first = event();
  q.enqueue(first);
  f.faults.push('断线', 429, '回执不全');
  assert.deepEqual(await q.flush(f.send, f.signal), {...idle, deferred: 1});
  assert.match(q.status().lastError, /502/u);
  q.db.close();
  const resumed = f.open();
  for (const [delay, expected] of [[5000, /429/u], [10000, /回执/u]]) {
    f.advance(delay - 1);
    assert.deepEqual(await resumed.flush(f.send, f.signal), idle);
    f.advance(1);
    assert.deepEqual(await resumed.flush(f.send, f.signal), {...idle, deferred: 1});
    assert.match(resumed.status().lastError, expected);
  }
  f.advance(20_000);
  assert.deepEqual(await resumed.flush(f.send, f.signal), {...idle, accepted: 1, duplicates: 1});
  assert.deepEqual(resumed.status(), empty);
  assert.deepEqual(f.received, [first, first, first, first]);
});

test('业务拒绝隔离并可查，逐条按入队顺序发送，限额和退避不阻塞后续事件', async t => {
  const f = await fixture(t), q = f.open();
  const items = [event(), {...event(), kind: 'experience', at: begin - 1}, {...event(), kind: 'review'}, event()];
  items.forEach(q.enqueue);
  f.faults.push(403, 408);
  assert.deepEqual(await q.flush(f.send, f.signal, 0), idle);
  assert.deepEqual(await q.flush(f.send, f.signal, 3), {...idle, accepted: 1, blocked: 1, deferred: 1});
  assert.deepEqual(f.received, items.slice(0, 3));
  assert.match(q.status().lastError, /408/u);
  q.db.close();
  const resumed = f.open();
  assert.deepEqual(await resumed.flush(f.send, f.signal), {...idle, accepted: 1});
  f.advance(86_400_000);
  assert.deepEqual(await resumed.flush(f.send, f.signal), {...idle, accepted: 1});
  const status = resumed.status();
  assert.deepEqual(status, {...empty, blocked: 1, lastError: status.lastError});
  assert.match(status.lastError, /403/u);
  assert.doesNotMatch(JSON.stringify(status), /合成|判断依据/u);
  f.privateFiles([rejection]);
  assert.deepEqual(resumed.enqueue(items[0]), {duplicate: true});
  assert.deepEqual(await resumed.flush(f.send, f.signal), idle);
  assert.deepEqual(f.received, [...items, items[1]]);
});

test('取消不发新请求，上传过程中超时保留该条并中止本轮', async t => {
  const f = await fixture(t), q = f.open(), first = event(), second = event();
  q.enqueue(first);
  q.enqueue(second);
  assert.deepEqual(await q.flush(f.send, AbortSignal.abort()), idle);
  f.faults.push('等待超时');
  assert.deepEqual(await q.flush(f.send, AbortSignal.timeout(250)), {...idle, deferred: 1});
  assert.match(q.status().lastError, /超时/u);
  assert.deepEqual(f.received, [first]);
  assert.deepEqual(await q.flush(f.send, f.signal), {...idle, accepted: 1});
  f.advance(5000);
  await q.flush(f.send, f.signal);
  assert.deepEqual(f.received, [first, second, first]);
  assert.deepEqual(q.status(), empty);
});

test('上传中其他进程可写，同一事件并发重放由中心去重，迟到回执不删除新事件', async t => {
  const f = await fixture(t), q = f.open(), first = event(), second = event();
  q.enqueue(first);
  const gate = {entered: Promise.withResolvers(), release: Promise.withResolvers()};
  f.faults.push(gate);
  const uploading = q.flush(f.send, f.signal, 1);
  await gate.entered.promise;
  const program = `
    import {openPrivateDb} from '${new URL('../src/runtime/private-db.mjs', import.meta.url)}';
    import {createAgentOutbox} from '${new URL('../src/orgbravo/agent-outbox.mjs', import.meta.url)}';
    const [directory, scope, raw] = process.argv.slice(1);
    const db = openPrivateDb(directory, '${filename}');
    const queue = createAgentOutbox({db, scope, now: Date.now});
    console.log(JSON.stringify(queue.enqueue(JSON.parse(raw))));
    db.close();
  `;
  async function submit(item) {
    const {stdout} = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', program,
      f.directory, f.scope, JSON.stringify(item)], {timeout: 8000});
    return JSON.parse(stdout);
  }
  try {
    assert.deepEqual(await submit(first), {duplicate: true});
    assert.deepEqual(await f.open().flush(f.send, f.signal), {...idle, accepted: 1, duplicates: 1});
    assert.deepEqual(await submit(second), {duplicate: false});
  } finally { gate.release.resolve(); }
  assert.deepEqual(await uploading, {...idle, accepted: 1});
  assert.deepEqual(q.status(), {...empty, pending: 1});
  await q.flush(f.send, f.signal);
  assert.deepEqual(f.received, [first, first, second]);
});

test('密文错配后隔离，后续正常记录仍能发送', async t => {
  const f = await fixture(t), q = f.open(), second = event();
  q.enqueue(event());
  q.enqueue(second);
  q.db.exec('UPDATE agent_outbox SET payload=(SELECT payload FROM agent_outbox WHERE seq=2) WHERE seq=1');
  assert.deepEqual(await q.flush(f.send, f.signal), {...idle, accepted: 1, blocked: 1});
  assert.match(q.status().lastError, /完整性/u);
  assert.deepEqual(f.received, [second]);
});

test('并发上传时迟到的失败不恢复已清理的事件，单轮默认至多发送二十条', async t => {
  const f = await fixture(t), a = f.open(), b = f.open();
  const items = Array.from({length: 21}, event);
  items.forEach(a.enqueue);
  const gate = {entered: Promise.withResolvers(), release: Promise.withResolvers()};
  const caller = new AbortController();
  f.faults.push(gate);
  const uploading = a.flush(f.send, caller.signal);
  await gate.entered.promise;
  try {
    assert.deepEqual(await b.flush(f.send, f.signal), {...idle, accepted: 20, duplicates: 1});
    caller.abort();
    await uploading;
  } finally { gate.release.resolve(); }
  assert.deepEqual(a.status(), {...empty, pending: 1});
  assert.deepEqual(await a.flush(f.send, f.signal), {...idle, accepted: 1});
  assert.deepEqual(f.received, [items[0], ...items]);
  assert.deepEqual(b.status(), empty);
});
