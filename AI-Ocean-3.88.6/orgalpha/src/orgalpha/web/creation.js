import {orderReading} from './insights.js';

const editions = new Map([['standard', '智擎版 · 项目'], ['marketing', '标准版 · 项目和单元']]);
const states = new Map([
  ['running', '单次托管中'], ['hold', '维持现状，未新建'], ['stopped', '已停止托管'],
  ['pending', '提交结果待核实'], ['verified', '已新建，全部关闭'], ['failed', '新建失败'],
  ['projectOnly', '仅建父项目，单元未提交，已结案'],
]);
const id = value => typeof value === 'string' && /^[1-9]\d{0,31}$/u.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const time = value => positive(value) && value <= 8.64e15;
const visible = value => typeof value === 'string' && value.trim() && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value);
const ids = rows => Array.isArray(rows) && rows.length <= 1024 && rows.every(id) && new Set(rows).size === rows.length;
const modelName = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/u.test(value);
const money = fen => '¥' + (BigInt(fen) / 100n).toLocaleString('zh-CN') + '.' + String(fen % 100).padStart(2, '0');
const beijing = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium'});
const stamp = value => time(value) ? beijing.format(value) : '未记录';
const same = (row, expected) => Object.keys(expected).every(key => row?.[key] === expected[key]);
const scopeOf = ({roomId, accountId, edition}) => ({roomId, accountId, edition});
const price = ({budgetFen, bidFen}) => '日预算 ' + money(budgetFen) + ' · ' + (bidFen === null ? '自动出价' : '出价 ' + money(bidFen));
const unresolved = new Map();
let context, editor, directory, rooms, granted, permitted;

function index(rows, key) {
  const result = new Map();
  for (const row of rows ?? []) {
    const value = row?.[key];
    result.set(value, result.has(value) ? null : row);
  }
  return result;
}

function available(room) {
  return room.accountIds.filter(accountId => {
    const row = directory.get(accountId);
    if (!permitted.has(accountId) || !Array.isArray(row?.awemes)) return false;
    const links = row.awemes.filter(item => item?.awemeId === room.awemeId);
    return links.length === 1 && [room, row, links[0]].every(item =>
      (item.company === undefined || item.company === 'orgalpha') && (item.accountId === undefined || item.accountId === accountId));
  });
}

export function creationReason(roomId) {
  if (context?.demo || context?.snapshot?.demo) return '演示模式只读';
  const state = context?.snapshot;
  if (!context?.online || state?.company !== 'orgalpha' || state.version !== '2.0') return '请先连接企业甲中心';
  if (state.health?.directoryReady !== true) return '广告户目录未就绪';
  const room = rooms.get(roomId);
  if (!id(roomId) || !id(room?.anchorId) || !ids(room.accountIds) || !visible(room.awemeId) ||
      !/^[^\s\p{C}]{1,128}$/u.test(room.awemeId) || !time(room.startedAt)) return '本场归属待核实';
  if (!available(room).length) return '本场关联广告户待核实';
  return '';
}

function binding(room) {
  return JSON.stringify([room.roomId, room.startedAt, room.awemeId, room.anchorId, room.anchorName, room.accountIds,
    available(room), context.admin]);
}

export function syncCreation(input) {
  if (input.snapshot !== context?.snapshot) {
    const state = input.snapshot;
    directory = index(state?.accounts, 'accountId');
    rooms = index(state?.rooms, 'roomId');
    granted = new Set(ids(state?.controlAccountIds) && state.controlAccountIds.every(key => directory.get(key)) ?
      state.controlAccountIds : []);
  }
  permitted = new Set(input.admin && ids(input.viewAccountIds) ? input.viewAccountIds :
    ids(input.controlAccountIds) ? input.controlAccountIds.filter(key => granted.has(key)) : []);
  context = input;
  if (!editor) return;
  const {roomId} = editor.scope;
  if (roomId !== input.roomId || creationReason(roomId) ||
      binding(rooms.get(roomId)) !== editor.binding) {
    close(editor);
    return;
  }
  render(editor);
}

function validTemplate(row, awemeId) {
  return row?.awemeId === awemeId && typeof row.templateId === 'string' && /^[A-Za-z0-9._-]{1,128}$/u.test(row.templateId) &&
    typeof row.fingerprint === 'string' && /^[a-f0-9]{64}$/u.test(row.fingerprint) &&
    positive(row.budgetFen) && (row.bidFen === null || positive(row.bidFen));
}

