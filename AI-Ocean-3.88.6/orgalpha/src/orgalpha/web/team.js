import {registry} from './roster.js';

const {el, line, note, warn, stack, strong, tag, field, button, input, select, table, listing, directory,
  match, join, same, time, parseTime, stamp, id} = registry;
const layers = [
  {label: '查看', ids: 'viewIds', anchors: 'viewAwemeIds', limit: 'maxViewIds'},
  {label: '调控', ids: 'controlIds', anchors: 'controlAwemeIds', limit: 'maxControlIds'},
  {label: '托管', ids: 'managedIds', anchors: 'managedAwemeIds', limit: 'maxControlIds'},
];
const statusText = new Map([['active', '使用中'], ['expired', '已到期'], ['suspended', '已暂停']]);
const actions = new Map([['save', '分配权限'], ['revokeAll', '收回全部权限'], ['suspend', '暂停'], ['resume', '恢复'],
  ['handover', '整班交接'], ['restore', '恢复数据']]);
const sources = new Map([['manual', '手动调控'], ['managed', '托管'], ['safety', '安全止损']]);
const states = new Map([['verified', '已核实'], ['pending', '待核实'], ['failed', '失败'], ['skipped', '未执行'],
  ['granted', '已授权'], ['checking', '核对中'], ['revoked', '已撤回'],
  ['prepared', '已准备'], ['cancelled', '已取消'], ['expired', '已过期'], ['partial', '部分生效']]);
const deadline = at => at === null ? '未设期限' : time(at);
const identity = row => row.name === row.deviceId ? row.deviceId : row.name + ' · ' + row.deviceId;
const liveDevice = (row, now) => row.deviceExpiresAt === null || row.deviceExpiresAt > now;
const subset = (keys, limit) => keys.every(key => limit.has(key));
const policy = '托管 ⊆ 调控 ⊆ 查看。先授予查看，再按需授予调控和托管。收回时从托管逐层取消。';
const approval = '设备换证或数据恢复后须重新分配权限。请逐项核对本次授权。';
const validCount = value => Number.isSafeInteger(value) && value >= 0;
const hiddenText = row => `隐藏户 ${row.hiddenCount} 户，变更后保留 ${row.retainedHiddenCount} 户。`;

function bindingText(bindings) {
  return bindings.map(({role, accountId, awemeId}) =>
    layers.find(item => item.ids === role + 'Ids').label + ' ' + awemeId + ' → ' + accountId).join('\n');
}

function scopeTable(before, after) {
  const rows = layers.map(({label, ids}) => [label, join(before[ids]), join(after[ids]),
    join(after[ids].filter(key => !before[ids].includes(key))), join(before[ids].filter(key => !after[ids].includes(key)))]);
  return table(['权限', '原广告户', '变更后广告户', '新增', '收回'], rows);
}

function operatorDetails(row) {
  return stack(strong(identity(row)), '授权到期 ' + deadline(row.expiresAt),
    ...layers.map(({label, ids}) => label + ' ' + join(row[ids])));
}

function affected(view, devices) {
  const leases = view.data.leases.filter(row => devices.includes(row.deviceId));
  return leases.length ? warn('当前托管 ' + leases.map(row =>
    `设备 ${row.deviceId}，房间 ${row.roomId}，广告户 ${row.accountId}`).join('。')) : note('当前无关联托管。');
}

