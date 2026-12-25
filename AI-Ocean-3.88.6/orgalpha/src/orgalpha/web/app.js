import {renderInsights, observationFor, roomDuration, roomMoney, orderReading, orderProgress, renderLiveSummary,
  openRoomAnalysis, refreshRoomAnalysis, analysisSummary, renderAdvice, readGoal, decimal, validPersonalResult} from './insights.js';
import {connectClock, syncArchive} from './archive.js';
import {approvalReceipt, createStrategyView} from './strategy.js';
import {separateSpend} from './desk.js';
import {controlSampleTimes} from '../directory-coverage.mjs';
import {accountFunding, createDesk, decisionProgress, fundingText, managedReadiness, sharedAccounts} from './desk.js';
import {controlTimes, editionDailySpend} from '../directory-coverage.mjs';

const byId = id => document.getElementById(id);
const tabs = [...document.querySelectorAll('[data-tab]')];
const statusButtons = byId('room-status').querySelectorAll('button');
const zone = {timeZone: 'Asia/Shanghai'};
const dayFormat = new Intl.DateTimeFormat('sv-SE', {...zone, year: 'numeric', month: '2-digit', day: '2-digit'});
const clockFormat = new Intl.DateTimeFormat('zh-CN', {...zone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'});
const currency = new Intl.NumberFormat('zh-CN', {style: 'currency', currency: 'CNY', currencyDisplay: 'narrowSymbol'});
const number = new Intl.NumberFormat('zh-CN');
const missing = '未记录';
const normalTimeout = 20_000;
const managedStartTimeout = 60_000;
const sessionInterval = 10_000;
const stateInterval = 10_000;
const roomStatuses = new Map([
  ['LIVING', ['在播', 'tag-live']], ['PAUSE', ['暂停', 'tag-warn']],
  ['PREPARING', ['准备中', 'tag-info']], ['END', ['已下播', '']],
]);
const roomRank = [...roomStatuses.keys()];
const editions = new Map([['standard', '智擎项目'], ['marketing', '标准版单元'], ['task', '定向溢价任务']]);

const view = {
  snapshot: null, stateScope: null, connection: 'loading', connectionError: '', offlineRoom: null, denied: false, rooms: 'all', roomId: null,
  scope: 'room', tab: 'accounts', accountId: null, accountScope: null,
  monitored: new Map(), watchDraft: new Set(), watchBase: null, watchBusy: false, watchError: '',
  refreshBusy: false, preview: null, gpt: null, gptError: '', gptBusy: false,
  loginUrl: null, analysis: null, roomGoal: null, confirmedGoal: null, sessionsAt: null,
  inspection: null, operation: null, singleReview: null, history: null, managed: null, sessions: [],
};
const regions = new WeakMap();
let stateRead, stateTimer, gptRead, gptTimer, operationTimer;
let stateRetry = 0;
let workbench, loadingWorkbench = false, lastSnapshotAt = null;
let creation, loadingCreation = false;
let learning, loadingLearning = false;
const modes = {supported: false, scope: new Map(), active: null, preferences: new Map(), read: null, error: '', stopping: null};
const live = {activity: false, activityRoom: null, desk: false, identity: null, previous: null, hadAccounts: false, visible: [], origin: null, top: 0, status: null};
const detailView = {scope: null, expanded: false, review: false, allAccounts: false};
const pageClock = connectClock(() => {
  if (view.snapshot) renderWorkspace();
});
const businessNow = pageClock.now;

const isId = value => typeof value === 'string' && /^\d{1,64}$/u.test(value);
const list = value => Array.isArray(value) ? value : [];
const knownTime = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
const day = value => knownTime(value) ? dayFormat.format(value) : null;
const clock = value => knownTime(value) ? clockFormat.format(value) : null;
const timestamp = value => knownTime(value) ? `${day(value)} ${clock(value)}` : null;
const amount = value => value < 0 && Number.isSafeInteger(value) ? currency.format(value / 100) : roomMoney(value);
const count = value => Number.isSafeInteger(value) ? number.format(value) : null;
const searchText = value => String(value ?? '').trim().toLowerCase().replace(/^@/u, '');
const accounts = () => list(view.snapshot?.accounts);
const rooms = () => list(view.snapshot?.rooms);
const monitoredRoom = room => view.snapshot?.monitoredAwemes === undefined || view.monitored.has(room.awemeId);
const watchedIds = () => new Set(list(view.snapshot?.watchAwemeIds).filter(id => view.monitored.has(id)));
const currentRoom = () => rooms().find(room => room.roomId === view.roomId);
const anchorName = room => typeof room?.anchorName === 'string' ? room.anchorName.trim() : '';
function roomTitle(room, compact) {
  const anchor = anchorName(room);
  if (!anchor || !room?.name || room.name === anchor) return anchor || room?.name || '主播未记录';
  return compact ? `${anchor} · ${room.name}` : `${anchor} · 抖音昵称 ${room.name}`;
}
const isDemo = () => view.snapshot?.demo === true || view.gpt?.demo === true;
const managedOnly = () => view.snapshot?.health?.managedOnly === true;
const isOnline = () => view.connection === 'online';
const directoryReady = () => isOnline() && view.snapshot?.health?.directoryReady !== false;
const collectsAds = account => account.collectionStatus === undefined || account.collectionStatus === 'live';

function stateScope() {
  if (view.history && controlIds().includes(view.history.accountId)) return view.history.accountId;
  if (!live.desk) return 'summary';
  if (view.tab === 'accounts' || !isId(view.accountId)) return 'summary';
  const account = accounts().find(row => row.accountId === view.accountId);
  return account && collectsAds(account) ? account.accountId : 'summary';
}

function element(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

function button(text, className, handler) {
  const node = element('button', className, text);
  node.type = 'button';
  node.addEventListener('click', handler);
  return node;
}

function updateRegion(id, key, build, anchorFor) {
  const region = byId(id);
  if (regions.has(region) && regions.get(region) === key) return;
  regions.set(region, key);
  const focusKey = region.contains(document.activeElement) && document.activeElement.dataset.focusKey;
  const {scrollLeft, scrollTop} = region;
  const anchor = anchorFor?.(region);
  region.replaceChildren(...build());
  if (focusKey) {
    const replacement = [...region.querySelectorAll('[data-focus-key]')].find(node => node.dataset.focusKey === focusKey);
    replacement?.focus({preventScroll: true});
  }
  const row = anchor && region.querySelector(anchor.selector);
  region.scrollLeft = scrollLeft;
  region.scrollTop = scrollTop + (row ? row.offsetTop - anchor.top : 0);
}

function showMessage(id, text, tone) {
  const node = byId(id);
  if (node.textContent !== text) node.textContent = text;
  node.hidden = !text;
  node.dataset.tone = tone;
}

function announce(text, tone) {
  showMessage('operation-status', text, tone);
  clearTimeout(operationTimer);
  operationTimer = setTimeout(() => showMessage('operation-status', '', ''), 9000);
}

function tag(text, tone) {
  return element('span', tone ? `tag ${tone}` : 'tag', text);
}

function linkAccounts(room) {
  const linked = new Set(list(room?.accountIds));
  return accounts().filter(account => linked.has(account.accountId));
}

function scopedAccounts(room) {
  return view.scope === 'room' && room ? linkAccounts(room) : accounts();
}

function matchAccount(account, query) {
  if (isId(query)) return account.accountId === query || list(account.awemes).some(aweme => aweme.awemeId === query);
  return searchText(account.accountId) === query || searchText(account.name).includes(query) ||
    list(account.awemes).some(aweme => matchHandle(aweme.awemeId, query) || searchText(aweme.name).includes(query) ||
      searchText(aweme.anchorName).includes(query));
}

function matchHandle(value, query) {
  const handle = searchText(value);
  return isId(query) ? handle === query : handle.includes(query);
}

function matchRoom(room, query, accountIndex) {
  if (!query) return true;
  if (isId(query)) return [room.awemeId, room.anchorId, room.roomId].includes(query) ||
    accountIndex.has(query) && list(room.accountIds).includes(query);
  return searchText(room.anchorName).includes(query) || searchText(room.name).includes(query) || matchHandle(room.awemeId, query) ||
    list(room.accountIds).some(id => searchText(accountIndex.get(id)?.name).includes(query));
}

function sortRooms(a, b) {
  const aRank = roomRank.includes(a.status) ? roomRank.indexOf(a.status) : roomRank.length;
  const bRank = roomRank.includes(b.status) ? roomRank.indexOf(b.status) : roomRank.length;
  return aRank - bRank || (b.startedAt ?? b.observedAt ?? 0) - (a.startedAt ?? a.observedAt ?? 0);
}

const durationRooms = new WeakMap();
let durationTimer;

function refreshRoomDurations() {
  clearTimeout(durationTimer);
  if (!view.snapshot) return;
  const {asOf} = view.snapshot;
  const now = businessNow();
  if (live.desk) {
    renderReadiness(currentRoom(), now);
    refreshDetailAges(byId('detail-panel'), now);
  }
  if (view.singleReview && now >= view.singleReview.until) expireSingleReview();
  const ticking = directoryReady() && !isDemo() && knownTime(asOf) && now >= asOf && now - asOf < 300_000;
  let active = false;
  for (const node of document.querySelectorAll('.room-duration')) {
    const room = durationRooms.get(node);
    const running = ticking && room.status === 'LIVING' && room.startedAt <= asOf;
    const duration = roomDuration(room, running ? now : asOf);
    const value = `开播时长 ${duration ?? '—'}`;
    if (node.textContent !== value) node.textContent = value;
    if (running && duration) active = true;
  }
  if (active) durationTimer = setTimeout(refreshRoomDurations, 1000 - now % 1000);
}

function readingFor(room, linkedCount) {
  if (!directoryReady()) return {source: 'none', scope: 'none', mode: '等待同步',
    label: '暂停核算', coverage: '覆盖待核实', reason: '中心连接或授权目录恢复后更新'};
  return orderReading(room, view.snapshot.asOf, linkedCount);
}

function orderPanel(reading, room, expanded) {
  const windowed = reading.scope === 'window';
  const panel = element('span', 'order-panel');
  const info = element('span', 'order-meta', element('strong', '', reading.mode), element('span', '', reading.coverage));
  if (reading.scope !== 'none') {
    const start = timestamp(reading.from).slice(5);
    const end = day(reading.from) !== day(reading.through) ? timestamp(reading.through).slice(5) : clock(reading.through);
    const period = windowed || expanded ? `${windowed ? '观测' : '核算'} ${start} 至 ${end}` :
      `核算至 ${day(reading.through) === day(view.snapshot.asOf) ? clock(reading.through) : timestamp(reading.through).slice(5)}`;
    info.append(element('span', 'order-period', period));
  } else if (knownTime(room.observedAt)) info.append(element('span', '', '采集 ' + clock(room.observedAt)));
  panel.append(info);
  const targets = orderProgress(reading);
  if (targets.length) {
    const progress = element('span', 'order-progress', ...targets.map(line => element('span', '', line)));
    if (reading.targetCount) {
      const track = element('progress', '');
      track.max = reading.targetCount;
      track.value = reading.count;
      track.setAttribute('aria-label', reading.label + '目标进度');
      progress.append(track);
    }
    panel.append(progress);
  } else if (expanded && reading.scope === 'room') {
    panel.append(element('span', 'order-goal-empty', '当前口径未设置目标'));
  }
  if (reading.reason) panel.append(element('span', 'order-reason', reading.reason));
  return panel;
}

function roomMetric(label, value, numeric, hint) {
  const valueClass = numeric && value !== null ? 'room-metric-value' : 'room-metric-value missing';
  const reading = element('span', valueClass, value ?? missing);
  if (hint) reading.title = hint;
  return element('span', 'room-metric', element('span', 'room-metric-label', label), reading);
}

function enterDesk(roomId, origin) {
  const matches = rooms().filter(row => row.roomId === roomId);
  if (roomId && (matches.length !== 1 || !monitoredRoom(matches[0]))) {
    byId('desk-switch').value = view.roomId ?? '';
    announce('场次信息已变化，请刷新后重新选择。', 'bad');
    return;
  }
  const [room] = matches;
  if (view.roomGoal && view.roomGoal.roomId !== roomId) closeRoomGoal();
  if (!live.desk) {
    live.top = window.scrollY;
    live.origin = origin;
    live.visible = [];
    byId('open-desk').removeAttribute('title');
    updateRegion('room-grid', null, () => []);
  }
  live.desk = true;
  view.offlineRoom = null;
  live.identity = analysisKey(room, []);
  view.roomId = room?.roomId ?? null;
  view.scope = room ? 'room' : 'all';
  view.accountId = null;
  byId('live-overview').hidden = true;
  byId('live-desk').hidden = false;
  renderWorkspace();
  if (roomMode(view.roomId) === 'unknown') void syncModes('refresh');
  tabScroll();
  window.scrollTo(0, 0);
  if (origin) byId('desk-title').focus({preventScroll: true});
}

function exitDesk() {
  live.desk = false;
  view.offlineRoom = null;
  stopEditionReads();
  live.identity = null;
  live.activityRoom = null;
  if (view.snapshot) delete view.snapshot.deskActivity;
  desk.show(null);
  live.hadAccounts = false;
  view.roomId = view.accountId = view.accountScope = null;
  byId('live-desk').hidden = true;
  byId('live-overview').hidden = false;
  byId('account-search').value = '';
  detailView.scope = null;
  for (const id of ['desk-room', 'desk-switch', 'detail-data', 'detail-account', 'table-context', 'project-task-review']) {
    updateRegion(id, null, () => []);
  }
  if (view.roomGoal) closeRoomGoal();
  if (view.managed) closeManaged();
  if (view.operation) closeOperation();
  closeSingleReview();
  if (view.history) closeHistory();
  if (byId('room-stop-dialog').open) byId('room-stop-dialog').close();
  byId('desk-switch').removeAttribute('title');
  byId('detail-account-id').textContent = '';
  selectTab('accounts');
}

function returnToOverview() {
  live.previous = live.identity;
  exitDesk();
  renderWorkspace();
  restoreOverview();
}

function deskEntry() {
  return live.visible.find(room => analysisKey(room, []) === live.previous) ??
    live.visible.find(room => roomMode(room.roomId) === 'managed') ?? live.visible[0];
}

function restoreOverview() {
  if (byId('workspace-live').hidden) return;
  const grid = byId('room-grid');
  window.scrollTo(0, live.top);
  const origin = live.origin === 'open-desk' ? byId('open-desk') :
    grid.querySelector(`[data-focus-key="${live.origin}"]`);
  (origin && !origin.disabled ? origin : byId('rooms-title')).focus({preventScroll: true});
}

function adRoomReading(room) {
  if (!room || room.adEligible !== true || room.reportRegressed || room.adConflict || room.corrected ||
      view.snapshot?.health?.collectorError || view.snapshot?.health?.ordersEnabled !== false || !directoryReady()) return null;
  const reading = readingFor(room, linkAccounts(room).length);
  const now = businessNow();
  if (reading.source !== 'ad' || reading.scope !== 'room' || room.conflict || room.mixed || room.incomplete ||
      room.overlap || room.dataIssue && room.dataIssue !== 'binding' || reading.through > room.observedAt ||
      room.observedAt > view.snapshot.asOf || now - room.observedAt >= 300_000 ||
      !room.endedAt && (now - reading.through >= 300_000 || day(reading.through) !== day(now)) ||
      reading.count && reading.spendFen && reading.costFen === null) return null;
  return reading;
}

function managedReading(room) {
  const reading = adRoomReading(room);
  const now = businessNow();
  return reading && room.status === 'LIVING' && !view.snapshot.health.throttled && !view.snapshot.health.detailTruncated &&
    reading.through === room.observedAt &&
    reading.through > room.startedAt && now - reading.through < 120_000 && now - view.snapshot.asOf < 120_000;
}

function roomMode(roomId) {
  if (!roomId || !modes.supported || isDemo()) return;
  if (!directoryReady() || !modes.active || !modes.scope.has(roomId) || modes.stopping === roomId) return 'unknown';
  const row = modes.active.get(roomId);
  if (row?.expiresAt && businessNow() >= row.expiresAt) return 'unknown';
  return row?.mode ?? (modes.preferences.get(roomId)?.waiting ? 'waiting' : 'monitor');
}

function roomPreference(room) {
  const saved = modes.preferences.get(room?.roomId);
  if (!saved || !modes.supported || isDemo() || saved.startedAt !== room.startedAt || !idList(room.accountIds) ||
      !saved.accountIds.every(id => room.accountIds.includes(id)) ||
      saved.mode === 'managed' && saved.scope === 'room' && saved.accountIds.length !== room.accountIds.length) return;
  const {health, controlAccountIds} = view.snapshot;
  if (saved.source === 'creation' && !saved.accountIds.every(id => list(controlAccountIds).includes(id))) return;
  if (saved.source === 'managed' && !saved.accountIds.every(id =>
    list(health.managedAuthorizations ?? health.managedAccountIds).includes(id))) return;
  return saved;
}

function preferenceLabel(saved) {
  if (saved.mode === 'analysis') return '定期分析';
  if (saved.source === 'creation') return '模板新建托管';
  return saved.scope === 'single' ? '单户托管' : '整场托管';
}

function roomModeTag(room) {
  const mode = isDemo() ? 'monitor' : roomMode(room.roomId);
  if (mode === 'waiting') return ['托管待恢复', 'tag-warn'];
  if (mode === 'managed' || mode === 'analysis') {
    const job = modes.active.get(room.roomId);
    if (job.waiting || currentSession(job, businessNow())?.waiting) return [mode === 'analysis' ? '分析待恢复' : '托管待恢复', 'tag-warn'];
    return mode === 'analysis' ? ['分析中', 'tag-info'] : ['托管中', 'tag-live'];
  }
  const saved = roomPreference(room);
  const label = saved && preferenceLabel(saved) + (mode === 'monitor' && room.status === 'LIVING' ? '待确认' : '已保留');
  if (mode === 'unknown') return ['模式待核实', 'tag-warn', label];
  return [mode === 'monitor' ? '监控' : '只读', '', label];
}

function currentSession(job, now) {
  if (job?.source !== 'managed' || !positive(view.sessionsAt) || now < view.sessionsAt ||
      now - view.sessionsAt >= sessionInterval + normalTimeout) return;
  return view.sessions.find(item => item.roomId === job.roomId && item.runId === job.runId && item.state === 'running' &&
    sameAccounts(sessionAccounts(item), job.accountIds) && item.expiresAt === job.expiresAt);
}

function sessionDeadlines(job, session, now) {
  const {runId, roomId, expiresAt} = job;
  const ids = job.accountIds ?? [job.accountId];
  const times = [];
  const add = (label, at) => {
    if (positive(at) && knownTime(at)) times.push({label, at});
  };
  add(runId ? '整场托管' : '单户托管', expiresAt);
  add('中心租约', session?.leaseUntil);
  const growth = session?.growth;
  if (growth) add('放量', Math.min(growth.expiresAt, growth.plannedEndAt ?? Infinity));
  const grants = ids.map(id => workbench?.protectedObjects?.(id));
  const active = grants.flatMap(list).filter(row => row.roomId === roomId && ['armed', 'checking'].includes(row.status));
  const earliest = key => Math.min(...active.map(row => row[key]).filter(positive));
  add('独立止损触发', earliest('triggerUntil'));
  add('独立止损授权', earliest('expiresAt'));
  times.sort((a, b) => a.at - b.at);
  const details = times.map(({label, at}) => label + (at <= now ? '已到期 ' : '至 ') + timestamp(at));
  if (runId && expiresAt === null) details.push('整场托管至本场下播');
  if (runId && !session?.leaseUntil) details.push('中心租约待核实');
  if (!growth && runId) details.push(session ? '未附加放量授权' : '放量授权待核实');
  if (!active.length || grants.some(rows => !Array.isArray(rows))) {
    details.push(grants.every(Array.isArray) ? '未见有效独立止损授权' : '独立止损状态待核实');
  }
  return details.join(' · ');
}

function renderReadiness(room, now) {
  if (!room || room.status !== 'LIVING' || room.endedAt !== null || !idList(room.accountIds) ||
      !room.accountIds.length || isDemo() || !directoryReady()) return desk.readiness(null, null);
  const {health, asOf} = view.snapshot;
  const midnight = Date.parse(day(now) + 'T00:00:00+08:00');
  const recent = at => fresh(at, now) && at >= midnight && at >= room.startedAt && at <= asOf;
  const controls = new Set(controlIds()), managed = new Set(managedIds());
  const checkingRights = loadingWorkbench || !idList(view.snapshot.controlAccountIds) ||
    health.safetyEnabled && !workbench?.operator;
  const mode = roomMode(room.roomId);
  const job = (mode === 'managed' || mode === 'analysis') && modes.active.get(room.roomId);
  const session = mode === 'managed' && job.accountIds.every(id => managed.has(id)) && sameAccounts(job.accountIds, room.accountIds)
    ? currentSession(job, now) : null;
  const active = new Map();
  for (const [id, other] of modes.active ?? []) {
    if (roomMode(id) === 'managed' && other.accountIds.every(key => controls.has(key))) active.set(id, other);
  }
  const shared = sharedAccounts(room, rooms().filter(monitoredRoom), active);
  const accounts = linkAccounts(room).map(account => {
    const {accountId} = account;
    const collectionOnly = manualSpendLink(account, room);
    const restriction = collectionOnly ? '手动关联，仅采集' : checkingRights ? '' : !controls.has(accountId) ? '只读，无调控权限' :
      !managed.has(accountId) ? '仅手动调控，无托管权限' : '';
    const unverified = !collectionOnly && !verifiedLink(account, room);
    const binding = collectionOnly ? '' : unverified ? '主播归属待核实' :
      !collectsAds(account) ? '未核实本户在播' : '';
    const detail = detailStatus(account);
    const pending = list(account.managedObservations).some(item => item.roomId === room.roomId &&
      item.startedAt === room.startedAt && item.pending);
    const notice = [checkingRights && '权限待核实', binding, detail.notice,
      pending && '原调控回执待核实'].filter(Boolean).join(' · ');
    return {account, collectionOnly, restriction, notice, ownership: unverified || detail.ownership, sharing: shared.get(accountId)};
  });
  const model = view.gptError ? 'GPT 状态读取失败' : !view.gpt || view.gptBusy ? 'GPT 连接待核实' :
    !view.gpt.connected ? view.gpt.shared ? 'GPT 未连接，请在共享登录端连接' : 'GPT 未连接' :
    !roomModel() ? 'GPT 暂无可用模型' : '';
  const collection = !fresh(asOf, now) ? '中心快照需重核' :
    !positive(health.directoryAt) || health.directoryAt > asOf || now - health.directoryAt >= 300_000 ? '授权目录需重核' :
    health.collectorError ? '采集异常' : health.throttled ? '采集限流' : health.detailTruncated ? '明细已截断' : '';
  const cost = room.reportHold ? '本场累计消耗回退，等待复核' : !adRoomReading(room) ? '整场归因付费与同期消耗待核实' :
    !recent(room.orderAnalysis.through) || room.orderAnalysis.through !== room.observedAt ? '付费成本需重核' : '';
  const checks = [checkingRights && '托管权限待核实', collection, cost, model];
  const data = managedReadiness({room, accounts, now, asOf, midnight, checks, mode, job, session, clock});
  desk.readiness(live.identity, data);
}

function syncCreation() {
  creation?.syncCreation({snapshot: view.snapshot, roomId: view.roomId, accountId: view.accountId,
    online: directoryReady(), demo: isDemo(), post, now: businessNow, onModesChange,
    admin: workbench?.admin === true, viewAccountIds: workbench?.operator?.viewIds, controlAccountIds: managedIds()});
}

function roomAccess(room) {
  const {roomId, accountIds} = room;
  const mode = roomMode(roomId);
  const running = mode === 'managed' || mode === 'analysis';
  const active = room.status === 'LIVING' && room.endedAt === null;
  const monitor = businessId(roomId) && !modes.stopping &&
    (running || mode === 'waiting' || mode === 'unknown' && (!!modes.error || !directoryReady()));
  const unavailable = isDemo() ? '离线演示 · 仅展示监控数据' : !directoryReady() ? '中心连接或目录异常，模式待核实' :
    !modes.supported ? '当前客户端未提供场次模式，请升级后重试' :
    mode === 'waiting' ? '托管待恢复，原授权待核实。暂停自动操作，可停止本场托管。' :
    modes.stopping === roomId ? '正在更新本场模式…' : mode === 'unknown' ? (modes.error ? '模式待核实，可停止本场任务' : '正在核实本场模式…') :
    !businessId(roomId) || !accountIds?.length || room.company !== undefined && room.company !== 'orgalpha' ||
    !referenceScope(room, linkAccounts(room)) ? '场次或关联户待核实' : '';
  const inactive = active ? '' : '仅在播场次可启动分析或托管';
  const job = running && modes.active.get(roomId);
  const scope = mode === 'managed' ? job.accountIds : accountIds;
  const controls = new Set(controlIds()), managed = new Set(managedIds());
  const missingData = !active || mode !== 'monitor' ? '' : room.reportHold ? '本场累计消耗回退，复核前无法启动分析或托管' :
    !adRoomReading(room) ? '整场广告归因付费次数或同期消耗待核实' : '';
  const denied = unavailable || (!scope.some(id => controls.has(id)) ? '只读 · 无调控权限' :
    !scope.some(id => managed.has(id)) ? '仅手动调控 · 无托管权限' :
    !scope.every(id => managed.has(id)) ? '本场部分关联户缺少托管权限，无法启动整场托管' :
    missingData);
  const detailOnly = !!missingData && !room.reportHold && view.snapshot?.health?.ordersEnabled === false && !view.snapshot.health.collectorError &&
    !room.adConflict && !room.conflict && !room.mixed && !room.incomplete && !room.overlap && !room.reportRegressed &&
    ['none', 'window'].includes(room.orderAnalysis?.scope) && fresh(room.observedAt, businessNow());
  const analysis = unavailable || inactive || (!detailOnly && missingData) ||
    (mode === 'managed' ? '托管中，请先切回监控再启动分析' : '');
  const manage = denied || inactive || (mode === 'monitor' && !managedReading(room) ? '等待近期整场广告归因数据' : '') || (mode === 'analysis' ? '分析中，请先切回监控再启动托管' : '');
  const history = modes.supported && !!creation && !creation.creationReason(roomId);
  const saved = roomPreference(room);
  const session = job && currentSession(job, businessNow());
  let hint = manage || (managedOnly() ? '管理员 · 仅限按场托管' : '分析仅提供建议，托管可调整本场投放');
  if (job?.mode === 'analysis') {
    const end = job.expiresAt === null ? '本场下播' : ' ' + timestamp(job.expiresAt);
    hint = [`定期分析至${end} · 切回监控可停止`, denied].filter(Boolean).join(' · ');
  } else if (job && !denied) {
    const end = job.source === 'creation' ? '模板新建托管中' : sessionDeadlines(job, session, businessNow());
    hint = [end, session?.message, session && sessionProgress(session),
      '切回监控可停止'].filter(Boolean).join(' · ');
    if (room.reportHold && !session?.reportHold && job.source === 'managed' && job.runId) {
      hint = '本场累计消耗回退，暂缓调控，等待复核 · ' + end + ' · 切回监控可停止';
    }
  }
  if (job?.waiting || session?.waiting) {
    const wait = mode === 'analysis' ? '等待数据恢复，暂停自动分析。' : '等待数据恢复，禁止新增操作。';
    hint = wait + (session?.waiting ? '' : '数据通过核验后，在原授权有效期内自动继续。') + hint;
  } else if (saved && mode === 'monitor') {
    if (!active) hint = inactive;
    else if (saved.source === 'creation') hint = '请核对原新建记录，系统不会重复新建。';
    else if (saved.scope === 'single') hint = '请在投放明细中重新选择广告对象并授权。';
    else if (saved.mode === 'analysis') {
      hint = analysis || '当前仅监控。重新确认后才会开始定期分析。';
      if (detailOnly) hint = '整场广告归因数据待核实，目前只能分析本次。';
    } else hint = manage || '当前仅监控。重新授权后才会启动整场托管。';
  } else if (saved && mode === 'unknown') hint = preferenceLabel(saved) + '选择已保留。' + hint;
  return {mode: isDemo() ? 'monitor' : mode, monitor, analysis, manage, hint, history, saved, detailOnly};
}

function openRoomCreation(roomId) {
  syncCreation();
  creation?.openCreation(roomId);
}

function roomActions(room, access) {
  const {roomId} = room;
  const pending = access.mode === 'monitor' && access.saved;
  const restoreAnalysis = pending?.mode === 'analysis' && !access.detailOnly;
  const restoreManaged = pending?.source === 'managed' && pending.scope === 'room';
  const hint = element('p', 'room-mode-hint', access.hint);
  hint.id = 'room-mode-hint-' + roomId;
  const actions = element('div', 'room-actions');
  actions.setAttribute('role', 'group');
  actions.setAttribute('aria-label', `${roomTitle(room)} · 房间 ${roomId} 的本场模式`);
  const choices = element('div', 'room-modes');
  function action(name, label, disabled, title, open) {
    const node = Object.assign(element('input', ''), {type: 'button', value: label, disabled: !!disabled, title});
    node.dataset.focusKey = roomId + '/' + name;
    node.setAttribute('aria-describedby', hint.id);
    if (name === 'history') node.dataset.roomCreationHistory = roomId;
    else {
      node.dataset.roomMode = name;
      node.setAttribute('aria-pressed', String(access.mode === name));
    }
    if (name !== 'analysis' || access.mode !== 'analysis') node.setAttribute('aria-haspopup', 'dialog');
    node.addEventListener('click', event => {
      if (node.disabled || !event.isTrusted) return;
      if (live.desk && view.roomId === roomId) open(roomId);
    });
    return node;
  }
  choices.append(
    action('monitor', access.mode === 'waiting' ? '停止托管' : '监控', !access.monitor,
      access.mode === 'monitor' ? '仅采集本场数据' : '停止本场自动任务', openRoomStop),
    action('analysis', restoreAnalysis ? '恢复分析' : '分析', access.analysis, access.analysis || (access.mode === 'analysis' ? '查看本场分析记录' : '开始本场只读分析'),
      id => openRoomGoal(id, 'analysis')),
    action('managed', restoreManaged ? '恢复托管' : pending?.scope === 'single' ? '整场托管' : '托管',
      access.manage, access.manage || (access.mode === 'managed' ? '查看本场托管记录' : '开始整场托管'),
      id => openRoomGoal(id, 'managed')));
  actions.append(choices);
  const caption = element('div', 'room-mode-caption', hint);
  if (access.history) caption.append(action('history', '新建记录', false, '只读查看本场新建记录并复核原请求', openRoomCreation));
  const panel = element('div', 'room-mode-panel', actions);
  if (pending) {
    const forget = button('取消选择', 'text-button', event => {
      if (event.isTrusted && forget.isConnected) openRoomStop(roomId, pending.preferenceId);
    });
    forget.dataset.focusKey = roomId + '/forget';
    forget.setAttribute('aria-haspopup', 'dialog');
    forget.setAttribute('aria-label', '取消已保留的' + preferenceLabel(pending));
    const status = element('strong', '', '已保留' + preferenceLabel(pending) +
      (room.status === 'LIVING' && room.endedAt === null ? ' · 待重新确认' : ' · 当前未运行'));
    status.title = '选择时间 ' + timestamp(pending.selectedAt);
    panel.append(element('div', 'room-mode-preference', status, forget));
  }
  panel.append(caption);
  return panel;
}

function roomCard(room, accountCount, reading, access, rate) {
  const expanded = !!access;
  const [status, tone] = roomStatuses.get(room.status) ?? ['状态未知', ''];
  const start = day(room.startedAt);
  const end = day(room.endedAt) ?? (['LIVING', 'PAUSE'].includes(room.status) ? day(room.observedAt ?? view.snapshot?.asOf) : null);
  const flags = element('span', 'room-flags', tag(status, tone));
  const linked = element('span', '', `${accountCount} 个关联户`);
  if (room.reportHold) flags.append(tag('消耗回退', 'tag-warn'));
  const time = expanded ? timestamp : clock;
  const timing = element('span', 'room-timing', element('span', '', `开播 ${time(room.startedAt) ?? missing}`));
  if (start && end && end > start) timing.append(tag('跨日', 'tag-info'));
  const duration = element('span', 'room-duration');
  durationRooms.set(duration, room);
  timing.append(duration);
  if (room.status === 'END' || knownTime(room.endedAt)) timing.append(element('span', '', `下播 ${time(room.endedAt) ?? missing}`));
  const card = expanded ? element('div', 'room-card') : button('', 'room-card', () => enterDesk(room.roomId, room.roomId));
  const title = element('span', 'room-title', roomTitle(room, !expanded));
  if (!expanded) title.title = roomTitle(room);
  const available = reading.source !== 'none';
  const spend = available ? reading.spendFen : room.sessionSpendFen;
  const spendLabel = available ? '同期消耗' : room.spendComplete ? '场次消耗' : '已知消耗';
  const metric = available ? `${count(reading.count)} ${reading.unit}` : null;
  const cost = available ? roomMoney(reading.costFen) : null;
  const stats = element('span', 'room-stats',
    roomMetric(reading.label, metric, available),
    roomMetric(spendLabel, roomMoney(spend), true, available ? '与核算数量同期的消耗' : '仅供参考，不计算平均成本'),
    roomMetric(available ? `成本（元/${reading.unit}）` : '平均成本', cost, cost !== null));
  card.dataset.source = reading.source;
  card.dataset.scope = reading.scope;
  card.append(element('span', 'room-card-head', title, flags),
    element('span', 'room-identity', element('span', '', `抖音号 ${room.awemeId ?? missing}`), linked),
    timing, stats, orderPanel(reading, room, expanded));
  const item = element('article', 'room-item', card);
  item.dataset.roomId = room.roomId;
  if (access) {
    stats.append(desk.rate(rate));
    item.append(roomActions(room, access));
  } else {
    card.dataset.focusKey = room.roomId;
    const [label, tone, saved] = roomModeTag(room);
    const entry = element('span', 'room-entry', tag(label, tone));
    if (saved) entry.append(element('span', 'room-preference-label', saved));
    entry.append(element('span', 'room-open', '进入工作台 →'));
    card.append(entry);
  }
  return item;
}

function renderRoomEmpty(visible, filtering, watch) {
  byId('room-empty').hidden = visible;
  const show = message => updateRegion('room-empty', message, () => [message]);
  if (visible) return show('');
  if (!view.snapshot) return show(view.connection === 'loading' ? '正在读取直播场次…' : '暂无可用场次数据。');
  if (filtering) return show('没有符合筛选条件的场次。');
  if (view.rooms === 'watched') return show(watch.size ? '关注的抖音号暂无直播场次。' : '请先添加关注的抖音号。');
  const rows = accounts();
  if (!directoryReady()) return show('暂无直播场次。');
  const legacy = view.snapshot.monitoredAwemes === undefined;
  if (legacy && (!rows.length || rows.some(collectsAds))) return show('暂无直播场次。');
  if (legacy ? rows.some(row => row.collectionStatus === 'waiting') : view.monitored.size) {
    return show('监控中的抖音号正在等待开播或核实在播状态。确认在播后自动采集投放数据。');
  }
  if (!workbench?.operator) return show('当前授权范围内暂无监控中的抖音号。');
  if (!workbench.admin) return show('当前授权范围内暂无监控中的抖音号。请联系管理员配置主播。');
  updateRegion('room-empty', 'preferences', () => ['监控清单为空，请在主播配置中添加抖音号。 ',
    button('前往主播配置', 'text-button', () => workbench.openPreferences())]);
}

function renderDesk(all, accountIndex) {
  live.hadAccounts = accountIndex.size > 0;
  const room = currentRoom();
  const picker = byId('desk-switch');
  const choices = all.toSorted(sortRooms).map(row => {
    const status = roomStatuses.get(row.status)?.[0] ?? '状态未知';
    return [row.roomId, `${roomTitle(row)} · ${status} · ${row.roomId}`];
  });
  optionsFor('desk-switch', choices, room ? '' : '全部授权户');
  picker.value = view.roomId ?? '';
  picker.title = picker.selectedOptions[0]?.textContent ?? '';
  picker.disabled = picker.options.length < 2;
  if (!room) {
    desk.show(null);
    const message = accountIndex.size ? '未选择场次，当前显示全部授权户。' : '暂无可用广告户，可在下方查看 GPT 连接状态。';
    updateRegion('desk-room', message, () => [element('p', 'empty', message)]);
    return;
  }
  if (creation === undefined && !loadingCreation) void loadCreation();
  const access = roomAccess(room);
  const linked = linkAccounts(room);
  const count = linked.length;
  const reports = allocationReports(room, linked);
  const current = isDemo() || directoryReady() && (room.status === 'END' || businessNow() - room.observedAt < 300_000);
  const rate = desk.show(room, linked, reports, current, offlineHistory(room));
  const reading = readingFor(room, count);
  updateRegion('desk-room', JSON.stringify([room, count, reading, access, rate]),
    () => [roomCard(room, count, reading, access, rate)]);
}

function renderRooms() {
  const watch = watchedIds();
  const accountIndex = new Map(accounts().map(account => [account.accountId, account]));
  const all = rooms().filter(monitoredRoom);
  const unavailable = live.desk && (view.roomId ? rooms().filter(row => row.roomId === view.roomId).length !== 1 ||
    !monitoredRoom(currentRoom()) || live.identity !== analysisKey(currentRoom(), []) : live.hadAccounts && !accountIndex.size);
  if (unavailable) {
    const message = view.roomId ? '原场次已不可用或身份有变，请从总览重新选择。' : '原广告户已不可用，已返回总览。';
    const pending = view.roomGoal?.controller ? '启动结果待核实，请先查看本场状态，避免重复启动。' :
      view.operation?.submitted && view.operation.busy ? '调控结果待核实，请先查看调控历史，避免重复提交。' : '';
    exitDesk();
    announce(message + pending, 'bad');
  }
  syncCreation();
  showMessage('room-mode-message', modes.error, 'bad');
  if (live.desk) {
    renderDesk(all, accountIndex);
    refreshRoomDurations();
    return;
  }
  const personal = all.filter(room => watch.has(room.awemeId));
  const range = view.rooms === 'watched' ? personal : all;
  const query = searchText(byId('room-search').value);
  const {status} = live;
  for (const button of statusButtons) button.setAttribute('aria-pressed', String(button.value === status));
  const visible = range.filter(room => (!status || room.status === status) &&
    matchRoom(room, query, accountIndex)).sort(sortRooms);
  live.visible = visible;
  const counts = visible.map(room => [...new Set(list(room.accountIds))].filter(id => accountIndex.has(id)).length);
  const readings = visible.map((room, i) => readingFor(room, counts[i]));
  renderLiveSummary(visible, readings, directoryReady());
  byId('open-desk').disabled = !visible.length && !accountIndex.size && (!view.gpt || view.gpt.shared || isDemo());
  byId('open-desk').title = visible.length ? '进入' + roomTitle(deskEntry()) + '的投放工作台' :
    accountIndex.size ? '查看全部授权户' : '查看 GPT 连接状态';
  byId('all-rooms').setAttribute('aria-pressed', String(view.rooms === 'all'));
  byId('watched-rooms').setAttribute('aria-pressed', String(view.rooms === 'watched'));
  byId('all-count').textContent = view.snapshot ? String(all.length) : '';
  byId('watched-count').textContent = view.snapshot ? String(personal.length) : '';
  byId('watched-rooms').title = `已关注 ${watch.size} 个抖音号，共 ${personal.length} 场直播`;
  updateRegion('room-grid', JSON.stringify([visible, counts, readings, isDemo(), visible.map(roomModeTag)]),
    () => visible.map((room, index) => roomCard(room, counts[index], readings[index], null)));
  byId('room-grid').hidden = visible.length === 0;
  refreshRoomDurations();
  renderRoomEmpty(visible.length > 0, query || status, watch);
  if (unavailable) restoreOverview();
}

const fieldLabels = new Map(Object.entries({
  AGE: '年龄', GENDER: '性别', DISTRICT: '地域', MALE: '男性', FEMALE: '女性',
  type: '人群类型', ages: '年龄段', gender: '性别', district: '地区', locationType: '位置类型',
  cities: '城市 ID',
  ADJUSTING: '投放中', UNADJUSTED: '未调整', TERMINAL: '已终止', DELETED: '已删除', DISABLE: '已关闭', ENABLE: '已开启',
  ADJUST_DELETED: '任务已删除', ADJUST_TERMINATED: '任务已终止', DISABLE_BY_QUOTA: '额度限制关闭',
  PROJECT_DELETED: '父项目已删除', PROJECT_TERMINATED: '父项目已终止', PROJECT_COMPLETED: '父项目已完成',
  PROJECT_STATUS_ENABLE: '投放中', PROJECT_STATUS_DISABLE: '已关闭', PROJECT_STATUS_DELETE: '已删除',
  PROMOTION_STATUS_ENABLE: '投放中', PROMOTION_STATUS_DISABLE: '已关闭', PROMOTION_STATUS_DELETED: '已删除',
  BUDGET_MODE_DAY: '日预算', BUDGET_MODE_SET: '指定预算', BUDGET_MODE_TOTAL: '总预算', BUDGET_MODE_INFINITE: '不限预算',
}));

function fieldText(value) {
  if (value == null || value === '') return null;
  if (Array.isArray(value)) return value.map(fieldText).filter(Boolean).join('、') || null;
  if (typeof value === 'object') return Object.entries(value).map(([key, field]) => {
    const formatted = fieldText(field);
    return formatted === null ? null : `${fieldLabels.get(key) ?? key} ${formatted}`;
  }).filter(Boolean).join(' / ') || null;
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'string') {
    const age = /^AGE_(\d+)_(\d+)$/u.exec(value);
    if (age) return `${age[1]}–${age[2]} 岁`;
    const above = /^AGE_(\d+)_ABOVE$/u.exec(value);
    if (above) return `${above[1]} 岁及以上`;
  }
  return fieldLabels.get(value) ?? String(value);
}

function audienceText(audience) {
  if (!audience || typeof audience !== 'object' || Array.isArray(audience)) return fieldText(audience);
  const {type, ages, gender, district, locationType, cities} = audience;
  return fieldText({type, ages, gender, district, locationType, cities});
}

const switchText = value => value === true ? '开启' : value === false ? '关闭' : missing;
const switchStatus = value => value == null ? null : tag(switchText(value), value === true ? 'tag-live' : '');
const idCell = value => value ? element('span', 'entity-id', value) : null;
const entity = (title, id) => element('div', 'entity', element('span', 'entity-name', title ?? '名称未记录'),
  element('span', 'entity-id', id ?? missing));
const column = (label, read, type) => ({label, read, className: type ? `table-${type}` : ''});

function emptyReportAt({costFen, costAt, costQueriedAt}) {
  const asOf = view.snapshot?.asOf;
  if (costFen !== null || costAt !== null || !positive(costQueriedAt) || !knownTime(asOf) ||
      costQueriedAt > asOf || asOf - costQueriedAt >= 300_000 || day(costQueriedAt) !== day(asOf)) return null;
  return costQueriedAt;
}

function reportTime(account) {
  const at = emptyReportAt(account);
  return element('span', 'table-time', at === null ? `日报更新 ${timestamp(account.costAt) ?? missing}` : `查询 ${timestamp(at)}`);
}

const missingDetails = new Map(Object.entries({
  standardList: '智擎项目清单', standardReport: '智擎项目报表',
  marketingList: '标准版单元清单', marketingParents: '标准版项目开关', marketingReport: '标准版单元报表',
  tasksList: '定向溢价任务清单', tasksTools: '定向溢价设置', tasksReport: '定向溢价报表',
  materialsStandard: '智擎版素材', materialsMarketing: '标准版素材',
}));
const detailWarnings = new Map(Object.entries({
  standardOwner: '智擎项目归属待核实', marketingOwner: '标准版单元归属待核实', tasksOwner: '定向溢价归属待核实',
  materialsLimit: '素材采集限流', materialsChanged: '素材总数变化', materialsOrder: '素材排序异常',
  materialsDuplicate: '素材记录重复', materialsMetrics: '素材指标缺失',
  truncated: '明细已截断', invalidTime: '采集时间异常',
}));

function detailStatus(account) {
  const codes = new Set([...list(account.detailIssues), ...list(account.detail?.issues)]);
  const unavailable = [], warnings = new Set();
  for (const code of codes) {
    if (missingDetails.has(code)) unavailable.push(missingDetails.get(code));
    else warnings.add(detailWarnings.get(code) ?? '部分数据待核实');
  }
  const messages = unavailable.length ? [`${unavailable.join('、')}未更新`] : [];
  messages.push(...warnings);
  if (account.analysisCore === true) messages.push('仅供只读分析，暂不可调控');
  const ownership = codes.has('standardOwner') || codes.has('marketingOwner') || codes.has('tasksOwner');
  return {notice: messages.join('，'), ownership};
}

function detailNotice(account) {
  return detailStatus(account).notice;
}

function detailAges(account, asOf, now, midnight, startedAt) {
  const {detail, detailAt, metricsAt, materialsAt = detail?.materialsAt} = account;
  const separate = metricsAt !== undefined || materialsAt !== undefined || detail?.settingsAt !== undefined ||
    account.detailIssues !== undefined || detail?.issues !== undefined;
  const valid = time => Number.isSafeInteger(time) && time > 0 && time <= 8.64e15;
  let blocked = account.stale !== false || account.analysisCore === true || account.detailPartial === true ||
    detail?.partial === true || detail?.truncated === true || !!account.detailIssues?.length || !!detail?.issues?.length ||
    !detail && account.detailOmitted !== true;
  function issue(message) {
    blocked = true;
    return message;
  }
  function sample(label, time, limit, earliest, inconsistent) {
    if (time == null) return issue(label + '缺失');
    if (!valid(time) || !valid(asOf) || time > asOf || asOf > now || inconsistent) return issue(label + '时间待核实');
    if (time < midnight) return issue(label + '已跨日');
    if (time < earliest) return issue(label + '采于开播前');
    const age = Math.floor((now - time) / 1000) + ' 秒前';
    if (now - time >= limit) return issue(label + '已过期（采于 ' + age + '）');
    return label + ' ' + age;
  }
  const parts = separate ? [
    sample('效果', metricsAt, 120_000, startedAt, false),
    sample('配置', detailAt, 120_000, startedAt, detail?.settingsAt !== undefined && detail.settingsAt !== detailAt ||
      valid(metricsAt) && detailAt > metricsAt),
    sample('素材', materialsAt, 300_000, null, detail?.materialsAt !== undefined && detail.materialsAt !== materialsAt ||
      valid(metricsAt) && materialsAt > metricsAt),
  ] : [sample('明细', detailAt, 120_000, startedAt, false), '未提供分项时间'];
  if (blocked) parts.push('暂不可调控');
  return {text: parts.join(' · '), blocked};
}

function detailAgeLine(account) {
  const node = element('div', 'muted');
  node.dataset.detailAge = account.accountId;
  return node;
}

function refreshDetailAges(region, now) {
  const nodes = region.querySelectorAll('[data-detail-age]');
  if (!nodes.length) return;
  const index = new Map(accounts().map(account => [account.accountId, account]));
  const midnight = Date.parse(day(now) + 'T00:00:00+08:00');
  const room = view.scope === 'room' && currentRoom();
  const start = room?.status === 'LIVING' ? room.startedAt : null;
  for (const node of nodes) {
    const account = index.get(node.dataset.detailAge);
    const hidden = !account || !collectsAds(account);
    if (node.hidden !== hidden) node.hidden = hidden;
    if (hidden) continue;
    const {text, blocked} = detailAges(account, view.snapshot.asOf, now, midnight, start);
    if (node.textContent !== text) node.textContent = text;
    const tone = blocked ? 'tag-warn' : 'muted';
    if (node.className !== tone) node.className = tone;
  }
}

function detailTimes({detail, detailAt, metricsAt, materialsAt = detail?.materialsAt}) {
  if (metricsAt === undefined && materialsAt === undefined && detail?.settingsAt === undefined) {
    return element('span', '', `明细更新 ${timestamp(detailAt) ?? missing}`);
  }
  const {settingsAt = detailAt} = detail ?? {};
  const today = day(view.snapshot?.asOf);
  const updated = (label, at) => {
    const value = positive(at) && knownTime(at) ? day(at) === today ? clock(at) : timestamp(at) : missing;
    return element('span', 'table-time', `${label}更新 ${value}`);
  };
  return element('div', 'detail-times', updated('设置', settingsAt), updated('报表', metricsAt), updated('素材', materialsAt));
}

function accountSummary({detail, ...account}) {
  return [account, Boolean(detail), detail?.partial, detail?.settingsAt, detail?.materialsAt, detail?.issues, emptyReportAt(account)];
}

function accountBadges(account) {
  if (account.collectionStatus === 'excluded') return tag('未纳入采集', '');
  if (account.collectionStatus === 'waiting') return tag('等待开播或核实在播状态', 'tag-info');
  const badges = element('div', 'badges');
  if (account.collectionStatus === 'live') badges.append(tag('已核实在播', 'tag-live'));
  const notice = detailNotice(account);
  const partial = account.detailPartial === true || account.detail?.partial === true || !!notice;
  if (account.stale === true && account.costAt != null && account.detailAt != null && !partial) badges.append(tag('数据待核实', 'tag-warn'));
  if (!account.detail && account.detailOmitted !== true) badges.append(tag('明细待采集', ''));
  if (partial) badges.append(tag('部分明细', 'tag-warn'));
  if (emptyReportAt(account) !== null) badges.append(tag('日报无记录', ''));
  else if (account.costFen == null) badges.append(tag('消耗缺失', 'tag-warn'));
  if (notice) badges.append(element('span', 'detail-notice', notice));
  return badges.children.length ? badges : tag('已读取', 'tag-live');
}

function accountName(account, granted) {
  const name = button(account.name ?? '名称未记录', 'text-button entity-name', () => {
    view.accountId = account.accountId;
    setTab('standard');
    byId('detail-account').focus({preventScroll: true});
  });
  name.dataset.focusKey = account.accountId;
  const container = element('div', 'entity', name, element('span', 'entity-id', account.accountId));
  const room = currentRoom();
  if (room && manualSpendLink(account, room)) container.append(' ', tag('手动关联，仅采集', 'tag-warn'));
  else if (granted) container.append(' ', tag(managedOnly() ? '按场托管' : '调控授权', 'tag-info'));
  container.append(detailAgeLine(account));
  return container;
}

let editionCache = new Map(), editionRead;
const editionKeys = new WeakMap(), attemptedEditions = new WeakSet();
const visibleEditions = new Set();
const editionObserver = new IntersectionObserver(entries => {
  for (const {target, isIntersecting} of entries) {
    if (isIntersecting && target.isConnected) visibleEditions.add(target);
    else visibleEditions.delete(target);
  }
  void readVisibleEdition();
}, {root: byId('detail-data')});

function editionKey(account, state) {
  const {accountId, detailAt, metricsAt = detailAt, awemes, detailIssues, detailPartial} = account;
  if (!collectsAds(account) || !knownTime(state.asOf) || !positive(detailAt) || detailAt > metricsAt || !positive(metricsAt) ||
      metricsAt > state.asOf || state.asOf - detailAt >= 300_000 || day(metricsAt) !== day(state.asOf) ||
      detailIssues !== undefined && !Array.isArray(detailIssues) || !list(awemes).length ||
      !awemes.every(row => belongs(row, accountId) && typeof row.awemeId === 'string' && row.awemeId)) return;
  return JSON.stringify([accountId, metricsAt, detailAt, detailPartial ?? account.detail?.partial, detailIssues,
    awemes.map(row => [row.awemeId, row.valid])]);
}

function detailEditions(account) {
  const {detail, awemes, detailIssues, accountId} = account;
  if (!detail || detail.partial !== false && !detail.issues?.length ||
      detail.issues !== undefined && (!Array.isArray(detail.issues) || !detail.issues.every(code => typeof code === 'string')) ||
      JSON.stringify(detail.issues) !== JSON.stringify(detailIssues) ||
      ![detail.marketing, detail.standard].every(rows => Array.isArray(rows) && rows.every(row => belongs(row, accountId)))) return;
  return editionDailySpend(detail, awemes, businessId);
}

function restoreEditions(state) {
  const current = new Map();
  for (const account of state.accounts) {
    if (Array.isArray(account.editionDailySpend)) continue;
    const key = editionKey(account, state);
    if (!key) continue;
    if (account.detail && !state.health?.detailTruncated) current.set(key, detailEditions(account) ?? null);
    else if (editionCache.has(key)) current.set(key, editionCache.get(key));
    if (current.has(key)) account.editionDailySpend = current.get(key);
    else if (account.detailOmitted && positive(account.metricsAt) && Array.isArray(account.detailIssues)) editionKeys.set(account, key);
  }
  editionCache = current;
}

function stopEditionReads() {
  editionObserver.disconnect();
  visibleEditions.clear();
  editionRead?.abort();
}

async function readVisibleEdition() {
  if (editionRead || !directoryReady() || !live.desk || view.tab !== 'accounts' || byId('workspace-live').hidden) return;
  const cells = [...visibleEditions].filter(cell => cell.isConnected);
  const account = accounts().find(row => editionKeys.has(row) && !attemptedEditions.has(row) &&
    cells.some(cell => cell.dataset.editionAccount === row.accountId));
  if (!account) return;
  const {accountId} = account;
  const key = editionKeys.get(account);
  const controller = new AbortController();
  editionRead = controller;
  attemptedEditions.add(account);
  try {
    const state = await read('/api/state', controller.signal, accountId).catch(() => null);
    if (!state || !usableSnapshot(state) || state.health?.directoryReady === false || state.health?.detailTruncated) return;
    const row = state.accounts.find(item => item.accountId === accountId);
    const current = accounts().find(item => item.accountId === accountId);
    if (!row?.detail || editionKey(row, state) !== key || editionKeys.get(current) !== key) return;
    current.editionDailySpend = row.editionDailySpend ?? detailEditions(row) ?? null;
    editionCache.set(key, current.editionDailySpend);
    editionKeys.delete(current);
    renderDetail(currentRoom());
  } finally {
    if (controller.signal.aborted) attemptedEditions.delete(account);
    editionRead = null;
    void readVisibleEdition();
  }
}

const adEditions = ['marketing', 'standard'];

function editionTotals(account, room) {
  const rows = list(account.editionDailySpend);
  if (!rows.length || new Set(rows.map(row => row?.awemeId)).size !== rows.length) return;
  const selected = room ? rows.filter(row => row?.awemeId === room.awemeId) : rows;
  function matches(row) {
    if (!belongs(row, account.accountId) || !row.awemeId) return false;
    if (verifiedLink(account, row)) return true;
    if (account.collectionStatus !== 'live') return false;
    if (room) return manualSpendLink(account, room);
    return rooms().some(item => item.awemeId === row.awemeId && manualSpendLink(account, item));
  }
  if (!selected.length || !selected.every(matches)) return;
  const sum = kind => {
    if (!selected.every(row => measured(row[kind]))) return null;
    const fen = selected.reduce((total, row) => total + row[kind], 0);
    return measured(fen) ? fen : null;
  };
  return {marketing: sum('marketing'), standard: sum('standard')};
}

function editionSession(account, room, total, daily) {
  if (!measured(total) || !room) return {};
  if (total === 0) return {values: {marketing: 0, standard: 0}};
  const matches = values => measured(values?.marketing) && measured(values.standard) &&
    values.marketing + values.standard === total;
  const reported = list(room.editionSpendByAccount).filter(row => row?.accountId === account.accountId);
  if (reported.length === 1 && matches(reported[0])) return {values: reported[0]};
  const today = day(view.snapshot.asOf);
  if (day(room.startedAt) !== today) return {reason: '缺少跨日分版读数'};
  const others = rooms().filter(other => other !== room && other.awemeId === room.awemeId &&
    list(other.accountIds).includes(account.accountId) && other.status !== 'PREPARING' &&
    (!other.endedAt || day(other.endedAt) === today));
  if (others.some(other => other.startedAt > room.startedAt)) return {reason: '缺少下播分版读数'};
  if (others.length) return {reason: '缺少开播分版读数'};
  if (!daily || !adEditions.every(kind => measured(daily[kind]))) return {reason: '分版报表不完整'};
  const at = account.metricsAt ?? account.detailAt;
  if (!reported.length && !room.reportRegressed && at >= room.startedAt && day(at) === today &&
      (room.status !== 'END' || positive(room.endedAt) && at >= room.endedAt) && matches(daily)) return {values: daily};
  return {reason: '分版报表与本场暂未对齐'};
}

function dailyAmount(account, room, daily, edition) {
  if (!room && !collectsAds(account)) return '未采集';
  if (edition) return measured(daily?.[edition]) ? amount(daily[edition]) : '未知';
  if (room && daily?.marketing === 0 && daily.standard === 0) return amount(0);
  if (!measured(account.costFen)) return '未知';
  if (!room) return amount(account.costFen);
  const handles = list(account.awemes);
  if (handles.length !== 1 || !room.awemeId || handles[0]?.awemeId !== room.awemeId || handles[0].valid === false) return '未知';
  return '整户 ' + amount(account.costFen);
}

function accountLines(account, room, inRoom, session) {
  const {accountId} = account;
  const roomDaily = room && editionTotals(account, room);
  const daily = inRoom ? roomDaily : editionTotals(account, null);
  const total = session.get(accountId);
  const {values, reason} = editionSession(account, room, total, roomDaily);
  const kinds = adEditions.filter(kind => {
    if (positive(daily?.[kind]) || positive(values?.[kind])) return true;
    if (measured(daily?.[kind])) return false;
    const handles = list(account.spendEditions?.[kind]);
    return inRoom ? handles.includes(room.awemeId) : handles.length > 0;
  });
  if (!kinds.length) kinds.push(null);
  return kinds.map((edition, index) => {
    const span = index ? 0 : kinds.length;
    return {account, accountId, edition, span, sessionSpan: values && edition ? 1 : span,
      sessionFen: values && edition ? values[edition] : total, reason: edition ? reason : null,
      linked: inRoom || session.has(accountId), dailyAmount: dailyAmount(account, inRoom ? room : null, daily, edition)};
  });
}

function accountVersion({account, edition, span}) {
  const badge = edition === 'marketing' ? tag('标准版', '') : edition === 'standard' ?
    tag('智擎版', 'tag-info') : element('span', 'muted', '待核实');
  if (span && editionKeys.has(account)) {
    badge.dataset.editionAccount = account.accountId;
    editionObserver.observe(badge);
  }
  return badge;
}

function sessionAmount({linked, sessionFen, reason}) {
  if (!linked) return '—';
  const value = roomMoney(sessionFen) ?? '未知';
  if (!reason) return value;
  return element('div', 'edition-total', '合计 ', element('strong', '', value), element('span', 'muted', reason));
}

function accountColumns(grants) {
  const allowed = new Set(grants);
  return [
    {...column('广告户', row => accountName(row.account, allowed.has(row.accountId)), 'account'), span: row => row.span},
    {...column('本场消耗', sessionAmount, 'num'), span: row => row.sessionSpan},
    column('版本', accountVersion, 'edition'),
    column('当日累计', row => row.dailyAmount, 'num'),
  ];
}

const spendColumn = column('当日消耗', row => roomMoney(row.spendFen), 'num');
const countColumns = [
  column('展示数', row => count(row.shows), 'num'),
  column('点击数', row => count(row.clicks), 'num'), column('当日归因付费次数', row => count(row.paid), 'num'),
];
const metricColumns = [spendColumn, ...countColumns];
const budgetColumn = column('预算', row => amount(row.budgetFen), 'num');
const bidColumn = column('出价', row => amount(row.bidFen), 'num');
const amountColumns = [budgetColumn, bidColumn];
const awemeColumn = column('抖音号', row => idCell(row.awemeId), 'handle');
const statusColumn = column('投放状态', row => fieldText(row.status), 'enum');
const projectIdColumn = column('项目 ID', row => idCell(row.projectId), 'id');
const taskSwitchColumn = column('任务开关', row => switchStatus(row.enabled), '');
const rateColumn = column('溢价比例', row => Number.isFinite(row.rate) ? `${number.format(row.rate)}%` : null, 'num');
const reasonsColumn = column('状态原因', row => Array.isArray(row.reasons) && !row.reasons.length ? '无' : fieldText(row.reasons), 'text');
const audienceColumn = column('定向人群', row => audienceText(row.audience), 'text');
const budgetModeColumn = column('预算方式', row => fieldText(row.budgetMode), 'enum');
const details = new Map([
  ['standard', [column('项目 / ID', row => entity(row.name, row.id), ''), awemeColumn,
    column('项目开关', row => switchStatus(row.enabled), ''), statusColumn, ...amountColumns, ...metricColumns]],
  ['marketing', [column('单元 / ID', row => entity(row.name, row.id), ''), projectIdColumn, awemeColumn,
    column('单元开关', row => switchStatus(row.enabled), ''), column('项目开关', row => switchStatus(row.parentEnabled), ''),
    statusColumn, ...amountColumns, ...metricColumns]],
  ['materials', [column('素材 ID', row => idCell(row.id), ''),
    column('版本', row => row.edition === 'standard' ? '智擎版' : row.edition === 'marketing' ? '标准版' : null, 'enum'),
    projectIdColumn, column('广告 ID', row => idCell(row.adId), 'id'), ...metricColumns]],
]);

function previewAvailable(room, accountId, id) {
  return directoryReady() && isId(room?.roomId) && isId(accountId) && isId(id) && list(room.accountIds).includes(accountId);
}

function previewButton(row, room, account, edition) {
  const action = button('预演启停', 'button table-button', () => openPreview(room, account, edition, row, true));
  action.dataset.focusKey = `${edition}/${row.id}`;
  action.setAttribute('aria-label', `预演启停 ${row.name ?? row.id ?? '待核实对象'}`);
  action.disabled = !previewAvailable(room, account?.accountId, row.id);
  if (action.disabled) action.title = '请选择已连接的场次及其关联广告户，并核对对象 ID';
  return action;
}

const businessId = value => typeof value === 'string' && /^[1-9]\d{0,31}$/u.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const measured = value => Number.isSafeInteger(value) && value >= 0;
const spendRank = value => measured(value) ? value : -1;
const bySpend = read => (a, b) => spendRank(read(b)) - spendRank(read(a));
const adSpend = row => row.spendFen;
const fresh = (value, at) => positive(value) && value <= at && at - value < 120_000;
const idList = ids => Array.isArray(ids) && ids.length <= 1024 && ids.every(businessId) && new Set(ids).size === ids.length;
const belongs = (row, id) => row && (row.company === undefined || row.company === 'orgalpha') &&
  (row.accountId === undefined || row.accountId === id);
const controlKey = (edition, id) => `${edition}/${id}`;
const allowedRate = rate => Number.isSafeInteger(rate) && rate >= 5 && rate <= 50;
function observedRate(rate) {
  if (!Number.isFinite(rate)) return null;
  const nearest = Math.round(rate);
  return allowedRate(nearest) && Math.abs(rate - nearest) <= nearest * Number.EPSILON ? nearest : null;
}
const percentage = row => row.settingType === 'RATIO' && row.cpaRateOnly === true && row.deepBidRate === null &&
  observedRate(row.rate) !== null && observedRate(row.rate) === observedRate(row.cpaBidRate);

function calculatedBid(base, rate, original) {
  if (!positive(base) || !allowedRate(rate)) return null;
  const scaled = BigInt(base) * BigInt(100 + rate);
  if (!original && scaled % 100n !== 0n) return null;
  const fen = (scaled + (original ? 50n : 0n)) / 100n;
  return fen > 0n && fen < 2n ** 46n * 100n ? Number(fen) : null;
}

function verifiedPrice(row, parent) {
  return percentage(row) && row.bidField == null && (!Object.hasOwn(parent, 'bidField') || parent.bidField === 'cpa_bid') &&
    positive(row.bidFen) && row.bidFen === calculatedBid(parent.bidFen, observedRate(row.rate), true);
}

const bidMode = row => row.settingType === 'RATIO' ? '按比例溢价' : row.settingType === 'ABSOLUTE' ? '固定出价' :
  row.bidField === 'cpa_bid' ? '转化出价' : row.bidField === 'bid' ? '基础出价' : missing;
const controlAmount = value => positive(value) && value / 100 < 2 ** 46;
const amountLabels = new Map([['budgetFen', '预算'], ['bidFen', '出价']]);
const fixedTaskPrice = row => row.settingType === 'ABSOLUTE' && row.bidField === 'cpa_bid' &&
  row.cpaRateOnly === false && row.cpaBidRate === null && row.deepBidRate === null && row.rate === null && controlAmount(row.bidFen);

function editableAmount({edition, row, parent}, field) {
  if (!controlAmount(row[field]) || edition === 'marketing' && row.parentDeliveryType === 'DURATION') return false;
  const budget = field === 'budgetFen';
  if (edition !== 'task') return budget ? ['BUDGET_MODE_DAY', 'BUDGET_MODE_TOTAL'].includes(row.budgetMode) :
    ['bid', 'cpa_bid'].includes(row.bidField);
  const fixed = fixedTaskPrice(row);
  if (!budget) return fixed && (row.budgetMode === 'BUDGET_MODE_INFINITE' ? row.budgetFen == null :
    row.budgetMode === 'BUDGET_MODE_SET' && positive(row.budgetFen));
  return row.budgetMode === 'BUDGET_MODE_SET' && controlAmount(row.bidFen) && (fixed || verifiedPrice(row, parent)) &&
    (positive(parent.budgetFen) || parent.budgetMode === 'BUDGET_MODE_INFINITE');
}

function amountIssue({row, parent, edition, linkedPrice}, field, value) {
  if (!positive(value)) return '请输入大于零的金额，最多两位小数。';
  if (!controlAmount(value)) return '金额过大，平台无法精确到分。';
  if (value === row[field]) return '目标金额与原值相同，请重新填写。';
  if (field === 'bidFen' && linkedPrice && value > row.bidFen) {
    return '关联任务按比例出价或设置待核实，父项目提价可能同时提高任务出价。请先核对任务，仍可按权限下调或暂停。';
  }
  const budget = field === 'budgetFen';
  if (budget && edition === 'marketing' && Math.abs(value - row.budgetFen) < 10000) return '标准版单元预算每次至少调整 100 元。';
  if (edition !== 'task') return '';
  if (!budget) {
    if (positive(row.budgetFen) && value > row.budgetFen) return '目标出价不能超过任务预算。';
    if (positive(parent.budgetFen) && value > parent.budgetFen) return '目标出价不能超过项目预算。';
    if (value > row.bidFen && (row.budgetMode !== 'BUDGET_MODE_SET' || !positive(row.budgetFen) ||
        !['BUDGET_MODE_DAY', 'BUDGET_MODE_TOTAL'].includes(parent.budgetMode) || !positive(parent.budgetFen))) {
      return '上调前需核实任务和父项目均有有限预算。';
    }
    return '';
  }
  if (value < 10000) return '任务预算最低为 100 元。';
  if (!positive(row.bidFen) || value < row.bidFen) return '请核实任务出价，预算不能低于出价。';
  const cap = parent.budgetMode === 'BUDGET_MODE_INFINITE' && parent.budgetFen == null ? 99999900 : parent.budgetFen;
  if (!positive(cap)) return '父项目预算待核实。';
  return value > cap ? `任务预算不能超过 ${amount(cap)}。` : '';
}

function linkedHandle(account, room) {
  const matches = list(account?.awemes).filter(row => row?.awemeId === room.awemeId);
  return matches.length === 1 ? matches[0] : null;
}

function taskSwitch(row) {
  const reasons = row.reasons ?? [];
  if (row.id === row.projectId || !Array.isArray(reasons)) return false;
  if (!Object.hasOwn(row, 'status') && !Object.hasOwn(row, 'reasons')) return true;
  if (!['ADJUSTING', 'UNADJUSTED'].includes(row.status) || reasons.some(reason => ['ADJUST_DELETED',
    'ADJUST_TERMINATED', 'PROJECT_DELETED', 'PROJECT_TERMINATED', 'PROJECT_COMPLETED', 'DISABLE_BY_QUOTA'].includes(reason))) return false;
  const stopped = reasons.includes('DISABLE'), started = reasons.includes('ENABLE');
  return row.enabled ? !stopped && (started || row.status === 'ADJUSTING') : stopped && !started;
}

function controlIds() {
  const ids = view.snapshot?.controlAccountIds;
  if (isDemo() || !isOnline() || view.snapshot?.health?.directoryReady !== true || !idList(ids) || !ids.length) return [];
  const visible = new Set(accounts().map(row => row.accountId));
  if (loadingWorkbench || visible.size !== accounts().length || !ids.every(id => visible.has(id))) return [];
  return workbench?.restrict(ids, 'controlIds') ?? [];
}

function managedIds() {
  const granted = view.snapshot?.health?.managedAccountIds;
  const controls = granted === undefined ? controlIds() : controlIds().filter(id => list(granted).includes(id));
  return workbench?.restrict(controls, 'managedIds') ?? [];
}

function completeLiveDetail(room, account) {
  const id = account?.accountId;
  if (!room || !businessId(id) || view.stateScope !== id || view.snapshot.health.detailTruncated ||
      ![room.roomId, room.anchorId].every(businessId) ||
      !idList(room.accountIds) || !room.accountIds.includes(id) || !belongs(room, id) || !belongs(account, id) ||
      room.status !== 'LIVING' || room.endedAt !== null || !positive(room.startedAt) || room.startedAt > room.observedAt ||
      typeof room.awemeId !== 'string' || !/^[^\s\p{C}]{1,128}$/u.test(room.awemeId) || !verifiedLink(account, room)) return false;
  if (rooms().some(other => other !== room && (other.roomId === room.roomId || other.status === 'LIVING' &&
      other.awemeId === room.awemeId && list(other.accountIds).includes(id)))) return false;
  return !account.detailPartial && !account.detailOmitted &&
    account.detail?.partial === false && belongs(account.detail, id) &&
    ['standard', 'marketing', 'tasks', 'materials'].every(field => Array.isArray(account.detail[field]));
}

function liveDetail(room, account, at) {
  return completeLiveDetail(room, account) && account.stale === false &&
    !!controlTimes(room, account, view.snapshot.asOf, at, day);
}

function liveScope(room, account, at) {
  return controlIds().includes(account?.accountId) && liveDetail(room, account, at);
}

function roomSpend(room) {
  if (!separateSpend(room)) return new Map();
  const reports = new Map(), linked = new Set(list(room.accountIds));
  for (const row of list(room.spendByAccount)) {
    if (!linked.has(row?.accountId)) continue;
    const valid = !reports.has(row.accountId) && Object.keys(row).length === 3 && measured(row.fen) &&
      positive(row.at) && row.at >= room.startedAt && row.at <= room.observedAt;
    reports.set(row.accountId, valid ? row : null);
  }
  return reports;
}

function verifiedLink(account, room) {
  const handle = linkedHandle(account, room);
  return belongs(account, account.accountId) && belongs(handle, account.accountId) && handle.valid !== false;
}

function manualSpendLink(account, room) {
  const {accountId, awemes, collectionStatus} = account;
  return (collectionStatus === 'live' || collectionStatus === 'waiting' && ['PAUSE', 'END'].includes(room.status)) &&
    belongs(account, accountId) && belongs(room, accountId) && room.awemeId && monitoredRoom(room) &&
    list(room.accountIds).includes(accountId) && Array.isArray(awemes) && !awemes.some(row => row?.awemeId === room.awemeId);
}

function spendLink(account, room) {
  return verifiedLink(account, room) || manualSpendLink(account, room);
}

function allocationReports(room, linked) {
  if (room.partial !== false && room.spendComplete !== true || room.reportRegressed || room.mixed || room.incomplete ||
      !room.awemeId || !positive(room.startedAt) || !positive(room.observedAt) || room.observedAt > view.snapshot.asOf ||
      !idList(room.accountIds) || !linked.length || linked.length !== room.accountIds.length ||
      !idList(linked.map(row => row.accountId)) || !linked.every(row => spendLink(row, room))) return null;
  if (room.status === 'END') {
    if (!positive(room.endedAt) || room.endedAt <= room.startedAt) return null;
    return managedReports(room, time => time >= room.endedAt);
  }
  if (!['LIVING', 'PAUSE'].includes(room.status) || room.endedAt !== null) return null;
  return managedReports(room, time => room.observedAt - time <= 60_000 && view.snapshot.asOf - time < 300_000);
}

function linkedSpend(room) {
  const session = new Map();
  if (!room?.awemeId) return session;
  const reports = roomSpend(room);
  for (const row of linkAccounts(room)) {
    if (spendLink(row, room)) session.set(row.accountId, reports.get(row.accountId)?.fen);
  }
  return session;
}

function managedReports(room, timely) {
  const reports = roomSpend(room);
  if (reports.size !== room.accountIds.length || reports.size !== room.spendByAccount?.length) return null;
  let total = 0;
  for (const row of reports.values()) {
    if (!row || !timely(row.at)) return null;
    total += row.fen;
    if (!measured(total)) return null;
  }
  return total === room.sessionSpendFen ? reports : null;
}

function uniqueAds(rows) {
  const index = new Map();
  for (const row of rows) {
    if (businessId(row?.id)) index.set(row.id, index.has(row.id) ? null : row);
  }
  return index;
}

const projectIndexes = new WeakMap();
const foldedProjects = new Set();

function projectIndex(account) {
  if (projectIndexes.has(account)) return projectIndexes.get(account);
  const {accountId, detail} = account;
  const valid = businessId(accountId) && belongs(account, accountId) && belongs(detail, accountId) &&
    accounts().filter(item => item.accountId === accountId).length === 1;
  const standard = list(detail.standard).map(row => row ?? {});
  const tasks = list(detail.tasks).map(row => row ?? {});
  const projects = uniqueAds(standard), taskIds = uniqueAds(tasks);
  const groups = new Map(), issues = new Map();
  function taskIssue(row) {
    if (!valid || !belongs(row, accountId)) return '广告户归属不符';
    if (!businessId(row.id) || row.id === row.projectId) return '任务 ID 缺失或不符';
    if (!taskIds.get(row.id)) return '任务 ID 重复';
    if (!projects.has(row.projectId)) return '未匹配到智擎项目';
    const parent = projects.get(row.projectId);
    if (!parent) return '项目 ID 重复';
    if (issues.has(parent)) return issues.get(parent);
    return row.awemeId != null && row.awemeId !== parent.awemeId ? '抖音号不符' : '';
  }
  for (const row of standard) {
    const problem = !valid || !belongs(row, accountId) ? '广告户归属不符' :
      !businessId(row.id) || row.projectId !== row.id ? '项目 ID 缺失或不符' :
      !projects.get(row.id) ? '项目 ID 重复' : '';
    if (problem) issues.set(row, problem);
    else groups.set(row.id, []);
  }
  const unmatched = [];
  for (const row of tasks) {
    const problem = taskIssue(row);
    if (problem) {
      issues.set(row, problem);
      unmatched.push(row);
    } else groups.get(row.projectId).push(row);
  }
  const uncertain = account.analysisCore !== true && (detail.partial !== false || account.detailPartial || account.stale);
  const partial = !Array.isArray(detail.tasks) || uncertain || account.detailOmitted || view.snapshot.health?.detailTruncated || unmatched.length > 0;
  const result = {standard, tasks, projects, taskIds, groups, issues, unmatched, partial};
  projectIndexes.set(account, result);
  return result;
}

function adGroups(rows, accountId, marketing, awemeId) {
  const groups = new Map();
  for (const row of rows) {
    if (!belongs(row, accountId) || !businessId(row.id) || !businessId(row.projectId)) return new Map();
    const group = groups.get(row.projectId) ?? {ids: new Set(), valid: true, enabled: 0, parent: row.parentEnabled};
    if (group.ids.has(row.id) || typeof row.enabled !== 'boolean' ||
        marketing && (row.id === row.projectId || typeof row.parentEnabled !== 'boolean' || row.parentEnabled !== group.parent)) {
      group.valid = false;
    }
    group.ids.add(row.id);
    if (row.enabled) group.enabled++;
    if (!marketing) {
      const ended = row.enabled === false && ['DELETED', 'TERMINAL', 'FINISH'].includes(row.status);
      if (row.awemeId != null && row.awemeId !== awemeId || !ended && !taskSwitch(row)) group.uncertain = true;
      if (group.uncertain || row.enabled && !fixedTaskPrice(row)) group.linkedPrice = true;
    }
    groups.set(row.projectId, group);
  }
  return groups;
}

function controlRows(room, account) {
  if (managedOnly() || !liveScope(room, account, businessNow())) return new Map();
  return objectRows(room, account);
}

function objectRows(room, account) {
  const result = new Map();
  const {marketing, tasks} = account.detail;
  const {projects, taskIds, issues} = projectIndex(account);
  const children = adGroups(tasks, account.accountId, false, room.awemeId);
  const units = adGroups(marketing, account.accountId, true, room.awemeId);
  for (const [edition, rows] of [['standard', projects], ['marketing', uniqueAds(marketing)], ['task', taskIds]]) {
    for (const row of rows.values()) {
      if (issues.has(row) || !belongs(row, account.accountId) || !businessId(row.id) || !businessId(row.projectId) || typeof row.enabled !== 'boolean') continue;
      const parent = edition === 'task' ? projects.get(row.projectId) : row;
      if (!belongs(parent, account.accountId) || parent.awemeId !== room.awemeId ||
          row.awemeId != null && row.awemeId !== room.awemeId || typeof parent.enabled !== 'boolean') continue;
      const group = edition === 'marketing' ? units.get(row.projectId) : children.get(row.projectId);
      if (group?.valid === false || !group && (edition !== 'standard' || tasks.length && !children.size)) continue;
      if (edition !== 'marketing' && parent.id !== parent.projectId) continue;
      if (edition === 'task' && !taskSwitch(row)) continue;
      const parentEnabled = edition === 'standard' ? null : edition === 'marketing' ? row.parentEnabled : parent.enabled;
      const enable = edition === 'standard' ? !group?.enabled && !group?.uncertain : parentEnabled ||
        edition === 'marketing' && row.parentDeliveryType !== 'DURATION' && group.enabled === Number(row.enabled);
      const linkedPrice = edition === 'standard' && !!group?.linkedPrice;
      result.set(controlKey(edition, row.id), {edition, row, parentEnabled, enable, parent, linkedPrice});
    }
  }
  return result;
}

function singleSamples(room, account, at) {
  if (!completeLiveDetail(room, account) || !collectsAds(account) || !managedIds().includes(account.accountId) ||
      managedOnly() || roomMode(room.roomId) !== 'monitor' || !adRoomReading(room) || detailNotice(account) ||
      account.detail.truncated || !referenceScope(room, linkAccounts(room))) return null;
  const {health, asOf} = view.snapshot;
  if (health.throttled || health.collectorError || !positive(health.directoryAt) || health.directoryAt > asOf ||
      at - health.directoryAt >= 300_000 || !measured(account.costFen) || !positive(account.costAt) ||
      account.costAt < room.startedAt || account.costAt > asOf || day(account.costAt) !== day(at) ||
      account.metricsAt !== undefined && (!positive(account.metricsAt) || account.metricsAt > asOf ||
        account.metricsAt < account.detailAt) || account.detail.settingsAt != null && account.detail.settingsAt !== account.detailAt) return null;
  return controlSampleTimes(room, account, asOf, at, day);
}

function singleReviewRows(room, account) {
  const at = businessNow();
  return account?.stale === false && singleSamples(room, account, at)?.expiresAt <= at ?
    objectRows(room, account) : new Map();
}

function inspectionRows(room, account, edition) {
  const result = new Map(), at = businessNow();
  const {health, asOf} = view.snapshot ?? {};
  if (!['standard', 'task'].includes(edition) || health?.desktop?.inspection !== true || isDemo() ||
      !isOnline() || health.directoryReady !== true || health.throttled || health.collectorError ||
      Object.values(health.collection ?? {}).some(entry => entry?.throttled) ||
      !liveDetail(room, account, at) || room.adEligible !== true || room.adConflict || room.conflict || room.overlap ||
      room.observedAt > asOf || account.detailAt > asOf) return result;
  const directoryAt = health.directoryAt === undefined ? asOf : health.directoryAt;
  if (!positive(directoryAt) || directoryAt > asOf || at - directoryAt >= 300_000 ||
      !idList(accounts().map(row => row.accountId))) return result;
  const linked = linkAccounts(room);
  if (linked.length !== room.accountIds.length || linked.some(row => !belongs(row, row.accountId) ||
      !belongs(linkedHandle(row, room), row.accountId))) return result;
  const {projects, taskIds, issues} = projectIndex(account);
  for (const [kind, rows] of [['standard', projects], ['task', taskIds]]) {
    if (kind === 'standard' && edition === 'task') continue;
    for (const row of rows.values()) {
      if (!row || issues.has(row)) continue;
      const parent = projects.get(row.projectId);
      if (parent?.awemeId !== room.awemeId) continue;
      result.set(controlKey(kind, row.id), {row, parent});
    }
  }
  return result;
}

function rowActions(row, room, account, edition, controls, inspections, reviews) {
  if (edition === 'standard' || edition === 'task') {
    const issue = projectIndex(account).issues.get(row);
    if (issue) return tag(`${issue} · 待核实`, 'tag-warn');
  }
  const preview = previewButton(row, room, account, edition);
  const key = controlKey(edition, row.id);
  const choice = controls.get(key);
  const watch = room && list(account.managedObservations).find(item => item.roomId === room.roomId &&
    item.startedAt === room.startedAt && item.id === row.id && item.edition === edition && !item.covered);
  if (!watch && reviews.has(key)) {
    const review = button('准备单户托管', 'button table-button', event => {
      if (event.isTrusted) openSingleReview(key);
    });
    review.dataset.focusKey = key + '/review';
    review.setAttribute('aria-label', '准备单户托管 ' + (row.name ?? row.id));
    review.setAttribute('aria-controls', 'single-review');
    return element('div', 'row-actions', preview, review);
  }
  if (!choice && !inspections.has(key) && !watch) return preview;
  const actions = element('div', 'row-actions', preview);
  if (watch) {
    const label = watch.pending ? '回执未决' : watch.until <= businessNow() ? '等待数据覆盖' : '观察至 ' + clock(watch.until);
    const history = button(label, 'button table-button', () => openHistory(account.accountId,
      {roomId: room.roomId, accountIds: room.accountIds}));
    history.dataset.focusKey = key + '/observation';
    history.setAttribute('aria-haspopup', 'dialog');
    actions.append(history);
  }
  if (inspections.has(key)) {
    const target = {roomId: room.roomId, accountId: account.accountId, edition, id: row.id};
    const inspect = button('页面核对', 'button table-button', event => {
      if (event.isTrusted) openInspection(target);
    });
    inspect.dataset.focusKey = key + '/inspection';
    inspect.setAttribute('aria-haspopup', 'dialog');
    inspect.setAttribute('aria-label', `页面核对 ${row.name ?? row.id}`);
    actions.append(inspect);
  }
  if (!choice) return actions;
  function add(label, field) {
    const action = button(label, 'button table-button', () => openOperation(key, field, false));
    action.dataset.focusKey = key + label;
    action.setAttribute('aria-label', `${label} ${row.name ?? row.id}`);
    action.setAttribute('aria-haspopup', 'dialog');
    actions.append(action);
  }
  if (row.enabled || choice.enable) add('正式启停', 'enabled');
  for (const [field, label] of amountLabels) {
    if (editableAmount(choice, field)) add('修改' + label, field);
  }
  if (edition === 'task' && percentage(row)) {
    if (verifiedPrice(row, choice.parent)) add('修改比例', 'rate');
    else actions.append(tag('原出价待核实，禁止调幅', 'tag-warn'));
  }
  return actions;
}

const taskFacts = [bidColumn, budgetModeColumn, budgetColumn, statusColumn, reasonsColumn, ...countColumns];

function taskLine(task, width, actions, projectKey) {
  const field = ({label, read}) => element('span', 'task-field', element('span', 'muted', label),
    element('span', '', read(task) ?? missing));
  const info = element('div', 'project-task', entity(task.name, task.id),
    element('div', 'task-metrics', field(rateColumn), field(taskSwitchColumn), field(spendColumn)),
    element('div', 'task-audience', field(audienceColumn)), element('div', 'task-actions', actions(task)),
    element('div', 'task-facts', ...taskFacts.map(field)));
  const cell = element('td', 'task-cell', info);
  cell.colSpan = width;
  const line = element('tr', '', cell);
  line.id = 'task-' + projectKey + '-' + task.id;
  line.dataset.taskId = task.id;
  return line;
}

function tableAnchor(region) {
  const table = region.firstElementChild;
  if (!region.scrollTop || !table?.tHead) return;
  const edge = region.scrollTop + table.tHead.offsetHeight;
  const rows = table.rows;
  let first = 1, end = rows.length;
  while (first < end) {
    const middle = Math.floor((first + end) / 2);
    if (rows[middle].cells[0].offsetTop <= edge) first = middle + 1;
    else end = middle;
  }
  const row = rows[first - 1];
  if (row.id) return {selector: '#' + CSS.escape(row.id), top: row.offsetTop};
  if (row.dataset.record) return {selector: `[data-record="${CSS.escape(row.dataset.record)}"] > td:first-child`, top: row.cells[0].offsetTop};
}

function projectGroup(index, scope, expanded, actions) {
  return (row, line) => {
    if (index.issues.has(row)) return null;
    const key = scope + '-' + row.id;
    line.id = 'project-' + key;
    const width = line.cells.length;
    if (expanded || positive(row.spendFen)) line.dataset.projectId = row.id;
    else {
      const context = element('td', 'muted', '项目明细已折叠，仅显示有消耗的定向溢价任务');
      context.colSpan = width - 1;
      line.replaceChildren(line.cells[0], context);
    }
    const name = line.cells[0].firstElementChild;
    const group = index.groups.get(row.id);
    if (!group.length) {
      name.append(element('span', 'project-task-empty', index.partial ? '定向溢价待核实' : '暂无定向溢价'));
      return null;
    }
    const tasks = group.filter(task => expanded || positive(task.spendFen)).sort(bySpend(adSpend));
    const label = `定向溢价 ${group.length} 条`;
    if (!tasks.length) {
      name.append(element('span', 'project-task-empty', `${label} · 已折叠`));
      return null;
    }
    const body = element('tbody', 'project-tasks');
    body.id = 'project-tasks-' + row.id;
    body.dataset.projectTasks = row.id;
    const toggle = button(tasks.length === group.length ? label : `${label} · 有消耗 ${tasks.length} 条`, 'text-button project-toggle', () => {
      if (body.hidden) foldedProjects.delete(key);
      else foldedProjects.add(key);
      display();
      showTableHint();
    });
    toggle.dataset.focusKey = 'tasks/' + key;
    toggle.setAttribute('aria-controls', body.id);
    toggle.setAttribute('aria-label', `${toggle.textContent} · 项目 ${row.id}`);
    name.append(toggle);
    function display() {
      body.hidden = foldedProjects.has(key);
      toggle.setAttribute('aria-expanded', String(!body.hidden));
      body.replaceChildren();
      if (!body.hidden) for (const task of tasks) body.append(taskLine(task, width, actions, key));
    }
    display();
    return body;
  };
}

function table(columns, rows, label, groupFor, sortBy) {
  const header = element('tr', '', ...columns.map(({label, className}) => {
    const cell = element('th', className, label);
    cell.scope = 'col';
    if (label === sortBy) cell.setAttribute('aria-sort', 'descending');
    return cell;
  }));
  const result = element('table', groupFor ? 'project-table' : '', element('thead', '', header));
  if (groupFor && managedOnly()) result.classList.add('managed-table');
  let body = result.createTBody();
  for (const row of rows) {
    if (columns[0].span?.(row) && body.rows.length) body = result.createTBody();
    const line = element('tr', '');
    for (const {read, className, span} of columns) {
      const height = span?.(row) ?? 1;
      if (!height) continue;
      const cell = element('td', className, read(row) ?? element('span', 'muted', missing));
      if (height > 1) cell.rowSpan = height;
      line.append(cell);
    }
    if (!groupFor && sortBy && (row.accountId || row.id)) {
      line.dataset.record = JSON.stringify([row.accountId, row.edition, row.projectId, row.adId, row.id]);
    }
    body.append(line);
    const tasks = groupFor?.(row, line);
    if (tasks) {
      result.append(tasks);
      body = result.createTBody();
    }
  }
  if (!body.rows.length) body.remove();
  result.setAttribute('aria-label', label);
  return result;
}

function showTableHint() {
  const scroll = byId('detail-data');
  const hint = scroll.hidden || scroll.scrollWidth <= scroll.clientWidth + 1;
  byId('table-hint').hidden = hint;
  if (hint) scroll.removeAttribute('aria-describedby');
  else scroll.setAttribute('aria-describedby', 'table-hint');
}

function detailEmptyText(account, inRoom, label) {
  if (!view.snapshot) return view.connection === 'loading' ? '正在读取广告户…' : '暂无可用广告户数据。';
  if (!account) return inRoom ? '本设备暂无本场关联广告户。' : '本设备暂无授权广告户。';
  if (account.collectionStatus === 'excluded') return '此广告户未纳入采集范围。';
  if (account.collectionStatus === 'waiting') return '已选此广告户，等待开播或核实在播状态。确认在播后自动采集投放明细。';
  if (!account.detail && !isOnline()) return '此广告户的明细将在中心连接后读取。';
  if (!account.detail && (view.stateScope !== account.accountId || stateRead?.scope === account.accountId)) return '正在读取此广告户明细…';
  if (account.detailOmitted === true && !account.detail) return '当前快照未附带该广告户的明细。';
  if (!account.detail) return '当前广告户的投放明细待采集。';
  const partial = account.detail.partial === true && (view.tab === 'materials' || account.analysisCore !== true);
  return partial ? `当前批次尚未读取到${label}记录。` : `当前广告户暂无${label}记录。`;
}

function filteredAccounts(scoped) {
  const query = searchText(byId('account-search').value);
  return query ? scoped.filter(account => matchAccount(account, query) || account.accountId.includes(query)) : scoped;
}

function collectionSummary(rows) {
  if (!rows.some(row => row.collectionStatus)) return '';
  const total = status => count(rows.filter(row => row.collectionStatus === status).length);
  return `已核实在播 ${total('live')} 户 · 等待开播或核实 ${total('waiting')} 户 · 未纳入采集 ${total('excluded')} 户`;
}

function visibleDetailRows(rows, index) {
  const toggle = byId('detail-spend-toggle');
  if (view.tab === 'accounts') {
    showMessage(toggle.id, '', '');
    toggle.setAttribute('aria-expanded', 'false');
    return rows;
  }
  let zero = 0, unknown = 0;
  function tally(value) {
    if (value === 0) zero++;
    else if (!measured(value)) unknown++;
  }
  const visible = [];
  for (const row of rows) {
    const value = row.spendFen;
    tally(value);
    const tasks = index?.groups.get(row.id) ?? [];
    for (const task of tasks) tally(task.spendFen);
    if (detailView.expanded || positive(value) || tasks.some(task => positive(task.spendFen))) visible.push(row);
  }
  const counts = [];
  if (zero) counts.push(`零消耗 ${count(zero)} 条`);
  if (unknown) counts.push(`消耗未知 ${count(unknown)} 条`);
  if (!counts.length) detailView.expanded = false;
  showMessage(toggle.id, counts.length ? `${detailView.expanded ? '收起' : '展开'}${counts.join('、')}` : '', '');
  toggle.setAttribute('aria-expanded', String(detailView.expanded));
  return visible;
}

function renderTaskReview(index) {
  const tasks = index?.unmatched ?? [];
  if (!tasks.length) detailView.review = false;
  const open = detailView.review;
  showMessage('project-task-issues', tasks.length ?
    `${tasks.length} 条定向溢价归属待核实，${open ? '收起' : '展开查看'}` : '', 'warn');
  byId('project-task-issues').setAttribute('aria-expanded', String(open));
  byId('project-task-review').hidden = !open;
  updateRegion('project-task-review', open ? JSON.stringify(tasks.map(row => [row, index.issues.get(row)])) : null, () => {
    if (!open) return [];
    const columns = [column('任务 / ID', row => entity(row.name, row.id), ''),
      column('归属核实', row => tag(`${index.issues.get(row)} · 待核实`, 'tag-warn'), ''),
      projectIdColumn, taskSwitchColumn, spendColumn, rateColumn, bidColumn, statusColumn, reasonsColumn,
      audienceColumn, budgetModeColumn, budgetColumn, ...countColumns];
    return [table(columns, tasks.toSorted(bySpend(adSpend)), '归属待核实的定向溢价', null, spendColumn.label)];
  }, tableAnchor);
}

function listedAccounts(scoped, accountSpend, inRoom) {
  const toggle = byId('account-spend-toggle');
  const counts = [];
  if (view.tab === 'accounts') {
    let zero = 0, unknown = 0, inactive = 0;
    for (const row of scoped) {
      const value = accountSpend(row);
      if (value === 0) zero++;
      else if (!inRoom && !collectsAds(row)) inactive++;
      else if (!measured(value)) unknown++;
    }
    if (zero) counts.push(`零消耗 ${count(zero)} 户`);
    if (unknown) counts.push(`消耗未知 ${count(unknown)} 户`);
    if (inactive) counts.push(`未采集 ${count(inactive)} 户`);
  }
  const expanded = counts.length > 0 && detailView.allAccounts;
  showMessage(toggle.id, counts.length ? `${expanded ? '收起' : '展开'}${counts.join('、')}` : '', '');
  toggle.setAttribute('aria-expanded', String(expanded));
  return counts.length && !expanded ? scoped.filter(row => positive(accountSpend(row))) : scoped;
}

function renderDetail(room) {
  const inRoom = view.scope === 'room' && Boolean(room);
  const accountTab = view.tab === 'accounts';
  const selection = inRoom ? room.roomId : 'all';
  if (view.accountScope !== selection) {
    byId('account-search').value = '';
    detailView.allAccounts = false;
  }
  view.accountScope = selection;
  const session = linkedSpend(room);
  const accountSpend = row => inRoom ? session.get(row.accountId) : collectsAds(row) ? row.costFen : null;
  const scopeAccounts = scopedAccounts(room);
  const scoped = filteredAccounts(scopeAccounts).toSorted(bySpend(accountSpend));
  const filtering = !!byId('account-search').value;
  const listed = listedAccounts(scoped, accountSpend, inRoom);
  byId('account-search-field').hidden = scopeAccounts.length < 2 && !filtering;
  const matches = filtering ? scoped.length : listed.length;
  showMessage('account-matches', filtering || matches > 1 ? `${matches} / ${scopeAccounts.length} 户` : '', '');
  if (!scoped.some(account => account.accountId === view.accountId)) view.accountId = scoped[0]?.accountId ?? null;
  const account = scoped.find(account => account.accountId === view.accountId);
  const daily = day(view.snapshot?.asOf);
  const edition = view.tab;
  const detailScope = JSON.stringify([daily, room?.roomId, room?.startedAt, selection, edition,
    !accountTab && view.accountId, byId('account-search').value]);
  if (detailView.scope !== detailScope) {
    detailView.scope = detailScope;
    detailView.expanded = detailView.review = false;
  }
  const label = tabs.find(tab => tab.dataset.tab === view.tab).textContent;
  byId('room-accounts').disabled = !room;
  byId('room-accounts').setAttribute('aria-pressed', String(inRoom));
  byId('all-accounts').setAttribute('aria-pressed', String(!inRoom));
  byId('account-picker').hidden = accountTab || !account;
  const pickerAccounts = accountTab ? [] : scoped;
  updateRegion('detail-account', JSON.stringify(pickerAccounts.map(({accountId, name}) => [accountId, name])), () => {
    const occurrences = new Map();
    for (const {name} of pickerAccounts) occurrences.set(name, (occurrences.get(name) ?? 0) + 1);
    return pickerAccounts.map(({accountId, name}) => {
      const label = name && occurrences.get(name) === 1 ? name : `${name ?? '广告户'} · ${accountId}`;
      const option = element('option', '', label);
      option.value = accountId;
      return option;
    });
  });
  byId('detail-account').value = accountTab ? '' : view.accountId ?? '';
  byId('detail-account-id').textContent = accountTab ? '' : account?.accountId ?? '';
  const contextAccount = accountTab ? null : account;
  const spending = accountTab && inRoom ? scopeAccounts.filter(row => positive(accountSpend(row))).length : 0;
  showMessage('account-coverage', spending && spending < scopeAccounts.length ?
    `关联 ${scopeAccounts.length} 户 · 本场有消耗 ${spending} 户` : '', '');
  updateRegion('table-context', JSON.stringify([daily, inRoom, accountTab, contextAccount && accountSummary(contextAccount)]), () => {
    const date = daily ? `北京时间 ${daily}` : '北京时间';
    const context = [element('span', '', date)];
    if (accountTab) {
      context.push(element('span', '', inRoom ? '按当前抖音号分版统计' : '当日累计按该户已采集的抖音号分版汇总'));
      context.push(element('span', '', '效果和配置满 120 秒过期，素材满 5 分钟过期。调控须另行核验。'));
      return context;
    }
    context.push(element('span', '', inRoom ? '场次关联户' : '全部授权户'));
    if (contextAccount && collectsAds(contextAccount)) {
      context.push(reportTime(contextAccount), detailTimes(contextAccount), detailAgeLine(contextAccount));
    }
    if (contextAccount) context.push(accountBadges(contextAccount));
    return context;
  });
  const projects = edition === 'standard';
  const index = projects && account?.detail ? projectIndex(account) : null;
  const source = accountTab ? listed.flatMap(row => accountLines(row, room, inRoom, session)) :
    index?.standard ?? list(account?.detail?.[edition]);
  const rows = visibleDetailRows(source, index);
  if (!accountTab) rows.sort(bySpend(adSpend));
  renderTaskReview(index);
  const grants = controlIds();
  const controls = accountTab ? new Map() : controlRows(room, account);
  const inspections = inspectionRows(room, account, edition);
  const reviews = accountTab || controls.size ? new Map() : singleReviewRows(room, account);
  renderSingleReview(room, account, controls, reviews);
  clearTimeout(detailView.expiry);
  if (controls.size || inspections.size) {
    const times = controlTimes(room, account, view.snapshot.asOf, businessNow(), day);
    detailView.expiry = setTimeout(renderWorkspace, times ? times.expiresAt - businessNow() : 0);
  }
  const columns = accountTab ? accountColumns(grants) : [...details.get(edition)];
  byId('control-access').hidden = accountTab || !account;
  const collectionOnly = room && account && manualSpendLink(account, room);
  const byRoom = managedOnly() && grants.includes(view.accountId) && !collectionOnly;
  byId('control-access').textContent = collectionOnly ? '手动关联，仅采集' : !grants.includes(view.accountId) ? '只读' :
    byRoom ? '按场托管' : controls.size ? '可申请调控' : reviews.size ? '需重核，仅可准备' : '场次或明细待核实';
  byId('control-access').className = controls.size || byRoom ? 'tag tag-info' : 'tag';
  if (editions.has(edition)) columns.splice(1, 0,
    column(controls.size ? '投放操作' : reviews.size ? '托管准备与预演' : inspections.size ? '只读核对与预演' : '调控预演',
      row => rowActions(row, room, account, edition, controls, inspections, reviews), 'actions'));
  const tableData = accountTab ? rows.map(({account, ...line}) =>
    [account.name, line, editionKeys.has(account), room && manualSpendLink(account, room)]) : rows;
  const scope = `${room?.roomId}-${room?.startedAt}-${account?.accountId}`;
  const groupFor = index ? projectGroup(index, scope, detailView.expanded,
    row => rowActions(row, room, account, 'task', controls, inspections, reviews)) : null;
  const grouping = index && [rows.map(row => index.issues.get(row)), index.tasks, index.partial, detailView.expanded];
  const sortBy = accountTab ? inRoom ? '本场消耗' : '当日累计' : spendColumn.label;
  updateRegion('detail-data', JSON.stringify([view.tab, tableData, grouping, managedOnly(), accountTab ? [grants,
    inRoom, room?.awemeId, [...session]] :
    [scope, room?.accountIds, directoryReady(), [...inspections.keys()], [...reviews.keys()],
      account?.managedObservations?.map(item => [item.id, item.edition, item.until, item.covered, item.until <= businessNow()]),
      [...controls].filter(([, item]) => item.edition === edition || projects && item.edition === 'task')
        .map(([key, item]) => [key, item.enable, item.parent.bidFen])]]),
    () => {
      stopEditionReads();
      if (!rows.length) return [];
      const data = table(columns, rows, label, groupFor, sortBy);
      if (accountTab) refreshDetailAges(data, businessNow());
      return [data];
    }, tableAnchor);
  if (accountTab) void readVisibleEdition();
  else refreshDetailAges(byId('table-context'), businessNow());
  byId('detail-data').setAttribute('aria-label', `${label}数据`);
  byId('detail-data').hidden = rows.length === 0;
  showTableHint();
  showMessage('detail-empty', rows.length ? '' : filtering && !scoped.length ? '没有符合筛选条件的广告户。' :
    accountTab && filtering ? `匹配 ${scoped.length} 户，点击上方“展开”查看。` :
    accountTab && scoped.length ? `${inRoom ? '本场' : '当日'}暂无已核实的消耗记录。` :
    source.length ? `暂无${sortBy}大于 0 的记录，可展开查看其余明细。` :
    detailEmptyText(account, inRoom, label), '');
}

const tabScroll = () => { byId('detail-data').scrollLeft = 0; byId('detail-data').scrollTop = 0; };

function selectTab(name) {
  view.tab = name;
  for (const tab of tabs) {
    const active = tab.dataset.tab === name;
    tab.tabIndex = active ? 0 : -1;
    tab.setAttribute('aria-selected', String(active));
    if (active) byId('detail-panel').setAttribute('aria-labelledby', tab.id);
  }
}

function setTab(name) {
  const changed = view.tab !== name;
  selectTab(name);
  renderWorkspace();
  if (changed) tabScroll();
}

function refreshTargets() {
  if (!live.desk) {
    const linked = new Set(live.visible.flatMap(room => list(room.accountIds)));
    const all = view.snapshot?.monitoredAwemes === undefined && !rooms().length && view.rooms === 'all' &&
      !byId('room-search').value && !live.status;
    return accounts().filter(row => collectsAds(row) && (all || linked.has(row.accountId)))
      .map(row => row.accountId).filter(isId);
  }
  const scope = filteredAccounts(scopedAccounts(currentRoom())).filter(collectsAds);
  return (view.tab === 'accounts' ? scope : scope.filter(account => account.accountId === view.accountId))
    .map(account => account.accountId).filter(isId);
}

function renderConnection() {
  const status = {
    loading: ['连接中心中', 'neutral'], online: [isDemo() ? '演示数据已载入' : '中心已连接', 'good'],
    offline: [isDemo() ? '演示数据暂不可用' : '中心已断连', 'bad'], reconnecting: ['重新连接中', 'warn'],
  }[view.connection];
  const label = byId('connection-label');
  if (label.textContent !== status[0]) label.textContent = status[0];
  label.dataset.tone = status[1];
  byId('demo-label').hidden = !isDemo();
  const at = clock(view.snapshot?.asOf);
  showMessage('snapshot-time', at ? `快照 ${at}` : '', '');
  byId('snapshot-time').title = timestamp(view.snapshot?.asOf) ?? missing;
  const reconnecting = view.connection === 'reconnecting';
  const waitingDirectory = isOnline() && !directoryReady();
  byId('connection-notice').hidden = view.connection !== 'offline' && !reconnecting && !waitingDirectory;
  const last = timestamp(lastSnapshotAt);
  const directoryMessage = '中心正在核实广告户目录，请稍后重新读取。' + (last ? ' 上次有效快照 ' + last + '。' : '');
  showMessage('connection-message', waitingDirectory ? directoryMessage : view.connectionError, '');
  byId('reconnect').disabled = reconnecting;
  byId('reconnect').textContent = waitingDirectory ? '重新读取' : '重新连接';
  const targets = refreshTargets();
  byId('refresh').disabled = !directoryReady() || view.refreshBusy || !targets.length;
  byId('refresh').title = targets.length ? `当前范围 ${targets.length} 个广告户` : '当前范围暂无可刷新广告户';
  showMessage('refresh-count', targets.length ? `${targets.length} 户` : '', '');
  byId('open-watch').disabled = !view.snapshot || view.watchBusy;
  const reportDay = day(view.snapshot?.asOf);
  byId('report-day').textContent = reportDay ? `北京时间\u3000${reportDay}` : '北京时间';
  syncArchive(view.snapshot, directoryReady(), pageClock.leadMs);
  byId('open-archive').disabled = false;
  syncLearning();
}

function syncLearning() {
  const permission = view.snapshot?.health?.knowledge;
  const visible = view.snapshot?.demo === true || permission?.read === true || permission?.local === true ||
    view.snapshot?.health?.agentContribution?.length > 0;
  const ready = visible && directoryReady() && view.snapshot?.health?.directoryReady === true && accounts().length > 0;
  byId('open-learning').hidden = byId('room-learning').hidden = !visible;
  byId('open-learning').disabled = byId('room-learning').disabled = !ready;
  learning?.sync(ready ? view.snapshot : null, workbench?.operator);
}

async function openLearning(event) {
  if (loadingLearning || event.currentTarget.disabled) return;
  const roomId = event.currentTarget.id === 'room-learning' ? view.roomId : null;
  loadingLearning = true;
  try {
    if (!learning) {
      const {createLearning} = await import('./learning.js');
      learning = await createLearning({
        now: businessNow, timestamp, day, notify: announce, models: usableModels,
        readArchive: (body, signal) => request('/api/archive', body, 20_000, signal, null),
        send: (body, signal) => request('/api/learning', body,
          ({review: 180_000, experiment: 465_000, sync: 60_000, agentFlush: 50_000})[body.action] ?? normalTimeout, signal, null),
      });
    }
    syncLearning();
    if (!roomId || roomId === view.roomId) learning.open(roomId);
  } catch {
    announce('知识库加载失败，请检查本机安装文件后重新打开。', 'bad');
  } finally {
    loadingLearning = false;
  }
}

function renderWorkspace() {
  workbench?.sync();
  renderRooms();
  const room = currentRoom();
  if (stateTimer?.roomId && stateTimer.roomId !== view.roomId) {
    scheduleState(Math.max(0, stateTimer.due - performance.now()), null);
  }
  if (view.preview && !currentPreview(view.preview, room)) {
    byId('preview-dialog').close();
    clearPreview();
  }
  if (live.desk) renderDetail(room);
  renderConnection();
  renderGpt(room);
  renderControls();
  if (byId('watch-dialog').open) renderWatch();
  if (byId('health-dialog').open) renderHealth();
  const selected = activityScope();
  const activityChanged = selected && (stateRead ? stateRead.activityRoom : live.activityRoom) !== selected;
  if (isOnline() && (activityChanged || (stateRead?.scope ?? view.stateScope) !== stateScope())) void syncState(false);
}

function watchDirectory(state) {
  const directory = new Map();
  const entries = state.monitoredAwemes ?? [...state.rooms, ...state.accounts.flatMap(row => list(row.awemes))];
  for (const row of entries) {
    const id = row?.awemeId;
    if (typeof id !== 'string' || !id.trim() || row.valid === false) continue;
    const previous = directory.get(id);
    directory.set(id, {awemeId: id, name: previous?.name || row.name, anchorName: previous?.anchorName || anchorName(row),
      status: 'END'});
  }
  for (const room of state.rooms) {
    const entry = directory.get(room.awemeId);
    if (entry && roomStatuses.has(room.status) && roomRank.indexOf(room.status) < roomRank.indexOf(entry.status)) {
      entry.status = room.status;
    }
  }
  return directory;
}

function watchChoices() {
  const query = searchText(byId('watch-search').value);
  const selected = byId('watch-selected').getAttribute('aria-pressed') === 'true';
  return [...view.monitored.values()].filter(({awemeId, name, anchorName}) =>
    (!selected || view.watchDraft.has(awemeId)) &&
    (!query || [awemeId, name, anchorName].some(value => searchText(value).includes(query))));
}

function renderWatch() {
  const choices = watchChoices();
  const saved = watchedIds();
  const draftCount = [...view.watchDraft].filter(id => view.monitored.has(id)).length;
  const {version, ids} = view.watchBase;
  const changed = version !== (view.snapshot?.watchRevision ?? 0) || draftCount !== view.watchDraft.size ||
    ids.size !== saved.size || [...ids].some(id => !saved.has(id));
  const locked = view.watchBusy || !directoryReady() || changed || !view.monitored.size;
  byId('watch-total').textContent = `共 ${view.monitored.size} 个抖音号`;
  byId('watch-count').textContent = `已选 ${draftCount} 个抖音号`;
  byId('watch-clear').disabled = locked || !draftCount;
  byId('watch-select-visible').disabled = locked || choices.every(row => view.watchDraft.has(row.awemeId));
  byId('watch-remove-all').hidden = saved.size === 0;
  byId('watch-remove-all').disabled = locked;
  byId('watch-save').disabled = locked;
  const message = view.watchBusy ? '正在保存关注…' : !directoryReady() ? '恢复连接并核实监控清单后可保存关注。' :
    changed ? '关注或监控清单已变化，请关闭后重新打开。' : view.watchError;
  showMessage('watch-message', message, !view.watchBusy && (changed || view.watchError) ? 'bad' : '');
  const empty = view.monitored.size ? '没有符合条件的抖音号。' : '当前监控清单中没有可关注的抖音号。';
  updateRegion('watch-choices', choices.length ? JSON.stringify(choices) : empty, () => choices.length ?
    choices.map(watchChoice) : [element('p', 'empty', empty)]);
  for (const input of byId('watch-choices').querySelectorAll('input')) {
    input.checked = view.watchDraft.has(input.value);
    input.disabled = locked;
  }
}

function watchChoice({awemeId, name, anchorName, status}) {
  const input = element('input', '');
  input.type = 'checkbox';
  input.value = awemeId;
  input.dataset.focusKey = awemeId;
  input.addEventListener('change', () => {
    if (input.checked) view.watchDraft.add(awemeId);
    else view.watchDraft.delete(awemeId);
    renderWatch();
  });
  const identity = element('span', 'watch-identity', element('strong', 'entity-name', name || '昵称未记录'));
  if (anchorName && anchorName !== name) identity.append(element('span', 'muted', '主播 ' + anchorName));
  identity.append(element('span', 'entity-id', '抖音号 ' + awemeId));
  const badge = status === 'END' ? tag('未在播', '') : tag(...roomStatuses.get(status));
  return element('label', 'watch-choice', input, identity, badge);
}

function openWatch() {
  view.watchBase = {version: view.snapshot.watchRevision ?? 0, ids: watchedIds()};
  view.watchDraft = new Set(view.watchBase.ids);
  view.watchError = '';
  byId('watch-search').value = '';
  byId('watch-selected').setAttribute('aria-pressed', 'false');
  renderWatch();
  byId('watch-dialog').showModal();
  byId('watch-search').focus();
}

const healthLabels = new Map(Object.entries({
  status: '状态', closed: '已关闭', configured: '已配置', enabled: '已启用', pending: '待处理',
  retrying: '待重试', configuredTasks: '配置任务数', lastReceivedAt: '最近接收', lastCompletedAt: '最近处理',
  lastErrorAt: '最近故障', lastTickAt: '最近采集', lastSuccessAt: '最近成功', startedAt: '启动时间',
  configuredAccounts: '已配置广告户', directory: '广告户目录', costs: '消耗采集', awemes: '抖音号采集',
  required: '需核验户数', requiredAwemes: '其中已核验抖音号', requiredRooms: '其中已覆盖场次',
  rooms: '场次采集', orders: '实单采集', details: '投放明细采集', detail: '投放明细采集',
  accounts: '广告户数', running: '采集中', degraded: '部分采集受影响',
  lastStartedAt: '最近启动采集', lastFinishedAt: '最近完成采集', intervalMs: '采集间隔',
  directoryReady: '广告户目录已验证', directoryAt: '目录更新时间', ordersEnabled: '已启用实单查询',
  throttled: '全局限流', error: '错误信息', collectorError: '采集错误', lastError: '最近错误',
  detailTruncated: '广告明细已截断', timelineError: '趋势记录异常', collection: '采集进度', total: '合计',
  cost: '消耗采集', failed: '失败次数',
}));

function healthEntries(value, prefix) {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value).flatMap(([key, entry]) => {
    if (!healthLabels.has(key)) return [];
    if (key === 'throttled' && prefix) {
      if (measured(entry)) return [[prefix + '受限户数', count(entry)]];
      return typeof entry === 'boolean' ? [[prefix + '局部限流', fieldText(entry)]] : [];
    }
    const label = prefix + (key === 'costs' && measured(entry) ? '日报有金额户数' : healthLabels.get(key));
    if (/error$/iu.test(key)) return [[label, entry ? '异常' : '无']];
    if (entry != null && typeof entry === 'object' && !Array.isArray(entry)) return healthEntries(entry, `${label} / `);
    if (/At$/u.test(key)) return [[label, timestamp(entry) ?? missing]];
    if (/Ms$/u.test(key) && Number.isSafeInteger(entry)) return [[label, `${number.format(entry)} 毫秒`]];
    if (entry == null || typeof entry === 'boolean' || measured(entry)) return [[label, fieldText(entry) ?? missing]];
    return [];
  });
}

function desktopEntries(desktop) {
  if (!desktop || isDemo()) return [];
  const {pending, prepared, browser} = desktop;
  const entries = [['待确认', measured(prepared) ? count(prepared) : '统计异常'],
    ['待核实', measured(pending) ? count(pending) : '统计异常']];
  if (desktop.inspection === true) entries.push(['页面核对', '按需只读']);
  if (browser == null && desktop.inspection !== true) return entries;
  if (browser == null) return [...entries, ['本机浏览器', '尚未使用']];
  if (!positive(browser?.capacity) || browser.running > browser.capacity ||
      !['running', 'queued', 'completed', 'failed', 'oldestWaitMs', 'p95WaitMs', 'p95RunMs'].every(key => measured(browser[key]))) {
    return [...entries, ['本机浏览器', '统计异常']];
  }
  const {running, capacity, queued, completed, failed, oldestWaitMs, p95WaitMs, p95RunMs} = browser;
  const status = queued ? '排队中' : running ? '执行中' : '空闲';
  return [...entries, ['本机浏览器', failed ? status + ' · 有失败记录' : status],
    ['执行中 / 并发上限', `${count(running)} / ${count(capacity)}`], ['排队数', count(queued)],
    ['最长等待', `${count(oldestWaitMs)} 毫秒`], ['完成次数', count(completed)], ['失败次数', count(failed)],
    ['等待时长 P95', `${count(p95WaitMs)} 毫秒`], ['执行时长 P95', `${count(p95RunMs)} 毫秒`]];
}

function keyValue(label, value) {
  return element('div', '', element('dt', '', label), element('dd', '', value));
}

function deviceEntries(asOf) {
  const rows = accounts();
  if (!directoryReady() || !idList(rows.map(row => row.accountId))) return [['本机授权', '待核实']];
  const permitted = managedOnly() ? `可按场托管 ${count(managedIds().length)} 户` : `可调控 ${count(controlIds().length)} 户`;
  const entries = [['本机授权', `可读 ${count(rows.length)} 户，${permitted}`]];
  const status = collectionSummary(rows);
  if (status) entries.push(['投放采集', status]);
  const collecting = rows.filter(collectsAds);
  const empty = collecting.filter(row => emptyReportAt(row) !== null).length;
  if (!collecting.length || !empty && !status) return entries;
  const reported = collecting.filter(row => measured(row.costFen) && positive(row.costAt) && row.costAt <= asOf).length;
  const queried = reported + empty, pending = collecting.length - queried;
  const summary = `日报已查询 ${count(queried)} 户，有金额 ${count(reported)} 户，无记录 ${count(empty)} 户`;
  entries.push(['当日消耗', pending ? `${summary}，待核实 ${count(pending)} 户` : summary]);
  return entries;
}

function closureEntries(data) {
  if (!data?.live || !Array.isArray(data.checkpoints)) return [];
  if (!data.rooms) return [['近 30 天广告收场复核', '暂无授权范围内的收场记录']];
  const observed = ms => measured(ms) ? number.format(ms / 1000) + ' 秒' : '暂无可比记录';
  const ratio = (value, total) => total ? `${value}/${total} 场` : '可比场次为 0';
  const entries = [
    ['近 30 天广告收场复核', `成熟 ${ratio(data.mature, data.rooms)}，待核 ${data.pending} 场`],
    ['收场读数', `无读数 ${data.noReadings} 场，仅一次 ${data.once} 场`],
    ['在播末次至下播初次付费增加', ratio(data.live.lateRooms, data.live.comparableRooms)],
    ['下播后归因付费增加', ratio(data.lateRooms, data.comparableRooms) +
      (data.comparableRooms ? `，增加 ${data.paidDelta} 次` : '')],
    ['下播后消耗变化', ratio(data.spendCorrectedRooms, data.rooms - data.noReadings - data.once)],
    ['零次转为有付费', ratio(data.zeroFlips, data.initialZeroRooms)],
    ['超目标转为达标', ratio(data.riskFlips, data.riskRooms)],
    ['下播至首次观测到付费回补', data.lateRooms ?
      `中位数 ${observed(data.p50Ms)}，P90 ${observed(data.p90Ms)}` : '暂无可比记录'],
    ['单笔广告回传延迟', '平台仅提供累计值，无法核实'],
  ];
  for (const row of data.checkpoints) entries.push([`下播 ${row.minutes} 分钟复核`, row.due ?
    `已读 ${row.observed}/${row.due} 场，缺失 ${row.missing} 场，付费增加 ${ratio(row.lateRooms, row.comparableRooms)}` :
    '暂无到期场次']);
  return entries;
}

function renderHealth() {
  const asOf = view.snapshot?.asOf;
  const connection = byId('connection-label').textContent;
  const {spi, desktop, ...rest} = view.snapshot?.health ?? {};
  const local = [['工作台连接', connection], ['快照时间（北京时间）', timestamp(asOf) ?? missing], ...deviceEntries(asOf)];
  updateRegion('health-local', JSON.stringify(local), () => local.map(([label, value]) => keyValue(label, value)));
  const queue = desktopEntries(desktop);
  byId('desktop-health-title').textContent = desktop?.inspection || desktop?.browser ? 'API 调控与独立页面核对' : 'API 调控';
  byId('health-desktop').hidden = !queue.length;
  updateRegion('health-queue', JSON.stringify(queue), () => queue.map(([label, value]) => keyValue(label, value)));
  for (const [id, health] of [['health-center', rest], ['health-spi', spi]]) {
    const entries = healthEntries(health, '');
    if (id === 'health-center' && directoryReady() && !health.collectorError) {
      entries.push(...closureEntries(health.measurement));
    }
    updateRegion(id, JSON.stringify(entries), () => {
      return entries.length ? [element('dl', 'health-entries', ...entries.map(([label, value]) => keyValue(label, value)))] :
        [element('p', 'muted', '当前快照未记录状态。')];
    });
  }
}

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function request(path, body, timeoutMs, cancel, detailScope, activityRoom) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout;
  const options = {signal, cache: 'no-store', credentials: 'same-origin', redirect: 'error'};
  if (detailScope) options.headers = {'X-Orgalpha-Detail': detailScope};
  if (activityRoom) options.headers['X-Orgalpha-Activity'] = activityRoom;
  if (body !== undefined) {
    options.method = 'POST';
    options.headers = {'Content-Type': 'application/json', 'X-Orgalpha': '2.0'};
    options.body = JSON.stringify(body);
  }
  const acceptClock = pageClock.begin(path !== '/api/state');
  const response = await fetch(path, options);
  const payload = await response.json().catch(error => {
    if (path === '/api/state' && response.ok && (error instanceof TypeError || signal.aborted)) throw error;
    return null;
  });
  if (!response.ok) {
    const error = new ApiError(typeof payload?.error === 'string' ? payload.error : '', response.status);
    const trace = response.headers.get('X-Ocean-Trace');
    if (response.status >= 500 && /^[0-9a-f]{32}$/u.test(trace)) {
      error.message = (error.message || '本次请求未核实。') + ' 排查编号 ' + trace;
    }
    error.disconnected = response.status === 502 && response.headers.get('X-Orgalpha-Disconnected') === '1';
    throw error;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new ApiError('本机服务返回的数据格式无效。', 502);
  signal.throwIfAborted();
  if (!acceptClock(response)) {
    throw new ApiError('本机时间校准异常，本次响应未核实。已提交的操作请按原请求复核。', 502);
  }
  if (path === '/api/state') {
    modes.supported = response.headers.get('X-Orgalpha-Modes') === '1';
    live.activity = response.headers.get('X-Orgalpha-Activity') === '1';
  }
  if (path === '/api/gpt' || path === '/api/gpt/login') payload.loginId = response.headers.get('X-Orgalpha-Login-Id');
  return payload;
}

const read = (path, signal, detailScope) => request(path, undefined, normalTimeout, signal, detailScope);
const post = (path, body, timeout) => request(path, body, timeout, null, null);
const postOperation = body => post('/api/operation', body,
  body.action === 'review' ? 40_000 : body.action === 'confirm' ? 120_000 : normalTimeout);

function errorText(error, fallback) {
  if (error.name === 'TimeoutError') return '本机请求超时，请稍后重试。';
  return error instanceof ApiError && /\p{Script=Han}/u.test(error.message) ? error.message : fallback;
}

async function loadCreation() {
  if (!modes.supported || isDemo() || !directoryReady() || !workbench?.admin && !managedIds().length) return;
  loadingCreation = true;
  try {
    creation = await import('./creation.js');
  } catch {
    creation = null;
  } finally {
    loadingCreation = false;
    renderWorkspace();
  }
}

function readModes(result) {
  const active = new Map(), preferences = new Map();
  const invalid = () => new ApiError('本机场次模式回执不完整，请重新核实。', 502);
  const valid = row => businessId(row?.roomId) && idList(row.accountIds) && row.accountIds.length > 0 &&
    (row.mode === 'analysis' && row.source === 'personal' || row.mode === 'managed' && ['managed', 'creation'].includes(row.source));
  if (result.ok !== true || !Array.isArray(result.rooms) ||
      result.preferences !== undefined && !Array.isArray(result.preferences)) throw invalid();
  for (const row of result.rooms) {
    const whole = row?.source === 'managed' && (row.expiresAt === null || row.runId !== undefined);
    if (!valid(row) || active.has(row.roomId) || row.waiting !== undefined && typeof row.waiting !== 'boolean' ||
        (whole ? !businessId(row.runId) : row.runId !== undefined) ||
        row.expiresAt !== null && !(positive(row.expiresAt) && knownTime(row.expiresAt))) throw invalid();
    active.set(row.roomId, row);
  }
  for (const row of result.preferences ?? []) {
    if (!valid(row) || preferences.has(row.roomId) || !businessId(row.preferenceId) ||
        row.waiting !== undefined && (typeof row.waiting !== 'boolean' || row.source !== 'managed') ||
        ![row.startedAt, row.selectedAt].every(at => positive(at) && knownTime(at)) ||
        !(row.scope === 'room' && row.source !== 'creation' ||
          row.scope === 'single' && row.source !== 'personal' && row.accountIds.length === 1)) throw invalid();
    preferences.set(row.roomId, row);
  }
  return {active, preferences};
}

async function syncModes(policy) {
  if (!modes.supported || !directoryReady() || isDemo() || !rooms().length) {
    modes.scope.clear();
    modes.read?.abort();
    modes.read = null;
    if (!modes.supported || isDemo() || !rooms().length) {
      modes.active = null;
      modes.preferences.clear();
    }
    modes.error = '';
    return;
  }
  const controls = new Set(list(view.snapshot.controlAccountIds));
  const authorized = new Set(list(view.snapshot.health?.managedAuthorizations ?? view.snapshot.health?.managedAccountIds));
  const scope = new Map(rooms().map(row => [row.roomId, JSON.stringify([row.startedAt, row.status, row.anchorId,
    row.awemeId, list(row.accountIds).map(id => [id, controls.has(id), authorized.has(id)])])]));
  let restart = policy === 'restart';
  for (const [id, previous] of modes.scope) {
    if (scope.get(id) === previous) continue;
    modes.scope.delete(id);
    modes.preferences.delete(id);
    restart = true;
  }
  if (modes.stopping || modes.read && !restart) return;
  if (policy === 'reuse' && !restart && modes.active && modes.scope.size === scope.size &&
      roomMode(view.roomId) !== 'unknown') return;
  modes.read?.abort();
  const controller = new AbortController();
  modes.read = controller;
  try {
    const previous = view.sessions;
    const include = !sessionRequest && previous.some(row => row.state === 'running');
    const result = await request('/api/modes', {action: 'list', ...(include && {includeSessions: true})},
      normalTimeout, controller.signal, null);
    if (modes.read !== controller) return;
    Object.assign(modes, readModes(result));
    modes.scope = scope;
    modes.error = '';
    if (include && !sessionRequest && !modes.stopping && view.sessions === previous && result.sessions !== undefined) {
      acceptSessions(result, {action: 'status'});
      if (view.managed) view.managed.ready = true;
      finishSessionRequest(previous, false);
    }
    recoverSessions();
  } catch (error) {
    if (modes.read !== controller) return;
    modes.scope.clear();
    modes.error = errorText(error, '本机场次模式读取失败，暂时无法核实自动任务。');
  } finally {
    if (modes.read === controller) {
      modes.read = null;
      renderWorkspace();
    }
  }
}

function onModesChange() {
  void syncModes('restart');
}

function roomRunId(roomId) {
  const mode = modes.active?.get(roomId);
  if (mode) return mode.runId;
  return view.sessions.find(item => item.roomId === roomId && item.state === 'running' && item.accountIds)?.runId;
}

function openRoomStop(roomId, preferenceId) {
  const room = currentRoom();
  const mode = roomMode(roomId);
  if (!mode || modes.stopping || room?.roomId !== roomId) return;
  const saved = roomPreference(room);
  const forget = mode === 'monitor';
  const waiting = mode === 'waiting' || mode === 'unknown' && saved?.waiting;
  if (forget ? !preferenceId || saved?.preferenceId !== preferenceId : preferenceId) return;
  if (waiting && !saved?.waiting) return;
  const dialog = byId('room-stop-dialog');
  dialog.dataset.roomId = roomId;
  dialog.dataset.mode = mode;
  dialog.dataset.runId = forget || waiting ? '' : roomRunId(roomId) ?? '';
  dialog.dataset.preferenceId = saved?.preferenceId ?? '';
  const state = forget ? '已保留' + preferenceLabel(saved) :
    mode === 'analysis' && !modes.active.get(roomId).waiting ? '定期分析中' : roomModeTag(room)[0];
  byId('room-stop-title').textContent = forget ? '取消已保留的选择' : waiting ? '停止本场托管' : '切回监控';
  byId('room-stop-impact').textContent = forget ?
    '仅取消本机保存的本场' + preferenceLabel(saved) + '选择。监控将继续，广告和历史记录不受影响。' :
    '停止本机在本场的定期分析、全部投放托管和模板新建。' + (saved ? '同时取消已保留的本场选择。' : '') +
    '其他场次不受影响。已投放的广告继续按平台设置投放，已生效的调整不会撤销。';
  byId('room-stop-confirm').textContent = forget ? '确认取消选择' : '确认停止本场自动任务';
  byId('room-stop-context').textContent = `${roomTitle(room)} · 房间 ${roomId} · ${state}`;
  showMessage('room-stop-message', '', '');
  byId('room-stop-cancel').disabled = false;
  byId('room-stop-confirm').disabled = false;
  dialog.showModal();
}

async function stopRoomTasks(body) {
  const {roomId, runId} = body;
  const forget = body.action === 'forget';
  if (!forget) interruptSessionRead();
  modes.read?.abort();
  modes.read = null;
  modes.stopping = roomId;
  renderWorkspace();
  try {
    const result = await post('/api/modes', body, 40_000);
    const {active, preferences} = readModes(result);
    if (active.has(roomId)) throw new ApiError('本场仍有自动任务，请核实本场状态。', 409);
    if (forget && preferences.has(roomId)) throw new ApiError('本场仍有已保留的选择，请重新核实。', 409);
    modes.active = active;
    modes.preferences = preferences;
    modes.error = '';
    if (forget) return;
    view.sessions = view.sessions.filter(row => row.roomId !== roomId || row.state !== 'running');
    const stopped = result.stopped;
    if (!runId) return result.message;
    if (!stopped) return '本机已停止本场自动任务，中心租约与原请求回执仍待核实。平台广告仍可能继续消耗。';
    if (stopped.roomId !== roomId || stopped.runId !== runId || stopped.local !== true || stopped.leaseReleased !== true ||
        typeof stopped.pending !== 'boolean' || stopped.platformPaused !== null) {
      throw new ApiError('本场停止回执不完整，请核实本机任务、中心授权与平台开关。', 502);
    }
    return '本机托管已停止，中心租约已释放。' +
      (stopped.pending ? '已提交的请求待核实，请按原请求号复核。' : '停止时未发现正在等待回执的托管请求。') +
      '平台广告未随托管暂停，仍可能继续消耗，请核实广告开关。';
  } finally {
    modes.stopping = null;
  }
}

async function stopRoom(event) {
  const dialog = byId('room-stop-dialog');
  const {roomId, preferenceId, mode} = dialog.dataset;
  const forget = mode === 'monitor';
  const saved = roomPreference(currentRoom());
  const waiting = mode === 'waiting' || mode === 'unknown' && saved?.waiting;
  const runId = dialog.dataset.runId || undefined;
  if (!event.isTrusted || !dialog.open || modes.stopping || byId('room-stop-confirm').disabled) return;
  byId('room-stop-confirm').disabled = true;
  if (!businessId(roomId) || roomId !== currentRoom()?.roomId || roomMode(roomId) !== mode ||
      (saved?.preferenceId ?? '') !== preferenceId ||
      (forget || waiting ? !businessId(preferenceId) : roomRunId(roomId) !== runId)) {
    showMessage('room-stop-message', '本场状态已变化，请关闭后重新核实。', 'bad');
    return;
  }
  byId('room-stop-cancel').disabled = true;
  showMessage('room-stop-message', forget ? '正在取消选择…' : '正在停止本场自动任务…', '');
  try {
    const action = forget ? 'forget' : 'stop';
    const message = await stopRoomTasks(forget || waiting ? {action, roomId, preferenceId} : {action, roomId, runId});
    dialog.close();
    if (forget) announce('已取消本场保存的选择，继续监控。', '');
    else announce(message || `房间 ${roomId} 已切回监控，已投广告继续按平台设置投放。`, message ? 'bad' : '');
  } catch (error) {
    modes.scope.clear();
    modes.error = errorText(error, forget ? '取消结果待核实，请重新读取本场状态。' : '停止结果待核实，请重新读取本场状态，避免重复提交。');
    showMessage('room-stop-message', modes.error, 'bad');
  } finally {
    byId('room-stop-cancel').disabled = false;
    renderWorkspace();
    if (!dialog.open && live.desk) byId('desk-title').focus({preventScroll: true});
    if (!forget) refreshRoomAnalysis(roomId);
    if (modes.error) onModesChange();
  }
}

async function workspaceRequest(domain, input, signal) {
  if (domain === 'order-settings') {
    if (isDemo() || !directoryReady() || input !== undefined && !workbench?.admin) {
      throw new ApiError('请核对当前设备的管理员权限。', 403);
    }
    return request('/api/order-settings', input, normalTimeout, signal, null);
  }
  if (domain === 'creation') {
    const visible = workbench?.operator?.viewIds.includes(input?.accountId) &&
      accounts().filter(row => row.accountId === input?.accountId).length === 1;
    if (!exactKeys(input, ['action', 'roomId', 'accountId', 'edition', 'requestId']) || input.action !== 'review' ||
        ![input.roomId, input.accountId, input.requestId].every(businessId) || !['standard', 'marketing'].includes(input.edition) ||
        !modes.supported || !directoryReady() || isDemo() || !visible || !workbench?.admin && !managedIds().includes(input.accountId)) {
      throw new ApiError('请核对原新建请求和本机复核权限。', 403);
    }
    return request('/api/creation', input, 130_000, signal, null);
  }
  const extended = domain === 'safety' && ['inspect', 'resolve'].includes(input.action) ||
    domain === 'roster' && input.action === 'sync';
  const timeout = extended ? 120_000 : normalTimeout;
  try {
    const result = await request('/api/workspace', {domain, request: input}, timeout, signal, null);
    if (result.ok !== true || !Object.hasOwn(result, 'data')) throw new ApiError('工作台响应不完整，请重新读取。', 502);
    return result.data;
  } catch (error) {
    signal?.throwIfAborted();
    if (extended && (!error.status || error.status >= 500)) {
      throw new ApiError('处理结果待核实，请重新读取列表，避免重复提交。', error.status || 503);
    }
    throw new ApiError(errorText(error, '工作台请求失败，请检查本机服务。'), error.status || 503);
  }
}

async function loadWorkbench() {
  if (loadingWorkbench || workbench !== undefined || isDemo()) return;
  if (!view.snapshot?.health?.desktop && !(view.connection === 'offline' && byId('analysis-disclosure'))) return;
  loadingWorkbench = true;
  try {
    const {createWorkspace} = await import('./workspace.js');
    workbench = createWorkspace({view, request: workspaceRequest, now: businessNow, notify: announce, submissions, openHistory,
      timestamp, reload: () => void syncState(true), onLive: () => void syncModes('refresh'), render: renderWorkspace});
  } catch {
    workbench = null;
    announce('扩展页面加载失败，请重新打开工作台。', 'bad');
  } finally {
    loadingWorkbench = false;
    renderWorkspace();
  }
}

function usableSnapshot(result) {
  const {monitoredAwemes, watchAwemeIds, watchRevision} = result;
  const legacy = monitoredAwemes === undefined && watchAwemeIds === undefined && watchRevision === undefined;
  const validWatch = legacy ? Array.isArray(result.watch) :
    Array.isArray(monitoredAwemes) && monitoredAwemes.every(row => typeof row?.awemeId === 'string' && row.awemeId.trim()) &&
    Array.isArray(watchAwemeIds) && watchAwemeIds.every(id => typeof id === 'string' && id.trim()) && measured(watchRevision);
  const accountRow = account => {
    if (!isId(account?.accountId) || !belongs(account, account.accountId)) return false;
    const member = item => belongs(item, account.accountId);
    const detail = account.detail;
    return list(account.awemes).every(member) && (!detail || member(detail) &&
      ['standard', 'marketing', 'tasks', 'materials'].every(key => list(detail[key]).every(member)));
  };
  return result.company === 'orgalpha' && result.version === '2.0' && validWatch &&
    Array.isArray(result.accounts) && Array.isArray(result.rooms) &&
    result.accounts.every(accountRow) &&
    result.rooms.every(row => isId(row?.roomId) && (row.company === undefined || row.company === 'orgalpha'));
}

function clearSnapshot() {
  stopEditionReads();
  editionCache.clear();
  live.previous = null;
  closeInspection();
  foldedProjects.clear();
  if (byId('room-stop-dialog').open) byId('room-stop-dialog').close();
  view.snapshot = null;
  view.offlineRoom = null;
  view.monitored.clear();
  view.stateScope = null;
  live.activityRoom = null;
  view.analysis = null;
  view.confirmedGoal = null;
  if (byId('watch-dialog').open) byId('watch-dialog').close();
  if (byId('preview-dialog').open) byId('preview-dialog').close();
  clearPreview();
}

function trendScope(state, room, now) {
  const {accounts, asOf, health, controlAccountIds = []} = state;
  if (state.demo || health?.directoryReady !== true || health.throttled || health.degraded || health.collectorError ||
      health.timelineError || health.detailTruncated || Object.values(health.collection ?? {}).some(row => row?.throttled) ||
      !positive(health.directoryAt) || health.directoryAt > asOf || !positive(asOf) || asOf > now ||
      now - health.directoryAt >= 300_000) return null;
  if (!['LIVING', 'PAUSE'].includes(room.status) || room.endedAt !== null || !businessId(room.roomId) ||
      !businessId(room.anchorId) || typeof room.awemeId !== 'string' || !room.awemeId.trim() ||
      !positive(room.startedAt) || !positive(room.observedAt) || room.startedAt > room.observedAt ||
      room.observedAt > asOf || now - room.observedAt >= 300_000 ||
      state.rooms.filter(row => row.roomId === room.roomId).length !== 1 ||
      !idList(room.accountIds) || !room.accountIds.length) return null;
  const directory = new Map(accounts.map(row => [row.accountId, row]));
  const visible = [...directory.keys()];
  const members = room.accountIds.map(id => directory.get(id));
  if (directory.size !== accounts.length || !idList(visible) || !idList(controlAccountIds) ||
      !members.every(row => row && verifiedLink(row, room)) ||
      !controlAccountIds.every(id => directory.has(id))) return null;
  return JSON.stringify([analysisKey(room, members), anchorName(room), health.ordersEnabled, room.partial,
    visible.sort(), [...controlAccountIds].sort()]);
}

function offlineHistory(room) {
  return !!room && room === view.offlineRoom && !isDemo() && !room.dataIssue && !room.reportRegressed &&
    (room.partial === false || room.spendComplete === true) && list(room.trend).length > 0 &&
    !!trendScope(view.snapshot, room, businessNow());
}

function interruptedTrend(result) {
  const previous = currentRoom();
  if (!directoryReady() && !offlineHistory(previous) || isDemo() ||
      !(result.health?.directoryAt > view.snapshot.health?.directoryAt) ||
      result.asOf < view.snapshot.asOf || !list(previous?.trend).some(row => positive(row?.at) &&
        row.at >= previous.startedAt && row.at <= previous.observedAt)) return null;
  const room = result.rooms.find(row => row.roomId === previous.roomId);
  if (!room || room.observedAt < previous.observedAt ||
      room.trend != null && (!Array.isArray(room.trend) || room.trend.length)) return null;
  const now = businessNow();
  const scope = trendScope(view.snapshot, previous, now);
  return scope && scope === trendScope(result, room, now) ? room.roomId : null;
}

function scheduleState(delay, roomId) {
  clearTimeout(stateTimer?.handle);
  stateTimer = {roomId, due: performance.now() + delay,
    handle: setTimeout(() => void syncState(false), roomId ? 2000 : delay)};
}

function nextStateDelay() {
  if (isOnline()) {
    stateRetry = 0;
    return stateInterval;
  }
  stateRetry = Math.min(60_000, Math.max(stateInterval, stateRetry * 2));
  return stateRetry + Math.floor(Math.random() * 1000);
}

function activityScope() {
  return live.activity && live.desk && document.visibilityState === 'visible' && !byId('workspace-live').hidden &&
    businessId(view.roomId) ? view.roomId : null;
}

function syncState(restart) {
  const scope = stateScope();
  const activityRoom = activityScope();
  const online = navigator.onLine;
  if (stateRead && !restart && stateRead.online === online && stateRead.scope === scope &&
      stateRead.activityRoom === activityRoom) return stateRead.promise;
  const due = stateRead?.pollDue ?? stateTimer?.due;
  const pollDue = !restart && isOnline() && activityRoom && activityRoom !== live.activityRoom && scope === view.stateScope &&
    due > performance.now() ? due : null;
  stateRead?.controller.abort();
  clearTimeout(stateTimer?.handle);
  stateTimer = null;
  const readState = {scope, activityRoom, online, pollDue, roomId: view.roomId, controller: new AbortController()};
  stateRead = readState;
  readState.promise = (async () => {
    let result, trendRoom = null;
    try {
      result = await request('/api/state', undefined, normalTimeout, readState.controller.signal, scope, activityRoom);
      if (stateRead !== readState) return;
      if (!usableSnapshot(result)) {
        clearSnapshot();
        throw new ApiError('中心快照格式无效，请检查企业甲中心版本。', 502);
      }
      const recovered = ['offline', 'reconnecting'].includes(view.connection);
      if (readState.roomId === view.roomId) trendRoom = interruptedTrend(result);
      live.activityRoom = activityRoom === activityScope() ? activityRoom : null;
      if (!live.activityRoom) delete result.deskActivity;
      view.monitored = watchDirectory(result);
      restoreEditions(result);
      view.snapshot = result;
      view.offlineRoom = null;
      view.stateScope = scope;
      view.connection = 'online';
      view.connectionError = '';
      view.denied = false;
      if (!result.health.desktop?.submissionsUnavailable) {
        for (const [id, row] of confirming) if (row.state !== 'submitting') confirming.delete(id);
      }
      if (directoryReady() && positive(result.asOf)) lastSnapshotAt = result.asOf;
      void loadWorkbench();
      if (recovered) announce(result.demo === true ? '演示数据已重新载入。' : '中心已重新连接。', '');
    } catch (error) {
      if (stateRead !== readState) return;
      view.denied = [401, 403].includes(error.status);
      if (view.denied || error.status === 409) clearSnapshot();
      const transient = !result && (error instanceof TypeError || error.name === 'TimeoutError' ||
        error.disconnected || [408, 503, 504].includes(error.status));
      if (!transient || readState.roomId !== view.roomId) view.offlineRoom = null;
      else if (isOnline()) view.offlineRoom = currentRoom();
      view.connection = 'offline';
      void loadWorkbench();
      const message = errorText(error, '暂时无法读取中心状态，请检查本机服务和网络。');
      const asOf = timestamp(view.snapshot?.asOf);
      const last = timestamp(lastSnapshotAt);
      view.connectionError = [message, asOf ? `当前显示 ${asOf} 的快照。` :
        last ? `上次有效快照 ${last}。` : '暂无有效快照。'].join(' ');
      if (error.status === 403 && scope !== 'summary') {
        setTab('accounts');
        void syncState(true);
      }
    } finally {
      if (stateRead === readState) {
        stateRead = null;
        const remaining = pollDue !== null && isOnline() ? Math.max(0, pollDue - performance.now()) : null;
        const delay = nextStateDelay();
        scheduleState(remaining ?? delay, trendRoom);
        void syncModes(remaining === null ? 'refresh' : 'reuse');
        renderWorkspace();
      }
    }
  })();
  return readState.promise;
}

async function saveWatch(awemeIds) {
  if (byId('watch-save').disabled || !byId('watch-dialog').open) return;
  view.watchBusy = true;
  byId('open-watch').disabled = true;
  view.watchError = '';
  renderWatch();
  try {
    const result = await post('/api/watch', {awemeIds, version: view.watchBase.version}, normalTimeout);
    if (result.ok !== true) throw new ApiError('本机服务未确认关注已保存。', 502);
    byId('watch-dialog').close();
    announce(awemeIds.length ? `已关注 ${awemeIds.length} 个抖音号。` : '已取消全部关注。', '');
    await syncState(true);
  } catch (error) {
    if ([401, 403, 409].includes(error.status)) {
      byId('watch-dialog').close();
      announce(error.status === 409 ? '关注或监控清单已变化，请重新打开管理关注。' : '关注权限已变化，请核对授权。', 'bad');
      await syncState(true);
    } else {
      view.watchError = errorText(error, '暂时无法保存关注，请重试。');
      if (!byId('watch-dialog').open) announce(view.watchError, 'bad');
    }
  } finally {
    view.watchBusy = false;
    byId('open-watch').disabled = !view.snapshot;
    if (byId('watch-dialog').open) renderWatch();
  }
}

async function refresh() {
  closeInspection();
  const accountIds = refreshTargets();
  if (!directoryReady() || view.refreshBusy || !accountIds.length) return;
  view.refreshBusy = true;
  renderConnection();
  announce('正在提交刷新请求…', '');
  try {
    const result = await post('/api/refresh', {accountIds}, normalTimeout);
    if (result.ok !== true) throw new ApiError('本机服务未确认刷新请求。', 502);
    announce(`已请求刷新 ${accountIds.length} 个广告户，等待读取结果。`, '');
    await syncState(true);
  } catch (error) {
    announce(errorText(error, '暂时无法请求刷新，请重试。'), 'bad');
  } finally {
    view.refreshBusy = false;
    renderConnection();
  }
}

function inspectionSelection(target) {
  const {roomId, accountId, edition, id} = target;
  const room = currentRoom();
  if (view.accountId !== accountId || room?.roomId !== roomId || view.tab !== 'standard') return null;
  const account = accounts().find(item => item.accountId === accountId);
  const selected = inspectionRows(room, account, edition).get(controlKey(edition, id));
  if (!selected) return null;
  const {row, parent} = selected;
  const signature = JSON.stringify([view.scope, view.tab, day(view.snapshot.asOf), controlIds().includes(accountId),
    room.anchorId, roomTitle(room), room.awemeId, room.startedAt, [...room.accountIds].sort(), account.name,
    parent.id, parent.name, parent.status, parent.enabled, parent.bidFen, parent.budgetFen, row.name,
    row.enabled, row.status, row.reasons, row.settingType, row.cpaRateOnly, row.cpaBidRate, row.deepBidRate, row.rate,
    row.bidFen, row.budgetFen, row.budgetMode, row.audience]);
  return {room, account, parent, row, signature};
}

function currentInspection(job) {
  if (view.inspection !== job || !byId('inspection-dialog').open) return null;
  const selection = inspectionSelection(job.target);
  return selection?.signature === job.signature ? selection : null;
}

function openInspection(target) {
  const selection = inspectionSelection(target);
  if (view.inspection || !selection) return;
  const {room, account, parent, row, signature} = selection;
  view.inspection = {target, signature, controller: new AbortController(), startedAt: null};
  const identity = (name, id) => [name, `ID ${id}`].filter(Boolean).join(' · ');
  const fields = [keyValue('直播场次', identity(roomTitle(room), room.roomId)), keyValue('抖音号', room.awemeId),
    keyValue('广告户', identity(account.name, account.accountId)), keyValue('智擎项目', identity(parent.name, parent.id))];
  if (target.edition === 'task') fields.push(keyValue('定向溢价任务', identity(row.name, row.id)));
  byId('inspection-context').replaceChildren(...fields);
  byId('inspection-submit').hidden = false;
  byId('inspection-submit').disabled = false;
  byId('inspection-dialog').showModal();
}

function closeInspection() {
  const job = view.inspection;
  if (!job) return;
  view.inspection = null;
  job.controller.abort();
  byId('inspection-dialog').close();
  byId('inspection-context').replaceChildren();
  byId('inspection-result').replaceChildren();
  showMessage('inspection-status', '', '');
  byId('inspection-submit').disabled = true;
  byId('inspection-done').hidden = true;
}

const inspectionFields = [
  ['enabled', '任务开关', switchText], ['rate', '溢价比例', value => `${value}%`],
  ['parentBidFen', '项目基价', amount], ['taskBidFen', '任务出价', amount],
];
const inspectionStates = {match: ['一致', 'tag-live'], different: ['存在差异', 'tag-warn'], partial: ['读数缺失', '']};
const exactKeys = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));

