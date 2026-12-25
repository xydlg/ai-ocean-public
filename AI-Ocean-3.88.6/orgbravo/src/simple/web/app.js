const byId = id => document.getElementById(id);
const companies = {orgbravo: '企业乙', orgalpha: '企业甲'};
const editions = {standard: '智擎版', marketing: '标准版'};
const sources = {api: 'API 报表', browser: '浏览器采集'};
const modes = {off: '监控', analysis: '分析', managed: '托管'};
const autonomousUpdate = '请更新本机后台以启用自主托管。';
const collectionLabels = {ok: '已读取', partial: '部分读取', empty: '无记录', error: '读取失败'};
const liveRoomLabels = {unconfigured: '待配置抖音号', unknown: '状态待核', idle: '待播',
  preparing: '开播准备中', living: '直播中', paused: '已暂停', ended: '已下播'};
const todayRoomStates = {LIVING: '在播', END: '已结束', PREPARING: '开播准备中', PAUSE: '已暂停', UNKNOWN: '状态待核'};
const todayRoomFreshMs = 2 * 60_000;
const todayRoomCacheMs = 2_500;
// The list and binding detail can share a server read with a 30-second deadline.
const todayRoomReadTimeoutMs = 35_000;
// Match the six-minute window used for current analysis evidence.
const currentReadingMs = 6 * 60_000;
const browserScheduleLabels = {off: '已暂停', opening: '开播前盘点', full: '已开启'};
const referenceLabel = '可用（参考）';
const sourceNeedsAttention = label => label === '部分可用' || label === '暂不可用';
const directionLabels = {enable: '开启', pause: '暂停', hold: '维持', wait: '等待', readback: '复查回读',
  create_closed: '创建关闭广告', enable_created: '开启新广告', pause_created: '暂停新广告'};
const executionLabels = {advice: '建议', pending: '执行中', skipped: '已跳过', verified: '回读已核实',
  failed: '执行失败', unchanged: '原值已符合', uncertain: '待核实', shadow: '影子演练'};
const ledgerIssues = {
  day_limit: '较早的场次区间超出统计范围', conflicting_live_boundary: '开下播时间有冲突',
  missing_comparable_counters: '缺少可比消耗读数', missing_spend: '部分户或版本缺少可比消耗读数',
  filtered_spend_list: '浏览器消耗小计仅覆盖达到消耗门槛的广告',
  unobserved_boundary: '开下播边界采样待核', observation_gap: '采样中断', conflicting_observation: '平台读数有冲突',
  counter_rollback: '累计读数回退', observation_limit: '部分区间超出采样统计范围', counter_limit: '读数超出统计范围',
  unmatched_spend_counters: '消耗区间无法对齐', filtered_browser_list: '浏览器消耗小计仅覆盖达到消耗门槛的广告',
  partial_binding: '部分场次时段未建立广告户绑定', detail_limit: '部分广告明细超出查询范围'
};
const bridgeGaps = {retention: '远端样本已过保留期', authorization: '远端样本因授权缺失无法同步',
  multiple: '部分样本已过保留期，部分样本授权待核', 'remote-reset': '远端采集记录已重置'};
const number = new Intl.NumberFormat('zh-CN');
const percentage = new Intl.NumberFormat('zh-CN', {minimumFractionDigits: 2, maximumFractionDigits: 2});
const timeZone = 'Asia/Shanghai';
const timeOptions = {hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone};
const clock = new Intl.DateTimeFormat('zh-CN', {...timeOptions, month: '2-digit', day: '2-digit', second: '2-digit'});
const minuteClock = new Intl.DateTimeFormat('zh-CN', timeOptions);
const secondClock = new Intl.DateTimeFormat('zh-CN', {...timeOptions, second: '2-digit'});
const calendar = new Intl.DateTimeFormat('sv-SE', {timeZone});
const douyinOrder = new Intl.Collator('zh-CN', {numeric: true});
const douyinCompanies = ['orgalpha', 'orgbravo'];
const douyinStatuses = new Set(['idle', 'running', 'complete', 'partial', 'interrupted', 'failed']);
const pageSize = 30;
const historyConcurrency = 4;
const douyinPageSize = 12;
const douyinPollMs = 5_000;
const views = new Map();
const rendered = new WeakMap();
let state, stateRead, etag, draft, focusBeforeDraft, displayedDay;
let nextReadingExpiry = Infinity;
let canceledDraft;
let directoryAccounts = new Map(), directoryScope, remoteAccounts = new Map();
const todayRoomScopes = new Map(Object.keys(companies).map(company => [company, {superseded: new Set()}]));
const todayRoomCache = new Map();
const todayRoomAliasCache = new Map();
let todayRoomAliasAuthority;
let todayRooms, todayRoomHistory, todayRoomsRead, todayRoomsDeadline, todayRoomsError;
let todayRoomsCompany = 'orgalpha', todayRoomsCompanyInitialized = false;
let todayRoomBinding;
let awemeDirectory;
let pendingHistoryReads = 0;
let busy = false;
let pendingAnalysisId = null;
let offline = false;
let tab = 'board';
const tabPositions = new Map();
let managedDraft;
let learningDraft;
let endDraft;

const items = value => Array.isArray(value) ? value : [];
const keyOf = (...parts) => JSON.stringify(parts);
const accountKey = item => keyOf(item.company, item.accountId);
const sessionId = anchor => anchor.activeSession?.id ?? null;
const getAnchor = id => state?.anchors.find(anchor => anchor.id === id);
const lookup = (labels, key) => Object.hasOwn(labels, key) ? labels[key] : key;
const validCount = value => Number.isSafeInteger(value) && value >= 0;
const count = value => validCount(value) ? number.format(value) : '—';
const validDouyinHandle = value => typeof value === 'string' && /^[^\p{White_Space}\p{C}]{1,128}$/u.test(value);

function boundDouyinHandle(identity) {
  if (typeof identity !== 'string' || !identity.startsWith('aweme:')) return null;
  const handle = identity.slice('aweme:'.length);
  return validDouyinHandle(handle) ? handle : null;
}

function currentOfficialRoomLiving(anchor) {
  const monitor = anchor.liveRoomMonitor;
  return monitor?.state === 'living' && Boolean(monitor.roomId) && monitor.roomId === anchor.activeSession?.platformSessionId;
}

function officialLiveAllowsManagement(anchor) {
  const identity = anchor.platformAnchorId ?? anchor.activeSession?.roomIdentity;
  const mapped = boundDouyinHandle(identity) !== null ||
    typeof identity === 'string' && /^ocean-anchor:[1-9]\d{0,19}$/u.test(identity);
  return !mapped || currentOfficialRoomLiving(anchor);
}

function money(value) {
  if (!validCount(value)) return '—';
  return '¥' + number.format(BigInt(value) / 100n) + '.' + String(value % 100).padStart(2, '0');
}

function time(value, formatter = clock) {
  return Number.isSafeInteger(value) && Number.isFinite(new Date(value).getTime()) ? formatter.format(value) : '';
}

function cleanText(value) {
  if (typeof value !== 'string') return typeof value === 'number' ? String(value) : '';
  return value
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '［已隐藏］')
    .replace(/\bBearer\s+[\w./+~=-]+/gi, 'Bearer ［已隐藏］')
    .replace(/\b(access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|password|cookie|csrf)\b(["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;<>]+)/gi,
      '$1$2［已隐藏］');
}

function escape(value) {
  return String(value ?? '').replace(/[&<>"']/g, char =>
    ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[char]);
}

const text = value => escape(cleanText(value));
const shown = value => text(value) || '未记录';
const disabled = value => value ? ' disabled' : '';
const accountFor = target => directoryAccounts.get(accountKey(target));
const accountLabel = (target, account = accountFor(target)) =>
  [lookup(companies, target.company), account?.name === target.accountId ? '' : account?.name, target.accountId]
    .filter(Boolean).join(' · ');

function message(id, value) {
  const element = byId(id);
  const safe = cleanText(value);
  if (element.textContent !== safe) element.textContent = safe;
  element.hidden = !safe;
}

function paint(element, html) {
  if (rendered.get(element) === html) return;
  const active = document.activeElement;
  const focusKey = element.contains(active) ? active.dataset.focus : null;
  // Polling and "show more" can rebuild an open report while it is scrolled sideways.
  const positions = new Map();
  if (element.classList.contains('detail')) for (const table of element.querySelectorAll('.scroll')) {
    if (table.scrollLeft || table.scrollTop) positions.set(table.dataset.focus, [table.scrollLeft, table.scrollTop]);
  }
  rendered.set(element, html);
  element.innerHTML = html;
  if (positions.size) for (const table of element.querySelectorAll('.scroll')) {
    const position = positions.get(table.dataset.focus);
    if (position) table.scrollTo(...position);
  }
  if (focusKey) {
    const controls = [...element.querySelectorAll('[data-focus]')];
    const next = controls.find(node => node.dataset.focus === focusKey) ??
      (active.dataset.more && controls.find(node => node.dataset.focus === keyOf('table', active.dataset.more)));
    next?.focus({preventScroll: true});
  }
}

function action(label, type, {key, block, css = '', extra = ''} = {}) {
  return `<button type="button" class="${css}" data-action="${type}" data-focus="${escape(key ?? type)}"${disabled(block)}${extra}>${label}</button>`;
}

function canWrite() {
  return Boolean(state && !busy && !offline);
}

async function request(path, {body, signal, tag, timeout = body === undefined ? 10_000 : 25_000} = {}) {
  const headers = {Accept: 'application/json'};
  const deadline = AbortSignal.timeout(timeout);
  signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  if (tag) headers['If-None-Match'] = tag;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['X-CSRF-Token'] = state.csrf;
    headers['X-AI-Ocean-History'] = 'visible';
  }
  const response = await fetch('/api/' + path, {cache: 'no-store', signal, headers,
    method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body)});
  const deviceUnverified = response.headers.get('X-AI-Ocean-Online') === '0';
  if (deviceUnverified && path.startsWith('today-live-room')) {
    throw Object.assign(new Error('设备授权待核实'), {status: 403, deviceUnverified});
  }
  if (response.status === 304) return {notModified: true, deviceUnverified};
  const reply = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(new Error(reply?.error || '请求失败（HTTP ' + response.status + '）'),
    {status: response.status, authorizationUncertain: reply?.authorizationUncertain === true});
  if (!reply || typeof reply !== 'object') throw new Error('本机服务未返回有效数据');
  return {reply, etag: response.headers.get('ETag'), deviceUnverified};
}

function isState(value) {
  return Array.isArray(value?.anchors) && Array.isArray(value.accounts) && typeof value.csrf === 'string';
}

function applyState(next) {
  const previousCsrf = state?.csrf;
  const previousDirectory = directoryScope;
  const previousOrders = state?.businessOrders?.status;
  state = next;
  directoryAccounts = new Map(next.accounts.map(account => [accountKey(account), account]));
  directoryScope = keyOf(next.directory?.version, [...directoryAccounts.keys()].sort());
  remoteAccounts = new Map(items(next.collector?.accounts).map(account => [accountKey(account), account]));
  if (next.csrf !== previousCsrf || directoryScope !== previousDirectory) {
    for (const view of views.values()) clearDetails(view);
  } else if (previousOrders !== next.businessOrders?.status &&
      ['unconfigured', 'unavailable', 'closed'].includes(next.businessOrders?.status)) {
    for (const view of views.values()) {
      cancelHistoryReads(view, true);
      cancelSessionReads(view);
    }
  }
  offline = false;
  if (syncTodayRoomsScopes()) void refreshTodayRooms();
}

async function refresh(force = false) {
  if (!force && (busy || stateRead)) return;
  stateRead?.abort();
  const read = new AbortController();
  stateRead = read;
  byId('retry').disabled = true;
  const wasOffline = offline;
  let changed = false;
  try {
    const result = await request('state?view=center&history=visible', {signal: read.signal, tag: force ? null : etag});
    if (read.signal.aborted) return;
    if (!result.notModified) {
      if (!isState(result.reply)) throw new Error('工作台状态无效');
      applyState(result.reply);
      etag = result.etag;
      changed = true;
    }
    if (result.deviceUnverified) {
      clearTodayRooms();
      todayRoomsError = 'device';
      changed = true;
    }
    offline = false;
  } catch {
    if (!read.signal.aborted) {
      offline = true;
      clearTodayRooms();
    }
  } finally {
    if (stateRead === read) {
      stateRead = null;
      byId('retry').disabled = busy;
      if (changed || offline !== wasOffline || displayedDay !== calendar.format(Date.now()) || Date.now() >= nextReadingExpiry) render();
      else refreshVisibleHistories();
      if (wasOffline && !offline) void refreshTodayRooms();
    }
  }
}

async function mutate(path, body, {onReply, onError} = {}) {
  if (!canWrite()) return false;
  busy = true;
  if (path === 'mode' && body.mode === 'analysis') pendingAnalysisId = body.id;
  stateRead?.abort();
  stateRead = null;
  etag = null;
  message('notice', '');
  render();
  let receivedState = false;
  try {
    const {reply} = await request(path, {body});
    if (isState(reply)) {
      applyState(reply);
      receivedState = true;
    }
    onReply?.(reply);
    return true;
  } catch (error) {
    const issue = error.status ? error.message : '提交结果待确认。正在重新读取工作台，请核对状态后重试。';
    if (onError) onError(issue, error);
    else message('notice', issue);
    return false;
  } finally {
    const wasStartingAnalysis = pendingAnalysisId !== null;
    pendingAnalysisId = null;
    if (!receivedState) {
      if (wasStartingAnalysis) render();
      await refresh(true);
    }
    busy = false;
    render();
  }
}

function currentReadings(anchor) {
  const byAccount = new Map(items(anchor.readings).map(reading => [accountKey(reading), reading]));
  return items(anchor.accounts).map(target => byAccount.get(accountKey(target)) ?? target);
}

function remoteIssues(account) {
  const entry = remoteAccounts.get(accountKey(account));
  if (!entry && state.collector?.mode === 'local') return [];
  const access = {pending: '等待远端采集', unverified: '远端采集授权待核', revoked: '远端采集授权已撤销'};
  const gap = entry?.gap ? bridgeGaps[entry.gap.reason] || '远端采样有缺口' : null;
  const transport = state.collector?.status === 'error' ? state.collector.error || 'Ubuntu 采集连接中断' : null;
  return [entry?.error, gap, access[entry?.access], transport].filter(Boolean);
}

function sourceState(reading, account, source) {
  const remote = source === 'api' ? remoteAccounts.get(accountKey(account)) : null;
  const authorized = Boolean(accountFor(account));
  const issues = [...items(reading?.issues), reading?.error, reading?.data?.error,
    ...(source === 'api' ? remoteIssues(account) : [])].filter(Boolean);
  const sampleDay = reading?.statDate || reading?.data?.statDate;
  const status = reading?.status ?? reading?.collectionStatus ?? reading?.data?.collectionStatus;
  const outdated = sampleDay && sampleDay !== displayedDay;
  if (outdated) issues.push('最近一份读数属于 ' + sampleDay);
  if (source === 'browser' && !authorized) issues.push('当前户授权待核');
  const unique = [...new Set(issues)];
  const pending = !status && !reading?.error && !outdated && !remote?.error &&
    (!unique.length || remote?.access === 'pending' && unique.length === 1);
  const reference = source === 'browser' && status === 'partial' && reading?.referenceUsable === true && authorized &&
    sampleDay && sampleDay === displayedDay && !reading.error && !reading.data?.error && !reading.stale;
  let label;
  if (reading?.loading && reading.pendingEdition === 'marketing' && authorized && !outdated && !unique.length) label = '智擎版已读取，标准版读取中';
  else if (pending) label = reading?.loading ? '正在读取' : '待采集';
  else if (outdated || status === 'error' || !authorized ||
           remote?.access === 'revoked' || remote?.access === 'unverified') label = '暂不可用';
  else if (reference) label = referenceLabel;
  else if (status === 'partial' || (unique.length || reading?.stale) && (status === 'ok' || status === 'empty')) label = '部分可用';
  else if (unique.length) label = '暂不可用';
  else label = '可用';
  return {label, issues: unique};
}

function currentReading(read) {
  const at = read?.updatedAt;
  const now = Date.now();
  if (!validCount(at) || read.stale || (read.statDate ?? read.data?.statDate) !== displayedDay ||
      at > now || now - at >= currentReadingMs) return false;
  // Also expire an otherwise unchanged receipt when the server returns 304.
  nextReadingExpiry = Math.min(nextReadingExpiry, at + currentReadingMs);
  return true;
}

function overviewApiState(account) {
  const result = sourceState(account.api, account, 'api');
  const lane = account.api;
  if (result.label === '可用' && lane?.statDate && validCount(lane.updatedAt) && !currentReading(lane)) {
    return {label: '报表待更新', issues: ['上次 API 读数 ' + lane.statDate + ' ' + time(lane.updatedAt, minuteClock)], warning: true};
  }
  return result;
}

// The overview describes the effect on the account. Source panels retain the
// original receipts, retry state, warnings and timestamps for diagnosis.
function browserOverview(account, mode) {
  const lane = account.browser;
  const result = sourceState(lane, account, 'browser');
  const api = account.api;
  const apiState = overviewApiState(account);
  const reportIssues = apiState.issues.map(issue => /^(标准版|智擎版) · (账户日报|广告明细|素材明细) · /u.exec(issue));
  const knownApi = currentReading(api) && !api.error && !api.data?.error && !remoteIssues(account).length &&
    (api.status === 'ok' && apiState.label === '可用' ||
      api.status === 'partial' && reportIssues.length > 0 && reportIssues.every(Boolean));
  const hasApiAds = edition => knownApi && !reportIssues.some(issue => issue[1] === edition && issue[2] === '广告明细');
  const usingApi = Object.values(editions).every(hasApiAds);
  const note = (label, issues = [], warning = false) => ({label, issues, warning});
  if (!accountFor(account)) return note('广告户授权待核', [], true);
  if (mode === 'off') return note('已暂停');
  if (result.label === '待采集' || result.label === '正在读取' || result.label === '智擎版已读取，标准版读取中') return note(result.label);
  if (lane?.stale || (lane?.statDate && lane.statDate !== displayedDay) ||
      (validCount(lane?.updatedAt) && !currentReading(lane) && lane.statDate && lane.status !== 'error')) {
    const at = time(lane.updatedAt, minuteClock);
    const when = [lane.statDate, at].filter(Boolean).join(' ');
    return note('补充数据待更新', [when ? '上次浏览器读数 ' + when : '本户浏览器读数尚未更新'], !usingApi);
  }
  if (result.label === '可用') {
    if (mode !== 'opening' && lane?.status === 'ok' && currentReading(lane) && (apiState.warning || sourceNeedsAttention(apiState.label))) {
      const onlyMaterials = knownApi && reportIssues.length && reportIssues.every(issue => issue[2] === '素材明细');
      return note(onlyMaterials ? '可参考已采素材的消耗、展示和点击' : '可参考已采广告的消耗、展示和点击');
    }
    return note(result.label);
  }

  // Each issue carries its edition and affected collection. Two visits to one
  // blocked tab should describe its missing business fields only once.
  const byEdition = new Map();
  for (const issue of result.issues) {
    const [edition, section, ...detail] = issue.split(' · ');
    if (!Object.values(editions).includes(edition)) continue;
    // Approximate amounts can be consulted in details. Unread rows or prices
    // still need to be identified even when the rest of a frame is usable.
    if (result.label === referenceLabel && /素材参考读数/u.test(issue)) continue;
    let gap;
    if (section === '定向溢价任务盘点' || /定向溢价任务/u.test(section)) gap = '定向溢价任务';
    else if (section === '广告采集') {
      const reason = detail.join(' · ');
      const missing = /^广告缺少(消耗|展示数|点击数)(?:、(?:消耗|展示数|点击数))*$/u.test(detail.at(-1)) ?
        detail.at(-1).slice('广告缺少'.length) : null;
      if (missing) {
        // The compact API receipt proves report health, not that a given ad ID
        // and each missing field are present in the same edition's ad report.
        const object = detail.slice(0, -1).join(' · ') || '广告';
        gap = object + '的' + missing + (hasApiAds(edition) ? '（可核对 API 同广告明细）' : '');
      } else {
        // Only a named collection note proves the failure is inside one ad.
        // A whole edition can fail while attempting to open a material drawer.
        const row = /^(.+（\d+）|\d+) · (.+)$/u.exec(reason);
        gap = row && /素材/u.test(row[2]) ? row[1] + '的素材明细及付费次数' :
          hasApiAds(edition) ? '广告设置、素材明细及付费次数' : '广告读数、设置、素材明细及付费次数';
      }
    } else gap = '浏览器明细';
    if (!byEdition.has(edition)) byEdition.set(edition, new Set());
    byEdition.get(edition).add(gap);
  }
  const gaps = [...byEdition].map(([edition, fields]) => edition + ' · ' + [...fields].join('、') + '待核');
  if (!gaps.length) {
    if (result.label === referenceLabel && result.issues.length && result.issues.every(issue => /素材参考读数/u.test(issue))) return note(referenceLabel);
    gaps.push(usingApi ? '广告设置、素材付费次数及定向溢价任务待核' : '本户广告与素材的浏览器读数待核');
  }
  return note(usingApi ? '补充明细待更新' : '明细待补读', gaps, !usingApi);
}

function sourceLine(anchor, source, view) {
  const label = source === 'api' ? 'API' : '浏览器兜底';
  const readings = currentReadings(anchor);
  if (!readings.length) return `<p class="meta">${label} · —</p>`;
  const counts = new Map();
  const reasons = [];
  const attention = new Set();
  for (const reading of readings) {
    const result = source === 'browser' ? browserOverview(reading, anchor.liveRoomMonitor?.browserMode) : overviewApiState(reading);
    if (result.warning || sourceNeedsAttention(result.label)) attention.add(result.label);
    counts.set(result.label, (counts.get(result.label) || 0) + 1);
    if (result.label === referenceLabel) continue;
    for (const issue of result.issues) reasons.push(readings.length === 1 ? issue : issue + '（广告户 ' + reading.accountId + '）');
  }
  const mixed = attention.size > 0 && attention.size < counts.size;
  let summary = [...counts].map(([state, n]) => {
    const words = readings.length === 1 ? state : n + ' 户' + state;
    return mixed && attention.has(state) ? '<span class="warning">' + words + '</span>' : words;
  }).join('、');
  const single = readings.length === 1 && readings[0][source];
  if (single?.stale && counts.has('部分可用') && validCount(single.updatedAt)) summary += ' · 沿用 ' + time(single.updatedAt, minuteClock) + ' 读数';
  let note = '';
  if (reasons.length) {
    const first = cleanText(reasons[0]);
    if (source === 'browser' && reasons.length === 1) {
      note = '<p class="source-reason' + (attention.size ? ' warning' : '') + '">' + text(first) + '</p>';
    } else if (reasons.length === 1 && first.length <= 65) note = '<p class="source-reason warning">' + text(first) + '</p>';
    else {
      const key = keyOf('source-issues', source);
      const preview = first.length > 35 ? first.slice(0, 35) + '…' : first;
      const title = source === 'browser' ? '待更新明细' : view.sections.has(key) ? '收起原因' : text(preview);
      note = section(view, key, title + '（' + reasons.length + ' 项）', () => warningsHtml(reasons), 'source-reasons');
    }
  }
  const warn = attention.size > 0 && !mixed;
  const statusText = mixed ? `<span>${label} · ${summary}</span>` : label + ' · ' + summary;
  return `<div class="source-line"><p class="meta ${warn ? 'warning' : ''}">${statusText}</p>${note}</div>`;
}

const spendStartHint = '任一绑定户的 API 当日消耗增加即开播。所有绑定户连续 10 分钟都没有新增消耗后，再次增加的第一笔计入新场。API 缺数会打断停耗计时。';

function officialLiveStatus(monitor) {
  if (!monitor) return '';
  const unreadable = offline && monitor.state !== 'unconfigured';
  const roomState = unreadable ? 'unknown' : monitor.state;
  const label = Object.hasOwn(liveRoomLabels, roomState) ? liveRoomLabels[roomState] : liveRoomLabels.unknown;
  const observed = time(monitor.observedAt, minuteClock);
  const detail = [observed && '读取于 ' + observed, unreadable ? '工作台连接中断' : monitor.reason].filter(Boolean).join(' · ');
  return `<p class="meta">官方直播状态 · ${label}</p>${detail ? '<p class="meta">' + text(detail) + '</p>' : ''}`;
}

function stage(anchor) {
  const active = anchor.activeSession;
  const live = anchor.live;
  const monitor = anchor.liveRoomMonitor;
  const officialConfigured = monitor && monitor.state !== 'unconfigured';
  const platformSession = active?.platformSessionId || active?.startSource === 'platform' || active?.source === 'platform';
  const manualAllowed = active ? live?.canEndManually ?? !platformSession : live?.canStartManually ?? live?.available !== true;
  const spendStarted = active?.startSource === 'spend';
  const awaitingStart = !active && anchor.accounts.length > 0;
  let label = '未登记场次';
  if (active) label = platformSession ? '平台已报开播' : spendStarted ? '消耗触发开播' : '已登记开播';
  else if (awaitingStart) label = officialConfigured ? '等待开播识别' : '等待新增消耗';
  const when = active ? time(active.startedAt) : '';
  const idle = active?.spendIdle?.status === 'pending_end' ? active.spendIdle : null;
  const living = currentOfficialRoomLiving(anchor);
  const legacyIdleLock = idle && living && anchor.ai?.mode === 'managed' && anchor.ai.managedPolicy?.strategy !== 'autonomous';
  if (idle && !living) label = '已停耗，待确认下播';
  const showSpendHint = (awaitingStart && !officialConfigured) || spendStarted;
  return `<div class="line-session">
    ${officialLiveStatus(monitor)}
    ${monitor ? '<p class="meta">开播识别</p>' : ''}
    <p${active ? ' class="status"' : ''}${showSpendHint ? ' title="' + spendStartHint + '"' : ''}>${label}</p>
    ${when ? `<small class="session-time">${spendStarted ? '起算于 ' : ''}${when}</small>` : ''}
    ${legacyIdleLock ? '<p class="meta warning">连续停耗，托管写入暂停</p>' : ''}
    ${idle ? '<small>两版日报共同停耗 ' + time(idle.from, minuteClock) + ' 至 ' + time(idle.through, minuteClock) + '，已满 10 分钟</small>' : ''}
    ${manualAllowed ? action(active ? '登记下播' : '登记开播', active ? 'end' : 'start', {
      css: 'compact session-button', block: !canWrite() || !anchor.accounts.length,
      extra: active ? ' title="按当前时间登记本场下播"' : ' title="登记本场开始时间"'
    }) : ''}
    ${active && manualAllowed && state.features?.managedPolicy ? action('补登实际下播时间', 'end-at', {css: 'compact', block: !canWrite()}) : ''}
    ${active?.canConfirmFirstDaySpend && !active.firstDaySpendConfirmed ? action(
      calendar.format(active.startedAt) === displayedDay ? '按今日首场补计' : '按开播日首场补计', 'first-day-spend', {
      css: 'compact session-button', block: !canWrite()
    }) : ''}
    ${anchor.sessionNotice ? '<p class="metric-gap warning">' + text(anchor.sessionNotice) + '</p>' : ''}
    </div>`;
}

function analysisInputWait(anchor) {
  const ai = anchor.ai, input = ai?.lastInput, accounts = items(input?.accounts);
  if (ai?.error !== '等待主播名下广告户的当日采集数据和有效授权' || input?.submitted !== false ||
      !accounts.length || !validCount(input.at)) return null;
  const missingAccess = accounts.filter(account => account.permission !== 'authorized').length;
  const next = ai.nextAnalysisAt ? ' · 下次分析 ' + time(ai.nextAnalysisAt) : '';
  if (missingAccess) return {text: '上轮分析有 ' + missingAccess + ' 个广告户的读取授权待核' + next, warning: true};
  const verifiedAccounts = new Set(accounts.map(accountKey));
  const received = items(anchor.readings).some(row => verifiedAccounts.has(accountKey(row)) &&
    [row.api, row.browser].some(lane => lane && !lane.stale && !lane.error && lane.updatedAt > input.at &&
      lane.statDate === displayedDay && ['ok', 'partial', 'empty'].includes(lane.status)));
  return {text: (received ? '已收到新的当日采集数据' : '上轮分析未取得当日有效读数') + next, warning: false};
}

