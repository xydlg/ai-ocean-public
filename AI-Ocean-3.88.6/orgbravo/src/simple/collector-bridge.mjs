import {randomUUID} from 'node:crypto';
import {Agent, request} from 'node:http';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {companies} from '../dashboard/company-accounts.mjs';
import {openPrivateDb, privateDirectory} from '../runtime/private-db.mjs';
import {validateOfficialLiveSnapshot} from './official-live-rooms.mjs';
import {readAwemeDirectory} from './aweme-directory-client.mjs';
import {interleaveCompanyAccounts, readTodayLiveRooms} from './today-live-rooms-client.mjs';
import {readCompanyTodayOverview} from './today-live-overview-client.mjs';
import {accountKey, bindingAccounts, checkApiFrame, collectorPort, counter, failure, identifier, isFrameSizeIssue, loopback, maxBindings,
  maxReplayBytes, maxReplayFrames, readCollectorJson, readCollectorKey} from './collector-protocol.mjs';

export {maxBindings} from './collector-protocol.mjs';

const remoteFailure = '无法连接远端采集器，请检查 SSH 隧道和服务';
const invalidResponse = '远端采集器回执无效，游标未继续推进';
const bindingChanged = '远端采集绑定已变化，等待同步';
const ownerError = '远端采集器已绑定到另一台 Mac，请恢复原桥接数据库或使用独立实例';
const accessValues = new Set(['pending', 'authorized', 'unverified', 'revoked']);
const sameAccounts = (left, right) => left?.length === right.length && left.every((account, i) => accountKey(account) === accountKey(right[i]));

function checkedBinding(binding) {
  const [account] = bindingAccounts([binding]);
  if (!identifier(binding.bindingId) || !accessValues.has(binding.access) ||
      ![binding.latestSequence, binding.prunedThrough, binding.revokedThrough].every(counter) ||
      Math.max(binding.prunedThrough, binding.revokedThrough) > binding.latestSequence ||
      (binding.lastSampleAt !== null && !counter(binding.lastSampleAt)) ||
      (binding.error !== null && typeof binding.error !== 'string')) throw new Error(invalidResponse);
  const {bindingId, access, latestSequence, prunedThrough, revokedThrough, lastSampleAt, error} = binding;
  if (binding.liveRoomsAt != null && !counter(binding.liveRoomsAt)) throw new Error(invalidResponse);
  return {...account, bindingId, access, latestSequence, prunedThrough, revokedThrough, lastSampleAt, error,
    ...(binding.liveRoomsAt !== undefined && {liveRoomsAt: binding.liveRoomsAt})};
}

function checkedStatus(status) {
  if (!identifier(status.storeId) || !counter(status.revision) || typeof status.claimed !== 'boolean' ||
      (!status.claimed && status.accounts?.length)) throw new Error(invalidResponse);
  bindingAccounts(status.accounts);
  return {storeId: status.storeId, revision: status.revision, claimed: status.claimed,
    accounts: status.accounts.map(checkedBinding).sort((a, b) => accountKey(a).localeCompare(accountKey(b)))};
}