function permissionPicker(data, operator) {
  const anchors = new Map(data.anchors.map(row => [row.awemeId, row]));
  const owners = new Map();
  for (const row of data.anchors) for (const key of row.accountIds) {
    if (!owners.has(key)) owners.set(key, []);
    owners.get(key).push(row.awemeId);
  }
  const shared = key => owners.get(key)?.length > 1;
  const names = new Map(data.accounts.map(row => [row.accountId, row.name]));
  const accounts = [...new Set([...operator.maxViewIds, ...operator.viewIds])].map(key => ({
    key, name: names.get(key), related: owners.get(key) ?? [], ids: [key], shared: shared(key),
  }));
  const byAnchor = data.anchors.filter(row => row.accountIds.some(key => operator.maxViewIds.includes(key))).map(row => ({
    key: row.awemeId, name: row.name, related: row.accountIds, ids: row.accountIds, shared: row.accountIds.some(shared),
  }));
  const prior = operator.needsApproval ? [] : operator.bindings ?? [];
  const grants = layers.map(({ids, limit}) => ({
    fixed: new Set(operator.needsApproval ? [] : operator[ids]), linked: new Set(), max: new Set(operator[limit]),
    sources: new Map(prior.filter(item => item.role + 'Ids' === ids).map(item => [item.accountId, item.awemeId])),
  }));
  const summary = line();
  const mode = select('授权方式', [['account', '按广告户'], ['anchor', '按主播']]);
  const search = input('search', '筛选授权范围', '');
  search.placeholder = '名称、抖音号或完整户号';
  const selected = select('授权筛选', [['', '全部'], ['shared', '共用户'], ['selected', '已选'], ['clear', '未选']]);
  const bulk = select('批量权限', layers.map(({label, ids}) => [ids, label]));
  const choices = el('div', 'team-choices');
  const all = button('授予筛选结果', () => batch(true), 'table-button');
  const none = button('收回筛选结果', () => batch(false), 'table-button');
  const count = note('');
  const impact = warn('');
  let revokeAll = false;
  const clear = button('收回全部权限', () => {
    revokeAll = true;
    for (const grant of grants) {
      grant.fixed.clear();
      grant.linked.clear();
    }
    render();
  }, 'table-button');
  const linked = () => mode.value === 'anchor';
  const target = grant => linked() ? grant.linked : grant.fixed;
  const expanded = grant => new Set([...grant.fixed, ...[...grant.linked].flatMap(key => anchors.get(key).accountIds)]);
  const layer = () => layers.findIndex(item => item.ids === bulk.value);
  const rows = () => {
    const query = search.value.trim().toLowerCase().replace(/^@/u, '');
    return (linked() ? byAnchor : accounts).filter(row => {
      if (!match(query, row.name, row.key, row.related)) return false;
      if (selected.value === 'shared') return row.shared;
      if (!selected.value) return true;
      return grants.some(grant => target(grant).has(row.key)) === (selected.value === 'selected');
    });
  };
  function reason(row, index, sets) {
    const grant = grants[index];
    const keys = linked() ? row.ids.filter(key => !grant.fixed.has(key)) : row.ids;
    const checked = target(grant).has(row.key);
    if (!linked() && row.related.some(key => grant.linked.has(key))) {
      return '已选关联主播，请先在按主播中取消';
    }
    if (checked && sets[index + 1] && keys.some(key => sets[index + 1].has(key))) return '请先收回' + layers[index + 1].label;
    if (checked) return '';
    if (linked() && keys.some(shared)) return '共用户须先按户单独授权，或仅逐户选择独占户';
    if (!keys.length) return '当前户均已授予';
    if (!subset(keys, grant.max) || keys.some(key => !names.has(key))) return '超出设备上限或目录未核实';
    if (index && !subset(keys, sets[index - 1])) return '请先授予' + layers[index - 1].label;
    return '';
  }
  function batch(add) {
    const index = layer(), sets = grants.map(expanded);
    const values = target(grants[index]);
    for (const row of rows()) {
      if (values.has(row.key) === add || add && row.shared || reason(row, index, sets)) continue;
      if (add) values.add(row.key);
      else values.delete(row.key);
    }
    render();
  }
  function control(row, index, sets) {
    const values = target(grants[index]);
    const label = layers[index].label;
    const check = input('checkbox', label + ' ' + row.key, values.has(row.key));
    const why = reason(row, index, sets);
    check.disabled = !!why;
    const item = el('label', 'control-check', check, label);
    item.title = why;
    check.addEventListener('change', () => {
      if (check.checked) values.add(row.key);
      else values.delete(row.key);
      render();
      const next = [...choices.querySelectorAll('input')].find(node => node.ariaLabel === check.ariaLabel);
      next?.focus({preventScroll: true});
    });
    return item;
  }
  function render() {
    const sets = grants.map(expanded);
    if (sets[0].size) revokeAll = false;
    const index = layer(), values = target(grants[index]);
    const visible = rows();
    const canChange = row => !reason(row, index, sets);
    const addable = visible.filter(row => !row.shared && !values.has(row.key) && canChange(row)).length;
    const removable = visible.filter(row => values.has(row.key) && canChange(row)).length;
    all.disabled = !addable;
    none.disabled = !removable;
    clear.disabled = revokeAll || !sets[0].size && !operator.hiddenCount && !operator.viewIds.length;
    impact.hidden = !revokeAll && !operator.hiddenCount;
    impact.textContent = revokeAll ? `将收回全部权限和主播绑定，含隐藏户 ${operator.hiddenCount} 户。重新勾选将取消全撤。` :
      `有 ${operator.hiddenCount} 户的部分或全部权限当前不可见。请在预检中核对保留数量。`;
    count.textContent = `匹配 ${visible.length} 项，可批量授予 ${addable} 项，收回 ${removable} 项`;
    summary.replaceChildren(...layers.map((item, i) => tag(`${item.label} ${sets[i].size} 户`, 'tag-info')));
    const result = visible.map(row => {
      const related = linked() ? '广告户 ' + join(row.related) : '抖音号 ' + join(row.related);
      const info = stack(strong((row.name ?? '名称未记录') + ' · ' + row.key), note(related));
      if (row.shared) info.append(tag('跨主播共用 · 须逐户授权', 'tag-warn'));
      if (!linked()) {
        const via = [];
        const direct = [];
        for (const [i, grant] of grants.entries()) {
          if (!sets[i].has(row.key)) continue;
          const anchor = grant.fixed.has(row.key) ? grant.sources.get(row.key) : row.related.find(key => grant.linked.has(key));
          if (anchor) via.push(layers[i].label + ' · ' + anchor);
          else direct.push(layers[i].label);
        }
        if (via.length) info.append(note('按主播授权 ' + join(via)));
        if (direct.length) info.append(note('按户授权 ' + join(direct)));
      }
      const why = reason(row, index, sets);
      if (why) info.append(note(layers[index].label + ' · ' + why));
      return el('div', 'team-choice', info, line(...layers.map((_, i) => control(row, i, sets))));
    });
    choices.replaceChildren(...(result.length ? result : [el('p', 'empty', '暂无匹配的授权对象')]));
  }
  function request() {
    const payload = {revokeAll}, expected = {};
    for (const [i, item] of layers.entries()) {
      payload[item.ids] = [...grants[i].fixed];
      if (grants[i].linked.size) payload[item.anchors] = [...grants[i].linked];
      expected[item.ids] = [...expanded(grants[i])];
    }
    const retained = prior.filter(item => payload[item.role + 'Ids'].includes(item.accountId));
    return {payload, expected, retained};
  }
  search.addEventListener('input', render);
  for (const control of [mode, selected, bulk]) control.addEventListener('change', render);
  render();
  return {request, node: stack(note(policy), line(mode, el('label', 'search-field', search), selected, summary),
    note('按主播仅新增当前唯一归属户。已有绑定在按广告户中逐户保留或收回。跨主播共用户须单独勾选，批量授予会跳过共用项。'),
    line(bulk, all, none, clear), impact, count, choices)};
}

