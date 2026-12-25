import {createHash} from 'node:crypto';
import {transaction} from '../runtime/transaction.mjs';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {dayMs} from './center-store.mjs';
import {operationLogIdentity} from './ocean-logs.mjs';
import {isAccountId, isAccountList} from './server-config.mjs';

const systemOperator = /^(?:系统|系统操作|系统自动|平台系统|自动规则|系统审核|巨量引擎系统|SYSTEM|SYSTEM_AUTO)$/iu;
export const isApiOperator = value => /^(?:(?:OPEN|MARKETING)[_ -]?)?API$/iu.test(value);

function origin(operator) {
  if (!operator || /^(?:-|—|未知|匿名|null|unknown)$/iu.test(operator)) return 'unknown';
  return systemOperator.test(operator) || isApiOperator(operator) ? 'automatic' : 'operator';
}

// 旧记录只有 [对象, 抖音号]。新增第三项用于核实对象类型，不为旧日志推断版别。
function rememberOwner(owners, id, owner, type) {
  const known = owners.get(id);
  if (!known) {
    owners.set(id, [id, owner, type]);
    return true;
  }
  let changed = false;
  if (known[1] && known[1] !== owner) { known[1] = null; changed = true; }
  if (known[2] && known[2] !== type) { known[2] = null; changed = true; }
  return changed;
}

function objectOwners(detail, accountId) {
  const owners = new Map();
  const belongs = row => row && !row.demo && (row.company === undefined || row.company === 'orgbravo') &&
    (row.accountId === undefined || row.accountId === accountId);
  if (!belongs(detail)) return owners;
  function add(id, owner, type) {
    if (!isAccountId(id) || owner === undefined) return;
    rememberOwner(owners, id, owner, type);
  }
  for (const kind of ['standard', 'marketing']) {
    for (const row of detail?.[kind] ?? []) {
      if (!belongs(row)) continue;
      add(row.id, row.awemeId ?? undefined, kind);
      add(row.projectId, row.awemeId ?? undefined, kind === 'standard' ? kind : 'marketingProject');
    }
  }
  for (const kind of ['tasks', 'materials']) {
    for (const row of detail?.[kind] ?? []) {
      if (!belongs(row)) continue;
      const parent = owners.get(row.adId ?? row.projectId)?.[1];
      const conflict = parent === null || row.awemeId && parent && parent !== row.awemeId;
      add(row.id, conflict ? null : row.awemeId ?? parent, kind === 'tasks' ? 'task' : 'material');
    }
  }
  return owners;
}

function fingerprint(fields) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

function contentFingerprint(accountId, {at, operator, title, objectId, objectType, objectName, changes}) {
  return fingerprint([accountId, at, operator, title, objectId, objectType, objectName, changes]);
}

function classify(rows, accountId, room, owners, seen) {
  const records = [];
  for (const row of rows) {
    const {at, operator, title, objectId, objectType, objectName, changes} = row;
    const owner = owners.get(objectId);
    if (at < room.startedAt || room.endedAt !== null && at >= room.endedAt) continue;
    const identity = operationLogIdentity(row);
    const key = identity ? fingerprint([accountId, at, identity.id]) : contentFingerprint(accountId, row);
    const index = seen.get(key) ?? 0;
    seen.set(key, index + 1);
    const record = {id: 'ocean-' + key + '-' + index, accountId, at, operator, title, objectId,
      objectType, objectName, changes, source: origin(operator), scope: owner ? 'room' : 'account'};
    records.push({record, resolved: identity?.resolved === true, foreign: owner && owner !== room.awemeId});
  }
  return records;
}

