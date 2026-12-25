import {advertiserInfoPath} from './company-classification.mjs';
import {adSwitchPaths} from './ad-switches.mjs';
import {ambiguousCentYuan} from './api-daily.mjs';

const root = 'https://api.oceanengine.com/open_api/';
const advertiserPath = 'oauth2/advertiser/get/';
const allowedPaths = new Set([
  advertiserPath,
  advertiserInfoPath,
  ...adSwitchPaths,
  'v3.0/customer_center/account/list/',
  'v3.0/ebp/advertiser_all/list/',
  'v3.0/report/custom/config/get/',
  'v3.0/report/custom/get/',
]);

function queryValue(value) {
  // An imprecise input ID cannot be repaired by serializing it.
  function checkNumber(_key, item) {
    if (typeof item === 'number' && (!Number.isFinite(item)
        || (Number.isInteger(item) && !Number.isSafeInteger(item)))) throw new TypeError();
    return item;
  }
  try {
    if (typeof value === 'object') return JSON.stringify(value, checkNumber);
    if (!['string', 'number', 'boolean'].includes(typeof value)) throw new TypeError();
    return String(checkNumber('', value));
  } catch {
    throw new TypeError('API 查询参数无效，长整数 ID 请使用字符串');
  }
}

function exactNumbers(key, value, context) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError();
    if (key === 'stat_cost') {
      const source = context?.source;
      if (source === undefined) {
        if (value >= ambiguousCentYuan) throw new TypeError();
        return value;
      }
      if (value < ambiguousCentYuan && source === String(value)) return value;
      // JSON -0 is monetary zero. A negative nonzero amount rounded to -0 stays invalid.
      if (Object.is(value, -0) && /^-0(?:\.0+)?(?:[eE][+-]?\d+)?$/u.test(source)) return 0;
      return source;
    }
    if (key === 'id' || key.endsWith('_id') || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      if (context?.source !== undefined) {
        if (!/^\d+$/u.test(context.source)) throw new TypeError();
        return context.source;
      }
      // Older V8 versions pass only the parsed number. Never stringify a rounded long ID.
      if (Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)) return String(value);
      throw new TypeError();
    }
  }
  if (key.endsWith('_ids') && Array.isArray(value)) {
    return value.map(id => {
      if (typeof id !== 'number') return id;
      if (!Number.isSafeInteger(id) || id < 0) throw new TypeError();
      return String(id);
    });
  }
  return value;
}

async function readEnvelope(response, maxResponseBytes, signal) {
  const chunks = [];
  let length = 0;
  if (Number(response.headers.get('content-length')) > maxResponseBytes) {
    throw new Error('API 响应超过大小上限');
  }
  try {
    for await (const chunk of response.body) {
      length += chunk.byteLength;
      if (length > maxResponseBytes) break;
      chunks.push(chunk);
    }
  } catch {
    throw new Error(signal.aborted ? 'API 请求超时' : 'API 响应读取失败');
  }
  if (length > maxResponseBytes) throw new Error('API 响应超过大小上限');
  let envelope;
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length));
    envelope = JSON.parse(json, exactNumbers);
  } catch {
    throw new Error('API 响应 JSON 无效或数值无法精确读取');
  }
  if (!Number.isSafeInteger(envelope?.code)) throw new Error('API 响应缺少有效的业务码');
  if (envelope.code !== 0) throw new Error(`API 业务错误（code=${envelope.code}）`);
  if (envelope.data == null) throw new Error('API 响应缺少 data');
  return envelope.data;
}

export function createOceanEngineClient({
  accessToken, fetchImpl = fetch, timeoutMs = 15000, maxResponseBytes = 8 * 1024 * 1024,
} = {}) {
  if (typeof accessToken !== 'string' || !/^[!-~]+$/u.test(accessToken)) {
    throw new TypeError('缺少有效的 API 访问令牌');
  }
  if (typeof fetchImpl !== 'function' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647
      || !Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1) {
    throw new TypeError('API 客户端选项无效');
  }
  return {
    async get(path, params = {}) {
      if (!allowedPaths.has(path)) throw new Error('未允许的只读 API 路径');
      if (params == null || typeof params !== 'object' || Array.isArray(params)) throw new TypeError('API 查询参数无效');
      const url = new URL(path, root);
      for (const [name, value] of Object.entries(params)) {
        if (/^access[-_]token$/iu.test(name)) throw new TypeError('API 查询参数不能覆盖鉴权');
        if (value != null) url.searchParams.set(name, queryValue(value));
      }
      const headers = { Accept: 'application/json' };
      if (path === advertiserPath) url.searchParams.set('access_token', accessToken);
      else headers['Access-Token'] = accessToken;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        let response;
        try {
          response = await fetchImpl(url, { method: 'GET', headers, redirect: 'error', signal: controller.signal });
        } catch {
          throw new Error(controller.signal.aborted ? 'API 请求超时' : 'API 请求失败');
        }
        if (!response.ok) throw new Error(`API HTTP 错误（${response.status}）`);
        return await readEnvelope(response, maxResponseBytes, controller.signal);
      } catch (error) {
        controller.abort();
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
