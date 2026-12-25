import {lstatSync, realpathSync, writeSync} from 'node:fs';
import {request} from 'node:http';
import {isAbsolute, join, resolve} from 'node:path';

const failure = reason => ({state: 'error', reason});
const info = path => lstatSync(path, {throwIfNoEntry: false, bigint: true});

function configuration(home, readClientConfig) {
  if (!home || !isAbsolute(home) || home === '/' || realpathSync(home) !== home) throw new Error();
  const uid = BigInt(process.getuid());
  let directory = home;
  for (const name of ['', '.local', 'share', 'ai-ocean-public', '2.0']) {
    directory = join(directory, name);
    const entry = info(directory);
    if (!entry) return null;
    if (!entry.isDirectory() || entry.uid !== uid || (entry.mode & 0o022n) ||
        name === '2.0' && (entry.mode & 0o7777n) !== 0o700n) throw new Error();
  }
  const file = join(directory, 'client.json');
  const before = info(file);
  if (!before) return null;
  if (!before.isFile() || ![0o400n, 0o600n].includes(before.mode & 0o7777n)) throw new Error();
  const config = readClientConfig(file);
  const after = info(file);
  if (!config.token || before.dev !== after?.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs) {
    throw new Error();
  }
  return config;
}

async function configure(home, args) {
  if (!home || !isAbsolute(home) || realpathSync(home) !== home) return failure('import');
  const [flag, ...rest] = args;
  if (['--check-update', '--install', '--install-online', '--rollback'].includes(flag)) {
    try { return await update(flag, rest); }
    catch { return failure('upgrade'); }
  }
  const {deviceCommand} = await import('./orgbravo-import.mjs');
  if (!['--import', '--renew', '--bind-profile', '--unbind-profile', '--personal-gpt'].includes(flag)) {
    return failure('import');
  }
  const result = await deviceCommand([flag === '--import' ? '--config' : flag, ...rest]);
  return result.state === 'confirm' ? result : {state: 'imported'};
}

async function update(flag, args) {
  const current = resolve(import.meta.dirname, '../../../..');
  if (!current.endsWith('.app') || process.execPath !== join(current, 'Contents/Helpers/node')) return failure('upgrade');
  const {checkUpgrade, applyUpgrade, rollbackUpgrade} = await import('./orgbravo-upgrade.mjs');
  if (flag === '--install-online') {
    if (args.length !== 1) return failure('upgrade');
    const {installDownload} = await import('./orgbravo-online.mjs');
    return {state: 'updated', build: (await installDownload(current, process.env.HOME, args[0])).build};
  }
  if (flag === '--rollback') {
    if (args.length) return failure('upgrade');
    const record = await import('./orgbravo-online.mjs').catch(() => null);
    const {clientBuild} = await import('../src/orgbravo/client-config.mjs');
    const result = rollbackUpgrade({current});
    if (record) await record.skipBuild(process.env.HOME, clientBuild).catch(() => {});
    return {state: 'updated', build: result.build};
  }
  if (![1, 2].includes(args.length)) return failure('upgrade');
  const [candidate, sha256] = args;
  const options = {current, candidate, sha256};
  if (flag === '--check-update') {
    const result = checkUpgrade(options);
    return {state: 'available', build: result.available, sha256: result.sha256};
  }
  if (!sha256) return failure('upgrade');
  return {state: 'updated', build: applyUpgrade(options).build};
}

async function launch(home, menu) {
  const {readClientConfig, inspectClient, migrateStorage} = await import('../src/orgbravo/client-config.mjs');
  let config;
  try { config = configuration(home, readClientConfig); }
  catch { return failure('config'); }
  if (!config) return {state: 'import'};
  const {startClient} = await import('../src/orgbravo/client.mjs');
  try {
    const current = menu ? migrateStorage(config) : config;
    const client = await startClient(current);
    if (current !== config) {
      try {
        const {migrateInstalledDevice} = await import('./orgbravo-import.mjs');
        migrateInstalledDevice(config);
      } catch {
        await client.close();
        return failure('config');
      }
    }
    return {state: 'owner', url: client.url, close: client.close, client};
  } catch (error) {
    if (error.cause?.code !== 'EADDRINUSE') return failure('startup');
    const running = await inspectClient(config);
    if (!running) return failure('occupied');
    return running.url ? {state: 'shared', url: running.url} : failure('version');
  }
}

async function workspace(origin, port, domain, signal) {
  signal.throwIfAborted();
  const payload = JSON.stringify({domain, request: {action: domain === 'overview' ? 'read' : 'list'}});
  const response = await new Promise((resolve, reject) => {
    const outgoing = request({host: '127.0.0.1', port, path: '/api/workspace', agent: false, method: 'POST', signal,
      headers: {Origin: origin, 'X-Orgbravo': '2.0', 'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)}}, resolve);
    outgoing.once('error', reject);
    outgoing.end(payload);
  });
  try {
    if (response.socket.remoteAddress !== '127.0.0.1' || response.socket.remotePort !== port ||
        response.headers.location !== undefined) throw new Error();
    if ([401, 403].includes(response.statusCode)) return {issue: 'credential'};
    if (response.statusCode !== 200 || response.headersDistinct['content-type']?.length !== 1 ||
        response.headers['content-type'].split(';')[0] !== 'application/json' || response.headers['content-encoding']) {
      throw new Error();
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) throw new Error();
      chunks.push(chunk);
    }
    const value = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks, size)));
    if (value?.ok !== true || !Number.isSafeInteger(value.data?.asOf) || value.data.asOf <= 0) throw new Error();
    return {data: value.data};
  } finally { response.destroy(); }
}

