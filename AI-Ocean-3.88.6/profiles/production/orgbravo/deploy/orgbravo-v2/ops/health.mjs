import {execFileSync} from 'node:child_process';
import {constants} from 'node:fs';
import {lstat, open, realpath} from 'node:fs/promises';
import {get} from 'node:http';
import {get as secureGet} from 'node:https';
import {join} from 'node:path';

const minute = 60_000;
const statusDirectory = '/var/lib/ai-ocean-orgbravo-v2-backup-status';
const checkLimit = 95 * minute;
const alerts = new Set(['collection_stalled', 'api_failures', 'rate_limited', 'order_abnormal',
  'ocean_expiring', 'ocean_expired', 'disk_low', 'memory_high', 'resources_failed']);
const number = value => Number.isSafeInteger(value) && value >= 0;

async function readRecord(directory, name, owner, directoryMode, mode) {
  const folder = await lstat(directory);
  if (!folder.isDirectory() || folder.uid !== owner || (folder.mode & 0o7777) !== directoryMode ||
      await realpath(directory) !== directory) throw new Error();
  const path = join(directory, name);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== owner ||
        (stat.mode & 0o7777) !== mode || !stat.size || stat.size > 2048) throw new Error();
    const {buffer, bytesRead} = await file.read(Buffer.alloc(2049), 0, 2049, 0);
    if (bytesRead !== stat.size) throw new Error();
    return JSON.parse(buffer.toString('utf8', 0, bytesRead));
  } finally {
    await file.close();
  }
}

async function readReport(pid, directory) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error();
  const report = await readRecord(directory, 'health-' + pid + '.json', process.getuid(), 0o700, 0o600);
  if (![report.at, report.configured, report.accounts, report.selected, report.devices, report.administrators, report.scopeErrors].every(number) ||
      ![report.directoryAt, report.backupAt, report.oceanExpiresAt, report.diskFreeBytes].every(v => v === null || number(v)) ||
      ![report.ready, report.orders, report.adminRequired, report.backupFailed].every(v => typeof v === 'boolean') ||
      !Array.isArray(report.alerts) || report.alerts.some(code => !alerts.has(code))) throw new Error();
  return report;
}

export async function encryptedBackup(directory, owner, backupAt, now, starting) {
  try {
    const {snapshotAt, publishedAt, checkedAt} = await readRecord(directory, 'last-success.json', owner, 0o755, 0o644);
    if (![snapshotAt, publishedAt, checkedAt].every(number) || !snapshotAt ||
        snapshotAt > publishedAt || publishedAt > checkedAt || checkedAt > now) throw new Error();
    const pending = backupAt !== snapshotAt;
    const stale = !backupAt || backupAt > now || now - checkedAt >= checkLimit ||
      now - snapshotAt >= 370 * minute + checkLimit || backupAt > snapshotAt && now - backupAt >= checkLimit ||
      backupAt < snapshotAt && now - snapshotAt >= 5 * minute;
    return {status: stale ? 'stale' : pending ? 'pending' : 'covered', snapshotAt, publishedAt, checkedAt};
  } catch (error) {
    return {status: error.code === 'ENOENT' ? starting ? 'initializing' : 'missing' : 'invalid'};
  }
}

const gatewayName = 'center.example.invalid';

export function checkEndpoint(port, gateway) {
  const request = gateway ? secureGet : get;
  const options = gateway ? {path: '/orgbravo/v2/api/state', servername: gatewayName, headers: {Host: gatewayName},
    rejectUnauthorized: true} : {path: '/api/state'};
  return new Promise(resolve => {
    const probe = request({host: '127.0.0.1', port, agent: false, ...options, signal: AbortSignal.timeout(2500)}, res => {
      const ok = res.statusCode === 401 && res.headers['www-authenticate'] === 'Bearer realm="orgbravo-v2"' &&
        res.headers['cache-control'] === 'no-store';
      const expires = gateway && Date.parse(res.socket.getPeerCertificate()?.valid_to);
      resolve({ok, certificateDays: expires ? Math.floor((expires - Date.now()) / 86400000) : null});
      res.destroy();
    });
    probe.on('error', () => resolve({ok: false, certificateDays: null}));
  });
}

