import {maintenanceTasks, mountAlert} from './maintenance.js';
import {registry, settlementTasks} from './roster.js';
import {safetyTasks} from './safety.js';

const {el, button} = registry;
const allSources = [
  {kind: 'safety', label: '投放风险', tasks: safetyTasks},
  {kind: 'maintenance', label: '服务告警', tasks: maintenanceTasks},
  {kind: 'settlement', label: '场次待核', tasks: settlementTasks},
];
const perPage = 20;
const priority = row => row.critical ? 0 : row.acknowledged || row.checking ? 3 : row.kind === 'settlement' ? 2 : 1;
const sequence = (a, b) => priority(a) - priority(b) || (b.at ?? 0) - (a.at ?? 0);
const shortTime = (ctx, at) => ctx.timestamp(at)?.slice(5, 16) ?? '时间待核';

function project(data, source, ctx) {
  const {kind, label} = source;
  const rooms = new Map(ctx.state.rooms.map(room => [room.roomId, room]));
  const rows = source.tasks(data, ctx).map(row => {
    const accountIds = row.accountIds ?? [row.accountId];
    const room = rooms.get(row.roomId);
    const host = room && accountIds.every(id => room.accountIds?.includes(id)) && (room.anchorName || room.name);
    const key = JSON.stringify([kind, row.id, row.requestId, row.roomId, row.accountId, row.title]);
    return {...row, kind, label, accountIds, key, title: host ? host + ' · ' + row.title : row.title};
  });
  return {rows, truncated: data.truncated === true};
}

function status(row) {
  if (row.local && !row.critical) return '待查阅';
  if (row.acknowledged) return '已确认';
  if (row.checking) return '补查中';
  if (row.critical) return '优先处理';
  if (row.kind === 'maintenance') return '待确认';
  return row.kind === 'settlement' ? '待核算' : '待核实';
}

function ticket(row, ctx, select) {
  const node = button('', () => select(row), 'wb-ticket');
  node.dataset.kind = row.kind;
  node.dataset.priority = priority(row);
  const target = row.requestId ? '请求 ' + row.requestId : row.roomId ? '房间 ' + row.roomId :
    row.accountIds.length ? '涉及 ' + row.accountIds.length + ' 户' : '中心服务';
  node.append(el('span', 'wb-kind', row.label),
    el('span', 'wb-subject', el('strong', '', row.title), el('small', '', shortTime(ctx, row.at) + ' · ' + target)),
    el('span', 'wb-progress', status(row)));
  return node;
}

function facts(row, ctx) {
  const detail = el('dl', 'wb-facts');
  const add = (name, value) => {
    if (value) detail.append(el('dt', '', name), el('dd', '', value));
  };
  add('北京时间', ctx.timestamp(row.at));
  add('房间 ID', row.roomId);
  add('广告户', row.accountIds.join('、'));
  add('提交设备', row.deviceId);
  add('原请求号', row.requestId);
  return detail;
}

function openTask(panel, row, ctx, onAlerts) {
  panel.replaceChildren(el('div', 'wb-ticket-title', el('span', 'muted', row.label), el('h3', '', row.title)));
  const go = (title, page, options) => button(title, () => ctx.navigate(page, options), 'primary');
  if (row.kind === 'maintenance') {
    const host = el('div', '');
    const admin = ctx.overview.admin;
    panel.append(host, go(admin ? '进入系统维护' : '查看服务状态', admin ? 'maintenance' : 'diagnostics', {focusAlertId: row.id}));
    return mountAlert(host, ctx, row.snapshot, onAlerts);
  }
  panel.append(facts(row, ctx));
  if (row.detail) panel.append(el('p', 'wb-instruction', row.detail));
  if (row.local) {
    panel.append(button('查看原户调控历史', () => ctx.openHistory(row.accountId), 'primary'));
  } else if (row.kind === 'safety') {
    panel.append(go('处理风险', 'safety', {roomId: row.roomId, accountId: row.accountId, focusRequestId: row.requestId}));
  } else {
    panel.append(go('查看本场核算', 'settlement', {roomId: row.roomId, focusRoomId: row.roomId}));
  }
}

