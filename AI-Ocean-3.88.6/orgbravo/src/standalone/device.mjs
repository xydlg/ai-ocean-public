import {randomUUID} from 'node:crypto';
import {closeSync, constants, fstatSync, lstatSync, openSync, readFileSync} from 'node:fs';
import {clearSession, loadSession, saveSession} from '../personal/storage.mjs';

const base = 'https://center.example.invalid/ai-ocean-data/device/';
const maxRequest = 512 * 1024, maxResponse = 32 * 1024 * 1024;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value, fields) => object(value) && Object.keys(value).every(key => fields.includes(key));
const credential = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(value);
const uuid = value => typeof value === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value);
const digits = value => typeof value === 'string' && /^\d{1,64}$/u.test(value);
const company = value => ['orgbravo', 'orgalpha'].includes(value);
const epoch = value => Number.isSafeInteger(value) && value >= 0;
const failure = (status, message = '暂时无法读取授权数据，请稍后重试') => Object.assign(new Error(message), {status});
const invalid = () => failure(400, '只读数据请求无效');
const expired = () => failure(401, '设备授权已失效，请向持有人申请新邀请');

export function validInvite(value) {
  return only(value, ['id', 'token', 'expiresAt']) && uuid(value.id) && credential(value.token) &&
    epoch(value.expiresAt) && value.expiresAt > 0;
}

function packageJson(path) {
  let fd;
  try {
    if (!lstatSync(path).isFile()) throw invalid();
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = fstatSync(fd);
    if (file.isFile() && file.size <= 1024) return JSON.parse(readFileSync(fd, 'utf8'));
  } catch { /* Never expose JSON snippets or the local path. */ }
  finally { if (fd !== undefined) closeSync(fd); }
  throw failure(400, '安装包授权文件缺失或无效');
}

export function readInvite(path = new URL('../../personal-invite.json', import.meta.url)) {
  const invite = packageJson(path);
  if (validInvite(invite)) return invite;
  throw failure(400, '个人邀请文件缺失或无效');
}

export function packageInvite(root = new URL('../../', import.meta.url)) {
  const marker = new URL('universal.json', root), personal = new URL('personal-invite.json', root);
  if (!lstatSync(marker, {throwIfNoEntry: false})) return readInvite(personal);
  const data = packageJson(marker);
  if (lstatSync(personal, {throwIfNoEntry: false}) || !only(data, ['version']) || data.version !== 1) {
    throw failure(400, '通用安装包标记无效');
  }
  return null;
}

function scope(row) {
  if (!only(row, ['company', 'accountId']) || !company(row.company) || !digits(row.accountId)) throw invalid();
  return {company: row.company, accountId: row.accountId};
}

// Reconstruct the wire object at the boundary. Never serialize a workspace,
// model request, browser command, signal or credential supplied by a caller.
function project(op, input) {
  if (['accounts', 'session'].includes(op) && only(input, [])) return {};
  if (['access', 'report', 'rooms'].includes(op)) return scope(input);
  if (op === 'orders' && only(input, ['queries']) && Array.isArray(input.queries) && input.queries.length <= 64) {
    return {queries: input.queries.map(row => {
      if (!only(row, ['name', 'from', 'to']) || typeof row.name !== 'string' || !row.name.trim() ||
          !epoch(row.from) || row.to !== null && (!epoch(row.to) || row.to < row.from)) throw invalid();
      return {name: row.name, from: row.from, to: row.to};
    })};
  }
  const fields = {today: ['accounts'], 'company-today': ['company', 'accounts'],
    overview: ['company', 'accounts', 'priorityAccountIds'], directory: ['accounts', 'refreshId']};
  if (typeof op !== 'string' || !Object.hasOwn(fields, op) || !only(input, fields[op]) ||
      !Array.isArray(input.accounts) || input.accounts.length > 1024) throw invalid();
  const output = {accounts: input.accounts.map(scope)};
  if (op === 'company-today' || op === 'overview') {
    if (!company(input.company) || output.accounts.some(row => row.company !== input.company)) throw invalid();
    output.company = input.company;
  }
  if (op === 'overview' && input.priorityAccountIds !== undefined) {
    const allowed = new Set(output.accounts.map(row => row.accountId));
    if (!Array.isArray(input.priorityAccountIds) || !input.priorityAccountIds.every(id => allowed.has(id))) throw invalid();
    output.priorityAccountIds = [...input.priorityAccountIds];
  }
  if (op === 'directory' && input.refreshId !== undefined) {
    if (!uuid(input.refreshId)) throw invalid();
    output.refreshId = input.refreshId;
  }
  return output;
}

