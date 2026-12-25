import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {PassThrough} from 'node:stream';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {serveStdio} from '../src/orgbravo/agent-stdio.mjs';
import {clientBuild} from '../src/orgbravo/client-config.mjs';

const inputSchema = {type: 'object', required: ['text'], properties: {text: {type: 'string'}}};
const tools = [
  {name: 'sha256', description: '计算文本的 SHA-256', inputSchema},
  {name: 'parse_json', description: '解析 JSON 文本', inputSchema},
];
const service = `
  import {createHash} from 'node:crypto';
  import {serveStdio} from ${JSON.stringify(import.meta.resolve('../src/orgbravo/agent-stdio.mjs'))};
  const controller = new AbortController();
  process.once('SIGTERM', () => controller.abort());
  await serveStdio({
    signal: controller.signal,
    tools: ${JSON.stringify(tools)},
    async call(name, {text}) {
      if (name === 'parse_json') return {value: JSON.parse(text)};
      return {digest: createHash('sha256').update(text).digest('hex')};
    }
  });
`;
const request = (id, method, params) => ({jsonrpc: '2.0', id, method, params});
const initialize = version => request(0, 'initialize', {
  protocolVersion: version, capabilities: {}, clientInfo: {name: 'stdio-test', version: '1.0'},
});
const ready = request(undefined, 'notifications/initialized');
const cancel = requestId => request(undefined, 'notifications/cancelled', {requestId});
const meta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
};
const line = value => JSON.stringify(value) + '\n';

function run(...requests) {
  const input = requests.map(line).join('');
  const {status, stderr, stdout, error} = spawnSync(process.execPath, ['--input-type=module', '-e', service],
    {input, env: {}, encoding: 'utf8', timeout: 5000});
  assert.ifError(error);
  assert.equal(status, 0, stderr);
  assert.equal(stderr, '');
  assert.ok(stdout.endsWith('\n'));
  return stdout.slice(0, -1).split('\n').map(value => JSON.parse(value));
}

test('真实进程协商三个握手版本和未知版本，标准输出只包含协议响应', () => {
  const text = '企业乙\n逐行处理 📈';
  const result = {digest: createHash('sha256').update(text).digest('hex')};
  for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2099-01-01']) {
    const replies = run(initialize(version), ready, request('1', 'ping'), request(2, 'tools/list'),
      request(3, 'tools/call', {name: 'sha256', arguments: {text}}));
    assert.deepEqual(replies.map(row => row.id), [0, '1', 2, 3]);
    assert.equal(replies[0].result.protocolVersion, version === '2099-01-01' ? '2025-11-25' : version);
    assert.deepEqual(replies[0].result.capabilities, {tools: {}});
    assert.deepEqual(replies[0].result.serverInfo, {name: 'orgbravo', version: clientBuild});
    assert.deepEqual(replies[1], {jsonrpc: '2.0', id: '1', result: {}});
    assert.deepEqual(replies[2].result, {tools});
    assert.deepEqual(replies[3].result, {content: [{type: 'text', text: JSON.stringify(result)}], structuredContent: result});
  }
});

