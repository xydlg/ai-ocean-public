import {traced} from './request-trace.mjs';
import {releaseBuild} from './version.mjs';
import {createExpertAudit, expertAuditAccess, withExpertAudit} from './expert-audit.mjs';
import {expertAuditCatalog} from './expert-reference.mjs';
import { execFile } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { createChatGPT } from '../dashboard/chatgpt.mjs';
import { openPrivateDb, privateDirectory } from '../runtime/private-db.mjs';
import { createCenterClock } from './center-time.mjs';
import { monitoredAwemes, readAwemeWatch, saveAwemeWatch } from './aweme-watch.mjs';
import { analysisDisclosure, analysisRequest, analysisTimeoutMs, authorizeAnalysisResult, businessId, checkAccountIds,
  clientError, collectAnalysis, createAnalysisGate, historyIdentity, loadAnalysisReferences, managedAnalysisReferences, markAnalysisError,
  requestAnalysis, roundGoal, sharedRequest } from './client-analysis.mjs';
import { callCenter, centerAccountAction, centerArchive, centerState, preflightManaged } from './client-center.mjs';
import { centerConnection, clientHost, clientOptions, clientProof, clientVersion, defaultPort, demoDirectory, deviceScope, existingClient,
  identityPath, listenPort, readClientConfig, orgalphaSessionDirectory } from './client-config.mjs';
import { handle as validHandle } from './client-validation.mjs';
import { createKnowledgeSync, knowledgeRole } from './knowledge-sync.mjs';
import { knowledgeAccounts } from './operator-reader.mjs';
import { createAgentClient } from './agent-client.mjs';
import { createLearning } from './learning.mjs';
import { createExpertCall, finishAnalysis } from './expert-call.mjs';
import { createModePreferences, createRoomModes, managedScope } from './room-modes.mjs';
import { centerIdle, desktopIdle, hasUnfinishedCreation, localRecordsIdle } from './update-idle.mjs';
import { hasFields, isAccountList, isRecord, parseServerJson } from './client-validation.mjs';

const require = createRequire(import.meta.url);
const decisionFile = 'decisions.sqlite';
const inspectionPath = '/api/inspection';
const workspacePath = '/api/workspace';
const inspectionTimeoutMs = 60_000;
const assets = new Map([
  ['/index.html', 'text/html; charset=utf-8'],
  ['/app.js', 'text/javascript; charset=utf-8'],
  ['/archive.js', 'text/javascript; charset=utf-8'],
  ['/archive.css', 'text/css; charset=utf-8'],
  ['/directory-coverage.mjs', 'text/javascript; charset=utf-8'],
  ['/experiment-view.js', 'text/javascript; charset=utf-8'],
  ['/insights.js', 'text/javascript; charset=utf-8'],
  ['/insights.css', 'text/css; charset=utf-8'],
  ['/style.css', 'text/css; charset=utf-8'],
]);
for (const name of ['workspace', 'inbox', 'roster', 'team', 'safety', 'maintenance', 'creation', 'preferences', 'selection', 'learning', 'desk', 'strategy']) {
  assets.set('/' + name + '.js', assets.get('/app.js'));
  assets.set('/' + name + '.css', assets.get('/style.css'));
}
const setup = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>首次连接 · 企业甲 3.88 投放工作台</title><link rel="stylesheet" href="/style.css"></head>
<body>
  <header class="topbar"><div class="topbar-inner">
    <div class="brand"><span class="brand-mark" aria-hidden="true">甲</span><span class="brand-name">企业甲 <span>3.88</span></span><span class="brand-product">投放工作台</span></div>
    <span class="status-dot" data-tone="warn">等待设备配置</span>
  </div></header>
  <main class="workspace">
    <div class="work-grid">
      <section class="panel" aria-labelledby="setup-title">
        <header class="detail-heading section-heading"><h1 id="setup-title">首次连接</h1></header>
        <div class="dialog-body health-body">
          <section><h3>领取设备配置</h3><p>向管理员领取本机专用的 <code>client.json</code>。文件包含中心地址、设备令牌和可选端口。只查看数据时可申请独立的只读设备令牌。使用看板无需提供巨量引擎或订单服务密钥。</p></section>
          <section><h3>在 macOS 上导入设备配置</h3><p>双击「导入企业甲设备.command」，选择管理员为本人签发的 <code>client.json</code>。导入成功后，直接按下方步骤重启看板。</p></section>
          <section><h3>手动放置文件并设置权限（可选）</h3><div class="analysis-scope"><code>~/.local/share/ai-ocean-public/orgalpha/2.0/client.json</code></div>
            <p>目录不存在时先执行 <code>mkdir -p ~/.local/share/ai-ocean-public/orgalpha/2.0</code>。放入文件后运行 <code>chmod 600 ~/.local/share/ai-ocean-public/orgalpha/2.0/client.json</code>，仅允许当前用户读写。其他位置可通过 <code>AI_OCEAN_ORGALPHA_20_CONFIG</code> 指定。</p>
          </section>
          <section><h3>重启看板</h3><p>退出当前看板进程，再打开「打开投放看板.command」。连接后可查看本设备获授权的广告户和场次。</p></section>
        </div>
      </section>
      <aside class="panel" aria-labelledby="setup-gpt-title">
        <header class="detail-heading section-heading"><h2 id="setup-gpt-title">本机 ChatGPT</h2></header>
        <div class="dialog-body health-body">
          <p>连接中心后，可从工作台的 GPT 分析区登录个人 ChatGPT。查看投放数据无需登录。</p>
          <p class="form-message">${analysisDisclosure}</p>
        </div>
      </aside>
    </div>
  </main>