function matchesRequest(row, original) {
  return same(row, scopeOf(original)) && ['requestId', 'templateId', 'fingerprint', 'budgetFen', 'bidFen', 'awemeId']
    .every(field => row[field] === original[field]) &&
    ['sentAt', 'projectId', 'promotionId', 'approvedAt'].every(key => original[key] == null || row[key] === original[key]) &&
    (original.enabled !== true || row.observedAt >= original.observedAt && (row.enabled === true || ['verified', 'projectOnly'].includes(row.state))) &&
    (!row.approvedAt || !original.model || ['targetCostFen', 'targetOrders', 'model'].every(key => row[key] === original[key]));
}

function receipt(row, panel, original) {
  if (row?.ok !== true || !same(row, panel.scope) || !id(row.requestId) || !validTemplate(row, panel.awemeId) ||
      !states.has(row.state) || !time(row.createdAt) || row.createdAt > context.now() ||
      row.sentAt !== null && (!time(row.sentAt) || row.sentAt < row.createdAt || row.sentAt > context.now()) ||
      row.observedAt !== null && (!time(row.observedAt) || !row.sentAt || row.observedAt < row.sentAt || row.observedAt > context.now()) ||
      typeof row.message !== 'string' ||
      original && !matchesRequest(row, original)) return false;
  if (row.approvedAt != null && (!time(row.approvedAt) || row.approvedAt > context.now() || !modelName(row.model) ||
      !positive(row.targetCostFen) || !positive(row.targetOrders) || !positive(row.targetCostFen * row.targetOrders))) return false;
  if (row.projectId !== null && (!id(row.projectId) || !row.sentAt) || row.promotionId !== null &&
      (row.edition !== 'marketing' || !row.projectId || !id(row.promotionId) || row.promotionId === row.projectId)) return false;
  if (row.state === 'verified') return row.enabled === false && row.projectId !== null &&
    (row.edition === 'standard' || row.promotionId !== null) && time(row.observedAt);
  if (row.state === 'projectOnly') return row.edition === 'marketing' && row.enabled === false &&
    row.projectId !== null && row.promotionId === null && time(row.observedAt);
  if (row.state === 'failed') return row.projectId === null && row.enabled === null &&
    (row.sentAt === null) === (row.observedAt === null);
  if (row.enabled === true) return row.state === 'pending' && row.projectId !== null && time(row.observedAt);
  return row.enabled === null && (row.state === 'pending' || row.sentAt === null);
}

function remember(row) {
  if (['running', 'pending'].includes(row.state)) unresolved.set(row.requestId, row);
  else unresolved.delete(row.requestId);
}

function element(tag, style, ...children) {
  const node = document.createElement(tag);
  if (style) node.className = style;
  node.append(...children);
  return node;
}

function button(label, run) {
  const node = element('button', 'button', label);
  node.type = 'button';
  node.onclick = event => {
    if (node.isConnected && !node.disabled) run(event);
  };
  return node;
}

function choices(node, placeholder, entries) {
  const prior = node.value;
  node.replaceChildren(new Option(placeholder, ''), ...entries.map(([key, value]) => new Option(value, key)));
  if (entries.some(([key]) => key === prior)) node.value = prior;
}

function facts(pairs) {
  return element('dl', 'health-entries', ...pairs.map(([label, value]) =>
    element('div', '', element('dt', '', label), element('dd', '', value))));
}

function goals(row) {
  return '目标归因付费成本 ' + money(row.targetCostFen) + '/次 · ' + row.targetOrders + ' 次 · ' + row.model;
}

function record(panel, row) {
  const state = row.enabled === true ? '回读异常，发现广告开启' : states.get(row.state) || '结果未知，禁止重提';
  const heading = element('div', 'record-heading', element('strong', '', state));
  function action(label, name) {
    const control = button(label, () => void request(panel, name, row));
    control.disabled = !!panel.busy;
    heading.append(control);
  }
  if (row.state === 'pending') action('按原请求只读复核', 'review');
  if (row.state === 'unknown' || row.state === 'running') action('查询原请求', 'status');
  const failed = row.state === 'failed' && row.sentAt !== null;
  const result = row.enabled === true ? '发现开启 · ' + stamp(row.observedAt) :
    row.state === 'projectOnly' ? '父项目关闭，项目下无单元 · ' + stamp(row.observedAt) :
    row.state === 'verified' ? '已核实全部关闭 · ' + stamp(row.observedAt) :
    failed ? '已核实未生成新项目 · ' + stamp(row.observedAt) :
    ['pending', 'unknown'].includes(row.state) ? '尚未核实，禁止重复新建' : '未核实新对象';
  const pairs = [
    ['原请求号', row.requestId],
    ['本机审批', row.approvedAt ? stamp(row.approvedAt) + ' · ' + goals(row) : '本机审批记录待核实'],
    ['范围', '房间 ' + row.roomId + ' · 户号 ' + row.accountId + ' · ' + editions.get(row.edition)],
    ['模板', row.templateId + ' · ' + price(row)],
    ['模板指纹', row.fingerprint],
    ['请求账本', '登记 ' + stamp(row.createdAt) + ' · 提交许可 ' + stamp(row.sentAt)],
    [failed ? '创建结果' : '独立回读', result],
  ];
  if (row.projectId) pairs.push(['项目 ID', row.projectId]);
  if (row.promotionId) pairs.push(['单元 ID', row.promotionId]);
  const node = element('article', 'control-record', heading, facts(pairs));
  if (row.message) {
    const message = element('p', 'form-message', row.message);
    if (row.state === 'running') panel.progress.set(row, message);
    node.append(message);
  }
  return node;
}

