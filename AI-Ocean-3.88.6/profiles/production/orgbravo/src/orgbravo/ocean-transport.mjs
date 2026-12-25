import {validReportId} from '../observation/api-daily.mjs';
import {OceanAccessError, OceanDeadlineError, OceanGrantUnavailableError, checkReadLimit,
  oceanPaths, oceanReadPaths} from './ocean-data.mjs';
import {createOceanThrottle, OceanRateLimitError, OceanRequestTimeout, readLimit} from './ocean-throttle.mjs';
import {checkOceanReadQuotas} from './server-config.mjs';

const corePaths = new Set(['directory', 'candidateDirectory', ...oceanReadPaths]);
const apiAccessCodes = new Set([40101, 40102, 40103, 40104, 40105]);
const rejectedGrants = new WeakMap();
const otherAccessCodes = new Set([40107, 40113, 40115, 40118, 40119]);
const repeatWindowMs = 15 * 60_000;
const materialTopics = new Set(['STD_MATERIAL_DATA', 'MATERIAL_DATA']);
const reportTopics = new Set(['STD_BASIC_DATA', 'BASIC_DATA', ...materialTopics]);
const issueKinds = new Set(['http', 'business', 'authorization', 'directoryChange', 'cooldown']);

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
    minimumIntervalsMs, accountMinimumIntervalsMs, waitMs: 12_000, queueLimit: 128});
  return {...throttle, readStats: () => ({...throttle.readStats(), quotaPaths: Object.keys(quotas ?? {})})};
}

export function createOrgbravoReadThrottle(oceanReadQuotas) {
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
  return Object.assign(new OceanAccessError('巨量引擎拒绝企业乙读取授权'), {kind, code});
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
    console.warn('企业乙巨量引擎只读请求失败 ' + key);
  };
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

export function verifyGrantReplacement(error, lifetime) {
  const prior = rejectedGrants.get(error);
  if (!prior) return null;
  rejectedGrants.delete(error);
  const signal = AbortSignal.any([lifetime, prior.timeout]);
  return prior.status(signal).then(({expiresAt, revision}) =>
    !signal.aborted && Date.now() < prior.expiry && expiresAt > prior.expiry && revision !== prior.revision, () => false);
}

function issueOf(error, path, topic, audience) {
  const known = error instanceof OceanAccessError || error instanceof OceanApiError || error instanceof OceanRateLimitError;
  const timeout = error instanceof OceanDeadlineError || error instanceof OceanRequestTimeout;
  const category = error instanceof OceanGrantUnavailableError ? 'unavailable' :
    known ? issueKinds.has(error.kind) ? error.kind : 'authorization' : timeout ? error.cancelled ? 'cancelled' : 'timeout' : 'transport';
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

function createReadQueue({throttle, onIssue, perform}) {
  async function get(path, params, deadline = AbortSignal.timeout(24_000), candidate) {
    if (!corePaths.has(path)) throw new Error('中台路径未列入只读白名单');
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new TypeError('查询参数无效');
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries(params)) {
      if (/token|secret|authorization/iu.test(name)) throw new TypeError('查询参数不能包含鉴权信息');
      if (value != null) query.set(name, queryValue(value));
    }
    const accountId = readAccount(query);
    const report = query.get('data_topic');
    const topic = path === oceanPaths.report && reportTopics.has(report) ? report : null;
    const audience = Array.isArray(params.dimensions) && params.dimensions.includes('audience_adjustment_id');
    const supplement = path === oceanPaths.report && (audience || materialTopics.has(topic)) ||
      path === oceanPaths.reportConfig && Array.isArray(params.data_topics) && params.data_topics.length > 0 &&
      params.data_topics.every(value => materialTopics.has(value));
    let stage = 'queue';
    const run = markStart => {
      stage = 'request';
      return perform({path, params, accountId, deadline, candidate, markStart});
    };
    try {
      return await throttle.run(path, deadline, run, accountId, supplement);
    } catch (error) {
      const issue = issueOf(error, path, topic, audience);
      if (['timeout', 'directoryChange', 'cancelled'].includes(issue.category)) {
        issue.stage = error instanceof OceanRequestTimeout ? 'core' : stage;
      }
      if (issue.code === 40130 && error.cooldownScope === 'reportAccount') {
        const interval = throttle?.intervalMs?.(path, accountId);
        if (Number.isSafeInteger(interval)) issue.nextIntervalMs = interval;
      }
      onIssue(issue);
      throw error;
    }
  }
  get.readStats = throttle.readStats;
  return get;
}

function coreReadError(reply, path, accountId, status, timeout) {
  const {kind, code, expiresAt, revision, retryAfterMs, cooldownScope} = reply;
  if (kind === 'unavailable') return new OceanGrantUnavailableError('企业乙核心授权暂不可用');
  if (kind === 'timeout') return new OceanRequestTimeout('企业乙核心只读请求超时');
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
    return new OceanTransportError('企业乙核心只读响应无效');
  }
  if (code === 429 || kind === 'business' && code >= 40100 && code < 40200 && !otherAccessCodes.has(code)) {
    const scope = cooldownScope ?? readLimit(path, accountId, code).cooldownScope;
    const delay = Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : 15_000;
    return new OceanRateLimitError(kind, code, delay, scope, path);
  }
  return new OceanApiError(kind, code);
}

export function createCoreRead({oceanReadQuotas, read, status}) {
  const throttle = createOrgbravoReadThrottle(oceanReadQuotas);
  async function perform({path, params, accountId, deadline, candidate, markStart}) {
    checkReadLimit(deadline);
    const timeout = AbortSignal.timeout(24_000);
    const signal = AbortSignal.any([deadline, timeout]);
    const sent = markStart({deferUntilSent: true});
    let response;
    try {
      response = await read({path, params}, signal, sent, candidate);
    } catch (error) {
      checkReadLimit(deadline);
      if (error instanceof OceanAccessError) throw error;
      if (timeout.aborted) throw new OceanRequestTimeout('企业乙核心只读请求超时');
      throw new OceanTransportError('企业乙核心只读接口暂不可用');
    }
    checkReadLimit(signal);
    if (response.ok) return response.body.data;
    const error = coreReadError(response.body, path, accountId, status, timeout);
    if (error instanceof OceanRateLimitError) {
      error.retryAfterMs = throttle.coolDown(error.retryAfterMs, path, accountId, error.cooldownScope, error.code);
    }
    throw error;
  }
  return createReadQueue({throttle, onIssue: writeDiagnostics(), perform});
}
