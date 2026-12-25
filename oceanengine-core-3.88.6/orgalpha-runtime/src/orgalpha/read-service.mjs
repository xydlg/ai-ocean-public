import {randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {chmod, lstat, unlink} from 'node:fs/promises';
import {once} from 'node:events';
import {createConnection} from 'node:net';
import {createAccountScope, readCollection, validateCollection} from './account-scope.mjs';
import {orgalphaAppId} from './spi-protocol.mjs';
import {label, oceanPaths as p, oceanLogPaths as log, OceanDeadlineError, OceanGrantUnavailableError} from './ocean-data.mjs';
import {OceanRateLimitError} from './ocean-throttle.mjs';
import {hasFields,parseServerJson} from './server-config.mjs';
import {createOrgalphaGet, projectionVersion,isOceanReadDenied} from './ocean-transport.mjs';

const topic = new Set(['STD_BASIC_DATA', 'BASIC_DATA', 'STD_MATERIAL_DATA', 'MATERIAL_DATA']);
const positive = value => Number.isSafeInteger(value) && value > 0;
export const reject = (status, kind = 'authorization') => {
  throw Object.assign(new Error('企业甲调用被拒绝'), {status, kind});
};

function requirePage(page) {
  if (!positive(page?.page) || page.page > 10000 || !positive(page.page_size) || page.page_size > 1000) reject(400);
}

function idList(value) {
  if (typeof value !== 'string' || !/^\[[1-9]\d{0,31}(?:,[1-9]\d{0,31}){0,99}\]$/u.test(value)) reject(400);
  const ids = value.slice(1, -1).split(',');
  if (new Set(ids).size !== ids.length) reject(400);
  return ids;
}

export function readAccounts(policy, path, params) {

  if (path === 'directory' && hasFields(params, [], [])) return [];
  const page = ['page', 'page_size'];
  const time = ['start_time', 'end_time'];
  const fields = new Map([
    [p.costs, ['account_ids', 'start_date', 'end_date', ...page]],
    [p.awemes, ['filtering', ...page]], [p.rooms, ['filtering', ...time, ...page]],
    [p.standard, page], [p.marketing, page], [p.parents, page],
    [p.tools, ['project_ids']], [p.audience, ['filtering', 'page_info']],
    [p.report, ['data_topic', 'dimensions', 'metrics', 'filters', 'order_by', ...time, ...page]],
    [p.reportConfig, ['data_topics']], [log.list, [...time, ...page]], [log.detail, ['second_log_id']],
  ]).get(path);
  if (!fields) reject(403);
  if (!hasFields(params, path === p.costs ? fields : ['advertiser_id', ...fields], [])) reject(400);
  const ids = path === p.costs ? idList(params.account_ids) : [params.advertiser_id];
  if (!ids.every(id => policy.collectionAccountIds.includes(id))) reject(403);
  if (fields.includes('page')) requirePage(params);
  if (path === p.audience) {
    if (!hasFields(params.page_info, page, []) || typeof params.filtering !== 'string' ||
        !/^\{"project_id":[1-9]\d{0,31},"first_status":"ALL_INCLUDE_DELETED"\}$/u.test(params.filtering)) reject(400);
    requirePage(params.page_info);
  }
  if (path === p.tools) idList(params.project_ids);
  if (path === p.report && (!topic.has(params.data_topic) || !Array.isArray(params.filters) || params.filters.length)) reject(400);
  if (path === p.reportConfig && (!Array.isArray(params.data_topics) || params.data_topics.length !== 1 ||
      !topic.has(params.data_topics[0]))) reject(400);
  return ids;
}
const maxBody = 128 * 1024;
const maxReply = 12 * 1024 * 1024;
const directoryTTL = 60_000;
const knownKinds = ['business', 'http', 'authorization', 'transport', 'timeout', 'unavailable', 'uncertain', 'cooldown'];

function authorizeRequest(policy,method,url,body) {
  if (method === 'GET' && url === '/status' && body === undefined) return {type:'status'};
  if (method !== 'POST' || url !== '/read') reject(403);
  if (!hasFields(body, ['path', 'params'], [])) reject(400);
  return {type:'read',ids:readAccounts(policy,body.path,body.params),...body};
}

export function createReadService(policy, {socketPath = '/run/oe-core-grant-orgalpha.sock', snapshotPath} = {}) {
  validateCollection(policy);
  const {inventory, allowAccount} = createAccountScope({snapshotPath});
  const get = createOrgalphaGet({socketPath, appId:orgalphaAppId, oceanReadQuotas:policy.oceanReadQuotas});

  const salt = randomBytes(32);
  let snapshot, loading;
  const version = () => projectionVersion(socketPath, salt);

  async function unchanged(before) {
    const after = await version();
    if (after.revision !== before.revision || after.expiresAt !== before.expiresAt) reject(503, 'unavailable');
  }

  async function requireCurrent(ids) {
    const allowed = await Promise.all(ids.map(id => allowAccount('orgalpha', id)));
    if (allowed.includes(false)) reject(403);
  }

  async function directory(auth, force) {
    if (loading) {
      const result = await loading;
      if (result.revision !== auth.revision) reject(503, 'unavailable');
      return result;
    }
    if (!force && snapshot?.revision === auth.revision && performance.now() < snapshot.until) return snapshot;
    snapshot = undefined;
    loading = (async () => {
      const available = await inventory('orgalpha');
      const roster = policy.collectionAccountIds.filter(id => available.has(id));
      const valid = await Promise.all(roster.map(id => allowAccount('orgalpha', id)));
      const eligible = roster.filter((_,i) => valid[i]);
      const accounts = [];
      for (let i = 0; i < eligible.length; i += 50) {
        const batch = eligible.slice(i, i+50);
        const rows = await get(p.advertiser, {advertiser_ids:batch, fields:['id','company','name']});
        const pending = new Set(batch);
        if (!Array.isArray(rows)) reject(503,'unavailable');
        for (const row of rows) {
          if (!pending.delete(row?.id)) reject(403);
          if (row.company === '示例甲企业有限公司') {
            accounts.push({accountId:row.id,name:label(row.name)});
          }
        }
      }
      await unchanged(auth);
      const ids = new Set(accounts.map(a => a.accountId));
      if (!ids.size || accounts.length !== ids.size || accounts.some(a => !policy.collectionAccountIds.includes(a.accountId))) reject(403);
      await requireCurrent([...ids]);
      snapshot = {accounts, ids, revision: auth.revision, until: performance.now() + directoryTTL};
      return snapshot;
    })();
    try { return await loading; } finally { loading = undefined; }
  }

  async function handle(op, auth, signal) {
    if (op.type === 'status') return {ready:true,controlAccountIds:[],actions:[],maxBudgetFen:0,maxBidFen:0};
    const scope = await directory(auth, op.path === 'directory');
    signal.throwIfAborted();
    if (!op.ids.every(id => scope.ids.has(id))) reject(403);
    if (op.path === 'directory') return scope.accounts;
    await requireCurrent(op.ids);
    const data = await get(op.path, op.params, signal);
    await unchanged(auth);
    if (snapshot !== scope || performance.now() >= scope.until) {
      const renewed = await directory(auth, false);
      await unchanged(auth);
      signal.throwIfAborted();
      if (snapshot !== renewed || performance.now() >= renewed.until) reject(503, 'unavailable');
      if (!op.ids.every(id => renewed.ids.has(id))) reject(403);
    }
    await requireCurrent(op.ids);
    return data;
  }

  const server = createServer({maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 8000}, async (req, res) => {
    const disconnected = new AbortController();
    res.once('close', () => { if (!res.writableEnded) disconnected.abort(); });
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(26_000)]);
    let auth;
    try {
      const op = authorizeRequest(policy, req.method, req.url, await readBody(req));
      auth = await version();
      const data = await handle(op, auth, signal);
      reply(res, 200, {data, ...auth});
    } catch (error) {
      const denied = isOceanReadDenied(error);
      if (denied) snapshot = undefined;
      const timeout = signal.aborted || error instanceof OceanDeadlineError;
      const kind = knownKinds.includes(error.kind) ? error.kind : timeout ? 'timeout' :
        error instanceof OceanGrantUnavailableError ? 'unavailable' : denied ? 'authorization' :
        error.status === 503 ? 'unavailable' : 'transport';
      const limited = error instanceof OceanRateLimitError;
      const status = limited ? 429 : [400, 403, 404, 405, 409, 413, 415, 503].includes(error.status) ? error.status : 502;
      reply(res, status, {kind, code: Number.isSafeInteger(error.code) ? error.code : null, ...auth,
        ...(limited && {retryAfterMs: error.retryAfterMs, cooldownScope: error.cooldownScope})});
    }
  });
  server.maxConnections = 32;
  server.setTimeout(30_000, socket => socket.destroy());
  return server;
}

