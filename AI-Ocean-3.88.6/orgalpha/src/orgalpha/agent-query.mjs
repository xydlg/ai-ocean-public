import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {businessId, clientError, validatedCostBasis} from './client-analysis.mjs';
import {centerArchive, centerState} from './client-center.mjs';
import {hasFields, isRecord} from './client-validation.mjs';

const maxAccounts = 50, maxRooms = 20, maxPoints = 12, maxRows = 20;
const statuses = new Set(['LIVING', 'PAUSE', 'PREPARING', 'END']);
const categories = ['standard', 'marketing', 'tasks', 'materials'];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const time = value => count(value) !== null && value <= 8.64e15 ? value : null;
const toggle = value => typeof value === 'boolean' ? value : null;
const orgalpha = row => row && (row.company === undefined || row.company === 'orgalpha');
const belongs = (row, accountId) => orgalpha(row) && (row.accountId === undefined || row.accountId === accountId);
const handle = id => typeof id === 'string' && /^[\p{L}\p{N}_.-]{1,128}$/u.test(id) ? id : null;

function unique(rows, keyOf) {
  const found = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (key !== null) found.set(key, found.has(key) ? null : row);
  }
  return [...found.values()].filter(Boolean);
}

function metrics(row) {
  return {id: row.id, projectId: row.projectId, spendFen: count(row.spendFen), shows: count(row.shows),
    clicks: count(row.clicks), paid: count(row.paid)};
}

function ad(row) {
  return {...metrics(row), enabled: toggle(row.enabled), budgetFen: count(row.budgetFen), bidFen: count(row.bidFen)};
}

function dayDetail(account, handles, room, take) {
  const {accountId, detail} = account;
  if (!detail || account.detailOmitted || time(account.detailAt) === null || !belongs(detail, accountId) ||
      !categories.every(key => Array.isArray(detail[key]))) return null;
  const inScope = row => belongs(row, accountId) && businessId(row.projectId);
  const key = row => businessId(row?.id) ? row.id : null;
  const top = rows => take(rows.sort((a, b) => (count(b.spendFen) ?? -1) - (count(a.spendFen) ?? -1)), maxRows);
  function ads(edition) {
    const rows = unique(detail[edition], key).filter(row => inScope(row) &&
      (edition === 'standard') === (row.id === row.projectId) &&
      (room ? row.awemeId === room.awemeId : row.awemeId == null || handles.has(row.awemeId)));
    return top(rows).map(row => ({...ad(row), awemeId: row.awemeId ?? null,
      ...(edition === 'marketing' && {parentEnabled: toggle(row.parentEnabled)})}));
  }
  const standard = ads('standard'), marketing = ads('marketing');
  const projects = new Map(standard.map(row => [row.id, row]));
  const units = new Map(marketing.map(row => [row.id, row]));
  const childOf = (row, parent) => parent && parent.projectId === row.projectId &&
    (row.awemeId == null || row.awemeId === parent.awemeId);
  const tasks = top(unique(detail.tasks, key).filter(row => inScope(row) && childOf(row, projects.get(row.projectId))))
    .map(row => ({...ad(row), rate: Number.isFinite(row.rate) ? row.rate : null}));

  function materialKey(row) {
    if (!inScope(row) || !businessId(row.id)) return null;
    if (row.edition === 'standard' && childOf(row, projects.get(row.projectId)) && (row.adId == null || row.adId === row.projectId)) {
      return 'standard/' + row.projectId + '/' + row.id;
    }
    if (row.edition === 'marketing' && childOf(row, units.get(row.adId))) return 'marketing/' + row.adId + '/' + row.id;
    return null;
  }
  const materials = top(unique(detail.materials, materialKey))
    .map(row => ({...metrics(row), edition: row.edition, adId: row.adId ?? null}));
  return {day: beijingDay(account.detailAt), partial: detail.partial !== false || account.detailPartial === true,
    standard, marketing, tasks, materials};
}

export function publicOrderAnalysis(row, asOf) {
  const value = row.orderAnalysis;
  if (!isRecord(value)) return null;
  const {mode, source, scope, count: quantity, spendFen, costFen, from, through, reason,
    covered, total, targetCostFen, targetCount} = value;
  if (!['auto', 'crm', 'ad'].includes(mode) || !['crm', 'ad', 'none'].includes(source) ||
      typeof reason !== 'string' || reason.length > 500 || /[\p{C}\p{Zl}\p{Zp}]/u.test(reason) ||
      count(covered) === null || count(total) === null || covered > total) return null;
  if (source === 'none') {
    if (scope !== 'none' || [quantity, spendFen, costFen, from, through, targetCostFen, targetCount].some(n => n !== null)) return null;
  } else if (mode !== 'auto' && mode !== source || !['room', 'window'].includes(scope) ||
      !total || covered !== total || row.accountIds && total !== row.accountIds.length ||
      count(quantity) === null || count(spendFen) === null || costFen !== null && (!quantity || !spendFen || count(costFen) === null) ||
      !time(from) || !time(through) || through < from || through > asOf || from < row.startedAt ||
      row.endedAt != null && through > row.endedAt ||
      scope === 'room' && row.startedAt != null && from !== row.startedAt ||
      scope === 'window' && (source !== 'ad' || through === from || beijingDay(from) !== beijingDay(through)) ||
      [targetCostFen, targetCount].some(n => n !== null && !count(n))) return null;
  return {mode, source, scope, count: quantity, spendFen, costFen, from, through, reason,
    covered, total, targetCostFen, targetCount};
}

function sessionTotals(row) {
  const sessionSpendFen = count(row.sessionSpendFen), orderCount = count(row.orderCount);
  return {sessionSpendFen, orderCount, partial: row.partial !== false || sessionSpendFen === null || orderCount === null};
}