function history(panel) {
  const rows = new Map(panel.rows.map(row => [row.requestId, row]));
  for (const row of unresolved.values()) {
    if (same(row, panel.scope) && row.awemeId === panel.awemeId) rows.set(row.requestId, row);
  }
  const sorted = [...rows.values()].sort((a, b) =>
    Number(unresolved.has(b.requestId)) - Number(unresolved.has(a.requestId)) || (b.createdAt || 0) - (a.createdAt || 0));
  const risks = sorted.filter(row => row.enabled === true);
  panel.alert.hidden = !risks.length;
  panel.alert.textContent = risks.length ? '回读发现广告开启，可能产生消耗。' + risks.map(row =>
    '项目 ID ' + row.projectId + (row.promotionId ? ' · 单元 ID ' + row.promotionId : '') + ' · ' + stamp(row.observedAt) +
    '（北京时间）。').join('') + '请立即联系投手按完整 ID 人工核查并处置，随后按原请求只读复核。禁止重复新建。' : '';
  panel.progress = new Map();
  panel.history.replaceChildren(...sorted.map(row => record(panel, row)));
  if (!sorted.length && panel.loaded) panel.history.append(element('p', 'form-message', '本场本户该版本暂无新建记录。'));
}

function render(panel) {
  const room = rooms.get(panel.scope.roomId);
  const reading = orderReading(room, context.snapshot.asOf, room.accountIds.filter(id => directory.get(id)).length);
  const payments = reading.source === 'ad' && reading.scope === 'room' ?
    '本场广告归因付费 ' + reading.count + ' 次 · 同期消耗 ' + money(reading.spendFen) : '整场广告归因数据待核实';
  const identity = [room.anchorName || room.name, '房间 ' + room.roomId, '抖音号 ' + room.awemeId,
    panel.scope.accountId && '广告户 ' + panel.scope.accountId, payments]
    .filter(Boolean).join(' · ');
  if (panel.room.textContent !== identity) panel.room.textContent = identity;
  panel.account.disabled = panel.edition.disabled = !!panel.busy;
  panel.reload.disabled = !!panel.busy || !panel.scope.accountId;
  const message = panel.busy || panel.error || (!panel.scope.accountId ? '请选择本场关联广告户。' :
    context.admin ? '管理员仅可查看账本和按原请求只读复核。' : '仅可查看账本和按原请求只读复核。');
  panel.message.dataset.tone = panel.error ? 'bad' : '';
  if (message !== panel.message.textContent) panel.message.textContent = message;
}

function acceptList(panel, data) {
  if (!same(data, panel.scope) || !Array.isArray(data.templates) || !Array.isArray(data.rows) ||
      !data.templates.every(row => validTemplate(row, panel.awemeId) && time(row.expiresAt) && visible(row.name)) ||
      new Set(data.templates.map(row => row.templateId)).size !== data.templates.length ||
      !data.rows.every(row => receipt(row, panel, unresolved.get(row?.requestId))) ||
      new Set(data.rows.map(row => row.requestId)).size !== data.rows.length) {
    throw new Error('模板或原请求与所选场次、广告户和版本不符。');
  }
  panel.rows = data.rows;
  panel.rows.forEach(remember);
  panel.loaded = true;
}

const progress = {
  list: '正在读取新建记录…',
  status: '正在查询原请求…', review: '正在按原请求只读复核…',
};

