import {traceHeaders} from './request-trace.mjs';
import {request} from 'node:http';
import {createControlGateway, isReceiptPath} from './operations-gateway.mjs';
import {createProjectReads} from './project-reads.mjs';
import {createCoreRead, readBounded} from './ocean-transport.mjs';
import {hasFields, parseServerJson} from './server-config.mjs';

export const coreSocket = '/run/oe-control-orgbravo/api.sock';
export const shadowSocket = '/run/oe-control-orgbravo-shadow/api.sock';
const readLimit = 12 * 1024 * 1024;
const receiptLimit = 64 * 1024;
const statusLimit = 256 * 1024;

function validRevision(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ||
    Number.isSafeInteger(value) && value >= 0;
}

async function exchange(socketPath, path, payload, signal, sent, revision, policyVersion) {
  const body = payload === null ? null : Buffer.from(JSON.stringify(payload));
  const headers = {...traceHeaders(), Accept: 'application/json', 'Accept-Encoding': 'identity'};
  if (revision !== undefined) headers['If-Match'] = '"' + revision + '"';
  if (policyVersion !== undefined) headers['X-Policy-Version'] = policyVersion;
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
    const limit = !ok ? receiptLimit : path === '/read' ? readLimit : ['/status','/preview'].includes(path) ? statusLimit : receiptLimit;
    if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity' ||
        Number(response.headers['content-length']) > limit) throw new Error();
    const result = parseServerJson(await readBounded(response, limit));
    signal.throwIfAborted();
    if (!response.complete) throw new Error();
    if (isReceiptPath(path)) return {ok, body: result};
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

export function createOrgbravoCore({oceanReadQuotas, socketPath = coreSocket, projectPolicy = null,
  businessAccountIds, scopeVersion} = {}) {
  const shadow = socketPath === shadowSocket;
  if (typeof socketPath !== 'string' || !socketPath.length || shadow && !projectPolicy) {
    throw new TypeError('中台套接字或策略无效');
  }
  const {read,status,preview,canWrite,current,invalidate,readOceanExpiry} =
    createProjectReads({exchange,socketPath,projectPolicy,shadow,businessAccountIds,scopeVersion});
  const get = createCoreRead({oceanReadQuotas,read,status});
  const readAccounts = signal => get('directory', {}, signal);
  const readCandidateAccounts = (accountIds, signal) => get('candidateDirectory', {accountIds}, signal);
  const {write,reconciliation} = createControlGateway({exchange,socketPath,path:'/control',projectPolicy,
    canWrite,current,invalidate});
  return {get,readAccounts,readCandidateAccounts,status,preview,canWrite,write: shadow ? null : write,
    reconciliation: shadow ? null : reconciliation,readOceanExpiry};
}
