import {channel} from 'node:diagnostics_channel';
const outbound = channel('ai-ocean.control.read');
import {setTimeout as delay} from 'node:timers/promises';
import {createHash, createHmac} from 'node:crypto';
import {realpath, stat} from 'node:fs/promises';
import {Agent as HttpAgent, get as httpGet} from 'node:http';
import {Agent as HttpsAgent, get as httpsGet} from 'node:https';
import {createConnection} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname, isAbsolute, resolve, sep} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {validReportId} from '../observation/api-daily.mjs';
import {OceanAccessError, OceanDeadlineError, OceanGrantUnavailableError, checkReadLimit, isOceanLogPath,
  oceanPaths, oceanReadPaths} from './ocean-data.mjs';
import {createOceanThrottle, OceanRateLimitError, readLimit, readRetryDelay} from './ocean-throttle.mjs';
import {checkOceanReadQuotas, parseServerJson} from './server-config.mjs';
import {orgalphaAppId} from './spi-protocol.mjs';

export const deliverySocket = '/run/oe-core-grant-orgalpha.sock';
const officialRoot = 'https://api.oceanengine.com/open_api/';
const allow = new Set(oceanReadPaths);
const settingsPaths = new Set([oceanPaths.standard, oceanPaths.marketing, oceanPaths.parents, oceanPaths.audience]);
const amounts = new Set(['stat_cost', 'std_ad_cost_amount_td', 'cost', 'budget', 'bid', 'cpa_bid', 'deep_bid', 'deep_cpabid']);
const optionalStandardIds = new Set(['brand_name_id', 'cdp_brand_id', 'yuntu_category_id']);
const apiAccessCodes = new Set([40101, 40102, 40103, 40104, 40105]);
const rejectedGrants = new WeakMap();
const tokenDigest = token => createHash('sha256').update(token).digest('hex');
const otherAccessCodes = new Set([40107, 40113, 40115, 40118, 40119]);
const repeatWindowMs = 15 * 60_000;
let production;
const materialTopics = new Set(['STD_MATERIAL_DATA', 'MATERIAL_DATA']);
const reportTopics = new Set(['STD_BASIC_DATA', 'BASIC_DATA', ...materialTopics]);
const transportCodes = new Set(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE',
  'EAGAIN', 'EINTR', 'ENOBUFS', 'ENOMEM', 'EPERM',
  'EAI_AGAIN', 'ENOTFOUND', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOENT', 'EACCES', 'EMFILE', 'ENFILE',
  'ABORT_ERR', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_HTTP_CONTENT_LENGTH_MISMATCH', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED', 'HPE_INVALID_HEADER_TOKEN', 'HPE_INVALID_CONSTANT', 'HPE_HEADER_OVERFLOW']);
const issueKinds = new Set(['http', 'business', 'authorization', 'directoryChange', 'cooldown']);

class OceanRequestTimeout extends Error {}
class OceanTransportError extends Error {}

function quotaInterval(limit, windowMs) {
  if (limit === undefined) return 0;
  // 一个窗口容不下一整次请求时，间隔跨窗口，仍保留 30% 余量。
  const budget = Math.max(0.7, Math.floor(limit * 7 / 10));
  return Math.ceil(windowMs / budget);
}

function readThrottle(quotas) {
  const minimumIntervalsMs = {[oceanPaths.standard]: 550};
  const accountMinimumIntervalsMs = {};
  for (const [path, {qps, qpm, accountQps, accountQpm}] of Object.entries(quotas ?? {})) {
    minimumIntervalsMs[path] = Math.max(minimumIntervalsMs[path] ?? 0, quotaInterval(qps, 1000), quotaInterval(qpm, 60_000));
    const account = Math.max(quotaInterval(accountQps, 1000), quotaInterval(accountQpm, 60_000));
    if (account) accountMinimumIntervalsMs[path] = account;
  }
  const throttle = createOceanThrottle({concurrency: 6, pathIntervalMs: 220, reportIntervalMs: 450, accountIntervalMs: 650,
    repeatWindowsMs: {[oceanPaths.standard]: repeatWindowMs, [oceanPaths.report]: repeatWindowMs},
    minimumIntervalsMs, accountMinimumIntervalsMs, waitMs: 12_000, queueLimit: 128, reserveEmergency: true});
  return {...throttle, readStats: () => ({...throttle.readStats(), quotaPaths: Object.keys(quotas ?? {})})};
}