function edit(view, row) {
  const name = input('text', '投手名称', row.name);
  const expiry = input('datetime-local', '授权到期时间（北京时间）', row.expiresAt);
  const picker = permissionPicker(view.data, row);
  const error = note('');
  error.dataset.tone = 'bad';
  error.setAttribute('role', 'alert');
  const editor = stack(line(el('h3', '', '分配权限 · ' + row.deviceId), button('返回列表', view.list, 'table-button')),
    el('div', 'registry-fields', field('投手名称', name), field('授权到期时间（北京时间）', expiry)),
    note('到期时间留空沿用设备期限 ' + deadline(row.deviceExpiresAt) + '。'),
    el('details', 'team-limits', el('summary', '', '设备授权上限'), '查看 ' + join(row.maxViewIds),
      note('调控与托管 ' + join(row.maxControlIds))), picker.node, error,
    line(button('预检权限', preflight, 'primary')));
  if (row.needsApproval) editor.prepend(warn(approval));
  function preflight() {
    error.textContent = '';
    const expiresAt = parseTime(expiry);
    if (!name.value.trim() || name.value.trim().length > 64 || /[\p{C}\p{Zl}\p{Zp}]/u.test(name.value)) {
      error.textContent = '请填写 1 至 64 个字符的投手名称。';
      return;
    }
    if (!expiry.validity.valid || expiresAt !== null && (!stamp(expiresAt) || expiresAt <= view.ctx.now() ||
        row.deviceExpiresAt !== null && expiresAt > row.deviceExpiresAt)) {
      error.textContent = '授权到期时间须晚于当前时间，并在设备有效期内。';
      return;
    }
    const {payload, expected, retained} = picker.request();
    const request = {action: 'preflight', deviceId: row.deviceId, version: view.data.version,
      name: name.value.trim(), expiresAt, ...payload};
    view.preflight(request, result => {
      const {operator, missing, ok} = result;
      if (!Array.isArray(missing) || ok !== !missing.length || operator?.deviceId !== row.deviceId ||
          result.revokeAll !== request.revokeAll || result.hiddenCount !== row.hiddenCount ||
          !validCount(result.retainedHiddenCount) || request.revokeAll && result.retainedHiddenCount !== 0 ||
          operator.name !== request.name || operator.expiresAt !== (expiresAt ?? row.deviceExpiresAt) ||
          !layers.every(({ids}) => same(operator[ids], expected[ids]))) {
        error.textContent = '预检结果与所选范围不一致，请刷新列表后重新核对。';
        return;
      }
      const names = row.name === operator.name ? identity(row) : identity(row) + ' → ' + identity(operator);
      const details = [line(strong(names), '到期 ' + deadline(row.expiresAt) + ' → ' + deadline(operator.expiresAt)),
        scopeTable(row, operator), affected(view, [row.deviceId])];
      if (request.revokeAll) details.push(warn('收回全部查看、调控、托管权限和主播绑定，停止原托管。' + hiddenText(result)));
      else if (result.hiddenCount) details.push(warn(hiddenText(result)));
      for (const item of layers) if (payload[item.anchors]?.length) {
        details.push(note(item.label + '按主播授权 ' + join(payload[item.anchors])));
      }
      if (retained.length) details.push(note('保留原主播绑定 ' + bindingText(retained)));
      if (operator.status === 'active' && (row.status === 'suspended' || row.needsApproval)) details.push(warn('本次保存将重新启用此投手。'));
      if (ok) details.push(note('预检通过，关联在播场次未发现权限缺口。'));
      else details.push(warn('以下在播场次存在权限缺口。可返回逐户调整，或确认保留缺口。'),
        table(['房间 ID', '缺少查看', '缺少调控', '缺少托管'],
          missing.map(gap => [gap.roomId, ...layers.map(({ids}) => join(gap[ids]))])));
      const consent = request.revokeAll ? '我已核对投手，确认收回全部权限和主播绑定，包括隐藏户' :
        ok ? '我已核对投手、授权期限和每层广告户全号' : '我已核对全部户号和期限，确认保留所列权限缺口';
      view.confirm('保存权限', details, consent,
        'team', {...request, action: 'save'}, () => view.show(editor));
    });
  }
  view.show(editor);
}

