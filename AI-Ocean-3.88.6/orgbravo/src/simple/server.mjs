import {createHash, randomBytes} from 'node:crypto';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {createServer, setGlobalProxyFromEnv} from 'node:http';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {createChatGPT} from '../dashboard/chatgpt.mjs';
import {companies} from '../dashboard/company-accounts.mjs';
import {acquireDashboardOwner} from '../dashboard/dashboard-owner.mjs';
import {openSharedSettings} from '../dashboard/shared-settings.mjs';
import {openPrivateDb} from '../runtime/private-db.mjs';
import {transaction} from '../runtime/transaction.mjs';
import {createDataSources} from './data.mjs';
import {createCenterWorkspace} from './center-workspace.mjs';
import {createAnchorGoals} from './anchor-goals.mjs';
import {createCollectorBridge} from './collector-bridge.mjs';

const assets = new Map([['/', ['index.html', 'text/html']], ['/index.html', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']], ['/style.css', ['style.css', 'text/css']]]);
const adActions = ['/api/ad-templates', '/api/ad-stage', '/api/ad-create', '/api/ad-reconcile', '/api/ad-cleanup'];
const managedLearningPath = '/api/managed-learning';
const actions = new Set(['/api/accounts', '/api/account', '/api/anchor', '/api/start', '/api/end', '/api/first-day-spend', '/api/confirm-room',
  '/api/collect', '/api/mode', '/api/connect', '/api/anchor-goals', '/api/aweme-directory/refresh', ...adActions]);
const failure = (status, message) => Object.assign(new Error(message), {status});

async function body(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw failure(415, '需要 JSON 请求');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > 32_768) { req.resume(); throw failure(413, '请求过大'); }
    chunks.push(chunk);
  }
  let object;
  try { object = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw failure(400, 'JSON 格式无效'); }
  if (!object || typeof object !== 'object' || Array.isArray(object)) throw failure(400, '需要 JSON 对象');
  return object;
}

function json(res, status, data) {
  res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8'});
  res.end(JSON.stringify(data));
}

export async function serveSimple({port = 4318, directory = process.env.AI_OCEAN_101_DIR || join(homedir(), '.local/share/ai-ocean-public/1.01'),
  connectionDirectory, localSession = false, browserUnavailable = false, online = () => true, sources, ai, preferences, clock, bridgeFactory, controlFactory, orders, ordersFactory, orderTokenFile,
  closedAdPlatform, marketingPairBrowser, autonomousSwitchFactory, anchorSchedule, anchorUnschedule} = {}) {
  const csrf = randomBytes(32).toString('hex');
  let opening = localSession ? randomBytes(32).toString('base64url') : null;
  const ticket = localSession ? randomBytes(32).toString('base64url') : null;
  let workspace, storage, releaseOwner, closePromise;
  const frameDigests = new WeakMap();
  function frameDigest(frame) {
    if (!frame) return frame;
    if (!frameDigests.has(frame)) frameDigests.set(frame, createHash('sha256').update(JSON.stringify(frame)).digest('base64url'));
    return frameDigests.get(frame);
  }

  async function todayRoomResponse(res, read) {
    function requireOnline() {
      if (!localSession) return;
      const connected = online();
      res.setHeader('X-AI-Ocean-Online', connected ? '1' : '0');
      if (!connected) throw failure(403, '设备授权待核实，暂时无法显示直播场次。');
    }
    requireOnline();
    let value;
    try { value = await read(); }
    finally { requireOnline(); }
    return json(res, 200, value);
  }

  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'");
    const host = req.headers.host;
    const port = server.address()?.port;
    if (host !== '127.0.0.1:' + port && host !== 'localhost:' + port) throw failure(403, '仅支持本机访问');
    if (req.headers.origin && req.headers.origin !== 'http://' + host) throw failure(403, '请求来源无效');
    if (!workspace) throw failure(503, '看板尚未就绪');
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    if (localSession) {
      const site = req.headers['sec-fetch-site'];
      if (host !== '127.0.0.1:' + port || site && !['none', 'same-origin'].includes(site) ||
          url.origin !== 'http://127.0.0.1' || Object.values(req.headersDistinct).some(values => values.length !== 1)) {
        throw failure(403, '请从本机启动器打开看板');
      }
      if (path === '/open' && req.method === 'POST' && req.headers.origin === 'http://' + host) {
        const input = await body(req);
        if (!opening || input.token !== opening) throw failure(403, '本机入口已失效，请重新启动看板');
        opening = null;
        return json(res, 200, {token: ticket});
      }
      if (path === '/local.js' && req.method === 'GET') {
        res.writeHead(200, {'Content-Type': 'text/javascript; charset=utf-8'});
        res.end(await readFile(new URL('../standalone/local.js', import.meta.url)));
        return;
      }
      if (!assets.has(path) && req.headers['x-ai-ocean-local'] !== ticket) throw failure(403, '请从本机启动器打开看板');
      const connected = online();
      res.setHeader('X-AI-Ocean-Online', connected ? '1' : '0');
      if (!connected && req.method !== 'GET') throw failure(503, '设备授权待核实，已暂停写入');
    }
    if (path === managedLearningPath && ['GET', 'POST'].includes(req.method)) {
      if (req.headers['sec-fetch-site'] === 'cross-site') throw failure(403, '请在本机看板管理投放经验');
      if (req.method === 'POST' && req.headers['x-csrf-token'] !== csrf) throw failure(403, '请刷新看板后重试');
      const keys = ['id', 'company', 'accountId'];
      const {before, ...scope} = Object.fromEntries(url.searchParams);
      const paged = req.method === 'GET' && before !== undefined;
      if (url.searchParams.size !== keys.length + Number(paged) || keys.some(key => url.searchParams.getAll(key).length !== 1)) {
        throw failure(400, '请指定唯一的主播、企业和广告户');
      }
      if (req.method === 'GET') return json(res, 200, {...await workspace.managedLearning(scope, {before}), csrf});
      const input = await body(req);
      if (Object.keys(input).some(key => !['id', 'baseVersion', 'text', 'active'].includes(key))) {
        throw failure(400, '经验保存仅接收经验编号、基础版本、内容和生效状态');
      }
      if (!workspace) throw failure(503, '看板正在关闭');
      return json(res, 200, {...await workspace.saveManagedLearning(scope, input), csrf});
    }
    const deferHistory = url.searchParams.get('history') === 'visible' ||
      req.method === 'POST' && req.headers['x-ai-ocean-history'] === 'visible';
    if (req.method === 'GET') {
      if (path === '/api/health') return json(res, 200, {application: 'AI-Ocean', version: '1.01', anchorCenter: true});
      if (path === '/api/today-live-rooms') {
        if (req.headers['sec-fetch-site'] === 'cross-site') throw failure(403, '请在本机看板读取直播场次');
        return todayRoomResponse(res, () => {
          const selected = url.searchParams.getAll('company');
          if (selected.length > 1 || selected.length === 1 && !companies.includes(selected[0])) {
            throw failure(400, 'company 只能指定一次有效企业 orgalpha 或 orgbravo');
          }
          return workspace.todayLiveRooms(selected[0]);
        });
      }
      if (path === '/api/today-live-room-binding') {
        if (req.headers['sec-fetch-site'] === 'cross-site') throw failure(403, '请在本机看板读取场次关联户');
        return todayRoomResponse(res, () => {
          const params = [...url.searchParams];
          if (new Set(params.map(([key]) => key)).size !== params.length) throw failure(400, '查询参数不得重复');
          return workspace.todayLiveRoomBinding(Object.fromEntries(params));
        });
      }
      if (path === '/api/aweme-directory') {
        if (req.headers['sec-fetch-site'] === 'cross-site') throw failure(403, '请在本机看板读取抖音号目录');
        return json(res, 200, await workspace.awemeDirectory());
      }
      if (path === '/api/state') {
        const value = await workspace.state({legacy: url.searchParams.get('view') !== 'center', deferHistory});
        // The same full tables remain immutable between collection completions.
        const markers = Object.entries(value.collection ?? {}).map(([source, {data, lastAvailable, ...status}]) =>
          [source, status, frameDigest(data), lastAvailable && [lastAvailable.updatedAt, frameDigest(lastAvailable.data)]]);
        const etag = '"' + createHash('sha256').update(JSON.stringify({...value, collection: markers, csrf})).digest('base64url') + '"';
        res.setHeader('ETag', etag);
        if (req.headers['if-none-match'] === etag) { res.writeHead(304); res.end(); return; }
        return json(res, 200, {...value, csrf});
      }
      const id = url.searchParams.get('id');
      if (path === '/api/detail') return json(res, 200, {...workspace.detail(id, {deferHistory}), csrf});
      if (path === '/api/history') return json(res, 200, {...workspace.history(id, url.searchParams.get('before')), csrf});
      if (path === '/api/session') return json(res, 200, {...workspace.session(id, url.searchParams.get('sessionId')), csrf});
      if (path === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      if (assets.has(path)) {
        const [name, type] = assets.get(path);
        const content = await readFile(new URL('./web/' + name, import.meta.url));
        res.writeHead(200, {'Content-Type': type + '; charset=utf-8'});
        if (localSession && name === 'index.html') {
          const warning = browserUnavailable ? '<p role="alert">专用巨量浏览器未启动。仍可查看报表，请安装或检查 Chrome 或 Edge 后重启看板。</p>' : '';
          res.end(content.toString().replace('src="/app.js"', 'src="/local.js"').replace('<body>', '<body>' + warning));
        } else res.end(content);
        return;
      }
    }
    if (req.method !== 'POST' || !actions.has(path)) throw failure(404, '入口不存在');
    if (req.headers['x-csrf-token'] !== csrf) throw failure(403, '请刷新看板后重试');
    const input = await body(req);
    if (path === '/api/anchor' && Object.hasOwn(input, 'todayRoom') && req.headers['sec-fetch-site'] === 'cross-site') {
      throw failure(403, '请在本机看板保存场次关联户');
    }
    if (path === '/api/aweme-directory/refresh') {
      if (req.headers['sec-fetch-site'] === 'cross-site') throw failure(403, '请在本机看板更新抖音号目录');
      return json(res, 202, await workspace.refreshAwemeDirectory(input));
    }
    const result = await workspace.command(path.slice(5), input);
    if (adActions.includes(path)) return json(res, 200, {...result, csrf});
    const legacy = path === '/api/account' || Object.hasOwn(input, 'accountId') && !input.id;
    json(res, 200, result ?? {...await workspace.state({legacy, deferHistory}), csrf});
  }
  const server = createServer({requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 8192}, (req, res) => {
    handle(req, res).catch(error => {
      if (!res.destroyed && !res.headersSent) json(res, error.status ?? 400, {error: String(error.message).slice(0, 650)});
    });
  });
  async function close() {
    const current = workspace;
    workspace = null;
    const drained = server.listening ? new Promise(resolve => server.close(resolve)) : null;
    const errors = [];
    const cleanup = async run => { try { await run(); } catch (error) { errors.push(error); } };
    const stopped = current ? cleanup(() => current.close()) :
      Promise.all([cleanup(() => sources?.close()), cleanup(() => orders?.close())]);
    // Revoke application authority first. An incomplete HTTP upload must not
    // keep the local service or SQLite owner alive during a handoff.
    server.closeAllConnections();
    await Promise.all([stopped, drained]);
    for (const run of [() => ai?.close(), () => preferences?.close(), () => storage?.close(), () => releaseOwner?.()]) {
      await cleanup(run);
    }
    if (errors.length) throw new AggregateError(errors, '部分看板资源关闭失败');
  }
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
    releaseOwner = acquireDashboardOwner(directory);
    storage = openPrivateDb(directory, 'selection.sqlite3');
    storage.exec('CREATE TABLE IF NOT EXISTS selection (id INTEGER PRIMARY KEY CHECK(id=1), company TEXT NOT NULL, accountId TEXT NOT NULL) STRICT');
    storage.exec(`CREATE TABLE IF NOT EXISTS remote_account_denial (
      company TEXT NOT NULL, accountId TEXT NOT NULL, blockedAt INTEGER NOT NULL, since INTEGER NOT NULL,
      PRIMARY KEY(company, accountId)
    ) STRICT`);
    const select = storage.prepare('SELECT company,accountId FROM selection WHERE id=1');
    const save = storage.prepare('INSERT OR REPLACE INTO selection VALUES(1,?,?)');
    const remoteDenials = storage.prepare('SELECT company, accountId, blockedAt, since FROM remote_account_denial');
    const saveDenial = storage.prepare('INSERT OR REPLACE INTO remote_account_denial VALUES(?,?,?,?)');
    const clearDenial = storage.prepare('DELETE FROM remote_account_denial WHERE company=? AND accountId=?');
    preferences ??= openSharedSettings(connectionDirectory || directory);
    ai ??= createChatGPT({directory: preferences.credentialDirectory});
    // A caller supplying fixture data sources can opt into an equally explicit order source.
    const enableOrders = sources === undefined || orderTokenFile !== undefined;
    sources ??= createDataSources();
    workspace = createCenterWorkspace({sources, ai, preferences, directory, clock, bridgeFactory, controlFactory,
      orders, ordersFactory, enableOrders, orderTokenFile, closedAdPlatform, marketingPairBrowser, autonomousSwitchFactory, anchorSchedule, anchorUnschedule,
      goals: createAnchorGoals(storage),
      remoteAccess: {
        read: () => remoteDenials.all(),
        save: rows => transaction(storage, () => {
          for (const {company, accountId, confirmedDenied, blockedAt, since} of rows) {
            if (confirmedDenied) saveDenial.run(company, accountId, blockedAt, since);
            else clearDenial.run(company, accountId);
          }
        }),
      },
      selection: {read: () => select.get(), save: target => save.run(target.company, target.accountId)}});
    void workspace.start();
    return {url: 'http://127.0.0.1:' + server.address().port + (localSession ? '/#open=' + opening : ''),
      ...(localSession && {suspendManagement: () => workspace?.suspendManagement()}), close: () => closePromise ??= close()};
  } catch (error) {
    await close();
    throw error;
  }
}