export async function menuStatus(origin, stopped) {
  const summary = {issue: 'ok', pending: 0, unread: 0, risks: 0};
  const port = Number(/^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/u.exec(origin)?.[1]);
  if (!port || port > 65535 || origin !== 'http://127.0.0.1:' + port) return {...summary, issue: 'center'};
  const read = domain => workspace(origin, port, domain, AbortSignal.any([stopped, AbortSignal.timeout(16_000)]))
    .catch(() => ({issue: 'center'}));
  const {data, issue} = await read('overview');
  if (issue) return {...summary, issue};
  const {operator, admin, serviceIssue} = data;
  if (data.release !== '2.1' || typeof admin !== 'boolean' || !Array.isArray(operator?.viewIds) ||
      !['active', 'expired', 'suspended'].includes(operator.status)) return {...summary, issue: 'center'};
  if (operator.status !== 'active' || serviceIssue === 'expired') return {...summary, issue: 'credential'};
  if (serviceIssue) return {...summary, issue: 'center'};
  if (!admin) return summary;
  const visible = new Set(operator.viewIds);
  const maintenance = await read('maintenance');
  if (maintenance.issue === 'credential') return {...summary, issue: 'credential'};
  const safety = await read('safety');
  if (safety.issue === 'credential') return {...summary, issue: 'credential'};
  const notices = maintenance.data, events = safety.data;
  const allowed = events?.permissions?.adminAccountIds;
  if (Array.isArray(allowed) && !allowed.length) return summary;
  if (events && (!Array.isArray(allowed) || !allowed.every(id => visible.has(id)))) return {...summary, issue: 'center'};
  if (notices && !Object.hasOwn(notices, 'oceanExpiresAt')) return {...summary, issue: 'center'};
  if (Array.isArray(notices?.alerts) && notices.alerts.every(row => Array.isArray(row?.accountIds) &&
      row.accountIds.every(id => visible.has(id)) && typeof row.acknowledged === 'boolean')) {
    summary.unread = notices.alerts.filter(row => !row.acknowledged).length;
  } else summary.issue = 'center';
  if (Array.isArray(events?.pending) && events.pending.every(row => visible.has(row?.accountId)) &&
      Array.isArray(events.alerts) && events.alerts.every(row => visible.has(row?.accountId) && typeof row.code === 'string')) {
    summary.pending = events.pending.length;
    summary.risks = events.alerts.filter(row => row.code !== 'pending').length;
  } else summary.issue = 'center';
  if (Number.isSafeInteger(notices?.oceanExpiresAt) && notices.oceanExpiresAt <= Math.max(data.asOf, notices.asOf)) {
    summary.issue = 'credential';
  }
  return summary;
}

function waitForExit(menu, origin, client, onlineUpdates) {
  return new Promise(resolve => {
    const lifetime = new AbortController();
    const stop = () => {
      lifetime.abort();
      resolve();
    };
    for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(signal, stop);
    for (const event of ['end', 'error', 'close']) process.stdin.once(event, stop);
    let busy = false;
    const emit = event => {
      if (!lifetime.signal.aborted) writeSync(1, JSON.stringify(event) + '\n');
    };
    const updates = menu && onlineUpdates?.(client, emit, lifetime.signal);
    if (menu) process.stdin.on('data', async bytes => {
      if (lifetime.signal.aborted) return;
      const commands = bytes.toString('latin1');
      for (const command of commands) updates?.(command);
      if (busy || !commands.includes('?')) return;
      busy = true;
      try {
        const summary = await menuStatus(origin, lifetime.signal);
        emit(summary);
      } catch { stop(); }
      finally { busy = false; }
    });
    process.stdin.resume();
  });
}

async function main(home, args) {
  const menu = args.length === 1 && args[0] === '--menu';
  const launching = menu || !args.length;
  let result, monitor;
  try {
    if (launching && info(join(import.meta.dirname, 'orgbravo-update-key.mjs')) &&
        (menu || import.meta.dirname.endsWith('/Contents/Resources/Desktop/scripts'))) {
      monitor = await import('./orgbravo-online.mjs');
      if (typeof monitor.onlineUpdates !== 'function' || typeof monitor.installDownload !== 'function') throw new Error();
      const {buildPattern} = await import('./orgbravo-update-package.mjs');
      const {clientBuild} = await import('../src/orgbravo/client-config.mjs');
      const {updatePublicKey} = await import('./orgbravo-update-key.mjs');
      if (!updatePublicKey || !buildPattern.test(clientBuild)) monitor = null;
    }
    result = launching ? await launch(home, menu) : await configure(home, args);
  }
  catch { result = failure(args[0] === '--renew' ? 'renew' : launching ? 'startup' : 'import'); }
  const {close, client, ...reply} = result;
  try {
    const stopped = close && waitForExit(menu, reply.url, client, monitor?.onlineUpdates);
    writeSync(1, JSON.stringify(reply) + '\n');
    if (close) await stopped;
    return reply.state === 'error' ? 1 : 0;
  } finally {
    if (close) {
      process.stdin.destroy();
      await close();
    }
  }
}

if (import.meta.main) {
  process.umask(0o077);
  // 内置 SQLite 的实验性警告也不得写入握手通道。
  process.removeAllListeners('warning');
  process.exitCode = await main(process.env.HOME, process.argv.slice(2)).catch(() => 1);
}
