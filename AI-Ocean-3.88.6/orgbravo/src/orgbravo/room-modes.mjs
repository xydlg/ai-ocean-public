import {createHmac, randomBytes} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {join} from 'node:path';
import {openPrivateDb} from '../runtime/private-db.mjs';
import {linkedAccount} from './client-analysis-detail.mjs';
import {clientError} from './client-analysis.mjs';
import {handle} from './ocean-data.mjs';
import {hasFields, isAccountId, isAccountList} from './server-config.mjs';

const fields = ['action', 'roomId'];
const denied = () => clientError(403, '本场不在当前设备可见范围内。');
const changing = () => clientError(409, '本场正在切换模式，请稍后核实当前状态。');
const changed = () => clientError(409, '本场模式选择已经变化，请刷新后再操作。');
const preferenceFile = 'room-modes.sqlite';

export function createModePreferences({directory, scope, now}) {
  const key = value => createHmac('sha256', scope).update(JSON.stringify(value)).digest('hex');
  const device = key(['orgbravo', 'room-modes']);
  const identity = ({anchorId, awemeId, startedAt, accountIds}) => key([anchorId, awemeId, startedAt, accountIds.toSorted()]);
  let db;

  function open(create) {
    if (db) return db;
    if (!create && !lstatSync(join(directory, preferenceFile), {throwIfNoEntry: false})) return null;
    const opened = openPrivateDb(directory, preferenceFile);
    try {
      opened.exec(`PRAGMA busy_timeout=1000;
        PRAGMA secure_delete=ON;
        CREATE TABLE IF NOT EXISTS mode_preferences (
          device TEXT NOT NULL, roomId TEXT NOT NULL, binding TEXT NOT NULL,
          preferenceId TEXT NOT NULL, source TEXT NOT NULL, scope TEXT NOT NULL,
          accountIds TEXT NOT NULL, selectedAt INTEGER NOT NULL,
          PRIMARY KEY(device,roomId,binding)
        ) STRICT`);
      db = opened;
      return db;
    } catch (error) { opened.close(); throw error; }
  }

  function save(room, source, {roomId, accountIds, accountId}) {
    const selected = accountIds ?? [accountId];
    if (!isAccountId(roomId) || !isAccountId(room?.anchorId) || !handle(room.awemeId) ||
        room.roomId !== undefined && room.roomId !== roomId ||
        !Number.isSafeInteger(room.startedAt) || room.startedAt <= 0 || !isAccountList(room.accountIds) ||
        !isAccountList(selected) || !selected.length || selected.some(id => !room.accountIds.includes(id)) ||
        source === 'personal' && !accountIds || source === 'creation' && accountIds ||
        source === 'managed' && accountIds && accountIds.length !== room.accountIds.length ||
        !['personal', 'managed', 'creation'].includes(source)) throw changed();
    const preferenceId = (BigInt('0x' + randomBytes(12).toString('hex')) + 1n).toString();
    open(true).prepare('INSERT OR REPLACE INTO mode_preferences VALUES (?,?,?,?,?,?,?,?)')
      .run(device, roomId, identity(room), preferenceId, source, accountIds ? 'room' : 'single', JSON.stringify(selected), now());
    return preferenceId;
  }

  function list({visible, authorized, controls}) {
    if (!visible.size || !open(false)) return [];
    const rows = db.prepare(`SELECT roomId,binding,preferenceId,source,scope,accountIds,selectedAt FROM mode_preferences
      WHERE device=? AND roomId IN (SELECT value FROM json_each(?)) ORDER BY roomId`).all(device, JSON.stringify([...visible.keys()]));
    const selections = [];
    for (const {roomId, binding, preferenceId, source, scope, accountIds: raw, selectedAt} of rows) {
      const room = visible.get(roomId);
      if (!room || identity(room) !== binding) continue;
      const accountIds = JSON.parse(raw);
      if (!isAccountList(accountIds) || !accountIds.length || accountIds.some(id => !room.accountIds.includes(id) ||
          source === 'managed' && !authorized.has(id) || source === 'creation' && !controls.has(id))) continue;
      selections.push({roomId, accountIds, mode: source === 'personal' ? 'analysis' : 'managed',
        source, scope, startedAt: room.startedAt, selectedAt, preferenceId});
    }
    return selections;
  }

  function remove(roomId, preferenceId) {
    return open(false)?.prepare('DELETE FROM mode_preferences WHERE device=? AND roomId=? AND preferenceId=?')
      .run(device, roomId, preferenceId).changes === 1;
  }

  return {save, list, remove, close: () => db?.close()};
}

