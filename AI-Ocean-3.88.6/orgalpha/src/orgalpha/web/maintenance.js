import {liveGapSummary} from './insights.js';

const clock = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium'});
const measured = value => Number.isSafeInteger(value) && value >= 0;
const time = at => measured(at) && at > 0 && at <= 8.64e15 ? clock.format(at) : '未记录';
const bytes = value => measured(value) ? (value / 1048576).toLocaleString('zh-CN', {maximumFractionDigits: 1}) + ' MiB' : '未记录';
const flag = (value, yes, no) => value === true ? yes : value === false ? no : '未核实';
const list = value => Array.isArray(value) ? value : [];
const count = value => measured(value) ? String(value) : '未记录';
const serviceGuidance = new Map([
  ['directory', '广告户目录未就绪。请核对巨量授权包含的广告户，待中心重新核实目录后点击「重新检查」。'],
  ['collector', '中心采集异常。请检查采集任务的运行状态及中心到巨量平台的网络连接，恢复后点击「重新检查」。'],
  ['expired', '巨量访问凭据已过期。请检查中心自动换新结果，换新失败时重新完成巨量授权，再点击「重新检查」核对凭据到期时间。'],
]);
const scoped = new Map([
  ['collection_stalled', '采集数据超过五分钟未更新，请检查采集任务。'],
  ['order_abnormal', '在播场次的订单数据不完整或已过期，请核对订单回执和主播归属。'],
]);
const readNames = new Map([
  ['oauth2/advertiser/get/', '企业授权'],
  ['v3.0/ebp/advertiser_all/list/', '企业广告户'],
  ['v3.0/customer_center/account/list/', '客户中心账户'],
  ['2/advertiser/info/', '开户主体'],
  ['2/tools/aweme_auth_list/', '抖音号关联'],
  ['v3.0/report/live_room/analysis/get/', '直播场次'],
  ['v3.0/near_realtime_cost/get/', '准实时消耗'],
  ['v3.0/std_project/list/', '智擎项目清单'],
  ['v3.0/project/list/', '项目清单'],
  ['v3.0/promotion/list/', '广告清单'],
  ['v3.0/oc_project/std_project/tools/get/', '智擎工具'],
  ['v3.0/oc_project/tools_audience/list/', '智擎人群'],
  ['v3.0/report/custom/config/get/', '报表配置'],
  ['v3.0/report/custom/get/', '自定义报表'],
  ['2/user/info/', '授权信息'],
]);
const rateCodes = new Map([[40100, '系统'], [40110, '开发者'], [40130, '广告户'], [429, 'HTTP']]);

function node(tag, name, ...items) {
  const element = document.createElement(tag);
  if (name) element.className = name;
  element.append(...items);
  return element;
}

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function action(label, handler) {
  const button = node('button', 'button', label);
  button.type = 'button';
  button.addEventListener('click', handler);
  return button;
}

function facts(title, rows) {
  const entries = rows.map(([label, value]) => node('div', '', node('dt', '', label), node('dd', '', value)));
  return node('section', 'mt-section', node('h3', '', title), node('dl', 'mt-facts', ...entries));
}

function authorized(ctx) {
  const op = ctx.overview?.operator;
  return op?.status === 'active' && (op.expiresAt === null || op.expiresAt > ctx.now());
}

function permission(ctx) {
  const op = ctx.overview?.operator;
  const status = !op ? '待核实' : op.status === 'suspended' ? '已暂停' : !authorized(ctx) ? '已到期' :
    op.expiring || op.expiresAt && op.expiresAt - ctx.now() <= 604_800_000 ? '七日内到期' : '有效';
  const managedOnly = ctx.state?.health?.managedOnly === true;
  const roles = !authorized(ctx) ? '待核实' : `查看 ${op.viewIds.length} 户 · 手动调控 ${managedOnly ? 0 : op.controlIds.length} 户` +
    ` · ${managedOnly ? '按场托管' : '托管'} ${op.managedIds.length} 户`;
  return facts('投手与设备授权', [
    ['当前投手', op?.name || '未核实'], ['授权状态', status],
    ['有效期至', op?.expiresAt === null ? '未设到期时间' : time(op?.expiresAt)], ['授权范围', roles],
    ['授权核实时间', time(ctx.overview?.asOf)],
  ]);
}