export function createOrgalphaReadThrottle(oceanReadQuotas) {
  return readThrottle(checkOceanReadQuotas(oceanReadQuotas));
}

function readAccount(query) {
  const id = query.get('advertiser_id');
  if (!validReportId(id) || query.has('advertiser_ids') || query.has('account_ids') || query.has('account_id')) return null;
  return id;
}

export class OceanApiError extends Error {
  constructor(kind, code) {
    super('巨量引擎只读接口' + (kind === 'http' ? '返回 HTTP 错误' : '返回业务错误') + '（' + code + '）');
    this.kind = kind;
    this.code = code;
  }
}

function denied(kind, code) {
  return Object.assign(new OceanAccessError('巨量引擎拒绝企业甲读取授权'), {kind, code});
}

export function isOceanReadDenied(error) {
  const code = error?.code;
  return error?.kind !== 'directoryChange' && (error instanceof OceanAccessError || code === 401 || code === 403 ||
    apiAccessCodes.has(code) || otherAccessCodes.has(code));
}

export function isTransientOceanRead(error) {
  return error instanceof OceanTransportError || error instanceof OceanRequestTimeout || error instanceof OceanDeadlineError ||
    error instanceof OceanApiError && error.kind === 'http' && (error.code === 408 || error.code >= 500);
}

function writeDiagnostics() {
  const last = new Map();
  return issue => {
    const key = JSON.stringify(issue);
    const now = Date.now();
    if (now - (last.get(key) ?? 0) < 60_000) return;
    if (last.size >= 128 && !last.has(key)) last.delete(last.keys().next().value);
    last.set(key, now);
    console.warn('企业甲巨量引擎只读请求失败 ' + key);
  };
}

export function parseOceanJson(source, path) {
  if (settingsPaths.has(path)) parseServerJson(source);
  return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(source), (key, value, context) => {
    if (typeof value !== 'number') return value;
    if (amounts.has(key) && context?.source) return context.source;
    if (!Number.isFinite(value)) throw new Error('数值超出有效范围');
    if (key === 'id' || key.endsWith('_id') || Number.isInteger(value) && !Number.isSafeInteger(value)) {
      const exact = context?.source ?? (Number.isSafeInteger(value) ? String(value) : '');
      if (path === oceanPaths.standard && exact === '-1' && optionalStandardIds.has(key)) return null;
      if (!/^\d+$/u.test(exact)) throw new Error('长整数无法精确读取');
      return exact;
    }
    return value;
  });
}

export async function socketTarget(path) {
  if (path === deliverySocket) return path;
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error('交付套接字路径无效');
  const parent = await realpath(dirname(path));
  const canonical = await realpath(path);
  const root = await realpath(tmpdir());
  const isolated = parent.startsWith(root + sep);
  const [folder, socket] = await Promise.all([stat(parent), stat(canonical)]);
  if (!isolated || dirname(canonical) !== parent || !socket.isSocket() || folder.uid !== process.getuid() ||
      (folder.mode & 0o077) !== 0) {
    throw new Error('交付套接字须位于当前用户的隔离临时目录');
  }
  return canonical;
}

export async function readBounded(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > limit) throw new Error('响应超过大小上限');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export function validOceanGrant(grant, appId, at) {
  return appId === orgalphaAppId && Number.isSafeInteger(at) && at > 0 && grant?.app_id === appId &&
    Object.keys(grant).length === 3 && typeof grant.access_token === 'string' &&
    /^[!-~]{10,1024}$/u.test(grant.access_token) && Number.isSafeInteger(grant.access_token_expires_at) &&
    grant.access_token_expires_at > at;
}

let projection;
async function readGrant(socketPath, appId, timeoutMs, deadline, preparation, trace) {
  if (socketPath !== deliverySocket || appId !== orgalphaAppId) {
    return fetchGrant(socketPath, appId, timeoutMs, deadline, preparation, trace);
  }
  checkReadLimit(deadline);
  preparation?.throwIfAborted();
  if (!projection || performance.now() >= projection.until) {
    const pending = fetchGrant(socketPath, appId, timeoutMs, AbortSignal.timeout(timeoutMs), null, trace);
    const current = {pending, until: performance.now() + 2500};
    projection = current;
    pending.then(({grant}) => {
      current.until = Math.min(current.until, performance.now() + grant.access_token_expires_at - Date.now() - 5000);
    }, () => { current.until = 0; });
  }
  const data = await projection.pending;
  checkReadLimit(deadline);
  preparation?.throwIfAborted();
  if (!validOceanGrant(data.grant, appId, Date.now())) throw new OceanGrantUnavailableError('企业甲授权已失效');
  return data;
}