export async function launch() {
  process.umask(0o077);
  const noProxy = [process.env.no_proxy || process.env.NO_PROXY, 'localhost', '127.0.0.1', '::1', '[::1]'].filter(Boolean).join(',');
  setGlobalProxyFromEnv({...process.env, no_proxy: noProxy});
  const port = Number(process.env.AI_OCEAN_101_PORT || 4318);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('AI_OCEAN_101_PORT 应为 1 至 65535');
  const legacy = process.env.AI_OCEAN_DASHBOARD_DIR || join(homedir(), '.local/share/ai-ocean-public/dashboard');
  const installedKey = join(homedir(), '.config/ai-ocean-public/collector-bridge.key');
  const useInstalledTunnel = !process.env.AI_OCEAN_COLLECTOR_URL && !process.env.AI_OCEAN_COLLECTOR_KEY_FILE &&
    existsSync(installedKey);
  const app = await serveSimple({port,
    bridgeFactory: useInstalledTunnel ? options => createCollectorBridge({...options,
      endpoint: 'http://127.0.0.1:4319', keyFile: installedKey}) : undefined,
    connectionDirectory: existsSync(legacy) ? legacy : undefined});
  console.log('AI-Ocean 1.01 ' + app.url);
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => app.close().catch(() => { process.exitCode = 1; }));
}

if (import.meta.main) await launch();