function inspectionResult(job, {parent, row}, result) {
  const {target, startedAt} = job;
  const {checkedAt, api, page, comparison} = result;
  const at = businessNow(), task = target.edition === 'task';
  const keys = Object.keys(target);
  if (!exactKeys(result, [...keys, 'ok', 'projectId', 'checkedAt', 'api', 'page', 'comparison']) ||
      result.ok !== true || keys.some(key => result[key] !== target[key]) || result.projectId !== parent.id ||
      !knownTime(checkedAt) || checkedAt < startedAt || checkedAt > at || at - startedAt >= 60_000) return null;
  const validRate = value => Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
  for (const source of [api, page]) {
    if (!exactKeys(source, inspectionFields.map(([key]) => key)) ||
        source.enabled !== null && typeof source.enabled !== 'boolean' ||
        source.rate !== null && !validRate(source.rate) ||
        [source.parentBidFen, source.taskBidFen].some(value => value !== null && !positive(value)) ||
        !task && inspectionFields.slice(1).some(([key]) => source[key] !== null)) return null;
  }
  const rate = task && row.settingType === 'RATIO' && row.deepBidRate == null && validRate(row.rate) &&
    (row.cpaBidRate == null || row.cpaBidRate === row.rate) ? row.rate : null;
  if (api.enabled !== (typeof row.enabled === 'boolean' ? row.enabled : null) || api.rate !== rate ||
      api.parentBidFen !== (task && positive(parent.bidFen) ? parent.bidFen : null) ||
      api.taskBidFen !== (task && positive(row.bidFen) ? row.bidFen : null)) return null;
  const fields = task ? inspectionFields : [['enabled', '项目开关', switchText]];
  const rows = fields.map(([key, label, format]) => {
    const status = api[key] === null || page[key] === null ? 'partial' : api[key] === page[key] ? 'match' : 'different';
    const display = source => source[key] === null ? '未知' : format(source[key]);
    return {label, status, api: display(api), page: display(page)};
  });
  const expected = ['different', 'partial', 'match'].find(status => rows.some(item => item.status === status));
  if (comparison !== expected) return null;
  const readings = table([
    column('核对项', item => element('div', '', element('strong', '', item.label), tag(...inspectionStates[item.status])), ''),
    column('企业甲 API', item => item.api, 'num'), column('本机页面', item => item.page, 'num'),
  ], rows, '企业甲 API 与本机页面读数');
  readings.className = 'inspection-table';
  rows.forEach((item, index) => { readings.tBodies[0].rows[index].className = item.status; });
  return [element('div', 'control-toolbar', tag(...inspectionStates[comparison]),
    element('span', 'inspection-time', `北京时间 ${timestamp(checkedAt)}`)), readings];
}

