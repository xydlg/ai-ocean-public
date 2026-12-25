import {execFile} from 'node:child_process';
import {setGlobalProxyFromEnv} from 'node:http';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {promisify} from 'node:util';
import {createChatGPT} from '../dashboard/chatgpt.mjs';
import {serveSimple} from '../simple/server.mjs';
import {openDevice, packageInvite, readInvite, validInvite} from './device.mjs';
import {personalDirectory, privateDirectory, privateFile} from '../personal/storage.mjs';
import {createStandaloneSources, createStandaloneBridge} from './sources.mjs';
import {activate, universalDirectory} from './activation.mjs';
import {createRemoteOrders} from './orders.mjs';

export {readInvite};

const held = new Set();
export function useEnvironmentProxy(env = process.env, configure = setGlobalProxyFromEnv) {
  const noProxy = [env.no_proxy || env.NO_PROXY, 'localhost', '127.0.0.1', '::1', '[::1]'].filter(Boolean).join(',');
  return configure({...env, no_proxy: noProxy, NO_PROXY: noProxy});
}

function lock(directory) {
  if (held.size) throw new Error('个人连接已启动');
  const name = privateFile(join(directory, 'client.sqlite'));
  const db = new DatabaseSync(name, {timeout: 0});
  try { db.exec('BEGIN IMMEDIATE'); }
  catch { db.close(); throw new Error('个人连接已启动'); }
  held.add(directory);
  return () => { db.close(); held.delete(directory); };
}

