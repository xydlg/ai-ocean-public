import {createServer} from 'node:http';
import {isAbsolute} from 'node:path';
import {companies} from '../dashboard/company-accounts.mjs';
import {openSharedAccess} from '../simple/shared-center-access.mjs';
import {handleSharedDevice} from '../simple/shared-center-device.mjs';

const host = 'center.example.invalid';
const loopback = '127.0.0.1';
const redeemPath = '/device/redeem';
const apiPrefix = '/device/api/';
const maxInput = 512 * 1024;
const maxOutput = 32 * 1024 * 1024;
const maxPendingOutput = 2 * maxOutput;
const maxActive = 24;
const maxPerOperator = 8;
const minute = 60_000;
const bodyTimeout = 12_000;
const replyTimeout = 45_000;
const revoked = '邀请或会话无效，请使用持有人提供的有效邀请。';
const overviewPath = apiPrefix + 'overview';
const overviewErrors = new Map([
  [503, '场次总览暂不可用，请稍后重试。'],
  [504, '场次总览读取超时，请稍后重试。'],
  [500, '场次总览读取失败，请稍后重试。'],
]);
const overviewAccountStates = ['ready', 'failed', 'pending', 'unverified', 'denied'];
const overviewLogStatuses = new Set([200, 400, 401, 403, 409, 413, 415, 429, 499, 500, 502, 503, 504]);

const requiredFields = {
  accounts: [], access: ['company', 'accountId'], report: ['company', 'accountId'], rooms: ['company', 'accountId'],
  today: ['accounts'], 'company-today': ['company', 'accounts'], overview: ['company', 'accounts'],
  directory: ['accounts'], orders: ['queries'], session: [],
};
const optionalFields = {overview: 'priorityAccountIds', directory: 'refreshId'};
const dataHeaders = new Set(['host', 'origin', 'authorization', 'content-type', 'content-length', 'transfer-encoding',
  'x-ai-ocean-client', 'accept', 'accept-encoding', 'accept-language', 'user-agent', 'connection', 'sec-fetch-dest',
  'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-user']);
const corsHeaders = new Set(['access-control-request-method', 'access-control-request-headers']);
const jsonFormat = /^application\/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/iu;
const credentialField = /^(?:token|access.?token|refresh.?token|client.?secret|credential|api.?key|gateway.?key|authorization|password|cookie|set.?cookie|private.?key|login.?url|authorization.?url|verification.?uri|device.?code|user.?code|account.?email)$/iu;
const credentialText = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+\S{16,}|\b(?:access.?token|refresh.?token|client.?secret|password)["']?\s*[:=]/iu;
const decoder = new TextDecoder('utf-8', {fatal: true});
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
class RequestFailure extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const failure = (status, message) => new RequestFailure(status, message);
const unavailable = () => failure(502, '只读数据暂不可用，请稍后重试。');

function reply(res, status, json, length = Buffer.byteLength(json), extra = {}) {
  if (res.destroyed || res.headersSent) return;
  res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Content-Length': length,
    'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', ...extra});
  res.end(json);
}

function rejectRequest(req, res, status, error, extra) {
  if (!req.complete) res.shouldKeepAlive = false;
  const json = JSON.stringify({error});
  reply(res, status, json, Buffer.byteLength(json), extra);
}

function route(req) {
  const {method, url, headers, headersDistinct} = req;
  const preflight = method === 'OPTIONS';
  const redeem = url === redeemPath;
  const op = url?.startsWith(apiPrefix) ? url.slice(apiPrefix.length) : null;
  if (!redeem && !Object.hasOwn(requiredFields, op)) throw failure(404, '设备入口不存在。');
  if (method !== 'POST' && !preflight) throw failure(405, '请求方法无效。');
  if (headersDistinct.host?.length !== 1 || headers.host !== host || headers.origin !== 'null') {
    throw failure(403, '请求地址或来源无效。');
  }
  if (headers.cookie !== undefined) throw failure(403, '设备请求不能携带 Cookie。');
  if (headers['content-encoding'] !== undefined || !preflight && !jsonFormat.test(headers['content-type'] ?? '')) {
    throw failure(415, '需要 JSON 请求。');
  }
  if (Object.entries(headersDistinct).some(([name, values]) => values.length !== 1 ||
      !dataHeaders.has(name) && !(preflight && corsHeaders.has(name))) ||
      headers.connection?.split(',').some(word => !['close', 'keep-alive'].includes(word.trim().toLowerCase())) ||
      (headers['transfer-encoding'] !== undefined && headers['transfer-encoding'].toLowerCase() !== 'chunked')) {
    throw failure(400, '请求头无效。');
  }
  if (preflight) {
    const names = (headers['access-control-request-headers'] ?? '').toLowerCase().split(',').map(name => name.trim());
    const allowed = ['accept', 'content-type', 'x-ai-ocean-client', ...(!redeem ? ['authorization'] : [])];
    if (headers['access-control-request-method'] !== 'POST' || !names.includes('content-type') ||
        names.some(name => !allowed.includes(name))) throw failure(403, '设备跨域请求无效。');
  }
  return op;
}

