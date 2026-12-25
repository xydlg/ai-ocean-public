import {adBasis} from './ad-knowledge.mjs';
import {createAdArchive} from './ad-archive.mjs';
import {isDeepStrictEqual} from 'node:util';
import {copyOrderCutoffs, createOrderReads, orgalphaSnapshotTtlMs as snapshotTtlMs} from '../distribution/orders.mjs';
import {isAccountId as isDecimalId, isPrivatePath, normalizeOrderNames, parseServerJson} from './server-config.mjs';
import {completeName} from './roster-store.mjs';

const batchSize = 64;
const maxQueries = 1024;
const masked = name => typeof name === 'string' && /[*＊﹡∗×●•…]/u.test(name);

export function createOrderDiagnostics(now) {
  const emitted = new Map();
  return (status, queries) => {
    const code = [400, 401, 403, 429, 502, 503, 504].includes(status) ? status : null;
    const at = now();
    const last = emitted.get(code);
    if (last <= at && at - last < 60_000) return;
    emitted.set(code, at);
    const closed = queries.filter(query => query.to !== null).length;
    console.warn('企业甲订单批次读取失败 ' + JSON.stringify({code, closed, live: queries.length - closed}));
  };
}

function parseOrderPage(bytes) {
  // 先排除重复字段，再按数字原文读取编号，避免相邻的长编号被舍入成同一个值。
  parseServerJson(bytes);
  return JSON.parse(bytes.toString('utf8'), (key, value, context) =>
    key === 'anchorId' && typeof value === 'number' ? context.source : value);
}

function orderDirectory(orderAnchorIds) {
  if (orderAnchorIds === undefined) return undefined;
  const byId = normalizeOrderNames(orderAnchorIds);
  const byName = new Map();
  for (const [id, name] of Object.entries(byId)) {
    if (!isDecimalId(id) || !/\p{L}/u.test(name) || masked(name) || byName.has(name)) {
      throw new Error('订单主播编号与完整姓名须一一对应');
    }
    byName.set(name, id);
  }

  function resolve(operation) {
    const raw = operation?.anchorId, name = operation?.anchorName;
    const anchor = isDecimalId(raw) ? raw : null;
    const claimed = byName.get(name);
    const invalidId = raw != null && !anchor;
    const wrongName = name != null && !masked(name) && (anchor ? byId[anchor] !== name : !claimed);
    return {anchor, claimed, conflict: invalidId || wrongName};
  }
  return {byName, resolve, parse: parseOrderPage};
}

function rosterDirectory({rows, strict, at}) {
  const byName = new Map(), byId = new Map(), pins = new Map();
  const previous = new Map();
  for (const entry of rows) {
    const {orderName, orderAnchorId, roomId, id, effectiveAt, until} = entry;
    if (!orderAnchorId || until === effectiveAt) continue;
    if (roomId && (effectiveAt > at || until !== null && until <= at)) continue;
    const prior = !roomId && id && previous.get(id);
    if (prior && prior.until === effectiveAt && prior.orderAnchorId === orderAnchorId &&
        prior.orderName === orderName && isDeepStrictEqual(prior.awemeIds, entry.awemeIds) &&
        isDeepStrictEqual(prior.accountIds, entry.accountIds)) {
      prior.until = until;
      continue;
    }
    const row = {...entry};
    if (roomId) pins.set(roomId, row);
    else previous.set(id, row);
    if (!byName.has(orderName)) byName.set(orderName, []);
    if (!byId.has(orderAnchorId)) byId.set(orderAnchorId, []);
    byName.get(orderName).push(row);
    byId.get(orderAnchorId).push(row);
  }
  const end = row => Math.min(row.until ?? Infinity, row.endedAt ?? Infinity);
  const active = (row, time) => time !== null && row.effectiveAt <= time && time < end(row);
  function identity(index, value, field, time) {
    const matches = index.get(value)?.filter(row => active(row, time)) ?? [];
    const candidates = new Set(matches.map(row => row[field]));
    return candidates.size === 1 ? [...candidates][0] : undefined;
  }
  function lookup(name, from, to, roomId) {
    const pin = pins.get(roomId);
    if (pin) return pin.orderName === name && pin.effectiveAt === from && to <= end(pin) ? pin.orderAnchorId : undefined;
    const records = byName.get(name)?.filter(row => !row.roomId) ?? [];
    const applicable = records.filter(row => to <= end(row) && (active(row, from) ||
      row.configRoom && row.configRoom.roomId === roomId && row.configRoom.startedAt === from));
    const ids = new Set(applicable.map(row => row.orderAnchorId));
    if (ids.size === 1) return [...ids][0];
    if (strict || name === undefined || byName.get(name)?.some(row => row.effectiveAt < to)) return undefined;
    return 'name:' + name;
  }
  function resolve(operation, time) {
    const raw = operation?.anchorId, name = operation?.anchorName;
    const id = isDecimalId(raw) ? raw : null;
    const candidate = id && completeName(name) ? [id, name] : null;
    const claimed = identity(byName, name, 'orderAnchorId', time);
    const expected = identity(byId, id, 'orderName', time);
    if (!strict && !byName.get(name)?.some(row => row.effectiveAt <= time) &&
        !byId.get(id)?.some(row => row.effectiveAt <= time)) {
      return {anchor: typeof name === 'string' && name.trim() ? 'name:' + name : null, candidate, conflict: false};
    }
    const wrongName = name != null && !masked(name) && (id ? expected !== name || claimed !== id : !claimed);
    return {anchor: id, claimed, candidate, conflict: raw != null && (!id || !expected) || wrongName};
  }
  const room = query => query[Symbol.for('orgalpha.orderRoom')];
  return {lookup, room, resolve, parse: parseOrderPage};
}

