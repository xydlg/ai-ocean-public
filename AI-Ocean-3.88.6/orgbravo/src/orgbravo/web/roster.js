const unknown = '未知';
const id = value => typeof value === 'string' && /^[1-9]\d{0,31}$/u.test(value);
const masked = /[\p{C}\p{Zl}\p{Zp}*＊﹡∗×●•…]/u;
const complete = value => typeof value === 'string' && value.length > 0 && value.length <= 120 && !masked.test(value);
const stamp = value => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 - 28_800_000;
const dayMs = 86_400_000;
const beijing = value => new Date(value + 28_800_000).toISOString().slice(0, -1);
const day = value => beijing(value).slice(0, 10);
const time = value => stamp(value) ? beijing(value).slice(0, 19).replace('T', ' ') : unknown;
const parseTime = field => field.value ? Date.parse(field.value + '+08:00') : null;
const same = (left, right) => Array.isArray(left) && left.length === right.length &&
  new Set(left).size === left.length && left.every(value => right.includes(value));
const join = values => values.length ? values.join(values.every(id) ? '\n' : '、') : '无';
const metric = value => Number.isSafeInteger(value) && value >= 0;
const money = fen => '¥' + (fen / 100n).toLocaleString('zh-CN') + '.' + String(fen % 100n).padStart(2, '0');
const cash = fen => metric(fen) ? money(BigInt(fen)) : unknown;
const match = (query, ...values) => !query || values.flat().some(value => {
  if (value == null) return false;
  const text = String(value).toLowerCase();
  return /^\d+$/u.test(query) && /^\d+$/u.test(text) ? text === query : text.includes(query);
});

function el(tag, cls, ...children) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.append(...children);
  return node;
}

const item = child => child instanceof Node ? child : el('span', '', child ?? unknown);
const line = (...children) => el('div', 'registry-line', ...children.map(item));
const note = text => el('p', 'form-message', text);
const warn = text => el('p', 'control-impact', text);
const stack = (...children) => el('div', 'registry-stack', ...children.map(item));
const strong = text => el('strong', '', text);
const tag = (text, tone) => el('span', 'tag ' + tone, text);
const field = (title, control) => el('label', 'control-field', title, control);

function button(text, action, cls) {
  const node = el('button', 'button ' + cls, text);
  node.type = 'button';
  node.addEventListener('click', () => {
    if (node.isConnected && !node.disabled && !node.closest('[inert]')) action();
  });
  return node;
}

function input(type, title, value) {
  const node = el('input', '');
  node.type = type;
  node.autocomplete = 'off';
  node.setAttribute('aria-label', title);
  if (type === 'datetime-local') {
    node.lang = 'zh-CN';
    node.step = '0.001';
    node.value = stamp(value) ? beijing(value) : '';
  } else if (type === 'checkbox') node.checked = value;
  else node.value = value ?? '';
  return node;
}

function select(title, pairs) {
  const node = el('select', '');
  node.setAttribute('aria-label', title);
  for (const [value, label] of pairs) node.add(new Option(label, value));
  return node;
}

function table(headers, rows) {
  const head = el('tr', '', ...headers.map(header => el('th', '', header)));
  const body = rows.map(cells => el('tr', '', ...cells.map((cell, index) =>
    el('td', '', el('span', 'registry-key', headers[index]), cell ?? unknown))));
  return el('div', 'registry-table', el('table', '', el('thead', '', head), el('tbody', '', ...body)));
}

function listing(view, sections, extras) {
  const bar = el('div', 'segmented');
  const search = input('search', '搜索' + sections[view.tab].name, view.search);
  const tab = sections[view.tab];
  const filter = select('筛选' + tab.name, [['', '全部'], ...tab.filters.map(([key]) => [key, key])]);
  const count = note('');
  const result = el('div', 'registry-results');
  const pager = line();
  const controls = line(el('label', 'search-field', search), count);
  search.placeholder = tab.hint;
  search.maxLength = 128;
  filter.value = view.filter;
  if (tab.filters.length) controls.insertBefore(filter, count);
  for (const [index, item] of sections.entries()) {
    const choice = button(item.name + ' ' + item.rows.length, () => {
      Object.assign(view, {tab: index, search: '', filter: '', page: 0});
      view.list();
    }, '');
    choice.setAttribute('aria-pressed', String(index === view.tab));
    bar.append(choice);
  }
  function show() {
    const query = view.search.trim().toLowerCase().replace(/^@/u, '');
    const check = tab.filters.find(([key]) => key === filter.value)?.[1];
    const rows = tab.rows.filter(row => (!check || check(row)) && (!query || tab.matches(row, query)));
    const size = 60;
    const pages = Math.ceil(rows.length / size);
    view.page = Math.max(0, Math.min(view.page, pages - 1));
    const start = size * view.page;
    count.textContent = rows.length ? `显示 ${start + 1}–${Math.min(rows.length, start + size)} / ${rows.length} 条` : '共 0 条';
    result.replaceChildren(rows.length ? table(tab.columns, rows.slice(start, start + size).map(tab.render)) :
      el('p', 'empty', tab.rows.length ? '没有符合筛选条件的记录' : '暂无' + tab.name + '记录'));
    pager.replaceChildren();
    if (pages <= 1) return;
    for (const [text, offset] of [['上一页', -1], ['下一页', 1]]) {
      const next = button(text, () => { view.page += offset; show(); }, 'table-button');
      next.disabled = view.page + offset < 0 || view.page + offset >= pages;
      pager.append(next);
    }
  }
  const update = () => {
    Object.assign(view, {search: search.value, filter: filter.value, page: 0});
    show();
  };
  search.addEventListener('input', update);
  filter.addEventListener('change', update);
  show();
  return [line(sections.length > 1 ? bar : strong(tab.name + ' ' + tab.rows.length), ...extras),
    ...(tab.header ?? []), controls, result, pager];
}

