import {decimal, liveGapSummary} from './insights.js';

const byId = id => document.getElementById(id);
const list = rows => Array.isArray(rows) ? rows : [];
const validTime = time => Number.isSafeInteger(time) && time > 0 && time <= 8.64e15;
const styles = new Map();
const dutyPages = new Set(['inbox', 'safety', 'settlement', 'diagnostics']);
const modules = new Map([
  ['settlement', 'roster'], ['diagnostics', 'maintenance'],
  ['rosterAudit', 'roster'], ['teamAudit', 'team'], ['safetyAudit', 'safety'],
]);
const moduleName = name => modules.get(name) ?? name;
function center(name) {
  if (name === 'live') return 'live';
  if (name === 'selection' || name === 'preferences') return 'preferences';
  return dutyPages.has(name) || name === 'duty' ? 'duty' : 'management';
}

function navigationKeys(event) {
  const visible = [...event.currentTarget.querySelectorAll('button:not([hidden]):enabled')];
  const index = visible.indexOf(event.target);
  const positions = {Home: 0, End: visible.length - 1, ArrowLeft: (index + visible.length - 1) % visible.length,
    ArrowRight: (index + 1) % visible.length};
  if (index < 0 || !Object.hasOwn(positions, event.key)) return;
  event.preventDefault();
  visible[positions[event.key]].focus();
}
const interval = 60_000;
const serviceIssues = new Map([
  ['directory', '广告户目录未就绪，请核对巨量授权范围后重新读取。'],
  ['collector', '中心采集异常，请检查采集任务和网络连接。'],
  ['expired', '巨量访问凭据已过期，请检查自动换新，必要时重新授权。'],
]);

function stylesheet(name) {
  if (styles.has(name)) return styles.get(name);
  const link = document.createElement('link');
  const ready = new Promise((resolve, reject) => {
    link.onload = resolve;
    link.onerror = () => {
      styles.delete(name);
      link.remove();
      reject(new Error('页面样式加载失败。'));
    };
  });
  styles.set(name, ready);
  link.rel = 'stylesheet';
  link.href = '/' + name + '.css';
  document.head.append(link);
  return ready;
}

function validate(data) {
  const op = data?.operator;
  if (data?.release !== '2.1' || typeof data.admin !== 'boolean' || !validTime(data.asOf) ||
      !op?.deviceId || typeof op.name !== 'string' || !['active', 'expired', 'suspended'].includes(op.status) ||
      op.expiresAt !== null && !validTime(op.expiresAt) || typeof op.requiresPolicy !== 'boolean' ||
      ![op.viewIds, op.controlIds, op.managedIds].every(ids => Array.isArray(ids) && ids.length <= 1024 &&
        new Set(ids).size === ids.length && ids.every(id => typeof id === 'string' && /^[1-9]\d{0,31}$/u.test(id)))) return false;
  const visible = new Set(op.viewIds), controls = new Set(op.controlIds);
  return op.controlIds.every(id => visible.has(id)) && op.managedIds.every(id => controls.has(id));
}

const collectionNames = new Map(Object.entries({
  costs: '消耗日报', cost: '消耗日报', awemes: '抖音号', rooms: '直播场次', details: '投放明细', detail: '投放明细',
}));

function collectionWarnings(health) {
  const messages = [], limited = [];
  const rows = Object.entries(health.collection ?? {});
  for (const [kind, row] of rows) {
    if (!row?.throttled) continue;
    const name = collectionNames.get(kind) ?? '部分采集';
    limited.push(Number.isSafeInteger(row.throttled) ? `${name} ${row.throttled} 户` : name);
  }
  if (health.collectorError || health.spi?.error || health.timelineError ||
      health.degraded && (!limited.length || rows.some(([, row]) => row?.pending))) messages.push('采集服务异常');
  if (health.throttled) messages.push('巨量平台全局限流');
  else if (limited.length) messages.push(`局部限流（${limited.join('、')}）`);
  return messages;
}

