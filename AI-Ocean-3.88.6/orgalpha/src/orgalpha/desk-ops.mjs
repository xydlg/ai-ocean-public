import {isDeepStrictEqual as equal} from 'node:util';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {clientError} from './client-analysis.mjs';
import {ControlCapacityError, ControlError} from './control-evidence.mjs';
import {controlTimes} from './directory-coverage.mjs';
import {createManaged, requestNumber} from './managed.mjs';
import {managedRequest} from './managed-policy.mjs';
import {handle} from './client-validation.mjs';
import {activationChange, adjustmentLimit, amountChanges, isAmountFen, isAmountGrant, isRateGrant, isTaskRate, operationPlan, requireControlDirectory, validate} from './operations-evidence.mjs';
import {hasFields, isAccountId, isAccountList, maxAccounts} from './client-validation.mjs';

const states = new Set(['prepared', 'pending', 'verified', 'unchanged', 'partial', 'expired', 'cancelled', 'failed']);
const targetFields = ['accountId', 'roomId', 'edition', 'id'];
const reservationMs = 90_000;
const invalid = () => clientError(400, '请核对调控动作、完整 ID 和操作参数。');
const invalidReceipt = () => clientError(502, '中心调控回执与原请求不符，请按原请求号复核。');
const conflict = () => clientError(409, '当前场次、授权或广告设置已变化，请核对原请求。');

const inspectionMs = 60_000;
const readings = ['enabled', 'rate', 'parentBidFen', 'taskBidFen'];
const invalidInspection = () => clientError(400, '请指定完整场次、广告户和一个智擎项目或定向溢价任务。');
const inspectionConflict = () => clientError(409, '场次、广告对象或明细已变化，请刷新后重新核对。');
const inspectionDenied = () => clientError(403, '请核实本机浏览器档案、广告户和当前场次的读取权限。');
const inspectionBusy = () => clientError(409, '本户有待处理的调控，请先核实原请求。');
const inspectionLimited = () => clientError(429, '当前限流或浏览器繁忙，请稍后再核对。');
const inspectionTimeout = () => clientError(504, '本次浏览器核对已超时。');
const price = value => Number.isSafeInteger(value) && value > 0 ? value : null;
const percentage = value => Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : null;
let inspecting = false;

function unique(rows, field, id) {
  const matches = Array.isArray(rows) && rows.filter(row => row?.[field] === id);
  if (!matches || matches.length !== 1) throw inspectionDenied();
  return matches[0];
}

