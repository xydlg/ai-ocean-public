import {isMarketingNumericId as exactId} from '../marketing/identifiers.mjs';
import {openPrivateDb, privateDirectory} from '../runtime/private-db.mjs';
import {createClosedAdBook} from '../simple/closed-ad-book.mjs';
import {approvedCards, deliverySocket, digest, intentOf, loadApproval, matchesScope, requireCreation, scopeOf,
  templateFingerprint} from './creation-driver-config.mjs';
import {marketingConnection} from './creation-driver-marketing.mjs';
import {standardConnection} from './creation-driver-standard.mjs';
import {hasFields, isPort, isPrivatePath} from './server-config.mjs';

const failure = '创建授权、审核模板或连接未核实，未完成关闭创建';
const unresolved = '关闭创建结果待核实，请按原请求只读复核';
const result = (state, reason, projectId = null, promotionId = null, layers = []) => ({
  state, reason, projectId, promotionId, layers,
  enabled: ['verified', 'projectOnly'].includes(state) ? false : layers.some(layer => layer.enabled === true) ? true : null,
});

function summary(entry, intent, interrupted) {
  const {projectId, promotionId} = entry;
  const layers = entry.layers.map(({layer, id, createStatus, enabled, verifiedAt, budgetFen}) =>
    ({layer, id, createStatus, enabled, verifiedAt, budgetFen}));
  const unsafe = layers.some(layer => layer.enabled === true);
  if (!interrupted && !unsafe && entry.status === 'project_only' && intent.edition === 'marketing' &&
      exactId(projectId) && promotionId === null && entry.budgetFen === intent.budgetFen) {
    return result('projectOnly', null, projectId, null, layers);
  }
  const ready = !interrupted && entry.status === 'verified' && entry.budgetFen === intent.budgetFen &&
    (intent.edition === 'standard' || entry.frozenSessionId === intent.roomId) &&
    layers.length === (intent.edition === 'standard' ? 1 : 2) &&
    layers.every(item => exactId(item.id) && item.enabled === false && item.verifiedAt !== null);
  if (ready) return result('verified', null, projectId, promotionId, layers);
  if (!projectId && (entry.status === 'failed' || entry.status === 'blocked')) {
    return result('failed', failure, null, null, layers);
  }
  return result('pending', unsafe ? '独立回读发现广告开启，请立即按新 ID 核查' : unresolved, projectId, promotionId, layers);
}

function reserve(directory, intent, review) {
  const db = openPrivateDb(directory, 'closed-ad-book.sqlite3', {readOnly: review});
  requireCreation(db);
  try {
    if (!review) db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS td_creation_claim (' +
      'request_id TEXT PRIMARY KEY, intent_hash TEXT NOT NULL) STRICT');
    const key = digest(intent);
    if (!review && db.prepare('INSERT OR IGNORE INTO td_creation_claim VALUES (?,?)').run(intent.requestId, key).changes) {
      return true;
    }
    const row = db.prepare('SELECT intent_hash FROM td_creation_claim WHERE request_id=?').get(intent.requestId);
    requireCreation(row?.intent_hash === key);
    return false;
  } finally { db.close(); }
}

function guardedPlatform(intent, connection, approval, {beforeSubmit, checkActive}, review, book) {
  const {requestId, awemeId, budgetFen, bidFen} = intent;
  const enrich = request => ({...request, awemeId, budgetFen, bidFen});
  return {
    async prepare(request) {
      requireCreation(!review && request.enabled === false);
      const plan = await connection.prepare(enrich(request));
      requireCreation(plan?.budgetFen === budgetFen);
      return plan;
    },
    async createLayer(request) {
      const {layer, parentId, requestKey, signal} = request;
      const refused = {...approval.scope, layer, parentId, requestKey, source: 'create_response', status: 'not_sent'};
      if (review || request.enabled !== false || typeof beforeSubmit !== 'function') return refused;
      let checked = false, permitted = false;
      const permit = async () => {
        if (checked) return false;
        checked = true;
        await approval.confirm();
        if (!await request.checkAllowed()) return false;
        if (await beforeSubmit({requestId, layer, parentId}) !== true) return false;
        signal.throwIfAborted();
        permitted = true;
        return true;
      };
      const recordCreateReceipt = reply => {
        if (permitted && exactId(reply?.id)) request.recordCreateReceipt(reply);
      };
      try {
        const reply = await connection.createLayer({...enrich(request), recordCreateReceipt}, permit, checkActive);
        if (!permitted) return refused;
        if (reply.status === 'created' && !exactId(reply.id)) return null;
        return reply;
      } catch { return permitted ? null : refused; }
    },
    async readLayer(request) {
      requireCreation(exactId(request.id));
      const read = await connection.readLayer(enrich(request));
      if (request.layer === 'project' && read.enabled !== true) {
        requireCreation(read.budgetFen === budgetFen);
        if (intent.edition === 'marketing') {
          const child = book.get(intent).promotionId;
          requireCreation(read.childrenComplete === true && Array.isArray(read.childIds) &&
            (child ? read.childIds.length === 1 && read.childIds[0] === child : read.childIds.length === 0));
        }
      }
      return read;
    },
    async reconcileCreate(request) {
      requireCreation(review);
      const receipt = await connection.reconcileCreate(enrich(request));
      return receipt?.status === 'created' && !exactId(receipt.id) ? null : receipt;
    },
  };
}

