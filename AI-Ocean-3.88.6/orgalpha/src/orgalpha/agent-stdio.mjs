import {on, once} from 'node:events';
import {write} from 'node:fs';
import {Socket} from 'node:net';
import {Writable} from 'node:stream';
import {clientBuild} from './client-config.mjs';
import {isRecord, parseServerJson} from './client-validation.mjs';

const legacyVersions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const modernVersion = '2026-07-28';
const supportedVersions = [modernVersion, ...legacyVersions];
export const serverName = 'orgalpha';
const serverInfo = {name: serverName, version: clientBuild};
const capabilities = {tools: {}};
const complete = {resultType: 'complete', _meta: {'io.modelcontextprotocol/serverInfo': serverInfo}};
const cache = {ttlMs: 0, cacheScope: 'private'};
const maxBytes = 1024 * 1024;
const maxCalls = 8;
const maxBatch = 32;
const drainTimeoutMs = 500;

const messages = new Map([
  [400, '请按工具说明核对参数。'],
  [401, '设备授权无效，请核对企业甲设备配置。'],
  [403, '当前设备没有相应权限，请核对授权范围。'],
  [404, '未找到请求的对象，请核对编号。'],
  [409, '当前状态已变化，请重新读取后核对。'],
  [413, '请求内容过大，请缩小查询范围。'],
  [422, '无法处理当前请求，请核对参数和对象状态。'],
  [429, '请求过于频繁，请稍后再试。'],
  [502, '未能核实企业甲中心返回的数据，请检查连接和中心版本。'],
  [503, '企业甲服务暂不可用，请稍后再试。'],
  [504, '请求超时，请核对原请求结果。'],
]);

const failure = (id, code, message, data) => ({jsonrpc: '2.0', id, error: {code, message, data}});
const invalid = id => failure(id, -32602, '请求参数无效');
const success = (id, modern, result) => ({jsonrpc: '2.0', id, result: modern ? {...complete, ...result} : result});
const validId = id => typeof id === 'string' || Number.isSafeInteger(id);

function writer(output, signal) {
  if (output !== process.stdout || process.platform === 'win32' || output.isTTY || !(output instanceof Socket)) return output;
  // POSIX 管道写满时，已交给 process.stdout.write 的写入无法取消，会阻止子进程退出。
  return new Writable({
    highWaterMark: 1,
    write(bytes, encoding, done) {
      let offset = 0;
      function next() {
        if (signal.aborted) return done();
        write(output.fd, bytes, offset, bytes.length - offset, null, (error, count) => {
          if (signal.aborted) return done();
          if (error?.code === 'EAGAIN') return setTimeout(next, 5);
          if (error) return done(error);
          offset += count;
          if (offset < bytes.length) next();
          else done();
        });
      }
      next();
    },
  });
}

async function* frames(input, signal) {
  const bytes = Buffer.allocUnsafe(maxBytes);
  let size = 0;
  const chunks = on(input, 'data', {signal, close: ['end', 'close'], highWaterMark: 1, lowWaterMark: 1});
  for await (const [data] of chunks) {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      const length = end - start;
      if (size <= maxBytes) {
        if (size + length > maxBytes) yield null;
        else {
          chunk.copy(bytes, size, start, end);
          if (newline >= 0) yield bytes.subarray(0, size + length);
        }
      }
      size = newline < 0 ? size + length : 0;
      start = end + 1;
    }
  }
}

