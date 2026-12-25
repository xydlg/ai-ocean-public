import {request} from 'node:http';
import {OceanAccessError, label} from './ocean-data.mjs';
import {createCoreRead, readBounded} from './ocean-transport.mjs';
import {hasFields, isCollectionAccountList, parseServerJson} from './server-config.mjs';

export const coreSocket = '/run/oe-control-orgalpha/api.sock';
const readLimit = 12 * 1024 * 1024;
const receiptLimit = 64 * 1024;
const statusLimit = 256 * 1024;

function validRevision(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ||
    Number.isSafeInteger(value) && value >= 0;
}

async function exchange(socketPath, path, payload, signal, sent) {
  const body = payload === null ? null : Buffer.from(JSON.stringify(payload));
  const headers = {Accept: 'application/json', 'Accept-Encoding': 'identity'};
  if (body) Object.assign(headers, {'Content-Type': 'application/json', 'Content-Length': body.length});
  const options = {socketPath, path, method: body ? 'POST' : 'GET', headers, signal, agent: false};
  signal.throwIfAborted();
  const response = await new Promise((resolve, reject) => {
    const outgoing = request(options, resolve).once('error', reject);
    if (sent) outgoing.once('finish', sent);
    outgoing.end(body);
  });
  try {
    const ok = response.statusCode === 200;
    const limit = !ok ? receiptLimit : path === '/read' ? readLimit : path === '/status' ? statusLimit : receiptLimit;
    if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity' ||
        Number(response.headers['content-length']) > limit) throw new Error();
    const result = parseServerJson(await readBounded(response, limit));
    signal.throwIfAborted();
    if (!response.complete) throw new Error();
    const {expiresAt, revision} = result;
    if (ok && (!hasFields(result, ['data', 'expiresAt', 'revision'], []) ||
        !result.data || typeof result.data !== 'object' || !validRevision(revision) ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())) throw new Error();
    if (!ok && (!hasFields(result, ['kind', 'code'], ['retryAfterMs', 'cooldownScope', 'expiresAt', 'revision']) ||
        result.code !== null && !Number.isSafeInteger(result.code) ||
        expiresAt != null && !Number.isSafeInteger(expiresAt) || revision != null && !validRevision(revision))) throw new Error();
    return {ok, body: result};
  } finally {
    response.destroy();
  }
}

export function createOrgalphaCore({oceanReadQuotas, socketPath = coreSocket}) {
  if (typeof socketPath !== 'string' || !socketPath.length) throw new TypeError('企业甲核心套接字无效');
  let expiry = null;
  async function status(deadline) {
    const timeout = AbortSignal.timeout(2_000);
    const signal = deadline ? AbortSignal.any([deadline, timeout]) : timeout;
    const {ok, body} = await exchange(socketPath, '/status', null, signal);
    if (!ok || body.data.ready !== true) throw new Error('企业甲核心暂不可用');
    expiry = body.expiresAt;
    return body;
  }
  async function read(payload, signal, sent) {
    const result = await exchange(socketPath, '/read', payload, signal, sent);
    if (result.ok) expiry = result.body.expiresAt;
    if (result.ok && payload.path === 'directory') {
      const rows = result.body.data;
      if (!Array.isArray(rows) || !isCollectionAccountList(rows.map(row => row?.accountId)) ||
          rows.some(row => !hasFields(row, ['accountId', 'name'], []) || row.name !== label(row.name))) {
        throw new OceanAccessError('企业甲核心返回的广告户目录无效');
      }
      const {revision, expiresAt} = await status(signal);
      if (revision !== result.body.revision || expiresAt !== result.body.expiresAt) throw new Error();

    }
    return result;
  }
  const get = createCoreRead({oceanReadQuotas, read, status});

  async function readAccounts(signal) {
    return get('directory', {}, signal);
  }

  return {get, readAccounts, status, canWrite: () => false, readOceanExpiry: () => expiry};
}
