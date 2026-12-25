import {observeOutbound, reportFailure, upstreamHandler} from './outbound.mjs';
import {createHash, createHmac, randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {parseBody} from './gateway.mjs';
import {readProjection} from './delivery.mjs';
import {controlPolicy, checkAction, readAccounts, reject} from './control-policy.mjs';
import {checkGuardAuthorization, checkManagedCommand, ControlStateConflict, projectPolicySource} from './control-project.mjs';
import {createControlDirectory} from './control-directory.mjs';
import {createControlCapacity, isEmergencyControl} from './control-capacity.mjs';
import {verifySelectedAccounts, recheckSelectedAccount} from './control-accounts.mjs';
import {validateEvidence, verifyControl} from './control-evidence.mjs';
import {bindEvidence} from './control-ledger.mjs';
import {createReconciliation, isReceiptPath} from './control-reconciliation.mjs';
import {requireApplication} from './applications.mjs';
import {controlCandidateWindow, observeReadQuotas, projectReadQuotas, staggerRead} from './control-read.mjs';

export {bindEvidence};

const delivery = '/run/oe-core-grant-orgbravo.sock';
const maxBody = 128 * 1024;
const maxReply = 12 * 1024 * 1024;
const knownKinds = ['business', 'http', 'authorization', 'transport', 'timeout', 'unavailable', 'uncertain', 'cooldown', 'capacity'];
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);

export function authorizeRequest(runtime, policy, enabled, method, url, body) {
  const project = Boolean(policy.policyVersion);
  if (method === 'GET' && body === undefined) {
    if (url === '/status') return {type: 'status'};
    if (project && url === '/preview') return {type: 'preview'};
  }
  if (method !== 'POST') reject(405);
  if (policy.collectionPaused) reject(403);
  if (url === '/read') {
    if (!runtime.hasFields(body, ['path', 'params'], [])) reject(400);
    const ids = readAccounts(runtime, policy, body.path, body.params);
    return {type: 'read', ids, ...body};
  }
  if (url !== '/control') reject(404);
  if (!enabled) reject(403);
  const required = ['requestId', 'step', 'command', 'evidence'];
  if (project) required.push('deadlineAt', 'approvalDigest', 'policyVersion');
  if (!runtime.hasFields(body, required, []) || !runtime.isAccountId(body.requestId) ||
      ![1, 2].includes(body.step) || !runtime.isRecord(body.command)) reject(400);
  if (project && (body.policyVersion !== policy.policyVersion || !digest(body.approvalDigest) ||
      !Number.isSafeInteger(body.deadlineAt) || body.deadlineAt <= 0)) reject(400);
  checkAction(policy, body.command, body.evidence?.before);
  try { validateEvidence({runtime, ...body}); } catch { reject(400); }
  checkGuardAuthorization(policy, body, Date.now());
  checkManagedCommand(policy, body);
  return {type: 'control', ids: [body.command.accountId], ...body};
}

function priorResult(row) {
  if (['accepted', 'verified'].includes(row.state)) return {ok: true};
  if (['cancelled', 'rejected'].includes(row.state)) return {ok: false};
  reject(409, 'uncertain');
}

function parsePolicy(bytes) {
  return parseBody(new TextDecoder('utf-8', {fatal: true}).decode(bytes));
}

