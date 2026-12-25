import {randomUUID, timingSafeEqual} from 'node:crypto';
import {createServer} from 'node:http';
import {isAbsolute} from 'node:path';
import {createCompanyReportClients} from '../dashboard/classified-report-clients.mjs';
import {companies} from '../dashboard/company-accounts.mjs';
import {createCompanyReportClient} from '../dashboard/report-client.mjs';
import {acquireDashboardOwner} from '../dashboard/dashboard-owner.mjs';
import {createDataSources} from './data.mjs';
import {bindingState, FrameSizeError, openCollectorStore} from './collector-store.mjs';
import {reportRetryDelayMs} from './report-retry.mjs';
import {createCollectorAwemeDirectory, readOfficialAwemeDirectory} from './collector-aweme-directory.mjs';
import {createCollectorLiveRooms, readOfficialRooms} from './collector-live-rooms.mjs';
import {createCollectorTodayLiveRooms} from './collector-today-live-rooms.mjs';
import {openTodayLiveRoomStore} from './today-live-room-store.mjs';
import {authorizationDigest, bindingAccounts, counter, failure, identifier, loopback, loopbackPort,
  maxRequestBytes, readCollectorJson, readCollectorKey} from './collector-protocol.mjs';

const deniedError = '账户报表授权已失效';
const unverifiedError = '暂时无法核实账户报表授权';
const unavailable = '远端采集器暂不可用';
const overviewClient = '00000000-0000-4000-8000-000000004321';
const denied = error => error?.status === 403 || error?.status === 401;

