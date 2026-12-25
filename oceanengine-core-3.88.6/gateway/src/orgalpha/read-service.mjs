import {observeOutbound, reportFailure, upstreamHandler} from '../../../core/api/outbound.mjs';
import {createHash, createHmac, randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {createConnection} from 'node:net';
import {constants} from 'node:fs';
import {chmod, lstat, open, unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {recheckSelectedAccount, verifySelectedAccounts} from '../../../core/api/control-accounts.mjs';
import {loadSourcePriority} from '../../../core/api/control-sources.mjs';
import {checkGuardAuthorization, checkManagedCommand, directoryAccounts, projectPolicySource,
  ControlStateConflict, validProjectAccount} from '../../../core/api/control-project.mjs';
import {createControlDirectory} from '../../../core/api/control-directory.mjs';
import {createControlCapacity, isEmergencyControl} from '../../../core/api/control-capacity.mjs';
import {controlCandidateWindow, observeReadQuotas, projectReadQuotas, staggerRead,
  validateReadFields} from '../../../core/api/control-read.mjs';
import {createReconciliation, isReceiptPath} from '../../../core/api/control-reconciliation.mjs';
import {createAccountScope} from './account-scope.mjs';
import {orgalphaAppId} from './spi-protocol.mjs';
import {label, oceanPaths as p, oceanLogPaths as log, OceanDeadlineError, OceanGrantUnavailableError} from './ocean-data.mjs';
import {OceanRateLimitError} from './ocean-throttle.mjs';
import {hasFields, isFingerprint, isRecord, parseServerJson} from './server-config.mjs';
import {createOrgalphaGet, deliverySocket, grantVersion, projectionVersion, isOceanReadDenied} from './ocean-transport.mjs';
import {createOrgalphaWriter} from './writer.mjs';
import {canControl, controlPolicy, validReceipt} from './gateway-policy.mjs';
import {bindEvidence, openControlLedger} from './gateway-ledger.mjs';
import {validateEvidence, verifyControl} from './gateway-evidence.mjs';
import {readControlDetail} from './ocean-detail.mjs';
import {isAmountFen, readEvidence, matches} from './operations-evidence.mjs';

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

function filteredInventory(path, params) {
  return (path === p.marketing || path === p.standard) && Object.hasOwn(params, 'filtering');
}

function requirePromotionFilter({page, page_size, filtering}) {
  if (page !== 1 || page_size !== 20 || typeof filtering !== 'string') reject(400);
  const match = /^\{"status_first":"PROMOTION_STATUS_ALL","ids":(\[[1-9]\d{0,18}(?:,[1-9]\d{0,18}){0,19}\])\}$/u.exec(filtering);
  if (!match) reject(400);
  idList(match[1]);
}

function requireProjectFilter({page, page_size, filtering}) {
  if (page !== 1 || page_size !== 100 || typeof filtering !== 'string') reject(400);
  const match = /^\{"status_first":"ALL","project_ids":(\[[1-9]\d{0,18}(?:,[1-9]\d{0,18}){0,19}\])\}$/u.exec(filtering);
  if (!match) reject(400);
  idList(match[1]);
}

export function readAccounts(policy, path, params) {
  if (path === 'directory' || path === 'candidateDirectory') {
    const ids = directoryAccounts(policy, path, params);
    if (!ids) reject(403);
    return ids;
  }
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
  const optional = policy.policyVersion && (path === p.marketing || path === p.standard) ? ['filtering'] : [];
  if (!hasFields(params, path === p.costs ? fields : ['advertiser_id', ...fields], optional)) reject(400);
  const ids = path === p.costs ? idList(params.account_ids) : [params.advertiser_id];
  if (!ids.every(id => policy.policyVersion ? validProjectAccount(id) : policy.collectionAccountIds.includes(id))) reject(403);
  if (fields.includes('page')) requirePage(params);
  if (filteredInventory(path, params)) {
    if (policy.collectionAccountIds && !policy.collectionAccountIds.includes(params.advertiser_id)) reject(403);
    if (path === p.standard) requireProjectFilter(params);
    else requirePromotionFilter(params);
  }
  if (path === p.audience) {
    if (!hasFields(params.page_info, page, []) || typeof params.filtering !== 'string' ||
        !/^\{"project_id":[1-9]\d{0,31},"first_status":"ALL_INCLUDE_DELETED"\}$/u.test(params.filtering)) reject(400);
    requirePage(params.page_info);
  }
  if (path === p.tools) idList(params.project_ids);
  if (path === p.report && (!topic.has(params.data_topic) || !Array.isArray(params.filters) || params.filters.length)) reject(400);
  if (path === p.reportConfig && (!Array.isArray(params.data_topics) || params.data_topics.length !== 1 ||
      !topic.has(params.data_topics[0]))) reject(400);
  validateReadFields(p, log, path, params, 10);
  return ids;
}
const maxBody = 128 * 1024;
const maxReply = 12 * 1024 * 1024;
class DirectoryChangedBeforeRead extends OceanGrantUnavailableError {
  kind = 'directoryChange';
}
const knownKinds = ['business', 'http', 'authorization', 'transport', 'timeout', 'unavailable', 'uncertain', 'cooldown', 'capacity'];

function readRange(path, params) {
  if (path === p.costs) return [params.start_date, params.end_date];
  if (![p.rooms, p.report, log.list].includes(path)) return null;
  return [params.start_time, params.end_time].map(value => value.slice(0, 10));
}

export async function scopeAllows(membership, ids, range) {
  const checks = ids.map(id => membership.allowAccount('orgalpha', id));
  if (range) checks.push(...ids.map(id => membership.allowRange('orgalpha', id, ...range)));
  return (await Promise.all(checks)).every(value => value === true);
}

export function authorizeRequest(policy, enabled, method, url, body) {
  if (method === 'GET' && url === '/status' && body === undefined) return {type: 'status'};
  if (method === 'GET' && url === '/preview' && policy.policyVersion && body === undefined) return {type: 'preview'};
  if (policy.collectionPaused || method !== 'POST') reject(403);
  if (url === '/read') {
    if (!hasFields(body, ['path', 'params'], [])) reject(400);
    const ids = readAccounts(policy, body.path, body.params);
    return {type: 'read', ids, range: readRange(body.path, body.params), ...body};
  }
  if (enabled !== true || !['/write', '/control'].includes(url)) reject(403);
  if (!isRecord(body)) reject(400);
  const {command, ...receipt} = body;
  if (policy.policyVersion) {
    if (receipt.policyVersion !== policy.policyVersion) reject(403);
    if (!isFingerprint(receipt.approvalDigest) || !positive(receipt.deadlineAt)) reject(400);
    delete receipt.approvalDigest;
    delete receipt.policyVersion;
    delete receipt.deadlineAt;
  }
  if (!isRecord(command) || !validReceipt(receipt)) reject(400);
  if (!canControl(policy, command.accountId, command, body.evidence?.before)) reject(403);
  const plan = validateEvidence(body);
  checkGuardAuthorization(policy, body, Date.now());
  checkManagedCommand(policy, body);
  return {type: 'write', ids: [command.accountId], plan, ...body};
}

function recordedCommand(op) {
  const {requestId, step, command, evidence, policyVersion, approvalDigest, deadlineAt} = op;
  return {requestId, step, command: bindEvidence(command, evidence),
    ...(policyVersion && {evidence, policyVersion, approvalDigest, deadlineAt})};
}

function receiptResult(row) {
  if (['accepted', 'verified'].includes(row.state)) return {ok: true};
  if (['cancelled', 'rejected'].includes(row.state)) return {ok: false};
  reject(409, 'uncertain');
}

async function legacyAccounts(membership, policy, get) {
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
  return accounts;
}

const recoveryPaths = new Set([p.standard, p.marketing, p.parents, p.tools, p.audience]);
const writeWindow = 8_500;

export function createReadService(input, {enabled = false, ledgerPath, socketPath = deliverySocket, snapshotPath,
  project = false, candidate = false, isolatedFile, sourcePriority} = {}) {
  if (![enabled, candidate, project].every(value => typeof value === 'boolean') ||
      project && (input != null || snapshotPath !== undefined) || isolatedFile !== undefined && (!project || enabled) ||
      candidate && (enabled || ledgerPath) || enabled && project && !ledgerPath) {
    throw new TypeError('企业甲项目服务的运行模式无效');
  }
  const legacy = project ? null : controlPolicy(input);
  const legacyVersion = !project && createHash('sha256').update(JSON.stringify(legacy)).digest('hex');
  const load = project ? projectPolicySource('orgalpha', isAmountFen, parseControlJson, isolatedFile, candidate) : () => legacy;
  const directory = createControlDirectory('orgalpha', sourcePriority);
  const writable = enabled === true && (project || legacy.actions.length > 0) && Boolean(ledgerPath);
  if (writable && (socketPath !== deliverySocket || snapshotPath !== undefined)) {
    throw new TypeError('调控须使用企业甲专用授权通道和账户范围');
  }
  const membership = project ? null : createAccountScope({snapshotPath});
  const oceanReadQuotas = project ? projectReadQuotas('orgalpha', p) : legacy.oceanReadQuotas;
  const platform = createOrgalphaGet({socketPath, appId: orgalphaAppId, oceanReadQuotas});
  const capacity = createControlCapacity(p, platform.readTiming, project);
  const run = candidate && controlCandidateWindow();
  const write = writable && createOrgalphaWriter({socketPath, appId: orgalphaAppId, now: Date.now});
  const ledger = ledgerPath && (writable || project) ? openControlLedger(ledgerPath) : null;
  const stopping = new AbortController();
  const secret = randomBytes(32);


  function requirePolicy(policy) {
    if (policy && load() !== policy) {
      directory.clear();
      reject(503, 'unavailable');
    }
  }

  function current(scope, context) {
    return directory.current(scope, context.auth, context.policy);
  }

  async function authorization(policy, signal, fresh) {
    const salt = policy?.policyVersion ? createHmac('sha256', secret).update(policy.policyVersion).digest() : secret;
    const auth = await projectionVersion(socketPath, salt, project || fresh, signal);
    return bind(policy, signal, salt, auth);
  }

  function bind(policy, signal, salt, auth) {
    const same = after => auth.revision === after.revision && auth.expiresAt === after.expiresAt;
    const context = {auth, policy, salt, signal, unchanged, requireCurrent, read};
    check();

    function check(scope) {
      signal.throwIfAborted();
      requirePolicy(policy);
      if (auth.expiresAt <= Date.now() || scope && !current(scope, context)) reject(503, 'unavailable');
    }

    async function unchanged(force) {
      if (!same(await projectionVersion(socketPath, salt, project || force, signal))) {
        directory.clear();
        reject(503, 'unavailable');
      }
      check();
    }

    async function requireCurrent(ids, range) {
      if (membership && !await scopeAllows(membership, ids, range)) {
        directory.clear();
        reject(403);
      }
      check();
    }

    function read(scope, renewBeforeSend = false, emergency = false) {
      let admitted = false;
      const verify = grant => {
        try { check(renewBeforeSend && !admitted ? undefined : scope); }
        catch (error) {
          if (error.kind === 'unavailable') throw new OceanGrantUnavailableError('企业甲调控授权已变更');
          throw error;
        }
        if (!same(grantVersion(grant, salt))) throw new OceanGrantUnavailableError('企业甲授权已变更');
        if (renewBeforeSend && !admitted && !current(scope, context)) throw new DirectoryChangedBeforeRead();
        admitted = true;
      };
      return (path, params, limit) => {
        check(renewBeforeSend ? undefined : scope);
        const deadline = limit ? AbortSignal.any([signal, limit]) : signal;
        const get = () => platform(path, params, deadline, verify, emergency);
        return run ? run(get, deadline) : get();
      };
    }
    return context;
  }

  async function recover(accountId, inspect, signal) {
    const context = await authorization(null, signal, true);
    const get = context.read();
    const collectionAccountIds = [accountId];
    await verifySelectedAccounts({get}, 'orgalpha', collectionAccountIds, sourcePriority);
    const result = await inspect((path, params, limit) => {
      if (!recoveryPaths.has(path) || params?.advertiser_id !== accountId) reject(403);
      readAccounts({collectionAccountIds}, path, params);
      return get(path, params, limit);
    });
    await context.unchanged(true);
    return result;
  }

  const reconcile = ledger && createReconciliation({ledger, bindEvidence, validateEvidence,
    readControlDetail, readEvidence, matches, oceanPaths: p, recover: isolatedFile === undefined ? recover : undefined});

  async function accountScope(op, context) {
    const {policy, auth, signal, read, unchanged, requireCurrent} = context;
    const get = read(undefined, false, isEmergencyControl(op));
    const selectedOnly = filteredInventory(op.path, op.params);
    const scope = await directory.access(op, {auth, policy, signal, unchanged: () => unchanged(false),
      async get(path, params, limit) {
        if (selectedOnly && op.independent) reject(403);
        if (project && !candidate && op.path === 'directory' && path === p.grants) {
          await staggerRead('orgalpha', op, p, signal);
        }
        return get(path, params, limit);
      },
      legacyAccounts: membership && (async () => {
        const accounts = await legacyAccounts(membership, policy, get);
        const ids = new Set(accounts.map(a => a.accountId));
        if (!ids.size || accounts.length !== ids.size || accounts.some(a => !policy.collectionAccountIds.includes(a.accountId))) {
          reject(403);
        }
        await requireCurrent([...ids]);
        return accounts;
      })});
    signal.throwIfAborted();
    requirePolicy(policy);
    if (!current(scope, context)) reject(503, 'unavailable');
    if (selectedOnly && scope.once) reject(403);
    if (!op.ids.every(id => scope.ids.has(id))) reject(403);
    return scope;
  }

  async function execute(op, context, scope, original, until) {
    const {command, requestId, step, plan} = op;
    const {policy, signal, auth, salt, read, requireCurrent, unchanged} = context;
    const record = project ? original : {...original, evidence: op.evidence, policyVersion: legacyVersion,
      approvalDigest: original.command.evidenceHash, deadlineAt: until};
    const first = step === 2 && ledger.lookup({requestId, step: 1});
    const previousStep = !project && first?.state === 'accepted';
    if (step === 2 && (!first || first.state !== 'verified' && !previousStep ||
        first.createdAt > Date.now())) reject(409, 'uncertain');
    const deadlineAt = Math.min(until, auth.expiresAt, first ? first.createdAt + 60_000 : Infinity);
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) reject(409, 'timeout');
    const limit = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
    const get = read(scope, false, isEmergencyControl(op));
    const verify = () => verifyControl(capacity.admit({get, command, deadlineAt, revision: auth.revision}), plan, step, limit);
    const tracking = ledger.track(record);
    let sending = false;
    function permit() {
      limit.throwIfAborted();
      requirePolicy(policy);
      checkGuardAuthorization(policy, record, Date.now());
      if (Date.now() >= deadlineAt || !current(scope, context) ||
          !canControl(policy, command.accountId, command, op.evidence?.before)) reject(503, 'unavailable');
    }
    function deny() {
      directory.clear(scope);
    }
    async function check() {
      permit();
      if (project) {
        const client = {get: (path, params) => get(path, params, limit)};
        try { await recheckSelectedAccount(client, 'orgalpha', scope.accounts, command.accountId); }
        catch (error) { deny(); throw error; }
      } else await requireCurrent(op.ids);
      permit();
    }
    function beforeSend() {
      permit();
      ledger.markSending({...record, now: Date.now()}, policy);
      permit();
      sending = true;
    }
    function cancelUnsent() {
      const row = ledger.cancel({...record, now: Date.now()});
      if (row.phase === 'sending') {
        ledger.settle({...record, now: Date.now(), state: 'rejected', receipt: {notSent: true}});
        return {ok: false};
      }
      return receiptResult(row);
    }

    if (previousStep) {
      permit();
      const value = await verify();
      permit();
      const now = Date.now();
      ledger.settle({requestId, step: 1, command: {...record.command, layer: 'promotion'},
        now, state: 'verified', receipt: {source: 'gateway', observedAt: now, value}});
    }
    permit();
    const result = ledger.reserve({...record, now: Date.now()}, policy);
    if (!result.fresh) return receiptResult(result);
    try {
      if (!previousStep) await verify();
      await unchanged(true);
      permit();
      const response = await write({...command, signal: limit}, {...auth, salt, deadlineAt, check, beforeSend, deny,
        ...tracking.observer});
      if (!sending) return cancelUnsent();
      const receipt = tracking.result();
      if (typeof response?.ok !== 'boolean' || !receipt && (response.ok || Object.keys(response).length !== 1)) {
        reject(409, 'uncertain');
      }
      ledger.settle({...record, now: Date.now(), state: response.ok ? 'accepted' : 'rejected',
        receipt: receipt ?? {notSent: true}});
      await unchanged(true);
      await requireCurrent(op.ids);
      permit();
      return {ok: response.ok};
    } catch (error) {
      if (!sending) {
        cancelUnsent();
        if (project && error instanceof ControlStateConflict && error.change) {
          permit();
          return {ok: false, change: error.change};
        }
        throw error;
      }
      if (ledger.lookup(record)?.phase === 'sending') tracking.preserve();
      reject(409, 'uncertain');
    }
  }

  async function handle(op, context, until) {
    const {policy, signal, auth, requireCurrent, unchanged, read} = context;
    if (op.type === 'status' || op.type === 'preview') {
      const allowed = writable || op.type === 'preview';
      if (membership && allowed) await requireCurrent(policy.controlAccountIds);
      return directory.limits(auth, policy, allowed);
    }
    const record = op.type === 'write' && recordedCommand(op);
    if (record) {
      const prior = ledger.lookup(record);
      if (prior) return receiptResult(prior);
      if (Date.now() >= until) reject(409, 'timeout');
    }
    if (project && !candidate && op.path === p.standard) await staggerRead('orgalpha', op, p, signal);
    let scope = await accountScope(op, context);
    if (op.path === 'directory' || op.path === 'candidateDirectory') return scope.accounts;
    await requireCurrent(op.ids, op.range);
    if (record) {
      if (!current(scope, context) || !project && scope.ids.size !== policy.collectionAccountIds.length) reject(403);
      return execute(op, context, scope, record, until);
    }
    const startedAt = Date.now();
    let data;
    try {
      data = await read(scope, project)(op.path, op.params);
    } catch (error) {
      if (!(error instanceof DirectoryChangedBeforeRead)) throw error;
      await unchanged(true);
      scope = await accountScope(op, context);
      await requireCurrent(op.ids, op.range);
      data = await read(scope)(op.path, op.params);
    }
    await unchanged(false);
    if (!current(scope, context)) {
      const renewed = await accountScope(op, context);
      await unchanged(false);
      if (!current(renewed, context)) reject(503, 'unavailable');
    }
    await requireCurrent(op.ids, op.range);
    const observation = {path: op.path, params: op.params, data, startedAt, revision: auth.revision};
    if (writable) capacity.observe(observation);
    reconcile?.observe(observation);
    return data;
  }

  const server = createServer({maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 8000},
    upstreamHandler('orgalpha', 'control', async (req, res) => {
    const disconnected = new AbortController();
    res.once('close', () => { if (!res.writableEnded) disconnected.abort(); });
    const writing = ['/write', '/control'].includes(req.url);
    const startedAt = Date.now();
    const lifetime = AbortSignal.any([disconnected.signal, stopping.signal, AbortSignal.timeout(writing ? writeWindow : 26_000)]);
    const timeout = () => reply(res, writing ? 409 : 503, {kind: writing ? 'uncertain' : 'timeout', code: null});
    lifetime.addEventListener('abort', timeout, {once: true});
    let signal = lifetime;
    let auth, op;
    try {
      const body = await readBody(req);
      signal.throwIfAborted();
      if (isReceiptPath(req.url)) {
        if (!project || !reconcile || req.method !== 'POST') reject(403);
        return reply(res, 200, {data: await reconcile.handle(req.url, body)});
      }
      const policy = load();
      const versions = req.headersDistinct['x-policy-version'] ?? [];
      if (project ? versions.length !== 1 || versions[0] !== policy.policyVersion : versions.length) reject(403);
      op = authorizeRequest(policy, writable, req.method, req.url, body);
      const etags = req.headersDistinct['if-match'] ?? [];
      if (writing && (etags.length > 1 || project && (etags.length !== 1 || !/^"[a-f0-9]{64}"$/u.test(etags[0])))) reject(403);
      const until = Math.min(startedAt + writeWindow, op.deadlineAt ?? Infinity);
      if (writing && project) {
        if (op.deadlineAt > startedAt + 10_000) reject(400);
        const remaining = until - Date.now();
        if (remaining <= 0 && !ledger.lookup(recordedCommand(op))) reject(409, 'timeout');
        if (remaining > 0) signal = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
      }
      directory.prepare(op, policy);
      const context = await authorization(policy, signal, writing || writable && op.type === 'status');
      auth = context.auth;
      if (writing && etags.length && etags[0] !== '"' + auth.revision + '"') reject(403);
      const data = await handle(op, context, until);
      signal.throwIfAborted();
      requirePolicy(policy);
      reply(res, 200, {data, ...auth});
    } catch (error) {
      const denied = isOceanReadDenied(error);
      if (denied && !op?.independent) directory.clear();
      const timeout = signal.aborted || error instanceof OceanDeadlineError;
      const kind = knownKinds.includes(error.kind) ? error.kind : timeout ? 'timeout' :
        error instanceof OceanGrantUnavailableError ? 'unavailable' : denied ? 'authorization' :
        error.status === 503 ? 'unavailable' : 'transport';
      const limited = error instanceof OceanRateLimitError;
      const status = limited ? 429 : kind === 'unavailable' ? 503 :
        [400, 403, 404, 405, 409, 413, 415, 503].includes(error.status) ? error.status : 502;
      reportFailure(kind);
      reply(res, status, {kind, code: Number.isSafeInteger(error.code) ? error.code : null, ...auth,
        ...(limited && {retryAfterMs: error.retryAfterMs, cooldownScope: error.cooldownScope})});
    } finally {
      lifetime.removeEventListener('abort', timeout);
    }
  }));
  if (project && !candidate && socketPath === deliverySocket) observeOutbound(server, 'orgalpha', 'control');
  server.maxConnections = 32;
  server.setTimeout(30_000, socket => socket.destroy());
  server.shutdown = () => {
    stopping.abort();
    server.close();
  };
  if (project && !candidate && socketPath === deliverySocket) observeReadQuotas(server, p, platform.readStats);
  server.once('close', () => {
    if (reconcile) reconcile.stop();
    ledger?.close();
  });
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

export function serviceOptions(env) {
  const project = env.OE_CONTROL_PROJECT === '1';
  const candidate = env.OE_CANDIDATE === '1';
  const enabled = env.OE_CONTROL_ENABLE === '1';
  const runtime = project && candidate ? '/run/oe-control-orgalpha-shadow' : '/run/oe-control-orgalpha';
  const tracks = !candidate && (project || enabled);
  if (env.OE_TENANT !== 'orgalpha' || env.OE_APP_ID !== orgalphaAppId || env.RUNTIME_DIRECTORY !== runtime ||
      ![undefined, '0', '1'].includes(env.OE_CONTROL_PROJECT) || ![undefined, '0', '1'].includes(env.OE_CANDIDATE) ||
      !['0', '1'].includes(env.OE_CONTROL_ENABLE) || candidate && (!project || enabled) ||
      tracks && env.STATE_DIRECTORY !== '/var/lib/oe-control-orgalpha') throw new Error('企业甲运行环境无效');
  const ledgerPath = tracks ? join(env.STATE_DIRECTORY, 'receipts.sqlite3') : undefined;
  return {enabled, ledgerPath, project, candidate};
}

async function main(env) {
  const options = serviceOptions(env);
  const input = options.project ? null : await loadPolicy(env.CREDENTIALS_DIRECTORY, options.enabled);
  const sourcePriority = options.project && await loadSourcePriority('orgalpha', env.CREDENTIALS_DIRECTORY);
  const service = createReadService(input, {...options, sourcePriority});
  await listenReadService(service, join(env.RUNTIME_DIRECTORY, 'api.sock'));
  const stop = () => service.shutdown();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
if (import.meta.main) main(process.env).catch(() => {
  console.error('企业甲巨量网关配置或依赖校验失败');
  process.exitCode = 1;
});