// 旧库中没有详情编号的日志用全文作指纹，同文的多次操作仍须分别展示。
function uniqueDetails(rows) {
  if (rows.every(row => row.id.endsWith('-0'))) return rows;
  const seen = new Set();
  return rows.filter(row => {
    const key = row.id.slice(6, 70);
    const content = contentFingerprint(row.accountId, row);
    if (key === content) return true;
    const identity = key + content;
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

function materialParts(change) {
  const prefix = /^(?:新增|修改|删除) [^:：【】]{1,64}[:：] */u.exec(change)?.[0];
  if (!prefix) return;
  const block = /【素材id[:：] *([1-9]\d{0,19})(?: [^:：【】]+)?】 */iyu;
  block.lastIndex = prefix.length;
  const parts = new Map();
  while (block.lastIndex < change.length) {
    const match = block.exec(change);
    if (!match || parts.has(match[1]) || parts.size >= 128) return;
    parts.set(match[1], prefix + match[0].trimEnd());
  }
  if (parts.size) return parts;
}

function mergeMaterialChanges(rows, eligible) {
  const pairs = new Map();
  const batches = [];
  for (const row of rows) {
    if (row.source !== 'operator' || !row.objectId || !['修改', '新增', '删除'].includes(row.title) ||
        row.changes.length !== 1 || !['单元', '素材'].includes(row.objectType)) continue;
    const parts = materialParts(row.changes[0]);
    if (!parts) continue;
    const batch = [];
    for (const [id, change] of parts) {
      const key = JSON.stringify([row.operator, id]);
      const pair = pairs.get(key) ?? {units: 0, materials: []};
      pairs.set(key, pair);
      if (row.objectType === '素材') pair.materials.push(row);
      else {
        pair.units++;
        batch.push({pair, id, change});
      }
    }
    if (batch.length) batches.push({unit: row, batch});
  }
  const duplicates = new Set();
  for (const {unit, batch} of batches) {
    const complete = batch.every(({pair, id, change}) => {
      const [material] = pair.materials;
      return pair.units === 1 && pair.materials.length === 1 && unit.objectId !== id &&
        material.objectId === id && unit.title === material.title && change === material.changes[0] &&
        (unit.scope === 'room' || material.scope === 'account');
    });
    if (complete) for (const {pair} of batch) duplicates.add(pair.materials[0]);
  }
  if (!duplicates.size || !eligible(rows[0].at)) return rows;
  return rows.filter(row => !duplicates.has(row));
}

const linkedTask = /^修改定向调控任务[（(]系统联动修改[）)][:：] *([1-9]\d{0,19})(?:\(.*\)|（.*）)?$/u;
const editedTask = /^修改(?:定向)?调控任务[:：] *([1-9]\d{0,19})(?:\([^()（）]*\)|（[^()（）]*）)?$/u;
const createdTask = /^(?:新建|创建|新增)定向(?:调控|溢价)任务(?:[:：] *([1-9]\d{0,19})(?:\([^()（）]*\)|（[^()（）]*）)?)?$/u;
export const mergedTasks = Symbol('mergedTasks');
export const taskReference = Symbol('taskReference');

function compatibleTask(id, row, room, owners, types) {
  return id !== row.objectId && (!owners.has(id) || owners.get(id) === room.awemeId) &&
    (types.get(id) === undefined || types.get(id) === 'task');
}

function projectTask(row, room, owners, types) {
  if (row.scope !== 'room' || row.objectType !== '项目' ||
      row.ownerType !== undefined && row.ownerType !== 'standard') return;
  if (row.ownerType === 'standard') {
    const created = createdTask.exec(row.title);
    const ref = created ?? linkedTask.exec(row.title);
    if (ref && (!ref[1] || compatibleTask(ref[1], row, room, owners, types))) {
      Object.defineProperty(row, taskReference, {value: {type: created ? 'created' : 'linked', id: ref[1]}});
    }
  }
  if (/系统联动/u.test(row.title)) return;
  const id = editedTask.exec(row.title)?.[1];
  if (!id || !compatibleTask(id, row, room, owners, types)) return;
  return {id, confirmed: row.ownerType === 'standard' && types.get(id) === 'task'};
}

function mergeProjectChanges(rows, primaryOnly) {
  const projects = new Map();
  for (const row of rows) {
    if (row.objectType !== '项目' || !row.objectId ||
        row.source !== 'operator' && !(primaryOnly && isApiOperator(row.operator))) continue;
    const taskId = linkedTask.exec(row.title)?.[1];
    if (!taskId && row.title !== '修改') continue;
    const key = JSON.stringify([row.operator, row.objectId, row.scope]);
    const group = projects.get(key) ?? {edits: [], tasks: [], ids: new Set()};
    projects.set(key, group);
    if (taskId) {
      group.tasks.push(row);
      group.ids.add(taskId);
    } else group.edits.push(row);
  }
  const merged = new Map();
  for (const {edits, tasks, ids} of projects.values()) {
    if (edits.length !== 1 || !tasks.length || tasks.length !== ids.size) continue;
    const [edit] = edits;
    if (!edit.changes.length || tasks.some(task => !task.changes.length)) continue;
    const changes = [...edit.changes, ...tasks.flatMap(task => [task.title, ...task.changes])];
    if (changes.length > 128) continue;
    if (primaryOnly) Object.defineProperty(edit, mergedTasks, {value: tasks});
    merged.set(edit, primaryOnly ? edit : {...edit, title: '修改（联动 ' + tasks.length + ' 个任务）', changes});
    for (const task of tasks) merged.set(task, null);
  }
  if (!merged.size) return rows;
  return rows.map(row => merged.has(row) ? merged.get(row) : row).filter(Boolean);
}

function mergeSecond(rows, eligible, primaryOnly) {
  if (rows.length < 2) return rows;
  return mergeProjectChanges(mergeMaterialChanges(uniqueDetails(rows), eligible), primaryOnly);
}

function* linkedRecords(records, owners, room, uniqueRoom, primaryOnly) {
  let exclusive;
  function eligible(at) {
    exclusive ??= [...owners.values()].every(owner => owner === room.awemeId);
    return exclusive && uniqueRoom(at);
  }
  const group = [];
  for (const row of records) {
    if (group.length && group[0].at !== row.at) {
      yield* mergeSecond(group, eligible, primaryOnly);
      group.length = 0;
    }
    group.push(row);
  }
  yield* mergeSecond(group, eligible, primaryOnly);
}

export function platformRecords(rows, accountId, room, detail) {
  const owners = new Map(objectOwners(detail, accountId).values());
  const records = classify(rows, accountId, room, owners, new Map()).filter(item => !item.foreign)
    .map(item => item.record).sort((a, b) => b.at - a.at);
  return [...linkedRecords(records, owners, room, () => true, false)];
}

export function activityKey(room, accountId) {
  return JSON.stringify([accountId, room.roomId, room.startedAt, room.anchorId, room.awemeId]);
}

const maxStored = 8 * 1024 * 1024;
const maxObjects = 50_000;

export function createActivityReader(db) {
  const overlap = db.prepare('SELECT 1 FROM td_activity_session WHERE accountId=? AND id<>? ' +
    'AND startedAt<=? AND (endedAt IS NULL OR endedAt>?) LIMIT 1');
  const blocked = db.prepare('SELECT max(deniedUntil) untilAt FROM td_activity_session WHERE accountId=?');
  const records = db.prepare(`SELECT id,at,value FROM td_activity_record WHERE session=? AND at>=? AND at<=?
    ORDER BY at DESC,rowid`);

  function* storedRows(saved, room, accountId, through, owners, types) {
    for (const {id, at, value} of records.iterate(saved.id, room.startedAt, Math.min(through, (room.endedAt ?? Infinity) - 1))) {
      const row = JSON.parse(value);
      if (row.accountId !== accountId || row.id !== id || row.at !== at || row.source !== origin(row.operator)) {
        throw new Error('已存日志与场次不符');
      }
      const owner = owners.get(row.objectId);
      if (owner && owner !== room.awemeId) continue;
      row.scope = owner ? 'room' : 'account';
      if (types) {
        row.ownerType = types.get(row.objectId);
        row.projectTask = projectTask(row, room, owners, types);
      }
      yield row;
    }
  }

  function* read(saved, room, accountId, through, primaryOnly) {
    if (!saved) return;
    const tuples = JSON.parse(saved.owners);
    const owners = new Map(tuples);
    if (primaryOnly && owners.size !== tuples.length) throw new Error('投放对象归属重复');
    const types = primaryOnly && new Map(tuples.map(([id, , type]) => [id, type]));
    const rows = storedRows(saved, room, accountId, through, owners, types);
    const savedState = JSON.parse(saved.checkpoint);
    if (saved.partial || savedState?.status !== 'ok' || !savedState.complete || savedState.truncated) yield* rows;
    else yield* linkedRecords(rows, owners, room, at => !overlap.get(accountId, saved.id, at, at), primaryOnly);
  }

  return {read, deniedUntil: id => blocked.get(id).untilAt ?? 0};
}

const activityPageSize = 128;

function pendingActivity(db) {
  const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  const fields = 'roomId,startedAt,endedAt,anchorId,awemeId,accountIds';
  const sources = [];
  if (table.get('td_session_archive')) {
    sources.push(`SELECT ${fields},0 AS fallback FROM td_session_archive WHERE active=1`);
  }
  if (table.get('td_settlement')) {
    const statuses = "status IN ('pending','checking','verified')";
    db.exec(`CREATE INDEX IF NOT EXISTS td_settlement_activity ON td_settlement(endedAt DESC,roomId) WHERE ${statuses}`);
    sources.push(`SELECT ${fields},1 AS fallback FROM td_settlement WHERE ${statuses}`);
  }
  if (!sources.length) return;
  const eligible = sources.length === 2 ? `(a.fallback=0 OR NOT EXISTS (
    SELECT 1 FROM td_session_archive b WHERE b.roomId=a.roomId AND b.active=1)) AND` : '';
  // 两个范围分别走复合索引。同一场次同时出现在两张表时，额外一行保证分页边界优先取归档。
  const ranges = sources.flatMap(source => [
    `${source} AND endedAt=$until AND roomId>$roomId`,
    `${source} AND endedAt>=$from AND endedAt<$until`
  ]);
  return db.prepare(`WITH page AS MATERIALIZED (
      ${ranges.join(' UNION ALL ')} ORDER BY endedAt DESC,roomId LIMIT $limit
    ) SELECT ${fields}, ${eligible} EXISTS (
      SELECT 1 FROM json_each(a.accountIds) id LEFT JOIN td_activity_session s
      ON s.identity=json_array(id.value,a.roomId,a.startedAt,a.anchorId,a.awemeId)
      WHERE s.id IS NULL OR s.endedAt IS NOT a.endedAt OR
        coalesce(json_extract(s.checkpoint,'$.reconciled'),0)<a.endedAt+300000 OR
        json_extract(s.checkpoint,'$.repairAt') IS NOT NULL
    ) AS missing FROM page a ORDER BY a.endedAt DESC,a.roomId,a.fallback`);
}

export function createActivityStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS td_activity_session (
      id INTEGER PRIMARY KEY, identity TEXT NOT NULL UNIQUE, accountId TEXT NOT NULL REFERENCES td_center_account ON DELETE CASCADE,
      roomId TEXT NOT NULL, startedAt INTEGER NOT NULL, endedAt INTEGER, touched INTEGER NOT NULL,
      deniedUntil INTEGER NOT NULL DEFAULT 0, owners TEXT NOT NULL DEFAULT '[]', checkpoint TEXT, bytes INTEGER NOT NULL DEFAULT 0, partial INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE INDEX IF NOT EXISTS td_activity_by_account ON td_activity_session(accountId);
    CREATE INDEX IF NOT EXISTS td_activity_by_room ON td_activity_session(roomId);
    CREATE TABLE IF NOT EXISTS td_activity_record (
      session INTEGER NOT NULL REFERENCES td_activity_session ON DELETE CASCADE,
      id TEXT NOT NULL, at INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(session,id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS td_activity_by_time ON td_activity_record(session,at DESC);
  `);
  const add = db.prepare(`INSERT INTO td_activity_session(identity,accountId,roomId,startedAt,endedAt,touched)
    VALUES(?,?,?,?,?,?) ON CONFLICT(identity) DO NOTHING`);
  const session = db.prepare('SELECT id,owners,bytes,partial,checkpoint,endedAt FROM td_activity_session WHERE identity=?');
  const history = createActivityReader(db);
  const updateOwners = db.prepare('UPDATE td_activity_session SET owners=?,partial=max(partial,?),touched=max(touched,?) WHERE id=?');
  const readState = db.prepare('SELECT id,checkpoint,partial FROM td_activity_session WHERE identity=?');
  const checkpoint = db.prepare(`UPDATE td_activity_session SET endedAt=?,checkpoint=?,touched=max(touched,?),bytes=?,partial=max(partial,?) WHERE id=?`);
  const insert = db.prepare('INSERT OR IGNORE INTO td_activity_record VALUES(?,?,?,?)');
  const remove = db.prepare('DELETE FROM td_activity_record WHERE session=? AND id=? RETURNING value');
  const enrich = db.prepare('UPDATE td_activity_record SET value=? WHERE session=? AND id=?');
  const existing = db.prepare('SELECT value FROM td_activity_record WHERE session=? AND id=?');
  const deny = db.prepare('UPDATE td_activity_session SET deniedUntil=? WHERE id=?');
  const grant = db.prepare('UPDATE td_activity_session SET deniedUntil=0 WHERE accountId=? AND deniedUntil>0');
  const purge = db.prepare('DELETE FROM td_activity_session WHERE coalesce(endedAt,touched)<?');
  let cleaned, pending;

  function ensure(room, accountId, at) {
    const key = activityKey(room, accountId);
    const current = session.get(key);
    if (current) return current;
    add.run(key, accountId, room.roomId, room.startedAt, room.endedAt, at);
    return session.get(key);
  }

  function remember(room, accountId, detail, at) {
    if (room.status !== 'LIVING' || room.endedAt !== null || room.demo || room.conflict || room.mixed ||
        room.company !== undefined && room.company !== 'orgbravo' || !isAccountId(room.roomId) ||
        !isAccountId(room.anchorId) || !room.awemeId || !Number.isSafeInteger(room.startedAt) || room.startedAt <= 0 ||
        !Number.isSafeInteger(at) || at < room.startedAt || !isAccountList(room.accountIds) ||
        !room.accountIds.includes(accountId) || detail?.settingsAt !== undefined &&
        (!Number.isSafeInteger(detail.settingsAt) || detail.settingsAt < room.startedAt || detail.settingsAt > at)) return;
    const incoming = objectOwners(detail, accountId);
    if (!incoming.size) return;
    transaction(db, () => {
      const saved = ensure(room, accountId, at);
      if (saved.endedAt !== null && at >= saved.endedAt) return;
      const owners = new Map(JSON.parse(saved.owners).map(row => [row[0], row]));
      let changed = false, overflow = 0;
      for (const [id, owner, type] of incoming.values()) {
        if (!owners.has(id) && owners.size >= maxObjects) { overflow = 1; continue; }
        if (rememberOwner(owners, id, owner, type)) changed = true;
      }
      if (changed || overflow && !saved.partial) updateOwners.run(JSON.stringify([...owners.values()]), overflow, at, saved.id);
    });
  }

  function save(room, accountId, rows, state, counts) {
    if (!room.accountIds.includes(accountId)) throw new Error('日志账户不属于当前场次');
    const {through, reconciled, status, last, retry, failures, repair, repairs, repairAt, complete, truncated} = state;
    const value = JSON.stringify({through, reconciled, status, last, end: room.endedAt, retry, failures, repair,
      repairs, repairAt, complete: complete ?? status === 'ok', truncated});
    transaction(db, () => {
      const saved = ensure(room, accountId, last);
      const owners = new Map(JSON.parse(saved.owners));
      let bytes = saved.bytes, partial = 0;
      if (status === 'denied') deny.run(retry, saved.id);
      if (status === 'ok' || status === 'partial') grant.run(accountId);
      for (const {record, resolved, foreign} of classify(rows, accountId, room, owners, counts ?? new Map())) {
        if (record.at > through) continue;
        if (foreign) {
          const old = remove.get(saved.id, record.id);
          if (old) bytes -= Buffer.byteLength(old.value);
          continue;
        }
        const body = JSON.stringify(record);
        const length = Buffer.byteLength(body);
        if (resolved) {
          const old = existing.get(saved.id, record.id);
          if (old) {
            if (old.value === body) continue;
            const delta = length - Buffer.byteLength(old.value);
            if (bytes + delta > maxStored) { partial = 1; continue; }
            enrich.run(body, saved.id, record.id);
            bytes += delta;
            continue;
          }
        }
        if (bytes + length > maxStored) { partial = 1; break; }
        if (insert.run(saved.id, record.id, record.at, body).changes) bytes += length;
      }
      checkpoint.run(room.endedAt, value, last, bytes, partial, saved.id);
    });
  }

  function state(key) {
    const row = readState.get(key);
    if (!row) return;
    const value = JSON.parse(row.checkpoint);
    return {...value, id: row.id, overflow: !!row.partial};
  }

  function read(room, accountId, through) {
    const saved = session.get(activityKey(room, accountId));
    return history.read(saved, room, accountId, through, false);
  }

  function expire(at) {
    const through = beijingMidnight(beijingDay(at)) - 29 * dayMs;
    if (cleaned !== through) purge.run(through);
    cleaned = through;
  }

  let next, readAt;
  function unfinished(at, lastVisited) {
    pending ??= pendingActivity(db);
    if (!pending) return [];
    const from = beijingMidnight(beijingDay(at)) - 29 * dayMs;
    const cursor = lastVisited ?? next;
    const resume = cursor && at >= readAt && cursor.endedAt >= from && cursor.endedAt <= at;
    const page = pending.all({from, until: resume ? cursor.endedAt : at,
      roomId: resume ? cursor.roomId : '', limit: activityPageSize + 1});
    const more = page.length > activityPageSize;
    if (more) page.pop();
    const rooms = [];
    for (const {missing, ...row} of page) {
      if (missing) rooms.push({...row, accountIds: JSON.parse(row.accountIds), status: 'END'});
    }
    next = more ? page.at(-1) : undefined;
    readAt = at;
    return rooms;
  }

  return {remember, save, state, read, expire, unfinished, moreUnfinished: () => !!next, deniedUntil: history.deniedUntil};
}