function choose(title, options, selected, onChange) {
  const search = input('search', '筛选' + title, '');
  search.placeholder = '搜索' + title;
  const total = strong('');
  const choices = el('div', 'watch-choices');
  const all = button('选中筛选结果', () => apply(true), 'table-button');
  const none = button('清除筛选结果', () => apply(false), 'table-button');
  const visible = () => options().filter(row => match(search.value.trim().toLowerCase(), row.value, row.label, row.links));
  const set = (key, checked) => checked ? selected.add(key) : selected.delete(key);
  function apply(checked) {
    for (const row of visible()) set(row.value, checked);
    refresh();
    onChange();
  }
  function update(rows) {
    total.textContent = `${title} · 已选 ${selected.size}，匹配 ${rows.length}`;
    all.disabled = !rows.some(row => !selected.has(row.value));
    none.disabled = !rows.some(row => selected.has(row.value));
  }
  function refresh() {
    const rows = visible();
    update(rows);
    const controls = rows.map(({value, label, links}) => {
      const check = input('checkbox', title + ' ' + value, selected.has(value));
      check.addEventListener('change', () => {
        set(value, check.checked);
        update(rows);
        onChange();
      });
      return el('label', 'watch-choice', check, stack(strong(label ? label + ' · ' + value : value), note(join(links))));
    });
    choices.replaceChildren(...(rows.length ? controls : [el('p', 'empty', '暂无匹配的' + title)]));
  }
  search.addEventListener('input', refresh);
  refresh();
  return {node: stack(total, el('label', 'search-field', search), line(all, none), choices), refresh};
}

function bindingChoices(awemes, initial) {
  const handles = new Set(initial?.awemeIds);
  const accounts = new Set(initial?.accountIds);
  const rows = awemes.map(row => ({value: row.awemeId, label: row.name, links: row.accountIds}));
  const links = new Map();
  for (const row of rows) for (const value of row.links) {
    if (!links.has(value)) links.set(value, []);
    links.get(value).push(row.value);
  }
  const options = () => [...links].filter(([value, ids]) => accounts.has(value) || ids.some(key => handles.has(key)))
    .map(([value, ids]) => ({value, label: '', links: ids}));
  const gaps = note('');
  function check() {
    const missing = rows.filter(row => handles.has(row.value) && !row.links.some(key => accounts.has(key)));
    const extra = [...accounts].filter(key => !links.get(key)?.some(value => handles.has(value)));
    const list = [];
    if (missing.length) list.push('缺少关联户的抖音号 ' + join(missing.map(row => row.value)));
    if (extra.length) list.push('未关联所选抖音号的广告户 ' + join(extra));
    gaps.textContent = list.join('。');
    gaps.hidden = !list.length;
    gaps.dataset.tone = 'bad';
    return list.length === 0;
  }
  const right = choose('广告户', options, accounts, check);
  const left = choose('抖音号', () => rows, handles, () => { right.refresh(); check(); });
  check();
  return {handles, accounts, check, node: stack(note('先选择抖音号，再逐户核对关联范围。变更抖音号会保留已选广告户。'),
    el('div', 'registry-pair', left.node, right.node), gaps)};
}

const effective = entry => entry.effectiveAt === 0 && entry.source === 'config' ? '初始配置' : time(entry.effectiveAt);
const scope = roomId => roomId ? '仅房间 ' + roomId : '按开播时间生效';
const validPair = row => id(row.orderAnchorId) && complete(row.orderName) && /\p{L}/u.test(row.orderName);
const crossDay = row => stamp(row.startedAt) && stamp(row.endedAt) && day(row.startedAt) !== day(row.endedAt);
const currentEntry = (data, roomId) => data.entries.find(row => row.roomId === roomId && row.until === null);
const adjustable = (at, asOf) => stamp(at) && at >= Date.parse(day(asOf) + 'T00:00:00+08:00') - 29 * dayMs &&
  at <= asOf + 30 * dayMs;
const windowHint = '生效时间可从北京当日零点前 29 天起，最晚至当前时间后 30 天。';

function entryRevision(data, entry) {
  if (entry.source === 'config') return '初始配置';
  const record = data.audit.find(row => row.action === 'save' && row.id === entry.id);
  return record && entry.until === null ? '管理员 · 版本 ' + record.version : '管理员';
}

function conflict(data, request) {
  const {orderAnchorId, orderName, awemeIds, roomId, effectiveAt} = request;
  for (const row of data.entries) {
    if (row.id === request.id || row.until === row.effectiveAt ||
        row.until !== null && row.until <= (row.roomId ? data.asOf : effectiveAt)) continue;
    if (row.roomId === roomId && (roomId || row.awemeIds.some(key => awemeIds.includes(key)))) {
      return '所选抖音号已有同范围绑定，请编辑原记录。';
    }
    if (row.orderAnchorId && (row.orderAnchorId === orderAnchorId) !== (row.orderName === orderName)) {
      return '订单主播 ID 与完整姓名和现有名册冲突，请核实原记录。';
    }
    if (!roomId && !row.roomId && row.orderAnchorId === orderAnchorId) return '主播已登记，请在原记录中增减抖音号和广告户。';
  }
  return '';
}

