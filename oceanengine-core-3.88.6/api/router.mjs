import { createHash, timingSafeEqual } from 'node:crypto';
import { request } from 'node:http';
import { isAbsolute, normalize } from 'node:path';
import { parseDailyQuery } from './ai/api-daily.mjs';
import { authorizedRoute, policyVersion, routeIdentity } from './query-policy.mjs';
import { isRetiredQueryPath, parseBody } from './gateway.mjs';
import { tenants } from './applications.mjs';

const requestLimit = 32 * 1024;
const internalLimit = 2 * 1024 * 1024;
const publicLimit = 16 * 1024 * 1024;
const publicTimeout = 64_000;
const internalTimeout = 19_000;
const windowMs = 60_000;
const statuses = new Set([200, 400, 401, 403, 404, 405, 409, 413, 415, 422, 429, 502, 503, 504]);
const jsonContentType = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const failureBody = '{"code":-1,"error":"查询未完成"}';

class QueryError extends Error {
  constructor(status, headers = {}) {
    super('Query rejected');
    this.status = status;
    this.headers = headers;
  }
}

function requireValue(condition, status = 400) {
  if (!condition) throw new QueryError(status);
}

function reply(res, status, body = failureBody, headers = {}) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...(status === 429 && { 'Retry-After': '2' }),
    ...((status === 410 || status === 413) && { Connection: 'close' }),
    ...headers,
  });
  res.end(body);
}

async function readBytes(stream, limit, status) {
  requireValue(Number(stream.headers['content-length'] ?? 0) <= limit, status);
  const chunks = [];
  let size = 0;
  for await (const chunk of stream.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    requireValue(size <= limit, status);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

const decode = buffer => new TextDecoder('utf-8', { fatal: true }).decode(buffer);

function retryHeader(response) {
  const [value] = response.headersDistinct['retry-after'] ?? [];
  return response.headersDistinct['retry-after']?.length === 1 && /^\d{1,5}$/.test(value) ? Math.max(1, Number(value)) : 2;
}

async function fromSocket(socketPath, authorization, path, signal, input, policy) {
  let response;
  try {
    response = await new Promise((resolve, reject) => {
      const upstream = request({
        socketPath, path, signal, agent: false, maxHeaderSize: 8192,
        method: input ? 'POST' : 'GET',
        headers: {
          authorization, ...policy?.headers,
          Accept: 'application/json',
          ...(input && { 'content-type': input.contentType, 'content-length': input.body.length }),
        },
      }, resolve);
      upstream.once('error', reject);
      upstream.end(input?.body);
    });

    const status = response.statusCode;
    requireValue(statuses.has(status), 502);
    const body = await readBytes(response, input ? internalLimit : publicLimit, 502);
    const headers = status === 429 ? { 'Retry-After': String(retryHeader(response)) } : {};
    if (policy && status === 200) {
      const values = response.headersDistinct['x-oe-authorization-version'];
      requireValue(values?.length === 1 && policyVersion.test(values[0]), 502);
      requireValue(Date.now() < policy.deadline, 504);
      headers['X-OE-Authorization-Version'] = values[0];
    }
    return { status, body: body.length ? body : undefined, headers };
  } catch (error) {
    response?.destroy();
    if (signal.aborted && !error?.status && policy) throw new QueryError(504);
    throw error instanceof QueryError ? error : new QueryError(503);
  }
}

function validatePublicQuery({ suffix }) {
  try { parseDailyQuery(new URLSearchParams(suffix)); }
  catch { throw new QueryError(400); }
}

async function internalInput(req) {
  const [contentType] = req.headersDistinct['content-type'] ?? [];
  requireValue(req.headersDistinct['content-type']?.length === 1 && jsonContentType.test(contentType), 415);
  const body = await readBytes(req, requestLimit, 413);
  // Validate the same numeric and duplicate-key rules as the reporting backend.
  // Forward the original bytes so Python's numeric IDs do not pass through stringify.
  try { parseBody(decode(body)); }
  catch { throw new QueryError(400); }
  return { contentType, body };
}

export function createRouter({ sockets, hashes, candidate = false } = {}) {
  const paths = new Map(tenants.map(tenant => {
    const path = sockets?.[tenant];
    if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new TypeError('Invalid router socket');
    return [tenant, normalize(path)];
  }));
  if (!hashes || !tenants.every(t => Object.hasOwn(hashes, t))) {
    throw new TypeError('Invalid router roles');
  }
  const roles = Object.keys(hashes);
  const identities = new Map(roles.map(key => [key, routeIdentity(key)]));
  const digests = roles.map(role => hashes?.[role]);
  if (new Set(paths.values()).size !== tenants.length || new Set(digests).size !== roles.length ||
    !digests.every(value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value))) {
    throw new TypeError('Invalid router configuration');
  }
  const expected = digests.map(value => Buffer.from(value, 'hex'));
  const active = new Map();
  const recent = new Map();
  let totalActive = 0;

  function takeSlot(role) {
    const now = performance.now();
    const calls = (recent.get(role) ?? []).filter(at => now - at < windowMs);
    if (calls.length >= 360) {
      const retry = Math.ceil((calls[0] + windowMs - now) / 1000);
      throw new QueryError(429, { 'Retry-After': String(Math.max(1, retry)) });
    }
    requireValue((active.get(role) ?? 0) < 12 && totalActive < 16, 429);
    calls.push(now);
    recent.set(role, calls);
    active.set(role, (active.get(role) ?? 0) + 1);
    totalActive++;
  }

  return async function handle(req, res) {
    if (isRetiredQueryPath(req.url)) return reply(res, 410);
    const disconnected = new AbortController();
    const abort = () => { if (!res.writableEnded) disconnected.abort(); };
    res.once('close', abort);
    let slot;
    try {
      const [authorization] = req.headersDistinct.authorization ?? [];
      const bearer = req.headersDistinct.authorization?.length === 1 && /^Bearer ([!-~]{32,512})$/i.exec(authorization);
      requireValue(bearer, 401);
      const actual = createHash('sha256').update(bearer[1]).digest();
      let role;
      for (let i = 0; i < roles.length; i++) {
        if (timingSafeEqual(actual, expected[i])) role = roles[i];
      }
      requireValue(role, 401);

      let route;
      try { route = authorizedRoute(req, identities.get(role)); }
      catch (error) { throw new QueryError(error.status ?? 400, error.headers); }
      takeSlot(route.tenant);
      slot = route.tenant;
      let input;
      if (route.internal) {
        input = await internalInput(req);
      } else {
        validatePublicQuery(route);
      }
      const timeout = route.policy ? route.policy.deadline - Date.now() :
        candidate ? 102_000 : route.internal ? internalTimeout : publicTimeout;
      requireValue(timeout > 0, 504);
      const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(timeout)]);
      const result = await fromSocket(paths.get(route.tenant), authorization, req.url, signal, input, route.policy);
      return reply(res, result.status, result.body, result.headers);
    } catch (error) {
      if (error instanceof QueryError) return reply(res, error.status, undefined, error.headers);
      return reply(res, 503);
    } finally {
      res.off('close', abort);
      if (slot) {
        active.set(slot, active.get(slot) - 1);
        totalActive--;
      }
    }
  };
}