export function createServerOrders({tokenFile, now, fetchImpl, orderAnchorIds}) {
  if (!isPrivatePath(tokenFile)) throw new Error('订单凭据必须使用规范的绝对路径');
  const original = orderDirectory(orderAnchorIds);
  const source = createOrderReads({tokenFile, clock: now, fetchImpl, snapshotTtlMs, anchorDirectory: original});
  let current;
  function update(roster) {
    const directory = roster?.orderDirectory();
    if (directory === current) return;
    source.replaceDirectory(directory ? rosterDirectory(directory) : original);
    current = directory;
  }

  async function read(queries, signal, values, roster, operation) {
    update(roster);
    if (!Array.isArray(queries) || queries.length > maxQueries) throw new Error('订单查询超出范围');
    const cutoffs = copyOrderCutoffs(values, queries.length);
    if (operation === 'sync' && roster && !queries.length) {
      const at = now();
      if (source.nextScanAt([], at, true) > at) throw Object.assign(new Error('等待订单查询配额'), {status: 429});
      return source.handleWithCutoffs({queries: []}, signal, undefined);
    }
    if (queries.length === 0) return {asOf: null, partial: false, rows: []};
    const batches = [];
    for (let index = 0; index < queries.length; index += batchSize) {
      const end = index + batchSize;
      batches.push(source.handleWithCutoffs({queries: queries.slice(index, end)}, signal, cutoffs?.slice(index, end)));
    }
    const results = await Promise.all(batches);
    const {asOf, unassignedPayments} = results[0];
    if (results.some(result => result.asOf !== asOf)) throw new Error('订单数据的观测时间不一致');
    const rows = results.flatMap(result => result.rows);
    const summary = {asOf, partial: rows.some(row => row.partial), rows};
    if (unassignedPayments) Object.defineProperty(summary, 'unassignedPayments', {value: unassignedPayments});
    if (results[0].candidates) Object.defineProperty(summary, 'candidates', {value: results[0].candidates});
    // 刷新时间只用于中心调度，保留原有汇总的序列化字段。
    return Object.defineProperty(summary, 'refreshAt', {value: asOf + snapshotTtlMs});
  }

  function nextScanAt(queries, at, roster) {
    update(roster);
    return source.nextScanAt(queries, at);
  }

  return {read, nextScanAt, close: source.close};
}

export const accounting = Object.freeze({
  check(file) {
    if (file) throw new Error('企业甲企业订单接口尚未接入，请移除订单凭据');
  },
  adArchive: createAdArchive,
  liveSelection: () => process.env.ORGALPHA_SELECT_ACCOUNTS === '1',
  adScope: () => process.env.ORGALPHA_AD_SCOPE ?? 'unknown',
  learningIdentity({principal, room, at}) {
    const metric = adBasis(room, at);
    if (!metric || !principal) return null;
    return ['orgalpha-ad-room-1', principal, room.awemeId, room.accountIds.toSorted(), metric.targetCostFen, metric.targetCount];
  },
});