function modeLine(anchor, view) {
  const ai = anchor.ai ?? {};
  const mode = ai.mode || 'off';
  const connected = state.connection?.connected && state.connection?.sharing && !state.connection?.pending;
  const supportsAutonomous = state.features?.autonomousManagement === true;
  const officialReady = officialLiveAllowsManagement(anchor);
  const buttons = Object.entries(modes).map(([value, label]) => {
    const active = value === mode;
    const unavailable = !canWrite() || active || (value !== 'off' &&
      (!connected || !anchor.accounts.length || value === 'managed' && (!anchor.activeSession || !supportsAutonomous || !officialReady)));
    return action(label, 'mode', {key: value, block: unavailable, extra: ` data-mode="${value}" aria-pressed="${active}"`});
  }).join('');
  const result = ai.lastAnalysis;
  const lastAction = items(result?.actions).at(-1);
  const starting = pendingAnalysisId === anchor.id;
  let progress = '';
  if (starting || ai.phase === 'verifying') progress = '正在核验…';
  else if (ai.phase === 'analyzing') progress = '正在分析…';
  else if (ai.running && mode === 'analysis') {
    // Older servers expose the latest input and result but do not identify the active phase.
    const submitted = ai.lastInput?.submitted && !ai.error && ai.lastInput.at > (result?.at ?? 0);
    progress = submitted ? '正在分析…' : '正在核验…';
  } else if (ai.running && !ai.error) progress = '正在分析…';
  const wait = analysisInputWait(anchor);
  const feedback = wait?.text || ai.error || (mode === 'analysis' ? result?.at && '上次分析 ' + time(result.at) : result?.summary) ||
    (mode === 'off' || !ai.nextAnalysisAt ? '' : '下次分析 ' + time(ai.nextAnalysisAt));
  const summary = cleanText(feedback);
  let feedbackHtml = '';
  if (progress) feedbackHtml = `<p class="ai-note line-note muted" role="status">${progress}</p>`;
  else if (!ai.error && summary.length > 88) feedbackHtml = section(view, 'analysis-summary', '最近分析 · ' + text(summary.slice(0, 36)) + '…',
    () => '<p class="ai-note line-note">' + text(summary) + '</p>', 'analysis-summary');
  else if (summary) feedbackHtml = `<p class="ai-note line-note ${(wait?.warning ?? Boolean(ai.error)) ? 'warning' : 'muted'}">${text(summary)}</p>`;
  const receipt = !starting && mode !== 'analysis' && lastAction &&
    [lookup(directionLabels, lastAction.action), lookup(executionLabels, lastAction.status)].filter(Boolean).join(' · ');
  let availability = '';
  if (!supportsAutonomous) availability = autonomousUpdate;
  else if (!connected) availability = '请先连接 ChatGPT 并授权分析';
  else if (!anchor.accounts.length) availability = '请先绑定广告户';
  else if (!officialReady) availability = '等待官方确认当前直播间在播';
  else if (!anchor.activeSession) availability = '登记开播后可启用托管';
  else if (anchor.activeSession.spendIdle?.status === 'pending_end' && !currentOfficialRoomLiving(anchor)) {
    availability = '等待确认下播，暂停自动调控';
  } else if (ai.writeBlock) availability = ai.writeBlock;
  else if (mode === 'managed' && !starting && validCount(ai.lastInput?.actionableProjectCount)) {
    availability = '本轮可执行 ' + count(ai.lastInput.actionableProjectCount) +
      (ai.managedPolicy?.strategy === 'autonomous' ? ' 个广告' : ' 个智擎项目');
    const issue = items(ai.lastInput.accounts).flatMap(row => items(row.issues))[0];
    if (!ai.lastInput.actionableProjectCount && issue) availability += ' · ' + issue;
  }
  return `<div class="line-ai">
    <div class="segments" role="group" aria-label="${text(anchor.name)} AI 状态">${buttons}</div>
    ${anchor.businessGoals ? action('经营目标', 'goals', {css:'compact', block:!canWrite(),
      extra: ` aria-label="${text(anchor.name)}的经营目标"`}) : ''}
    ${availability ? '<p class="meta">' + text(availability) + '</p>' : ''}
    ${feedbackHtml}
    ${receipt ? `<p class="meta">${text(receipt)}</p>` : ''}
    </div>`;
}

function analysisResultHtml(view, anchor, moreKey = 'more-advice') {
  const result = anchor.ai?.mode === 'analysis' ? anchor.ai.lastAnalysis : null;
  function adLabel(row) {
    const identity = [editions[row.edition], row.adName ? row.adId : null,
      anchor.accounts.length > 1 ? accountLabel(row) : null].filter(Boolean).join(' · ');
    return shown(row.adName || row.adId) + '<small>' + text(identity) + '</small>';
  }
  function table(rows, name, firstColumn) {
    const body = rows.map(row => '<tr><th scope="row">' + adLabel(row) +
      '</th><td>' + text(row.suggestion) + '</td></tr>').join('') ||
      '<tr><td colspan="2" class="muted">正在等待首次分析结果。</td></tr>';
    return '<table class="advice-table" aria-label="' + name + '">' +
      '<thead><tr><th scope="col">' + firstColumn + '</th><th scope="col">建议</th></tr></thead><tbody>' + body + '</tbody></table>';
  }
  if (!Array.isArray(result?.adAdvice)) {
    // Older servers can supply a summary in place of per-ad advice.
    return result?.summary ? section(view, 'analysis-summary', '查看上次分析（旧格式）',
      () => '<p class="ai-note line-note">' + text(result.summary) + '</p>', 'analysis-summary') :
      table([], '本轮广告建议', '广告');
  }
  const focusCount = validCount(result.focusCount) ? Math.min(result.focusCount, 3) : 3;
  const first = result.adAdvice.slice(0, focusCount);
  const remaining = result.adAdvice.length - first.length;
  const top = first.length ? table(first, '本轮广告建议', remaining ? '重点关注的广告' : '广告') : '';
  const more = remaining ? section(view, moreKey, '其他广告建议（' + count(remaining) + ' 条）',
    () => table(result.adAdvice.slice(first.length), '其他广告建议', '广告'), 'more-advice') : '';
  const notice = result.adviceNotice || (!result.adAdvice.length && '本轮暂无逐条广告建议。');
  const missing = items(result.missingAds);
  const pending = missing.length ? section(view, moreKey + '-pending', '待补建议的广告（' + count(missing.length) + ' 条）',
    () => '<ul class="pending-advice">' + missing.map(ad => '<li>' + adLabel(ad) + '</li>').join('') + '</ul>') : '';
  return top + more + (notice ? '<p class="muted">' + text(notice) + '</p>' : '') + pending;
}

function metricCell(label, formatted, hint = {}) {
  const extra = hint.text ? `<p class="meta ${hint.warning ? 'warning' : ''}">${text(hint.text)}</p>` : '';
  return `<div><span class="metric-label">${label}</span><p class="metric-value" aria-label="${label} ${formatted}">${formatted}</p>${extra}</div>`;
}

function deliveryUnitsCell(view, units) {
  let value = '待核实';
  if (validCount(units?.count)) {
    if (units.complete) value = count(units.count);
    else if (units.count > 0) value = '至少 ' + count(units.count);
  }
  const breakdown = section(view, 'delivery-units', '今日消耗 &gt; 0.10 元', () => {
    const fields = [['标准版单元', units?.marketingUnits], ['智擎项目', units?.standardProjects], ['定向溢价任务', units?.targetTasks]];
    const prefix = !units?.complete && units?.count > 0 ? '<p>当前已核实</p>' : '';
    return prefix + fields.map(([label, n]) => '<p>' + label + ' ' + (validCount(n) ? count(n) : '待核实') + '</p>').join('');
  }, 'source-reasons');
  return '<div><span class="metric-label">投放单元</span><p class="metric-value" aria-label="投放单元 ' + value + '">' +
    value + '</p>' + breakdown + '</div>';
}

function scopeGaps(metrics) {
  const entries = items(metrics.gaps).length ? metrics.gaps : items(metrics.issues);
  const labels = entries.map(gap =>
    typeof gap === 'string' ? lookup(ledgerIssues, gap) : gap?.message);
  return [...new Set(labels.filter(Boolean))];
}

function dataSourceLabel(value) {
  return lookup({'oceanengine-api': 'API 报表', 'oceanengine-browser': '浏览器采集'}, value);
}

function lineHtml(anchor, view) {
  const m = anchor.metrics ?? {};
  const spendGap = m.sessionPartial ? lookup(ledgerIssues, items(m.issues)[0]) || scopeGaps(m)[0] || '本场消耗覆盖待核' : '';
  const accountCount = anchor.accounts.length;
  const orders = anchor.activeSession && anchor.businessOrders;
  const active = anchor.activeSession;
  const goals = active && (anchor.ai?.mode === 'managed' ? anchor.ai.managedPolicy : anchor.businessGoals);
  const alert = goals?.spendAlertFen, target = goals?.targetCostFen;
  const reached = validCount(alert) && validCount(m.sessionSpendFen) && m.sessionSpendFen >= alert;
  const spendHint = validCount(alert) ? (reached ? '观测消耗已达警戒线 ' : '警戒线 ') + money(alert) : '';
  const aboveTarget = validCount(target) && m.partial === false && orders?.status === 'ready' &&
    orders.partial === false && validCount(orders.count) && orders.count > 0 && validCount(m.sessionSpendFen) &&
    BigInt(m.sessionSpendFen) > BigInt(orders.count) * BigInt(target);
  const costHint = validCount(target) ? (aboveTarget ? '高于目标 ' : '目标 ') + money(target) : '';
  const spendBasis = active?.firstDaySpendConfirmed ? '已确认首场，开播当日按 API 日报累计' : '';
  const orderHint = orders ? ['企业乙订单 API', orders.status !== 'ready' && businessOrderStatus(orders),
    orders.partial && '本场订单待核'].filter(Boolean).join(' · ') : '';
  const targetOrders = goals?.strategy === 'autonomous' && goals.targetOrderCount;
  let orderProgress = '';
  if (Number.isSafeInteger(targetOrders) && targetOrders > 0) {
    orderProgress = '目标 ' + count(targetOrders) + ' 单';
    if (orders?.status === 'ready' && orders.partial === false && validCount(orders.count)) {
      const remaining = targetOrders - orders.count;
      orderProgress += remaining > 0 ? ' · 还差 ' + count(remaining) + ' 单' : ' · 已达目标';
    }
  }
  const browserMode = anchor.liveRoomMonitor?.browserMode;
  const browserSchedule = !offline && Object.hasOwn(browserScheduleLabels, browserMode) ? browserScheduleLabels[browserMode] : '';
  return `<div class="anchor-name">
    ${action(text(anchor.name), 'detail', {css: 'anchor-label', extra:
      ` aria-label="${text(anchor.name)}" title="${view.open ? '收起' : '展开'}主播明细" aria-expanded="${view.open}" aria-controls="${view.body.id}"`})}
    <small>${accountCount} 个广告户</small>
    ${state.features?.closedAdCreation && accountCount ? action('按模板建广告', 'ad-open', {
      css: 'compact ad-entry', extra: ` aria-controls="${view.body.id}"`
    }) : ''}
    </div>
    ${stage(anchor)}
    ${metricCell('今日消耗', money(m.todaySpendFen), {text: m.todayPartial ? '覆盖待核' : '', warning: true})}
    ${metricCell('本场总消耗', money(m.sessionSpendFen), {
      text: [spendHint, spendBasis, spendGap].filter(Boolean).join(' · '), warning: reached || m.sessionPartial
    })}
    ${deliveryUnitsCell(view, anchor.deliveryUnits)}
    ${metricCell('本场总出单', businessOrderCount(orders), {text: [orderProgress, orderHint].filter(Boolean).join(' · '), warning: orders?.partial || orders?.status === 'stale'})}
    ${metricCell('每单成本', orders?.count > 0 ? money(m.costPerOrderFen) : '—', {text: costHint || (active ? '本场总消耗 ÷ 总出单' : ''), warning: aboveTarget})}
    <div class="line-sources">${sourceLine(anchor, 'api', view)}${sourceLine(anchor, 'browser', view)}
    ${browserSchedule ? '<p class="meta">浏览器自动采集 · ' + browserSchedule + '</p>' : ''}
    </div>
    ${modeLine(anchor, view)}`;
}

function facts(entries) {
  return '<dl class="facts">' + entries.map(([label, value]) =>
    '<div><dt>' + text(label) + '</dt><dd>' + shown(value) + '</dd></div>').join('') + '</dl>';
}

const basicReportFields = [['消耗', 'spendFen'], ['展示', 'impressions'], ['点击', 'clicks']];
const apiReportFields = [...basicReportFields, ['平台转化', 'conversions'], ['点击率', 'ctrPercent'],
  ['平均点击成本', 'cpcFen'], ['千次展示成本', 'cpmFen']];

function metric(row, key) {
  const value = row?.[key];
  if (key === 'ctrPercent') return Number.isFinite(value) && value >= 0 ? percentage.format(value) + '%' : '—';
  if (key === 'cpcFen' || key === 'cpmFen') return money(value);
  if (!validCount(value)) return '未记录';
  return key === 'spendFen' ? money(value) : count(value);
}

function totalsHtml(row, isApi) {
  return facts((isApi ? apiReportFields : basicReportFields).map(([label, key]) => [label, metric(row, key)]));
}

function section(view, key, title, contents, css = '') {
  const open = view.sections.has(key);
  return `<details class="${css}"${open ? ' open' : ''}>
    <summary data-section="${escape(key)}" data-focus="${escape(key)}">${title}</summary>
    ${open ? contents() : ''}</details>`;
}

function showRows(view, rows, key, renderRow) {
  return rows.slice(0, view.limits.get(key) || pageSize).map(renderRow).join('');
}

function moreRows(view, rows, key) {
  const visible = Math.min(rows.length, view.limits.get(key) || pageSize);
  return visible < rows.length ? action(`查看更多（${visible} / ${rows.length}）`, 'more', {
    css: 'more compact', key: keyOf('more', key), extra: ` data-more="${escape(key)}"`
  }) : '';
}

function scrollTable(key, headers, body) {
  return '<div class="scroll" tabindex="0" role="region" aria-label="明细表" data-focus="' +
    escape(keyOf('table', key)) + '"><table><thead><tr>' +
    headers.map(label => '<th scope="col">' + text(label) + '</th>').join('') + '</tr></thead><tbody>' + body + '</tbody></table></div>';
}

function switchText(row) {
  return row.enabled === true ? '已开启' : row.enabled === false ? '已暂停' : '未记录';
}

function objectTable(view, rows, key, {firstLabel, isApi = false, includePaid = false}) {
  if (!rows.length) return '<p class="muted">本次无明细。</p>';
  const fields = isApi ? apiReportFields : [...basicReportFields];
  if (!isApi && includePaid) fields.push(['素材付费次数', 'paid']);
  const headers = [firstLabel, ...(isApi ? [] : ['开关']), ...fields.map(([label]) => label)];
  return scrollTable(key, headers, showRows(view, rows, key, row => {
    const identity = '<span>' + shown(row.name || row.id) + '</span>' +
      (row.name && row.id ? '<small>' + text(row.id) + '</small>' : '');
    const values = isApi ? [] : ['<td>' + switchText(row) + (row.status ? '<small>' + text(row.status) + '</small>' : '') + '</td>'];
    for (const [, field] of fields) values.push('<td>' + metric(row, field) + '</td>');
    return '<tr><td>' + identity + '</td>' + values.join('') + '</tr>';
  })) + moreRows(view, rows, key);
}

function apiDetail(view, group, path, level, entity) {
  const label = level === 'material' ? '素材' : entity;
  const report = group.apiReports?.[level];
  const rows = items(report?.rows);
  const coverage = report ? '已读取 ' + (report.sampledRows ?? rows.length) + ' / ' + (report.total ?? '未记录') + ' 条' +
    (report.complete === false ? ' · 部分覆盖' : '') +
    (level === 'ad' && report.spendFilterMinFen === 1 ? ' · 今日有消耗 ' + rows.length + ' 条' : '') : '';
  const updated = time(group[level + 'ReadAt']);
  return `<section class="source-section"><div class="row"><h5>${label}明细</h5><small>${text(coverage)}${updated ? ' · ' + updated : ''}</small></div>
    ${report ? objectTable(view, rows, keyOf(...path, level), {firstLabel: label, isApi: true}) : '<p class="muted">未取得明细。</p>'}</section>`;
}

function browserProject(view, project, path, groupStatus) {
  const key = keyOf(...path, project.id);
  const summary = shown(project.name || project.id) + (project.name ? '<small>' + text(project.id) + '</small>' : '') +
    '<small>' + switchText(project) + ' · ' + metric(project, 'spendFen') + '</small>';
  return section(view, key, summary, () => {
    const settings = [['开关', switchText(project)], ['状态', project.status], ['预算', project.budget], ['出价', project.bid]];
    if (project.projectId) settings.push(['所属项目 ID', project.projectId], ['项目预算', project.projectBudget], ['项目出价', project.projectBid]);
    const funnel = Object.entries(project.funnel ?? {}).filter(([label, value]) =>
      Number.isFinite(value) && label !== '付款成交人数' && label !== '点击支付率')
      .map(([label, value]) => [label, label.endsWith('率') ? (value * 100).toFixed(2) + '%' : value]);
    const rows = items(project.materials);
    const selection = project.materialSelection;
    const filtered = validCount(selection?.minSpendExclusiveFen) && validCount(selection.minPaidCount) && selection.minPaidCount > 0;
    const liveOnly = project.materialCoverage === 'live_only';
    const approximate = project.materialAccuracy === 'approximate' && !liveOnly;
    const unverified = project.materialCoverage === 'unverified' && !approximate;
    let coverage;
    if (unverified) coverage = project.materialIssue || '本轮素材明细未通过核对。';
    else if (liveOnly) coverage = '直播间画面，平台无独立素材明细。';
    else if (filtered) coverage = (approximate ? '已读取 ' : '已核对 ') + count(selection.scannedCount) + ' / ' + count(project.materialCount) +
      ' 条 · 入选 ' + count(selection.selectedCount) + ' 条 · 消耗 > ' + money(selection.minSpendExclusiveFen) +
      ' 或付费次数 ≥ ' + count(selection.minPaidCount);
    else if (project.materialCoverage === 'live') coverage = '直播间画面';
    else coverage = '已读取 ' + rows.length + ' / ' + (project.materialCount ?? '未记录') + ' 条';
    let materials = '';
    if (!liveOnly && !unverified) {
      if (!Array.isArray(project.materials)) materials = '<p class="muted">未取得明细。</p>';
      else if (filtered && !rows.length) {
        const complete = !approximate && ['ok', 'empty'].includes(groupStatus) && selection.selectedCount === 0 &&
          validCount(selection.scannedCount) && selection.scannedCount === project.materialCount;
        const empty = complete ? (selection.scannedCount ? '没有符合条件的素材。' : '本次无明细。') : '尚未核实入选素材。';
        materials = '<p class="muted">' + empty + '</p>';
      } else materials = objectTable(view, rows, keyOf(...path, project.id, 'materials'), {firstLabel: '素材', includePaid: filtered});
    }
    const materialNote = approximate ? '<p class="meta">' + text(['参考读数', project.materialIssue].filter(Boolean).join(' · ')) + '</p>' : '';
    return `<div class="project-body">${facts(settings)}${totalsHtml(project, false)}
      ${funnel.length ? '<h5>直播漏斗</h5>' + facts(funnel) : ''}
      <h5>素材明细</h5><p class="meta">${text(coverage)}</p>
      ${materialNote}${materials}</div>`;
  });
}

function inventoryHtml(view, inventory, path) {
  if (!inventory) return '';
  const key = keyOf(...path, 'tasks');
  const rows = items(inventory.projects).flatMap(project => items(project.targetTasks).map(task => ({project, task})));
  const priced = rows.filter(({task}) => (task.pricing ?? task.detail)?.pricingMode).length;
  const coverage = shown(inventory.projectCount) + ' 个项目 · ' + shown(inventory.targetTaskCount) + ' 个任务 · ' +
    (inventory.complete ? '任务名单已核实' : '任务名单部分核实') +
    (rows.length ? ' · 已读溢价 ' + priced + ' / ' + rows.length + ' 项' : '');
  return section(view, key, '定向溢价任务<small>' + coverage + '</small>', () => {
    if (!rows.length) return '<p class="muted">' + (inventory.complete ? '本次无任务。' : '尚未取得任务明细。') + '</p>';
    const body = showRows(view, rows, key, ({project, task}) => {
      const detail = task.detail;
      const pricing = task.pricing ?? detail;
      const labels = {regions: '地域', genders: '性别', ages: '年龄'};
      const audience = Object.entries(detail?.audience ?? {}).filter(([, values]) => items(values).length)
        .map(([field, values]) => lookup(labels, field) + ' ' + values.join('、')).join(' / ');
      const rate = pricing?.pricingMode === 'absolute' ? '固定出价' : pricing?.rate != null ? pricing.rate + '%' : null;
      const budget = detail?.budget?.mode === 'unlimited' ? '不限' : money(detail?.budget?.amountFen);
      return '<tr><td>' + shown(task.name || task.id) + '<small>' + text(task.id) + '</small></td><td>' +
        shown(project.name || project.id) + '<small>' + text(project.id) + '</small></td>' +
        [switchText(task), task.status, rate ?? task.detailIssue, money(pricing?.parentBidFen), money(pricing?.taskBidFen), budget, audience]
          .map(value => '<td>' + shown(value) + '</td>').join('') + '</tr>';
    });
    return scrollTable(key, ['任务', '所属项目', '开关', '状态', '溢价', '项目出价', '任务出价', '预算', '定向'], body) +
      moreRows(view, rows, key);
  });
}

function warningsHtml(warnings) {
  return [...new Set(warnings.filter(Boolean))].map(issue => '<p class="warning">' + text(issue) + '</p>').join('');
}

function editionHtml(view, sample, group, source, edition, path) {
  const isApi = source === 'api';
  const entity = edition === 'standard' ? '项目' : '单元';
  const key = keyOf(...path);
  const readingEdition = source === 'browser' && sample.pendingEdition === edition;
  if (!group) return `<div class="source-section"><h5>${editions[edition]}</h5><p class="muted">${readingEdition ? '正在读取' : '暂无数据'}</p></div>`;
  const materialSkipped = isApi && edition === 'standard' && items(group.skippedReports).includes('material');
  const projectRows = items(group.projects);
  const status = Object.hasOwn(collectionLabels, group.status) ? collectionLabels[group.status] : '待采集';
  const updated = time(group.capturedAt || group.dailyReadAt);
  const totals = isApi ? group.totals : group;
  const summary = editions[edition] + '<small>' + [metric(totals, 'spendFen'),
    isApi && '平台转化 ' + metric(totals, 'conversions'), readingEdition ? '更新中，上次读取' : status, updated].filter(Boolean).join(' · ') + '</small>';
  return section(view, key, summary, () => {
    const inventory = !isApi && edition === 'standard' ? sample.inventory : null;
    const errors = {daily: '账户日报', ad: '广告明细', material: '素材明细'};
    const warnings = [group.error, ...items(group.collectionNotes), inventory?.error, inventory?.evidence?.issue, inventory?.evidence?.detailScopeIssue];
    for (const [name, issue] of Object.entries(group.errors ?? {})) {
      if (materialSkipped && name === 'material') continue;
      warnings.push(lookup(errors, name) + ' · ' + issue);
    }
    const projectKey = keyOf(...path, 'projects');
    const contents = isApi ? apiDetail(view, group, path, 'ad', entity) + (materialSkipped ? '' : apiDetail(view, group, path, 'material', entity)) :
      `<section class="source-section"><div class="row"><h5>${entity}与素材</h5><small>${projectRows.length} 条已采集</small></div>
        ${projectRows.length ? showRows(view, projectRows, projectKey, project => browserProject(view, project, path, group.status)) +
          moreRows(view, projectRows, projectKey) : '<p class="muted">本次无明细。</p>'}</section>` + inventoryHtml(view, inventory, path);
    const platform = group.platformTime || time(group.platformAt);
    return `<div class="edition-body">${platform ? '<p class="meta">平台更新 ' + text(platform) + '</p>' : ''}
      ${!isApi && group.spendFilterMinFen === 10 ? '<p class="meta">采集范围 · ' + text(group.statDate) + ' · ' + entity + '消耗 ≥ 0.10 元</p>' : ''}
      ${warningsHtml(warnings)}${totalsHtml(totals, isApi)}${contents}</div>`;
  }, 'edition');
}

function sourceHtml(view, reading, account, source, browserMode) {
  const {label, issues} = sourceState(reading, account, source);
  const sample = reading?.data;
  const updated = time(reading?.updatedAt ?? sample?.completedAt ?? sample?.sampledAt);
  const attempted = time(reading?.attemptedAt ?? (reading?.status === 'error' ? reading.updatedAt : null));
  const groups = source === 'api' ? sample?.editionReports : sample?.browserEditions;
  const path = [account.company, account.accountId, source];
  const remote = source === 'api' ? remoteAccounts.get(accountKey(account)) : null;
  const bridgeTime = time(remote?.lastSampleAt);
  const cached = reading?.stale;
  const failed = items(reading?.issues).length || reading?.error || reading?.status === 'partial' ||
    reading?.status === 'error' || remote?.error || source === 'api' && state.collector?.status === 'error';
  let retry = '';
  if (failed && sourceNeedsAttention(label)) {
    const checkAccess = !accountFor(account) || remote?.access === 'revoked' || remote?.access === 'unverified';
    retry = checkAccess ? '等待复核授权' : reading?.loading ? '正在重试' :
      source === 'browser' && browserMode === 'off' ? '自动采集已暂停' : '等待自动重试';
  }
  const date = reading?.statDate || sample?.statDate;
  const reference = label === referenceLabel;
  const notes = reference && issues.length ?
    section(view, keyOf(...path, 'reference-issues'), '读取原因（' + issues.length + ' 项）', () => warningsHtml(issues), 'muted') :
    warningsHtml(issues);
  const labelStyle = label === '可用' ? 'status' : reference ? '' : 'warning';
  return `<section class="source-panel">
    <div class="row source-head"><h4>${sources[source]}</h4><span class="meta ${labelStyle}">${label}</span>
      ${retry ? '<small>' + retry + '</small>' : ''}</div>
    <p class="meta">${updated && reading?.status !== 'error' ? '<span>最近成功读取 ' + updated + '</span>' : ''}
      ${attempted && (cached || reading?.status === 'error') ? '<span>最近尝试 ' + attempted + '</span>' : ''}
      ${date ? '<span>数据日期 ' + text(date) + '</span>' : ''}</p>
    ${bridgeTime ? '<p class="meta">Ubuntu 最近样本 ' + bridgeTime + '</p>' : ''}
    ${notes}
    ${cached && sample ? '<p class="meta">本轮取数失败，下方为上次取得的数据。</p>' : ''}
    ${sample ? Object.entries(editions).map(([edition]) =>
      editionHtml(view, sample, groups?.[edition], source, edition, [...path, edition])).join('') : ''}
    </section>`;
}

function detailScope(anchor) {
  return keyOf(state.csrf, directoryScope, anchor.revision, sessionId(anchor), anchor.accounts.map(accountKey));
}

function adDetailMarker(ai) {
  if (!state.features?.closedAdCreation) return null;
  const actions = items(ai?.lastAnalysis?.actions).filter(item =>
    item?.requestId || item?.decisionKey || ['create_closed', 'enable_created', 'pause_created'].includes(item?.action));
  const input = ai?.lastInput;
  const readbacks = items(input?.accounts).filter(row => items(row?.takeoverProjects).length)
    .map(({company, accountId, takeoverProjects}) => [company, accountId, takeoverProjects]);
  return [actions, input?.createClosed, readbacks];
}

function detailVersion(anchor) {
  const markers = currentReadings(anchor).map(reading => [remoteAccounts.get(accountKey(reading))?.deliveredThrough,
    Object.keys(sources).map(source => {
      const lane = reading[source];
      return [lane?.updatedAt, lane?.dataVersion, lane?.attemptedAt, lane?.status, lane?.stale, lane?.error, lane?.issues, lane?.referenceUsable];
    })]);
  const roomReading = anchor.activeSession?.startSource === 'spend' && !anchor.platformAnchorId ? anchor.liveRoomMonitor?.observedAt : null;
  return keyOf(detailScope(anchor), displayedDay, markers, adDetailMarker(anchor.ai), roomReading);
}

