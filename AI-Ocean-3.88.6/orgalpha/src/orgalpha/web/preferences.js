import {roomCapacityText} from '../directory-coverage.mjs';

function el(tag, cls, ...children) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  node.append(...children);
  return node;
}

function button(text, cls, action) {
  const node = el('button', cls, text);
  node.type = 'button';
  if (action) node.addEventListener('click', action);
  return node;
}

function search(hint, update) {
  const node = el('input', 'pref-search');
  node.type = 'search';
  node.placeholder = hint;
  node.autocomplete = 'off';
  node.setAttribute('aria-label', hint);
  node.addEventListener('input', update);
  return node;
}

function searchTerm(field) {
  return field.value.trim().replace(/^[@＠]\s*/u, '').toLowerCase();
}

function matches(row, query) {
  return [row.name, row.awemeId ?? row.accountId, row.previousName].some(value => value?.toLowerCase().includes(query));
}

function identity(name, id) {
  return el('span', 'pref-account', el('strong', '', name), el('span', 'pref-sub', id));
}

function pickList(items, hint, unit, render, matchAlias) {
  const choices = el('div', 'pref-choices');
  const summary = el('span', 'pref-sub');
  const query = search(hint, display);
  function display() {
    const q = searchTerm(query);
    const filtered = q ? items.filter(item => matches(item, q) || matchAlias?.(item.accountId, q)) : items;
    summary.textContent = (q ? filtered.length + ' / ' : '共 ') + items.length + ' ' + unit;
    choices.replaceChildren(...filtered.map(render));
    if (!filtered.length) choices.append(el('p', 'pref-empty', items.length ? '没有匹配结果' : unit === '户' ? '暂无可选广告户' : '暂无可添加的主播'));
    choices.scrollTop = 0;
  }
  display();
  return [el('div', 'pref-find', query, summary), choices];
}

async function readDiscovery(ctx, signal) {
  const accounts = new Map();
  let first;
  for (let page = 1; ; page++) {
    const request = {action: 'discover', page};
    if (first) request.version = first.version;
    const batch = await ctx.request('selection', request, signal);
    first ??= batch;
    if (batch.tenant !== ctx.state.company || batch.page !== page || batch.version !== first.version ||
        batch.total !== first.total || batch.generatedAt !== first.generatedAt || batch.expiresAt !== first.expiresAt ||
        batch.expiresAt <= ctx.now()) throw new Error('企业目录已失效。');
    for (const account of batch.accounts) {
      if (accounts.has(account.accountId)) throw new Error('企业目录存在重复户。');
      accounts.set(account.accountId, account);
    }
    if (accounts.size === first.total) break;
    if (!batch.accounts.length || accounts.size > first.total) throw new Error('企业目录不完整。');
  }
  return {accounts, generatedAt: first.generatedAt, expiresAt: first.expiresAt};
}

const directoryHint = '昵称、@抖音号、广告户名、旧名或 ID';

function discoveryRows(accounts, data) {
  const configured = new Set(data.rows.map(item => item.awemeId));
  const current = new Map();
  for (const person of [...data.rows, ...data.candidates]) {
    for (const id of person.accountIds ?? person.accounts.map(account => account.accountId)) {
      if (!current.has(id)) current.set(id, new Map());
      current.get(id).set(person.awemeId, person);
    }
  }
  return Array.from(accounts.values(), account => {
    const linked = account.inProject ? current.get(account.accountId) : undefined;
    const history = account.awemes.filter(link => !linked?.has(link.awemeId));
    const pending = history.filter(link => !configured.has(link.awemeId));
    return {account, linked: [...(linked?.values() ?? [])], history, pending};
  }).sort((a, b) => b.account.changedAt - a.account.changedAt);
}

function accountLabel(account) {
  const name = identity(account.name, account.accountId);
  if (account.previousName) name.append(el('span', 'pref-sub', '已改名 · 原名 ' + account.previousName));
  else if (account.changedAt) name.firstChild.append(el('span', 'pref-badge', '新户'));
  return name;
}

function moreRows(host, items, render) {
  let offset = 0;
  const more = button('', 'pref-edit', append);
  function append() {
    more.remove();
    for (const item of items.slice(offset, offset + 30)) host.append(render(item));
    offset += 30;
    if (offset < items.length) {
      more.textContent = '显示更多（剩余 ' + (items.length - offset) + ' 户）';
      host.append(more);
    }
  }
  append();
}

function monitoring(row) {
  if (!row.collection) return '只读';
  if (!row.collection.enabled) return row.monitorIds?.length ? '已暂停' : '未启用';
  return row.collection.count < row.monitorIds?.length ? '待核验' : '已启用';
}