async function submitInspection(event) {
  const job = view.inspection;
  if (!event.isTrusted || !job || job.startedAt !== null) return;
  if (!currentInspection(job)) return closeInspection();
  job.startedAt = businessNow();
  byId('inspection-submit').disabled = true;
  byId('inspection-submit').hidden = true;
  showMessage('inspection-status', '正在读取本机页面并核对最新场次数据…', '');
  try {
    const response = await request('/api/inspection', job.target, 60_000, job.controller.signal, null);
    if (view.inspection !== job) return;
    const selection = currentInspection(job);
    if (!selection) return closeInspection();
    const result = inspectionResult(job, selection, response);
    if (!result) return showMessage('inspection-status', '核对结果与所选对象或当前读数不符，请刷新后重新核对。', 'bad');
    showMessage('inspection-status', '', '');
    byId('inspection-result').replaceChildren(...result);
  } catch (error) {
    if (view.inspection !== job) return;
    if ([401, 403].includes(error.status)) {
      closeInspection();
      return announce('本机核对权限已变化，请检查设备和广告户授权。', 'bad');
    }
    const message = error.status === 504 || error.name === 'TimeoutError' ? '本次页面核对已超时。' :
      error.status === 429 ? '当前限流或本机浏览器繁忙，请稍后再核对。' :
      error.status === 409 ? '广告户有待处理的操作或场次数据已变化，请刷新后核对。' :
      '未取得可靠的页面读数，请检查本机浏览器登录状态。';
    showMessage('inspection-status', message, 'bad');
  } finally {
    if (view.inspection === job) {
      byId('inspection-done').hidden = false;
      const dialog = byId('inspection-dialog');
      dialog.scrollTop = dialog.scrollHeight;
    }
  }
}

