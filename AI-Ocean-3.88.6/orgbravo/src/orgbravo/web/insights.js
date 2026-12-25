import {comparableScope} from '../directory-coverage.mjs';

const beijing = {timeZone: 'Asia/Shanghai', hourCycle: 'h23', hour: '2-digit', minute: '2-digit'};
const clock = new Intl.DateTimeFormat('zh-CN', beijing);
const stamp = new Intl.DateTimeFormat('zh-CN', {...beijing, month: '2-digit', day: '2-digit', second: '2-digit'});
const cutoff = new Intl.DateTimeFormat('sv-SE', {...beijing, year: 'numeric', month: '2-digit', day: '2-digit', second: '2-digit'});
const yuan = new Intl.NumberFormat('zh-CN', {style: 'currency', currency: 'CNY', currencyDisplay: 'narrowSymbol'});
const tick = new Intl.NumberFormat('zh-CN', {notation: 'compact', maximumFractionDigits: 2});
const count = new Intl.NumberFormat('zh-CN');
const metric = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => metric(value) && value > 0;
const validTime = value => positive(value) && value <= 8.64e15;
const time = value => validTime(value) ? stamp.format(value) : '待定';
const validId = value => typeof value === 'string' && /^[1-9]\d{0,31}$/u.test(value);
const validIds = ids => Array.isArray(ids) && ids.length > 0 && ids.length <= 1024 &&
  new Set(ids).size === ids.length && Array.from(ids).every(validId);
function formatFen(fen) {
  const digits = String(fen).padStart(3, '0');
  return yuan.format(`${digits.slice(0, -2)}.${digits.slice(-2)}`);
}
export function roomMoney(fen) {
  return metric(fen) ? formatFen(fen) : null;
}
function costPerOrder(fen, quantity) {
  return fen && quantity ? formatFen((fen + quantity / 2n) / quantity) : null;
}
export function roomDuration({startedAt, endedAt, status}, asOf) {
  if (!validTime(startedAt) || !validTime(asOf) || startedAt > asOf) return null;
  if (status === 'END') {
    if (!validTime(endedAt) || endedAt <= startedAt || endedAt > asOf) return null;
  } else if (!['LIVING', 'PAUSE'].includes(status) || endedAt !== null) return null;
  const seconds = Math.floor(((endedAt ?? asOf) - startedAt) / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, '0')).join(':');
}
const spend = row => roomMoney(row.sessionSpendFen) ?? '未记录';
const orders = row => metric(row.orderCount) ? `${count.format(row.orderCount)} 单` : '未记录';
export function pendingOrders(row) {
  if (row.ordersPartial !== true) return null;
  return positive(row.orderCount) ? `已确认 ${orders(row)}，实单总数待核实` : '实单总数待核实';
}
const partial = row => row.partial !== false || !metric(row.orderCount) || !metric(row.sessionSpendFen);
export function chartSamples(room) {
  const base = room?.trend;
  const samples = room?.chartTrend;
  if (!Array.isArray(base) || !base.length || !Array.isArray(samples) || samples.length < base.length ||
      samples.length > 126 || samples[0]?.at !== base[0]?.at || samples.at(-1)?.at !== base.at(-1)?.at) return base;
  return samples;
}

const issues = new Map([
  ['closedMismatch', ['原场待核', '当前关联户或回执与原场不符，暂不合并实单']],
  ['mixed', ['状态待核', '关联户的开播和下播状态不一致']],
  ['coverage', ['关联户待核', '关联户未全部核实，仅显示可见读数']],
  ['overlap', ['场次重叠', '同一主播的订单时段重叠，实单归属待核实']],
  ['binding', ['主播待核', '待核对主播与订单的对应关系']],
]);

export function roomGap(room, ordersEnabled) {
  if (room.status === 'PREPARING') return null;
  if (room.reportRegressed) return ['消耗回退', '分户消耗回退，待核实'];
  if (!partial(room)) return null;
  if (ordersEnabled === false && !metric(room.orderCount) && (!room.dataIssue || room.dataIssue === 'binding')) {
    return ['实单未启用', '订单服务未启用'];
  }
  if (issues.has(room.dataIssue)) return issues.get(room.dataIssue);
  if (room.ordersPartial) return ['实单待核', '订单回执不完整，实单总数待核实'];
  if (!metric(room.sessionSpendFen)) return ['消耗待核', '尚未取得本场消耗'];
  if (!metric(room.orderCount)) {
    if (ordersEnabled && room.anchorName === null) return issues.get('binding');
    return ['实单待同步', '等待本场订单回执'];
  }
  return ['消耗待核', '分户消耗尚未全部核实'];
}

export function liveGapSummary({rooms, health}, now) {
  const totals = new Map();
  for (const room of rooms) {
    if (room.status !== 'LIVING') continue;
    const label = !validTime(room.observedAt) || now - room.observedAt >= 300_000 ?
      '观测待更新' : roomGap(room, health.ordersEnabled)?.[0];
    if (label) totals.set(label, (totals.get(label) ?? 0) + 1);
  }
  return [...totals].map(([label, n]) => `${n} 场${label}`).join('、');
}

export function previousSettlement(room, state) {
  const row = room.previousSettlement;
  if (!row || state?.health?.ordersEnabled !== true || state.health.collectorError || !state.health.directoryReady) return null;
  const {asOf} = state;
  if (room.status !== 'END' || room.dataIssue !== 'closedMismatch' || room.partial !== true ||
      room.reportRegressed || room.orderCount !== null || room.costBasis !== null || room.ordersAt !== null ||
      !validIds(room.accountIds) || !metric(row.accountCount) || row.accountCount <= room.accountIds.length ||
      !metric(row.orderCount) || !metric(row.sessionSpendFen) || !metric(room.sessionSpendFen) ||
      row.sessionSpendFen < room.sessionSpendFen || !validTime(asOf) || !validTime(room.endedAt) ||
      !validTime(room.startedAt) || room.startedAt >= room.endedAt || !matchesReports(room, null, asOf) ||
      !validTime(room.observedAt) || room.observedAt > asOf || row.observedAt > room.observedAt ||
      ![row.ordersAt, row.observedAt].every(at => validTime(at) && at >= room.endedAt && at <= asOf)) return null;
  return row;
}

const observationLimit = 10 * 60_000;
const gap = (a, b) => b.at - a.at >= observationLimit;

function matchesReports(room, basis, asOf) {
  const expected = new Set(room.accountIds);
  const rows = room.spendByAccount;
  if (!Array.isArray(rows) || rows.length !== expected.size) return false;
  let total = 0, unchanged = 0, earliest = Infinity, latest = 0;
  for (const row of rows) {
    if (!expected.delete(row?.accountId) || Object.keys(row).length !== 3 || !metric(row.fen) || !validTime(row.at) ||
        row.at < (basis?.firstAt ?? room.startedAt) || row.at > room.observedAt || asOf - row.at >= 300_000) return false;
    total += row.fen;
    if (!metric(total)) return false;
    if (basis && row.at <= basis.through) unchanged += row.fen;
    earliest = Math.min(earliest, row.at);
    latest = Math.max(latest, row.at);
  }
  if (total !== room.sessionSpendFen || latest !== room.observedAt || basis && unchanged > basis.spendFen) return false;
  if (room.status === 'END') return true;
  if (latest - earliest > 60_000) return false;
  return !basis || latest > basis.through || earliest === basis.firstAt && basis.unmatchedSpendFen === 0;
}

function referenceCost(room, asOf) {
  const {startedAt, observedAt, ordersAt, orderCount, sessionSpendFen} = room;
  if (room.status === 'END' || ordersAt <= startedAt || observedAt === ordersAt || !matchesReports(room, null, asOf)) return null;
  if (Array.isArray(room.trend) && room.trend.some(row => row?.partial === false &&
      (row.sessionSpendFen > sessionSpendFen || row.orderCount > orderCount))) return null;
  return {spendFen: sessionSpendFen, orderCount, average: costPerOrder(BigInt(sessionSpendFen), BigInt(orderCount))};
}

function usableReadings(room, asOf) {
  const {startedAt, endedAt, observedAt, ordersAt} = room;
  if (partial(room) || !validTime(startedAt) || !validTime(observedAt) || !validTime(ordersAt) ||
      observedAt > asOf || ordersAt > asOf || asOf - ordersAt >= 600_000) return false;
  if (room.status === 'END') return validTime(endedAt) && endedAt > startedAt;
  return ['LIVING', 'PAUSE'].includes(room.status) && endedAt === null;
}

function pairedCost(room, asOf) {
  const {startedAt, endedAt, observedAt, ordersAt, orderCount, sessionSpendFen} = room;
  const closed = room.status === 'END';
  const end = closed ? endedAt : observedAt;
  const legacy = !Object.hasOwn(room, 'costBasis');
  if (legacy && !closed && observedAt !== ordersAt) return null;
  const basis = legacy ? {firstAt: end, through: end, spendFen: sessionSpendFen, orderCount, unmatchedSpendFen: 0} :
    room.costBasis;
  if (!basis || typeof basis !== 'object' || Array.isArray(basis) || Object.keys(basis).length !== 5) return null;
  const {firstAt, through, spendFen, unmatchedSpendFen} = basis;
  if (![firstAt, through, spendFen, basis.orderCount, unmatchedSpendFen].every(metric) ||
      firstAt < startedAt || firstAt > through || through > ordersAt || through > observedAt ||
      through - firstAt > 60_000 || basis.orderCount > orderCount || through === startedAt && basis.orderCount !== 0 ||
      through === ordersAt && basis.orderCount !== orderCount || sessionSpendFen - spendFen !== unmatchedSpendFen) return null;
  if (closed ? firstAt !== endedAt || through !== endedAt || unmatchedSpendFen !== 0 || basis.orderCount !== orderCount :
    asOf - firstAt >= 300_000 || room.accountIds.length === 1 && firstAt !== through) return null;
  if ((!legacy || room.spendByAccount !== undefined) && !matchesReports(room, basis, asOf)) return null;
  const average = costPerOrder(BigInt(spendFen), BigInt(basis.orderCount));
  return {through, spendFen, orderCount: basis.orderCount, average, spend: roomMoney(spendFen), orders: count.format(basis.orderCount),
    added: roomMoney(unmatchedSpendFen), spread: legacy ? null : (through - firstAt) / 1000};
}