function hasFullReadings(anchor) {
  return currentReadings(anchor).some(reading => reading.api?.data || reading.browser?.data);
}

function fillReadings(anchor, detail) {
  const cached = new Map(items(detail?.readings).map(reading => [accountKey(reading), reading]));
  return currentReadings(anchor).map(reading => {
    const detailed = cached.get(accountKey(reading));
    const result = {...reading, spendActivity: detailed?.spendActivity};
    for (const source of Object.keys(sources)) {
      const now = reading[source];
      const previous = detailed?.[source];
      if (!now?.data && previous?.data && now?.updatedAt != null && now.updatedAt === previous.updatedAt && now.dataVersion === previous.dataVersion &&
          (now.status === previous.status || now.stale && previous.status !== 'error')) {
        result[source] = {...now, data: previous.data};
      }
    }
    return result;
  });
}

function spendActivityHtml(reading) {
  const activity = reading.spendActivity;
  if (!activity || offline || !accountFor(reading)) return '';
  const {observedAt, previousZeroAt, edition, source} = activity;
  const observed = time(observedAt, minuteClock);
  const sourceName = source === 'oceanengine-api' ? 'API' : source === 'oceanengine-browser' ? '浏览器' : '';
  if (!observed || observedAt > Date.now() || calendar.format(observedAt) !== displayedDay ||
      !Object.hasOwn(editions, edition) || !sourceName) return '';
  const previous = time(previousZeroAt, minuteClock);
  const zero = previous && previousZeroAt < observedAt && calendar.format(previousZeroAt) === displayedDay ?
    '（同版同来源上次零值 ' + previous + '）' : '';
  return '<p class="meta spend-activity">' + observed + ' 首次正消耗读数 · ' + editions[edition] + ' ' + sourceName + zero + '</p>';
}

function detailMatches(reply) {
  return !reply.csrf || reply.csrf === state?.csrf;
}

function loadDetail(anchor, view) {
  if (offline || hasFullReadings(anchor) && !state.features?.closedAdCreation && !state.features?.managedLearning) return;
  const version = detailVersion(anchor);
  if (view.detail?.version === version) return;
  view.detail?.controller.abort();
  const controller = new AbortController();
  const scope = detailScope(anchor);
  const cached = view.detail?.scope === scope ? view.detail.cached : null;
  const detail = {scope, version, controller, cached, loading: true};
  view.detail = detail;
  void request('detail?' + new URLSearchParams({id: anchor.id, history: 'visible'}), {signal: controller.signal}).then(({reply}) => {
    if (!detailMatches(reply) || reply.anchor?.id !== anchor.id ||
        state.features?.closedAdCreation && reply.anchor.revision !== anchor.revision) throw new Error('主播明细已变化，请重试');
    detail.cached = reply.anchor;
  }).catch(error => {
    if (!controller.signal.aborted) detail.error = error.status ? error.message : '暂时无法读取主播明细';
  }).finally(() => {
    detail.loading = false;
    if (!controller.signal.aborted && view.open) render();
  });
}

function sessionMetrics(snapshot) {
  const m = snapshot?.metrics ?? snapshot ?? {};
  const paid = snapshot?.businessOrders?.count;
  return [money(m.sessionSpendFen), count(paid), validCount(paid) && paid > 0 ? money(m.costPerOrderFen) : '—',
    m.sessionPartial ? '消耗覆盖待核' : ''];
}

function sessionFacts(snapshot) {
  const [spend, paid, cost, status] = sessionMetrics(snapshot);
  const metrics = snapshot?.metrics ?? snapshot ?? {};
  return facts([['本场总消耗', spend], ['本场总出单', paid === '—' ? paid : paid + ' 单'], ['每单成本', cost],
    ...(status ? [['消耗覆盖', status]] : [])]) + warningsHtml(scopeGaps(metrics));
}

function operationRows(view, actions, key) {
  if (!actions.length) return '<p class="muted">暂无操作记录。</p>';
  const body = showRows(view, actions, key, item => {
    const accountId = item.accountId ?? item.account?.accountId;
    const company = item.company ?? item.account?.company;
    const version = lookup(editions, item.edition);
    const unit = item.promotionId ?? item.unitId ?? (item.edition === 'marketing' ? item.adId : null);
    const project = item.projectId ?? (item.edition === 'standard' ? item.adId : null);
    const object = [company && lookup(companies, company), accountId, version, project && '项目 ' + project,
      unit && '单元 ' + unit, item.templateId && '模板 ' + item.templateId].filter(Boolean).join(' · ');
    const notes = [item.reason, item.note].filter(Boolean).join(' · ');
    return `<tr><td>${shown(time(item.at ?? item.readbackAt))}</td><td class="text-cell">${shown(object)}</td>
      <td>${shown(lookup(directionLabels, item.action ?? item.kind))}</td>
      <td>${shown(lookup(executionLabels, item.status))}</td><td class="text-cell">${shown(notes)}</td></tr>`;
  });
  return scrollTable(key, ['时间', '账户与广告', '动作', '结果', '依据与回读'], body) + moreRows(view, actions, key);
}

function activityHtml(view, anchor, detail) {
  const result = anchor.ai?.lastAnalysis;
  const operations = anchor.operations ?? detail?.operations ?? anchor.ai?.operations ?? detail?.ai?.operations;
  const actions = items(operations).length ? operations : items(result?.actions).map(action => ({at: result.at, ...action}));
  return section(view, 'activity', '操作记录' + (actions.length ? '<small>' + actions.length + ' 条</small>' : ''), () => {
    const body = anchor.ai?.mode === 'analysis' && Array.isArray(result?.adAdvice) ?
      analysisResultHtml(view, anchor, 'activity-more-advice') : '<p>' + text(result?.summary) + '</p>';
    const analysis = result ? '<h5>最近一次分析</h5><p class="meta">' + time(result.at) + '</p>' + body : '';
    return `<div class="edition-body">${analysis}${operationRows(view, actions, 'activity-rows')}</div>`;
  }, 'activity');
}

function aiInputHtml(view, anchor) {
  const ai = anchor.ai, input = ai?.lastInput, policy = ai?.managedPolicy;
  if (!input && !policy) return '';
  return section(view, 'ai-input', '本轮 AI 依据与权限', () => {
    const conditions = policy?.strategy === 'autonomous' ? facts([
      ['本场托管广告户', accountLabel(policy)], ['托管版本', '智擎版、标准版'],
      ['目标实单成本', money(policy.targetCostFen)], ['目标出单量', count(policy.targetOrderCount) + ' 单']
    ]) : policy ? facts([
      ['本场授权方向', [policy.allowEnable && '开启', policy.allowPause && '暂停'].filter(Boolean).join('、') || '未授权启停'],
      ['目标实单成本', policy.targetCostFen == null ? '未设置' : money(policy.targetCostFen)],
      ['消耗警戒线', policy.spendAlertFen == null ? '未设置' : money(policy.spendAlertFen)],
      ...(state.features?.closedAdCreation ? [
        ['本场关闭建单', policy.createClosed ? [accountLabel(policy.createClosed), editions[policy.createClosed.edition],
          policy.createClosed.templateId, '版本 ' + policy.createClosed.templateRevision].join(' · ') : '未授权'],
        ['已核实广告接管', items(policy.takeoverProjects).map(row => [editions[row.edition], row.projectId,
          row.promotionId, '日预算 ' + money(row.budgetFen)].filter(Boolean).join(' · ')).join('、') || '未授权'],
        ...(policy.createClosed || items(policy.takeoverProjects).length ?
          [['本场原有智擎项目', policy.includeOpeningProjects ? '已授权' : '未授权']] : []),
        ...(policy.createClosed?.takeoverBudgetFen ? [['模板新广告接管日预算上限', money(policy.createClosed.takeoverBudgetFen)]] : []),
        ...(policy.createClosed?.takeoverBudgetFen || items(policy.takeoverProjects).length ?
          [['新广告接管方式', policy.takeoverExecution === 'live' ? '执行本场启停' : '影子演练']] : [])
      ] : [])
    ]) : '';
    if (!input) return conditions + '<p class="meta">正在准备首轮数据。</p>';
    const rows = items(input.accounts).map(row => `<tr><td>${text(accountLabel(row))}</td>
      <td>${time(row.apiAt) || '本轮无读数'}${row.apiAt == null ? '' : '<small>广告 ' + count(row.apiAdRows) + ' · 素材 ' + count(row.apiMaterialRows) + '</small>'}</td>
      <td>${time(row.browserAt) || '本轮无读数'}${row.browserAt == null ? '' : '<small>广告 ' + count(row.browserAdRows) + ' · 素材 ' + count(row.browserMaterialRows) +
        '（含付费读数 ' + count(row.browserMaterialPaidRows) + ' 条）</small>'}</td>
      <td>${validCount(row.adCount) ? '广告 ' + count(row.adCount) + '<small>' +
        (validCount(row.targetTaskRows) ? '定向溢价任务 ' + count(row.targetTaskRows) + (row.targetTaskComplete ? '' : '（部分）') : '定向溢价任务待核') + '</small>' : '—'}</td>
      <td>${count(row.actionableProjectCount)}${items(row.issues).map(issue => '<small>' + text(issue) + '</small>').join('')}</td></tr>`);
    const orders = input.businessOrders;
    return conditions + facts([['模型', ai.model], ['推理强度', ai.reasoningEffort || '模型默认'], ['本轮数据整理时间', time(input.at)],
      ['模型请求', input.submitted ? '已发起' : input.notice || '待数据核实'], ['企业乙订单读数', orders ? [businessOrderStatus(orders),
        time(orders.asOf), orders.partial && '覆盖待核'].filter(Boolean).join(' · ') : '本轮无读数'],
      [policy?.strategy === 'autonomous' ? '可执行广告' : '可执行智擎项目', count(input.actionableProjectCount)]]) +
      scrollTable('ai-input', ['广告户', 'API 读数与入选行', '浏览器读数与入选行', '去重广告与任务', '可执行项目与缺口'], rows.join(''));
  }, 'activity');
}

function sessionAds(view, ads, key) {
  const body = showRows(view, ads, key, item => {
    const m = item.metrics ?? item;
    const version = lookup(editions, item.edition);
    const source = items(m.sources).map(dataSourceLabel).filter(Boolean).join('、');
    return `<tr><td>${shown(item.name || item.id || item.projectId || item.unitId)}${item.name ?
      '<small>' + text(item.id || item.projectId || item.unitId) + '</small>' : ''}</td>
      <td>${shown(version)}</td><td>${money(m.sessionSpendFen ?? m.spendFen)}</td>
      <td>${shown(source)}</td><td>${m.partial ? '消耗覆盖待核' : '—'}</td></tr>`;
  });
  return scrollTable(key, ['广告', '版本', '本场消耗', '消耗来源', '数据缺口'], body) + moreRows(view, ads, key);
}

function sessionHtml(view, session, key) {
  const accounts = items(session.accounts);
  return facts([['场次 ID', session.id], ...(session.startSource === 'spend' ? [['开播依据', '绑定户 API 消耗增加']] : []),
    ...(session.firstDaySpendConfirmed ? [['消耗口径', '已确认首场，开播当日按 API 日报累计']] : []),
    ...(session.platformSessionId ? [['平台场次 ID', session.platformSessionId]] : [])]) +
    sessionFacts(session) + accounts.map(account => {
    const path = keyOf(key, account.company, account.accountId);
    const ads = items(account.ads);
    const editionsByDay = items(account.editions);
    const daily = editionsByDay.length ? scrollTable(path, ['统计日', '版本', '本场消耗', '消耗来源', session.firstDaySpendConfirmed ? '消耗统计区间' : '已观测区间', '数据缺口'],
      showRows(view, editionsByDay, path, row => `<tr><td>${shown(row.statDate)}</td><td>${shown(lookup(editions, row.edition))}</td>
        <td>${money(row.spendFen)}</td><td>${shown(dataSourceLabel(row.spendSource))}</td>
        <td>${row.measuredFrom == null ? '—' : time(row.measuredFrom) + ' 至 ' + time(row.measuredTo)}</td>
        <td class="text-cell">${text(scopeGaps(row).join(' · ')) || '—'}</td></tr>`)) + moreRows(view, editionsByDay, path) : '';
    return `<section class="source-section"><h5>${text(accountLabel(account))}</h5>
      ${account.metrics ? facts([['本户本场消耗', money(account.metrics.sessionSpendFen)]]) + warningsHtml(scopeGaps(account.metrics)) : ''}${daily}
      ${account.adsPartial ? '<p class="warning">部分广告明细超出查询范围。</p>' : ''}
      ${ads.length ? sessionAds(view, ads, keyOf(path, 'ads')) : ''}</section>`;
  }).join('') + (items(session.operations).length ? operationRows(view, session.operations, keyOf(key, 'operations')) : '');
}

function readSession(anchor, snapshot, view) {
  const scope = detailScope(anchor);
  const id = snapshot.id;
  const marker = keyOf(scope, id, snapshot.endedAt, snapshot.metrics, snapshot.businessOrders, snapshot.firstDaySpendConfirmed,
    id === sessionId(anchor) ? detailVersion(anchor) : null);
  const existing = view.sessions.get(id);
  if (existing?.marker === marker) return existing;
  if (offline) return existing?.scope === scope ? existing : null;
  const controller = new AbortController();
  const record = {scope, marker, controller, loading: true, session: existing?.scope === scope ? existing.session : null};
  existing?.controller.abort();
  view.sessions.set(id, record);
  let retryAfter = 0;
  void request('session?' + new URLSearchParams({id: anchor.id, sessionId: id}), {signal: controller.signal}).then(({reply}) => {
    if (!detailMatches(reply) || reply.session?.id !== id) throw new Error('场次已变化，请重试');
    record.session = reply.session;
    const status = reply.session.businessOrders?.status;
    if (status === 'pending') retryAfter = 3000;
    else if (status === 'stale' || status === 'unavailable') retryAfter = 30000;
  }).catch(error => {
    record.error = error.status ? error.message : '暂时无法读取场次明细';
    if (!error.status || error.status >= 500 || error.status === 429) retryAfter = 30000;
  }).finally(() => {
    record.loading = false;
    if (controller.signal.aborted) return;
    if (retryAfter) {
      const timer = setTimeout(() => {
        if (view.sessions.get(id) !== record) return;
        record.marker = null;
        if (tab === 'board' && view.open && view.sections.has(keyOf('session', id))) render();
      }, retryAfter);
      controller.signal.addEventListener('abort', () => clearTimeout(timer), {once: true});
    }
    if (view.open) render();
  });
  return record;
}

function historyHtml(anchor, detail, view) {
  const initial = Array.isArray(anchor.history) ? anchor.history : items(detail?.history);
  const scope = detailScope(anchor);
  const pages = view.history?.scope === scope ? view.history.pages : new Map();
  const first = pages.get(null);
  const loaded = [...pages.values()].filter(page => page.value);
  const current = anchor.activeSession ? [{...anchor.activeSession, metrics: anchor.metrics, businessOrders: anchor.businessOrders}] : [];
  const sessions = [...new Map([...loaded.flatMap(page => page.value.sessions), ...initial, ...items(first?.value?.sessions), ...current]
    .map(row => [row.id, row])).values()]
    .sort((a, b) => b.startedAt - a.startedAt);
  const initialCursor = Object.hasOwn(anchor, 'historyNextBefore') ? anchor.historyNextBefore :
    Object.hasOwn(detail ?? {}, 'historyNextBefore') ? detail.historyNextBefore : undefined;
  const nextBefore = loaded.length ? loaded.at(-1).value.nextBefore : initialCursor;
  const endedCount = sessions.filter(session => session.endedAt != null).length;
  const waiting = anchor.historyDeferred && !first?.value;
  const historyStatus = waiting ? offline || first?.error ? '场次历史尚未读取。' : '正在读取场次历史…' : '暂无场次记录。';
  return section(view, 'history', '场次历史' + (endedCount ? '<small>已读 ' + endedCount + ' 场</small>' : ''), () => {
    const rows = showRows(view, sessions, 'history-sessions', snapshot => {
      const key = keyOf('session', snapshot.id);
      const title = (time(snapshot.startedAt) || '时间未记录') + ' 至 ' + (time(snapshot.endedAt) || '进行中');
      const cached = view.sessions.get(snapshot.id);
      const latest = snapshot.businessOrders?.status === 'pending' && cached?.scope === scope && cached.session;
      const evidence = latest || snapshot;
      const [spend, paid, cost, status] = sessionMetrics(evidence);
      const orders = evidence.businessOrders;
      const orderStatus = orders && (orders.status !== 'ready' || orders.loading) ? businessOrderStatus(orders) : '';
      return section(view, key, title + '<small>' + [spend, paid === '—' ? paid : paid + ' 单', cost === '—' ? cost : cost + '/单',
        status, orderStatus && '订单' + orderStatus]
        .filter(Boolean).join(' · ') + '</small>', () => {
        const record = readSession(anchor, snapshot, view);
        const retry = record?.error ? action('重试场次明细', 'retry-session', {
          css: 'compact', key: keyOf(key, 'retry'), extra: ` data-session="${escape(snapshot.id)}"`, block: offline
        }) : '';
        return `<div class="edition-body">${record?.loading ? '<p class="meta">正在读取场次明细…</p>' : ''}
          ${warningsHtml([record?.error])}${retry}${sessionHtml(view, record?.session ?? snapshot, key)}</div>`;
      });
    });
    const more = nextBefore != null || !loaded.length && (!anchor.historyDeferred && initialCursor === undefined || first?.error);
    const queuedPage = pages.get(nextBefore ?? null);
    const loading = queuedPage && (queuedPage.controller || !queuedPage.value && !queuedPage.error);
    return `<div class="edition-body">${rows || '<p class="muted">' + historyStatus + '</p>'}
      ${rows && waiting ? '<p class="muted">' + historyStatus + '</p>' : ''}
      ${moreRows(view, sessions, 'history-sessions')}${warningsHtml([...pages.values()].map(page => page.error))}
      ${more ? action(loading ? '正在读取历史…' : initial.length || loaded.length ? '加载更多场次' : '查询场次历史', 'more-history', {
        css: 'more compact', block: offline || loading, extra: nextBefore != null ? ` data-before="${escape(nextBefore)}"` : ''
      }) : ''}</div>`;
  }, 'history');
}

function historyPages(anchor, view) {
  const scope = detailScope(anchor);
  if (view.history?.scope !== scope) cancelHistoryReads(view, true);
  view.history ??= {scope, pages: new Map()};
  return view.history.pages;
}

function readHistoryPage(anchor, view, before, page) {
  const controller = new AbortController();
  page.controller = controller;
  pendingHistoryReads++;
  const query = new URLSearchParams({id: anchor.id});
  if (before != null) query.set('before', before);
  void request('history?' + query, {signal: controller.signal}).then(({reply}) => {
    if (controller.signal.aborted) return;
    if (!detailMatches(reply) || !Array.isArray(reply.sessions)) throw new Error('场次历史已变化，请重试');
    page.value = reply;
    page.error = null;
  }).catch(error => {
    if (!controller.signal.aborted) page.error = error.status ? error.message : '暂时无法读取场次历史';
  }).finally(() => {
    pendingHistoryReads--;
    if (controller.signal.aborted) { refreshVisibleHistories(); return; }
    page.controller = null;
    const pendingOrders = page.value?.sessions.some(session => session.businessOrders?.status === 'pending');
    page.due = !anchor.historyDeferred ? Infinity : performance.now() +
      (page.error ? 15_000 : before == null || pendingOrders ? 3000 : 30_000);
    const current = getAnchor(anchor.id);
    if (current && tab === 'board' && view.open && !view.root.hidden) paint(view.body, detailHtml(current, view));
    refreshVisibleHistories();
  });
}

function refreshVisibleHistories() {
  if (offline || tab !== 'board' || pendingHistoryReads >= historyConcurrency) return;
  const due = [], now = performance.now();
  for (const anchor of state?.anchors ?? []) {
    const view = views.get(anchor.id);
    if (!view?.open || view.root.hidden || !view.sections.has('history') || !anchor.historyDeferred && !view.history) continue;
    const pages = historyPages(anchor, view);
    if (anchor.historyDeferred && !pages.has(null)) pages.set(null, {due: 0});
    for (const [before, page] of pages) if (!page.controller && page.due <= now) due.push({anchor, view, before, page});
  }
  due.sort((a, b) => a.page.due - b.page.due);
  for (const {anchor, view, before, page} of due.slice(0, historyConcurrency - pendingHistoryReads)) readHistoryPage(anchor, view, before, page);
}

function loadHistory(anchor, view, before = null) {
  if (offline) return;
  const pages = historyPages(anchor, view);
  if (!pages.has(before)) pages.set(before, {due: 0});
  else pages.get(before).due = 0;
  render();
}

function businessOrderStatus(summary) {
  const statuses = {pending: '待采集', ready: '已读取', stale: '上次读数', unavailable: '读取失败',
    unconfigured: '未配置数据源', ambiguous: '主播名称重复，归属待核', unmatched: '未匹配主播', closed: '已停止读取'};
  return summary.loading ? '正在读取' : Object.hasOwn(statuses, summary.status) ? statuses[summary.status] : '';
}

function businessOrderCount(summary) {
  return validCount(summary?.count) ? count(summary.count) + ' 单' : '—';
}

function businessOrdersHtml(summary) {
  if (!summary) return '';
  const status = businessOrderStatus(summary);
  const measuredAt = time(summary.asOf);
  return `<section class="business-orders"><div class="row source-head"><h3>本场订单（企业乙订单 API）</h3>
    <strong>${businessOrderCount(summary)}</strong>${status ? '<small>' + status + '</small>' : ''}</div>
    ${measuredAt ? '<p class="meta">读取至 ' + measuredAt + '</p>' : ''}
    ${warningsHtml([summary.partial && '本场订单待核', summary.error])}</section>`;
}

const adScopeKey = ({company, accountId, edition}) => keyOf(company, accountId, edition);
const receivedId = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
const operationKey = value => typeof value === 'string' && value.length > 0;
const adReference = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit &&
  value.trim() === value && value.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(value);
const templateKey = template => keyOf(template.id, template.revision);
const validTemplate = template => adReference(template.id, 160) &&
  (adReference(template.revision, 256) || validCount(template.revision) && template.revision > 0);

function adAttempt(anchor, view, target, purpose, next) {
  const scope = adScopeKey(target);
  const prefix = purpose === 'production' ? 'ai-ocean.ad-stage.' : 'ai-ocean.ad-create.';
  const key = prefix + keyOf(anchor.id, scope);
  const attempts = view.adAttempts ??= new Map();
  if (next !== undefined) {
    try {
      if (next) sessionStorage.setItem(key, JSON.stringify(next));
      else sessionStorage.removeItem(key);
    } catch {
      // A test submit needs its original key before any POST can leave the page.
      if (purpose === 'test' && next?.status === 'pending' && !next.recorded) return null;
    }
    attempts.set(key, next);
  } else if (!attempts.has(key)) {
    let stored = null;
    try { stored = JSON.parse(sessionStorage.getItem(key)); } catch { /* No usable request for this tab. */ }
    if (stored?.anchorId !== anchor.id || stored.purpose !== purpose || !operationKey(stored.requestId) ||
        adScopeKey(stored) !== scope || !['pending', 'not_found'].includes(stored.status)) stored = null;
    attempts.set(key, stored);
  }
  return attempts.get(key);
}

const stageAttempt = (anchor, view, target, next) => adAttempt(anchor, view, target, 'production', next);

function matchesTestReceipt(attempt, receipt) {
  return receipt.purpose === 'test' && receipt.requestId === attempt.requestId &&
    receipt.templateId === attempt.templateId && receipt.templateRevision === attempt.templateRevision;
}

function recordTestAttempt(anchor, view, target, attempt, receipt) {
  if (!outstandingTest(receipt)) return adAttempt(anchor, view, target, 'test', null);
  if (attempt.recorded) return attempt;
  return adAttempt(anchor, view, target, 'test', {...attempt, status: 'pending', recorded: true});
}

function adCreationDetail(anchor, view) {
  const detail = view.detail?.scope === detailScope(anchor) ? view.detail : null;
  return {data: detail?.cached?.adCreation ?? anchor.adCreation, ready: !offline && !detail?.loading && !detail?.error,
    loading: detail?.loading, error: detail?.error};
}

function adScopes(anchor, data) {
  const byScope = new Map(items(data?.accounts).map(row => [adScopeKey(row), row]));
  return anchor.accounts.flatMap(account => Object.keys(editions).map(edition => {
    const target = {company: account.company, accountId: account.accountId, edition};
    return accountFor(account) ? byScope.get(adScopeKey(target)) ?? target : target;
  }));
}

function adPanelSelection(anchor, view) {
  const detail = adCreationDetail(anchor, view);
  const scopes = adScopes(anchor, detail.data);
  const target = scopes.find(row => adScopeKey(row) === view.adScope) ??
    (anchor.accounts.length === 1 ? scopes[0] : null);
  if (!target) return {detail, scopes};
  const scope = adScopeKey(target);
  const authorized = Boolean(accountFor(target));
  const operations = authorized ? items(detail.data?.operations)
    .filter(row => row.anchorId === anchor.id && adScopeKey(row) === scope && operationKey(row.requestId)) : [];
  let staged = authorized ? stageAttempt(anchor, view, target) : null;
  if (staged) {
    if (operations.some(row => row.requestId === staged.requestId && row.purpose === 'production')) {
      staged = stageAttempt(anchor, view, target, null);
    } else operations.unshift(staged);
  }
  const testReceipt = authorized && view.adTestReceipts?.get(scope);
  if (testReceipt) {
    const listed = operations.find(row => matchesTestReceipt(testReceipt, row));
    if (!listed) operations.unshift(testReceipt);
    else if (detail.ready && !view.adInFlight) view.adTestReceipts.set(scope, listed);
  }
  let testing = authorized ? adAttempt(anchor, view, target, 'test') : null;
  if (testing) {
    const receipt = operations.find(row => matchesTestReceipt(testing, row));
    if (receipt) testing = recordTestAttempt(anchor, view, target, testing, receipt);
    else operations.unshift(testing);
  }
  const templates = items(target.templates).filter(row => operationKey(row?.id));
  const template = templates.find(row => templateKey(row) === view.adTemplate);
  const writable = canWrite() && detail.ready && authorized;
  return {detail, scopes, target, authorized, operations, templates, template, writable, staged, testing,
    uncertainCleanups: view.adUncertainCleanups};
}

const adStates = {pending: '等待提交结果', ready: '等待创建', blocked: '创建受阻',
  awaiting_readback: '等待按新 ID 核对', uncertain: '结果待核对', unsafe: '回读发现对象开启',
  not_found: '可按原键重试', failed: '创建失败', verified: '已核实关闭', enabled: '已核实开启', cleanup_pending: '等待核实清理',
  cleaned: '已核实清理', cancelled: '已取消'};
const adInFlightLabels = {'ad-templates': '正在读取本户模板…', 'ad-create': '正在提交关闭创建…', 'ad-stage': '正在备正式广告…',
  'ad-reconcile': '正在按原键核对…', 'ad-cleanup': '正在清理并核对…'};

function adIds(operation) {
  return [receivedId(operation.projectId) && ['新项目 ID', operation.projectId],
    receivedId(operation.promotionId) && ['新单元 ID', operation.promotionId]].filter(Boolean);
}

function outstandingTest(operation) {
  return operation.purpose === 'test' && operation.status !== 'cleaned' &&
    (adIds(operation).length || !['failed', 'cancelled', 'blocked'].includes(operation.status));
}

function canCreateTest(panel) {
  return panel.writable && panel.template?.ready === true && validTemplate(panel.template) && !testCreationIssue(panel);
}

function canCreateClosed(scope) {
  const capabilities = scope.capabilities;
  return capabilities?.canCreate === true && capabilities.canRead === true;
}

function canTestCreation(scope) {
  return canCreateClosed(scope) && scope.capabilities.canTest === true && scope.capabilities.canDelete === true;
}