function toggle(view, row) {
  const resume = row.status === 'suspended';
  const label = resume ? '恢复投手' : '暂停投手';
  const impact = resume ? '恢复该设备原授权范围，托管需重新申请。' : '暂停该投手的查看、调控及托管权限，停止原托管。';
  view.confirm(label, [operatorDetails(row), affected(view, [row.deviceId]), warn(impact)],
    '我已核对投手设备和权限范围', 'team',
    {action: resume ? 'resume' : 'suspend', deviceId: row.deviceId, version: view.data.version}, view.list);
}

const editable = row => row.admin === false && !row.needsApproval;
const validOperator = (row, now) => editable(row) && row.status !== 'expired' && liveDevice(row, now) &&
  (row.expiresAt === null || row.expiresAt > now);
const canTransfer = (row, now) => row.status === 'active' && validOperator(row, now);
const gapsFor = (row, target) => layers.map(({label, ids, limit}) =>
  [label, row[ids].filter(key => !target[limit].includes(key))]).filter(([, ids]) => ids.length);
const pendingPageSize = 100;

function pendingRequests(view, pending, handover) {
  return table(['请求号', '广告户', '房间 ID', '操作'], pending.map(({requestId, accountId, roomId}) => {
    const inspect = button('核查这笔请求', () => view.ctx.navigate('safety',
      {roomId, accountId, focusRequestId: requestId, handover}), 'table-button');
    return [requestId, accountId, roomId ?? '未记录', inspect];
  }));
}