async function request(panel, action, original, background) {
  if (editor !== panel || !panel.dialog.open || panel.busy || creationReason(panel.scope.roomId) ||
      !['list', 'status', 'review'].includes(action) ||
      !panel.scope.accountId || panel.account.value !== panel.scope.accountId || panel.edition.value !== panel.scope.edition) return;
  if (action !== 'list' && unresolved.get(original.requestId) !== original) return;
  const payload = {action, ...panel.scope};
  if (original) payload.requestId = original.requestId;
  clearTimeout(panel.poll);
  panel.request = payload;
  const current = () => editor === panel && panel.request === payload;
  if (!background) {
    panel.busy = progress[action];
    panel.error = '';
    render(panel);
    history(panel);
  }
  let redraw = !background;
  let changed = false;
  try {
    const data = await context.post('/api/creation', payload, action === 'review' ? 130_000 : 60_000);
    if (!current() || !panel.dialog.open) return;
    if (data.ok !== true) throw new Error('本机回执不完整，请重新核实。');
    if (action === 'list') acceptList(panel, data);
    else {
      if (!receipt(data, panel, original)) throw new Error('回执与原请求不符，请按原请求号核实。');
      if (background && panel.progress.has(original) && data.message && same(data, {...original, message: data.message})) {
        if (original.message !== data.message) {
          original.message = data.message;
          panel.progress.get(original).textContent = data.message;
        }
        return;
      }
      redraw = true;
      changed ||= data.state !== original.state;
      remember(data);
      panel.rows = [data, ...panel.rows.filter(row => row.requestId !== data.requestId)];
    }
  } catch (error) {
    if (!current()) return;
    const problem = /\p{Script=Han}/u.test(error.message) ? error.message : '本机服务暂不可用。';
    panel.error = original ? problem + ' 请查询原请求 ' + original.requestId + '，禁止重复提交。' : problem;
    if ([401, 403].includes(error.status)) close(panel);
  } finally {
    if (changed) context.onModesChange(panel.scope.roomId);
    if (current()) {
      panel.busy = '';
      render(panel);
      if (redraw) history(panel);
      if (original && !background) panel.history.scrollIntoView({block: 'nearest'});
      const running = [...unresolved.values()].find(row => same(row, panel.scope) && row.state === 'running');
      if (running && !panel.error) panel.poll = setTimeout(() => void request(panel, 'status', running, true), 2500);
    }
  }
}

function reload(panel) {
  if (panel !== editor || panel.busy) return;
  const accountId = panel.account.value, edition = panel.edition.value;
  const room = rooms.get(panel.scope.roomId);
  if (!editions.has(edition) || accountId && !available(room).includes(accountId)) {
    close(panel);
    return;
  }
  clearTimeout(panel.poll);
  panel.request = null;
  panel.scope = {roomId: room.roomId, accountId, edition};
  panel.error = '';
  panel.loaded = false;
  panel.rows = [];
  history(panel);
  render(panel);
  if (accountId) void request(panel, 'list');
}

function close(panel) {
  if (editor !== panel) return;
  clearTimeout(panel.poll);
  editor = null;
  panel.dialog.close();
  panel.dialog.remove();
}

function build(room) {
  const panel = {binding: binding(room), awemeId: room.awemeId, scope: {roomId: room.roomId}};
  function field(name, node) {
    node.id = 'creation-' + name;
    panel[name] = node;
    return node;
  }
  function input(name, label) {
    const node = field(name, element('select', ''));
    node.autocomplete = 'off';
    return element('label', 'control-field', label, node);
  }
  const reloadButton = field('reload', button('刷新新建记录', () => reload(panel)));
  const header = element('header', 'dialog-heading section-heading',
    field('title', element('h2', '', '新建记录')), element('span', 'tag tag-info', '只读'),
    button('关闭', () => close(panel)));
  const selectors = element('div', 'creation-scope', input('account', '本场广告户'), input('edition', '投放版本'), reloadButton);
  const message = field('message', element('p', 'form-message'));
  message.setAttribute('role', 'status');
  const alert = field('alert', element('p', ''));
  alert.setAttribute('role', 'alert');
  const body = element('div', 'dialog-body control-body', field('room', element('p', 'creation-context')), selectors, alert);
  body.append(element('h3', '', '审批与新建账本 · 北京时间'), field('history', element('div', 'control-list')));
  const dialog = field('dialog', element('dialog', 'wide-dialog', header, body, element('footer', 'dialog-actions', message)));
  dialog.setAttribute('aria-labelledby', panel.title.id);
  dialog.onclose = () => close(panel);
  const linked = available(room);
  choices(panel.account, '请选择关联广告户', linked.map(key => [key, (directory.get(key).name || '广告户') + ' · ' + key]));
  panel.account.value = linked.includes(context.accountId) ? context.accountId : linked.length === 1 ? linked[0] : '';
  panel.edition.append(...[...editions].map(([key, title]) => new Option(title, key)));
  panel.account.onchange = panel.edition.onchange = () => reload(panel);
  return panel;
}

export function openCreation(roomId) {
  if (editor || context?.roomId !== roomId || creationReason(roomId)) return;
  if (!document.head.querySelector('link[href="/creation.css"]')) {
    document.head.append(Object.assign(document.createElement('link'), {rel: 'stylesheet', href: '/creation.css'}));
  }
  const panel = editor = build(rooms.get(roomId));
  document.body.append(panel.dialog);
  panel.dialog.showModal();
  reload(panel);
}