function liveSummary(state, now) {
  const live = list(state?.rooms).filter(room => room.status === 'LIVING');
  const accounts = list(state?.accounts);
  if (!live.length && accounts.length && state.health?.directoryReady &&
      accounts.every(row => row.collectionStatus === 'excluded' || row.collectionStatus === 'waiting')) {
    return accounts.some(row => row.collectionStatus === 'waiting') ?
      '已选广告户正在等待开播或核实在播状态' : '当前授权范围内没有纳入采集的广告户';
  }
  const gaps = live.length && liveGapSummary(state, now);
  return live.length + ' 场在播' + (gaps ? '，' + gaps : '');
}

function diagnostics(ctx, local) {
  const state = ctx.state;
  const health = state?.health, desk = health?.desktop;
  const online = authorized(ctx) && local?.centerReady === true;
  const collection = !online || !health?.directoryReady ? '待核实' : ctx.collectionWarnings.join(' · ') || '正常';
  const summary = online ? liveSummary(state, ctx.now()) : '待核实';
  const service = facts('中心与采集', [
    ['中心连接', flag(local?.centerReady, '已连接', '连接或授权异常')],
    ['最近快照', time(state?.asOf)], ['广告户目录', time(health?.directoryAt)], ['采集状态', collection],
    ['企业实单接口', flag(health?.ordersEnabled, '已接入', '未接入')], ['直播数据', summary],
  ]);
  const device = facts('本机环境', [
    ['时间校准', flag(local?.clockReady, '已校准', '未校准')],
    ['浏览器档案', flag(local?.profileConfigured, '已配置', '未配置')],
    ['浏览器工具', flag(local?.browserAvailable, '已安装', '未检测到')],
    ['GPT 连接', flag(local?.gptConnected, ctx.gpt?.shared ? '共享登录已连接' : '已连接', '未连接')],
    ['本机调控', '待核 ' + count(desk?.pending) + ' · 待确认 ' + count(desk?.prepared)],
  ]);
  return [service, permission(ctx), device];
}

