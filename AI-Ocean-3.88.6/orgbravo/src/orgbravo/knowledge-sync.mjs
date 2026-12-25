import {createHash} from 'node:crypto';
import {callCenter} from './client-center.mjs';
import {clientError} from './client-analysis.mjs';
import {knowledgeRole, validExperiencePatterns, validExperienceRequest} from './experience-reader.mjs';
import {backupKnowledge} from './knowledge-backup.mjs';
import {changeValues} from './learning-policy.mjs';
import {coversKnowledge, knowledgeAccounts, validOperatorLessons, validOperatorReasonRequest, validOperatorReasonResult,
  validOperatorRequest} from './operator-reader.mjs';
import {isAccountId} from './server-config.mjs';

export {knowledgeRole};

const sum = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const denied = () => clientError(403, '当前设备没有所需的知识库权限。');
const invalid = () => clientError(502, '中心知识库返回的数据未通过核验。');
const reading = new Set(['central', 'sessionReviews', 'experiencePatterns', 'operatorLessons']);
const shared = new Set([...reading, 'permissions', 'grant', 'operatorReason']);
const initialBackup = () => ({state: 'pending', at: null, records: 0, stalledSince: null, publication: 'pending'});
const retryDelay = {network: 30_000, storage: 60_000, throttled: 120_000, conflict: 300_000,
  incomplete: 300_000, integrity: 300_000, permission: 300_000};

function backupError(error) {
  if (error.code === 'MIRROR_INCOMPLETE') return 'incomplete';
  if (error.code === 'MIRROR_INTEGRITY') return 'integrity';
  if (error.status === 409) return 'conflict';
  if (error.status === 401 || error.status === 403) return 'permission';
  if (error.status === 429) return 'throttled';
  if (error.code?.startsWith('ERR_SQLITE') || ['ENOSPC', 'EIO', 'EACCES'].includes(error.code)) return 'storage';
  return 'network';
}

function summary({room, card}) {
  const {sourceRoomId, updatedAt, stance, score, status, support, against} = card;
  if (Object.hasOwn(card, 'operator') && card.operator !== true) throw invalid();
  const {action, stage, band, product, promotion, targetCostFen, targetOrders,
    edition, weekGroup, openingPeriod} = card.condition;
  const proof = sum([room.learningKey, room.roomId, room.accountIds.toSorted(), room.startedAt, room.endedAt,
    room.sessionSpendFen, room.orderCount]);
  return {sourceRoomId, proof, updatedAt, stance, score, status, support, against, ...(card.operator && {operator: true}),
    condition: {action, ...changeValues(card.condition), stage, band, product, promotion, targetCostFen, targetOrders,
      edition, weekGroup, openingPeriod}};
}

async function publish(entries, version, send, signal) {
  const rows = entries.slice(0, 1024).map(summary);
  const digest = sum(rows);
  for (let start = 0; start <= rows.length; start += 32) {
    const cards = rows.slice(start, start + 32), last = start + 32 >= rows.length;
    let response;
    try {
      response = await send({action: 'publish', version, digest, cards, part: 1 + start / 32, last}, signal);
    } catch (error) {
      if (error.status !== 400 || !cards.some(row => row.operator)) throw error;
      // 旧中心不接收投手标记。排除整条投手经验，按普通经验重新计算摘要并从首片提交。
      return publish(entries.filter(({card}) => !card.operator), version, send, signal);
    }
    if (response.complete === true) return;
    if (response.complete !== false || last) throw invalid();
  }
}

