import {once} from 'node:events';
import {chmodSync, unlinkSync} from 'node:fs';
import {createRequire} from 'node:module';
import {createServer} from 'node:net';
import {isAbsolute} from 'node:path';
import {secureServer} from '../../../src/runtime/local-channel.mjs';
import {channel, standalone, checkEnvironment, offline, privateSocket, receive, send, socketPath} from './ipc.mjs';
import {createDirectory, reserveProfile} from './workspaces.mjs';

function serve(dispatch, clients, profileId) {
  const connected = socket => {
    const controller = new AbortController(), current = new Set();
    let ready = false;
    clients.add(socket);
    socket.setTimeout(60_000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      clients.delete(socket);
      controller.abort();
    });
    receive(socket, packet => {
      const id = packet?.id;
      if (!Number.isSafeInteger(id) || current.has(id) || current.size >= 32) return socket.destroy();
      current.add(id);
      const reply = body => {
        current.delete(id);
        if (socket.destroyed) return;
        try { send(socket, {id, ...body}); }
        catch { socket.destroy(); }
      };
      if (!ready) {
        if (packet.op !== 'hello' || packet.version !== 1 || packet.offline !== offline ||
            (packet.profileId !== undefined && packet.profileId !== profileId)) {
          reply({error:{code:'EGO_ROOM_PROFILE_MISMATCH', message:'专用浏览器模式或配置与 worker 不符。'}});
          return socket.end();
        }
        ready = true;
        return reply({value:true});
      }
      dispatch(packet, controller.signal).then(value => reply({value}), error =>
        reply({error:{code:error.code ?? 'EGO_OPERATION_FAILED', message:error.message}}));
    });
  };
  const server = standalone ? secureServer(channel,connected) : createServer(connected);
  server.maxConnections = 64;
  return server;
}

async function run([command, id, ...extra]) {
  checkEnvironment();
  if (!['serve','login','list-lost','acknowledge-lost'].includes(command) || extra.length ||
      (command === 'acknowledge-lost' ? !/^[1-9]\d*$/u.test(id) || !Number.isSafeInteger(Number(id)) : id !== undefined)) {
    throw new Error('用法 node service.mjs serve | login | list-lost | acknowledge-lost <spaceId>');
  }
  if (standalone && (command !== 'serve' || !process.connected)) throw new Error('请从本机软件启动浏览器。');
  if (process.platform !== 'win32') process.umask(0o077);
  const state = reserveProfile();
  const clients = new Set();
  let context, server, dispatch;
  try {
    if (command === 'list-lost') {
      console.log(JSON.stringify(state.db.prepare('SELECT id,name FROM spaces ORDER BY id').all()));
      return;
    }
    if (command === 'acknowledge-lost') {
      const result = state.db.prepare('DELETE FROM spaces WHERE id=?').run(Number(id));
      if (result.changes !== 1) throw new Error('未找到待核实的工作区编号。');
      return;
    }
    const login = command === 'login';
    if (login && offline) throw new Error('离线测试禁止登录。');
    const modulePath = process.env.AI_OCEAN_BROWSER_PLAYWRIGHT || (standalone ? 'playwright-core' : '/opt/ai-ocean-center/browser-runtime/node_modules/playwright');
    const executable = process.env.AI_OCEAN_BROWSER_EXECUTABLE;
    if ((!(standalone && modulePath === 'playwright-core') && !isAbsolute(modulePath)) || (executable !== undefined && !isAbsolute(executable))) throw new Error('请指定运行依赖的绝对路径。');
    const {chromium} = createRequire(import.meta.url)(modulePath);
    const timeout = Number(process.env.AI_OCEAN_BROWSER_TIMEOUT_MS ?? 35_000);
    if (!Number.isSafeInteger(timeout) || timeout < 500 || timeout > 55_000) throw new Error('单次操作时限应为 500 至 55000 毫秒。');
    if (!standalone && privateSocket({optional:true})) unlinkSync(socketPath);
    const browserEnv = {...process.env};
    for (const key of Object.keys(browserEnv)) if (/^(AI_OCEAN_|NODE_CHANNEL_)/u.test(key)) delete browserEnv[key];
    const stopped = new Promise(resolve => {
      process.once('SIGTERM', () => resolve('stop'));
      process.once('SIGINT', () => resolve('stop'));
      if (standalone) {
        process.once('disconnect', () => resolve('stop'));
        if (!process.connected) resolve('stop');
      }
    });
    context = await chromium.launchPersistentContext(state.profile, {
      executablePath:executable ?? chromium.executablePath(), headless:standalone ? offline && process.platform === 'linux' : !login, chromiumSandbox:true,
      ...(standalone && {env:browserEnv}),
      handleSIGINT:false, handleSIGTERM:false,
      viewport:{width:1600, height:1000}, locale:'zh-CN', timezoneId:'Asia/Shanghai', acceptDownloads:false,
      ...(offline && {offline:true, serviceWorkers:'block', args:['--host-resolver-rules=MAP * ~NOTFOUND']}),
    });
    if (offline) await context.route('**/*', route => route.abort('blockedbyclient'));
    context.setDefaultTimeout(15_000);
    context.setDefaultNavigationTimeout(30_000);
    const closed = Promise.race([stopped, new Promise(resolve => context.once('close', () => resolve('browser')))]);
    if (!login) {
      dispatch = createDirectory(state, context, timeout);
      server = serve(dispatch, clients, state.profileId);
      server.listen(socketPath);
      await once(server, 'listening');
      if (process.platform !== 'win32') chmodSync(socketPath, 0o600);
      if (standalone) {
        if (!offline) {
          // Keep the login tab available for manual retry on a transient network failure.
          void context.pages()[0].goto('https://ad.oceanengine.com/',{waitUntil:'domcontentloaded'}).catch(() => {});
        }
        if (process.connected) process.send('ready');
      } else {
        privateSocket();
        console.log('AI_OCEAN_BROWSER_READY');
      }
    } else console.log('请由管理者在当前独立窗口完成登录。完成后关闭窗口或按 Ctrl+C。');
    if (await closed === 'browser' && !login) throw new Error('专用 Chromium 已退出，原工作区待核实。');
    if (standalone) {
      server.close();
      if (!clients.size) await dispatch.retireIdle();
    }
  } finally {
    if (server?.listening) server.close();
    for (const socket of clients) socket.destroy();
    try { await context?.close(); } finally { state.db.close(); }
  }
}

run(process.argv.slice(2)).catch(error => {
  // Avoid forwarding Playwright call logs, launch arguments or page contents.
  console.error(error.errcode === 5 ? '专用浏览器目录正被其他进程使用。' : error.message.split('\n')[0]);
  process.exitCode = 1;
}).finally(() => { if (standalone && process.connected) process.disconnect(); });