test('按请求元数据独立调用和发现，返回版本、缓存范围及可重试的版本错误', () => {
  const replies = run(
    request(1, 'tools/call', {_meta: meta, name: 'parse_json', arguments: {text: '[1,2]'}}),
    request(2, 'server/discover', {_meta: meta}), request(3, 'tools/list', {_meta: meta}),
    request(4, 'server/discover', {_meta: {...meta, 'io.modelcontextprotocol/protocolVersion': '2099-01-01'}}),
    request(5, 'server/discover'), request(6, 'tools/list'));
  assert.deepEqual(replies.map(row => row.id), [1, 2, 3, 4, 5, 6]);
  for (const {result} of replies.slice(0, 3)) {
    assert.equal(result.resultType, 'complete');
    assert.deepEqual(result._meta['io.modelcontextprotocol/serverInfo'], {name: 'orgbravo', version: clientBuild});
  }
  assert.deepEqual(replies[0].result.structuredContent, {value: [1, 2]});
  assert.deepEqual(replies[1].result.capabilities, {tools: {}});
  assert.deepEqual(replies[1].result.supportedVersions, ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26']);
  assert.deepEqual(replies[2].result.tools, tools);
  for (const {result} of replies.slice(1, 3)) {
    assert.equal(result.cacheScope, 'private');
    assert.equal(result.ttlMs, 0);
  }
  assert.deepEqual(replies.slice(3).map(row => row.error.code), [-32022, -32602, -32602]);
  assert.deepEqual(replies[3].error.data, {supported: replies[1].result.supportedVersions, requested: '2099-01-01'});
});

test('仅 2025-03-26 接收批量消息，批内通知不占响应位置', () => {
  const batch = [request(1, 'ping'), cancel(9), request(2, 'tools/call', {name: 'parse_json', arguments: {text: '42'}})];
  const replies = run(initialize('2025-03-26'), ready, [cancel(9)], batch);
  assert.equal(replies.length, 2);
  assert.deepEqual(replies[1].map(reply => reply.id), [1, 2]);
  assert.deepEqual(replies[1][1].result.structuredContent, {value: 42});
  assert.equal(run(initialize('2025-06-18'), ready, batch)[1].error.code, -32600);
});

test('无效请求、未知方法、伪造通知和业务异常分别处理，错误不回显输入或堆栈', () => {
  const replies = run(ready, request(1, 'tools/list'), initialize('2025-11-25'), request(2, 'tools/list'), ready,
    request(undefined, 'unknown'), request(undefined, 'tools/call', {name: 'parse_json'}),
    request(null, 'ping'), request(3, 'resources/list'), request(4, 'tools/list', {cursor: 'invalid'}),
    request(5, 'tools/call', {name: '__proto__'}), request(6, 'tools/call', {name: 'sha256', arguments: []}),
    request(7, 'tools/call', {name: 'parse_json', arguments: {text: 'confidential-input'}}), request(8, 'ping'));
  assert.deepEqual(replies.map(row => row.id), [1, 0, 2, null, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(replies.filter(row => row.error).map(row => row.error.code),
    [-32602, -32602, -32600, -32601, -32602, -32602, -32602]);
  assert.equal(replies[8].result.isError, true);
  assert.match(replies[8].result.content[0].text, /请核对/u);
  assert.doesNotMatch(JSON.stringify(replies), /confidential|SyntaxError|stack|file:\/\//u);
  assert.deepEqual(replies.at(-1).result, {});
});

const clock = {name: 'clock', description: '指定延时后读取 Unix 时间戳',
  inputSchema: {type: 'object', properties: {ms: {type: 'integer', minimum: 0}}}};
const readClock = (id, ms) => request(id, 'tools/call', {name: 'clock', arguments: {ms}, _meta: meta});

function session(t) {
  const input = new PassThrough(), output = new PassThrough();
  const controller = new AbortController(), signals = [];
  const stopped = serveStdio({input, output, signal: controller.signal, tools: [clock], async call(name, {ms}, signal) {
    signals.push(signal);
    await delay(ms, undefined, {signal});
    return {now: Date.now()};
  }});
  t.after(async () => {
    controller.abort();
    await stopped;
    input.destroy();
    output.destroy();
  });
  return {input, output, controller, signals, stopped};
}

test('跨块 UTF-8、CRLF、重复字段、无效字节、超长未换行输入及后续恢复', {timeout: 5000}, async t => {
  const {input, output, stopped} = session(t);
  const replies = createInterface({input: output})[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await replies.next()).value);
  const ping = Buffer.from(line(request('中文', 'ping')).replace('\n', '\r\n'));
  const index = ping.indexOf('中') + 1;
  input.write(ping.subarray(0, index));
  input.write(ping.subarray(index));
  assert.equal((await next()).id, '中文');
  input.write('{"jsonrpc":"2.0","id":1,"id":2,"method":"ping"}\n{\n');
  input.write(Buffer.from([34, 255, 34, 10]));
  for (let i = 0; i < 3; i++) assert.equal((await next()).error.code, -32700);
  input.write('测'.repeat(350_000));
  assert.equal((await next()).error.code, -32600);
  input.end(line(request(9, 'ping')) + line(request(10, 'ping')));
  assert.deepEqual(await next(), {jsonrpc: '2.0', id: 10, result: {}});
  await stopped;
  await replies.return();
});

test('并发占满仍能响应 ping，按原类型取消，释放后继续调用，EOF 清理其余调用', {timeout: 5000}, async t => {
  const {input, output, signals, stopped} = session(t);
  const replies = createInterface({input: output})[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await replies.next()).value);
  const ids = [0, '0', 1, 2, 3, 4, 5, 6];
  input.write([...ids.map(id => readClock(id, 60_000)), readClock(1, 1), readClock(7, 1),
    cancel('0'), request(8, 'ping')].map(line).join(''));
  assert.equal((await next()).error.code, -32600);
  assert.equal((await next()).error.code, 429);
  assert.deepEqual(await next(), {jsonrpc: '2.0', id: 8, result: {}});
  assert.equal(signals.length, 8);
  assert.equal(signals[0].aborted, false);
  assert.equal(signals[1].aborted, true);
  input.write(line(readClock(9, 1)));
  const reply = await next();
  assert.equal(reply.id, 9);
  assert.ok(Number.isSafeInteger(reply.result.structuredContent.now));
  input.end();
  await stopped;
  assert.ok(signals.slice(0, 8).every(signal => signal.aborted));
  output.end();
  assert.ok((await replies.next()).done);
});

test('输出阻塞时中止、关闭输出或结束输入，撤销调用并移除监听器', {timeout: 5000}, async t => {
  for (const reason of ['abort', 'close', 'eof']) {
    const {input, output, controller, signals, stopped} = session(t);
    const readable = once(output, 'readable');
    input.write(line(readClock(0, 60_000)) + line(request('x'.repeat(150_000), 'ping')));
    await readable;
    assert.ok(output.writableNeedDrain);
    if (reason === 'abort') controller.abort();
    else if (reason === 'eof') input.end();
    else output.destroy();
    await stopped;
    assert.equal(signals[0].aborted, true);
    assert.equal(input.listenerCount('data'), 0);
    assert.equal(input.listenerCount('end'), 0);
    assert.equal(input.listenerCount('close'), 0);
    assert.equal(output.listenerCount('drain'), 0);
    assert.equal(output.listenerCount('error'), 0);
  }
});

test('真实管道写满时允许慢读，读端断开、EOF 和终止信号均可正常退出', {timeout: 15000}, async () => {
  const id = 'x'.repeat(960_000);
  for (const mode of ['slow', 'close', 'eof', 'signal']) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', service],
      {env: {}, timeout: 3000, killSignal: 'SIGKILL'});
    const closed = once(child, 'close');
    let stderr = '';
    child.stderr.on('data', part => { stderr += part; });
    child.stdin.write(line(request(id, 'ping')));
    await once(child.stdout, 'readable');
    if (mode === 'signal') child.kill('SIGTERM');
    if (mode === 'close') child.stdout.destroy();
    if (mode === 'eof') child.stdin.end();
    if (mode === 'slow') {
      await delay(30);
      const reader = createInterface({input: child.stdout});
      const [reply] = await once(reader, 'line');
      assert.deepEqual(JSON.parse(reply), {jsonrpc: '2.0', id, result: {}});
      child.stdin.end();
    }
    assert.deepEqual(await closed, [0, null], mode + stderr);
    assert.equal(stderr, '');
  }
});