export function createKnowledgeSync({connection, scope, lifetime, now = connection.clock?.now ?? Date.now}) {
  let task, controller, revision, next = 0;
  let reader, readRevision;
  let logAccess, logRequest, logRevision, inFlight, logCheck = 0;
  let backup = initialBackup(), timer, waiting = false, failures = 0, publishAfter = 0;
  const health = () => revision && !lifetime.aborted ? {...backup} : null;
  lifetime.addEventListener('abort', () => clearTimeout(timer), {once: true});
  const send = async (request, signal) => {
    const {data} = await callCenter(connection, '/api/control', {action: 'workspace', domain: 'knowledge', request}, signal);
    signal.throwIfAborted();
    return data;
  };
  const history = new Map();
  async function readHistory(body, view, role, signal) {
    signal.throwIfAborted();
    lifetime.throwIfAborted();
    const reference = body.referenceRoomId && view.rooms?.find(room => room?.roomId === body.referenceRoomId);
    const key = sum([connection.url, connection.token, view.company, view.asOf, view.health.directoryAt, role,
      view.health.knowledgeAccountIds, view.accounts?.map(row => row?.accountId), reference?.startedAt,
      reference?.learningKey, reference?.awemeId, reference?.anchorId, reference?.accountIds, reference?.observedAt,
      Object.keys(body).sort().map(name => [name, body[name]])]);
    let entry = history.get(key);
    if (!entry) {
      const abort = new AbortController();
      const signals = [lifetime, abort.signal];
      if (reader) signals.push(reader.signal);
      const task = send(body, AbortSignal.any(signals)).finally(() => {
        if (history.get(key) === entry) history.delete(key);
      });
      entry = {abort, task, waiting: 0};
      history.set(key, entry);
    }
    entry.waiting++;
    let cancel;
    const cancelled = new Promise((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, {once: true});
    });
    try {
      const data = await Promise.race([entry.task, cancelled]);
      signal.throwIfAborted();
      return structuredClone(data);
    } finally {
      signal.removeEventListener('abort', cancel);
      if (!--entry.waiting && history.get(key) === entry) {
        history.delete(key);
        entry.abort.abort();
      }
    }
  }

  function authorize(role) {
    const reading = role?.read ? JSON.stringify([role.revision, role.admin, role.local]) : null;
    if (reading !== readRevision) {
      reader?.abort(clientError(409, '知识库查看权限已变化，请重新读取。'));
      history.clear();
      readRevision = reading;
      reader = reading ? new AbortController() : null;
    }
    const active = role?.local ? role.revision : null;
    if (active !== logRevision) {
      logAccess?.abort();
      logRevision = active;
      logAccess = active ? new AbortController() : null;
      logCheck = 0;
    }
    const current = role?.admin ? role.revision : null;
    if (current !== revision) {
      controller?.abort();
      clearTimeout(timer);
      revision = current;
      failures = publishAfter = next = 0;
      backup = initialBackup();
    }
  }

  function refreshOperators(operators, roomId, requested) {
    if (!logAccess || lifetime.aborted) return;
    if (logRequest) {
      if (!requested || !roomId || inFlight.has(roomId)) return logRequest;
      const access = logAccess;
      return logRequest.then(() => {
        if (access === logAccess) return refreshOperators(operators, roomId, true);
      });
    }
    if (!requested && performance.now() < logCheck) return;
    logCheck = performance.now() + 60_000;
    const roomIds = operators.pending(roomId, !!roomId && requested);
    if (!roomIds.length) return;
    inFlight = new Set(roomIds);
    const access = logAccess;
    const signal = AbortSignal.any([lifetime, access.signal, AbortSignal.timeout(5000)]);
    logRequest = send({action: 'operatorEvidence', roomIds}, signal)
      .then(result => {
        signal.throwIfAborted();
        if (!operators.accept(roomIds, result)) throw invalid();
      })
      .catch(() => {
        if (!lifetime.aborted && access === logAccess) operators.unavailable(roomIds);
      })
      .finally(() => { logRequest = null; inFlight = null; });
    return logRequest;
  }

  function schedule(book, force = false) {
    if (!book || !revision || lifetime.aborted) return;
    if (force && backup.state !== 'error') next = 0;
    if (task || performance.now() < next) return;
    clearTimeout(timer);
    controller = new AbortController();
    const signal = AbortSignal.any([lifetime, controller.signal, AbortSignal.timeout(120_000)]);
    backup = {...backup, state: 'syncing', error: null, retryAt: null};
    next = performance.now() + 60_000;
    const active = controller;
    let publicationBase = 0;
    function progress({total, pending, advanced, rows, updatedAt, previousVersion}) {
      signal.throwIfAborted();
      if (previousVersion) publicationBase = previousVersion;
      backup.total = total;
      if (advanced) {
        backup.at = updatedAt;
        backup.records = rows;
        failures = 0;
      }
      if (!pending) backup.stalledSince = null;
      else if (advanced || backup.stalledSince === null) backup.stalledSince = now();
    }
    function resume(ms) {
      next = performance.now() + ms;
      timer = setTimeout(() => {
        next = 0;
        schedule(book);
      }, ms).unref();
    }
    async function sync() {
      const result = await backupKnowledge({db: book.db, scope, send, signal, onProgress: progress,
        onWait: value => { waiting = value; }});
      signal.throwIfAborted();
      failures = 0;
      backup.at = result.updatedAt;
      backup.records = result.rows;
      backup.total = Math.max(backup.total, result.rows);
      if (result.pending) return resume(0);
      backup.state = 'ready';
      backup.stalledSince = null;
      if (performance.now() < publishAfter) return;
      backup.publication = 'pending';
      try {
        await publish(book.service.sharedCards(), publicationBase + result.version, send, signal);
        signal.throwIfAborted();
        backup.publication = 'ready';
      } catch {
        if (active.signal.aborted || lifetime.aborted) return;
        backup.publication = 'error';
        publishAfter = performance.now() + 60_000;
      }
    }
    task = sync().catch(error => {
      if (active.signal.aborted || lifetime.aborted) return;
      const reason = backupError(error);
      const ms = Math.min(900_000, retryDelay[reason] * 2 ** Math.min(failures++, 5));
      backup = {...backup, state: 'error', error: reason, retryAt: now() + ms};
      resume(ms);
    }).finally(() => { task = null; });
  }

  async function request(body, view, signal) {
    const role = knowledgeRole(view);
    const read = reading.has(body.action);
    if (read && reader) signal = AbortSignal.any([signal, reader.signal]);
    if (!role?.read || !shared.has(body.action) || !read && !role.admin) throw denied();
    if (body.action === 'operatorReason') {
      if (!validOperatorReasonRequest(body)) throw clientError(400, '请核对来源场次、操作组和操作原因。');
      const data = await send(body, signal);
      if (!validOperatorReasonResult(data, body, now())) throw invalid();
      return {ok: true, ...data};
    }
    if (body.action === 'experiencePatterns' || body.action === 'operatorLessons') {
      const operator = body.action === 'operatorLessons';
      const checkRequest = operator ? validOperatorRequest : validExperienceRequest;
      const checkPage = operator ? validOperatorLessons : validExperiencePatterns;
      if (!checkRequest(body)) throw clientError(400, operator ? '请核对投手经验的筛选和分页参数。' : '请核对归纳经验的筛选和分页参数。');
      const data = await readHistory({...body, replay: 32}, view, role, signal);
      if (!checkPage(data, body, view, now())) throw invalid();
      return {ok: true, ...data};
    }
    const data = body.action === 'sessionReviews' ? await readHistory(body, view, role, signal) : await send(body, signal);
    if (!read) {
      if (!Array.isArray(data.operators) || !Number.isSafeInteger(data.version)) throw invalid();
      return {ok: true, ...data};
    }
    const allowed = Object.hasOwn(view.health, 'knowledgeAccountIds') ? knowledgeAccounts(view) :
      new Set(view.accounts.map(row => row.accountId));
    const permitted = row => coversKnowledge(allowed, row?.accountIds);
    if (body.action === 'sessionReviews') {
      if (role.admin !== data?.admin || !Number.isSafeInteger(data.asOf) || !Array.isArray(data.rows) ||
          data.rows.length > 256 || !Number.isSafeInteger(data.total) || data.total < data.rows.length ||
          typeof data.truncated !== 'boolean' || !data.rows.every(row => permitted(row) && isAccountId(row.roomId) &&
            (!body.roomId || row.roomId === body.roomId) && (!body.awemeId || row.awemeId === body.awemeId) &&
            (!body.status || row.validation?.status === body.status))) throw invalid();
      return {ok: true, ...data};
    }
    if (role.admin !== data.admin || ![data.rooms, data.cards, data.patterns].every(rows =>
      Array.isArray(rows) && rows.every(permitted))) throw invalid();
    return {ok: true, ...data, backup: data.admin ? health() : null};
  }

  function idle() {
    if (waiting && !lifetime.aborted) return logRequest;
    return task && logRequest ? Promise.all([task, logRequest]) : task ?? logRequest;
  }
  return {authorize, schedule, request, refreshOperators, central: action => shared.has(action), idle, health,
    operatorRead: () => logRequest};
}