async function fetchGrant(socketPath, appId, timeoutMs, deadline, preparation, trace) {
  try {
    const path = await socketTarget(socketPath);
    checkReadLimit(deadline);
    preparation?.throwIfAborted();
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(timeoutMs), ...(preparation ? [preparation] : [])]);
    const stream = createConnection({path, signal});
    const bytes = await readBounded(stream, 16_384);
    if (!bytes.length) throw new OceanGrantUnavailableError('企业甲交付授权暂时无法读取');
    parseServerJson(bytes);
    const grant = parseOceanJson(bytes, null);
    if (!validOceanGrant(grant, appId, Date.now())) throw new Error('交付授权无效');
    return {grant, path};
  } catch (error) {
    const interrupted = transportCodes.has(error?.code);
    if (interrupted) trace.transportCode = error.code;
    checkReadLimit(deadline);
    preparation?.throwIfAborted();
    if (error instanceof OceanGrantUnavailableError) throw error;
    if (interrupted) throw new OceanGrantUnavailableError('企业甲交付授权暂时无法读取');
    throw new OceanAccessError('企业甲交付授权无效、过期或无法读取');
  }
}

export function grantVersion(grant, salt) {
  const identity = ['orgalpha', grant.app_id, grant.access_token, grant.access_token_expires_at];
  const revision = createHmac('sha256', salt).update(JSON.stringify(identity)).digest('hex');
  return {revision, expiresAt: grant.access_token_expires_at};
}

export async function projectionVersion(socketPath, salt, fresh = false, signal) {
  if (fresh && socketPath === deliverySocket) projection = undefined;
  const timeout = AbortSignal.timeout(2500);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const {grant} = await (fresh ? fetchGrant : readGrant)(socketPath, orgalphaAppId, 2000, deadline, undefined, {});
  return grantVersion(grant, salt);
}

export function verifyGrantReplacement(error, lifetime) {
  const prior = rejectedGrants.get(error);
  if (!prior) return null;
  rejectedGrants.delete(error);
  const signal = AbortSignal.any([lifetime, prior.timeout]);
  if (prior.status) return prior.status(signal).then(({expiresAt, revision}) =>
    !signal.aborted && Date.now() < prior.expiry && expiresAt > prior.expiry && revision !== prior.revision, () => false);
  return readGrant(prior.socketPath, prior.appId, prior.grantTimeoutMs, signal, undefined, {}).then(({grant, path}) =>
    !signal.aborted && path === prior.path && Date.now() < prior.expiry &&
    grant.access_token_expires_at > prior.expiry && tokenDigest(grant.access_token) !== prior.digest, () => false);
}

function issueOf(error, path, topic, audience) {
  const known = error instanceof OceanAccessError || error instanceof OceanApiError || error instanceof OceanRateLimitError;
  const timeout = error instanceof OceanDeadlineError || error instanceof OceanRequestTimeout;
  const category = known ? issueKinds.has(error.kind) ? error.kind : 'authorization' : timeout ? 'timeout' : 'transport';
  return {path, category, code: known && Number.isSafeInteger(error.code) ? error.code : null, ...(topic && {topic, audience})};
}

function queryValue(value) {
  function checked(_key, item) {
    if (typeof item === 'number' && (!Number.isFinite(item) ||
        Number.isInteger(item) && !Number.isSafeInteger(item))) throw new TypeError();
    return item;
  }
  try {
    if (typeof value === 'object') return JSON.stringify(value, checked);
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return String(checked('', value));
    }
  } catch {
    throw new TypeError('巨量引擎查询参数无效，长整数 ID 须为精确十进制值');
  }
  throw new TypeError('巨量引擎查询参数无效');
}