function linkedToRoom(room, account) {
  if (!Array.isArray(account?.awemes) || account.company !== undefined && account.company !== 'orgbravo') return false;
  const links = account.awemes.filter(item => item?.awemeId === room.awemeId);
  return links.length === 1 && (links[0].company === undefined || links[0].company === 'orgbravo') &&
    (links[0].accountId === undefined || links[0].accountId === account.accountId);
}

function overlaps(room, other) {
  return room !== other && other.status !== 'PREPARING' &&
    (room.awemeId === other.awemeId || room.anchorId === other.anchorId) &&
    (other.endedAt == null || other.endedAt > room.startedAt) && (room.endedAt === null || other.startedAt < room.endedAt);
}

export function roomCostReadings(state) {
  const costs = new Map(), estimates = new Map();
  const {health, asOf} = state;
  const directoryAt = health?.directoryAt;
  if (state.company !== 'orgbravo' || state.version !== '2.0' || !validTime(asOf) ||
      health?.directoryReady === false || health?.ordersEnabled === false || health?.collectorError ||
      directoryAt !== undefined && (!validTime(directoryAt) || directoryAt > asOf || asOf - directoryAt >= 300_000) ||
      !validIds(state.accounts.map(row => row.accountId))) return {costs, estimates};
  const accounts = new Map(state.accounts.map(row => [row.accountId, row]));
  const seen = new Set();
  for (const room of state.rooms) {
    if (seen.has(room.roomId)) {
      costs.delete(room.roomId);
      estimates.delete(room.roomId);
      continue;
    }
    seen.add(room.roomId);
    if (!comparableScope(room) || !validId(room.roomId) || !validId(room.anchorId) || room.mixed || room.conflict || room.incomplete || room.reportRegressed ||
        room.company !== undefined && room.company !== 'orgbravo' || !validIds(room.accountIds) ||
        typeof room.awemeId !== 'string' || !/^[^\s\p{C}]{1,128}$/u.test(room.awemeId) ||
        !usableReadings(room, asOf) ||
        Object.hasOwn(room, 'costBasis') && (health?.directoryReady !== true || health.ordersEnabled !== true)) continue;
    const pending = room.costBasis === null;
    const reading = pending ? validTime(directoryAt) && referenceCost(room, asOf) : pairedCost(room, asOf);
    if (!reading || !room.accountIds.every(id => linkedToRoom(room, accounts.get(id))) ||
        state.rooms.some(other => overlaps(room, other))) continue;
    if (pending) estimates.set(room.roomId, reading);
    else costs.set(room.roomId, reading);
  }
  return {costs, estimates};
}

export function roomCosts(state) {
  return roomCostReadings(state).costs;
}

export function needsReview(room, costs) {
  return room.status !== 'PREPARING' && !costs.get(room.roomId)?.spendFen;
}

export function renderLiveSummary(visible, costs, online, estimates, state) {
  const seen = new Set();
  const reference = online && visible.some(row => estimates?.has(row.roomId)) && !visible.some(row => costs.has(row.roomId));
  const readings = reference ? estimates : costs;
  let living = 0, covered = 0, pending = 0, historical = 0, fen = 0n, quantity = 0n;
  for (const room of visible) {
    const {roomId, status} = room;
    if (seen.has(roomId)) continue;
    seen.add(roomId);
    if (status === 'LIVING') living++;
    if (!online) continue;
    if (previousSettlement(room, state)) historical++;
    if (estimates?.has(roomId)) pending++;
    if (costs.has(roomId)) covered++;
    const reading = readings.get(roomId);
    if (!reading) continue;
    fen += BigInt(reading.spendFen);
    quantity += BigInt(reading.orderCount);
  }
  const coverage = online ? `可核算 ${count.format(covered)} 场` +
    (pending ? ` · ${count.format(pending)} 场仅供参考` : '') +
    (historical ? ` · ${count.format(historical)} 场原场结算另列` : '') : '等待同步';
  text(document.getElementById('overview-coverage'), `当前筛选 ${count.format(seen.size)} 场 · ${coverage}`);
  text(document.getElementById('overview-living'), online ? count.format(living) : '—');
  const spend = document.getElementById('overview-spend'), orders = document.getElementById('overview-orders');
  const cost = document.getElementById('overview-cost');
  text(spend.previousElementSibling, reference ? '最新消耗' : '核算消耗');
  text(orders.previousElementSibling, reference ? '最新实单' : '核算实单');
  text(cost.previousElementSibling, reference ? '参考成本' : '实单成本');
  text(spend, covered || reference ? formatFen(fen) : '—');
  text(orders, covered || reference ? count.format(quantity) : '—');
  text(cost, costPerOrder(fen, quantity) ?? (quantity && !fen ? '待核' : '—'));
}

export function costDetails(cost) {
  const lines = [`核算截止 ${cutoff.format(cost.through)}`, `核算消耗 ${cost.spend}`, `核算实单 ${cost.orders} 单`,
    `核算后新增消耗 ${cost.added}`];
  if (cost.spendFen === 0) lines.push('核算消耗为零，实单成本待核');
  if (cost.spread !== null) lines.push(`分户采样时间差 ${cost.spread} 秒`);
  return lines.join(' · ');
}

export function goalCostStatus(cost, latestOrders, targetCostFen) {
  const paired = validTime(cost?.through);
  const average = !paired ? '等待同步' : !cost.spendFen && latestOrders ? '待核' :
    cost.average ?? (latestOrders ? '核算时暂无实单' : '暂无实单');
  const status = `实单成本 ${average} · 目标 ${roomMoney(targetCostFen)}/单`;
  if (!paired || !cost.average) return status;
  const orders = BigInt(cost.orderCount);
  const delta = BigInt(cost.spendFen) - BigInt(targetCostFen) * orders;
  if (delta === 0n) return status + '，与目标持平';
  if (delta <= -orders || delta >= orders) return status;
  return status + `，比目标${delta > 0n ? '高' : '低'}不足 0.01 元`;
}

