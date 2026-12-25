import {createHash, createHmac} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {join} from 'node:path';
import {openPrivateDb, privateDirectory} from '../runtime/private-db.mjs';
import {clientError} from './client-analysis.mjs';
import {callCenter, centerArchive, centerState} from './client-center.mjs';
import {deviceScope} from './client-config.mjs';
import {isAccountList} from './client-validation.mjs';
import {eventSchema, normalizeEvent} from './agent-event.mjs';
import {createAgentOutbox} from './agent-outbox.mjs';
import {publicOrderAnalysis, queryReport} from './agent-query.mjs';

const filename = 'agent-outbox.sqlite';
const invalid = () => clientError(502, '中心经验回执未通过核验。');
const timestamp = value => Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000;
const rejected = error => error?.status >= 400 && error.status < 500 && ![408, 423, 425, 429].includes(error.status);
const idle = {pending: 0, blocked: 0, lastError: null};
const denied = () => clientError(403, '场次或完整关联户不在企业甲经验贡献授权范围内。');
const changed = () => clientError(409, '请按最新的场次、核算来源、范围和目标重新核对经验。');

function readReceipt(row, event, duplicate) {
  if (row?.id !== event.id || !timestamp(row.receivedAt)) throw invalid();
  const fields = Object.entries(row).filter(([key]) => Object.hasOwn(eventSchema.properties, key));
  let saved;
  try { saved = normalizeEvent(Object.fromEntries(fields)); }
  catch { throw invalid(); }
  if (JSON.stringify(saved) !== JSON.stringify(event)) throw clientError(409, '同一事件编号对应的内容不一致。');
  return {accepted: true, duplicate, id: event.id, receivedAt: row.receivedAt};
}

async function waitFor(pending, signal) {
  const cancelled = Promise.withResolvers();
  signal.addEventListener('abort', cancelled.resolve, {once: true});
  try {
    const result = await Promise.race([pending, cancelled.promise]);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', cancelled.resolve);
  }
}