function previewBinding(prior, next, start) {
  const rows = [
    ['订单主播 ID', 'orderAnchorId'], ['订单姓名', 'orderName'], ['主播展示名', 'anchorName'],
    ['抖音号', 'awemeIds'], ['广告户', 'accountIds'],
  ].map(([title, key]) => {
    const value = row => Array.isArray(row?.[key]) ? join(row[key]) : row?.[key] ?? '未登记';
    return [title, value(prior), value(next)];
  });
  rows.push(['适用范围', prior ? scope(prior.roomId) : '未登记', scope(next.roomId)],
    ['生效时间', prior ? effective(prior) : '未登记', start]);
  return table(['字段', '原值', '修改后'], rows);
}

function editBinding(view, prior, candidate, room) {
  const {data} = view;
  const orderId = input('text', '订单主播 ID', candidate?.orderAnchorId ?? prior?.orderAnchorId);
  orderId.inputMode = 'numeric';
  const orderName = input('text', '订单姓名', candidate?.orderName ?? prior?.orderName);
  const anchorName = input('text', '主播展示名', prior?.anchorName);
  const available = data.candidates.filter(row => validPair(row) && !row.conflict);
  const picker = select('选择订单候选', [['', '手工录入'], ...available.map(row =>
    [row.orderAnchorId, row.orderName + ' · ' + row.orderAnchorId])]);
  if (candidate) picker.value = candidate.orderAnchorId;
  picker.addEventListener('change', () => {
    const selected = available.find(row => row.orderAnchorId === picker.value);
    orderId.value = selected?.orderAnchorId ?? '';
    orderName.value = selected?.orderName ?? '';
  });
  for (const node of [orderId, orderName]) node.addEventListener('input', () => { picker.value = ''; });
  const roomId = input('text', '房间 ID', prior?.roomId ?? room?.roomId);
  roomId.placeholder = '留空按开播时间生效';
  roomId.inputMode = 'numeric';
  roomId.readOnly = !!prior || !!room;
  const start = input('datetime-local', '生效时间（北京时间）',
    room?.startedAt ?? (prior?.roomId ? prior.effectiveAt : Math.max(data.asOf, prior?.effectiveAt ?? 0)));
  const pinned = note('');
  const findRoom = key => data.settlements.find(item => item.roomId === key) ??
    view.ctx.state?.rooms?.find(item => item.roomId === key && Array.isArray(item.accountIds));
  let unpinned = start.value;
  function setRoom() {
    const key = roomId.value.trim();
    const found = findRoom(key);
    const at = found?.startedAt ?? (prior?.roomId ? prior.effectiveAt : null);
    if (!start.disabled) unpinned = start.value;
    start.disabled = !!key;
    start.value = !key ? unpinned : stamp(at) ? beijing(at) : '';
    pinned.hidden = !key;
    pinned.textContent = found ? `本场自 ${time(at)} 起，抖音号 ${found.awemeId}，请核对全部关联户 ${join(found.accountIds)}。` :
      '仅修正指定房间。中心按开播时间生效，并核对本场抖音号和全部关联户。';
  }
  setRoom();
  roomId.addEventListener('input', setRoom);
  const choices = bindingChoices(data.awemes, prior ?? (room && {awemeIds: [room.awemeId], accountIds: room.accountIds}));
  const error = note('');
  error.setAttribute('role', 'alert');
  error.dataset.tone = 'bad';
  const fail = text => { error.textContent = text; };
  const editor = stack(line(el('h3', '', prior ? '修改绑定' : room ? '修正本场绑定' : '新增绑定'),
    button('返回列表', view.list, 'table-button')),
  available.length ? field('选择订单候选', picker) : note('可手工录入已核实的完整订单主播 ID 和姓名。'),
  el('div', 'registry-fields', field('订单主播 ID', orderId), field('订单姓名', orderName), field('主播展示名', anchorName),
    field('房间 ID（仅本场）', roomId), field('生效时间（北京时间）', start)),
  pinned, choices.node, error, line(button('预览变更', preview, 'primary')));
  function preview() {
    const target = roomId.value.trim() || null;
    const found = target && findRoom(target);
    const request = {action: 'save', version: data.version, orderAnchorId: orderId.value.trim(),
      orderName: orderName.value.trim(), anchorName: anchorName.value.trim(),
      awemeIds: [...choices.handles], accountIds: [...choices.accounts], roomId: target,
      effectiveAt: target ? found?.startedAt ?? prior?.effectiveAt ?? data.asOf : parseTime(start)};
    if (prior) request.id = prior.id;
    if (!validPair(request) || !complete(request.anchorName)) return fail('请填写完整的数字订单主播 ID、订单姓名和展示名，禁止使用掩码。');
    if (target && !id(target)) return fail('请填写完整数字房间 ID。');
    if (!adjustable(request.effectiveAt, data.asOf)) return fail(windowHint);
    if (prior && request.effectiveAt < prior.effectiveAt) return fail('修改时间须晚于或等于原绑定。');
    if (!choices.check() || !choices.handles.size || !choices.accounts.size) return fail('请选择抖音号并逐户核对关联范围。');
    if (request.awemeIds.some(key => masked.test(key)) || !request.accountIds.every(id)) return fail('抖音号和广告户须使用完整全号。');
    if (target && (choices.handles.size !== 1 || found && (!choices.handles.has(found.awemeId) ||
        !same(request.accountIds, found.accountIds)))) return fail('请核对本场唯一抖音号及全部广告户。');
    const issue = conflict(data, request);
    if (issue) return fail(issue);
    const conflicts = data.candidates.some(row => row.conflict &&
      (row.orderAnchorId === request.orderAnchorId || row.orderName === request.orderName));
    const startText = target && !found && !prior ? '按本场开播时间' : time(request.effectiveAt);
    const details = [previewBinding(prior, request, startText)];
    if (conflicts) details.push(warn('订单候选存在姓名或编号冲突，请按正式资料核对本次手工录入的完整身份。'));
    if (target && !found && !prior) details.push(warn('房间未列入下播结算，实际生效时间以中心核实的开播时间为准。'));
    view.confirm('保存绑定', details, '我已核对正式订单主播 ID、姓名、抖音号和全部广告户全号及生效范围',
      'roster', {...request, confirmed: true}, () => view.show(editor));
  }
  view.show(editor);
}

