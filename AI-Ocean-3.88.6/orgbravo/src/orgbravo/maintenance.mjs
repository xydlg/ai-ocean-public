import {randomUUID} from 'node:crypto';
import {link, lstat, open, rename, unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {totalmem} from 'node:os';
import {PerformanceObserver} from 'node:perf_hooks';
import {transaction} from '../runtime/transaction.mjs';
import {dayMs, freshMs} from './center-store.mjs';
import {createBackups, privateFolder} from './maintenance-backup.mjs';
import {hasFields, isCollectionAccountList} from './server-config.mjs';

const minute = 60_000;
const MiB = 1024 ** 2;
const messages = {
  collection_stalled: ['critical', '采集数据超过五分钟未更新，请检查采集任务。'],
  api_failures: ['warning', '接口持续读取失败，请检查接口状态和授权。'],
  rate_limited: ['warning', '平台接口已限流，中心正在等待重试。'],
  order_abnormal: ['warning', '在播场次的订单数据不完整或已过期，请核对订单回执和主播归属。'],
  ocean_expiring: ['warning', '巨量引擎接口访问凭据将在一小时内到期，请检查自动续期状态。'],
  ocean_expired: ['critical', '巨量引擎接口访问凭据已到期，请检查自动续期和接口读取状态。'],
  disk_low: ['critical', '中心磁盘可用空间不足，请及时清理或扩容。'],
  memory_high: ['warning', '中心内存紧张，请检查进程占用。'],
  resources_failed: ['warning', '中心资源读数不可用，请检查数据目录。'],
  backup_failed: ['critical', '中心备份或校验失败，请检查私有目录和可用空间。'],
};
const error = (status, publicMessage) => Object.assign(new Error(publicMessage), {status, publicMessage});
const unavailable = () => error(503, '中心运行快照暂不可用，请稍后刷新。');
const denied = () => error(403, '当前设备没有此运行信息的访问权限。');
const recent = (time, at, age) => Number.isSafeInteger(time) && time >= 0 && time <= at && at - time < age;

function createAlerts(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS td_maintenance_alert (
    id TEXT PRIMARY KEY, code TEXT NOT NULL, scope TEXT NOT NULL, at INTEGER NOT NULL, lastAt INTEGER NOT NULL,
    acknowledgedAt INTEGER, acknowledgedBy TEXT, resolvedAt INTEGER
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS td_maintenance_active ON td_maintenance_alert(code,scope) WHERE resolvedAt IS NULL;
  CREATE INDEX IF NOT EXISTS td_maintenance_history ON td_maintenance_alert(resolvedAt) WHERE resolvedAt IS NOT NULL;`);
  const active = db.prepare('SELECT * FROM td_maintenance_alert WHERE resolvedAt IS NULL');
  const raise = db.prepare('INSERT INTO td_maintenance_alert(id,code,scope,at,lastAt) VALUES(?,?,?,?,?)');
  const touch = db.prepare('UPDATE td_maintenance_alert SET lastAt=? WHERE id=?');
  const resolve = db.prepare('UPDATE td_maintenance_alert SET resolvedAt=? WHERE id=?');
  const prune = db.prepare(`DELETE FROM td_maintenance_alert WHERE resolvedAt<? OR id IN
    (SELECT id FROM td_maintenance_alert WHERE resolvedAt IS NOT NULL ORDER BY resolvedAt DESC LIMIT -1 OFFSET 1000)`);
  const confirm = db.prepare(`UPDATE td_maintenance_alert SET acknowledgedAt=?,acknowledgedBy=?
    WHERE id=? AND acknowledgedAt IS NULL AND resolvedAt IS NULL`);
  const waiting = new Map();

  function update(at, applies, observations, otherAlerts) {
    const pending = new Map(), toResolve = [], toTouch = [];
    for (const [code, ids, delay] of observations) {
      const scope = JSON.stringify(ids);
      pending.set(code + scope, {code, scope, delay});
    }
    for (const [key, {code, scope}] of waiting) {
      if (applies(code, scope) && !pending.has(key)) waiting.delete(key);
    }
    for (const row of active.all()) {
      if (!applies(row.code, row.scope)) {
        if (otherAlerts && Object.hasOwn(messages, row.code)) otherAlerts.add(row.code);
        continue;
      }
      if (!pending.delete(row.code + row.scope)) toResolve.push(row.id);
      else if (at - row.lastAt >= minute) toTouch.push(row.id);
    }
    const toRaise = [];
    for (const [key, {code, scope, delay}] of pending) {
      const since = waiting.get(key)?.since;
      const first = since === undefined || since > at ? at : since;
      if (at - first >= delay) toRaise.push({key, code, scope});
      else waiting.set(key, {code, scope, since: first});
    }
    if (!toResolve.length && !toTouch.length && !toRaise.length) return;
    transaction(db, () => {
      for (const id of toResolve) resolve.run(at, id);
      for (const id of toTouch) touch.run(at, id);
      for (const {code, scope} of toRaise) raise.run(randomUUID(), code, scope, at, at);
      if (toResolve.length) prune.run(at - 30 * dayMs);
    });
    for (const {key} of toRaise) waiting.delete(key);
  }

  function list(admin, allowed) {
    const alerts = [];
    for (const {id, code, scope, at, lastAt, acknowledgedAt} of active.iterate()) {
      const accountIds = JSON.parse(scope);
      if (!admin && (!accountIds.length || !scopedCodes.has(code))) continue;
      if (!accountIds.every(id => allowed.has(id))) continue;
      const [level, message] = messages[code];
      alerts.push({id, code, level, message, at, lastAt, accountIds, acknowledged: acknowledgedAt !== null});
    }
    return alerts.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
  }

  return {update, list, acknowledge: (at, deviceId, id) => confirm.run(at, deviceId, id)};
}

const globalCodes = new Set(['api_failures', 'rate_limited', 'ocean_expiring', 'ocean_expired']);
const scopedCodes = new Set(['collection_stalled', 'order_abnormal']);
const resourceCodes = new Set(['disk_low', 'memory_high', 'resources_failed']);
const globalAlert = (code, scope) => globalCodes.has(code) || code === 'collection_stalled' && scope === '[]';
const scopedAlert = (code, scope) => scopedCodes.has(code) && scope !== '[]';
const resourceAlert = code => resourceCodes.has(code);
const backupAlert = code => code === 'backup_failed';

function observe(alerts, context, at) {
  const {health, accounts, rooms} = context;
  const failures = [];
  const expiry = context.oceanExpiresAt;
  const oceanExpiresAt = Number.isSafeInteger(expiry) && expiry > 0 && expiry <= 8_640_000_000_000_000 ? expiry : null;
  if (oceanExpiresAt !== null && oceanExpiresAt - at <= 60 * minute) {
    failures.push([oceanExpiresAt <= at ? 'ocean_expired' : 'ocean_expiring', [], 0]);
  }
  const limited = health.throttled || Object.values(health.collection ?? {}).some(row => row.throttled > 0);
  if (limited) failures.push(['rate_limited', [], 0]);
  if (health.collectorError || !health.directoryReady || health.directory?.retrying > 0 ||
      health.spi?.error || health.spi?.retrying > 0) failures.push(['api_failures', [], minute]);

  const ids = accounts?.map(row => row.accountId);
  const ready = health.directoryReady === true && !health.collectorError && Array.isArray(rooms) &&
    isCollectionAccountList(ids) && (health.directory?.accounts === undefined || health.directory.accounts === ids.length) &&
    (health.directoryAt === undefined || recent(health.directoryAt, at, freshMs));
  const overdue = health.collection?.rooms?.pending > 0;
  if (!ready || overdue) {
    const expired = Number.isSafeInteger(health.directoryAt) && at - health.directoryAt >= freshMs;
    failures.push(['collection_stalled', [], expired || overdue ? 0 : freshMs]);
  }
  const checking = health.directory?.checkingRoomIds;
  alerts.update(at, ready && !overdue && checking ? code => globalCodes.has(code) : globalAlert, failures);
  if (!ready) return null;

  const issues = [];
  const byId = new Map(accounts.map(row => [row.accountId, row]));
  for (const room of rooms) {
    if (room.status !== 'LIVING' || room.endedAt != null) continue;
    if (!isCollectionAccountList(room.accountIds) || !room.accountIds.length ||
        room.accountIds.some(id => !byId.has(id))) throw unavailable();
    const collecting = room.accountIds.filter(id => {
      const status = byId.get(id).collectionStatus;
      return status === undefined || status === 'live';
    });
    for (const id of collecting) {
      const row = byId.get(id);
      const reading = row.costAt ?? row.costQueriedAt;
      if (!recent(reading, at, freshMs)) issues.push(['collection_stalled', [id], reading == null ? freshMs : 0]);
    }
    if (!health.ordersEnabled || collecting.length !== room.accountIds.length) continue;
    const valid = room.ordersPartial !== true && Number.isSafeInteger(room.orderCount) && room.orderCount >= 0 &&
      recent(room.ordersAt, at, 10 * minute);
    if (!valid) issues.push(['order_abnormal', [...room.accountIds].sort(), room.ordersAt == null ? freshMs : 0]);
  }
  alerts.update(at, checking ? (code, scope) =>
    scopedAlert(code, scope) && !JSON.parse(scope).some(id => checking.has(id)) : scopedAlert, issues);
  return {at, ids: new Set(ids), directoryAt: health.directoryAt ?? at, oceanExpiresAt};
}

function trackGarbageCollection(signal) {
  let count = 0, total = 0, longest = 0;
  const observer = new PerformanceObserver(list => {
    for (const {duration} of list.getEntries()) {
      count++;
      total += duration;
      longest = Math.max(longest, duration);
    }
  });
  if (!signal.aborted) {
    observer.observe({entryTypes: ['gc']});
    signal.addEventListener('abort', () => observer.disconnect(), {once: true});
  }
  return () => {
    const values = {gcCount: count, gcPauseMs: Math.ceil(total), gcPauseMaxMs: Math.ceil(longest)};
    count = total = longest = 0;
    return values;
  };
}

async function sample(backups, alerts, at) {
  const {rss: memoryBytes, heapUsed, heapTotal, external, arrayBuffers} = process.memoryUsage();
  const {maxRSS, userCPUTime, systemCPUTime} = process.resourceUsage();
  const issues = [];
  let disk = {diskFreeBytes: null, diskWarningBytes: null, backupRequiredBytes: null};
  try {
    disk = await backups.space();
    if (disk.diskFreeBytes < disk.diskWarningBytes) issues.push(['disk_low', [], 0]);
  } catch {
    issues.push(['resources_failed', [], 0]);
  }
  const capacity = Math.min(totalmem(), process.constrainedMemory() || Infinity);
  if (memoryBytes >= Math.min(capacity * 0.8, 2048 * MiB)) issues.push(['memory_high', [], 0]);
  alerts.update(at, resourceAlert, issues);
  return {...disk, sampledAt: at, memoryBytes, peakMemoryBytes: maxRSS * 1024,
    heapUsedBytes: heapUsed, heapTotalBytes: heapTotal, externalBytes: external, arrayBufferBytes: arrayBuffers,
    cpuMs: Math.ceil((userCPUTime + systemCPUTime) / 1000)};
}

function healthPublisher(directory) {
  let prior;
  return async data => {
    const folder = privateFolder(directory);
    const path = join(folder, 'health-' + process.pid + '.json');
    const temp = join(folder, '.health-' + randomUUID());
    const file = await open(temp, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(data));
      const next = await file.stat();
      const current = prior && await lstat(path).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (current) {
        if (current.dev !== prior.dev || current.ino !== prior.ino || current.nlink !== 1) throw new Error();
        await rename(temp, path);
      } else {
        await link(temp, path);
      }
      prior = next;
    } finally {
      await file.close();
      await unlink(temp).catch(() => {});
    }
  };
}

export function createMaintenance({db, now, directory, signal, reportDirectory, healthIdentities, readStats, readResources}) {
  const lifetime = new AbortController();
  const stopped = AbortSignal.any([lifetime.signal, signal]);
  const alerts = createAlerts(db);
  const backups = createBackups({db, now, directory, signal: stopped});
  const takeGarbageCollection = trackGarbageCollection(stopped);
  const publish = reportDirectory && healthPublisher(reportDirectory);
  let snapshot, running, sampledAt, reportedRetryAt;
  let resources = {diskFreeBytes: null, memoryBytes: null};

  async function maintain(at, context) {
    const due = !recent(sampledAt, at, minute);
    if (due) {
      resources = {...await sample(backups, alerts, at), ...takeGarbageCollection(), ...readResources?.()};
      sampledAt = at;
    }
    if (stopped.aborted) return;
    await backups.run(at);
    if (stopped.aborted) return;
    const backup = backups.status();
    const codes = publish && (due || reportedRetryAt !== backup.retryAt) ? new Set() : null;
    alerts.update(now(), backupAlert, backup.error ? [['backup_failed', [], 0]] : [], codes);
    if (!codes) return;
    try {
      const {health, oceanExpiresAt, accounts} = context;
      if (context.paused) {
        for (const code of [...globalCodes,...scopedCodes]) codes.delete(code);
      }
      const selected = accounts.filter(row => row.collectionStatus === 'live' || row.collectionStatus === 'waiting').length;
      await publish({at, directoryAt: health.directoryAt, ready: !!snapshot && health.directoryReady && !health.collectorError,
        accounts: health.directory?.accounts ?? 0, selected, orders: health.ordersEnabled, oceanExpiresAt,
        backupAt: backup.at, backupFailed: !!backup.error, backupStage: backup.stage, backupRetryAt: backup.retryAt,
        diskFreeBytes: resources.diskFreeBytes, diskWarningBytes: resources.diskWarningBytes,
        backupRequiredBytes: resources.backupRequiredBytes,
        alerts: [...codes], ...healthIdentities()});
      reportedRetryAt = backup.retryAt;
    } catch {
      console.warn('中心运行摘要写入失败，请检查私有运行目录。');
    }
  }

  function tick(context) {
    if (stopped.aborted) return Promise.resolve();
    const at = now();
    try {
      snapshot = context.paused ? null : observe(alerts, context, at);
    } catch {
      snapshot = null;
    }
    running ??= maintain(at, context).catch(() => { snapshot = null; }).finally(() => { running = null; });
    return running;
  }

  function dispatch({admin, deviceId, allowedIds, business, request}) {
    const at = now();
    if (stopped.aborted || !snapshot || !recent(snapshot.directoryAt, at, freshMs)) throw unavailable();
    if (!isCollectionAccountList(allowedIds) || typeof deviceId !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(deviceId)) throw denied();
    const scope = business ?? snapshot.ids;
    const allowed = new Set(allowedIds.filter(id => scope.has(id)));
    if (!allowed.size && !business || admin === true && allowed.size !== scope.size) throw denied();
    const ack = request?.action === 'ack';
    if (!hasFields(request, ack ? ['action', 'id'] : ['action'], []) ||
        (ack ? typeof request.id !== 'string' || !/^[a-f0-9-]{36}$/u.test(request.id) : request.action !== 'list')) {
      throw error(400, '请核对告警操作和编号。');
    }
    if (ack && admin !== true) throw denied();
    const rows = alerts.list(admin === true, allowed.intersection(snapshot.ids));
    if (ack) {
      const row = rows.find(row => row.id === request.id);
      if (!row) throw error(409, '告警已恢复或编号已变化，请刷新后核对。');
      alerts.acknowledge(at, deviceId, row.id);
      row.acknowledged = true;
    }
    const data = {asOf: snapshot.at, alerts: rows};
    if (admin === true) {
      data.backup = backups.status();
      data.resources = {...resources};
      for (const row of rows) {
        if (row.code === 'backup_failed' && data.backup.error) row.message = data.backup.error;
        if (row.code === 'disk_low' && resources.diskWarningBytes) {
          row.message = '中心磁盘可用空间不足，双中心备份及日志写入建议预留 ' +
            Math.ceil(resources.diskWarningBytes / MiB) + ' MiB，当前可用 ' + Math.floor(resources.diskFreeBytes / MiB) + ' MiB。';
        }
      }
      data.oceanExpiresAt = snapshot.oceanExpiresAt;
      if (readStats) data.oceanReads = readStats();
    }
    return data;
  }

  async function close() {
    lifetime.abort();
    await running;
  }

  return {tick, dispatch, close};
}