function inspectionEvidence(view, target, at) {
  const {roomId, accountId, edition, id} = target;
  if (view?.company !== 'orgalpha' || view.version !== '2.0' || view.demo ||
      !Array.isArray(view.accounts) || !isAccountList(view.accounts.map(row => row?.accountId))) throw inspectionDenied();
  const {health, asOf} = view;
  const fresh = (stamp, limit) => Number.isSafeInteger(stamp) && stamp > 0 && stamp <= at && at - stamp < limit;
  if (health?.throttled || Object.values(health?.collection ?? {}).some(item => item?.throttled)) {
    throw clientError(429, '中心正在限流，请等待采集恢复后再核对。');
  }
  const directoryAt = health?.directoryAt === undefined ? asOf : health.directoryAt;
  if (health?.directoryReady !== true || health.detailTruncated || !fresh(directoryAt, 300_000) ||
      !fresh(asOf, 120_000) || directoryAt > asOf) throw inspectionConflict();
  const room = unique(view.rooms, 'roomId', roomId);
  const {anchorId, awemeId, accountIds, startedAt, observedAt} = room;
  if (!isAccountId(anchorId) || !handle(awemeId) || !isAccountList(accountIds) || !accountIds.includes(accountId) ||
      view.rooms.some(row => row !== room && row?.status === 'LIVING' && row.awemeId === awemeId &&
        row.accountIds?.includes(accountId))) throw inspectionDenied();
  const accounts = new Map(view.accounts.map(row => [row.accountId, row]));
  for (const linkedId of accountIds) {
    const linked = accounts.get(linkedId);
    const binding = unique(linked?.awemes, 'awemeId', awemeId);
    if ([linked, binding].some(row => row.valid === false || row.company !== undefined && row.company !== 'orgalpha' ||
        row.accountId !== undefined && row.accountId !== linkedId)) throw inspectionDenied();
  }
  const account = accounts.get(accountId);
  const {detail, detailAt, stale, detailOmitted, detailPartial} = account;
  const times = controlTimes(room, account, asOf, at, beijingDay);
  const day = beijingDay(at);
  if (room.status !== 'LIVING' || room.endedAt !== null || room.adEligible !== true || room.adConflict || room.conflict || room.overlap ||
      !Number.isSafeInteger(startedAt) || startedAt <= 0 || stale !== false || detailOmitted || detailPartial ||
      detail?.partial !== false || !times) throw inspectionConflict();
  const task = edition === 'task' ? unique(detail.tasks, 'id', id) : null;
  const projectId = task ? task.projectId : id;
  if (!isAccountId(projectId) || task && projectId === id) throw inspectionDenied();
  const project = unique(detail.standard, 'id', projectId);
  if (project.projectId !== projectId || project.awemeId !== awemeId ||
      [room, detail, project, task].some(row => row && (row.company !== undefined && row.company !== 'orgalpha' ||
        row.accountId !== undefined && row.accountId !== accountId || row.awemeId != null && row.awemeId !== awemeId))) {
    throw inspectionDenied();
  }
  const {enabled} = task ?? project;
  const rate = task?.settingType === 'RATIO' && task.deepBidRate == null &&
    (task.cpaBidRate == null || task.cpaBidRate === task.rate) ? percentage(task.rate) : null;
  const api = {enabled: typeof enabled === 'boolean' ? enabled : null, rate,
    parentBidFen: task ? price(project.bidFen) : null, taskBidFen: price(task?.bidFen)};
  const identity = {day, projectId, anchorId, awemeId, startedAt, accountIds: [...accountIds].sort(), api,
    project: [project.enabled, project.status, project.bidFen, project.budgetFen],
    task: task && [task.status, task.reasons, task.settingType, task.cpaRateOnly, task.cpaBidRate, task.deepBidRate,
      task.rate, task.bidFen, task.budgetFen, task.budgetMode, task.audience]};
  return {identity, times: [at, asOf, directoryAt, observedAt, times.liveAt, detailAt]};
}

function inspectionResult(target, {projectId, api}, page, checkedAt) {
  const task = target.edition === 'task';
  if (!hasFields(page, readings, []) || page.enabled !== null && typeof page.enabled !== 'boolean' ||
      page.rate !== percentage(page.rate) || page.parentBidFen !== price(page.parentBidFen) ||
      page.taskBidFen !== price(page.taskBidFen) || !task && readings.slice(1).some(key => page[key] !== null)) {
    throw clientError(502, '本机页面读数无效，请核对浏览器页面。');
  }
  const fields = task ? readings : ['enabled'];
  const different = fields.some(key => api[key] !== null && page[key] !== null && api[key] !== page[key]);
  const partial = fields.some(key => api[key] === null || page[key] === null);
  return {ok: true, ...target, projectId, checkedAt, api, page: {...page},
    comparison: different ? 'different' : partial ? 'partial' : 'match'};
}

export async function withInspection({body, profileId, now, readState, signal}, inspect) {
  if (typeof profileId !== 'string' || !profileId.length || profileId.length > 180 ||
      profileId.trim() !== profileId || /[\p{C}\p{Zl}\p{Zp}]/u.test(profileId)) throw inspectionDenied();
  if (!hasFields(body, targetFields, []) || ![body.accountId, body.roomId, body.id].every(isAccountId) ||
      !['standard', 'task'].includes(body.edition)) throw invalidInspection();
  const target = {...body};
  const {accountId, edition, id} = target;
  const start = now();
  let prior, rechecked = false, started = false;
  async function verify(active) {
    active.throwIfAborted();
    const view = await readState(accountId, active);
    active.throwIfAborted();
    const at = now();
    if (at - start >= inspectionMs) throw inspectionTimeout();
    if (!Number.isSafeInteger(at) || at < start) throw inspectionConflict();
    const current = inspectionEvidence(view, target, at);
    if (prior && (!equal(current.identity, prior.identity) ||
        current.times.some((value, index) => value < prior.times[index]))) throw inspectionConflict();
    prior = current;
    return at;
  }
  await verify(signal);
  const {projectId, day} = prior.identity;
  const recheck = async active => {
    if (started) throw inspectionConflict();
    started = true;
    await verify(AbortSignal.any([signal, active]));
    rechecked = true;
  };
  const page = await inspect({accountId, edition, id, projectId, day, signal, recheck});
  signal.throwIfAborted();
  if (!rechecked) throw inspectionConflict();
  const checkedAt = await verify(signal);
  return inspectionResult(target, prior.identity, page, checkedAt);
}