function previewBinding(room, row) {
  return JSON.stringify([room.startedAt, room.anchorId, room.awemeId, row.projectId, row.name, row.enabled]);
}

function currentPreview(selection, room) {
  if (room?.roomId !== selection.roomId) return false;
  const account = linkAccounts(room).find(item => item.accountId === selection.accountId);
  if (!account || !selection.binding) return !!account;
  if (!account.detail) return false;
  const {projects, taskIds, issues} = projectIndex(account);
  const row = (selection.edition === 'task' ? taskIds : projects).get(selection.id);
  return row && !issues.has(row) && previewBinding(room, row) === selection.binding;
}

function openPreview(room, account, edition, row, current) {
  if (!previewAvailable(room, account?.accountId, row.id)) return;
  const binding = current && edition !== 'marketing' ? previewBinding(room, row) : null;
  const selection = {roomId: room.roomId, accountId: account.accountId, edition, id: row.id, binding, pending: false};
  if (!currentPreview(selection, currentRoom())) return;
  view.preview = selection;
  byId('preview-object').textContent = [editions.get(edition), row.name, `ID ${row.id}`].filter(Boolean).join(' · ');
  byId('preview-context').replaceChildren(keyValue('房间 ID', room.roomId), keyValue('广告户号', account.accountId),
    ...(edition === 'task' && businessId(row.projectId) ? [keyValue('智擎项目 ID', row.projectId)] : []),
    keyValue(current ? '当前开关' : '分析时开关', switchText(row.enabled)));
  const form = byId('preview-form');
  form.reset();
  byId('preview-target').disabled = false;
  byId('preview-submit').disabled = false;
  showMessage('preview-result', '', '');
  byId('preview-dialog').showModal();
}

