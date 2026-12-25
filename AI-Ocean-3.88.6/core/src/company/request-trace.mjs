import {AsyncLocalStorage} from 'node:async_hooks';
import {randomBytes} from 'node:crypto';

const context = new AsyncLocalStorage();
const header = 'x-ocean-trace';
const routes = new Set(['/api/state', '/api/managed', '/api/operation', '/api/workspace',
  '/api/modes', '/api/safety', '/read', '/write', '/control', '/status', '/preview']);

export function traceHeaders() {
  const trace = context.getStore();
  return {[header]: trace && !trace.done ? trace.traceId : randomBytes(16).toString('hex')};
}

export function activeTrace() {
  const trace = context.getStore();
  return trace && !trace.done ? trace : null;
}

export function traced(stage, tenant, build, handle) {
  const windows = new Map();
  // 桌面启动器只从标准输出接收会话和菜单协议。
  const log = stage === 'client' ? console.error : console.info;
  return (req, res) => {
    const supplied = stage === 'client' ? undefined : req.headers[header];
    const traceId = typeof supplied === 'string' && /^[a-f0-9]{32}$/u.test(supplied)
      ? supplied : randomBytes(16).toString('hex');
    const trace = {traceId, stage, tenant, build, outbound: false, done: false};
    const started = performance.now();
    trace.queuedAt = started;
    res.setHeader(header, traceId);
    const finish = () => {
      if (trace.done) return;
      trace.done = true;
      const status = res.writableFinished ? res.statusCode : 499;
      const elapsedMs = Math.round(performance.now() - started);
      if (status < 400 && elapsedMs < 5000 && req.url !== '/write' && req.url !== '/control') return;
      const errorKind = status === 499 ? 'disconnected' : status === 429 ? 'cooldown' :
        status === 504 ? 'timeout' : status >= 500 ? 'service' : status >= 400 ? 'rejected' : null;
      const route = routes.has(req.url) ? req.url : 'other';
      const bucket = route + '/' + status;
      const last = windows.get(bucket);
      if (last && started - last.at < 60_000 && status < 500 && !['/write','/control','/api/operation'].includes(route)) {
        last.count++;
        if (last.count > 4) return;
      } else {
        windows.set(bucket, {at: started, count: 1});
      }
      log(JSON.stringify({traceId, stage, tenant, build, route, status, elapsedMs,
        errorKind: trace.errorKind ?? errorKind, outbound: trace.outbound}));
    };
    res.once('finish', finish);
    res.once('close', finish);
    return context.run(trace, handle, req, res);
  };
}
