import {isDeepStrictEqual} from 'node:util';
import {dateValue} from '../observation/api-daily.mjs';
import {OceanDeadlineError, amountFen, dayRange, exactId, handle, idArray, label, oceanPaths, optionalId, readPages,
  safeCount} from './ocean-data.mjs';
import {OceanRateLimitError} from './ocean-throttle.mjs';
import {OceanApiError, isOceanReadDenied} from './ocean-transport.mjs';

const roomStates = new Set(['LIVING', 'END', 'PAUSE', 'PREPARING']);
const roomBatchSize = 10;
const roomPaging = {field: 'list', size: 50, nested: false, maxPages: 24, requireTotal: false};
const authorizationPaging = {...roomPaging, requireTotal: true};
const costPaging = {field: 'list', size: 100, nested: false, maxPages: 1000, requireTotal: true};
const eastEight = 8 * 3_600_000;
const nickSuffix = /[(（]\s*ID\s*[:：]\s*([^()（）]+?)\s*[)）]$/iu;

export async function readCosts(get, ids, day) {
  dateValue(day);
  const totals = new Map();
  const sources = new Map();
  for (let offset = 0; offset < ids.length; offset += 50) {
    const batch = ids.slice(offset, offset + 50);
    const allowed = new Set(batch);
    const rows = await readPages(get, oceanPaths.costs, {
      account_ids: idArray(batch), start_date: day, end_date: day,
    }, costPaging);
    for (const row of rows) {
      const accountId = exactId(row.account_id);
      if (!allowed.has(accountId) || row.date !== day) throw new Error('准实时消耗返回了范围外的广告户或日期');
      const wallet = optionalId(row.shared_wallet_id);
      const spend = amountFen(row.cost);
      if (spend === null) throw new Error('准实时消耗缺少金额');
      const key = JSON.stringify([accountId, wallet, day]);
      if (sources.has(key)) {
        if (sources.get(key) !== spend) throw new Error('同一广告户和钱包的日消耗记录发生冲突');
        continue;
      }
      sources.set(key, spend);
      totals.set(accountId, safeCount((totals.get(accountId) ?? 0) + spend));
    }
  }
  return ids.filter(id => totals.has(id)).map(accountId => ({accountId, spendFen: totals.get(accountId)}));
}

export async function readAwemes(get, advertiser_id) {
  const rows = await readPages(get, oceanPaths.awemes, {
    advertiser_id, filtering: {auth_status: ['AUTHRIZED']},
  }, authorizationPaging);
  const names = new Map();
  for (const row of rows) {
    const awemeId = handle(row.aweme_id);
    if (!awemeId || row.auth_status !== 'AUTHRIZED') throw new Error('抖音号授权明细无效');
    const candidates = names.get(awemeId) ?? new Set();
    const name = label(row.aweme_name);
    if (name) candidates.add(name);
    names.set(awemeId, candidates);
  }
  return [...names.entries()].sort(([left], [right]) => left.localeCompare(right))
    .map(([awemeId, names]) => ({awemeId, name: names.size === 1 ? [...names][0] : null}));
}

export function createAwemeReader(cacheMs) {
  const batches = new WeakMap();
  return async function accountAwemes(get, cache, accountId, signal) {
    const key = signal ?? cache;
    let batch = batches.get(key);
    if (!batch || batch.cache !== cache) {
      batch = {cache, reads: new Map()};
      batches.set(key, batch);
      queueMicrotask(() => batches.delete(key));
    }
    if (!batch.reads.has(accountId)) {
      const entry = {};
      cache.set(accountId, entry);
      const pending = Promise.resolve().then(async () => {
        const rows = await readAwemes(get, accountId);
        Object.assign(entry, {rows, expiresAt: Date.now() + cacheMs});
        return rows;
      });
      batch.reads.set(accountId, pending);
    }
    return (await batch.reads.get(accountId)).map(row => ({...row}));
  };
}

function time(value) {
  if (value == null || value === '' || value === '-') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2} [0-2]\d:[0-5]\d:[0-5]\d$/u.test(value)) {
    throw new Error('直播场次北京时间无效');
  }
  const shifted = Date.parse(value.replace(' ', 'T') + 'Z');
  if (!Number.isFinite(shifted) || new Date(shifted).toISOString().slice(0, 19).replace('T', ' ') !== value) {
    throw new Error('直播场次北京时间无效');
  }
  return shifted - eastEight;
}

export function parseRoomRow(row, identities, endTime) {
  const status = row.room_status;
  const rawNick = label(row.anchor_nick);
  const suffix = rawNick?.match(nickSuffix);
  const sole = identities.length === 1 && !identities[0].manual;
  const awemeId = sole ? identities[0].awemeId : row.aweme_id ?? suffix?.[1];
  const identity = identities.find(item => item.awemeId === awemeId);
  if (!roomStates.has(status) || (awemeId != null && !identity) || (row.aweme_id != null && row.aweme_id !== awemeId) ||
      (suffix && suffix[1] !== awemeId)) {
    throw new Error('直播报表返回了范围外的抖音号或无效状态');
  }
  const roomId = exactId(row.room_id);
  const anchorId = exactId(row.anchor_id);
  const startedAt = time(row.room_create_time);
  const endedAt = status === 'END' && row.room_finish_time !== endTime ? time(row.room_finish_time) : null;
  if (startedAt !== null && endedAt !== null && endedAt <= startedAt) throw new Error('直播场次起止时间矛盾');
  const reportedSpendFen = amountFen(row.fields?.std_ad_cost_amount_td);
  const paid = row.fields?.std_app_game_pay_cnt_td;
  const reportedPaid = paid == null || paid === '' || paid === '-' ? null : safeCount(paid);
  if (!identity) return null;
  return {
    roomId, anchorId, awemeId,
    name: label(suffix ? rawNick.slice(0, suffix.index) : rawNick) ?? identity.name, status, startedAt, endedAt,
    ...(reportedSpendFen !== null && {reportedSpendFen}),
    ...(row.advertiser_id != null && {accountId: exactId(row.advertiser_id)}),
    ...(reportedPaid !== null && {reportedPaid}),
  };
}

