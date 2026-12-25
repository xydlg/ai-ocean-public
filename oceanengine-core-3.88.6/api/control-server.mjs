import {once} from 'node:events';
import {chmod, lstat, unlink} from 'node:fs/promises';
import {createConnection} from 'node:net';
import {join} from 'node:path';
import {loadSourcePriority} from './control-sources.mjs';
import {createControlService} from './control.mjs';
import {openControlLedger} from './control-ledger.mjs';
import {loadRuntime} from './orgbravo-runtime.mjs';
import {parseBody, privateText} from './gateway.mjs';
import {requireApplication} from './applications.mjs';

export function serviceOptions(env) {
  const appId = requireApplication('orgbravo', env.OE_APP_ID);
  const enabled = env.OE_CONTROL_ENABLE === '1';
  const candidate = env.OE_CANDIDATE === '1';
  const project = env.OE_CONTROL_PROJECT === '1';
  const shadow = project && candidate;
  const directory = shadow ? '/run/oe-control-orgbravo-shadow' : '/run/oe-control-orgbravo';
  if (env.OE_TENANT !== 'orgbravo' || !['0', '1'].includes(env.OE_CONTROL_ENABLE) ||
      ![undefined, '0', '1'].includes(env.OE_CONTROL_PROJECT) || ![undefined, '0', '1'].includes(env.OE_CANDIDATE) ||
      env.RUNTIME_DIRECTORY !== directory || !shadow && env.STATE_DIRECTORY !== '/var/lib/oe-control-orgbravo' ||
      shadow && env.STATE_DIRECTORY || candidate && (enabled || !project && env.TMPDIR !== '/run')) {
    throw new Error('企业乙服务启动配置无效');
  }
  const ledgerPath = !candidate && (enabled || project) ? join(env.STATE_DIRECTORY, 'receipts.sqlite3') : undefined;
  const socketPath = candidate && !project ? join(directory, 'projection.sock') : undefined;
  return {appId, enabled, project, candidate, socketPath, ledgerPath};
}

export async function listenControlService(server, path) {
  const previous = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (previous) {
    if (!previous.isSocket() || previous.uid !== process.getuid()) throw new Error('套接字路径冲突');
    const socket = createConnection({path, signal: AbortSignal.timeout(1000)});
    try {
      await once(socket, 'connect');
      throw new Error('企业乙执行网关已在运行');
    } catch (error) {
      if (error.code !== 'ECONNREFUSED') throw error;
    } finally {
      socket.destroy();
    }
    const current = await lstat(path);
    if (current.dev !== previous.dev || current.ino !== previous.ino) throw new Error('套接字路径已变更');
    await unlink(path);
  }
  server.listen(path);
  await once(server, 'listening');
  try { await chmod(path, 0o660); }
  catch (error) { server.close(); throw error; }
}

async function start(env) {
  const {ledgerPath, ...options} = serviceOptions(env);
  const runtime = await loadRuntime(new URL('../orgbravo-runtime/', import.meta.url), {deployed: true});
  const policy = options.project ? undefined :
    parseBody(await privateText(join(env.CREDENTIALS_DIRECTORY, 'policy.json'), true, 512 * 1024));
  if (options.candidate && !options.project && (policy.controlAccountIds.length || policy.actions.length)) {
    throw new Error('候选权限必须为空');
  }
  const ledger = ledgerPath ? openControlLedger(ledgerPath) : undefined;
  const sourcePriority = options.project && await loadSourcePriority('orgbravo', env.CREDENTIALS_DIRECTORY);
  const server = createControlService({runtime, policy, ledger, sourcePriority, ...options});
  await listenControlService(server, join(env.RUNTIME_DIRECTORY, 'api.sock'));
  const stop = () => server.shutdown().then(() => ledger?.close());
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

if (import.meta.main) start(process.env).catch(() => {
  console.error('企业乙核心配置或依赖校验失败');
  process.exitCode = 1;
});