function clearPreview() {
  view.preview = null;
  byId('preview-object').textContent = '';
  byId('preview-context').replaceChildren();
  showMessage('preview-result', '', '');
}

async function submitPreview(event) {
  event.preventDefault();
  const selection = view.preview;
  const target = new FormData(event.currentTarget).get('enabled');
  if (!selection || selection.pending || !['true', 'false'].includes(target)) return;
  const {roomId, accountId, edition, id} = selection;
  const room = currentRoom();
  if (!currentPreview(selection, room) || !previewAvailable(room, accountId, id)) {
    showMessage('preview-result', '场次、广告户或中心连接已更新，请重新选择预演对象。', 'bad');
    return;
  }
  selection.pending = true;
  byId('preview-target').disabled = true;
  byId('preview-submit').disabled = true;
  showMessage('preview-result', '正在获取调控预演…', '');
  try {
    const result = await post('/api/control', {action: 'preview', roomId, accountId, edition, id, enabled: target === 'true'}, normalTimeout);
    if (view.preview !== selection) return;
    if (result.ok !== true || result.executable !== false || result.route !== 'api' || typeof result.message !== 'string') {
      throw new ApiError('本机服务返回的预演结果无效。', 502);
    }
    const output = byId('preview-result');
    output.replaceChildren(element('dl', 'health-entries', keyValue('预计路径', 'API'),
      keyValue('执行状态', '未执行')), element('p', '', result.message));
  } catch (error) {
    if (view.preview === selection) showMessage('preview-result', errorText(error, '暂时无法获取调控预演，请重试。'), 'bad');
  } finally {
    if (view.preview === selection) {
      selection.pending = false;
      byId('preview-target').disabled = false;
      byId('preview-submit').disabled = false;
    }
  }
}

const receiptStates = new Map(Object.entries({prepared: '待确认', pending: '未决', verified: '已核实', unchanged: '无需变更',
  partial: '部分完成', expired: '已过期', cancelled: '已取消', failed: '失败'}));
const confirming = new Map();
const receiptChecks = new Set();
const unresolved = state => ['unknown', 'submitting', 'pending'].includes(state);

function submissions() {
  if (isDemo() || managedOnly()) return [];
  const ids = new Set(controlIds());
  const items = new Map();
  for (const row of [...list(view.snapshot?.health?.desktop?.submissions), ...confirming.values()]) {
    if (!ids.has(row?.accountId) || ![row.requestId, row.roomId, row.id].every(businessId) ||
        !editions.has(row.edition) || !knownTime(row.at) || row.state === 'prepared' ||
        !unresolved(row.state) && !receiptStates.has(row.state)) continue;
    items.set(row.requestId, row);
  }
  return [...items.values()];
}

function pendingSubmission(identity) {
  return submissions().find(row => unresolved(row.state) && row.accountId === identity.accountId &&
    row.id === identity.id && row.edition === identity.edition);
}

async function checkSubmission(row) {
  const {requestId, state, accountId} = row;
  if (receiptChecks.has(requestId) || !submissions().some(item => item.requestId === requestId && item.state === state)) return;
  receiptChecks.add(requestId);
  renderSubmissions();
  try {
    if (unresolved(state)) {
      const result = await postOperation({action: 'review', requestId});
      if (!validReceipt(result, accountId) || result.requestId !== requestId || result.source === 'managed' ||
          result.target.id !== row.id || result.target.roomId !== row.roomId || result.target.edition !== row.edition) {
        throw new ApiError('回执与原请求不符，请查看调控历史。', 502);
      }
      if (controlIds().includes(accountId)) {
        if (live.activity) desk.receipts([result]);
        announce('请求 ' + requestId + ' · ' + (result.state === 'prepared' ? '尚未确认是否提交，请继续按原请求号核实。' :
          result.message), ['verified', 'unchanged'].includes(result.state) ? '' : 'bad');
      }
    } else {
      const result = await postOperation({action: 'acknowledge', requestId, state});
      if (!result.ok || result.requestId !== requestId) throw new ApiError('回执状态已变化，请刷新。', 409);
    }
  } catch (error) {
    announce(controlError(error), 'bad');
  } finally {
    await syncState(true);
    receiptChecks.delete(requestId);
    renderSubmissions();
  }
}

function renderSubmissions() {
  const rows = submissions();
  workbench?.updateSubmissions?.(rows);
  const count = rows.filter(row => unresolved(row.state)).length;
  const unavailable = view.snapshot?.health?.desktop?.submissionsUnavailable;
  const disconnected = !isOnline() && !view.denied && (confirming.size || view.snapshot?.health?.desktop?.submissions?.length);
  byId('submission-inbox').hidden = !rows.length && !unavailable && !disconnected;
  byId('submission-title').textContent = unavailable || disconnected ?
    '调控回执暂时无法核实，恢复后请查看原请求，勿重复提交。' :
    '调控回执 · ' + (count ? count + ' 笔待核实，勿重复提交' : rows.length + ' 笔待查阅');
  updateRegion('submission-list', JSON.stringify([rows, ...receiptChecks]), () => rows.map(row => {
    const {state, requestId, accountId, edition, id} = row;
    const label = state === 'submitting' ? '正在提交' : state === 'unknown' ? '结果待核实' : receiptStates.get(state);
    const history = button('调控历史', 'button', () => openHistory(accountId));
    const check = button(unresolved(state) ? '按原请求只读复核' : '已阅', 'button', () => void checkSubmission(row));
    check.disabled = state === 'submitting' || receiptChecks.has(requestId);
    check.dataset.focusKey = requestId + '/check';
    history.dataset.focusKey = requestId + '/history';
    return element('article', 'control-record', element('div', 'record-heading',
      tag(label, unresolved(state) || ['failed', 'partial'].includes(state) ? 'tag-warn' : ''),
      element('strong', '', '广告户 ' + accountId + ' · ' + editions.get(edition) + ' ' + id), history, check),
      element('p', 'muted', '请求号 ' + requestId + ' · 房间 ' + row.roomId + ' · ' + timestamp(row.at)));
  }));
}

function changeText({target, previous}) {
  if (typeof target.enabled === 'boolean') return `${switchText(previous)} → ${switchText(target.enabled)}`;
  if (target.rate !== undefined) return `${previous}% → ${target.rate}%`;
  const field = target.budgetFen !== undefined ? 'budgetFen' : 'bidFen';
  return `${amountLabels.get(field)} ${amount(previous)} → ${amount(target[field])}`;
}
const routeText = receipt => receipt.route === 'browser' ? '历史浏览器记录' : '中心 API';
const businessNumber = id => {
  const value = byId(id).value.trim();
  return /^[1-9]\d*$/u.test(value) && positive(Number(value)) ? Number(value) : null;
};