function chooser(row, directory, canSetControls, save, matchAlias, forecast) {
  const adding = !row.accounts;
  const enabled = adding || !row.monitorIds.length || row.collection.enabled;
  const linked = new Set(row.accountIds ?? row.accounts.map(account => account.accountId));
  const selected = new Set(row.monitorIds);
  const manual = new Set(row.manualAccountIds);
  const allowed = new Set(row.controlAccountIds);
  const ids = new Set([...linked, ...selected, ...directory.keys()]);
  const options = Array.from(ids, accountId => {
    const name = directory.get(accountId)?.name ?? '授权待核验';
    const related = linked.has(accountId);
    const checked = selected.has(accountId);
    const pending = checked && !related && !manual.has(accountId);
    const eligible = canSetControls && enabled && related && !manual.has(accountId);
    return {accountId, name, related, checked, pending, eligible, control: eligible && checked && allowed.has(accountId)};
  });
  const caption = adding ? '确认添加' : enabled && !row.collection?.enabled ? '保存并开启监控' : '保存设置';
  const submit = button(caption, 'button primary', () => {
    const chosen = options.filter(item => item.checked);
    const manualIds = chosen.filter(item => !item.related || manual.has(item.accountId)).map(item => item.accountId);
    const controls = chosen.filter(item => item.control).map(item => item.accountId);
    const changed = controls.length !== allowed.size || controls.some(id => !allowed.has(id));
    save(chosen.map(item => item.accountId), enabled, manualIds, changed ? controls : undefined);
  });
  const selection = el('p', 'pref-count');
  selection.setAttribute('aria-live', 'polite');
  const capacity = el('p', 'pref-sub');
  capacity.setAttribute('role', 'status');
  const note = el('p', 'pref-sub');
  function update() {
    const chosen = options.filter(item => item.checked);
    const extra = chosen.filter(item => !item.related).length;
    const pending = chosen.some(item => item.pending || !directory.has(item.accountId));
    const unchanged = chosen.length === selected.size && chosen.every(item =>
      selected.has(item.accountId) && (item.related || manual.has(item.accountId)) && item.control === allowed.has(item.accountId));
    capacity.textContent = forecast(row.awemeId, enabled, chosen.map(item => item.accountId),
      chosen.filter(item => !item.related || manual.has(item.accountId)).map(item => item.accountId));
    selection.textContent = '已选 ' + chosen.length + ' 户' + (extra ? '，其中 ' + extra + ' 户未关联' : '') +
      (canSetControls ? ' · 可调控 ' + chosen.filter(item => item.control).length + ' 户' : '');
    note.textContent = pending ? '请取消待核验户。已获授权的未关联户可重新勾选，仅作只读监控。' :
      !canSetControls ? '启用后，已核验的关联户按团队权限和场次授权调控。手选的未关联户仅作只读监控。' :
      (enabled ? '新增户默认仅监控，未关联的手选户仅作只读监控。' : '保存后仍暂停监控。恢复时默认仅监控。') +
      '设置对团队生效。共用广告户按主播分别授权。';
    submit.disabled = !chosen.length || pending || unchanged;
  }
  const list = pickList(options, '搜索账户名称或户号', '户', account => {
    const check = el('input');
    check.type = 'checkbox';
    check.checked = account.checked;
    check.value = account.accountId;
    check.setAttribute('aria-label', '监控 ' + account.name + ' ' + account.accountId);
    const badge = el('span', account.related ? 'pref-badge' : 'pref-sub');
    const monitor = el('label', 'pref-monitor-choice', check, '监控', identity(account.name, account.accountId), badge);
    const choice = el('div', 'pref-choice', monitor);
    const control = el('input');
    if (account.eligible) {
      control.type = 'checkbox';
      control.setAttribute('role', 'switch');
      control.setAttribute('aria-label', '允许调控 ' + account.name + ' ' + account.accountId);
      control.value = account.accountId;
      control.addEventListener('change', () => {
        account.control = account.checked && control.checked;
        update();
      });
      choice.append(el('label', 'pref-control', control, '允许调控'));
    } else if (canSetControls) {
      choice.append(el('span', 'pref-control pref-sub', enabled ? '仅监控' : '已暂停'));
    }
    function mark() {
      const pending = !directory.has(account.accountId) || account.pending;
      badge.textContent = pending ? '待核验' : !account.related ? '未关联' : manual.has(account.accountId) ? '手选户' : '已关联';
      control.disabled = !account.checked;
      control.checked = account.control;
    }
    mark();
    check.addEventListener('change', () => {
      account.checked = check.checked;
      account.pending = false;
      if (!account.checked) account.control = false;
      mark();
      update();
    });
    return choice;
  }, matchAlias);
  update();
  return {content: [...list, el('div', 'pref-feedback', selection, capacity, note)], submit};
}

function renderRow(row, directory, open, monitor) {
  const links = el('div', 'pref-links');
  const ids = row.monitorIds ?? [];
  const linked = new Set(row.accounts.map(item => item.accountId));
  const controlled = new Set(row.controlAccountIds);
  if (ids.length) links.append(el('strong', 'pref-count', ids.length + ' 户'));
  else links.append(el('span', 'pref-sub', row.collection ? '未设置' : '—'));
  if (ids.length && row.collection?.enabled && row.controlAccountIds) {
    links.append(el('span', 'pref-sub', controlled.size ? '可调控 ' + controlled.size + ' 户' : '仅监控'));
  }
  for (const id of ids.slice(0, 3)) {
    const chip = button(id.slice(-6), 'pref-ref', open);
    chip.title = (directory.get(id)?.name ?? '授权待核验') + ' · ' + id;
    if (controlled.has(id)) {
      chip.title += ' · 可调控';
      chip.classList.add('pref-controlled');
    }
    if (!linked.has(id)) {
      chip.title += ' · 未关联';
      chip.append(' 未关联');
      chip.classList.add('pref-unlinked');
    }
    chip.setAttribute('aria-label', '监控户 ' + chip.title);
    links.append(chip);
  }
  if (ids.length > 3) {
    const more = button('+' + (ids.length - 3), 'pref-ref pref-more', open);
    more.setAttribute('aria-label', '查看全部 ' + ids.length + ' 个监控户');
    links.append(more);
  }
  const edit = button(monitor ? '户设置' : '查看', 'pref-edit', open);
  edit.setAttribute('aria-haspopup', 'dialog');
  const actions = el('div', 'pref-actions', edit);
  const state = monitoring(row);
  const label = el('span', 'status-dot', state);
  if (state === '已启用') label.dataset.tone = 'good';
  if (state === '待核验') label.dataset.tone = 'warn';
  if (monitor && ids.length) {
    const action = row.collection.enabled ? '暂停' : '恢复';
    actions.append(button(action + '监控', 'pref-edit', () => monitor(row, action)));
  }
  const tr = el('tr', '', el('td', 'pref-identity', identity(row.name, row.awemeId)),
    el('td', 'pref-related', String(row.accounts.length)), el('td', 'pref-selected', links),
    el('td', 'pref-monitor', label), el('td', 'pref-action', actions));
  tr.dataset.awemeId = row.awemeId;
  return tr;
}

const limitKinds = [['budgetFen', '预算'], ['bidFen', '出价']];
const sampleRooms = 5, sampleChanges = 10;
const limitFields = [
  ['maxValueFen', '调整后上限', '元'],
  ['maxIncreaseBps', '单次上调幅度', '%'],
  ['maxIncreaseFen', '单次上调金额', '元'],
  ['maxRoomIncreaseFen', '单场累计上调金额', '元'],
  ['maxAccountIncreaseFen', '单户累计上调金额', '元'],
];

function limitText(value, unit) {
  const digits = String(value).padStart(3, '0');
  return digits.slice(0, -2) + '.' + digits.slice(-2) + unit;
}

function limitValue(text, key, hasBounds) {
  if (typeof text !== 'string') return NaN;
  if (!text.trim()) return undefined;
  const match = /^(\d+)(?:\.(\d{1,2}))?$/u.exec(text.trim());
  if (!match) return NaN;
  const value = Number(match[1] + (match[2] ?? '').padEnd(2, '0'));
  if (!Number.isSafeInteger(value) || value <= 0) return NaN;
  if (key === 'maxIncreaseBps' && value > 10_000) return NaN;
  // 不返回项目上限的旧中心沿用安全整数边界。
  if (hasBounds && value / 100 >= 2 ** 46) return NaN;
  return value;
}

function limitReference(data, kind) {
  const cap = data.bounds?.[kind];
  const defaults = data.defaults[kind];
  const complete = cap && limitFields.every(([key]) => Object.hasOwn(cap, key));
  const caps = data.bounds === undefined || complete ? cap : null;
  const fallback = data.bounds === undefined ? defaults : caps;
  return {caps, defaults, fallback, current: data.effective[kind]};
}