function readStatus(stats) {
  const {at, since, paths, globalRetryAt} = stats;
  const configured = new Set(list(stats.quotaPaths));
  const rows = [];
  for (const [path, name] of readNames) {
    const item = paths?.[path];
    if (!item?.requests && !item?.cooldownRejected && !item?.limited) continue;
    const cell = node('td', 'table-enum', name);
    cell.title = path;
    const code = Number(item.lastCode);
    const reason = rateCodes.has(code) ? rateCodes.get(code) + ' ' + code : '其他';
    const retryAt = Math.max(item.retryAt ?? 0, globalRetryAt ?? 0);
    const waiting = retryAt > at;
    const recovery = waiting ? '等待至 ' + time(retryAt) :
      item.recovering ? '降速恢复中' : item.lastRecoveredAt >= item.lastLimitedAt && item.lastRecoveredAt ?
        '已恢复 · ' + time(item.lastRecoveredAt) : '按计划请求';
    rows.push(node('tr', '', cell, node('td', 'table-num', count(item.requestsLastMinute)),
      node('td', 'table-num', count(item.requests)), node('td', 'table-num', count(item.limited)),
      node('td', 'table-num', count(item.cooldownRejected)), node('td', 'table-num', Math.ceil(item.intervalMs) + ' / ' + Math.ceil(item.accountIntervalMs)),
      node('td', 'table-enum', configured.has(path) ? '已配置' : '默认间隔'),
      node('td', '', item.limited ? reason + ' · ' + time(item.lastLimitedAt) : '—'),
      node('td', waiting ? 'mt-caution' : '', recovery)));
  }
  if (!rows.length) return null;
  const labels = ['读取接口', '近 60 秒', '累计请求', '平台限流', '本地冷却拦截', '接口 / 单户间隔 (ms)', '配额', '最近限流', '接口或单户状态'];
  const head = node('tr', '', ...labels.map((title, i) => node('th', i > 0 && i < 6 ? 'table-num' : 'table-enum', title)));
  const title = '巨量接口请求 · ' + time(since) + ' 至 ' + time(at);
  const block = node('section', 'mt-section mt-reads', node('h3', '', title));
  block.append(node('p', 'mt-help', configured.size ?
    '已配置的接口按核定配额的 70% 控制请求，原间隔更严格时沿用原间隔。其余接口按默认间隔请求。' :
    '尚未配置应用配额。中心按默认间隔请求，遇到限流会自动退避。'));
  if (globalRetryAt > at) block.append(node('p', 'mt-caution', '全部接口暂停至 ' + time(globalRetryAt)));
  if (measured(stats.oldestQueuedMs) && stats.oldestQueuedMs > 0) {
    block.append(node('p', 'mt-help', '当前排队最久的请求已等待 ' + stats.oldestQueuedMs + ' 毫秒。'));
  }
  const scroll = node('div', 'table-scroll', node('table', '', node('thead', '', head), node('tbody', '', ...rows)));
  scroll.setAttribute('aria-label', '巨量接口请求统计');
  scroll.tabIndex = 0;
  block.append(scroll, node('p', 'mt-help', '统计本次中心启动以来实际发出的读取请求，含分页和重试。本地拦截单独计数。单户间隔取最长值，等待时间取最晚重试时间。单户限流期间，其他户仍可采集。'));
  return block;
}

function resourceStatus(sample) {
  if (!measured(sample?.sampledAt)) return null;
  const duration = value => value + ' 毫秒';
  const rows = [
    ['进程内存峰值', sample.peakMemoryBytes, bytes],
    ['已用堆内存', sample.heapUsedBytes, bytes],
    ['外部内存', sample.externalBytes, bytes],
    ['账户缓存', sample.accountCacheBytes, bytes],
    ['明细缓存', sample.detailCacheBytes, bytes],
    ['窗口缓存', sample.windowCacheBytes, bytes],
    ['最长垃圾回收停顿', sample.gcPauseMaxMs, duration],
    ['采集定时器最大延迟', sample.eventLoopDelayMaxMs, duration],
  ].filter(([, value]) => measured(value)).map(([label, value, format]) => [label, format(value)]);
  if (!rows.length) return null;
  const section = facts('中心资源 · ' + time(sample.sampledAt), rows);
  section.append(node('p', 'mt-help', '内存峰值从进程启动时统计。缓存按数据编码大小计，停顿与延迟取最近一次采样周期的最大值。'));
  return section;
}

function backupStatus(data, now, renewed) {
  const {backup, resources} = data ?? {};
  const expires = data?.oceanExpiresAt;
  const credential = time(expires) === '未记录' ? '尚未获取' : expires <= now ? '已过期，等待换新' : renewed ? '已换新，当前有效' : '当前有效';
  const verified = backup?.count > 0 && measured(backup.at) && measured(backup.verifiedAt) && backup.verifiedAt >= backup.at;
  const status = !backup ? '未读取' : backup.error ? '备份或校验失败' : verified ? '已通过完整性校验' : '等待备份校验';
  const block = facts('中心凭据、备份与恢复', [
    ['巨量访问凭据', credential], ['凭据到期时间', time(expires)],
    ['最近备份', time(backup?.at)], ['最近校验', time(backup?.verifiedAt)], ['保留份数', count(backup?.count)],
    ['备份状态', status], ['磁盘可用空间', bytes(resources?.diskFreeBytes)], ['服务内存占用', bytes(resources?.memoryBytes)],
  ]);
  block.append(node('p', 'mt-help', '恢复前由管理员核对备份时间与校验结果，停止中心写入并保留当前数据库。恢复后重新检查目录、授权和待核请求。'));
  return block;
}