function removeBinding(view, row) {
  const at = input('datetime-local', '解除时间（北京时间）', Math.max(view.data.asOf, row.effectiveAt));
  const error = note('');
  error.dataset.tone = 'bad';
  const summary = table(['订单主播', '抖音号', '广告户', '范围'], [[
    stack(strong(row.orderName), row.orderAnchorId ?? unknown), join(row.awemeIds), join(row.accountIds), scope(row.roomId)]]);
  const panel = stack(el('h3', '', '解除绑定'), summary, field('解除时间（北京时间）', at), error,
    line(button('返回列表', view.list, ''), button('预览解除', () => {
      const effectiveAt = parseTime(at);
      if (!adjustable(effectiveAt, view.data.asOf) || effectiveAt < row.effectiveAt) {
        error.textContent = '解除时间须晚于或等于原绑定生效时间。' + windowHint;
        return;
      }
      view.confirm('解除绑定', [summary.cloneNode(true), warn('解除时间 ' + time(effectiveAt) + '，请核对受影响的实单归属。')],
        '我已核对解除范围及时间', 'roster', {action: 'remove', id: row.id, version: view.data.version, effectiveAt},
        () => view.show(panel));
    }, 'primary')));
  view.show(panel);
}

function bindings(view) {
  const {data} = view;
  const scheduled = row => row.effectiveAt > data.asOf;
  const expired = row => row.until !== null && row.until <= data.asOf;
  return {name: '主播绑定', rows: data.entries, hint: '主播、抖音号、完整 ID 或户号',
    filters: [['生效中', row => !scheduled(row) && !expired(row)], ['待生效', scheduled], ['仅本场', row => !!row.roomId],
      ['待补全', row => !validPair(row)], ['初始配置', row => row.source === 'config']],
    columns: ['主播 / 订单身份', '抖音号', '广告户', '生效范围（北京）', '操作'],
    matches: (row, q) => match(q, row.id, row.orderAnchorId, row.orderName, row.anchorName, row.awemeIds, row.accountIds, row.roomId),
    render(row) {
      const status = expired(row) ? '已过期' : scheduled(row) ? '待生效' : '生效中';
      const order = row.orderName && row.orderName === row.anchorName ? '订单姓名与展示名相同' : row.orderName ?? '订单姓名待补全';
      const identity = stack(strong(row.anchorName ?? '未设展示名'), order,
        note(row.orderAnchorId ?? '订单主播 ID 待补全'));
      const range = stack(line(tag(status, status === '生效中' ? 'tag-live' : 'tag-warn'),
        entryRevision(data, row)), scope(row.roomId));
      if (row.effectiveAt !== 0 || row.source !== 'config') range.append(note(time(row.effectiveAt)));
      if (row.until !== null) range.append(note('截至 ' + time(row.until)));
      range.append(el('details', 'roster-id', el('summary', '', '绑定记录 ID'), row.id));
      const actions = row.until !== null ? line(note('历史版本')) : line(
        button('修改', () => editBinding(view, row, null, null), 'table-button'),
        button('解除', () => removeBinding(view, row), 'table-button'));
      if (id(row.roomId)) actions.append(button('查看核算', () => view.ctx.navigate('settlement',
        {roomId: row.roomId, focusRoomId: row.roomId}), 'table-button'));
      return [identity, join(row.awemeIds), join(row.accountIds), range, actions];
    }};
}

function inactiveRows(data, allowed) {
  if (data.inactiveEntries === undefined) return [];
  if (!Array.isArray(data.inactiveEntries)) return null;
  const ids = new Set(data.entries.map(row => row.id));
  const links = new Map(data.awemes.map(row => [row.awemeId, row.accountIds]));
  const result = [];
  for (const row of data.inactiveEntries) {
    if (typeof row?.id !== 'string' || !row.id.trim() || /\p{C}/u.test(row.id) || ids.has(row.id) ||
        !Array.isArray(row.awemeIds) || !Array.isArray(row.accountIds) || !stamp(row.effectiveAt) ||
        row.until !== null && (!stamp(row.until) || row.until < row.effectiveAt) ||
        row.version != null && (!metric(row.version) || row.version > data.version)) return null;
    ids.add(row.id);
    const accounts = new Set(row.accountIds.filter(key => id(key) && allowed.has(key)));
    const awemeIds = [...new Set(row.awemeIds)].filter(key => links.get(key)?.some(value => accounts.has(value)));
    const accountIds = [...new Set(awemeIds.flatMap(key => links.get(key).filter(value => accounts.has(value))))];
    result.push({id: row.id, version: row.version, effectiveAt: row.effectiveAt, until: row.until, awemeIds, accountIds});
  }
  return result;
}