export function createControlService({runtime, appId, policy: input, ledger, enabled = false, candidate = false,
  socketPath = delivery, project = false, policyPath, sourcePriority}) {
  requireApplication('orgbravo', appId);
  const classic = project ? undefined : controlPolicy(runtime, input);
  if (![enabled, candidate, project].every(value => typeof value === 'boolean') ||
      project && input !== undefined || candidate && ledger ||
      policyPath !== undefined && (!project || enabled) ||
      enabled && (candidate || !ledger || !project && !classic.actions.length || socketPath !== delivery)) {
    throw new TypeError('企业乙调控缺少独立授权或持久化账本');
  }
  const load = project ? projectPolicySource('orgbravo', runtime.isAmountFen, parsePolicy, policyPath, candidate)
    : () => classic;
  const directory = createControlDirectory('orgbravo', sourcePriority);
  const {current} = directory;
  const legacyVersion = !project && createHash('sha256').update(JSON.stringify(classic)).digest('hex');
  const oceanReadQuotas = project ? projectReadQuotas('orgbravo', runtime.oceanPaths) : classic.oceanReadQuotas;
  const platform = runtime.createOrgbravoGet({socketPath, appId, oceanReadQuotas});
  const capacity = createControlCapacity(runtime.oceanPaths, platform.readTiming, true);
  const run = candidate && controlCandidateWindow();
  const write = enabled && runtime.createOrgbravoWriter({socketPath, appId, now: Date.now});
  const secret = randomBytes(32);
  const saltFor = policy => policy?.policyVersion
    ? createHmac('sha256', secret).update(policy.policyVersion).digest() : secret;
  const stopping = new AbortController();
  const requests = new Set();

  async function version(policy) {
    const grant = await readProjection(socketPath, appId);
    return runtime.orgbravoGrantVersion(grant, saltFor(policy));
  }

  async function unchanged(before, policy) {
    const after = await version(policy);
    if (after.revision !== before.revision || after.expiresAt !== before.expiresAt) {
      directory.clear();
      reject(503, 'unavailable');
    }
  }

  function guard(auth, policy, scope, signal) {
    signal.throwIfAborted();
    if (policy && load() !== policy || auth.expiresAt <= Date.now() || scope && !current(scope, auth, policy)) {
      reject(503, 'unavailable');
    }
  }

  function scopedGet(auth, policy, scope, signal, emergency) {
    const salt = saltFor(policy);
    const check = () => guard(auth, policy, scope, signal);
    return (path, params, limit) => {
      check();
      const deadline = limit ? AbortSignal.any([signal, limit]) : signal;
      const query = () => platform(path, params, deadline, {...auth, salt, check}, emergency);
      return candidate ? run(query, deadline) : query();
    };
  }

  async function accountScope(op, auth, policy, signal) {
    const get = scopedGet(auth, policy, undefined, signal, isEmergencyControl(op));
    const scope = await directory.access(op, {auth, policy, signal,
      async get(path, params, limit) {
        if (project && !candidate && op.path === 'directory' && path === runtime.oceanPaths.grants) {
          await staggerRead('orgbravo', op, runtime.oceanPaths, signal);
        }
        return get(path, params, limit);
      },
      unchanged: () => unchanged(auth, policy)});
    guard(auth, policy, scope, signal);
    if (!op.ids.every(id => scope.ids.has(id))) reject(403);
    return scope;
  }

  async function recover(accountId, inspect, signal) {
    const auth = await version();
    const get = scopedGet(auth, undefined, undefined, signal, false);
    await verifySelectedAccounts({get}, 'orgbravo', [accountId], sourcePriority);
    const value = await inspect((path, params, deadline) => {
      const {standard, marketing, parents, audience} = runtime.oceanPaths;
      if (![standard, marketing, parents, audience].includes(path) || params?.advertiser_id !== accountId) reject(403);
      readAccounts(runtime, {collectionAccountIds: [accountId]}, path, params);
      return get(path, params, deadline);
    });
    await unchanged(auth);
    return value;
  }

  const reconcile = ledger && createReconciliation({ledger, bindEvidence,
    validateEvidence: data => validateEvidence({runtime, ...data}), readControlDetail: runtime.readControlDetail,
    readEvidence: runtime.readEvidence, matches: runtime.matches, oceanPaths: runtime.oceanPaths,
    recover: policyPath === undefined ? recover : undefined});

  async function execute(op, auth, policy, signal, gatewayDeadline) {
    const {command, requestId, step, evidence} = op;
    const bound = bindEvidence(command, evidence);
    const record = {requestId, step, command: bound, evidence, deadlineAt: op.deadlineAt ?? gatewayDeadline,
      approvalDigest: op.approvalDigest ?? bound.evidenceHash, policyVersion: policy.policyVersion ?? legacyVersion};
    const prior = ledger.lookup(project ? record : {requestId, step, command: bound});
    if (prior) return priorResult(prior);
    const scope = await accountScope(op, auth, policy, signal);
    if (!project && scope.ids.size !== policy.collectionAccountIds.length) reject(403);
    const now = Date.now();
    if (record.deadlineAt <= now || record.deadlineAt > now + 10_000) reject(409, 'timeout');
    const first = step === 2 ? ledger.lookup({requestId, step: 1}) : null;
    const deadlineAt = Math.min(record.deadlineAt, gatewayDeadline, first ? first.createdAt + 60_000 : Infinity);
    if (deadlineAt <= now || step === 2 && !first) reject(409, 'uncertain');
    const limit = AbortSignal.any([signal, AbortSignal.timeout(deadlineAt - now)]);
    const get = scopedGet(auth, policy, scope, limit, isEmergencyControl(op));
    function check() {
      guard(auth, policy, scope, limit);
      if (Date.now() >= deadlineAt) reject(409, 'timeout');
      checkGuardAuthorization(policy, record, Date.now());
    }
    const verify = () => verifyControl({runtime, command, step, evidence, signal: limit,
      get: capacity.admit({get, command, deadlineAt, revision: auth.revision})});
    const previousStep = !project && first?.state === 'accepted';
    if (previousStep) {
      const value = await verify();
      check();
      ledger.settle({requestId, step: 1, command: {...bound, layer: 'promotion'}, state: 'verified',
        receipt: {source: 'gateway', observedAt: Date.now(), value}, now: Date.now()});
    }
    check();
    const reserved = ledger.reserve({...record, now: Date.now()}, policy);
    if (!reserved.fresh) return priorResult(reserved);
    const notSent = () => {
      const row = ledger.cancel({...record, now: Date.now()});
      if (row.phase === 'sending') {
        ledger.settle({...record, now: Date.now(), state: 'rejected', receipt: {notSent: true}});
      }
      return {ok: false};
    };
    const tracking = ledger.track(record);
    let outcomeUnknown = false;
    try {
      if (!previousStep) await verify();
      await unchanged(auth, policy);
      check();
      outcomeUnknown = true;
      const result = await write({...command, signal: limit}, {...auth, salt: saltFor(policy), deadlineAt, check,
        async recheck(deadline) {
          const client = {get: (path, params) => get(path, params, deadline)};
          try { await recheckSelectedAccount(client, 'orgbravo', scope.accounts, command.accountId); }
          catch (error) {
            directory.clear(scope);
            throw error;
          }
        },
        ...tracking.observer, markSending: () => ledger.markSending({...record, now: Date.now()}, policy),
        deny() { directory.clear(scope); }});
      const receipt = tracking.result();
      if (!receipt) {
        if (result.ok !== false || Object.keys(result).length !== 1) reject(409, 'uncertain');
        outcomeUnknown = false;
        return notSent();
      }
      if (receipt.ok !== result.ok) reject(409, 'uncertain');
      ledger.settle({...record, now: Date.now(), state: result.ok ? 'accepted' : 'rejected', receipt});
      await unchanged(auth, policy);
      guard(auth, policy, scope, limit);
      return {ok: result.ok};
    } catch (error) {
      if (!outcomeUnknown) {
        notSent();
        if (project && error instanceof ControlStateConflict && error.change) {
          check();
          return {ok: false, change: error.change};
        }
        throw error;
      }
      const row = ledger.lookup(record);
      if (row.phase === 'sending') tracking.preserve();
      if (row.phase === 'reserved') return notSent();
      reject(409, 'uncertain');
    }
  }

  async function handle(op, auth, policy, signal, gatewayDeadline) {
    guard(auth, policy, undefined, signal);
    if (op.type === 'status' || op.type === 'preview') {
      return directory.limits(auth, policy, enabled || op.type === 'preview');
    }
    if (op.type === 'control') return execute(op, auth, policy, signal, gatewayDeadline);
    if (project && !candidate && op.path === runtime.oceanPaths.standard) {
      await staggerRead('orgbravo', op, runtime.oceanPaths, signal);
    }
    const scope = await accountScope(op, auth, policy, signal);
    if (op.path === 'directory' || op.path === 'candidateDirectory') return scope.accounts;
    const startedAt = Date.now();
    const data = await scopedGet(auth, policy, scope, signal, false)(op.path, op.params);
    await unchanged(auth, policy);
    guard(auth, policy, undefined, signal);
    if (!current(scope, auth, policy)) await accountScope(op, auth, policy, signal);
    const observation = {path: op.path, params: op.params, data, startedAt, revision: auth.revision};
    if (enabled) capacity.observe(observation);
    reconcile?.observe(observation);
    return data;
  }

  const server = createServer({maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 8000},
    upstreamHandler('orgbravo', 'control', async (req, res) => {
    const finished = Promise.withResolvers();
    requests.add(finished.promise);
    const disconnected = new AbortController();
    res.once('close', () => { if (!res.writableEnded) disconnected.abort(); });
    const writing = req.url === '/control';
    const duration = writing ? 8_500 : 26_000;
    const gatewayDeadline = Date.now() + duration;
    const signal = AbortSignal.any([disconnected.signal, stopping.signal, AbortSignal.timeout(duration)]);
    const timeout = () => reply(res, writing ? 409 : 503, {kind: writing ? 'uncertain' : 'timeout', code: null});
    signal.addEventListener('abort', timeout, {once: true});
    let auth, op;
    try {
      const body = await readBody(req);
      signal.throwIfAborted();
      if (project && req.method === 'POST' && isReceiptPath(req.url)) {
        if (!reconcile || candidate) reject(403);
        return reply(res, 200, {data: await reconcile.handle(req.url, body)});
      }
      const policy = load();
      const versions = req.headersDistinct['x-policy-version'] ?? [];
      if (project && (versions.length !== 1 || versions[0] !== policy.policyVersion) ||
          !project && versions.length) reject(403);
      op = authorizeRequest(runtime, policy, enabled, req.method, req.url, body);
      const match = req.headersDistinct['if-match'] ?? [];
      if (writing && (project && (match.length !== 1 || !/^"[a-f0-9]{64}"$/u.test(match[0])) || match.length > 1)) reject(403);
      if (writing && project && op.deadlineAt > gatewayDeadline + 1_500) reject(400);
      directory.prepare(op, policy);
      auth = await version(policy);
      if (writing && match.length && match[0] !== '"' + auth.revision + '"') reject(403);
      const data = await handle(op, auth, policy, signal, gatewayDeadline);
      guard(auth, policy, undefined, signal);
      reply(res, 200, {data, ...auth});
    } catch (error) {
      const denied = runtime.isOceanReadDenied(error);
      if (denied && !op?.independent) directory.clear();
      const expired = signal.aborted || error instanceof runtime.OceanDeadlineError;
      const kind = knownKinds.includes(error.kind) ? error.kind : expired ? 'timeout' :
        error instanceof runtime.OceanGrantUnavailableError ? 'unavailable' : denied ? 'authorization' :
        error.status === 503 ? 'unavailable' : 'transport';
      const limited = error instanceof runtime.OceanRateLimitError;
      const status = limited ? 429 : kind === 'unavailable' ? 503 :
        [400, 403, 404, 405, 409, 413, 415, 503].includes(error.status) ? error.status : 502;
      reportFailure(kind);
      reply(res, status, {kind, code: Number.isSafeInteger(error.code) ? error.code : null, ...auth,
        ...(limited && {retryAfterMs: error.retryAfterMs, cooldownScope: error.cooldownScope})});
    } finally {
      signal.removeEventListener('abort', timeout);
      requests.delete(finished.promise);
      finished.resolve();
    }
  }));
  if (project && !candidate && socketPath === delivery) observeOutbound(server, 'orgbravo', 'control');
  let closing;
  server.shutdown = () => {
    closing ??= (async () => {
      const stopped = once(server, 'close');
      stopping.abort();
      server.close();
      await stopped;
      await Promise.allSettled(requests);
    })();
    return closing;
  };
  if (project && !candidate && socketPath === delivery) observeReadQuotas(server, runtime.oceanPaths, platform.readStats);
  server.once('close', () => reconcile?.stop());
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
  try { return parseBody(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks))); }
  catch { reject(400); }
}

function reply(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  const text = JSON.stringify(body);
  if (Buffer.byteLength(text) > maxReply) return reply(res, 502, {kind: 'unavailable', code: null});
  res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close'});
  res.end(text);
}