export function createOceanTransport({socketPath, appId, root, apiTimeoutMs, grantTimeoutMs, maxResponseBytes,
  onIssue, throttle, onGrantExpiry, onTransportIssue}) {
  if (appId !== orgalphaAppId || typeof socketPath !== 'string') throw new TypeError('交付授权须使用企业甲应用和套接字');
  if (onGrantExpiry !== undefined && typeof onGrantExpiry !== 'function') throw new TypeError('授权到期通知参数无效');
  if (onTransportIssue != null && typeof onTransportIssue !== 'function') throw new TypeError('只读传输诊断参数无效');
  const base = new URL(root);
  const local = base.protocol === 'http:' && base.hostname === '127.0.0.1' && base.port &&
    base.pathname === '/open_api/' && !base.search && !base.hash && !base.username && !base.password;
  if (base.href !== officialRoot && (!local || socketPath === deliverySocket)) {
    throw new TypeError('巨量引擎请求地址超出允许范围');
  }
  const send = local ? httpGet : httpsGet;
  const agent = local ? new HttpAgent({keepAlive: true, maxSockets: 16})
    : new HttpsAgent({keepAlive: true, maxSockets: 16});

  async function perform({path, url, accountId, deadline, markStart, preparation, trace, authorize}) {
    let expiry, signal, response, outgoing, receivedAtStart;
    try {
      checkReadLimit(deadline);
      trace.stage = 'grant';
      const read = authorize ? fetchGrant : readGrant;
      const {grant, path: grantPath} = await read(socketPath, appId, grantTimeoutMs, deadline, preparation, trace);
      const token = grant.access_token;
      expiry = grant.access_token_expires_at;
      const headers = {Accept: 'application/json', 'Accept-Encoding': 'identity'};
      if (path === oceanPaths.grants) url.searchParams.set('access_token', token);
      else headers['Access-Token'] = token;
      const remaining = expiry - Date.now();
      if (remaining <= 0) throw new OceanAccessError('企业甲交付授权已过期');
      const timeout = AbortSignal.timeout(Math.min(apiTimeoutMs, remaining));
      signal = AbortSignal.any([deadline, timeout]);
      checkReadLimit(deadline);
      onGrantExpiry?.(expiry);
      checkReadLimit(signal);
      authorize?.(grant);
      const sent = markStart?.({deferUntilSent: true});
      trace.stage = 'request';
      response = await new Promise((ok, fail) => {
        outgoing = send(url, {agent, headers, signal}, ok);
        if (sent) outgoing.once('finish', sent);
        if (!local && outbound.hasSubscribers) outgoing.once('finish', () => {
          trace.at = Date.now();
          trace.waitMs = performance.now() - trace.queued;
        });
        outgoing.once('error', fail);
        outgoing.once('socket', socket => { receivedAtStart = socket.bytesRead; });
      });
      trace.stage = 'headers';
      trace.headersReceived = true;
      const {statusCode, headers: responseHeaders} = response;
      trace.responseHeaders = responseHeaders;
      if (statusCode === 401 || statusCode === 403) throw denied('http', statusCode);
      if (statusCode === 429) throw new OceanRateLimitError('http', statusCode, readRetryDelay(responseHeaders));
      if (statusCode !== 200) throw new OceanApiError('http', statusCode);
      if (responseHeaders['content-encoding'] && responseHeaders['content-encoding'] !== 'identity' ||
          Number(responseHeaders['content-length']) > maxResponseBytes) {
        throw new Error('巨量引擎响应超出允许范围');
      }
      trace.stage = 'body';
      const bytes = await readBounded(response, maxResponseBytes);
      trace.stage = 'decode';
      const envelope = parseOceanJson(bytes, path);
      trace.stage = 'validate';
      if (Date.now() >= expiry) throw new OceanAccessError('企业甲交付授权已过期');
      if (!Number.isSafeInteger(envelope?.code)) throw new Error('巨量引擎响应业务码无效');
      if (apiAccessCodes.has(envelope.code)) {
        const error = denied('business', envelope.code);
        if (envelope.code === 40102) rejectedGrants.set(error,
          {socketPath, path: grantPath, appId, grantTimeoutMs, timeout, expiry, digest: tokenDigest(token)});
        throw error;
      }
      if (envelope.code === 429 || envelope.code >= 40100 && envelope.code < 40200 && !otherAccessCodes.has(envelope.code)) {
        throw readLimit(path, accountId, envelope.code, responseHeaders);
      }
      if (envelope.code !== 0) throw new OceanApiError('business', envelope.code);
      if (!envelope.data || typeof envelope.data !== 'object' ||
          JSON.stringify(envelope.data).includes(JSON.stringify(token).slice(1, -1))) {
        throw new Error('巨量引擎响应数据无效');
      }
      return envelope.data;
    } catch (error) {
      trace.reusedSocket = outgoing?.reusedSocket === true;
      if (transportCodes.has(error?.code)) trace.transportCode = error.code;
      response?.destroy();
      if (throttle && error instanceof OceanRateLimitError && error.kind !== 'cooldown') {
        error.retryAfterMs = throttle.coolDown(error.retryAfterMs, path, accountId, error.cooldownScope, error.code);
      }
      checkReadLimit(deadline);
      if (Date.now() >= expiry) throw new OceanAccessError('企业甲交付授权已过期');
      if (error instanceof OceanAccessError || error instanceof OceanApiError || error instanceof OceanRateLimitError) throw error;
      if (signal?.aborted) throw new OceanRequestTimeout('巨量引擎只读请求超时');
      if (trace.reusedSocket && !response && error?.code === 'ECONNRESET' && Number.isSafeInteger(receivedAtStart) &&
          outgoing.socket?.bytesRead === receivedAtStart) trace.retryDeadline = signal;
      throw new OceanTransportError('巨量引擎只读响应无效或超过大小上限');
    }
  }

  return createReadQueue({base, paths: allow, throttle, onIssue, onTransportIssue, perform});
}

