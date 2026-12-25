import {registry} from './roster.js';
import {roomCapacityText} from '../directory-coverage.mjs';

const {el, strong, tag, input, button, time} = registry;
const empty = {enabled: false, ids: new Set(), manualAccountIds: []};
const selectable = (person, id) => person.candidates.has(id) || person.manual.has(id);
const available = (person, id) => person.valid.has(id) || person.manual.has(id);
const manualHint = '已核验的关联户按团队权限和场次授权调控。要只读监控未关联户，请返回「主播配置」的「户设置」。';
const query = field => field.value.trim().toLowerCase().replace(/^@/u, '');
const accountName = account => account?.name && account.name !== account.accountId ? account.name : '账户名未记录';
const pageSize = 60;
const text = (...items) => items.filter(Boolean).join('\n').toLowerCase();
const set = (ids, key, checked) => checked ? ids.add(key) : ids.delete(key);
const row = (...children) => el('div', 'selection-row', ...children);
const verified = at => at ? '上次核验 ' + time(at) : '尚未核验';

function track(drafts, saved, person) {
  const {key, enabled, ids} = person;
  const base = saved.get(key) ?? empty;
  const edits = new Map();
  for (const accountId of base.ids) if (!ids.has(accountId)) edits.set(accountId, false);
  for (const accountId of ids) if (!base.ids.has(accountId)) edits.set(accountId, true);
  const changed = enabled !== base.enabled;
  if (changed || edits.size) drafts.set(key, {enabled: changed ? enabled : null, edits});
  else drafts.delete(key);
}

function directory(state, live, catalog, saved, drafts) {
  const people = new Map(), records = catalog ?? new Map(state.accounts.map(account => [account.accountId, account]));
  function get(key) {
    if (!people.has(key)) {
      const base = saved.get(key) ?? empty, draft = drafts.get(key);
      const ids = new Set(base.ids);
      for (const [accountId, checked] of draft?.edits ?? []) set(ids, accountId, checked);
      const manual = new Set(base.manualAccountIds.filter(id => records.has(id)));
      const person = {key, live: live.has(key), names: new Set(), candidates: new Set(), valid: new Set(), manual, ids,
        enabled: draft?.enabled ?? base.enabled};
      if (draft) track(drafts, saved, person);
      people.set(key, person);
    }
    return people.get(key);
  }
  for (const account of records.values()) {
    for (const aweme of account.awemes ?? []) {
      const person = get(aweme.awemeId);
      if (aweme.name) person.names.add(aweme.name);
      person.candidates.add(account.accountId);
      if (!catalog || aweme.valid === true) person.valid.add(account.accountId);
    }
  }
  for (const {accountId, awemes} of state.accounts) {
    for (const {awemeId, anchorName} of awemes ?? []) {
      const person = people.get(awemeId);
      if (anchorName && person?.valid.has(accountId)) person.names.add(anchorName);
    }
  }
  for (const key of [...saved.keys(), ...drafts.keys()]) get(key);
  for (const person of people.values()) {
    const {key, valid, candidates, ids} = person;
    const accounts = new Set([...candidates, ...(saved.get(key)?.ids ?? []), ...ids]);
    person.name = [...person.names].join(' · ') || (candidates.size ? '昵称未记录' : '目录中暂无此号');
    person.accounts = [...accounts].map(accountId => {
      const record = records.get(accountId);
      return {key: accountId, name: accountName(record), valid: valid.has(accountId), selectable: selectable(person, accountId),
        record: catalog?.get(accountId), search: text(accountId, record?.name)};
    });
    person.search = text(person.name, key, ...person.accounts.map(account => account.search));
  }
  return [...people.values()].sort((a, b) => Number(b.live) - Number(a.live) ||
    a.name.localeCompare(b.name, 'zh-CN', {numeric: true}) || a.key.localeCompare(b.key));
}

function personNode(person, open, change) {
  const check = input('checkbox', '抖音号 ' + person.key, person.enabled);
  const counts = el('span', 'selection-count');
  const pending = tag('未保存', 'tag-warn');
  const title = el('span', 'selection-row', strong(person.name));
  if (person.live) title.append(tag('在播', 'tag-live'));
  if ([...person.candidates].some(id => !available(person, id))) title.append(tag('含过期关联', 'tag-warn'));
  title.append(pending);
  const details = el('span', 'selection-account-info', el('span', '', person.key), counts);
  const select = el('button', 'selection-open', title, details);
  select.type = 'button';
  select.dataset.awemeId = person.key;
  select.onclick = () => open(person);
  check.onchange = () => {
    person.enabled = check.checked;
    change(person, check.checked ? person.ids : []);
  };
  const node = el('div', 'selection-person', el('label', '', check), select);
  return {node, check, select, counts, pending};
}