export function createCollectorBridge({onFrame, onApiGap, onLiveRooms, onRoomAvailability, onBindingAccess, checkAccess, clock = Date.now,
  directory = process.env.AI_OCEAN_101_DIR || join(homedir(), '.local/share/ai-ocean-public/1.01'),
  endpoint = process.env.AI_OCEAN_COLLECTOR_URL, keyFile = process.env.AI_OCEAN_COLLECTOR_KEY_FILE,
  pollMs = 3000} = {}) {
  if (!endpoint && !keyFile) return null;
  const port = collectorPort(endpoint);
  const key = readCollectorKey(keyFile);
  if (typeof onFrame !== 'function' || (onApiGap !== undefined && typeof onApiGap !== 'function') ||
      (checkAccess !== undefined && typeof checkAccess !== 'function') ||
      !counter(pollMs) || !pollMs || pollMs > 60_000) throw new Error('采集器桥接回调或轮询间隔无效');
  privateDirectory(directory, {create: true});
  const db = openPrivateDb(directory, 'collector-cursors.sqlite3');
  let getCursor, saveCursor, allCursors, removeCursor, clientId;
  try {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY CHECK(id=1), clientId TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS cursors (
        company TEXT NOT NULL, accountId TEXT NOT NULL, storeId TEXT NOT NULL, bindingId TEXT NOT NULL,
        sequence INTEGER NOT NULL, gap TEXT, PRIMARY KEY(company, accountId)
      ) STRICT;`);
    db.prepare('INSERT OR IGNORE INTO identity VALUES(1,?)').run(randomUUID());
    ({clientId} = db.prepare('SELECT clientId FROM identity WHERE id=1').get());
    getCursor = db.prepare('SELECT * FROM cursors WHERE company=? AND accountId=?');
    saveCursor = db.prepare(`INSERT INTO cursors VALUES(?,?,?,?,?,?) ON CONFLICT(company,accountId) DO UPDATE SET
      storeId=excluded.storeId,bindingId=excluded.bindingId,sequence=excluded.sequence,gap=excluded.gap`);
    allCursors = db.prepare('SELECT company,accountId FROM cursors');
    removeCursor = db.prepare('DELETE FROM cursors WHERE company=? AND accountId=?');
  } catch (error) {
    db.close();
    throw error;
  }

  // Keep the transport on numeric loopback even if the dashboard configures a global proxy.
  const agent = new Agent({keepAlive: true, maxSockets: 1});
  const directoryAgent = new Agent({keepAlive: true, maxSockets: 1});
  // A slow company lookup must not hold up a switch to the other company.
  const todayRoomsAgent = new Agent({keepAlive: true, maxSockets: companies.length});
  const todayHintsAgent = new Agent({keepAlive: true, maxSockets: 1});
  let nextOverviewProbe = 0;
  let desired = null, publishedStore, timer, controller, work, closePromise, closed = false;
  let status = 'idle', lastSyncAt = null, error = null, accounts = {};
  const reportedGaps = new Map();
  const deliveredRooms = new Map();
  const roomRetries = new Map();
  const accessNotices = new Map();
  let roomAvailability = null;

  async function call(method, path, data, signal, transport = agent) {
    signal.throwIfAborted();
    const payload = data === undefined ? undefined : JSON.stringify(data);
    return new Promise((resolve, reject) => {
      const req = request({hostname: loopback, port, agent: transport, method, path,
        signal: AbortSignal.any([signal, AbortSignal.timeout(85_000)]),
        headers: {Authorization: 'Bearer ' + key, 'X-Collector-Client': clientId, ...(payload !== undefined && {
          'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload)})}}, res => {
        if (res.statusCode === 200) {
          readCollectorJson(res, maxReplayBytes + 65_536).then(resolve, () => {
            res.destroy();
            reject(new Error(invalidResponse));
          });
        } else {
          res.resume();
          const message = {403: '远端采集器拒绝了桥接凭据或请求来源', 409: bindingChanged, 423: ownerError}[res.statusCode] ?? remoteFailure;
          reject(failure(res.statusCode, message));
        }
      });
      req.once('error', cause => reject(Object.assign(new Error(remoteFailure), {code: cause.code})));
      req.end(payload);
    });
  }

  async function readBatch(path, body, signal, transport) {
    const query = () => call('POST', path, body, signal, transport);
    try { return await query(); }
    catch (error) {
      if (signal.aborted || !['ECONNRESET', 'EPIPE'].includes(error.code)) throw error;
      // The local SSH socket can drop its first request after an idle period.
      await delay(1100, undefined, {signal});
      return query();
    }
  }

  function save(binding, storeId, sequence, gap) {
    saveCursor.run(binding.company, binding.accountId, storeId, binding.bindingId, sequence, gap && JSON.stringify(gap));
    return {sequence, gap};
  }

  function cursorFor(binding, storeId) {
    const record = getCursor.get(binding.company, binding.accountId);
    if (!record) return save(binding, storeId, 0, null);
    if (record.storeId !== storeId || record.bindingId !== binding.bindingId || record.sequence > binding.latestSequence) {
      return save(binding, storeId, 0, {reason: 'remote-reset', fromSequence: null, throughSequence: null});
    }
    return {sequence: record.sequence, gap: record.gap && JSON.parse(record.gap)};
  }

  function recordLoss(binding, storeId, cursor) {
    const {prunedThrough, revokedThrough} = binding;
    const through = Math.max(prunedThrough, revokedThrough);
    if (through <= cursor.sequence) return cursor;
    const expired = prunedThrough > cursor.sequence;
    const revoked = revokedThrough > cursor.sequence;
    const reason = expired && revoked ? 'multiple' : expired ? 'retention' : 'authorization';
    return save(binding, storeId, through, {reason, fromSequence: cursor.sequence + 1, throughSequence: through});
  }

  function note(binding, cursor, issue) {
    const key = accountKey(binding);
    // A failed upstream request can have no replayable frame. Local tunnel/replay
    // errors are separate and a successful dated frame carries its own report errors.
    const missing = binding.access === 'revoked' || binding.access === 'unverified' ||
      binding.error === '本轮 API 采样失败，等待重试' || isFrameSizeIssue(binding.error);
    if (onApiGap && !issue && missing && cursor.sequence === binding.latestSequence) {
      const marker = binding.bindingId + '/' + cursor.sequence;
      if (reportedGaps.get(key) !== marker) {
        onApiGap({company: binding.company, accountId: binding.accountId}, clock());
        reportedGaps.set(key, marker);
      }
    } else if (!issue && binding.access === 'authorized' && binding.error === null) {
      reportedGaps.delete(key);
    }
    accounts[key] = {...binding, deliveredThrough: cursor.sequence, gap: cursor.gap, ...issue};
  }

  async function pull(binding, storeId, signal) {
    let cursor = recordLoss(binding, storeId, cursorFor(binding, storeId));
    note(binding, cursor);
    if (cursor.sequence === binding.latestSequence) return false;
    try {
      const result = await call('POST', '/v1/replay', {storeId, bindingId: binding.bindingId, after: cursor.sequence}, signal);
      signal.throwIfAborted();
      const next = checkedBinding(result.binding);
      if (result.storeId !== storeId || next.bindingId !== binding.bindingId || accountKey(next) !== accountKey(binding) ||
          next.latestSequence < binding.latestSequence || next.prunedThrough < binding.prunedThrough || next.revokedThrough < binding.revokedThrough ||
          !Array.isArray(result.frames) || result.frames.length > maxReplayFrames ||
          (result.frames.length && next.access !== 'authorized')) throw new Error(invalidResponse);
      const after = Math.max(cursor.sequence, next.prunedThrough, next.revokedThrough);
      const frames = result.frames.map(({sequence, frame}, index) => {
        if (sequence !== after + index + 1 || sequence > next.latestSequence) throw new Error(invalidResponse);
        return {...checkApiFrame(frame, next), collector: {storeId, bindingId: next.bindingId, sequence}};
      });
      binding = next;
      cursor = recordLoss(binding, storeId, cursor);
      note(binding, cursor);
      if (!frames.length) return false;
      if (checkAccess) {
        let allowed;
        try { allowed = await checkAccess({company: binding.company, accountId: binding.accountId,
          signal: AbortSignal.any([signal, AbortSignal.timeout(75_000)])}); }
        catch (error) { allowed = error?.status === 403 || error?.status === 401 ? false : undefined; }
        signal.throwIfAborted();
        if (allowed !== true) {
          note(binding, cursor, {access: allowed === false ? 'revoked' : 'unverified', error: 'Mac 暂未核实该账户的回放权限'});
          return false;
        }
      }
      for (const frame of frames) {
        signal.throwIfAborted();
        if (frame.completedAt > clock()) throw new Error('远端采样时间晚于本机，请核对两端时钟');
        const {sequence} = frame.collector;
        try { await onFrame(frame); }
        catch { throw new Error('远端 API 帧尚未写入本机账本，等待重试'); }
        signal.throwIfAborted();
        cursor = save(binding, storeId, sequence, cursor.gap);
        note(binding, cursor);
      }
      return cursor.sequence < binding.latestSequence;
    } catch (error) {
      signal.throwIfAborted();
      note(binding, cursor, {error: error?.message || invalidResponse});
      return false;
    }
  }

  async function pullRooms(binding, storeId, signal) {
    if (!onLiveRooms) return;
    const key = accountKey(binding);
    if (binding.access !== 'authorized' || binding.liveRoomsAt == null) {
      roomRetries.delete(key);
      if (deliveredRooms.delete(key)) await onLiveRooms(binding, null);
      return;
    }
    const marker = storeId + '/' + binding.bindingId + '/' + binding.liveRoomsAt;
    if (deliveredRooms.get(key) === marker) return;
    const retry = roomRetries.get(key);
    if (retry?.marker === marker && retry.at > clock()) return;
    try {
      const reply = await call('POST', '/v1/live-rooms', {storeId, bindingId: binding.bindingId}, signal);
      const snapshot = validateOfficialLiveSnapshot(reply.snapshot, binding);
      if (reply.storeId !== storeId || reply.bindingId !== binding.bindingId || !snapshot ||
          snapshot.observedAt < binding.liveRoomsAt || snapshot.observedAt > clock()) throw new Error(invalidResponse);
      if (checkAccess && await checkAccess({...binding, signal}) !== true) throw new Error(bindingChanged);
      signal.throwIfAborted();
      await onLiveRooms(binding, snapshot);
      roomRetries.delete(key);
      deliveredRooms.set(key, storeId + '/' + binding.bindingId + '/' + snapshot.observedAt);
    } catch {
      signal.throwIfAborted();
      deliveredRooms.delete(key);
      roomRetries.set(key, {marker, at: clock() + 15_000});
      await onLiveRooms(binding, null);
    }
  }

  async function sync(target, signal) {
    let remote = checkedStatus(await call('GET', '/v1/bindings', undefined, signal));
    signal.throwIfAborted();
    if ((remote.claimed || target.length) && (publishedStore !== remote.storeId || !sameAccounts(remote.accounts, target))) {
      const {storeId, revision} = remote;
      remote = checkedStatus(await call('PUT', '/v1/bindings', {storeId, revision, accounts: target}, signal));
      signal.throwIfAborted();
      if (remote.storeId !== storeId || !remote.claimed || !sameAccounts(remote.accounts, target)) throw new Error(invalidResponse);
      publishedStore = storeId;
      const retained = new Set(target.map(accountKey));
      for (const old of allCursors.all()) {
        if (!retained.has(accountKey(old))) removeCursor.run(old.company, old.accountId);
      }
    }
    status = 'ready';
    lastSyncAt = clock();
    error = null;
    if (remote.accounts.length) {
      const available = remote.accounts.every(binding => Object.hasOwn(binding, 'liveRoomsAt'));
      if (available !== roomAvailability) {
        roomAvailability = available;
        onRoomAvailability?.();
      }
    }
    for (const binding of remote.accounts) {
      const key = accountKey(binding);
      const marker = remote.storeId + '/' + binding.bindingId + '/' + binding.access;
      if (accessNotices.get(key) !== marker) {
        onBindingAccess?.(binding);
        accessNotices.set(key, marker);
      }
    }
    let backlogged = false;
    for (const binding of remote.accounts) {
      signal.throwIfAborted();
      await pullRooms(binding, remote.storeId, signal);
      if (await pull(binding, remote.storeId, signal)) backlogged = true;
    }
    return backlogged;
  }

  function schedule(delay) {
    if (closed || !desired || work) return;
    clearTimeout(timer);
    timer = setTimeout(run, delay);
  }

  function run() {
    const target = desired;
    controller = new AbortController();
    const {signal} = controller;
    let backlogged = false;
    work = sync(target, signal).then(more => { backlogged = more; }, cause => {
      if (!signal.aborted) {
        status = 'error';
        error = cause?.message || remoteFailure;
      }
    }).finally(() => {
      work = undefined;
      controller = undefined;
      schedule(signal.aborted || backlogged ? 0 : pollMs);
    });
  }

  return {
    roomAvailability: () => roomAvailability,
    async todayLiveOverview(accounts, signal, company, priorityAccountIds, {seed = false} = {}) {
      if (clock() < nextOverviewProbe) return null;
      try {
        return await readCompanyTodayOverview({company, accounts, priorityAccountIds, signal, clock,
          request: (body, stop) => readBatch('/v1/company-today-live-overview', body, stop, seed ? todayHintsAgent : todayRoomsAgent)});
      } catch (error) {
        // An older collector can still serve the original per-account receipts.
        if (error.status !== 404 || signal.aborted) throw error;
        nextOverviewProbe = clock() + 60_000;
        return null;
      }
    },
    async todayLiveRooms(accounts, signal, company) {
      if (company !== undefined) {
        if (!companies.includes(company) || !accounts.every(account => account?.company === company)) {
          throw failure(400, '今日场次账户不属于所选企业');
        }
        try {
          return await readTodayLiveRooms(interleaveCompanyAccounts(accounts), (batch, stop) =>
            readBatch('/v1/company-today-live-rooms', {company, accounts: batch}, stop, todayRoomsAgent), signal, maxBindings);
        } catch (error) {
          // Older collectors accept the same accounts through the 128-account endpoint.
          if (error.status !== 404 || signal.aborted) throw error;
        }
      }
      return readTodayLiveRooms(accounts, (batch, stop) =>
        readBatch('/v1/today-live-rooms', {accounts: batch}, stop, todayRoomsAgent), signal);
    },
    async awemeDirectory(accounts, signal, refreshId) {
      if (refreshId !== undefined && !identifier(refreshId)) throw failure(400, '抖音号目录刷新标识无效');
      try {
        return await readAwemeDirectory(accounts, {clock, signal, request: (batch, stop) =>
          readBatch('/v1/aweme-directory', {accounts: batch, refreshId}, stop, directoryAgent)});
      } catch (error) {
        if (error.status === 404) throw failure(503, 'Ubuntu 采集器尚未提供抖音号目录');
        if (error.status) throw error;
        throw failure(503, '暂时无法读取 Ubuntu 抖音号目录，请稍后重试');
      }
    },
    setAccounts(input) {
      if (closed) throw new Error('采集器桥接已关闭');
      if (Array.isArray(input) && input.length > maxBindings) {
        controller?.abort();
        clearTimeout(timer);
        desired = null;
        status = 'error';
        error = `远端采集绑定超过 ${maxBindings} 户，保留服务器上次的绑定`;
        return false;
      }
      const next = bindingAccounts(input);
      if (sameAccounts(desired, next)) return true;
      const retained = new Set(next.map(accountKey));
      for (const key of deliveredRooms.keys()) if (!retained.has(key)) deliveredRooms.delete(key);
      for (const key of roomRetries.keys()) if (!retained.has(key)) roomRetries.delete(key);
      for (const key of accessNotices.keys()) if (!retained.has(key)) accessNotices.delete(key);
      controller?.abort();
      desired = next;
      publishedStore = undefined;
      status = 'connecting';
      error = null;
      accounts = Object.fromEntries(next.map(account => {
        const key = accountKey(account);
        return [key, accounts[key] ?? {...account, access: 'pending', deliveredThrough: 0, latestSequence: 0, gap: null, error: null}];
      }));
      for (const key of reportedGaps.keys()) if (!Object.hasOwn(accounts, key)) reportedGaps.delete(key);
      schedule(0);
      return true;
    },
    state() { return structuredClone({mode: 'remote', status, lastSyncAt, error, accounts: Object.values(accounts)}); },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      clearTimeout(timer);
      controller?.abort();
      agent.destroy();
      directoryAgent.destroy();
      todayRoomsAgent.destroy();
      todayHintsAgent.destroy();
      closePromise = Promise.resolve(work).finally(() => db.close());
      return closePromise;
    },
  };
}