function sampleDetails(evidence) {
  const {version, accountDays, manual, platform, positive, neutral, excluded} = evidence;
  const reasons = [
    ['short', '观察窗口过短'], ['watch', '仅观察或成本不可比'], ['adverse', '负向或反转'],
    ['interference', '待核或受干扰'], ['closing', '收尾'], ['managed', '自动托管'],
    ['coverage', '覆盖不足'], ['invalid', '其他证据不全'],
  ];
  const summary = el('summary', '', '核对样本来源与排除原因 · 样本版本 ' + version.slice(0, 12));
  summary.title = version;
  return el('details', 'pref-sub', summary,
    el('p', '', '本组五项共用以上样本版本。按广告户和北京时间自然日合并统计，共 ' + accountDays + ' 组。'),
    el('p', '', '来源为手工操作 ' + manual + ' 次、平台日志 ' + platform + ' 次。改善 ' + positive + ' 次，持平 ' + neutral + ' 次。'),
    el('p', '', '已排除' + reasons.map(([key, name]) => name + ' ' + excluded[key] + ' 次').join('、') + '。'));
}

export function limitPreview(data, kind, values) {
  const {caps, fallback} = limitReference(data, kind);
  const manual = {}, missing = [], clipped = [], errors = [], changed = [];
  for (const [key, label] of limitFields) {
    const value = limitValue(values[key], key, data.bounds !== undefined);
    if (value !== data.manual[kind]?.[key]) changed.push(key);
    if (Number.isNaN(value)) {
      errors.push(key);
      continue;
    }
    if (value !== undefined) manual[key] = value;
    const amount = value ?? fallback?.[key];
    if (amount === undefined && caps !== null) missing.push(label);
    if (amount > caps?.[key]) clipped.push(label);
  }
  const draft = {manual, missing, clipped, errors, changed};
  if (caps === null || errors.length || missing.length) return draft;
  const effective = {...fallback, ...manual};
  for (const [key, cap] of Object.entries(caps ?? {})) effective[key] = Math.min(effective[key], cap);
  return {...draft, effective};
}

function limitGroup(data, kind, title, update) {
  const reference = limitReference(data, kind);
  const {caps, defaults, fallback, current} = reference;
  const {rooms, changes} = data.samples[kind];
  const shortfall = [];
  if (rooms < sampleRooms) shortfall.push((sampleRooms - rooms) + ' 场');
  if (changes < sampleChanges) shortfall.push((sampleChanges - changes) + ' 次上调');
  const sample = shortfall.length ? '经验不足，还差 ' + shortfall.join('、') : defaults ? '已有经验参考值' : '样本已达门槛，暂无可用经验值';
  const source = caps === null ? '项目未授权该项调控，需先配置五项托管上限。管理员限额暂不生效。' :
    caps ? '留空项沿用项目授权上限。' : '旧中心未返回项目上限，请核对中心规则。';
  const state = el('span', 'pref-limit-state');
  const caption = el('p', 'pref-sub', '样本 ' + rooms + ' 场 · ' + changes + ' 次调整 · ' + sample + '。' + source);
  const description = kind === 'budgetFen' ? '限制广告预算及其增量。加预算可能增加消耗。' :
    '限制出价及其增量。提价可能推高转化成本，自动提价须单独授权。';
  const group = el('section', 'pref-limit-group', el('header', '', el('h3', '', 'AI ' + title + '上限'), state),
    el('p', 'pref-limit-purpose', description), caption);
  if (data.evidence) group.append(sampleDetails(data.evidence[kind]));
  group.append(el('div', 'pref-limit-row pref-limit-head',
    ...['限制项', '经验参考值', '项目上限', '管理员限额', '当前生效值'].map(value => el('span', '', value))));
  const fields = limitFields.map(([key, label, unit]) => {
    const initial = data.manual[kind]?.[key];
    const name = title + ' · ' + label;
    const input = el('input');
    input.type = 'text';
    input.inputMode = 'decimal';
    input.autocomplete = 'off';
    input.name = kind + '.' + key;
    input.value = initial === undefined ? '' : limitText(initial, '');
    input.placeholder = caps === null ? '未授权' : caps ? '沿用项目' : fallback ? '沿用经验' : '待填写';
    input.setAttribute('aria-label', 'AI ' + name + '管理员限额（' + unit + '）');
    input.addEventListener('input', update);
    const clear = button('清空', 'pref-edit', () => {
      input.value = '';
      update();
      input.focus();
    });
    clear.setAttribute('aria-label', '清空' + name);
    const value = (caption, amount, missing) => el('span', 'pref-limit-value',
      el('span', 'pref-sub', caption), amount === undefined ? missing : limitText(amount, unit));
    const row = el('div', 'pref-limit-row', el('strong', '', label),
      value('经验参考值', defaults?.[key], '暂无'), value('项目上限', caps?.[key], caps === null ? '未授权' : '—'),
      el('div', 'pref-limit-manual', el('span', 'pref-sub', '管理员限额'), input, unit, clear),
      value('当前生效值', current?.[key], '未生效'));
    group.append(row);
    return {key, label, name, unit, input, initial, clear, row};
  });
  const issue = el('p', 'pref-limit-note');
  issue.id = 'pref-' + kind + '-issue';
  const jump = button('', 'pref-edit', () =>
    (group.querySelector('input[aria-invalid]') ?? group.querySelector('.pref-limit-missing input'))?.focus());
  const undo = button('撤销本组修改', 'pref-edit', () => {
    for (const {input, initial} of fields) input.value = initial === undefined ? '' : limitText(initial, '');
    update();
    fields[0].input.focus();
  });
  undo.setAttribute('aria-label', '撤销' + title + '修改');
  group.append(el('div', 'pref-limit-tools', issue, jump, undo));
  return {kind, title, group, fields, state, issue, jump, undo, ...reference, insufficient: !!shortfall.length};
}

