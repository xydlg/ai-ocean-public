const clientHeader = 'x-ai-ocean-client';
const clientName = 'desktop-v1';
const allowedHeaders = new Set(['accept', 'authorization', 'content-type', 'if-none-match',
  'x-ai-ocean-history', 'x-csrf-token', clientHeader]);
const credential = /^[A-Za-z0-9_-]{43}$/u;
const invalidSession = '邀请或会话无效，请使用持有人提供的有效邀请。';
const inviteLimit = 512;

function errorReply(req, res, status, message) {
  if (!req.complete) res.shouldKeepAlive = false;
  res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
  res.end(JSON.stringify({error: message}));
}

// Match the raw path before any URL decoding or normalization. The existing
// gateway decides the permitted business paths, methods and query parameters.
function isBusinessTarget(target) {
  const query = target.indexOf('?');
  const path = query === -1 ? target : target.slice(0, query);
  return /^\/device\/api\/[a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)*$/u.test(path);
}

function preflight(req, res, redeem) {
  const method = req.headers['access-control-request-method'];
  const names = (req.headers['access-control-request-headers'] ?? '').toLowerCase().split(',').map(name => name.trim());
  if (!(method === 'POST' || !redeem && method === 'GET') ||
      names.some(name => !allowedHeaders.has(name)) || new Set(names).size !== names.length ||
      !names.includes(clientHeader) || (!redeem && !names.includes('authorization')) ||
      req.headers.authorization !== undefined) {
    return errorReply(req, res, 403, '设备跨域请求无效');
  }
  res.writeHead(204, {'Access-Control-Allow-Methods': method, 'Access-Control-Allow-Headers': names.join(', ')});
  res.end();
}

async function redeemInvitation(req, res, signal, access) {
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/iu.test(req.headers['content-type'] ?? '') ||
      req.headers['content-encoding'] !== undefined) {
    return errorReply(req, res, 415, '需要 JSON 请求');
  }
  if (Number(req.headers['content-length']) > inviteLimit) return errorReply(req, res, 413, '请求过大');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    signal.throwIfAborted();
    size += chunk.length;
    if (size > inviteLimit) return errorReply(req, res, 413, '请求过大');
    chunks.push(chunk);
  }
  let input;
  try { input = JSON.parse(Buffer.concat(chunks, size).toString('utf8')); } catch {}
  if (!input || typeof input !== 'object' || Object.keys(input).length !== 1 ||
      typeof input.token !== 'string' || !credential.test(input.token)) {
    return errorReply(req, res, 400, '请提供有效的邀请');
  }
  signal.throwIfAborted();
  const grant = access.redeem(input.token);
  if (!grant) return errorReply(req, res, 401, invalidSession);
  res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8'});
  res.end(JSON.stringify({session: grant.session, expiresAt: grant.expiresAt}));
}

export async function handleSharedDevice(req, res, signal, {access, forward}) {
  const {method, headers, headersDistinct, url} = req;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Vary', method === 'OPTIONS' ? 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers' : 'Origin');
  // Local files and other opaque contexts share this serialized origin. Only
  // the invitation or bearer proves the operator's authority.
  if (headersDistinct.origin?.length !== 1 || headers.origin !== 'null') {
    return errorReply(req, res, 403, '请求来源无效');
  }
  res.setHeader('Access-Control-Allow-Origin', 'null');
  res.setHeader('Access-Control-Expose-Headers', 'ETag');
  if (Object.values(headersDistinct).some(values => values.length !== 1)) return errorReply(req, res, 400, '请求头重复');
  if (headers.cookie !== undefined) return errorReply(req, res, 403, '设备请求不能携带 Cookie');
  if (url.length > 4096 || /[#\\\x00-\x20\x7f]|%(?![a-f0-9]{2})/iu.test(url)) return errorReply(req, res, 400, '请求地址无效');
  const redeem = url === '/device/redeem';
  if (!redeem && !isBusinessTarget(url)) return errorReply(req, res, 404, '设备入口不存在');
  if (method !== 'POST' && (headers['transfer-encoding'] !== undefined || Number(headers['content-length']) > 0)) {
    return errorReply(req, res, 400, '请求格式无效');
  }
  if (method === 'OPTIONS') return preflight(req, res, redeem);
  if (!(method === 'POST' || !redeem && method === 'GET')) return errorReply(req, res, 405, '请求方法无效');
  if (headers[clientHeader] !== clientName) return errorReply(req, res, 403, '设备标识无效');
  signal.throwIfAborted();
  if (redeem) {
    if (headers.authorization !== undefined) return errorReply(req, res, 400, '兑换请求不能携带会话');
    return redeemInvitation(req, res, signal, access);
  }
  const session = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(headers.authorization ?? '')?.[1];
  if (!session || !access.authorize(session)) return errorReply(req, res, 401, invalidSession);
  await forward(req, res, signal, session, url.slice('/device'.length));
}