function handoverEditor(view, row, toDeviceId) {
  const targets = view.data.operators.filter(op => editable(op) && op.deviceId !== row.deviceId);
  const legacy = view.data.handoverPending === undefined;
  const requests = legacy ? view.data.history.filter(item => item.state === 'pending') : view.data.handoverPending;
  const accounts = new Set(row.controlIds);
  const receiver = select('接收投手', [['', '请选择接收投手'], ...targets.map(op => [op.deviceId, identity(op)])]);
  const result = stack();
  const editor = stack(line(el('h3', '', '整班交接'), button('返回列表', view.list, 'table-button')),
    operatorDetails(row), field('接收投手', receiver), result);
  function update() {
    const target = targets.find(op => op.deviceId === receiver.value);
    result.replaceChildren();
    if (!target) return;
    const devices = [row.deviceId, target.deviceId];
    const gaps = gapsFor(row, target);
    const handover = {deviceId: row.deviceId, toDeviceId: target.deviceId};
    const pending = requests.filter(item => devices.includes(item.deviceId) || accounts.has(item.accountId));
    const errors = [];
    const now = view.ctx.now();
    if (!canTransfer(row, now)) errors.push('转出投手授权已失效，请返回列表重新核对。');
    if (!liveDevice(target, now)) errors.push('接收设备已到期。');
    if (gaps.length) errors.push('超出接收设备上限 ' + gaps.map(([label, ids]) => label + ' ' + join(ids)).join('，'));
    if (pending.length) errors.push('请先核对未决请求，全部处理后才能交接。');
    const end = Math.min(row.expiresAt ?? Infinity, target.deviceExpiresAt ?? Infinity);
    const details = [strong('转出 ' + identity(row) + ' → 接收 ' + identity(target)),
      note('接收方原期限 ' + deadline(target.expiresAt) + '，接收后 ' + deadline(Number.isFinite(end) ? end : null)),
      scopeTable(target, row), affected(view, devices),
      warn('接收方原权限将被本班权限替换并启用。转出方暂停，原托管停止，接收后需重新申请托管。')];
    result.append(...details, ...errors.map(warn));
    if (legacy || pending.length > pendingPageSize) {
      const message = legacy ? '当前中心只提供最近 100 条调控和止损记录，请到风险与接管核查其他未决请求。' :
        `共 ${pending.length} 笔未决请求，此处列出前 ${pendingPageSize} 笔。请到风险与接管继续核查。`;
      result.append(line(warn(message), button('前往风险与接管', () =>
        view.ctx.navigate('safety', {roomId: null, accountId: null, handover}), 'table-button')));
    }
    if (pending.length) result.append(pendingRequests(view, pending.slice(0, pendingPageSize), handover));
    if (errors.length) return;
    const confirm = () => view.confirm('整班交接', details.map(node => node.cloneNode(true)),
      '我已核对双方设备全号、替换范围及托管停止影响', 'team',
      {action: 'handover', version: view.data.version, ...handover},
      () => view.show(editor));
    result.append(button('预览交接', confirm, 'primary'));
  }
  receiver.addEventListener('change', update);
  if (toDeviceId) {
    receiver.value = toDeviceId;
    update();
  }
  return editor;
}