function limitDraft(data, group, locked) {
  const {caps, current, fields, title, state, issue, jump, undo} = group;
  const values = Object.fromEntries(fields.map(({key, input}) => [key, input.value]));
  const draft = limitPreview(data, group.kind, values);
  const {effective, missing, clipped, errors} = draft;
  const changed = draft.changed.length > 0;
  let error = '';
  for (const {key, name, label, unit, input, clear, row} of fields) {
    const invalid = errors.includes(key);
    const absent = missing.includes(label);
    input.readOnly = locked;
    clear.disabled = locked || !input.value;
    row.classList.toggle('pref-limit-changed', draft.changed.includes(key));
    row.classList.toggle('pref-limit-missing', absent);
    if (invalid || absent) input.setAttribute('aria-describedby', issue.id);
    else input.removeAttribute('aria-describedby');
    if (invalid) {
      input.setAttribute('aria-invalid', 'true');
      error ||= name + (unit === '%' ? '应在 0.01% 至 100% 之间' : '应为有效的正金额') + '，最多两位小数。';
    } else input.removeAttribute('aria-invalid');
  }
  let reason = error;
  if (!reason && caps === null) reason = '项目未授权' + title + '调控，保存后该组不生效。';
  if (!reason && missing.length) {
    reason = title + (group.insufficient ? '经验不足' : '暂无经验参考值') + '，缺 ' + missing.length + ' 项，' +
      (changed ? '保存后该组不生效。' : '本组不生效。') + '请填写' + missing.join('、') + '。';
  }
  if (effective) {
    if (clipped.length) reason = clipped.join('、') + '按较低的项目上限生效。';
    const once = Math.min(effective.maxRoomIncreaseFen, effective.maxAccountIncreaseFen);
    if (effective.maxIncreaseFen > once) reason += '单次上调还受累计额度限制，最多 ' + limitText(once, '元') + '。';
  }
  state.textContent = (current ? '当前生效' : '当前未生效') +
    (changed ? error ? ' → 输入有误' : effective ? ' → 预计生效' : ' → 预计不生效' : '');
  state.dataset.tone = error ? 'bad' : effective ? 'good' : 'warn';
  issue.className = error ? 'pref-error' : 'pref-limit-note';
  issue.textContent = reason;
  undo.hidden = !changed || locked;
  jump.hidden = locked || !error && !missing.length;
  jump.textContent = error ? '定位错误' : '填写缺项';
  jump.setAttribute('aria-label', title + ' · ' + jump.textContent);
  return {manual: draft.manual, effective, error, reason, changed};
}

function limitReview(group, draft) {
  const {title, fields, current, caps, fallback} = group;
  const {effective, manual, reason} = draft;
  const section = el('section', 'pref-limit-group',
    el('header', '', el('h3', '', 'AI ' + title + '上限'), el('strong', effective ? 'pref-success' : 'pref-warn',
      effective ? '预计生效' : '整组不生效')));
  if (reason) section.append(el('p', 'pref-limit-note', reason));
  section.append(el('div', 'pref-limit-change pref-limit-head',
    ...['限制项', '管理员限额变更', '当前 → 预计生效'].map(label => el('span', '', label))));
  for (const {key, label, unit, initial} of fields) {
    const value = manual[key];
    const format = (amount, empty) => amount === undefined ? empty : limitText(amount, unit);
    const prior = format(initial, '留空');
    let next = format(value, caps ? '沿用项目' : fallback ? '沿用经验' : '留空');
    if (value !== initial) {
      if (value === undefined) next = effective ? '清空，恢复 ' + format(effective[key]) : '清空';
      if (value > caps?.[key]) next += '（项目上限 ' + format(caps[key]) + '）';
      next = prior + ' → ' + next;
    }
    const before = format(current?.[key], '未生效');
    const after = format(effective?.[key], '未生效');
    const row = el('div', 'pref-limit-change', el('span', '', label),
      el('span', '', el('span', 'pref-sub', '管理员限额 '), next),
      el('strong', '', el('span', 'pref-sub', '生效值 '), before + ' → ' + after));
    row.classList.toggle('pref-limit-changed', value !== initial || before !== after);
    section.append(row);
  }
  return section;
}

function growthLimitsStatus(limits) {
  if (!limits.budgetFen && limits.bidFen) return '预算五项未全部生效。纯 AI 托管只能另行选择“只提价，不加预算”，含仅模拟。';
  if (!limits.budgetFen) return '预算和出价均未配置完整，暂不能授权纯 AI 放量或模拟。';
  if (!limits.bidFen) return '出价五项未全部生效。纯 AI 托管只能另行选择“只加日预算”，含仅模拟。';
  return '预算和出价各五项齐全。纯 AI 托管和自动提价仍需项目许可与本场明确授权。';
}

function manualScope(data) {
  if (!Object.hasOwn(data, 'manualLimits')) {
    return el('p', 'pref-limit-note', '人工调控沿用 AI 生效额度，累计上调共用。修改下方限额也会影响人工操作。');
  }
  const scope = el('div', 'pref-limit-scope', el('strong', '', '人工调控 · 项目限额（只读）'));
  for (const [kind, label] of limitKinds) {
    const rule = data.manualLimits[kind];
    const value = rule ? '调整后最高 ' + limitText(rule.maxValueFen, '元') + '，单次上调不超过 ' +
      limitText(rule.maxIncreaseBps, '%') + ' 和 ' + limitText(rule.maxIncreaseFen, '元') +
      '，单场累计 ' + limitText(rule.maxRoomIncreaseFen, '元') + '，单户累计 ' +
      limitText(rule.maxAccountIncreaseFen, '元') + '。' : '未配置，不可上调。';
    scope.append(el('p', '', label + ' · ' + value));
  }
  scope.append(el('p', 'pref-sub', '人工开启需同时核实预算和出价。人工与 AI 分别累计上调，实际还受项目绝对上限和分户限额约束。下方设置只影响 AI。'));
  return scope;
}