function testCreationIssue({target, template, operations, testing}) {
  if (!canTestCreation(target)) {
    return target.capabilities?.reason || target.capabilities?.testReason || '本户此版本的测试建单能力待核。';
  }
  if (operations.some(row => row !== testing && outstandingTest(row))) return '请先核对并清理上一笔测试广告。';
  if (testing?.status === 'pending') return '请先按原键核对上一笔测试广告。';
  if (testing && (testing.templateId !== template?.id || testing.templateRevision !== template?.revision)) {
    return '请选择原模板和版本以便按原键重试。';
  }
  return '';
}

function stageTemplateIssue(anchor, target, template) {
  if (anchor.activeSession) return '请在开播前准备关闭的正式广告。';
  if (!canCreateClosed(target)) return target.capabilities?.reason || '本户此版本的正式关闭建单权限待核。';
  if (!template || template.ready !== true || !validTemplate(template)) return '请选择本户已审核的模板和版本。';
  if (!validCount(template.budgetFen) || template.budgetFen <= 0 ||
      template.budgetMode && template.budgetMode !== 'BUDGET_MODE_DAY') return '所选模板的日预算待核。';
  return '';
}

function stageAdIssue(anchor, panel) {
  const {target, template, staged, operations} = panel;
  const issue = stageTemplateIssue(anchor, target, template);
  if (issue) return issue;
  if (staged) {
    if (staged.status !== 'not_found') return '请先按原键核对上一笔正式备单。';
    if (staged.templateId !== template.id || staged.templateRevision !== template.revision) return '请选择原模板和版本以便按原键重试。';
    return '';
  }
  const existing = operations.find(row => row.purpose === 'production' && row.sessionId === null && row.frozenSessionId == null &&
    (['ready', 'uncertain', 'awaiting_readback', 'unsafe'].includes(row.status) ||
      row.status === 'verified' && row.templateId === template.id && row.templateRevision === template.revision));
  return existing ? '请先核对该户现有正式备单。' : '';
}

function resumeStageTemplate(anchor, panel, operation) {
  if (!panel.writable || panel.staged || operation?.purpose !== 'production' || operation.sessionId !== null ||
      operation.frozenSessionId != null || !['ready', 'awaiting_readback'].includes(operation.status)) return null;
  const template = panel.templates.find(row => row.id === operation.templateId && row.revision === operation.templateRevision);
  if (stageTemplateIssue(anchor, panel.target, template)) return null;
  const route = operation.edition === 'marketing' ? ['project', 'promotion'] : ['project'];
  const layers = items(operation.layers);
  if (layers.length !== route.length) return null;
  let hasUnsentLayer = false;
  for (const name of route) {
    const layer = layers.find(row => row?.layer === name);
    if (layer?.createStatus === 'ready' && layer.id === null && layer.platformRequestId === null) {
      hasUnsentLayer = true;
    } else if (hasUnsentLayer || layer?.createStatus !== 'received' || !receivedId(layer.id) || layer.enabled !== false) {
      return null;
    }
  }
  return hasUnsentLayer ? template : null;
}

function canCleanTest(panel, operation) {
  return canReconcileAd(panel, operation) && panel.target.capabilities?.canDelete === true &&
    operation.purpose === 'test' &&
    ['awaiting_readback', 'verified', 'unsafe', 'failed', 'cleanup_pending'].includes(operation.status) && adIds(operation).length > 0 &&
    !panel.uncertainCleanups?.has(operation.requestId);
}

function canReconcileAd(panel, operation) {
  return panel.writable && panel.target.capabilities?.canRead === true && operation.status !== 'cleaned';
}

function adReceiptsHtml(anchor, panel) {
  if (!panel.operations.length) return '';
  return '<div><h4>本户操作回执</h4>' + panel.operations.map(operation => {
    const {requestId, status, purpose, verifiedAt} = operation;
    const kind = purpose === 'test' ? '测试' : operation.sessionId === null ? '正式备单' : '正式';
    const info = [kind, lookup(adStates, status) || '等待核对'].join(' · ');
    const key = escape(requestId);
    const controls = {css: 'compact', extra: ` data-request-id="${key}"`};
    const reconcile = action('按原键核对', 'ad-reconcile', {...controls, key: 'ad-reconcile-' + requestId,
      block: !canReconcileAd(panel, operation)});
    const resume = resumeStageTemplate(anchor, panel, operation) ? action('按原键续建', 'ad-stage', {
      ...controls, key: 'ad-resume-' + requestId,
    }) : '';
    const cleanup = purpose === 'test' && status !== 'cleaned' ? action('清理测试广告', 'ad-cleanup', {
      ...controls, key: 'ad-cleanup-' + requestId, block: !canCleanTest(panel, operation)
    }) : '';
    return `<div class="ad-receipt"><strong>${text(info)}</strong>${facts([
      ['原请求键', requestId], ...adIds(operation), ...(verifiedAt ? [['核实关闭', time(verifiedAt)]] : []),
      ...(operation.cleanedAt ? [['核实清理', time(operation.cleanedAt)]] : [])
    ])}${warningsHtml([operation.error, outstandingTest(operation) && !adIds(operation).length &&
      '尚无新对象 ID，清理暂不可用。', panel.uncertainCleanups?.has(requestId) && status !== 'cleaned' &&
      '请按原键核对清理结果。'])}<div class="row">${reconcile}${resume}${cleanup}</div></div>`;
  }).join('') + '</div>';
}

function adCreationHtml(anchor, view) {
  if (!state.features?.closedAdCreation || !anchor.accounts.length) return '';
  return section(view, 'ad-creation', '按模板建广告', () => {
    const panel = adPanelSelection(anchor, view);
    const {detail, target, authorized, scopes, templates, template, staged, testing} = panel;
    const chooseScope = target ? '' : '<option value="">请选择一个广告户与版别</option>';
    const scopeOptions = scopes.map(row => `<option value="${escape(adScopeKey(row))}"${row === target ? ' selected' : ''}>
      ${text(accountLabel(row))} · ${editions[row.edition]}</option>`).join('');
    const scopeControl = `<label>广告户与版别<select data-ad-select="scope" data-focus="ad-scope"${disabled(busy)}>
      ${chooseScope}${scopeOptions}</select></label>`;
    if (!target) return '<div class="ad-creation-body"><div class="row ad-controls">' + scopeControl + '</div></div>';
    const templateOptions = templates.map(row => `<option value="${escape(templateKey(row))}"${row === template ? ' selected' : ''}>
      ${shown(row.name || row.id)}${receivedId(row.sourceProjectId) && row.ready === false ? '（只读参考）' : ''}</option>`).join('');
    const scope = adScopeKey(target);
    const read = authorized && view.adTemplateRead?.scope === keyOf(detailScope(anchor), scope) ? view.adTemplateRead : null;
    const inFlight = view.adInFlight?.scope === scope && adInFlightLabels[view.adInFlight.path];
    const status = !authorized ? '当前户授权待核。' : inFlight ||
      (detail.loading ? '正在读取模板和回执…' : testCreationIssue(panel));
    const testLabel = testing?.status === 'not_found' ? '按原键重试测试广告' : '创建关闭的测试广告';
    const stageBlock = stageAdIssue(anchor, panel);
    const stageLabel = staged?.status === 'not_found' ? '按原键重试备单' : '为开播备正式广告';
    return `<div class="ad-creation-body">
      <div class="row ad-controls">${scopeControl}${action('读取本户模板', 'ad-templates', {
        css: 'compact', block: !canWrite() || !authorized
      })}</div>
      ${read?.message ? '<p role="status">' + text(read.message) + '</p>' : ''}
      ${status ? '<p class="meta" role="status">' + text(status) + '</p>' : ''}
      ${warningsHtml([read?.error, detail.error, view.adError])}
      <div class="row ad-controls"><label>广告模板<select data-ad-select="template" data-focus="ad-template"${disabled(busy || !templates.length)}>
      <option value="">${templates.length ? '请选择模板' : '当前无可查看模板'}</option>${templateOptions}</select></label>
      ${action(testLabel, 'ad-create', {css: 'compact', block: !canCreateTest(panel)})}</div>
      ${template ? facts([['模板 ID', template.id], ['模板版本', template.revision],
        ...(receivedId(template.sourceProjectId) ? [['来源项目 ID', template.sourceProjectId]] : []),
        ...(receivedId(template.sourcePromotionId) ? [['来源单元 ID', template.sourcePromotionId]] : []),
        ...(validCount(template.budgetFen) ? [['模板日预算', money(template.budgetFen)]] : []),
        ...(validCount(template.bidFen) ? [['模板出价', money(template.bidFen)]] : []),
        ...(validCount(template.materialCount) ? [['模板视频', count(template.materialCount) + ' 条']] : [])]) +
        warningsHtml([template.reason]) : ''}
      <div class="row ad-controls">${action(stageLabel, 'ad-stage', {css: 'compact primary',
        block: !panel.writable || Boolean(stageBlock)})}
      ${authorized && !detail.loading && stageBlock ? '<small>' + text(stageBlock) + '</small>' : ''}</div>
      ${adReceiptsHtml(anchor, panel)}
      </div>`;
  }, 'ad-creation');
}

async function submitAdPanel(anchor, view, button) {
  if (!state.features?.closedAdCreation || !canWrite() || button.disabled) return;
  const panel = adPanelSelection(anchor, view);
  if (!panel?.authorized) return;
  const {action: path, requestId: original} = button.dataset;
  const {company, accountId, edition} = panel.target;
  const target = {company, accountId, edition};
  const payload = {id: anchor.id, revision: anchor.revision, ...target};
  const operation = panel.operations.find(row => row.requestId === original);
  const staging = path === 'ad-stage';
  if (path === 'ad-create' || staging) {
    const resuming = staging && original !== undefined;
    const selected = resuming ? resumeStageTemplate(anchor, panel, operation) : panel.template;
    if (!selected || !resuming && (staging ? !panel.writable || stageAdIssue(anchor, panel) : !canCreateTest(panel))) return;
    const {id: templateId, revision: templateRevision, name, budgetFen} = selected;
    const account = [accountLabel(target), editions[edition]].join(' · ');
    const template = [name && name !== templateId && name, templateId, '版本 ' + templateRevision].filter(Boolean).join(' · ');
    const stageTitle = resuming ? '按原键续建正式广告' : '备正式广告';
    const testTitle = panel.testing ? '按原键重试一笔关闭的测试广告' : '创建一笔关闭的测试广告';
    const previous = resuming ? operation : staging ? panel.staged : panel.testing;
    const originalKey = previous ? `\n原请求键 ${cleanText(previous.requestId)}` : '';
    const confirmation = staging ?
      `为 ${cleanText(account)} ${stageTitle}吗？\n${cleanText(template)}\n模板日预算 ${money(budgetFen)}${originalKey}\n按照关闭状态创建，正式广告会保留在该户。开播后选择该户托管，AI 可决定启停。` :
      `在 ${cleanText(account)} ${testTitle}吗？\n${cleanText(template)}${originalKey}`;
    if (!window.confirm(confirmation)) return;
    const requestId = previous?.requestId ?? crypto.randomUUID();
    const purpose = staging ? 'production' : 'test';
    Object.assign(payload, {templateId, templateRevision, requestId, purpose});
    const attempt = {anchorId: anchor.id, ...target, templateId, templateRevision, requestId, purpose, status: 'pending'};
    if (staging) stageAttempt(anchor, view, target, {...attempt, sessionId: null});
    else if (!adAttempt(anchor, view, target, 'test', attempt)) {
      view.adError = '浏览器无法保存原请求键。请启用此标签页的会话存储后重试。';
      render();
      return;
    }
  } else if (path !== 'ad-templates') {
    if (!operation || !canReconcileAd(panel, operation)) return;
    if (path === 'ad-cleanup') {
      if (!canCleanTest(panel, operation)) return;
      const ids = adIds(operation).map(([label, id]) => label + ' ' + id).join('、');
      if (!window.confirm(`清理 ${cleanText(accountLabel(target))} · ${editions[edition]} 的测试广告吗？\n${ids}\n原请求键 ${original}`)) return;
      view.adUncertainCleanups ??= new Set();
      view.adUncertainCleanups.add(original);
    }
    payload.requestId = original;
  }
  const scope = adScopeKey(target);
  const read = path === 'ad-templates' ? {scope: keyOf(detailScope(anchor), scope)} : null;
  const expectedTest = path === 'ad-create' ? payload : operation?.purpose === 'test' ? operation : null;
  if (read) view.adTemplateRead = read;
  view.adError = '';
  view.adInFlight = {scope, path};
  await mutate(path, payload, {onReply: reply => {
    if (read) {
      if (!Array.isArray(reply.templates)) throw new Error('模板列表无效');
      read.message = time(Date.now()) + ' 已读取 ' + count(reply.templates.length) + ' 个模板。';
      return;
    }
    const receipt = reply.operation;
    if (receipt?.anchorId !== anchor.id || adScopeKey(receipt) !== scope || receipt.requestId !== payload.requestId ||
        expectedTest && !matchesTestReceipt(expectedTest, receipt)) {
      if (expectedTest) throw new Error('测试广告回执与原请求不符');
      return;
    }
    if (expectedTest) {
      const receipts = view.adTestReceipts ??= new Map();
      receipts.set(scope, receipt);
      const attempt = adAttempt(anchor, view, target, 'test');
      if (attempt && matchesTestReceipt(attempt, receipt)) recordTestAttempt(anchor, view, target, attempt, receipt);
    }
    if (receipt.purpose === 'production' && (staging || panel.staged?.requestId === receipt.requestId)) {
      stageAttempt(anchor, view, target, null);
    }
    if (path === 'ad-reconcile' || receipt.status === 'cleaned') view.adUncertainCleanups?.delete(original);
  }, onError: (issue, error) => {
    if (read) {
      read.error = error.status ? '模板读取失败。' + issue : '模板读取失败，请重试。';
      return;
    }
    view.adError = !error.status && ['ad-create', 'ad-stage', 'ad-cleanup'].includes(path) ?
      '提交结果待确认。请按原键核对。' : issue;
    if (path === 'ad-reconcile' && error.status === 404 && issue === '未找到本主播本户的创建请求') {
      if (panel.staged?.requestId === original) stageAttempt(anchor, view, target, {...panel.staged, status: 'not_found'});
      else if (operation === panel.testing && !operation.recorded) {
        adAttempt(anchor, view, target, 'test', {...operation, status: 'not_found'});
      }
    }
  }});
  view.adInFlight = null;
  if (views.get(anchor.id) !== view) return;
  view.detail?.controller.abort();
  view.detail = null;
  render();
}

function confirmRoomHtml(anchor, detail) {
  const monitor = detail?.liveRoomMonitor;
  if (anchor.platformAnchorId || anchor.activeSession?.startSource !== 'spend' || !monitor?.roomChoices?.length ||
      monitor.observedAt !== anchor.liveRoomMonitor?.observedAt) return '';
  return '<section class="account-detail"><h3>按官方开播时间核对本场</h3>' + monitor.roomChoices.map(room => {
    const button = (label, scope) => action(label, 'confirm-room', {css: 'compact', block: !canWrite(),
      key: keyOf('confirm-room', room.roomId, scope), extra: ` data-room-id="${escape(room.roomId)}" data-room-scope="${scope}"`});
    return `<div><p><strong>${text(room.nickname || room.handle)}</strong> · 抖音号 ${text(room.handle)}
      · 北京时间 ${text(time(room.startedAt))} 开播</p><p class="meta">房间 ${text(room.roomId)}</p>
      <div class="row">${button('仅关联本场', 'session')}${button('关联本场并设为常用', 'anchor')}</div></div>`;
  }).join('') + '</section>';
}

const learningSources = {automatic: '自动经验', auto: '自动经验', manual: '人工经验', operator: '人工经验'};
const learningReviews = {observed: '已观察', pending: '待观察', incomparable: '口径不可比'};
const learningOutcomes = {...executionLabels, submitted: '已提交', succeeded: '已成功', rejected: '已拒绝',
  applied: '已执行', blocked: '执行受限', no_op: '无需执行', awaiting_readback: '等待回读'};

function learningAccounts(anchor, view) {
  const detail = view.detail?.scope === detailScope(anchor) ? view.detail.cached : null;
  const allowed = detail?.managedLearningAccounts;
  return anchor.accounts.filter(row => accountFor(row) &&
    (!Array.isArray(allowed) || allowed.some(account => accountKey(account) === accountKey(row))));
}

function selectedLearningAccount(anchor, view, accounts = learningAccounts(anchor, view)) {
  return accounts.find(row => accountKey(row) === view.learningAccount) ?? (accounts.length === 1 ? accounts[0] : null);
}

function learningPath(anchor, {company, accountId}, before) {
  const query = new URLSearchParams({id: anchor.id, company, accountId});
  if (before) query.set('before', before);
  return 'managed-learning?' + query;
}

function clearLearning(view) {
  view.learning?.controller?.abort();
  view.learning = null;
}

function appendLearningRows(previous, page) {
  const incoming = new Map(page.map(item => [item.id, item]));
  const current = previous.map(item => {
    const next = incoming.get(item.id);
    incoming.delete(item.id);
    return next && (next.version ?? 0) >= (item.version ?? 0) ? next : item;
  });
  return [...current, ...incoming.values()];
}

async function readLearning(anchor, view, panel, before) {
  if (offline || panel.controller || panel.saving) return;
  const controller = new AbortController();
  panel.controller = controller;
  panel.error = '';
  try {
    const {reply} = await request(learningPath(anchor, panel.account, before), {signal: controller.signal});
    if (!detailMatches(reply) || !Array.isArray(reply.cards) || !Array.isArray(reply.cases) ||
        before && reply.nextBefore === before) {
      throw new Error('投放经验已变化，请重试。');
    }
    if (before) {
      panel.data = {...reply, cards: appendLearningRows(panel.data.cards, reply.cards),
        cases: appendLearningRows(panel.data.cases, reply.cases)};
    } else panel.data = reply;
  } catch (error) {
    if (!controller.signal.aborted) {
      if (!before || error.status === 403 || error.status === 404) panel.data = null;
      panel.error = error.status ? error.message : '暂时无法读取投放经验。';
    }
  } finally {
    panel.controller = null;
    if (!controller.signal.aborted && view.learning === panel) render();
  }
}

function signedLearningMetric(value, format) {
  return Number.isSafeInteger(value) ? (value < 0 ? '−' : value > 0 ? '+' : '') + format(Math.abs(value)) : '—';
}

function learningRange(values, format) {
  return Array.isArray(values) && values.length === 2 && values.every(validCount) ? values.map(format).join(' 至 ') : '';
}

function learningInterval(interval) {
  const from = time(interval?.from), to = time(interval?.to);
  return from && to ? from + ' 至 ' + to : '';
}

function learningTargetFacts(evidence) {
  return [
    ['整场每单成本', validCount(evidence?.costPerOrderFen) && money(evidence.costPerOrderFen)],
    ['目标每单成本', validCount(evidence?.targetCostFen) && money(evidence.targetCostFen)],
    ['目标出单量', validCount(evidence?.targetOrderCount) && count(evidence.targetOrderCount)],
    ['距目标出单量还差', validCount(evidence?.remainingOrders) && count(evidence.remainingOrders)]
  ];
}

function learningEvidenceHtml(evidence) {
  const ledger = evidence?.spendBasis === 'oceanengine-api-ledger-observation-v1';
  const coverage = evidence?.coverage;
  const values = coverage ? [
    ['证据口径', '错峰回读 · 采集区间参考'], ['采集区间', learningInterval(coverage)],
    ['整场消耗读数', money(evidence.spendFen)], ['企业乙实单范围', learningRange([coverage.ordersFrom, coverage.ordersTo], count) || '待核']
  ] : [
    ['证据口径', evidence?.complete ? ledger ? '账本共同观测' : '业务区间对齐' : '待核'],
    [ledger ? '共同观测截止' : '业务截止', time(evidence?.asOf) || '待核'],
    ['整场消耗', money(evidence?.spendFen)], ['企业乙实单', count(evidence?.orders)]
  ];
  return facts([...values, ...learningTargetFacts(evidence)].filter(([, value]) => value));
}

function learningReviewHtml(review) {
  const approximate = review?.approximate;
  const ledger = review?.evidence?.spendBasis === 'oceanengine-api-ledger-observation-v1';
  const metrics = approximate ? [
    ['证据口径', '同期参考'], ['决策时采集区间', learningInterval(approximate.before)],
    ['复查采集区间', learningInterval(approximate.after)],
    ['消耗读数变化', signedLearningMetric(approximate.readbackSpendChangeFen, money)],
    ['实单变化参考范围', learningRange(approximate.orderRange, count) || '待核']
  ] : [
    ['消耗变化', signedLearningMetric(review?.deltaSpendFen, money)], ['实单变化', signedLearningMetric(review?.deltaOrders, count)],
    ['区间每单成本', validCount(review?.deltaCostFen) && money(review.deltaCostFen)],
    [ledger ? '共同观测截止' : '业务截止', time(review?.evidence?.asOf)]
  ];
  return facts([['状态', lookup(learningReviews, review?.status ?? 'pending')], ...metrics,
    ...learningTargetFacts(review?.evidence), ['观察记录于', time(review?.at)]].filter(([, value]) => value));
}

function learningForecastHtml(forecast) {
  if (!forecast) return '';
  const expectations = [['维持', forecast.hold], ['所选方案', forecast.proposed]].flatMap(([label, prediction]) => [
    [label + '消耗', learningRange(prediction?.spendFen, money)], [label + '实单', learningRange(prediction?.orders, count)]
  ].filter(([, value]) => value));
  if (!expectations.length && !forecast.reviewWhen) return '';
  const period = validCount(forecast.horizonMinutes) ? `未来 ${count(forecast.horizonMinutes)} 分钟` : '';
  return `<h5>${period}预判</h5>${expectations.length ? facts(expectations) : ''}
    ${forecast.reviewWhen ? '<p class="meta">复查条件 · ' + text(forecast.reviewWhen) + '</p>' : ''}`;
}

function learningCaseHtml(view, scope, item) {
  const review = item.review;
  const evidence = item.evidence;
  const references = items(item.references).map(reference => `<li><span>${text(reference.id)} · 第 ${count(reference.version)} 版
    ${reference.source ? ' · ' + text(lookup(learningSources, reference.source)) : ''}</span>
    ${reference.text ? '<p class="learning-copy">' + text(reference.text) + '</p>' : ''}</li>`).join('');
  const actions = items(item.actions).map(entry => {
    const outcome = entry.outcome ?? (Array.isArray(item.outcomes) ? item.outcomes.find(result => result.key === entry.key) :
      item.outcomes?.[entry.key]);
    const status = outcome?.status ?? entry.status;
    const objects = [entry.projectId && '项目 ' + entry.projectId, entry.adId && '广告 ' + entry.adId,
      entry.templateId && '模板 ' + entry.templateId, entry.templateRevision != null && '模板版本 ' + entry.templateRevision].filter(Boolean);
    return `<li>${text([lookup(editions, entry.edition), lookup(directionLabels, entry.action), ...objects].filter(Boolean).join(' · '))}
      ${entry.reason ? '<p class="learning-copy">' + text(entry.reason) + '</p>' : ''}
      <p class="meta">${status ? text(lookup(learningOutcomes, status)) : '暂无执行结果'}
      ${time(outcome?.at) ? '<span>' + time(outcome.at) + '</span>' : ''}
      ${outcome?.requestId ? '<span>请求 ' + text(outcome.requestId) + '</span>' : ''}</p></li>`;
  }).join('');
  const summary = text(item.summary) || '托管决策';
  const timing = time(item.at);
  return section(view, keyOf('learning-case', scope, item.id), summary + (timing ? '<small>' + timing + '</small>' : ''), () => `
    <div class="learning-case-body"><p class="meta">主播场次 ${text(item.sessionId)}</p>
    <h5>决策时的整场证据</h5>
    ${learningEvidenceHtml(evidence)}
    ${evidence?.note ? '<p class="meta">' + text(evidence.note) + '</p>' : ''}
    ${learningForecastHtml(item.forecast)}
    <h5>引用的经验版本</h5>${references ? '<ul class="learning-list">' + references + '</ul>' : '<p class="muted">无经验引用</p>'}
    <h5>动作与结果</h5>${actions ? '<ul class="learning-list">' + actions + '</ul>' : '<p class="muted">无派发动作</p>'}
    <h5>后续整场观察</h5>${learningReviewHtml(review)}
    ${review?.evidence?.note && review.evidence.note !== review.note ? '<p class="meta">' + text(review.evidence.note) + '</p>' : ''}
    ${review?.note ? '<p class="meta">' + text(review.note) + '</p>' : ''}</div>`, 'learning-case');
}

function learningCardHtml(card, blocked) {
  const controls = (label, type) => action(label, type, {css: 'compact', block: blocked,
    key: keyOf(type, card.id), extra: ` data-learning-card="${escape(card.id)}"`});
  const sourceSessions = items(card.sourceSessionIds);
  const origins = sourceSessions.length ? sourceSessions.join('、') : card.sourceSessionId;
  return `<article class="learning-card"><p class="learning-copy">${text(card.text)}</p>
    <p class="meta">${text(lookup(learningSources, card.source))} · 第 ${count(card.version)} 版 · ${card.active ? '生效中' : '已撤回'}
    <span>${text(card.id)}</span>${origins ? '<span>来源场次 ' + text(origins) + '</span>' : ''}</p>
    <div class="row">${controls('编辑', 'learning-edit')}${controls(card.active ? '撤回' : '恢复', 'learning-toggle')}</div></article>`;
}

function managedLearningHtml(anchor, view) {
  if (!state.features?.managedLearning) return '';
  return section(view, 'managed-learning', '投放经验', () => {
    const accounts = learningAccounts(anchor, view);
    const account = selectedLearningAccount(anchor, view, accounts);
    const scope = account && accountKey(account);
    if (view.learning?.scope !== scope) {
      clearLearning(view);
      if (account) view.learning = {scope, account};
    }
    if (!accounts.length) return '<p class="muted">请先绑定当前已授权的广告户。</p>';
    const panel = view.learning;
    if (panel && !panel.data && !panel.error) void readLearning(anchor, view, panel);
    const select = `<label>经验所属广告户<select data-learning-account data-focus="learning-account"${disabled(panel?.saving)}>
      <option value=""${account ? '' : ' selected'} disabled>请选择一个广告户</option>${accounts.map(row =>
        `<option value="${escape(accountKey(row))}"${accountKey(row) === scope ? ' selected' : ''}>${text(accountLabel(row))}</option>`).join('')}
      </select></label>`;
    const controls = `<div class="row learning-controls">${select}${action('刷新经验', 'learning-refresh', {css: 'compact',
      block: !panel || offline || panel.controller || panel.saving})}</div>`;
    if (!panel) return controls;
    if (offline) return controls + '<p class="muted">工作台连接中断，投放经验暂不可用。</p>';
    const status = panel.error ? `<p class="warning" role="alert">${text(panel.error)}</p>` :
      panel.notice ? `<p class="meta" role="status">${text(panel.notice)}</p>` : '';
    const loading = panel.controller ? '<p class="meta" role="status">正在读取投放经验…</p>' : '';
    if (!panel.data) return controls + status + loading;
    const {cards, cases, nextBefore} = panel.data;
    const blocked = !canWrite() || panel.saving || panel.controller;
    const create = action('新增人工经验', 'learning-new', {css: 'compact', block: blocked});
    const older = typeof nextBefore === 'string' && nextBefore ? action('查看更早记录', 'learning-more',
      {css: 'more compact', block: panel.saving || panel.controller}) : '';
    return `${controls}${status}${loading}<div class="row learning-controls"><h4>经验卡</h4>${create}</div>
      ${cards.map(card => learningCardHtml(card, blocked)).join('') || (older ? '' : '<p class="muted">暂无经验卡。</p>')}
      <h4>决策案例</h4>
      ${cases.map(item => learningCaseHtml(view, scope, item)).join('') || (older ? '' : '<p class="muted">暂无决策案例。</p>')}
      ${older}`;
  }, 'managed-learning');
}

function currentLearningPanel(anchor, view) {
  const account = anchor && view && selectedLearningAccount(anchor, view);
  return state.features?.managedLearning && view?.open && view.sections.has('managed-learning') &&
    account && view.learning?.scope === accountKey(account) ? view.learning : null;
}