function createReadQueue({base, paths, throttle, onIssue, onTransportIssue, perform}) {
  async function get(path, params, deadline = AbortSignal.timeout(24_000), authorize, emergency = false) {
    if (!paths.has(path)) throw new Error('巨量引擎路径未列入只读白名单');
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new TypeError('巨量引擎查询参数无效');
    const url = new URL(path, base);
    for (const [name, value] of Object.entries(params)) {
      if (/^access[-_]token$/iu.test(name)) throw new TypeError('查询参数不能覆盖巨量引擎鉴权');
      if (value != null) url.searchParams.set(name, queryValue(value));
    }
    const accountId = readAccount(url.searchParams);
    const report = url.searchParams.get('data_topic');
    const topic = path === oceanPaths.report && reportTopics.has(report) ? report : null;
    const audience = Array.isArray(params.dimensions) && params.dimensions.includes('audience_adjustment_id');
    const supplement = path === oceanPaths.report && (audience || materialTopics.has(topic)) ||
      path === oceanPaths.reportConfig && Array.isArray(params.data_topics) && params.data_topics.length > 0 &&
      params.data_topics.every(value => materialTopics.has(value));
    let limit = deadline;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const trace = {queued: performance.now(), stage: 'queue', transportCode: null, headersReceived: false, reusedSocket: false};
      let failure;
      try {
        const run = (markStart, preparation) => perform({path, params, url: new URL(url), accountId,
          deadline: limit, markStart, preparation, trace, authorize});
        return await (throttle ? throttle.run(path, limit, run, accountId, supplement, emergency) : run());
      } catch (error) {
        failure = error;
        const {stage, transportCode, headersReceived, reusedSocket, retryDeadline} = trace;
        if (base.href === officialRoot && attempt === 1 && error.kind === 'business' && error.code === 50000) {
          await delay(300, undefined, {signal:limit});
          continue;
        }
        const retrying = !isOceanLogPath(path) && attempt === 1 && retryDeadline?.aborted === false;
        const issue = issueOf(error, path, topic, audience);
        if (issue.code === 40130 && error.cooldownScope === 'reportAccount') {
          const interval = throttle?.intervalMs?.(path, accountId);
          if (Number.isSafeInteger(interval)) issue.nextIntervalMs = interval;
        }
        onTransportIssue?.({path, topic, category: issue.category, stage, transportCode,
          headersReceived, reusedSocket, attempt, retrying});
        if (!retrying) {
          onIssue?.(issue);
          throw error;
        }
        limit = retryDeadline;
      } finally {
        if (outbound.hasSubscribers && base.href === officialRoot) {
          const issue = failure && issueOf(failure, path, topic, audience);
          outbound.publish({tenant: 'orgalpha', path, account: accountId, attempt, at: trace.at,
            waitMs: trace.waitMs ?? performance.now() - trace.queued, headers: trace.responseHeaders,
            kind: issue?.category, code: issue?.code, scope: failure?.cooldownScope, retryAfterMs: failure?.retryAfterMs});
        }
      }
    }
  }
  if (throttle?.readStats) get.readStats = throttle.readStats;
  if (throttle?.readTiming) get.readTiming = throttle.readTiming;
  return get;
}