export function limitDialog(data, asOf) {
  const title = el('h2', '', '投放设置');
  const version = el('span', '', '设置版本 ' + data.version.slice(0, 12));
  version.title = data.version;
  const heading = el('header', 'dialog-heading', title,
    el('p', 'pref-sub', '企业甲 · 企业共用 · 近 ' + data.days + ' 天参考 · 截至 ' + asOf + ' · ', version));
  const groups = limitKinds.map(([kind, name]) => limitGroup(data, kind, name, update));
  const scope = el('div', 'pref-limit-scope',
    el('strong', '', 'AI 托管 · ' + growthLimitsStatus(data.effective)),
    ...(data.fundAccountMode === 'listed' ? [el('p', 'pref-limit-note',
      '已启用分户名单。人工与 AI 分别按户、按类型授权。未授权的项目不可上调或开启，仍可按权限下调、暂停。')] : []),
    el('p', '', '预算和出价分别统计，每类至少 ' + sampleRooms + ' 场且累计 ' + sampleChanges + ' 次有效上调才有经验参考。自动托管操作不计入样本。'),
    el('p', '', data.bounds ? '经验仅供复核，不自动调整额度。管理员可收紧 AI 项目上限，留空沿用项目授权。' :
      '旧中心未返回项目授权上限，请核对生效值。'),
    el('p', '', '金额填元，幅度填百分数，均为正数，最多两位小数。'),
    el('p', '', '只累计上调增量。单场合并本场各广告户，单户按北京时间当日跨场合计，同场跨日不重置。'),
    el('details', '', el('summary', '', '纯 AI 试运行参考（不自动填写或授权）'),
      el('p', '', '日预算调整后最高 1500 元，单次上调不超过 10% 和 100 元，单场累计 200 元，单户累计 300 元。'),
      el('p', '', '出价调整后最高 400 元，单次提价不超过 2% 和 5 元，单场、单户各累计 30 元。'),
      el('p', '', '标准版单元预算最少调整 100 元。按比例或剩余额度不足 100 元时跳过，不会补足差额。')),
    el('details', '', el('summary', '', '上调风险与本场授权'),
      el('p', '', '单次金额和幅度同时受限。实际按企业额度、本场授权和剩余额度从严执行，证据无效或余额不足时不放量。'),
      el('p', '', '在「本场增长授权」中按实际授权填写本场总消耗上限和单户风险上限。在投大额预算的剩余额度和在途上调也占用风险额度。字段缺失或达到上限时暂停放量，保留原托管，不会因此自动停投。'),
      el('p', '', '纯 AI 托管须明确授权并填写计划下播时间，仅限同一场次、同一组广告户和原授权额度，最长 12 小时且不跨北京时间当日。'),
      el('p', '', '实际调控可连续放量，不逐笔确认。日预算单次最多上调 10%，另行允许自动提价后单次最多提价 2%。不能调整溢价或开启广告。仅模拟（影子观察）不发送操作。')));
  const edit = el('div', 'pref-limit-body', manualScope(data), scope, ...groups.map(group => group.group));
  const review = el('div', 'pref-limit-body');
  const message = el('p', 'pref-sub');
  message.setAttribute('role', 'status');
  const reload = button('重新读取', 'button');
  const cancel = button('取消', 'button', () => dialog.close());
  const back = button('返回修改', 'button', () => {
    update();
    save.focus();
  });
  const checked = el('input');
  checked.type = 'checkbox';
  checked.addEventListener('change', () => { confirm.disabled = !checked.checked || !pending; });
  const save = button('保存限额', 'button primary', preview);
  const confirm = button('确认保存', 'button primary');
  const actions = el('footer', 'dialog-actions', message, reload, cancel, back, save, confirm);
  const dialog = el('dialog', 'pref-dialog pref-limits', heading, edit, review, actions);
  cancel.autofocus = true;
  let pending, mustReload = false;

  function reviewing(active) {
    edit.hidden = cancel.hidden = save.hidden = reload.hidden = active;
    review.hidden = back.hidden = confirm.hidden = !active;
    checked.checked = false;
    confirm.disabled = true;
    title.textContent = active ? '确认投放设置' : '投放设置';
    dialog.setAttribute('aria-label', title.textContent);
  }

  function update() {
    pending = undefined;
    reviewing(false);
    const drafts = groups.map(group => limitDraft(data, group, mustReload));
    const error = drafts.find(draft => draft.error)?.error;
    const changes = drafts.filter(draft => draft.changed);
    message.className = error ? 'pref-error' : 'pref-sub';
    message.textContent = error || (!changes.length ? '' : changes.some(draft => !draft.effective)
      ? '有修改的额度组将不生效，请在保存前核对。' : '修改尚未保存，当前生效值未变。');
    save.disabled = mustReload || !changes.length || !!error;
    return drafts;
  }

  function preview() {
    const drafts = update();
    if (save.disabled) return;
    const manual = {}, inactive = [];
    const projected = Object.fromEntries(groups.map(({kind}, i) => [kind, drafts[i].effective]));
    review.replaceChildren(el('div', 'pref-limit-scope',
      el('strong', '', 'AI 限额保存后预计 · ' + growthLimitsStatus(projected)),
      el('p', '', Object.hasOwn(data, 'manualLimits') ? '仅修改 AI 限额，人工调控限额不变。' :
        '人工调控沿用 AI 生效额度，本次修改同时影响人工操作。'),
      el('p', '', '保存后全企业共用，不会直接调整广告或授予本场权限。加预算或提价可能增加消耗。实际调控还须核对项目授权、本场总消耗和单户风险。')));
    for (const [i, group] of groups.entries()) {
      const draft = drafts[i];
      if (Object.keys(draft.manual).length) manual[group.kind] = draft.manual;
      if (!draft.changed) {
        review.append(el('p', 'pref-limit-unchanged pref-sub', group.title + '未修改 · ' + (group.current ? '保持生效' : '仍未生效')));
        continue;
      }
      if (!draft.effective) inactive.push(group.title);
      review.append(limitReview(group, draft));
    }
    if (inactive.length) review.append(el('p', 'pref-limit-note', '未生效的管理员限额也会保存。以后项目授权变化时，这些值可能生效。'));
    const consent = '我已核对以上企业投放设置' + (inactive.length ? '，确认' + inactive.join('、') + '本次不生效，仍要保存' : '');
    review.append(el('label', 'pref-limit-check', checked, consent));
    pending = {action: 'save', version: data.version, manual};
    message.textContent = '';
    reviewing(true);
    review.scrollTop = 0;
    back.focus();
  }

  function failed(error, saving) {
    const uncertain = saving && (!error.status || error.status >= 500 || error.status === 408);
    mustReload ||= uncertain || [401, 403, 409].includes(error.status);
    update();
    message.className = 'pref-error';
    message.textContent = error.status === 409 ? (error.message || '项目或设置已变化。') + '请重新读取后再修改。' :
      uncertain ? '保存结果待核实，请重新读取。' : error.message || '无法读取投放设置，请稍后重试。';
  }

  update();
  return {dialog, message, reload, confirm, failed, get request() { return checked.checked ? pending : undefined; }};
}