function renderLearningEditor() {
  const draft = learningDraft;
  if (!draft || !byId('learning-dialog').open) return;
  const panel = currentLearningPanel(getAnchor(draft.anchorId), views.get(draft.anchorId));
  const changed = panel !== draft.panel;
  const newest = draft.conflict && panel?.data?.cards.find(card => card.id === draft.card?.id);
  byId('learning-edition').textContent = draft.card ? `以第 ${count(draft.card.version)} 版为基础` : '人工经验';
  message('learning-error', changed ? '主播绑定或广告户授权已变化，请关闭后重新打开投放经验。' : draft.error);
  byId('learning-latest').hidden = !newest || changed;
  byId('learning-latest-version').textContent = newest ? `当前第 ${count(newest.version)} 版 · ${newest.active ? '生效中' : '已撤回'}` : '';
  byId('learning-latest-copy').textContent = cleanText(newest?.text);
  byId('learning-rebase').disabled = !canWrite() || changed || Boolean(panel?.controller);
  byId('save-learning').disabled = !canWrite() || changed || draft.saving || draft.conflict || !panel?.data || Boolean(panel.controller);
  byId('cancel-learning').disabled = draft.saving;
  byId('learning-text').readOnly = draft.saving;
}

function openLearningEditor(anchor, panel, card, button) {
  learningDraft = {anchorId: anchor.id, id: card?.id ?? crypto.randomUUID(), panel, card, focusKey: button.dataset.focus};
  byId('learning-title').textContent = card ? '编辑投放经验' : '新增人工经验';
  byId('learning-scope').textContent = cleanText(anchor.name + ' · ' + accountLabel(panel.account));
  byId('learning-text').value = cleanText(card?.text);
  byId('learning-dialog').showModal();
  renderLearningEditor();
  byId('learning-text').focus();
}

function closeLearningEditor() {
  const draft = learningDraft;
  byId('learning-dialog').close();
  learningDraft = null;
  const view = draft && views.get(draft.anchorId);
  if (!view) return;
  const restore = [...view.body.querySelectorAll('[data-focus]')].find(node => node.dataset.focus === draft.focusKey && !node.disabled);
  (restore ?? view.body.querySelector('[data-section="managed-learning"]'))?.focus({preventScroll: true});
}

function confirmLearningSave(panel, card, draft) {
  const cards = panel.data.cards;
  panel.data = {...panel.data, cards: cards.some(row => row.id === card.id) ?
    cards.map(row => row.id === card.id ? card : row) : [card, ...cards]};
  panel.notice = `已${draft ? '保存' : card.active ? '恢复' : '撤回'}第 ${count(card.version)} 版经验。`;
  if (draft && learningDraft === draft) closeLearningEditor();
}

async function saveLearning(anchor, view, panel, input, draft) {
  panel.saving = true;
  panel.error = panel.notice = '';
  if (draft) {
    draft.saving = true;
    draft.error = '';
  }
  render();
  let reload = false;
  try {
    const {reply} = await request(learningPath(anchor, panel.account), {body: input});
    if (!detailMatches(reply) || reply.card?.id !== input.id) throw new Error('经验保存结果待核');
    if (currentLearningPanel(getAnchor(anchor.id), view) !== panel) return;
    confirmLearningSave(panel, reply.card, draft);
  } catch (error) {
    if (currentLearningPanel(getAnchor(anchor.id), view) !== panel) return;
    reload = error.status === 409 || !error.status;
    if (error.status === 403 || error.status === 404) {
      panel.data = null;
      panel.error = error.message;
    }
    if (draft) {
      draft.conflict = error.status === 409 && Boolean(draft.card);
      draft.error = draft.conflict ? '经验版本已更新。请核对当前内容，再决定是否继续保存草稿。' :
        error.status ? error.message : '正在通过原经验编号核对保存结果。';
    } else if (reload) panel.notice = '请核对刷新后的经验版本，再决定是否重试。';
    else panel.error = error.message;
  } finally {
    if (draft) draft.saving = false;
    panel.saving = false;
    if (!reload) render();
  }
  if (reload) {
    const reading = readLearning(anchor, view, panel);
    render();
    await reading;
    if (draft && learningDraft === draft && currentLearningPanel(getAnchor(anchor.id), view) === panel) {
      const latest = panel.data?.cards.find(card => card.id === input.id);
      if (latest?.text === input.text && latest.active === input.active && latest.version > input.baseVersion) {
        confirmLearningSave(panel, latest, draft);
      } else if (draft.card && latest && latest.version !== input.baseVersion) {
        draft.conflict = true;
        draft.error = '经验版本已更新。请核对当前内容，再决定是否继续保存草稿。';
      } else if (!draft.conflict) {
        draft.error = panel.data ? '请核对当前内容。如需重试，将沿用原经验编号。' : '暂时无法核对保存结果，请刷新投放经验。';
      }
    }
    render();
  }
}

function detailHtml(anchor, view) {
  loadDetail(anchor, view);
  const pending = view.detail?.scope === detailScope(anchor) ? view.detail : null;
  const detail = pending?.cached;
  const readings = fillReadings(anchor, detail);
  const collecting = readings.length > 0 && readings.every(row => row.api?.loading && row.browser?.loading);
  const controls = action(collecting ? '取数中…' : '立即取数', 'collect', {block: !canWrite() || !readings.length || collecting, css: 'compact'});
  const retry = pending?.error ? action('重试明细', 'retry-detail', {block: offline, css: 'compact'}) : '';
  const hint = pending?.loading ? '<p class="meta">正在读取主播明细…</p>' : '';
  const todaySources = items(anchor.metrics?.sources?.todaySpend).map(dataSourceLabel);
  const sourceHint = todaySources.length ? '<p class="meta">今日消耗来源 · ' + text(todaySources.join('、')) + '</p>' : '';
  const browserMode = offline ? undefined : anchor.liveRoomMonitor?.browserMode;
  const body = readings.map(reading => `<section class="account-detail"><div class="account-title"><h3>${text(accountLabel(reading))}</h3>
    ${spendActivityHtml(reading)}</div>
    <div class="source-pair">${sourceHtml(view, reading.api, reading, 'api')}${sourceHtml(view, reading.browser, reading, 'browser', browserMode)}</div></section>`).join('');
  return `<div class="row detail-toolbar"><h3>广告户明细</h3><div class="row">${retry}${controls}</div></div>
    ${warningsHtml([pending?.error, ...scopeGaps(anchor.metrics ?? {})])}${hint}${sourceHint}
    ${confirmRoomHtml(anchor, detail)}${adCreationHtml(anchor, view)}
    ${body || '<p class="muted">该主播还未绑定广告户。</p>'}
    ${anchor.activeSession ? businessOrdersHtml(anchor.businessOrders) : ''}
    ${aiInputHtml(view, anchor)}
    ${managedLearningHtml(anchor, view)}
    ${historyHtml(anchor, detail, view)}
    ${activityHtml(view, anchor, detail)}`;
}

let rowId = 0;
function viewFor(anchor) {
  let view = views.get(anchor.id);
  if (view) return view;
  const root = document.createElement('article');
  const line = document.createElement('div');
  const overview = document.createElement('div');
  const advice = document.createElement('section');
  const body = document.createElement('div');
  root.className = 'anchor-row';
  root.dataset.anchor = anchor.id;
  line.className = 'line';
  overview.className = 'line-overview';
  advice.className = 'analysis-result';
  advice.setAttribute('aria-label', '广告分析建议');
  line.append(overview, advice);
  body.className = 'detail';
  body.id = 'anchor-detail-' + ++rowId;
  root.append(line, body);
  view = {root, line, overview, advice, body, open: false, sections: new Set(), limits: new Map(), sessions: new Map()};
  views.set(anchor.id, view);
  return view;
}

function cancelSessionReads(view, sectionKey) {
  for (const [id, record] of view.sessions) {
    if (sectionKey && sectionKey !== 'history' && sectionKey !== keyOf('session', id)) continue;
    record.controller.abort();
    view.sessions.delete(id);
  }
}

function cancelHistoryReads(view, clear = false) {
  for (const page of view.history?.pages.values() ?? []) {
    if (page.controller || page.due !== Infinity) page.due = 0;
    page.controller?.abort();
    page.controller = null;
  }
  if (clear) view.history = null;
}

function clearDetails(view) {
  view.detail?.controller.abort();
  cancelHistoryReads(view, true);
  cancelSessionReads(view);
  clearLearning(view);
  view.detail = null;
  view.adTemplateRead = null;
}

function matchesBoardFilter(anchor, query, filter) {
  if (query) {
    const terms = [anchor.name, anchor.id, boundDouyinHandle(anchor.platformAnchorId), ...anchor.accounts.map(item => accountLabel(item))];
    if (!terms.some(value => cleanText(value).toLowerCase().includes(query))) return false;
  }
  if (filter === 'active') return Boolean(anchor.activeSession);
  if (filter === 'unbound') return !anchor.accounts.length;
  if (filter === 'issues') return currentReadings(anchor).some(reading => {
    const browser = browserOverview(reading, anchor.liveRoomMonitor?.browserMode);
    const api = overviewApiState(reading);
    return sourceNeedsAttention(api.label) || api.warning || browser.warning || browser.issues.length > 0;
  });
  return true;
}

function clearBoardFilters() {
  byId('board-search').value = '';
  byId('board-filter').value = 'all';
}

function revealBoardAnchor(id) {
  const anchor = getAnchor(id);
  if (!anchor) return;
  const view = viewFor(anchor);
  if (view.root.hidden) clearBoardFilters();
  view.open = true;
  renderBoard();
  const trigger = view.line.querySelector('[data-action="detail"]');
  trigger.focus({preventScroll: true});
  trigger.scrollIntoView({block: 'nearest'});
}

function renderBoard() {
  const anchors = state?.anchors ?? [];
  const container = byId('anchor-rows');
  const search = byId('board-search');
  const query = search.value.trim().toLowerCase();
  const filter = byId('board-filter').value;
  const filtered = Boolean(query) || filter !== 'all';
  const focusedRow = document.activeElement?.closest('[data-anchor]');
  let matches = 0;
  const current = new Set(anchors.map(anchor => anchor.id));
  for (const [id, view] of views) {
    if (!current.has(id)) {
      clearDetails(view);
      view.root.remove();
      views.delete(id);
    }
  }
  byId('board-filters').hidden = !anchors.length;
  byId('clear-board-filters').hidden = !filtered;
  let next = container.firstElementChild;
  for (const anchor of anchors) {
    const view = viewFor(anchor);
    if (view.root !== next) container.insertBefore(view.root, next);
    next = view.root.nextElementSibling;
    const visible = matchesBoardFilter(anchor, query, filter);
    if (!visible && !view.root.hidden && view.open) {
      cancelHistoryReads(view);
      cancelSessionReads(view);
      clearLearning(view);
      if (view.detail?.loading) {
        view.detail.controller.abort();
        view.detail = null;
      }
    }
    view.root.hidden = !visible;
    if (!visible) {
      paint(view.overview, '');
      paint(view.advice, '');
      paint(view.body, '');
      continue;
    }
    matches++;
    paint(view.overview, lineHtml(anchor, view));
    view.advice.hidden = anchor.ai?.mode !== 'analysis' && pendingAnalysisId !== anchor.id;
    paint(view.advice, view.advice.hidden ? '' : analysisResultHtml(view, anchor));
    view.body.hidden = !view.open;
    if (view.open && tab === 'board') paint(view.body, detailHtml(anchor, view));
  }
  byId('roster').hidden = !matches;
  byId('board-empty').hidden = Boolean(matches);
  const empty = anchors.length ? '没有符合条件的主播。可更换关键词或清除筛选。' :
    state ? '暂无主播。添加主播并绑定广告户后可在这里查看投放数据。' :
    offline ? '暂时无法读取主播。' : '正在读取主播…';
  if (byId('board-empty-text').textContent !== empty) byId('board-empty-text').textContent = empty;
  byId('open-mapping').hidden = !state || Boolean(anchors.length);
  const result = filtered ? '显示 ' + count(matches) + ' / ' + count(anchors.length) + ' 位主播' : '共 ' + count(anchors.length) + ' 位主播';
  if (byId('board-result-count').textContent !== result) byId('board-result-count').textContent = result;
  if (tab === 'board' && focusedRow && (!focusedRow.isConnected || focusedRow.hidden)) {
    (anchors.length ? search : byId('open-mapping')).focus();
  }
  refreshVisibleHistories();
}

byId('board-search').addEventListener('input', renderBoard);
byId('board-filter').addEventListener('change', renderBoard);
byId('clear-board-filters').addEventListener('click', () => {
  clearBoardFilters();
  renderBoard();
  byId('board-search').focus();
});

function mappingHtml() {
  const saving = draft?.saving;
  let anchors = state?.anchors ?? [];
  if (saving && !saving.id && !draft.uncertainCreate) anchors = [...anchors, saving];
  if (!anchors.length) return '<p class="empty">' +
    (state ? '暂无主播。' : offline ? '暂时无法读取主播。' : '正在读取主播…') + '</p>';
  return anchors.map(record => {
    const pending = saving && (record === saving || record.id === saving.id);
    const anchor = pending ? {...record, ...saving} : record;
    const handle = boundDouyinHandle(anchor.platformAnchorId);
    const identity = handle === null ? (anchor.platformAnchorId ? '已保留既有直播配置' : '抖音号待配置') : '抖音号 · ' + handle;
    const accounts = anchor.accounts.map(account => '<p>' + text(accountLabel(account)) +
      (accountFor(account) ? '' : '<small class="warning"> · 当前目录不可用</small>') + '</p>').join('');
    return `<article class="mapping-row"${pending ? ' aria-busy="true"' : ''}><strong>${text(anchor.name)}</strong>
      <div class="mapping-accounts"><p>${text(identity)}</p>${accounts || '<p class="muted">未绑定广告户</p>'}
      ${anchor.businessGoals ? '<small>实单成本目标 ' + (anchor.businessGoals.targetCostFen ? money(anchor.businessGoals.targetCostFen) : '未设置') +
        ' · 消耗警戒线 ' + (anchor.businessGoals.spendAlertFen ? money(anchor.businessGoals.spendAlertFen) : '未设置') + '</small>' : ''}</div>
      <div class="row">${pending ? '<small>正在保存…</small>' : action('编辑', 'edit', {key: anchor.id, block: !canWrite() || Boolean(draft), extra: ` data-id="${escape(anchor.id)}" aria-label="编辑 ${text(anchor.name)}"`})}
      ${!pending && anchor.businessGoals ? action('经营目标', 'goals', {key: anchor.id + '-goals', block: !canWrite(),
        extra: ` data-id="${escape(anchor.id)}" aria-label="${text(anchor.name)}的经营目标"`}) : ''}</div>
      </article>`;
  }).join('');
}

function bindingFeedback(value) {
  message('binding-feedback-text', value);
  byId('binding-feedback').hidden = !value;
  byId('restore-editor').hidden = !canceledDraft;
}

function startDraft(anchor, focus = document.activeElement, reload = false) {
  if (draft && !reload) {
    byId('anchor-name').focus();
    return;
  }
  stopAwemeDirectory();
  canceledDraft = null;
  bindingFeedback('');
  const handle = boundDouyinHandle(anchor?.platformAnchorId);
  draft = {id: anchor?.id, revision: anchor?.revision, csrf: state.csrf, accounts: new Map(), handle: handle ?? '',
    existingIdentity: Boolean(anchor?.platformAnchorId && handle === null), douyinFilter: 'all',
    douyinLimits: new Map(), accountLimit: pageSize};
  for (const {company, accountId} of items(anchor?.accounts)) {
    const item = {company, accountId};
    draft.accounts.set(accountKey(item), item);
  }
  const boundCompanies = new Set([...draft.accounts.values()].map(account => account.company));
  if (handle && boundCompanies.size === 1) draft.douyinSelection = {handle, company: [...boundCompanies][0]};
  focusBeforeDraft = focus;
  byId('anchor-name').value = anchor?.name ?? '';
  draft.original = createDraftSignature(byId('anchor-name').value, draft.handle);
  byId('douyin-handle').value = draft.handle;
  byId('douyin-search').value = '';
  byId('account-search').value = '';
  message('editor-error', '');
  renderMapping();
  byId('anchor-name').focus();
}

function closeDraft() {
  const key = draft?.id;
  stopAwemeDirectory();
  draft = null;
  renderMapping();
  if (tab === 'mapping') {
    const focus = canceledDraft ? byId('restore-editor') : focusBeforeDraft?.isConnected ? focusBeforeDraft : key &&
      [...byId('mapping-list').querySelectorAll('[data-action="edit"]')].find(button => button.dataset.id === key);
    (focus || byId('add-anchor')).focus();
  }
  focusBeforeDraft = null;
}

function cancelDraft() {
  if (!draft || busy) return;
  const name = byId('anchor-name').value;
  const handle = byId('douyin-handle').value;
  if (draft.csrf === state?.csrf && draft.original !== createDraftSignature(name, handle)) {
    canceledDraft = {draft, name, handle, opener: focusBeforeDraft,
      accountSearch: byId('account-search').value, douyinSearch: byId('douyin-search').value,
      error: byId('editor-error').textContent};
    bindingFeedback('已取消' + (name.trim() ? '「' + name.trim() + '」的编辑。' : '未保存的编辑。'));
  }
  closeDraft();
}

function restoreDraft() {
  if (!canceledDraft || draft || busy) return;
  const saved = canceledDraft;
  canceledDraft = null;
  bindingFeedback('');
  draft = saved.draft;
  focusBeforeDraft = saved.opener;
  byId('anchor-name').value = saved.name;
  byId('douyin-handle').value = saved.handle;
  byId('account-search').value = saved.accountSearch;
  byId('douyin-search').value = saved.douyinSearch;
  message('editor-error', saved.error);
  renderMapping();
  byId('anchor-name').focus();
}

function draftStale() {
  return draft.csrf !== state?.csrf || Boolean(draft.id && getAnchor(draft.id)?.revision !== draft.revision);
}

const createDraftSignature = (name, handle) => keyOf(name, [...draft.accounts.keys()].sort(), handle);

function cancelAwemeRequests(record) {
  clearTimeout(record.timer);
  record.controller?.abort();
  record.refreshController?.abort();
  record.controller = record.refreshController = null;
  record.loading = false;
}

function stopAwemeDirectory() {
  if (!awemeDirectory) return;
  cancelAwemeRequests(awemeDirectory);
  awemeDirectory = null;
  for (const id of ['douyin-results', 'douyin-account-options', 'douyin-handle-choice']) paint(byId(id), '');
}

function readAwemeDirectory(reply) {
  if (!Array.isArray(reply?.rows) || ![reply.total, reply.pending, reply.failed].every(validCount) ||
      douyinCompanies.some(company => {
        const summary = reply.companies?.[company];
        return !summary || ![summary.total, summary.cached, summary.pending, summary.failed].every(validCount) ||
          !douyinStatuses.has(summary.status);
      })) {
    throw new Error('抖音号目录无效');
  }
  const groups = Object.fromEntries(douyinCompanies.map(company => [company, {
    ...reply.companies[company], total: 0, cached: 0, dataAt: 0, handles: new Map()
  }]));
  for (const {company} of directoryAccounts.values()) if (Object.hasOwn(groups, company)) groups[company].total++;
  const byAccount = new Map();
  for (const row of reply.rows) {
    if (!row || !Array.isArray(row.identities)) continue;
    const key = accountKey(row);
    if (!directoryAccounts.has(key) || !Object.hasOwn(groups, row.company) || byAccount.has(key)) continue;
    byAccount.set(key, row);
    const group = groups[row.company];
    group.cached++;
    if (validCount(row.observedAt)) group.dataAt = Math.max(group.dataAt, row.observedAt);
    for (const identity of row.identities) {
      if (!validDouyinHandle(identity?.handle)) continue;
      const {handle} = identity;
      const match = group.handles.get(handle) ?? {handle, accounts: new Set(), aliases: new Set()};
      match.accounts.add(key);
      const nickname = typeof identity.nickname === 'string' ? identity.nickname.trim() : '';
      if (nickname) {
        match.aliases.add(nickname);
        if (!match.nickname || row.observedAt > match.observedAt) {
          match.nickname = nickname;
          match.observedAt = row.observedAt;
        }
      }
      group.handles.set(handle, match);
    }
  }
  for (const company of douyinCompanies) {
    const group = groups[company];
    group.pending = Math.min(group.pending, group.total);
    group.failed = Math.min(group.failed, group.total);
    group.choices = [...group.handles.values()].sort((a, b) => douyinOrder.compare(a.handle, b.handle));
  }
  return {groups, byAccount, snapshot: {...reply, rows: [...byAccount.values()]}};
}

function scheduleAwemeDirectory(record, delay = 0) {
  clearTimeout(record.timer);
  if (!delay) record.loading = true;
  record.timer = setTimeout(() => void loadAwemeDirectory(record), delay);
}

function awemeRefreshRunning(result, filter = 'all') {
  return (filter === 'all' ? douyinCompanies : [filter]).some(company => result?.groups[company]?.status === 'running');
}

const awemePermissionError = status => status === 401 || status === 403;

async function loadAwemeDirectory(record) {
  if (record !== awemeDirectory || record.refreshController) return;
  const controller = new AbortController();
  record.controller = controller;
  record.loading = true;
  record.retryScheduled = false;
  renderMapping();
  try {
    const {reply} = await request('aweme-directory', {signal: controller.signal});
    if (record !== awemeDirectory || record.controller !== controller) return;
    record.result = readAwemeDirectory(reply);
    record.error = null;
    record.retried = false;
  } catch (error) {
    if (record !== awemeDirectory || record.controller !== controller) return;
    record.error = error.status ?? -1;
    if (awemePermissionError(record.error)) record.result = null;
    if (record.error === 503 && !record.retried) {
      record.retryScheduled = true;
      record.retried = true;
    }
  } finally {
    if (record === awemeDirectory && record.controller === controller) {
      record.loading = false;
      record.controller = null;
      if (record.retryScheduled || !awemePermissionError(record.error) && awemeRefreshRunning(record.result)) {
        scheduleAwemeDirectory(record, douyinPollMs);
      }
      renderMapping();
    }
  }
}

async function refreshAwemeDirectory() {
  const record = awemeDirectory;
  if (!record || byId('refresh-douyin').disabled) return;
  const company = draft.douyinFilter;
  clearTimeout(record.timer);
  record.controller?.abort();
  record.controller = null;
  record.loading = false;
  record.retryScheduled = false;
  record.refreshError = null;
  const controller = new AbortController();
  record.refreshController = controller;
  record.refreshCompany = company;
  renderMapping();
  try {
    const {reply} = await request('aweme-directory/refresh', {
      body: {company, requestId: crypto.randomUUID()}, signal: controller.signal
    });
    if (record !== awemeDirectory || record.refreshController !== controller) return;
    record.result = readAwemeDirectory(reply);
    record.error = null;
    record.retried = false;
  } catch (error) {
    if (record !== awemeDirectory || record.refreshController !== controller) return;
    record.refreshError = error.status ?? -1;
  } finally {
    if (record === awemeDirectory && record.refreshController === controller) {
      record.refreshController = null;
      if (record.refreshError) scheduleAwemeDirectory(record);
      else if (awemeRefreshRunning(record.result)) scheduleAwemeDirectory(record, douyinPollMs);
      renderMapping();
    }
  }
}

function syncAwemeDirectory(stale) {
  if (stale || state.features?.manualAwemeDirectory !== true || state.directory?.loading && !directoryAccounts.size) {
    stopAwemeDirectory();
    return;
  }
  if (offline) {
    if (awemeDirectory && !awemeDirectory.paused) {
      cancelAwemeRequests(awemeDirectory);
      awemeDirectory.paused = true;
    }
    return;
  }
  if (awemeDirectory?.scope === directoryScope && awemeDirectory.csrf === state.csrf) {
    if (awemeDirectory.paused) {
      awemeDirectory.paused = false;
      scheduleAwemeDirectory(awemeDirectory);
    }
    return;
  }
  const snapshot = awemeDirectory?.csrf === state.csrf ? awemeDirectory.result?.snapshot : null;
  stopAwemeDirectory();
  awemeDirectory = {scope: directoryScope, csrf: state.csrf, result: snapshot ? readAwemeDirectory(snapshot) : null};
  scheduleAwemeDirectory(awemeDirectory);
}

function accountDirectoryIncomplete(company) {
  const errors = state.directory?.errors ?? {};
  return Boolean(state.directory?.loading || errors.directory || (company ? errors[company] : Object.keys(errors).length));
}

function configuredDouyinChoices() {
  const configured = new Map(douyinCompanies.map(company => [company, new Map()]));
  for (const anchor of state.anchors) {
    const handle = boundDouyinHandle(anchor.platformAnchorId);
    if (!handle) continue;
    for (const account of anchor.accounts) {
      const choices = configured.get(account.company);
      if (!choices || !accountFor(account)) continue;
      const choice = choices.get(handle) ?? {handle, nickname: anchor.name, aliases: new Set(), accounts: new Map()};
      choice.aliases.add(anchor.name);
      choice.accounts.set(accountKey(account), anchor);
      choices.set(handle, choice);
    }
  }
  return configured;
}

function awemeCompanyStatus(company, group, verifiedCount, searching) {
  if (accountDirectoryIncomplete(company) && !group?.total) return '授权广告户待核实。';
  if (!group) return '';
  if (!group.total) return '当前没有授权广告户。';
  if (group.status === 'idle' && !group.cached) return `已授权 ${count(group.total)} 户，首次请点击更新目录。`;
  const parts = [`本地缓存 ${count(group.cached)} / ${count(group.total)} 户`];
  const completedAt = time(group.lastCompletedAt);
  if (completedAt) parts.push('上次全量更新 ' + completedAt + '（北京时间）');
  const dataAt = time(group.dataAt || null);
  if (dataAt && dataAt !== completedAt) parts.push('最新数据 ' + dataAt + '（北京时间）');
  if (group.cached < group.total) parts.push(`${count(group.total - group.cached)} 户暂无缓存`);
  if (group.status === 'running') parts.push('正在更新' + (group.pending ? `，还有 ${count(group.pending)} 户` : ''));
  if (group.status === 'partial') parts.push('部分更新失败' + (group.cached ? '，保留已有缓存' : ''));
  if (group.status === 'failed') parts.push('更新失败' + (group.cached ? '，保留已有缓存' : ''));
  if (group.status === 'interrupted') parts.push('更新中断' + (group.cached ? '，保留已有缓存' : ''));
  if (group.failed) parts.push(`${count(group.failed)} 户更新失败`);
  if (accountDirectoryIncomplete(company)) parts.push('授权范围待核实');
  if (verifiedCount) parts.push(count(verifiedCount) + ' 个' + (searching ? '匹配的' : '') + '抖音号');
  else if (group.cached) parts.push(searching ? '缓存中没有匹配的抖音号' : '缓存中没有抖音号');
  return parts.join(' · ');
}

function awemeCompanyHtml(company, configured, chosenCompany, handle, locked) {
  const result = awemeDirectory?.result?.groups[company];
  const entered = byId('douyin-search').value.trim();
  const query = entered.toLowerCase();
  const matches = candidate => !query || candidate.handle.toLowerCase().includes(query) ||
    [...candidate.aliases, ...(configured.get(candidate.handle)?.aliases ?? [])].some(name => name.toLowerCase().includes(query));
  const verified = query ? result?.choices.filter(matches) ?? [] : result?.choices ?? [];
  const fromWorkspace = [...configured.values()].filter(candidate => !result?.handles.has(candidate.handle) && matches(candidate));
  const choices = [...fromWorkspace, ...verified];
  if (query) {
    const exact = choices.findIndex(candidate => candidate.handle === entered);
    if (exact > 0) choices.unshift(...choices.splice(exact, 1));
  }
  const companyName = companies[company];
  const visible = choices.slice(0, draft.douyinLimits.get(company) ?? douyinPageSize);
  const html = visible.map(candidate => {
    const configuredOnly = !result?.handles.has(candidate.handle);
    const label = candidate.nickname || candidate.handle;
    const details = [candidate.nickname && candidate.handle, configuredOnly && '工作台已配置'].filter(Boolean).join(' · ');
    const selected = candidate.handle === handle && chosenCompany === company;
    return action(`<strong>${text(label)}</strong>${details ? '<small>' + text(details) + '</small>' : ''}`, 'pick-douyin', {
      key: keyOf('douyin', company, candidate.handle), css: 'douyin-option', block: locked,
      extra: ` data-company="${company}" data-handle="${escape(candidate.handle)}" aria-pressed="${selected}"
        aria-label="${text([companyName, label, details].filter(Boolean).join(' '))}"`
    });
  }).join('');
  const more = visible.length < choices.length ? action('查看更多抖音号', 'more-douyin', {
    key: keyOf('more-douyin', company), css: 'compact douyin-more',
    extra: ` data-company="${company}" aria-label="查看更多${companyName}抖音号"`
  }) : '';
  const status = awemeCompanyStatus(company, result, verified.length, Boolean(query));
  return `<section class="douyin-company" aria-labelledby="douyin-title-${company}">
    <h4 id="douyin-title-${company}">${companyName}</h4>${status ? `<p class="meta" role="status">${text(status)}</p>` : ''}
    ${html ? `<div class="douyin-options">${html}${more}</div>` : ''}</section>`;
}