function accountNode(account, person, change, refresh) {
  const check = input('checkbox', '广告户 ' + account.key, person.ids.has(account.key));
  const title = strong(account.name);
  const label = el('label', '', check, el('span', 'selection-name', title, el('span', 'muted', account.key)));
  const node = el('div', 'selection-account', label);
  if (!account.valid && person.manual.has(account.key)) label.append(tag('未关联', 'tag-info'));
  else if (!account.valid) label.append(tag(account.selectable ? '已过期' : '暂未核实', 'tag-warn'));
  let verify;
  if (account.record) {
    verify = button('核验此户', () => refresh([account.key]), 'table-button');
    verify.setAttribute('aria-label', '核验广告户 ' + account.key);
    node.append(row(el('span', 'muted', verified(account.record.verifiedAt)), verify));
  }
  check.onchange = () => {
    set(person.ids, account.key, check.checked);
    change(person, check.checked ? [account.key] : []);
  };
  return {account, node, check, verify};
}

export function mount(root, ctx) {
  const {drafts, signal} = ctx;
  const queued = new Set(), requested = new Set();
  let saved = new Map(), version, people = [], accounts = [], active, filter = '', only = false;
  let busy = false, blocked = false, fingerprint, catalog, refreshing = false, full = false, timer, accountStamp;
  const versionLabel = el('span', 'selection-version muted');
  const totals = el('span', 'selection-summary');
  const reload = button('重新加载', () => { ctx.reload(); void load({action: 'catalog'}, false); }, '');
  const refreshAll = button('更新全部目录', () => refresh(null), '');
  const lookup = input('search', '查找指定广告户', '');
  lookup.placeholder = '账户名或广告户 ID';
  const picker = el('select', '');
  picker.setAttribute('aria-label', '指定广告户');
  const verifyOne = button('核验指定户', () => refresh([picker.value]), '');
  let lookupPage = 0;
  const previous = button('上一页', () => { lookupPage--; findAccounts(false); }, 'table-button');
  const next = button('下一页', () => { lookupPage++; findAccounts(false); }, 'table-button');
  const pageLabel = el('span', 'muted');
  const pager = row(previous, pageLabel, next);
  const picked = el('p', 'muted');
  const lookupPanel = el('details', 'selection-lookup', el('summary', '', '按广告户查找和核验'),
    row(el('label', 'search-field', lookup), picker, verifyOne), pager, picked);
  const progress = el('p', 'selection-progress');
  const lastBatch = el('p', 'muted selection-last-batch');
  progress.setAttribute('role', 'status');
  const status = el('p', 'selection-status');
  status.setAttribute('role', 'status');
  const personSearch = input('search', '搜索抖音号', '');
  personSearch.placeholder = '昵称、抖音号、账户名或 ID';
  const filters = el('div', 'segmented');
  filters.setAttribute('role', 'group');
  filters.setAttribute('aria-label', '抖音号筛选');
  const tabs = [['', '全部'], ['on', '已选'], ['off', '未选'], ['dirty', '未保存']];
  for (const [value, label] of tabs) {
    const tab = button(label, () => { filter = value; filterPeople(); }, '');
    tab.dataset.filter = value;
    filters.append(tab);
  }
  const count = el('span', 'muted');
  const list = el('div', 'selection-list');
  const emptyList = el('p', 'empty');
  const left = el('section', 'selection-pane selection-left', row(el('h3', '', '抖音号'), count),
    el('label', 'search-field', personSearch), filters, list, emptyList);

  const title = el('div', 'selection-title');
  const selected = el('span', 'selection-count');
  const unsaved = tag('未保存', 'tag-warn');
  const undo = button('撤销修改', revert, '');
  const save = button('保存当前抖音号', requestSave, 'primary');
  const prompt = el('div', 'selection-prompt control-impact');
  const guidance = el('p', 'selection-guidance');
  const capacity = el('p', 'muted');
  capacity.setAttribute('role', 'status');
  let roomTiming;
  const remove = button('移除失效关联', () => {
    for (const key of active.ids) if (!selectable(active, key)) active.ids.delete(key);
    if (!active.ids.size) active.enabled = false;
    change(active);
  }, 'table-button');
  const verifyExpired = button('重新核验已选户', () => refresh(pendingVerification()), 'table-button');
  const warning = row(el('span', ''), verifyExpired, remove);
  warning.classList.add('control-impact');
  const search = input('search', '筛选广告户', '');
  search.placeholder = '账户名或广告户 ID';
  const chosen = button('仅看已选', () => { only = !only; filterAccounts(); }, '');
  const all = button('选中筛选结果', () => batch(true), 'table-button');
  const none = button('取消筛选结果', () => batch(false), 'table-button');
  const clear = button('清空选择', () => {
    active.enabled = false;
    active.ids.clear();
    change(active);
  }, 'table-button');
  const matches = el('span', 'muted');
  const choices = el('div', 'selection-list');
  const noAccounts = el('p', 'empty');
  const right = el('section', 'selection-pane selection-right',
    row(title, undo, save), row(selected, unsaved, guidance), capacity, prompt, warning,
    row(el('label', 'search-field', search), chosen), row(all, none, clear, matches), choices, noAccounts);
  const panes = el('div', 'selection-panes', left, right);
  const head = row(button('返回主播配置', ctx.back, 'table-button'), el('h2', '', '核验关联户'), totals, versionLabel, reload, refreshAll);
  head.classList.add('selection-header');
  root.className = 'td-selection';
  const intro = el('p', 'form-message', '这里可核验抖音号授权。逐号保存后对整个团队生效，投手权限不变。' + manualHint);
  root.replaceChildren(head, intro, lookupPanel, lastBatch, progress, status, panes);
  panes.hidden = prompt.hidden = lookupPanel.hidden = progress.hidden = lastBatch.hidden = refreshAll.hidden = true;

  function refresh(accountIds) {
    if (busy || blocked || !catalog) return;
    if (!accountIds) {
      if (refreshing) return;
      full = true;
      lastBatch.hidden = true;
    } else {
      if (!accountIds.length) return;
      for (const id of accountIds) requested.add(id);
    }
    void load(accountIds ? {action: 'refresh', accountIds} : {action: 'refresh', all: true}, true);
  }

  function pendingVerification() {
    const expired = [...active.ids].filter(id => active.candidates.has(id) && !available(active, id));
    return [...new Set([...expired, ...needsVerification(active, active.ids)])];
  }

  function needsVerification(person, ids) {
    if (!catalog) return [];
    const base = saved.get(person.key) ?? empty;
    const now = ctx.now();
    return [...ids].filter(id => {
      if (person.manual.has(id) || !person.candidates.has(id) || base.ids.has(id) && (base.enabled || !person.enabled)) return false;
      const account = catalog.get(id);
      const at = account.batchAt ?? account.verifiedAt;
      return !person.valid.has(id) || !at || at > now || now - at >= 60_000;
    });
  }

  function startQueued() {
    if (!queued.size || busy || blocked || signal.aborted) return;
    const ids = new Set();
    for (const person of people) {
      if (!drafts.has(person.key)) continue;
      for (const id of needsVerification(person, person.ids)) {
        if (queued.has(id) && !requested.has(id)) ids.add(id);
      }
    }
    queued.clear();
    if (ids.size) refresh([...ids]);
  }

  function finishBatch() {
    requested.clear();
    if (!full) return;
    full = false;
    for (const person of people) {
      if (!drafts.has(person.key)) continue;
      for (const id of needsVerification(person, person.ids)) if (person.valid.has(id)) queued.add(id);
    }
    if (!queued.size) return;
    lastBatch.textContent = '全部目录 · ' + progress.textContent;
    lastBatch.hidden = false;
    message('部分新增或重新启用的关联距上次核验已满 60 秒，正在重新核验。', false);
  }

  function showPicked() {
    const account = catalog.get(picker.value);
    verifyOne.disabled = busy || blocked || refreshing || !account;
    if (!account) {
      picked.textContent = picker.options.length > 1 ? '账户名未记录时，请按广告户 ID 查找。' : '未找到匹配的广告户';
      return;
    }
    const valid = account.awemes.filter(item => item.valid).length;
    picked.textContent = [accountName(account), account.accountId, verified(account.verifiedAt),
      valid + ' 条有效关联', account.awemes.length - valid + ' 条过期关联'].filter(Boolean).join(' · ');
  }

  function findAccounts(keep) {
    const current = keep ? picker.value : '', q = query(lookup);
    const rows = catalog.has(q) ? [catalog.get(q)] :
      [...catalog.values()].filter(account => text(account.accountId, account.name).includes(q));
    const pages = Math.ceil(rows.length / pageSize);
    lookupPage = Math.max(0, Math.min(lookupPage, pages - 1));
    pager.hidden = pages < 2;
    pageLabel.textContent = '第 ' + (lookupPage + 1) + ' / ' + pages + ' 页';
    previous.disabled = !lookupPage;
    next.disabled = lookupPage + 1 >= pages;
    const visible = rows.slice(lookupPage * pageSize, (lookupPage + 1) * pageSize);
    const options = visible.map(account => new Option(accountName(account) + ' · ' + account.accountId, account.accountId));
    if (rows.length !== 1) options.unshift(new Option('选择广告户（' + rows.length + ' 户）', ''));
    picker.replaceChildren(...options);
    if (visible.some(account => account.accountId === current)) picker.value = current;
    showPicked();
  }

  function showProgress(info) {
    const {pending, running, succeeded, failed, requestedAt} = info;
    refreshing = pending + running > 0;
    progress.hidden = !requestedAt && !refreshing;
    progress.dataset.tone = failed ? 'bad' : '';
    const done = succeeded + failed;
    const detail = (refreshing ? '正在核验' : '核验结束') + ' · 完成 ' + done + ' / ' +
      (done + pending + running) + ' 户 · 成功 ' + succeeded + ' 户 · 失败 ' + failed + ' 户' +
      (refreshing ? ' · 排队 ' + pending + ' 户 · 核验中 ' + running + ' 户' : '') + ' · 发起时间 ' + time(requestedAt);
    if (progress.textContent !== detail) progress.textContent = detail;
  }

  function message(value, bad) {
    status.textContent = value;
    status.dataset.tone = bad ? 'bad' : '';
    status.hidden = !value;
  }

  function visible(person) {
    return (filter === '' || (filter === 'dirty' ? drafts.has(person.key) : person.enabled === (filter === 'on'))) &&
      person.search.includes(query(personSearch));
  }

  function renderPeople() {
    const enabled = people.filter(person => person.enabled).length;
    const groups = [people.length, enabled, people.length - enabled, drafts.size];
    for (const [i, tab] of [...filters.children].entries()) {
      tab.setAttribute('aria-pressed', String(filter === tab.dataset.filter));
      tab.textContent = tabs[i][1] + ' ' + groups[i];
    }
    let size = 0;
    for (const person of people) {
      const {node, check, select, counts, pending} = person.ui;
      node.hidden = !visible(person);
      if (!node.hidden) size++;
      check.checked = person.enabled;
      check.disabled = !person.candidates.size && !person.enabled;
      select.setAttribute('aria-pressed', String(person === active));
      pending.hidden = !drafts.has(person.key);
      const count = person.ids.size;
      const stale = [...person.ids].filter(key => !available(person, key)).length;
      counts.textContent = (person.enabled ? '已选 ' : count ? '保留 ' : '') +
        (person.enabled || count ? count + ' / ' : '') + person.accounts.length + ' 户' + (stale ? ' · ' + stale + ' 待核实' : '');
      counts.dataset.stale = String(!!stale);
    }
    count.textContent = '匹配 ' + size + ' 个';
    list.hidden = !size;
    emptyList.hidden = !!size;
    emptyList.textContent = people.length ? '未找到匹配的抖音号' : catalog ?
      '暂无抖音号，请核验指定户或更新全部目录。' : '暂无抖音号，请核对授权目录后重新加载。';
  }

  function open(person) {
    if (active === person) return;
    active = person;
    search.value = '';
    only = false;
    prompt.hidden = true;
    showAccounts();
    renderPeople();
    renderCurrent();
  }

  function filterPeople() {
    const next = people.find(visible);
    if (active !== next && (!active || !visible(active))) open(next);
    else renderPeople();
    list.scrollTop = 0;
  }

  function revealCurrent() {
    if (!active) return;
    const viewport = list.getBoundingClientRect(), item = active.ui.node.getBoundingClientRect();
    if (item.top < viewport.top || item.bottom > viewport.bottom) {
      list.scrollTop += item.top - viewport.top - list.clientTop;
    }
  }

  function showAccounts() {
    right.hidden = !active;
    accounts = active ? active.accounts.map(account => accountNode(account, active, change, refresh)) : [];
    choices.replaceChildren(...accounts.map(item => item.node));
    choices.scrollTop = 0;
    if (!active) return;
    const heading = row(el('h3', '', active.name));
    if (active.live) heading.append(tag('在播', 'tag-live'));
    title.replaceChildren(heading, el('span', 'muted', '抖音号 ' + active.key));
  }

  function renderCurrent() {
    prompt.hidden = true;
    if (!active) return;
    const {ids, enabled, valid, key} = active;
    const projected = new Map(saved);
    projected.set(key, {enabled, ids, manualAccountIds: active.manual});
    capacity.textContent = roomCapacityText(Array.from(projected.values(), entry =>
      ({enabled: entry.enabled, accountIds: entry.ids, manualAccountIds: entry.manualAccountIds})), roomTiming);
    const savedIds = saved.get(key)?.ids ?? empty.ids;
    const missing = [...ids].filter(id => !available(active, id));
    const needsLink = enabled && !valid.size && [...ids].some(id => active.manual.has(id));
    const invalid = missing.some(id => enabled || !savedIds.has(id));
    const pending = pendingVerification();
    const due = pending.filter(id => valid.has(id)).length;
    const expired = pending.length - due;
    selected.textContent = '已选 ' + ids.size + ' 户 · 其中 ' + (valid.size ? ids.size - missing.length : 0) + ' 户有效';
    unsaved.hidden = !drafts.has(key);
    undo.disabled = unsaved.hidden;
    save.disabled = busy || refreshing || blocked || unsaved.hidden || invalid || needsLink || !!due || enabled && !ids.size;
    clear.disabled = !ids.size && !enabled;
    warning.hidden = !missing.length && !due;
    verifyExpired.hidden = !pending.length;
    remove.hidden = missing.length === expired;
    warning.firstChild.textContent = [expired ? expired + ' 户授权已过期' : '',
      missing.length > expired ? (missing.length - expired) + ' 户未查到关联' : '',
      due ? due + ' 户需在保存前重新核验' : ''].filter(Boolean).join('，') + '。';
    guidance.textContent = refreshing ? '核验完成后请核对并保存。' : invalid || due ? '请先核验或取消勾选，再保存。' :
      needsLink ? '请先核验此抖音号的关联户。' : enabled ? ids.size ? '' : '请至少选择 1 个广告户。' :
      ids.size ? (saved.get(key)?.enabled ? '保存后停采，保留 ' : '未启用，保留 ') + ids.size + ' 户。' :
      savedIds.size ? '保存后清空本号的采集范围。' : '请先勾选此抖音号。';
    renderAccounts();
  }

  function renderAccounts() {
    const q = query(search);
    let size = 0, addable = 0, removable = 0;
    for (const {account, node, check, verify} of accounts) {
      const checked = active.ids.has(account.key);
      node.hidden = only && !checked || !account.search.includes(q);
      check.checked = checked;
      check.disabled = !active.enabled || !account.selectable && !checked;
      if (verify) verify.disabled = busy || blocked || refreshing;
      if (node.hidden) continue;
      size++;
      if (checked) removable++;
      else if (account.selectable) addable++;
    }
    chosen.setAttribute('aria-pressed', String(only));
    all.disabled = !active.enabled || !addable;
    none.disabled = !active.enabled || !removable;
    matches.textContent = '匹配 ' + size + ' 户';
    choices.hidden = !size;
    noAccounts.hidden = !!size;
    noAccounts.textContent = only && !active.ids.size ? '本号尚未选择广告户' : '未找到匹配的广告户';
  }

  function filterAccounts() {
    renderAccounts();
    choices.scrollTop = 0;
  }

  function change(person, added) {
    track(drafts, saved, person);
    const resetFilter = !visible(person);
    if (resetFilter) filter = '';
    if (!blocked && !busy) message('', false);
    if (active !== person) open(person);
    else {
      renderPeople();
      renderCurrent();
    }
    if (resetFilter) revealCurrent();
    if (added) for (const id of needsVerification(person, added)) queued.add(id);
    startQueued();
  }

  function batch(checked) {
    const added = [];
    for (const {account, node, check} of accounts) {
      if (node.hidden || check.disabled || check.checked === checked) continue;
      set(active.ids, account.key, checked);
      if (checked) added.push(account.key);
    }
    change(active, added);
  }

  function revert() {
    const base = saved.get(active.key) ?? empty;
    active.enabled = base.enabled;
    active.ids = new Set(base.ids);
    change(active);
  }

  function requestSave() {
    if (busy || save.disabled) return;
    const ids = needsVerification(active, active.ids);
    if (ids.length) {
      message('正在核验新增或重新启用的关联。请在本批核验完成后 60 秒内再次保存。', false);
      return refresh(ids);
    }
    const request = {action: 'save', version, awemeId: active.key, enabled: active.enabled, accountIds: [...active.ids]};
    const manual = saved.get(active.key)?.manualAccountIds;
    if (manual?.length) request.manualAccountIds = manual.filter(id => active.ids.has(id));
    if (request.accountIds.length || !saved.has(active.key)) return void load(request, false);
    const cancel = button('取消', () => { prompt.hidden = true; save.focus(); }, '');
    const confirm = button('确认清空', () => void load(request, false), 'primary');
    prompt.replaceChildren(row(el('span', '', '确定清空抖音号 ' + active.key + ' 的所有监控户并停采？'), cancel, confirm));
    prompt.hidden = false;
    cancel.focus();
  }

  function updateDirectory(force, reveal) {
    const state = ctx.state;
    const live = new Set(state.rooms.filter(room => room.status === 'LIVING').map(room => room.awemeId));
    const stamp = JSON.stringify([accountStamp, [...live].sort()]);
    if (!force && stamp === fingerprint) return;
    fingerprint = stamp;
    const key = active?.key, leftTop = list.scrollTop, rightTop = choices.scrollTop;
    const focused = document.activeElement;
    const personFocus = people.find(person => person.ui.check === focused || person.ui.select === focused);
    const accountFocus = accounts.find(item => item.check === focused);
    people = directory(state, live, catalog, saved, drafts);
    let enabled = 0, total = 0;
    const monitored = new Set();
    for (const person of people) {
      person.ui = personNode(person, open, change);
      total += person.candidates.size;
      const entry = saved.get(person.key);
      if (!entry?.enabled) continue;
      enabled++;
      if (!person.valid.size) continue;
      for (const accountId of entry.ids) if (available(person, accountId)) monitored.add(accountId);
    }
    totals.replaceChildren(el('span', 'muted', '目录 ' + people.filter(person => person.candidates.size).length +
      ' 个抖音号 · ' + total + ' 条关联'), el('span', '', '已启用 ' + enabled + ' 个抖音号 · ' + monitored.size + ' 个有效监控户'));
    list.replaceChildren(...people.map(person => person.ui.node));
    active = people.find(person => person.key === key && visible(person)) ?? people.find(visible);
    if (active?.key !== key) { search.value = ''; only = false; }
    showAccounts();
    renderPeople();
    renderCurrent();
    list.scrollTop = leftTop;
    if (reveal || active?.key !== key) revealCurrent();
    if (active?.key === key) choices.scrollTop = rightTop;
    if (personFocus) {
      const ui = people.find(person => person.key === personFocus.key)?.ui;
      const target = personFocus.ui.check === focused ? ui?.check : ui?.select;
      target?.focus({preventScroll: true});
    } else if (accountFocus && active?.key === key) {
      accounts.find(item => item.account.key === accountFocus.account.key)?.check.focus({preventScroll: true});
    }
  }

  function syncControls(polling) {
    reload.disabled = busy;
    if (polling && refreshing && !blocked) return;
    refreshAll.disabled = verifyExpired.disabled = busy || blocked || refreshing;
    if (catalog) showPicked();
    renderCurrent();
  }

  function snapshotStamp() {
    return JSON.stringify(ctx.state.accounts.map(({accountId, name, awemes}) => [accountId, name, awemes]));
  }

  async function readCatalog() {
    try {
      return await ctx.request('selection', {action: 'catalog'});
    } catch (error) {
      if (catalog || error.status !== 400) throw error;
      return ctx.request('selection', {action: 'list'});
    }
  }

  async function load(request, automatic) {
    if (busy || signal.aborted) return;
    clearTimeout(timer);
    busy = true;
    const writing = request.action === 'save';
    const polling = request.action === 'status';
    const checking = request.action === 'refresh' || polling;
    panes.inert = !automatic;
    syncControls(polling);
    if (panes.inert) message(writing ? '正在保存…' : '正在读取采集范围…', false);
    if (request.action === 'refresh' && !refreshing) {
      progress.hidden = false;
      progress.dataset.tone = '';
      progress.textContent = '正在提交核验请求…';
    }
    try {
      let data = request.action === 'catalog' ? await readCatalog() : await ctx.request('selection', request);
      signal.throwIfAborted();
      if (checking) {
        showProgress(data.refresh);
        if (refreshing) return;
        data = await readCatalog();
      }
      signal.throwIfAborted();
      if (data.accounts) {
        roomTiming = data.roomTiming;
        catalog = new Map(data.accounts.map(account => [account.accountId, account]));
        lookupPanel.hidden = refreshAll.hidden = false;
        intro.textContent = '新增或重新启用关联户时自动核验，60 秒内的有效结果可复用。逐号保存后生效，时间为北京时间。' + manualHint;
        showProgress(data.refresh);
        findAccounts(true);
      }
      accountStamp = snapshotStamp();
      if (automatic && drafts.size && data.version !== version) {
        blocked = true;
        updateDirectory(true, false);
        message('采集范围版本已变化。请重新加载，核对合并后的选择再保存。', true);
        return;
      }
      saved = new Map(data.entries.map(({awemeId, enabled, accountIds, manualAccountIds = []}) =>
        [awemeId, {enabled, ids: new Set(accountIds), manualAccountIds}]));
      version = data.version;
      if (writing) drafts.delete(request.awemeId);
      blocked = false;
      versionLabel.textContent = '版本 ' + version;
      panes.hidden = false;
      updateDirectory(true, panes.inert);
      const summary = writing ? '已保存抖音号 ' + request.awemeId + '，' +
        (request.enabled ? '已启用 ' + request.accountIds.length + ' 户。' :
          request.accountIds.length ? '已停采，保留 ' + request.accountIds.length + ' 户。' : '已清空并停采。') : '';
      const pending = drafts.size ? drafts.size + ' 个抖音号有未保存的修改，请逐号核对。' : '';
      if (!automatic || checking) message(summary + pending, false);
      if (data.accounts && !refreshing) finishBatch();
      if (writing) ctx.reload();
    } catch (error) {
      if (signal.aborted) return;
      blocked = save.disabled = true;
      if ([401, 403].includes(error.status)) {
        panes.hidden = lookupPanel.hidden = refreshAll.hidden = progress.hidden = lastBatch.hidden = true;
        totals.textContent = versionLabel.textContent = '';
        message(error.message + '。请重新加载并核实授权。', true);
      } else if (checking) {
        progress.hidden = true;
        message('核验进度暂时无法确认，请重新加载核对，避免重复提交。', true);
      } else if (!writing) message('读取采集范围失败，请重新加载。', true);
      else if (error.status === 409 && error.message.includes('正在核验')) {
        blocked = false;
        refreshing = true;
        progress.hidden = true;
        message('中心正在核验新增或重新启用的关联。请在核验完成后再次保存。', false);
      } else if (error.status === 409) message(error.message.includes('版本') ?
        '采集范围版本已变化。请重新加载，核对合并后的选择再保存。' : error.message + '。请重新加载后核对。', true);
      else if (!error.status || error.status >= 500) message('保存结果待核实，请重新加载后核对，避免重复提交。', true);
      else message('保存失败，请重新加载并核对当前抖音号及关联广告户。', true);
    } finally {
      busy = false;
      panes.inert = false;
      if (!signal.aborted) {
        syncControls(polling);
        if (refreshing && !blocked) timer = setTimeout(() => void load({action: 'status'}, true), 2000);
        startQueued();
      }
    }
  }

  personSearch.oninput = filterPeople;
  search.oninput = filterAccounts;
  lookup.oninput = () => { lookupPage = 0; findAccounts(false); };
  picker.onchange = showPicked;
  signal.addEventListener('abort', () => clearTimeout(timer), {once: true});
  ctx.onSnapshot(() => {
    if (busy || panes.hidden || blocked || refreshing) return;
    const next = snapshotStamp();
    if (catalog && next !== accountStamp) return void load({action: 'catalog'}, true);
    accountStamp = next;
    updateDirectory(false, false);
  });
  void load({action: 'catalog'}, false);
}
