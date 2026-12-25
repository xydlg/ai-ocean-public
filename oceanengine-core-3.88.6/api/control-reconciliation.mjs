import {isDeepStrictEqual} from 'node:util';
import {checkGuardBudget} from './control-project.mjs';

const readMs = 25_000;
const verifyMs = 30_000;
const routes = new Set(['/receipt', '/cancel', '/verify', '/receipt-proof', '/receipt-review']);
export const isReceiptPath = path => routes.has(path);
const maxBytes = 16 * 1024 * 1024;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const id = value => typeof value === 'string' && /^[1-9]\d{0,31}$/u.test(value);
const exact = (data, fields) => data && typeof data === 'object' && !Array.isArray(data) &&
  Object.keys(data).length === fields.length && fields.every(field => Object.hasOwn(data, field));
const keyOf = ({requestId, step}) => requestId + '/' + step;
const eligible = row => ['sending', 'sent'].includes(row?.phase) &&
  (['pending', 'accepted', 'uncertain'].includes(row.state) || row.rejectionConfirmed === false) &&
  Number.isSafeInteger(row.sentAt) && row.command && row.evidence;
const pageKey = (path, params) => JSON.stringify([path, params.advertiser_id, params.filtering,
  params.page ?? params.page_info?.page, params.page_size ?? params.page_info?.page_size]);

function fail(status) {
  throw Object.assign(new Error('调控回执或独立回读与原请求不符'), {status, kind: status === 409 ? 'uncertain' : 'authorization'});
}

function stateOf(row) {
  if (!row) return {state: 'missing', createdAt: null, updatedAt: null};
  const {state, createdAt, updatedAt} = row;
  return {state, createdAt, updatedAt};
}

