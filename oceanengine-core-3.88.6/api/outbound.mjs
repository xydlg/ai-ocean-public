import {AsyncLocalStorage} from 'node:async_hooks';
import {channel} from 'node:diagnostics_channel';
import {createHmac, randomBytes} from 'node:crypto';
import {activeTrace, traced} from './request-trace.mjs';
import {quotaHints} from './control-read.mjs';

const build = '3.88.6';
const labels = new Set(['http', 'business', 'authorization', 'directoryChange', 'cooldown', 'timeout',
  'transport', 'cancelled', 'unavailable', 'uncertain', 'capacity']);
const accountSalt = randomBytes(32);
const official = 'https://api.oceanengine.com';
const runtimeRead = channel('ai-ocean.control.read');

const reads = new AsyncLocalStorage();

export function measureRead(run) {
  if (!activeTrace()) return run();
  const read = {};
  return reads.run(read, async () => {
    try {
      return await run();
    } catch (error) {
      read.failed = true;
      throw error;
    } finally {
      read.done = true;
      read.finish?.(read);
    }
  });
}

export function businessResult(code, retryAfter) {
  const read = reads.getStore();
  if (!read || !Number.isSafeInteger(code) || code === 0) return;
  read.code = code;
  read.retryAfterMs = Number.isSafeInteger(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0;
  reportFailure('business');
}

export function upstreamHandler(tenant, service, handle) {
  return traced(service, tenant, build, handle);
}

export function reportFailure(kind) {
  const trace = activeTrace();
  if (trace && labels.has(kind)) trace.errorKind = kind;
}

function accountKey(account) {
  if (typeof account !== 'string' || !/^[1-9][0-9]{0,31}$/u.test(account)) return null;
  return createHmac('sha256', accountSalt).update(account).digest('hex').slice(0, 16);
}

function route(path) {
  return typeof path === 'string' && /^([a-z0-9_.-]{1,40}\/){2,12}$/u.test(path) ? path : 'other';
}

export function createOutboundLog(tenant, service, emit) {
  const source = randomBytes(8).toString('hex');
  let batch = [], sequence = 0, timer;
  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (!batch.length) return;
    const events = batch;
    batch = [];
    emit({type: 'oceanTraffic', source, build, tenant, service, events});
  }
  function write({at, path, account, attempt, waitMs, kind, code, retryAfterMs, headers, scope, traceId}) {
    const sent = Number.isSafeInteger(at);
    const hints = quotaHints(headers ?? {}, at ?? Date.now());
    const item = {n: ++sequence, at: sent ? at : Date.now(), path: route(path), outbound: sent,
      account: accountKey(account), waitMs: Math.max(0, Math.round(waitMs || 0)), attempt: attempt === 2 ? 2 : 1};
    if (kind || !sent) item.errorKind = labels.has(kind) ? kind : 'transport';
    if (Number.isSafeInteger(code) && code > 0 && code <= 999999) item.code = code;
    if (hints.dimension) item.dimension = hints.dimension;
    if (['global','path','account','readPath','readAccount','reportAccount','report'].includes(scope)) item.scope = scope;
    if (retryAfterMs > 0 || hints.retrySec > 0) item.retryAfterMs = Math.max(retryAfterMs || 0, hints.retrySec * 1000);
    if (item.errorKind && /^[a-f0-9]{32}$/u.test(traceId)) item.traceId = traceId;
    batch.push(item);
    if (batch.length === 20) flush();
    else timer ??= setTimeout(flush, 60_000).unref();
  }
  return {write, flush};
}

export function observeOutbound(server, tenant, service) {
  const log = createOutboundLog(tenant, service, data => console.info(JSON.stringify(data)));
  const subscriptions = [];
  const underway = new WeakMap();
  function watch(topic, receive) {
    const source = channel(topic);
    const onEvent = event => {
      try { receive(event); } catch { /* 诊断不得打断在途写入。 */ }
    };
    source.subscribe(onEvent);
    subscriptions.push(() => source.unsubscribe(onEvent));
  }
  function begin(request, target) {
    const trace = activeTrace();
    if (!target.startsWith('/open_api/') || underway.has(request)) return;
    const split = target.indexOf('?');
    const path = target.slice(10, split < 0 ? undefined : split);
    const account = split < 0 ? null : /[?&]advertiser_id=(\d+)(?:&|$)/u.exec(target)?.[1];
    if (trace) trace.outbound = true;
    underway.set(request, {read: reads.getStore(), at: Date.now(), path, account, traceId: trace?.traceId,
      waitMs: trace?.queuedAt ? performance.now() - trace.queuedAt : 0});
  }
  function complete({request, response}) {
    const item = underway.get(request);
    if (!item) return;
    underway.delete(request);
    const status = response?.statusCode;
    const hints = {};
    if (Array.isArray(response?.headers)) {
      for (let i = 0; i + 1 < response.headers.length; i += 2) {
        const key = String(response.headers[i]).toLowerCase();
        if (['retry-after','x-ratelimit-retryin','x-ratelimit-dimension'].includes(key)) hints[key] = String(response.headers[i + 1]);
      }
    }
    const kind = !status ? 'transport' : status >= 400 ? 'http' : undefined;
    const headers = Array.isArray(response?.headers) ? hints : response?.headers;
    if (!kind && item.read && !item.read.done && !item.read.finish) {
      item.read.finish = ({failed, code, retryAfterMs}) => {
        try {
          log.write({...item, headers, code, retryAfterMs, kind: code ? 'business' : failed ? 'unavailable' : undefined});
        } catch { /* 流量统计失败不得改变原请求的结果。 */ }
      };
      return;
    }
    log.write({...item, kind, headers, code: status >= 400 ? status : undefined});
  }
  if (service === 'control') {
    const read = item => {
      const trace = activeTrace();
      if (item.tenant !== tenant) return;
      if (trace && item.at) trace.outbound = true;
      log.write({...item, traceId: trace?.traceId});
    };
    runtimeRead.subscribe(read);
    subscriptions.push(() => runtimeRead.unsubscribe(read));
    watch('http.client.request.start', ({request}) => {
      if (request.host !== 'api.oceanengine.com') return;
      if (request.method === 'GET') {
        const trace = activeTrace();
        if (trace) request.once('finish', () => { trace.outbound = true; });
        return;
      }
      if (request.method !== 'POST') return;
      request.once('finish', () => begin(request, request.path));
      request.once('error', () => complete({request}));
    });
    watch('http.client.response.finish', complete);
  } else {
    watch('undici:request:bodySent', ({request}) => {
      if (request.origin === official) begin(request, request.path);
    });
    watch('undici:request:headers', complete);
    watch('undici:request:error', complete);
  }
  server.once('close', () => {
    for (const stop of subscriptions) stop();
    log.flush();
  });
}