export function createAgentClient({connection, directory, now, lifetime, background = true}) {
  let db, outbox, running;
  const controllers = new AbortController();
  const active = AbortSignal.any([controllers.signal, lifetime]);
  const scope = deviceScope(connection, 'learning');
  const owner = createHash('sha256').update('desktop-sharing:' + scope).digest('hex');
  const digest = values => createHmac('sha256', scope).update(JSON.stringify(['orgalpha/agent-check', ...values])).digest('hex');
  function queue() {
    active.throwIfAborted();
    if (!outbox) {
      privateDirectory(directory, {create: true});
      db = openPrivateDb(directory, filename);
      try {
        outbox = createAgentOutbox({db, scope, now});
        db.exec('CREATE TABLE IF NOT EXISTS agent_sharing(owner TEXT PRIMARY KEY) STRICT');
        db.exec('CREATE TABLE IF NOT EXISTS agent_checks(event TEXT PRIMARY KEY, day TEXT, proof TEXT NOT NULL) STRICT');
      }
      catch (error) { db.close(); db = undefined; outbox = undefined; throw error; }
    }
    return outbox;
  }

  const status = () => outbox || lstatSync(join(directory, filename), {throwIfNoEntry: false}) ? queue().status() : {...idle};
  function sharing() {
    if (!db && !lstatSync(join(directory, filename), {throwIfNoEntry: false})) return false;
    queue();
    return !!db.prepare('SELECT 1 FROM agent_sharing WHERE owner=?').get(owner);
  }
  async function request(body, signal) {
    const {data} = await callCenter(connection, '/api/control', {action: 'workspace', domain: 'knowledge', request: body},
      AbortSignal.any([active, signal]));
    return data;
  }

  async function checkSubject(event, room, signal) {
    if (!event.subjectId || event.source !== 'mcp') return;
    for (const account of event.accountIds) {
      const result = await queryReport(connection, {account, room: event.roomId}, signal);
      const current = result.rooms[0];
      if (current.awemeId !== room.awemeId || current.startedAt !== room.startedAt) throw changed();
      const detail = result.accounts[0].detail;
      if (detail && ['standard', 'marketing', 'tasks', 'materials'].some(key =>
        detail[key].some(row => row.id === event.subjectId || row.projectId === event.subjectId))) return;
    }
    throw denied();
  }

  async function authorize(event, day, signal) {
    if (day !== undefined && (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(day))) {
      throw clientError(400, '请核对复盘下播日期。');
    }
    if (event.requestId) normalizeEvent({...event, reason: event.requestId});
    if ([event.model, event.reason, event.requestId].some(text => text?.includes(connection.token))) {
      throw clientError(400, '经验记录不能包含设备凭据。');
    }
    const caller = AbortSignal.any([active, signal]);
    const state = await centerState(connection, caller, 'summary', undefined, 'query');
    const {agentContribution, directoryReady, collectorError} = state.health;
    if (directoryReady !== true || collectorError || !timestamp(state.asOf)) throw clientError(503, '当前无法核实设备授权。');
    const visible = new Set(state.accounts.filter(row => row.company === undefined || row.company === 'orgalpha')
      .map(row => row.accountId));
    if (state.company !== 'orgalpha' || state.demo || !isAccountList(agentContribution) ||
        !event.accountIds.every(id => visible.has(id) && agentContribution.includes(id))) throw denied();
    const archive = day ? await centerArchive(connection, day, caller, now) : null;
    const [room, duplicate] = (archive?.rows ?? state.rooms).filter(row => row.roomId === event.roomId);
    if (!room || duplicate || room.demo || room.company !== undefined && room.company !== 'orgalpha' ||
        room.dataIssue === 'coverage' || !isAccountList(room.accountIds) ||
        room.accountIds.length !== event.accountIds.length || !room.accountIds.every(id => event.accountIds.includes(id))) throw denied();
    const basis = publicOrderAnalysis(room, archive?.asOf ?? state.asOf);
    if (!timestamp(room.startedAt) || event.at < room.startedAt || event.at > now() + 300_000 ||
        basis?.source !== 'ad' || basis.scope !== 'room' || state.health.ordersEnabled !== false) throw changed();
    if (event.targetOrders !== undefined || event.expectedOrders !== undefined ||
        event.source === 'desktop' && /实单|目标单量/u.test(event.reason) ||
        event.targetCostFen !== undefined && event.targetCostFen !== basis.targetCostFen) throw changed();
    await checkSubject(event, room, caller);
    return digest([event.id, day, room.roomId, room.awemeId, room.startedAt, event.accountIds, basis.source,
      basis.scope, basis.from, basis.targetCostFen, basis.targetCount]);
  }

  async function send(event, signal) {
    const check = db.prepare('SELECT day,proof FROM agent_checks WHERE event=?').get(digest([event.id]));
    if (!check || check.proof !== await authorize(event, check.day ?? undefined, signal)) throw changed();
    const receipt = await request({action: 'agentSubmit', event}, signal);
    if (receipt.accepted !== true || receipt.id !== event.id || typeof receipt.duplicate !== 'boolean' ||
        !timestamp(receipt.receivedAt)) throw invalid();
    return {accepted: true, duplicate: receipt.duplicate, id: event.id, receivedAt: receipt.receivedAt};
  }

  async function flush(signal, id) {
    const caller = AbortSignal.any([active, signal]);
    caller.throwIfAborted();
    while (running) {
      const batch = running;
      const completed = batch.results.has(id);
      await waitFor(batch.pending, caller);
      if (!completed && batch.results.has(id)) return batch.results.get(id);
    }
    if (!status().pending) return;
    const results = new Map();
    const pending = queue().flush(async (item, current) => {
      try {
        const receipt = await send(item, current);
        results.set(item.id, {receipt});
        return receipt;
      } catch (failure) {
        results.set(item.id, {failure});
        throw failure;
      }
    }, AbortSignal.any([id ? active : caller, AbortSignal.timeout(25_000)]))
      .finally(() => { running = undefined; });
    running = {pending, results};
    const stats = await waitFor(pending, caller);
    return id ? results.get(id) : stats;
  }

  async function submit(input, signal, day) {
    signal.throwIfAborted();
    const event = normalizeEvent(input);
    const proof = await authorize(event, day, signal);
    signal.throwIfAborted();
    const pending = queue();
    const key = digest([event.id]);
    db.prepare('INSERT OR IGNORE INTO agent_checks VALUES(?,?,?)').run(key, day ?? null, proof);
    if (db.prepare('SELECT proof FROM agent_checks WHERE event=?').get(key).proof !== proof) throw changed();
    const {duplicate} = pending.enqueue(event);
    if (duplicate) pending.retryDenied(event.id);
    const {receipt, failure} = await flush(signal, event.id) ?? {};
    if (receipt) return receipt;
    if (rejected(failure)) throw failure;
    try {
      const {row} = await request({action: 'agentResult', id: event.id}, signal);
      return readReceipt(row, event, duplicate);
    } catch (error) {
      active.throwIfAborted();
      signal.throwIfAborted();
      if (error.status !== 404 && rejected(error)) throw error;
    }
    return {accepted: false, duplicate, id: event.id, queue: status()};
  }

  async function panel(body, signal) {
    if (body.action === 'agentSharing') {
      if (Object.keys(body).length !== 2 || typeof body.enabled !== 'boolean') throw clientError(400, '请选择是否同步。');
      queue();
      if (body.enabled) {
        const view = await request({action: 'agentOverview'}, signal);
        if (!view.canContribute) throw clientError(403, '当前设备没有经验贡献权限。');
        db.prepare('INSERT OR IGNORE INTO agent_sharing VALUES(?)').run(owner);
      } else db.prepare('DELETE FROM agent_sharing WHERE owner=?').run(owner);
      body = {action: 'agentOverview'};
    }
    if (body.action === 'agentFlush') {
      if (Object.keys(body).length !== 1) throw clientError(400, '补传不接受额外参数。');
      await flush(signal);
      body = {action: 'agentOverview'};
    }
    if (!['agentOverview', 'agentPermissions', 'agentGrant'].includes(body.action)) throw clientError(400, '经验操作无效。');
    const data = await request(body, signal);
    return {ok: true, ...data, ...(body.action === 'agentOverview' && {queue: status(), sharing: sharing()})};
  }
  function resume() {
    if (!active.aborted && !running) void flush(active).catch(() => {});
  }
  const timer = background && setInterval(resume, 30_000).unref();
  if (background) resume();
  async function close() {
    clearInterval(timer);
    controllers.abort();
    try { await running?.pending; } finally { db?.close(); }
  }
  return {request, submit, panel, flush, status, sharing, close};
}