async function read(response, limit) {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw failure(413, '授权数据响应过大');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > limit) throw failure(413, '授权数据响应过大');
    chunks.push(chunk);
  }
  const value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks, size)));
  if (!object(value)) throw failure(502);
  return value;
}

export async function openDevice({directory, invite, activationCode, send = globalThis.fetch, now = Date.now, onRevoked = () => {}}) {
  if (invite !== null && !validInvite(invite) ||
      activationCode !== undefined && (invite !== null || !credential(activationCode))) throw invalid();
  const lifetime = new AbortController();
  let session = loadSession(directory);
  let revoked = false;
  // The official reader accepts four concurrent requests. Keep session checks
  // and aggregate order reads independent of long-running reports.
  let activeReads = 0;
  const waiting = new Set();
  async function limited(read, caller) {
    const signal = caller ? AbortSignal.any([lifetime.signal, caller]) : lifetime.signal;
    signal.throwIfAborted();
    if (activeReads < 4) activeReads++;
    else {
      if (waiting.size >= 128) throw failure(503);
      await new Promise((resolve, reject) => {
        const cancel = () => { waiting.delete(resume); reject(failure(503)); };
        const resume = () => { signal.removeEventListener('abort', cancel); resolve(); };
        waiting.add(resume);
        signal.addEventListener('abort', cancel, {once: true});
      });
    }
    try { return await read(); }
    finally {
      const next = waiting.values().next().value;
      if (next) { waiting.delete(next); next(); }
      else activeReads--;
    }
  }

  function revoke() {
    if (revoked) return;
    revoked = true;
    lifetime.abort();
    // Deny new work immediately even if removing an expired file fails.
    onRevoked();
    try { clearSession(directory, session.token); } catch { /* Already unusable on the server. */ }
  }

  async function post(path, value, signal) {
    const redeem = path === 'redeem';
    if (revoked) throw expired();
    if (lifetime.signal.aborted) throw failure(503, '设备连接已关闭');
    if (!redeem && session.expiresAt <= now()) { revoke(); throw expired(); }
    const body = JSON.stringify(value);
    if (Buffer.byteLength(body) > maxRequest) throw failure(413, '只读请求过大');
    const headers = {'X-AI-Ocean-Client': 'desktop-v1', Origin: 'null', Accept: 'application/json',
      'Content-Type': 'application/json'};
    if (!redeem) headers.Authorization = 'Bearer ' + session.token;
    const timeout = redeem ? 15_000 : path === 'api/report' ? 165_000 : path === 'api/orders' ? 145_000 : 55_000;
    const active = AbortSignal.any([lifetime.signal, signal, AbortSignal.timeout(timeout)].filter(Boolean));
    let response;
    try {
      active.throwIfAborted();
      response = await send(base + path, {method: 'POST', body, headers, signal: active,
        redirect: 'error', credentials: 'omit'});
    } catch { throw failure(active.aborted ? 504 : 502); }
    if (response.status !== 200 || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      if (!redeem && response.status === 401) revoke();
      await response.body?.cancel().catch(() => {});
      if (response.status === 401) throw expired();
      throw failure(response.status >= 400 && response.status <= 599 ? response.status : 502);
    }
    let result;
    try { result = await read(response, redeem ? 1024 : maxResponse); }
    catch (error) { throw failure(error.status === 413 ? 413 : active.aborted ? 504 : 502); }
    if (active.aborted) throw failure(504);
    if (!redeem && session.expiresAt <= now()) { revoke(); throw expired(); }
    return result;
  }

  if (!session) {
    if (invite ? invite.expiresAt <= now() : !activationCode) throw expired();
    const reply = await post('redeem', {token: invite?.token ?? activationCode});
    if (!credential(reply.session) || !epoch(reply.expiresAt) || reply.expiresAt <= now()) throw failure(502);
    session = {id: invite?.id ?? randomUUID(), token: reply.session, expiresAt: reply.expiresAt};
    saveSession(directory, session);
  } else if (!validInvite(session) || invite && session.id !== invite.id) throw invalid();
  if (session.expiresAt <= now()) { revoke(); throw expired(); }

  return {
    expiresAt: session.expiresAt, revoke,
    async call(op, body, signal) {
      const request = project(op, body);
      if (revoked) throw expired();
      const read = () => post('api/' + op, request, signal);
      return ['session', 'orders'].includes(op) ? read() : limited(read, signal);
    },
    close() { lifetime.abort(); },
  };
}
