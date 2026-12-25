import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import {
  issuer, oauthScopes, resource, shareScope, boundedText, requestJson, verifyIdentity, readAnalysis, normalizeAnalysisError
} from './chatgpt-protocol.mjs';

const random = () => randomBytes(32).toString('base64url');
const dynamic = 'dynamic_agent_client';
const tokenEndpoint = issuer + '/api/accounts/oauth/token';
const callbackPath = '/auth/callback';
const loginTimeout = 5 * 60_000;
// The subscription model catalog can include sizable model instructions and capability metadata.
const modelCatalogBytes = 16 * 1024 * 1024;
const modelCatalogTimeout = 45_000;
const modelCatalogLifetime = 24 * 60 * 60_000;
const validEffort = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value);
const refreshLifetime = 30 * 24 * 60 * 60_000;
const terminalRefresh = new Set(['invalid_grant','invalid_refresh_token','token_expired','refresh_token_expired',
  'refresh_token_invalidated','refresh_token_reused']);
const missingPermission = new Set(['chatpass_v2_scope_not_authorized','chatpass_v2_invalid_authorization_context']);
const reconnect = 'ChatGPT 登录凭证已失效，请重新连接账户';
const consent = '已登录，请重新授权此应用使用 ChatGPT 订阅额度';
const admission = 'ChatGPT 未接受此连接的身份或授权，请核对账户并重新连接';
const ineligible = '当前账户、工作区或地区暂不具备订阅调用资格，请核对 ChatGPT 套餐和工作区设置';

function prepareCredentials(folder, filename) {
  if (process.platform === 'win32') {
    const { privateDirectory, privateFile } = createRequire(import.meta.url)('../personal/storage.mjs');
    privateDirectory(folder);
    privateFile(filename);
    return;
  }
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const stat = lstatSync(folder);
  if (!stat.isDirectory() || stat.mode & 0o077 || stat.uid !== process.getuid()) {
    throw new Error('ChatGPT 凭证目录必须由当前用户独占');
  }
  const fd = openSync(filename, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.mode & 0o077 || file.uid !== process.getuid() || file.nlink !== 1) {
      throw new Error('ChatGPT 凭证文件权限不正确');
    }
  } finally { closeSync(fd); }
}