async function roomBatch(get, advertiser_id, batch, range) {
  async function query(identities) {
    const aweme_ids = identities.map(item => item.awemeId);
    // 指定指标可能过滤零消耗场次，消耗和付费都从同一份全量回执读取。
    const rows = await readPages(get, oceanPaths.rooms, {
      advertiser_id, filtering: {aweme_ids}, ...range,
    }, roomPaging);
    return rows.map(row => parseRoomRow(row, identities, range.end_time));
  }

  if (batch.length === 1) return query(batch);
  try {
    const rooms = await query(batch);
    if (batch[0].manual || !rooms.includes(null)) return rooms;
  } catch (error) {
    if (!(error instanceof OceanApiError) || error.kind !== 'business' || error.code !== 40000) throw error;
  }
  const rooms = [];
  for (const identity of batch) rooms.push(...await query([identity]));
  return rooms;
}

async function roomReports(get, advertiser_id, identities, range) {
  const rooms = new Map();
  const byAweme = new Map();
  const byAnchor = new Map();
  for (let offset = 0; offset < identities.length; offset += roomBatchSize) {
    const batch = identities.slice(offset, offset + roomBatchSize);
    for (const room of await roomBatch(get, advertiser_id, batch, range)) {
      if (room === null) continue;
      const {awemeId, anchorId} = room;
      if (byAweme.has(awemeId) && byAweme.get(awemeId) !== anchorId ||
          byAnchor.has(anchorId) && byAnchor.get(anchorId) !== awemeId) {
        throw new Error('直播报表中的主播与抖音号无法唯一对应');
      }
      byAweme.set(awemeId, anchorId);
      byAnchor.set(anchorId, awemeId);
      const previous = rooms.get(room.roomId);
      if (previous && !isDeepStrictEqual(previous, room)) {
        throw new Error('直播房间在查询中出现不同归属、场次、消耗或付费次数');
      }
      rooms.set(room.roomId, room);
    }
  }
  return {rooms, byAnchor};
}

export async function readRooms(read, advertiser_id, identities, day, verifyBoundary) {
  let pages = 0;
  function get(path, params) {
    pages++;
    return read(path, params);
  }
  const range = dayRange(day, 2);
  // 报表可能将下播时间截到查询末端。历史日复核向后覆盖一天，筛选仍按原业务日。
  if (verifyBoundary === true) {
    const nextDay = new Date(dateValue(day) + 86_400_000).toISOString().slice(0, 10);
    range.end_time = nextDay + ' 23:59:59';
  }
  const linked = identities.filter(row => !row.manual);
  const {rooms, byAnchor} = await roomReports(get, advertiser_id, linked, range);
  const manual = identities.filter(row => row.manual);
  if (manual.length) {
    let extra;
    try {
      extra = await roomReports(get, advertiser_id, manual, range);
    } catch (error) {
      if (!linked.length || isOceanReadDenied(error) || error instanceof OceanRateLimitError ||
          error instanceof OceanDeadlineError) throw error;
      const partial = selectRoomWindow(rooms.values(), day);
      Object.defineProperty(partial, 'failedManualAwemeIds', {value: manual.map(row => row.awemeId)});
      return partial;
    }
    for (const room of extra.rooms.values()) {
      if (!rooms.has(room.roomId) && !byAnchor.has(room.anchorId)) rooms.set(room.roomId, room);
    }
  }
  return Object.defineProperty(selectRoomWindow(rooms.values(), day), 'readPages', {value: pages});
}

export function selectRoomWindow(rooms, day) {
  const midnight = dateValue(day) - eastEight;
  const nextMidnight = midnight + 86_400_000;
  const rows = [...rooms];
  const current = rows.filter(room =>
    (room.startedAt === null || room.startedAt < nextMidnight) &&
    (room.endedAt === null || room.endedAt >= midnight) &&
    (room.status !== 'PREPARING' || room.startedAt === null || room.startedAt >= midnight) &&
    (room.startedAt !== null || room.endedAt !== null || room.status === 'LIVING' || room.status === 'PAUSE'))
    .sort((a, b) => (a.startedAt ?? a.endedAt ?? 0) - (b.startedAt ?? b.endedAt ?? 0) ||
      a.roomId.localeCompare(b.roomId));
  // 当日查询已覆盖昨天，仅将下播回执留给中心核对原场，不加入当日列表。
  const previous = rows.filter(room => room.status === 'END' &&
    room.endedAt >= midnight - 86_400_000 && room.endedAt < midnight);
  if (previous.length) Object.defineProperty(current, 'previousClosures', {value: previous});
  return current;
}
