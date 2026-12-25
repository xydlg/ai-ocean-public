import {createHmac, timingSafeEqual} from 'node:crypto';
import {createServer, request} from 'node:http';
import {homedir} from 'node:os';
import {isAbsolute, join} from 'node:path';
import {openSharedAccess} from './shared-center-access.mjs';
import {handleSharedDevice} from './shared-center-device.mjs';

const loopback = '127.0.0.1';
const deviceOrigin = 'https://center.example.invalid';
const cookieName = '__Host-ai-ocean-shared';
const maxInput = 32_768;
const maxOutput = 16 * 1024 * 1024;
const assets = new Map([['/', 'text/html'], ['/index.html', 'text/html'], ['/app.js', 'text/javascript'],
  ['/style.css', 'text/css'], ['/favicon.ico', 'image/x-icon']]);
// Only the 1.01 center's operator UI. Machine login, the legacy machine-wide account
// selection and future upstream routes require a separate decision.
const readRoutes = new Map(Object.entries({
  '/api/health': [], '/api/state': ['view', 'history'], '/api/detail': ['id', 'history'],
  '/api/history': ['id', 'before'], '/api/session': ['id', 'sessionId'],
  '/api/today-live-rooms': ['company'], '/api/today-live-room-binding': ['company', 'roomId', 'date', 'generation'],
  '/api/aweme-directory': [], '/api/managed-learning': ['id', 'company', 'accountId', 'before'],
}));
const writeRoutes = new Set(['accounts', 'anchor', 'start', 'end', 'first-day-spend', 'confirm-room', 'collect', 'mode',
  'anchor-goals', 'aweme-directory/refresh', 'ad-templates', 'ad-stage', 'ad-create', 'ad-reconcile', 'ad-cleanup',
  'managed-learning'].map(name => '/api/' + name));
const credential = /^[A-Za-z0-9_-]{43}$/u;
const csrfValue = /^[0-9a-f]{64}$/u;
const centerTag = /^"[A-Za-z0-9_-]{43}"$/u;
const expired = '邀请或会话无效，请使用持有人提供的有效邀请。';