export async function serveCollector({directory, keyFile, overviewKeyFile, sources, port = 4319, clock = Date.now,
  intervalMs = 60_000, maxConcurrent = 2, retentionMs = 7 * 86_400_000, maxBytes = 512 * 1024 * 1024,
  readLiveRooms, readAwemeDirectory, knownAwemeAccess, awemeDirectoryOptions, readTodayLiveRooms, todayLiveRoomsOptions,
  observeTodayLiveAccess} = {}) {
  if (typeof directory !== 'string' || !isAbsolute(directory)) throw new Error('采集器数据目录须使用绝对路径');
  if (!counter(port) || port > 65_535 || ![intervalMs, maxConcurrent, retentionMs, maxBytes].every(n => counter(n) && n > 0) ||
      maxConcurrent > 8 || intervalMs > 3_600_000) throw new Error('采集器端口、间隔、并发或保留上限无效');
  if (typeof sources?.captureApi !== 'function' || typeof sources.checkAccess !== 'function') throw new Error('缺少只读 API 数据源');
  if (readAwemeDirectory && typeof sources.listAccounts !== 'function') throw new Error('缺少抖音号目录的授权账户来源');
  if (readTodayLiveRooms && typeof sources.listAccounts !== 'function') throw new Error('缺少今日场次的授权账户来源');
  const key = authorizationDigest('Bearer ' + readCollectorKey(keyFile));
  const overviewKey = overviewKeyFile === undefined ? null : authorizationDigest('Bearer ' + readCollectorKey(overviewKeyFile));
  if (overviewKey && timingSafeEqual(key, overviewKey)) throw new Error('今日场次总览密钥须与采集器桥接密钥不同');
  if (overviewKey && port !== 4319 && port !== 0) throw new Error('今日场次总览凭据仅支持回环采集器端口 4319');
  const releaseOwner = acquireDashboardOwner(directory);
  const liveOverview = Boolean(readTodayLiveRooms && todayLiveRoomsOptions?.background);
  let store, todayRoomStore;
  try {
    store = openCollectorStore(directory, {retentionMs, maxBytes});
    if (liveOverview) todayRoomStore = openTodayLiveRoomStore(directory);
  } catch (error) {
    try { store?.close(); } finally { releaseOwner(); }
    throw error;
  }

  const {storeId} = store;
  const nextAt = new Map();
  const continuityIds = new Map();
  const capturing = new Map();
  const checking = new Map();
  const replayRetryAt = new Map();
  const stop = new AbortController();
  const todayLiveRooms = readTodayLiveRooms && createCollectorTodayLiveRooms({...todayLiveRoomsOptions, store: todayRoomStore,
    listAccounts: () => sources.listAccounts(liveOverview ? {includeAuthorization: true} : undefined),
    knownAccess: knownAwemeAccess, observeAccess: observeTodayLiveAccess, read: readTodayLiveRooms, clock, signal: stop.signal});
  const rooms = readLiveRooms && createCollectorLiveRooms({store, verify: verifyReplay, read: readLiveRooms,
    onRead: liveOverview ? todayLiveRooms.onBindingRead : undefined, clock, intervalMs, maxConcurrent, signal: stop.signal});
  const awemeDirectory = readAwemeDirectory && createCollectorAwemeDirectory({...awemeDirectoryOptions,
    listAccounts: () => sources.listAccounts(), knownAccess: knownAwemeAccess, read: readAwemeDirectory, clock, signal: stop.signal});
  let timer, expiryTimer, closePromise, storageFailure = false;

  const retryDelay = error => Math.max(intervalMs, Math.min(3600, Number(error?.retryAfter) || 0) * 1000);

  function maintain() {
    try {
      store.expire(clock());
      storageFailure = false;
    } catch {
      storageFailure = true;
    }
  }

  function collect(binding) {
    const controller = new AbortController();
    const {bindingId, company, accountId} = binding;
    const captureId = continuityIds.get(bindingId) ?? randomUUID();
    continuityIds.set(bindingId, captureId);
    const signal = AbortSignal.any([stop.signal, controller.signal, AbortSignal.timeout(180_000)]);
    let delay = intervalMs;
    async function capture() {
      try {
        const frame = await sources.captureApi({company, accountId, signal});
        signal.throwIfAborted();
        delay = Math.max(intervalMs, reportRetryDelayMs(frame));
        // A capture overlapping an authorization interruption is isolated from
        // the successful reads on both sides, even if permission has returned.
        const captureContinuityId = continuityIds.get(bindingId) === captureId ? captureId : randomUUID();
        store.save(binding, {...frame, captureContinuityId}, clock());
      } catch (error) {
        if (stop.signal.aborted || controller.signal.aborted || !store.current(binding)) return;
        continuityIds.delete(bindingId);
        delay = Math.max(delay, retryDelay(error));
        if (denied(error)) store.setAccess(binding, 'revoked', deniedError);
        else if (error?.fatalAuth) store.setAccess(binding, 'unverified', unverifiedError);
        else store.setAccess(binding, store.current(binding).access,
          error instanceof FrameSizeError ? error.message : '本轮 API 采样失败，等待重试');
      }
    }
    const promise = Promise.resolve().then(capture).catch(() => { storageFailure = true; }).finally(() => {
      capturing.delete(bindingId);
      if (nextAt.has(bindingId)) nextAt.set(bindingId, clock() + delay);
      schedule();
    });
    capturing.set(bindingId, {controller, promise});
  }

  function schedule() {
    clearTimeout(timer);
    if (stop.signal.aborted || capturing.size === maxConcurrent) return;
    const oldest = [...nextAt].filter(([id]) => !capturing.has(id)).sort((a, b) => a[1] - b[1]);
    if (!oldest.length) return;
    timer = setTimeout(() => {
      try {
        const at = clock();
        for (const [id, due] of oldest) {
          if (due > at || capturing.size === maxConcurrent) break;
          const binding = store.get(id);
          if (binding) collect(binding);
        }
        schedule();
      } catch {
        storageFailure = true;
        timer = setTimeout(schedule, intervalMs);
      }
    }, Math.min(60_000, Math.max(1, oldest[0][1] - clock())));
  }

  function reconcile() {
    const bindings = store.list();
    rooms?.reconcile(bindings);
    const retained = new Set(bindings.map(({bindingId}) => bindingId));
    for (const id of nextAt.keys()) {
      if (!retained.has(id)) {
        nextAt.delete(id);
        continuityIds.delete(id);
        replayRetryAt.delete(id);
        capturing.get(id)?.controller.abort();
      }
    }
    for (const id of retained) {
      if (!nextAt.has(id)) nextAt.set(id, clock());
    }
    schedule();
  }

  async function verifyReplay(binding) {
    const {company, accountId, bindingId, authEpoch} = binding;
    const id = `${bindingId}/${authEpoch}`;
    if (checking.has(id)) return checking.get(id);
    if (replayRetryAt.get(bindingId) > clock()) return false;
    if (checking.size >= maxConcurrent) throw failure(503, '正在复核其他回放账户，请稍后重试');
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(75_000)]);
    const work = Promise.resolve().then(async () => {
      let allowed = false;
      try {
        allowed = await sources.checkAccess({company, accountId, signal}) === true;
        signal.throwIfAborted();
      } catch (error) {
        stop.signal.throwIfAborted();
        if (!store.current(binding)) return false;
        continuityIds.delete(bindingId);
        if (denied(error)) store.setAccess(binding, 'revoked', deniedError);
        else {
          replayRetryAt.set(bindingId, clock() + retryDelay(error));
          store.setAccess(binding, 'unverified', unverifiedError);
        }
        return false;
      }
      if (!store.current(binding)) return false;
      replayRetryAt.delete(bindingId);
      if (!allowed) {
        continuityIds.delete(bindingId);
        store.setAccess(binding, 'revoked', deniedError);
      } else if (store.current(binding)?.access !== 'authorized') store.setAccess(binding, 'authorized', null);
      return allowed;
    }).finally(() => checking.delete(id));
    checking.set(id, work);
    return work;
  }

  async function replay({storeId: requestedStore, bindingId, after}) {
    if (!identifier(bindingId) || !counter(after)) throw failure(400, '回放游标无效');
    if (requestedStore !== storeId) throw failure(409, '采集记录已重置，请重新同步');
    const binding = store.get(bindingId);
    if (!binding || after > binding.latestSequence) throw failure(409, '回放绑定已变动，请重新同步');
    const hasFrames = binding.latestSequence > Math.max(after, binding.revokedThrough, binding.prunedThrough);
    const allowed = hasFrames && await verifyReplay(binding);
    stop.signal.throwIfAborted();
    store.expire(clock());
    const current = store.get(bindingId);
    if (!current) throw failure(409, '回放绑定已变动，请重新同步');
    const frames = allowed && current.authEpoch === binding.authEpoch && current.access === 'authorized' ? store.page(bindingId, after) : [];
    return {storeId, binding: bindingState(current), frames};
  }

  async function handle(req) {
    const overviewRequest = liveOverview && req.method === 'POST' && req.url === '/v1/company-today-live-overview';
    const authorization = authorizationDigest(req.headers.authorization ?? '');
    const bridgeAuthorized = timingSafeEqual(key, authorization);
    const clientId = req.headers['x-collector-client'];
    const overviewAuthorized = overviewRequest && clientId === overviewClient && overviewKey !== null &&
      timingSafeEqual(overviewKey, authorization);
    // SSH preserves the client's Host header even when it forwards between different loopback ports.
    if (!loopbackPort(req.headers.host) || req.headers.origin !== undefined ||
        (!bridgeAuthorized && !overviewAuthorized) || !identifier(clientId)) {
      throw failure(403, '采集器请求未授权');
    }
    stop.signal.throwIfAborted();
    if (storageFailure) maintain();
    if (storageFailure) throw failure(503, unavailable);
    function withRooms(state) {
      if (!rooms) return state;
      return {...state, accounts: state.accounts.map(binding => ({...binding,
        liveRoomsAt: rooms.latest(binding.bindingId)?.observedAt ?? null}))};
    }
    if (req.method === 'GET' && req.url === '/v1/bindings') return withRooms(store.state(clientId));
    const bindingRequest = req.method === 'PUT' && req.url === '/v1/bindings';
    const replayRequest = req.method === 'POST' && req.url === '/v1/replay';
    const roomRequest = rooms && req.method === 'POST' && req.url === '/v1/live-rooms';
    const directoryRequest = awemeDirectory && req.method === 'POST' && req.url === '/v1/aweme-directory';
    const companyRoomsRequest = req.url === '/v1/company-today-live-rooms';
    const todayRoomsRequest = todayLiveRooms && req.method === 'POST' && (req.url === '/v1/today-live-rooms' || companyRoomsRequest);
    if (!bindingRequest && !replayRequest && !roomRequest && !directoryRequest && !todayRoomsRequest && !overviewRequest) {
      throw failure(404, '采集器入口不存在');
    }
    if (req.headers['content-type'] !== 'application/json') throw failure(415, '需要 JSON 请求');
    const body = await readCollectorJson(req, maxRequestBytes);
    stop.signal.throwIfAborted();
    if (overviewRequest) {
      if (bridgeAuthorized) store.requireOwner(clientId);
      const allowed = ['accounts', 'company', 'priorityAccountIds'];
      if (!Object.hasOwn(body, 'accounts') || !Object.hasOwn(body, 'company') ||
          Object.keys(body).some(key => !allowed.includes(key))) throw failure(400, '今日场次查询参数无效');
      const result = await todayLiveRooms.overview(body.accounts, body.company, body.priorityAccountIds);
      stop.signal.throwIfAborted();
      if (bridgeAuthorized) store.requireOwner(clientId);
      return result;
    }
    if (todayRoomsRequest) {
      store.requireOwner(clientId);
      if (!Object.hasOwn(body, 'accounts') || Object.keys(body).length !== (companyRoomsRequest ? 2 : 1) ||
          (companyRoomsRequest && typeof body.company !== 'string')) throw failure(400, '今日场次查询参数无效');
      const result = await todayLiveRooms.query(body.accounts, companyRoomsRequest ? body.company : undefined);
      stop.signal.throwIfAborted();
      store.requireOwner(clientId);
      return result;
    }
    if (directoryRequest) {
      store.requireOwner(clientId);
      const hasRefreshId = Object.hasOwn(body, 'refreshId');
      if (!Object.hasOwn(body, 'accounts') || Object.keys(body).length !== (hasRefreshId ? 2 : 1)) {
        throw failure(400, '需要抖音号目录账户列表及可选的刷新标识');
      }
      if (hasRefreshId && !identifier(body.refreshId)) throw failure(400, '抖音号目录刷新标识无效');
      const result = await awemeDirectory.query(body.accounts, {clientId, refreshId: body.refreshId});
      stop.signal.throwIfAborted();
      store.requireOwner(clientId);
      return result;
    }
    if (roomRequest) {
      store.requireOwner(clientId);
      if (body.storeId !== storeId || !identifier(body.bindingId)) throw failure(409, '直播绑定已变动');
      const binding = store.get(body.bindingId);
      if (!binding || !await verifyReplay(binding) || !store.current(binding)) throw failure(403, '直播账户授权待核');
      return {storeId, bindingId: binding.bindingId, snapshot: rooms.latest(binding.bindingId)};
    }
    if (replayRequest) {
      store.requireOwner(clientId);
      return replay(body);
    }
    if (!identifier(body.storeId) || !counter(body.revision)) throw failure(400, '绑定版本无效');
    const state = store.replace(clientId, {...body, accounts: bindingAccounts(body.accounts)});
    reconcile();
    return withRooms(state);
  }

  const server = createServer({requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 8192}, (req, res) => {
    function respond(status, body) {
      if (res.destroyed) return;
      res.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        ...(status >= 400 && {Connection: 'close'})});
      res.end(JSON.stringify(body));
    }
    handle(req).then(value => respond(200, value), error => {
      req.resume();
      respond(error.status ?? 503, {error: error.status ? error.message : unavailable});
    });
  });
  server.maxConnections = 16;

  async function close() {
    stop.abort();
    clearTimeout(timer);
    clearInterval(expiryTimer);
    const drained = server.listening ? new Promise(resolve => server.close(resolve)) : null;
    server.closeAllConnections();
    try {
      await Promise.all([rooms?.close(), awemeDirectory?.close(), todayLiveRooms?.close()]);
      await sources.close?.();
    } finally {
      await Promise.allSettled([...capturing.values()].map(({promise}) => promise).concat([...checking.values()]));
      await drained;
      try { todayRoomStore?.close(); } finally {
        try { store.close(); } finally { releaseOwner(); }
      }
    }
  }

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, loopback, () => { server.off('error', reject); resolve(); });
    });
    maintain();
    expiryTimer = setInterval(maintain, 60_000);
    reconcile();
    todayLiveRooms?.start();
    return {url: `http://${loopback}:${server.address().port}`, close: () => closePromise ??= close()};
  } catch (error) {
    await close();
    throw error;
  }
}

