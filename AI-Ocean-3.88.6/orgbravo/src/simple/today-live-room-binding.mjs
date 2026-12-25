import {companies} from '../dashboard/company-accounts.mjs';
import {accountKey, failure} from './collector-protocol.mjs';
import {parseOfficialAnchorIdentity} from './official-live-rooms.mjs';
import {beijingDay, beijingMidnight} from './today-live-rooms-time.mjs';

export function todayRoomReference(value, {includeIdentity = false} = {}) {
  const {company, roomId, date, generation, anchorId, handle} = value ?? {};
  const allowed = ['company', 'roomId', 'date', 'generation', ...(includeIdentity ? ['anchorId', 'handle'] : [])];
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(field => !allowed.includes(field)) ||
      !companies.includes(company) || !parseOfficialAnchorIdentity('ocean-anchor:' + (typeof roomId === 'string' ? roomId : '')) ||
      typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(date) ||
      !Number.isFinite(beijingMidnight(date)) || beijingDay(beijingMidnight(date)) !== date ||
      (generation !== undefined && (typeof generation !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/u.test(generation))) ||
      (includeIdentity && (typeof anchorId !== 'string' || !parseOfficialAnchorIdentity('ocean-anchor:' + anchorId) ||
        (handle !== null && (typeof handle !== 'string' || !parseOfficialAnchorIdentity('aweme:' + handle)))))) {
    throw failure(400, '请提供企业、完整直播场次 ID、北京时间日期及有效的官方主播标识');
  }
  return {company, roomId, date, ...(generation !== undefined && {generation}), ...(includeIdentity && {anchorId, handle})};
}

export function todayRoomAliases({anchorId, handle}) {
  return [...(handle === null ? [] : ['aweme:' + handle]), 'ocean-anchor:' + anchorId];
}

export function todayRoomIdentities(rooms, sightings) {
  const handlesByAnchor = new Map(), anchorsByHandle = new Map(), anchorsByRoom = new Map();
  function link(index, key, value) {
    if (!index.has(key)) index.set(key, new Set());
    index.get(key).add(value);
  }
  for (const [roomId, rows] of sightings) {
    for (const {anchorId, handle} of rows) {
      link(anchorsByRoom, roomId, anchorId);
      if (handle === null) continue;
      link(handlesByAnchor, anchorId, handle);
      link(anchorsByHandle, handle, anchorId);
    }
  }
  const conflicts = new Set();
  for (const [roomId, anchorIds] of anchorsByRoom) {
    if (anchorIds.size > 1) conflicts.add(roomId);
    for (const anchorId of anchorIds) {
      const handles = handlesByAnchor.get(anchorId);
      if (handles && (handles.size > 1 || [...handles].some(handle => anchorsByHandle.get(handle).size > 1))) {
        conflicts.add(roomId);
      }
    }
  }
  const enriched = rooms.map(room => {
    if (room.handle !== null || conflicts.has(room.roomId)) return room;
    const handle = handlesByAnchor.get(room.anchorId)?.values().next().value;
    return handle === undefined ? room : {...room, handle};
  });
  return {rooms: enriched, conflicts};
}

export function todayRoomAccountEvidence({rooms, conflicts}, roomId) {
  if (conflicts.has(roomId)) throw failure(409, '官方直播主播身份存在冲突，请核对后重新读取');
  const selected = rooms.find(room => room.roomId === roomId);
  if (!selected) throw failure(409, '该直播场次已失效或尚未核实，请重新读取场次');
  const accounts = new Map();
  for (const room of rooms) {
    if (room.anchorId !== selected.anchorId || conflicts.has(room.roomId)) continue;
    for (const account of room.accounts) accounts.set(accountKey(account), account);
  }
  return {room: selected, accounts};
}
