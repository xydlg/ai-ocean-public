import {randomBytes} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {clientError} from './client-analysis.mjs';
import {creationDecision, creationDirectory, creationInstructions, creationRequest, creationRoom, inspectCreation,
  sameScope, scopeOf, timestamp, writableCreationRoom} from './creation-client-policy.mjs';
import {openCreationStore} from './creation-client-store.mjs';
import {createExpertCall} from './expert-call.mjs';
import {expertReference} from './expert-reference.mjs';
import {expertResult} from './expert-use.mjs';
import {intervalMs} from './managed-policy.mjs';
import {isAccountId, isAccountList} from './client-validation.mjs';

const concurrent = () => clientError(409, '本场或本户已有活动请求，请先按原请求核实。');
const expired = () => clientError(409, '本次预览或创建授权已失效，请重新核对。');
const changed = () => clientError(409, '本户模板、版本、价格或创建授权已变化，本次未提交。');
const unavailable = '中心未开放本场本户的模板新建或尚未升级，当前只读。';
const requestId = () => (BigInt('0x' + randomBytes(13).toString('hex')) + 1n).toString();
const living = room => room.status === 'LIVING' && room.endedAt === null;
const binding = room => JSON.stringify([room.startedAt, room.anchorId, room.awemeId, [...room.accountIds].sort()]);
const sameAccounts = (room, grant) => isDeepStrictEqual(room.accountIds.toSorted(), grant.accountIds.toSorted());
const remote = (operation, input) => ({action: 'creation', operation, ...scopeOf(input),
  ...(input.roomLeaseId && ['list', 'create'].includes(operation) && {roomLeaseId: input.roomLeaseId}),
  ...(operation !== 'list' && {requestId: input.requestId}),
  ...(['create', 'reconcile'].includes(operation) && {templateId: input.templateId, fingerprint: input.fingerprint}),
  ...(operation === 'reconcile' && {approvedAt: input.approvedAt})});

export function creationAnalysis({view, room, input, ticket, at, clock}) {
  const audit = createExpertCall({kind: 'creation', roomId: room.roomId, ticket, clock});
  const instructions = ticket ? ticket.instructions(creationInstructions) : creationInstructions;
  const allowed = state => state.health?.knowledge?.local === true && ticket?.control !== true &&
    isAccountList(state.controlAccountIds) && room.accountIds.every(id => state.controlAccountIds.includes(id)) &&
    ticket?.canReferencePatterns?.() === true;
  const candidate = view.health?.expert && allowed(view)
    ? expertReference({view, room, input, instructions, kind: 'creation', now: at, crossAccount: false, audit}) : null;
  const expert = candidate && ticket.matchesExpert?.(candidate, view, false) ? candidate : null;
  audit.select(view, candidate, expert);
  let action;

  function check(current) {
    if (!expert) return;
    try {
      if (!allowed(current) || !ticket.matchesExpert(expert, current, false)) throw expired();
      ticket.checkReferences();
    } catch (error) {
      audit.changed();
      throw error;
    }
  }

  function decide(raw) {
    audit.returned(raw);
    check(view);
    const result = expertResult(raw, expert);
    action = creationDecision(ticket ? ticket.primary(result.reply) : result.reply);
    audit.feedback(result.usage);
    return action;
  }

  function finish(phase, time, requestId) {
    audit.finish(phase, time, {action, requestId, outcome: phase});
  }

  return {input: expert?.input ?? input, referenced: !!expert, check, decide, audit: finish,
    request: audit.request, returned: audit.returned, denied: audit.denied, block: audit.block,
    instructions: expert ? expert.instructions.replace('外层仅含 text 和 assessment。', '外层仅含 text、assessment 和 expertUse。') : instructions};
}