function healthNotices(state, now) {
  const {health, asOf} = state;
  const messages = [];
  if (!validTime(asOf) || now - asOf >= 300_000) messages.push('中心快照缺失或已过期');
  messages.push(...collectionWarnings(health));
  if (health.maintenanceError) messages.push('维护检查异常');
  if (health.archiveError) messages.push('原场结算暂不可用');
  if (health.detailTruncated) messages.push('广告明细已截断');
  const gaps = liveGapSummary(state, now);
  if (gaps) messages.push('在播中有 ' + gaps);
  return messages;
}

export function createWorkspace({view, request, now, notify, timestamp, reload, onLive, render, submissions, openHistory}) {
  const nav = byId('workspace-nav'), banner = byId('workspace-alerts'), root = byId('workspace-content');
  const subnav = byId('workspace-subnav'), auditNav = byId('workspace-audit-nav'), emergency = byId('workspace-emergency');
  const menus = [nav, subnav, auditNav];
  const buttons = new Map(menus.flatMap(menu => [...menu.querySelectorAll('[data-page]')])
    .map(button => [button.dataset.page, button]));
  const attempts = new Map();
  const selectionDrafts = new Map();
  let inbox = {kind: '', offset: 0};
  let draftOwner;
  const title = document.title;
  let page = 'live', current, overview, scope, reading, timer, ready = false, error = '', paused = false;
  let notices, risks, lastValid, lastScroll = 0;
  const active = () => overview?.operator?.status === 'active' &&
    (overview.operator.expiresAt === null || overview.operator.expiresAt > now());
  const admin = () => active() && overview.admin;
  const managedOnly = () => view.snapshot?.health?.managedOnly === true;
  const hasCrm = () => view.snapshot?.health?.ordersEnabled === true;
  const hasSelection = () => Number.isSafeInteger(view.snapshot?.health?.selectedAccountCount) || Array.isArray(view.snapshot?.monitoredAwemeIds) ||
    view.snapshot?.accounts.some(row => Object.hasOwn(row, 'collectionStatus'));
  function visible(name) {
    if (['roster', 'rosterAudit', 'settlement'].includes(name) && !hasCrm()) return false;
    if (name === 'management' || name === 'order-settings') return active();
    return ['live', 'duty'].includes(center(name)) || admin() && (name !== 'selection' || hasSelection());
  }
  const enabled = name => ['live', 'duty', 'diagnostics'].includes(name) ||
    active() && visible(name) && (buttons.has(name) || name === 'selection');
  const destination = name => {
    if (name === 'duty') return active() ? 'inbox' : 'diagnostics';
    if (name === 'management') return 'order-settings';
    if (name === 'audit') return hasCrm() ? 'rosterAudit' : 'teamAudit';
    return name;
  };
  const selected = () => ({roomId: view.roomId, accountId: view.accountId});

  function updateEmergency() {
    if (!admin() || !dutyPages.has(page) || page === 'safety' || !risks || !current?.canStopAll) {
      emergency.hidden = true;
      return;
    }
    if (current.checkedRisks === risks && current.checkedState === view.snapshot && current.checkedOverview === overview) return;
    Object.assign(current, {checkedRisks: risks, checkedState: view.snapshot, checkedOverview: overview});
    try { emergency.hidden = !current.canStopAll(risks, {overview, state: view.snapshot}); }
    catch { emergency.hidden = true; }
  }

  function navigation() {
    nav.hidden = !ready || !!view.snapshot?.demo || !!view.gpt?.demo;
    byId('workspace-live').hidden = byId('refresh').hidden = page !== 'live';
    byId('workspace-page').hidden = page === 'live';
    const area = center(page);
    const audit = page.endsWith('Audit');
    subnav.hidden = area !== 'duty' && area !== 'management';
    auditNav.hidden = !audit;
    for (const [name, button] of buttons) {
      button.hidden = !visible(name) || (button.parentElement === subnav && center(name) !== area);
      button.disabled = !enabled(name);
      if (name === area || name === page || (audit && name === 'audit')) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    updateEmergency();
    const label = buttons.get(page === 'selection' ? 'preferences' : page).textContent;
    document.title = page === 'live' ? title : label + ' · ' + title;
    byId('workspace-title').textContent = label;
    const op = overview?.operator;
    const role = managedOnly() ? (admin() ? '管理员 · 仅限按场托管' : '仅限按场托管') :
      admin() ? '管理员' : !op?.controlIds.length ? '只读' : op.managedIds.length ? '可申请托管' : '手动调控';
    const identity = byId('workspace-identity');
    identity.textContent = active() ? op.name + ' · ' + role : '授权待核实';
    identity.title = identity.textContent;
  }

  function showNotices() {
    const state = view.snapshot;
    const issue = serviceIssues.get(overview?.serviceIssue);
    const available = scope && scope !== 'directory' && !issue;
    const warnings = available && state ? healthNotices(state, now()) : [];
    if (issue) warnings.push(issue);
    const op = overview?.operator;
    if (op && !active()) warnings.unshift(op.status === 'suspended' ? '投手权限已暂停' : '设备授权已到期');
    else if (op?.expiring || op?.expiresAt && op.expiresAt - now() <= 604_800_000) warnings.push('设备授权将于 ' + timestamp(op.expiresAt) + ' 到期');
    if (admin() && validTime(notices?.oceanExpiresAt) && notices.oceanExpiresAt <= now()) warnings.push('巨量访问凭据已过期，等待换新');
    if (error) warnings.unshift(error + (lastValid ? '，上次核实 ' + timestamp(lastValid) : ''));
    if (notices === null) warnings.push('维护通知读取失败');
    if (risks === null) warnings.push('风险数据读取失败');
    const alerts = list(risks?.alerts);
    const pending = list(risks?.pending).length + alerts.filter(row => row.creation === true && row.code === 'pending').length;
    const warningsCount = alerts.filter(row => row.code !== 'pending').length;
    const local = state?.health?.desktop?.pending;
    const unread = list(notices?.alerts).filter(row => !row.acknowledged);
    if (unread.length) warnings.unshift('服务告警 ' + unread.length + ' 条待确认');
    if (warningsCount) warnings.unshift('风险提醒 ' + warningsCount + ' 条');
    if (alerts.some(row => row.creation === true && row.enabled === true)) warnings.unshift('新广告异常开启，请立即人工核实并暂停');
    if (pending) warnings.unshift('中心待核 ' + pending + ' 笔');
    if (available && local > 0) warnings.unshift('本机待核 ' + local + ' 笔，请按原请求复核');
    const risk = active() && !!(pending || warningsCount || local > 0 || risks === null);
    buttons.get('duty').toggleAttribute('data-alert', !!warnings.length);
    buttons.get('safety').toggleAttribute('data-alert', risk);
    buttons.get('diagnostics').toggleAttribute('data-alert', !!(warnings.length && (!risk || unread.length || notices === null)));
    updateEmergency();
    banner.hidden = nav.hidden || !warnings.length;
    banner.dataset.tone = issue || risk || error || unread.some(row => row.level === 'critical') ? 'bad' : 'warn';
    const summary = byId('workspace-summary'), text = warnings.join(' · ');
    if (summary.textContent !== text) summary.textContent = text;
    byId('workspace-risk').hidden = !risk || page === 'safety';
    byId('workspace-notices').hidden = page === 'maintenance' || page === 'diagnostics';
  }

  function dispose() {
    const old = current;
    current = null;
    old?.controller.abort();
    try { old?.destroy?.(); }
    catch { notify('页面关闭时发生异常，请重新打开工作台。', 'bad'); }
    root.replaceChildren();
  }

  function context(job, selection) {
    const {signal} = job.controller;
    return {
      ...selection, signal, now, page, timestamp, inbox, submissions, openHistory,
      onRefresh(listener) { job.onRefresh = listener; },
      onSafetyRefresh(listener) { job.refreshSafety = listener; },
      onSubmissions(listener) { job.submissions = listener; },
      navigate(target, options) {
        if (job === current && !signal.aborted) void open(target, {...selected(), ...options});
      },
      get state() { return view.snapshot; },
      get collectionWarnings() { return collectionWarnings(view.snapshot.health); },
      get overview() { return overview; },
      get gpt() { return view.gpt; },
      notify(message, tone) { if (!signal.aborted) notify(message, tone); },
      reload() {
        if (signal.aborted) return;
        reload();
        void refresh();
      },
      async request(domain, body, cancel) {
        const combined = cancel ? AbortSignal.any([signal, cancel]) : signal;
        combined.throwIfAborted();
        if (domain !== 'local' && (!active() || !admin() && (['team', 'preferences', 'limits', 'selection', 'roster'].includes(domain) ||
            domain === 'order-settings' && body !== undefined || domain === 'maintenance' && body.action === 'ack' || domain === 'settlement' && body.action !== 'list'))) {
          throw Object.assign(new Error('当前设备无此操作权限，请重新核实授权。'), {status: 403});
        }
        try {
          const data = await request(domain, body, combined);
          combined.throwIfAborted();
          if (domain !== 'local' && !active()) {
            sync();
            throw Object.assign(new Error('设备授权已到期，请重新核实授权。'), {status: 403});
          }
          if (domain === 'maintenance' || domain === 'safety') update(domain, data);
          return data;
        } catch (cause) {
          combined.throwIfAborted();
          if (domain === 'maintenance') notices = null;
          if (domain === 'safety') risks = null;
          showNotices();
          if (cause.status === 401 || cause.status === 403 && domain === 'selection' && body.action !== 'save') {
            selectionDrafts.clear();
            apply(null);
          }
          if (cause.status === 401 || cause.status === 403) void refresh();
          throw cause;
        }
      },
    };
  }

  async function open(name, selection) {
    if (!enabled(name)) return;
    const fromContent = root.contains(document.activeElement);
    if (page === 'live') lastScroll = window.scrollY;
    dispose();
    page = name;
    navigation();
    if (fromContent && ['duty', 'management'].includes(center(name))) buttons.get(name)?.focus({preventScroll: true});
    showNotices();
    window.scrollTo(0, page === 'live' ? lastScroll : 0);
    if (page === 'live') return onLive();
    const job = {controller: new AbortController()};
    current = job;
    if (name === 'order-settings') {
      mountOrderSettings(root, context(job, selection));
      return;
    }
    const status = document.createElement('p');
    status.className = 'wb-loading';
    status.setAttribute('role', 'status');
    status.textContent = '正在载入' + buttons.get(name === 'selection' ? 'preferences' : name).textContent + '…';
    root.replaceChildren(status);
    try {
      const asset = moduleName(name);
      const attempt = attempts.get(asset);
      const path = './' + asset + '.js' + (attempt ? '?retry=' + attempt : '');
      if (admin() && dutyPages.has(name) && name !== 'safety') {
        void import('./safety.js').then(({canStopAll}) => {
          if (job !== current) return;
          job.canStopAll = canStopAll;
          updateEmergency();
        }).catch(() => { if (job === current) emergency.hidden = true; });
      }
      const [{mount}] = await Promise.all([import(path), stylesheet(asset), name === 'inbox' && stylesheet('maintenance')]);
      if (job !== current || !enabled(name)) return;
      const host = document.createElement('div');
      root.replaceChildren(host);
      const options = name === 'preferences' && hasSelection() ? {
        openLinks() { if (job === current) void open('selection', selected()); },
      } : name === 'selection' ? {
        back() { if (job === current) void open('preferences', selected()); },
        drafts: selectionDrafts,
        onSnapshot(listener) { job.snapshot = view.snapshot; job.sync = listener; },
      } : selection;
      job.destroy = mount(host, context(job, options));
    } catch {
      if (job !== current) return;
      const asset = moduleName(name);
      attempts.set(asset, (attempts.get(asset) ?? 0) + 1);
      dispose();
      status.textContent = '页面加载失败，请检查工作台安装文件。';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'button';
      retry.textContent = '重新加载';
      retry.onclick = () => void open(name, selection);
      root.append(status, retry);
    }
  }

  function update(domain, data) {
    if (!validTime(data?.asOf) || !Array.isArray(data.alerts)) throw new Error('通知数据格式无效。');
    const visible = new Set(overview.operator.viewIds);
    if (domain === 'maintenance') {
      if (data.asOf < notices?.asOf) return;
      const alerts = data.alerts.filter(row => (hasCrm() || row?.code !== 'order_abnormal') && Array.isArray(row?.accountIds) &&
        (admin() || row.accountIds.length) && row.accountIds.every(id => visible.has(id)));
      notices = {asOf: data.asOf, alerts, oceanExpiresAt: admin() ? data.oceanExpiresAt : null};
    } else {
      if (!Array.isArray(data.policies) || !Array.isArray(data.pending)) throw new Error('风险数据格式无效。');
      if (data.asOf < risks?.asOf) return;
      const allowed = row => visible.has(row?.accountId);
      risks = {...data, pending: data.pending.filter(allowed), alerts: data.alerts.filter(allowed),
        policies: data.policies.filter(allowed)};
    }
    showNotices();
  }

  async function readList(domain, signal) {
    const prior = domain === 'maintenance' ? notices : risks;
    try {
      const data = await request(domain, {action: 'list'}, signal);
      if (signal.aborted || prior !== (domain === 'maintenance' ? notices : risks)) return;
      update(domain, data);
    } catch {
      if (signal.aborted) return;
      if (domain === 'maintenance' && prior === notices) notices = null;
      if (domain === 'safety' && prior === risks) risks = null;
    }
  }

  function apply(data) {
    const changed = data?.serviceIssue !== overview?.serviceIssue || data?.admin !== overview?.admin ||
      JSON.stringify(data?.operator) !== JSON.stringify(overview?.operator);
    overview = data;
    if (view.denied || data?.operator && (!admin() || draftOwner !== data.operator.deviceId)) selectionDrafts.clear();
    if (admin()) draftOwner = data.operator.deviceId;
    if (changed || !active()) {
      notices = risks = undefined;
      inbox = {kind: '', offset: 0};
    }
    if (page !== 'live' && (changed || !enabled(page))) {
      const fallback = page === 'maintenance' ? 'diagnostics' : 'live';
      void open(enabled(page) ? page : fallback, selected());
    }
    navigation();
  }

  async function refresh() {
    if (!scope || paused) return;
    clearTimeout(timer);
    reading?.abort();
    const controller = new AbortController();
    reading = controller;
    const {signal} = controller;
    try {
      const data = await request('overview', {action: 'read'}, signal);
      if (signal.aborted) return;
      if (!validate(data) || view.denied && data.operator.status === 'active') throw new Error('工作台授权信息不完整。');
      error = '';
      if (scope === 'directory' || serviceIssues.has(data.serviceIssue)) {
        const {serviceIssue, operator} = data;
        const current = operator.status === 'active' && (operator.expiresAt === null || operator.expiresAt > now());
        apply(current && serviceIssues.has(serviceIssue) ? {serviceIssue} : null);
        return;
      }
      lastValid = data.asOf;
      apply(data);
      render();
      if (active() && data.operator.viewIds.length) {
        if (current?.onRefresh) {
          await current.onRefresh();
          return;
        }
        const domains = moduleName(page) === 'maintenance' && current?.destroy ? ['safety'] : ['safety', 'maintenance'];
        await Promise.all(domains.map(domain => domain === 'safety' && current?.refreshSafety ?
          current.refreshSafety() : readList(domain, signal)));
      }
    } catch (cause) {
      if (signal.aborted) return;
      if (cause.status === 401 || cause.status === 403) selectionDrafts.clear();
      error = scope === 'directory' ? '' : '工作台授权读取失败';
      apply(null);
    } finally {
      if (!signal.aborted) {
        reading = null;
        timer = setTimeout(refresh, interval);
        render();
      }
    }
  }

  function sync() {
    if (paused) return;
    const state = view.snapshot;
    const online = view.connection === 'online' && !state?.demo && !view.gpt?.demo;
    const directory = online ? state?.health?.directoryReady : null;
    const key = directory === true ? JSON.stringify([state.accounts.map(row => row.accountId).sort(),
      [...list(state.controlAccountIds)].sort(), managedOnly(), hasCrm(), hasSelection()]) :
      directory === false ? 'directory' : view.denied ? 'denied' : null;
    if (scope !== key) {
      scope = key;
      reading?.abort();
      clearTimeout(timer);
      error = '';
      if (page === 'preferences' && directory === true && !view.denied && admin()) {
        dispose();
        notices = risks = overview = undefined;
        navigation();
      } else apply(null);
      if (scope) void refresh();
    } else if (overview?.operator?.status === 'active' && !active()) {
      apply({...overview, admin: false, operator: {...overview.operator, status: 'expired'}});
    }
    if (current?.sync && current.snapshot !== state && admin()) {
      current.snapshot = state;
      current.sync();
    }
    showNotices();
  }

  for (const [name, button] of buttons) {
    button.addEventListener('click', () => {
      const target = destination(name);
      if (target !== page) void open(target, selected());
    });
  }
  for (const menu of menus) menu.addEventListener('keydown', navigationKeys);
  emergency.onclick = () => {
    if (!emergency.hidden && admin()) void open('safety', {...selected(), emergency: true});
  };
  byId('workspace-notices').onclick = () => void open(admin() ? 'maintenance' : 'diagnostics', selected());
  byId('workspace-risk').onclick = () => void open('safety', selected());
  window.addEventListener('beforeunload', event => {
    if (selectionDrafts.size) event.preventDefault();
  });
  window.addEventListener('pagehide', () => {
    paused = true;
    reading?.abort();
    clearTimeout(timer);
    dispose();
    selectionDrafts.clear();
    scope = null;
    overview = notices = risks = null;
  });
  window.addEventListener('pageshow', () => {
    if (!paused) return;
    paused = false;
    void open('live', selected());
    reload();
  });
  stylesheet('workspace').then(() => {
    ready = true;
    navigation();
    showNotices();
  }).catch(() => notify('工作台导航样式加载失败，请检查安装文件。', 'bad'));

  return {
    sync,
    updateSubmissions(rows) { current?.submissions?.(rows); },
    get admin() { return admin(); },
    get operator() { return overview?.operator; },
    restrict(ids, field) {
      if (!active()) return [];
      const allowed = new Set(overview.operator[field]);
      return ids.filter(id => allowed.has(id));
    },
    protectedObjects(accountId) {
      const at = now();
      if (!active() || !overview.operator.viewIds.includes(accountId) || !Array.isArray(risks?.grants) ||
          risks.asOf > at || at - risks.asOf >= 120_000) return;
      return risks.grants.filter(row => row.accountId === accountId && (admin() ||
        row.deviceId === overview.operator.deviceId && overview.operator.controlIds.includes(accountId)) &&
        (row.status === 'pending' || (row.status === 'armed' || row.status === 'checking') && row.expiresAt > at));
    },
    policy(roomId, accountId) {
      if (!risks || now() - risks.asOf >= 120_000 || risks.alerts.some(row => row.accountId === accountId)) return;
      const row = risks.policies.find(item => item.accountId === accountId);
      if (!row) return null;
      if (row.deviceId === overview.operator.deviceId && row.roomId === roomId && row.status === 'active' &&
          validTime(row.expiresAt) && row.expiresAt > now()) return row;
    },
    openSafety(roomId, accountId) { void open('safety', {roomId, accountId}); },
    openPreferences() { void open('preferences', selected()); },
  };
}

const adScopes = new Map([
  ['account', '多户归因按广告户汇总，须覆盖全部关联户。'],
  ['room', '多户归因按直播间去重，各户的整场数据须一致。'],
  ['unknown', '多户归因方式待核实，暂不合并各户的整场数据。'],
]);
const validTarget = n => n === null || Number.isSafeInteger(n) && n > 0 && n <= 1_000_000_000;

export function orderTargets(cost, count) {
  const amount = /^(\d+)(?:\.(\d{1,2}))?$/u.exec(cost.trim());
  const targetCostFen = !cost.trim() ? null : amount ? Number(amount[1] + (amount[2] ?? '').padEnd(2, '0')) : NaN;
  const targetCount = !count.trim() ? null : /^\d+$/u.test(count.trim()) ? Number(count.trim()) : NaN;
  if (!validTarget(targetCostFen)) return {field: 'order-cost', error: '请输入 0.01 至 10,000,000 元，最多两位小数，或留空。'};
  if (!validTarget(targetCount)) return {field: 'order-count', error: '请输入 1 至 1,000,000,000 的整数，或留空。'};
  return {targetCostFen, targetCount};
}

function mountOrderSettings(root, ctx) {
  root.replaceChildren(byId('order-settings-template').content.cloneNode(true));
  const form = byId('order-settings'), fields = byId('order-fields'), save = byId('order-save');
  const reload = byId('order-reload'), message = byId('order-message'), access = byId('order-access');
  const cost = byId('order-cost'), count = byId('order-count');
  let editable = false, busy = false;

  function status(text, tone) {
    message.textContent = text;
    message.dataset.tone = tone;
  }

  async function load(input) {
    if (busy || ctx.signal.aborted || input && !editable) return;
    busy = fields.disabled = reload.disabled = save.disabled = true;
    status(input ? '正在保存…' : '正在读取…', '');
    try {
      const data = await ctx.request('order-settings', input);
      if (ctx.signal.aborted) return;
      if (!['auto', 'crm', 'ad'].includes(data?.mode) || !validTarget(data.targetCostFen) ||
          !validTarget(data.targetCount) || !adScopes.has(data.adScope) || typeof data.canEdit !== 'boolean') {
        throw new Error('订单设置返回格式无效。');
      }
      editable = data.canEdit && ctx.overview?.admin === true;
      form.elements.namedItem('mode').value = data.mode;
      cost.value = data.targetCostFen == null ? '' : decimal(data.targetCostFen);
      count.value = data.targetCount == null ? '' : String(data.targetCount);
      byId('order-scope').textContent = adScopes.get(data.adScope);
      access.textContent = editable ? '企业管理员可为全体投手设置分析口径。保存后以各场次返回的核算结果为准。' :
        '当前设备仅可查看。修改企业分析口径或广告目标请联系管理员。';
      const mismatch = input && Object.keys(input).some(key => input[key] !== data[key]);
      status(mismatch ? '返回结果与提交值不一致，请重新读取。' : input ? '已保存企业订单数据源设置。' : '',
        mismatch ? 'bad' : 'good');
      if (input) ctx.reload();
    } catch (error) {
      if (ctx.signal.aborted) return;
      editable = false;
      access.textContent = '设置暂不可编辑';
      status(error.status === 403 ? '无权修改订单设置，请核对设备权限。' :
        input ? '保存结果待核实，请重新读取后再操作。' : '暂时无法读取订单设置，请检查中心连接后重试。', 'bad');
    } finally {
      busy = reload.disabled = false;
      fields.disabled = save.disabled = save.hidden = !editable;
    }
  }

  form.addEventListener('input', () => {
    status('', '');
    cost.removeAttribute('aria-invalid');
    count.removeAttribute('aria-invalid');
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!event.isTrusted || !editable || busy || !ctx.overview?.admin) return;
    const targets = orderTargets(cost.value, count.value);
    if (targets.error) {
      status(targets.error, 'bad');
      byId(targets.field).setAttribute('aria-invalid', 'true');
      byId(targets.field).focus();
      return;
    }
    void load({mode: form.elements.namedItem('mode').value, ...targets});
  });
  reload.addEventListener('click', () => void load());
  void load();
}
