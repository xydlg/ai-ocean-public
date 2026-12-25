import {activityKey} from './center-activity-store.mjs';
import {handle} from './ocean-data.mjs';
import {isAccountId} from './server-config.mjs';

const types = new Map([['单元', 'marketing'], ['项目', 'standard'], ['定向调控任务', 'task'], ['定向溢价任务', 'task']]);
const creation = row => row.title === '新建' || row.title === '复制' || row.title === '创建';
const uidField = /^抖音\s*UID\s*[:：]\s*([1-9]\d{0,19})$/iu;
const identityField = /^(?:(?:修改|新增|删除)\s*)?(?:抖音\s*(?:UID|号|账号)|推广身份)/iu;

function unitIdentity(rows) {
  if (!rows.every(row => row.objectType === '单元' && Array.isArray(row.changes))) return;
  const added = rows.filter(creation);
  if (added.length !== 1) return;
  const [first] = added;
  const fields = first.changes.filter(line => identityField.test(line));
  if (fields.length > 1) return {conflict: true};
  const uid = uidField.exec(fields[0])?.[1];
  if (!uid || rows.some(row => row !== first && (row.at < first.at ||
      row.changes.some(line => identityField.test(line))))) return;
  return {uid, first};
}

// 旧快照缺版别时，只有同场定向任务明细和项目日志同时核实了父子关系，才补为智擎项目。
export function projectRecords(saved, room, records, limit) {
  if (saved.owners === '[]') return records;
  const tuples = JSON.parse(saved.owners);
  if (!tuples.some(([, owner, type]) => owner === room.awemeId && type === undefined) ||
      !tuples.some(([, owner, type]) => owner === room.awemeId && type === 'task')) return records;
  const owners = new Map(tuples.map(tuple => [tuple[0], tuple]));
  const blocked = new Set(), parents = new Map(), rows = [];
  for (const [, owner, type, parent] of tuples) {
    if (parent && (type !== 'task' || owner !== room.awemeId)) blocked.add(parent);
  }
  for (const row of records) {
    if (rows.length >= limit) throw new Error('操作日志过多');
    rows.push(row);
    const task = row.projectTask?.id;
    if (!task || !isAccountId(row.objectId)) continue;
    const [, owner, type, parent] = owners.get(task) ?? [];
    if (owner !== room.awemeId || type !== 'task' || parent !== undefined && parent !== row.objectId) continue;
    const prior = parents.get(task);
    if (prior && prior !== row.objectId) {
      blocked.add(prior);
      blocked.add(row.objectId);
    }
    parents.set(task, row.objectId);
  }
  const projects = new Set(parents.values());
  for (const row of rows) {
    if (row.objectType !== '项目' || row.scope !== 'room' || row.ownerType !== undefined ||
        !projects.has(row.objectId) || blocked.has(row.objectId)) continue;
    row.ownerType = 'standard';
    if (parents.get(row.projectTask?.id) === row.objectId) row.projectTask.confirmed = true;
  }
  return rows;
}

function sameRecord(value, row) {
  if (!value) return false;
  const record = JSON.parse(value);
  return ['id', 'accountId', 'at', 'objectId', 'objectType', 'operator', 'title', 'source', 'objectName']
    .every(key => record[key] === row[key]) && JSON.stringify(record.changes) === JSON.stringify(row.changes);
}

function peerIdentity(peer) {
  const {roomId, accountId, startedAt, endedAt} = peer;
  const [, , , anchorId, awemeId] = JSON.parse(peer.identity);
  if (isAccountId(roomId) && isAccountId(anchorId) && handle(awemeId) && startedAt > 0 && startedAt < endedAt &&
      activityKey({roomId, startedAt, anchorId, awemeId}, accountId) === peer.identity) return {anchorId, awemeId};
}

export function createOperatorOwnership(db, reconciledAt) {
  let peers, lookup;

  function concurrent(saved, room, at, ids) {
    peers ??= db.prepare(`SELECT s.*, (SELECT coalesce(sum(octet_length(value)),0)
      FROM td_activity_record WHERE session=s.id) AS stored FROM td_activity_session AS s
      WHERE s.accountId=? AND s.id<>? AND s.startedAt<? AND s.endedAt>? AND s.endedAt<=?
      AND s.touched<=? AND s.owners<>'[]'`);
    const claims = new Map();
    for (const peer of peers.iterate(saved.accountId, saved.id, room.endedAt, room.startedAt, at, at)) {
      const identity = peerIdentity(peer);
      const checked = identity && reconciledAt(peer, peer, saved.accountId, at);
      const verified = checked && peer.bytes === peer.stored && peer.touched >= checked &&
        peer.roomId !== room.roomId && identity.anchorId !== room.anchorId && identity.awemeId !== room.awemeId;
      for (const [id, owner, type, parent] of JSON.parse(peer.owners)) {
        if (!ids.has(id)) continue;
        const list = claims.get(id) ?? [];
        list.push({peer, owner, type, parent, anchor: identity?.anchorId, verified: verified && owner === identity.awemeId});
        claims.set(id, list);
      }
    }
    return claims;
  }

  // 同户、同秒或同名都不能证明归属。另一场的归属快照还须覆盖该笔，并能逐项核对该条日志。
  function otherRoom(row, claims) {
    const active = claims.filter(({peer}) => peer.startedAt <= row.at && peer.endedAt >= row.at + 1000);
    const matches = active.filter(item => item.verified);
    if (matches.length !== 1) return;
    const [{peer, owner, type, parent}] = matches;
    if (type !== types.get(row.objectType) || active.some(item => item.owner !== owner || item.type !== type ||
        item.parent && parent && item.parent !== parent)) return;
    lookup ??= db.prepare('SELECT value FROM td_activity_record WHERE session=? AND id=? AND at=?');
    if (sameRecord(lookup.get(peer.id, row.id, row.at)?.value, row)) return peer.touched;
  }

  return function resolve(room, saved, entries, at) {
    const unknown = entries.filter(({row}) => row.scope === 'account' && isAccountId(row.objectId) && types.has(row.objectType));
    if (!unknown.length) return 0;
    const groups = Map.groupBy(unknown, entry => entry.row.objectId);
    for (const [id] of JSON.parse(saved.owners)) groups.delete(id);
    if (!groups.size) return 0;
    const peers = concurrent(saved, room, at, groups);
    let availableAt = 0;
    for (const [id, group] of groups) {
      const rows = group.map(entry => entry.row);
      if (rows.some(row => row.objectType !== rows[0].objectType)) continue;
      const claims = peers.get(id) ?? [];
      const identity = unitIdentity(rows);
      if (identity) {
        if (identity.conflict || identity.uid === room.anchorId || identity.uid === room.awemeId ||
            claims.some(c => c.owner === room.awemeId || !c.owner || c.type !== 'marketing' ||
              c.verified && c.anchor !== identity.uid)) continue;
        for (const entry of group) {
          const {row} = entry;
          if (row === identity.first || row.at > identity.first.at && row.title === '审核' && row.source === 'automatic') {
            entry.foreign = true;
          }
        }
      }
      for (const entry of group) {
        if (entry.foreign || !claims.length) continue;
        const checked = otherRoom(entry.row, claims);
        if (!checked) continue;
        entry.foreign = true;
        availableAt = Math.max(availableAt, checked);
      }
    }
    return availableAt;
  };
}