export function createCreationClient({now, readState, send, chat, lifetime, dataDirectory, scope, learning}) {
  const store = openCreationStore({dataDirectory, scope, now});
  const previews = new Map(), jobs = new Map(), work = new Set();
  const local = new AbortController();
  const service = AbortSignal.any([lifetime, local.signal]);
  let closing;

  function remember(job, phase, reason, row) {
    const {ticket, grant: {edition, requestId}} = job;
    job.analysis?.audit(phase, undefined, job.sent ? requestId : null);
    if (!ticket) return;
    const create = job.decision === 'create';
    const id = edition === 'marketing' ? row?.promotionId : row?.projectId;
    if (phase !== 'decided') job.ticket = null;
    ticket.record({action: create ? 'create' : 'hold', edition, index: create ? 1 : null,
      id: id ?? null, previous: null, next: create ? false : null, phase, requestId, reason,
      sentAt: row?.sentAt, observedAt: row?.observedAt});
  }

  function reconcile(reply, input) {
    const row = store.accept(reply, input);
    learning?.receipt({...row, source: 'creation'});
    return row;
  }

  async function recover(input, signal, request, listed) {
    for (const {row, received} of store.awaiting(now() - intervalMs)) {
      if (jobs.has(row.requestId) || listed?.has(row.requestId)) continue;
      if (input?.requestId && (received || row.requestId !== input.requestId)) continue;
      if (input && row.accountId !== input.accountId && row.roomId !== input.roomId) continue;
      const command = remote(received ? 'status' : 'reconcile', row);
      let reply;
      try { reply = await request(command, signal); }
      catch (error) {
        signal.throwIfAborted();
        if (![400, 403, 404, 405, 408, 409, 429, 503, 504].includes(error.status)) throw error;
        continue;
      }
      signal.throwIfAborted();
      const result = !received && isDeepStrictEqual(reply, {...command, ok: true, state: 'notAccepted'})
        ? store.notAccepted(row) : store.accept(reply, row);
      if (input) learning?.receipt({...result, source: 'creation'});
    }
  }

  function track(task) {
    work.add(task);
    const done = () => work.delete(task);
    task.then(done, done);
    return task;
  }

  async function directory(input, awemeId, signal) {
    const result = await send(remote('list', input), signal);
    signal.throwIfAborted();
    return creationDirectory(result, {...scopeOf(input), awemeId}, now());
  }

  function available(input) {
    const active = store.activeRequest(input);
    if (active && active !== input.requestId) throw concurrent();
  }

  async function inspect(input, signal, previous) {
    const state = await readState(input.accountId, signal, undefined, input.roomLeaseId ? 'desktop' : undefined);
    signal.throwIfAborted();
    const room = writableCreationRoom(state, input, now());
    if (!living(room)) throw clientError(409, '本场未在播，只可查看或复核原创建请求。');
    const {templates, rows} = await directory(input, room.awemeId, signal);
    signal.throwIfAborted();
    if (rows.some(row => row.state === 'pending')) throw concurrent();
    const template = templates.find(row => row.templateId === input.templateId && row.fingerprint === input.fingerprint);
    if (!template || previous && !isDeepStrictEqual(template, previous.template)) throw changed();
    const evidence = inspectCreation(state, {...input, ...template}, now(), previous?.checked);
    return {template, checked: evidence, binding: binding(room), room, view: state};
  }

  async function preview(input, signal) {
    if (store.activeRequest(input)) await recover(input, signal, send);
    available(input);
    for (const [id, item] of previews) if (item.deadline <= performance.now()) previews.delete(id);
    if (previews.size >= 64 && !previews.has(input.roomId)) throw clientError(429, '本机预览数量已达上限，请稍后再试。');
    const slot = {deadline: performance.now() + intervalMs};
    previews.set(input.roomId, slot);
    try {
      const {template, checked, binding} = await inspect(input, signal, null);
      signal.throwIfAborted();
      available(input);
      if (previews.get(input.roomId) !== slot) throw expired();
      const at = now(), expiresAt = Math.min(at + intervalMs, template.expiresAt);
      if (at >= expiresAt) throw expired();
      const {targetOrders, targetCostFen, model} = input;
      const grant = {...scopeOf(input), ...template, requestId: requestId(), targetOrders, targetCostFen, model};
      Object.assign(slot, {template, grant, checked: {baseline: checked.baseline}, at, expiresAt, binding,
        deadline: performance.now() + expiresAt - at});
      return {ok: true, preview: {...grant, expiresAt}};
    } catch (error) {
      if (previews.get(input.roomId) === slot) previews.delete(input.roomId);
      throw error;
    }
  }

  function check(job) {
    job.signal.throwIfAborted();
    const at = now();
    if (!timestamp(at) || at < job.at || at >= job.expiresAt || performance.now() >= job.deadline
        || jobs.get(job.grant.requestId) !== job) throw expired();
    job.at = at;
  }

  function end(job) {
    clearTimeout(job.timer);
    clearInterval(job.watch);
    jobs.delete(job.grant.requestId);
    job.controller.abort();
  }

  function cancel(job) {
    end(job);
    return job.sent ? store.get(job.grant) : store.stop(job.grant);
  }

  function verifyLive(job, view) {
    check(job);
    if (job.sent) return;
    const room = writableCreationRoom(view, job.grant, job.at);
    if (!living(room) || room.orderAnalysis?.source !== 'ad' || room.orderAnalysis.scope !== 'room' || !timestamp(room.observedAt) || room.observedAt > view.asOf
        || job.at - room.observedAt >= intervalMs || view.health.ordersEnabled !== false || view.health.collectorError
        || job.binding !== binding(room)) throw expired();
    job.analysis?.check(view);
  }

  async function watch(job) {
    if (job.checking || job.sent) return;
    job.checking = true;
    try {
      check(job);
      verifyLive(job, await readState('summary', job.signal));
    } catch {
      if (!job.signal.aborted && !job.sent) cancel(job);
    } finally { job.checking = false; }
  }

  async function compareHistory(job, before) {
    const {grant, ticket, decision} = job;
    const ask = ({instructions, input, signal, requireCurrent}) =>
      chat({model: grant.model, instructions, input, signal, beforeSend: async active => {
        check(job);
        const current = await inspect(grant, active, before);
        check(job);
        job.analysis.check(current.view);
        requireCurrent();
      }});
    const use = await ticket.compare({action: decision, index: decision === 'create' ? 1 : null,
      edition: grant.edition, ask, signal: job.signal});
    check(job);
    return use.hold;
  }

  async function run(job, slot) {
    const {grant, signal} = job;
    let message = '本场数据或独立创建授权未通过核验，本次未提交。';
    try {
      check(job);
      const before = await inspect(grant, signal, slot);
      check(job);
      const {model, accountId, targetCostFen, targetOrders, edition} = grant;
      job.ticket = learning?.begin({kind: 'creation', room: {...before.room, learningKey: before.room.learningKey}, accountId,
        model, targetCostFen, targetOrders, edition, input: before.checked.input});
      const {ticket} = job;
      if (ticket) check(job);
      message = '本机模型连接或判断未通过核验，本次未提交。';
      job.message = '正在根据本场广告归因付费和消耗判断是否新建关闭广告。';
      const analysis = creationAnalysis({view: before.view, room: before.room, input: before.checked.input, ticket, at: job.at, clock: now});
      job.analysis = analysis;
      const request = {model, instructions: analysis.instructions, input: analysis.input, signal};
      if (!analysis.referenced) analysis.request();
      else request.beforeSend = active => {
        try {
          active.throwIfAborted();
          check(job);
          analysis.check(before.view);
          analysis.request();
        } catch (error) {
          analysis.denied();
          throw error;
        }
      };
      const raw = await chat(request);
      analysis.returned(raw);
      check(job);
      job.decision = analysis.decide(raw);
      message = '决策期间场次、模板、授权或经营读数已变化，本次未提交。';
      const hold = ticket && await compareHistory(job, before);
      const current = await inspect(grant, signal, before);
      check(job);
      analysis.check(current.view);
      ticket?.checkComparison();
      if (job.decision === 'hold' || hold) {
        store.transition(grant, 'hold', '模型决定维持现状，本次未提交创建。');
        const independent = job.decision === 'hold';
        job.decision = 'hold';
        remember(job, 'hold', independent && !analysis.referenced ? '独立判断维持现状。' : '历史辅助复核后维持现状。');
        return;
      }
      message = '创建决策记录或最终授权核验未通过，本次未提交。';
      remember(job, 'decided', '已通过单次授权核验，准备新建关闭广告。');
      check(job);
      store.markPending(grant);
      job.sent = true;
      check(job);
      job.message = '已交中心核实，正在等待关闭广告的新 ID 和独立回读。';
      const reply = await send(remote('create', grant), signal);
      signal.throwIfAborted();
      const row = store.accept(reply, grant);
      if (row.state === 'verified') remember(job, 'verified', '按新 ID 独立回读，已核实广告关闭。', row);
      else if (row.state === 'projectOnly' || row.state === 'failed') remember(job, 'failed', row.message, row);
      else remember(job, 'unconfirmed', row.enabled ? '新广告开启，需人工核实。' : '新广告关闭状态待核实。', row);
    } catch {
      if (!job.sent && job.decision) job.analysis.block();
      if (job.sent) remember(job, 'unconfirmed', '创建结果待按原请求核实。');
      else if (signal.aborted) remember(job, 'skipped', '创建授权已停止，本次未提交。');
      else remember(job, 'failed', message);
      if (!signal.aborted && !job.sent) store.transition(grant, 'failed', message);
    } finally { end(job); }
  }

  async function start(input, signal) {
    const slot = previews.get(input.roomId);
    if (!slot?.grant || !sameScope(slot.grant, input) || slot.grant.requestId !== input.requestId) throw expired();
    const state = await readState('summary', signal);
    signal.throwIfAborted();
    if (previews.get(input.roomId) !== slot) throw expired();
    previews.delete(input.roomId);
    const at = now();
    if (!timestamp(at) || at < slot.at || at >= slot.expiresAt || performance.now() >= slot.deadline) throw expired();
    writableCreationRoom(state, input, at);
    if (jobs.size >= 2) throw clientError(429, '本机已有两项创建决策正在运行，请稍后再试。');
    available(input);
    signal.throwIfAborted();
    const grant = {...slot.grant, approvedAt: at};
    const expiresAt = Math.min(at + intervalMs, grant.expiresAt);
    const controller = new AbortController();
    const job = {grant, controller, at, expiresAt, binding: slot.binding, deadline: performance.now() + expiresAt - at,
      signal: AbortSignal.any([service, controller.signal]), sent: false};
    const row = store.begin(grant);
    job.message = row.message;
    jobs.set(input.requestId, job);
    job.timer = setTimeout(() => track(Promise.resolve().then(() => cancel(job))), expiresAt - at).unref();
    job.watch = setInterval(() => track(watch(job)), 5_000).unref();
    track(run(job, slot));
    return row;
  }

  function running(view) {
    const active = [];
    for (const job of jobs.values()) {
      try { if (view) verifyLive(job, view); else check(job); }
      catch { cancel(job); continue; }
      const {grant, expiresAt, message} = job;
      active.push({...scopeOf(grant), requestId: grant.requestId, expiresAt, state: 'running', message});
    }
    return active;
  }

  function stop(roomId) {
    previews.delete(roomId);
    let stopped = 0;
    for (const job of jobs.values()) {
      if (job.grant.roomId !== roomId) continue;
      cancel(job);
      stopped++;
    }
    return {stopped, pending: Number(store.pending(roomId))};
  }

  function current(row) {
    const job = jobs.get(row.requestId);
    if (!job || row.enabled !== null || !['pending', 'running'].includes(row.state)) return row;
    return {...row, state: 'running', message: job.message};
  }

  async function catalog(input, room, control, signal) {
    let result;
    try { result = await directory(input, room.awemeId, signal); }
    catch (error) {
      signal.throwIfAborted();
      if (![400, 403, 404, 405].includes(error.status)) throw error;
      result = {templates: [], rows: []};
    }
    signal.throwIfAborted();
    const rows = new Map();
    for (const row of result.rows) rows.set(row.requestId, control ? reconcile(row, row) : row);
    if (control && store.activeRequest(input)) await recover(input, signal, send, rows);
    const busy = control && store.activeRequest(input) || result.rows.some(row => row.state === 'pending');
    const templates = busy || !control || !living(room) ? [] : result.templates;
    return {rows, templates, busy};
  }

  async function list(input, room, control, signal) {
    const {rows, templates, busy} = await catalog(input, room, control, signal);
    for (const row of control ? store.history(input) : []) {
      if (row.awemeId === room.awemeId) rows.set(row.requestId, current(row));
    }
    const message = busy ? '本场或本户有创建请求正在处理，请先核实原回执。'
      : !living(room) ? '本场未在播，仅可查看或复核原请求。' : templates.length ? '' : unavailable;
    return {ok: true, ...scopeOf(input), templates, rows: [...rows.values()].sort((a, b) => b.createdAt - a.createdAt), message};
  }

  async function roomTemplates(grant, view, signal) {
    signal.throwIfAborted();
    const {roomId, accountIds, leaseId} = grant;
    if (!isAccountId(leaseId) || !isAccountList(accountIds) || view.health?.managedOnly || view.demo) return [];
    const templates = [];
    for (const accountId of accountIds) {
      let room;
      try { room = writableCreationRoom(view, {roomId, accountId}, now()); }
      catch (error) {
        if (![403, 409].includes(error.status)) throw error;
        return [];
      }
      if (!living(room) || !sameAccounts(room, grant)) return [];
      for (const edition of ['standard', 'marketing']) {
        const input = {roomId, accountId, edition, roomLeaseId: leaseId};
        const result = await catalog(input, room, true, signal);
        if (result.busy) return [];
        for (const template of result.templates) templates.push({accountId, edition, ...template});
      }
    }
    const at = now();
    return templates.filter(template => template.expiresAt > at);
  }

  async function createForRoom(grant, selection, signal, checkReferences) {
    signal.throwIfAborted();
    const {roomId, leaseId, model, targetCostFen, targetOrders} = grant;
    const {accountId, edition, templateId, fingerprint} = selection;
    if (!isAccountId(leaseId) || !isAccountList(grant.accountIds) || !grant.accountIds.includes(accountId)) throw expired();
    const input = creationRequest({action: 'preview', roomId, accountId, edition, templateId, fingerprint, model,
      targetCostFen, targetOrders});
    input.roomLeaseId = leaseId;
    available(input);
    const {room, template, view} = await inspect(input, signal, null);
    signal.throwIfAborted();
    const approvedAt = now();
    if (!sameAccounts(room, grant) || !timestamp(selection.expiresAt) || approvedAt >= selection.expiresAt ||
        approvedAt >= template.expiresAt || ['awemeId', 'budgetFen', 'bidFen'].some(key => selection[key] !== template[key])) {
      throw changed();
    }
    available(input);
    checkReferences?.(view);
    const approval = {...input, ...template, requestId: requestId(), approvedAt};
    store.begin(approval);
    store.markPending(approval);
    let row;
    try {
      const reply = await send(remote('create', approval), signal);
      row = store.accept(reply, approval);
    } catch (error) {
      throw Object.assign(error, {receipt: store.get(approval)});
    }
    if (row.state !== 'verified') throw Object.assign(clientError(409, row.message), {receipt: row});
    return row;
  }

  async function lookup(input, saved, signal) {
    if (saved?.state === 'pending' && saved.sentAt === null && now() - saved.approvedAt >= intervalMs) {
      await recover(input, signal, send);
      const row = store.get(input);
      if (row.state !== 'pending') return row;
    }
    let reply;
    try { reply = await send(remote(input.action, input), signal); }
    catch (error) {
      signal.throwIfAborted();
      if (saved?.state !== 'pending' || ![403, 404, 408, 409, 429, 503, 504].includes(error.status)) throw error;
      const state = await readState('summary', signal);
      signal.throwIfAborted();
      const room = creationRoom(state, input, now(), true);
      if (room.awemeId !== saved.awemeId) throw changed();
      return store.get(input);
    }
    signal.throwIfAborted();
    return reconcile(reply, input);
  }

  async function dispatchRequest(body, signal) {
    const input = creationRequest(body);
    signal.throwIfAborted();
    if (input.action === 'preview') return preview(input, signal);
    if (input.action === 'start') return start(input, signal);
    const job = jobs.get(input.requestId);
    if (job && !sameScope(job.grant, input)) throw expired();
    if (input.action === 'stop' && job) return cancel(job);
    const saved = input.requestId && store.get(input);
    if (['status', 'review'].includes(input.action) && !job && (!saved || ['pending', 'verified', 'projectOnly'].includes(saved.state))) {
      return lookup(input, saved, signal);
    }
    const state = await readState('summary', signal);
    signal.throwIfAborted();
    const room = creationRoom(state, input, now(), input.action !== 'list');
    if (input.action === 'list') return list(input, room, state.controlAccountIds.includes(input.accountId), signal);
    const latest = store.get(input);
    if (!latest) throw clientError(404, '本机没有对应的创建任务。');
    if (latest.awemeId !== room.awemeId) throw changed();
    if (input.action === 'status' && job && !jobs.has(input.requestId) && latest.state === 'pending') {
      return lookup(input, latest, signal);
    }
    return current(latest);
  }

  function dispatch(body, signal) {
    return track(dispatchRequest(body, AbortSignal.any([signal, service])));
  }

  function close() {
    if (closing) return closing;
    local.abort();
    previews.clear();
    for (const job of jobs.values()) cancel(job);
    closing = Promise.allSettled([...work]).then(() => store.close());
    return closing;
  }

  function roomSelection(roomId, requestId) {
    const job = jobs.get(requestId);
    if (job?.grant.roomId !== roomId) return null;
    const [startedAt, anchorId, awemeId, accountIds] = JSON.parse(job.binding);
    return {startedAt, anchorId, awemeId, accountIds};
  }

  return {dispatch, running, stop, roomSelection, close,
    roomTemplates: (grant, view, signal) => track(roomTemplates(grant, view, AbortSignal.any([signal, service]))),
    createForRoom: (grant, template, signal, check) => track(createForRoom(grant, template, AbortSignal.any([signal, service]), check)),
    recover: (signal, request) => track(recover(null, AbortSignal.any([signal, service]), request))};
}