function inactiveBindings(view) {
  const {inactiveEntries, version, asOf} = view.data;
  const columns = ['绑定记录 ID', '可见抖音号', '可见广告户', '生效范围（北京）'];
  const details = row => [
    row.version == null ? row.id : stack(row.id, note('记录版本 ' + row.version)),
    join(row.awemeIds), join(row.accountIds),
    stack(row.effectiveAt ? time(row.effectiveAt) : '初始配置', row.until === null ? '未设截止时间' : '截至 ' + time(row.until)),
  ];
  function deactivate(row) {
    const effectiveAt = Math.max(row.effectiveAt, asOf, view.ctx.now());
    view.confirm('停用失联绑定', [table(columns, [details(row)]),
      warn('停用时间 ' + time(effectiveAt) + '。本次停用整条记录，包含已不可见的关联。保留审计记录，不会绑定其他抖音号。')],
      '我已核对绑定记录 ID、可见关联和停用时间，确认停用整条记录',
      'roster', {action: 'remove', id: row.id, version, effectiveAt, confirmed: true}, view.list);
  }
  const header = inactiveEntries ? note('仅列出当前可核实的原有关联。请按绑定记录 ID 和日期核对，失联记录仅可停用。') :
    warn('失联绑定清单存在重复记录或信息不完整，已停止显示和操作，请刷新核对。');
  return {name: '失联绑定', rows: inactiveEntries ?? [], header: [header], hint: '绑定记录 ID、可见抖音号或完整户号',
    filters: [['无可见关联', row => !row.accountIds.length], ['有可见关联', row => row.accountIds.length]],
    columns: [...columns, '操作'], matches: (row, q) => match(q, row.id, row.awemeIds, row.accountIds),
    render: row => [...details(row), row.until !== null ? '已有截止时间' :
      button('停用', () => deactivate(row), 'table-button')]};
}

function candidates(view) {
  const {data} = view;
  const bound = new Map(data.entries.filter(row => !row.roomId && row.until === null).map(row => [row.orderAnchorId, row]));
  return {name: '订单候选', rows: data.candidates, hint: '订单姓名或完整订单主播 ID',
    filters: [['待绑定', row => !row.conflict && !bound.has(row.orderAnchorId)], ['身份冲突', row => row.conflict]],
    columns: ['订单姓名', '订单主播 ID', '最近观测（北京）', '核对结果', '操作'],
    matches: (row, q) => match(q, row.orderName, row.orderAnchorId),
    render(row) {
      const prior = bound.get(row.orderAnchorId);
      const blocked = row.conflict || !validPair(row);
      const state = blocked ? tag(row.conflict ? '身份冲突' : '信息不全', 'tag-warn') : prior ? '已登记' : '待绑定';
      return [strong(row.orderName ?? unknown), row.orderAnchorId, time(row.observedAt), state,
        blocked ? '请核实正式身份' : button(prior ? '查看绑定' : '选用候选',
          () => editBinding(view, prior, row, null), 'table-button')];
    }};
}

const settlementNames = new Map([['pending', '待核'], ['checking', '补查中'], ['verified', '已核实']]);
const orders = row => row.orderCount == null ? '实单未知' : row.orderCount + ' 单';

function settlementRows(data, allowed) {
  const rooms = new Map(), excluded = new Set();
  const fields = ['anchorId', 'awemeId', 'startedAt', 'endedAt', 'status', 'sessionSpendFen', 'orderCount'];
  for (const row of data.settlements) {
    if (!row || !id(row.roomId) || !Array.isArray(row.accountIds) || !row.accountIds.length ||
        !row.accountIds.every(key => id(key) && allowed.has(key))) {
      excluded.add(row?.roomId);
      continue;
    }
    const prior = rooms.get(row.roomId);
    const conflict = prior && (!same(prior.accountIds, row.accountIds) || fields.some(key => prior[key] !== row[key]));
    const complete = id(row.anchorId) && stamp(row.startedAt) && stamp(row.endedAt) &&
      row.startedAt > 0 && row.startedAt < row.endedAt && row.endedAt <= data.asOf &&
      [row.ordersAt, row.observedAt].every(at => stamp(at) && at >= row.endedAt && at <= data.asOf) &&
      metric(row.orderCount) && metric(row.sessionSpendFen);
    if (conflict || typeof row.awemeId !== 'string' || !row.awemeId || !settlementNames.has(row.status) ||
        new Set(row.accountIds).size !== row.accountIds.length || row.status === 'verified' && !complete) {
      excluded.add(row.roomId);
      continue;
    }
    rooms.set(row.roomId, row);
  }
  for (const key of excluded) rooms.delete(key);
  const settlements = [...rooms.values()].map(row => row.status === 'verified' ? row :
    {...row, sessionSpendFen: null, orderCount: null, observedAt: null, ordersAt: null});
  return {settlements, excluded: excluded.size, truncated: data.truncated === true};
}