function instructions() {
  const steps = [
    '向管理员领取本机设备配置，在电脑上运行「导入企业甲设备.command」，选择 client.json，再运行「打开投放看板.command」。',
    '浏览器核对需要安装 ego-browser，并在设备配置中指定本机已授权的浏览器档案。更改配置后重启工作台。',
    '在「直播投放」的「GPT 分析」区连接个人账户。共享登录由原登录端管理。查看投放数据无需登录 GPT。',
    '中心连接异常时核对设备有效期、网络和系统时间。调控结果待核时，在调控历史中按原请求号复核，避免重复提交。',
  ];
  return node('details', 'mt-guide', node('summary', '', '安装与故障排查'), node('ol', '', ...steps.map(text => node('li', '', text))));
}

function visibleAlerts(ctx, data) {
  if (!authorized(ctx) || !ctx.overview.operator.viewIds.length) return [];
  if (!Array.isArray(data?.alerts) || !measured(data.asOf)) throw new Error('告警列表读取失败。');
  const admin = ctx.overview.admin === true;
  const ids = new Set(list(ctx.overview?.operator?.viewIds));
  const visible = new Set(list(ctx.state?.accounts).map(row => row.accountId).filter(id => ids.has(id)));
  const seen = new Set();
  const result = [];
  for (const alert of data.alerts) {
    if (alert?.code === 'order_abnormal' && ctx.state?.health?.ordersEnabled !== true) continue;
    if (!Array.isArray(alert?.accountIds) || !alert.accountIds.every(id => visible.has(id)) ||
        !admin && (!alert.accountIds.length || !scoped.has(alert.code))) continue;
    if (typeof alert.id !== 'string' || !alert.id.trim() || alert.id.length > 128 || seen.has(alert.id) ||
        typeof alert.acknowledged !== 'boolean' || typeof alert.message !== 'string') throw new Error('告警内容无效。');
    result.push(admin ? alert : {...alert, message: scoped.get(alert.code)});
    seen.add(alert.id);
  }
  return result.sort((a, b) => Number(a.acknowledged) - Number(b.acknowledged) || b.lastAt - a.lastAt);
}

export function maintenanceTasks(data, ctx) {
  return visibleAlerts(ctx, data).map(row => {
    const [title, ...details] = row.message.split('，');
    return {
      id: row.id, accountIds: row.accountIds, title, detail: details.join('，'), snapshot: {asOf: data.asOf, alerts: [row]},
      at: measured(row.lastAt) ? row.lastAt : row.at, critical: row.level === 'critical', acknowledged: row.acknowledged,
    };
  });
}

export function mount(root, ctx) {
  return mountPanel(root, ctx, null);
}

export function mountAlert(root, ctx, snapshot, onAlerts) {
  return mountPanel(root, ctx, {snapshot, onAlerts});
}