export function mount(root, ctx) {
  const sources = allSources.filter(row => row.kind !== 'settlement' || ctx.state?.health?.ordersEnabled === true);
  const memory = ctx.inbox;
  const {signal} = ctx;
  const controls = el('div', 'wb-filters');
  const refresh = button('刷新待办', read, '');
  const stamp = el('span', 'muted');
  const scope = el('span', 'muted', '授权范围 ' + ctx.overview.operator.viewIds.length + ' 户');
  const header = el('div', 'wb-inbox-head', el('h2', '', '当班待处理'), scope, stamp, refresh);
  const warning = el('p', 'wb-inbox-status');
  warning.setAttribute('role', 'status');
  const list = el('div', 'wb-tickets');
  const pager = el('div', 'wb-pager');
  const panel = el('aside', 'wb-ticket-panel');
  panel.tabIndex = -1;
  panel.setAttribute('aria-label', '事项详情');
  const board = el('div', 'wb-inbox-grid', el('div', 'wb-queue', controls, list, pager), panel);
  const shell = el('div', 'wb-inbox', header, warning, board);
  if (ctx.overview.admin) {
    shell.append(el('div', 'wb-shift', button('查看投手与交接', () => ctx.navigate('team'), '')));
  }
  root.replaceChildren(shell);
  let items = [], selected, alertPanel, loading = false, alertRevision = 0;

  function show(row, focus) {
    memory.key = row?.key;
    for (const item of list.querySelectorAll('.wb-ticket')) {
      item.setAttribute('aria-pressed', String(item === buttons.get(row?.key)));
    }
    const scroll = () => {
      if (focus && window.matchMedia('(max-width: 780px)').matches) {
        panel.focus({preventScroll: true});
        panel.scrollIntoView({block: 'start'});
      }
    };
    if (row && row.key === selected?.key) {
      if (row.kind === 'maintenance') {
        alertPanel.update(row.snapshot);
        return scroll();
      }
      if (JSON.stringify(selected) === JSON.stringify(row)) return scroll();
    }
    alertPanel?.close();
    alertPanel = null;
    panel.scrollTop = 0;
    selected = row;
    panel.hidden = !row;
    if (!row) {
      panel.replaceChildren();
      return;
    }
    alertPanel = openTask(panel, row, ctx, data => {
      if (signal.aborted) return;
      const source = sources.find(source => source.kind === 'maintenance');
      const {rows} = project(data, source, ctx);
      alertRevision++;
      items = items.filter(item => item.kind !== source.kind).concat(rows).sort(sequence);
      const removed = !rows.some(item => item.id === row.id);
      draw(removed);
    });
    scroll();
  }

  const buttons = new Map();
  function draw(removed) {
    const focused = [...buttons].find(([, node]) => node === document.activeElement)?.[0];
    const focusedFilter = [...controls.children].indexOf(document.activeElement);
    const counts = new Map(sources.map(({kind}) => [kind, 0]));
    for (const item of items) counts.set(item.kind, counts.get(item.kind) + 1);
    controls.replaceChildren(...[{kind: '', label: '全部'}, ...sources].map(({kind, label}) => {
      const filter = button(label + ' ' + (kind ? counts.get(kind) : items.length), () => {
        memory.kind = kind;
        memory.key = null;
        memory.offset = 0;
        draw();
      }, '');
      filter.setAttribute('aria-pressed', String(kind === memory.kind));
      return filter;
    }));
    const filtered = items.filter(item => !memory.kind || item.kind === memory.kind);
    const match = filtered.findIndex(item => item.key === memory.key);
    if (match >= 0) memory.offset = Math.floor(match / perPage) * perPage;
    else if (memory.offset >= filtered.length) memory.offset = 0;
    const rows = filtered.slice(memory.offset, memory.offset + perPage);
    buttons.clear();
    for (const row of rows) buttons.set(row.key, ticket(row, ctx, target => show(target, true)));
    list.replaceChildren(...buttons.values());
    if (!rows.length) list.append(el('p', 'wb-none', warning.textContent ? '当前没有可列出的事项。' : '暂无待处理事项。'));
    pager.replaceChildren();
    if (filtered.length > perPage) {
      const move = delta => {
        memory.key = null;
        memory.offset += delta;
        draw();
        list.querySelector('button')?.focus();
      };
      const previous = button('上一页', () => move(-perPage), '');
      const next = button('下一页', () => move(perPage), '');
      previous.disabled = !memory.offset;
      next.disabled = memory.offset + perPage >= filtered.length;
      pager.append(previous, (memory.offset + 1) + '–' + (memory.offset + rows.length) + ' / ' + filtered.length, next);
    }
    if (removed) {
      show(null, false);
      panel.hidden = false;
      panel.append(el('p', 'muted', '该告警已不在当前列表中。'));
      panel.focus({preventScroll: true});
    } else show(rows.find(item => item.key === memory.key) ?? rows[0], false);
    controls.children[focusedFilter]?.focus({preventScroll: true});
    buttons.get(focused)?.focus({preventScroll: true});
  }

  let localKey;
  function addSubmissions(rows) {
    localKey = JSON.stringify(rows);
    items = items.filter(row => !row.local);
    const known = new Set(items.map(row => row.requestId));
    for (const row of rows) {
      if (known.has(row.requestId)) continue;
      const critical = ['unknown', 'submitting', 'pending', 'partial'].includes(row.state);
      const title = row.state === 'partial' ? '手动调控部分完成' : critical ? '手动调控待核实' : '手动调控回执待查阅';
      items.push({...row, key: 'submission/' + row.requestId, local: true, kind: 'safety', label: '投放风险', critical,
        accountIds: [row.accountId], title, detail: critical ?
          '请在页面顶部按原请求号核实回执，并核对平台现值，勿重复提交。' : '请查看原户调控历史，核对结果后在页面顶部标为已阅。'});
    }
    items.sort(sequence);
  }

  async function read() {
    if (loading || signal.aborted) return;
    loading = refresh.disabled = true;
    shell.setAttribute('aria-busy', 'true');
    stamp.textContent = '正在核对待办…';
    const revision = alertRevision;
    const available = ctx.overview.operator.viewIds.length > 0;
    const reads = available ? sources.map(async source => {
      const domain = source.kind === 'settlement' && ctx.overview.admin ? 'roster' : source.kind;
      const data = await ctx.request(domain, {action: 'list'}, signal);
      signal.throwIfAborted();
      return project(data, source, ctx);
    }) : [];
    const results = await Promise.allSettled(reads);
    if (signal.aborted) return;
    const problems = [];
    if (!available) problems.push('暂无可查看的广告户，请核对设备权限。');
    items = revision === alertRevision ? [] : items.filter(item => item.kind === 'maintenance');
    for (const [i, result] of results.entries()) {
      if (revision !== alertRevision && sources[i].kind === 'maintenance') continue;
      if (result.status === 'rejected') problems.push(sources[i].label + '读取失败，请刷新。');
      else {
        if (result.value.truncated) problems.push(sources[i].label + '数据未完整返回。');
        items.push(...result.value.rows);
      }
    }
    addSubmissions(ctx.submissions?.() ?? []);
    warning.textContent = problems.join(' ');
    stamp.textContent = '北京时间 ' + (ctx.timestamp(ctx.now()) ?? '待核实');
    draw();
    loading = refresh.disabled = false;
    shell.setAttribute('aria-busy', 'false');
  }

  ctx.onSubmissions?.(rows => {
    if (signal.aborted || loading || localKey === JSON.stringify(rows)) return;
    addSubmissions(rows);
    draw();
  });
  ctx.onRefresh(read);
  void read();
  return () => { alertPanel?.close(); root.replaceChildren(); };
}