async function readBody(req, signal) {
  const tooLarge = () => failure(413, '请求过大。');
  if (Number(req.headers['content-length']) > maxInput) throw tooLarge();
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    signal.throwIfAborted();
    bytes += chunk.length;
    if (bytes > maxInput) throw tooLarge();
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(decoder.decode(Buffer.concat(chunks, bytes)));
    if (isObject(body)) return body;
  } catch {}
  throw failure(400, '需要有效的 JSON 对象。');
}

function validateBody(op, body) {
  const fields = requiredFields[op], optional = optionalFields[op];
  if (fields.some(key => !Object.hasOwn(body, key)) || Object.keys(body).some(key => !fields.includes(key) && key !== optional) ||
      fields.includes('company') && typeof body.company !== 'string' ||
      fields.includes('accountId') && typeof body.accountId !== 'string' ||
      fields.includes('accounts') && (!Array.isArray(body.accounts) || body.accounts.some(account =>
        !isObject(account) || Object.keys(account).length !== 2 || typeof account.company !== 'string' || typeof account.accountId !== 'string')) ||
      Object.hasOwn(body, 'priorityAccountIds') && (!Array.isArray(body.priorityAccountIds) ||
        body.priorityAccountIds.some(accountId => typeof accountId !== 'string')) ||
      Object.hasOwn(body, 'refreshId') && typeof body.refreshId !== 'string' ||
      op === 'orders' && (!Array.isArray(body.queries) || body.queries.length > 64 || body.queries.some(query =>
        !isObject(query) || Object.keys(query).length !== 3 || typeof query.name !== 'string' || !query.name ||
        !Number.isSafeInteger(query.from) || query.to !== null && (!Number.isSafeInteger(query.to) || query.to < query.from)))) {
    throw failure(400, '读取参数无效。');
  }
}

function orderReply(value, {queries}) {
  if (!isObject(value) || !Number.isSafeInteger(value.asOf) || typeof value.partial !== 'boolean' ||
      !Array.isArray(value.rows) || value.rows.length !== queries.length) throw unavailable();
  const remaining = [...queries];
  const rows = value.rows.map(row => {
    if (!isObject(row)) throw unavailable();
    const {name, from, to, count, partial} = row;
    const index = remaining.findIndex(query => query.name === name && query.from === from && query.to === to);
    const validCount = count === null ? partial === true : Number.isSafeInteger(count) && count >= 0;
    if (index < 0 || !validCount || typeof partial !== 'boolean') throw unavailable();
    remaining.splice(index, 1);
    return {name, from, to, count, partial};
  });
  return {asOf: value.asOf, partial: value.partial, rows};
}

function encodeReply(value) {
  if (!isObject(value)) throw unavailable();
  // Do not forward credentials from an accidentally returned upstream object or diagnostic.
  const json = JSON.stringify(value, (key, item) => {
    if (credentialField.test(key) || typeof item === 'string' && credentialText.test(item)) {
      throw unavailable();
    }
    return item;
  });
  if (json?.[0] !== '{') throw unavailable();
  return json;
}

function readDeadline(op) {
  if (op === 'report') return 180_000;
  if (op === 'orders') return 125_000;
  return 90_000;
}

function operationFailure(error, op) {
  const status = error?.status;
  if (op === 'overview' && overviewErrors.has(status)) return failure(status, overviewErrors.get(status));
  if (status === 429) return failure(429, '读取频率过高，请稍后重试。');
  if (Number.isInteger(status) && status >= 400 && status < 500 && status !== 401) {
    return failure(status, '只读服务未接受请求。');
  }
  return unavailable();
}