export function settlementTasks(data, ctx) {
  const operator = ctx.overview?.operator;
  if (!operator?.deviceId || operator.status !== 'active' || !Array.isArray(operator.viewIds) ||
      operator.expiresAt !== null && !(operator.expiresAt > ctx.now())) return [];
  if (!stamp(data?.asOf) || !metric(data.version) || !Array.isArray(data.settlements)) {
    throw new Error('场次核算清单无效，请刷新。');
  }
  const {settlements} = settlementRows(data, new Set(operator.viewIds));
  return settlements.filter(row => row.status !== 'verified').map(row => ({
    roomId: row.roomId, accountIds: [...row.accountIds],
    title: row.awemeId + (row.status === 'checking' ? ' · 补查中' : ' · 场次待核'),
    detail: typeof row.message === 'string' ? row.message : '等待核实下播时间、分户消耗和实单',
    at: stamp(row.endedAt) ? row.endedAt : stamp(row.startedAt) ? row.startedAt : null,
    checking: row.status === 'checking',
  }));
}

function businessSummary(view) {
  const {data} = view;
  const focus = view.focusRoomId;
  const target = focus && data.settlements.find(row => row.roomId === focus);
  const periods = [['7', '近 7 日'], ['30', '近 30 日']];
  if (stamp(target?.endedAt) && day(target.endedAt) < day(data.asOf - 29 * dayMs)) periods.push(['all', '全部日期']);
  const period = select('下播日期范围', periods);
  const handles = [...new Set(data.settlements.map(row => row.awemeId))].sort();
  const handle = select('筛选抖音号', [['', '全部抖音号'], ...handles.map(key => [key, key])]);
  period.value = periods.some(([key]) => key === view.period) ? view.period : periods.at(-1)[0];
  if (handles.includes(view.handle)) handle.value = view.handle;
  for (const control of [period, handle]) control.addEventListener('change', () => {
    Object.assign(view, {period: period.value, handle: handle.value, page: 0});
    view.list();
  });
  const end = day(data.asOf);
  const start = period.value === 'all' ? null : day(data.asOf - (Number(period.value) - 1) * dayMs);
  const rows = data.settlements.filter(row => (!handle.value || handle.value === row.awemeId) &&
    (!stamp(row.endedAt) || (!start || day(row.endedAt) >= start) && row.endedAt <= data.asOf));
  let spend = 0n, total = 0n, verified = 0, pending = 0, checking = 0, undated = 0;
  for (const row of rows) {
    if (!stamp(row.endedAt)) { undated++; continue; }
    if (row.status === 'pending') { pending++; continue; }
    if (row.status === 'checking') { checking++; continue; }
    verified++;
    spend += BigInt(row.sessionSpendFen);
    total += BigInt(row.orderCount);
  }
  const average = !spend ? '待核' : total ? money((spend + total / 2n) / total) : '无实单';
  const metric = (label, value) => el('div', '', el('dt', '', label), el('dd', '', value));
  const stats = el('dl', 'roster-stats', metric('已核实场次', verified + ' 场'),
    metric('整场消耗合计', verified ? money(spend) : unknown),
    metric('实单合计', verified ? total.toLocaleString('zh-CN') + ' 单' : unknown),
    metric('实单成本', verified ? average : unknown));
  stats.setAttribute('aria-label', '已核实场次经营统计');
  const header = [line(el('h3', '', '经营统计'), period, handle, note(start ? '北京下播日 ' + start + ' 至 ' + end : '中心返回的全部日期')), stats,
    note(`待核 ${pending} 场 · 补查中 ${checking} 场` + (undated ? ' · 下播时间待核 ' + undated + ' 场' : '') +
      '，均未计入。实单成本按总消耗除以总实单计算。下方搜索与状态筛选仅作用于明细。')];
  if (data.truncated) header.push(warn('中心返回的结算清单已截断，统计仅覆盖已返回的完整场次。'));
  if (data.excluded) header.push(warn(`共有 ${data.excluded} 组房间记录存在冲突或信息不完整，已从统计和明细中排除。请刷新核对。`));
  if (!focus) return {rows, header};
  const clear = button('清除房间筛选', () => {
    Object.assign(view, {focusRoomId: null, search: '', filter: '', page: 0});
    view.list();
  }, 'table-button');
  const indicator = line(strong(target ? '仅查看房间 ' + focus : '当前清单中未找到指定房间'), clear);
  indicator.classList.add('roster-focus');
  header.push(indicator);
  return {rows: rows.filter(row => row.roomId === focus), header};
}

function repair(view, row) {
  const details = table(['房间 ID', '抖音号 / 广告户', '开播至下播（北京）', '当前读数'],
    [[row.roomId, stack(row.awemeId, join(row.accountIds)), stack(time(row.startedAt), time(row.endedAt)),
      stack(cash(row.sessionSpendFen), orders(row))]]);
  view.confirm('补查本场', [details, warn('按原场次窗口重新核对分户消耗和实单。提交后请刷新查看核实结果。')],
    '我已核对本场全号与时间范围', 'settlement', {action: 'repair', roomId: row.roomId, version: view.data.version}, view.list);
}