export function createOrgalphaGet({socketPath, appId, onGrantExpiry, onTransportIssue, oceanReadQuotas}) {
  const quotas = checkOceanReadQuotas(oceanReadQuotas);
  if (production && !isDeepStrictEqual(production.quotas, quotas)) {
    throw new TypeError('同一进程内的企业甲只读接口须共用同一份配额');
  }
  const throttle = production?.throttle ?? readThrottle(quotas);
  const log = writeDiagnostics();
  const details = issue => issue.category === 'transport' || issue.category === 'timeout';
  const get = createOceanTransport({socketPath, appId, onGrantExpiry, root: officialRoot, apiTimeoutMs: 10_000,
    grantTimeoutMs: 2_000, maxResponseBytes: 8 * 1024 * 1024, throttle,
    onIssue(issue) { if (!details(issue)) log(issue); },
    onTransportIssue(issue) {
      if (details(issue)) log(issue);
      onTransportIssue?.(issue);
    }});
  production ??= {quotas, throttle};
  return get;
}

const directoryPaths = new Set([oceanPaths.identity, oceanPaths.grants, oceanPaths.enterprise,
  oceanPaths.customer, oceanPaths.advertiser]);
const corePaths = new Set(['directory', ...oceanReadPaths.filter(path => !directoryPaths.has(path))]);

function coreReadError(reply, path, accountId, status, timeout) {
  const {kind, code, expiresAt, revision, retryAfterMs, cooldownScope} = reply;
  if (kind === 'unavailable') return new OceanGrantUnavailableError('企业甲核心授权暂不可用');
  if (kind === 'timeout') return new OceanRequestTimeout('企业甲核心只读请求超时');
  if (kind === 'authorization' || apiAccessCodes.has(code) || code === 401 || code === 403) {
    const error = denied(kind, code);
    if (code === 40102 && expiresAt > Date.now() && revision != null) {
      rejectedGrants.set(error, {status, timeout, expiry: expiresAt, revision});
    }
    return error;
  }
  if (kind === 'cooldown') {
    const delay = Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : 15_000;
    return new OceanRateLimitError(kind, code ?? 429, delay, cooldownScope, path);
  }
  if (!['business', 'http'].includes(kind) || !Number.isSafeInteger(code)) {
    return new OceanTransportError('企业甲核心只读响应无效');
  }
  if (code === 429 || kind === 'business' && code >= 40100 && code < 40200 && !otherAccessCodes.has(code)) {
    const scope = cooldownScope ?? readLimit(path, accountId, code).cooldownScope;
    const delay = Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : 15_000;
    return new OceanRateLimitError(kind, code, delay, scope, path);
  }
  return new OceanApiError(kind, code);
}

export function createCoreRead({oceanReadQuotas, read, status}) {
  const throttle = createOrgalphaReadThrottle(oceanReadQuotas);
  async function perform({path, params, accountId, deadline, markStart}) {
    checkReadLimit(deadline);
    const timeout = AbortSignal.timeout(24_000);
    const signal = AbortSignal.any([deadline, timeout]);
    const sent = markStart({deferUntilSent: true});
    let response;
    try {
      response = await read({path, params}, signal, sent);
    } catch (error) {
      checkReadLimit(deadline);
      if (error instanceof OceanAccessError) throw error;
      if (timeout.aborted) throw new OceanRequestTimeout('企业甲核心只读请求超时');
      throw new OceanTransportError('企业甲核心只读接口暂不可用');
    }
    checkReadLimit(signal);
    if (response.ok) return response.body.data;
    const error = coreReadError(response.body, path, accountId, status, timeout);
    if (error instanceof OceanRateLimitError) {
      error.retryAfterMs = throttle.coolDown(error.retryAfterMs, path, accountId, error.cooldownScope, error.code);
    }
    throw error;
  }
  return createReadQueue({base: officialRoot, paths: corePaths, throttle, onIssue: writeDiagnostics(), perform});
}