export function linkedRoom(room, accounts) {
  const {accountIds, awemeId} = room;
  return isAccountId(room.anchorId) && !!handle(awemeId) && (room.company === undefined || room.company === 'orgbravo') &&
    isAccountList(accountIds) && accountIds.length > 0 && accountIds.every(id => linkedAccount(accounts.get(id), awemeId));
}

function visibleRooms({company, version, rooms, accounts, asOf, health, demo}, at) {
  if (company !== 'orgbravo' || version !== '2.0' || !Array.isArray(rooms) || !Array.isArray(accounts)) throw denied();
  if (demo) throw clientError(403, '离线演示已停用场次模式。');
  const fresh = time => Number.isSafeInteger(time) && time > 0 && time <= at && at - time < 300_000;
  if (health.directoryReady !== true || !fresh(asOf) || health.directoryAt !== undefined &&
      (!fresh(health.directoryAt) || health.directoryAt > asOf)) {
    throw clientError(409, '中心授权目录暂不可用或已过期，请重新核实场次模式。');
  }
  const ids = accounts.map(row => row?.accountId);
  if (!isAccountList(ids)) throw clientError(409, '中心广告户可见范围不明确。');
  const allowed = new Map(accounts.map(row => [row.accountId, row]));
  const visible = new Map();
  for (const room of rooms) {
    if (!isAccountId(room?.roomId)) continue;
    const {roomId} = room;
    visible.set(roomId, !visible.has(roomId) && linkedRoom(room, allowed) ? room : null);
  }
  return visible;
}

function modeScope(state, at, requireManaged) {
  const visible = visibleRooms(state, at);
  const controls = new Set(state.controlAccountIds);
  const ids = state.health.managedAccountIds ?? (requireManaged ? null : []);
  const grants = state.health.managedAuthorizations ?? ids;
  if (!isAccountList(ids) || !isAccountList(grants) || ids.some(id => !controls.has(id))) {
    throw clientError(409, '中心未确认本机托管权限，请核实中心版本和设备授权。');
  }
  const managed = new Set(ids), authorized = grants === ids ? managed : new Set(grants);
  return {state, visible, controls, managed, authorized};
}

export function managedScope(state, at) {
  return modeScope(state, at, true);
}

function cancels(start, source, body) {
  if (source === 'modes') return true;
  if (source !== start.source) return false;
  if (source === 'personal') return hasFields(body, fields, []);
  if (body.accountId !== start.body.accountId) return false;
  if (source === 'managed') return hasFields(body, [...fields, 'accountId'], []);
  return hasFields(body, [...fields, 'accountId', 'edition', 'requestId'], []) &&
    body.edition === start.body.edition && body.requestId === start.body.requestId;
}