function resumeHandover(view, {deviceId, toDeviceId}) {
  const {operators} = view.data;
  const source = operators.find(row => row.deviceId === deviceId);
  const target = operators.find(row => row.deviceId === toDeviceId);
  const now = view.ctx.now();
  if (!source || !target || source === target || !canTransfer(source, now) ||
      !validOperator(target, now) || gapsFor(source, target).length) {
    return [warn('交接双方的设备或权限已变化，请重新选择投手。'), ...teamList(view)];
  }
  return [handoverEditor(view, source, toDeviceId)];
}

function operators(view) {
  const {data} = view;
  return {name: '投手', rows: data.operators, hint: '投手名称、设备 ID 或完整户号',
    filters: [['使用中', row => row.status === 'active'], ['待重新分配', row => row.needsApproval], ['7 日内到期', row => row.expiring],
      ['已到期', row => row.status === 'expired'], ['已暂停', row => row.status === 'suspended']],
    matches: (row, q) => match(q, row.name, row.deviceId, row.viewIds, row.controlIds, row.managedIds),
    columns: ['投手 / 设备 ID', '状态与授权期限', '查看 / 手动调控 / 托管', '设备上限', '操作'],
    render(row) {
      const managedOnly = row.admin && row.managedOnly === true;
      const title = stack(strong(row.name));
      if (row.name !== row.deviceId) title.append(note(row.deviceId));
      if (row.admin) title.append(tag(managedOnly ? '管理员 · 仅限按场托管' : '管理员', 'tag-info'));
      const state = stack(tag(statusText.get(row.status), row.status === 'active' ? 'tag-live' : 'tag-warn'), deadline(row.expiresAt));
      if (row.expiring) state.append(tag('7 日内到期', 'tag-warn'));
      if (row.needsApproval) state.append(warn(approval));
      const permissions = managedOnly ? [['查看', row.viewIds], ['手动调控', []], ['按场托管', row.managedIds]] :
        layers.map(({label, ids}) => [label, row[ids]]);
      const rights = el('details', 'team-limits', el('summary', '', permissions.map(([, ids]) => ids.length).join(' / ') + ' 户'),
        ...permissions.map(([label, ids]) => note(label + ' ' + join(ids))));
      if (row.bindings?.length) rights.append(note('按主播授权 ' + bindingText(row.bindings)));
      if (row.hiddenCount) rights.append(note(`另有 ${row.hiddenCount} 户的部分或全部权限当前不可见。`));
      const limits = stack(`查看 ${row.maxViewIds.length} 户，${managedOnly ? '按场托管' : '调控'} ${row.maxControlIds.length} 户`,
        note(deadline(row.deviceExpiresAt)));
      const tools = line();
      if (row.admin !== false) tools.append('管理员配置');
      else if (!liveDevice(row, data.asOf)) tools.append('设备已到期');
      else {
        if (row.hiddenCount === undefined) tools.append(note('当前中心无法核对隐藏户，请更新中心后再分配权限。'));
        else tools.append(button(row.needsApproval ? '重新分配' : '分配权限', () => edit(view, row), 'table-button'));
        if (!row.needsApproval && row.status !== 'expired') {
          tools.append(button(row.status === 'suspended' ? '恢复' : '暂停', () => toggle(view, row), 'table-button'));
          if (row.status === 'active') tools.append(button('整班交接', () => view.show(handoverEditor(view, row, '')), 'table-button'));
        }
      }
      return [title, state, rights, limits, tools];
    }};
}