function roomCost(state, room, now) {
  const {directoryAt, ordersEnabled, collectorError} = state.health;
  if (!room.costBasis || ordersEnabled !== true || collectorError || state.asOf > now ||
      room.observedAt > state.asOf || room.ordersAt > state.asOf) return null;
  if (directoryAt !== undefined && (time(directoryAt) === null || directoryAt > state.asOf ||
      now - directoryAt >= 5 * 60_000)) return null;
  const costBasis = validatedCostBasis(room, now);
  if (!costBasis || state.rooms.some(other => other && other !== room && other.status !== 'PREPARING' &&
      (other.awemeId === room.awemeId || other.anchorId === room.anchorId) &&
      (other.endedAt == null || other.endedAt > room.startedAt) &&
      (room.endedAt === null || other.startedAt < room.endedAt))) return null;
  const quantity = BigInt(costBasis.orderCount);
  const costPerOrderFen = quantity ? Number((BigInt(costBasis.spendFen) + quantity / 2n) / quantity) : null;
  return {costBasis, costPerOrderFen};
}

function reportFor(state, {account, room}, now) {
  if (state.health.directoryReady !== true || time(state.asOf) === null) {
    throw clientError(503, '企业甲中心尚未核实授权目录，请稍后重试。');
  }
  const result = {company: state.company, version: state.version, asOf: state.asOf, ...(state.demo && {demo: true}),
    truncated: state.health.detailTruncated === true};
  function take(rows, limit) {
    result.truncated ||= rows.length > limit;
    return rows.slice(0, limit);
  }
  const visible = new Map();
  for (const item of state.accounts) {
    const id = item?.accountId;
    if (!orgalpha(item) || !businessId(id) || visible.has(id) || !Array.isArray(item.awemes)) {
      throw clientError(502, '企业甲中心返回的广告户归属异常。');
    }
    const handles = unique(item.awemes, row => handle(row?.awemeId)).filter(row => belongs(row, id));
    visible.set(id, new Set(handles.map(row => row.awemeId)));
  }
  if (account && !visible.has(account)) throw clientError(403, '广告户不在当前设备的企业甲授权范围内。');
  const rooms = unique(state.rooms, row => businessId(row?.roomId) ? row.roomId : null).filter(row =>
    orgalpha(row) && (!room || row.roomId === room) && statuses.has(row.status) && Array.isArray(row.accountIds) &&
    row.accountIds.length && new Set(row.accountIds).size === row.accountIds.length &&
    (!account || row.accountIds.includes(account)) && row.accountIds.every(id => visible.get(id)?.has(row.awemeId)));
  if (room && !rooms.length) throw clientError(404, '当前授权范围内未找到与查询条件匹配的直播场次。');
  const selected = room ? rooms[0] : null;
  const accounts = state.accounts.filter(row => (!account || row.accountId === account) &&
    (!selected || selected.accountIds.includes(row.accountId)));
  result.accounts = take(accounts, maxAccounts).map(row => ({
    accountId: row.accountId, costFen: count(row.costFen), costAt: time(row.costAt), stale: row.stale !== false,
    ...(account && {detailAt: time(row.detailAt), detail: dayDetail(row, visible.get(account), selected, take)}),
  }));
  result.rooms = take(rooms, maxRooms).map(row => {
    const points = Array.isArray(row.trend) ? row.trend.filter(point => orgalpha(point) && time(point.at) !== null) : [];
    result.truncated ||= points.length > maxPoints;
    return {roomId: row.roomId, awemeId: row.awemeId, accountCount: row.accountIds.length,
      accountIds: account ? [account] : take(row.accountIds, maxAccounts),
      status: row.status, startedAt: time(row.startedAt), endedAt: time(row.endedAt), observedAt: time(row.observedAt),
      ...sessionTotals(row), ordersAt: time(row.ordersAt), ...roomCost(state, row, now),
      orderAnalysis: publicOrderAnalysis(row, state.asOf),
      trend: points.slice(-maxPoints).map(point => ({at: point.at, ...sessionTotals(point),
        ...(point.orderAnalysis && {orderAnalysis: publicOrderAnalysis(point, state.asOf)})}))};
  });
  return result;
}

function filters(query, required, optional) {
  if (!hasFields(query, required, optional) || ![null, Object.prototype].includes(Object.getPrototypeOf(query))) {
    throw clientError(400, '查询参数无效。');
  }
  const {account, room, day} = query;
  if (account !== undefined && !businessId(account) || room !== undefined && !businessId(room)) {
    throw clientError(400, '广告户号和房间 ID 须为完整十进制字符串。');
  }
  return {account, room, day};
}

export async function queryReport(connection, query, signal) {
  const {account, room} = filters(query, [], ['account', 'room']);
  const state = await centerState(connection, signal, account ?? 'summary', undefined, 'query');
  return reportFor(state, {account, room}, connection.clock.now());
}

export async function queryArchive(connection, query, signal) {
  const {day, room} = filters(query, ['day'], ['room']);
  const {asOf, truncated, rows} = await centerArchive(connection, day, signal, connection.clock.now);
  const selected = room ? rows.filter(row => row.roomId === room) : rows;
  return {day, asOf, truncated, rows: selected.map(row => ({
    roomId: row.roomId, awemeId: handle(row.awemeId), accountIds: row.accountIds,
    startedAt: row.startedAt, endedAt: row.endedAt, observedAt: row.observedAt, ordersAt: row.ordersAt,
    sessionSpendFen: row.sessionSpendFen, orderCount: row.orderCount, orderAnalysis: publicOrderAnalysis(row, asOf),
  }))};
}
