import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import test from 'node:test';
import {demoAccounts, demoAnchorLabels, startDemoSources} from '../scripts/orgbravo-demo-data.mjs';
import {createAgentClient} from '../src/orgbravo/agent-client.mjs';
import {centerConnection} from '../src/orgbravo/client-config.mjs';
import {startCenter} from '../src/orgbravo/server.mjs';

const accounts = demoAccounts.map(row => row.accountId);
const roomId = demoAccounts[0].host.roomId;
const accountIds = demoAccounts.filter(row => row.host.roomId === roomId).map(row => row.accountId);
const empty = {pending: 0, blocked: 0, lastError: null};
const start = Date.parse('2026-12-01T09:00:00+08:00');

function fields(at, reason) {
  return {id: randomUUID(), roomId, accountIds, at, model: 'demo', action: 'hold', reason,
    targetCostFen: 3000, targetOrders: 10, expectedOrders: 0};
}

async function fixture(t, now) {
  const resources = new AsyncDisposableStack();
  t.after(() => resources.disposeAsync());
  const root = await realpath(await mkdtemp(join(tmpdir(), 'td-agent-receipts-')));
  resources.defer(() => rm(root, {recursive: true, force: true}));
  const source = await startDemoSources({now, standalone: true, openedAt: now() - 15 * 60_000});
  resources.defer(source.close);
  const token = randomUUID();
  const devices = [{id: 'admin', tokenHash: createHash('sha256').update(token).digest('hex'),
    accountIds: accounts, controlAccountIds: [], expiresAt: now() + 86_400_000}];
  let service;
  resources.defer(() => service?.close());
  async function open(port) {
    service = await startCenter({directory: join(root, 'center'), host: '127.0.0.1', port, now, devices,
      ocean: source.ocean, orders: source.orders, orderNames: demoAnchorLabels, anchorLabels: demoAnchorLabels,
      collectionAccountIds: accounts, adminDeviceIds: ['admin'], requireManagedPolicy: true, intervalMs: 3_600_000});
    await service.center.tick();
  }
  await open(0);
  const centerUrl = service.url;
  const connection = centerConnection(centerUrl, token);
  const signal = AbortSignal.timeout(30_000);
  function client(name) {
    const agent = createAgentClient({connection, directory: join(root, name), now, lifetime: signal});
    resources.defer(agent.close);
    return agent;
  }
  const writer = client('writer');
  const rows = async () => (await writer.request({action: 'agentOverview'}, signal)).rows;
  return {writer, client, signal, rows, mcp: () => startMcp(resources, root, centerUrl, token),
    disconnect: () => service.close(), reconnect: () => open(Number(connection.url.port))};
}