export async function openBrowser(url, run = promisify(execFile), platform = process.platform) {
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/#open=[A-Za-z0-9_-]{43}$/u.test(url)) throw new Error('本机地址无效');
  const options = {shell: false, windowsHide: true, timeout: 15_000, maxBuffer: 4096};
  if (platform === 'darwin') return run('/usr/bin/open', [url], options);
  if (platform === 'win32' && /^[A-Za-z]:\\/u.test(process.env.SystemRoot ?? '')) {
    return run(join(process.env.SystemRoot, 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', url], options);
  }
  throw new Error('请使用 macOS 或 Windows 的默认浏览器');
}

function isolate(root) {
  const previous = new Map();
  const set = (key, value) => {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  const codex = privateDirectory(join(root, 'codex'));
  for (const key of Object.keys(process.env)) {
    if (/^(AI_OCEAN_|OCEANENGINE_|EGO_)/i.test(key) && key !== 'AI_OCEAN_STANDALONE') set(key);
  }
  set('AI_OCEAN_STANDALONE', '1');
  set('CODEX_HOME', codex);
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

export async function startClient({invite = packageInvite(), root = personalDirectory(), now = Date.now,
  send = globalThis.fetch, launch = openBrowser, boardFactory = serveSimple, chatFactory = createChatGPT,
  browserFactory = async options => (await import('./browser.mjs')).startBrowser(options),
  heartbeatMs = 30_000, warn = console.error, onRevoked = () => {}} = {}) {
  if (invite !== null && !validInvite(invite)) throw new Error('个人邀请文件无效');
  const release = lock(privateDirectory(root));
  let restore, device, browser, board, chat, sources, closing, timer, expiry;
  // Startup can itself trigger a 401. Finish assigning any just-created resource
  // before releasing the process lock or restoring the environment.
  const started = Promise.withResolvers();
  let connection = new AbortController();
  const online = () => !closing && !connection.signal.aborted && now() < device.expiresAt;
  async function call(op, body, signal) {
    if (!online()) throw Object.assign(new Error('设备授权待核实'), {status: 503});
    const active = signal ? AbortSignal.any([connection.signal, signal]) : connection.signal;
    const result = await device.call(op, body, active);
    active.throwIfAborted();
    return result;
  }
  function close() {
    if (closing) return closing;
    clearTimeout(timer);
    clearTimeout(expiry);
    device?.close();
    closing = started.promise.then(async () => {
      try {
        if (board) await board.close();
        else { sources?.close(); chat?.close(); }
      } finally {
        try { await browser?.close(); }
        finally { restore?.(); release(); }
      }
    });
    return closing;
  }
  function revoked() {
    void close().catch(() => warn('退出时部分本机资源未能关闭'));
    onRevoked();
  }
  async function verify() {
    const result = await device.call('session', {}, AbortSignal.timeout(12_000));
    if (result.ok !== true) throw new Error('设备会话核实失败');
  }
  async function heartbeat() {
    try {
      await verify();
      if (!closing && connection.signal.aborted) {
        connection = new AbortController();
        warn('设备连接已恢复。请重新确认需要启用的托管。');
      }
    } catch {
      if (!closing && !connection.signal.aborted) {
        connection.abort();
        warn('暂时无法核实设备授权，已暂停写入并停止托管。正在重试连接。');
        try { await board?.suspendManagement?.(); }
        catch { warn('无法确认托管已停止，请重启看板。'); await close(); }
      }
    }
    if (!closing) timer = setTimeout(heartbeat, heartbeatMs);
  }
  function scheduleExpiry() {
    const remaining = device.expiresAt - now();
    if (remaining <= 0) return device.revoke();
    expiry = setTimeout(scheduleExpiry, Math.min(remaining, 86_400_000));
  }
  try {
    restore = isolate(root);
    const devices = privateDirectory(join(root, 'devices'));
    if (invite) {
      device = await openDevice({directory: privateDirectory(join(devices, invite.id)), invite, now, send, onRevoked: revoked});
      await verify();
    } else {
      const directory = universalDirectory(devices, now);
      let verified = false;
      const connect = activationCode => openDevice({directory, invite: null, activationCode, now, send,
        onRevoked() { if (verified) revoked(); }});
      try {
        device = await connect();
        await verify();
      } catch (error) {
        if (error?.status !== 401) throw error;
        device?.close();
        device = await activate({launch, redeem: connect, warn});
        await verify();
      }
      verified = true;
    }
    scheduleExpiry();
    if (closing) throw new Error('设备会话已失效');
    timer = setTimeout(heartbeat, heartbeatMs);
    const directory = privateDirectory(join(root, 'workspace'));
    const connectionDirectory = privateDirectory(join(root, 'connection'));
    try { browser = await browserFactory({directory: privateDirectory(join(root, 'browser'))}); }
    catch { warn('专用巨量浏览器未启动，仍可查看报表。请检查 Chrome 或 Edge 安装后重启。'); }
    if (closing) throw new Error('设备会话已失效');
    sources = createStandaloneSources({call, clock: now});
    chat = chatFactory({directory: connectionDirectory, now});
    board = await boardFactory({port: 0, localSession: true, online, browserUnavailable: !browser,
      directory, connectionDirectory, clock: now, ai: chat, sources,
      bridgeFactory: options => createStandaloneBridge({...options, call}),
      ordersFactory: options => createRemoteOrders({...options, call})});
    if (closing) throw new Error('设备会话已失效');
    try { await launch(board.url); }
    catch { warn('请在本机浏览器打开以下一次性地址，勿转发或分享。\n' + board.url); }
    if (closing) throw new Error('设备会话已失效');
    started.resolve();
    return {url: board.url, close};
  } catch (error) {
    started.resolve();
    await close();
    throw error;
  }
}

if (import.meta.main) {
  if (process.platform !== 'win32') process.umask(0o077);
  console.log('请保持本窗口运行，在专用 Chrome 或 Edge 登录本人的巨量账户。关闭程序会停止托管，已开启的广告仍会投放。');
  console.log('查看报表无需登录 ChatGPT。启用分析或托管时，请连接本人的 ChatGPT，相关投放数据将发送给 OpenAI 并使用本人的订阅额度。');
  try {
    useEnvironmentProxy();
    const client = await startClient({onRevoked() {
      console.error('设备授权已失效，请向管理员申请新激活码或个人邀请后重新启动。');
      process.exitCode = 1;
    }});
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])]) {
      process.once(signal, () => void client.close().catch(() => { process.exitCode = 1; }));
    }
  } catch (error) {
    if (error?.status === 401) console.error('邀请或设备授权已失效，请向管理员申请新激活码或个人邀请后重新启动。');
    else console.error('看板启动失败。请检查是否已启动、激活页面是否超时、安装包是否完整、本机目录权限和网络连接。');
    process.exitCode = 1;
  }
}