function mountPanel(root, ctx, detail) {
  if (ctx.signal.aborted) return () => {};
  const single = detail !== null;
  const alertId = detail?.snapshot.alerts[0].id;
  const maintenance = !single && ctx.page === 'maintenance';
  const admin = () => authorized(ctx) && ctx.overview?.admin === true;
  if (maintenance && !admin()) {
    root.textContent = '仅管理员可使用系统维护。';
    return () => root.replaceChildren();
  }
  const lifetime = new AbortController();
  const signal = AbortSignal.any([ctx.signal, lifetime.signal]);
  const check = action('重新检查', () => void read('manual'));
  const stamp = node('span', 'muted');
  const heading = node('div', 'mt-heading', stamp, check);
  if (!single) heading.prepend(node('h2', '', maintenance ? '系统维护' : '服务状态'));
  const guidance = !single && serviceGuidance.get(ctx.overview?.serviceIssue);
  const status = node('p', 'mt-status');
  status.setAttribute('role', 'status');
  const title = node('h3', '', '服务告警');
  const help = node('p', guidance ? 'mt-caution' : 'mt-help', guidance || '');
  const section = node('div', 'mt-list', help);
  const notices = node('section', 'mt-notices', title, section);
  notices.hidden = !guidance;
  const entries = new Map();
  const grid = node('div', 'mt-grid');
  const panel = node('div', single ? 'mt-page mt-single' : 'mt-page', heading, status, notices);
  if (!single) panel.append(grid, instructions());
  root.replaceChildren(panel);
  let busy = false, background, data, local, selected, latestExpiry, renewed = false;
  let focusId = !single && ctx.focusAlertId;

  function display() {
    const visible = data ? visibleAlerts(ctx, data) : [];
    const rows = single ? visible.filter(row => row.id === alertId) : visible;
    const pending = rows.filter(row => !row.acknowledged).length;
    setText(title, '服务告警' + (rows.length ? ' · ' + pending + ' 条待确认' : ''));
    notices.hidden = false;
    help.hidden = !guidance && rows.length > 0;
    if (!guidance && !rows.length) setText(help, !data ? '告警数据暂不可用。' :
      single ? '该告警已不在当前列表中。' : '当前授权范围内暂无服务告警。');
    const active = document.activeElement;
    const ids = new Set(rows.map(row => row.id));
    for (const [id, entry] of entries) {
      if (ids.has(id)) continue;
      entry.element.remove();
      entries.delete(id);
    }
    for (const [index, row] of rows.entries()) {
      const key = JSON.stringify([admin(), selected === row.id, row.acknowledged, row.level, row.message, row.code, row.accountIds, row.at]);
      let entry = entries.get(row.id);
      if (entry?.key !== key) {
        entry?.element.remove();
        entry = {...alertEntry(row), key};
        entries.set(row.id, entry);
      }
      setText(entry.latest, '最近 ' + time(row.lastAt));
      const before = section.children[index + 1];
      if (before !== entry.element) section.insertBefore(entry.element, before ?? null);
    }
    if (section.contains(active) && document.activeElement !== active) active.focus({preventScroll: true});
    if (focusId && data) {
      const target = entries.get(focusId)?.element;
      if (target) {
        target.tabIndex = -1;
        target.focus({preventScroll: true});
        target.scrollIntoView({block: 'nearest'});
      } else setText(status, '该告警已不在当前列表中。');
      focusId = null;
    }
    setText(stamp, '北京时间 · 告警快照 ' + time(data?.asOf));
    if (single) return;
    const blocks = diagnostics(ctx, local);
    if (maintenance && admin()) {
      const expires = data?.oceanExpiresAt;
      if (time(expires) !== '未记录' && expires !== latestExpiry) {
        renewed = expires > latestExpiry;
        latestExpiry = expires;
      }
      blocks.push(backupStatus(data, ctx.now(), renewed));
      const resources = resourceStatus(data?.resources);
      if (resources) blocks.push(resources);
      const reads = data?.oceanReads && readStatus(data.oceanReads);
      if (reads) blocks.push(reads);
    }
    while (grid.children.length > blocks.length) grid.lastElementChild.remove();
    for (const [index, block] of blocks.entries()) {
      const prior = grid.children[index];
      if (!prior) grid.append(block);
      else if (!prior.isEqualNode(block)) prior.replaceWith(block);
    }
  }

  function alertEntry(row) {
    const latest = node('span', '');
    const serious = row.level === 'critical';
    const tag = node('span', 'tag ' + (serious ? 'mt-critical' : 'tag-warn'), serious ? '严重' : '预警');
    const detail = node('div', 'mt-description', node('strong', '', row.message),
      node('p', 'mt-help mt-times', node('span', '', '首次 ' + time(row.at)), latest));
    if (row.accountIds.length) detail.append(node('p', 'mt-help', '涉及广告户 ' + row.accountIds.join('、')));
    const entry = node('article', 'mt-alert', tag, detail);
    if (row.acknowledged || !admin()) entry.append(node('span', 'muted', row.acknowledged ? '已确认' : '待管理员确认'));
    else if (selected === row.id) {
      detail.append(node('p', 'mt-caution', '确认仅记录已知悉，异常仍需处理。'));
      entry.append(node('div', 'mt-actions', action('取消', () => select(null, row.id)),
        action('确认知悉', event => { if (event.isTrusted) void acknowledge(row.id); })));
    } else {
      entry.append(action('确认告警', event => { if (event.isTrusted) select(row.id, row.id); }));
    }
    return {element: entry, latest};
  }

  function select(id, focus) {
    if (busy || signal.aborted || !admin()) return;
    background?.abort();
    selected = id;
    display();
    entries.get(focus)?.element.querySelector('button')?.focus({preventScroll: true});
  }

  function lock(value, text) {
    busy = check.disabled = value;
    for (const button of notices.querySelectorAll('button')) button.disabled = value;
    status.textContent = text;
  }

  async function acknowledge(id) {
    if (busy || signal.aborted || !admin() || selected !== id ||
        !visibleAlerts(ctx, data).some(row => row.id === id && !row.acknowledged)) return;
    lock(true, '正在提交确认…');
    try {
      const result = await ctx.request('maintenance', {action: 'ack', id}, signal);
      if (signal.aborted) return;
      if (!admin() || !visibleAlerts(ctx, result).some(row => row.id === id && row.acknowledged)) throw new Error();
      data = result;
      lock(false, '已确认告警。');
    } catch {
      if (signal.aborted) return;
      data = null;
      lock(false, '告警确认结果待核实，请重新检查，避免重复提交。');
    }
    selected = null;
    display();
    check.focus({preventScroll: true});
    if (data) detail?.onAlerts(data);
  }

  async function read(mode) {
    if (signal.aborted || busy) return;
    if (mode === 'auto') {
      if (selected || background) return;
      background = new AbortController();
    } else {
      background?.abort();
      selected = null;
      lock(true, single ? '正在读取告警…' : '正在检查中心与本机环境…');
    }
    const cancel = mode === 'auto' ? AbortSignal.any([signal, background.signal]) : signal;
    const connected = authorized(ctx) && ctx.overview.operator.viewIds.length > 0;
    if (!single && mode === 'manual') ctx.reload();
    const [device, center] = await Promise.allSettled([
      single ? null : ctx.request('local', {action: 'check'}, cancel),
      connected ? ctx.request('maintenance', {action: 'list'}, cancel) : null,
    ]);
    if (mode === 'auto') background = null;
    if (cancel.aborted) return;
    local = device.value?.release === '2.1' ? device.value : null;
    data = null;
    if (center.value && authorized(ctx)) {
      try {
        visibleAlerts(ctx, center.value);
        data = center.value;
      } catch { data = null; }
    }
    const issues = [];
    if (!single && !local) issues.push('本机检查失败，请核对工作台安装。');
    if (!data && !guidance) issues.push(connected ? '中心告警读取失败，请重新检查。' : '暂无有效的广告户授权，请核对中心连接和设备权限。');
    if (mode === 'auto') setText(status, issues.join(' '));
    else lock(false, issues.join(' '));
    display();
    if (data) detail?.onAlerts(data);
  }

  const close = () => {
    lifetime.abort();
    root.replaceChildren();
  };
  if (single) {
    const update = next => {
      if (busy || signal.aborted || next.asOf < data?.asOf) return;
      data = next;
      if (data.alerts[0].acknowledged) selected = null;
      display();
    };
    update(detail.snapshot);
    return {close, update};
  }
  const timer = setInterval(() => void read('auto'), 60_000);
  signal.addEventListener('abort', () => clearInterval(timer), {once: true});
  void read('initial');
  return close;
}