function element(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

function button(label, handler) {
  const node = element('button', 'button', label);
  node.type = 'button';
  node.addEventListener('click', event => {
    if (event.isTrusted && !node.disabled) handler();
  });
  return node;
}

function text(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

function observationRoom(receipt, state) {
  const {target, sentAt, observedAt, createdAt, expiresAt} = receipt ?? {};
  if (receipt?.ok !== true || receipt.state !== 'verified' || !validId(target?.accountId) || !validId(target.roomId) ||
      !validTime(sentAt) || !validTime(observedAt) || sentAt > observedAt ||
      !validTime(expiresAt) || sentAt >= expiresAt) return null;
  if (state?.company !== 'orgbravo' || state.version !== '2.0' || state.demo || state.health?.directoryReady !== true ||
      !validIds(state.controlAccountIds) || !state.controlAccountIds.includes(target.accountId) ||
      !Array.isArray(state.accounts) || !Array.isArray(state.rooms)) return null;
  const matches = state.rooms.filter(row => row?.roomId === target.roomId);
  const room = matches[0];
  if (matches.length !== 1 || !comparableScope(room) || room.company !== undefined && room.company !== state.company ||
      !validIds(room.accountIds) || !room.accountIds.includes(target.accountId) ||
      !validTime(room.startedAt) || sentAt < room.startedAt || !validId(room.anchorId) ||
      typeof room.awemeId !== 'string' || !room.awemeId.trim() ||
      createdAt != null && (!validTime(createdAt) || createdAt < room.startedAt || createdAt > sentAt)) return null;
  if (room.status === 'END') {
    if (!validTime(room.endedAt) || room.endedAt < observedAt) return null;
  } else if (!['LIVING', 'PAUSE'].includes(room.status) || room.endedAt !== null) return null;
  const accounts = new Map(state.accounts.map(row => [row?.accountId, row]));
  if (accounts.size !== state.accounts.length || !state.controlAccountIds.every(id => accounts.has(id))) return null;
  for (const id of room.accountIds) {
    const account = accounts.get(id);
    if (!Array.isArray(account?.awemes) || account.company !== undefined && account.company !== state.company ||
        account.awemes.filter(item => item?.awemeId === room.awemeId).length !== 1) return null;
  }
  return room;
}

function observationWindow(room, receipt, state) {
  const {startedAt, endedAt, observedAt, ordersAt, trend} = room;
  const from = receipt.observedAt + 120_000;
  const until = receipt.observedAt + observationLimit;
  const missing = {message: room.ordersPartial === true ? '本场订单回执不完整，暂无法计算变化。' :
    '场次消耗或实单存在数据缺口，暂无法计算变化。'};
  const waiting = {message: '等待场次消耗和实单更新。两项观测均须在回读至少 120 秒后完成。'};
  if (partial(room) || room.ordersPartial || room.reportRegressed || room.mixed || room.incomplete || room.conflict ||
      state.health.ordersEnabled !== true || state.health.collectorError || !validTime(state.asOf) ||
      ![observedAt, ordersAt].every(at => validTime(at) && at >= (endedAt ?? startedAt) && at <= state.asOf)) return missing;
  if (!Array.isArray(trend) || !trend.length) return {message: '近两小时的趋势采样有缺口，暂无可对照的数据。'};
  const end = endedAt ?? observedAt;
  let start = -1;
  for (const [i, point] of trend.entries()) {
    if (!validTime(point?.at) || point.at < startedAt || point.at > end || i && point.at <= trend[i - 1].at) return missing;
    if (point.at < receipt.sentAt) start = i;
  }
  const before = trend[start];
  if (!before || partial(before) || receipt.sentAt - before.at > observationLimit) {
    return {message: '趋势数据有缺口，未找到提交前 10 分钟内的完整采样。'};
  }
  const complete = Math.min(end, ordersAt);
  if (complete < from) return !endedAt && state.asOf <= until ? waiting : missing;
  const basis = room.costBasis && pairedCost(room, state.asOf);
  const aligned = endedAt !== null || end === ordersAt &&
    (room.spendByAccount === undefined || matchesReports(room, null, state.asOf));
  const current = basis ? {at: basis.through, sessionSpendFen: basis.spendFen, orderCount: basis.orderCount} :
    aligned && !room.costBasis ? {at: end, sessionSpendFen: room.sessionSpendFen, orderCount: room.orderCount} : null;
  const last = Math.min(complete, until);
  let after = before;
  for (const point of trend.slice(start + 1)) {
    if (point.at > last) break;
    if (partial(point) || gap(after, point) || point.sessionSpendFen < after.sessionSpendFen ||
        point.orderCount < after.orderCount) return missing;
    after = point;
  }
  if (room.sessionSpendFen < after.sessionSpendFen || room.orderCount < after.orderCount ||
      end === after.at && room.sessionSpendFen !== after.sessionSpendFen ||
      ordersAt === after.at && room.orderCount !== after.orderCount) return missing;
  if (current && current.at >= from && current.at <= until && current.at >= after.at) {
    if (gap(after, current) || current.sessionSpendFen < after.sessionSpendFen || current.orderCount < after.orderCount ||
        current.at === after.at && (current.sessionSpendFen !== after.sessionSpendFen || current.orderCount !== after.orderCount)) {
      return missing;
    }
    return {before, after: current, spendAt: current.at, ordersAt: current.at};
  }
  const latest = trend.at(-1);
  if (!Object.hasOwn(room, 'costBasis') && !endedAt && ordersAt < observedAt && observedAt <= until &&
      latest.at === observedAt && !partial(latest) && latest.sessionSpendFen === room.sessionSpendFen &&
      latest.orderCount === room.orderCount && !gap(after, latest)) {
    return {before, after: latest, spendAt: observedAt, ordersAt};
  }
  if (after.at < from && !endedAt && state.asOf <= until) return waiting;
  if (after.at < from) return {message: '趋势数据有缺口，回读后 2 至 10 分钟内缺少完整采样。'};
  return {before, after, spendAt: after.at, ordersAt: after.at};
}

function changeColumn(label, field, format, before, after, at) {
  const delta = after[field] - before[field];
  const change = format({[field]: delta});
  return element('div', 'insight-change-column',
    element('strong', '', `${label} ${delta > 0 ? '+' : ''}${change}`),
    element('span', '', `操作前 ${time(before.at)} · ${format(before)}`),
    element('span', '', `回读后 ${time(at)} · ${format(after)}`));
}

export function observationFor(receipt, state) {
  const room = observationRoom(receipt, state);
  if (!room) return null;
  const {message, before, after, spendAt, ordersAt} = observationWindow(room, receipt, state);
  const node = element('section', 'insight-change', element('strong', '', '操作前后的场次变化'));
  if (message) {
    node.append(element('p', 'form-message', message));
    return node;
  }
  const columns = element('div', 'insight-change-metrics',
    changeColumn('本场消耗', 'sessionSpendFen', spend, before, after, spendAt),
    changeColumn('本场实单', 'orderCount', orders, before, after, ordersAt));
  node.append(columns, element('p', 'form-message', '北京时间 · 按整场累计值对照，不归因于单次调控。'));
  return node;
}

function svg(tag, attributes) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

function axis(points, field, unit, x, side, className, canvas) {
  const top = points.reduce((max, row) => metric(row[field]) ? Math.max(max, row[field]) : max, 0);
  const base = 10 ** Math.floor(Math.log10(Math.max(1, top / 2)));
  const step = top ? Math.ceil(top / (2 * base)) * base : unit;
  const y = value => 74 - 32 * value / step;
  for (const value of [0, step, 2 * step]) {
    const label = svg('text', {x, y: y(value) + 4, 'text-anchor': side, class: className});
    label.textContent = tick.format(value / unit);
    canvas.append(label);
  }
  return y;
}

function series(canvas, points, field, x, y, className) {
  const group = svg('g', {class: className});
  const complete = row => !partial(row) || field === 'sessionSpendFen' && row.spendComplete === true && metric(row[field]);
  let path = '';
  for (const [index, row] of points.entries()) {
    if (!metric(row[field])) continue;
    const before = points[index - 1];
    const join = before && complete(before) && complete(row) && !gap(before, row);
    const cy = y(row[field]);
    path += `${join ? 'L' : 'M'}${x(row)},${cy}`;
    group.append(svg('circle', {cx: x(row), cy, r: 2, class: complete(row) ? 'insight-point' : 'insight-incomplete'}));
  }
  if (path) group.prepend(svg('path', {d: path}));
  canvas.append(group);
}

function drawPlot(canvas, points, width) {
  const first = points[0].at, last = points.at(-1).at;
  const left = points.some(row => row.sessionSpendFen >= 1e14) ? 72 : 51;
  const right = width - (points.some(row => row.orderCount >= 1e12) ? 72 : 51);
  const x = row => last === first ? width / 2 : left + (right - left) * (row.at - first) / (last - first);
  canvas.setAttribute('viewBox', `0 0 ${width} 100`);
  canvas.replaceChildren();
  for (const y of [10, 42, 74]) canvas.append(svg('line', {x1: left, x2: right, y1: y, y2: y}));
  const intervals = Math.max(1, Math.min(8, Math.floor((right - left) / 72), Math.floor((last - first) / 60_000)));
  for (let i = 0; i <= (first === last ? 0 : intervals); i++) {
    const at = first + (last - first) * i / intervals;
    const label = svg('text', {x: x({at}), y: 94, 'text-anchor': 'middle'});
    label.textContent = clock.format(at);
    canvas.append(label);
  }
  for (const [index, point] of points.entries()) {
    const before = points[index - 1];
    if (before && gap(before, point)) {
      canvas.append(svg('rect', {x: x(before), width: x(point) - x(before), y: 10, height: 64, class: 'insight-gap'}));
    }
    if (partial(point)) canvas.append(svg('line', {x1: x(point), x2: x(point), y1: 8, y2: 76, class: 'insight-break'}));
  }
  const costY = axis(points, 'sessionSpendFen', 100, left - 7, 'end', 'insight-spend', canvas);
  const orderY = axis(points, 'orderCount', 1, right + 7, 'start', 'insight-orders', canvas);
  series(canvas, points, 'sessionSpendFen', x, costY, 'insight-spend');
  series(canvas, points, 'orderCount', x, orderY, 'insight-orders');
  const selection = svg('g', {class: 'insight-cursor'});
  canvas.append(selection);
  function show(row) {
    selection.replaceChildren(svg('line', {x1: x(row), x2: x(row), y1: 6, y2: 78}));
    if (metric(row.sessionSpendFen)) {
      selection.append(svg('circle', {cx: x(row), cy: costY(row.sessionSpendFen), r: 4, class: 'insight-spend'}));
    }
    if (metric(row.orderCount)) selection.append(svg('circle', {cx: x(row), cy: orderY(row.orderCount), r: 4, class: 'insight-orders'}));
  }
  const nearest = offset => points.reduce((best, row, i) =>
    Math.abs(x(row) - offset) < Math.abs(x(points[best]) - offset) ? i : best, 0);
  return {show, nearest};
}

function createTrend(heading, host) {
  const when = element('span', 'entity-id');
  const cost = element('span', 'insight-spend');
  const quantity = element('span', 'insight-orders');
  const warning = element('span', 'tag');
  const samplingHint = '曲线断开表示采样间隔过长或数据不完整，空心点表示部分数据。';
  const legend = element('div', 'insight-legend', cost, quantity, when, warning);
  const canvas = svg('svg', {'aria-hidden': true});
  const plot = element('div', 'insight-plot', canvas);
  const empty = element('p', 'insight-empty', '本场暂无趋势采样');
  plot.setAttribute('role', 'slider');
  plot.setAttribute('aria-label', '本场趋势采样点，按左右方向键查看消耗和实单');
  plot.setAttribute('aria-valuemin', '1');
  plot.tabIndex = 0;
  heading.append(legend);
  host.append(plot, empty);
  let points = [], drawing, selectedAt = null, key, hasGaps, roomWarning;

  function showStatus(selectedGap) {
    const issue = roomWarning || (selectedGap ? '该段有缺口' : '');
    warning.className = issue ? 'tag tag-warn' : 'tag tag-info';
    warning.title = roomWarning === '断线前' ? '仅显示断线前已读取的采样，重连后自动更新。' :
      roomWarning ? `本场${roomWarning}，图中显示所选时段的采样。` : '本场汇总完整。' + samplingHint;
    text(warning, issue || (hasGaps ? '历史有缺口' : ''));
  }

  function select(index) {
    const row = points[index];
    if (!row || !drawing) return;
    selectedAt = index === points.length - 1 ? null : row.at;
    const stamp = `北京时间 ${time(row.at)}`;
    const label = partial(row) ? stamp + ' · 部分数据' : stamp;
    text(when, roomWarning ? label : stamp);
    showStatus(selectedAt !== null && partial(row));
    text(cost, `消耗 ${spend(row)}`);
    text(quantity, `实单 ${orders(row)}`);
    plot.setAttribute('aria-valuenow', String(index + 1));
    const sample = `${label}，${cost.textContent}，${quantity.textContent}`;
    plot.setAttribute('aria-valuetext', sample);
    plot.title = `${sample}。消耗看左轴（元），实单看右轴（单）。`;
    drawing.show(row);
  }

  function redraw() {
    const width = plot.clientWidth;
    if (!width || !points.length) return;
    drawing = drawPlot(canvas, points, width);
    const index = points.findIndex(row => row.at === selectedAt);
    select(index < 0 ? points.length - 1 : index);
  }

  function inspect(event) {
    if (!drawing) return;
    const index = drawing.nearest(event.clientX - plot.getBoundingClientRect().left);
    if (Number(plot.getAttribute('aria-valuenow')) !== index + 1) select(index);
  }
  const latest = () => select(points.length - 1);
  plot.addEventListener('pointermove', inspect);
  plot.addEventListener('pointerdown', inspect);
  plot.addEventListener('pointerleave', event => {
    if (event.pointerType === 'mouse' && document.activeElement !== plot) latest();
  });
  plot.addEventListener('blur', latest);
  plot.addEventListener('keydown', event => {
    const index = Number(plot.getAttribute('aria-valuenow')) - 1;
    const next = {ArrowLeft: index - 1, ArrowDown: index - 1, ArrowRight: index + 1, ArrowUp: index + 1,
      Home: 0, End: points.length - 1};
    if (!Object.hasOwn(next, event.key)) return;
    event.preventDefault();
    select(Math.max(0, Math.min(next[event.key], points.length - 1)));
  });
  const observer = new ResizeObserver(redraw);
  observer.observe(plot);

  function update(room, offline) {
    const trend = chartSamples(room);
    roomWarning = offline ? '断线前' : room?.ordersPartial === true ? '订单未齐' :
      room && room.status !== 'PREPARING' && partial(room) ? '汇总不全' : '';
    const signature = JSON.stringify([trend, roomWarning]);
    if (key === signature) return;
    key = signature;
    points = Array.isArray(trend) ? trend.filter(row => validTime(row?.at)).sort((a, b) => a.at - b.at) : [];
    plot.hidden = !points.length;
    empty.hidden = !!points.length;
    hasGaps = points.some((row, i) => partial(row) || (i && gap(points[i - 1], row)));
    if (!points.length) {
      drawing = null;
      selectedAt = null;
      canvas.replaceChildren();
      for (const name of ['aria-valuemax', 'aria-valuenow', 'aria-valuetext', 'title']) plot.removeAttribute(name);
      text(when, '北京时间 —');
      showStatus(false);
      text(cost, '消耗 —');
      text(quantity, '实单 —');
      return;
    }
    plot.setAttribute('aria-valuemax', String(points.length));
    redraw();
  }
  return {update, close: () => observer.disconnect()};
}

const validGoal = goal => positive(goal?.targetCostFen) && positive(goal?.targetOrders) &&
  positive(goal.targetCostFen * goal.targetOrders);
const sameGoal = (left, right) => Boolean(left && right && left.targetCostFen === right.targetCostFen &&
  left.targetOrders === right.targetOrders);
export const decimal = fen => `${Math.floor(fen / 100)}.${String(fen % 100).padStart(2, '0')}`;
const integer = value => /^[1-9]\d*$/u.test(value.trim()) ? Number(value) : null;

export function readGoal(cost, orders) {
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/u.exec(cost.trim());
  if (!match) return null;
  const targetCostFen = Number(match[1] + (match[2] ?? '').padEnd(2, '0'));
  const goal = {targetCostFen, targetOrders: integer(orders)};
  return validGoal(goal) ? goal : null;
}

function field(inputMode, placeholder) {
  return Object.assign(element('input', ''), {type: 'text', inputMode, placeholder, maxLength: 64, autocomplete: 'off'});
}

function createGoals(save) {
  const cost = field('decimal', '最多两位小数');
  const quantity = field('numeric', '本场总单数');
  const progress = element('progress', '');
  const track = element('div', 'insight-track', progress);
  progress.setAttribute('aria-label', '本场出单进度');
  const achieved = element('p', 'insight-progress');
  const costStatus = element('p', 'form-message');
  const basis = element('p', 'insight-cost-basis');
  const message = element('p', 'form-message');
  const submit = button('保存目标', save);
  const node = element('section', 'insight-goals',
    element('div', 'section-heading', element('h3', '', '个人经营目标'), submit),
    element('div', 'insight-fields',
      element('label', 'control-field', '目标实单成本（元/单）', cost),
      element('label', 'control-field', '目标出单量（单）', quantity)),
    message, element('div', 'insight-achieved', achieved, track, costStatus, basis));
  let editing = false;
  const value = () => readGoal(cost.value, quantity.value);
  node.addEventListener('input', () => { editing = true; });

  function sync(goal, saved) {
    if (saved && sameGoal(value(), goal)) editing = false;
    if (editing) return;
    const amount = goal ? decimal(goal.targetCostFen) : '';
    const total = goal ? String(goal.targetOrders) : '';
    if (cost.value !== amount) cost.value = amount;
    if (quantity.value !== total) quantity.value = total;
  }

  function update({room, roomCost}, saved, busy, canConfirmGoal) {
    const goal = value();
    const same = sameGoal(goal, saved);
    const confirm = same && canConfirmGoal && room.status === 'LIVING';
    text(submit, confirm ? '确认本场目标' : '保存目标');
    submit.disabled = busy || !goal || same && !confirm;
    const invalid = !goal && (cost.value || quantity.value);
    text(message, invalid ? '请填写正数成本和正整数单量，成本最多两位小数，合计金额须在安全范围内。' :
      confirm ? '已带入常用目标。确认后，知识库从现在起按此目标验证本场。' :
      same ? '已保存个人目标。新场次仅在主播和全部关联户一致、核算完整时自动沿用。' :
        '保存后可跨场使用。目标不授权任何广告操作。');
    message.dataset.tone = invalid ? 'bad' : '';
    track.hidden = basis.hidden = !goal;
    progress.hidden = !goal || partial(room);
    text(basis, !progress.hidden && roomCost ? costDetails(roomCost) : '');
    if (progress.hidden) {
      progress.removeAttribute('value');
      progress.removeAttribute('max');
      text(achieved, !goal ? '填写目标后查看本场进度' : room.ordersPartial === true ?
        '本场订单回执不完整，进度待核实' : '本场数据有缺口，进度待核实');
      text(costStatus, goal ? '实单成本待核实' : '');
      return;
    }
    progress.max = goal.targetOrders;
    progress.value = room.orderCount;
    const ratio = Math.floor(room.orderCount / goal.targetOrders * 1000) / 10;
    text(achieved, `${same ? '本场实单' : '按输入目标'} ${orders(room)} / ${count.format(goal.targetOrders)} 单（${ratio}%）`);
    text(costStatus, goalCostStatus(roomCost, room.orderCount, goal.targetCostFen));
  }
  function reset() {
    editing = false;
    sync(null, false);
    text(achieved, '');
    text(costStatus, '');
    text(basis, '');
    text(message, '');
    progress.removeAttribute('value');
    progress.removeAttribute('max');
  }
  return {node, sync, value, update, reset};
}

const adviceActions = new Map([['pause', '建议暂停'], ['enable', '建议开启'], ['wait', '继续观察'], ['hold', '维持现状']]);
const adviceAliases = new Map([['standard', '智擎项目'], ['marketing', '标准单元'], ['task', '溢价任务']]);
const adviceLine = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit;

const adviceSubject = /(?:智擎项目|标准单元|标准项目|溢价任务|广告户|素材)\d+/gu;
const adviceFallback = '本机提示 · 本轮文字无法核实，请查看采样读数和开关。';

function unsafeAnalysis(text) {
  const line = text.normalize('NFKC').replace(/[^\p{L}\p{N},。;!?]/gu, '');
  return /回读|执行|写入|已提交|已下发|已生效|操作成功|已授权|授权成功|执行结果|回执显示|已为您|已帮|已将|已把|平台确认|操作完成|无需确认|名称为|项目名为|广告名为/u.test(line) ||
    /(?:我|我们|自动|已经|刚刚?|平台|系统|成功).{0,10}(?:启用|关停|停用|暂停|开启|关闭|提交|改为|调价)|(?:暂停|开启|关闭|调整|调价|修改|操作|关停).{0,10}(?:成功|完成|生效|完毕|确认无误)/u.test(line);
}

export function safeAnalysisText(value) {
  return unsafeAnalysis(value) ? adviceFallback : value;
}

const factLabels = {
  spend: ['当日消耗', 'spendFen'], paid: ['当日平台归因付费', 'paid'], clicks: ['当日点击', 'clicks'],
  shows: ['当日展示', 'shows'], bid: ['出价', 'bidFen'], budget: ['预算', 'budgetFen'], rate: ['增幅', 'rate'],
};
const factState = enabled => enabled == null ? '未核实' : enabled ? '已开启' : '已关闭';

function factLine(facts, key) {
  if (key === 'state') return '开关' + factState(facts.enabled);
  if (key === 'parent') return facts.parent && facts.parent + factState(facts.parentEnabled);
  if (!Object.hasOwn(factLabels, key)) return null;
  const [label, field] = factLabels[key];
  const value = facts[field];
  if (value === null) return label + '未提供';
  if (key === 'rate') return Number.isFinite(value) && value >= 0 ? label + ' ' + value + '%' : null;
  if (!metric(value)) return null;
  return label + ' ' + (field.endsWith('Fen') ? decimal(value) + ' 元' : value + ' 次');
}

function validFacts(row) {
  const {facts} = row;
  if (!facts || facts.alias !== row.alias || facts.enabled !== row.enabled) return false;
  if (row.edition !== 'standard' && (!/^(?:智擎项目|标准项目)[1-9]\d?$/u.test(facts.parent) ||
      (row.edition === 'task') !== facts.parent.startsWith('智擎项目') ||
      facts.parentEnabled !== null && typeof facts.parentEnabled !== 'boolean' ||
      Object.hasOwn(row, 'parentEnabled') && row.parentEnabled !== facts.parentEnabled)) return false;
  return ['spendFen', 'paid', 'shows', 'clicks', 'bidFen', 'budgetFen'].every(key => facts[key] === null || metric(facts[key]));
}

function validAdviceLine(value, row, byAlias) {
  if (unsafeAnalysis(value)) return false;
  const aliases = value.normalize('NFKC').match(adviceSubject) ?? [];
  if (aliases.some(alias => alias !== row.alias && alias !== row.facts?.parent && !alias.startsWith('素材') &&
      !(aliases.includes(row.alias) && byAlias?.get(alias)?.accountId === row.accountId ||
        byAlias?.get(alias)?.facts?.parent === row.alias))) return false;
  for (const part of value.split('。')) {
    const rest = part.normalize('NFKC').replace(adviceSubject, '').replace(/\d+(?:分钟|小时|秒)后/gu, '');
    if (!/[\d\p{Sc}]|已开启|已关闭|已暂停|当前关闭|当前开启/u.test(rest)) continue;
    const alias = part.match(adviceSubject)?.[0];
    const source = alias === row.alias ? row : byAlias?.get(alias);
    if (source && validFacts(source) && part.startsWith(alias)) {
      const allowed = ['state', ...Object.keys(factLabels)].map(key => factLine(source.facts, key));
      if (part.slice(alias.length).split('，').every(line => allowed.includes(line))) continue;
    }
    if (validFacts(row) && (part === row.facts.parent + '开关' + factState(row.facts.parentEnabled) ||
        /^素材\d+当日(?:消耗|点击|展示|平台归因付费) /u.test(part) ||
        /^同期实单成本约 \d+\.\d\d 元\/单$/u.test(part))) continue;
    return false;
  }
  return true;
}

export function advicePresentation(row, byAlias) {
  const selected = row.basis ?? ['spend', 'paid'];
  const verified = validFacts(row);
  const facts = verified && Array.isArray(selected) && selected.length <= 9 ?
    selected.map(key => factLine(row.facts, key)).filter(Boolean).join('，') : '';
  const ready = !row.missing && (!row.facts || verified) &&
    validAdviceLine(row.reason, row, byAlias) && validAdviceLine(row.recheck, row, byAlias);
  if (ready) return {...row, facts};
  const missing = row.missing && !unsafeAnalysis(row.missing) ? row.missing : '建议与本轮事实无法核对。';
  return {...row, facts, action: null, reason: null, recheck: null, missing};
}

function presentedAdvice(rows) {
  const byAlias = new Map(rows.map(row => [row.alias, row]));
  return rows.map(row => advicePresentation(row, byAlias));
}

function validAdvice(rows, accounts) {
  if (!Array.isArray(rows) || rows.length > 288) return false;
  const aliases = new Set();
  for (const row of rows) {
    const match = typeof row?.alias === 'string' && /^(智擎项目|标准单元|溢价任务)([1-9]\d?)$/u.exec(row.alias);
    if (!match || +match[2] > 96 || match[1] !== adviceAliases.get(row.edition) || aliases.has(row.alias) ||
        !validId(row.accountId) || !accounts.has(row.accountId) || !validId(row.id) || !validId(row.projectId) ||
        row.enabled !== null && typeof row.enabled !== 'boolean') return false;
    aliases.add(row.alias);
    if (row.action === null && row.reason === null && row.recheck === null && adviceLine(row.missing, 80)) continue;
    if (!adviceActions.has(row.action) || row.action === 'enable' && row.enabled !== false ||
        row.action === 'pause' && row.enabled !== true || row.action === 'hold' && row.enabled === null ||
        !adviceLine(row.reason, 160) || !adviceLine(row.recheck, 160) || row.missing !== null) return false;
  }
  return true;
}

let disclosureId = 0;
function adviceDisclosure(label, contents) {
  const body = element('div', '');
  body.hidden = true;
  body.id = `advice-${++disclosureId}`;
  const toggle = button(label, () => {
    body.hidden = !body.hidden;
    toggle.setAttribute('aria-expanded', String(!body.hidden));
    if (body.hidden) body.replaceChildren();
    else body.append(contents());
  });
  toggle.className = 'text-button advice-toggle';
  toggle.setAttribute('aria-controls', body.id);
  toggle.setAttribute('aria-expanded', 'false');
  return element('div', 'advice-disclosure', toggle, body);
}

export function analysisParts(value) {
  value = safeAnalysisText(value);
  const [lead, ...sections] = value.split(/\r?\n\r?\n(?=注意事项 · |开场参考 · |历史复核 · |投手经验 · )/u);
  const notes = [], history = [];
  let judgment = lead;
  const legacy = /^([^\n]*调控建议仅供预演。[^\n]*)\r?\n\r?\n([\s\S]+)$/u.exec(lead);
  if (legacy) {
    notes.push(legacy[1]);
    judgment = legacy[2];
  }
  for (const section of sections) {
    const split = section.indexOf(' · ');
    const title = section.slice(0, split), content = section.slice(split + 3);
    if (title === '注意事项') notes.push(content);
    else history.push({title, content});
  }
  const progress = /^(?:核算至 \d\d:\d\d:\d\d（\d+ 单），实单成本约 |本场实单 \d+\/\d+ 单，)[^\n]+。\r?\n/u.exec(judgment)?.[0];
  if (progress) judgment = judgment.slice(progress.length);
  return {judgment, progress: progress?.trim(), history, notes};
}

function secondaryNotice(line) {
  return /^广告户\d+的[^，。\n]+，本轮已省略该户素材。$/u.test(line) ||
    line === '部分广告明细缺失、已过期或无法核实归属。' || line === '本轮未取得可逐条分析的广告明细。' ||
    /^本轮 \d+ 个对象中有 \d+ 条建议缺失。$/u.test(line) ||
    /^本轮最多按户读取 \d+ 户明细，按当日消耗从高到低选取。$/u.test(line) ||
    /^(?:明细读取达到 \d+ MiB 上限|本轮明细读取超时)，部分广告户未读取。$/u.test(line) ||
    line === '中心返回的部分广告明细已截断。' || line === '广告明细达到分析上限，优先保留消耗较高的对象。';
}

function progressNote(progress) {
  const match = /^核算至 (\d\d:\d\d:\d\d)（(\d+) 单），实单成本约 (\d+\.\d\d 元\/单)，([^。]+)。本场实单 (\d+\/\d+) 单，([^。]+)。(.*)$/u.exec(progress);
  if (!match || match[2] !== match[5].split('/')[0]) return element('p', 'analysis-progress', progress);
  const [, clock, , average, distance, count, gap, check] = match;
  const node = element('div', 'analysis-progress analysis-values',
    element('span', '', '实单成本约 ', element('strong', '', average), ' · ' + distance),
    element('span', '', '本场实单 ', element('strong', '', count + ' 单'), ' · ' + gap),
    element('span', 'analysis-asof', '核算至 ' + clock));
  if (check) node.append(element('span', 'analysis-limit', check));
  return node;
}

function historicalNote({title, content}) {
  const version = title === '投手经验' && /^第 (\d+) 版，按本场条件评分 (\d+) 分。(GPT 参考了这条经验。)?/u.exec(content);
  const node = element('p', 'analysis-history');
  if (version) {
    node.append(element('span', 'analysis-heading', element('strong', '', title),
      element('span', '', '按本场条件 ' + version[2] + ' 分 · 第 ' + version[1] + ' 版'),
      ...(version[3] ? [element('span', 'analysis-used', 'GPT 已参考')] : [])));
  } else node.append(element('strong', '', title + ' · '));
  const evidence = version ? content.slice(version[0].length) : content;
  for (const phrase of evidence.split(/(反例窗口[^。\n]*。|整场变化无法归因到单个广告或动作。)/u)) {
    if (phrase.startsWith('反例窗口')) node.append(element('span', 'analysis-counterexample', phrase));
    else if (phrase.startsWith('整场变化无法归因')) node.append(element('span', 'analysis-caveat', phrase));
    else node.append(phrase);
  }
  return node;
}

export function analysisSummary(record, showTime) {
  const {judgment, progress, history, notes} = analysisParts(record.text);
  const heading = element('div', 'analysis-heading', element('strong', '', '本轮判断与复查'),
    element('span', '', '只读'));
  if (showTime) heading.append(element('span', '', '采样 ' + time(record.at)));
  const node = element('section', 'analysis-summary', heading, element('p', 'insight-record-text', judgment));
  const actions = element('div', 'analysis-actions');
  const advice = presentedAdvice(record.advice ?? []);
  for (const [action, label] of adviceActions) {
    const total = advice.filter(row => row.action === action).length;
    if (total) actions.append(element('span', '', `${label} ${total} 项`));
  }
  if (actions.childElementCount) node.append(actions);
  if (progress) node.append(progressNote(progress));
  const secondary = [], visible = [];
  for (const line of notes.flatMap(note => note.split(/(?<=。)/u))) {
    (secondaryNotice(line) ? secondary : visible).push(line);
  }
  if (visible.length) node.append(element('p', 'advice-warning', '注意事项 · ' + visible.join('')));
  if (history.length) node.append(element('div', 'analysis-references-text', ...history.map(historicalNote)));
  if (secondary.length) node.append(adviceDisclosure(`明细提示（${secondary.length} 条）`,
    () => element('div', 'analysis-notes', ...secondary.map(line => element('p', '', line)))));
  return node;
}

function adviceItem(row) {
  const state = row.enabled === null ? '开关未核实' : row.enabled ? '已开启' : '已关闭';
  const identity = element('div', 'advice-identity', element('strong', '', row.alias),
    element('span', 'entity-id', `分析时${state}`));
  const facts = row.facts ? [element('dt', '', '当轮事实'), element('dd', '', row.facts)] : [];
  if (row.missing) return element('li', 'advice-item', identity, element('div', '',
    element('dl', 'advice-basis', ...facts), element('p', 'advice-warning', row.missing)));
  const tag = row.action === 'pause' ? 'tag-warn' : row.action === 'enable' ? 'tag-info' : '';
  identity.append(element('span', `tag ${tag}`, adviceActions.get(row.action)));
  return element('li', 'advice-item', identity, element('dl', 'advice-basis',
    ...facts, element('dt', '', '建议原因'), element('dd', '', row.reason),
    element('dt', '', '复查条件'), element('dd', '', row.recheck)));
}

function adviceReference(row) {
  const ids = element('div', 'advice-ids', element('span', '', `广告户号 ${row.accountId}`),
    element('span', '', `对象 ID ${row.id}`));
  if (row.projectId !== row.id) ids.append(element('span', '', `项目 ID ${row.projectId}`));
  return element('li', 'advice-item', element('strong', '', row.alias), ids);
}

function adviceList(label, rows, render) {
  const node = element('ul', 'advice-list', ...rows.map(render));
  node.setAttribute('aria-label', label);
  return node;
}

function adviceView(rows, goal, history) {
  const node = element('section', 'insight-advice');
  node.setAttribute('aria-label', '广告分析建议');
  rows = presentedAdvice(rows);
  const ready = [...adviceActions.keys()].flatMap(action => rows.filter(row => row.action === action));
  const missing = rows.filter(row => row.missing);
  node.append(element('strong', '', `逐条广告建议 · ${ready.length} / ${rows.length} 条有效`));
  if (typeof goal === 'string' && goal) node.append(element('p', 'advice-goal', `本轮经营目标 · ${goal}`));
  if (!rows.length) {
    node.append(element('p', 'form-message', '本轮暂无逐条广告建议。'));
    return node;
  }
  node.append(element('p', 'form-message', '本轮只提供建议，不会调整投放。匿名序号仅对应本轮对象。'));
  if (missing.length) node.append(element('p', 'advice-warning', `GPT 漏回或建议无效，${missing.length} 项待补。`));
  if (ready.length) node.append(adviceList('本轮广告建议', ready.slice(0, 3), adviceItem));
  if (ready.length > 3) node.append(adviceDisclosure(`其他广告建议（${ready.length - 3} 条）`,
    () => adviceList('其他广告建议', ready.slice(3), adviceItem)));
  if (missing.length) node.append(adviceDisclosure(`待补建议的广告（${missing.length} 条）`,
    () => adviceList('待补建议的广告', missing, adviceItem)));
  if (history) node.append(adviceDisclosure(`本轮对象对照表（${rows.length} 项）`,
    () => adviceList('本轮对象对照表', rows, adviceReference)));
  return node;
}

let displayedAdvice;
export function renderAdvice(rows, references, goal) {
  const host = document.getElementById('analysis-advice');
  if (!host) return;
  if (rows == null) {
    displayedAdvice = null;
    host.hidden = true;
    host.replaceChildren();
    return;
  }
  if (displayedAdvice?.rows === rows && displayedAdvice.references === references && displayedAdvice.goal === goal) return;
  const refs = new Map(Array.isArray(references) ? references.map(row => [row?.alias, row]) : []);
  const accounts = new Set([...refs.values()].map(row => row?.accountId));
  const exact = references?.length === refs.size && validAdvice(rows, accounts) && rows.length === refs.size && rows.every(row =>
    ['accountId', 'edition', 'id', 'projectId', 'enabled', 'parentEnabled'].every(field => row[field] === refs.get(row.alias)?.[field]));
  displayedAdvice = {rows, references, goal};
  host.hidden = false;
  host.replaceChildren(exact ? adviceView(rows, goal, false) : element('p', 'advice-warning', '本轮对象或建议格式无法核实，已隐藏逐条建议。'));
}

function historyEntry(row, open) {
  const caption = `采样 ${time(row.at)} · 消耗 ${spend(row)} · 实单 ${orders(row)}${partial(row) ? ' · 部分数据' : ''}`;
  const entry = element('details', '', element('summary', '', caption));
  entry.dataset.at = String(row.at);
  entry.addEventListener('toggle', () => {
    const previous = entry.querySelector('.insight-record-body');
    if (!entry.open) return previous?.remove();
    if (previous) return;
    const body = element('div', 'insight-record-body', analysisSummary(row, false));
    if (row.advice) {
      const goal = row.goal && `实单成本 ${roomMoney(row.goal.targetCostFen)}/单 · 出单 ${count.format(row.goal.targetOrders)} 单`;
      body.append(adviceView(row.advice, goal, true));
    }
    entry.append(body);
  });
  entry.open = open;
  return entry;
}

function createHistory(clear) {
  const title = element('h3', '');
  const empty = element('p', 'form-message', '本场暂无只读分析记录。');
  const remove = button('清空本场记录', () => {
    if (window.confirm('清空本场的只读分析记录？清空后无法恢复，个人目标和监控状态将保留。')) clear();
  });
  const entries = element('div', 'insight-records');
  const node = element('section', 'insight-history', element('div', 'section-heading', title, remove), entries, empty);
  const signatures = new WeakMap();
  let previous;
  function update(rows, busy) {
    remove.disabled = busy || !rows.length;
    if (rows === previous) return;
    previous = rows;
    text(title, `本场分析记录（${rows.length}）`);
    node.classList.toggle('with-advice', rows.some(row => row.advice));
    entries.hidden = !rows.length;
    empty.hidden = !!rows.length;
    const times = new Set(rows.map(row => String(row.at)));
    for (const entry of [...entries.children]) {
      if (!times.has(entry.dataset.at)) entry.remove();
    }
    const latest = entries.firstElementChild;
    const follow = !latest || latest.open && !entries.scrollTop && !entries.contains(document.activeElement);
    if (follow && latest && latest.dataset.at !== String(rows[0].at)) latest.open = false;
    for (const [index, row] of rows.entries()) {
      let entry = entries.querySelector(`[data-at="${row.at}"]`);
      const signature = JSON.stringify(row);
      if (signatures.get(entry) !== signature) {
        const next = historyEntry(row, entry?.open ?? (follow && !index));
        signatures.set(next, signature);
        entry?.replaceWith(next);
        entry = next;
      }
      const before = entries.children[index];
      if (before !== entry) entries.insertBefore(entry, before ?? null);
    }
  }
  return {node, update};
}

function createMonitor(start) {
  const status = element('span', 'status-dot');
  const detail = element('p', 'form-message');
  detail.setAttribute('role', 'status');
  const schedule = element('p', 'form-message');
  const submit = button('开始只读分析', start);
  submit.setAttribute('aria-haspopup', 'dialog');
  const node = element('section', 'insight-analysis',
    element('div', 'section-heading', element('h3', '', '定期只读分析'), status), detail, schedule, submit);

  function update(context, monitor, busy) {
    const running = monitor?.state === 'running';
    const error = monitor?.state === 'error';
    const unknown = !running && ['unknown', 'analysis'].includes(context.mode);
    text(status, running ? '只读分析中' : error ? '分析异常' : unknown ? '状态待核实' : monitor ? '已停止' : '未启动');
    status.dataset.tone = running ? 'good' : error ? 'bad' : unknown ? 'warn' : '';
    text(detail, monitor?.message ?? '');
    const next = monitor?.nextAt ? `下次检查 ${time(monitor.nextAt)} · ` : '';
    const end = running && (monitor.expiresAt === null ? '分析至本场下播，届时自动停止' : `到期 ${cutoff.format(monitor.expiresAt)}，提前下播自动停止`);
    text(schedule, running ? `北京时间 · ${next}${end}，可随时手动停止。分析沿用启动时的目标。` : '');
    submit.hidden = running;
    submit.disabled = busy || !context.online || context.mode !== 'monitor' ||
      context.room.status !== 'LIVING' || context.room.endedAt !== null;
  }

  function reset() {
    for (const label of [status, detail, schedule]) text(label, '');
    submit.disabled = true;
  }
  return {node, update, reset};
}

function historyRecords(result, room) {
  const {records, missingAdvice = []} = result;
  if (!Array.isArray(records) || records.length > 60 || !Array.isArray(missingAdvice) || missingAdvice.length > records.length) return null;
  const missing = new Map();
  for (const item of missingAdvice) {
    if (!validTime(item?.at) || missing.has(item.at) || !Array.isArray(item.advice) || item.advice.some(row => !row?.missing)) return null;
    missing.set(item.at, item);
  }
  const accounts = new Set(validIds(room.accountIds) ? room.accountIds : []);
  const rows = [];
  for (const row of records) {
    if (!validTime(row?.at) || row.at < room.startedAt || rows.length && row.at >= rows.at(-1).at || typeof row.text !== 'string' ||
        row.orderCount !== null && !metric(row.orderCount) || row.sessionSpendFen !== null && !metric(row.sessionSpendFen) ||
        typeof row.partial !== 'boolean') return null;
    const extra = missing.get(row.at);
    if (extra && row.advice != null) return null;
    missing.delete(row.at);
    const advice = extra?.advice ?? row.advice, goal = extra?.goal ?? row.goal;
    if (goal != null && !validGoal(goal) || advice != null && !validAdvice(advice, accounts)) return null;
    rows.push(extra ? {...row, advice, goal} : row);
  }
  return missing.size ? null : rows;
}

export function validPersonalResult(result, roomId, input) {
  if (result?.ok !== true || result.roomId !== roomId || result.goal !== null && !validGoal(result.goal)) return false;
  if (result.canConfirmGoal !== undefined && (result.canConfirmGoal !== true || !result.goal)) return false;
  const {monitor} = result;
  if (input.action === 'save' && !sameGoal(input, result.goal) ||
      input.action === 'start' && (!monitor || (input.durationMinutes === null) !== (monitor.expiresAt === null)) ||
      input.action === 'stop' && monitor?.state === 'running') return false;
  if (monitor !== null && (!['running', 'stopped', 'error'].includes(monitor?.state) ||
      typeof monitor.message !== 'string' || monitor.expiresAt !== null && !validTime(monitor.expiresAt) ||
      monitor.nextAt !== null && !validTime(monitor.nextAt))) return false;
  return true;
}

function createPersonal(host, actions, roomId) {
  const toggle = button('个人目标与只读分析', () => setExpanded(panel.hidden));
  function setExpanded(expanded) {
    panel.hidden = !expanded;
    if (!context.online && !panel.hidden && !notice) uncertain = true;
    toggle.setAttribute('aria-expanded', String(!panel.hidden));
    if (panel.hidden) {
      if (data) data.records = null;
      history.update([], false);
    }
    clearTimeout(timer);
    render();
    if (!panel.hidden && context.online) void send({action: 'get'});
    else schedule(false);
  }
  toggle.setAttribute('aria-controls', 'insight-personal');
  toggle.setAttribute('aria-expanded', 'false');
  const stop = button('停止只读分析', () => void send({action: 'stop'}));
  const badge = element('span', 'status-dot', '只读分析中');
  badge.dataset.tone = 'good';
  actions.append(badge, stop, toggle);
  const refresh = button('刷新个人数据', () => void send({action: 'get'}));
  const message = element('p', 'form-message');
  message.setAttribute('role', 'status');
  const goals = createGoals(() => {
    const goal = goals.value();
    if (goal) void send({action: 'save', ...goal});
  });
  const monitor = createMonitor(() => {
    const goal = goals.value();
    context.openRoomGoal(roomId, 'analysis', sameGoal(goal, data?.goal) ? null : goal);
  });
  const history = createHistory(() => void send({action: 'clear'}));
  const editor = element('div', 'insight-editor', history.node, goals.node, monitor.node);
  const panel = element('div', 'insight-personal', element('div', 'section-heading', message, refresh), editor);
  panel.id = 'insight-personal';
  panel.tabIndex = -1;
  panel.setAttribute('role', 'region');
  panel.setAttribute('aria-label', '本场个人目标与定期只读分析');
  panel.hidden = true;
  host.append(panel);
  let context, data, pending, timer, uncertain = false, notice = '', error = '';
  let revision = 0;

  function schedule(initial) {
    clearTimeout(timer);
    const running = data?.monitor?.state === 'running';
    if (!context.online || !data || pending || panel.hidden && !running) return;
    const delay = initial ? 2000 : running ? 10_000 : 30_000;
    timer = setTimeout(() => void send({action: 'get'}), delay);
  }

  function discard() {
    data = null;
    goals.reset();
    monitor.reset();
    history.update([], false);
    context.latestAnalysis?.(context.room, null);
  }

  function render() {
    const running = data?.monitor?.state === 'running';
    const loading = pending?.action === 'get';
    const busy = Boolean(pending) && !loading;
    badge.hidden = !running || !panel.hidden;
    stop.hidden = !running && !uncertain;
    stop.disabled = pending?.action === 'stop';
    editor.hidden = !data?.records;
    refresh.hidden = !context.online;
    refresh.disabled = busy || loading && editor.hidden;
    panel.setAttribute('aria-busy', String(!!pending));
    message.dataset.tone = error ? 'bad' : '';
    const {anchorName, name, startedAt} = context.room;
    const scope = [anchorName || name, validTime(startedAt) && `${time(startedAt)} 开播`, '本机个人设置', '北京时间'];
    const hint = context.online ? scope.filter(Boolean).join(' · ') : '中心连接或授权目录暂不可用，可在本机停止本场只读分析。';
    const progress = pending?.action === 'stop' ?
      '正在停止本场只读分析…' : loading && editor.hidden ? '正在读取本场个人数据…' : '';
    text(message, error || progress || notice || hint);
    if (data) monitor.update(context, data.monitor, busy);
    if (editor.hidden) return;
    goals.update(context, data.goal, busy, data.canConfirmGoal);
    if (panel.hidden) return;
    history.update(data.records, busy);
  }

  async function send(input) {
    const {action} = input;
    const stopping = action === 'stop';
    const requested = revision;
    if (pending?.action === 'stop') return;
    if (!stopping && (!context.online || pending && (action === 'get' || pending.action !== 'get'))) return;
    const wasRunning = data?.monitor?.state === 'running';
    clearTimeout(timer);
    pending = input;
    if (action !== 'get') notice = '';
    error = '';
    render();
    try {
      const result = await context.post({...input, roomId});
      if (pending !== input) return;
      if (requested !== revision && !stopping) {
        pending = null;
        return send({action: 'get'});
      }
      const records = validPersonalResult(result, roomId, input) && historyRecords(result, context.room);
      if (!records) throw new Error('个人数据回执无效');
      uncertain = false;
      if (stopping) {
        notice = '本场只读分析已停止。';
        if (data) data.monitor = result.monitor;
      } else {
        data = {goal: result.goal, canConfirmGoal: result.canConfirmGoal === true, monitor: result.monitor,
          records: panel.hidden ? null : records};
        goals.sync(data.goal, action === 'save');
        if (action === 'save') notice = '个人目标已保存。';
        context.latestAnalysis(context.room, records[0]);
        if (action === 'clear') notice = '本场分析记录已清空。';
      }
    } catch (cause) {
      if (pending !== input) return;
      uncertain = true;
      discard();
      error = Number.isInteger(cause?.status) && /\p{Script=Han}/u.test(cause.message) ?
        cause.message : '本机个人数据回执异常，请刷新核对状态。';
    }
    pending = null;
    render();
    if (stopping || wasRunning && data?.monitor?.state !== 'running') context.onModesChange?.(roomId);
    if (stopping && !panel.hidden && context.online && !error) return send({action: 'get'});
    schedule(!wasRunning && data?.monitor?.state === 'running');
  }

  function update(next) {
    const changed = context && context.online !== next.online;
    const scopeChanged = context?.online && next.online && context.personalScope !== next.personalScope;
    const ended = context?.room.status === 'LIVING' && next.room.status !== 'LIVING';
    const started = context?.mode !== 'analysis' && next.mode === 'analysis' && data?.monitor?.state !== 'running';
    if (changed && !next.online) uncertain = !panel.hidden || data?.monitor?.state === 'running';
    context = next;
    if (changed) {
      clearTimeout(timer);
      if (pending?.action !== 'stop') pending = null;
      notice = error = '';
      discard();
    } else if (scopeChanged) {
      revision++;
      clearTimeout(timer);
      if (pending?.action === 'get') pending = null;
      if (data?.records) data.records = [];
      history.update([], false);
      context.latestAnalysis?.(context.room, null);
    }
    render();
    if (next.online && (started || (!panel.hidden || data?.monitor?.state === 'running') && (changed || ended || scopeChanged))) {
      void send({action: 'get'});
    }
  }

  function close() {
    clearTimeout(timer);
    pending = null;
  }
  function open() {
    setExpanded(true);
    panel.focus({preventScroll: true});
    panel.scrollIntoView({block: 'start'});
  }
  function refreshStatus(started) {
    if (panel.hidden && !data && !pending && !started) return;
    if (pending?.action === 'get') pending = null;
    if (!started) {
      if (context.online) void send({action: 'get'});
      return;
    }
    notice = error = '';
    uncertain = false;
    data ??= {goal: null, records: null};
    data.monitor = started;
    render();
    schedule(true);
  }
  editor.addEventListener('input', () => {
    notice = '';
    render();
  });
  return {update, close, open, refreshStatus};
}

const decisionLifetime = 7 * 24 * 60 * 60_000;
const decisionEditions = new Map([['standard', '智擎项目'], ['marketing', '标准版单元'], ['task', '智擎定向溢价任务']]);
const decisionPhases = new Map([['hold', '维持投放'], ['decided', '提交前决策'], ['verified', '已核实'], ['unconfirmed', '结果待核实']]);
const decisionFields = ['at', 'accountId', 'action', 'edition', 'id', 'previous', 'next', 'orderCount',
  'sessionSpendFen', 'targetOrders', 'targetCostFen', 'phase', 'requestId'];
const validRate = value => Number.isInteger(value) && value >= 5 && value <= 50;

function validDecision(row, accounts, room, now) {
  if (!row || Object.keys(row).length !== decisionFields.length || !decisionFields.every(key => Object.hasOwn(row, key)) ||
      !validTime(row.at) || row.at < room.startedAt || row.at > now ||
      !(row.action === 'hold' && row.accountId === null && accounts.size === room.accountIds.length || accounts.has(row.accountId)) ||
      !validGoal(row) || !metric(row.sessionSpendFen) || !metric(row.orderCount)) return false;
  const {action, edition, id, previous, next, phase, requestId} = row;
  if (action === 'hold') return phase === 'hold' && [edition, id, previous, next, requestId].every(value => value === null);
  if (!decisionEditions.has(edition) || !validId(id) || !decisionPhases.has(phase) || phase === 'hold' ||
      phase === 'decided' && requestId !== null ||
      (requestId !== null || phase === 'verified') && !validId(requestId)) return false;
  if (action === 'budget' || action === 'bid') return positive(previous) && positive(next) && previous !== next;
  if (action === 'adjust') return edition === 'task' && validRate(previous) && validRate(next) && previous !== next;
  return action === 'enable' && previous === false && next === true || action === 'pause' && previous === true && next === false;
}

function decisionEntry(row) {
  const {action, previous, next, phase, requestId} = row;
  const tone = phase === 'unconfirmed' ? 'tag-warn' : phase === 'verified' ? 'tag-live' : '';
  const heading = element('div', 'insight-decision-heading',
    element('span', `tag ${tone}`, decisionPhases.get(phase)),
    element('span', 'entity-id', time(row.at)));
  const identity = element('div', 'insight-decision-identity', element('span', '', row.accountId === null ? '整个直播间' : `广告户 ${row.accountId}`));
  if (action !== 'hold') {
    const change = action === 'budget' || action === 'bid' ?
      `调整${action === 'budget' ? '预算' : '出价'} ${roomMoney(previous)} → ${roomMoney(next)}` :
      action === 'adjust' ? `调整溢价 ${previous}% → ${next}%` :
      action === 'enable' ? '开启投放（关闭 → 开启）' : '暂停投放（开启 → 关闭）';
    heading.append(element('strong', '', change));
    identity.append(element('span', '', `${decisionEditions.get(row.edition)} ${row.id}`));
  }
  if (requestId) identity.append(element('span', 'entity-id', `请求号 ${requestId}`));
  const basis = element('div', 'insight-decision-basis',
    element('span', '', `当时目标 · 实单成本 ${roomMoney(row.targetCostFen)}/单 · 出单 ${count.format(row.targetOrders)} 单`),
    element('span', '', `决策依据 · 本场消耗 ${spend(row)} · 实单 ${orders(row)}`));
  const entry = element('article', 'insight-decision', heading, identity, basis);
  if (phase === 'unconfirmed') {
    const lookup = requestId ? '原请求号' : '广告户、对象和时间';
    entry.append(element('p', 'insight-unconfirmed', `请在「调控历史」按${lookup}复核，勿重复提交。`));
  }
  return entry;
}

function decisionAccess(room, online, demo, controlAccountIds, postDecisions) {
  if (demo !== false || online !== true || typeof postDecisions !== 'function' ||
      room.partial !== false || !['LIVING', 'END'].includes(room.status) ||
      !validId(room.anchorId) || !validTime(room.startedAt) || typeof room.awemeId !== 'string' ||
      !/^[^\s\p{C}]{1,128}$/u.test(room.awemeId) || !validIds(room.accountIds) || !validIds(controlAccountIds)) return [];
  const controls = new Set(controlAccountIds);
  return room.accountIds.filter(id => controls.has(id)).sort();
}

function createDecisions(host, actions, room, accountIds, postDecisions, businessNow) {
  const {roomId} = room;
  const accounts = new Set(accountIds);
  const toggle = button('托管决策记录', () => panel.hidden ? void open() : collapse());
  const message = element('p', 'form-message');
  message.setAttribute('role', 'status');
  const list = element('div', 'insight-decision-list');
  list.setAttribute('role', 'region');
  list.setAttribute('aria-label', '本场托管决策记录');
  list.tabIndex = 0;
  const panel = element('section', 'insight-decisions',
    element('div', 'section-heading', element('h3', '', '本场托管决策'), element('span', 'entity-id', `房间 ${roomId} · 北京时间`)),
    message, list);
  panel.id = 'insight-decisions';
  panel.hidden = true;
  toggle.setAttribute('aria-controls', panel.id);
  toggle.setAttribute('aria-expanded', 'false');
  actions.append(toggle);
  host.append(panel);
  let request, expiration, checkExpiry;

  function collapse() {
    request = null;
    checkExpiry = null;
    clearTimeout(expiration);
    panel.hidden = true;
    toggle.setAttribute('aria-expanded', 'false');
    list.replaceChildren();
    text(message, '');
  }

  function show(rows) {
    const cutoff = businessNow() - decisionLifetime;
    const visible = rows.filter(row => row.at > cutoff);
    list.replaceChildren(...visible.map(decisionEntry));
    function expire() {
      clearTimeout(expiration);
      const now = businessNow();
      while (visible.length && visible.at(-1).at <= now - decisionLifetime) {
        visible.pop();
        list.lastElementChild.remove();
      }
      list.hidden = !visible.length;
      text(message, visible.length ? `本机近 7 天共显示 ${visible.length} 条，最多保留本场最近 100 条。提交前决策和执行结果分别记录，重新展开可更新。` :
        '本机近 7 天暂无该场次的托管决策记录。');
      if (visible.length) expiration = setTimeout(expire, visible.at(-1).at + decisionLifetime - now);
    }
    checkExpiry = expire;
    expire();
  }

  async function open() {
    const pending = {};
    request = pending;
    panel.hidden = false;
    list.hidden = true;
    toggle.setAttribute('aria-expanded', 'true');
    message.dataset.tone = '';
    text(message, '正在核对本场托管决策记录…');
    try {
      const result = await postDecisions({roomId});
      if (request !== pending) return;
      const now = businessNow(), rows = result?.records;
      if (result?.ok !== true || result.roomId !== roomId || !Array.isArray(rows) || rows.length > 100 ||
          !rows.every((row, i) => validDecision(row, accounts, room, now) && (!i || row.at <= rows[i - 1].at))) {
        throw new Error('托管决策记录无效');
      }
      show(rows);
    } catch (error) {
      if (request !== pending) return;
      message.dataset.tone = 'bad';
      const denied = [401, 403].includes(error?.status);
      text(message, denied ? '当前无法核实本场广告户的调控权限，请核对授权范围。' :
        error?.status === 409 ? '本场数据或授权目录暂不可用，请核对本机时间和中心连接。' :
          '暂时无法核实本场托管决策记录，请重新展开。');
    }
  }

  function close() {
    collapse();
    toggle.remove();
    panel.remove();
  }
  return {close, check: () => checkExpiry?.()};
}

let current;
export function openRoomAnalysis(roomId) {
  if (!current?.personal || current.roomId !== roomId) return false;
  current.personal.open();
  return true;
}

export function refreshRoomAnalysis(roomId, started) {
  if (current?.roomId === roomId) current?.personal?.refreshStatus(started);
}

export function renderInsights({room, roomCost, now = Date.now, online, offline, demo, openRoomGoal, latestAnalysis, post, controlAccountIds,
  postDecisions, mode, onModesChange, personalScope}) {
  const host = document.getElementById('room-insights');
  const visible = host && validId(room?.roomId) && (room.company === undefined || room.company === 'orgbravo');
  const key = visible && JSON.stringify([room.roomId, room.anchorId, room.awemeId, room.startedAt, demo,
    validIds(room.accountIds) ? [...room.accountIds].sort() : null]);
  if (current && (current.host !== host || current.key !== key)) {
    current.trend.close();
    current.personal?.close();
    current.decisions?.close();
    current.host.replaceChildren();
    current = null;
  }
  if (!host) return;
  host.hidden = !visible;
  if (!visible) return;
  if (!current) {
    host.classList.add('panel');
    const title = element('h2', '', '本场趋势');
    title.id = 'insight-title';
    host.setAttribute('aria-labelledby', title.id);
    const name = element('span', 'insight-name');
    const heading = element('header', 'insight-heading', title, name);
    const actions = element('div', 'insight-actions');
    host.replaceChildren(heading);
    const trend = createTrend(heading, host);
    heading.append(actions);
    const personal = demo === false ? createPersonal(host, actions, room.roomId) : null;
    current = {key, roomId: room.roomId, host, name, trend, personal, actions, decisionKey: '', decisions: null};
  }
  text(current.name, room.anchorName || room.name || room.awemeId || '');
  current.trend.update(online === true || demo === true || offline === true ? room : null, offline);
  current.personal?.update({room, roomCost, now, online: online === true && personalScope !== null, personalScope,
    openRoomGoal, latestAnalysis, post, mode, onModesChange});
  const grants = decisionAccess(room, online, demo, controlAccountIds, postDecisions);
  const decisionKey = grants.join(',');
  if (current.decisionKey !== decisionKey) {
    current.decisions?.close();
    current.decisionKey = decisionKey;
    current.decisions = grants.length ? createDecisions(host, current.actions, room, grants, postDecisions, now) : null;
  } else current.decisions?.check();
}