function overviewLog(emit) {
  const buckets = new Map();
  let timer;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    const reports = [...buckets.values()];
    buckets.clear();
    for (const report of reports) {
      try { emit(report); } catch { /* Reporting must not affect the data gateway. */ }
    }
  }
  function record({company, category, started, counts}, responseStatus) {
    const status = overviewLogStatuses.has(responseStatus) ? responseStatus : Math.floor(responseStatus / 100) * 100;
    const key = `${company}/${category}/${status}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {event: 'data-overview', company, category, status, requests: 0,
        ready: 0, failed: 0, pending: 0, unverified: 0, denied: 0, maxMs: 0};
      buckets.set(key, bucket);
    }
    bucket.requests++;
    bucket.maxMs = Math.max(bucket.maxMs, Math.round(performance.now() - started));
    if (status === 200 && counts) {
      for (const state of overviewAccountStates) bucket[state] += counts[state];
    }
    timer ??= setTimeout(flush, minute).unref();
  }
  return {record, flush};
}

function overviewCounts(accounts) {
  const counts = {ready: 0, failed: 0, pending: 0, unverified: 0, denied: 0};
  if (Array.isArray(accounts)) for (const row of accounts) {
    const state = row?.status;
    if (typeof state === 'string' && Object.hasOwn(counts, state)) counts[state]++;
  }
  return counts;
}

export async function serveDataGateway({directory, port = 4321, reads, orders, logOverview} = {}) {
  if (typeof directory !== 'string' || !isAbsolute(directory) || !Number.isInteger(port) || port < 0 || port > 65_535 ||
      [reads, orders].some(service => typeof service?.handle !== 'function' || typeof service.close !== 'function')) {
    throw new Error('只读数据网关配置无效。');
  }
  const access = openSharedAccess(directory);
  const overviewJournal = typeof logOverview === 'function' ? overviewLog(logOverview) : null;
  const requests = new Set();
  const working = new Map();
  const used = new Map();
  let windowStart = performance.now(), totalUsed = 0, pendingOutput = 0, closing;

  function takeRate(operator) {
    const now = performance.now();
    if (now - windowStart >= minute) {
      windowStart = now;
      totalUsed = 0;
      used.clear();
    }
    if (operator === undefined) return ++totalUsed <= 1200;
    const count = (used.get(operator) ?? 0) + 1;
    used.set(operator, count);
    return count <= 240;
  }

  async function forward(req, res, context, session, op) {
    const {signal, terminate, deadline, overview} = context;
    const authorize = () => {
      signal.throwIfAborted();
      const grant = access.authorize(session);
      if (!grant) throw failure(401, revoked);
      return grant.id;
    };
    const operator = authorize();
    if (!takeRate(operator)) {
      if (overview) overview.category = 'rate';
      throw failure(429, '读取频率过高，请稍后重试。');
    }
    const count = working.get(operator) ?? 0;
    if (op !== 'session') {
      if (count >= maxPerOperator) {
        if (overview) overview.category = 'capacity';
        throw failure(503, '只读网关繁忙，请稍后重试。');
      }
      working.set(operator, count + 1);
    }
    const recheck = setInterval(() => {
      try { authorize(); }
      catch (error) { terminate(error instanceof RequestFailure ? error : unavailable()); }
    }, 250);
    const stopRecheck = () => clearInterval(recheck);
    let streaming = false;
    signal.addEventListener('abort', stopRecheck, {once: true});
    try {
      const body = await readBody(req, signal);
      authorize();
      validateBody(op, body);
      // Clients periodically check the data grant without starting an upstream read.
      if (op === 'session') return reply(res, 200, '{"ok":true}');
      if (overview && companies.includes(body.company)) overview.company = body.company;
      deadline(readDeadline(op));
      let value;
      try { value = await (op === 'orders' ? orders.handle(body, signal) : reads.handle(op, body, signal)); }
      catch (error) {
        if (overview && !signal.aborted) overview.category = 'source';
        throw operationFailure(error, op);
      }
      authorize();
      let json;
      if (overview) overview.category = 'response';
      try { json = encodeReply(op === 'orders' ? orderReply(value, body) : value); }
      catch { throw unavailable(); }
      const length = Buffer.byteLength(json);
      // Batch callers can retry with smaller batches, as on the collector API.
      if (length > maxOutput) throw failure(413, '只读数据响应过大。');
      if (pendingOutput + length > maxPendingOutput) {
        if (overview) overview.category = 'capacity';
        throw failure(503, '只读网关繁忙，请稍后重试。');
      }
      authorize();
      if (overview) {
        overview.category = 'read';
        overview.counts = overviewCounts(value.accounts);
      }
      pendingOutput += length;
      res.once('close', () => { pendingOutput -= length; });
      deadline(replyTimeout);
      reply(res, 200, json, length);
      streaming = true;
    } finally {
      if (!streaming) {
        stopRecheck();
        signal.removeEventListener('abort', stopRecheck);
      }
      if (op !== 'session') {
        const pending = working.get(operator) - 1;
        if (pending === 0) working.delete(operator);
        else working.set(operator, pending);
      }
    }
  }

  function handle(req, res, context) {
    const op = route(req);
    return handleSharedDevice(req, res, context.signal, {access,
      forward: (_req, _res, _signal, session) => forward(req, res, context, session, op)});
  }

  const server = createServer({headersTimeout: 8_000, requestTimeout: bodyTimeout, connectionsCheckingInterval: 1000,
    maxHeaderSize: 8192}, (req, res) => {
    const overview = overviewJournal && req.method === 'POST' && req.url === overviewPath ?
      {company: 'unknown', category: 'request', started: performance.now()} : null;
    if (overview) res.once('close', () => {
      if (overview.endedStatus) overviewJournal.record(overview, overview.endedStatus);
      else if (res.writableFinished) overviewJournal.record(overview, res.statusCode);
      else overviewJournal.record({...overview, category: 'cancelled'}, 499);
    });
    if (req.headersDistinct.host?.length === 1 && req.headers.host === host &&
        req.headersDistinct.origin?.length === 1 && req.headers.origin === 'null') {
      res.setHeader('Access-Control-Allow-Origin', 'null');
      res.setHeader('Vary', 'Origin');
    }
    if (!takeRate()) {
      if (overview) overview.category = 'rate';
      return rejectRequest(req, res, 429, '读取频率过高，请稍后重试。', {'Retry-After': '60'});
    }
    if (requests.size >= maxActive) {
      if (overview) overview.category = 'capacity';
      return rejectRequest(req, res, 503, '只读网关繁忙，请稍后重试。');
    }
    const controller = new AbortController();
    requests.add(controller);
    let timer, workDone = false, responseDone = false;
    function terminate(error) {
      clearTimeout(timer);
      if (controller.signal.aborted) return;
      if (overview) {
        overview.category = error.status === 504 ? 'timeout' : error.status === 401 ? 'cancelled' : 'response';
        overview.endedStatus = error.status;
      }
      controller.abort();
      if (res.headersSent) return res.destroy();
      res.shouldKeepAlive = false;
      rejectRequest(req, res, error.status, error.message);
    }
    function deadline(ms) {
      clearTimeout(timer);
      timer = setTimeout(() => terminate(failure(504, '只读数据请求超时。')), ms);
    }
    res.once('close', () => {
      responseDone = true;
      clearTimeout(timer);
      controller.abort();
      if (workDone) requests.delete(controller);
    });
    deadline(bodyTimeout);
    Promise.resolve().then(() => handle(req, res, {signal: controller.signal, terminate, deadline, overview})).catch(error => {
      if (controller.signal.aborted) return;
      const safe = error instanceof RequestFailure ? error : unavailable();
      rejectRequest(req, res, safe.status, safe.message, safe.status === 429 ? {'Retry-After': '60'} : undefined);
    }).finally(() => {
      workDone = true;
      if (responseDone) requests.delete(controller);
    });
  });
  server.maxHeadersCount = 0;
  server.maxConnections = maxActive + 32;
  server.keepAliveTimeout = 4_000;
  for (const event of ['upgrade', 'connect', 'clientError']) server.on(event, (_request, socket) => socket.destroy());
  function rejectExpectation(req, res) {
    res.shouldKeepAlive = false;
    rejectRequest(req, res, 417, '请求格式无效。');
  }
  server.on('checkContinue', rejectExpectation);
  server.on('checkExpectation', rejectExpectation);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, loopback, () => { server.off('error', reject); resolve(); });
    });
  } catch (error) {
    access.close();
    throw error;
  }

  function close() {
    if (!closing) {
      const drained = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      for (const controller of requests) controller.abort();
      server.closeAllConnections();
      closing = Promise.allSettled([drained, ...[reads, orders].map(service => Promise.resolve().then(() => service.close()))])
        .then(results => {
          access.close();
          overviewJournal?.flush();
          if (results.some(result => result.status === 'rejected')) throw new Error('只读网关关闭失败。');
        });
    }
    return closing;
  }
  return {url: `http://${loopback}:${server.address().port}`, close};
}

if (import.meta.main) {
  process.umask(0o077);
  let reads, orders;
  try {
    const directory = process.env.AI_OCEAN_DATA_DIR;
    if (!directory || !isAbsolute(directory)) throw new Error();
    const [{createDataReads}, {createOrderReads}] = await Promise.all([import('./reads.mjs'), import('./orders.mjs')]);
    reads = createDataReads();
    orders = createOrderReads();
    const gateway = await serveDataGateway({directory, reads, orders, logOverview: report => console.log(JSON.stringify(report))});
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void gateway.close().catch(() => {
      console.error('只读数据网关关闭失败。');
      process.exitCode = 1;
    }));
  } catch {
    await Promise.allSettled([reads, orders].map(service => Promise.resolve().then(() => service?.close())));
    console.error('只读数据网关启动失败。');
    process.exitCode = 1;
  }
}