function chosenDouyinCompany(handle) {
  if (draft.douyinSelection?.handle === handle && draft.douyinSelection.company) return draft.douyinSelection.company;
  return draft.douyinFilter === 'all' ? null : draft.douyinFilter;
}

function renderAwemeDirectory(handle, company, locked, configured) {
  const directory = awemeDirectory;
  const filter = draft.douyinFilter;
  const shownCompanies = filter === 'all' ? douyinCompanies : [filter];
  const target = filter === 'all' ? '全部企业' : companies[filter];
  byId('douyin-company').value = filter;
  paint(byId('douyin-results'), shownCompanies.map(group => awemeCompanyHtml(group, configured.get(group), company, handle, locked)).join(''));
  const refresh = byId('refresh-douyin');
  refresh.textContent = directory?.refreshController ? '正在提交更新…' : `更新${target}目录`;
  refresh.disabled = !canWrite() || !directory || Boolean(directory.refreshController) ||
    awemePermissionError(directory.error) || directory.loading && !directory.result ||
    awemeRefreshRunning(directory.result, filter) ||
    ![...directoryAccounts.values()].some(account => shownCompanies.includes(account.company));
  const reload = byId('reload-douyin');
  reload.hidden = !directory?.error;
  reload.disabled = !canWrite() || Boolean(directory?.loading || directory?.refreshController);
  let status = '';
  if (offline) status = '工作台未连接，暂时无法读取目录。';
  else if (state.features?.manualAwemeDirectory !== true) status = '本机服务升级后可读取抖音号目录。';
  else if (directory?.loading && !directory.result) status = '正在读取本地抖音号目录…';
  else if (awemePermissionError(directory?.error)) status = '未获目录读取权限。';
  else if (directory?.error) status = directory.retryScheduled ? '本地目录暂不可用，稍后重试读取。' : '本地目录读取失败，可重读缓存。';
  message('douyin-directory-status', status);
  const refreshTarget = directory?.refreshCompany === 'all' ? '全部企业' : companies[directory?.refreshCompany];
  message('douyin-refresh-status', directory?.refreshError ? (awemePermissionError(directory.refreshError) ?
    `${refreshTarget}目录更新未获授权。` : `${refreshTarget}目录更新请求失败。`) +
    (directory.result ? ' 仍显示本地缓存。' : '') : '');
}

function snapshotDouyinCandidates(anchor, result) {
  const current = items(anchor?.accounts);
  const allowed = new Map(current.filter(account => accountFor(account) && draft.accounts.has(accountKey(account)))
    .map(account => [accountKey(account), account]));
  const sameBinding = allowed.size > 0 && allowed.size === current.length && allowed.size === draft.accounts.size;
  const boundCompanies = new Set([...allowed.values()].map(account => account.company));
  const candidates = new Map();
  for (const candidate of items(anchor?.liveRoomMonitor?.candidates)) {
    if (!validDouyinHandle(candidate?.handle)) continue;
    const {handle} = candidate;
    if (!Array.isArray(candidate.accounts)) {
      if (!sameBinding || [...allowed.keys()].some(key => result?.byAccount.has(key))) continue;
      const company = boundCompanies.size === 1 ? [...boundCompanies][0] : null;
      const key = keyOf(company, handle);
      if (!candidates.has(key)) candidates.set(key, {company, handle, accountIds: new Set()});
      continue;
    }
    for (const account of candidate.accounts) {
      if (!account) continue;
      const scope = accountKey(account);
      if (!allowed.has(scope) || result?.byAccount.has(scope)) continue;
      const {company, accountId} = account;
      const key = keyOf(company, handle);
      const match = candidates.get(key) ?? {company, handle, accountIds: new Set()};
      match.accountIds.add(accountId);
      candidates.set(key, match);
    }
  }
  return candidates;
}

function renderDouyinCandidates(anchor, handle, company, locked, stale) {
  const directory = awemeDirectory;
  const result = directory?.result;
  const snapshots = !offline && !stale && !awemePermissionError(directory?.error) ?
    snapshotDouyinCandidates(anchor, result) : new Map();
  const choices = new Map(snapshots);
  for (const [key, {company: scope, accountId}] of draft.accounts) {
    for (const candidate of items(result?.byAccount.get(key)?.identities)) {
      const match = result.groups[scope]?.handles.get(candidate?.handle);
      if (!match) continue;
      const choiceKey = keyOf(scope, match.handle);
      const choice = choices.get(choiceKey) ?? {company: scope, handle: match.handle, accountIds: new Set()};
      choice.nickname = match.nickname;
      choice.accountIds.add(accountId);
      choices.set(choiceKey, choice);
    }
  }
  const options = [...choices].map(([key, {company: scope, handle, accountIds, nickname}]) => {
    const label = [companies[scope], nickname, handle, accountIds.size && '广告户 ' + [...accountIds].join('、')].filter(Boolean).join(' · ');
    return `<option value="${escape(key)}" data-handle="${escape(handle)}" data-company="${escape(scope)}">${text(label)}</option>`;
  }).join('');
  byId('douyin-handle-candidates').hidden = !options;
  message('douyin-choice-source', snapshots.size ? '候选含本主播已绑定广告户的官方直播快照。' : '');
  const choice = byId('douyin-handle-choice');
  choice.disabled = locked;
  paint(choice, '<option value="">请选择抖音号</option>' + options);
  const active = keyOf(company, handle);
  if (choices.has(active)) choice.value = active;
  else {
    const matches = company ? [] : [...choices].filter(([, option]) => option.handle === handle);
    choice.value = matches.length === 1 ? matches[0][0] : '';
  }
}

function renderBindingAccounts(editing, handle, company, locked, configured) {
  const result = awemeDirectory?.result;
  const scopes = company ? [company] : douyinCompanies;
  const platform = new Set(scopes.flatMap(scope => [...(result?.groups[scope]?.handles.get(handle)?.accounts ?? [])]));
  const workspace = new Map(scopes.flatMap(scope => [...(configured.get(scope)?.get(handle)?.accounts ?? [])]));
  const saved = new Set(items(editing?.accounts).map(accountKey));
  const owners = new Map(state.anchors.flatMap(anchor => anchor.accounts.map(account => [account.accountId, anchor])));
  const accounts = new Map(directoryAccounts);
  for (const [key, account] of draft.accounts) if (!accounts.has(key)) accounts.set(key, account);
  for (const account of items(editing?.accounts)) {
    if (!accounts.has(accountKey(account))) accounts.set(accountKey(account), account);
  }
  const selected = new Set([...draft.accounts.values()].map(({accountId}) => accountId));
  const query = byId('account-search').value.trim().toLowerCase();
  const verified = [], existing = [], remaining = [];
  let more = 0;
  let unavailableSelection = false;
  for (const [key, account] of accounts) {
    const workspaceOwner = workspace.get(key);
    const owner = workspaceOwner ?? owners.get(account.accountId);
    const other = owner && owner.id !== draft.id;
    const checked = draft.accounts.has(key);
    const authorized = directoryAccounts.has(key);
    if (checked && (other || !authorized && !saved.has(key))) unavailableSelection = true;
    const label = accountLabel(account, account);
    const matched = platform.has(key);
    const inWorkspace = Boolean(workspaceOwner);
    if (!matched && !inWorkspace && query && !checked && !label.toLowerCase().includes(query)) continue;
    if (!matched && !inWorkspace && !checked && remaining.length >= draft.accountLimit) {
      more++;
      continue;
    }
    const sameNumber = !checked && selected.has(account.accountId);
    const reason = other ? '已绑定主播 ' + owner.name : !authorized ? '当前目录不可用' : checked ?
      '本主播已选' : inWorkspace || owner ? '已绑定本主播' : sameNumber ? '同一户号已选' : locked ? '' : '可选';
    const html = `<label class="option"><input type="checkbox" name="account" value="${escape(key)}" data-focus="${escape(key)}"
      ${checked ? ' checked' : ''}${disabled(locked || !checked && (other || !authorized || sameNumber))}>
      <span>${text(label)}${reason ? '<small>' + text(reason) + '</small>' : ''}</span></label>`;
    (matched ? verified : inWorkspace ? existing : remaining).push(html);
  }

  byId('douyin-accounts').hidden = !validDouyinHandle(handle);
  byId('douyin-account-options').hidden = !verified.length;
  const groups = scopes.map(scope => result?.groups[scope]).filter(Boolean);
  const updating = groups.some(group => group.status === 'running');
  const incomplete = accountDirectoryIncomplete(company) || groups.some(group =>
    group.total && (group.status !== 'complete' || group.cached < group.total));
  const status = verified.length ?
    `本地缓存已核实 ${count(verified.length)} 户${incomplete ? '，目录覆盖尚不完整。' : '。'}` :
    updating || awemeDirectory?.loading && !result ? '正在读取该抖音号的授权广告户…' :
    groups.some(group => group.cached) ? '本地缓存中没有此抖音号的关联广告户。' : '暂时无法核实该抖音号的授权广告户。';
  message('douyin-account-status', status);
  paint(byId('douyin-account-options'), verified.join(''));
  byId('workspace-accounts').hidden = !existing.length;
  paint(byId('workspace-account-options'), existing.join(''));
  paint(byId('account-options'), remaining.join('') || '<p class="muted">' +
    (query ? '没有其他匹配的账户。' : accounts.size ? '暂无其他账户。' : '暂无授权账户。') + '</p>');
  const moreButton = byId('more-binding-accounts');
  moreButton.hidden = !more;
  if (more) moreButton.textContent = `显示更多账户（还有 ${count(more)} 户）`;
  message('selected-account-count', '已选 ' + count(draft.accounts.size) + ' 户');
  return unavailableSelection;
}

function renderMapping() {
  if (canceledDraft && canceledDraft.draft.csrf !== state?.csrf) {
    canceledDraft = null;
    bindingFeedback('工作台连接已变更，请重新打开主播编辑。');
  }
  const loading = state?.directory?.loading;
  byId('load-accounts').disabled = !canWrite() || Boolean(loading);
  byId('load-accounts').textContent = loading ? '正在读取账户…' : '刷新账户列表';
  byId('add-anchor').disabled = !canWrite() || Boolean(draft);
  const issues = Object.entries(state?.directory?.errors ?? {}).map(([company, error]) =>
    (company === 'directory' ? '账户目录' : lookup(companies, company)) + ' · ' + error);
  if (state && !loading && !state.accounts.length && !issues.length) issues.push('当前没有可选的授权账户。');
  message('directory-errors', issues.join('　'));
  paint(byId('mapping-list'), mappingHtml());
  byId('anchor-form').hidden = !draft;
  if (!draft) return;
  const editing = getAnchor(draft.id);
  const stale = draftStale();
  const live = Boolean(editing?.activeSession);
  const locked = offline || busy || stale || live;
  const handle = byId('douyin-handle').value;
  const company = chosenDouyinCompany(handle);
  const owner = handle && state.anchors.find(anchor => anchor.id !== draft.id && boundDouyinHandle(anchor.platformAnchorId) === handle);
  byId('editor-title').textContent = draft.id ? '编辑主播' : '添加主播';
  byId('mapping-hint').textContent = live ? '场次进行中，绑定广告户已锁定。' :
    '每个广告户只能绑定一位主播。';
  byId('douyin-handle-hint').textContent = live ? '场次进行中，抖音号已锁定。' : draft.existingIdentity ?
    '已保留既有直播配置。填写抖音号可更新配置。' : '填写或选择抖音号，用于识别该主播的官方开播。';
  byId('douyin-handle').disabled = locked;
  message('douyin-handle-company', company && validDouyinHandle(handle) ? `当前按${companies[company]}查询关联广告户。` : '');
  message('douyin-handle-owner', owner ? '此抖音号已绑定主播 ' + owner.name + '。' : '');
  syncAwemeDirectory(stale);
  const configured = configuredDouyinChoices();
  renderAwemeDirectory(handle, company, locked, configured);
  renderDouyinCandidates(editing, handle, company, locked, stale);
  const invalidAccount = renderBindingAccounts(editing, handle, company, locked, configured);
  const originalCreate = !draft.id && draft.uncertainCreate &&
    draft.signature === createDraftSignature(byId('anchor-name').value.trim(), handle);
  const conflict = Boolean(owner) || invalidAccount;
  message('draft-account-error', conflict && originalCreate ? '可按原请求重试以核对新增结果。' :
    invalidAccount ? '有已选广告户当前不可绑定，请取消相应选择。' : '');
  byId('save-anchor').disabled = !canWrite() || stale || conflict && !originalCreate;
  byId('save-anchor').textContent = draft.saving ? '正在保存…' : '保存';
  byId('cancel-editor').disabled = busy;
  byId('anchor-name').disabled = busy;
  byId('reload-editor').hidden = !stale;
  byId('reload-editor').disabled = !canWrite() || Boolean(draft.id && !editing);
  if (stale) message('editor-error', '主播记录已变化。重新载入后可继续编辑。');
}

const validTodayRoomGeneration = value => typeof value === 'string' && value.length > 0;
const validTodayRoomId = value => typeof value === 'string' && /^[1-9]\d{0,19}$/u.test(value);

function todayRoomIdentities({handle, anchorId}) {
  return [validDouyinHandle(handle) && 'aweme:' + handle, validTodayRoomId(anchorId) && 'ocean-anchor:' + anchorId].filter(Boolean);
}

function verifiedTodayRoomAliases(date) {
  const authority = keyOf(date, state?.csrf, [...todayRoomScopes.values()].map(({generation, authorizationKey}) =>
    [generation, authorizationKey]));
  if (authority !== todayRoomAliasAuthority) {
    todayRoomAliasCache.clear();
    todayRoomAliasAuthority = authority;
  }
  const now = Date.now();
  for (const [id, {expiresAt}] of todayRoomAliasCache) if (now >= expiresAt) todayRoomAliasCache.delete(id);
  return todayRoomAliasCache;
}

function legacyTodayRoomsAuthorized(reply) {
  return Boolean(reply.authorizationGeneration) || !state ||
    reply.rooms.every(room => room.accounts.every(account => accountFor(account)));
}

function acceptTodayRoomGeneration(scope, generation) {
  if (!validTodayRoomGeneration(generation) || generation === scope.generation) return true;
  if (scope.superseded.has(generation)) return false;
  // Both requests may overlap. An older response may arrive after a replacement generation.
  if (scope.generation) scope.superseded.add(scope.generation);
  if (scope.superseded.size > 16) scope.superseded.delete(scope.superseded.values().next().value);
  scope.generation = generation;
  return true;
}

function syncTodayRoomsScopes() {
  const {loading, errors, todayRoomGenerations} = state.directory ?? {};
  let needsRead = false;
  if (!todayRoomsCompanyInitialized && !loading) {
    if (!state.accounts.some(account => account.company === 'orgalpha') &&
        state.accounts.some(account => account.company === 'orgbravo')) {
      pauseTodayRooms();
      todayRoomsCompany = 'orgbravo';
      needsRead = true;
    }
    todayRoomsCompanyInitialized = true;
  }
  for (const [company, scope] of todayRoomScopes) {
    const previousGeneration = scope.generation;
    if (!acceptTodayRoomGeneration(scope, todayRoomGenerations?.[company])) continue;
    const authorized = state.accounts.filter(account => account.company === company).map(accountKey).sort();
    const bindings = state.anchors.flatMap(anchor => items(anchor.accounts).filter(account =>
      account.company === company && accountFor(account)).map(accountKey)).sort();
    scope.authorizationKey = keyOf(authorized, errors?.directory, errors?.[company]);
    const localKey = keyOf(state.csrf, authorized, bindings, errors?.directory, errors?.[company]);
    const uncertain = Boolean(errors?.directory || errors?.[company]);
    if ((scope.localKey !== undefined && scope.localKey !== localKey) ||
        (previousGeneration !== undefined && scope.generation !== previousGeneration) ||
        (uncertain && !scope.uncertain) ||
        (company === todayRoomsCompany && todayRooms && !legacyTodayRoomsAuthorized(todayRooms))) {
      clearTodayRooms(company);
      needsRead ||= company === todayRoomsCompany;
    }
    scope.localKey = localKey;
    scope.uncertain = uncertain;
  }
  return needsRead;
}

function pauseTodayRooms() {
  clearTimeout(todayRoomsDeadline);
  todayRoomsRead?.controller.abort();
  todayRoomsRead = todayRooms = todayRoomHistory = null;
  todayRoomsError = null;
}

function clearTodayRooms(company) {
  if (company) todayRoomCache.delete(company);
  else {
    todayRoomCache.clear();
    todayRoomAliasCache.clear();
  }
  if (!company || company === todayRoomsCompany) pauseTodayRooms();
}

function canReadTodayRooms() {
  return tab === 'today-live-rooms' && document.visibilityState === 'visible' && navigator.onLine && !offline;
}

function isTodayRoomReply(reply, date, company) {
  const coverage = reply?.coverage;
  const access = reply?.authorizationCoverage;
  return reply?.date === date && reply.company === company && ['authorized', 'bound'].includes(reply.scope) &&
    (!Object.hasOwn(reply, 'authorizationGeneration') || validTodayRoomGeneration(reply.authorizationGeneration)) &&
    (!Object.hasOwn(reply, 'authorizationUncertain') || typeof reply.authorizationUncertain === 'boolean') &&
    coverage && ['total', 'ready', 'pending', 'failed'].every(key => validCount(coverage[key])) &&
    coverage.total === coverage.ready + coverage.pending + coverage.failed &&
    (!Object.hasOwn(reply, 'authorizationCoverage') || validCount(access?.unverified) && validCount(access?.denied) &&
      access.unverified + access.denied <= coverage.failed && (!access.unverified && !access.denied || reply.authorizationUncertain !== false)) &&
    (!Object.hasOwn(reply, 'checkedToday') || validCount(reply.checkedToday) && reply.checkedToday <= coverage.total) &&
    (reply.oldestObservedAt == null || validCount(reply.oldestObservedAt)) &&
    Array.isArray(reply.rooms) && reply.rooms.every(room =>
      typeof room?.roomId === 'string' && Array.isArray(room.accounts) &&
      room.accounts.every(account => account?.company === company && typeof account.accountId === 'string'));
}

function historyScopeMatches(history, company, now) {
  const scope = todayRoomScopes.get(company);
  const {reply, localKey} = history;
  return reply.company === company && reply.date === calendar.format(now) && freshTodayRoomTime(reply.observedAt, reply.date, now) &&
    validTodayRoomGeneration(reply.authorizationGeneration) && scope.generation === reply.authorizationGeneration &&
    Boolean(state) && !scope.uncertain && scope.localKey === localKey &&
    reply.rooms.every(room => room.accounts.length && room.accounts.every(account => accountFor(account)));
}

function updateTodayRoomHistory(reply) {
  const {company, authorizationGeneration, coverage} = reply;
  const now = Date.now();
  const scopeVerified = reply.directoryPending ? state?.directory?.todayRoomGenerations?.[company] === authorizationGeneration : coverage.total > 0;
  if (!scopeVerified || reply.directoryIncomplete || reply.authorizationUncertain !== false || !authorizationGeneration) {
    todayRoomHistory = null;
    return;
  }
  if (!reply.directoryPending && reply.rooms.length) {
    const candidate = {reply, localKey: todayRoomScopes.get(company).localKey};
    todayRoomHistory = coverage.ready > 0 && historyScopeMatches(candidate, company, now) ? candidate : null;
    return;
  }
  const previous = todayRoomHistory?.reply;
  if (previous && (todayRoomsFullyChecked(reply, now) || previous.scope !== reply.scope ||
      !reply.directoryPending && previous.coverage.total !== coverage.total || !historyScopeMatches(todayRoomHistory, company, now))) {
    todayRoomHistory = null;
  }
}

async function confirmTodayRoomHistory(history, read) {
  const {company} = read;
  if (!history || !historyScopeMatches(history, company, Date.now())) return false;
  try {
    const {reply, notModified, deviceUnverified} = await request('state?view=center&history=visible', {signal: read.controller.signal, tag: etag});
    const verified = notModified ? state : reply;
    if (deviceUnverified || !isState(verified) || verified.csrf !== state.csrf || verified.directory?.loading ||
        verified.directory?.todayRoomGenerations?.[company] !== history.reply.authorizationGeneration) return false;
    const errors = verified.directory.errors;
    const accounts = verified.accounts.filter(account => account.company === company).map(accountKey).sort();
    return !errors?.directory && !errors?.[company] &&
      keyOf(accounts, errors?.directory, errors?.[company]) === todayRoomScopes.get(company).authorizationKey;
  } catch {
    return false;
  }
}

function activateTodayRooms() {
  if (!canReadTodayRooms()) return;
  const cached = todayRoomCache.get(todayRoomsCompany);
  const scope = todayRoomScopes.get(todayRoomsCompany);
  const now = Date.now();
  if (!todayRooms && cached?.reply.date === calendar.format(now) &&
      cached.reply.authorizationGeneration === scope.generation && !scope.uncertain &&
      now >= cached.checkedAt && now - cached.checkedAt < todayRoomCacheMs) {
    todayRooms = cached.reply;
  }
  void refreshTodayRooms();
}

async function refreshTodayRooms(manual = false) {
  if (!canReadTodayRooms()) return;
  const checkedAt = Date.now();
  const date = calendar.format(checkedAt);
  const company = todayRoomsCompany;
  if ((todayRooms && todayRooms.date !== date) || (todayRoomsRead && todayRoomsRead.date !== date)) clearTodayRooms(company);
  if (todayRoomsRead?.date === date && todayRoomsRead.company === company) {
    if (manual) todayRoomsRead.manual = true;
    renderTodayRooms();
    return;
  }
  const scope = todayRoomScopes.get(company);
  const startedGeneration = scope.generation;
  const read = {date, company, manual, controller: new AbortController()};
  const isCurrent = () => todayRoomsRead === read && canReadTodayRooms() && company === todayRoomsCompany &&
    date === calendar.format(Date.now());
  todayRoomsRead = read;
  renderTodayRooms();
  try {
    const {reply} = await request('today-live-rooms?company=' + company,
      {signal: read.controller.signal, timeout: todayRoomReadTimeoutMs});
    if (!isCurrent()) return;
    if (!isTodayRoomReply(reply, date, company) || !legacyTodayRoomsAuthorized(reply)) throw new Error('直播场次数据无效');
    const generation = reply.authorizationGeneration;
    if (generation && (scope.generation !== startedGeneration && generation !== scope.generation ||
        !acceptTodayRoomGeneration(scope, generation))) throw new Error('广告户授权已变化');
    const aliases = verifiedTodayRoomAliases(date);
    for (const room of reply.rooms) {
      const alias = aliases.get(room.anchorId);
      if (alias && validDouyinHandle(room.handle) && alias.handle !== room.handle) aliases.delete(room.anchorId);
    }
    todayRooms = reply;
    updateTodayRoomHistory(reply);
    if (generation && !reply.directoryPending && !reply.directoryIncomplete && !reply.authorizationUncertain) todayRoomCache.set(company, {reply, checkedAt});
    else todayRoomCache.delete(company);
    todayRoomsError = null;
  } catch (error) {
    if (!isCurrent()) return;
    todayRoomCache.delete(company);
    todayRooms = null;
    todayRoomsError = error.deviceUnverified ? 'device' :
      error.authorizationUncertain || [401, 403].includes(error.status) ? 'authorization' : 'read';
    if (todayRoomHistory && !error.authorizationUncertain && [429, 502, 503, 504].includes(error.status) &&
        !state?.directory?.loading && state?.directory?.todayRoomGenerations?.[company] === todayRoomHistory.reply.authorizationGeneration) {
      // Downgrade the cards and lock the editor while independently rechecking the current directory.
      renderTodayRooms();
      if (!(await confirmTodayRoomHistory(todayRoomHistory, read)) && isCurrent()) todayRoomHistory = null;
    } else {
      todayRoomHistory = null;
    }
  } finally {
    if (todayRoomsRead === read) {
      todayRoomsRead = null;
      renderTodayRooms();
    }
  }
}

function todayRoomTime(value, date) {
  const label = time(value, secondClock);
  if (!label) return value == null ? '未提供' : '待核';
  const day = calendar.format(value);
  return `<time datetime="${new Date(value).toISOString()}">${day === date ? label : day + ' ' + label}</time>`;
}

function todayRoomAnchor(room, byIdentity, accounts) {
  const candidates = new Set();
  for (const identity of [room.handle && 'aweme:' + room.handle, room.anchorId && 'ocean-anchor:' + room.anchorId]) {
    for (const anchor of byIdentity.get(identity) ?? []) {
      if (anchor.accounts.some(account => accountFor(account) && accounts.has(accountKey(account)))) candidates.add(anchor);
    }
  }
  return candidates.size === 1 ? candidates.values().next().value : null;
}

function todayRoomHtml(room, date, byIdentity, pending, resolvedHandle, historical) {
  const handle = validDouyinHandle(room.handle) ? '抖音号 ' + room.handle : '';
  const nickname = typeof room.nickname === 'string' ? cleanText(room.nickname).trim() : '';
  const anchor = typeof room.anchorId === 'string' && room.anchorId ? '主播 ID ' + room.anchorId : '';
  const official = Object.hasOwn(todayRoomStates, room.state) ? todayRoomStates[room.state] : todayRoomStates.UNKNOWN;
  const label = historical ? '上次记录为' + official + '，当前待核实' :
    pending ? (room.state === 'LIVING' ? '上次确认在播，当前待核实' : '上次确认暂停，当前待核实') : official;
  const accounts = new Set(room.accounts.map(accountKey));
  const mappedAnchor = todayRoomAnchor(room, byIdentity, accounts);
  const identities = todayRoomIdentities({handle: room.handle ?? resolvedHandle, anchorId: room.anchorId});
  const matches = new Set(identities.flatMap(identity => byIdentity.get(identity) ?? []));
  const edit = matches.size === 1;
  const badge = pending ? ' unconfirmed' : room.state === 'LIVING' ? ' living' : '';
  return `<li class="today-room">
    <div class="today-room-identity">
      <div class="today-room-title">
        <h4>${text(nickname || handle || anchor || '主播信息待核')}</h4>
        <span class="today-room-state${badge}">${label}</span>
      </div>
      <p class="today-room-identifiers meta">${nickname && handle ? '<span>' + text(handle) + '</span>' : ''}
        ${anchor && (nickname || handle) ? '<span>' + text(anchor) + '</span>' : ''}
        <span>直播间 ID ${text(room.roomId)}</span>
        <span>关联广告户 ${count(accounts.size)} 户</span>
      </p>
    </div>
    <dl class="today-room-times">
      <div><dt>开播</dt><dd>${todayRoomTime(room.startedAt, date)}</dd></div>
      <div><dt>下播</dt><dd>${room.state === 'END' || room.endedAt != null ? todayRoomTime(room.endedAt, date) : '—'}</dd></div>
      <div><dt>最后观测</dt><dd>${todayRoomTime(room.observedAt, date)}</dd></div>
    </dl>
    ${historical ? '' : `<div class="today-room-actions">
      ${mappedAnchor ? action('查看主播中台', 'room-anchor', {css: 'compact', key: keyOf('room', room.roomId),
        extra: ` data-anchor-id="${escape(mappedAnchor.id)}" aria-label="查看${text(mappedAnchor.name)}的主播中台"`}) : ''}
      ${action(edit ? '编辑' : '加入主播消耗中台', 'room-binding', {css: 'compact', key: keyOf('room-binding', room.roomId),
        block: !canWrite() || !validTodayRoomId(room.roomId) || !validTodayRoomId(room.anchorId),
        extra: ` data-room-id="${escape(room.roomId)}" aria-haspopup="dialog" aria-controls="today-room-binding-dialog"`})}
    </div>`}
  </li>`;
}