const limits = {rate: 'rateLimit', budgetFen: 'budgetLimit', bidFen: 'bidLimit'};
const valueField = target => Object.keys(limits).find(key => Object.hasOwn(target, key)) ?? 'enabled';

function checkReceiptTarget(target, previous, managed, requestId) {
  try { validate({action: 'prepare', target, source: 'manual', requestId}); }
  catch { throw invalidReceipt(); }
  const field = valueField(target);
  if (field === 'enabled') {
    if (typeof previous !== 'boolean') throw invalidReceipt();
    return;
  }
  if (field === 'rate' ? !isTaskRate(previous) : !isAmountFen(previous)) throw invalidReceipt();
  if (!managed) return;
  const grant = {edition: target.edition, id: target.id, [limits[field]]: {from: previous, to: target[field]}};
  if (!(field === 'rate' ? isRateGrant(grant) : isAmountGrant(grant))) throw invalidReceipt();
}

function receiptOf(value, expected) {
  const {ok, requestId, state, route, target, projectId, previous, parentRequired, expiresAt, message, source} = value ?? {};
  if (ok !== true || !states.has(state) || !isAccountId(projectId) || !isAccountId(requestId)
      || source !== undefined && !['manual', 'managed'].includes(source)
      || typeof parentRequired !== 'boolean' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0
      || typeof message !== 'string' || !message.trim()) {
    throw invalidReceipt();
  }
  const managed = (source ?? expected.source) === 'managed';
  checkReceiptTarget(target, previous, managed, requestId);
  const project = target.edition === 'standard';
  const historical = route === 'browser' && project && typeof target.enabled === 'boolean' && !expected.action;
  if (route !== 'api' && !historical || project !== (projectId === target.id)
      || parentRequired && (managed || target.edition !== 'marketing' || target.enabled !== true)) throw invalidReceipt();
  const row = {ok, requestId, state, route, target: {...target}, projectId, previous, parentRequired, expiresAt, message};
  if (source !== undefined) row.source = source;
  if (value.activation !== undefined) {
    if (target.enabled !== true || !value.activation || typeof value.activation !== 'object' ||
        Array.isArray(value.activation)) throw invalidReceipt();
    row.activation = structuredClone(value.activation);
  }
  for (const key of ['policyVersion', 'settingsVersion']) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== 'string' || !/^[a-f0-9]{64}$/u.test(value[key])) throw invalidReceipt();
    row[key] = value[key];
  }
  if (value.attribution !== undefined) {
    if (!['official', 'unknown', 'manual'].includes(value.attribution)) throw invalidReceipt();
    row.attribution = value.attribution;
  }
  if (value.manualReview !== undefined) {
    if (value.manualReview !== true) throw invalidReceipt();
    row.manualReview = true;
  }
  for (const key of ['createdAt', 'sentAt', 'observedAt', 'recheckedAt']) {
    if (!Object.hasOwn(value, key)) continue;
    const at = value[key];
    if (at !== null && (!Number.isSafeInteger(at) || at <= 0)) throw invalidReceipt();
    row[key] = at;
  }
  if (row.recheckedAt != null && (!['verified', 'partial'].includes(state) ||
      row.observedAt == null || row.recheckedAt < row.observedAt)) throw invalidReceipt();
  if (Object.hasOwn(value, 'notSubmitted')) {
    if (value.notSubmitted !== true || row.sentAt !== null || !['failed', 'cancelled'].includes(state) ||
        expected.requestId !== requestId) throw invalidReceipt();
    row.notSubmitted = true;
  }
  if (row.createdAt != null && (expiresAt <= row.createdAt || expiresAt - row.createdAt > reservationMs)) throw invalidReceipt();
  if (expected.source && source && source !== expected.source) throw invalidReceipt();
  if (expected.createdAt && row.createdAt && expected.createdAt !== row.createdAt) throw invalidReceipt();
  for (const key of ['requestId', 'route', 'target', 'projectId', 'previous', 'parentRequired', 'expiresAt',
    'activation', 'policyVersion', 'settingsVersion']) {
    if (Object.hasOwn(expected, key) && !equal(row[key], expected[key])) throw invalidReceipt();
  }
  return row;
}