export async function launchCollector(env = process.env) {
  process.umask(0o077);
  const reportFile = env.AI_OCEAN_COLLECTOR_REPORT_FILE;
  if (typeof reportFile !== 'string' || !isAbsolute(reportFile)) throw new Error('请用 AI_OCEAN_COLLECTOR_REPORT_FILE 指定只读报表凭据文件的绝对路径');
  const port = Number(env.AI_OCEAN_COLLECTOR_PORT ?? 4319);
  if (!counter(port) || port < 1 || port > 65_535) throw new Error('AI_OCEAN_COLLECTOR_PORT 应为 1 至 65535');
  const clients = createCompanyReportClients({createCompanyReportClient: company => createCompanyReportClient(company, {configPath: reportFile})});
  const officialReads = env.AI_OCEAN_COLLECTOR_LIVE_ROOMS === '1';
  const server = await serveCollector({directory: env.AI_OCEAN_COLLECTOR_DIR ?? '/var/lib/ai-ocean-collector',
    keyFile: env.AI_OCEAN_COLLECTOR_KEY_FILE, overviewKeyFile: env.AI_OCEAN_OVERVIEW_KEY_FILE, port,
    sources: createDataSources({clients}),
    readLiveRooms: officialReads ? readOfficialRooms : undefined,
    readTodayLiveRooms: officialReads ? scope => readOfficialRooms({...scope, today: true}) : undefined,
    todayLiveRoomsOptions: {background: officialReads && env.AI_OCEAN_COLLECTOR_TODAY_BACKGROUND !== '0'},
    readAwemeDirectory: officialReads ? readOfficialAwemeDirectory : undefined,
    observeTodayLiveAccess(revoke) {
      const observers = [];
      const unsubscribe = () => { for (const remove of observers) remove(); };
      try {
        for (const company of companies) {
          observers.push(clients[company].observeDirectory((hasAccount, at) => revoke(company, id => !hasAccount(id), at)));
          observers.push(clients[company].observeSharedConflicts((conflictFor, at) => revoke(company, id => conflictFor(id) === true, at)));
        }
      } catch (error) { unsubscribe(); throw error; }
      return unsubscribe;
    },
    knownAwemeAccess({company, accountId}, since) {
      const scope = clients[company].knownSharedAccountScope([accountId]);
      return scope && !scope.blocked && (since === undefined || (scope.restoredAt.get(accountId) ?? 0) <= since);
    }});
  console.log('AI-Ocean 1.01 API 采集器 ' + server.url);
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => server.close().catch(() => { process.exitCode = 1; }));
  return server;
}

if (import.meta.main) await launchCollector();