function validReceipt(row, accountId) {
  const target = row?.target;
  if (!target || row.ok !== true || target.accountId !== accountId || !editions.has(target.edition) ||
      ![row.requestId, row.projectId, target.roomId, target.id, accountId].every(businessId) ||
      !receiptStates.has(row.state) || !knownTime(row.expiresAt) || !row.expiresAt ||
      typeof row.message !== 'string' || typeof row.parentRequired !== 'boolean' ||
      row.source !== undefined && !['manual', 'managed'].includes(row.source) ||
      row.parentRequired && (row.source === 'managed' || target.edition !== 'marketing' || target.enabled !== true) ||
      row.route !== 'api' && !(row.route === 'browser' && target.edition === 'standard' && typeof target.enabled === 'boolean') ||
      target.edition === 'standard' && row.projectId !== target.id ||
      target.edition !== 'standard' && row.projectId === target.id || Object.keys(target).length !== 5) return false;
  for (const field of amountLabels.keys()) {
    if (Object.hasOwn(target, field)) return controlAmount(target[field]) && controlAmount(row.previous) &&
      (row.source !== 'managed' || target[field] !== row.previous);
  }
  return typeof target.enabled === 'boolean' ? typeof row.previous === 'boolean' :
    target.edition === 'task' && allowedRate(target.rate) && allowedRate(row.previous) &&
    (row.source !== 'managed' || target.rate !== row.previous && Math.abs(target.rate - row.previous) <= 5);
}

function matchesReceipt(row, expected) {
  return validReceipt(row, expected.target.accountId) &&
    ['projectId', 'previous', 'parentRequired', 'requestId', 'expiresAt', 'source', 'route'].every(field =>
      expected[field] === undefined || row[field] === expected[field] || field === 'source' && row.source === undefined) &&
    Object.entries(expected.target).every(([key, value]) => row.target[key] === value);
}

function receiptStatus(row) {
  const stale = row.state === 'prepared' && row.expiresAt <= businessNow();
  const tone = row.state === 'verified' ? 'tag-live' : ['pending', 'partial', 'failed'].includes(row.state) ? 'tag-warn' : '';
  return tag(stale ? '已过期' : receiptStates.get(row.state), tone);
}

function controlError(error) {
  const message = error instanceof ApiError ? errorText(error, '') : '';
  return message || '未收到有效回执，请查看原请求的调控历史，避免重复提交。';
}

function selectedOperation(key, field) {
  const room = currentRoom();
  const account = accounts().find(item => item.accountId === view.accountId);
  const choice = controlRows(room, account).get(key);
  return operationSelection(room, account, choice, key, field);
}

const activationFields = [
  ['budgetFen', '预算'], ['bidFen', '出价'], ['budgetMode', '预算模式'], ['bidField', '出价方式'],
  ['pricing', '计费方式'], ['settingType', '定价模式'], ['rate', '溢价比例'], ['cpaBidRate', '浅层转化比例'],
  ['cpaRateOnly', '仅浅层溢价'], ['deepBidRate', '深层转化比例'], ['parentDeliveryType', '父项目投放类型'],
  ['parentBudgetFen', '父项目预算'], ['parentBidFen', '父项目出价'], ['parentBudgetMode', '父项目预算模式'],
  ['parentBidField', '父项目出价方式'],
];

function activationSettings({edition, row, parent}) {
  const settings = Object.fromEntries(activationFields.map(([key]) => [key, row[key] ?? null]));
  if (edition === 'task') {
    settings.parentBudgetFen = parent.budgetFen ?? settings.parentBudgetFen;
    settings.parentBudgetMode = parent.budgetMode ?? settings.parentBudgetMode;
    settings.parentBidFen = parent.bidFen ?? settings.parentBidFen;
    settings.parentBidField = parent.bidField ?? settings.parentBidField;
  }
  return settings;
}

function activationDifferences(before, after) {
  if (!after) return ['开启金额待核实'];
  const changes = [];
  for (const [key, label] of activationFields) {
    if (before[key] === after[key]) continue;
    const format = value => (key.endsWith('Fen') ? amount(value) : fieldText(value)) ?? missing;
    changes.push(label + ' ' + format(before[key]) + ' → ' + format(after[key]));
  }
  return changes;
}

function operationSelection(room, account, choice, key, field) {
  const rate = field === 'rate';
  if (!choice || amountLabels.has(field) && !editableAmount(choice, field) ||
      rate && (choice.edition !== 'task' || !verifiedPrice(choice.row, choice.parent))) return null;
  const {edition, parentEnabled, enable, parent, linkedPrice} = choice;
  const row = rate ? {...choice.row, rate: observedRate(choice.row.rate)} : choice.row;
  const identity = {accountId: account.accountId, roomId: room.roomId, edition, id: row.id};
  const policy = view.snapshot?.health?.managedPolicy;
  const policyVersion = policy?.policyVersion;
  const settingsVersion = policy && Object.hasOwn(policy, 'manualLimits') ? undefined : policy?.settingsVersion;
  const activation = activationSettings(choice);
  const related = (edition === 'marketing' ? account.detail.marketing : account.detail.tasks)
    .filter(item => item.projectId === row.projectId && (edition === 'standard' || item.id !== row.id))
    .map(item => [item.id, item.enabled]).sort();
  const signature = JSON.stringify([identity, roomTitle(room), account.name, room.anchorId, room.awemeId, room.startedAt, row.projectId,
    row.name, row.enabled, parentEnabled, enable, linkedPrice, activation, related, policyVersion, settingsVersion]);
  const pauseSignature = JSON.stringify([identity, room.anchorId, room.awemeId, room.startedAt, row.projectId,
    row.enabled, parentEnabled, related]);
  return {key, field, edition, identity, signature, pauseSignature, row, enable, parentEnabled, parent, linkedPrice,
    activation, policyVersion, settingsVersion, room, account};
}

function reviewScope(room) {
  const {managedPolicy} = view.snapshot.health;
  return JSON.stringify([day(businessNow()), roomGoalKey(room), managedIds().toSorted(),
    managedPolicy?.policyVersion, managedPolicy?.settingsVersion]);
}

function singleSettings({row, parent}) {
  return JSON.stringify([row.status, row.parentStatus, row.pricing, list(row.reasons).toSorted(),
    parent.status, parent.parentStatus, parent.pricing, list(parent.reasons).toSorted()]);
}

function matchesSingle(op, current) {
  if (!current?.room.orderAnalysis || !op.room.orderAnalysis || op.signature !== current.signature ||
      op.scope !== reviewScope(current.room) || singleSettings(op) !== singleSettings(current)) return false;
  const {account, row, room} = current;
  return [account.detailAt, account.costAt, account.costFen, row.spendFen, row.paid].every(measured) &&
    account.detailAt >= op.account.detailAt && account.costAt >= op.account.costAt && account.costFen >= op.account.costFen &&
    row.spendFen >= op.row.spendFen && row.paid >= op.row.paid && room.observedAt >= op.room.observedAt &&
    (account.costAt !== op.account.costAt || account.costFen === op.account.costFen) &&
    (op.account.metricsAt == null || account.metricsAt >= op.account.metricsAt) &&
    room.orderAnalysis.spendFen >= op.room.orderAnalysis.spendFen && room.orderAnalysis.count >= op.room.orderAnalysis.count;
}

function closeSingleReview() {
  view.singleReview = null;
  byId('single-review').hidden = true;
  showMessage('single-review-status', '', '');
  updateRegion('single-review-choices', '', () => []);
}

function expireSingleReview() {
  closeSingleReview();
  announce('单户准备已超过 3 分钟，未申请托管。请核对本户采集状态后重新选择。', 'bad');
}

function openSingleReview(key) {
  const room = currentRoom();
  const account = accounts().find(row => row.accountId === view.accountId);
  const rows = singleReviewRows(room, account);
  const op = operationSelection(room, account, rows.get(key), key, 'enabled');
  if (!op) return;
  closeSingleReview();
  op.scope = reviewScope(room);
  view.singleReview = {op, tab: view.tab, until: businessNow() + 180_000};
  renderSingleReview(room, account, new Map(), rows);
  byId('single-review').scrollIntoView({block: 'nearest'});
}

function renderSingleReview(room, account, controls, reviews) {
  const request = view.singleReview;
  if (!request) return;
  const {op, tab} = request;
  if (view.tab !== tab || account?.accountId !== op.identity.accountId ||
      room?.roomId !== op.identity.roomId) return closeSingleReview();
  const now = businessNow();
  if (now >= request.until) return expireSingleReview();
  const samples = singleSamples(room, account, now);
  const waiting = samples && account.stale === true ? objectRows(room, account) : reviews;
  const choice = controls.get(op.key) ?? waiting.get(op.key);
  const current = operationSelection(room, account, choice, op.key, 'enabled');
  if (!samples || !matchesSingle(op, current)) {
    closeSingleReview();
    announce('单户准备已结束。场次、授权、采集读数或广告设置有变化，请重新核对。', 'bad');
    return;
  }
  request.op = {...current, scope: op.scope};
  const ready = account.stale === false && controls.has(op.key) && managedReading(room) && fresh(account.costAt, now) &&
    now - Math.min(account.detailAt, samples.liveAt) < 80_000;
  const context = [account.name, account.accountId, editions.get(choice.edition), choice.row.id].filter(Boolean).join(' · ');
  byId('single-review').hidden = false;
  const actions = [];
  if (ready) {
    if (choice.row.enabled) actions.push(['enabled', '启停']);
    if (choice.row.enabled && choice.parentEnabled !== false) {
      for (const [field, label] of amountLabels) if (editableAmount(choice, field)) actions.push([field, label]);
      if (choice.edition === 'task' && percentage(choice.row) && verifiedPrice(choice.row, choice.parent)) actions.push(['rate', '比例']);
    }
  }
  const message = ready ? actions.length ? '已取得新读数，请重新选择操作并确认授权。' :
    '已取得新读数，当前没有可单独调整的项目。' :
    '等待本户在播、消耗与设置更新，最晚等到 ' + clock(request.until) + '。未申请授权。';
  showMessage('single-review-status', context + '。' + message, '');
  updateRegion('single-review-choices', JSON.stringify([op.key, actions]), () => actions.map(([field, label]) =>
    button('核对' + label, 'button table-button', event => {
      if (!event.isTrusted || view.singleReview !== request) return;
      const room = currentRoom(), selected = accounts().find(row => row.accountId === view.accountId);
      if (!renderSingleReview(room, selected, controlRows(room, selected), singleReviewRows(room, selected))) return;
      openOperation(op.key, field, true);
    })));
  return ready;
}

function draftTarget(op) {
  if (amountLabels.has(op.field)) {
    const value = amountInFen('operation-amount');
    return amountIssue(op, op.field, value) ? null : {...op.identity, [op.field]: value};
  }
  if (op.field === 'rate') {
    const rate = businessNumber('operation-rate');
    const bid = calculatedBid(op.parent.bidFen, rate, false);
    return rate !== op.row.rate && bid && !amountIssue(op, 'bidFen', bid) ? {...op.identity, rate} : null;
  }
  if (byId('operation-enable').checked && !byId('operation-enable').disabled) return {...op.identity, enabled: true};
  if (byId('operation-pause').checked && !byId('operation-pause').disabled) return {...op.identity, enabled: false};
  return null;
}

function operationImpact(op, target) {
  if (amountLabels.has(op.field)) {
    const change = target && !op.receipt ? changeText({target, previous: op.row[op.field]}) + '。' : '';
    const effect = op.field === 'budgetFen' ? '调整预算会影响可用投放额度，保留现有预算方式。' :
      op.edition === 'standard' ? '修改项目出价可能同时影响按比例溢价的任务。' : '调整出价会影响竞价，保留现有出价方式。';
    return change + effect + '确认后可能改变实际消耗。';
  }
  if (op.field === 'rate') {
    const bid = calculatedBid(op.parent.bidFen, target?.rate, false);
    const prices = bid ? `按当前项目基价计算，新出价为 ${amount(bid)}。` : '';
    return prices + '增幅变化会影响竞价和实际消耗。本次仅调整百分比，保留出价模式、项目基价、预算和定向设置。';
  }
  if (!target) return '核对调控只申请本次确认，确认执行后将改变真实广告的投放状态。';
  if (target.enabled) {
    const bound = op.receipt?.activation ?? op.activation;
    let parent = '';
    if (target.edition === 'task') {
      parent = '父项目预算 ' + (amount(bound.parentBudgetFen) ?? missing) + '，项目基价 ' + (amount(bound.parentBidFen) ?? missing) + '。';
    } else if (target.edition === 'marketing' && op.parentEnabled === false) {
      const terms = [];
      if (bound.parentBudgetMode === 'BUDGET_MODE_INFINITE') terms.push('不限预算');
      else if (bound.parentBudgetFen != null) terms.push((fieldText(bound.parentBudgetMode) ?? '预算') + ' ' +
        (amount(bound.parentBudgetFen) ?? missing));
      if (bound.parentBidFen != null) terms.push('出价 ' + (amount(bound.parentBidFen) ?? missing));
      parent = '本次还需开启父项目' + (terms.length ? '，父项目' + terms.join('，') : '') + '。';
    }
    return '本次确认' + (fieldText(bound.budgetMode) ?? '预算') + ' ' + (amount(bound.budgetFen) ?? missing) +
      '，出价 ' + (amount(bound.bidFen) ?? missing) + '。' + parent +
      '开启后可能立即产生消耗。预算、出价、关联对象或授权策略变化后须重新确认。';
  }
  if (target.edition === 'task') return '暂停此定向溢价任务后，智擎项目仍可投放并产生消耗。';
  return target.edition === 'standard' ? '暂停项目将影响项目下所有任务。已产生的消耗仍会结算。' :
    '仅暂停所选单元，其他单元仍可投放。已产生的消耗仍会结算。';
}

function protectionImpact(target) {
  if (!target || target.enabled === true) return '';
  const grants = workbench?.protectedObjects?.(target.accountId);
  if (!grants) return ' 本户独立止损状态待核实。取消或超时会保留原保护，提交前请核查本对象及关联任务的止损授权。';
  return grants.map(grant => {
    const affected = grant.roomId === target.roomId && (grant.edition === target.edition && grant.id === target.id ||
      grant.edition === 'task' && target.edition === 'standard' && grant.projectId === target.id);
    const state = grant.status !== 'armed' ? '暂停结果待核实，请先核对原请求。' : affected ?
      '预备、取消或超时均保留止损。正式提交后原止损将撤销，核实暂停前广告仍可消耗。' :
      '此次操作会保留原止损。该对象仍可能继续消耗。';
    return ' 场次 ' + grant.roomId + ' 的' + editions.get(grant.edition) + ' ' + grant.id + ' 已有独立止损。' + state;
  }).join('');
}

function manualActivationIssue({edition, row, parent}, policy, account) {
  if (edition === 'standard' && !['bid', 'cpa_bid'].includes(row.bidField)) {
    return '智擎项目出价方式未核实，暂不可开启。';
  }
  if (edition === 'task' && !fixedTaskPrice(row) && (parent.bidField !== 'cpa_bid' || !verifiedPrice(row, parent))) {
    return '任务定价方式未核实，或按项目基价和溢价比例折算的出价与任务原价不符，暂不可开启。';
  }
  if (edition === 'marketing') {
    const pricing = row.bidField === 'bid' ? ['PRICING_CPC', 'PRICING_CPM'] :
      row.bidField === 'cpa_bid' ? ['PRICING_OCPC', 'PRICING_OCPM'] : null;
    if (!pricing || row.pricing != null && !pricing.includes(row.pricing)) {
      return '单元独立出价方式未核实，暂不可开启。请核对单元出价字段和计费方式。';
    }
  }
  if (!policy) return '';
  if (!policy.actions?.includes('enable')) return '项目未授权开启广告。';
  const {budgetFen, bidFen} = account?.rules ?? {};
  if (!budgetFen || !bidFen) return '人工开启需本户同时具备预算和出价额度。';
  if (edition === 'marketing' && row.parentEnabled === false) {
    const {parentBudgetMode, parentBudgetFen, parentBidField, parentBidFen} = row;
    if ((parentBudgetMode != null || parentBudgetFen != null) &&
        (!['BUDGET_MODE_DAY', 'BUDGET_MODE_TOTAL'].includes(parentBudgetMode) ||
          !controlAmount(parentBudgetFen) || parentBudgetFen > budgetFen.maxValueFen)) {
      return '父项目预算未核实或超出人工上限，暂不可连带开启。';
    }
    if ((parentBidField != null || parentBidFen != null) &&
        (!['bid', 'cpa_bid'].includes(parentBidField) || !controlAmount(parentBidFen) || parentBidFen > bidFen.maxValueFen)) {
      return '父项目出价未核实或超出人工上限，暂不可连带开启。';
    }
  }
  const project = edition === 'task' ? parent : row;
  if (!['BUDGET_MODE_DAY', 'BUDGET_MODE_TOTAL'].includes(project.budgetMode) ||
      edition === 'task' && (row.budgetMode !== 'BUDGET_MODE_SET' || row.bidFen > Math.min(row.budgetFen, parent.budgetFen))) {
    return '人工开启需核实有限预算，任务出价不得超过任务或父项目预算。';
  }
  const rows = edition === 'task' ? [row, parent] : [row];
  if (rows.some(item => !positive(item.budgetFen) || !positive(item.bidFen) ||
      item.budgetFen > budgetFen.maxValueFen || item.bidFen > bidFen.maxValueFen)) {
    return '广告或父项目的预算、出价超出人工开启上限或尚未核实。';
  }
  return '';
}

function projectActionIssue({field, row, parent}, target, policy) {
  if (!policy) return '';
  if (field === 'enabled') return target?.enabled === false && !policy.actions?.includes('disable') ? '项目未授权暂停广告。' : '';
  if (!policy.actions?.includes(field)) return '项目未授权调整' + (field === 'rate' ? '溢价比例' : amountLabels.get(field)) + '。';
  if (!target) return '';
  const kind = field === 'rate' ? 'bidFen' : field;
  const to = field === 'rate' ? calculatedBid(parent.bidFen, target.rate, false) : target[kind];
  const cap = kind === 'budgetFen' ? policy.maxBudgetFen : policy.maxBidFen;
  if (field === 'rate' && !cap && to <= row.bidFen) return '';
  return to <= row[kind] && to > cap ? '目标' + amountLabels.get(kind) + '仍高于项目上限 ' + amount(cap) + '，请继续下调。' : '';
}

function operationFunding(op, target) {
  const policy = view.snapshot?.health?.managedPolicy;
  const {room, row, identity, field, parent} = op;
  const split = policy && Object.hasOwn(policy, 'manualLimits');
  const limits = byId('operation-limits'), ai = byId('operation-limit-ai');
  limits.hidden = !policy;
  const account = accountFunding(policy, room, identity.accountId, !op.singleOnly);
  const canEnable = field === 'enabled' && !op.singleOnly && op.enable && (!row.enabled || op.parentEnabled === false);
  const enableIssue = canEnable ? manualActivationIssue(op, policy, account) : '';
  byId('operation-enable').disabled = !canEnable || !!enableIssue;
  const pauseIssue = field === 'enabled' && row.enabled ? projectActionIssue(op, {enabled: false}, policy) : '';
  byId('operation-pause').disabled = !row.enabled || !!pauseIssue;
  if (!policy) return !op.receipt && target?.enabled !== false ? enableIssue : '';
  const fields = field === 'enabled' ? ['budgetFen', 'bidFen'] : [field === 'rate' ? 'bidFen' : field];
  byId('operation-limit-title').textContent = op.singleOnly ? '单户托管 · 仅可暂停或下调' :
    split ? '人工调控 · 与 AI 分别累计上调' : '人工调控 · 沿用 AI 限额并共用累计额度';
  byId('operation-limit-value').textContent = op.singleOnly ? '上调需另行申请整场增长授权。' :
    fundingText(account, fields) + (field === 'rate' ? '溢价按等效出价核算。' : '');
  ai.hidden = !split && !op.singleOnly;
  if (!ai.hidden) byId('operation-limit-ai-value').textContent = fundingText(accountFunding(policy, room, identity.accountId, false), fields);
  if (op.receipt) return '';
  const issue = projectActionIssue(op, target, policy);
  if (issue || op.singleOnly || target?.enabled === false) return issue;
  if (!target || field === 'enabled') return canEnable ? enableIssue : pauseIssue;
  const [kind] = fields;
  const to = field === 'rate' ? calculatedBid(parent.bidFen, target.rate, false) : target[kind];
  const from = row[kind];
  if (to <= from) return '';
  const rule = account?.rules[kind];
  if (!rule) return '本户未取得该项人工上调额度，仍可按权限下调。';
  const ratio = Number(BigInt(from) * BigInt(rule.maxIncreaseBps) / 10000n);
  const available = Math.min(rule.maxValueFen - from, ratio, rule.maxIncreaseFen, account.remaining[kind]);
  if (to - from <= available) return '';
  return available > 0 ? '超出人工上调额度，按当前限额本次最多增加 ' + amount(available) + '。' :
    '当前金额已达上限或人工上调额度不足，仍可按权限下调。';
}

function openOperation(key, field, singleOnly) {
  const op = selectedOperation(key, field);
  if (!op || view.operation) return;
  const {row, identity, account, room, parentEnabled, parent} = op;
  const pending = pendingSubmission(identity);
  if (pending) {
    announce('此对象的请求 ' + pending.requestId + ' 仍待核实，请按原请求号查阅，勿重复提交。', 'bad');
    openHistory(identity.accountId);
    return;
  }
  if (singleOnly) {
    if (op.key !== view.singleReview?.op.key) return;
    op.singleOnly = true;
  }
  op.scope = reviewScope(room);
  closeSingleReview();
  view.operation = op;
  const label = amountLabels.get(field);
  byId('operation-title').textContent = label ? '修改' + label : field === 'rate' ? '修改定向溢价比例' : '正式启停';
  byId('operation-amount-label').textContent = label ? `目标${label}（元）` : '';
  byId('operation-object').textContent = `${editions.get(identity.edition)} · ${row.name ?? '名称未记录'}`;
  const entries = [keyValue('直播场次', `${roomTitle(room)} · ${room.roomId}`),
    keyValue('广告户', `${account.name ?? '名称未记录'} · ${account.accountId}`), keyValue('对象 ID', row.id)];
  if (parentEnabled !== null) entries.push(keyValue('父项目', `${row.projectId} · ${switchText(parentEnabled)}`));
  entries.push(keyValue('当前开关', switchText(row.enabled)));
  const budget = row.budgetMode === 'BUDGET_MODE_INFINITE' ? '不限预算' : amount(row.budgetFen) ?? missing;
  if (field === 'rate') {
    entries.push(keyValue('原溢价比例', `${row.rate}%`), keyValue('项目基价', amount(parent.bidFen) ?? missing),
      keyValue('任务出价（计算一致）', amount(row.bidFen)), keyValue('任务预算', budget));
  } else {
    if (label) entries.push(keyValue('预算方式', fieldText(row.budgetMode) ?? missing),
      keyValue('出价方式', bidMode(row)));
    if (label && identity.edition === 'task') entries.push(keyValue('项目预算', parent.budgetMode === 'BUDGET_MODE_INFINITE' ?
      '不限预算' : amount(parent.budgetFen) ?? missing));
    entries.push(keyValue('预算 / 出价', `${budget} / ${amount(row.bidFen) ?? missing}`));
  }
  entries.push(keyValue('当日消耗', amount(row.spendFen) ?? missing), keyValue('明细（北京时间）', timestamp(account.detailAt)));
  byId('operation-context').replaceChildren(...entries);
  byId('operation-limit-ai').open = false;
  for (const id of ['operation-enable', 'operation-pause', 'confirm-parent', 'confirm-impact']) byId(id).checked = false;
  byId('operation-rate').value = '';
  byId('operation-amount').value = '';
  renderOperation(op);
  byId('operation-dialog').showModal();
  if (label) byId('operation-amount').focus({preventScroll: true});
}

function closeOperation() {
  if (view.operation?.submitted && view.operation.busy && controlIds().includes(view.operation.identity.accountId)) {
    announce('调控请求 ' + view.operation.receipt.requestId + ' 仍在处理中。关窗不会撤回提交，请在调控回执中核实。', 'bad');
  }
  clearTimeout(view.operation?.timer);
  view.operation = null;
  byId('operation-dialog').close();
  for (const id of ['operation-object', 'operation-context', 'operation-receipt', 'parent-impact', 'operation-message',
    'operation-limit-title', 'operation-limit-value', 'operation-limit-ai-value']) byId(id).replaceChildren();
  for (const id of ['confirm-parent', 'confirm-impact']) byId(id).checked = false;
}

function renderOperation(op) {
  clearTimeout(op.timer);
  const ticket = op.receipt;
  const prepared = ticket?.state === 'prepared';
  const target = ticket?.target ?? draftTarget(op);
  if (!op.invalid && !op.submitted && (!ticket || prepared)) {
    if (pendingSubmission(op.identity)) op.invalid = '此对象另有调控回执待核实，请按原请求号复核。';
    const current = selectedOperation(op.key, op.field);
    const pause = target?.enabled === false || !target && op.field === 'enabled' && op.row.enabled;
    const changed = pause ? current?.pauseSignature !== op.pauseSignature : current?.signature !== op.signature;
    const differences = [];
    if (target?.enabled === true) {
      if (changed && current) differences.push(...activationDifferences(op.activation, current.activation));
      if (!changed && prepared) {
        differences.push(...activationDifferences(op.activation, ticket.activation));
        if (op.policyVersion && ticket.policyVersion !== op.policyVersion ||
            op.settingsVersion && ticket.settingsVersion !== op.settingsVersion) differences.push('授权策略已变化');
      }
    }
    if (changed || differences.length) {
      op.invalid = (differences.join('，') || '场次、授权或广告明细已变化') + '，请重新核对。';
    }
    if (prepared && ticket.expiresAt <= businessNow()) op.invalid = '本次确认已过期，请刷新后重新核对。';
    if (!op.invalid && prepared) op.timer = setTimeout(() => renderOperation(op), ticket.expiresAt - businessNow());
  }
  const ready = !op.invalid && !op.busy && !op.submitted;
  const fundingIssue = operationFunding(op, target);
  byId('operation-direction').hidden = op.field !== 'enabled' || !!ticket;
  byId('operation-direction').disabled = !ready;
  byId('operation-percentage').hidden = op.field !== 'rate' || !!ticket;
  byId('operation-money').hidden = !amountLabels.has(op.field) || !!ticket;
  byId('operation-amount').disabled = !ready;
  byId('operation-rate').disabled = !ready;
  byId('operation-prepare').hidden = !!ticket || !!op.invalid || !!op.singleOnly;
  byId('operation-prepare').disabled = !!op.singleOnly || !ready || !target || !!fundingIssue;
  const manage = byId('operation-manage');
  manage.hidden = !!ticket || !ready || !managedIds().includes(op.identity.accountId) || managedOnly();
  manage.disabled = manage.hidden || !singleGrant(op, target);
  manage.title = manage.disabled ? '单户托管仅支持暂停或下调。请核对本场模式、广告开关及归因数据。单次调幅最多 5 个百分点。' :
    '只授权此户、此对象和当前选择的调整，最多操作一次';
  byId('operation-impact').textContent = operationImpact(op, target) + (!op.submitted ? protectionImpact(target) : '');
  byId('operation-consent').hidden = !prepared || !ready;
  byId('parent-consent').hidden = !ticket?.parentRequired;
  byId('operation-confirm').hidden = !prepared || !ready;
  byId('operation-confirm').disabled = !prepared || !ready || !byId('confirm-impact').checked ||
    ticket.parentRequired && !byId('confirm-parent').checked;
  byId('operation-cancel').hidden = !prepared || !!op.busy || !!op.submitted || ticket.expiresAt <= businessNow();
  byId('operation-review').hidden = !(ticket?.state === 'pending' || prepared && op.submitted) || !!op.busy;
  byId('operation-history').hidden = !!op.busy || !op.invalid && (!ticket || prepared);
  const problem = op.invalid || op.error || fundingIssue;
  const rate = businessNumber('operation-rate');
  const hint = amountLabels.has(op.field) ? amountIssue(op, op.field, amountInFen('operation-amount')) :
    op.field === 'rate' && !target && allowedRate(rate) && rate !== op.row.rate ?
    (calculatedBid(op.parent.bidFen, rate, false) ? amountIssue(op, 'bidFen', calculatedBid(op.parent.bidFen, rate, false)) :
      '目标计算出价须为安全范围内的整数分，请更换目标比例。') : '工作台支持 5% 至 50% 的整数增幅，请填写与原值不同的百分数。';
  const invalidAmount = amountLabels.has(op.field) && !target && byId('operation-amount').value.trim();
  showMessage('operation-message', op.busy || problem || (op.field !== 'enabled' && !target ? hint : ''), problem || invalidAmount ? 'bad' : '');
  if (!ticket) return;
  byId('parent-impact').textContent = `我另行授权开启父项目 ${ticket.projectId}（关闭 → 开启）。项目下已开启的单元可能产生实际消耗。`;
  const state = op.submitted && prepared ? tag('结果待核实', 'tag-warn') : receiptStatus(ticket);
  const summary = element('dl', 'health-entries',
    keyValue('原值 → 目标值', element('strong', '', changeText(ticket))),
    keyValue('请求号', ticket.requestId), keyValue('确认截止（北京时间）', timestamp(ticket.expiresAt)),
    keyValue(routeText(ticket), state));
  if (ticket.parentRequired) summary.prepend(keyValue('父项目联动', `${ticket.projectId} · 关闭 → 开启`));
  byId('operation-receipt').replaceChildren(summary, element('p', 'form-message',
    prepared && (!ready || op.submitted) ? '' : ticket.message));
}

async function submitOperation(event) {
  const op = view.operation;
  if (!event.isTrusted || !op || op.busy || op.singleOnly) return;
  renderOperation(op);
  const node = event.currentTarget;
  if (node.disabled || node.hidden) return;
  const action = node.id.slice('operation-'.length);
  const ticket = op.receipt;
  const target = ticket?.target ?? draftTarget(op);
  const expected = ticket ?? {target, source: 'manual', projectId: op.row.projectId, previous: op.row[op.field],
    parentRequired: target.edition === 'marketing' && target.enabled === true && !op.parentEnabled};
  const body = action === 'prepare' ? {action, target} : {action, requestId: ticket.requestId};
  if (action === 'confirm') {
    body.confirmParentId = ticket.parentRequired ? ticket.projectId : null;
    op.submitted = true;
    confirming.set(ticket.requestId, {...op.identity, requestId: ticket.requestId, state: 'submitting', at: businessNow()});
    renderSubmissions();
  }
  op.busy = action === 'confirm' ? '正在提交，等待中心独立回读。关闭窗口不会撤回请求，请在调控回执中核实。' : '正在核对原请求…';
  op.error = '';
  renderOperation(op);
  try {
    const result = await postOperation(body);
    if (result.route !== 'api' || !matchesReceipt(result, expected) || result.state === 'prepared' &&
        (action !== 'prepare' || result.expiresAt - businessNow() > 90_000)) throw new ApiError('回执与本次调控不符，请查看调控历史。', 502);
    op.receipt = result;
    const visible = controlIds().includes(target.accountId);
    if (visible && live.activity) desk.receipts([result]);
    if (visible && view.operation !== op) {
      const message = result.state === 'prepared' ? '已预备，未提交。可在调控历史取消授权。' : result.message;
      announce('调控请求 ' + result.requestId + ' · ' + message, ['pending', 'partial', 'failed'].includes(result.state) ? 'bad' : '');
    }
    op.invalid = '';
    if (action !== 'confirm' && (result.state === 'verified' || result.state === 'partial' ||
        live.activity && result.state !== 'prepared')) void syncState(true);
  } catch (error) {
    op.error = controlError(error);
    if (view.operation !== op && action === 'confirm') announce('调控结果待核实，勿重复提交。请查阅原请求回执。', 'bad');
    if (action !== 'review') op.invalid = op.error;
    if ([401, 403].includes(error.status)) void syncState(true);
  } finally {
    op.busy = '';
    if (view.operation === op) renderOperation(op);
    if (action === 'confirm') {
      const entry = confirming.get(ticket.requestId);
      if (entry) entry.state = op.receipt.state === 'prepared' ? 'unknown' : op.receipt.state;
      renderSubmissions();
      await syncState(true);
      renderSubmissions();
    }
  }
}