function checkRequest(body) {
  const fields = (...keys) => hasFields(body, ['action', ...keys], []);
  switch (body?.action) {
    case 'prepare':
      if (fields('target')) return;
      break;
    case 'confirm':
      if (fields('requestId', 'confirmParentId') && isAccountId(body.requestId)
          && (body.confirmParentId === null || isAccountId(body.confirmParentId))) return;
      break;
    case 'review':
    case 'cancel':
      if (fields('requestId') && isAccountId(body.requestId)) return;
      break;
    case 'history':
      if (fields('accountId') && isAccountId(body.accountId)) return;
      break;
  }
  throw invalid();
}

export function createDeskOperations({now, profileId, readState, send, chat, lifetime, recordDecision, preflight, refreshRoom, learning, creationService, inbox}) {
  const shutdown = new AbortController();
  const life = AbortSignal.any([shutdown.signal, lifetime]);
  const prepared = new Map(), pending = new Map(), busy = new Set(), running = new Set();
  const adjustments = new Map();
  let browser, closing;

  async function authorizedState(accountId, scope, source, signal) {
    signal.throwIfAborted();
    const state = await readState(scope, signal);
    signal.throwIfAborted();
    if (state?.demo || !isAccountList(state?.controlAccountIds) || !state.controlAccountIds.includes(accountId)) {
      throw clientError(403, '当前设备没有该广告户的调控权限。');
    }
    if (state.health?.managedOnly === true && source !== 'managed') {
      throw clientError(403, '当前设备仅限按场托管，不可手动调控。');
    }
    return state;
  }

  async function rejectConflict(accountId, source, signal, message) {
    await authorizedState(accountId, 'summary', source, signal);
    throw clientError(409, message);
  }

  function verifyManaged(target, leaseId, verifyDecision, state, at) {
    const field = valueField(target);
    const session = field !== 'enabled' ? adjustments.get(target.accountId) : null;
    if (field !== 'enabled') {
      if (!session || session.leaseId !== leaseId || session.grant.roomId !== target.roomId) throw conflict();
      const [row] = session.grant.targets;
      const range = adjustmentLimit(row);
      if (row.edition !== target.edition || row.id !== target.id ||
          range?.field !== field || range.to !== target[field]) throw conflict();
    }
    if (typeof verifyDecision !== 'function') throw conflict();
    const proof = verifyDecision(state, at);
    if (typeof proof?.then === 'function') {
      Promise.resolve(proof).catch(() => {});
      throw conflict();
    }
    if (proof === false) throw conflict();
    return proof;
  }

  async function live(target, source, leaseId, verifyDecision, signal, prior) {
    const state = await authorizedState(target.accountId, target.accountId, source, signal);
    const at = now();
    const decision = source === 'managed' && verifyManaged(target, leaseId, verifyDecision, state, at);
    const change = activationChange(state, prior);
    if (change) throw clientError(409, change.message);
    let plan;
    try {
      requireControlDirectory(state, target.roomId, at);
      plan = operationPlan(state, target, source, at);
    } catch (error) {
      if (error instanceof ControlCapacityError) throw Object.assign(clientError(error.status, error.message), {notSubmitted: true});
      if (error instanceof ControlError) throw clientError(409, error.message);
      throw conflict();
    }
    if (decision) plan.decision = decision;
    return plan;
  }

  function original(requestId) {
    return prepared.get(requestId)?.receipt ?? pending.get(requestId) ?? {requestId};
  }

  function rememberPending(receipt) {
    if (life.aborted || pending.size >= maxAccounts && !pending.has(receipt.requestId)) return;
    pending.set(receipt.requestId, structuredClone(receipt));
  }

  function reconcile(receipt) {
    const {requestId, state} = receipt;
    if (prepared.get(requestId)?.confirming) return;
    if (state !== 'prepared') prepared.delete(requestId);
    if (state === 'pending') rememberPending(receipt);
    else pending.delete(requestId);
  }

  async function query(action, requestId, expected, signal) {
    const receipt = receiptOf(await send({action, requestId}, signal), expected);
    reconcile(receipt);
    return receipt;
  }

  async function history(accountId, signal) {
    const result = await send({action: 'history', accountId}, signal);
    if (result?.ok !== true || !Array.isArray(result.rows)) throw invalidReceipt();
    const seen = new Set();
    const rows = result.rows.map(row => {
      const receipt = receiptOf(row, original(row?.requestId));
      if (receipt.target.accountId !== accountId || seen.has(receipt.requestId)) throw invalidReceipt();
      seen.add(receipt.requestId);
      return receipt;
    });
    for (const row of rows) reconcile(row);
    return {ok: true, rows};
  }

  async function reviewAfterSend(receipt, signal) {
    try {
      const result = await query('review', receipt.requestId, receipt, signal);
      if (result.state !== 'prepared') return result;
    } catch (error) {
      if (signal.aborted || [401, 403].includes(error.status)) throw error;
    }
    return {...receipt, state: 'pending', message: '提交结果待核实，请按原请求号复核，勿重复提交。'};
  }

  async function execute(entry, confirmParentId, caller) {
    const {receipt, plan, controller} = entry;
    const {requestId, target, expiresAt} = receipt;
    const remaining = expiresAt - now();
    if (remaining <= 0 || remaining > reservationMs) {
      if (plan.source === 'managed') await query('cancel', requestId, receipt, caller).catch(() => {});
      throw conflict();
    }
    try {
      const signal = AbortSignal.any([caller, controller.signal, AbortSignal.timeout(remaining)]);
      const current = await live(target, plan.source, entry.leaseId, entry.verifyDecision, signal, plan);
      signal.throwIfAborted();
      const at = now();
      if (at >= expiresAt || expiresAt - at > reservationMs || at >= entry.deadlineAt ||
          plan.decision && expiresAt > entry.deadlineAt) throw conflict();
      const expected = plan.source === 'managed' && current.adEvidence.through >= plan.adEvidence.through
        ? {...plan, adEvidence: {...plan.adEvidence, through: current.adEvidence.through}} : plan;
      if (receipt.route !== 'api' || !equal(current, expected)) throw conflict();
      if (plan.source === 'manual') inbox?.begin(receipt);
      entry.sent = true;
      const result = await send({action: 'commit', requestId, confirmParentId}, signal);
      const verified = receiptOf(result, receipt);
      if (verified.state === 'prepared') throw invalidReceipt();
      return verified;
    } catch (error) {
      if (entry.sent) {
        if ([401, 403].includes(error.status)) throw error;
        return reviewAfterSend(receipt, caller);
      }
      if (!caller.aborted && !controller.signal.aborted) {
        await query('cancel', requestId, receipt, caller).catch(() => {});
      }
      if (error.status) throw error;
      throw conflict();
    } finally {
      controller.abort();
    }
  }

  async function submit(entry, confirmParentId, signal) {
    try {
      const result = await execute(entry, confirmParentId, signal);
      if (result.state === 'pending') rememberPending(result);
      return result;
    } catch (error) {
      if (entry.sent) {
        rememberPending(entry.receipt);
        if (entry.plan.source === 'manual') {
          learning?.receipt({...structuredClone(entry.receipt), source: 'manual', state: 'pending'});
        }
      }
      throw error;
    }
  }

  async function prepare(input, source, leaseId, verifyDecision, signal, requestId, deadlineAt) {
    const command = {action: 'prepare', requestId, target: input, source};
    if (source === 'managed') {
      if (!isAccountId(leaseId)) throw clientError(409, '本机未取得有效的托管授权。');
      command.leaseId = leaseId;
    }
    const target = validate(command);
    command.target = target;
    const {accountId} = target;
    if (source === 'manual' && inbox?.unresolved(target)) {
      return rejectConflict(accountId, source, signal, '该对象已有未决回执，请按原请求号复核，勿重复提交。');
    }
    for (const [id, entry] of prepared) {
      if (!entry.confirming && entry.receipt.expiresAt <= now()) prepared.delete(id);
      else if (entry.receipt.target.accountId === accountId) return rejectConflict(accountId, source, signal, '本户已有待确认的调控请求。');
    }
    for (const receipt of pending.values()) {
      if (receipt.target.accountId === accountId) return rejectConflict(accountId, source, signal, '本户有未决回执，请先按原请求号复核。');
    }
    if (busy.has(accountId)) return rejectConflict(accountId, source, signal, '本户已有调控请求正在处理。');
    if (busy.size + prepared.size + pending.size >= maxAccounts) throw clientError(429, '本机待处理的调控请求过多。');
    busy.add(accountId);
    try {
      const plan = await live(target, source, leaseId, verifyDecision, signal, null);
      if (plan.decision) command.decision = plan.decision;
      signal.throwIfAborted();
      if (now() >= deadlineAt) throw conflict();
      let result;
      try { result = await send(command, signal); }
      catch (error) {
        if (source === 'managed' && [400, 401, 403, 404, 405, 409, 422, 429, 503].includes(error.status)) {
          error.notSubmitted = true;
        }
        throw error;
      }
      signal.throwIfAborted();
      const {parentRequired} = plan;
      const previous = plan.before[valueField(target)];
      const receipt = receiptOf(result, {...command, projectId: plan.identity.projectId, previous, parentRequired});
      if (receipt.state !== 'prepared') return receipt;
      if (plan.before.activation && (!equal(receipt.activation, plan.before.activation) ||
          plan.policyVersion && plan.policyVersion !== receipt.policyVersion ||
          plan.settingsVersion && plan.settingsVersion !== receipt.settingsVersion)) {
        await query('cancel', requestId, receipt, signal).catch(() => {});
        const change = amountChanges(plan.before, {projectId: receipt.projectId, activation: receipt.activation});
        throw clientError(409, change || '本机与中心的启用金额或策略不一致，请更新工作台并重新核对。');
      }
      const entry = {receipt, plan, leaseId, verifyDecision, deadlineAt, controller: new AbortController(), confirming: false, sent: false};
      if (source === 'manual') {
        const remaining = receipt.expiresAt - now();
        if (remaining <= 0 || remaining > reservationMs) throw invalidReceipt();
        prepared.set(requestId, entry);
        return structuredClone(receipt);
      }
      if (parentRequired) return query('cancel', requestId, receipt, signal);
      return await submit(entry, null, signal);
    } finally {
      busy.delete(accountId);
    }
  }

  async function manual(body, signal) {
    checkRequest(body);
    const {action, requestId, confirmParentId} = body;
    if (action === 'prepare') return prepare(body.target, 'manual', null, null, signal, requestNumber(), Infinity);
    if (action === 'history') return history(body.accountId, signal);
    const entry = prepared.get(requestId);
    if (action === 'review') return query(action, requestId, original(requestId), signal);
    if (action === 'cancel') {
      if (entry?.sent || pending.has(requestId)) throw clientError(409, '原请求已进入提交阶段，请按原请求号复核。');
      entry?.controller.abort();
      prepared.delete(requestId);
      return query(action, requestId, entry?.receipt ?? {requestId}, signal);
    }
    if (!entry || entry.confirming) throw clientError(409, '本机没有可确认的原请求，请查看该户调控记录。');
    const {receipt} = entry;
    if (confirmParentId !== (receipt.parentRequired ? receipt.projectId : null)) {
      throw clientError(400, '请仅在需要连带开启父项目时确认该父项目的完整 ID。');
    }
    // 第一次确认即消耗本机授权，历史回执不能恢复确认权限。
    entry.confirming = true;
    try { return await submit(entry, confirmParentId, signal); }
    finally {
      prepared.delete(requestId);
      if (entry.sent) inbox?.end(requestId);
    }
  }

  async function operation(body, signal) {
    const result = await manual(body, signal);
    for (const row of result.rows ?? [result]) {
      inbox?.update(row);
      learning?.receipt(structuredClone(row));
    }
    return result;
  }

  function sendLease(body, signal) {
    const {action, accountId, roomId, leaseId, targets} = body;
    const session = adjustments.get(accountId);
    if (action === 'claimManaged' && adjustmentLimit(targets[0])) {
      if (!session || session.leaseId !== null || roomId !== session.grant.roomId ||
          !equal(targets, session.grant.targets)) throw conflict();
      session.leaseId = leaseId;
    }
    if (action === 'releaseManaged' && session?.leaseId === leaseId) adjustments.delete(accountId);
    return send(body, signal);
  }

  const manager = createManaged({now, readState, send: sendLease, chat, lifetime: life, recordDecision, preflight, refreshRoom, learning, creationService, registerAdjustment,
    perform: (target, signal, leaseId, verifyDecision, requestId, deadlineAt) =>
      prepare(target, 'managed', leaseId, verifyDecision, AbortSignal.any([life, signal]), requestId ?? requestNumber(), deadlineAt)});

  function registerAdjustment(grant) {
    const {accountId} = grant;
    if (adjustments.has(accountId) || adjustments.size >= maxAccounts) throw conflict();
    const session = {grant, leaseId: null};
    adjustments.set(accountId, session);
    return () => {
      if (adjustments.get(accountId) === session) adjustments.delete(accountId);
    };
  }

  async function managed(body, signal) {
    if (body?.action !== 'start' || !adjustmentLimit(body.targets?.[0])) return manager.dispatch(body, signal);
    const grant = managedRequest(body);
    const cleanup = registerAdjustment(grant);
    try { return await manager.dispatch(grant, signal); }
    catch (error) { cleanup(); throw error; }
  }

  function inspectionBlocked(accountId) {
    if (busy.has(accountId)) return true;
    for (const entry of prepared.values()) {
      if (entry.receipt.target.accountId === accountId && (entry.confirming || entry.receipt.expiresAt > now())) {
        return true;
      }
    }
    for (const row of pending.values()) if (row.target.accountId === accountId) return true;
    return false;
  }

  async function inspection(body, caller) {
    if (inspecting) throw inspectionLimited();
    const deadline = AbortSignal.timeout(inspectionMs);
    const signal = AbortSignal.any([caller, deadline]);
    const read = async (accountId, active) => {
      if (inspectionBlocked(accountId)) throw inspectionBusy();
      const state = await readState(accountId, active);
      if (inspectionBlocked(accountId)) throw inspectionBusy();
      return state;
    };
    inspecting = true;
    let browserModule;
    try {
      browserModule = await import('./desktop-browser.mjs');
      return await withInspection({body, profileId, now, readState: read, signal}, request => {
        browser ??= browserModule.createDesktopBrowser({now, profileId});
        return browser.inspect(request);
      });
    } catch (error) {
      caller.throwIfAborted();
      if (deadline.aborted || error?.status === 504) throw inspectionTimeout();
      if (error?.status === 400) throw invalidInspection();
      if (error?.status === 401) throw clientError(401, '中心设备授权已失效。');
      if (error?.status === 403) throw inspectionDenied();
      if (error?.status === 409) throw inspectionBlocked(body.accountId) ? inspectionBusy() : inspectionConflict();
      if (error?.status === 429) throw inspectionLimited();
      const diagnostic = browserModule?.desktopBrowserDiagnostic(error);
      if (diagnostic) throw clientError(503, '浏览器核对失败（' + diagnostic.stage + '）。' + diagnostic.message);
      if (error?.status === 503) throw clientError(503, '本机浏览器暂不可用，请核实登录和工作区状态。');
      throw clientError(502, '未取得可靠的只读结果，请核对本机浏览器档案和登录状态。');
    } finally {
      inspecting = false;
    }
  }

  async function dispatch(handle, body, caller) {
    if (life.aborted) throw clientError(503, '本机调控服务已关闭。');
    const signal = AbortSignal.any([life, caller]);
    signal.throwIfAborted();
    const work = handle(body, signal);
    running.add(work);
    try { return await work; }
    finally { running.delete(work); }
  }

  function stats() {
    const at = now();
    let count = 0;
    for (const entry of prepared.values()) {
      if (!entry.confirming && entry.receipt.expiresAt > at) count++;
    }
    return {browser: browser?.stats() ?? null, pending: pending.size, prepared: count};
  }

  function close() {
    if (closing) return closing;
    shutdown.abort();
    prepared.clear();
    pending.clear();
    adjustments.clear();
    closing = Promise.allSettled([...running, manager.close(), browser?.close()]).then(() => {});
    return closing;
  }

  return {operation: (body, signal) => dispatch(operation, body, signal),
    managed: (body, signal) => dispatch(managed, body, signal),
    activeRooms: manager.activeRooms, roomSelection: manager.roomSelection,
    restrictSessions: manager.restrictSessions, visibleSessions: manager.visibleSessions,
    hasSessions: manager.hasSessions, stoppedRun: manager.stoppedRun,
    releasePending: manager.releasePending, stopRoom: manager.stopRoom,
    inspection: (body, signal) => dispatch(inspection, body, signal), stats, close};
}
