import {request} from 'node:http';
import {isDeepStrictEqual} from 'node:util';
import {OceanAccessError, label} from './ocean-data.mjs';
import {createCoreRead, deliverySocket, readBounded, socketTarget} from './ocean-transport.mjs';
import {canControl, controlPolicy, validReceipt} from './gateway-policy.mjs';
import {hasFields, isCollectionAccountList, parseServerJson} from './server-config.mjs';

export const coreSocket = '/run/oe-control-orgalpha/api.sock';
const readLimit = 12 * 1024 * 1024;
const receiptLimit = 64 * 1024;
const statusLimit = 256 * 1024;

function validRevision(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ||
    Number.isSafeInteger(value) && value >= 0;
}

async function exchange(socketPath, path, payload, signal, sent, revision) {
  if (socketPath !== coreSocket) {
    if (socketPath === deliverySocket) throw new Error('企业甲网关套接字无效');
    socketPath = await socketTarget(socketPath);
  }
  const body = payload === null ? null : Buffer.from(JSON.stringify(payload));
  const headers = {Accept: 'application/json', 'Accept-Encoding': 'identity'};
  if (revision !== undefined) headers['If-Match'] = '"' + revision + '"';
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

export function directoryAuthority(directory, status) {
  const {data: rows, revision, expiresAt} = directory;
  if (revision !== status.revision || expiresAt !== status.expiresAt || expiresAt <= Date.now()) {
    throw new OceanAccessError('企业甲授权已变更，请重新读取广告户目录');
  }
  const {data} = status;
  if (data?.ready !== true || !hasFields(data, ['ready', 'controlAccountIds', 'actions', 'maxBudgetFen', 'maxBidFen'], []) ||
      !data.actions?.length) return null;
  const {ready, ...limits} = data;
  const policy = controlPolicy({collectionAccountIds: rows.map(row => row.accountId), ...limits});
  const until = performance.now() + 60_000;
  const canWrite = (id, target) => expiresAt > Date.now() && performance.now() < until && canControl(policy, id, target);
  return {revision, expiresAt, data, canWrite};
}

export function createOrgalphaCore({oceanReadQuotas, socketPath = coreSocket} = {}) {
  if (typeof socketPath !== 'string' || !socketPath.length) throw new TypeError('企业甲核心套接字无效');
  let expiry = null, authority = null;
  const canWrite = (accountId, target) => authority?.canWrite(accountId, target) ?? false;
  const sameGrant = (body, grant) => grant && body.revision === grant.revision && body.expiresAt === grant.expiresAt;

  async function status(deadline) {
    const timeout = AbortSignal.timeout(2_000);
    const signal = deadline ? AbortSignal.any([deadline, timeout]) : timeout;
    try {
      const {ok, body} = await exchange(socketPath, '/status', null, signal);
      if (!ok || body.data.ready !== true) throw new Error('企业甲核心暂不可用');
      if (!sameGrant(body, authority) || !isDeepStrictEqual(body.data, authority.data)) authority = null;
      expiry = body.expiresAt;
      return body;
    } catch (error) {
      authority = null;
      throw error;
    }
  }

  async function read(payload, signal, sent) {
    if (payload.path === 'directory') authority = null;
    const result = await exchange(socketPath, '/read', payload, signal, sent);
    if (!sameGrant(result.body, authority) || ['authorization', 'unavailable'].includes(result.body.kind) ||
        result.body.code === 40102) authority = null;
    if (result.ok) expiry = result.body.expiresAt;
    if (result.ok && payload.path === 'directory') {
      const rows = result.body.data;
      if (!Array.isArray(rows) || !isCollectionAccountList(rows.map(row => row?.accountId)) ||
          rows.some(row => !hasFields(row, ['accountId', 'name'], []) || row.name !== label(row.name))) {
        throw new OceanAccessError('企业甲核心返回的广告户目录无效');
      }
      authority = directoryAuthority(result.body, await status(signal));
    }
    return result;
  }
  const get = createCoreRead({oceanReadQuotas, read, status});

  async function readAccounts(signal) {
    authority = null;
    return get('directory', {}, signal);
  }

  async function write({signal, ...command}, receipt) {
    if (!(signal instanceof AbortSignal) || !validReceipt(receipt)) throw new TypeError('调控请求编号或步骤无效');
    signal.throwIfAborted();
    if (!canWrite(command.accountId, command)) return {ok: false};
    const grant = authority;
    const limit = AbortSignal.any([signal, AbortSignal.timeout(9_000)]);
    try {
      const {ok, body} = await exchange(socketPath, '/write', {...receipt, command}, limit, null, grant.revision);
      if (!ok || !sameGrant(body, grant) || !hasFields(body.data, ['ok'], []) ||
          typeof body.data.ok !== 'boolean') throw new Error();
      return body.data;
    } catch {
      authority = null;
      throw new Error('巨量引擎调控回执待核，请按原请求只读复核');
    }
  }

  return {get, readAccounts, status, canWrite, write, readOceanExpiry: () => expiry};
}