function optionsFor(id, choices, placeholder) {
  const picker = byId(id);
  const selected = picker.value;
  const entries = placeholder ? [['', placeholder], ...choices] : choices;
  updateRegion(id, JSON.stringify(entries), () => entries.map(([value, label]) => Object.assign(element('option', '', label), {value})));
  picker.value = entries.some(([key]) => key === selected) ? selected : entries[0]?.[0] ?? '';
}

const accountChoices = ids => accounts().filter(account => ids.includes(account.accountId))
  .map(account => [account.accountId, `${account.name ?? '广告户'} · ${account.accountId}`]);

function historyEntry(row, history) {
  const {target} = row;
  const change = changeText(row);
  const header = element('div', 'record-heading', receiptStatus(row),
    element('strong', '', `${editions.get(target.edition)} ${target.id} · ${change}`));
  const pending = row.state === 'pending';
  const expired = row.state === 'prepared' && row.expiresAt <= businessNow();
  const message = element('p', '', expired ? '本次确认已过期。' : row.message);
  if (pending || !managedOnly() && row.route === 'api' && row.state === 'prepared' && !expired) {
    const action = button(pending ? '只读复核' : '取消授权', 'button', () => void loadHistory(row));
    action.disabled = history.busy;
    header.append(action);
    if (!pending) history.prepared.push({row, action, header, message});
  }
  const source = row.source === 'managed' ? '托管 · ' : row.source === 'manual' ? '手工 · ' : '';
  const card = element('article', 'control-record', header, element('p', '', `请求号 ${row.requestId} · ${source}${routeText(row)}`),
    element('p', 'muted', `房间 ${target.roomId} · 项目 ${row.projectId}${row.parentRequired ? '（连带开启）' : ''}`),
    element('p', 'muted', ['北京时间', row.createdAt && '申请 ' + timestamp(row.createdAt), '确认截止 ' + timestamp(row.expiresAt),
      row.sentAt && '提交 ' + timestamp(row.sentAt), row.observedAt && (row.recheckedAt ? '历史核实 ' : '回读 ') + timestamp(row.observedAt),
      row.recheckedAt && '现值复核 ' + timestamp(row.recheckedAt)].filter(Boolean).join(' · ')),
    message);
  if (row.state === 'verified' || pending && row.source === 'managed') history.observations.push({row, card});
  return card;
}

const observationActions = {enable: '开启', pause: '暂停', bid: '出价', budget: '预算', adjust: '调幅'};

function managedEffect(row, at) {
  const {until, pending, before, after, delta, delayMs, covered, coverageDelayMs, readDelayMs} = row;
  const state = pending ? '回执未决，暂不计时' : covered ? '主要数据已覆盖' : at < until ? '观察中' : '等待数据覆盖';
  const title = observationActions[row.action] + '后观察 · ' + state;
  const node = element('section', 'insight-change', element('strong', '', title));
  if (!pending) {
    const seconds = ms => Math.ceil(ms / 1000) + ' 秒';
    const delay = covered ? '覆盖延迟 ' + seconds(coverageDelayMs) :
      delayMs == null ? '覆盖进度待核' : delayMs ? '数据滞后 ' + seconds(delayMs) : '';
    node.append(element('p', 'form-message', ['观察截止 ' + timestamp(until) + '（北京时间）',
      '回读用时 ' + seconds(readDelayMs), delay].filter(Boolean).join(' · ')));
  }
  function column(name, key, format, stamp) {
    const render = sample => (clock(sample?.[stamp]) ?? '时间待核') + ' · ' +
      (measured(sample?.[key]) ? format(sample[key]) : '缺数');
    const change = measured(delta?.[key]) ? '+' + format(delta[key]) : '不可比';
    return element('div', 'insight-change-column', element('strong', '', name + ' ' + change),
      element('span', '', '操作前 ' + render(before)), element('span', '', '操作后 ' + render(after)));
  }
  node.append(element('div', 'insight-change-metrics',
    column('广告当日消耗', 'adSpendFen', amount, 'adAt'),
    column('本场核算消耗', 'spendFen', amount, 'through'),
    column('本场归因付费', 'count', count, 'through'),
    column('广告当日展示', 'shows', count, 'adAt'), column('广告当日点击', 'clicks', count, 'adAt')));
  const tips = [row.missing && '有数据缺口或跨日，缺数不按零计，暂不判断效果。', row.interference && !pending && '存在同期干扰，效果未定。',
    !covered && '等待回读和数据覆盖后再判断。', '整场变化不能归因于单次调控。'];
  node.append(element('p', 'form-message', tips.filter(Boolean).join('')));
  return node;
}

function refreshHistory(history) {
  clearTimeout(history.timer);
  const at = businessNow();
  let next = Infinity;
  history.prepared = history.prepared.filter(({row, action, header, message}) => {
    if (row.expiresAt <= at) {
      header.firstElementChild.replaceWith(receiptStatus(row));
      action.remove();
      message.textContent = '本次确认已过期。';
      return false;
    }
    next = Math.min(next, row.expiresAt);
    return true;
  });
  if (next !== Infinity) history.timer = setTimeout(() => refreshHistory(history), Math.min(next - at, 90_000));
  if (history.snapshot === view.snapshot || !controlIds().includes(history.accountId)) return;
  history.snapshot = view.snapshot;
  const account = accounts().find(row => row.accountId === history.accountId);
  const watches = new Set(list(account?.managedObservations).filter(row => !history.roomId || row.roomId === history.roomId));
  for (const item of history.observations) {
    item.node?.remove();
    const {target, sentAt, source} = item.row;
    const watch = source === 'managed' && [...watches].find(row => row.roomId === target.roomId && row.id === target.id &&
      row.edition === target.edition && row.sentAt === sentAt);
    if (watch) watches.delete(watch);
    item.node = watch ? managedEffect(watch, at) : source === 'managed' ?
      element('p', 'form-message', '缺少对应的场次观察数据，暂不判断效果。') : observationFor(item.row, view.snapshot);
    if (item.node) item.card.append(item.node);
  }
  history.shared?.remove();
  const active = [...watches].filter(row => !row.covered);
  if (active.length) {
    history.shared = element('section', '', ...active.map(row => {
      const field = {bid: 'bidFen', budget: 'budgetFen', adjust: 'rate'}[row.action] ?? 'enabled';
      const change = changeText({target: {[field]: row.to}, previous: row.from});
      return element('article', 'control-record', element('strong', '',
        '本户观察 · 房间 ' + row.roomId + ' · ' + editions.get(row.edition) + ' ' + row.id + ' · ' + change),
        managedEffect(row, at));
    }));
    byId('history-list').prepend(history.shared);
  }
}

function historyIds(scope) {
  const ids = controlIds();
  return scope?.accountIds ? ids.filter(id => scope.accountIds.includes(id)) : ids;
}

function openHistory(accountId, scope) {
  const ids = historyIds(scope);
  if (!ids.includes(accountId)) return;
  byId('history-title').textContent = scope?.roomId ? '调控历史 · 本场' : '调控历史 · 全部授权场次';
  optionsFor('history-account', accountChoices(ids), '');
  byId('history-account').value = accountId;
  byId('history-dialog').showModal();
  void loadHistory(null, scope);
}

async function loadHistory(row, scope = view.history) {
  const accountId = byId('history-account').value;
  if (!historyIds(scope).includes(accountId) || view.history?.busy) return;
  const history = row ? view.history : {accountId, roomId: scope?.roomId, accountIds: scope?.accountIds,
    managedOnly: managedOnly(), rows: []};
  if (row && (!history?.rows.includes(row) || managedOnly() && row.state !== 'pending')) return;
  if (row?.state === 'prepared' && row.expiresAt <= businessNow()) return refreshHistory(history);
  clearTimeout(view.history?.timer);
  view.history = history;
  if (isOnline() && view.stateScope !== accountId) void syncState(false);
  const render = () => {
    byId('history-account').disabled = history.busy;
    byId('history-refresh').disabled = history.busy;
    history.snapshot = null;
    history.observations = [];
    history.prepared = [];
    byId('history-list').replaceChildren(...history.rows.map(ticket => historyEntry(ticket, history)));
    refreshHistory(history);
  };
  history.busy = true;
  render();
  showMessage('history-message', '正在核对调控记录…', '');
  try {
    const body = row ? {action: row.state === 'pending' ? 'review' : 'cancel', requestId: row.requestId} : {action: 'history', accountId};
    const result = await postOperation(body);
    if (view.history !== history) return;
    const rows = row ? history.rows.map(item => item === row ? result : item) : result.rows;
    if (result.ok !== true || !Array.isArray(rows) || !rows.every(item => validReceipt(item, accountId)) ||
        new Set(rows.map(item => item.requestId)).size !== rows.length || row && !matchesReceipt(result, row)) {
      throw new ApiError('调控记录与所选广告户或原请求不符。', 502);
    }
    history.rows = history.roomId ? rows.filter(item => item.target.roomId === history.roomId) : rows;
    if (live.activity) desk.receipts(history.rows);
    showMessage('history-message', history.rows.length ? '' :
      history.roomId ? '本设备在此广告户暂无本场调控记录。' : '本设备在此广告户暂无调控记录。', '');
    if (row && result.state === 'verified' || live.activity && history.rows.some(item => item.target.roomId === view.roomId)) {
      void syncState(true);
    }
  } catch (error) {
    if (view.history === history) showMessage('history-message', controlError(error), 'bad');
    if ([401, 403].includes(error.status)) void syncState(true);
  } finally {
    history.busy = false;
    if (view.history === history) render();
  }
}

const sessionStates = new Map([['running', '托管中'], ['error', '托管异常'], ['stopped', '已停止']]);
let sessionRequest, sessionReader, sessionTimer;

function interruptRoomStart() {
  view.roomGoal?.controller?.abort();
}

function closeRoomGoal() {
  interruptRoomStart();
  view.roomGoal = null;
  desk.growth.clear();
  byId('room-goal-dialog').close();
  byId('room-goal-form').reset();
  byId('room-goal-context').textContent = byId('room-goal-impact').textContent = '';
  updateRegion('analysis-account', '', () => []);
  resetHistory();
  showMessage('room-goal-message', '', '');
  showMessage('room-goal-checks', '', '');
}

function sameAccounts(left, right) {
  const expected = new Set(left);
  return expected.size === right.length && right.every(id => expected.has(id));
}

function roomModel() {
  const models = usableModels();
  return [view.gpt?.model, view.gpt?.defaultModel].find(name => models.includes(name)) ?? models[0];
}

function roomGoalKey(room) {
  return JSON.stringify([referenceScope(room, linkAccounts(room)), managedOnly()]);
}

function singleGrant(op, target) {
  const room = currentRoom();
  const current = target && selectedOperation(op.key, op.field);
  if (!target || room?.roomId !== op.identity.roomId || roomMode(room.roomId) !== 'monitor' ||
      !managedReading(room) || managedOnly() || !managedIds().includes(target.accountId) ||
      !matchesSingle(op, current) || projectActionIssue(current, target, view.snapshot?.health?.managedPolicy) ||
      !singleSamples(room, current.account, businessNow()) ||
      amountLabels.has(op.field) && amountIssue(current, op.field, target[op.field])) return null;
  const {edition, id} = target;
  if (op.field === 'enabled') {
    if (target.enabled !== false || !op.row.enabled) return null;
    return {edition, id, enable: false, pause: true};
  }
  if (!op.row.enabled || op.parentEnabled === false) return null;
  const from = op.row[op.field], to = target[op.field];
  if (to >= from) return null;
  if (op.field === 'rate' && Math.abs(to - from) > 5) return null;
  const key = {rate: 'rateLimit', bidFen: 'bidLimit', budgetFen: 'budgetLimit'}[op.field];
  return {edition, id, [key]: {from, to}};
}

function waitingForSingle(op, room) {
  const account = accounts().find(item => item.accountId === view.accountId);
  const now = businessNow(), samples = singleSamples(room, account, now);
  if (!samples || samples.expiresAt > now && account.stale === false && managedReading(room)) return false;
  const choice = objectRows(room, account).get(op.key);
  return matchesSingle(op, operationSelection(room, account, choice, op.key, op.field));
}

function resetHistory() {
  byId('analysis-history').checked = byId('analysis-cross-account').checked = false;
}

function goalOptions(editor, busy) {
  const managed = editor.mode === 'managed';
  const frequency = byId('analysis-frequency'), models = byId('analysis-model');
  const accounts = byId('analysis-account'), duration = byId('operation-duration');
  const available = usableModels();
  const previous = models.value;
  optionsFor('analysis-model', available.map(name => [name, name]), '');
  if (!available.includes(previous)) {
    models.value = roomModel() ?? '';
    if (models.value !== previous) resetHistory();
  }
  models.parentElement.hidden = !available.length;
  frequency.parentElement.hidden = managed || editor.detailOnly;
  if (editor.detailOnly) frequency.value = 'once';
  const once = !managed && frequency.value === 'once';
  accounts.parentElement.hidden = !once || editor.accountIds.length < 2;
  const single = !!editor.single;
  duration.parentElement.hidden = !single;
  const readOnly = busy || editor.uncertain;
  models.disabled = frequency.disabled = accounts.disabled = duration.disabled = readOnly;
  const history = byId('analysis-history'), cross = byId('analysis-cross-account');
  const allowed = !editor.detailOnly && view.snapshot?.health?.knowledge?.read === true && !(once && accounts.value);
  byId('room-history-options').hidden = !allowed;
  if (!allowed) resetHistory();
  history.disabled = readOnly || !allowed;
  if (!history.checked) cross.checked = false;
  cross.disabled = history.disabled || !history.checked;
  const permissions = history.checked && allowed ? {history: true, ...(cross.checked && {crossAccount: true})} : {};
  const durationMinutes = single ? duration.valueAsNumber : managed || frequency.value === 'live' ? null : Number(frequency.value);
  const accountIds = once && accounts.value ? [accounts.value] : editor.accountIds;
  const target = editor.single?.target;
  const range = editor.accountIds.length === editor.linkedIds.length ? '全部' : '仅已选';
  const scope = target ? `广告户 ${target.accountId} · ${editions.get(target.edition)} ${target.id}` :
    once && accounts.value ? `仅广告户 ${accounts.value}` : `${range} ${accountIds.length} 个关联户 · ${accountIds.join('、')}`;
  byId('room-goal-context').textContent = `${editor.title} · 房间 ${editor.roomId} · ${scope}`;
  byId('room-goal-inputs').hidden = once;
  byId('room-goal-schedule').textContent = once && (editor.detailOnly || accounts.value) ?
    '仅本次核对所选范围内可核实的消耗或当日广告明细，不判断整场付费成本和达标进度。' :
    once ? '本次仅读取所选范围的投放数据，分析结束后不再自动运行。' :
    (single ? '仅限选定对象，最多操作一次。' : '按本场广告归因付费次数和同期消耗分析。') +
    (durationMinutes === null ? '最晚运行至本场下播，授权到期会提前结束。' : '到期或下播自动停止。') + '切回监控可提前停止。';
  return {model: models.value, accountIds, once, durationMinutes, permissions};
}

function renderRoomGoal() {
  const editor = view.roomGoal;
  if (!editor) return;
  const room = currentRoom();
  const managed = editor.mode === 'managed';
  const access = room && roomAccess(room);
  const changedSelection = !editor.controller && editor.preferenceId !== access?.saved?.preferenceId;
  const changed = !room || changedSelection || editor.key !== roomGoalKey(room) || !sameAccounts(editor.linkedIds, list(room.accountIds));
  if (changed) {
    closeRoomGoal();
    announce(editor.controller ? '授权已变化，启动结果请先在本场模式核实。' : '场次或授权已变化，请重新核实。', 'bad');
    return;
  }
  const single = editor.single;
  const grant = single && !single.invalid && singleGrant(single.op, single.target);
  const waiting = single && !grant && !single.invalid && waitingForSingle(single.op, room);
  if (waiting) single.recheck = true;
  if (single && !grant && !waiting) single.invalid = '所选对象、归因数据或单户授权已变化，请重新核对。';
  const issue = single ? single.invalid : managed ? access.manage : access.analysis;
  const busy = !!editor.controller;
  if (busy && issue) interruptRoomStart();
  const preflight = byId('desk-readiness');
  const check = managed && !editor.single && !preflight.hidden &&
    [preflight.querySelector('.readiness-sharing').textContent, byId('readiness-summary').textContent].filter(Boolean).join(' · ');
  const saved = access?.saved;
  const noticeSaved = saved && !changedSelection && !editor.detailOnly ? '已保留' + preferenceLabel(saved) +
    '。请重新确认本次范围和目标，原授权不会自动延续。' : '';
  showMessage('room-goal-checks', [noticeSaved, check && '整场预检 · ' + check].filter(Boolean).join(' '), '');
  const cost = byId('room-goal-cost'), orders = byId('room-goal-orders');
  const goal = readGoal(cost.value, orders.value);
  const {growth, error: growthError} = managed && !editor.single ? desk.growth.read({
    room, goal, policy: view.snapshot?.health?.managedPolicy, now: businessNow(), disabled: busy || editor.uncertain,
  }) : {};
  const {model, accountIds, once, durationMinutes, permissions} = goalOptions(editor, busy);
  const invalidScope = !accountIds.length || !accountIds.every(id => editor.accountIds.includes(id));
  let notice = '';
  if (managed) {
    const basis = room.orderAnalysis;
    if (!view.snapshot?.health?.knowledge?.read) notice = '缺少知识库读取权限，本次托管无法引用专家经验。';
    else if (!permissions.history) notice = '尚未允许本次任务发送匿名经验，托管将独立判断。';
    else if (editor.accountIds.length > 1 && !permissions.crossAccount) {
      notice = '本场关联多个广告户，引用专家经验还需勾选跨户授权。';
    } else if (basis?.targetCostFen === null && basis.targetCount === null) {
      notice = '中心两项目标均留空，将按本次托管目标匹配经验。';
    } else if (!basis?.targetCostFen || !basis.targetCount || goal &&
        (basis.targetCostFen !== goal.targetCostFen || basis.targetCount !== goal.targetOrders)) {
      notice = '归因目标缺项或与本次目标不同，本次托管无法引用专家经验。请核对目标。';
    }
    notice += '引用经验还需在 AI 知识库的「本机」→「更多」→「历史辅助」开启对应户组，对照组不引用。';
  }
  showMessage('room-expert-notice', notice, '');
  const error = editor.error || issue || growthError || (waiting ? '等待本户在播和设置重核，更新后请重新确认本次调整。' :
    invalidScope ? '请重新核实本场广告户。' :
    single && (!positive(durationMinutes) || durationMinutes > 120) ? '请输入 1 至 120 分钟的整数有效期。' :
    access.mode !== 'monitor' ? '本场模式已变化，请关闭后重新核实。' :
    view.gptError ? 'GPT 状态读取失败，请在工作台重新检查连接。' : view.gptBusy || !view.gpt ? '正在检查 GPT 连接…' :
    !view.gpt.connected ? '请先在工作台连接 GPT。' :
    !model ? 'GPT 暂无可用模型，请检查连接。' : managed && sessionRequest ? '正在核实本机托管状态…' :
    !once && !goal && cost.value && orders.value ? '请填写正数付费成本和正整数付费次数，成本最多两位小数，合计金额须在安全范围内。' : '');
  const progress = single ? '正在核实本户最新设置和授权，等待启动回执…' : managed ? '正在启动整场托管…' : '正在分析本场投放…';
  showMessage('room-goal-message', busy ? progress : error, busy || !error ? '' : 'bad');
  cost.disabled = orders.disabled = busy || editor.uncertain || once;
  byId('room-goal-cancel').disabled = busy;
  byId('room-goal-cancel').textContent = editor.uncertain ? '关闭' : '取消';
  const submit = byId('room-goal-start');
  submit.disabled = busy || !!error || !once && !goal;
  submit.textContent = single ? single.recheck ? '重新核对并授权单次托管' : '授权单次托管' :
    managed ? '授权整场托管' : once ? '仅分析本次' : '开始定期分析';
  if (submit.disabled) return;
  const context = {roomId: room.roomId, model, ...permissions};
  if (single) return {body: {...context, action: 'start', accountId: single.target.accountId,
    targets: [grant], maxActions: 1, durationMinutes, ...goal}, goal};
  if (once) return {body: {...context, accountIds}, once};
  const request = {...context, action: 'start', accountIds};
  const body = managed ? {...request, ...goal} : {...request, durationMinutes,
    goal: `目标广告归因付费成本 ${decimal(goal.targetCostFen)} 元/次，目标广告归因付费次数 ${goal.targetOrders} 次。`};
  return {body: growth ? {...body, growth} : body, goal};
}

function fillRoomGoal(goal) {
  byId('room-goal-cost').value = decimal(goal.targetCostFen);
  byId('room-goal-orders').value = String(goal.targetOrders);
}

async function prefillRoomGoal(editor) {
  const input = {action: 'get', roomId: editor.roomId};
  try {
    const result = await personalPost(input);
    if (view.roomGoal !== editor || editor.edited || editor.controller || editor.error || editor.key !== roomGoalKey(currentRoom()) ||
        !validPersonalResult(result, editor.roomId, input)) return;
    const goal = result.goal ?? (view.confirmedGoal?.key === editor.key && view.confirmedGoal.goal);
    if (!goal) return;
    fillRoomGoal(goal);
    renderRoomGoal();
  } catch {
    if (view.roomGoal === editor && !editor.edited && !editor.controller && byId('room-goal-message').hidden) {
      showMessage('room-goal-message', '无法读取本机目标，请直接填写。', '');
    }
  }
}

function openRoomGoal(roomId, mode, draft, single) {
  const room = currentRoom();
  if (!live.desk || !room || room.roomId !== roomId || view.roomGoal || isDemo()) return;
  const access = roomAccess(room);
  const managed = mode === 'managed';
  if (single ? !singleGrant(single.op, single.target) : managed ? access.manage : access.analysis) return;
  if (mode === access.mode) {
    if (!managed) return openRoomAnalysis(roomId);
    if (modes.active.get(roomId)?.source === 'creation') return openRoomCreation(roomId);
    return openManaged(roomId);
  }
  const restore = !managed && !access.detailOnly && access.saved?.mode === 'analysis';
  const linkedIds = [...room.accountIds];
  const accountIds = restore ? [...access.saved.accountIds] : linkedIds;
  const editor = {roomId, mode, accountIds, linkedIds, key: roomGoalKey(room),
    title: roomTitle(room), single, detailOnly: access.detailOnly,
    preferenceId: access.saved?.preferenceId, edited: false, controller: null, uncertain: false, error: ''};
  view.roomGoal = editor;
  byId('room-goal-form').reset();
  optionsFor('analysis-account', accountChoices(accountIds), accountIds.length === linkedIds.length ? '本场全部关联户' : '已选关联户');
  byId('analysis-account').value = '';
  byId('analysis-model').value = roomModel() ?? '';
  resetHistory();
  if (draft) fillRoomGoal(draft);
  else {
    const reading = adRoomReading(room);
    if (reading?.targetCostFen) byId('room-goal-cost').value = decimal(reading.targetCostFen);
    if (reading?.targetCount) byId('room-goal-orders').value = String(reading.targetCount);
  }
  byId('room-goal-title').textContent = single ? '单户托管' : managed ? '整场托管' : '本场分析';
  const impact = byId('room-goal-impact');
  impact.className = managed ? 'control-impact' : 'form-message';
  const notice = '';
  if (single) {
    const {op, target} = single;
    impact.textContent = `仅授权本户所选对象执行一次调整（${changeText({target, previous: op.row[op.field]})}）。` +
      '付费成本和付费次数目标按整场核算。' + operationImpact(op, target);
  } else if (!managed) impact.textContent = '只读分析仅提供建议，不会调整投放。';
  if (managed && !editor.single) {
    const policy = view.snapshot?.health?.managedPolicy;
    const creation = managedOnly() ? '' : '可按中心已授权模板新建广告，新广告初始关闭。';
    const describeMode = (selected, autonomous) => {
      const allowed = [['disable', '暂停投放'], ['budgetFen', '下调预算'], ['bidFen', '下调出价'], ['rate', '下调溢价']]
        .filter(([key]) => policy?.actions?.includes(key) && (!autonomous || key !== 'rate')).map(([, label]) => label);
      const actions = policy?.policyVersion || policy?.settingsVersion ? (allowed.length ? '可' + allowed.join('、') + '。' : '') :
        '可按原授权启停广告、对溢价任务调幅，以及调整预算和出价。';
      const scope = selected === 'shadow' ? '影子观察只记录本场判断，不提交广告调控。已在投的广告仍可能产生实际消耗。' :
        '授权托管全部关联户的本场广告。' + actions + (selected ? '增长按本次选择的范围执行。' : creation) + '投放可能产生实际消耗。';
      impact.textContent = scope + notice;
    };
    describeMode('', false);
    desk.growth.open({room, policy, amountInFen, renderRoomGoal, describeMode});
  }
  renderRoomGoal();
  byId('room-goal-dialog').showModal();
  if (!draft && !editor.detailOnly) void prefillRoomGoal(editor);
}

async function submitRoomGoal(event) {
  event.preventDefault();
  const editor = view.roomGoal;
  if (!event.isTrusted || !editor || editor.controller || !byId('room-goal-dialog').open) return;
  const submission = renderRoomGoal();
  if (!submission) return;
  const {body, goal, once} = submission;
  const managed = editor.mode === 'managed';
  const controller = new AbortController();
  editor.controller = controller;
  if (managed) clearTimeout(sessionTimer);
  renderRoomGoal();
  try {
    const response = await request(once ? '/api/analyze' : managed ? '/api/managed' : '/api/personal', body,
      once ? 165_000 : managed ? managedStartTimeout : normalTimeout, controller.signal, null);
    if (view.roomGoal !== editor) return;
    if (once) {
      const room = currentRoom();
      if (!room || editor.key !== roomGoalKey(room) || (!editor.detailOnly && !adRoomReading(room)) ||
          typeof response.text !== 'string' || !response.text.trim() || !Array.isArray(response.advice) ||
          !Array.isArray(response.references) || response.references.some(ref => !body.accountIds.includes(ref?.accountId) ||
            !editions.has(ref.edition) || !businessId(ref.id) || typeof ref.alias !== 'string')) {
        throw new ApiError('本轮分析内容或广告对象无法核实，请重新读取场次。', 409);
      }
      editor.controller = null;
      closeRoomGoal();
      latestAnalysis(room, {...response, at: businessNow()});
      byId('analysis-output').scrollIntoView({block: 'nearest'});
      return;
    }
    const job = managed ? acceptSessions(response, body) :
      validPersonalResult(response, body.roomId, body) && response.monitor;
    if (!job || editor.single && (job.maxActions !== body.maxActions ||
        job.expiresAt > businessNow() + body.durationMinutes * 60_000)) {
      throw new ApiError('本场启动回执与授权不符，请先核实本场模式。', 502);
    }
    if (job.state !== 'running') throw new ApiError(job.message || '未能启动，请核实本场状态。', 409);
    view.confirmedGoal = {key: editor.key, goal};
    editor.controller = null;
    closeRoomGoal();
    if (!managed) refreshRoomAnalysis(body.roomId, job);
    announce(editor.single ? '单户托管已启动，切回监控可停止。' : managed ? '本场托管已启动，切回监控可停止。' : '本场只读分析已启动，切回监控可停止。', '');
  } catch (error) {
    if (view.roomGoal !== editor) return;
    editor.uncertain = !once && (!(error instanceof ApiError) || error.status >= 500);
    editor.error = error instanceof ApiError && /\p{Script=Han}/u.test(error.message) ? error.message :
      once ? '本轮只读分析未完成，请重新核实。' : '启动结果待核实，请先查看本场模式，避免重复启动。';
    editor.controller = null;
  } finally {
    modes.scope.delete(body.roomId);
    onModesChange();
    renderWorkspace();
    if (managed) pollSessions();
  }
}

function amountInFen(id) {
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/u.exec(byId(id).value.trim());
  if (!match) return null;
  const value = Number(match[1] + (match[2] ?? '').padEnd(2, '0'));
  return positive(value) ? value : null;
}

const sessionAccounts = session => session.accountIds ?? [session.accountId];

function sessionProgress({state, actions, maxActions, nextAt}) {
  const next = state === 'running' && nextAt ? ' · 下次检查 ' + clock(nextAt) : '';
  return `已操作 ${actions}${maxActions == null ? '' : ' / ' + maxActions} 次${next}`;
}

function sessionKey(session) {
  return [session.roomId, sessionAccounts(session).toSorted().join(','), session.expiresAt, session.runId].join('/');
}

function approvalIssue(session) {
  const {roomId, runId, accountIds, growth} = session;
  if (sessionRequest || !view.managed?.ready || !byId('managed-dialog').open || !view.sessions.includes(session) ||
      view.managed.roomId && view.managed.roomId !== roomId) {
    return '请先刷新托管状态。';
  }
  const room = rooms().find(row => row.roomId === roomId);
  const active = modes.active?.get(roomId);
  if (!room || !accountIds || roomMode(roomId) !== 'managed' || active.source !== 'managed' || active.runId !== runId ||
      !sameAccounts(active.accountIds, accountIds) || roomAccess(room).manage || !sameAccounts(room.accountIds, accountIds)) {
    return '本场状态、关联广告户或托管权限已变化，请重新核实。';
  }
  if (active.waiting || session.waiting) return '等待数据恢复，暂不可批准调控。';
  const at = businessNow();
  if (room.reportHold || session.reportHold) return '本场累计消耗回退，暂停批准调控。';
  if (!fresh(view.snapshot.asOf, at) || !fresh(room.observedAt, at)) return '直播数据已过期，请刷新后核实。';
  return desk.growth.issue(growth, room, view.snapshot.health.managedPolicy, at);
}

export function sessionRecord(session, busy) {
  const {roomId, state, expiresAt, message} = session;
  const ids = sessionAccounts(session);
  const room = rooms().find(row => row.roomId === roomId);
  const waiting = state === 'running' && session.waiting === true;
  const heading = element('div', 'record-heading', tag(waiting ? '托管待恢复' : sessionStates.get(state),
    waiting || state === 'error' ? 'tag-warn' : state === 'running' ? 'tag-live' : ''),
    element('strong', '', `${roomTitle(room)} · ${roomId}`));
  const key = sessionKey(session);
  const allowed = new Set(controlIds());
  if (ids.every(id => allowed.has(id))) {
    const history = button('调控历史', 'button', () => {
      const accountId = ids.includes(view.accountId) ? view.accountId : ids[0];
      openHistory(accountId, {roomId, accountIds: ids});
    });
    history.dataset.focusKey = key + '/history';
    heading.append(history);
  }
  if (state === 'running') {
    const stopping = sessionRequest?.action === 'stop' && sessionRequest.roomId === roomId;
    const stop = button(stopping ? '正在停止…' : '停止托管', 'button', event => {
      if (!event.isTrusted || stop.disabled ||
          !view.sessions.some(item => item.state === 'running' && sessionKey(item) === key)) return;
      void sessionAction(session.accountIds ? {action: 'stop', roomId, runId: session.runId} :
        {action: 'stop', roomId, accountId: session.accountId});
    });
    stop.dataset.focusKey = key + '/stop';
    stop.disabled = busy && sessionRequest?.action !== 'status';
    stop.setAttribute('aria-disabled', String(stop.disabled));
    heading.append(stop);
  }
  const expiry = state === 'running' ? sessionDeadlines(session, session, businessNow()) :
    expiresAt === null ? '托管已结束' : '托管已结束 · 原授权截止 ' + timestamp(expiresAt);
  const record = element('article', 'control-record', heading, element('p', '', `广告户 ${ids.join('、')} · ${sessionProgress(session)}`),
    element('p', 'muted', '北京时间 · ' + expiry));
  const progress = decisionProgress(session, businessNow(), clock);
  if (progress) record.append(element('p', 'managed-progress', progress.record));
  record.append(element('p', '', message), ...desk.growth.record(session, businessNow()));
  strategy.append(record, session, busy);
  return record;
}

