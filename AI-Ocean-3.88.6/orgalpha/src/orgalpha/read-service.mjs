import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {createConnection} from 'node:net';
import {constants} from 'node:fs';
import {chmod, lstat, open, unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {createAccountScope} from './account-scope.mjs';
import {orgalphaAppId} from './spi-protocol.mjs';
import {label, oceanPaths as p, oceanLogPaths as log, OceanDeadlineError, OceanGrantUnavailableError} from './ocean-data.mjs';
import {OceanRateLimitError} from './ocean-throttle.mjs';
import {hasFields, isRecord, parseServerJson} from './server-config.mjs';
import {createOrgalphaGet, deliverySocket, projectionVersion, isOceanReadDenied} from './ocean-transport.mjs';
import {createOrgalphaWriter} from './writer.mjs';
import {canControl, controlPolicy, readOnly, validReceipt} from './gateway-policy.mjs';
import {bindEvidence, openControlLedger} from './gateway-ledger.mjs';
import {validateEvidence, verifyControl} from './gateway-evidence.mjs';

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

function readRange(path, params) {
  if (path === p.costs) return [params.start_date, params.end_date];
  if (![p.rooms, p.report, log.list].includes(path)) return null;
  const times = [params.start_time, params.end_time];
  if (!times.every(value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u.test(value))) reject(400);
  return times.map(value => value.slice(0, 10));
}

export async function scopeAllows(membership, ids, range) {
  const checks = ids.map(id => membership.allowAccount('orgalpha', id));
  if (range) checks.push(...ids.map(id => membership.allowRange('orgalpha', id, ...range)));
  return (await Promise.all(checks)).every(value => value === true);
}

export function authorizeRequest(policy, enabled, method, url, body) {
  if (method === 'GET' && url === '/status' && body === undefined) return {type: 'status'};
  if (method !== 'POST') reject(403);
  if (url === '/read') {
    if (!hasFields(body, ['path', 'params'], [])) reject(400);
    const ids = readAccounts(policy, body.path, body.params);
    return {type: 'read', ids, range: readRange(body.path, body.params), ...body};
  }
  if (enabled !== true || !['/write', '/control'].includes(url)) reject(403);
  if (!isRecord(body)) reject(400);
  const {command, ...receipt} = body;
  if (!isRecord(command) || !validReceipt(receipt)) reject(400);
  if (!canControl(policy, command.accountId, command)) reject(403);
  const plan = validateEvidence(body);
  return {type: 'write', ids: [command.accountId], plan, ...body};
}

export function createReadService(input, {enabled = false, ledgerPath, socketPath = deliverySocket, snapshotPath} = {}) {
  const policy = controlPolicy(input);
  const writable = enabled === true && policy.actions.length > 0 && Boolean(ledgerPath);
  if (writable && (socketPath !== deliverySocket || snapshotPath !== undefined)) {
    throw new TypeError('调控须使用企业甲专用授权通道和账户范围');
  }
  const membership = createAccountScope({snapshotPath});
  const get = createOrgalphaGet({socketPath, appId: orgalphaAppId, oceanReadQuotas: policy.oceanReadQuotas});
  const write = writable && createOrgalphaWriter({socketPath, appId: orgalphaAppId, now: Date.now});
  const ledger = writable ? openControlLedger(ledgerPath) : null;
  const busy = new Set();

  const salt = randomBytes(32);
  let snapshot, loading;
  const version = fresh => projectionVersion(socketPath, salt, fresh);
  const current = (scope, auth) => scope && scope === snapshot && scope.revision === auth.revision &&
    scope.expiresAt === auth.expiresAt && auth.expiresAt > Date.now() && performance.now() < scope.until;

  async function unchanged(before, fresh) {
    const after = await version(fresh);
    if (after.revision !== before.revision || after.expiresAt !== before.expiresAt) reject(503, 'unavailable');
  }

  async function requireCurrent(ids, range) {
    if (!await scopeAllows(membership, ids, range)) {
      snapshot = undefined;
      reject(403);
    }
  }

  async function directory(auth, force) {
    if (loading) {
      const result = await loading;
      if (!current(result, auth)) reject(503, 'unavailable');
      return result;
    }
    if (!force && current(snapshot, auth)) return snapshot;
    snapshot = undefined;
    loading = (async () => {
      const available = await membership.inventory('orgalpha');
      const roster = policy.collectionAccountIds.filter(id => available.has(id));
      const valid = await Promise.all(roster.map(id => membership.allowAccount('orgalpha', id)));
      const eligible = roster.filter((_, i) => valid[i]);
      const accounts = [];
      for (let i = 0; i < eligible.length; i += 50) {
        const batch = eligible.slice(i, i + 50);
        const rows = await get(p.advertiser, {advertiser_ids: batch, fields: ['id', 'company', 'name']});
        const pending = new Set(batch);
        if (!Array.isArray(rows)) reject(503, 'unavailable');
        for (const row of rows) {
          if (!pending.delete(row?.id)) reject(403);
          if (row.company === '示例甲企业有限公司') {
            accounts.push({accountId: row.id, name: label(row.name)});
          }
        }
      }
      await unchanged(auth);
      const ids = new Set(accounts.map(a => a.accountId));
      if (!ids.size || accounts.length !== ids.size || accounts.some(a => !policy.collectionAccountIds.includes(a.accountId))) reject(403);
      await requireCurrent([...ids]);
      snapshot = {accounts, ids, ...auth, until: performance.now() + directoryTTL};
      return snapshot;
    })();
    try { return await loading; } finally { loading = undefined; }
  }

  async function execute(op, auth, scope, signal) {
    const {command, requestId, step, evidence, plan} = op;
    const key = command.accountId + '/' + command.projectId;
    if (busy.has(key) || ledger.lookup(op)) reject(409, 'uncertain');
    const record = {requestId, step, command: bindEvidence(command, evidence)};
    async function check() {
      await requireCurrent(op.ids);
      signal.throwIfAborted();
      if (!current(scope, auth)) reject(503, 'unavailable');
    }
    busy.add(key);
    try {
      await verifyControl(get, plan, step, signal);
      await unchanged(auth, true);
      await check();
      const now = Date.now();
      if (step === 2) {
        const first = ledger.lookup({requestId, step: 1});
        if (!first || !['accepted', 'verified'].includes(first.state) ||
            now < first.createdAt || now - first.createdAt > 60_000) reject(409, 'uncertain');
        ledger.settle({...record, step: 1, command: {...record.command, layer: 'promotion'}, now, state: 'verified'});
      }
      if (!ledger.reserve({...record, now}).fresh) reject(409, 'uncertain');
      try {
        const result = await write({...command, signal}, {...auth, salt, check});
        await unchanged(auth, true);
        await check();
        if (typeof result?.ok !== 'boolean') reject(409, 'uncertain');
        ledger.settle({...record, now: Date.now(), state: result.ok ? 'accepted' : 'rejected'});
        return {ok: result.ok};
      } catch {
        try { ledger.settle({...record, now: Date.now(), state: 'uncertain'}); } catch { /* 已持久化 pending */ }
        reject(409, 'uncertain');
      }
    } finally {
      busy.delete(key);
    }
  }

  async function handle(op, auth, signal) {
    if (op.type === 'status') {
      const scope = snapshot;
      if (!writable || !current(scope, auth) || scope.ids.size !== policy.collectionAccountIds.length) {
        return {ready: true, ...readOnly};
      }
      await requireCurrent(policy.controlAccountIds);
      if (!current(scope, auth)) return {ready: true, ...readOnly};
      const {controlAccountIds, actions, maxBudgetFen, maxBidFen} = policy;
      return {ready: true, controlAccountIds, actions, maxBudgetFen, maxBidFen};
    }
    const scope = await directory(auth, op.path === 'directory');
    signal.throwIfAborted();
    if (!op.ids.every(id => scope.ids.has(id))) reject(403);
    if (op.path === 'directory') return scope.accounts;
    await requireCurrent(op.ids, op.range);
    if (op.type === 'write') {
      if (!current(scope, auth) || scope.ids.size !== policy.collectionAccountIds.length) reject(403);
      return execute(op, auth, scope, signal);
    }
    const data = await get(op.path, op.params, signal);
    await unchanged(auth);
    if (snapshot !== scope || performance.now() >= scope.until) {
      const renewed = await directory(auth, false);
      await unchanged(auth);
      signal.throwIfAborted();
      if (snapshot !== renewed || performance.now() >= renewed.until) reject(503, 'unavailable');
      if (!op.ids.every(id => renewed.ids.has(id))) reject(403);
    }
    await requireCurrent(op.ids, op.range);
    return data;
  }

  const server = createServer({maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 8000}, async (req, res) => {
    const disconnected = new AbortController();
    res.once('close', () => { if (!res.writableEnded) disconnected.abort(); });
    const writing = ['/write', '/control'].includes(req.url);
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(writing ? 8_500 : 26_000)]);
    let auth;
    try {
      const op = authorizeRequest(policy, writable, req.method, req.url, await readBody(req));
      auth = await version(writing || writable && op.type === 'status');
      if (writing && req.headers['if-match'] !== undefined && req.headers['if-match'] !== '"' + auth.revision + '"') {
        reject(403);
      }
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
  server.once('close', () => ledger?.close());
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
  try {
    const bytes = Buffer.concat(chunks);
    return req.url === '/read' ? parseServerJson(bytes) : parseControlJson(bytes);
  }
  catch { reject(400); }
}

function parseControlJson(bytes) {
  parseServerJson(bytes);
  return JSON.parse(bytes.toString('utf8'), (_key, value, context) => {
    if (typeof value === 'number' && (!Number.isSafeInteger(value) || String(value) !== context.source)) reject(400);
    return value;
  });
}

function reply(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  const text = JSON.stringify(body);
  if (Buffer.byteLength(text) > maxReply) return reply(res, 502, {kind: 'unavailable', code: null});
  res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close'});
  res.end(text);
}

export async function listenReadService(service, path) {
  const entry = await lstat(path).catch(err => { if (err.code !== 'ENOENT') throw err; });
  if (entry) {
    if (!entry.isSocket() || entry.uid !== process.getuid()) throw new Error('已有其他服务');
    const socket = createConnection({path, signal: AbortSignal.timeout(1000)});
    try {
      await once(socket, 'connect');
      throw new Error('企业甲调控网关已在运行');
    } catch (error) {
      if (error.code !== 'ECONNREFUSED') throw error;
    } finally {
      socket.destroy();
    }
    const current = await lstat(path);
    if (entry.dev !== current.dev || entry.ino !== current.ino) throw new Error('企业甲套接字已变更');
    await unlink(path);
  }
  service.listen(path);
  await once(service, 'listening');
  try { await chmod(path, 0o660); }
  catch (error) {
    service.close();
    throw error;
  }
}

async function readCredential(path) {
  const file = await open(path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size <= 0 || info.size > 512 * 1024 ||
        ![0, process.getuid()].includes(info.uid) || info.mode & 0o022) throw new Error('企业甲授权配置无效');
    return parseControlJson(await file.readFile());
  } finally {
    await file.close();
  }
}

export async function loadPolicy(directory, enabled) {
  if (directory !== '/run/credentials/oe-control-orgalpha.service') throw new Error('企业甲凭据目录未核实');
  const collection = await readCredential(join(directory, 'collection.json'));
  if (!hasFields(collection, ['collectionAccountIds'], ['oceanReadQuotas'])) throw new Error('企业甲采集授权无效');
  if (!enabled) return collection;
  const actions = await readCredential(join(directory, 'control.json'));
  if (!hasFields(actions, ['controlAccountIds', 'actions', 'maxBudgetFen', 'maxBidFen'], [])) throw new Error('企业甲调控授权无效');
  return {...collection, ...actions};
}

async function main(env) {
  if (env.OE_TENANT !== 'orgalpha' || env.OE_APP_ID !== orgalphaAppId ||
      env.RUNTIME_DIRECTORY !== '/run/oe-control-orgalpha') throw new Error('企业甲运行环境无效');
  const enabled = env.OE_CONTROL_ENABLE === '1' && env.OE_CANDIDATE !== '1' &&
    env.STATE_DIRECTORY === '/var/lib/oe-control-orgalpha';
  const ledgerPath = enabled ? join(env.STATE_DIRECTORY, 'receipts.sqlite3') : undefined;
  const service = createReadService(await loadPolicy(env.CREDENTIALS_DIRECTORY, enabled), {enabled, ledgerPath});
  await listenReadService(service, join(env.RUNTIME_DIRECTORY, 'api.sock'));
  const stop = () => service.close();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
if (import.meta.main) main(process.env).catch(() => {
  console.error('企业甲巨量网关配置或依赖校验失败');
  process.exitCode = 1;
});