function freshTodayRoomTime(value, date, now) {
  return Number.isSafeInteger(value) && value > 0 && value <= now && now - value < todayRoomFreshMs &&
    calendar.format(value) === date;
}

function todayRoomsFullyChecked(reply, now) {
  const {date, coverage, checkedToday, oldestObservedAt, observedAt, directoryIncomplete, roomDataIncomplete} = reply;
  return coverage.ready === coverage.total && checkedToday === coverage.total && !directoryIncomplete && !roomDataIncomplete &&
    !reply.directoryPending && !reply.authorizationUncertain &&
    freshTodayRoomTime(oldestObservedAt, date, now) && freshTodayRoomTime(observedAt, date, now) && oldestObservedAt <= observedAt;
}

function todayRoomGroups(reply, now, historical = false) {
  const {date, rooms} = reply;
  if (!rooms.length) return '';
  const aliases = verifiedTodayRoomAliases(date);
  const byIdentity = new Map();
  for (const anchor of state?.anchors ?? []) if (anchor.platformAnchorId) {
    const entries = byIdentity.get(anchor.platformAnchorId) ?? [];
    entries.push(anchor);
    byIdentity.set(anchor.platformAnchorId, entries);
  }
  const live = [], ended = [], pending = [], other = [];
  for (const room of rooms) {
    if (historical || ['LIVING', 'PAUSE'].includes(room.state) && !freshTodayRoomTime(room.observedAt, date, now)) {
      pending.push(room);
      continue;
    }
    const group = room.state === 'LIVING' ? live : room.state === 'END' ? ended : other;
    group.push(room);
  }
  const complete = !historical && todayRoomsFullyChecked(reply, now);
  const groups = [];
  if (live.length || complete && !pending.length) groups.push(['living', '在播', live]);
  if (pending.length) groups.push(['pending', '当前待核实', pending]);
  if (ended.length || complete) groups.push(['ended', '已结束', ended]);
  if (other.length) groups.push(['other', '其他状态', other]);
  return groups.map(([id, label, rows]) => {
    const ordered = rows.filter(room => room.startedAt != null).concat(rows.filter(room => room.startedAt == null));
    return `<section class="panel today-room-group" aria-labelledby="today-rooms-${id}">
      <h3 id="today-rooms-${id}">${label} <small>${count(rows.length)} 场</small></h3>
      ${ordered.length ? '<ul class="today-room-list" role="list">' +
        ordered.map(room => todayRoomHtml(room, date, byIdentity, id === 'pending', aliases.get(room.anchorId)?.handle, historical)).join('') + '</ul>' :
        '<p class="today-room-empty muted">当前读数无记录。</p>'}
    </section>`;
  }).join('');
}

function todayRoomsStatus(reply, now) {
  if (offline || !navigator.onLine) return '直播场次尚未读取。';
  if (!reply) {
    if (!todayRoomsError) return '正在读取直播场次…';
    if (todayRoomsError === 'device') return '设备授权待核实，暂时无法显示直播场次。';
    const errors = state?.directory?.errors;
    return todayRoomsError === 'authorization' || errors?.directory || errors?.[todayRoomsCompany] ?
      '暂无法核实' + companies[todayRoomsCompany] + '广告户授权。' : '直播场次读取失败。';
  }
  if (reply.directoryPending === true) return '正在核实广告户授权，完成后自动显示场次';
  if (reply.authorizationUncertain === true || reply.authorizationCoverage?.unverified || reply.authorizationCoverage?.denied) {
    return companies[reply.company] + '广告户授权范围待核实。';
  }
  if (reply.roomDataIncomplete === true) return '部分场次记录待核实。';
  const {coverage, rooms, scope, directoryIncomplete} = reply;
  const company = companies[reply.company];
  if (rooms.length) return coverage.ready < coverage.total ? '部分广告户尚未读到可用场次数据。' : '';
  if (!coverage.total && directoryIncomplete === true) return '直播场次尚未读取。';
  if (!coverage.total) return company + (scope === 'bound' ? '暂无可读取的已绑定广告户。' : '暂无授权广告户。');
  if (coverage.ready === coverage.total && directoryIncomplete !== true) {
    return todayRoomsFullyChecked(reply, now) ? '今日暂无直播场次。' : '上次核对暂未发现直播场次，当前待核实。';
  }
  if (coverage.ready) return '已读取的广告户暂无直播场次。';
  return coverage.failed ? '尚未读到可用场次数据，存在读取失败的广告户。' : '直播场次尚未读取。';
}

function todayRoomBindingContext(editor, resolvedHandle = editor.resolvedHandle) {
  const {company, date, roomId, anchorId, handle} = editor;
  if (!state || !canReadTodayRooms() || todayRoomsCompany !== company || calendar.format(Date.now()) !== date ||
      todayRooms?.company !== company || todayRooms.date !== date || todayRooms.directoryPending) return null;
  const room = todayRooms.rooms.find(item => item.roomId === roomId);
  if (!room || room.anchorId !== anchorId || (room.handle ?? null) !== handle) return null;
  const identities = todayRoomIdentities({anchorId, handle: handle ?? resolvedHandle});
  const authority = [...todayRoomScopes.values()].map(({generation, localKey}) => [generation, localKey]);
  const related = todayRooms.rooms.filter(item => item.anchorId === anchorId);
  const roomAccounts = new Set(related.flatMap(item => item.accounts.map(account => account.accountId)));
  const matches = state.anchors.filter(anchor => identities.includes(anchor.platformAnchorId));
  const contradicted = resolvedHandle && related.some(item => validDouyinHandle(item.handle) && item.handle !== resolvedHandle);
  const owners = state.anchors.flatMap(anchor => anchor.accounts.filter(account => roomAccounts.has(account.accountId))
    .map(account => keyOf(accountKey(account), anchor.id))).sort();
  const anchorVersions = matches.map(anchor => keyOf(anchor.id, anchor.platformAnchorId, anchor.revision, Boolean(anchor.activeSession))).sort();
  return {generation: todayRooms.authorizationGeneration, conflicted: matches.length > 1 || Boolean(contradicted),
    targetId: matches[0]?.id ?? null, key: keyOf(state.csrf, authority, todayRooms.authorizationGeneration, resolvedHandle,
      [...roomAccounts].sort(), owners, anchorVersions)};
}

function isTodayRoomBindingReply(reply, editor) {
  const {company, roomId, date, anchorId, handle} = editor;
  if (reply.company !== company || reply.roomId !== roomId || reply.date !== date || reply.anchorId !== anchorId ||
      reply.handle !== handle || typeof reply.incomplete !== 'boolean') return false;
  if (Object.hasOwn(reply, 'resolvedHandle') && (handle !== null || !validDouyinHandle(reply.resolvedHandle))) return false;
  const {anchor, accounts} = reply;
  if (anchor !== null && !(typeof anchor?.id === 'string' && anchor.id && typeof anchor.name === 'string' &&
      validCount(anchor.revision) && typeof anchor.activeSession === 'boolean')) return false;
  if (!Array.isArray(accounts) || !accounts.every(account => account && Object.hasOwn(companies, account.company) &&
      typeof account.accountId === 'string' && /^\d{1,64}$/u.test(account.accountId) &&
      typeof account.selected === 'boolean' && typeof account.selectable === 'boolean' && (anchor !== null || !account.selected))) return false;
  return new Set(accounts.map(accountKey)).size === accounts.length;
}

const todayRoomAccountSelected = (editor, account) =>
  (account.selectable ? editor.changes.get(accountKey(account)) : undefined) ?? account.selected;
const sameTodayRoomAccounts = (first, second) => keyOf(first.map(accountKey).sort()) === keyOf(second.map(accountKey).sort());

function unavailableTodayRoomChanges(editor) {
  if (!editor.result || !editor.changes.size) return [];
  const choices = new Map(editor.result.reply.accounts.map(account => [accountKey(account), account]));
  return [...editor.changes].filter(([key, selected]) => {
    const account = choices.get(key);
    return !account || !account.selectable && account.selected !== selected;
  }).map(([key]) => key);
}

function invalidateTodayRoomBinding(editor) {
  editor.read?.controller.abort();
  editor.read = editor.result = null;
}

function renderTodayRoomBinding() {
  const editor = todayRoomBinding;
  const dialog = byId('today-room-binding-dialog');
  if (!editor || !dialog.open) return;
  const focusWasInside = dialog.contains(document.activeElement);
  const context = todayRoomBindingContext(editor);
  const binding = editor.read ?? editor.result;
  if (binding && (!context || context.key !== binding.key || context.conflicted)) {
    invalidateTodayRoomBinding(editor);
    editor.error = '场次或广告户授权已变化，请重新读取。';
  }
  const reply = editor.result?.reply;
  const live = reply?.anchor?.activeSession === true;
  const clearing = live && !reply.accounts.some(account => todayRoomAccountSelected(editor, account));
  const editable = Boolean(reply && canWrite() && !editor.saving && !editor.pending);
  const unavailableChoices = unavailableTodayRoomChanges(editor).length > 0;
  byId('today-room-binding-name').disabled = !editable;
  byId('today-room-binding-scope').hidden = !reply;
  message('today-room-binding-live', clearing ? '清空后停止采集。若无法自动识别下播，可在中台手动结束本场。' :
    live ? '中台场次进行中，监控户变更从保存时起计入本场。' : '');
  message('today-room-binding-directory', reply?.incomplete ? '授权目录不完整，仅显示已核实的关联广告户及已有绑定。' : '');
  paint(byId('today-room-binding-accounts'), !reply ? '' : reply.accounts.length ? reply.accounts.map(account => {
    const key = escape(accountKey(account));
    const reason = account.reason || (!account.selectable && !account.selected ? '当前不可选' : '');
    return `<label class="option"><input type="checkbox" data-focus="${key}" value="${key}"${todayRoomAccountSelected(editor, account) ? ' checked' : ''}${disabled(!editable || !account.selectable)}>
      <span>${text(accountLabel(account, account))}${reason ? `<small>${text(reason)}</small>` : ''}</span></label>`;
  }).join('') : '<p class="meta">暂无已核实的关联广告户。</p>');
  const reload = byId('reload-today-room-binding');
  reload.hidden = Boolean(editor.read || editor.saving || (reply && !reply.incomplete && !editor.pending && !unavailableChoices));
  reload.disabled = !canWrite() || !context;
  reload.textContent = editor.pending ? '核对保存结果' : '重新读取';
  const discard = byId('discard-today-room-binding-choices');
  discard.hidden = !editable || !unavailableChoices;
  const cancel = byId('cancel-today-room-binding');
  cancel.disabled = editor.saving;
  const save = byId('save-today-room-binding');
  save.disabled = !reply || !canWrite() || editor.saving || unavailableChoices;
  save.textContent = editor.saving ? '正在保存…' : editor.pending ? '按原请求重试' : '保存';
  message('today-room-binding-status', editor.read ? '正在读取直播场次绑定…' : unavailableChoices ?
    '部分草稿勾选当前不可用，可重新读取，或清除失效勾选后保存。' : editor.status);
  const unavailable = editor.date !== calendar.format(Date.now()) ? '北京时间日期已变化，请取消后从今日场次重新打开。' :
    '当前场次不可用。恢复后可重新读取，草稿仍保留。';
  message('today-room-binding-error', !context && !editor.saving ? unavailable : editor.error);
  if (focusWasInside && (!dialog.contains(document.activeElement) || document.activeElement.disabled)) {
    const next = [reload, discard, cancel, save].find(button => !button.hidden && !button.disabled);
    next?.focus({preventScroll: true});
  }
}

function closeTodayRoomBinding() {
  const editor = todayRoomBinding;
  if (!editor || editor.saving) return;
  invalidateTodayRoomBinding(editor);
  todayRoomBinding = null;
  byId('today-room-binding-dialog').close();
  byId('today-room-binding-name-label').removeAttribute('for');
  byId('today-room-binding-name').value = '';
  paint(byId('today-room-binding-accounts'), '');
  const opener = [...byId('today-live-groups').querySelectorAll('[data-action="room-binding"]')]
    .find(button => button.dataset.roomId === editor.roomId && !button.disabled);
  (editor.company === todayRoomsCompany && opener || byId('tab-' + tab)).focus({preventScroll: true});
}

function confirmTodayRoomBinding(name) {
  closeTodayRoomBinding();
  message('notice', '已保存「' + name + '」的主播信息。');
}

function matchesTodayRoomSave(anchor, accounts, payload) {
  return Boolean(anchor && (!payload.id || anchor.id === payload.id) && anchor.name === payload.name &&
    sameTodayRoomAccounts(accounts, payload.accounts));
}

function showTodayRoomBindingIdentity(editor) {
  const {company, roomId, anchorId, handle, resolvedHandle, targetId} = editor;
  byId('today-room-binding-title').textContent = targetId ? '编辑主播' : '加入主播消耗中台';
  const identity = handle ?? resolvedHandle;
  message('today-room-binding-room', `${companies[company]} · ${identity ? '抖音号 ' + identity : '主播 ID ' + anchorId} · 直播间 ID ${roomId}`);
}

async function readTodayRoomBinding() {
  const editor = todayRoomBinding;
  const context = editor && todayRoomBindingContext(editor);
  if (!context || !canWrite() || editor.read || editor.saving) return;
  editor.status = editor.error = '';
  if (context.conflicted) {
    editor.error = '该直播间对应多个中台主播，请核对主播身份后重新读取。';
    renderTodayRoomBinding();
    return;
  }
  editor.result = null;
  const read = {key: context.key, controller: new AbortController()};
  editor.read = read;
  const {company, roomId, date} = editor;
  const params = new URLSearchParams({company, roomId, date});
  if (context.generation) params.set('generation', context.generation);
  const current = () => todayRoomBinding === editor && editor.read === read && todayRoomBindingContext(editor)?.key === read.key;
  renderTodayRoomBinding();
  try {
    const {reply} = await request('today-live-room-binding?' + params,
      {signal: read.controller.signal, timeout: todayRoomReadTimeoutMs});
    if (!current()) return;
    if (!isTodayRoomBindingReply(reply, editor)) throw new Error('直播间绑定资料已变化，请重新读取。');
    const id = reply.anchor?.id ?? null;
    const resolvedHandle = reply.resolvedHandle ?? null;
    const aliases = verifiedTodayRoomAliases(date);
    if (editor.resolvedHandle && resolvedHandle !== editor.resolvedHandle) {
      if (resolvedHandle === null && reply.incomplete) throw new Error('跨企业抖音号尚待核实，请重新读取。');
      aliases.delete(editor.anchorId);
      throw new Error('跨企业核实的抖音号已变化，请取消后从场次卡片重新打开。');
    }
    const resolvedContext = todayRoomBindingContext(editor, resolvedHandle);
    if (resolvedContext.conflicted) throw new Error('该直播间对应的主播身份存在冲突，请核对后重新读取。');
    const selected = reply.accounts.filter(account => account.selected);
    const previous = id && getAnchor(id);
    if (previous && previous.revision === reply.anchor.revision && !sameTodayRoomAccounts(previous.accounts, selected)) {
      throw new Error('已绑定广告户回读不全，请重新读取。');
    }
    if (editor.pending && matchesTodayRoomSave(reply.anchor, selected, editor.pending)) {
      confirmTodayRoomBinding(editor.pending.name);
      return;
    }
    const promote = editor.handle === null && resolvedHandle && editor.targetId === null && id &&
      !editor.nameEdited && !editor.accountsEdited && !editor.pending &&
      resolvedContext.targetId === id && previous?.platformAnchorId === 'aweme:' + resolvedHandle;
    if ((id !== editor.targetId && !promote) || (resolvedHandle && resolvedContext.targetId !== id)) {
      throw new Error('场次对应的中台主播已变化，请取消后从场次卡片重新打开。');
    }
    if (editor.pending) byId('today-room-binding-name').value = editor.pending.name;
    else if (!editor.nameEdited) {
      byId('today-room-binding-name').value = reply.anchor?.name ?? cleanText(reply.nickname).replace(/[\p{Cc}]/gu, '').trim().slice(0, 120);
    }
    if (editor.pending) {
      const {pending} = editor;
      if ((pending.id && reply.anchor.revision !== pending.revision) ||
          !sameTodayRoomAccounts(reply.accounts.filter(account => todayRoomAccountSelected(editor, account)), pending.accounts)) {
        throw new Error('保存结果仍待确认，主播版本或可选广告户已变化。请核对中台后重新打开。');
      }
      editor.status = '尚未读到保存结果。可以按原请求重试。';
    }
    if (resolvedHandle) {
      editor.resolvedHandle = resolvedHandle;
      if (promote) editor.targetId = id;
      aliases.set(editor.anchorId, {handle: resolvedHandle, expiresAt: Date.now() + todayRoomFreshMs});
      showTodayRoomBindingIdentity(editor);
    }
    editor.result = {key: resolvedContext.key, reply};
  } catch (error) {
    if (current()) {
      if (error.status === 409 && editor.resolvedHandle) verifiedTodayRoomAliases(date).delete(editor.anchorId);
      const issue = error.message ?? '';
      const timedOut = error.name === 'TimeoutError' || [408, 504].includes(error.status) || /\b(?:timed out|timeout)\b/iu.test(issue);
      editor.error = timedOut ? '读取直播场次绑定超时，请重新读取。' :
        /\p{Script=Han}/u.test(issue) ? issue : '暂时无法读取直播场次绑定，请重新读取。';
    }
  } finally {
    if (editor.read === read) {
      editor.read = null;
      renderTodayRooms();
      if (editor.result && !editor.pending && document.activeElement === byId('cancel-today-room-binding')) {
        byId('today-room-binding-name').focus();
      }
    }
  }
}

function openTodayRoomBinding(button) {
  if (!canReadTodayRooms() || !canWrite() || document.querySelector('dialog[open]')) return;
  const room = todayRooms?.rooms.find(item => item.roomId === button.dataset.roomId);
  if (!room) return;
  const {company, date} = todayRooms;
  const handle = room.handle ?? null;
  // A verified cross-company alias can identify an existing anchor. The room reference keeps the list's original handle.
  const resolvedHandle = handle === null ? verifiedTodayRoomAliases(date).get(room.anchorId)?.handle ?? null : null;
  const editor = {company, date, roomId: room.roomId, anchorId: room.anchorId, handle, resolvedHandle, changes: new Map()};
  const context = todayRoomBindingContext(editor);
  if (!context) return;
  editor.targetId = context.conflicted ? null : context.targetId;
  todayRoomBinding = editor;
  showTodayRoomBindingIdentity(editor);
  byId('today-room-binding-name').value = '';
  byId('today-room-binding-name-label').htmlFor = 'today-room-binding-name';
  byId('cancel-today-room-binding').disabled = false;
  byId('today-room-binding-dialog').showModal();
  void readTodayRoomBinding();
}

async function saveTodayRoomBinding(event) {
  event.preventDefault();
  const editor = todayRoomBinding;
  const context = editor && todayRoomBindingContext(editor);
  if (!context || context.conflicted || editor.result?.key !== context.key || !canWrite() || editor.saving ||
      unavailableTodayRoomChanges(editor).length) {
    renderTodayRoomBinding();
    return;
  }
  const {company, roomId, date, anchorId, handle, result, pending} = editor;
  const name = byId('today-room-binding-name').value.trim();
  if (!name) {
    editor.error = '请输入主播名称。';
    renderTodayRoomBinding();
    byId('today-room-binding-name').focus();
    return;
  }
  const {anchor, accounts} = result.reply;
  const todayRoom = {company, roomId, date, anchorId, handle, generation: context.generation};
  const payload = pending ?? {name, todayRoom,
    accounts: accounts.filter(account => todayRoomAccountSelected(editor, account)).map(({company, accountId}) => ({company, accountId})),
    ...(anchor ? {id: anchor.id, revision: anchor.revision} : {requestId: crypto.randomUUID()})};
  editor.nameEdited = true;
  editor.saving = true;
  editor.status = editor.error = '';
  let rejected = false;
  const saved = await mutate('anchor', payload, {
    onReply: reply => { if (!isState(reply)) throw new Error('未收到有效的保存结果'); },
    onError: (issue, error) => {
      invalidateTodayRoomBinding(editor);
      if (!error.status || error.status >= 500) editor.pending = payload;
      else rejected = true;
      editor.error = issue;
    }
  });
  editor.saving = false;
  if (saved) {
    confirmTodayRoomBinding(payload.name);
    return;
  }
  const alreadySaved = matchesTodayRoomSave(anchor, accounts.filter(account => account.selected), payload);
  if (!offline && (editor.pending || !alreadySaved)) {
    const identities = todayRoomIdentities({anchorId, handle: handle ?? editor.resolvedHandle});
    const matches = items(state?.anchors).filter(anchor => identities.includes(anchor.platformAnchorId));
    if (matches.length === 1 && matchesTodayRoomSave(matches[0], matches[0].accounts, payload)) {
      confirmTodayRoomBinding(payload.name);
      return;
    }
  }
  if (rejected && pending) editor.pending = null;
  renderTodayRoomBinding();
}

function renderTodayRooms() {
  clearTimeout(todayRoomsDeadline);
  const active = tab === 'today-live-rooms' && document.visibilityState === 'visible';
  const now = Date.now();
  const reply = active && !offline && navigator.onLine && todayRooms?.company === todayRoomsCompany &&
    todayRooms.date === calendar.format(now) ? todayRooms : null;
  const showRoomData = reply && reply.directoryPending !== true;
  const {unverified = 0, denied = 0} = reply?.authorizationCoverage ?? {};
  if (todayRoomHistory && !historyScopeMatches(todayRoomHistory, todayRoomsCompany, now)) todayRoomHistory = null;
  const historical = active && !offline && navigator.onLine && !reply?.rooms.length && todayRoomHistory?.reply;
  for (const input of todayRoomCompanyInputs) input.checked = input.value === todayRoomsCompany;
  const refreshButton = byId('refresh-today-live-rooms');
  refreshButton.disabled = !canReadTodayRooms();
  refreshButton.textContent = todayRoomsRead?.manual ? '刷新中…' : '刷新场次';
  refreshButton.setAttribute('aria-busy', String(Boolean(todayRoomsRead?.manual)));
  byId('today-live-status').classList.toggle('warning', active &&
    (historical || todayRoomsError || reply?.coverage.failed > 0 || reply?.authorizationUncertain || reply?.roomDataIncomplete === true));
  paint(byId('today-live-coverage'), showRoomData ? `<span>${reply.scope === 'bound' ? '范围为已绑定广告户' :
    unverified || denied ? '范围为本机授权目录中的广告户' : '范围为已授权广告户'}</span>
    <span>共 ${count(reply.coverage.total)} 户</span>
    ${reply.directoryIncomplete === true ? '<span class="warning">' + companies[reply.company] + '授权目录待核，仅统计已核实广告户</span>' : ''}
    <span>已读取 ${count(reply.coverage.ready)} 户</span>
    <span>待读取 ${count(reply.coverage.pending)} 户</span><span>读取失败 ${count(reply.coverage.failed - unverified - denied)} 户</span>
    ${unverified ? '<span class="warning">授权待核实 ' + count(unverified) + ' 户</span>' : ''}
    ${denied ? '<span class="warning">已失去授权 ' + count(denied) + ' 户</span>' : ''}
    ${reply.checkedToday != null ? '<span>今日已核对 ' + count(reply.checkedToday) + ' 户</span>' : ''}
    ${reply.oldestObservedAt != null ? '<span>覆盖最早观测 ' + todayRoomTime(reply.oldestObservedAt, reply.date) + '</span>' : ''}
    ${reply.observedAt != null ? '<span>最近观测 ' + todayRoomTime(reply.observedAt, reply.date) + '（北京时间）</span>' : ''}` : '');
  const status = active ? todayRoomsStatus(reply, now) : '';
  message('today-live-status', historical ? status + ' 上次读取的 ' + count(historical.rooms.length) + ' 场当前待核实。' : status);
  paint(byId('today-live-groups'), historical ? todayRoomGroups(historical, now, true) : showRoomData ? todayRoomGroups(reply, now) : '');
  renderTodayRoomBinding();
  if (showRoomData || historical) {
    const midnight = Date.parse((reply ?? historical).date + 'T00:00:00+08:00') + 86_400_000;
    let deadline = historical ? Math.min(midnight, historical.observedAt + todayRoomFreshMs) : midnight;
    for (const room of reply?.rooms ?? []) if (['LIVING', 'PAUSE'].includes(room.state) && freshTodayRoomTime(room.observedAt, reply.date, now)) {
      deadline = Math.min(deadline, room.observedAt + todayRoomFreshMs);
    }
    if (showRoomData && todayRoomsFullyChecked(reply, now)) {
      deadline = Math.min(deadline, reply.oldestObservedAt + todayRoomFreshMs);
    }
    todayRoomsDeadline = setTimeout(() => {
      if (Date.now() >= midnight) void refreshTodayRooms();
      else renderTodayRooms();
    }, deadline - now);
  }
}

function render() {
  const connection = state?.connection;
  const connected = connection?.connected && connection.sharing;
  const offlineText = !state ? '暂时无法连接工作台，正在重试。' : tab === 'today-live-rooms' ?
    '工作台连接中断，正在重试。' : '工作台连接中断。页面保留上次读数，正在重试。';
  byId('connect').disabled = !canWrite() || Boolean(connected || connection?.pending);
  byId('connect').textContent = connected ? 'ChatGPT 已连接' : connection?.pending ? '等待 ChatGPT 登录…' : '连接 ChatGPT';
  message('connection-error', connection?.error);
  message('offline-text', offline ? offlineText : '');
  byId('offline').hidden = !offline;
  byId('retry').disabled = busy || Boolean(stateRead);
  displayedDay = calendar.format(Date.now());
  nextReadingExpiry = Infinity;
  byId('stat-date').textContent = displayedDay + ' · 北京时间';
  renderBoard();
  if (managedDraft && byId('managed-dialog').open) {
    const changed = !currentManagedDraft();
    byId('apply-managed').disabled = !canWrite() || changed;
    byId('cancel-managed').disabled = busy;
    if (changed) {
      const issue = managedDraft.settings ? '经营目标或权限已变化，请关闭后重新载入。' :
        state.features?.autonomousManagement === true ? '本场、权限或模式已变化，请关闭后重新选择。' : autonomousUpdate;
      message('managed-error', issue);
    }
  }
  renderLearningEditor();
  if (tab === 'mapping') renderMapping();
  renderTodayRooms();
  if (byId('command-dialog').open) renderCommands();
}

function selectTab(id) {
  const switching = id !== tab;
  if (switching) tabPositions.set(tab, window.scrollY);
  if (tab === 'board' && id !== 'board') for (const view of views.values()) {
    cancelHistoryReads(view);
    cancelSessionReads(view);
    clearLearning(view);
  }
  if (tab === 'mapping' && id !== 'mapping') stopAwemeDirectory();
  if (tab === 'today-live-rooms' && switching) pauseTodayRooms();
  tab = id;
  for (const button of tabButtons) {
    const name = button.getAttribute('aria-controls');
    const selected = name === id;
    byId(name).hidden = !selected;
    button.setAttribute('aria-selected', String(selected));
    button.tabIndex = selected ? 0 : -1;
  }
  if (id === 'today-live-rooms') activateTodayRooms();
  render();
  byId('tab-' + id).focus({preventScroll: true});
  if (switching) {
    window.scrollTo(0, id === 'today-live-rooms' || !matchMedia('(min-height: 480px)').matches ? 0 : tabPositions.get(id) ?? 0);
  }
}

// Return to the top of this page without discarding an open account draft.
document.querySelector('.page-nav [aria-current="page"]').addEventListener('click', event => {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  event.preventDefault();
  byId('main').focus({preventScroll: true});
  window.scrollTo(0, 0);
});

const tabs = document.querySelector('.workbench-toolbar [role=tablist]');
const tabButtons = [...tabs.querySelectorAll('[role=tab]')];
tabs.addEventListener('click', event => {
  const next = event.target.closest('[role=tab]');
  if (next) selectTab(next.getAttribute('aria-controls'));
});
tabs.addEventListener('keydown', event => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const index = tabButtons.indexOf(event.target.closest('[role=tab]'));
  const last = tabButtons.length - 1;
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? last :
    (index + (event.key === 'ArrowRight' ? 1 : last)) % tabButtons.length;
  selectTab(tabButtons[next].getAttribute('aria-controls'));
});

