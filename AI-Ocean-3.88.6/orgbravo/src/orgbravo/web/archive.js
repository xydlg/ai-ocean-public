import {comparableScope} from '../directory-coverage.mjs';
import {directoryComplete} from '../directory-coverage.mjs';

const byId = id => document.getElementById(id);
const opener = byId('open-archive');
const dialog = byId('archive-dialog');
const picker = byId('archive-day');
const search = byId('archive-search');
const refresh = byId('archive-refresh');
const status = byId('archive-status');
const summary = byId('archive-summary');
const results = byId('archive-results');
const rows = byId('archive-rows');
const dayMs = 86_400_000;
const lifetime = 300_000;
const zone = {timeZone: 'Asia/Shanghai'};
const dates = new Intl.DateTimeFormat('sv-SE', {...zone, year: 'numeric', month: '2-digit', day: '2-digit'});
const clocks = new Intl.DateTimeFormat('zh-CN', {...zone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'});
const count = new Intl.NumberFormat('zh-CN');
const day = at => dates.format(at);
const stamp = at => `${day(at)} ${clocks.format(at)}`;
const validDay = (value, at) => /^\d{4}-\d{2}-\d{2}$/u.test(value) && value >= day(at - 29 * dayMs) &&
  value <= day(at) && Number.isFinite(Date.parse(value)) && day(Date.parse(value)) === value;
const metric = value => Number.isSafeInteger(value) && value >= 0;
const timestamp = value => metric(value) && value > 0 && value <= 8.64e15;
const current = (value, at) => timestamp(value) && value <= at && at - value < lifetime;
const id = value => typeof value === 'string' && /^[1-9]\d{0,31}$/u.test(value);
const ids = values => Array.isArray(values) && values.length > 0 && values.length <= 1024 &&
  values.every(id) && new Set(values).size === values.length;
const handle = value => typeof value === 'string' && /^[^\s\p{C}]{1,128}$/u.test(value);
const name = value => value === null || typeof value === 'string' && value.length > 0 && value.length <= 120 &&
  value.trim() === value && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
const fields = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const recordKeys = ['roomId', 'awemeId', 'anchorName', 'accountIds', 'startedAt', 'endedAt',
  'observedAt', 'ordersAt', 'sessionSpendFen', 'orderCount'];
const money = fen => `¥${count.format(fen / 100n)}.${String(fen % 100n).padStart(2, '0')}`;
const average = (fen, orders) => !fen ? '待核' : orders ? money((fen + orders / 2n) / orders) : '未计算';

const coverageKeys = [...recordKeys, 'orderScope', 'spendScope', 'spendCoverage'];
const delayKeys = ['orders', 'samples', 'clockErrors', 'p50Ms', 'p90Ms', 'p95Ms', 'atLeast5m', 'atLeast10m',
  'atLeast15m', 'afterEnd'];
const coverageLabels = new Map([['confirmed', '全场消耗覆盖已确认'], ['incomplete', '全场消耗覆盖不完整'],
  ['unknown', '全场消耗覆盖未知']]);

export function coverageLabel(row) {
  return coverageLabels.get(row.spendCoverage) ?? coverageLabels.get('unknown');
}

export function orderDelayLabel({orderCount, orderDelay: data}) {
  if (!data || data.orders !== orderCount || !metric(data.samples) || !metric(data.clockErrors) ||
      data.samples + data.clockErrors !== orderCount) return '';
  if (!orderCount) return '本场暂无实单，回传延迟未知';
  const seconds = ms => metric(ms) ? `${count.format(ms / 1000)} 秒` : '未知';
  const text = [`实单回传 ${data.samples}/${orderCount} 单可核实`];
  if (data.samples) text.push(`中位数 ${seconds(data.p50Ms)}`, `P90 ${seconds(data.p90Ms)}`, `P95 ${seconds(data.p95Ms)}`,
    `≥5 分钟 ${data.atLeast5m} 单`, `≥10 分钟 ${data.atLeast10m} 单`, `≥15 分钟 ${data.atLeast15m} 单`);
  if (data.clockErrors) text.push(`时间异常 ${data.clockErrors} 单`);
  if (metric(data.afterEnd)) text.push(`下播后收到 ${data.afterEnd} 单`);
  return text.join(' · ');
}

function measurement(row) {
  if (fields(row, recordKeys)) return true;
  if (row?.spendScope !== 'selectedAccounts' || row.orderScope !== 'anchorRoom' ||
      !coverageLabels.has(row.spendCoverage)) return false;
  if (fields(row, coverageKeys)) return true;
  return fields(row, [...coverageKeys, 'orderDelay']) && fields(row.orderDelay, delayKeys) &&
    delayKeys.every(key => metric(row.orderDelay[key]) ||
      !row.orderDelay.samples && key.endsWith('Ms') && row.orderDelay[key] === null) &&
    row.orderDelay.afterEnd <= row.orderDelay.samples && !!orderDelayLabel(row);
}
const scopeLost = '场次归属或设备授权范围已变化，请重新读取。';
const unavailable = '中心连接或授权目录暂不可用，请在恢复后重新读取。';
const logStates = new Map([['loading', '采集中'], ['ok', '已读至下播'], ['partial', '记录不全'],
  ['denied', '无日志权限'], ['error', '采集失败'], ['limited', '读取受限'], ['unavailable', '未采集或记录已过期']]);

let latest, scope, request, result, timer, today, recheckAt, activity;
let displayed = new Map();
let lead = 0, last = 0, wall = Date.now(), tick = performance.now();
let issued = 0, applied = 0, clockRequired = false, clockChanged;
const validLead = value => Number.isInteger(value) && value >= 0 && value <= 5000;

function businessTime() {
  const now = Date.now(), current = performance.now();
  const projected = wall + Math.floor(current - tick);
  if (now >= projected) {
    wall = now;
    tick = current;
  }
  last = Math.max(last, Math.max(now, projected) + lead);
  return last;
}

function adjustClock(value) {
  if (lead === value) return false;
  businessTime();
  lead = value;
  return true;
}

function beginClock(notify) {
  const sequence = ++issued;
  return response => {
    const value = response.headers.get('X-Orgbravo-Clock-Lead-Ms');
    if (value === null && !clockRequired) return true;
    clockRequired = true;
    if (response.status !== 200 || new URL(response.url).origin !== location.origin ||
        !/^(?:0|[1-9]\d{0,3})$/u.test(value) || !validLead(Number(value))) return false;
    if (sequence <= applied) return true;
    applied = sequence;
    if (adjustClock(Number(value)) && notify && clockChanged) queueMicrotask(clockChanged);
    return true;
  };
}

export function connectClock(onChange) {
  clockChanged = onChange;
  return {begin: beginClock, now: businessTime, get leadMs() { return lead; }};
}

function ready(state, now) {
  const coverage = state?.health?.directory;
  return state?.company === 'orgbravo' && state.version === '2.0' &&
    (state.demo === undefined || typeof state.demo === 'boolean') && state.health?.directoryReady === true &&
    !state.health.collectorError && state.health.ordersEnabled !== false &&
    current(state.asOf, now) && current(state.health.directoryAt, now) &&
    state.health.directoryAt <= state.asOf && Array.isArray(state.rooms) &&
    Array.isArray(state.accounts) && ids(state.accounts.map(account => account?.accountId)) &&
    (coverage == null || directoryComplete(coverage, state.accounts.length));
}

const byKey = ([a], [b]) => a < b ? -1 : 1;

function access(state) {
  const accounts = new Map(), bindings = [];
  for (const {accountId, company, awemes} of state.accounts) {
    if (company !== undefined && company !== 'orgbravo' || !Array.isArray(awemes)) return null;
    const links = new Map();
    for (const item of awemes) {
      if (!handle(item?.awemeId) || links.has(item.awemeId) || !name(item.anchorName ?? null) ||
          item.company !== undefined && item.company !== 'orgbravo' ||
          item.accountId !== undefined && item.accountId !== accountId) return null;
      links.set(item.awemeId, item.anchorName);
    }
    accounts.set(accountId, links);
    bindings.push([accountId, [...links].sort(byKey)]);
  }
  const rooms = new Map();
  for (const room of state.rooms) {
    if (!id(room?.roomId) || rooms.has(room.roomId)) return null;
    const accountIds = ids(room.accountIds) ? [...room.accountIds].sort() : null;
    const binding = JSON.stringify([room.anchorId, room.awemeId, room.anchorName, room.startedAt, accountIds]);
    rooms.set(room.roomId, {room, binding});
  }
  const key = JSON.stringify([!!state.demo, bindings.sort(byKey)]);
  const policy = state.health.knowledge;
  const logAccess = JSON.stringify([policy?.admin, policy?.local, policy?.read, policy?.revision,
    state.health.knowledgeAccountIds, state.health.managedOnly,
    Array.isArray(state.controlAccountIds) ? [...state.controlAccountIds].sort() : null]);
  return {accounts, rooms, key, logAccess, midnight: Date.parse(day(state.asOf) + 'T00:00:00+08:00')};
}

function changed(prior, next) {
  if (prior.key !== next.key) return true;
  for (const [roomId, {binding}] of prior.rooms) {
    if (next.rooms.get(roomId)?.binding !== binding) return true;
  }
  return false;
}

function authorized(row, directory) {
  const {roomId, awemeId, accountIds, anchorName} = row;
  if (!accountIds.every(accountId => directory.accounts.get(accountId)?.has(awemeId))) return false;
  const room = directory.rooms.get(roomId)?.room;
  if (!room) return row.endedAt <= directory.midnight;
  return room.status === 'END' && room.partial === false &&
    room.awemeId === awemeId && room.startedAt === row.startedAt && room.endedAt === row.endedAt &&
    (room.anchorName ?? null) === anchorName && ids(room.accountIds) &&
    room.accountIds.length === accountIds.length && room.accountIds.every(accountId => accountIds.includes(accountId));
}

function validArchive(data, selected, now) {
  return data.ok === true && data.day === selected && current(data.asOf, now) &&
    validDay(selected, data.asOf) && validDay(selected, now);
}

function validRow(row, selected, asOf, directory) {
  return measurement(row) && id(row.roomId) && handle(row.awemeId) && name(row.anchorName) &&
    ids(row.accountIds) && metric(row.sessionSpendFen) && metric(row.orderCount) && timestamp(row.startedAt) &&
    timestamp(row.endedAt) && row.startedAt < row.endedAt && day(row.endedAt) === selected &&
    [row.observedAt, row.ordersAt].every(at => timestamp(at) && at >= row.endedAt && at <= asOf) && authorized(row, directory);
}

function validResponse(data, selected, now) {
  if (!fields(data, ['ok', 'day', 'asOf', 'truncated', 'rows']) || !validArchive(data, selected, now) ||
      !Array.isArray(data.rows) || data.rows.length > 512 || typeof data.truncated !== 'boolean' ||
      data.truncated && data.rows.length !== 512) return false;
  let previous = data.asOf;
  const seen = new Set();
  for (const row of data.rows) {
    if (!validRow(row, selected, data.asOf, scope) || seen.has(row.roomId) || row.endedAt > previous) return false;
    previous = row.endedAt;
    seen.add(row.roomId);
  }
  return true;
}

function sameSession(a, b) {
  return a.roomId === b.roomId && a.startedAt === b.startedAt && a.endedAt === b.endedAt &&
    a.awemeId === b.awemeId && a.anchorName === b.anchorName && a.orderCount === b.orderCount &&
    a.sessionSpendFen === b.sessionSpendFen && a.spendCoverage === b.spendCoverage &&
    JSON.stringify(a.accountIds) === JSON.stringify(b.accountIds);
}

function validActivity(platform, row) {
  if (!fields(platform, ['roomId', 'startedAt', 'accounts', 'records']) || platform.roomId !== row.roomId ||
      platform.startedAt !== row.startedAt || !Array.isArray(platform.accounts) ||
      platform.accounts.length !== row.accountIds.length || !Array.isArray(platform.records)) return false;
  const allowed = new Set(row.accountIds), through = new Map();
  for (const account of platform.accounts) {
    if (!fields(account, ['accountId', 'status', 'through']) || !allowed.delete(account.accountId) ||
        !logStates.has(account.status)) return false;
    if (account.through === null) {
      if (account.status === 'ok') return false;
      continue;
    }
    if (['denied', 'loading', 'unavailable'].includes(account.status) || !timestamp(account.through) ||
        account.through < row.startedAt || account.through >= row.endedAt) return false;
    through.set(account.accountId, account.through);
  }
  const seen = new Set();
  for (const record of platform.records) {
    if (!through.has(record?.accountId) || !timestamp(record.at) || record.at < row.startedAt ||
        record.at > through.get(record.accountId) || !['operator', 'unknown', 'automatic'].includes(record.source) ||
        !['room', 'account'].includes(record.scope) || typeof record.id !== 'string' || !record.id || seen.has(record.id) ||
        ![record.operator, record.title, record.objectType, record.objectName].every(value => typeof value === 'string') ||
        record.objectId !== null && !id(record.objectId) || !Array.isArray(record.changes) ||
        !record.changes.every(value => typeof value === 'string')) return false;
    seen.add(record.id);
  }
  return true;
}

function element(tag, className, ...children) {
  const node = document.createElement(tag);
  node.className = className;
  node.append(...children);
  return node;
}

function text(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

function metricCell(label, observed) {
  const cell = element('td', 'table-num', element('span', 'archive-label', label), element('strong', ''));
  if (observed) cell.append(element('span', 'entity-id'));
  return cell;
}

function renderRow(row) {
  const {accountIds} = row;
  const identity = element('td', '', element('strong', '', row.anchorName ?? '未配置姓名'),
    element('span', 'entity-id', `抖音号 ${row.awemeId}`));
  if (row.spendCoverage) identity.append(element('span', 'entity-id', coverageLabel(row)));
  const accounts = element('details', '', element('summary', '', `本场广告户 ${accountIds.length} 户`),
    element('span', 'entity-id', accountIds.join('、')));
  const toggle = element('button', 'text-button archive-toggle', '人工操作');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.addEventListener('click', () => toggleActivity(row.roomId, toggle));
  const session = element('td', '', element('span', '', `房间 ${row.roomId}`), accounts, toggle);
  const time = element('td', '', element('span', 'entity-id', `开播 ${stamp(row.startedAt)}`),
    element('span', '', `下播 ${stamp(row.endedAt)}`));
  const delay = orderDelayLabel(row);
  if (delay) time.append(element('details', '', element('summary', '', '回传延迟'), element('span', 'entity-id', delay)));
  else if (row.spendCoverage) time.append(element('span', 'entity-id', '实单回传延迟未知'));
  return element('tr', '', identity, session, time, metricCell('已选户消耗', true),
    metricCell('全场实单', true), metricCell('实单成本', false));
}

function updateMetrics(node, row) {
  const fen = BigInt(row.sessionSpendFen), orders = BigInt(row.orderCount);
  const spend = node.cells[3], volume = node.cells[4], cost = node.cells[5];
  text(spend.children[1], money(fen));
  text(spend.lastElementChild, `观测 ${stamp(row.observedAt)}`);
  text(volume.children[1], `${count.format(orders)} 单`);
  text(volume.lastElementChild, `观测 ${stamp(row.ordersAt)}`);
  text(cost.children[1], comparableScope(row) ? average(fen, orders) : '覆盖待核实');
}

function updateRows(matched, background) {
  const next = new Map();
  for (const row of matched) {
    const prior = displayed.get(row.roomId);
    const binding = JSON.stringify([row.awemeId, row.anchorName, row.accountIds, row.startedAt, row.endedAt,
      row.spendCoverage, row.orderDelay]);
    const node = prior?.binding === binding ? prior.node : renderRow(row);
    next.set(row.roomId, {node, binding, row});
  }
  const top = background ? results.scrollTop : 0;
  const edge = top && results.getBoundingClientRect().top + rows.parentElement.tHead.offsetHeight;
  const anchor = top && [...displayed.values()].find(({node, row}) =>
    next.get(row.roomId)?.node === node && node.getBoundingClientRect().bottom > edge);
  const offset = anchor && anchor.node.offsetTop;
  if (activity && (!next.has(activity.row.roomId) || !sameSession(activity.row, next.get(activity.row.roomId).row))) {
    closeActivity();
  }
  for (const [id, {node}] of displayed) {
    if (next.get(id)?.node !== node) node.remove();
  }
  let before = rows.firstElementChild;
  function place(node) {
    if (before === node) before = node.nextElementSibling;
    else if (node.isConnected && rows.moveBefore) rows.moveBefore(node, before);
    else rows.insertBefore(node, before);
  }
  for (const {node, row} of next.values()) {
    const prior = displayed.get(row.roomId)?.row;
    if (!prior || !node.isConnected || prior.observedAt !== row.observedAt || prior.ordersAt !== row.ordersAt ||
        prior.sessionSpendFen !== row.sessionSpendFen || prior.orderCount !== row.orderCount ||
        prior.spendCoverage !== row.spendCoverage) updateMetrics(node, row);
    place(node);
    if (activity?.row.roomId === row.roomId) place(activity.node);
  }
  displayed = next;
  results.scrollTop = top + (anchor ? anchor.node.offsetTop - offset : 0);
}

function message(text, error) {
  status.textContent = text;
  status.dataset.tone = error ? 'bad' : '';
}

function empty() {
  closeActivity();
  displayed.clear();
  rows.replaceChildren();
  results.hidden = summary.hidden = true;
  for (const cell of summary.querySelectorAll('dd')) cell.textContent = '';
}

function render(background) {
  if (!result) return;
  const query = search.value.trim().toLowerCase().replace(/^@/u, '');
  const matched = result.rows.filter(row => !query || row.roomId === query ||
    row.awemeId.toLowerCase().includes(query) || row.anchorName?.toLowerCase().includes(query));
  const checked = `中心复核 ${stamp(result.asOf)} · `;
  if (!matched.length) {
    empty();
    message(checked + (query ? '没有符合筛选条件的场次。' : '当日暂无可见的已核实下播场次。'), false);
    return;
  }
  let fen = 0n, orders = 0n;
  for (const row of matched) {
    fen += BigInt(row.sessionSpendFen);
    orders += BigInt(row.orderCount);
  }
  text(byId('archive-count'), `${matched.length} 场`);
  text(byId('archive-spend'), money(fen));
  text(byId('archive-orders'), `${count.format(orders)} 单`);
  text(byId('archive-average'), matched.every(comparableScope) ? average(fen, orders) : '覆盖待核实');
  updateRows(matched, background);
  results.hidden = summary.hidden = false;
  const scopes = matched.some(row => row.spendCoverage) ?
    `全场消耗覆盖已确认 ${matched.filter(row => row.spendCoverage === 'confirmed').length}/${matched.length} 场。` : '';
  message(checked + `显示 ${matched.length} 场，按下播时间倒序。` + scopes +
    (orders ? '' : '零单时不计算实单成本。'), false);
}

function discard() {
  clearTimeout(timer);
  request?.abort();
  request = null;
  result = null;
  empty();
  byId('archive-warning').hidden = true;
}

function clear(text, error) {
  discard();
  search.disabled = true;
  search.value = '';
  message(text, error);
}

function calendar(now) {
  today = day(now);
  picker.replaceChildren(...Array.from({length: 30}, (_, index) => {
    const value = day(now - index * dayMs);
    const option = element('option', '', index === 0 ? '今天 · ' + value : index === 1 ? '昨天 · ' + value : value);
    option.value = value;
    return option;
  }));
}

function schedule() {
  clearTimeout(timer);
  if (!dialog.open || !scope || document.hidden) return;
  const midnight = Date.parse(today + 'T00:00:00+08:00') + dayMs;
  const deadline = Math.min(midnight, latest.health.directoryAt + lifetime,
    result ? result.asOf + lifetime : Infinity, result && !request ? recheckAt : Infinity, activity?.expires ?? Infinity);
  timer = setTimeout(() => syncArchive(latest, true, lead), Math.max(0, deadline - businessTime()));
}

function failure(statusCode) {
  if (statusCode === 400) return '请选择最近 30 天内的下播日。';
  if (statusCode === 401 || statusCode === 403) return '无法核实本机查看权限，请核对设备授权。';
  if (statusCode === 409 || statusCode === 503) return '场次数据或授权目录暂不可用，请稍后重新读取。';
  return '本次复盘读取失败，请检查中心连接后重新读取。';
}

async function readArchive(body, controller) {
  const acceptClock = beginClock(true);
  const response = await fetch('/api/archive', {
    method: 'POST', headers: {'Content-Type': 'application/json', 'X-Orgbravo': '2.0'},
    body: JSON.stringify(body), credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
  });
  if (response.status !== 200 || new URL(response.url).origin !== location.origin ||
      response.headers.get('Content-Type')?.split(';', 1)[0] !== 'application/json') {
    throw Object.assign(new Error('场次复盘不可用'), {status: response.status});
  }
  const data = await response.json();
  if (controller.signal.aborted || !dialog.open || document.hidden || picker.value !== body.day) return;
  if (!acceptClock(response)) return clear('本机时间校准信息无效，请重新读取。', true);
  const at = businessTime();
  if (!ready(latest, at)) return syncArchive(null, false, lead);
  if (day(at) !== today) return syncArchive(latest, true, lead);
  return {data, at};
}

const confirmed = row => row.source === 'operator' && row.scope === 'room';

function activityEntry(row) {
  const labels = [];
  if (row.source === 'unknown') labels.push('来源待核');
  if (row.scope === 'account') labels.push('关联户同期操作 · 本场归属待核');
  const heading = element('div', 'archive-event-heading', element('time', '', stamp(row.at)),
    element('span', labels.length ? 'tag tag-warn' : 'tag tag-info', labels.join(' · ') || '本场操作'),
    element('strong', '', '操作人 ' + (row.operator || '未提供')), element('span', '', row.title || '操作内容未提供'));
  const target = ['广告户 ' + row.accountId, row.objectType, row.objectName, row.objectId && '对象 ID ' + row.objectId];
  const item = element('li', '', heading, element('p', 'entity-id', target.filter(Boolean).join(' · ')));
  if (row.changes.length) item.append(element('p', 'archive-changes', row.changes.join('\n')));
  return item;
}

function renderActivity(body, {accounts, records}, endedAt) {
  const visible = records.filter(row => row.source !== 'automatic')
    .sort((a, b) => Number(confirmed(b)) - Number(confirmed(a)) || b.at - a.at);
  const total = visible.filter(confirmed).length;
  const states = new Map(), details = [];
  for (const {accountId, status, through} of accounts) {
    const state = status === 'ok' && through !== endedAt - 1 ? 'partial' : status;
    states.set(state, (states.get(state) ?? 0) + 1);
    details.push([accountId, logStates.get(state), through && '截至 ' + stamp(through)].filter(Boolean).join(' · '));
  }
  const complete = states.get('ok') === accounts.length;
  const coverage = Array.from(states, ([state, n]) => n + ' 户' + logStates.get(state)).join(' · ');
  const counts = visible.length ? `已确认 ${total} 条 · 待核 ${visible.length - total} 条` :
    complete ? '本场未查到人工操作' : '日志不全，无法确认有无人工操作';
  const heading = element('div', 'archive-event-heading', element('strong', '', counts),
    element('span', 'entity-id', '巨量后台 · 北京时间 · 不含已识别的系统或 API 操作'));
  const status = element('details', 'archive-log-status', element('summary', '', coverage),
    element('p', 'entity-id', details.join('\n')));
  body.replaceChildren(heading, status);
  if (!visible.length) return;
  const list = element('ol', 'archive-events');
  const more = element('button', 'text-button');
  more.type = 'button';
  body.append(list, more);
  function append() {
    const start = list.childElementCount;
    list.append(...visible.slice(start, start + 30).map(activityEntry));
    const shown = list.childElementCount;
    more.hidden = shown === visible.length;
    text(more, `查看更多（已显示 ${shown} / ${visible.length} 条）`);
    if (start) {
      const first = list.children[start];
      first.tabIndex = -1;
      first.focus();
    }
  }
  more.addEventListener('click', append);
  append();
}

export function archivedActivity(body, data, session, state, at) {
  const directory = ready(state, at) && access(state);
  const selected = day(session.endedAt);
  if (!directory || !fields(data, ['ok', 'day', 'asOf', 'row', 'platformActivity']) ||
      !validArchive(data, selected, at) || !validRow(data.row, selected, data.asOf, directory) ||
      !validActivity(data.platformActivity, data.row)) return false;
  const row = {...data.row, accountIds: data.row.accountIds.toSorted(), anchorName: data.row.anchorName ?? data.row.awemeId};
  if (!sameSession(row, session)) return false;
  renderActivity(body, data.platformActivity, row.endedAt);
  return true;
}

function closeActivity() {
  if (!activity) return;
  activity.controller.abort();
  activity.toggle.setAttribute('aria-expanded', 'false');
  activity.toggle.removeAttribute('aria-controls');
  activity.node.remove();
  activity = null;
}

async function toggleActivity(roomId, toggle) {
  const collapse = activity?.toggle === toggle;
  closeActivity();
  const entry = displayed.get(roomId);
  if (collapse || !entry || !dialog.open || document.hidden || picker.value !== result?.day) return;
  const now = businessTime();
  if (!scope || !ready(latest, now) || today !== day(now) || !current(result.asOf, now)) {
    return syncArchive(latest, true, lead);
  }
  const body = element('td', '', '正在读取人工操作…');
  body.colSpan = 6;
  body.id = 'archive-activity';
  body.setAttribute('aria-live', 'polite');
  const node = element('tr', 'archive-activity', body);
  const controller = new AbortController();
  const {day: selected, asOf} = result;
  activity = {node, toggle, controller, row: entry.row};
  entry.node.after(node);
  toggle.setAttribute('aria-controls', body.id);
  toggle.setAttribute('aria-expanded', 'true');
  try {
    const reply = await readArchive({day: selected, roomId}, controller);
    if (!reply || activity?.controller !== controller) return;
    const {data, at} = reply;
    if (!current(result.asOf, at)) return syncArchive(latest, true, lead);
    if (!fields(data, ['ok', 'day', 'asOf', 'row', 'platformActivity']) || !validArchive(data, selected, at) ||
        data.asOf < asOf || !validRow(data.row, selected, data.asOf, scope) || !validActivity(data.platformActivity, data.row)) {
      text(body, '人工操作记录与本场信息未通过核验，请重新读取复盘。');
      return;
    }
    if (!sameSession(data.row, entry.row)) return clear('本场归属或核算结果已变化，请重新读取复盘。', true);
    activity.expires = data.asOf + lifetime;
    renderActivity(body, data.platformActivity, entry.row.endedAt);
    const delta = node.getBoundingClientRect().bottom - results.getBoundingClientRect().bottom;
    const top = entry.node.getBoundingClientRect().top - results.getBoundingClientRect().top - rows.parentElement.tHead.offsetHeight;
    if (delta > 0 && top > 0) results.scrollTop += Math.min(delta, top);
  } catch (error) {
    if (activity?.controller !== controller) return;
    if ([401, 403, 409].includes(error.status)) return clear(failure(error.status), true);
    text(body, [400, 404].includes(error.status) ? '当前中心未提供本场人工操作记录。' :
      '人工操作读取失败，请稍后收起再展开。');
  } finally {
    schedule();
  }
}

async function load(background) {
  if (!dialog.open || document.hidden) return;
  const now = businessTime(), selected = picker.value;
  if (!scope || !ready(latest, now)) return syncArchive(null, false, lead);
  if (!validDay(selected, now)) {
    calendar(now);
    clear('请选择最近 30 天内的下播日。', true);
    schedule();
    return;
  }
  if (!background) {
    if (selected === result?.day) discard();
    else clear('', false);
    message('正在核对下播场次和广告户范围…', false);
  }
  const controller = new AbortController();
  request = controller;
  schedule();
  try {
    const reply = await readArchive({day: selected}, controller);
    if (!reply || request !== controller) return;
    const {data, at} = reply;
    if (!validResponse(data, selected, at)) {
      clear('复盘日期、场次数据或广告户范围未通过核验，请重新读取。', true);
      return;
    }
    result = data;
    recheckAt = at + 120_000;
    search.disabled = !data.rows.length;
    if (!data.rows.length) search.value = '';
    byId('archive-warning').hidden = !data.truncated;
    render(background);
  } catch (error) {
    if (request === controller) clear(failure(error.status), true);
  } finally {
    if (request === controller) request = null;
    schedule();
  }
}

export function recheckArchive() {
  if (request || !result || result.day !== picker.value) return;
  const now = businessTime();
  if (today !== day(now) || !current(result.asOf, now)) return syncArchive(latest, true, lead);
  return load(true);
}

export function syncArchive(snapshot, available, leadMs) {
  if (validLead(leadMs)) adjustClock(leadMs);
  const now = businessTime();
  latest = available === true && validLead(leadMs) && ready(snapshot, now) ? snapshot : null;
  opener.disabled = !latest;
  if (!dialog.open) return;
  const prior = scope;
  scope = latest && access(latest);
  refresh.disabled = picker.disabled = !scope;
  text(byId('archive-mode'), latest?.demo ? '离线演示 · 合成数据' : '只读');
  if (!scope) return clear(unavailable, true);
  if (activity && (scope.logAccess !== prior?.logAccess || now >= activity.expires)) closeActivity();
  if (today !== day(now)) {
    calendar(now);
    clear('北京时间日期已更新，请选择下播日重新读取。', false);
  } else if (prior && changed(prior, scope) || result && !result.rows.every(row => authorized(row, scope))) {
    clear(scopeLost, true);
  } else if (!prior) {
    clear('授权目录已恢复，请重新读取。', false);
  } else if (result && !current(result.asOf, now)) {
    clear('中心复核时间已失效，请重新读取。', true);
  } else if (result && !request && now >= recheckAt && !document.hidden) {
    void recheckArchive();
    return;
  }
  schedule();
}

function reset() {
  clear('', false);
  scope = null;
  picker.replaceChildren();
}

opener.addEventListener('click', () => {
  if (!ready(latest, businessTime()) || dialog.open) return syncArchive(latest, true, lead);
  reset();
  calendar(businessTime());
  dialog.showModal();
  syncArchive(latest, true, lead);
  if (scope) void load(false);
});
byId('archive-close').addEventListener('click', () => {
  reset();
  dialog.close();
});
dialog.addEventListener('cancel', reset);
dialog.addEventListener('close', () => {
  if (!dialog.open) reset();
});
picker.addEventListener('change', () => void load(false));
refresh.addEventListener('click', () => void load(false));
search.addEventListener('input', () => render(false));
window.addEventListener('offline', () => syncArchive(null, false, lead));
window.addEventListener('pagehide', () => {
  reset();
  dialog.close();
});
document.addEventListener('visibilitychange', () => {
  if (!dialog.open) return;
  if (document.hidden) clear('页面已暂停，请重新读取。', false);
  else syncArchive(latest, true, lead);
});