function teamList(view) {
  const {data} = view;
  const names = new Map(data.operators.map(row => [row.deviceId, identity(row)]));
  const title = key => names.get(key) ?? key ?? '未记录';
  const audit = {name: '权限审计', rows: data.audit, hint: '投手、设备 ID 或操作',
    filters: [...actions].map(([key, label]) => [label, row => row.action === key]),
    matches: (row, q) => match(q, title(row.actorId), title(row.deviceId), title(row.toDeviceId), actions.get(row.action), row.version),
    columns: ['版本', '时间（北京）', '操作人', '操作', '投手', '接收投手'],
    render: row => [row.version, time(row.at), title(row.actorId),
      row.hiddenCount || row.action === 'revokeAll' ? stack(actions.get(row.action), note(hiddenText(row))) : actions.get(row.action), title(row.deviceId),
      row.toDeviceId ? title(row.toDeviceId) : '无']};
  if (view.ctx.page === 'teamAudit') return listing(view, [audit], []);
  const leases = {name: '当前托管', rows: data.leases, hint: '投手、房间 ID 或完整户号', filters: [],
    matches: (row, q) => match(q, title(row.deviceId), row.accountId, row.roomId),
    columns: ['投手', '广告户', '房间 ID', '托管截止（北京）'],
    render: row => [title(row.deviceId), row.accountId, row.roomId, time(row.leaseUntil)]};
  const history = {name: '调控历史', rows: data.history, hint: '投手、户号、房间 ID 或请求号',
    filters: [['待核实', row => row.state === 'pending'], ['已核实', row => row.state === 'verified']],
    matches: (row, q) => match(q, title(row.deviceId), row.accountId, row.roomId, row.requestId),
    columns: ['时间（北京）', '投手', '广告户 / 房间 ID', '操作来源', '请求号', '状态'],
    render: row => [time(row.createdAt), title(row.deviceId), stack(row.accountId, note(row.roomId ?? '未记录')),
      sources.get(row.source) ?? '其他', row.requestId, states.get(row.state) ?? '待核对']};
  return [line(strong('普通投手权限 · 托管 ⊆ 调控 ⊆ 查看'), '7 日内到期 ' + data.operators.filter(row => row.expiring).length + ' 人',
    '已暂停 ' + data.operators.filter(row => row.status === 'suspended').length + ' 人'),
  ...listing(view, [operators(view), leases, history, audit], [])];
}

function validate(data, ctx) {
  const allowed = new Set(ctx.overview.operator.viewIds);
  const visible = row => allowed.has(row?.accountId) && (row.company === undefined || row.company === 'orgalpha');
  if (![data.accounts, data.leases, data.history, data.handoverPending ?? []].every(rows => Array.isArray(rows) && rows.every(visible)) ||
      !data.anchors.every(row => subset(row.accountIds, allowed)) ||
      !data.operators.every(row => typeof row.admin === 'boolean' && statusText.has(row.status) &&
        (row.hiddenCount === undefined || validCount(row.hiddenCount)) &&
        layers.every(({ids, limit}) => row[ids].every(id) && subset(row[ids], new Set(row[limit]))) &&
        subset(row.controlIds, new Set(row.viewIds)) && subset(row.managedIds, new Set(row.controlIds)))) {
    throw new Error('投手或设备授权范围已变化，请刷新。');
  }
  const operators = data.operators.toSorted((a, b) => {
    if (a.admin !== b.admin) return a.admin ? -1 : 1;
    if (a.deviceId === b.deviceId) return 0;
    return a.deviceId < b.deviceId ? -1 : 1;
  });
  return {...data, operators};
}

export function mount(root, ctx) {
  const audit = ctx.page === 'teamAudit';
  let handover = audit ? null : ctx.handover;
  return directory(root, ctx, audit ? '权限审计' : '投手与权限', 'team', view => {
    if (!handover) return teamList(view);
    const selection = handover;
    handover = null;
    return resumeHandover(view, selection);
  }, validate);
}
