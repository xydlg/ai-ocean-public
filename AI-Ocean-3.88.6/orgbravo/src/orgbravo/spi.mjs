import {
  authenticateEvent, challengeValue, configureTasks, maxBodyBytes, parseSpiJson,
  spiPath, SpiRequestError, orgbravoAppId,
} from './spi-protocol.mjs';
import {createSpiStore} from './spi-store.mjs';

const debounceMs = 40;
const maintenanceMs = 60_000;
const utf8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});

function send(res, status, message, challenge) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(status === 405 ? {Allow: 'GET, POST'} : {}),
    ...(status === 413 ? {Connection: 'close'} : {}),
  });
  res.end(JSON.stringify({BaseResp: {StatusCode: status, StatusMessage: message}, challenge}));
}

async function readBody(req) {
  const tooLarge = () => new SpiRequestError(413, '订阅消息超过大小上限');
  if (Number(req.headers['content-length']) > maxBodyBytes) {
    req.resume();
    throw tooLarge();
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      req.resume();
      throw tooLarge();
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function createSpi({db, appId, tasks, now, invalidate}) {
  if (appId !== orgbravoAppId || typeof now !== 'function' || typeof invalidate !== 'function') {
    throw new TypeError('企业乙订阅服务配置无效');
  }
  const byId = configureTasks(tasks);
  const store = createSpiStore(db);
  let nextMaintenanceAt = now();
  let lastErrorAt = null;
  let timer;
  let timerAt = null;
  let active;
  let closed = false;
  let closedHealth;

  function arm(at) {
    if (closed || timerAt !== null && timerAt <= at) return;
    clearTimeout(timer);
    timerAt = at;
    timer = setTimeout(() => {
      timerAt = null;
      runDrain(false).catch(() => {});
    }, Math.max(0, at - now()));
    timer.unref();
  }

  function runDrain(includeFresh) {
    if (active) return active;
    if (closed) return Promise.resolve({processed: 0, failed: 0});
    clearTimeout(timer);
    timerAt = null;
    active = Promise.resolve().then(() => {
      if (closed) return {processed: 0, failed: 0};
      const at = now();
      try {
        const clean = at >= nextMaintenanceAt;
        const result = store.dispatch(at, byId, invalidate, includeFresh, debounceMs, clean);
        if (clean) nextMaintenanceAt = at + maintenanceMs;
        if (result.failed) lastErrorAt = at;
        arm(Math.min(nextMaintenanceAt, store.nextAt(at) ?? nextMaintenanceAt));
        return result;
      } catch (error) {
        lastErrorAt = at;
        arm(at + 1000);
        throw error;
      }
    }).finally(() => {
      active = undefined;
    });
    return active;
  }

  async function handle(req, res) {
    try {
      const [pathname, query = ''] = req.url.split(/\?(.*)/su);
      if (pathname !== spiPath) throw new SpiRequestError(404, '订阅回调地址无效');
      if (closed) throw new SpiRequestError(503, '订阅服务已关闭');
      if (req.method !== 'GET' && req.method !== 'POST') throw new SpiRequestError(405, '订阅回调请求方式无效');

      const params = new URLSearchParams(query);
      const queryEvents = params.getAll('event');
      const challenges = params.getAll('challenge');
      if (req.method === 'GET' || queryEvents.length || challenges.length) {
        if (queryEvents.length !== 1 || queryEvents[0] !== 'verify_webhook' || challenges.length !== 1) {
          throw new SpiRequestError(400, '地址验证请求无效');
        }
        const challenge = challengeValue(challenges[0], true);
        req.resume();
        return send(res, 200, 'ok', challenge);
      }

      const mediaType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
      if (mediaType !== 'application/json') throw new SpiRequestError(415, '订阅回调须使用 JSON');
      const raw = await readBody(req);
      if (closed) throw new SpiRequestError(503, '订阅服务已关闭');
      let json;
      try {
        json = utf8.decode(raw);
      } catch {
        throw new SpiRequestError(400, '订阅消息编码无效');
      }
      const message = parseSpiJson(json);
      if (message.event === 'verify_webhook') return send(res, 200, 'ok', challengeValue(message.challenge, false));

      const at = now();
      const signatures = req.headersDistinct['x-open-signature'] ?? [];
      const event = authenticateEvent(message, raw, signatures, appId, byId, at);
      if (store.accept(event, at, debounceMs)) arm(at + debounceMs);
      return send(res, 200, 'ok');
    } catch (error) {
      req.resume();
      if (error instanceof SpiRequestError) return send(res, error.status, error.message);
      lastErrorAt = now();
      return send(res, 503, '订阅消息暂未处理，请重试');
    }
  }

  function health() {
    if (closedHealth) return closedHealth;
    const fields = {configuredTasks: byId.size, closed, lastErrorAt};
    try {
      return {...store.health(now()), ...fields};
    } catch {
      return {pending: null, retrying: null, lastReceivedAt: null, lastCompletedAt: null, ...fields};
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    timerAt = null;
    closedHealth = health();
    for (const task of byId.values()) task.secret.fill(0);
  }

  arm(now() + debounceMs);
  return {handle, drain: () => runDrain(true), health, close};
}