export function createReconciliation({ledger, bindEvidence, validateEvidence, readControlDetail, readEvidence,
  matches, oceanPaths, recover, now: clock = Date.now}) {
  const paths = new Set([oceanPaths.standard, oceanPaths.marketing, oceanPaths.parents, oceanPaths.audience]);
  const pages = new Map();
  const attempts = new Map();
  const closing = new AbortController();
  let bytes = 0, running = false;

  function remove(key) {
    bytes -= pages.get(key)?.size ?? 0;
    pages.delete(key);
  }

  function expire(now) {
    for (const [key, page] of pages) {
      if (page.until > now && bytes <= maxBytes && pages.size <= 1024) break;
      remove(key);
    }
  }

  function observe({path, params, data, startedAt, revision}) {
    if (!paths.has(path) || !Number.isSafeInteger(startedAt) || !revision) return;
    const receivedAt = clock();
    if (startedAt > receivedAt || receivedAt - startedAt > readMs ||
        !ledger.hasPendingRead(params.advertiser_id, startedAt)) return;
    const key = pageKey(path, params);
    const body = JSON.stringify(data);
    const size = Buffer.byteLength(body) + key.length;
    remove(key);
    if (size > maxBytes) return;
    pages.set(key, {revision, body, size, startedAt, receivedAt, until: performance.now() + readMs + verifyMs});
    bytes += size;
    expire(performance.now());
  }

  async function observedValue(plan, get, signal) {
    const controller = new AbortController();
    const deadline = AbortSignal.any([signal, controller.signal]);
    const read = (path, params) => get(path, params, deadline);
    try {
      const detail = await readControlDetail(read, plan.identity, () => controller.abort());
      deadline.throwIfAborted();
      checkGuardBudget(plan, detail);
      return readEvidence(detail, plan.identity);
    } finally {
      controller.abort();
    }
  }

  function complete(row, observed, source, matched) {
    const {requestId, step, command, evidence, approvalDigest, updatedAt: expectedUpdatedAt} = row;
    const key = {requestId, step, command, evidence, approvalDigest, expectedUpdatedAt, now: clock()};
    const receipt = {source, ...observed};
    if (!matched || !row.platform?.accepted) {
      ledger.observe({...key, observed: receipt});
      return stateOf(ledger.lookup(key));
    }
    ledger.settle({...key, state: 'verified', receipt});
    attempts.delete(keyOf(row));
    return stateOf(ledger.lookup({requestId, step}));
  }

  async function verify(body) {
    const {requestId, step, command, evidence, observed} = body;
    const fields = ['requestId', 'step', 'command', 'evidence', 'observed'];
    if (body.version === 2 && digest(body.approvalDigest)) fields.push('version', 'approvalDigest');
    if (!exact(body, fields) ||
        !exact(observed, ['observedAt', 'value']) || !Number.isSafeInteger(observed.observedAt)) fail(400);
    const plan = validateEvidence({step, command, evidence, review: true});
    const key = {requestId, step, command: bindEvidence(command, evidence), approvalDigest: body.approvalDigest};
    const existing = ledger.lookup(key);
    if (!existing) return stateOf(null);
    if (!matches(plan, step, observed.value)) fail(409);
    if (existing.state === 'verified') {
      if (body.version === 2 && (observed.observedAt < ledger.receipt(body).sentAt || observed.observedAt > clock())) fail(409);
      return stateOf(existing);
    }
    const row = ledger.details({requestId, step});
    const at = observed.observedAt;
    const now = clock();
    if (!eligible(row) || at > now || now - at > verifyMs || at < row.updatedAt ||
        row.phase === 'sending' && now <= row.deadlineAt) fail(409);
    expire(performance.now());
    let revision;
    const get = async (path, params) => {
      const page = pages.get(pageKey(path, params));
      if (!page || page.startedAt < Math.max(row.sentAt, row.updatedAt, at - readMs) ||
          page.receivedAt > at || revision && page.revision !== revision) fail(409);
      revision = page.revision;
      return JSON.parse(page.body);
    };
    const actual = await observedValue(plan, get, closing.signal);
    if (!isDeepStrictEqual(actual, observed.value)) fail(409);
    return complete(row, {observedAt: at, value: actual}, 'center', true);
  }

  function verifiedStep({requestId, step, command, evidence, policyVersion, approvalDigest}) {
    const plan = validateEvidence({step, command, evidence, review: true});
    const bound = bindEvidence(command, evidence);
    const row = ledger.verification({requestId, step, command: bound, evidence, policyVersion, approvalDigest});
    const {createdAt, sentAt, deadlineAt, updatedAt, receipt} = row;
    if (!isDeepStrictEqual(bound, row.command) || !isDeepStrictEqual(evidence, row.evidence) ||
        !exact(receipt, ['source', 'observedAt', 'value']) || !['gateway', 'center'].includes(receipt.source) ||
        ![createdAt, sentAt, deadlineAt, receipt.observedAt, updatedAt].every(Number.isSafeInteger) ||
        createdAt <= 0 || sentAt < createdAt || sentAt >= deadlineAt || deadlineAt > createdAt + 10_000 ||
        receipt.observedAt < sentAt || receipt.observedAt > updatedAt || updatedAt > clock() ||
        !matches(plan, step, receipt.value)) fail(409);
    return {version: 1, state: 'verified', requestId, step, command, approvalDigest, policyVersion,
      createdAt, sentAt, deadlineAt, updatedAt, ...receipt};
  }

  function receiptProof(body) {
    if (!exact(body, ['version', 'requestId', 'step', 'command', 'evidence', 'policyVersion', 'approvalDigest']) ||
        body.version !== 1 || !digest(body.policyVersion) || !digest(body.approvalDigest)) fail(400);
    const proof = verifiedStep(body);
    if (body.step === 2) {
      const first = verifiedStep({...body, step: 1, command: {...body.command, layer: 'promotion'}});
      if (first.updatedAt > proof.createdAt || proof.sentAt >= first.createdAt + 60_000) fail(409);
    }
    return proof;
  }

  async function handle(url, body) {
    if (!id(body?.requestId) || ![1, 2].includes(body.step)) fail(400);
    if (url === '/receipt-proof') return receiptProof(body);
    if (url === '/receipt-review') {
      const {version, step, command, evidence, observed, review} = body;
      if (!exact(body, ['version', 'requestId', 'step', 'approvalDigest', 'command', 'evidence',
          'expectedUpdatedAt', 'observed', 'review']) || version !== 2 || !digest(body.approvalDigest) ||
          !exact(review, ['reviewId', 'reviewer', 'reasonHash', 'officialRecord', 'disposition', 'checkedAt']) ||
          !exact(observed, ['observedAt', 'value']) || !Number.isSafeInteger(body.expectedUpdatedAt)) fail(400);
      validateEvidence({step, command, evidence, review: true});
      const result = ledger.resolve({...body, command: bindEvidence(command, evidence),
        observed: {source: 'center', ...observed}, now: clock()});
      attempts.delete(keyOf(body));
      return result;
    }
    if (url === '/verify') {
      const result = await verify(body);
      return body.version === 2 ? ledger.receipt(body) : result;
    }
    if (!['/cancel', '/receipt'].includes(url)) fail(404);
    if (body.version === 2) {
      if (!exact(body, ['version', 'requestId', 'step', 'approvalDigest']) || !digest(body.approvalDigest)) fail(400);
      if (url === '/cancel') ledger.cancel({...body, now: clock()});
      return ledger.receipt(body);
    }
    if (!(url === '/receipt' && exact(body, ['requestId', 'step'])) &&
        !(exact(body, ['requestId', 'step', 'approvalDigest']) && digest(body.approvalDigest))) fail(400);
    const row = url === '/cancel' ? ledger.cancel({...body, now: clock()}) : ledger.lookup(body);
    return stateOf(row);
  }

  async function supplement() {
    expire(performance.now());
    if (!recover || running || closing.signal.aborted) return;
    const now = clock();
    const pending = ledger.listPending().filter(eligible);
    const keys = new Set(pending.map(keyOf));
    for (const key of attempts.keys()) if (!keys.has(key)) attempts.delete(key);
    const row = pending.find(item => now - item.updatedAt >= verifyMs && now >= item.deadlineAt &&
      now >= (attempts.get(keyOf(item))?.after ?? 0));
    if (!row) return;
    running = true;
    const key = keyOf(row);
    const count = (attempts.get(key)?.count ?? 0) + 1;
    attempts.set(key, {count, after: now + Math.min(15 * 60_000, count * 60_000)});
    try {
      const {evidenceHash, ...command} = row.command;
      const {requestId, step, evidence} = row;
      const plan = validateEvidence({step, command, evidence, review: true});
      if (bindEvidence(command, evidence).evidenceHash !== evidenceHash) return;
      const signal = AbortSignal.any([closing.signal, AbortSignal.timeout(readMs)]);
      const value = await recover(command.accountId, get => observedValue(plan, get, signal), signal);
      signal.throwIfAborted();
      const current = ledger.details({requestId, step});
      if (eligible(current) && current.updatedAt === row.updatedAt && isDeepStrictEqual(row.command, current.command)) {
        complete(row, {observedAt: clock(), value}, 'gateway', matches(plan, step, value));
      }
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => supplement().catch(() => {
    if (!closing.signal.aborted) console.warn('调控原号补查未完成，保留待核状态');
  }), 10_000);
  timer.unref();
  return {handle, observe, stop() {
    clearInterval(timer);
    closing.abort();
    pages.clear();
    attempts.clear();
  }};
}
