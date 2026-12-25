import {statSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';

function classify(scope) {
  let data;
  try { data = JSON.parse(scope); }
  catch { return 'unknown'; }
  if (!Array.isArray(data?.targets) || !data.targets.length) return 'unknown';
  if (!Object.hasOwn(data, 'roomLeaseId')) return 'single';
  return typeof data.roomLeaseId === 'string' && /^[1-9]\d{0,31}$/u.test(data.roomLeaseId) ? 'room' : 'unknown';
}

export function managedUsage(db) {
  const leases = {single: 0, room: 0, unknown: 0};
  const devices = new Set(), single = new Set(), room = new Set();
  let first = Infinity, last = -Infinity;
  for (const row of db.prepare('SELECT deviceId, renewedAt, scope FROM td_managed_lease').iterate()) {
    const kind = classify(row.scope);
    leases[kind]++;
    devices.add(row.deviceId);
    if (kind === 'single') single.add(row.deviceId);
    if (kind === 'room') room.add(row.deviceId);
    first = Math.min(first, row.renewedAt);
    last = Math.max(last, row.renewedAt);
  }
  const total = leases.single + leases.room + leases.unknown;
  return {
    scope: '仅统计库内留存的托管对象租约。单户入口可供多个客户端版本使用，不能据此认定安装版本或平台执行结果。',
    clientVersionUsage: null,
    renewedAt: total ? {first, last} : null,
    leases: {total, ...leases, singleShare: total && !leases.unknown ? leases.single / total : null},
    devices: {total: devices.size, single: single.size, room: room.size, both: single.intersection(room).size},
  };
}

if (import.meta.main) {
  const file = process.argv[2];
  try {
    if (process.argv.length !== 3 || !statSync(file).isFile()) throw new TypeError();
    const db = new DatabaseSync(file, {readOnly: true});
    try {
      db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF');
      console.log(JSON.stringify(managedUsage(db), null, 2));
    } finally { db.close(); }
  } catch {
    console.error('请指定一份可只读打开并含有托管租约表的中心数据库备份。');
    process.exitCode = 1;
  }
}