async function startMcp(resources, root, centerUrl, token) {
  const home = await mkdtemp(join(root, 'mcp-'));
  const config = join(home, 'client.json');
  await writeFile(config, JSON.stringify({centerUrl, token}), {mode: 0o600});
  const script = join(import.meta.dirname, '../scripts/orgbravo-mcp.mjs');
  const child = spawn(process.execPath, [script, '--config', config], {
    cwd: home, env: {HOME: home, TMPDIR: home}, timeout: 20_000, killSignal: 'SIGKILL',
  });
  const closed = once(child, 'close');
  const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', part => { stderr += part; });
  resources.defer(async () => {
    child.stdin.end();
    assert.deepEqual(await closed, [0, null], stderr);
  });
  const _meta = {'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}};
  return async (name, inputs) => {
    const requests = inputs.map(args => ({jsonrpc: '2.0', id: randomUUID(), method: 'tools/call',
      params: {_meta, name, arguments: args}}));
    child.stdin.write(requests.map(request => JSON.stringify(request) + '\n').join(''));
    const replies = new Map();
    for (let i = 0; i < requests.length; i++) {
      const {value, done} = await lines.next();
      assert.ok(!done, name + ' ' + stderr);
      const {jsonrpc, id, result, error} = JSON.parse(value);
      assert.equal(jsonrpc, '2.0');
      assert.equal(error, undefined);
      assert.ok(!result.isError, result.content[0].text);
      assert.deepEqual(result.structuredContent, JSON.parse(result.content[0].text));
      replies.set(id, result.structuredContent);
    }
    return requests.map(({id}) => replies.get(id));
  };
}

for (const [label, change] of [['判断理由', {reason: '改为等待下一轮同期数据。'}], ['预期单量', {expectedOrders: 1}]]) {
  test('同一身份更换目录，离线修改' + label + '后不能沿用原判断回执', async t => {
    let at = start;
    const {client, writer, signal, rows, disconnect, reconnect} = await fixture(t, () => at);
    const original = {...fields(at, '维持当前投放。'), kind: 'decision', source: 'mcp'};
    const first = client('original');
    const receipt = await first.submit(original, signal);
    assert.partialDeepStrictEqual(receipt, {id: original.id, accepted: true, duplicate: false});
    const conflict = {...original, ...change};
    await disconnect();
    assert.partialDeepStrictEqual(await writer.submit(conflict, signal),
      {id: original.id, accepted: false, queue: {pending: 1, blocked: 0}});
    await reconnect();
    const {row} = await writer.request({action: 'agentResult', id: original.id}, signal);
    assert.partialDeepStrictEqual(row, {...original, receivedAt: receipt.receivedAt});
    await assert.rejects(writer.submit(conflict, signal), {status: 409});
    at += 30_000;
    await writer.flush(signal);
    assert.partialDeepStrictEqual(writer.status(), {pending: 0, blocked: 1});
    assert.match(writer.status().lastError, /409/u);
    await assert.rejects(writer.submit(conflict, signal), {status: 409});
    assert.deepEqual(await first.submit({...original, accountIds: accountIds.toReversed()}, signal),
      {...receipt, duplicate: true});
    assert.deepEqual(await rows(), [row]);
  });
}

test('MCP 并发提交不同判断时，按请求号逐条匹配中心事件号和接收时间', async t => {
  const team = await fixture(t, Date.now);
  const call = await team.mcp();
  const inputs = [fields(Date.now(), '主投户消耗稳定。'), fields(Date.now(), '协投户消耗仍需观察。')];
  const receipts = await call('submit_decision', inputs);
  const rows = await team.rows();
  assert.deepEqual(rows.map(row => row.id).sort(), inputs.map(item => item.id).sort());
  for (const [index, input] of inputs.entries()) {
    const row = rows.find(item => item.id === input.id);
    assert.partialDeepStrictEqual(row, {...input, kind: 'decision', source: 'mcp'});
    assert.ok(Number.isSafeInteger(row.receivedAt));
    assert.partialDeepStrictEqual(receipts[index], {id: input.id, accepted: true, duplicate: false, receivedAt: row.receivedAt});
  }
  assert.deepEqual(await call('get_upload_status', [{}]), [empty]);
});

test('断线后原判断仍在退避，先提交的同场复盘随判断补传，重放复用原回执', async t => {
  let at = start;
  const {writer, signal, rows, disconnect, reconnect} = await fixture(t, () => at);
  const decision = {...fields(at, '继续观察整场同期成本。'), kind: 'decision', source: 'mcp'};
  await disconnect();
  assert.partialDeepStrictEqual(await writer.submit(decision, signal),
    {id: decision.id, accepted: false, queue: {pending: 1, blocked: 0}});
  await reconnect();
  at += 1000;
  await writer.flush(signal);
  assert.deepEqual(await rows(), []);
  assert.partialDeepStrictEqual(writer.status(), {pending: 1, blocked: 0});
  const review = {...fields(at, '原判断仍需更多实单验证。'), kind: 'review', source: 'mcp', referenceId: decision.id};
  const reply = await writer.submit(review, signal);
  const current = await rows();
  const saved = current.find(row => row.id === review.id);
  assert.partialDeepStrictEqual(reply, {id: review.id, accepted: !!saved});
  if (saved) assert.equal(reply.receivedAt, saved.receivedAt);
  assert.partialDeepStrictEqual(writer.status(), {pending: 2 - current.length, blocked: 0});
  at += 30_000;
  await writer.flush(signal);
  assert.deepEqual(writer.status(), empty);
  const uploaded = await rows();
  assert.deepEqual(uploaded.map(row => row.id), [review.id, decision.id]);
  assert.partialDeepStrictEqual(uploaded[0], review);
  assert.partialDeepStrictEqual(uploaded[1], decision);
  assert.partialDeepStrictEqual(await writer.submit(review, signal),
    {id: review.id, accepted: true, duplicate: true, receivedAt: uploaded[0].receivedAt});
  assert.deepEqual(await rows(), uploaded);
});

test('复盘引用从未提交的判断时，中心拒收，不能当作等待补传', async t => {
  let at = start;
  const {writer, signal, rows} = await fixture(t, () => at);
  const review = {...fields(at, '复核原判断。'), kind: 'review', referenceId: randomUUID()};
  await assert.rejects(writer.submit(review, signal), {status: 409});
  at += 30_000;
  await writer.flush(signal);
  assert.partialDeepStrictEqual(writer.status(), {pending: 0, blocked: 1});
  assert.match(writer.status().lastError, /409/u);
  assert.deepEqual(await rows(), []);
});