function settlements(view) {
  const {data, admin} = view;
  const summary = view.tab === 0 ? businessSummary(view) : {rows: data.settlements};
  const columns = ['房间 / 抖音号', '开播至下播（北京）', '整场消耗 / 实单', '结算状态', '补查进度'];
  if (admin) columns.push('操作');
  return {name: '场次结算', ...summary, hint: '完整房间 ID、户号或抖音号', columns,
    filters: [['跨日待核', row => crossDay(row) && row.status !== 'verified'], ['跨日', crossDay],
      ...[...settlementNames].map(([key, label]) => [label, row => row.status === key])],
    matches: (row, q) => match(q, row.roomId, row.accountIds, row.awemeId, row.anchorId, row.message),
    render(row) {
      const info = stack(strong(row.roomId), row.awemeId, note('广告户 ' + join(row.accountIds)));
      if (id(row.anchorId)) info.append(note('巨量主播 ID ' + row.anchorId));
      const range = stack(time(row.startedAt), time(row.endedAt));
      if (crossDay(row)) range.append(tag('跨日', 'tag-info'));
      const readings = stack(strong(cash(row.sessionSpendFen)), note('观测 ' + time(row.observedAt)),
        strong(orders(row)), note('实单更新 ' + time(row.ordersAt)));
      const state = stack(tag(settlementNames.get(row.status) ?? unknown, row.status === 'verified' ? 'tag-live' : 'tag-warn'),
        note(row.message ?? ''));
      const progress = stack((row.attempts ?? unknown) + ' 次', note(row.nextAt ? '下次 ' + time(row.nextAt) : '未排期'));
      const cells = [info, range, readings, state, progress];
      if (!admin) return cells;
      const prior = currentEntry(data, row.roomId);
      if (prior) state.append(note('本场绑定 ' + prior.anchorName + ' · ' + prior.orderAnchorId), note(entryRevision(data, prior)));
      const fix = button('修正本场', () => editBinding(view, prior, null, row), 'table-button');
      const retry = button('补查', () => repair(view, row), 'table-button');
      fix.disabled = row.status === 'checking' || !stamp(row.startedAt) || !row.awemeId;
      retry.disabled = !['pending', 'verified'].includes(row.status);
      cells.push(line(fix, retry));
      return cells;
    }};
}

function settlementList(view) {
  const {admin, data} = view;
  const issues = {name: '诊断', rows: data.diagnostics, hint: '问题、完整户号或房间 ID',
    filters: [['冲突', row => row.code.includes('conflict')], ['结算待核', row => row.code === 'settlement_pending']],
    columns: ['问题', '关联广告户', '房间 ID'], matches: (row, q) => match(q, row.message, row.accountIds, row.roomIds),
    render: row => [row.message, join(row.accountIds), join(row.roomIds)]};
  const total = data.settlements.filter(row => row.status !== 'verified');
  const summary = line(strong('待核及补查中 ' + total.length + ' 场'), '其中跨日 ' + total.filter(crossDay).length + ' 场',
    admin ? '候选冲突 ' + data.candidates.filter(row => row.conflict).length + ' 条' : '仅查看授权范围内的完整场次');
  const extras = admin ? [button('管理订单绑定', () => view.ctx.navigate('roster',
    {roomId: view.focusRoomId ?? view.ctx.roomId}), 'table-button')] : [];
  return [summary, ...listing(view, [settlements(view), issues], extras)];
}

function rosterAudit(view) {
  const names = new Map([['save', '保存绑定'], ['remove', '解除绑定'], ['repair', '补查结算']]);
  const audit = {name: '审计记录', rows: view.data.audit, hint: '操作或完整记录 ID', filters: [],
    columns: ['名册版本', '时间（北京）', '操作', '绑定记录或房间 ID'],
    matches: (row, q) => match(q, names.get(row.action), row.id, row.version),
    render: row => [row.version, time(row.at), names.get(row.action) ?? unknown, row.id]};
  return listing(view, [audit], []);
}

function rosterList(view) {
  const {data} = view;
  const sections = [bindings(view), candidates(view), inactiveBindings(view)];
  const extras = [button('查看场次核算', () => view.ctx.navigate('settlement', {roomId: view.ctx.roomId}), 'table-button')];
  if (view.tab <= 1) extras.push(button('新增绑定', () => editBinding(view, null, null, null), 'primary'));
  if (view.tab === 0 && id(view.ctx.roomId)) {
    const room = view.ctx.state?.rooms?.find(row => row.roomId === view.ctx.roomId);
    if (room?.awemeId && room.startedAt && room.accountIds?.length && ['LIVING', 'PAUSE'].includes(room.status) &&
        room.accountIds.every(key => view.ctx.overview.operator.viewIds.includes(key))) {
      extras.unshift(button('修正所选场次', () => editBinding(view, currentEntry(data, room.roomId), null, room), ''));
    }
  }
  const sync = [];
  if (view.tab === 1) {
    extras.unshift(button('同步订单候选', view.sync, ''));
    sync.push(line(strong('候选冲突 ' + data.candidates.filter(row => row.conflict).length + ' 条'),
      note('手动同步仅查询北京时间当日订单中出现过、编号和姓名完整的主播。历史候选按最近观测时间展示，未出现的主播可手工新增绑定。')));
  }
  return [...sync, ...listing(view, sections, extras)];
}