document.addEventListener('visibilitychange', () => {
  if (tab !== 'today-live-rooms') return;
  if (document.visibilityState === 'visible') {
    activateTodayRooms();
    void refresh();
  } else {
    pauseTodayRooms();
    renderTodayRooms();
  }
});
window.addEventListener('pagehide', () => {
  pauseTodayRooms();
  renderTodayRooms();
});
window.addEventListener('pageshow', event => {
  if (event.persisted) activateTodayRooms();
});
window.addEventListener('offline', () => {
  clearTodayRooms();
  renderTodayRooms();
});
window.addEventListener('online', activateTodayRooms);
const todayRoomCompanyInputs = byId('today-live-companies').querySelectorAll('input');
byId('today-live-companies').addEventListener('change', ({target}) => {
  if (!target.checked || !Object.hasOwn(companies, target.value) || target.value === todayRoomsCompany) return;
  pauseTodayRooms();
  todayRoomsCompany = target.value;
  todayRoomsCompanyInitialized = true;
  activateTodayRooms();
  renderTodayRooms();
});
byId('refresh-today-live-rooms').addEventListener('click', () => void refreshTodayRooms(true));
byId('today-live-groups').addEventListener('click', event => {
  const button = event.target.closest('button[data-action]');
  if (button?.dataset.action === 'room-binding') {
    openTodayRoomBinding(button);
    return;
  }
  if (button?.dataset.action !== 'room-anchor' || offline || !getAnchor(button.dataset.anchorId)) return;
  selectTab('board');
  revealBoardAnchor(button.dataset.anchorId);
});
byId('today-room-binding-dialog').addEventListener('cancel', event => {
  event.preventDefault();
  closeTodayRoomBinding();
});
byId('cancel-today-room-binding').addEventListener('click', closeTodayRoomBinding);
byId('reload-today-room-binding').addEventListener('click', () => void readTodayRoomBinding());
byId('discard-today-room-binding-choices').addEventListener('click', () => {
  const editor = todayRoomBinding;
  if (!editor || editor.pending || editor.saving || !canWrite()) return;
  for (const key of unavailableTodayRoomChanges(editor)) editor.changes.delete(key);
  renderTodayRoomBinding();
});
byId('today-room-binding-name').addEventListener('input', () => { if (todayRoomBinding) todayRoomBinding.nameEdited = true; });
byId('today-room-binding-accounts').addEventListener('change', ({target}) => {
  const editor = todayRoomBinding;
  const account = editor?.result?.reply.accounts.find(account => accountKey(account) === target.value);
  if (!account?.selectable || editor.pending || target.disabled) return;
  editor.accountsEdited = true;
  if (target.checked === account.selected) editor.changes.delete(target.value);
  else editor.changes.set(target.value, target.checked);
  renderTodayRoomBinding();
});
byId('today-room-binding-form').addEventListener('submit', saveTodayRoomBinding);
byId('open-mapping').addEventListener('click', () => {
  selectTab('mapping');
  if (draft) byId('anchor-name').focus();
  else if (canWrite()) startDraft(undefined, byId('add-anchor'));
});
byId('retry').addEventListener('click', () => void refresh(true));
byId('load-accounts').addEventListener('click', () => void mutate('accounts', {}));
byId('add-anchor').addEventListener('click', () => { if (canWrite()) startDraft(); });
byId('cancel-editor').addEventListener('click', cancelDraft);
byId('restore-editor').addEventListener('click', restoreDraft);
byId('reload-editor').addEventListener('click', () => { if (canWrite()) startDraft(getAnchor(draft?.id), focusBeforeDraft, true); });
for (const id of ['account-search', 'douyin-search']) {
  byId(id).addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) event.preventDefault();
  });
}
byId('account-search').addEventListener('input', () => {
  draft.accountLimit = pageSize;
  renderMapping();
});
byId('more-binding-accounts').addEventListener('click', () => {
  const options = byId('account-options');
  const seen = new Set([...options.querySelectorAll('input')].map(input => input.value));
  draft.accountLimit += pageSize;
  renderMapping();
  const firstNew = [...options.querySelectorAll('input')].find(input => !input.disabled && !seen.has(input.value));
  (firstNew || (byId('more-binding-accounts').hidden ? byId('account-search') : byId('more-binding-accounts'))).focus();
});
byId('anchor-name').addEventListener('input', () => { if (draft?.uncertainCreate) renderMapping(); });
byId('douyin-search').addEventListener('input', () => {
  draft.douyinLimits.clear();
  renderMapping();
});
byId('douyin-company').addEventListener('change', event => {
  draft.douyinFilter = event.target.value;
  draft.douyinLimits.clear();
  renderMapping();
});
byId('reload-douyin').addEventListener('click', () => {
  if (!canWrite() || !awemeDirectory || awemeDirectory.loading || awemeDirectory.refreshController) return;
  awemeDirectory.retried = false;
  scheduleAwemeDirectory(awemeDirectory);
  renderMapping();
});
byId('refresh-douyin').addEventListener('click', () => void refreshAwemeDirectory());

function chooseDouyinHandle(handle, company) {
  draft.douyinSelection = {handle, company: douyinCompanies.includes(company) ? company : null};
  byId('douyin-handle').value = handle;
  renderMapping();
}

byId('douyin-results').addEventListener('click', event => {
  const button = event.target.closest('[data-action]');
  if (!draft || !button || button.disabled) return;
  const {action, handle, company} = button.dataset;
  if (action === 'pick-douyin') {
    chooseDouyinHandle(handle, company);
    return;
  }
  draft.douyinLimits.set(company, (draft.douyinLimits.get(company) ?? douyinPageSize) + douyinPageSize);
  renderMapping();
});
byId('douyin-handle').addEventListener('input', () => {
  draft.douyinSelection = null;
  renderMapping();
});
byId('douyin-handle-choice').addEventListener('change', event => {
  if (event.target.disabled || !event.target.value) return;
  const {handle, company} = event.target.selectedOptions[0].dataset;
  chooseDouyinHandle(handle, company);
});
byId('mapping-list').addEventListener('click', event => {
  const button = event.target.closest('[data-action]');
  if (!button || !canWrite()) return;
  const anchor = getAnchor(button.dataset.id);
  if (button.dataset.action === 'edit') startDraft(anchor, button);
  if (button.dataset.action === 'goals') showManagedForm(anchor, true);
});
byId('anchor-form').addEventListener('change', event => {
  const input = event.target;
  if (input.name !== 'account' || input.disabled || !draft || !canWrite() || draftStale()) return;
  if (input.checked) {
    const account = directoryAccounts.get(input.value);
    if (account) draft.accounts.set(input.value, {company: account.company, accountId: account.accountId});
  } else {
    draft.accounts.delete(input.value);
  }
  renderMapping();
});
byId('anchor-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!draft || !canWrite() || draftStale() || byId('save-anchor').disabled) return;
  const name = byId('anchor-name').value.trim();
  if (!name) {
    message('editor-error', '请输入主播名称。');
    byId('anchor-name').focus();
    return;
  }
  const handle = byId('douyin-handle').value;
  if (handle && !validDouyinHandle(handle)) {
    message('editor-error', '抖音号最多 128 个字符，请去除空白或不可见字符。');
    byId('douyin-handle').focus();
    return;
  }
  const submitting = draft;
  const {id, revision, accounts} = submitting;
  const payload = {name, accounts: [...accounts.values()]};
  if (handle !== draft.handle) payload.platformAnchorId = handle ? 'aweme:' + handle : null;
  if (id) Object.assign(payload, {id, revision});
  else {
    const signature = createDraftSignature(name, handle);
    if (submitting.signature !== signature) {
      submitting.signature = signature;
      submitting.requestId = crypto.randomUUID();
    }
    payload.requestId = submitting.requestId;
  }
  message('editor-error', '');
  submitting.saving = payload;
  const saved = await mutate('anchor', payload, {
    onReply: () => { submitting.saving = null; },
    onError: (issue, error) => {
      submitting.saving = null;
      if (draft !== submitting) return;
      submitting.uncertainCreate = !id && !error.status;
      message('editor-error', issue);
    }
  });
  if (saved && draft === submitting) {
    closeDraft();
    bindingFeedback('已保存「' + name + '」的主播信息。');
  }
});

byId('connect').addEventListener('click', async () => {
  if (!canWrite()) return;
  const popup = window.open('about:blank', '_blank');
  if (popup) popup.opener = null;
  const ok = await mutate('connect', {}, {onReply: reply => {
    let url;
    try { url = new URL(reply.url); } catch { /* The service must return an absolute login URL. */ }
    if (url?.protocol !== 'https:' || url.username || url.password) {
      message('notice', '连接服务未返回有效登录链接。');
      popup?.close();
      return;
    }
    if (popup && !popup.closed) {
      popup.location.href = url.href;
      return;
    }
    message('notice', '请打开登录页完成 ChatGPT 连接。 ');
    const link = document.createElement('a');
    link.textContent = '打开登录页';
    link.href = url.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    byId('notice').append(link);
  }});
  if (!ok) popup?.close();
});

function currentManagedDraft() {
  const anchor = managedDraft && getAnchor(managedDraft.id);
  if (managedDraft?.settings) return Boolean(anchor?.businessGoals && state.csrf === managedDraft.csrf &&
    anchor.businessGoals.revision === managedDraft.goalsRevision);
  return Boolean(anchor && state.features?.autonomousManagement === true && state.connection?.connected && state.connection.sharing &&
    !state.connection.pending && officialLiveAllowsManagement(anchor) &&
    anchor.activeSession &&
    managedDraft.scope === detailScope(anchor) && managedDraft.version === anchor.ai?.version);
}

function readFen(id) {
  const value = byId(id).value;
  if (!/^\d{1,14}(\.\d{1,2})?$/.test(value)) return null;
  const [yuan, fraction = ''] = value.split('.');
  const amount = Number(yuan + fraction.padEnd(2, '0'));
  return validCount(amount) && amount > 0 ? amount : null;
}

byId('cancel-end').addEventListener('click', () => byId('end-dialog').close());
byId('end-dialog').addEventListener('close', () => { endDraft = null; });
byId('end-form').addEventListener('submit', async event => {
  event.preventDefault();
  const anchor = endDraft && getAnchor(endDraft.id);
  if (!canWrite()) return;
  if (!anchor || endDraft.scope !== detailScope(anchor)) return message('end-error', '场次或授权已变化，请重新打开。');
  const endedAt = Date.parse(byId('end-at').value + '+08:00');
  if (!Number.isSafeInteger(endedAt) || endedAt < anchor.activeSession.startedAt || endedAt > Date.now()) {
    return message('end-error', '下播时间须在本场开播与现在之间。');
  }
  const sent = await mutate('end', {id: anchor.id, revision: anchor.revision, sessionId: sessionId(anchor), endedAt},
    {onError: issue => message('end-error', issue)});
  if (sent) byId('end-dialog').close();
});

function showManagedForm(anchor, settings = false) {
  if (settings ? !state.features?.managedPolicy || !anchor.businessGoals :
    state.features?.autonomousManagement !== true || !anchor.activeSession || !officialLiveAllowsManagement(anchor)) return;
  managedDraft = {id: anchor.id, scope: detailScope(anchor), version: anchor.ai?.version, csrf: state.csrf,
    goalsRevision: anchor.businessGoals?.revision, settings};
  byId('managed-form').reset();
  byId('managed-title').textContent = settings ? '主播经营目标' : '本场托管条件';
  byId('apply-managed').textContent = settings ? '保存经营目标' : '开始本场托管';
  byId('managed-account-field').hidden = byId('managed-order-field').hidden = settings;
  byId('managed-alert-field').hidden = !settings;
  const accountSelect = byId('managed-ad-account');
  accountSelect.disabled = byId('managed-orders').disabled = settings;
  byId('managed-alert').disabled = !settings;
  accountSelect.required = byId('managed-target').required = byId('managed-orders').required = !settings;
  if (!settings) {
    const accounts = anchor.accounts.filter(accountFor);
    paint(accountSelect, '<option value="">请选择一个广告户</option>' + accounts.map(row =>
      `<option value="${escape(accountKey(row))}">${text(accountLabel(row))}</option>`).join(''));
    accountSelect.value = accounts.length === 1 ? accountKey(accounts[0]) : '';
  }
  for (const [key, id] of [['targetCostFen', 'managed-target'], ['spendAlertFen', 'managed-alert']]) {
    const value = anchor.businessGoals?.[key];
    if (validCount(value)) byId(id).value = String(BigInt(value) / 100n) + '.' + String(value % 100).padStart(2, '0');
  }
  byId('managed-scope').textContent = settings ? cleanText(anchor.name) :
    cleanText(anchor.name) + ' · 开播 ' + time(anchor.activeSession.startedAt);
  byId('managed-help').textContent = settings ? '按主播保存，留空可清除。本场托管沿用已确认的目标。' :
    'AI 将按这两个目标，自主决定所选户在智擎版和标准版的广告启停及新建。出单量按企业乙订单接口归属该主播本场的支付实单计算。';
  message('managed-error', '');
  byId('apply-managed').disabled = !currentManagedDraft();
  byId('cancel-managed').disabled = false;
  byId('managed-dialog').showModal();
}

byId('cancel-managed').addEventListener('click', () => byId('managed-dialog').close());
byId('managed-dialog').addEventListener('cancel', event => { if (busy) event.preventDefault(); });
byId('managed-dialog').addEventListener('close', () => { managedDraft = null; });
byId('managed-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!canWrite() || !currentManagedDraft()) return;
  const {settings, id, goalsRevision, version} = managedDraft;
  const anchor = getAnchor(id);
  const targetCostFen = readFen('managed-target');
  if (targetCostFen === null && (byId('managed-target').value || !settings)) {
    return message('managed-error', '目标实单成本须大于零，最多两位小数。');
  }
  let payload;
  if (settings) {
    const spendAlertFen = readFen('managed-alert');
    if (spendAlertFen === null && byId('managed-alert').value) return message('managed-error', '消耗警戒线须大于零，最多两位小数。');
    payload = {id, revision: goalsRevision, targetCostFen, spendAlertFen};
  } else {
    const selected = anchor.accounts.find(row => accountKey(row) === byId('managed-ad-account').value && accountFor(row));
    if (!selected) return message('managed-error', '请选择本场已绑定并授权的广告户。');
    const targetOrderCount = byId('managed-orders').valueAsNumber;
    if (!/^\d+$/.test(byId('managed-orders').value) || !Number.isSafeInteger(targetOrderCount) || targetOrderCount < 1) {
      return message('managed-error', '目标出单量须为正整数。');
    }
    const {company, accountId} = selected;
    payload = {id, revision: anchor.revision, sessionId: sessionId(anchor), mode: 'managed', modeVersion: version,
      managedPolicy: {strategy: 'autonomous', company, accountId, targetCostFen, targetOrderCount}};
  }
  const sent = await mutate(settings ? 'anchor-goals' : 'mode', payload, {onError: issue => message('managed-error', issue)});
  if (sent) {
    byId('managed-dialog').close();
    if (settings) message('notice', '已保存' + cleanText(anchor.name) + '的常用经营目标。');
  }
});

byId('cancel-learning').addEventListener('click', closeLearningEditor);
byId('learning-dialog').addEventListener('cancel', event => {
  event.preventDefault();
  if (!learningDraft?.saving) closeLearningEditor();
});
byId('learning-rebase').addEventListener('click', () => {
  const draft = learningDraft;
  if (!draft?.conflict || draft.saving || !canWrite()) return;
  const view = views.get(draft.anchorId);
  const panel = currentLearningPanel(getAnchor(draft.anchorId), view);
  const current = panel?.data?.cards.find(card => card.id === draft.card.id);
  if (panel !== draft.panel || !current || panel.controller) return;
  draft.card = current;
  draft.conflict = false;
  draft.error = '';
  renderLearningEditor();
  byId('learning-text').focus();
});
byId('learning-form').addEventListener('submit', event => {
  event.preventDefault();
  const draft = learningDraft;
  if (!draft || !canWrite() || byId('save-learning').disabled) return;
  const anchor = getAnchor(draft.anchorId);
  const view = views.get(draft.anchorId);
  const panel = currentLearningPanel(anchor, view);
  if (panel !== draft.panel || panel.saving || panel.controller || !panel.data) return;
  const copy = byId('learning-text').value.trim();
  if (!copy) {
    draft.error = '请输入经验内容。';
    renderLearningEditor();
    byId('learning-text').focus();
    return;
  }
  const card = draft.card;
  const input = {id: draft.id, baseVersion: card?.version ?? 0, text: copy, active: card?.active ?? true};
  void saveLearning(anchor, view, panel, input, draft);
});

byId('anchor-rows').addEventListener('click', event => {
  const id = event.target.closest('[data-anchor]')?.dataset.anchor;
  const anchor = getAnchor(id);
  const view = views.get(id);
  if (!anchor || !view) return;
  const summary = event.target.closest('[data-section]');
  if (summary) {
    event.preventDefault();
    if (view.sections.delete(summary.dataset.section)) {
      if (summary.dataset.section === 'history') cancelHistoryReads(view);
      if (summary.dataset.section === 'managed-learning') clearLearning(view);
      cancelSessionReads(view, summary.dataset.section);
    }
    else {
      view.sections.add(summary.dataset.section);
      if (summary.dataset.section === 'ad-creation' && view.detail) view.detail.version = null;
    }
    render();
    return;
  }
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const actionName = button.dataset.action;
  const target = {id, revision: anchor.revision};
  switch (actionName) {
    case 'confirm-room': {
      if (!canWrite() || anchor.platformAnchorId || anchor.activeSession?.startSource !== 'spend' ||
          view.detail?.scope !== detailScope(anchor)) break;
      const monitor = view.detail.cached?.liveRoomMonitor;
      const room = items(monitor?.roomChoices).find(entry => entry.roomId === button.dataset.roomId);
      const scope = button.dataset.roomScope;
      if (!room || monitor.observedAt !== anchor.liveRoomMonitor?.observedAt || !['session', 'anchor'].includes(scope)) break;
      const future = scope === 'anchor' ? '后续场次也按该抖音号识别。' : '此次仅关联当前场次。';
      const copy = `确认「${cleanText(anchor.name)}」本场对应抖音号 ${cleanText(room.handle)}、房间 ${cleanText(room.roomId)} 吗？\n` +
        `本场将按北京时间 ${time(room.startedAt)} 起算。${future}`;
      if (window.confirm(copy)) void mutate('confirm-room', {...target, sessionId: sessionId(anchor),
        platformAnchorId: 'aweme:' + room.handle, roomId: room.roomId, scope});
      break;
    }
    case 'ad-open':
      if (!state.features?.closedAdCreation) break;
      view.open = true;
      view.sections.add('ad-creation');
      if (view.detail) view.detail.version = null;
      render();
      view.body.querySelector('[data-section="ad-creation"]')?.focus();
      break;
    case 'ad-templates':
    case 'ad-create':
    case 'ad-stage':
    case 'ad-reconcile':
    case 'ad-cleanup':
      void submitAdPanel(anchor, view, button);
      break;
    case 'learning-refresh':
    case 'learning-more': {
      const panel = currentLearningPanel(anchor, view);
      const earlier = actionName === 'learning-more';
      const before = earlier && panel?.data?.nextBefore;
      if (panel && (!earlier || typeof before === 'string' && before)) {
        panel.notice = '';
        void readLearning(anchor, view, panel, before);
        render();
      }
      break;
    }
    case 'learning-new':
    case 'learning-edit':
    case 'learning-toggle': {
      const panel = currentLearningPanel(anchor, view);
      if (!panel?.data || !canWrite() || panel.controller || panel.saving) break;
      const card = panel.data.cards.find(row => row.id === button.dataset.learningCard);
      if (actionName === 'learning-new' || actionName === 'learning-edit' && card) openLearningEditor(anchor, panel, card, button);
      else if (actionName === 'learning-toggle' && card) void saveLearning(anchor, view, panel,
        {id: card.id, baseVersion: card.version, text: card.text, active: !card.active});
      break;
    }
    case 'goals':
      showManagedForm(anchor, true);
      break;
    case 'detail':
      view.open = !view.open;
      if (!view.open) {
        clearDetails(view);
        paint(view.body, '');
      } else if (view.sections.has('history') && !busy) void refresh(true);
      render();
      break;
    case 'more': {
      const key = button.dataset.more;
      view.limits.set(key, (view.limits.get(key) || pageSize) + pageSize);
      render();
      break;
    }
    case 'retry-detail':
      view.detail?.controller.abort();
      view.detail = null;
      render();
      break;
    case 'retry-session':
      view.sessions.get(button.dataset.session)?.controller.abort();
      view.sessions.delete(button.dataset.session);
      render();
      break;
    case 'more-history':
      loadHistory(anchor, view, button.dataset.before);
      break;
    case 'collect':
      void mutate('collect', {id});
      break;
    case 'start':
      void mutate('start', target);
      break;
    case 'end':
      void mutate('end', {...target, sessionId: sessionId(anchor)});
      break;
    case 'end-at':
      if (!anchor.activeSession) break;
      endDraft = {id, scope: detailScope(anchor)};
      byId('end-scope').textContent = cleanText(anchor.name) + ' · 本场开播 ' + time(anchor.activeSession.startedAt);
      byId('end-at').value = '';
      message('end-error', '');
      byId('end-dialog').showModal();
      break;
    case 'first-day-spend':
      if (anchor.activeSession?.canConfirmFirstDaySpend && !anchor.activeSession.firstDaySpendConfirmed &&
          window.confirm(`本次只核对开场绑定户。\n确认「${cleanText(anchor.name)}」本场是 ${calendar.format(anchor.activeSession.startedAt)} 的首场，且所有绑定广告户当日的消耗都属于本场吗？\n确认后，开场绑定户可补入开播当天的 API 日报累计，包含绑定前已发生的消耗。场内新增户只计加入后的增量。`)) {
        void mutate('first-day-spend', {...target, sessionId: sessionId(anchor)});
      }
      break;
    case 'mode': {
      if (button.dataset.mode === 'managed') { showManagedForm(anchor); break; }
      const modeVersion = anchor.ai?.version;
      void mutate('mode', {...target, sessionId: sessionId(anchor), mode: button.dataset.mode, modeVersion});
      break;
    }
  }
});

byId('anchor-rows').addEventListener('change', event => {
  const select = event.target;
  const field = select.dataset.adSelect;
  const learning = Object.hasOwn(select.dataset, 'learningAccount');
  if ((!field && !learning) || busy) return;
  const id = select.closest('[data-anchor]')?.dataset.anchor;
  const view = views.get(id);
  if (!view) return;
  if (learning) {
    const anchor = getAnchor(id);
    if (!anchor || view.learning?.saving || !learningAccounts(anchor, view).some(row => accountKey(row) === select.value)) return;
    view.learningAccount = select.value;
    render();
    return;
  }
  if (field === 'scope') {
    view.adScope = select.value;
    view.adTemplate = null;
    view.adTemplateRead = null;
    view.adError = '';
  } else if (field === 'template') view.adTemplate = select.value;
  render();
});

const commandDialog = byId('command-dialog');
const commandQuery = byId('command-query');
const commandList = byId('command-options');
let commandOrigin, commands = [], selectedCommand;
const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K';
byId('command-shortcut').textContent = shortcut;
byId('open-commands').title = '搜索工作台指令（' + shortcut + '）';

function commandMatches() {
  const words = commandQuery.value.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  const matches = value => words.every(word => cleanText(value).toLowerCase().includes(word));
  const results = [];
  function add(key, label, hint, keywords, run) {
    if (matches([label, hint, keywords].join(' '))) results.push({key, label, hint, run});
  }
  for (const button of tabButtons) {
    const id = button.getAttribute('aria-controls');
    add('tab-' + id, '查看' + button.textContent, id === tab ? '当前视图' : '切换视图',
      id === 'mapping' ? '管理主播 绑定广告户' : id === 'board' ? '成本 订单 投放' : '在播 下播 直播间',
      () => selectTab(id));
  }
  if (!busy && (draft || canWrite())) {
    add('editor', draft ? '继续编辑主播' : '添加主播', draft ? '返回当前草稿' : '填写名称并绑定广告户',
      '新增 登记 绑定', () => {
        selectTab('mapping');
        if (draft) byId('anchor-name').focus();
        else if (canWrite()) byId('add-anchor').click();
      });
  }
  for (const anchor of items(state?.anchors)) {
    const accounts = items(anchor.accounts).map(target => cleanText(accountLabel(target)));
    const matched = words.length && accounts.find(label => words.some(word => label.toLowerCase().includes(word)));
    const hint = matched || (anchor.activeSession ? '本场进行中' : '主播明细') + ' · ' + accounts.length + ' 个广告户';
    add(keyOf('anchor', anchor.id), '查看 ' + cleanText(anchor.name), hint,
      ['主播明细', boundDouyinHandle(anchor.platformAnchorId), ...accounts].join(' '), () => {
        selectTab('board');
        revealBoardAnchor(anchor.id);
      });
  }
  return results;
}

function highlightCommand(index, scroll = false) {
  const option = commandList.children[index];
  const previous = commandList.querySelector('[aria-selected="true"]');
  if (previous && previous !== option) previous.setAttribute('aria-selected', 'false');
  selectedCommand = commands[index]?.key;
  if (!option) {
    commandQuery.removeAttribute('aria-activedescendant');
    return;
  }
  if (previous !== option) option.setAttribute('aria-selected', 'true');
  if (commandQuery.getAttribute('aria-activedescendant') !== option.id) commandQuery.setAttribute('aria-activedescendant', option.id);
  if (scroll) option.scrollIntoView({block: 'nearest'});
}

function renderCommands(reset = false) {
  commands = commandMatches();
  paint(commandList, commands.map(({label, hint}, index) =>
    `<div class="command-option" role="option" id="command-option-${index}" data-index="${index}" aria-selected="false"><strong>${text(label)}</strong><small>${text(hint)}</small></div>`
  ).join(''));
  byId('command-empty').hidden = commands.length > 0;
  highlightCommand(reset ? 0 : commands.findIndex(item => item.key === selectedCommand));
  if (reset) commandList.scrollTop = 0;
}

function openCommands() {
  if (document.querySelector('dialog[open]')) return;
  commandOrigin = document.activeElement;
  commandQuery.value = '';
  commandDialog.showModal();
  renderCommands(true);
  commandQuery.focus();
}

function dismissCommands() {
  commandDialog.close();
  (commandOrigin?.isConnected && !commandOrigin.disabled ? commandOrigin : byId('open-commands')).focus({preventScroll: true});
}

function runCommand(index) {
  const command = commands[index];
  if (!command) return;
  commandDialog.close();
  command.run();
}

byId('open-commands').addEventListener('click', openCommands);
byId('close-commands').addEventListener('click', dismissCommands);
commandDialog.addEventListener('cancel', event => {
  event.preventDefault();
  dismissCommands();
});
commandDialog.addEventListener('close', () => {
  if (commandDialog.open) return;
  commands = [];
  commandOrigin = null;
  paint(commandList, '');
});
document.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey ||
      !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
  if (document.querySelector('dialog[open]') && !commandDialog.open) return;
  event.preventDefault();
  if (commandDialog.open) dismissCommands();
  else openCommands();
});
commandQuery.addEventListener('input', () => renderCommands(true));
commandQuery.addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229) return;
  const index = commands.findIndex(item => item.key === selectedCommand);
  if (event.key === 'Enter') {
    event.preventDefault();
    runCommand(index);
  } else if (['ArrowDown', 'ArrowUp'].includes(event.key) && commands.length) {
    event.preventDefault();
    const next = event.key === 'ArrowDown' ? (index + 1) % commands.length :
      (index <= 0 ? commands.length : index) - 1;
    highlightCommand(next, true);
  }
});
commandList.addEventListener('click', event => {
  const option = event.target.closest('[role="option"]');
  if (option) runCommand(Number(option.dataset.index));
});

function openTodayRoomsFromHash() {
  if (location.hash === '#today-live-rooms' && tab !== 'today-live-rooms') selectTab('today-live-rooms');
}
window.addEventListener('hashchange', openTodayRoomsFromHash);
openTodayRoomsFromHash();
void refresh();
setInterval(refresh, 3000);
setInterval(refreshTodayRooms, 3000);