function protocol(tools, call, pending) {
  const names = new Set(tools.map(tool => tool.name));
  let legacyVersion, initialized = false;

  async function invoke(id, modern, name, args) {
    const controller = new AbortController();
    pending.set(id, controller);
    try {
      const value = await call(name, args, controller.signal);
      if (controller.signal.aborted) return;
      const text = JSON.stringify(value);
      const structuredContent = JSON.parse(text);
      if (!isRecord(structuredContent)) throw new TypeError();
      return success(id, modern, {content: [{type: 'text', text}], structuredContent});
    } catch (error) {
      if (controller.signal.aborted) return;
      const text = messages.get(error?.status ?? error?.statusCode) ?? '工具调用失败，请核对参数、授权及企业甲工作台状态。';
      return success(id, modern, {isError: true, content: [{type: 'text', text}]});
    } finally {
      pending.delete(id);
    }
  }

  function dispatch(request) {
    if (!isRecord(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
        'result' in request || 'error' in request) return failure(null, -32600, '无效的 JSON-RPC 请求');
    const {id, method, params = {}} = request;
    if (id === undefined) {
      if (!isRecord(params)) return;
      if (method === 'notifications/initialized' && legacyVersion) initialized = true;
      if (method === 'notifications/cancelled' && (params.reason === undefined || typeof params.reason === 'string')) {
        pending.get(params.requestId)?.abort();
      }
      return;
    }
    if (!validId(id)) return failure(null, -32600, '请求编号无效');
    if (pending.has(id)) return failure(id, -32600, '请求编号正在使用');
    if (!isRecord(params) || params._meta !== undefined && !isRecord(params._meta)) return invalid(id);

    const version = params._meta?.['io.modelcontextprotocol/protocolVersion'];
    const client = params._meta?.['io.modelcontextprotocol/clientCapabilities'];
    const modern = method === 'server/discover' || version !== undefined || client !== undefined;
    if (modern) {
      if (typeof version !== 'string' || !isRecord(client)) return invalid(id);
      if (version !== modernVersion) {
        return failure(id, -32022, '不支持该协议版本', {supported: supportedVersions, requested: version});
      }
      if (method === 'server/discover') return success(id, true, {...cache, supportedVersions, capabilities});
    } else if (method === 'initialize') {
      const {protocolVersion, clientInfo} = params;
      if (legacyVersion || !protocolVersion || typeof protocolVersion !== 'string' || !isRecord(params.capabilities) ||
          typeof clientInfo?.name !== 'string' || typeof clientInfo.version !== 'string') return invalid(id);
      legacyVersion = legacyVersions.includes(protocolVersion) ? protocolVersion : legacyVersions[0];
      return success(id, false, {protocolVersion: legacyVersion, capabilities, serverInfo});
    } else if (method === 'ping') {
      return success(id, false, {});
    }

    if (method !== 'tools/list' && method !== 'tools/call') return failure(id, -32601, '不支持该方法');
    if (!modern && !initialized) return failure(id, -32602, '请先完成初始化或提供协议元数据');
    if (method === 'tools/list') {
      if (params.cursor !== undefined) return invalid(id);
      return success(id, modern, modern ? {...cache, tools} : {tools});
    }
    const {name, arguments: args = {}} = params;
    if (!isRecord(args) || typeof name !== 'string' || params.task !== undefined) return invalid(id);
    if (!names.has(name)) return failure(id, -32602, '工具不存在，请先查询可用工具');
    if (pending.size >= maxCalls) return failure(id, 429, '并发调用已达上限，请稍后再试');
    return invoke(id, modern, name, args);
  }

  return frame => {
    if (frame === null) return failure(null, -32600, '请求超过 1 MiB');
    let request;
    try { request = parseServerJson(frame); }
    catch { return failure(null, -32700, '无法解析 UTF-8 JSON'); }
    if (!Array.isArray(request)) return dispatch(request);
    if (legacyVersion !== '2025-03-26' || !request.length || request.length > maxBatch) {
      return failure(null, -32600, '批量请求无效');
    }
    return Promise.all(request.map(dispatch)).then(items => {
      const replies = items.filter(Boolean);
      if (replies.length) return replies;
    });
  };
}

export async function serveStdio({tools, call, input = process.stdin, output = process.stdout, signal}) {
  if (signal?.aborted || input.readableEnded || input.destroyed || !output.writable) return;
  const pending = new Map();
  const replies = new Set();
  const handle = protocol(tools, call, pending);
  const shutdown = new AbortController();
  const closed = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
  const sink = writer(output, closed);
  const stop = () => shutdown.abort();
  let drainTimeout;
  const end = () => { drainTimeout ??= setTimeout(stop, drainTimeoutMs); };
  function cancel() {
    for (const controller of pending.values()) controller.abort();
  }
  input.once('end', end).once('close', end);
  sink.on('error', stop).on('close', stop).on('finish', stop);

  function send(response) {
    if (response && !closed.aborted) sink.write(JSON.stringify(response) + '\n');
  }

  try {
    for await (const frame of frames(input, closed)) {
      if (closed.aborted) break;
      const reply = handle(frame);
      if (reply instanceof Promise) {
        const sent = reply.then(send).catch(stop);
        replies.add(sent);
        sent.finally(() => replies.delete(sent));
      } else send(reply);
      if (sink.writableNeedDrain) await once(sink, 'drain', {signal: closed});
    }
    if (replies.size && !closed.aborted) await Promise.race([Promise.all(replies), once(closed, 'abort')]);
    if (sink.writableNeedDrain) await once(sink, 'drain', {signal: closed});
  } catch (error) {
    if (!closed.aborted) throw error;
  } finally {
    stop();
    clearTimeout(drainTimeout);
    input.off('end', end).off('close', end);
    input.pause();
    cancel();
    sink.off('error', stop).off('close', stop).off('finish', stop);
  }
}