export function createRoomModes({now, readState, services, lifetime, preferences}) {
  const starting = new Map(), stopping = new Map();
  const stoppingRuns = new Map();
  const selected = new Map();
  let revision = 0, latest;

  function observeState(state) {
    latest = null;
    if (!preferences || !state || state.demo || !state.health.directoryReady) return;
    const {company, version, asOf, controlAccountIds, health, accounts, rooms} = state;
    const {directoryReady, directoryAt, managedAccountIds, managedAuthorizations} = health;
    latest = {company, version, asOf, controlAccountIds,
      health: {directoryReady, directoryAt, managedAccountIds, managedAuthorizations},
      accounts: accounts.map(row => row && ({accountId: row.accountId, company: row.company, valid: row.valid, awemes: row.awemes})),
      rooms: rooms.map(row => row && ({roomId: row.roomId, company: row.company, startedAt: row.startedAt,
        anchorId: row.anchorId, awemeId: row.awemeId, accountIds: row.accountIds}))};
  }

  function cachedScope() {
    if (!latest) return null;
    try { return modeScope(latest, now(), false); }
    catch { return null; }
  }

  function accepted(body, result) {
    const {roomId, accountId, requestId} = body;
    const entry = starting.get(roomId);
    if (!preferences || entry?.body !== body || entry.saved || entry.controller.signal.aborted) return;
    const {source} = entry;
    const {desk, personal, creation} = services();
    const job = result.sessions?.find(row => row.roomId === roomId && row.accountId === accountId);
    if (source === 'managed' && !job) return;
    try {
      const room = source === 'personal' ? personal.roomSelection(roomId) : source === 'managed' ?
        desk.roomSelection(roomId, accountId) : creation.roomSelection(roomId, requestId);
      const preferenceId = preferences.save(room, source, body);
      selected.set(roomId, {source, preferenceId, runId: job?.runId, accountId, requestId});
      entry.saved = true;
    } catch {
      throw clientError(503, '本场启动已受理，但未能保存本机模式选择，请核实当前任务和本机存储。');
    }
  }

  function clearSelected(source, body) {
    const selection = selected.get(body.roomId);
    if (!selection || selection.runId !== body.runId) return;
    if (source !== 'modes' && (source !== selection.source || selection.accountId !== body.accountId ||
        selection.requestId !== body.requestId)) return;
    preferences.remove(body.roomId, selection.preferenceId);
    selected.delete(body.roomId);
  }

  function active(scope) {
    const {desk, personal, creation} = services();
    const rooms = [];
    for (const {roomId, accountIds, expiresAt, waiting} of personal?.activeRooms() ?? []) {
      rooms.push({roomId, mode: 'analysis', source: 'personal', accountIds, expiresAt, ...(waiting && {waiting: true})});
    }
    for (const [source, jobs] of [['managed', desk?.activeRooms(scope)], ['creation', creation?.running(scope?.state)]]) {
      for (const {roomId, accountId, accountIds, expiresAt, runId, waiting} of jobs ?? []) {
        rooms.push({roomId, mode: 'managed', source, accountIds: accountIds ?? [accountId], expiresAt,
          ...(runId && {runId}), ...(waiting && {waiting: true})});
      }
    }
    return rooms;
  }

  async function start(source, body, signal, run) {
    const {roomId} = body;
    if (starting.has(roomId) || stopping.has(roomId)) throw changing();
    if (active().some(room => room.roomId === roomId)) {
      throw clientError(409, '本场已开启分析或托管，请先切回监控并核实停止结果。');
    }
    if (services().desk?.releasePending(roomId)) throw clientError(409, '中心尚未确认释放本场托管授权，请稍后再试。');
    const controller = new AbortController();
    const entry = {source, body, controller};
    revision++;
    starting.set(roomId, entry);
    try {
      entry.work = run(AbortSignal.any([signal, controller.signal]));
      const result = await entry.work;
      controller.signal.throwIfAborted();
      accepted(body, result);
      return result;
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      throw clientError(409, '本次启动已取消，请核实当前场次模式。');
    } finally {
      starting.delete(roomId);
      revision++;
    }
  }

  async function stop(source, body, run) {
    const {roomId} = body;
    const start = starting.get(roomId);
    const cancel = start && cancels(start, source, body);
    revision++;
    stopping.set(roomId, (stopping.get(roomId) ?? 0) + 1);
    try {
      if (cancel) start.controller.abort();
      const result = await run(lifetime);
      if (source !== 'modes' && (!cancel || start.saved)) clearSelected(source, body);
      return result;
    } finally {
      if (cancel) await start.work.catch(() => {});
      const others = stopping.get(roomId) - 1;
      if (others) stopping.set(roomId, others);
      else stopping.delete(roomId);
    }
  }

  function dispatch(source, body, signal, run) {
    signal.throwIfAborted();
    if (isAccountId(body.roomId)) {
      if (body.action === 'start') return start(source, body, signal, run);
      if (body.action === 'stop') return stop(source, body, run);
    }
    return run(signal);
  }

  function choicesFor(scope) {
    const choices = preferences?.list(scope) ?? [];
    let jobs;
    for (const choice of choices) {
      if (choice.source !== 'managed' || choice.accountIds.every(id => scope.managed.has(id))) continue;
      const selection = selected.get(choice.roomId);
      if (selection?.preferenceId !== choice.preferenceId) continue;
      jobs ??= services().desk?.activeRooms() ?? [];
      if (jobs.some(job => job.roomId === choice.roomId && job.runId === selection.runId &&
          job.accountId === selection.accountId)) choice.waiting = true;
    }
    return choices;
  }

  function response(current, scope) {
    if (!scope) return {ok: true, rooms: []};
    const {visible, controls, managed} = scope;
    const rooms = current.filter(({roomId, mode, source, accountIds}) => accountIds.every(id =>
      visible.get(roomId)?.accountIds.includes(id) && (mode === 'analysis' || controls.has(id)) &&
      (source !== 'managed' || managed.has(id))));
    const choices = choicesFor(scope);
    return {ok: true, rooms, ...(choices.length && {preferences: choices})};
  }

  function updatePreference({action, roomId, preferenceId}) {
    if (starting.has(roomId) || stopping.has(roomId)) throw changing();
    const scope = cachedScope();
    if (!scope?.visible.get(roomId)) throw denied();
    const choice = choicesFor(scope).find(row => row.roomId === roomId);
    if (choice?.preferenceId !== preferenceId) throw changed();
    if (action === 'stop') {
      if (!choice.waiting) throw changed();
      const body = {roomId, preferenceId, runId: selected.get(roomId).runId};
      return stop('modes', body, () => stopRoom(body, false, true));
    }
    const current = active();
    if (current.some(row => row.roomId === roomId)) throw changing();
    if (!preferences.remove(roomId, preferenceId)) throw changed();
    if (selected.get(roomId)?.preferenceId === preferenceId) selected.delete(roomId);
    return response(current, scope);
  }

  async function list(signal, stopped, includeSessions) {
    const current = active();
    if (!stopped && !current.length) return response(current, cachedScope());
    const requested = ++revision;
    const observe = services().personal?.observe();
    let state;
    try {
      state = await readState('summary', signal);
      signal.throwIfAborted();
      // 目录复核期间普通摘要会暂时清空调控户。原租约的单户读取会等待复核完成。
      if (!state.demo && state.health.directoryReady && !state.controlAccountIds.length) {
        const visible = new Set(state.accounts.map(row => row.accountId));
        const job = current.find(row => row.source === 'managed' && visible.has(row.accountIds[0]));
        if (job) state = await readState(job.accountIds[0], signal);
      }
    }
    catch (error) {
      if (!signal.aborted) observe?.(null, error);
      throw error;
    }
    signal.throwIfAborted();
    observe?.(state);
    const scope = modeScope(state, now(), includeSessions);
    if (stopped && !scope.visible.get(stopped)) throw denied();
    const result = response(active(requested === revision ? scope : null), scope);
    if (includeSessions && requested === revision) {
      result.sessions = services().desk?.visibleSessions(scope).sessions ?? [];
    }
    return result;
  }

  async function stoppedResult(roomId, runId, pending) {
    let result;
    try { result = await list(lifetime, roomId, false); }
    catch (error) {
      if (error.status === 403) throw denied();
      throw clientError(error.status || 502, '本机已停止本场自动任务，中心状态暂时无法核实，请刷新后确认。');
    }
    if (runId) result.stopped = {roomId, runId, local: true, leaseReleased: true, pending, platformPaused: null};
    if (pending) {
      result.message = '已停止后续自动任务，已提交的操作请按原请求复核，勿重复提交。';
    }
    return result;
  }

  async function stopRoom(body, repeat, running) {
    const {roomId, runId} = body;
    const {desk, personal, creation} = services();
    if (repeat) {
      if (desk.releasePending(roomId)) throw clientError(409, '本机已停止后续托管，中心尚未确认释放本场授权，请稍后核实原请求。');
      return stoppedResult(roomId, runId, repeat.pending);
    }
    const actions = [() => desk?.stopRoom(roomId)];
    if (!runId && !body.preferenceId) actions.push(() => personal?.dispatch({action: 'stop', roomId}, lifetime), () => creation?.stop(roomId));
    const results = await Promise.allSettled(actions.map(async stop => stop()));
    if (active().some(room => room.roomId === roomId)) throw clientError(409, '本场仍有任务运行，请重新核实停止结果。');
    if (running) clearSelected('modes', body);
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
    return stoppedResult(roomId, body.preferenceId ? undefined : runId, results.some(entry => entry.value?.pending));
  }

  function request(body, signal) {
    signal.throwIfAborted();
    if (body.action === 'list' && hasFields(body, ['action'], ['includeSessions']) &&
        (body.includeSessions === undefined || body.includeSessions === true)) {
      return list(signal, null, body.includeSessions === true);
    }
    if (['stop', 'forget'].includes(body.action) && hasFields(body, [...fields, 'preferenceId'], []) &&
        isAccountId(body.roomId) && isAccountId(body.preferenceId)) return updatePreference(body);
    if (body.action === 'stop' && hasFields(body, fields, ['runId']) && isAccountId(body.roomId) &&
        (!Object.hasOwn(body, 'runId') || isAccountId(body.runId))) {
      const pending = starting.get(body.roomId);
      if (pending?.source === 'managed' && pending.body.accountIds) throw changing();
      const stopping = stoppingRuns.get(body.roomId);
      if (stopping && stopping.runId === body.runId) return stopping.work;
      const desk = services().desk;
      const current = active().find(job => job.roomId === body.roomId);
      const repeat = body.runId && !pending && !current && desk?.stoppedRun?.(body.roomId, body.runId);
      if (current?.runId !== body.runId && !repeat) {
        throw clientError(409, '本次停止与当前托管不符，请刷新本场模式，核实后再操作。');
      }
      const work = stop('modes', body, () => stopRoom(body, repeat, current && (!pending || pending.saved)));
      if (!body.runId) return work;
      stoppingRuns.set(body.roomId, {runId: body.runId, work});
      return work.finally(() => stoppingRuns.delete(body.roomId));
    }
    throw clientError(400, '请选择读取场次模式或按完整房间号停止本场自动任务。');
  }

  return {dispatch, request, accepted, observeState, close: () => preferences?.close()};
}