function serviceStatus() {
  const units = ['ai-ocean-orgbravo-v2.service', 'ai-ocean-orgbravo-v2-backup.timer', 'ai-ocean-orgbravo-v2-backup.service',
    'oe-control-orgbravo.service'];
  const result = execFileSync('/usr/bin/systemctl', ['show', '--no-pager',
    '--property=Id,ActiveState,MainPID,Result,ActiveEnterTimestampMonotonic,ExecMainExitTimestampMonotonic',
    ...units], {encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore']});
  const entries = result.trim().split(/\n\n+/u).map(block =>
    Object.fromEntries(block.split('\n').map(row => row.split('='))));
  const services = new Map(entries.map(entry => [entry.Id, entry]));
  const center = services.get(units[0]);
  const main = Number(center?.MainPID);
  if (!main || center.ActiveState !== 'active') throw new Error();
  const failed = units.slice(1).filter(name => {
    const entry = services.get(name);
    if (name === 'oe-control-orgbravo.service') {
      return entry?.ActiveState !== 'active' || !Number(entry.MainPID) || entry.Result !== 'success';
    }
    return name.endsWith('.service') ? entry?.Result !== 'success' : entry?.ActiveState !== 'active';
  });
  const timer = services.get(units[1]), backup = services.get(units[2]);
  const elapsed = Number(process.hrtime.bigint() / 1000n) - Number(timer?.ActiveEnterTimestampMonotonic);
  const starting = timer?.ActiveState === 'active' && backup?.Result === 'success' &&
    !Number(backup.ExecMainExitTimestampMonotonic) && elapsed >= 0 &&
    elapsed < (backup.ActiveState === 'activating' ? 37 : 7) * minute * 1000;
  return {main, failed, starting};
}

async function gatewayReady(version) {
  if (typeof version !== 'string' || !/^[a-f0-9]{64}$/u.test(version)) return false;
  try {
    const response = await new Promise((resolve,reject) => {
      get({socketPath:'/run/oe-control-orgbravo/api.sock',path:'/status',agent:false,
        headers:{'X-Policy-Version':version},signal:AbortSignal.timeout(2000)},resolve).once('error',reject);
    });
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > 256 * 1024) return false;
      chunks.push(chunk);
    }
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return response.statusCode === 200 && response.complete && value.data?.ready === true && value.expiresAt > Date.now();
  } catch { return false; }
}

export async function inspect(pid, directory, port, starting = false) {
  const report = await readReport(pid, directory);
  const [local, edge] = await Promise.all([checkEndpoint(port, false), checkEndpoint(443, true)]);
  const now = Date.now();
  const problems = new Set(report.alerts);
  const stale = (at, limit) => !at || at > now || now - at >= limit * minute;
  if (!local.ok) problems.add('local_api');
  if (!edge.ok || edge.certificateDays === null) problems.add('https_gateway');
  else if (edge.certificateDays < 21) problems.add('tls_expiring');
  if (stale(report.at, 5)) problems.add('stale_report');
  if (!report.policyCurrent || !/^[0-9a-f]{64}$/u.test(report.policyVersion)) problems.add('policy_version');
  if (!report.paused && (!report.ready || stale(report.directoryAt, 5))) problems.add('directory');
  if (!report.paused && (!report.accounts || report.accounts !== report.configured)) problems.add('accounts');
  if (report.scopeErrors) problems.add('identity_scope');
  if (!report.devices || report.adminRequired && !report.administrators) problems.add('device_access');
  if (!report.paused) {
    if (!report.orders) problems.add('orders_disabled');
    if (!report.oceanExpiresAt) problems.add('authorization_unknown');
    else if (report.oceanExpiresAt <= now) problems.add('ocean_expired');
    else if (report.oceanExpiresAt <= now + 60 * minute) problems.add('ocean_expiring');
    if (!await gatewayReady(report.policyVersion)) problems.add('core_status');
  }
  if (report.backupFailed || stale(report.backupAt, 370)) problems.add('backup');
  const encrypted = await encryptedBackup(statusDirectory, 0, report.backupAt, now, starting);
  if (['missing', 'stale', 'invalid'].includes(encrypted.status)) problems.add('encrypted_backup_' + encrypted.status);
  if (report.diskFreeBytes === null || report.diskFreeBytes < 512 * 1024 ** 2) problems.add('disk_low');
  const age = at => at ? Math.floor((now - at) / 1000) : null;
  return {ok: !problems.size && encrypted.status !== 'initializing', encryptedBackup: encrypted,
    problems: [...problems], anonymous401: local.ok, gateway401: edge.ok,
    certificateDays: edge.certificateDays, reportAgeSec: age(report.at),
    directoryAgeSec: age(report.directoryAt), accounts: report.accounts, configured: report.configured,
    paused: report.paused, selected: report.selected, devices: report.devices, admins: report.administrators,
    grantMinutes: report.oceanExpiresAt ? Math.floor((report.oceanExpiresAt - now) / minute) : null,
    backupAgeSec: age(report.backupAt), backupFailed: report.backupFailed,
    freeMiB: report.diskFreeBytes === null ? null : Math.floor(report.diskFreeBytes / 1024 ** 2)};
}

if (import.meta.main) {
  let failure = 'service_inactive';
  try {
    const {main, failed, starting} = serviceStatus();
    failure = 'report_missing_or_invalid';
    const result = await inspect(main, '/run/ai-ocean-orgbravo-v2', 4338, starting);
    if (failed.length) {
      result.ok = false;
      result.problems.push(...failed);
    }
    console.log(JSON.stringify(result));
    process.exitCode = result.problems.length ? 1 : 0;
  } catch {
    console.error(JSON.stringify({ok: false, problems: [failure]}));
    process.exitCode = 2;
  }
}