function openCredentials(directory) {
  const folder = join(directory, 'chatgpt');
  const filename = join(folder, 'session.sqlite');
  prepareCredentials(folder, filename);
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS local_host (id INTEGER PRIMARY KEY CHECK(id=1), host TEXT NOT NULL, selected TEXT);
    CREATE TABLE IF NOT EXISTS registrations (client TEXT PRIMARY KEY, subject TEXT NOT NULL, email TEXT NOT NULL,
      session TEXT, revision INTEGER NOT NULL DEFAULT 0, lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0);`);
  db.prepare('INSERT OR IGNORE INTO local_host(id,host) VALUES(1,?)').run('urn:uuid:' + randomUUID());
  return db;
}

function parseTokens(reply, previous, now) {
  if (typeof reply.access_token !== 'string' || !reply.access_token
      || reply.token_type?.toLowerCase() !== 'bearer' || !Number.isSafeInteger(reply.expires_in)
      || reply.expires_in <= 0 || typeof reply.scope !== 'string') throw new Error('OpenAI 凭证响应不完整');
  const scopes = [...new Set(reply.scope.split(/\s+/).filter(Boolean))];
  if ((scopes.includes('offline_access') || previous?.refresh) && (typeof reply.refresh_token !== 'string' || !reply.refresh_token)) {
    throw new Error('OpenAI 未返回轮换后的刷新凭证，请重新登录');
  }
  return { access: reply.access_token, refresh: reply.refresh_token || null, id: reply.id_token || previous?.id || null,
    scopes, expires: now() + reply.expires_in * 1000, refreshExpires: reply.refresh_token ? now() + refreshLifetime : null };
}

function carriesExpert(input) {
  if (!input.includes('"专家复核项"')) return false;
  try {
    const items = JSON.parse(input)?.专家复核项;
    return Array.isArray(items) && items.length > 0 && items.length <= 3 &&
      items.every(row => typeof row?.token === 'string' && /^[0-9a-f]{16}$/u.test(row.token) &&
        ['check','risk'].includes(row.level) && typeof row.核对 === 'string');
  } catch { return false; }
}

export function createChatGPT({ directory, fetch: send = globalThis.fetch, now = Date.now, appName = 'AI-Ocean' }) {
  const db = openCredentials(directory);
  const lifetime = new AbortController();
  let pending, lastError = null, closed = false, refreshing, catalogGeneration = 0, sessionController = new AbortController();
  const host = () => db.prepare('SELECT * FROM local_host WHERE id=1').get();
  const selected = () => db.prepare('SELECT * FROM registrations WHERE client=(SELECT selected FROM local_host WHERE id=1)').get();
  const assertOpen = () => { if (closed) throw new Error('ChatGPT 连接已关闭'); };
  const signalFor = extra => AbortSignal.any([lifetime.signal, sessionController.signal, ...(extra ? [extra] : [])]);
  const form = body => ({ method: 'POST', body: new URLSearchParams(body) });

  // Only the public API's machine-readable error identifiers cross into recovery logic.
  // Provider messages can include request details and are never returned to the dashboard.
  async function checkedSend(url, options) {
    const response = await send(url,options);
    if (response.ok) return response;
    const error = Object.assign(new Error('OpenAI 请求失败（HTTP ' + response.status + '）'),{status:response.status});
    let payload;
    try { payload = JSON.parse(await boundedText(response,32_768)); } catch { /* A non-JSON admission error still has a status. */ }
    const code = typeof payload?.error === 'string' ? payload.error : payload?.error?.code;
    if (typeof code === 'string' && /^[a-z0-9_]{1,80}$/.test(code)) error.oauth=code;
    const requestId=response.headers.get('x-request-id');
    if (requestId && /^[a-zA-Z0-9_-]{1,160}$/.test(requestId)) error.requestId=requestId;
    throw error;
  }

  function canRenew(session) {
    return Boolean(session.refresh) && (session.refreshExpires == null || session.refreshExpires > now());
  }

  function canShare(session) {
    return Boolean(session && (session.expires > now() || canRenew(session))
      && session.scopes.includes(shareScope) && !session.admissionIssue);
  }
  function cachedCatalog() {
    assertOpen();
    if (pending) return null;
    const row = selected();
    const session = row?.session && JSON.parse(row.session);
    const catalog = session?.catalog;
    if (!canShare(session) || !catalog || !Number.isSafeInteger(catalog.at)
        || now() < catalog.at || now()-catalog.at >= modelCatalogLifetime || !Array.isArray(catalog.slugs)) return null;
    return catalog;
  }
  function cachedModels() {
    return cachedCatalog()?.slugs ?? [];
  }
  function modelEfforts() {
    return cachedCatalog()?.efforts ?? {};
  }

  async function status() {
    assertOpen();
    checkLoginDeadline();
    const row = selected();
    const session = row?.session && JSON.parse(row.session);
    const connected = Boolean(session && (session.expires > now() || canRenew(session)));
    const sharing = canShare(session);
    const error = lastError || (session && !connected ? reconnect : session?.admissionIssue);
    return { connected, sharing, pending: Boolean(pending),
      ...(row && { account: row.email || 'ChatGPT 用户' }), ...(error && { error }) };
  }

  function recordAdmission(error, access) {
    if (closed || ![401,403].includes(error?.status)) return;
    let issue;
    if (missingPermission.has(error.oauth)) issue=consent;
    else if (error.oauth==='subscription_sharing_user_not_eligible') issue=ineligible;
    else if (error.status===401) issue=admission;
    if (!issue) return;
    error.message=issue+'（HTTP '+error.status+'）';
    const row=selected();
    const session=row?.session && JSON.parse(row.session);
    if (!session || session.access!==access || session.admissionIssue===issue) return;
    session.admissionIssue=issue;
    delete session.catalog;
    // An expired token's late admission result cannot invalidate a rotation already in flight.
    db.prepare('UPDATE registrations SET session=?,revision=revision+1 WHERE client=? AND revision=? AND lease IS NULL')
      .run(JSON.stringify(session),row.client,row.revision);
  }

  function endPending() {
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.controller.abort();
    pending.server.close();
    pending = undefined;
  }

  function expireLogin(attempt) {
    if (attempt !== pending) return;
    lastError = 'ChatGPT 登录已超时';
    endPending();
  }

  function checkLoginDeadline() {
    if (pending?.expiresAt != null && now() >= pending.expiresAt) expireLogin(pending);
  }

  async function accept(attempt, params) {
    if (params.has('error')) throw new Error('ChatGPT 登录或授权已取消');
    const code = params.get('code'), callbackClient = params.get('client_id');
    if (!code || params.getAll('code').length !== 1 || params.getAll('client_id').length > 1
        || (attempt.row && callbackClient !== null && callbackClient !== attempt.row.client)) {
      throw new Error('ChatGPT 登录回调无效');
    }
    const client = attempt.row?.client ?? callbackClient;
    if (!client || client === dynamic || !/^[A-Za-z0-9._-]{1,256}$/.test(client)) throw new Error('缺少有效的 ChatGPT 注册编号');
    const boundSend = (url, options) => send(url, { ...options, signal: AbortSignal.any([options.signal, attempt.controller.signal]) });
    const reply = await requestJson(boundSend, tokenEndpoint, form({ grant_type: 'authorization_code', client_id: client, code,
      code_verifier: attempt.verifier, redirect_uri: attempt.redirect, resource }));
    const identity = await verifyIdentity(reply.id_token, { client, nonce: attempt.nonce, subject: attempt.row?.subject, now, send: boundSend });
    const session = parseTokens(reply, null, now);
    checkLoginDeadline();
    if (attempt !== pending || lifetime.signal.aborted) throw new Error('登录已取消或超时');
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT * FROM registrations WHERE client=?').get(client);
      if (existing && existing.subject !== identity.subject) throw new Error('返回身份与保存的账户不一致');
      if (attempt.row && (!existing || existing.revision !== attempt.row.revision)) throw new Error('登录期间账户状态已变化，请重新登录');
      db.prepare(`INSERT INTO registrations(client,subject,email,session) VALUES(?,?,?,?)
        ON CONFLICT(client) DO UPDATE SET email=excluded.email,session=excluded.session,revision=revision+1,lease=NULL,lease_until=0`)
        .run(client, identity.subject, identity.email, JSON.stringify(session));
      db.prepare('UPDATE local_host SET selected=? WHERE id=1').run(client);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    sessionController.abort();
    sessionController = new AbortController();
    return session.scopes.includes(shareScope);
  }

  function pendingLoginUrl() {
    assertOpen();
    checkLoginDeadline();
    return pending?.url && !pending.used ? pending.url : null;
  }

  async function begin({ addAccount = false } = {}) {
    assertOpen();
    checkLoginDeadline();
    if (pending) throw Object.assign(new Error('已有 ChatGPT 登录等待完成'), {status: 409});
    catalogGeneration++;
    db.prepare("UPDATE registrations SET session=json_remove(session,'$.catalog') WHERE client=(SELECT selected FROM local_host WHERE id=1) AND json_type(session,'$.catalog') IS NOT NULL").run();
    const row = addAccount ? null : selected();
    const attempt = { row, state: random(), nonce: random(), verifier: random(), controller: new AbortController(), used: false };
    const server = createServer({ requestTimeout: 10000, headersTimeout: 10000, maxHeaderSize: 16384 }, async (req,res) => {
      res.setHeader('Content-Type','text/plain; charset=utf-8');
      res.setHeader('Cache-Control','no-store');
      res.setHeader('Referrer-Policy','no-referrer');
      res.setHeader('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'");
      res.setHeader('Connection','close');
      const reject = () => { res.statusCode = 400; res.end('登录回调无效'); };
      let url;
      try { url = new URL(req.url, attempt.redirect); } catch { return reject(); }
      checkLoginDeadline();
      if (req.method !== 'GET' || !attempt.redirect || url.href.split('?')[0] !== attempt.redirect
          || req.headers.host !== new URL(attempt.redirect).host || attempt !== pending || attempt.used
          || url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== attempt.state) return reject();
      attempt.used = true;
      try {
        const sharing = await accept(attempt, url.searchParams);
        res.end(sharing ? 'ChatGPT 已连接，可以返回投放看板。' : '已登录。启用 ChatGPT 套餐使用权限后可开始分析。');
      } catch (error) {
        const message = error.message === 'ChatGPT 登录或授权已取消' ? error.message : 'ChatGPT 登录校验未完成，请重新登录';
        if (pending === attempt) lastError = message;
        res.statusCode = 400;
        res.end(message);
      } finally {
        if (pending === attempt) endPending();
      }
    });
    attempt.server = server;
    pending = attempt;
    lastError = null;
    try {
      await new Promise((resolve,reject) => {
        server.once('error',reject);
        server.listen(0,'127.0.0.1',resolve);
      });
      if (pending !== attempt) throw new Error('登录已取消');
      attempt.redirect = 'http://127.0.0.1:' + server.address().port + callbackPath;
      attempt.expiresAt = now() + loginTimeout;
      attempt.timer = setTimeout(() => expireLogin(attempt), loginTimeout).unref();
      const auth = new URL(issuer + '/api/accounts/authorize');
      auth.search = new URLSearchParams({ client_id: row?.client ?? dynamic, ext_agent_host_id: host().host,
        response_type: 'code', scope: oauthScopes, resource, redirect_uri: attempt.redirect, state: attempt.state,
        nonce: attempt.nonce, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url') });
      if (!row) auth.searchParams.set('agent_name_hint',appName);
      if (row?.email) auth.searchParams.set('login_hint',row.email);
      // Avoid returning an ID token to the dashboard's browser. A login hint is sufficient.
      const saved = row?.session && JSON.parse(row.session);
      if (saved && (!saved.scopes.includes(shareScope) || saved.admissionIssue === consent)) auth.searchParams.set('prompt','consent');
      attempt.url = auth.href;
      return { url: attempt.url };
    } catch (error) { if (pending === attempt) endPending(); throw error; }
  }

  async function freshToken(row, session) {
    const lease = randomUUID();
    const claimed = db.prepare('UPDATE registrations SET lease=?,lease_until=? WHERE client=? AND revision=? AND (lease IS NULL OR lease_until<?)')
      .run(lease, now()+60_000, row.client, row.revision, now());
    if (!claimed.changes) throw new Error('此 ChatGPT 会话正在其他进程中刷新，请稍后再试');
    try {
      const active = signalFor();
      const reply = await requestJson(checkedSend, tokenEndpoint, { ...form({ grant_type:'refresh_token', client_id: row.client,
        refresh_token: session.refresh, resource }), signal: active });
      if (reply.id_token) await verifyIdentity(reply.id_token, { client: row.client, subject: row.subject, now, send });
      active.throwIfAborted();
      const replacement = parseTokens(reply, session, now);
      // A sign-in may have cleared the cache during this network call. Carry forward only what is still on disk.
      const done = db.prepare(`UPDATE registrations SET session=CASE
        WHEN ? AND json_type(session,'$.catalog')='object' THEN json_set(?,'$.catalog',json_extract(session,'$.catalog'))
        ELSE ? END, revision=revision+1,lease=NULL,lease_until=0 WHERE client=? AND lease=? AND revision=?`);
      const serialized = JSON.stringify(replacement);
      const changed = done.run(Number(replacement.scopes.includes(shareScope)),serialized,serialized,row.client,lease,row.revision);
      if (!changed.changes) throw new Error('ChatGPT 账户已变更，请重新选择');
      return replacement;
    } catch (error) {
      if (!closed && terminalRefresh.has(error.oauth)) {
        const removed = db.prepare('UPDATE registrations SET session=NULL,revision=revision+1 WHERE client=? AND lease=? AND revision=?')
          .run(row.client,lease,row.revision);
        if (removed.changes) lastError=reconnect;
        error.reauthenticate=true;
        error.message=reconnect+'（HTTP '+error.status+'）';
      }
      throw error;
    } finally {
      if (!closed) db.prepare('UPDATE registrations SET lease=NULL,lease_until=0 WHERE client=? AND lease=?').run(row.client,lease);
    }
  }

  async function credential() {
    assertOpen();
    const row = selected();
    let session = row?.session && JSON.parse(row.session);
    if (!session) throw Object.assign(new Error('请先连接 ChatGPT'),{status:401});
    if (session.expires <= now() && !canRenew(session)) throw Object.assign(new Error(reconnect),{status:401});
    if (session.admissionIssue) throw Object.assign(new Error(session.admissionIssue),{status:403});
    if (!session.scopes.includes(shareScope)) throw Object.assign(new Error('尚未授权使用 ChatGPT 订阅额度'),{status:403});
    if (session.expires <= now() + 30_000 && canRenew(session)) {
      if (!refreshing) refreshing = freshToken(row,session).finally(() => { refreshing = null; });
      session = await refreshing;
      if (!session.scopes.includes(shareScope)) throw Object.assign(new Error('ChatGPT 套餐使用权限已更改，请重新授权'),{status:403});
    }
    return session.access;
  }

  async function models({signal:callerSignal} = {}) {
    const signal = signalFor(callerSignal);
    const generation = catalogGeneration;
    if (signal.aborted) throw new Error('OpenAI 请求已取消');
    const access = await credential();
    const registration = selected();
    const load = () => requestJson(checkedSend, resource + '/models',
      {headers:{Authorization:'Bearer ' + access},signal},modelCatalogBytes,modelCatalogTimeout);
    let reply;
    try {
      reply = await load().catch(async error => {
        if (!error.retryableTransport) throw error;
        try { await delay(250,undefined,{signal}); }
        catch { throw new Error('OpenAI 请求已取消'); }
        return load();
      });
    } catch (error) { recordAdmission(error,access); throw error; }
    if (!Array.isArray(reply.models)) throw new Error('ChatGPT 模型目录无效');
    const supported = new Map();
    for (const model of reply.models) {
      if (model?.visibility !== 'list' || typeof model.slug !== 'string' || !model.slug || supported.has(model.slug)) continue;
      const presets = Array.isArray(model.supported_reasoning_levels) ? model.supported_reasoning_levels : [];
      supported.set(model.slug,[...new Set(presets.map(preset=>preset?.effort).filter(validEffort))]);
    }
    const slugs = [...supported.keys()];
    const efforts = Object.fromEntries(supported);
    if (closed || signal.aborted || pending || generation !== catalogGeneration || !registration) {
      throw Object.assign(new Error('ChatGPT 连接已变化，请重新读取模型目录'),{status:409});
    }
    // Update just the catalog. A late reply must never overwrite a newer account, token rotation, or grant.
    const stored = db.prepare(`UPDATE registrations SET session=json_set(session,'$.catalog',json(?))
      WHERE client=? AND subject=? AND revision=? AND client=(SELECT selected FROM local_host WHERE id=1)
      AND json_extract(session,'$.access')=? AND json_type(session,'$.admissionIssue') IS NULL`)
      .run(JSON.stringify({at:now(),slugs,efforts}),registration.client,registration.subject,registration.revision,access);
    if (!stored.changes) throw Object.assign(new Error('ChatGPT 连接已变化，请重新读取模型目录'),{status:409});
    return slugs;
  }

  async function analyze({ model, input, instructions, reasoningEffort, signal, beforeSend }) {
    if (typeof model !== 'string' || !model || typeof input !== 'string' || !input || input.length > 256 * 1024
        || (instructions !== undefined && (typeof instructions !== 'string' || instructions.length > 16 * 1024))) {
      throw new Error('ChatGPT 分析参数无效');
    }
    const active = signalFor(signal);
    const explicit = reasoningEffort != null && reasoningEffort !== '' && reasoningEffort !== 'default';
    if (explicit) {
      if (!validEffort(reasoningEffort)) throw new Error('推理强度参数无效');
      let catalog = cachedCatalog();
      // Older installations stored only slugs. Long-running shows can also outlive the 24-hour catalog.
      if (!catalog?.efforts) {
        await models({signal:active});
        catalog = cachedCatalog();
      }
      const granted = catalog?.efforts;
      if (!granted || !Object.hasOwn(granted,model) || !Array.isArray(granted[model]) || !granted[model].includes(reasoningEffort)) {
        throw new Error('当前模型目录未列出所选推理强度，请重新选择');
      }
    }
    const access = await credential();
    if (beforeSend) {
      active.throwIfAborted();
      await beforeSend(active);
      active.throwIfAborted();
      const session = selected()?.session;
      if (!session || JSON.parse(session).access !== access || !cachedModels().includes(model)) {
        throw Object.assign(new Error('ChatGPT 授权或模型目录已变化，请重新核实'), {status:409});
      }
    }
    const requestSignal = AbortSignal.any([active, AbortSignal.timeout(120_000)]);
    try {
      requestSignal.throwIfAborted();
      const body = JSON.stringify({ model, ...(instructions && {instructions}), ...(explicit && {reasoning:{effort:reasoningEffort}}),
          input: [{ role:'user', content:input }], store:false, stream:true });
      const response = await checkedSend(resource + '/responses', { method: 'POST', redirect: 'error',
        headers: { Authorization: 'Bearer ' + access, 'Content-Type':'application/json', Accept:'text/event-stream' },
        signal: requestSignal,
        body });
      const result = await readAnalysis(response);
      if (carriesExpert(input)) {
        Object.defineProperty(result, Symbol.for('ai-ocean.expert-proof'), {
          value:createHash('sha256').update(body).digest('hex')
        });
      }
      return result;
    } catch (error) {
      recordAdmission(error,access);
      throw normalizeAnalysisError(error, requestSignal);
    }
  }

  async function disconnect() {
    assertOpen();
    catalogGeneration++;
    endPending();
    sessionController.abort();
    sessionController = new AbortController();
    const row = selected(), session = row?.session && JSON.parse(row.session);
    if (!session) return status();
    db.prepare('UPDATE registrations SET session=NULL,revision=revision+1,lease=NULL,lease_until=0 WHERE client=?').run(row.client);
    lastError = null;
    if (session.refresh) {
      try {
        const metadata = await requestJson(send, issuer + '/.well-known/openid-configuration');
        const endpoint = new URL(metadata.revocation_endpoint);
        if (metadata.issuer !== issuer || endpoint.origin !== issuer || endpoint.username || endpoint.password
            || endpoint.search || endpoint.hash) throw new Error('无效的撤销端点');
        for (let n = 0; n < 2; n++) {
          try {
            const response = await send(endpoint.href, { ...form({ token: session.refresh, token_type_hint:'refresh_token', client_id:row.client }),
              redirect:'error', signal:AbortSignal.timeout(5000) });
            await response.body?.cancel();
            if (response.status === 200) break;
            if (response.status < 500 || n === 1) throw Object.assign(new Error('撤销失败'),{ final:true });
          } catch (error) { if (error.final || n === 1) throw error; }
          await delay(250);
        }
      } catch { lastError = '已退出本地账户，远端撤销未确认，可在 ChatGPT 设置中断开应用'; }
    }
    return status();
  }

  function close() {
    if (closed) return;
    closed = true;
    endPending();
    lifetime.abort();
    db.close();
  }
  return { status, begin, pendingLoginUrl, cachedModels, modelEfforts, models, analyze, disconnect, close };
}