function addLimits(host, tools, ctx) {
  if (ctx.overview?.admin !== true) return;
  const entry = button('投放设置', 'button pref-limit-open', read);
  entry.setAttribute('aria-haspopup', 'dialog');
  tools.append(entry);

  async function read() {
    if (entry.disabled || ctx.signal.aborted || !ctx.overview?.admin) return;
    entry.disabled = true;
    try {
      const data = await ctx.request('limits', {action: 'read'});
      if (ctx.signal.aborted || !ctx.overview?.admin || host.querySelector('dialog[open]')) return;
      show(data, '');
    } catch (error) {
      if (ctx.signal.aborted) return;
      entry.hidden = [400, 403, 404, 405].includes(error.status);
      ctx.notify(entry.hidden ? '当前中心未开放投放设置。' :
        error.message || '无法读取投放设置，请稍后重试。', 'bad');
    } finally {
      entry.disabled = false;
    }
  }

  function show(data, notice) {
    const editor = limitDialog(data, ctx.timestamp(data.asOf));
    const {dialog, message, reload, confirm} = editor;
    message.className = 'pref-success';
    message.textContent = notice;
    dialog.addEventListener('cancel', event => { if (dialog.inert) event.preventDefault(); });
    dialog.addEventListener('close', () => dialog.remove(), {once: true});
    reload.addEventListener('click', () => send({action: 'read'}));
    confirm.addEventListener('click', event => { if (event.isTrusted && editor.request) void send(editor.request); });
    host.append(dialog);
    dialog.showModal();

    async function send(request) {
      if (dialog.inert || !dialog.open || ctx.signal.aborted || !ctx.overview?.admin) return;
      const saving = request.action === 'save';
      dialog.inert = true;
      message.className = 'pref-sub';
      message.textContent = saving ? '正在保存…' : '正在读取…';
      try {
        const next = await ctx.request('limits', request);
        if (ctx.signal.aborted || !ctx.overview?.admin) return;
        dialog.close();
        show(next, saving ? '已保存企业投放设置。' : '已重新读取限额。');
      } catch (error) {
        if (ctx.signal.aborted) return;
        editor.failed(error, saving);
      } finally {
        dialog.inert = false;
      }
    }
  }
}