const joinHtml = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">
<title>进入共享投放工作台</title><script src="/join.js" defer></script></head>
<body><main><h1>进入共享投放工作台</h1><p id="status" role="status">请使用持有人提供的专属邀请链接。</p>
<p><a href="/">打开已授权的工作台</a></p></main></body></html>`;
const joinJs = `'use strict';
const fragment = location.hash;
history.replaceState(null, '', '/join');
const invitation = /^#invite=([A-Za-z0-9_-]{43})$/.exec(fragment);
if (invitation) {
  const status = document.getElementById('status');
  status.textContent = '正在确认工作台访问权限…';
  fetch('/join/redeem', {method: 'POST', mode: 'same-origin', credentials: 'same-origin',
    cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify({token: invitation[1]})})
    .then(response => {
      if (!response.ok) throw new Error();
      location.replace('/');
    }).catch(() => { status.textContent = '${expired}'; });
}`;
const headers = {
  'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin', 'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'",
};

class GatewayError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const unavailable = () => new GatewayError(502, '中台响应不可用，请在工作台核对操作结果。');
function send(res, status, body, type = 'application/json', extra = {}) {
  const data = type === 'application/json' && body !== null ? JSON.stringify(body) : body;
  res.writeHead(status, {...headers, 'Content-Type': type + '; charset=utf-8', ...extra});
  res.end(data);
}

function validPort(value, zeroAllowed = false) {
  if (!/^(?:0|[1-9]\d{0,4})$/u.test(String(value)) || Number(value) > 65535 || (!zeroAllowed && Number(value) === 0)) {
    throw new Error('共享工作台端口无效');
  }
  return Number(value);
}

function sessionCookie(req) {
  const matches = (req.headers.cookie ?? '').split(';').map(pair => pair.trim())
    .filter(pair => pair.startsWith(cookieName + '='));
  if (matches.length > 1) throw new GatewayError(403, '会话 Cookie 无效');
  const value = matches[0]?.slice(cookieName.length + 1);
  return value && credential.test(value) ? value : null;
}

function resolveRoute(method, target) {
  if (method !== 'GET' && method !== 'POST') throw new GatewayError(405, '请求方法无效');
  if (target.length > 4096 || /[#\\\x00-\x20\x7f]/u.test(target)) throw new GatewayError(400, '请求地址无效');
  const split = target.indexOf('?');
  const path = split < 0 ? target : target.slice(0, split);
  const write = method === 'POST';
  const local = write ? path === '/join/redeem' : path === '/join' || path === '/join.js';
  const asset = !write && assets.get(path);
  if (!(local || asset || (write ? writeRoutes.has(path) : readRoutes.has(path)))) {
    throw new GatewayError(404, '入口不存在');
  }
  const keys = write ? path === '/api/managed-learning' ? ['id', 'company', 'accountId'] : [] : readRoutes.get(path) ?? [];
  const params = new URLSearchParams(split < 0 ? '' : target.slice(split + 1));
  if (split >= 0 && (!keys.length || !params.size) ||
      [...params.keys()].some(key => !keys.includes(key) || params.getAll(key).length !== 1)) {
    throw new GatewayError(400, '查询参数无效');
  }
  if (path === '/api/state') {
    if (params.has('view') && params.get('view') !== 'center') throw new GatewayError(400, '请选择主播中台视图');
    params.set('view', 'center');
  }
  return {path, asset, target: path + (params.size ? '?' + params.toString() : '')};
}

async function boundedBytes(stream, limit, error) {
  if (Number(stream.headers['content-length']) > limit) throw error;
  let size = 0;
  const chunks = [];
  for await (const chunk of stream.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > limit) throw error;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
async function readInput(req, limit) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' || req.headers['content-encoding']) {
    throw new GatewayError(415, '需要 JSON 请求');
  }
  const bytes = await boundedBytes(req, limit, new GatewayError(413, '请求过大'));
  let object;
  try { object = JSON.parse(bytes.toString('utf8')); } catch {}
  if (!object || typeof object !== 'object' || Array.isArray(object)) throw new GatewayError(400, '需要 JSON 对象');
  return {bytes, object};
}

function exchange(port, route, method, headers, body, signal) {
  return new Promise((resolve, reject) => {
    const call = request({hostname: loopback, port, path: route.target, method, headers, signal, agent: false,
      maxHeaderSize: 8192}, async reply => {
      try {
        const status = reply.statusCode;
        const type = reply.headers['content-type']?.split(';')[0].trim().toLowerCase();
        if (status >= 500 && status <= 599) {
          resolve({status, error: '中台暂不可用，请在工作台核对操作结果。'});
        } else if (status === 304 && route.path === '/api/state' && headers['If-None-Match'] ||
            status === 204 && route.path === '/favicon.ico') {
          resolve({status, bytes: null, tag: reply.headers.etag});
        } else {
          if (status >= 500 || status < 200 || status >= 300 && status < 400 || reply.headers['content-encoding'] ||
              type !== (status >= 400 ? 'application/json' : route.asset || 'application/json')) throw unavailable();
          const bytes = await boundedBytes(reply, route.asset ? 1024 * 1024 : maxOutput, unavailable());
          resolve({status, bytes, type, tag: reply.headers.etag});
        }
      } catch { reject(unavailable()); }
      finally { reply.destroy(); }
    });
    call.on('error', () => reject(unavailable()));
    call.end(body);
  });
}

// Raw diagnostics can originate in a local browser, SQLite, a report reader or OAuth.
// The business APIs already return operator views. Strip machine-only fields before
// even an authorized browser receives JSON, including diagnostics inside successful replies.
const privateKey = /^(?:.*(?:token|password|secret|credential|privatekey|apikey|cookie)(?:file|path|env|directory|s)?|authorization|bearer|auth(?:orization)?url|loginurl|verificationuri|devicecode|usercode|orderid|trade(?:id|no)|orderno)$/iu;
const privateText = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+\S|(?:access.?token|refresh.?token|api.?key|client.?secret|password|set-cookie|authorization|cookie|csrf|__Host-[\w-]+)["']?\s*[:=]|\b[a-z][a-z0-9+.-]{0,31}:\/\/|[?&#](?:invite|access_token|refresh_token|code|code_challenge)=/iu;
// A slash inside a business reference (e.g. campaign/opt/live) is part of the
// key the center will receive back. Only recognize these as host directories
// at the beginning of a path, including paths quoted by local diagnostics.
const privatePath = /(?:^|[\s'"“‘(（\[【{=:：,，;；])(?:~\/\.|\/(?:Users|home|private|tmp|opt|var|etc|root|usr|Volumes|Library|Applications|System)\/)/u;
const operatorErrors = new Set([
  '等待主播名下广告户的当日采集数据和有效授权',
  // Fixed readback and recovery messages emitted by closed-ad-book.
  '当前连接尚未核实关闭创建、回读、删除和丢失回执的查证能力', '当前连接尚未核实关闭创建和回读的能力',
  '创建结果待核，请按原请求核对', '测试广告创建未完成，可核对已创建对象并清理',
  '创建未完成，请核对原请求与已生成的 ID', '独立回读发现广告开启，请按新 ID 核对和清理',
  '删除尚待独立回读，父项目还需要核实子单元已清空',
]);
function operatorJson(bytes, status) {
  let value;
  const csrfByObject = new WeakMap();
  try {
    value = JSON.parse(bytes.toString('utf8'), function(key, item) {
      if (key === 'csrf') {
        if (typeof item === 'string' && csrfValue.test(item)) csrfByObject.set(this, item);
        return undefined;
      }
      if (privateKey.test(key.replace(/[-_ ]/gu, ''))) return undefined;
      if (typeof item !== 'string') return item;
      if (privateText.test(item) || privatePath.test(item)) return '［本机信息已隐藏］';
      if (item && /^(?:error|lastError)$/iu.test(key) && status < 300 && !operatorErrors.has(item)) {
        return '请在中台 Mac 上核对这项诊断';
      }
      return item;
    });
  } catch { throw unavailable(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unavailable();
  if (value.connection) {
    const {connected, sharing, pending, error} = value.connection;
    value.connection = {connected: connected === true, sharing: sharing === true, pending: pending === true,
      ...(error && {error: '请在中台 Mac 上核对模型连接'})};
  }
  if (value.directory?.errors) {
    value.directory.errors = Object.fromEntries(['orgalpha', 'orgbravo', 'directory']
      .filter(key => value.directory.errors[key]).map(key => [key, '授权目录暂不可用，请在中台 Mac 上核对']));
  }
  if (value.collector?.error) value.collector.error = '采集器暂不可用，请在中台 Mac 上核对';
  return {value, csrf: csrfByObject.get(value)};
}
const remoteCsrf = (local, session) => createHmac('sha256', local).update('operator-csrf/' + session).digest('hex');
const tagPrefix = session => '"' + createHmac('sha256', session).update('center-etag').digest('base64url').slice(0, 20) + '.';

export async function serveSharedGateway({
  directory = process.env.SHARED_CENTER_DIR ?? join(homedir(), '.local/share/ai-ocean-public/shared-center'),
  origin = process.env.SHARED_CENTER_ORIGIN ?? deviceOrigin,
  port = process.env.SHARED_CENTER_PORT ?? 4320, upstreamPort = process.env.SHARED_CENTER_UPSTREAM_PORT ?? 4318,
  now = Date.now, timeoutMs = 45_000, maxConcurrent = 12,
} = {}) {
  const site = new URL(origin);
  if (site.protocol !== 'https:' || site.origin !== origin) throw new Error('共享地址须为准确的 HTTPS Origin');
  // The public device host is reserved even when it uses the test suffix.
  const deviceHost = new URL(deviceOrigin).hostname;
  const deviceSite = site.hostname === deviceHost || site.hostname.endsWith('.' + deviceHost);
  const cookieSite = !deviceSite && (site.hostname === loopback || site.hostname === '[::1]' ||
    site.hostname.endsWith('.test') || site.hostname.endsWith('.invalid'));
  if (origin !== deviceOrigin && !cookieSite) throw new Error('共享网关仅支持生产设备入口或本地测试站点');
  port = validPort(port, port === 0);
  upstreamPort = validPort(upstreamPort);
  if (port === upstreamPort || !isAbsolute(directory) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 ||
      timeoutMs > 120_000 || !Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 64) {
    throw new Error('共享网关配置无效');
  }
  const upstreamHost = loopback + ':' + upstreamPort;
  const access = openSharedAccess(directory, {now});
  const active = new Set();
  let centerCsrf = null, closing;

  function requireSession(session) {
    if (!session || !access.authorize(session)) throw new GatewayError(401, expired);
  }

  async function handle(req, res, signal) {
    const {method} = req;
    for (const name of ['host', 'origin', 'authorization', 'sec-fetch-site', 'content-type', 'x-csrf-token', 'if-none-match', 'x-ai-ocean-history']) {
      if (req.headersDistinct[name]?.length > 1) throw new GatewayError(400, '请求头重复');
    }
    if (req.headers.host !== site.host) throw new GatewayError(403, '请求地址无效');
    if (req.url.length > 4096 || req.headers.upgrade !== undefined ||
        req.headers.connection?.split(',').some(word => !['close', 'keep-alive'].includes(word.trim().toLowerCase())) ||
        ['GET', 'OPTIONS'].includes(method) && (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0)) {
      throw new GatewayError(400, '请求格式无效');
    }
    if (req.url.startsWith('/device/')) return handleSharedDevice(req, res, signal, {access, forward});
    if (!cookieSite) throw new GatewayError(404, '入口不存在');
    const {origin: from, 'sec-fetch-site': source} = req.headers;
    if (from !== undefined && from !== origin || method === 'POST' && from !== origin) throw new GatewayError(403, '请求来源无效');
    const route = resolveRoute(method, req.url);
    if (route.path === '/join') return send(res, 200, joinHtml, 'text/html');
    if (route.path === '/join.js') return send(res, 200, joinJs, 'text/javascript');
    const landing = route.path === '/' || route.path === '/index.html';
    if (source !== undefined && source !== 'same-origin' && source !== 'none') {
      if (landing) return send(res, 303, null, 'text/html', {Location: '/join'});
      throw new GatewayError(403, '请求来源无效');
    }
    const session = sessionCookie(req);
    if (route.path === '/join/redeem') {
      let input;
      try { input = (await readInput(req, 512)).object; }
      catch { throw new GatewayError(401, expired); }
      signal.throwIfAborted();
      if (Object.keys(input).length !== 1 || typeof input.token !== 'string' || !credential.test(input.token)) {
        throw new GatewayError(401, expired);
      }
      // A bookmarked invitation may already have been consumed. Preserve the current
      // grant even if the user opened another operator's shortcut in this browser.
      if (session && access.authorize(session)) return send(res, 200, {ok: true});
      const grant = access.redeem(input.token);
      if (!grant) throw new GatewayError(401, expired);
      const cookie = cookieName + '=' + grant.session + '; Path=/; Secure; HttpOnly; SameSite=Strict; Expires=' +
        new Date(grant.expiresAt).toUTCString();
      return send(res, 200, {ok: true}, 'application/json', {'Set-Cookie': cookie});
    }
    if (landing && (!session || !access.authorize(session))) return send(res, 303, null, 'text/html', {Location: '/join'});
    return proxy(req, res, signal, session, route);
  }

  // A device transports business API calls only. Its opaque Origin and explicit
  // bearer are handled before this point and are never sent to the center.
  function forward(req, res, signal, session, target) {
    if (typeof target !== 'string' || !target.startsWith('/api/')) throw new GatewayError(404, '入口不存在');
    return proxy(req, res, signal, session, resolveRoute(req.method, target));
  }

  async function proxy(req, res, signal, session, route) {
    requireSession(session);
    const {method} = req;
    const outgoing = {Host: upstreamHost, Origin: 'http://' + upstreamHost};
    let body;
    const prefix = tagPrefix(session);
    if (method === 'POST') {
      const csrf = req.headers['x-csrf-token'];
      if (!centerCsrf || typeof csrf !== 'string' || !csrfValue.test(csrf) ||
          !timingSafeEqual(Buffer.from(csrf), Buffer.from(remoteCsrf(centerCsrf, session)))) {
        throw new GatewayError(403, '请刷新工作台后重试');
      }
      outgoing['X-CSRF-Token'] = centerCsrf;
      const input = await readInput(req, maxInput);
      if ((['/api/collect', '/api/mode'].includes(route.path) || Object.hasOwn(input.object, 'accountId')) &&
          (typeof input.object.id !== 'string' || !input.object.id)) throw new GatewayError(400, '请指定当前主播');
      body = input.bytes;
      outgoing['Content-Type'] = 'application/json';
      outgoing['Content-Length'] = body.length;
      if (req.headers['x-ai-ocean-history'] === 'visible') outgoing['X-AI-Ocean-History'] = 'visible';
      signal.throwIfAborted();
      requireSession(session); // Revocation during a slow upload must precede dispatch.
    } else if (centerCsrf && route.path === '/api/state') {
      const supplied = req.headers['if-none-match'];
      const upstream = supplied?.startsWith(prefix) ? '"' + supplied.slice(prefix.length) : null;
      if (upstream && centerTag.test(upstream)) outgoing['If-None-Match'] = upstream;
    }
    const result = await exchange(upstreamPort, route, method, outgoing, body, signal);
    signal.throwIfAborted();
    requireSession(session);
    if (result.error) return send(res, result.status, {error: result.error});
    const extra = route.path === '/api/state' && centerTag.test(result.tag) ? {ETag: prefix + result.tag.slice(1)} : {};
    if (!result.bytes) return send(res, result.status, null, route.asset || 'application/json', extra);
    if (result.type !== 'application/json') return send(res, result.status, result.bytes, result.type);
    const {value, csrf} = operatorJson(result.bytes, result.status);
    if (result.status >= 400) {
      const error = typeof value.error === 'string' && value.error.length <= 650 && /\p{Script=Han}/u.test(value.error)
        ? value.error : '中台未接受请求，请核对工作台状态。';
      return send(res, result.status, {error});
    }
    if (csrf) {
      centerCsrf = csrf;
      value.csrf = remoteCsrf(csrf, session);
    }
    return send(res, result.status, value, 'application/json', extra);
  }

  const server = createServer({requestTimeout: timeoutMs, headersTimeout: Math.min(10_000, timeoutMs),
    connectionsCheckingInterval: 1000, maxHeaderSize: 8192}, (req, res) => {
    if (active.size >= maxConcurrent) {
      res.shouldKeepAlive = false;
      return send(res, 503, {error: '网关繁忙，请稍后核对工作台'});
    }
    const controller = new AbortController();
    active.add(controller);
    const timer = setTimeout(() => {
      controller.abort();
      if (res.headersSent) return res.destroy();
      res.shouldKeepAlive = false;
      send(res, 504, {error: '请求超时，请在工作台核对操作结果。'});
    }, timeoutMs);
    res.once('close', () => {
      clearTimeout(timer);
      active.delete(controller);
      controller.abort();
    });
    handle(req, res, controller.signal).catch(error => {
      if (res.destroyed || res.headersSent) return;
      if (!req.complete) res.shouldKeepAlive = false;
      const safe = error instanceof GatewayError ? error : new GatewayError(503, '共享工作台暂不可用');
      send(res, safe.status, {error: safe.message});
    });
  });
  server.maxHeadersCount = 0; // Byte limit above; never silently discard a duplicate Host or Origin.
  server.maxConnections = maxConcurrent + 32;
  server.keepAliveTimeout = 5000;
  server.on('upgrade', (_req, socket) => socket.destroy());
  server.on('connect', (_req, socket) => socket.destroy());
  server.on('clientError', (_error, socket) => socket.destroy());
  function rejectExpectation(_req, res) {
    res.shouldKeepAlive = false;
    send(res, 417, {error: '请求格式无效'});
  }
  server.on('checkContinue', rejectExpectation);
  server.on('checkExpectation', rejectExpectation);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, loopback, () => { server.off('error', reject); resolve(); });
    });
  } catch (error) { access.close(); throw error; }
  function close() {
    if (!closing) {
      closing = new Promise(resolve => server.close(resolve)).finally(() => access.close());
      for (const controller of active) controller.abort();
      server.closeAllConnections();
    }
    return closing;
  }
  return {url: 'http://' + loopback + ':' + server.address().port, close};
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const gateway = await serveSharedGateway();
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => void gateway.close());
  } catch {
    console.error('共享网关启动失败，请核对地址、端口与私有目录。');
    process.exitCode = 1;
  }
}