</body></html>`;

export function secureHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value));
}

function callerIsLocal(req, origin) {
  const requestOrigin = req.headersDistinct.origin;
  const site = req.headers['sec-fetch-site'];
  return (!requestOrigin || (requestOrigin.length === 1 && requestOrigin[0] === origin))
    && (site == null || site === 'same-origin' || site === 'none');
}

export async function readJson(req, res, origin) {
  if (!callerIsLocal(req, origin) || req.headers.origin !== origin || req.headers['x-orgalpha'] !== '2.0') {
    throw clientError(403, '仅允许 2.0 本机页面提交请求');
  }
  if (req.headersDistinct['content-type']?.length !== 1 || req.headers['content-encoding'] !== undefined
      || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/iu.test(req.headers['content-type'] ?? '')) {
    throw clientError(415, '请使用 UTF-8 JSON 提交请求');
  }
  const maxBytes = 64 * 1024;
  const tooLarge = () => {
    res.setHeader('Connection', 'close');
    throw clientError(413, '请求内容超过 64 KiB');
  };
  if (Number(req.headers['content-length']) > maxBytes) tooLarge();
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) tooLarge();
    chunks.push(chunk);
  }
  try {
    const body = parseServerJson(Buffer.concat(chunks, size));
    if (isRecord(body)) return body;
  } catch { /* Invalid UTF-8 or JSON. */ }
  throw clientError(400, '请求内容须为 JSON 对象');
}

async function serveAsset(req, res, path, connected, demo) {
  const file = path === '/' ? '/index.html' : path;
  if (demo && ['/creation.js', '/creation.css', '/selection.js', '/selection.css', '/preferences.js', '/preferences.css'].includes(file)) return false;
  const contentType = assets.get(file);
  if (!contentType) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') throw clientError(405, '静态资源仅接受读取请求');
  const source = file === '/directory-coverage.mjs' ? './directory-coverage.mjs' : `./web${file}`;
  let contents = !connected && file === '/index.html' ? setup
    : await readFile(new URL(source, import.meta.url), 'utf8').catch(error => {
      if (error.code === 'ENOENT') throw clientError(503, '3.88 网页资源缺失，请检查安装文件');
      throw error;
    });
  if (connected && !demo && file === '/index.html') {
    contents = contents.replace('<button id="analyze"', `<p id="analysis-disclosure" class="form-message">${analysisDisclosure}</p>
            <button id="analyze" aria-describedby="analysis-disclosure"`);
  }
  res.writeHead(200, { 'Content-Type': contentType }).end(req.method === 'HEAD' ? undefined : contents);
  return true;
}

function detailScope(req) {
  const values = req.headersDistinct['x-orgalpha-detail'];
  if (!values) return undefined;
  const [scope] = values;
  if (values.length !== 1 || (scope !== 'summary' && !businessId(scope))) throw clientError(400, '明细范围须为 summary 或单个完整广告户号');
  return scope;
}

function emptyDecisionHistory({ health, asOf, rooms, accounts, controlAccountIds }, roomId, at) {
  const fresh = value => Number.isSafeInteger(value) && value > 0 && value <= at && at - value < 300_000;
  if (health.directoryReady !== true || !fresh(asOf) || health.directoryAt !== undefined
      && (!fresh(health.directoryAt) || health.directoryAt > asOf)) {
    throw clientError(409, '中心授权目录暂不可用或已过期');
  }
  const [room, duplicate] = rooms.filter(row => row?.roomId === roomId);
  const visible = new Map(accounts.map(row => [row?.accountId, row]));
  const controls = new Set(controlAccountIds);
  if (duplicate || !businessId(room?.anchorId) || !validHandle(room.awemeId) || room.conflict || room.mixed || room.overlap || room.incomplete
      || room.company !== undefined && room.company !== 'orgalpha'
      || !Number.isSafeInteger(room.startedAt) || room.startedAt <= 0 || room.startedAt > asOf
      || !['LIVING', 'END'].includes(room.status) || !isAccountList(room.accountIds)
      || !room.accountIds.some(id => controls.has(id)) || visible.size !== accounts.length
      || room.accountIds.some(id => {
        const account = visible.get(id);
        return !Array.isArray(account?.awemes) || account.company !== undefined && account.company !== 'orgalpha'
          || account.awemes.filter(item => item?.awemeId === room.awemeId).length !== 1;
      })) throw clientError(403, '请核对当前场次和广告户控制权限');
  return { ok: true, roomId, records: [] };
}

function chatError(error, message) {
  if (error.status === 401 || error.status === 403) return clientError(error.status, '请重新连接 ChatGPT 并确认订阅使用权限');
  if (error.status === 429) return clientError(429, 'ChatGPT 请求频率过高，请稍后重试');
  if (error.status === 504 || /超时/u.test(error.message)) return clientError(504, 'ChatGPT 请求超时，请稍后重试');
  if (error.status === 409 || /其他进程中刷新/u.test(error.message)) return clientError(409, 'ChatGPT 连接状态已变化，请刷新后重试');
  return clientError(502, message);
}

async function previewControl(connection, body, signal) {
  const { action, roomId, accountId, edition, id, enabled } = body;
  if (action !== 'preview') throw clientError(403, '当前仅开放调控预演');
  if (!businessId(roomId) || !businessId(accountId) || !businessId(id) || typeof enabled !== 'boolean'
      || !['standard', 'marketing', 'task'].includes(edition)) throw clientError(400, '调控预演参数无效');
  if (Object.keys(body).length !== 6) throw clientError(400, '调控预演包含未识别的参数');
  const { ok, route, executable, message } = await callCenter(connection, '/api/control', { action, roomId, accountId, edition, id, enabled }, signal);
  if (ok !== true || executable !== false || route !== 'api' || typeof message !== 'string' || !message.trim()) {
    throw clientError(502, '中心返回的调控预演结果无效');
  }
  return { ok, route, executable, message };
}

function loginResponse(url) {
  const authorization = new URL(url);
  authorization.searchParams.delete('login_hint');
  return { url: authorization.href };
}

function createChatAccess({ dataDirectory, gptSource, now, chatFetch, lifetime }) {
  const shared = gptSource === 'orgalpha';
  let chat, modelRefresh;

  async function sendChat(url, init) {
    const signal = AbortSignal.any([lifetime, ...(init.signal ? [init.signal] : [])]);
    signal.throwIfAborted();
    const response = await chatFetch(url, { ...init, signal });
    // 共享会话的失效处理由原登录端负责，禁止本机在续期失败时清除原凭据。
    if (shared && !response.ok && init.body instanceof URLSearchParams && init.body.get('grant_type') === 'refresh_token') {
      await response.body?.cancel();
      throw clientError(response.status === 400 ? 401 : response.status, '企业甲 ChatGPT 会话续期失败');
    }
    return response;
  }

  function getChat() {
    lifetime.throwIfAborted();
    if (chat) return chat;
    try {
      const directory = shared ? orgalphaSessionDirectory() : dataDirectory;
      if (!directory) return null;
      chat = createChatGPT({ directory, now, appName: 'AI-Ocean 2.0 企业甲', fetch: sendChat });
      return chat;
    } catch {
      throw clientError(503, '本机 ChatGPT 会话无法读取，请检查登录状态和文件权限');
    }
  }

  function personalChat() {
    if (shared) throw clientError(403, '企业甲共享登录由原登录端管理。使用个人登录请移除配置中的 gptSource 并重启工作台');
    return getChat();
  }

  async function connected() {
    if (!chat && !shared && !lstatSync(join(dataDirectory, 'chatgpt', 'session.sqlite'), { throwIfNoEntry: false })?.isFile()) {
      return false;
    }
    return (await getChat()?.status())?.connected === true;
  }

  async function read(signal) {
    signal.throwIfAborted();
    const gpt = getChat();
    const status = await gpt?.status();
    const connected = status?.connected === true;
    const available = status?.sharing && !status.pending;
    let models = available ? gpt.cachedModels() : [];
    if (available && models.length === 0) {
      modelRefresh ??= sharedRequest(active => gpt.models({ signal: active })
        .catch(error => { throw chatError(error, '暂时无法读取 ChatGPT 模型'); }), () => { modelRefresh = null; });
      models = await modelRefresh.wait(signal);
    }
    signal.throwIfAborted();
    return { connected, available, models };
  }

  async function status(signal) {
    const { connected, models } = await read(signal);
    if (!shared && chat.pendingLoginUrl()) return { connected, models, pending: true };
    return { connected, models, ...(shared && { shared: true }) };
  }

  async function analyze(model, signal, submit) {
    const { connected, available, models } = await read(signal);
    if (!connected) throw clientError(401, '请先连接 ChatGPT');
    if (!available) throw clientError(403, '请确认本机 ChatGPT 登录和订阅使用权限');
    if (!models.includes(model)) throw clientError(409, '请从当前 ChatGPT 模型列表重新选择模型');
    signal.throwIfAborted();
    const result = await submit(chat).catch(error => { throw chatError(error, 'ChatGPT 分析未完成，请稍后重试'); });
    signal.throwIfAborted();
    if (!chat.cachedModels().includes(model)) throw clientError(409, 'ChatGPT 授权或模型目录已变化，请重新核实');
    return result;
  }

  async function close() {
    await modelRefresh?.work.catch(() => {});
    chat?.close();
  }

  const idle = async () => !modelRefresh && (!chat || !(await chat.status()).pending);
  return { status, connected, analyze, personalChat, idle, close };
}

export function createAnalysisHistory() {
  let revision, access, reader, readRevision;
  function authorize(role, denial) {
    const reading = role?.read === true ? JSON.stringify([role.revision, role.admin, role.local]) : null;
    if (reading !== readRevision) {
      reader?.abort(denial ?? clientError(409, '知识库查看权限已变化。'));
      readRevision = reading;
      reader = reading ? new AbortController() : null;
    }
    const next = role?.local === true ? role.revision : null;
    if (next !== revision) {
      access?.abort(denial ?? clientError(409, '本机知识库访问权限已变化。'));
      revision = next;
      access = next ? new AbortController() : null;
    }
    return !!access;
  }

  function begin(service, values) {
    if (!access) return;
    const { signal } = access;
    const ticket = service?.begin({ ...values, kind: 'analysis' });
    if (!ticket) return;
    return {
      ...ticket,
      checkReferences() {
        signal.throwIfAborted();
        ticket.checkReferences();
      },
      primary(...args) {
        signal.throwIfAborted();
        return ticket.primary(...args);
      },
      canReferenceReviews: () => !signal.aborted && ticket.canReferenceReviews?.() === true,
      canReferencePatterns: () => !signal.aborted && ticket.canReferencePatterns?.() === true,
      async compare(options) {
        signal.throwIfAborted();
        const result = await ticket.compare({ ...options, signal: AbortSignal.any([options.signal, signal]) });
        signal.throwIfAborted();
        return result;
      },
      explanation() {
        signal.throwIfAborted();
        return ticket.explanation();
      },
      operatorInsight() {
        signal.throwIfAborted();
        return ticket.operatorInsight();
      },
      checkComparison() {
        signal.throwIfAborted();
        ticket.checkComparison();
      },
      record(event) {
        if (!signal.aborted) ticket.record(event);
      },
    };
  }

  return { authorize, begin, get signal() { return access?.signal; }, get readSignal() { return reader?.signal; } };
}

export function createSubmissionInbox(directory, scope, now) {
  const filename = 'control-inbox.sqlite';
  const running = new Set();
  const terminal = new Set(['verified', 'partial', 'unchanged', 'expired', 'failed', 'cancelled']);
  let db;
  function storage(create) {
    if (db) return db;
    if (!create && !lstatSync(join(directory, filename), {throwIfNoEntry: false})) return;
    const opened = openPrivateDb(directory, filename);
    try {
      opened.exec(`CREATE TABLE IF NOT EXISTS submissions (
        scope TEXT NOT NULL, requestId TEXT NOT NULL, accountId TEXT NOT NULL, roomId TEXT NOT NULL,
        edition TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, state TEXT NOT NULL,
        PRIMARY KEY(scope, requestId)
      ) STRICT`);
      db = opened;
      return db;
    } catch (error) {
      opened.close();
      throw error;
    }
  }
  function begin({requestId, target: {accountId, roomId, edition, id}}) {
    storage(true).prepare("INSERT INTO submissions VALUES (?,?,?,?,?,?,?,'unknown')")
      .run(scope, requestId, accountId, roomId, edition, id, now());
    running.add(requestId);
  }
  function unresolved({accountId, edition, id}) {
    return !!storage(false)?.prepare(`SELECT 1 FROM submissions
      WHERE scope=? AND accountId=? AND edition=? AND id=? AND state IN ('unknown','pending') LIMIT 1`)
      .get(scope, accountId, edition, id);
  }
  function update({requestId, target, state, source}) {
    if (source === 'managed' || state !== 'pending' && !terminal.has(state)) return;
    storage(false)?.prepare(`UPDATE submissions SET state=?
      WHERE scope=? AND requestId=? AND accountId=? AND roomId=? AND edition=? AND id=?
        AND state IN ('unknown','pending')`).run(state, scope, requestId, target.accountId, target.roomId, target.edition, target.id);
  }
  function list(state) {
    if (state.demo || !state.health.directoryReady || state.health.managedOnly || !state.controlAccountIds.length) return [];
    const rows = storage(false)?.prepare(`SELECT requestId, accountId, roomId, edition, id, at, state
      FROM submissions WHERE scope=? AND accountId IN (SELECT value FROM json_each(?))
      ORDER BY state IN ('unknown','pending') DESC, at DESC`).all(scope, JSON.stringify(state.controlAccountIds)) ?? [];
    return rows.map(row => running.has(row.requestId) && row.state === 'unknown' ? {...row, state: 'submitting'} : row);
  }
  function acknowledge({requestId, state}, view) {
    if (!terminal.has(state) || !list(view).some(row => row.requestId === requestId && row.state === state)) {
      throw clientError(409, '回执未结案或当前权限已变化，请按原请求号核实。');
    }
    db.prepare('DELETE FROM submissions WHERE scope=? AND requestId=? AND state=?').run(scope, requestId, state);
    return {ok: true, requestId};
  }
  return {begin, update, list, acknowledge, unresolved, end: requestId => running.delete(requestId), close: () => db?.close()};
}

export async function startClient({ directory, port = defaultPort, centerUrl, token, storageBinding, now: localNow = Date.now, demo = false,
  gptSource, profileId, chatFetch = globalThis.fetch, demoActivity }) {
  const connection = centerConnection(centerUrl, token, storageBinding);
  if (connection) connection.clock = createCenterClock({ localNow, monotonicNow: () => performance.now() });
  const now = connection?.clock.now ?? localNow;
  const localPort = listenPort(port);
  const options = clientOptions({ gptSource, profileId });
  if (typeof directory !== 'string' || !directory) throw new Error('请指定企业甲本机数据目录');
  if (typeof demo !== 'boolean') throw new Error('离线演示选项无效');
  if (demo && !connection?.loopback) throw new Error('离线演示仅可连接回环中心');
  const dataDirectory = demo ? demoDirectory(directory) : directory;
  try { privateDirectory(dataDirectory, { create: true }); }
  catch { throw new Error('企业甲数据目录须由当前用户独占'); }
  const lifetime = new AbortController();
  const chat = demo ? null : createChatAccess({ dataDirectory, gptSource: options.gptSource, now: localNow, chatFetch, lifetime: lifetime.signal });
  let origin, analysisGate, desk, personal, creation, decisions, workspace, closing;
  let centerDemo = false, agents;
  let contributionIds = new Set();
  const modes = createRoomModes({ now, readState, services: () => ({ desk, personal, creation }), lifetime: lifetime.signal,
    preferences: !demo && connection ? createModePreferences({directory: dataDirectory, scope: deviceScope(connection, 'personal'), now}) : null });
  const inbox = !demo && connection ? createSubmissionInbox(dataDirectory, deviceScope(connection, 'decisions'), now) : null;
  let expertAccess, expertLog;
  let book, recovery, recoverAt = 0, localKnowledge = demo;
  const analysisHistory = createAnalysisHistory();
  let stateSequence = 0, acceptedSequence = 0, accessKey;
  const stateReads = new Map();
  let managedAccounts = new Set();
  const sync = !demo && connection ? createKnowledgeSync({connection, scope: deviceScope(connection, 'learning'), lifetime: lifetime.signal}) : null;
  const outstanding = new Map();
  const releasingRooms = new Set();
  let checkingUpdate, updating = false, activeTasks = 0;
  const desktopStats = () => desk?.stats() ?? { browser: null, pending: 0, prepared: 0 };

  function beginTask() {
    if (updating) throw clientError(503, '本机工作台正在更新，请稍后重试。');
    checkingUpdate?.abort();
    activeTasks++;
    return () => { activeTasks--; };
  }

  function activityIdle() {
    if (lifetime.signal.aborted || activeTasks || recovery || sync?.idle() || outstanding.size ||
        personal?.activeRooms().length || desk?.activeRooms().length || creation?.running().length) return false;
    for (const id of releasingRooms) {
      if (desk.releasePending(id)) return false;
      releasingRooms.delete(id);
    }
    return desktopIdle(desktopStats());
  }

  function localIdle() {
    return activityIdle() && localRecordsIdle(dataDirectory, connection, localNow());
  }

  async function prepareUpdate() {
    if (!connection || demo || checkingUpdate || updating || lifetime.signal.aborted) return false;
    checkingUpdate = new AbortController();
    const signal = AbortSignal.any([checkingUpdate.signal, lifetime.signal, AbortSignal.timeout(20_000)]);
    try {
      const pendingRead = sync?.operatorRead();
      if (pendingRead && !activeTasks) await pendingRead;
      if (signal.aborted || !activityIdle()) return false;
      if (hasUnfinishedCreation(dataDirectory, connection)) {
        const service = await creationService(signal);
        await service.recover(signal, (command, active) => callCenter(connection, '/api/control', command, active));
      }
      if (!localIdle() || !await chat.idle() || signal.aborted) return false;
      if (!await centerIdle(connection, signal, now, desktopStats())) return false;
      // 新任务会使本次核验失效。最后一次检查和关闭入口之间不得让出事件循环。
      if (!localIdle() || signal.aborted) return false;
      updating = true;
      return true;
    } catch {
      return false;
    } finally { checkingUpdate = null; }
  }

  function cancelUpdate() {
    checkingUpdate?.abort();
    updating = false;
  }

  function contribute(decision, session) {
    if (!agents || !contributionIds.size || !session?.accountIds?.every(id => contributionIds.has(id))) return;
    try {
      if (!agents.sharing()) return;
      const {desktopEvent} = require('./agent-desktop.mjs');
      const event = desktopEvent(decision, session);
      if (event) void agents.submit(event, lifetime.signal).catch(() => book?.service.warn());
    } catch { book?.service.warn(); }
  }

  function knowledge() {
    if (!connection) throw clientError(503, '请先连接企业甲中心。');
    if (book) return book.service;
    let db;
    try {
      db = demo ? new DatabaseSync(':memory:') : openPrivateDb(dataDirectory, 'learning.sqlite');
      const service = createLearning({db, scope: deviceScope(connection, 'learning'), now, demo, onAgentDecision: contribute,
        goalFor: room => openingGoal(service, room)});
      book = {db, service};
      return service;
    } catch {
      db?.close();
      throw clientError(503, '本机知识库无法打开，请检查私有目录与文件权限。');
    }
  }

  function openingGoal(service, room) {
    if (!localKnowledge || room?.status !== 'LIVING') return null;
    try {
      if (!personal && !lstatSync(join(dataDirectory, 'personal.sqlite'), {throwIfNoEntry: false})) return null;
      personal ??= openPersonal(require('./personal.mjs').createPersonal);
      return personal.goalFor(room);
    } catch {
      service.warn();
      return null;
    }
  }

  function capture(state, passive = false) {
    if (!localKnowledge || state.demo && !demo || demo && !book) return;
    const admin = knowledgeRole(state)?.admin;
    if (!admin && !state.rooms.length && !book && !outstanding.size) return;
    try {
      if (!admin && passive && !book && !state.controlAccountIds.length &&
          !lstatSync(join(dataDirectory, 'learning.sqlite'), {throwIfNoEntry: false})) return;
      const service = knowledge();
      service.observe(state);
      sync?.refreshOperators(service.operators, null, false);
      sync?.schedule(book);
      for (const row of outstanding.values()) service.receipt(row);
      outstanding.clear();
      if (demo || recovery || now() < recoverAt) return;
      recoverAt = now() + 15 * 60_000;
      const day = service.recoveryDay();
      if (!day) return;
      const signal = AbortSignal.any([lifetime.signal, analysisHistory.signal]);
      recovery = centerArchive(connection, day, signal, now).then(result => {
        if (!signal.aborted && localKnowledge) service.recordArchive(result);
      }).catch(() => {}).finally(() => { recovery = null; });
    } catch (error) { if (!error.status || error.status >= 500) book?.service.warn(); }
  }

  const learning = {
    begin(values) {
      if (!localKnowledge) return;
      const ticket = book?.service.begin(values);
      if (!ticket?.canReferencePatterns) return ticket;
      const {signal} = analysisHistory;
      return {...ticket, canReferencePatterns: () => !signal?.aborted && ticket.canReferencePatterns()};
    },
    managedReferences: options => managedAnalysisReferences({...options, sync, now}),
    receipt(row) {
      if (book && localKnowledge) book.service.receipt(row);
      else {
        outstanding.set(row.requestId, row);
        if (outstanding.size > 200) outstanding.delete(outstanding.keys().next().value);
      }
    },
  };

  function expertAudit() {
    if (!expertAccess || demo || centerDemo || !localKnowledge || lifetime.signal.aborted) return;
    return expertLog ??= book?.service.openExpertAudit(expertAccess) ?? createExpertAudit({store: null, access: expertAccess});
  }

  async function learningRequest(body, signal, req) {
    if (req.headersDistinct['x-orgalpha-detail'] !== undefined) throw clientError(400, '知识库使用当前完整授权目录。');
    if (body.action === 'expertAudit') {
      const denied = () => clientError(403, '请先刷新工作台并核对管理员权限。');
      const access = analysisHistory.signal;
      if (!access || !expertAccess) throw denied();
      const {health, asOf} = await fetchState('summary', signal, undefined, 'learning');
      signal.throwIfAborted();
      const age = now() - asOf;
      if (access.aborted || !Number.isSafeInteger(asOf) || age < 0 || age >= 120_000) throw denied();
      const log = expertAudit();
      if (!log) throw denied();
      const catalog = expertAuditCatalog(health.expert, health.knowledgeAccountIds ?? []);
      return {ok: true, ...log.read(), ...catalog, backup: sync.health()};
    }
    if (['agentOverview', 'agentPermissions', 'agentGrant', 'agentFlush', 'agentSharing'].includes(body.action)) {
      if (!agents || demo || centerDemo) throw clientError(403, '当前工作台不可使用团队经验。');
      return agents.panel(body, signal);
    }
    const readView = async active => {
      const latest = await fetchState('summary', active, undefined, 'learning');
      if (!localKnowledge || latest.demo && !demo) throw clientError(409, '本机知识库访问权限已变化。');
      return latest;
    };
    const view = await fetchState('summary', signal, undefined, 'learning');
    if (view.demo && !demo) throw clientError(403, '演示数据不可写入正式知识库。');
    if (sync?.central(body.action)) {
      if (knowledgeRole(view)?.admin) capture(view);
      return sync.request(body, view, signal);
    }
    if (!localKnowledge) throw clientError(403, '当前设备无权访问本机知识库。');
    if (!demo) signal = AbortSignal.any([signal, analysisHistory.signal]);
    if (outstanding.size) capture(view);
    const result = await knowledge().request(body, {view, signal, readView, askReview: managedChat,
      refreshOperators: sync?.refreshOperators,
      archive: (day, active) => centerArchive(connection, day, active, now)});
    signal.throwIfAborted();
    const role = knowledgeRole(view);
    if (result.experimentStats && role?.read && role.local && !demo) {
      const request = {action: 'growthTrialSummary', revision: role.revision};
      try {
        const {data} = await callCenter(connection, '/api/control', {action: 'workspace', domain: 'knowledge', request},
          AbortSignal.any([signal, AbortSignal.timeout(5000)]));
        if (data.company !== 'orgalpha' || data.revision !== role.revision || !Number.isSafeInteger(data.asOf) ||
            data.asOf < view.asOf || data.asOf > now() + 5000 || !Array.isArray(data.reports) ||
            !data.reports.every(row => row?.experiment === 'budget' && ['aa', 'ab'].includes(row.phase) &&
              typeof row.policyVersion === 'string' && /^[0-9a-f]{64}$/u.test(row.policyVersion) &&
              [row.control, row.treatment, row.comparison].every(isRecord))) throw clientError(502, '中心实验汇总无效。');
        result.experimentStats.push(...data.reports);
      } catch {
        result.growthTrialUnavailable = true;
      }
      signal.throwIfAborted();
    }
    sync?.schedule(book, !['overview', 'detail', 'versions', 'replay'].includes(body.action));
    return result;
  }

  function readAnalysisState(detail, signal, budget) {
    return readState(detail, signal, budget, 'learning');
  }

  async function analyze(input, signal, markSubmitted, prepared) {
    const reviewBy = performance.now() + analysisTimeoutMs - 12_000;
    let evidence = prepared ?? await collectAnalysis(readAnalysisState, input, signal, now);
    const access = analysisHistory.readSignal;
    const ticket = evidence.wholeRoom && evidence.learningRoom && analysisHistory.begin(book?.service, {room: evidence.learningRoom(),
      accountId: null, model: input.model, edition: 'room', paired: !!evidence.sample?.paired,
      input: evidence.input, history: input.history === true, crossAccount: input.crossAccount === true, ...roundGoal(input.goal)});
    const audit = createExpertCall({kind: 'analysis', roomId: input.roomId, ticket, clock: now, history: input.history === true});
    let chatFailure;
    try {
      const confirmReviews = active => prepared ? readObservedState('summary', active, 'learning') :
        readAnalysisState('summary', active);
      const result = await chat.analyze(input.model, signal, async gpt => {
        if (access && input.history === true && ticket?.control !== true) {
          evidence = await loadAnalysisReferences(sync, evidence, ticket, signal, access, input, audit);
        }
        if (evidence.checkReviews) ticket?.checkReferences();
        markSubmitted();
        return requestAnalysis(gpt, input.model, evidence, signal, ticket, confirmReviews, audit).catch(error => {
          chatFailure = error;
          throw error;
        });
      }).catch(error => { throw markAnalysisError(error, chatFailure); });
      const state = await confirmReviews(signal);
      let approved = authorizeAnalysisResult(state, input, evidence, result);
      if (ticket) {
        const ask = ({instructions, input: content, signal, requireCurrent}) => {
          const remaining = Math.min(45_000, Math.floor(reviewBy - performance.now()));
          if (remaining <= 0) throw clientError(504, '历史复核超时。');
          const limited = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
          return managedChat({model: input.model, instructions, input: content, signal: limited, beforeSend: async active => {
            const latest = await readState('summary', active);
            authorizeAnalysisResult(latest, input, evidence, result);
            requireCurrent();
          }});
        };
        const {operatorOnly} = await ticket.compare({action: 'observe', index: null, edition: 'room', ask, signal});
        if (ticket.explanation()) {
          const latest = await readState('summary', signal);
          approved = authorizeAnalysisResult(latest, input, evidence, result);
          ticket.checkComparison();
          if (!operatorOnly) approved.text += '\n\n历史复核 · ' + ticket.explanation();
        }
        const insight = ticket.operatorInsight();
        if (insight) approved.text += '\n\n投手经验 · ' + insight;
        ticket.record({action: 'observe', phase: 'observed', periodic: !!prepared, reviewCount: evidence.reviews?.length,
          expert: !!evidence.expert, modelSent: true,
          patternCount: evidence.patterns?.length, operatorLessons: evidence.operatorLessons,
          reason: evidence.redact(result.text).slice(0, 500)});
      }
      if (prepared && evidence.checkReviews) {
        Object.defineProperty(approved, 'referenceAccounts', {value: latest => {
          authorizeAnalysisResult(latest, input, evidence, result);
          ticket?.checkReferences();
          return [...knowledgeAccounts(latest)];
        }});
      }
      return approved;
    } catch (error) {
      finishAnalysis(audit, 'failed');
      if (ticket) ticket.record({action: 'observe', phase: 'failed', reason: '本轮只读分析或复核未完成。'});
      throw error;
    }
  }

  function submitAnalysis(body, signal, prepared) {
    signal.throwIfAborted();
    const input = analysisRequest(body);
    if (!analysisGate) {
      const db = openPrivateDb(dataDirectory, 'analysis.sqlite');
      try { analysisGate = createAnalysisGate({ db, now: localNow, lifetime: lifetime.signal }); }
      catch (error) { db.close(); throw error; }
    }
    return analysisGate.run(input, (request, active, markSubmitted) => analyze(request, active, markSubmitted, prepared),
      signal, prepared === undefined);
  }

  async function readState(scope, signal, budget, readMode, activityRoom) {
    const done = beginTask();
    try {
      const state = await fetchState(scope, signal, budget, readMode, activityRoom);
      capture(state, readMode === 'desktop');
      return state;
    } finally { done(); }
  }

  function authorizeKnowledge(role, denial) {
    const previous = analysisHistory.signal;
    sync?.authorize(role);
    localKnowledge = analysisHistory.authorize(role, denial);
    if (previous?.aborted) book?.service.clearDirectory();
    if (!role?.admin || previous?.aborted || !localKnowledge) {
      expertAccess = undefined;
      expertLog?.clear();
      expertLog = undefined;
    }
    if (!localKnowledge) outstanding.clear();
  }

  async function fetchState(scope, signal, budget, readMode, activityRoom) {
    const sequence = ++stateSequence;
    const denied = new Set();
    stateReads.set(sequence, denied);
    let state;
    try {
      state = await centerState(connection, signal, scope, budget, readMode, activityRoom);
    } catch (error) {
      if (!demo && (error.status === 401 || error.status === 403)) {
        modes.observeState(null);
        if (error.status === 403 && businessId(scope)) {
          for (const [earlier, accounts] of stateReads) if (earlier < sequence) accounts.add(scope);
          managedAccounts.delete(scope);
        } else {
          acceptedSequence = Math.max(sequence, acceptedSequence);
          accessKey = null;
          managedAccounts.clear();
          desk?.restrictSessions(null);
        }
        authorizeKnowledge(null, error);
      }
      throw error;
    } finally {
      stateReads.delete(sequence);
    }
    if (!demo) {
      if (denied.size && (denied.has(scope) || state.accounts.some(row => denied.has(row.accountId)) ||
          state.rooms.some(room => room.accountIds?.some(id => denied.has(id))))) {
        throw clientError(409, '本机授权已更新，请重新读取。');
      }
      const role = knowledgeRole(state);
      const ids = state.health.managedAccountIds ?? [];
      const revision = JSON.stringify([role?.revision, role?.admin, role?.read, role?.local, state.health.knowledgeAccountIds,
        state.controlAccountIds.toSorted(), ids.toSorted(), state.health.managedAuthorizations?.toSorted(),
        state.accounts.map(row => row.accountId).sort()]);
      if (sequence < acceptedSequence && revision !== accessKey) throw clientError(409, '本机授权已更新，请重新读取。');
      acceptedSequence = Math.max(sequence, acceptedSequence);
      accessKey = revision;
      if (sequence === acceptedSequence) modes.observeState(state);
      managedAccounts = new Set(ids);
      if (desk?.hasSessions() && readMode === 'desktop' && !state.demo && state.health.directoryReady) {
        try { desk.restrictSessions(managedScope(state, now())); }
        catch (error) {
          if (error.status !== 409) throw error;
          if (!state.health.managedAccountIds) desk.restrictSessions(null);
        }
      }
      authorizeKnowledge(role && {...role, revision});
      if (!expertAccess && role?.admin && role.read && role.local && !state.demo && sequence === acceptedSequence &&
          isAccountList(state.health.knowledgeAccountIds) && state.health.knowledgeAccountIds.length) {
        expertAccess = expertAuditAccess(state);
      }
    }
    centerDemo = state.demo === true;
    contributionIds = new Set(!centerDemo && isAccountList(state.health.agentContribution) ? state.health.agentContribution : []);
    return demo ? { ...state, controlAccountIds: [], demo: true } : state;
  }

  async function readObservedState(detail, signal, readMode, activityRoom) {
    const observe = personal?.observe();
    const state = await readState(detail, signal, undefined, readMode, activityRoom).catch(error => {
      signal.throwIfAborted();
      if (Number.isInteger(error?.status)) error.center = true;
      observe?.(null, error, detail);
      throw error;
    });
    signal.throwIfAborted();
    observe?.(state);
    return state;
  }

  function roomActivity(state, room) {
    const {roomId, startedAt} = room;
    if (state.demo) return demo && demoActivity ? {roomId, startedAt, ...demoActivity(room)} : null;
    let history, warning = false, periodic = [];
    try { if (localKnowledge) history = book?.service.activity(state, roomId); }
    catch { warning = true; }
    try {
      const db = openPrivateDb(dataDirectory, 'personal.sqlite', {readOnly: true});
      if (db) {
        try {
          const {personalActivity} = require('./personal.mjs');
          periodic = personalActivity(db, deviceScope(connection, 'personal'), state, roomId, now());
        } finally { db.close(); }
      }
    } catch { warning = true; }
    const records = [...(history?.records ?? []), ...periodic];
    return {roomId, startedAt, records, platform: state.platformActivity, periodic: personal?.monitor(roomId) ?? null,
      warning: warning || !!history?.warning, truncated: !!history?.truncated,
      limited: history === null || !book && state.controlAccountIds.length > 0};
  }

  function watchContext(state) {
    const scope = deviceScope(connection, 'aweme-watch');
    const configured = state.monitoredAwemeIds !== undefined || demo || state.demo ? undefined :
      require('./preferences.mjs').configuredAwemeIds(dataDirectory, deviceScope(connection, 'preferences'));
    return { directory: dataDirectory, scope, monitoredAwemes: monitoredAwemes(state, configured) };
  }

  async function watchRequest(body, signal) {
    if (hasFields(body, ['accountIds'], [])) {
      return centerAccountAction(connection, '/api/watch', checkAccountIds(body.accountIds), signal);
    }
    const state = await readState('summary', signal);
    signal.throwIfAborted();
    if (state.health.directoryReady !== true) throw clientError(503, '当前授权目录不可用，请稍后重试。');
    return saveAwemeWatch({ ...watchContext(state), body });
  }

  async function desktopState(_, signal, req) {
    const values = req.headersDistinct['x-orgalpha-activity'];
    if (values && (values.length !== 1 || !businessId(values[0]))) throw clientError(400, '本场动态须指定单个完整场次号。');
    const state = await readObservedState(detailScope(req), signal, 'desktop', demo ? undefined : values?.[0]);
    if (values) {
      const [room, duplicate] = state.rooms.filter(item => item.roomId === values[0]);
      if (room && !duplicate) state.deskActivity = roomActivity(state, room);
    }
    const context = watchContext(state);
    state.monitoredAwemes = context.monitoredAwemes;
    Object.assign(state, readAwemeWatch(context));
    if (state.demo) return state;
    const stats = desktopStats();
    const desktop = options.profileId === null ? stats : { ...stats, inspection: true };
    try {
      const submissions = inbox?.list(state);
      if (submissions?.length) desktop.submissions = submissions;
    } catch {
      desktop.submissionsUnavailable = true;
    }
    return { ...state, health: { ...state.health, desktop } };
  }

  async function managedChat({ model, instructions, input, signal, beforeSend }) {
    let denied;
    const verify = beforeSend && (async active => {
      try { await beforeSend(active); }
      catch (error) { denied = error; throw error; }
    });
    const done = beginTask();
    try {
      return await chat.analyze(model, signal, gpt => gpt.analyze({ model, instructions, input, signal, beforeSend: verify }));
    } catch (error) {
      signal.throwIfAborted();
      throw denied ?? error;
    } finally { done(); }
  }

  async function workspaceRequest(body, signal, req) {
    if (demo || centerDemo) throw clientError(403, '离线演示已停用工作区功能');
    if (!workspace) {
      const { createClientWorkspace } = await import('./client-workspace.mjs');
      signal.throwIfAborted();
      workspace ??= createClientWorkspace({ connection, profileId: options.profileId, gptConnected: chat.connected,
        directory: dataDirectory, readState });
    }
    return workspace.dispatch(body, signal, req.headersDistinct);
  }

  function decisionLog() {
    if (decisions) return decisions.log;
    const { createDecisionLog } = require('./decisions.mjs');
    const db = openPrivateDb(dataDirectory, decisionFile);
    try {
      const log = createDecisionLog({ db, scope: deviceScope(connection, 'decisions'), now });
      decisions = { db, log };
      return log;
    } catch (error) { db.close(); throw error; }
  }

  async function readDecisions(body, signal) {
    if (!hasFields(body, ['roomId'], []) || !businessId(body.roomId)) throw clientError(400, '请仅提供完整场次编号');
    const { roomId } = body;
    const state = await readState('summary', signal);
    signal.throwIfAborted();
    if (state.demo) throw clientError(403, '离线演示已停用托管决策记录');
    if (decisions || lstatSync(join(dataDirectory, decisionFile), { throwIfNoEntry: false })) {
      return decisionLog().read(state, roomId);
    }
    return emptyDecisionHistory(state, roomId, now());
  }

  function openPersonal(createPersonal) {
    const scope = deviceScope(connection, 'personal');
    const db = openPrivateDb(dataDirectory, 'personal.sqlite');
    try {
      const service = createPersonal({db, now, scope, readState: readAnalysisState, lifetime: lifetime.signal, submitAnalysis,
        authorizeHistory(view, input) {
          const access = analysisHistory.readSignal;
          if (!access || access.aborted) return null;
          const identity = historyIdentity(view, input, now());
          return identity ? {identity, access} : null;
        },
        canConfirmGoal: room => localKnowledge && book?.service.canInheritGoal(room)});
      return {
        dispatch: service.dispatch,
        monitor: service.periodic,
        goalFor: service.goalFor,
        activeRooms: service.activeRooms,
        roomSelection: service.roomSelection,
        observe: service.observe,
        async close() {
          try { await service.close(); }
          finally { db.close(); }
        },
      };
    } catch (error) { db.close(); throw error; }
  }

  async function sendCommand(command, signal) {
    const ids = command.action === 'claimManaged' ? [command.accountId] :
      command.domain === 'safety' && command.request.action === 'startRoom' ? command.request.accountIds : [];
    if (ids.some(id => !managedAccounts.has(id))) throw clientError(403, '中心未确认本机托管权限，请核实授权。');
    const done = beginTask();
    if (command.action === 'releaseManaged') releasingRooms.add(command.roomId);
    if (command.domain === 'safety' && command.request?.action === 'stopRoom') releasingRooms.add(command.request.roomId);
    try { return await callCenter(connection, '/api/control', command, signal); }
    finally { done(); }
  }

  async function dispatch(method, body, signal) {
    if (demo) throw clientError(403, '离线演示已停用个人记录、监控、浏览器核对、正式调控和托管');
    if (!connection) throw clientError(503, '请先配置企业甲中心地址和设备令牌');
    if (method === 'modes' || method === 'creation') {
      if (centerDemo && body.action !== 'stop') throw clientError(403, '离线演示已停用场次模式和模板托管');
      if (method === 'modes') return modes.request(body, signal);
    }
    if (['personal', 'managed', 'creation'].includes(method)) {
      return modes.dispatch(method, body, signal, active => handle(method, body, active));
    }
    return handle(method, body, signal);
  }

  async function creationService(signal) {
    if (!creation) {
      const { createCreationClient } = await import('./creation-client.mjs');
      signal.throwIfAborted();
      creation ??= createCreationClient({ now, readState, send: sendCommand, chat: managedChat, learning,
        lifetime: lifetime.signal, dataDirectory, scope: deviceScope(connection, 'creation') });
    }
    return creation;
  }

  async function handle(method, body, signal) {
    signal.throwIfAborted();
    if (method === 'operation' && body.action === 'acknowledge') {
      if (!hasFields(body, ['action', 'requestId', 'state'], []) || !businessId(body.requestId)) {
        throw clientError(400, '请核对调控请求编号和回执状态。');
      }
      const state = await fetchState('summary', signal, undefined, 'desktop');
      signal.throwIfAborted();
      return inbox.acknowledge(body, state);
    }
    if (method === 'creation') return (await creationService(signal)).dispatch(body, signal);
    if (method === 'inspection') {
      if (options.profileId === null) throw clientError(403, '请先配置本机浏览器档案编号，再发起只读核对');
      if (!hasFields(body, ['roomId', 'accountId', 'edition', 'id'], [])
          || ![body.roomId, body.accountId, body.id].every(businessId) || !['standard', 'task'].includes(body.edition)) {
        throw clientError(400, '请指定完整场次、广告户和单个智擎项目或定向溢价任务编号');
      }
    }
    if (method === 'decisions') return readDecisions(body, signal);
    if (method === 'personal') {
      if (!personal) {
        const { createPersonal } = await import('./personal.mjs');
        signal.throwIfAborted();
        personal ??= openPersonal(createPersonal);
      }
      const response = await personal.dispatch(body, signal);
      if (localKnowledge && body.action === 'save') book?.service.saveGoal(body.roomId, response.goal);
      return response;
    }
    if (!desk) {
      const { createDeskOperations } = await import('./desk-ops.mjs');
      signal.throwIfAborted();
      desk ??= createDeskOperations({ now, profileId: options.profileId, readState, chat: managedChat, learning, creationService, inbox,
        refreshRoom: (ids, signal) => centerAccountAction(connection, '/api/refresh', ids, signal),
        preflight: (accountId, previousDetailAt, signal, probe) => preflightManaged(connection, accountId, previousDetailAt, now, signal, probe),
        recordDecision: event => decisionLog().record(event),
        send: sendCommand, lifetime: lifetime.signal });
    }
    if (method !== 'managed') return desk[method](body, signal);
    const currentScope = async () => {
      const state = await fetchState('summary', signal, undefined, 'desktop');
      signal.throwIfAborted();
      return managedScope(state, now());
    };
    if (body.action === 'approve') {
      const scope = await currentScope();
      const ids = scope.visible.get(body.roomId)?.accountIds;
      if (!ids || ids.some(id => !scope.managed.has(id))) throw clientError(403, '本场托管权限已变化，请重新核实。');
    }
    const result = await desk.managed(body, signal);
    if (body.action === 'start') modes.accepted(body, result);
    if (!result.sessions.length && !desk.hasSessions()) return result;
    const current = desk.visibleSessions(await currentScope(), body.action === 'stop' ? body : null);
    if (body.action !== 'start') return current;
    const original = result.sessions.find(item => item.roomId === body.roomId &&
      (body.runId ? item.runId === body.runId : item.accountId === body.accountId));
    const index = current.sessions.findIndex(item => item.roomId === body.roomId && item.runId === original?.runId &&
      item.accountId === original?.accountId && item.expiresAt === original?.expiresAt);
    if (index >= 0 && original && current.sessions[index].state !== 'stopped') current.sessions[index] = original;
    return current;
  }

  let loginId;
  const routes = new Map([
    ['/api/state', ['GET', desktopState]],
    ['/api/order-settings', ['GET', async (body, signal, req) => {
      const save = req.method === 'POST';
      if (save && !hasFields(body, ['mode','targetCostFen','targetCount'], [])) throw clientError(400, '订单设置参数无效');
      const request = save ? {...body, action:'save'} : {action:'read'};
      const result = await callCenter(connection, '/api/control', {action:'workspace',domain:'orderSettings',request}, signal);
      return result.data;
    }]],
    [workspacePath, ['POST', workspaceRequest]],
    ['/api/learning', ['POST', learningRequest]],
    ['/api/archive', ['POST', async (body, signal, req) => {
      if (!hasFields(body, ['day'], ['roomId']) || req.headersDistinct['x-orgalpha-detail'] !== undefined
          || req.headersDistinct['x-orgalpha-activity'] !== undefined) {
        throw clientError(400, '场次复盘仅接受下播日期和可选的场次号');
      }
      const result = await centerArchive(connection, body.day, signal, now, body.roomId);
      if (body.roomId === undefined && localKnowledge) book?.service.recordArchive(result);
      return result;
    }]],
    ['/api/watch', ['POST', watchRequest]],
    ['/api/refresh', ['POST', (body, signal) => centerAccountAction(connection, '/api/refresh', checkAccountIds(body.accountIds), signal)]],
    ['/api/control', ['POST', (body, signal) => previewControl(connection, body, signal)]],
    ['/api/operation', ['POST', (body, signal) => dispatch('operation', body, signal)]],
    [inspectionPath, ['POST', (body, signal) => dispatch('inspection', body, signal)]],
    ['/api/managed', ['POST', (body, signal) => dispatch('managed', body, signal)]],
    ['/api/modes', ['POST', (body, signal) => dispatch('modes', body, signal)]],
    ['/api/creation', ['POST', (body, signal) => dispatch('creation', body, signal)]],
    ['/api/decisions', ['POST', (body, signal) => dispatch('decisions', body, signal)]],
    ['/api/personal', ['POST', (body, signal) => dispatch('personal', body, signal)]],
    ['/api/gpt', ['GET', (_, signal) => demo ? { connected: false, models: [], demo: true } : chat.status(signal)]],
    ['/api/gpt/login', ['POST', async body => {
      const gpt = chat.personalChat();
      if (body.resume === true && hasFields(body, ['resume'], [])) {
        const url = gpt.pendingLoginUrl();
        if (!url) throw clientError(409, '当前没有可重新打开的登录页，请检查 GPT 连接状态。');
        return loginResponse(url);
      }
      const addAccount = body.addAccount === true;
      if (!hasFields(body, addAccount ? ['addAccount'] : [], [])) throw clientError(400, 'ChatGPT 登录参数无效');
      const { pending, connected } = await gpt.status();
      if (pending) throw clientError(409, '已有 ChatGPT 登录等待完成，请先完成或取消该次登录，或等请求超时后重试');
      if (addAccount && connected) throw clientError(409, '请先断开当前 GPT 连接，再重新授权工作空间');
      const login = addAccount ? gpt.begin({addAccount: true}) : gpt.begin();
      const { url } = await login.catch(error => { throw chatError(error, '无法发起 ChatGPT 登录'); });
      loginId = crypto.randomUUID();
      return loginResponse(url);
    }]],
    ['/api/gpt/logout', ['POST', async () => {
      await chat.personalChat().disconnect().catch(error => { throw chatError(error, '无法退出本机 ChatGPT'); });
      return { ok: true };
    }]],
    ['/api/analyze', ['POST', (body, signal) => submitAnalysis(body, signal)]],
  ]);

  const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000, connectionsCheckingInterval: 1000,
    maxHeaderSize: 8192 }, traced('client', 'orgalpha', releaseBuild, async (req, res) => {
    secureHeaders(res);
    const caller = new AbortController();
    const signal = AbortSignal.any([caller.signal, lifetime.signal]);
    res.once('close', () => caller.abort());
    let timer, done;
    try {
      if (!origin || req.headersDistinct.host?.length !== 1 || `http://${req.headers.host}` !== origin) {
        throw clientError(403, '请使用看板启动时显示的本机地址');
      }
      if (connection && !demo && req.method === 'HEAD' && req.url === identityPath) {
        const nonce = req.headers['x-orgalpha-challenge'];
        if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined
            || !/^[0-9a-f]{64}$/u.test(nonce)) throw clientError(403, '本机服务校验请求无效');
        const proof = clientProof(connection, dataDirectory, options, origin, nonce);
        res.writeHead(200, { 'X-Orgalpha-Proof': proof }).end();
        return;
      }
      const path = req.url.split('?', 1)[0];
      if (routes.has(path)) done = beginTask();
      if (req.method === 'POST' && (req.url === inspectionPath || req.url === workspacePath)) {
        const inspection = req.url === inspectionPath;
        const timeout = inspection ? inspectionTimeoutMs : 120_000;
        res.setTimeout(timeout + 5000);
        timer = setTimeout(() => {
          if (signal.aborted) return;
          caller.abort();
          json(res, 504, { error: inspection ? '本次浏览器核对已超时' : '工作区请求超时，请先核对原请求结果' });
        }, timeout).unref();
      }
      const body = req.method === 'POST' ? await readJson(req, res, origin) : undefined;
      if (body && path !== req.url) throw clientError(400, '提交请求不接受网址参数');
      const route = routes.get(path);
      if (!route) {
        if (await serveAsset(req, res, path, connection, demo)) return;
        throw clientError(404, '本机接口或网页资源不存在');
      }
      if (!callerIsLocal(req, origin)) throw clientError(403, '仅允许 2.0 本机页面访问接口');
      const [method, handle] = route;
      if (req.method !== method && !(path === '/api/order-settings' && req.method === 'POST')) {
        res.setHeader('Allow', method);
        throw clientError(405, '请求方法不受支持');
      }
      if (demo && method === 'POST' && (path.startsWith('/api/gpt/') || path === '/api/analyze')) {
        throw clientError(403, '离线演示已停用 ChatGPT 功能');
      }
      const result = await withExpertAudit(expertAudit, () => handle(body, signal, req));
      if (!signal.aborted) {
        if (path === '/api/state') {
          res.setHeader('X-Orgalpha-Activity', '1');
          if (!result.demo) res.setHeader('X-Orgalpha-Modes', '1');
        }
        if (path === '/api/gpt/login' || path === '/api/gpt' && result.pending === true) {
          res.setHeader('X-Orgalpha-Login-Id', loginId);
        }
        res.setHeader('X-Orgalpha-Clock-Lead-Ms', String(connection?.clock.leadMs() ?? 0));
        json(res, 200, result);
      }
    } catch (error) {
      if (signal.aborted) return;
      const status = error.status || 500;
      if (req.url === '/api/state' && error.disconnected) res.setHeader('X-Orgalpha-Disconnected', '1');
      json(res, status, { error: status === 500 ? '本机看板处理请求失败' : error.message });
    } finally {
      clearTimeout(timer);
      done?.();
    }
  }));
  server.maxConnections = 64;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(localPort, clientHost, resolve);
    });
  } catch (error) {
    throw new Error(error.code === 'EADDRINUSE' ? '企业甲本机端口已被占用，请关闭占用进程或调整配置端口' : '无法启动企业甲本机服务', { cause: error });
  }
  origin = `http://${clientHost}:${server.address().port}`;
  if (!demo && connection) agents = createAgentClient({connection, directory: dataDirectory, now, lifetime: lifetime.signal});

  const close = () => closing ??= (async () => {
    lifetime.abort();
    expertLog?.clear();
    const stopped = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    server.closeAllConnections();
    const results = await Promise.allSettled([stopped, recovery, sync?.idle(), agents?.close(), desk?.close(), personal?.close(), creation?.close(), analysisGate?.close()]);
    try { modes.close(); inbox?.close(); decisions?.db.close(); book?.db.close(); }
    finally { await chat?.close(); }
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  })();
  return { url: origin, close, prepareUpdate, cancelUpdate };
}

async function launch(config, open) {
  try {
    const client = await startClient(config);
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.once(signal, () => void client.close().catch(() => { process.exitCode = 1; }));
    }
    return client.url;
  } catch (error) {
    if (!open || error.cause?.code !== 'EADDRINUSE') throw error;
    const url = await existingClient(config);
    if (!url) throw new Error('企业甲本机端口已被占用，未能核实同一配置的企业甲服务', { cause: error });
    return url;
  }
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const open = process.argv.length === 3 && process.argv[2] === '--open';
    const url = await launch(readClientConfig(process.env.AI_OCEAN_ORGALPHA_20_CONFIG), open);
    console.log(`企业甲投放看板 ${clientVersion} ${url}`);
    if (open && process.platform === 'darwin') {
      try { await promisify(execFile)('/usr/bin/open', [url], { timeout: 10_000 }); }
      catch { console.error('无法启动默认浏览器，请在本机浏览器打开上方地址。'); }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