export function mount(host, ctx) {
  host.classList.add('pref-page');
  const status = el('p', 'pref-sub');
  status.setAttribute('role', 'status');
  const stats = el('div', 'pref-stats');
  const body = el('tbody');
  const titles = ['昵称 / 抖音号', '关联户数', '监控户 · 户号后六位', '监控状态', '操作'];
  const table = el('table', 'pref-table', el('thead', '', el('tr', '', ...titles.map(text => el('th', '', text)))), body);
  const empty = el('p', 'pref-empty');
  const keyword = search('搜索昵称、抖音号或广告户', () => {
    panel.open = !!searchTerm(keyword);
    notice.textContent = '';
    filterRows();
  });
  let data, directory, busy = false;
  let snapshot, records = [], reading, updatePicker, nextRead = 0;
  const filter = el('select', 'pref-filter', ...['全部监控状态', '已启用', '已暂停', '未启用', '待核验'].map(text => el('option', '', text)));
  filter.setAttribute('aria-label', '监控状态');
  filter.addEventListener('change', filterRows);
  const reload = button('重新读取', 'button', load);
  const add = button('添加主播', 'button primary', candidates);
  const tools = el('div', 'pref-tools');
  addLimits(host, tools, ctx);
  if (typeof ctx.openLinks === 'function') tools.append(button('核验关联户', 'button', () => ctx.openLinks()));
  tools.append(reload, add);
  const controls = el('div', 'pref-controls', filter, keyword);
  const summary = el('summary');
  const results = el('div', 'pref-discovery-results');
  const notice = el('p', 'pref-sub');
  notice.setAttribute('role', 'status');
  const panel = el('details', 'pref-discovery', summary, notice, results);
  panel.hidden = true;
  panel.addEventListener('toggle', showDirectory);
  host.append(el('header', 'pref-heading', el('h2', '', '主播配置'), stats, tools), controls, panel, status, table, empty);

  function show(title, subtitle, content, submit) {
    const heading = el('header', 'dialog-heading', el('h2', '', title), el('p', 'pref-sub', subtitle));
    const dialog = el('dialog', 'pref-dialog', heading, ...content);
    dialog.setAttribute('aria-label', title);
    const close = button('取消', 'button', () => dialog.close());
    const actions = el('footer', 'dialog-actions', close);
    if (submit) actions.append(submit);
    const problem = el('p', 'pref-error');
    problem.setAttribute('role', 'alert');
    dialog.append(problem, actions);
    dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
    dialog.addEventListener('close', () => dialog.remove(), {once: true});
    host.append(dialog);
    dialog.showModal();
    return dialog;
  }

  function forecast(awemeId, enabled, accountIds, manualAccountIds) {
    const entries = data.rows.filter(row => row.collection?.enabled && row.awemeId !== awemeId)
      .map(row => ({enabled: true, accountIds: row.monitorIds, manualAccountIds: row.manualAccountIds}));
    entries.push({enabled, accountIds, manualAccountIds});
    return roomCapacityText(entries, data.roomTiming);
  }

  function open(row) {
    const subtitle = row.name + ' · 抖音号 ' + row.awemeId;
    if (add.hidden) {
      const accounts = new Map(row.accounts.map(item => [item.accountId, item]));
      for (const id of row.monitorIds ?? []) accounts.set(id, directory.get(id) ?? {accountId: id, name: '授权待核验'});
      const list = pickList([...accounts.values()], '搜索账户名称或户号', '户', item => {
        const linked = row.accounts.some(account => account.accountId === item.accountId);
        const state = (linked ? '已关联' : '未关联') + (row.monitorIds?.includes(item.accountId) ? ' · 监控户' : '');
        return el('div', 'pref-choice', identity(item.name, item.accountId), el('span', 'pref-sub', state));
      });
      show('广告户详情（只读）', subtitle, list);
      return;
    }
    const {content, submit} = chooser(row, directory, data.canSetControls, (ids, enabled, manual, controls) => {
      const commit = () => save(row, ids, enabled, manual, controls);
      const added = controls?.filter(id => !row.controlAccountIds?.includes(id));
      if (!added?.length) return commit();
      const accounts = el('div', 'pref-choices', ...added.map(id =>
        el('div', 'pref-choice', identity(directory.get(id).name, id))));
      const impact = el('p', 'dialog-body pref-impact', '为该主播新增 ', el('strong', '', added.length + ' 个可调控户'),
        '。共用广告户的其他主播授权不变。实际调控仍需设备权限和操作授权。');
      show('确认调控范围', subtitle, [impact, accounts], button('确认允许调控', 'button primary', commit));
    }, matchAlias, forecast);
    show(row.accounts ? '户设置' : '添加主播并开启监控', subtitle, content, submit);
  }

  function matchAlias(id, q) {
    const account = snapshot?.accounts.get(id);
    return account?.inProject && matches(account, q);
  }

  function candidates() {
    const query = search('搜索昵称或抖音号', () => {
      message.textContent = '';
      render();
    });
    const count = el('span', 'pref-sub');
    const choices = el('div', 'pref-choices');
    const message = el('p', 'pref-verify-message pref-sub');
    message.setAttribute('role', 'status');
    if (records.length) query.value = keyword.value;
    const dialog = show('添加主播', '选择抖音号后，勾选要监控的广告户。', [
      el('div', 'pref-find', query, count), message, choices,
    ]);
    updatePicker = render;
    dialog.addEventListener('close', () => { if (updatePicker === render) updatePicker = null; }, {once: true});
    render();

    function render() {
      query.placeholder = records.length ? directoryHint : '搜索昵称或抖音号';
      const q = searchTerm(query);
      const ready = data.candidates.filter(person => !q || matches(person, q) || person.accountIds.some(id => {
        const account = snapshot?.accounts.get(id);
        return id.includes(q) || account?.inProject && (matches(account, q) || account.awemes.some(link =>
          link.awemeId === person.awemeId && matches(link, q)));
      }));
      count.textContent = '可添加 ' + ready.length + ' 个主播';
      choices.replaceChildren(...ready.map(person => {
        const choose = button(identity(person.name, person.awemeId), 'pref-choice', () => open(person));
        choose.append(el('span', 'pref-count', person.accountIds.length + ' 个关联户'));
        return choose;
      }));
      const pending = records.filter(({account, pending, linked}) =>
        (pending.length || !linked.length && !account.awemes.length) &&
        (!q || matches(account, q) || pending.some(link => matches(link, q))));
      if (pending.length) {
        choices.append(el('h3', 'pref-pending', '待核验或待纳入 · ' + pending.length + ' 户'));
        moreRows(choices, pending, row => discoveryRow(row, true, message));
      }
      if (!choices.childElementCount) choices.append(el('p', 'pref-empty', q ? '没有匹配结果' : '暂无可添加的主播'));
      choices.scrollTop = 0;
    }
  }

  function discoveryRow({account, linked, history, pending}, adding, message) {
    const {accountId, inProject, verifiedAt, failed} = account;
    const authorized = inProject && directory.has(accountId);
    const state = !inProject ? '项目外 · 待纳入' : authorized ? '项目内 · 广告户已授权' : '项目内 · 授权待核验';
    const info = el('div', 'pref-discovery-links', el('span', authorized ? 'pref-sub' : 'pref-warn', state));
    if (failed) info.append(el('span', 'pref-warn', '最近一次核验失败'));
    else if (verifiedAt) info.append(el('span', 'pref-sub', '上次核验 ' + ctx.timestamp(verifiedAt).slice(5, 16)));
    const names = links => links.map(link => (link.name === link.awemeId ? '' : link.name + ' ') + '@' + link.awemeId).join('、');
    if (!adding && linked.length) info.append(el('p', '', '已关联 ' + names(linked)));
    const previous = adding ? pending : history;
    if (previous.length) info.append(el('p', 'pref-warn', (inProject ? '历史关联待核验 ' : '历史关联 ') + names(previous)));
    else if (!linked.length) info.append(el('p', 'pref-sub', verifiedAt && !failed ? '暂无抖音关联' : '抖音关联待核验'));
    const row = el('div', 'pref-discovery-row', accountLabel(account), info);
    if (authorized) {
      const refresh = button('核验此户', 'pref-edit', () => verify(account, message));
      refresh.setAttribute('aria-label', '核验广告户 ' + accountId);
      row.append(refresh);
    }
    return row;
  }

  function showDirectory() {
    results.replaceChildren();
    if (!records.length) {
      summary.textContent = '';
      return;
    }
    const q = searchTerm(keyword);
    const matchesQuery = ({account, linked}) => matches(account, q) ||
      account.awemes.some(link => matches(link, q)) || linked.some(person => matches(person, q));
    const rows = q ? records.filter(matchesQuery) : records;
    const renamed = rows.filter(({account}) => account.previousName).length;
    const added = rows.filter(({account}) => account.changedAt && !account.previousName).length;
    const outside = rows.filter(({account}) => !account.inProject).length;
    summary.replaceChildren('企业广告户 ' + (q ? rows.length + ' / ' : '') + records.length + ' 户',
      el('span', 'pref-sub', '新户 ' + added + ' · 改名 ' + renamed + ' · 待纳入 ' + outside +
        ' · 更新于 ' + ctx.timestamp(snapshot.generatedAt).slice(11, 16)));
    if (!panel.open) return;
    if (!rows.length) results.append(el('p', 'pref-sub', '未找到匹配的广告户或抖音号。'));
    moreRows(results, rows, row => discoveryRow(row, false, notice));
    results.scrollTop = 0;
  }

  async function verify(account, message) {
    const {accountId} = account;
    if (busy || ctx.signal.aborted || !account.inProject || !directory.has(accountId) ||
        snapshot?.accounts.get(accountId) !== account) return;
    if (snapshot.expiresAt <= ctx.now()) {
      message.textContent = '企业目录已过期，请重新读取。';
      return;
    }
    busy = true;
    reading?.abort();
    const areas = [controls, tools, results, table, ...host.querySelectorAll('.pref-find, .pref-choices')];
    areas.forEach(node => { node.inert = true; });
    message.textContent = '正在核验广告户 ' + accountId + '…';
    try {
      const {refresh: current} = await ctx.request('selection', {action: 'status'});
      if (current.pending || current.running) {
        message.textContent = '中心正在核验其他请求，请稍后再试。';
        return;
      }
      let {refresh} = await ctx.request('selection', {action: 'refresh', accountIds: [accountId]});
      for (let attempt = 0; refresh.pending || refresh.running; attempt++) {
        if (attempt >= 30) {
          message.textContent = '中心仍在核验，请稍后重新读取。';
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 2000));
        if (ctx.signal.aborted) return;
        ({refresh} = await ctx.request('selection', {action: 'status'}));
      }
      const next = await ctx.request('preferences', {action: 'list'});
      if (ctx.signal.aborted) return;
      data = next;
      display();
      if (add.hidden) return closeDialogs();
      updatePicker?.();
      const links = data.candidates.filter(person => person.accountIds.includes(accountId));
      message.textContent = refresh.failed ? '核验未成功，请稍后重试。' :
        links.length ? '核验完成，已更新可添加列表。请核对抖音号后再选择。' : '核验完成，此户暂无可添加的主播。';
    } catch (error) {
      if (!ctx.signal.aborted) message.textContent = error.message || '核验结果待确认，请重新读取。';
    } finally {
      busy = false;
      areas.forEach(node => { node.inert = false; });
    }
  }

  function monitor(row, action) {
    const enabled = !row.collection.enabled;
    const count = row.monitorIds.length;
    const impact = el('p', 'dialog-body pref-impact', '将为整个团队' + action + '该主播的 ',
      el('strong', '', count + ' 个监控户'), '。保留现有选择，广告投放保持不变。',
      !data.canSetControls ? (enabled ? '已核验的关联户将按现有团队权限和场次授权恢复调控资格。' : '') :
        enabled ? '恢复后仅监控。如需调控，请在户设置中重新确认。' :
        '暂停会撤销该主播的调控授权，恢复监控时不会自动恢复调控。');
    const submit = button('确认' + action, 'button primary', () =>
      save(row, row.monitorIds, enabled, row.manualAccountIds));
    const capacity = el('p', 'pref-sub', forecast(row.awemeId, enabled, row.monitorIds, row.manualAccountIds));
    show(action + '监控', row.name + ' · 抖音号 ' + row.awemeId, [impact, capacity], submit);
  }

  function closeDialogs() {
    host.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
  }

  async function save(row, accountIds, enabled, manualAccountIds, controlAccountIds) {
    if (busy || ctx.signal.aborted) return;
    busy = true;
    const dialog = host.querySelector('dialog[open]:last-child');
    const request = {action: 'monitor', awemeId: row.awemeId, accountIds, enabled, version: data.version};
    if (manualAccountIds?.length) request.manualAccountIds = manualAccountIds;
    if (controlAccountIds) request.controlAccountIds = controlAccountIds;
    const submit = dialog.querySelector('.primary');
    const problem = dialog.querySelector('[role="alert"]');
    const caption = submit.textContent;
    const inputs = dialog.querySelectorAll('button:enabled, input:enabled');
    inputs.forEach(node => { node.disabled = true; });
    problem.textContent = '';
    submit.textContent = '正在保存…';
    try {
      data = await ctx.request('preferences', request);
      if (ctx.signal.aborted) return;
      closeDialogs();
      display();
      const saved = data.rows.find(item => item.awemeId === row.awemeId);
      status.className = 'pref-success';
      status.textContent = row.name + '（' + row.awemeId + '）' + (enabled ? '已启用监控' : '已暂停监控') +
        '，共 ' + accountIds.length + ' 户' +
        (saved?.controlAccountIds ? '，可调控 ' + saved.controlAccountIds.length + ' 户。' : '。');
    } catch (error) {
      if (ctx.signal.aborted) return;
      problem.textContent = error.status === 409 && error.message.includes('正在核验')
        ? '中心正在核验授权，已保留本次勾选。请稍后再次提交。'
        : error.message || '未能确认保存结果，请重新读取配置并核对。';
      inputs.forEach(node => { node.disabled = false; });
      submit.textContent = caption;
      return;
    } finally {
      busy = false;
    }
    ctx.reload?.();
  }

  function display() {
    if (!data) return;
    const { rows } = data;
    directory = new Map(data.accounts?.map(item => [item.accountId, item]));
    const count = rows.filter(row => row.collection?.enabled).length;
    stats.replaceChildren('监控已启用 ', el('strong', '', String(count)), ' / ' + rows.length);
    add.hidden = data.canManage !== true || !data.accounts || rows.some(row => !row.monitorIds || !row.collection);
    records = snapshot && !add.hidden ? discoveryRows(snapshot.accounts, data) : [];
    panel.hidden = !records.length;
    controls.hidden = !rows.length && !records.length;
    stats.hidden = !rows.length || add.hidden;
    filter.hidden = add.hidden || !rows.length;
    keyword.placeholder = records.length ? directoryHint : '搜索昵称、抖音号或广告户';
    filterRows();
    status.className = 'pref-sub';
    status.textContent = add.hidden ? '当前中心仅支持查看主播配置。' :
      data.canSetControls ? '' : '此处设置监控范围。实际调控权限请在团队设置中核对。';
  }

  function filterRows() {
    if (!data) return;
    showDirectory();
    const q = searchTerm(keyword);
    const filtered = data.rows.filter(row => (filter.hidden || !filter.selectedIndex || monitoring(row) === filter.value) &&
      (!q || matches(row, q) || row.accounts.some(account => matches(account, q) || matchAlias(account.accountId, q)) ||
        row.monitorIds?.some(id => id.includes(q) || directory.get(id)?.name.toLowerCase().includes(q) || matchAlias(id, q))));
    body.replaceChildren(...filtered.map(row => renderRow(row, directory, () => open(row), add.hidden ? null : monitor)));
    table.hidden = !filtered.length;
    empty.hidden = !table.hidden;
    empty.textContent = data.rows.length ? '没有符合条件的主播。' : '暂无已配置的主播。';
  }

  function failed(message) {
    data = null;
    body.replaceChildren();
    table.hidden = empty.hidden = stats.hidden = controls.hidden = panel.hidden = add.hidden = true;
    status.className = 'pref-error';
    status.textContent = message;
  }

  async function discover() {
    if (add.hidden || !ctx.openLinks || ctx.signal.aborted || reading) return;
    const controller = new AbortController();
    reading = controller;
    nextRead = ctx.now() + 300_000;
    let next;
    try {
      next = await readDiscovery(ctx, controller.signal);
    } catch (error) {
      if ([400, 404, 405].includes(error.status)) nextRead = Infinity;
      if (error.status === 409 && !controller.signal.aborted && !ctx.signal.aborted) {
        next = await readDiscovery(ctx, controller.signal).catch(() => null);
      }
    } finally {
      if (reading === controller) reading = null;
    }
    if (ctx.signal.aborted || controller.signal.aborted || !data) return;
    if (!next && !snapshot) return;
    snapshot = next;
    display();
    updatePicker?.();
  }

  async function load() {
    if (busy) return;
    reading?.abort();
    reading = snapshot = null;
    notice.textContent = '';
    busy = reload.disabled = true;
    controls.inert = table.inert = add.disabled = true;
    status.className = 'pref-sub';
    status.textContent = '正在读取主播和关联户…';
    try {
      data = await ctx.request('preferences', { action: 'list' });
      if (!ctx.signal.aborted) {
        display();
        void discover();
      }
    } catch (error) {
      if (!ctx.signal.aborted) failed(error.message || '读取失败，请稍后重试。');
    } finally {
      busy = reload.disabled = controls.inert = table.inert = add.disabled = false;
    }
  }

  table.hidden = controls.hidden = empty.hidden = add.hidden = true;
  void load();
  if (!ctx.openLinks) return closeDialogs;
  function refreshVisible() {
    if (ctx.signal.aborted || document.hidden || !data || busy) return;
    if (snapshot && snapshot.expiresAt <= ctx.now()) {
      snapshot = null;
      nextRead = 0;
      display();
      updatePicker?.();
    }
    if (ctx.now() >= nextRead && !host.querySelector('dialog[open]')) void discover();
  }
  const timer = setInterval(refreshVisible, 60_000);
  document.addEventListener('visibilitychange', refreshVisible, {signal: ctx.signal});
  return () => {
    clearInterval(timer);
    reading?.abort();
    closeDialogs();
  };
}