function renderManaged() {
  const editor = view.managed;
  if (!editor) return;
  const busy = !!sessionRequest;
  byId('managed-status').disabled = busy;
  const sessions = editor.roomId ? view.sessions.filter(item => item.roomId === editor.roomId) : view.sessions;
  const now = businessNow();
  const checks = sessions.map(item => [item.strategy?.state === 'pending' && approvalIssue(item),
    item.state === 'running' && sessionDeadlines(item, item, now)]);
  updateRegion('managed-sessions', JSON.stringify([sessionRequest?.action, sessionRequest?.roomId, editor.ready, sessions, controlIds(), checks]), () =>
    sessions.length ? sessions.map(item => sessionRecord(item, busy)) :
      [element('p', 'form-message', editor.ready ? '本机暂无托管记录。' : '等待核实本机托管状态。')]);
}

function validSession(item) {
  if (!businessId(item?.roomId) || !sessionStates.has(item.state) || !measured(item.actions) ||
      item.nextAt !== null && !knownTime(item.nextAt) || typeof item.message !== 'string') return false;
  if (item.accountIds) return idList(item.accountIds) && item.accountIds.length > 0 && businessId(item.runId) &&
    (item.leaseUntil == null || positive(item.leaseUntil) && knownTime(item.leaseUntil)) &&
    (item.expiresAt === null ? item.growth?.autonomous !== true :
      positive(item.expiresAt) && knownTime(item.expiresAt) && item.growth?.autonomous === true &&
      item.expiresAt === item.growth.expiresAt);
  return businessId(item.accountId) && positive(item.maxActions) && item.maxActions <= 10 &&
    item.actions <= item.maxActions && knownTime(item.expiresAt);
}

function acceptSessions(result, body) {
  if (result.ok !== true || !Array.isArray(result.sessions) || !result.sessions.every(validSession)) {
    throw new ApiError('本机托管回执不完整，请刷新状态。', 502);
  }
  const matches = body.roomId && result.sessions.filter(item => {
    if (item.roomId !== body.roomId) return false;
    if (body.runId) return item.runId === body.runId;
    if (body.accountIds) return item.accountIds && sameAccounts(item.accountIds, body.accountIds);
    return item.accountId === body.accountId;
  });
  const job = matches?.[0];
  if (body.roomId && (matches.length !== 1 || body.action === 'stop' && job.state === 'running' ||
      body.action === 'start' && body.accountIds && !desk.growth.matches(body, job))) {
    throw new ApiError('本机托管回执与本场授权不符，请刷新状态。', 502);
  }
  if (body.action === 'approve') {
    const previous = view.sessions.find(item => item.roomId === body.roomId && item.runId === body.runId);
    if (!previous?.accountIds || !job.accountIds || !sameAccounts(previous.accountIds, job.accountIds) ||
        !desk.growth.matches(previous, job) || !approvalReceipt(previous, job, body.proposalId)) {
      throw new ApiError('批准回执与原方案不符，请刷新状态核实，避免重复提交。', 502);
    }
  }
  view.sessions = result.sessions;
  view.sessionsAt = businessNow();
  return job;
}

export function managedActivity(previous, sessions) {
  const active = new Set(previous.filter(item => item.state === 'running').map(sessionKey));
  const finished = sessions.filter(item => item.state !== 'running' && active.has(sessionKey(item)));
  return {finished, running: sessions.some(item => item.state === 'running')};
}

function interruptSessionRead() {
  if (sessionRequest?.action !== 'status') return;
  sessionReader?.abort();
  sessionReader = sessionRequest = null;
}

function activeManaged() {
  return [...(modes.active?.values() ?? [])].filter(job => job.source === 'managed' && modes.scope.has(job.roomId));
}

function recoverSessions() {
  if (sessionRequest || modes.stopping || isDemo() || !directoryReady() || view.roomGoal?.controller) return;
  const jobs = activeManaged();
  const now = businessNow();
  const missing = jobs.some(job => !currentSession(job, now));
  const ended = view.sessions.some(item => item.state === 'running' &&
    !jobs.some(job => job.roomId === item.roomId && job.runId === item.runId));
  if (missing || ended) void sessionAction({action: 'status'});
}

function pollSessions() {
  clearTimeout(sessionTimer);
  if (view.sessions.some(item => item.state === 'running') || activeManaged().length) {
    const delay = modes.supported && activeManaged().length ? sessionInterval + stateInterval : sessionInterval;
    sessionTimer = setTimeout(() => void sessionAction({action: 'status'}), delay);
  }
}

async function sessionAction(body) {
  const stopping = body.action === 'stop';
  if (stopping) interruptSessionRead();
  if (sessionRequest || modes.stopping || isDemo()) return;
  clearTimeout(sessionTimer);
  sessionRequest = body;
  sessionReader = body.action === 'status' ? new AbortController() : null;
  const previous = view.sessions;
  const approving = body.action === 'approve';
  let notice = '';
  if (stopping) showMessage('managed-message', '正在停止托管…', '');
  if (approving) showMessage('managed-message', '正在提交本次批准，等待核实…', '');
  renderManaged();
  try {
    const all = stopping && !body.accountId;
    if (all) {
      notice = await stopRoomTasks(body);
      if (notice) {
        showMessage('managed-message', notice, '');
        announce(notice, '');
      }
    }
    const status = all ? {action: 'status'} : body;
    const result = await request('/api/managed', status, approving ? managedStartTimeout : normalTimeout, sessionReader?.signal, null);
    if (isDemo() || sessionRequest !== body) return;
    const session = acceptSessions(result, status);
    if (stopping && !all) {
      notice = session.message + '平台广告未随托管暂停，仍可能继续消耗。';
      announce(notice, '');
    }
    if (view.managed) view.managed.ready = true;
    showMessage('managed-message', notice || '', notice ? 'bad' : '');
  } catch (error) {
    if (sessionRequest !== body) return;
    view.sessionsAt = null;
    if (view.managed) view.managed.ready = false;
    const uncertain = approving && (!(error instanceof ApiError) || error.status >= 500);
    const message = notice ? notice + ' 托管记录刷新失败。' :
      uncertain ? '批准结果待核实，请刷新托管状态，避免重复提交。' :
        errorText(error, '尚未核实本机托管结果，请刷新状态。');
    showMessage('managed-message', message, 'bad');
    if (stopping) announce(message, 'bad');
    if (approving && [401, 403].includes(error.status)) void syncState(true);
  } finally {
    if (sessionRequest === body) finishSessionRequest(previous, stopping);
  }
}

function finishSessionRequest(previous, stopping) {
  sessionRequest = sessionReader = null;
  renderControls();
  const {finished} = managedActivity(previous, view.sessions);
  if (stopping || finished.length) onModesChange();
  if (!stopping && !view.managed && finished.length) {
    const ended = finished.find(item => item.roomId === view.roomId) ?? finished[0];
    if (sessionAccounts(ended).every(id => controlIds().includes(id))) {
      announce(`房间 ${ended.roomId} · ${sessionStates.get(ended.state)} · ${sessionProgress(ended)} · ${ended.message}`,
        ended.state === 'error' ? 'bad' : '');
    }
  }
  if (live.desk) renderRooms();
  pollSessions();
}

function openManaged(roomId) {
  if (isDemo() || view.managed || !managedIds().length && !view.sessions.length) return;
  view.managed = {roomId, ready: false};
  byId('managed-title').textContent = roomId ? '托管记录 · 本场' : '托管记录 · 全部授权场次';
  renderManaged();
  byId('managed-dialog').showModal();
  void sessionAction({action: 'status'});
}

function closeManaged() {
  if (view.history?.roomId) closeHistory();
  view.managed = null;
  byId('managed-dialog').close();
  updateRegion('managed-sessions', '', () => []);
  showMessage('managed-message', '', '');
}

function renderControls() {
  const ids = controlIds();
  renderSubmissions();
  if (view.inspection && !currentInspection(view.inspection)) closeInspection();
  if (isDemo() || !view.snapshot) view.sessions = [];
  else if (isOnline()) {
    const permitted = new Set(view.snapshot.health.managedAccountIds ?? ids);
    view.sessions = view.sessions.filter(item => sessionAccounts(item).every(id => permitted.has(id)));
  }
  const jobs = modes.supported ? [...(modes.active?.values() ?? [])].filter(row =>
    row.source === 'managed' && roomMode(row.roomId) === 'managed' && row.accountIds.every(id => ids.includes(id))) :
    view.sessions.filter(item => item.state === 'running');
  const running = jobs.length;
  const waiting = jobs.filter(job => job.waiting || currentSession(job, businessNow())?.waiting).length;
  showMessage('managed-count', [running > waiting && `${running - waiting} 场运行中`, waiting && `${waiting} 场待恢复`]
    .filter(Boolean).join(' · '), '');
  byId('control-tools').hidden = !ids.length && !running;
  byId('open-history').disabled = !ids.length;
  const manageable = managedIds().length > 0;
  byId('managed-only').hidden = !managedOnly() || !ids.length;
  byId('manual-only').hidden = managedOnly() || manageable || !ids.length;
  byId('open-managed').hidden = !manageable && !running;
  if (view.operation) {
    if (!managedOnly() && ids.includes(view.operation.identity.accountId)) renderOperation(view.operation);
    else closeOperation();
  }
  if (view.history) {
    const permitted = historyIds(view.history);
    if (view.history.managedOnly === managedOnly() && permitted.includes(view.history.accountId)) {
      optionsFor('history-account', accountChoices(permitted), '');
      refreshHistory(view.history);
    } else closeHistory();
  }
  if (!manageable && !running && view.managed) closeManaged();
  renderRoomGoal();
  renderManaged();
}

function closeHistory() {
  clearTimeout(view.history?.timer);
  view.history = null;
  byId('history-dialog').close();
  updateRegion('history-account', '', () => []);
  byId('history-list').replaceChildren();
  showMessage('history-message', '', '');
  if (isOnline() && view.stateScope !== stateScope()) void syncState(false);
}

function analysisKey(room, linked) {
  return room ? JSON.stringify([room.roomId, room.startedAt, room.anchorId, room.awemeId, ...linked.map(account => account.accountId).sort()]) : null;
}

function referenceScope(room, linked) {
  if (!room || room.company !== undefined && room.company !== 'orgalpha' || !directoryReady() || !idList(room.accountIds) || rooms().filter(row => row.roomId === room.roomId).length !== 1 ||
      linked.length !== room.accountIds.length || !idList(linked.map(row => row.accountId)) ||
      !linked.every(row => verifiedLink(row, room))) return null;
  const {source, scope, mode, from, total, covered, targetCostFen, targetCount} = room.orderAnalysis ?? {};
  const knowledge = view.snapshot.health?.knowledge;
  return JSON.stringify([analysisKey(room, linked), accounts().map(account => account.accountId).sort(),
    workbench?.operator?.deviceId, room.status, room.endedAt, source, scope, mode, from, total, covered, targetCostFen, targetCount,
    knowledge?.read, knowledge?.revision, knowledge?.local, knowledge?.admin, view.snapshot.health?.knowledgeAccountIds,
    list(view.snapshot.controlAccountIds).toSorted()]);
}

function referencePreview(reference, room, account) {
  const tab = reference.edition === 'task' ? 'tasks' : reference.edition;
  const row = list(account?.detail?.[tab]).find(entry => entry.id === reference.id);
  openPreview(room, account, reference.edition, row ?? {...reference, name: reference.alias}, !!row);
}

function latestAnalysis(room, record) {
  if (room !== currentRoom()) return;
  const linked = linkAccounts(room);
  const scope = referenceScope(room, linked);
  const previous = view.analysis;
  if (record && scope && previous?.scope === scope && JSON.stringify(previous.record) === JSON.stringify(record)) return;
  view.analysis = record && scope ? {scope, record} : null;
  renderAnalysisResult(room, linked);
}

function renderAnalysisResult(room, linked) {
  if (view.analysis && (isDemo() || view.analysis.scope !== referenceScope(room, linked))) view.analysis = null;
  const record = view.analysis?.record;
  const references = list(record?.references ?? record?.advice);
  const goal = record?.goal;
  byId('analysis-output').hidden = !record?.text;
  updateRegion('analysis-output', record, () => record?.text ? [analysisSummary(record, true)] : []);
  renderAdvice(record?.advice, references, goal && `广告归因付费成本 ${roomMoney(goal.targetCostFen)}/次 · 付费 ${goal.targetOrders} 次`);
  const details = byId('analysis-references');
  details.hidden = references.length === 0;
  if (details.hidden) details.open = false;
  byId('reference-summary').textContent = references.length ? `对象对照表 · ${references.length} 项` : '对象对照表';
  const accountIndex = new Map(linked.map(account => [account.accountId, account]));
  const columns = [column('对象', reference => {
    const preview = button('预演启停', 'text-button', () => referencePreview(reference, currentRoom(),
      accounts().find(account => account.accountId === reference.accountId)));
    preview.disabled = !accountIndex.has(reference.accountId) || !previewAvailable(room, reference.accountId, reference.id);
    preview.setAttribute('aria-label', `预演启停 ${reference.alias}`);
    preview.dataset.focusKey = `${reference.accountId}/${reference.edition}/${reference.id}`;
    return element('div', 'reference-alias', element('strong', '', reference.alias),
      element('span', '', editions.get(reference.edition)), element('span', '', `分析时 ${switchText(reference.enabled)}`), preview);
  }, ''), column('完整 ID', reference => element('dl', '', element('dt', '', '广告户号'), element('dd', '', reference.accountId),
    element('dt', '', '对象 ID'), element('dd', '', reference.id),
    element('dt', '', '项目 ID'), element('dd', '', isId(reference.projectId) ? reference.projectId : missing)), '')];
  updateRegion('reference-data', JSON.stringify([references, directoryReady()]), () => references.length ?
    [table(columns, references, '分析对象对照表')] : []);
}

function usableModels() {
  return view.gpt?.connected === true && !isDemo() && !view.gptError ? list(view.gpt.models).filter(
    name => typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/u.test(name)) : [];
}

function personalPost(body) {
  if (isDemo() || !directoryReady() && body.action !== 'stop') return Promise.reject(new ApiError('请先连接企业甲中心。', 403));
  return post('/api/personal', body, normalTimeout);
}

function decisionControlIds(room, linked) {
  const ids = controlIds();
  if (!ids.length || !room || !idList(room.accountIds) || linked.length !== room.accountIds.length ||
      rooms().filter(item => item.roomId === room.roomId).length !== 1 ||
      !linked.every(row => verifiedLink(row, room))) return [];
  const {asOf, health} = view.snapshot;
  const now = businessNow();
  if (!positive(asOf) || asOf > now || now - asOf >= 300_000 || room.startedAt > asOf ||
      health.directoryAt !== undefined && (!positive(health.directoryAt) || health.directoryAt > asOf ||
        now - health.directoryAt >= 300_000)) return [];
  return ids;
}

function postDecisions(body) {
  const room = currentRoom();
  if (!businessId(body?.roomId) || Object.keys(body).length !== 1 || body.roomId !== room?.roomId ||
      !adRoomReading(room) || !['LIVING', 'END'].includes(room.status) ||
      !decisionControlIds(room, linkAccounts(room)).some(id => room.accountIds.includes(id))) {
    return Promise.reject(new ApiError('请重新核对本场关联广告户和调控权限。', 403));
  }
  return post('/api/decisions', {roomId: body.roomId}, normalTimeout);
}

function waitingForLogin() {
  return !isDemo() && !view.gptError && !view.gpt?.shared && !view.gpt?.connected && view.gpt?.pending === true;
}

function renderGpt(room) {
  const demo = isDemo();
  const shared = !demo && view.gpt?.shared === true;
  const connected = !demo && !view.gptError && view.gpt?.connected === true;
  const waiting = waitingForLogin();
  const status = demo ? ['离线演示', 'warn'] : view.gptError ? ['状态读取失败', 'bad'] :
    connected ? ['已连接', 'good'] : waiting ? ['等待登录', 'warn'] : view.gpt ? ['未连接', 'neutral'] : ['正在检查', 'neutral'];
  const statusNode = byId('gpt-status');
  if (statusNode.textContent !== status[0]) statusNode.textContent = status[0];
  statusNode.dataset.tone = status[1];
  const connect = byId('gpt-connect');
  connect.hidden = shared || connected || !!view.gptError || waiting && !!view.loginUrl;
  connect.disabled = demo || !view.gpt || view.gptBusy;
  connect.textContent = waiting ? '打开登录页' : '连接 GPT';
  const reauthorize = byId('gpt-reauthorize');
  reauthorize.hidden = demo || shared || waiting || !!view.gptError || view.gpt?.connected !== false;
  reauthorize.disabled = view.gptBusy;
  byId('gpt-reauthorize-hint').hidden = reauthorize.hidden;
  byId('gpt-disconnect').hidden = shared || !connected;
  byId('gpt-disconnect').disabled = view.gptBusy || !!view.roomGoal?.controller;
  byId('gpt-recheck').hidden = demo || !shared && !view.gptError && !waiting;
  byId('gpt-recheck').disabled = view.gptBusy || Boolean(gptRead);
  const loginLink = byId('gpt-login-url');
  loginLink.hidden = !waiting || !view.loginUrl;
  if (loginLink.hidden) loginLink.removeAttribute('href');
  else loginLink.href = view.loginUrl;
  if (demo) showMessage('gpt-message', '演示已停用 GPT 登录和分析。', '');
  else if (view.gptError) showMessage('gpt-message', view.gptError, 'bad');
  else if (shared) showMessage('gpt-message', connected ? '使用企业甲共享登录。' : '请在原登录端连接企业甲共享账号。', '');
  const all = linkAccounts(room);
  const reading = room && readingFor(room, all.length);
  const context = room ? `${roomTitle(room)} · ${all.length} 个关联户 · ${reading.label}` : '请选择直播场次';
  if (byId('analysis-context').textContent !== context) byId('analysis-context').textContent = context;
  const access = room && roomAccess(room);
  const running = access?.mode === 'analysis';
  const analyze = byId('analyze');
  analyze.textContent = running ? '查看分析记录' : '开始分析';
  for (const button of [analyze, byId('desk-jump-analysis')]) {
    button.disabled = !room || !!access.analysis;
    button.title = access?.analysis || analyze.textContent;
    button.setAttribute('aria-haspopup', running ? 'false' : 'dialog');
  }
  renderAnalysisResult(room, all);
  const controls = decisionControlIds(room, all);
  const personalScope = referenceScope(room, all);
  if (room) {
    const {asOf, health} = view.snapshot;
    const fresh = at => positive(at) && at <= asOf && businessNow() - at < 300_000;
    const available = directoryReady() && (demo || !!personalScope && asOf <= businessNow() &&
      fresh(asOf) && (health.directoryAt === undefined || fresh(health.directoryAt)));
    desk.activity({room, accounts: all, demo, controls, managed: managedIds(), managedOnly: managedOnly(), available, supported: live.activity,
      ready: live.activityRoom === room.roomId, data: view.snapshot.deskActivity});
  }
  renderInsights({room: room ?? null, reading, now: businessNow, online: directoryReady(), demo,
    offline: offlineHistory(room),
    mode: access?.mode, onModesChange, personalScope, openRoomGoal, latestAnalysis,
    post: personalPost, controlAccountIds: controls, postDecisions});
}

function syncGpt(restart) {
  if (gptRead && !restart) return gptRead.promise;
  gptRead?.controller.abort();
  clearTimeout(gptTimer);
  const readGpt = {controller: new AbortController()};
  gptRead = readGpt;
  readGpt.promise = (async () => {
    try {
      const result = await read('/api/gpt', readGpt.controller.signal, null);
      if (gptRead !== readGpt) return;
      if (typeof result.connected !== 'boolean' || !Array.isArray(result.models) || !result.models.every(model => typeof model === 'string' && model.trim())) {
        throw new ApiError('本机 GPT 状态格式无效。', 502);
      }
      const wasUnavailable = Boolean(view.gptError);
      const wasWaiting = view.gpt?.pending === true || !!view.loginUrl;
      if (view.gpt?.loginId !== result.loginId) view.loginUrl = null;
      view.gpt = result;
      view.gptError = '';
      const waiting = waitingForLogin();
      if (!waiting) view.loginUrl = null;
      if (result.connected || wasUnavailable || wasWaiting && !waiting) showMessage('gpt-message', '', '');
      if (waiting && !view.loginUrl && !view.gptBusy) {
        showMessage('gpt-message', '登录尚未完成，可打开原登录页继续。', '');
      }
    } catch (error) {
      if (gptRead === readGpt) {
        view.loginUrl = null;
        view.gptError = errorText(error, '暂时无法读取本机 GPT 状态。');
      }
    } finally {
      if (gptRead === readGpt) {
        gptRead = null;
        renderRooms();
        renderConnection();
        renderGpt(currentRoom());
        renderControls();
        if (!isDemo()) gptTimer = setTimeout(() => void syncGpt(false), waitingForLogin() ? 3000 : 20_000);
      }
    }
  })();
  return readGpt.promise;
}

function validLoginUrl(value) {
  let url;
  try { url = new URL(value); }
  catch { return null; }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  return !url.username && !url.password && (url.protocol === 'https:' || loopback && url.protocol === 'http:') ? url.href : null;
}

function setGptBusy(busy) {
  view.gptBusy = busy;
  syncCreation();
  renderGpt(currentRoom());
}

async function login(addAccount) {
  if (isDemo() || view.gptBusy || !view.gpt || view.gpt.shared || view.gpt.connected) return;
  if (view.gptError || view.loginUrl || addAccount && view.gpt.pending === true) return;
  const resume = view.gpt.pending === true;
  const original = view.gpt.loginId;
  const page = window.open('about:blank', '_blank');
  if (page) page.opener = null;
  setGptBusy(true);
  showMessage('gpt-message', '正在请求 GPT 登录…', '');
  try {
    const result = await post('/api/gpt/login', resume ? {resume: true} : addAccount ? {addAccount: true} : {}, normalTimeout);
    if (isDemo() || view.gpt.shared || view.gpt.connected) return;
    if (resume && original !== result.loginId) throw new ApiError('登录请求已变化，请重新检查连接。', 409);
    const url = validLoginUrl(result.url);
    if (!url) throw new ApiError('本机服务返回的 GPT 登录地址无效。', 502);
    view.gpt.pending = true;
    view.gpt.loginId = result.loginId;
    view.loginUrl = url;
    if (page && !page.closed) page.location.replace(url);
    showMessage('gpt-message', page && !page.closed ? '完成登录后，工作台会自动检查连接。' :
      '请点击“打开登录页”继续登录。', '');
  } catch (error) {
    showMessage('gpt-message', errorText(error, '暂时无法打开 GPT 登录页。'), 'bad');
  } finally {
    if (!view.loginUrl) page?.close();
    setGptBusy(false);
    void syncGpt(true);
  }
}

async function logout() {
  if (isDemo() || view.gptBusy || view.gpt?.shared || view.gpt?.connected !== true) return;
  setGptBusy(true);
  try {
    const result = await post('/api/gpt/logout', {}, normalTimeout);
    if (result.ok !== true) throw new ApiError('本机服务未确认 GPT 已断开。', 502);
    view.gpt = {connected: false, models: []};
    view.loginUrl = null;
    view.analysis = null;
    showMessage('gpt-message', '已断开本机 GPT。', '');
    void syncGpt(true);
  } catch (error) {
    showMessage('gpt-message', errorText(error, '暂时无法断开本机 GPT。'), 'bad');
  } finally {
    setGptBusy(false);
  }
}

const desk = createDesk({element, clock, timestamp, editions, openHistory});
const strategy = createStrategyView({element, button, tag, timestamp, amount, editions, now: businessNow, approvalIssue, approve: sessionAction});
byId('open-desk').addEventListener('click', () => enterDesk(deskEntry()?.roomId, 'open-desk'));
byId('back-overview').addEventListener('click', returnToOverview);
byId('desk-switch').addEventListener('change', event => enterDesk(event.currentTarget.value, null));
for (const filter of ['all', 'watched']) byId(`${filter}-rooms`).addEventListener('click', () => {
  view.rooms = filter;
  renderWorkspace();
});
for (const scope of ['room', 'all']) byId(`${scope}-accounts`).addEventListener('click', () => {
  view.scope = scope;
  renderWorkspace();
  tabScroll();
});
for (const tab of tabs) {
  tab.addEventListener('click', () => setTab(tab.dataset.tab));
  tab.addEventListener('keydown', event => {
    const index = tabs.indexOf(tab);
    const positions = new Map([['Home', 0], ['End', tabs.length - 1],
      ['ArrowRight', (index + 1) % tabs.length], ['ArrowLeft', (index + tabs.length - 1) % tabs.length]]);
    if (!positions.has(event.key)) return;
    event.preventDefault();
    const next = tabs[positions.get(event.key)];
    setTab(next.dataset.tab);
    next.focus();
  });
}
for (const close of document.querySelectorAll('[data-close]')) close.addEventListener('click', () => byId(close.dataset.close).close());
byId('room-search').addEventListener('input', renderWorkspace);
for (const button of statusButtons) button.addEventListener('click', () => {
  live.status = live.status === button.value ? null : button.value;
  renderWorkspace();
});
byId('account-search').addEventListener('input', () => {
  renderWorkspace();
  tabScroll();
});
byId('detail-account').addEventListener('change', event => {
  view.accountId = event.currentTarget.value;
  renderWorkspace();
  tabScroll();
});
byId('account-spend-toggle').addEventListener('click', () => {
  detailView.allAccounts = !detailView.allAccounts;
  renderDetail(currentRoom());
});
byId('detail-spend-toggle').addEventListener('click', () => {
  detailView.expanded = !detailView.expanded;
  renderDetail(currentRoom());
});
byId('project-task-issues').addEventListener('click', () => {
  detailView.review = !detailView.review;
  renderDetail(currentRoom());
});
byId('open-watch').addEventListener('click', openWatch);
byId('watch-search').addEventListener('input', renderWatch);
byId('watch-selected').addEventListener('click', event => {
  const toggle = event.currentTarget;
  toggle.setAttribute('aria-pressed', String(toggle.getAttribute('aria-pressed') !== 'true'));
  renderWatch();
});
byId('watch-select-visible').addEventListener('click', () => {
  for (const {awemeId} of watchChoices()) view.watchDraft.add(awemeId);
  renderWatch();
});
byId('watch-clear').addEventListener('click', () => {
  view.watchDraft.clear();
  renderWatch();
});
byId('watch-save').addEventListener('click', () => void saveWatch([...view.watchDraft]));
byId('watch-remove-all').addEventListener('click', () => void saveWatch([]));
byId('watch-dialog').addEventListener('close', event => {
  if (event.currentTarget.open) return;
  view.watchBase = null;
  view.watchDraft.clear();
  updateRegion('watch-choices', '', () => []);
});
byId('open-health').addEventListener('click', () => {
  renderHealth();
  byId('health-dialog').showModal();
});
byId('preview-dialog').addEventListener('close', event => {
  if (!event.currentTarget.open) clearPreview();
});
byId('preview-form').addEventListener('submit', submitPreview);
byId('inspection-submit').addEventListener('click', submitInspection);
byId('inspection-dialog').addEventListener('close', event => {
  if (!event.currentTarget.open) closeInspection();
});
window.addEventListener('pagehide', closeInspection);
window.addEventListener('pagehide', interruptRoomStart);
for (const id of ['operation-enable', 'operation-pause', 'operation-rate', 'operation-amount', 'confirm-parent', 'confirm-impact']) {
  byId(id).addEventListener('input', () => { if (view.operation) renderOperation(view.operation); });
}
for (const action of ['prepare', 'confirm', 'review', 'cancel']) {
  byId('operation-' + action).addEventListener('click', submitOperation);
}
byId('single-review-close').addEventListener('click', closeSingleReview);
byId('operation-manage').addEventListener('click', event => {
  const op = view.operation;
  if (!event.isTrusted || !op || op.receipt || op.busy || op.invalid || op.submitted || event.currentTarget.disabled) return;
  const target = draftTarget(op);
  if (!singleGrant(op, target)) return;
  closeOperation();
  openRoomGoal(op.identity.roomId, 'managed', null, {op, target});
});
byId('operation-history').addEventListener('click', () => {
  const accountId = view.operation?.identity.accountId;
  closeOperation();
  openHistory(accountId);
});
byId('open-history').addEventListener('click', () => {
  const ids = controlIds();
  openHistory(ids.includes(view.accountId) ? view.accountId : ids[0]);
});
byId('history-account').addEventListener('change', () => void loadHistory(null));
byId('history-refresh').addEventListener('click', () => void loadHistory(null));
byId('open-managed').addEventListener('click', () => openManaged(null));
byId('room-stop-confirm').addEventListener('click', stopRoom);
byId('room-stop-dialog').addEventListener('cancel', event => {
  if (modes.stopping) event.preventDefault();
});
byId('room-stop-dialog').addEventListener('close', event => {
  if (event.currentTarget.open) return;
  byId('room-stop-context').textContent = '';
  showMessage('room-stop-message', '', '');
  delete event.currentTarget.dataset.roomId;
  delete event.currentTarget.dataset.mode;
  delete event.currentTarget.dataset.runId;
  delete event.currentTarget.dataset.preferenceId;
});
byId('managed-status').addEventListener('click', () => void sessionAction({action: 'status'}));
byId('room-goal-form').addEventListener('submit', event => event.preventDefault());
byId('room-goal-start').addEventListener('click', submitRoomGoal);
byId('room-goal-form').addEventListener('input', event => {
  const editor = view.roomGoal;
  if (!editor || editor.controller) return;
  if (['analysis-frequency', 'analysis-account', 'analysis-model'].includes(event.target.id)) resetHistory();
  if (['room-goal-cost', 'room-goal-orders'].includes(event.target.id)) editor.edited = true;
  if (!editor.uncertain) editor.error = '';
  renderRoomGoal();
});
byId('room-goal-dialog').addEventListener('cancel', event => {
  if (view.roomGoal?.controller) event.preventDefault();
});
byId('room-goal-dialog').addEventListener('close', event => {
  if (view.roomGoal && !event.currentTarget.open) closeRoomGoal();
});
for (const [name, clear] of [['operation', closeOperation], ['managed', closeManaged], ['history', closeHistory]]) {
  byId(name + '-dialog').addEventListener('close', event => {
    if (event.currentTarget.open || !view[name]) return;
    clear();
    if (isOnline() && (stateRead?.scope ?? view.stateScope) !== stateScope()) void syncState(false);
  });
}
byId('open-archive').addEventListener('click', () => {
  const dialog = byId('archive-dialog');
  if (dialog.open) return;
  dialog.showModal();
  syncArchive(view.snapshot, directoryReady(), pageClock.leadMs);
  byId('open-archive').disabled = false;
});
byId('refresh').addEventListener('click', () => void refresh());
byId('open-learning').addEventListener('click', openLearning);
byId('room-learning').addEventListener('click', openLearning);
byId('reconnect').addEventListener('click', () => {
  view.connection = 'reconnecting';
  renderConnection();
  void syncState(false);
});
byId('gpt-connect').addEventListener('click', () => void login(false));
byId('gpt-reauthorize').addEventListener('click', () => void login(true));
byId('gpt-disconnect').addEventListener('click', logout);
byId('gpt-recheck').addEventListener('click', () => {
  void syncGpt(true);
  renderGpt(currentRoom());
});
for (const id of ['analyze', 'desk-jump-analysis']) {
  byId(id).addEventListener('click', event => {
    if (event.isTrusted) openRoomGoal(view.roomId, 'analysis');
  });
}
document.addEventListener('visibilitychange', () => {
  if (activityScope()) void syncState(false);
  if (!document.hidden && !isDemo()) {
    view.sessionsAt = null;
    void syncModes('restart');
  }
});
window.addEventListener('online', () => {
  if (!isDemo()) void syncGpt(true);
  void syncState(false);
});
window.addEventListener('offline', () => {
  byId('open-archive').disabled = false;
  interruptRoomStart();
  void syncState(true);
});
new ResizeObserver(showTableHint).observe(byId('detail-data'));
void syncGpt(false);
void syncState(false).then(() => {
  if (!view.snapshot?.demo || location.hash !== '#desk' || live.desk) return;
  const room = deskEntry();
  if (room) enterDesk(room.roomId, null);
});