function directory(root, ctx, title, domain, render, validate) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, ctx.signal]);
  const deviceId = ctx.overview?.operator?.deviceId;
  const active = () => !!deviceId && ctx.overview?.operator?.deviceId === deviceId && ctx.overview.operator.status === 'active' &&
    (ctx.overview.operator.expiresAt === null || ctx.overview.operator.expiresAt > ctx.now());
  const permitted = () => active() && (domain === 'settlement' || ctx.overview.admin === true);
  const version = note('');
  const message = note('');
  message.setAttribute('role', 'status');
  const contents = stack();
  const refresh = button('刷新列表', () => load(domain, {action: 'list'}, null, ''), 'table-button');
  const heading = line(el('h2', '', title), version, refresh);
  const shell = el('div', 'td-registry', heading, message, contents);
  const view = {data: null, admin: domain !== 'settlement', tab: 0, filter: '', search: '', page: 0, ctx, list, show, confirm,
    focusRoomId: id(ctx.focusRoomId) ? ctx.focusRoomId : null,
    sync: () => load('roster', {action: 'sync'}, null, ''),
    preflight: (request, done) => load(domain, request, done, '')};
  let busy = false;
  function status(text, bad) {
    message.hidden = !text;
    message.dataset.tone = bad ? 'bad' : '';
    message.textContent = text;
  }
  function show(...children) {
    if (signal.aborted) return;
    if (!permitted()) return deny();
    status('', false);
    refresh.hidden = true;
    contents.replaceChildren(...children);
    if (shell.getBoundingClientRect().top < 0) shell.scrollIntoView({block: 'start'});
  }
  function list() {
    show(...render(view));
    refresh.hidden = false;
  }
  function clear() {
    view.data = null;
    version.textContent = '';
    contents.replaceChildren();
    refresh.hidden = false;
  }
  function deny() {
    clear();
    status('当前设备无此操作权限，请核实授权。', true);
  }
  function confirm(label, details, consent, target, request, back) {
    const check = input('checkbox', consent, false);
    const submit = button('确认' + label, () => {
      if (!check.checked || submit.disabled || !submit.isConnected) return;
      submit.disabled = true;
      void load(target, request, null, request.action === 'repair' ? '补查已提交，请按房间 ID 查看进度。' : label + '已完成。');
    }, 'primary');
    submit.disabled = true;
    check.addEventListener('change', () => { submit.disabled = !check.checked; });
    show(el('h3', '', label + ' · 变更预览'), ...details, el('label', 'control-check', check, consent),
      line(button('返回核对', back, ''), submit));
  }
  async function load(target, request, preview, success) {
    if (busy || signal.aborted) return;
    if (!permitted() || !view.admin && (target !== 'settlement' || request.action !== 'list')) return deny();
    busy = true;
    refresh.disabled = true;
    contents.inert = true;
    const reading = request.action === 'list';
    const syncing = request.action === 'sync';
    if (reading) clear();
    status(reading ? '正在读取…' : syncing ? '正在同步当日订单候选…' : preview ? '正在预检权限…' : '正在提交…', false);
    let repaired = false;
    try {
      let data = await ctx.request(target, request, signal);
      signal.throwIfAborted();
      if (request.action === 'repair') {
        repaired = true;
        data = await ctx.request(domain, {action: 'list'}, signal);
        signal.throwIfAborted();
      }
      if (!permitted()) throw Object.assign(new Error('设备权限已变化。'), {status: 403});
      if (preview) {
        status('', false);
        preview(data);
        return;
      }
      if (!stamp(data?.asOf) || !Number.isSafeInteger(data.version) || data.version < 0 ||
          success && data.version <= request.version) throw new Error('中心版本无效。');
      view.data = validate(data, ctx);
      if (syncing) Object.assign(view, {search: '', filter: '', page: 0});
      version.textContent = `版本 ${data.version} · 北京时间 ${time(data.asOf)}`;
      list();
      if (syncing) {
        const {asOf, count, message} = data.sync;
        status(`${message} · 当日 ${count} 位 · 北京时间 ${time(asOf)}`, false);
      }
      if (success) {
        status(success, false);
        ctx.reload();
      }
    } catch (error) {
      if (signal.aborted) return;
      const safe = /^[\p{Script=Han}，。！？、：；（）“”\d ]{1,160}$/u.test(error.message) ? error.message : '请求失败，请重新读取。';
      if (reading || success || [401, 403, 409].includes(error.status)) clear();
      const uncertain = success && (!error.status || error.status >= 500);
      status(syncing && error.status === 429 ? '等待订单查询配额，请稍后再次同步。' :
        repaired ? '补查已提交，名册回读失败，请刷新。' : uncertain ?
        '提交结果待核实，请刷新列表并查看审计记录。' : safe, true);
    } finally {
      busy = false;
      contents.inert = false;
      refresh.disabled = false;
    }
  }
  function destroy() {
    controller.abort();
    clear();
    shell.remove();
  }
  root.replaceChildren(shell);
  ctx.signal.addEventListener('abort', destroy, {once: true});
  if (signal.aborted) destroy();
  else void load(domain, {action: 'list'}, null, '');
  return destroy;
}

export const registry = {el, line, note, warn, stack, strong, tag, field, button, input, select, table, listing, directory,
  match, join, same, time, parseTime, stamp, id};

export function mount(root, ctx) {
  const admin = ctx.overview?.admin === true;
  const [title, render] = ctx.page === 'settlement' ? ['场次核算', settlementList] :
    ctx.page === 'rosterAudit' ? ['订单绑定操作记录', rosterAudit] : ['订单绑定', rosterList];
  const domain = !admin && ctx.page === 'settlement' ? 'settlement' : 'roster';
  return directory(root, ctx, title, domain, render, data => {
    const allowed = new Set(ctx.overview.operator.viewIds);
    const visible = row => Array.isArray(row.accountIds) && row.accountIds.every(key => allowed.has(key));
    const records = settlementRows(data, allowed);
    const diagnostics = data.diagnostics.filter(row => visible(row) && (admin || row.accountIds.length));
    if (!admin) return {version: data.version, asOf: data.asOf, diagnostics, ...records};
    if (!data.entries.every(visible) || !data.awemes.every(visible)) throw new Error('名册授权范围已变化，请刷新。');
    return {...data, inactiveEntries: inactiveRows(data, allowed), diagnostics, ...records};
  });
}