async function readBody(req) {
  if (req.method === 'GET' && !req.headers['transfer-encoding'] && Number(req.headers['content-length'] ?? 0) === 0) return;
  const types = req.headersDistinct['content-type'] ?? [];
  if (types.length !== 1 || !/^application\/json(?:;\s*charset=utf-8)?$/iu.test(types[0])) reject(415);
  if (Number(req.headers['content-length']) > maxBody) reject(413);
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > maxBody) reject(413);
    chunks.push(chunk);
  }
  try { return parseServerJson(Buffer.concat(chunks)); }
  catch { reject(400); }
}

function reply(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  const text = JSON.stringify(body);
  if (Buffer.byteLength(text) > maxReply) return reply(res, 502, {kind: 'unavailable', code: null});
  res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close'});
  res.end(text);
}

export async function listenReadService(service, path) {
  const entry = await lstat(path).catch(err => {if (err.code !== 'ENOENT') throw err;});
  if (entry) {
    if (!entry.isSocket() || entry.uid !== process.getuid()) throw new Error('已有其他服务');
    const socket = createConnection({path, signal: AbortSignal.timeout(1000)});
    try {
      await once(socket, 'connect');
      throw new Error('企业甲读取服务已在运行');
    } catch (error) {
      if (error.code !== 'ECONNREFUSED') throw error;
    } finally {
      socket.destroy();
    }
    const current = await lstat(path);
    if (entry.dev !== current.dev || entry.ino !== current.ino) throw new Error('套接字已变更');
    await unlink(path);
  }
  service.listen(path);
  await once(service, 'listening');
  try {
    await chmod(path, 0o660);
  } catch (error) {
    service.close();
    throw error;
  }
}

async function main() {
  if (process.env.OE_TENANT !== 'orgalpha' || process.env.OE_APP_ID !== orgalphaAppId ||
      process.env.RUNTIME_DIRECTORY !== '/run/oe-control-orgalpha') throw new Error('企业甲运行环境无效');
  const service = createReadService(await readCollection(process.env.CREDENTIALS_DIRECTORY));
  await listenReadService(service, '/run/oe-control-orgalpha/api.sock');
  process.once('SIGTERM', () => service.close());
}
if (import.meta.main) main().catch(() => {
  console.error('企业甲只读服务启动失败');
  process.exitCode = 1;
});