function creationDriver({directory, now}, loopback) {
  requireCreation(isPrivatePath(directory) && typeof now === 'function');
  const connect = async (scope, signal, awemeId, intent, original) => {
    const approval = await loadApproval(directory, scope, signal);
    if (!original) requireCreation(approval.mode === 'execute' &&
      [...approval.templates.values()].some(item => item.awemeId === awemeId));
    if (intent) {
      const revision = original?.templateRevision ?? approval.templates.get(intent.templateId)?.reviewedRevision;
      requireCreation(revision && templateFingerprint(approval, intent, revision) === intent.fingerprint);
    }
    const connection = scope.edition === 'standard' ? await standardConnection(approval, now, signal, loopback) :
      await marketingConnection(approval, now, signal, loopback);
    await approval.confirm();
    return {approval, connection};
  };
  async function list(input) {
    try {
      const scope = scopeOf(input);
      const {approval, connection} = await connect(scope, deadline(input.signal), input.awemeId, null, null);
      return approvedCards(approval, connection.catalog, input.awemeId);
    } catch { return []; }
  }

  async function processRequest(input, review) {
    let book, intent, reserved = false;
    try {
      intent = intentOf(input);
      const {requestId, roomId, anchorId, templateId, fingerprint, awemeId} = intent;
      const scope = scopeOf(intent);
      requireCreation(privateDirectory(directory));
      const signal = deadline(input.signal);
      const fresh = reserve(directory, intent, review);
      reserved = true;
      const platform = {};
      book = createClosedAdBook({directory, platform, clock: now});
      const original = fresh ? null : book.get(intent);
      if (original && !review) return summary(original, intent, false);
      if (!review) requireCreation(typeof input.beforeSubmit === 'function');
      const {approval, connection} = await connect(scope, signal, awemeId, intent, original);
      Object.assign(platform, guardedPlatform(intent, connection, approval, input, review, book));
      const checkAllowed = request => matchesScope(request, scope) && request.requestId === requestId &&
        request.anchorId === anchorId && request.sessionId === roomId && request.templateId === templateId &&
        request.purpose === 'production' && (review ? ['inspect', 'read', 'reconcile_create', 'freeze'] :
          ['prepare', 'create', 'read', 'freeze']).includes(request.action);
      const options = {signal, checkAllowed};
      let entry;
      if (review) {
        requireCreation(original.templateId === templateId && original.sessionId === roomId);
        entry = await book.inspect(intent, {...options, confirmProjectOnly: input.confirmProjectOnly});
      } else {
        const card = approvedCards(approval, connection.catalog, awemeId).find(row => row.templateId === templateId);
        requireCreation(card?.fingerprint === fingerprint && card.budgetFen === intent.budgetFen && card.bidFen === intent.bidFen);
        const templateRevision = approval.templates.get(templateId).reviewedRevision;
        const operation = {...scope, requestId, anchorId, templateId, templateRevision, sessionId: roomId, purpose: 'production'};
        entry = await book.create(operation, options);
      }
      if (scope.edition === 'marketing' && entry.status === 'verified' && !entry.frozenSessionId) {
        entry = await book.freezeForSession({...intent, sessionId: roomId, expectedBudgetFen: intent.budgetFen}, options);
      }
      return summary(entry, intent, false);
    } catch {
      if (!reserved) return result('failed', failure);
      try {
        book ??= createClosedAdBook({directory, clock: now});
        return summary(book.get(intent), intent, true);
      } catch {
        return review ? result('pending', unresolved) : result('failed', failure);
      }
    } finally { book?.close(); }
  }
  return {list, execute: input => processRequest(input, false), review: input => processRequest(input, true)};
}

function deadline(signal) {
  const timeout = AbortSignal.timeout(45_000);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

export function createCreationDriver(options) {
  requireCreation(hasFields(options, ['directory', 'now'], []));
  return creationDriver(options, null);
}

export function createLoopbackCreationDriver(options) {
  requireCreation(hasFields(options, ['directory', 'now', 'port', 'socketPath'], []) &&
    isPort(options.port) && options.port > 0 && isPrivatePath(options.socketPath) &&
    options.socketPath !== deliverySocket);
  return creationDriver(options, {port: options.port, socketPath: options.socketPath});
}
