import {separateSpend} from './desk.js';
import {orderReading} from './insights.js';

const zone = {timeZone: 'Asia/Shanghai'};
const date = new Intl.DateTimeFormat('sv-SE', {...zone, year: 'numeric', month: '2-digit', day: '2-digit'});
const clock = new Intl.DateTimeFormat('zh-CN', {...zone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'});
const integer = new Intl.NumberFormat('zh-CN');
const positive = value => Number.isSafeInteger(value) && value > 0;
const controlAmount = value => positive(value) && value / 100 < 2 ** 46;
const validId = value => typeof value === 'string' && /^[1-9]\d{0,31}$/u.test(value);
const platformId = value => validId(value) && BigInt(value) <= 9223372036854775807n;
const recorded = value => typeof value === 'string' && value.length > 0;
const validBlock = row => typeof row?.eventId === 'string' && /^[a-f0-9]{32}$/u.test(row.eventId) && positive(row.version);
const rows = value => Array.isArray(value) ? value : [];
const timestamp = at => positive(at) && at <= 8.64e15 ? date.format(at) + ' ' + clock.format(at) : '未记录';
const minutes = value => positive(value) ? value + ' 分钟' : '未设置';
const switchName = value => value === true ? '开启' : value === false ? '暂停' : '未核实';
const editions = new Map([['standard', '智擎项目'], ['marketing', '标准版单元'], ['task', '定向溢价任务']]);
const actions = new Map([
  ['creation', '模板新建'], ['reviewCreation', '复核新建记录'],
  ['startRoom', '启动整场托管'], ['stopRoom', '停止整场托管'],
  ['configure', '设置风险上限'], ['takeover', '强制接管'], ['resume', '解除接管'], ['emergency', '紧急停止'],
  ['grant', '授权止损'], ['revoke', '撤回止损'], ['inspect', '独立核查'], ['resolve', '结案'],
  ['followGrowth', '托管增长后延续止损'],
  ['capacity', '暂停核验容量不足'],
  ['trial', '授权单条试投'], ['stopTrial', '终止试投并暂停'],
  ['trialState', '更新试投状态'], ['stopTrialRequested', '申请终止试投'],
  ['inspectFailed', '独立核查失败'], ['pause', '发出暂停请求'], ['claimManaged', '托管授权'],
  ['conflict', '核查结果变化'], ['pendingHandover', '托管请求待核实'],
  ['endedCheck', '下播核查'], ['riskCheck', '风险核查'], ['roomLimit', '本场消耗超限'], ['accountLimit', '本户消耗超限'],
  ['noOrder', '无新增归因付费告警'], ['cost', '广告归因付费成本超限'], ['stopLoss', '触发止损'], ['modelFault', '模型故障'],
  ['stale', '数据异常'], ['manual', '人工操作'], ['heartbeat', '托管中断'], ['restart', '服务重启'],
]);
const statuses = new Map([
  ['active', '生效中'], ['expired', '已到期'], ['revoked', '已撤回'], ['pending', '提交结果待核实'],
  ['verified', '已核实目标值'], ['skipped', '原值未变'], ['partial', '部分生效'], ['failed', '失败'],
  ['projectOnly', '仅建父项目，已结案'],
  ['blocked', '已停止后续自动操作'], ['armed', '已授权，等待触发'], ['checking', '正在核查暂停条件'],
  ['takeover', '人工接管'], ['emergency', '已紧急停止'], ['stopped', '已停止'], ['ended', '已下播'],
]);
const limits = [
  ['roomLimitFen', '本场消耗上限'], ['accountLimitFen', '本场本户消耗上限'],
  ['maxCostFen', '广告归因付费成本上限'], ['noOrderSpendFen', '无新增归因付费消耗上限'],
  ['noOrderMinutes', '无新增归因付费的连续消耗时长上限'], ['durationMinutes', '有效时长'],
];

function money(value) {
  if (!Number.isSafeInteger(value) || value < 0) return '未记录';
  const fen = BigInt(value);
  return '¥' + integer.format(fen / 100n) + '.' + String(fen % 100n).padStart(2, '0');
}

function element(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

function button(label, style, run) {
  const node = element('button', 'button ' + style, label);
  node.type = 'button';
  node.addEventListener('click', () => {
    if (node.isConnected && !node.disabled) run(node);
  });
  return node;
}

function facts(entries) {
  return element('dl', 'safety-facts', ...entries.map(([label, value]) =>
    element('div', '', element('dt', '', label), element('dd', '', value ?? '未记录'))));
}

function section(title, ...children) {
  const node = element('section', 'safety-section', element('h3', '', title), ...children);
  node.setAttribute('aria-label', title);
  return node;
}

function field(name, label, initial) {
  const input = element('input', '');
  input.type = 'text';
  input.autocomplete = 'off';
  input.name = name;
  input.maxLength = name === 'reason' ? 160 : name === 'officialRecord' ? 128 : 20;
  input.value = initial;
  if (name !== 'reason' && name !== 'officialRecord') input.inputMode = name.endsWith('Fen') ? 'decimal' : 'numeric';
  return element('label', 'safety-field', label, input);
}

function readField(form, name, label) {
  const input = form.elements.namedItem(name);
  const text = input.value.trim();
  if (['noOrderSpendFen', 'leadFen'].includes(name) && !text) return undefined;
  function invalid(message) {
    input.focus();
    throw new Error(message);
  }
  if (name === 'reason') {
    if (!text || text.length > 160 || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text)) {
      invalid('请填写 1 至 160 个字符的操作原因。');
    }
    return text;
  }
  if (name.endsWith('Minutes')) {
    const value = Number(text);
    if (!/^\d+$/u.test(text) || !positive(value) || value > 120) invalid(label + '须为 1 至 120 分钟的整数。');
    return value;
  }
  const match = /^(\d{1,14})(?:\.(\d{1,2}))?$/u.exec(text);
  const fen = match && Number(match[1] + (match[2] ?? '').padEnd(2, '0'));
  if (name === 'leadFen' && fen === 0) return undefined;
  if (name === 'leadFen' && !positive(fen)) invalid('暂停提前量须为非负金额，最多两位小数。');
  if (name === 'limitFen' && positive(fen) && !controlAmount(fen)) invalid(label + '超出可精确核实的金额范围。');
  if (!positive(fen)) invalid(label + '须大于零，金额以元为单位，最多两位小数。');
  return fen;
}

function scopeOf(data, ctx) {
  const permissions = data?.permissions;
  if (!positive(data?.asOf) || !permissions ||
      !['pending', 'alerts', 'policies', 'grants', 'audit'].every(key => Array.isArray(data[key]))) {
    throw new Error('安全状态缺失。');
  }
  const op = ctx.overview?.operator;
  const available = (ids, id) => ids === undefined || rows(ids).includes(id);
  const accounts = new Map(rows(ctx.state?.accounts).filter(row => validId(row?.accountId) &&
    available(op?.viewIds, row.accountId) && available(permissions.accountIds, row.accountId)).map(row => [row.accountId, row]));
  const allowed = key => new Set(rows(permissions[key]).filter(id => accounts.has(id)));
  const admin = ctx.overview?.admin === true ? allowed('adminAccountIds') : new Set();
  const control = new Set([...allowed('controlAccountIds')].filter(id =>
    available(op?.controlIds, id) && available(ctx.state?.controlAccountIds, id)));
  const managed = allowed('managedAccountIds');
  const managedOnly = ctx.state?.health?.managedOnly === true || permissions.managedOnly === true;
  const stopLoss = managedOnly ? new Set() : allowed('stopLossAccountIds');
  const trialIds = allowed('trialAccountIds');
  const {coldTrial} = permissions;
  const emergency = admin.size > 0 && admin.size === permissions.adminAccountIds.length;
  const own = row => row.deviceId === undefined || row.deviceId === (op?.deviceId ?? permissions.operatorId);
  const canManage = id => managed.has(id) && control.has(id) && available(op?.managedIds, id);
  const canGrant = id => permissions.stopLossEnabled === true && stopLoss.has(id) && canManage(id) && platformId(id);
  const canTrial = id => canGrant(id) && permissions.trialEnabled === true && trialIds.has(id) && Array.isArray(data.trials) &&
    controlAmount(coldTrial?.maxBudgetFen) && positive(coldTrial.maxDurationMinutes) &&
    coldTrial.maxDurationMinutes >= 2 && coldTrial.maxDurationMinutes <= 120;
  const scoped = row => validId(row?.roomId) && accounts.has(row.accountId);
  const policies = data.policies.filter(row => scoped(row) &&
    (admin.has(row.accountId) || own(row) && canManage(row.accountId)));
  const visible = row => scoped(row) && (admin.has(row.accountId) || own(row) && control.has(row.accountId));
  const grants = data.grants.filter(visible);
  const trials = rows(data.trials).filter(visible);
  const pending = data.pending.filter(row => scoped(row) && admin.has(row.accountId) && validId(row.requestId));
  const alerts = data.alerts.filter(row => accounts.has(row?.accountId));
  const audit = data.audit.filter(row => admin.has(row?.accountId));
  return {admin, emergency, accounts, own, canGrant, canManage, canTrial, coldTrial, trials, policies, grants,
    pending, alerts, audit, asOf: data.asOf, expiresAt: permissions.expiresAt, requiresPolicy: permissions.requiresPolicy === true,
    strictBudget: permissions.strictBudget === true};
}

export function canStopAll(data, ctx) {
  return !!data && scopeOf(data, ctx).emergency;
}

export function safetyTasks(data, ctx) {
  if (!data) return [];
  const scope = scopeOf(data, ctx);
  const tasks = new Map();
  function add(row, title, detail, critical, deviceId) {
    const {accountId, roomId = null, requestId = null} = row;
    const key = requestId ?? accountId + '/' + row.code;
    if (tasks.has(key)) return;
    tasks.set(key, {accountId, roomId, requestId, title, detail, at: row.at ?? row.sentAt, critical, deviceId});
  }
  for (const row of scope.pending) {
    if (row.canResolveManually) {
      add(row, '调控请求待人工核销', '请核对原号对应的平台最终记录，现值相同也不能确认来源。', true, row.deviceId);
      continue;
    }
    add(row, row.canClose ? '调控请求待结案' : '调控请求待核实',
      row.canClose ? '已有核查结果，请核对后结案。' : '按原请求独立核查，勿重复提交。', true, row.deviceId);
  }
  for (const row of scope.alerts) {
    if (row.roomId != null && !validId(row.roomId) || row.requestId != null && !validId(row.requestId)) continue;
    if (row.code === 'pending') {
      if (!validId(row.roomId) || !validId(row.requestId)) continue;
      if (row.creation === true) {
        const enabled = row.enabled === true;
        add(row, enabled ? '新广告异常开启' : '新广告待复核',
          enabled ? '立即人工核查并暂停，勿重复提交。' : '按原请求复核新广告的完整 ID 和开关。', enabled);
      } else {
        add(row, '调控请求待核实', '按原请求复核调控历史，勿重复提交。', true);
      }
      continue;
    }
    if (row.code === 'capacity' || row.detail === 'capacity') {
      add(row, actions.get('capacity'), row.message, true);
      continue;
    }
    const enabled = rows(row.objects).some(item => item?.status === 'enabled');
    const title = statuses.get(row.code) ?? actions.get(row.code) ?? '风险告警';
    add(row, title, ['protected', 'deferred'].includes(row.detail) ? row.message :
      enabled ? '广告仍开启，请立即人工核查并暂停。' : '后续自动操作已停止，请核查平台广告开关。',
      enabled || row.detail === 'deferred' || row.code === 'emergency' || row.code === 'pendingHandover');
  }
  for (const grant of scope.grants) {
    if (grant.status !== 'armed' || !positive(grant.triggerUntil) || grant.triggerUntil - scope.asOf > 30_000) continue;
    add({...grant, code: 'trigger', at: grant.triggerUntil}, grantState(grant, scope.asOf),
      objectLabel(grant) + '，暂停未核实，请立即检查平台开关。', true, grant.deviceId);
  }
  return [...tasks.values()];
}

const identity = ({accountId, roomId}) => [['广告户 ID', accountId], ['房间 ID', roomId]];
const record = ({accountId, roomId}) => '广告户 ' + accountId + (roomId ? ' · 房间 ' + roomId : '');
const same = (a, b) => a.accountId === b.accountId && a.roomId === b.roomId;

function values(value) {
  if (!value) return '未记录';
  const parts = ['开关' + switchName(value.enabled)];
  if (typeof value.parentEnabled === 'boolean') parts.push('父项目' + switchName(value.parentEnabled));
  if (Number.isFinite(value.rate)) parts.push('溢价 ' + value.rate + '%');
  if (value.budgetMode === 'BUDGET_MODE_INFINITE') parts.push('不限预算');
  else if (value.budgetFen != null) parts.push('预算 ' + money(value.budgetFen));
  if (value.parentBudgetFen != null) parts.push('父项目预算 ' + money(value.parentBudgetFen));
  if (value.bidFen != null) parts.push('出价 ' + money(value.bidFen));
  if (value.parentBidFen != null) parts.push('项目基价 ' + money(value.parentBidFen));
  return parts.join(' · ');
}

function objectFacts({edition, id, projectId}) {
  const items = [[(editions.get(edition) ?? '对象') + ' ID', id]];
  if (edition !== 'standard') items.push(['父项目 ID', projectId]);
  return items;
}

function targetValue(target) {
  if (target?.rate != null) return '溢价 ' + target.rate + '%';
  if (target?.budgetFen != null) return '预算 ' + money(target.budgetFen);
  if (target?.bidFen != null) return '出价 ' + money(target.bidFen);
  return switchName(target?.enabled);
}

function pendingFacts(row) {
  const {target, before} = row;
  const items = [...identity(row), ['请求号', row.requestId], ['提交设备', row.deviceId],
    ...objectFacts({...target, projectId: before?.projectId ?? target?.projectId}),
    ['原值', values(before)], ['目标值', targetValue(target)],
    ['提交时间', timestamp(row.sentAt)], ['最早核查时间', timestamp(row.reviewAfter)],
    ['核查现值', values(row.observed)], ['核查时间', timestamp(row.observedAt)]];
  if (row.reviewId) items.push(['核查编号', row.reviewId]);
  if (row.step) items.push(['当前步骤', row.step + ' / ' + rows(row.layers).length]);
  if (row.permitAt) items.push(['网关发送许可', timestamp(row.permitAt)],
    ['请求体交付系统', row.transportAt ? timestamp(row.transportAt) : '未取得交付证据，仍可能已发出']);
  if (row.officialRequestId) items.push(['平台请求号', row.officialRequestId]);
  if (row.historical) {
    const prior = new Set(rows(row.historical.value?.related).map(([id]) => id));
    const added = rows(row.observed?.related).filter(([id]) => !prior.has(id));
    items.push(['历史核实值', values(row.historical.value)], ['历史核实时间', timestamp(row.historical.observedAt)],
      ['新增关联对象', added.map(([id, on]) => id + ' ' + switchName(on)).join('、')]);
  }
  if (row.observed) {
    let outcome = statuses.get(row.outcome);
    if (row.outcome === 'skipped' && row.gatewayState === 'cancelled') outcome = '网关已取消原请求';
    if (row.outcome === 'skipped' && row.gatewayState === 'rejected') outcome = '网关已拒绝原请求';
    if (row.gatewayState === 'resolved') outcome = '网关已有人工核销记录，请确认结案';
    if (row.canResolveManually) outcome = row.gatewayState === 'accepted'
      ? '平台已受理，实际执行结果待核查' : '未确认平台执行结果，不能仅凭当前值判断来源';
    items.push(['核查结果', outcome ?? '现值待核对，请重新独立核查']);
  }
  return items;
}

function limitText(key, value) {
  if (value == null) return '未设置';
  if (key === 'maxCostFen') return money(value) + '/次';
  return key.endsWith('Fen') ? money(value) : minutes(value);
}

function roomLimits({effectiveRoomLimitFen, roomLimitFen}) {
  const items = [];
  if (effectiveRoomLimitFen !== roomLimitFen) items.push(['本户设置的全场上限', money(roomLimitFen)]);
  items.push(['本场实际执行上限', money(effectiveRoomLimitFen)]);
  return items;
}

function knownCommitment(commitment) {
  return commitment?.complete === true && typeof commitment.risk === 'boolean' &&
    Number.isSafeInteger(commitment.remainingFen) && commitment.remainingFen >= 0;
}

function commitmentFacts({commitment}) {
  const known = knownCommitment(commitment);
  const risk = !known ? '预算或消耗未核实，剩余风险未知' :
    commitment.risk ? '已开启广告可能超过剩余额度' : '当前剩余预算未超限';
  return [['本场本户已开启广告剩余预算', known ? money(commitment.remainingFen) : '待核实'],
    ['预算承诺风险', element('span', known && !commitment.risk ? '' : 'safety-caution', risk)]];
}

function noOrderFacts({noOrderThrough, noOrderSince, lastConversionAt, noOrderAccruedFen}) {
  if (!positive(noOrderThrough)) return [];
  function elapsed(since, missing) {
    if (!positive(since) || since > noOrderThrough) return missing;
    const seconds = Math.floor((noOrderThrough - since) / 1000);
    return Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒';
  }
  return [['核算截止时间', timestamp(noOrderThrough)], ['距上次确认新增' + conversion, elapsed(lastConversionAt, '暂无新增记录')],
    ['未新增' + conversion + '的连续消耗时长', elapsed(noOrderSince, '未计时')],
    ['未新增' + conversion + '的累计消耗', money(noOrderAccruedFen)]];
}

function policyFacts(policy) {
  return [['本场累计消耗', money(policy.roomSpendFen)], ['本场本户消耗', money(policy.accountSpendFen)], ...roomLimits(policy),
    ...commitmentFacts(policy), ...noOrderFacts(policy),
    ...limits.slice(1).map(([key, label]) => [label, limitText(key, policy[key])]),
    ['设置时间', timestamp(policy.createdAt)], ['到期时间', timestamp(policy.expiresAt)]];
}

function objectLabel(row) {
  return (editions.get(row.edition) ?? '对象') + ' ' + row.id;
}

function grantFacts(row) {
  const leadFen = row.leadFen ?? 0;
  const items = [...identity(row), ...objectFacts(row), ['授权方向', '开启 → 仅暂停'], ['原平台预算', money(row.budgetFen)]];
  if (controlAmount(row.currentBudgetFen) && row.currentBudgetFen !== row.budgetFen) {
    items.push(['最近核实预算', money(row.currentBudgetFen)]);
  }
  items.push(['本场本户止损金额', money(row.limitFen)],
    ['暂停提前量', money(leadFen)], ['实际触发金额', money(row.thresholdFen ?? row.limitFen - leadFen)],
    ['申请时长', minutes(row.durationMinutes)]);
  if (row.grantId) items.push(['授权编号', row.grantId], ['授权时间', timestamp(row.createdAt)],
    ['完整核验窗口截止', timestamp(row.fullWindowUntil)], ['最晚可触发时间', timestamp(row.triggerUntil)],
    ['授权失效时间', timestamp(row.expiresAt)], ['请求号', row.requestId]);
  if (positive(row.observedAt)) items.push(['回读时间', timestamp(row.observedAt)]);
  return items;
}

const existingAds = '平台已开启的广告仍可按原预算和出价继续消耗。请投手核查智擎项目、标准版单元和定向溢价任务，按需暂停。';
const stopWriting = '授权失效只停止后续写入，不会自动暂停平台广告。请人工核查开关，按需暂停。';
const impacts = new Map([
  ['emergency', '停止本管理员全部管理户的后续自动操作，包括独立止损和试投暂停。保留已发出的未决请求。紧急停止不会暂停平台广告。' + existingAds],
  ['takeover', '停止本场本户的后续自动操作，包括独立止损和试投暂停。已提交的请求仍须按原请求号核查。' + existingAds],
  ['resume', '解除接管后须重新设置本场风险上限。原托管、止损和试投授权不会恢复。'],
  ['inspect', '按原请求核对网关回执并独立读取平台现值。网关查无记录时，将阻止该步骤迟到提交。核实后须另行结案。'],
  ['resolve', '中心将再次核对现值，一致后按核查结果结案并解除未决锁。结案不会重发原操作或回滚平台现值。'],
  ['configure', '同一场次按各户有效设置中最低的本场消耗上限执行。达到上限后停止后续托管操作，平台预算保持原值。独立止损和单条试投需另行授权。'],
  ['revoke', '撤回后停止使用本次暂停授权。撤回不改变广告已生效的开关、出价或预算，已暂停的广告不会自动开启。'],
  ['stopTrial', '尚未发出的开启请求将取消。广告已开启时，中心按原授权请求暂停这一条广告，并独立回读平台开关。授权到期或撤销后停止写入。若未核实暂停，请立即人工核查。'],
]);

function reviewPane(node, cancel, submit, now, {action, summary, impact, fields, read, consentText}) {
  const title = actions.get(action);
  const form = element('form', 'safety-form', ...fields);
  const error = element('p', 'safety-error');
  error.setAttribute('role', 'alert');
  const review = element('div', 'safety-review');
  const back = button('取消', '', cancel);
  const prepare = element('button', 'button primary', '核对提交内容');
  prepare.type = 'submit';
  if (fields.length) form.append(element('div', 'safety-buttons', prepare));
  const heading = element('h3', '', title);
  heading.tabIndex = -1;
  node.replaceChildren(element('div', 'safety-bar', heading, back), facts(summary),
    element('p', 'safety-warning', impact), form, error, review);
  heading.focus();
  function reset() {
    review.replaceChildren();
    error.textContent = '';
  }
  function preview() {
    reset();
    try {
      const {request, details, expiresAt} = read(form, now());
      const consent = element('input', '');
      consent.type = 'checkbox';
      consent.autocomplete = 'off';
      const confirm = button('确认' + title, action === 'emergency' ? 'safety-danger' : 'primary', () => {
        if (!consent.checked) return;
        if (expiresAt && expiresAt <= now()) {
          reset();
          error.textContent = '核查记录或操作依据已过期，请取消并重新读取安全状态。';
          return;
        }
        submit(request);
      });
      confirm.disabled = true;
      consent.addEventListener('change', () => { confirm.disabled = !consent.checked; });
      if (details.length) review.append(element('strong', '', '本次提交内容'), facts(details));
      review.append(element('label', 'safety-consent', consent, consentText ?? '我已逐项核对操作范围、内容和影响。'),
        element('div', 'safety-buttons', confirm, button('取消操作', '', cancel)));
      if (fields.length) {
        review.tabIndex = -1;
        review.focus();
      }
    } catch (cause) {
      error.textContent = cause.message;
    }
  }
  form.addEventListener('input', reset);
  form.addEventListener('change', reset);
  form.addEventListener('submit', event => {
    event.preventDefault();
    preview();
  });
  if (!fields.length) preview();
}

function configuration(selection, policy, spend) {
  const fields = limits.map(([key, label]) => {
    const unit = key === 'maxCostFen' ? '元/次' : key.endsWith('Fen') ? '元' : '分钟，1 至 120';
    const current = policy?.[key];
    const value = !positive(current) ? '' : key.endsWith('Fen') ? money(current).replace(/[¥,]/gu, '') : String(current);
    return field(key, label + '（' + unit + (key === 'noOrderSpendFen' ? '，选填' : '') + '）', value);
  });
  const summary = [...identity(selection), ...spend];
  if (policy) summary.push(...roomLimits(policy), ['原到期时间', timestamp(policy.expiresAt)]);
  const impact = impacts.get('configure') + '连续消耗只计相邻读数间消耗增长的时段。首次采样不追溯，消耗持平或采样间隔达到 2 分钟时重新计时。' +
    '未新增' + conversion + '的累计消耗单独判断，确认新增后重新累计。';
  return {action: 'configure', summary, impact, fields, read(form) {
    const request = {action: 'configure', ...selection};
    const details = [];
    for (const [key, label] of limits) {
      const value = readField(form, key, label);
      if (value !== undefined) request[key] = value;
      details.push([label, limitText(key, policy?.[key]) + ' → ' + limitText(key, value)]);
    }
    return {request, details};
  }};
}

const terminal = new Set(['DELETED', 'TERMINAL', 'FINISH', 'PROJECT_STATUS_DELETE', 'PROJECT_STATUS_DONE',
  'PROMOTION_STATUS_DELETED', 'ADJUST_DELETED', 'ADJUST_TERMINATED', 'PROJECT_DELETED', 'PROJECT_TERMINATED', 'PROJECT_COMPLETED']);

function trialCandidate(edition, row, parent, tasks) {
  const unspent = item => Number.isSafeInteger(item.spendFen) && item.spendFen >= 0 && item.spendFen < item.budgetFen;
  if (!Number.isSafeInteger(row.paid) || row.paid < 0 || !unspent(row) || !unspent(parent) ||
      [row.status, row.parentStatus, parent.status].some(status => terminal.has(status))) return false;
  if (edition !== 'standard') return true;
  return Array.isArray(tasks) && !tasks.some(task => task?.projectId === row.id && (task.enabled !== false ||
    task.awemeId != null && task.awemeId !== row.awemeId || !terminal.has(task.status) && !knownTask(task)));
}

function objectOptions(account, room, trial, strictBudget) {
  const detail = account.detail;
  if (detail?.partial !== false || detail.truncated || account.detailPartial || account.detailOmitted || account.stale ||
      !positive(account.detailAt) || account.detailAt < room.startedAt) return [];
  const options = [];
  const enabled = !trial;
  const belongs = row => row && (row.company == null || row.company === 'orgalpha') &&
    (row.accountId == null || row.accountId === account.accountId);
  if (!belongs(detail)) return options;
  function byId(ads) {
    const unique = new Map();
    for (const row of rows(ads)) if (row) unique.set(row.id, unique.has(row.id) ? null : row);
    return unique;
  }
  const projects = byId(detail.standard);
  for (const [edition, unique] of [['standard', projects], ['marketing', byId(detail.marketing)], ['task', byId(detail.tasks)]]) {
    for (const row of unique.values()) {
      if (!belongs(row) || !platformId(row.id) || !platformId(row.projectId) || (edition === 'standard') !== (row.id === row.projectId) ||
          row.enabled !== enabled || !controlAmount(row.budgetFen) || row.budgetMode === 'BUDGET_MODE_INFINITE' ||
          row.awemeId != null && row.awemeId !== room.awemeId) continue;
      if (edition === 'task' && !knownTask(row)) continue;
      const parent = edition === 'task' ? projects.get(row.projectId) : row;
      if (!belongs(parent) || parent.awemeId !== room.awemeId ||
          edition === 'task' && (parent.enabled !== true || parent.projectId !== parent.id ||
            !controlAmount(parent.budgetFen) || parent.budgetMode === 'BUDGET_MODE_INFINITE') ||
          edition === 'marketing' && row.parentEnabled !== true) continue;
      if (strictBudget && (!['BUDGET_MODE_DAY', 'BUDGET_MODE_TOTAL'].includes(parent.budgetMode) ||
          edition === 'task' && row.budgetMode !== 'BUDGET_MODE_SET')) continue;
      if (trial && !trialCandidate(edition, row, parent, detail.tasks)) continue;
      options.push({edition, row, parent});
    }
  }
  return options;
}

function knownTask(row) {
  if (!Object.hasOwn(row, 'status') && !Object.hasOwn(row, 'reasons')) return true;
  const reasons = row.reasons ?? [];
  if (!Array.isArray(reasons) || !['ADJUSTING', 'UNADJUSTED'].includes(row.status) ||
      reasons.some(code => code === 'DISABLE_BY_QUOTA' || terminal.has(code))) return false;
  if (!row.enabled) return reasons.includes('DISABLE') && !reasons.includes('ENABLE');
  return !reasons.includes('DISABLE') && (row.status === 'ADJUSTING' || reasons.includes('ENABLE'));
}

function objectPicker(account, choices, trial) {
  const picker = element('select', '');
  picker.autocomplete = 'off';
  picker.add(new Option(trial ? '请选择一条已暂停的广告' : '请选择原已开启的对象', ''));
  for (const {edition, row} of choices) {
    picker.add(new Option(editions.get(edition) + ' · ' + (row.name ? row.name + ' · ' : '') + row.id, edition + '/' + row.id));
  }
  const selected = () => choices.find(({edition, row}) => edition + '/' + row.id === picker.value);
  const evidence = element('div', 'safety-evidence');
  picker.addEventListener('change', () => {
    evidence.replaceChildren();
    const item = selected();
    if (!item) return;
    const {row, parent, edition} = item;
    evidence.append(facts([...objectFacts({edition, id: row.id, projectId: row.projectId}),
      ['原值', values(row)], ['明细时间', timestamp(account.detailAt)]]),
    element('p', 'muted', trial ? '只开启和暂停所选广告。平台预算、出价和其他对象的开关保持原值。' : edition === 'task' ?
      '仅暂停该任务。智擎父项目仍可投放，项目预算为 ' + money(parent.budgetFen) + '。' :
      edition === 'standard' ? '暂停该智擎项目会影响项目下的投放，定向溢价任务自身的开关保持不变。' :
      '仅暂停该单元。同项目其他单元仍可投放。'));
  });
  return {fields: [element('label', 'safety-field safety-wide', trial ? '试投对象' : '止损对象', picker), evidence], selected};
}

function grantForm(selection, policy, account, choices, until) {
  const {fields, selected} = objectPicker(account, choices, false);
  fields.push(field('limitFen', '本场本户止损金额（元）', ''), field('leadFen', '暂停提前量（元，留空为 0）', ''),
    field('durationMinutes', '有效时长（分钟，2 至 120）', ''));
  const summary = [...identity(selection), ...roomLimits(policy), ['本场本户消耗', money(policy.accountSpendFen)],
    ['本户消耗上限', money(policy.accountLimitFen)], ['风险设置到期时间', timestamp(policy.expiresAt)], ...commitmentFacts(policy)];
  const impact = '本户本场消耗达到止损金额减去提前量时，中心通过巨量引擎官方 API 仅请求暂停所选对象，保留原预算和出价。上报和暂停有延迟，实际消耗可能超出止损金额。' +
    '同一设备另行授权本场托管增长，且新预算、出价或溢价经回读核实后，中心继续按原对象、触发金额和期限止损。人工更改后停止自动保护。' +
    '客户端断线或停托管后中心仍按授权检查，授权最晚在本户风险设置到期时失效。暂停前回读最多需要 25 秒，提交和写后回读需预留 35 秒。授权最后 1 分钟可能来不及完成核验，剩余不足 35 秒时无法新发暂停。请提前核查仍在消耗的广告。';
  const consentText = '我已逐项核对对象、预算风险、实际触发金额和期限，仅授权暂停。';
  return {action: 'grant', summary, impact, fields, consentText, read(form, at) {
    const choice = selected();
    if (!choice) throw new Error('请选择一个已开启的智擎项目、标准版单元或定向溢价任务。');
    const {edition, row: {id, projectId, budgetFen}} = choice;
    const limitFen = readField(form, 'limitFen', '止损金额');
    if (limitFen > policy.accountLimitFen) throw new Error('止损金额须小于或等于本场本户消耗上限。');
    const leadFen = readField(form, 'leadFen', '暂停提前量');
    if (limitFen - (leadFen ?? 0) <= policy.accountSpendFen) throw new Error('扣除提前量后的触发金额须高于本场本户当前消耗。');
    const durationMinutes = readField(form, 'durationMinutes', '有效时长');
    if (durationMinutes < 2 || until - at < 120_000) throw new Error('独立止损授权至少需要 2 分钟，请核对设备和风险设置的剩余时间。');
    const end = Math.min(until, at + durationMinutes * 60_000);
    const request = {action: 'grant', ...selection, edition, id, projectId, budgetFen, limitFen, durationMinutes, enabled: false};
    if (leadFen !== undefined) request.leadFen = leadFen;
    const details = [...grantFacts(request), ['预计完整核验窗口截止', timestamp(end - 60_000)],
      ['预计最晚可触发时间', timestamp(end - 35_000)], ['预计授权失效时间', timestamp(end)]];
    return {request, details, expiresAt: Math.min(until - 120_000 + 1, account.detailAt + 120_000)};
  }};
}

const conversion = '广告归因付费';
const trialStates = new Map([
  ['opening', '开启结果待核实'], ['running', '试投中'], ['stopping', '正在请求暂停'],
  ['pending', '提交结果待核实'], ['failed', '试投未完成'], ['manual', '需人工接管'],
]);

function trialStatus(row, now) {
  const observed = positive(row.observedAt) && row.observedAt >= row.createdAt && row.observedAt <= now &&
    (row.sentAt === null || positive(row.sentAt) && row.observedAt >= row.sentAt);
  const paused = observed && row.enabled === false;
  if (row.state === 'stopped' && paused && validId(row.pauseRequestId)) return {label: '已回读确认暂停'};
  if (['opening', 'running', 'stopping'].includes(row.state) && row.expiresAt <= now) {
    return {label: '授权已到期，须核实平台开关', warning: true};
  }
  if (row.state === 'running' && (!observed || row.enabled !== true)) return {label: '开启结果待核实', warning: true};
  if (row.state === 'failed' && row.sentAt !== null && !(paused && row.observedAt >= row.sentAt)) {
    return {label: '开启结果待核实', warning: true};
  }
  const label = trialStates.get(row.state);
  return {label: label ?? '平台开关待核实', warning: !label || row.state === 'manual' || row.state === 'pending'};
}

function trialFacts(row) {
  const items = [...identity(row), ...objectFacts(row), ['授权方向', '开启一次并按约暂停'],
    ['原平台预算', money(row.budgetFen)], ['独立试投限额', money(row.limitFen)], ['试投期限', minutes(row.durationMinutes)]];
  if (row.trialId) items.push(['授权编号', row.trialId], ['授权时间', timestamp(row.createdAt)],
    ['计划发起暂停', timestamp(row.stopAt)], ['授权到期', timestamp(row.expiresAt)],
    ['开启请求号', row.requestId], ['开启发送时间', timestamp(row.sentAt)], ['暂停请求号', row.pauseRequestId],
    ['回读开关', switchName(positive(row.observedAt) ? row.enabled : null)], ['回读时间', timestamp(row.observedAt)]);
  return items;
}

function trialBounds(scope, policy, now) {
  const {maxBudgetFen, maxDurationMinutes} = scope.coldTrial;
  let ceiling = maxBudgetFen;
  let available = maxBudgetFen;
  let bound = maxDurationMinutes;
  const midnight = now - (now + 28_800_000) % 86_400_000 + 86_400_000;
  let until = Math.min(scope.expiresAt ?? Infinity, midnight - 1);
  if (policy) {
    if (policy.status !== 'active' || !knownCommitment(policy.commitment) || policy.commitment.risk) return null;
    const remaining = Math.min(policy.accountLimitFen - policy.accountSpendFen,
      policy.effectiveRoomLimitFen - policy.roomSpendFen, (policy.noOrderSpendFen ?? Infinity) - policy.roomSpendFen);
    ceiling = Math.min(ceiling, remaining);
    available = remaining - policy.commitment.remainingFen;
    if (available < 0) return null;
    until = Math.min(until, policy.expiresAt);
    if (positive(policy.noOrderSince)) until = Math.min(until, policy.noOrderSince + policy.noOrderMinutes * 60_000);
    else bound = Math.min(bound, policy.noOrderMinutes);
  }
  const duration = Math.min(bound, Math.floor((until - now) / 60_000));
  return positive(ceiling) && duration >= 2 ? {ceiling, duration, until, available} : null;
}

function trialForm(selection, account, choices, {ceiling, duration, until}, policy) {
  const {fields, selected} = objectPicker(account, choices, true);
  fields.push(field('limitFen', '独立试投限额（元）', ''),
    field('durationMinutes', '试投期限（分钟，2 至 ' + duration + '）', ''));
  const summary = [...identity(selection), ['当前可授权上限', money(ceiling)], ['最长授权', minutes(duration)]];
  if (policy) summary.push(...commitmentFacts(policy));
  const impact = '仅开启一条已有、已暂停的有限预算广告。出现本场首笔' + conversion +
    '、达到限额或手动终止时，中心请求暂停，不自动加量。授权期最后 75 秒用于暂停和回读。客户端断线或停托管后中心继续检查，撤权或到期后停止写入。未核实暂停前仍可能消耗。';
  const consentText = '我已逐项核对广告、平台预算、试投限额和期限，授权开启一次，并在上述条件下暂停同一条广告。';
  return {action: 'trial', summary, impact, fields, consentText, read(form) {
    const choice = selected();
    if (!choice) throw new Error('请选择一条已暂停且有独立有限预算的广告。');
    const {edition, row: {id, projectId, budgetFen}} = choice;
    const limitFen = readField(form, 'limitFen', '独立试投限额');
    if (limitFen < budgetFen || limitFen > ceiling) {
      throw new Error('试投限额须覆盖完整平台预算 ' + money(budgetFen) + '，且不得超过 ' + money(ceiling) + '。');
    }
    const durationMinutes = readField(form, 'durationMinutes', '试投期限');
    if (durationMinutes < 2 || durationMinutes > duration) throw new Error('试投期限须为 2 至 ' + duration + ' 分钟的整数。');
    const request = {action: 'trial', ...selection, edition, id, projectId, budgetFen, limitFen, durationMinutes, enabled: true};
    return {request, details: trialFacts(request), expiresAt: Math.min(account.detailAt + 120_000, until - durationMinutes * 60_000)};
  }};
}

function operation(request, summary, expiresAt) {
  const {action} = request;
  const reason = ['emergency', 'takeover', 'resume', 'resolve'].includes(action);
  const fields = reason ? [field('reason', '操作原因（必填，最多 160 字）', '')] : [];
  return {action, summary, impact: impacts.get(action), fields, read(form) {
    if (!reason) return {request, details: [], expiresAt};
    const text = readField(form, 'reason', '操作原因');
    return {request: {...request, reason: text}, details: [['操作原因', text]], expiresAt};
  }};
}

const dispositions = new Map([['executed', '平台确认已执行'], ['notExecuted', '平台确认未执行']]);

function manualResolution({requestId, reviewId}, summary, expiresAt) {
  const choice = element('select', '');
  choice.name = 'disposition';
  for (const [value, label] of [['', '请选择最终结果'], ...dispositions]) {
    const option = element('option', '', label);
    option.value = value;
    choice.append(option);
  }
  const fields = [field('officialRecord', '平台操作记录号或已结工单号', ''),
    element('label', 'safety-field', '平台最终结果', choice), field('reason', '核销依据与处理原因', '')];
  return {action: 'resolve', summary, fields,
    impact: '请核对平台记录中的户、对象、操作、步骤和时间。结果未定请继续等待。核销将再次读取现值，解除本次未决锁，保留额度占用，不会重发或回滚操作。',
    consentText: '我已核对原请求与平台最终记录，确认该步骤没有仍在处理的操作。', read(form) {
      const officialRecord = form.elements.namedItem('officialRecord').value.trim();
      const disposition = form.elements.namedItem('disposition').value;
      if (!/^[\w.-]{1,128}$/u.test(officialRecord) || !/[a-z0-9]/iu.test(officialRecord) || requestId === officialRecord) {
        throw new Error('请填写含有英文字母或数字的平台记录号，可使用下划线、点或短横线，不可填写中心请求号。');
      }
      if (!dispositions.has(disposition)) throw new Error('请选择平台记录确认的最终结果。');
      const reason = readField(form, 'reason', '核销依据');
      return {request: {action: 'resolve', requestId, reviewId, officialRecord, disposition, reason}, expiresAt,
        details: [['平台记录号', officialRecord], ['最终结果', dispositions.get(disposition)], ['核销依据', reason]]};
    }};
}

function resumeOperation(block, pair, summary) {
  const {eventId, version, batchId, at, message} = block;
  const details = [...summary, ['接管原因', message], ['接管时间', timestamp(at)], ['事件编号', eventId], ['接管版本', String(version)]];
  if (batchId) details.push(['紧急停止批次', batchId]);
  return operation({action: 'resume', ...pair, eventId, version}, details, null);
}

function focusTarget(scope, ctx) {
  const inScope = row => (!ctx.accountId || row.accountId === ctx.accountId) && (!ctx.roomId || row.roomId === ctx.roomId);
  if (ctx.focusRequestId) {
    const match = row => row.requestId === ctx.focusRequestId && inScope(row);
    return scope.pending.find(match) ?? scope.alerts.find(match);
  }
  if (ctx.accountId) return scope.alerts.find(row => row.code !== 'pending' && inScope(row));
}

function recordItem(style, row, target, ...children) {
  const item = element('article', style, ...children);
  if (row === target) {
    item.tabIndex = -1;
    item.classList.add('safety-focus');
    if (validId(row.requestId)) item.dataset.requestId = row.requestId;
  }
  return item;
}

function pendingSection(scope, open, now, target) {
  const node = section('未决请求', element('p', 'muted',
    '独立核查不会重发广告操作。结案须在 60 秒内使用本设备最新的核查记录，中心会再次回读现值。'));
  for (const row of scope.pending) {
    const {requestId, reviewId} = row;
    const buttons = element('div', 'safety-buttons');
    const items = pendingFacts(row);
    if (row.canInspect === true) {
      buttons.append(button('独立核查', '', trigger => open(trigger, operation({action: 'inspect', requestId}, items, null))));
    }
    const deadline = row.observedAt + 60_000;
    if (row.canResolveManually === true && recorded(reviewId) && row.observed && deadline > now) {
      items.push(['核查有效至', timestamp(deadline)]);
      buttons.append(button('按平台记录核销', 'primary', trigger => open(trigger, manualResolution(row, items, deadline))));
    } else if (row.canClose === true && recorded(reviewId) && row.observed && deadline > now) {
      items.push(['核查有效至', timestamp(deadline)]);
      buttons.append(button('结案', 'primary', trigger =>
        open(trigger, operation({action: 'resolve', requestId, reviewId}, items, deadline))));
    }
    if (!buttons.childElementCount) buttons.append(element('span', 'muted', '暂不可核查，请稍后刷新安全状态。'));
    if (!scope.alerts.some(alert => alert.accountId === row.accountId && alert.code !== 'pending')) {
      const {accountId, roomId} = row;
      buttons.append(button('强制接管', '', trigger =>
        open(trigger, operation({action: 'takeover', accountId, roomId}, items, null))));
    }
    node.append(recordItem('safety-row', row, target, facts(items), buttons));
  }
  if (!scope.pending.length) node.append(element('p', 'muted', scope.alerts.some(row => row.creation) ?
    '没有待核的广告调控请求。新建记录请在上方告警中复核。' : '当前没有未决请求。'));
  return node;
}

function picker(label, choices, selected) {
  const node = element('select', '');
  node.autocomplete = 'off';
  for (const [id, text] of choices) node.add(new Option(text, id));
  if (choices.some(([id]) => id === selected)) node.value = selected;
  return {node, field: element('label', 'safety-field', label, node)};
}

function offerTrial(scope, current, buttons, pair, room, policy, ready, now, open) {
  const {accountId, roomId} = pair;
  if (!scope.canTrial(accountId)) return;
  let hint;
  const bounds = trialBounds(scope, policy, now);
  const account = scope.accounts.get(accountId);
  if (scope.trials.some(row => row.roomId === roomId && (row.state !== 'failed' || row.sentAt !== null))) {
    hint = '本场已有试投记录，请核对原试投状态。';
  } else if (scope.grants.some(row => row.roomId === roomId && activeGrant(row))) {
    hint = '本场已有止损授权，请核对下方记录。';
  } else if (!policy && scope.requiresPolicy) {
    hint = '请先设置本场风险上限，再单独授权试投。';
  } else if (account.budgetCoverage !== 'confirmed') {
    hint = account.budgetCoverage === 'incomplete' ? '当前明细未覆盖本户全部在投广告，暂不可授权。请核查本户其他主播的在投广告。' :
      '本户全部在投广告的预算尚未核实，暂不可授权。请在「投放明细」选择本户并刷新。';
  } else if (!ready) {
    hint = '仅在中心核实本场尚无' + conversion + '时开放。';
  } else if (policy && !knownCommitment(policy.commitment)) {
    hint = '已开启广告的剩余预算待核实，请先刷新投放明细。';
  } else if (!bounds) {
    hint = '可用额度或时间不足。试投最短 2 分钟，不能跨北京时间零点。';
  } else {
    const choices = objectOptions(account, room, true, true).filter(({edition, row}) =>
      row.budgetFen <= bounds.ceiling && (edition === 'task' || row.budgetFen <= bounds.available));
    if (choices.length && account.detailAt <= now && account.detailAt + 120_000 > now) {
      buttons.append(button(actions.get('trial'), '', trigger => open(trigger, trialForm(pair, account, choices, bounds, policy))));
      hint = '一次仅开启一条已有广告，限额最高 ' + money(bounds.ceiling) + '，期限最长 ' + minutes(bounds.duration) + '。';
    } else {
      hint = '暂无可单独开启且预算不超过 ' + money(bounds.ceiling) + ' 的已暂停广告。请刷新本户投放明细。';
    }
  }
  current.append(element('p', 'muted', '冷启试投 · ' + hint));
}

function riskActions(scope, current, room, accountId, now, open) {
  const {accounts, admin, policies, canGrant, canManage, alerts, grants, pending, own} = scope;
  const {roomId} = room;
  const account = accounts.get(accountId);
  const pair = {roomId, accountId};
  const policy = policies.find(item => same(item, pair));
  const reading = orderReading(room, now, rows(room.accountIds).length);
  const verified = reading.source === 'ad' && reading.scope === 'room';
  const individual = verified && separateSpend(room) ? rows(room.spendByAccount).find(row => row.accountId === accountId) : null;
  const ready = verified && reading.count === 0 && individual != null && reading.through + 120_000 > now;
  const spend = [['本场累计消耗', money(verified ? reading.spendFen : null)],
    ['本场本户消耗', money(individual?.fen)],
    ['广告归因付费', verified ? integer.format(reading.count) + ' 次' : '待核实'],
    ['广告归因付费成本', verified && reading.costFen != null ? money(reading.costFen) + '/次' : '待核实']];
  const summary = [...identity(pair), ['开播时间', timestamp(room.startedAt)], ['消耗时间', timestamp(room.observedAt)]];
  const buttons = element('div', 'safety-buttons');
  const block = alerts.find(row => row.accountId === accountId && row.code !== 'pending');
  const unresolved = pending.some(row => row.accountId === accountId) ||
    alerts.some(row => row.accountId === accountId && row.code === 'pending');
  const authorized = grants.some(row => row.accountId === accountId && activeGrant(row)) ||
    scope.trials.some(row => (row.accountId === accountId || row.roomId === roomId) &&
      ['opening', 'running', 'stopping', 'pending'].includes(row.state));
  const other = policies.some(row => row.accountId === accountId && (!same(row, pair) || !own(row)));
  current.append(facts([...summary, ...(policy ? policyFacts(policy) : spend)]));
  if (policy) {
    const state = policy.status === 'active' && policy.expiresAt <= now ? 'expired' : policy.status;
    const label = block?.detail === 'protected' ? '托管已停止，独立止损仍在监测' :
      block?.detail === 'deferred' ? '托管已停止，独立暂停需先核实原请求' : statuses.get(state) ?? '状态待核实';
    current.append(element('p', 'safety-note', '风险设置 · ' + label));
  }
  current.append(buttons);
  if (unresolved) return;
  if (admin.has(accountId) && !block) {
    buttons.append(button('强制接管', '', trigger =>
      open(trigger, operation({action: 'takeover', ...pair}, [...summary, ...spend], null))));
  }
  if (validBlock(block) && block.roomId == null && admin.has(accountId)) {
    buttons.append(button('解除接管', '', trigger => open(trigger, resumeOperation(block, pair, summary))));
  }
  if (block || authorized) return;
  if (other) {
    current.append(element('p', 'muted', '本户已有其他设备或场次的风险设置，请先核对原记录。'));
    return;
  }
  if (canManage(accountId)) {
    buttons.append(button('设置风险上限', 'primary', trigger => open(trigger, configuration(pair, policy, spend))));
  }
  offerTrial(scope, current, buttons, pair, room, policy, ready, now, open);
  if (!canGrant(accountId) || policy?.status !== 'active' || !positive(policy.expiresAt) || policy.expiresAt <= now ||
      !positive(policy.accountLimitFen) || !Number.isSafeInteger(policy.accountSpendFen) || policy.accountSpendFen < 0) return;
  const used = new Set(grants.filter(grant => same(grant, pair) && grant.requestId && grant.unsent !== true)
    .map(grant => grant.edition + '/' + grant.id));
  const choices = objectOptions(account, room, false, scope.strictBudget)
    .filter(({edition, row}) => !used.has(edition + '/' + row.id));
  if (!choices.length || account.detailAt > now || account.detailAt + 120_000 <= now) {
    current.append(element('p', 'muted', '暂无可授权的已开启对象。请在「投放明细」选择本户，刷新智擎项目、标准版单元或定向溢价任务明细后返回。'));
    return;
  }
  const deadline = Math.min(policy.expiresAt, scope.expiresAt ?? Infinity);
  if (deadline - now < 120_000) {
    current.append(element('p', 'muted', '设备或本场风险设置的剩余时间不足 2 分钟，请先核查授权期限。'));
    return;
  }
  buttons.append(button('授权止损', '', trigger => open(trigger, grantForm(pair, policy, account, choices, deadline))));
}

function riskSection(scope, ctx, selected, open, previous) {
  const eligible = id => scope.accounts.has(id) && (scope.admin.has(id) || scope.canManage(id));
  let rooms = rows(ctx.state.rooms).filter(room => room.status === 'LIVING' && validId(room.roomId) &&
    room.endedAt == null && rows(room.accountIds).some(eligible));
  if (!rooms.length) return null;
  const key = JSON.stringify([ctx.state.health?.managedOnly, rooms.map(room => [room.roomId, room.startedAt,
    room.anchorName, room.name, room.accountIds.filter(eligible).map(id => [id, scope.accounts.get(id).name])])]);
  if (previous?.key === key) {
    previous.update(scope, rooms);
    return previous;
  }
  const initial = rooms.find(room => room.roomId === selected.roomId && (!selected.accountId ||
    room.accountIds.includes(selected.accountId))) ?? rooms.find(room => room.accountIds.includes(selected.accountId));
  const roomPicker = picker('在播场次', rooms.map(room => [room.roomId,
    (room.anchorName || room.name || '直播间') + ' · ' + room.roomId]), initial?.roomId ?? selected.roomId);
  const area = element('div', 'safety-selection');
  const controls = element('div', 'safety-pickers', roomPicker.field, area);
  const current = element('div', 'safety-row');
  let redraw;
  function selectRoom() {
    const room = rooms.find(item => item.roomId === roomPicker.node.value);
    if (!room) return;
    const ids = room.accountIds.filter(eligible);
    const accountPicker = picker('关联广告户', ids.map(id => [id, (scope.accounts.get(id).name || '广告户') + ' · ' + id]),
      selected.accountId);
    area.replaceChildren(accountPicker.field);
    function update() {
      const accountId = accountPicker.node.value;
      const roomId = room.roomId;
      current.replaceChildren();
      if (!ids.includes(accountId)) return;
      Object.assign(selected, {roomId, accountId});
      riskActions(scope, current, rooms.find(item => item.roomId === roomId), accountId, ctx.now(), open);
    }
    accountPicker.node.addEventListener('change', update);
    redraw = update;
    update();
  }
  roomPicker.node.addEventListener('change', selectRoom);
  selectRoom();
  const notice = ctx.state.health?.managedOnly === true ? '本机不能授权自动止损或冷启试投。' :
    '独立止损与冷启试投默认关闭，须分别授权。止损仅允许暂停一个已开启的对象。';
  const effects = facts([
    ['冻结增长', '停止新增放量，已有广告仍可消耗。'],
    ['停止托管', '停止托管调控，保留独立止损和试投授权。'],
    ['平台暂停', '只按授权操作指定对象，回读后确认。'],
    ['授权失效', '撤回或到期后停止写入。未确认暂停时请人工核查。'],
  ]);
  effects.classList.add('safety-effects');
  const node = section('本场风险设置', controls, current, element('p', 'muted', notice), effects);
  return {key, node, update(next, live) {
    scope = next;
    rooms = live;
    redraw();
  }};
}

const activeGrant = grant => ['armed', 'checking', 'pending'].includes(grant.status);

function grantState(row, now) {
  if (row.status === 'skipped') return '未确认暂停';
  if (['armed', 'checking'].includes(row.status) && row.expiresAt <= now) return statuses.get('expired');
  if (row.status === 'armed' && positive(row.triggerUntil)) {
    if (now > row.triggerUntil) return '已过最晚触发时间';
    if (row.triggerUntil - now <= 30_000) return '即将到达最晚触发时间';
  }
  return statuses.get(row.status) ?? '状态待核实';
}

function grantSection(scope, open, now) {
  const node = section('止损授权');
  for (const row of scope.grants) {
    const entries = grantFacts(row);
    const expired = row.expiresAt <= now;
    const state = grantState(row, now);
    const head = element('div', 'safety-bar', element('strong', '', state));
    if (!expired && activeGrant(row) && recorded(row.grantId)) {
      head.append(button('撤回止损', '', trigger =>
        open(trigger, operation({action: 'revoke', grantId: row.grantId}, [...entries, ['授权状态', state]], null))));
    }
    const item = element('article', 'safety-row', head, facts(entries));
    if (row.status === 'verified') item.append(element('p', 'safety-note', '中心已独立回读确认这一对象暂停。'));
    else if (row.status === 'pending') item.append(element('p', 'safety-caution', '暂停结果待核实，请按原请求号人工核查平台开关，勿重复提交。'));
    else if (row.status === 'armed' && !expired && row.triggerUntil - now <= 30_000) {
      item.append(element('p', 'safety-caution', (now > row.triggerUntil ? '不能再触发新的自动暂停。' :
        '暂停前还需独立回读，剩余时间可能不足。') + '尚未核实暂停，广告可能继续消耗，请立即人工核查。'));
    } else if (expired || !activeGrant(row)) item.append(element('p', 'safety-caution', stopWriting));
    if (row.unsent && row.requestId) item.append(element('p', 'safety-note', '已确认原请求未发送。核查并解除接管后，可重新设置风险上限并授权。'));
    node.append(item);
  }
  return node;
}

function trialSection(scope, open, now) {
  const node = section('单条冷启试投');
  for (const row of scope.trials) {
    const {label, warning} = trialStatus(row, now);
    const entries = trialFacts(row);
    const head = element('div', 'safety-bar', element('strong', '', label));
    if ((row.state === 'running' || row.state === 'opening' && !row.reason) && row.expiresAt > now && recorded(row.trialId) &&
        (scope.admin.has(row.accountId) || scope.canTrial(row.accountId))) {
      head.append(button(actions.get('stopTrial'), '', trigger => open(trigger,
        operation({action: 'stopTrial', trialId: row.trialId}, [...entries, ['试投状态', label]], row.expiresAt))));
    }
    const item = element('article', 'safety-row', head, facts(entries));
    if (recorded(row.reason)) item.append(element('p', '', row.reason));
    if (warning) {
      item.append(element('p', 'safety-caution', '暂停尚未核实。请立即核查平台开关和原请求号，必要时人工暂停，勿重复开启。'));
    }
    node.append(item);
  }
  return node;
}

function auditSection(entries) {
  const list = element('details', 'safety-log', element('summary', '', '操作记录（' + entries.length + '）'));
  if (!entries.length) list.append(element('p', 'muted', '当前管理范围内没有安全操作记录。'));
  for (const row of entries) {
    const name = actions.get(row.action) ?? statuses.get(row.action) ?? '风险处置';
    list.append(element('article', 'safety-row',
      element('strong', '', timestamp(row.at) + ' · ' + name),
      facts([...identity(row), ['操作人', row.deviceId], ['请求号', row.requestId],
        ...(validBlock(row) ? [['事件编号', row.eventId], ['接管版本', String(row.version)]] : []),
        ...(row.batchId ? [['紧急停止批次', row.batchId]] : []),
        ...(row.officialRecord ? [['平台记录号', row.officialRecord], ['最终结果', dispositions.get(row.disposition)],
          ['核销步骤', row.step], ['核查现值', values(row.observed)]] : [])]),
      element('p', '', row.reason || '原因未记录')));
  }
  return list;
}

function objectChecks(objects) {
  const node = element('div', 'safety-objects');
  const on = objects.some(row => row.status === 'enabled' && row.edition === 'standard');
  node.append(element('p', '', on ?
    '智擎项目仍开启，可能继续按平台预算消耗。请投手立即人工接管，对照项目 ID 核查并手动暂停。' :
    '停止后续自动操作不会改变原广告开关。请在投放明细中按完整 ID 核查，仍开启的广告可能继续消耗。'));
  for (const {id, projectId, edition, status, observedAt} of objects) {
    const label = status === 'enabled' ? '仍开启' : status === 'paused' ? '已暂停' : '未核实';
    const entries = [[editions.get(edition) + ' ID', id]];
    if (edition !== 'standard' || id !== projectId) entries.push(['项目 ID', projectId]);
    entries.push(['平台开关', element('strong', 'safety-switch', label)], ['最近有效时间', timestamp(observedAt)]);
    node.append(facts(entries));
  }
  return node;
}

function alertSection(scope, open, reviewCreation, target) {
  const node = section('当前告警');
  for (const row of scope.alerts) {
    const {accountId, roomId, requestId, message, at} = row;
    const info = [record(row), timestamp(at)];
    if (requestId) info.push('请求号 ' + requestId);
    const item = recordItem('safety-alert', row, target, element('div', '', element('strong', '', message),
      element('p', '', info.join(' · '))));
    const admin = scope.admin.has(accountId);
    if (row.creation === true && row.code === 'pending') {
      if (row.enabled) item.setAttribute('role', 'alert');
      item.append(facts([['版本', editions.get(row.edition)], ['项目 ID', row.projectId ?? '待核实'],
        ...(row.edition === 'marketing' ? [['单元 ID', row.promotionId ?? '待核实']] : [])]));
      const entry = admin ? '新建记录' : '模板新建';
      item.append(element('p', '', '可直接按原请求只读复核。场次卡片仍在时，也可从「' + entry + '」查看记录。'));
      if ((admin || scope.canManage(accountId)) && validId(roomId) && validId(requestId) &&
          ['standard', 'marketing'].includes(row.edition)) {
        item.append(button('复核新建记录', '', () => reviewCreation(row)));
      }
    } else if (row.code === 'pending' && !admin) {
      item.append(element('p', '', '请在调控历史中按原请求号复核，或联系管理员核查。'));
    } else if (row.code !== 'pending' && admin) {
      if (scope.pending.some(pending => pending.accountId === accountId)) {
        item.append(element('p', '', '请先核查并结案，再解除接管。'));
      } else if (scope.grants.some(grant => grant.accountId === accountId && activeGrant(grant))) {
        item.append(element('p', '', '请先核查并处理原独立暂停授权，再解除接管。'));
      } else if (!validBlock(row)) {
        item.append(element('p', '', '缺少接管事件编号或版本，请刷新后再核对。'));
      } else if (validId(roomId)) {
        item.append(button('解除接管', '', trigger => open(trigger, resumeOperation(row, {accountId, roomId}, identity(row)))));
      } else {
        item.append(element('p', '', '此户紧急停止时未关联场次。请在下方选择本户当前在播场次，再解除接管。'));
      }
    }
    const objects = rows(row.objects).filter(value => validId(value?.id) && editions.has(value.edition) &&
      (value.accountId === undefined || value.accountId === accountId));
    if (objects.length) item.append(objectChecks(objects));
    node.append(item);
  }
  if (!scope.alerts.length) node.append(element('p', 'muted', '当前没有可见告警。'));
  return node;
}

function resultText(request, scope) {
  const {action, requestId} = request;
  const pending = scope.pending.find(row => row.requestId === requestId);
  if (action === 'list') return '';
  if (request.accountId && !scope.accounts.has(request.accountId) || requestId && !scope.admin.size) {
    return '当前可见范围已变化，请刷新安全状态核对。';
  }
  if (action === 'inspect' && pending?.canResolveManually) return '请求号 ' + requestId +
    ' 已回读现值。请按原号核对平台记录，取得明确结论后再核销。';
  if (action === 'inspect') return '请求号 ' + requestId + ' 已核查。' +
    (pending?.canClose ? '请核对原值、目标值和核查现值后结案。' : '请查看核查结果，保留未决请求并继续核查。');
  if (action === 'resolve') return '请求号 ' + requestId + (pending ? ' 仍待核实。' : ' 已结案。');
  if (action === 'emergency') return '已紧急停止管理范围内的后续自动操作。平台广告可能仍在投放，请人工核对。';
  if (action === 'revoke') return '已撤回止损授权。已发出的请求仍须按原请求号核查，平台已生效的值保持不变。';
  if (action === 'trial' || action === 'stopTrial') {
    const row = scope.trials.find(item => action === 'stopTrial' ? item.trialId === request.trialId :
      same(item, request) && item.id === request.id && item.edition === request.edition);
    return row ? '单条试投 · ' + trialStatus(row, scope.asOf).label + '。请按下方原请求号核对平台回读。' :
      '未读到本次试投记录，请刷新安全状态并按原请求号核查，勿重复提交。';
  }
  const target = record(request);
  if (action === 'takeover') return target + ' 已由人工接管。未决请求仍须核查。';
  if (action === 'resume') return target + ' 已解除接管。请重新配置本场风险上限。';
  if (action === 'grant') return target + ' 已提交单一对象暂停授权，请查看下方授权状态。';
  const policy = scope.policies.find(row => same(row, request));
  return target + ' 已保存风险设置。' + (statuses.get(policy?.status) ?? '请核对当前状态。');
}

export function mount(root, ctx) {
  const controller = new AbortController();
  const {signal} = controller;
  const auditOnly = ctx.page === 'safetyAudit';
  const selected = {roomId: ctx.roomId, accountId: ctx.accountId};
  const stamp = element('p', 'muted');
  const refresh = button('刷新安全状态', '', () => body.hidden ? followup?.check() : send({action: 'list'}));
  const tools = element('div', 'safety-buttons', refresh);
  const status = element('p', 'safety-result');
  status.setAttribute('role', 'status');
  status.tabIndex = -1;
  const body = element('div', 'safety-content');
  const editor = element('div', 'safety-editor');
  const bar = element('div', 'safety-bar', stamp, tools);
  if (ctx.handover && !auditOnly && ctx.overview?.admin === true) {
    bar.prepend(button('返回整班交接', '', () => ctx.navigate('team', {handover: ctx.handover})));
  }
  const page = element('div', 'safety', bar, status, editor, body);
  let busy = false;
  let followup, riskView, latest, auditKey;
  function cancelFollowup() {
    clearTimeout(followup?.timer);
    followup?.abort();
    followup = null;
  }
  function destroy() {
    cancelFollowup();
    ctx.signal.removeEventListener('abort', destroy);
    controller.abort();
    page.remove();
  }
  if (ctx.signal.aborted) return destroy;
  ctx.signal.addEventListener('abort', destroy, {once: true});
  root.replaceChildren(page);

  function showUpdate(scope, message, warning) {
    const positions = [];
    for (let node = page; node; node = node.parentElement) {
      if (node.scrollTop || node.scrollLeft) positions.push([node, node.scrollLeft, node.scrollTop]);
    }
    const focus = document.activeElement;
    const active = page.contains(focus);
    const index = [...body.querySelectorAll('.safety-pickers select')].indexOf(focus);
    display(scope);
    if (message !== undefined) {
      status.hidden = false;
      status.dataset.tone = warning ? 'bad' : '';
      status.textContent = message;
    }
    if (active && !focus.isConnected) {
      const select = body.querySelectorAll('.safety-pickers select')[index];
      (select ?? refresh).focus({preventScroll: true});
    }
    for (const [node, left, top] of positions) node.scrollTo({left, top, behavior: 'instant'});
  }

  function followSafety(scope, failures = 0) {
    cancelFollowup();
    if (signal.aborted) return;
    const trials = rows(scope?.trials).filter(row => ['opening', 'running', 'stopping'].includes(row.state) && row.expiresAt > scope.asOf);
    const grants = rows(scope?.grants).filter(row => ['armed', 'checking'].includes(row.status) && row.expiresAt > scope.asOf);
    const deadlines = [];
    for (const row of trials) deadlines.push(row.state === 'running' ? row.stopAt - scope.asOf : 3000);
    for (const row of grants) {
      if (row.status === 'checking') deadlines.push(3000);
      for (const at of [row.triggerUntil - 30_000, row.fullWindowUntil, row.triggerUntil + 1, row.expiresAt]) {
        if (at > scope.asOf) deadlines.push(at - scope.asOf);
      }
    }
    const urgent = trials.length || grants.length || scope?.pending.length;
    const delay = failures ? Math.min(60_000, 3000 * 2 ** Math.min(5, failures - 1)) :
      urgent ? Math.max(3000, Math.min(15_000, ...deadlines.filter(Number.isFinite))) : 60_000;
    const task = new AbortController();
    let checking = false;
    async function check() {
      if (task.signal.aborted || checking || busy || document.hidden) return;
      checking = true;
      clearTimeout(followup.timer);
      try {
        const data = await ctx.request('safety', {action: 'list'}, task.signal);
        if (task.signal.aborted) return;
        const next = scopeOf(data, ctx);
        if (next.asOf < scope?.asOf) throw new Error();
        const current = new Map(next.trials.map(row => [row.trialId, row]));
        const changed = trials.find(trial => {
          const row = current.get(trial.trialId);
          return row?.state !== trial.state || row.reason !== trial.reason || row.expiresAt <= next.asOf;
        });
        if (changed) {
          const row = current.get(changed.trialId);
          const result = row && trialStatus(row, next.asOf);
          return showUpdate(next, result ? '单条试投 · ' + result.label + '。请核对下方平台回读。' :
            '未读到原试投记录，请核查本机权限和原请求号。', !result || result.warning);
        }
        const updated = new Map(next.grants.map(row => [row.grantId, row]));
        const grant = grants.find(prior => {
          const row = updated.get(prior.grantId);
          return row?.status !== prior.status || row.currentBudgetFen !== prior.currentBudgetFen ||
            grantState(row, next.asOf) !== grantState(prior, scope.asOf) ||
            prior.fullWindowUntil > scope.asOf && row.fullWindowUntil <= next.asOf;
        });
        if (!grant) {
          const alerts = next.alerts.length && JSON.stringify(next.alerts) !== JSON.stringify(scope?.alerts);
          const message = alerts ? '投放风险有更新，请核对当前告警。' : failures ? '已重新核实安全状态。' : undefined;
          return showUpdate(next, message, alerts);
        }
        const row = updated.get(grant.grantId);
        if (!row) return showUpdate(next, '未读到原止损记录，请人工核查平台广告。', true);
        showUpdate(next, '独立止损 · ' + grantState(row, next.asOf) + '。请核对下方授权记录。',
          row.status !== 'verified' && (row.triggerUntil - next.asOf <= 30_000 ||
            row.expiresAt <= next.asOf || !['armed', 'checking'].includes(row.status)));
      } catch {
        if (task.signal.aborted) return;
        status.hidden = false;
        status.dataset.tone = 'bad';
        status.textContent = '安全状态读取失败，正在自动重试。请按原请求号核查平台开关。';
        followSafety(scope, failures + 1);
      }
    }
    followup = {timer: setTimeout(check, delay), due: performance.now() + delay, check, abort: () => task.abort()};
  }

  ctx.onSafetyRefresh?.(() => followup && followup.due <= performance.now() ? followup.check() : undefined);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void followup?.check();
  }, {signal});

  function open(trigger, operation) {
    if (busy || signal.aborted) return;
    body.hidden = true;
    status.hidden = true;
    const cancel = () => {
      body.hidden = false;
      status.hidden = false;
      editor.replaceChildren();
      (trigger.isConnected ? trigger : refresh).focus();
    };
    reviewPane(editor, cancel, send, ctx.now, operation);
  }

  function display(scope) {
    const nodes = [];
    stamp.textContent = '数据时间 ' + timestamp(scope.asOf) + ' · 最近成功 ' + timestamp(ctx.now()) + '（北京时间）';
    if (auditOnly) {
      if (!scope.admin.size) throw new Error();
      const log = auditSection(scope.audit);
      log.open = true;
      body.replaceChildren(log);
      latest = scope;
      followSafety(scope);
      return;
    }
    const target = focusTarget(scope, ctx);
    const risk = riskSection(scope, ctx, selected, open, riskView);
    riskView = risk;
    for (const child of [...tools.children]) if (child !== refresh) child.remove();
    let previewStop;
    if (scope.emergency) {
      const ids = [...scope.admin];
      const stop = button('紧急停止', 'safety-danger', () => previewStop());
      previewStop = () => open(stop, operation({action: 'emergency'},
        [['管理范围', ids.length + ' 户'], ['全部广告户 ID', ids.join('、')]], null));
      tools.append(stop);
      nodes.push(element('p', 'safety-warning', '紧急停止只停止全部管理户的后续自动操作，不会暂停平台广告。' + existingAds));
    } else if (risk || scope.alerts.length) {
      nodes.push(element('p', 'safety-warning', '停止后续自动操作不会暂停平台广告。' + existingAds));
    }
    nodes.push(alertSection(scope, open, reviewCreation, target));
    if (scope.admin.size) nodes.push(pendingSection(scope, open, ctx.now(), target));
    if (risk) nodes.push(risk.node);
    else if (scope.admin.size || [...scope.accounts.keys()].some(scope.canManage)) {
      nodes.push(section('本场风险设置', element('p', 'muted', '当前没有可操作的在播场次。')));
    }
    if (scope.trials.length) nodes.push(trialSection(scope, open, ctx.now()));
    if (scope.grants.length) nodes.push(grantSection(scope, open, ctx.now()));
    if (scope.admin.size) {
      const key = JSON.stringify(scope.audit);
      let log = body.querySelector('.safety-log');
      if (!log || key !== auditKey) {
        const next = auditSection(scope.audit);
        if (log) {
          log.firstElementChild.textContent = next.firstElementChild.textContent;
          log.replaceChildren(log.firstElementChild, ...[...next.children].slice(1));
        } else log = next;
        auditKey = key;
      }
      nodes.push(log);
    }
    for (const old of [...body.children]) if (!nodes.includes(old)) old.remove();
    for (const [index, node] of nodes.entries()) {
      if (body.children[index] !== node) body.insertBefore(node, body.children[index] ?? null);
    }
    latest = scope;
    followSafety(scope);
    return previewStop;
  }

  async function reviewCreation(row) {
    if (busy || signal.aborted) return;
    cancelFollowup();
    busy = refresh.disabled = true;
    status.textContent = '正在按原请求核查新广告的完整 ID 和开关。';
    status.dataset.tone = '';
    const {roomId, accountId, requestId, edition} = row;
    try {
      const receipt = await ctx.request('creation', {action: 'review', roomId, accountId, requestId, edition}, signal);
      if (signal.aborted) return;
      const verified = receipt?.state === 'verified' && receipt.enabled === false;
      const projectOnly = receipt?.state === 'projectOnly' && edition === 'marketing' && receipt.enabled === false &&
        positive(receipt.observedAt) && validId(receipt.projectId) && receipt.promotionId === null;
      const failed = receipt?.state === 'failed' && receipt.enabled === null && receipt.projectId === null &&
        receipt.promotionId === null && positive(receipt.sentAt) && receipt.sentAt === row.at &&
        positive(receipt.observedAt) && receipt.observedAt >= receipt.sentAt;
      if (!receipt?.ok || !same(receipt, row) || receipt.requestId !== requestId || receipt.edition !== edition ||
          row.projectId && row.projectId !== receipt.projectId || row.promotionId && row.promotionId !== receipt.promotionId ||
          !verified && !projectOnly && !failed && receipt.state !== 'pending' || verified && (!positive(receipt.observedAt) ||
          !validId(receipt.projectId) || edition === 'marketing' && (!validId(receipt.promotionId) ||
          receipt.promotionId === receipt.projectId))) throw new Error();
      const data = await ctx.request('safety', {action: 'list'}, signal);
      if (signal.aborted) return;
      const scope = scopeOf(data, ctx);
      if (!scope.accounts.has(accountId)) throw new Error();
      tools.replaceChildren(refresh);
      body.replaceChildren();
      display(scope);
      if (failed) {
        status.textContent = '请求 ' + requestId + '，已核实创建失败，未生成新项目，原授权已失效。';
        return;
      }
      const ids = '项目 ' + (receipt.projectId ?? '待核实') + (edition === 'marketing' && !projectOnly ?
        '，单元 ' + (receipt.promotionId ?? '待核实') : '');
      status.textContent = '请求 ' + requestId + '，' + ids + (verified ? '，已独立核实关闭。' :
        projectOnly ? '，已核实父项目关闭且无单元，单元未提交，已结案。' :
        receipt.enabled ? '，回读发现开启，请立即人工核查并暂停。' : '，尚未核实，请勿重复提交。');
      if (!verified && !projectOnly) status.dataset.tone = 'bad';
    } catch {
      if (signal.aborted) return;
      status.dataset.tone = 'bad';
      status.textContent = '新建记录复核未完成，请刷新安全状态后按原请求核对，勿重复提交。';
      followSafety(latest, 1);
    } finally {
      busy = refresh.disabled = false;
    }
  }

  async function send(request) {
    if (busy || signal.aborted) return;
    if (request.action === 'trial' &&
        rows(ctx.state?.accounts).find(row => row.accountId === request.accountId)?.budgetCoverage !== 'confirmed') {
      editor.replaceChildren();
      body.replaceChildren();
      body.hidden = status.hidden = false;
      status.dataset.tone = 'bad';
      status.textContent = '无法核实本户全部在投广告预算，未提交试投。请刷新投放明细和安全状态。';
      status.focus();
      return;
    }
    cancelFollowup();
    const read = request.action === 'list';
    if (auditOnly && (!read || ctx.overview?.admin !== true)) {
      tools.replaceChildren();
      body.replaceChildren();
      status.textContent = '安全操作记录仅限管理员查看。';
      return;
    }
    busy = refresh.disabled = true;
    tools.replaceChildren(refresh);
    editor.replaceChildren();
    body.replaceChildren();
    body.hidden = status.hidden = false;
    status.dataset.tone = '';
    status.textContent = read ? '正在读取安全状态…' : '正在提交' + actions.get(request.action) + '，请等待处理结果。';
    if (!read) status.focus();
    try {
      const data = await ctx.request('safety', request, signal);
      if (signal.aborted) return;
      const scope = scopeOf(data, ctx);
      const previewStop = display(scope);
      status.textContent = resultText(request, scope);
      return previewStop;
    } catch (error) {
      if (signal.aborted) return;
      tools.replaceChildren(refresh);
      body.replaceChildren();
      status.dataset.tone = 'bad';
      const safe = /^[\p{Script=Han}，。！？、：；（）“”\d ]{1,160}$/u.test(error?.message);
      const reason = safe && error.status < 500 ? error.message : '';
      followSafety(latest, 1);
      const hint = read ? '安全状态读取失败，正在自动重试，也可手动刷新安全状态。' :
        '请刷新安全状态，按原请求和操作记录核对提交结果，避免重复提交。';
      status.textContent = (reason ? reason.replace(/。?$/u, '。') : '') + hint;
    } finally {
      busy = refresh.disabled = false;
    }
  }

  async function enter() {
    const previewStop = await send({action: 'list'});
    if (signal.aborted || auditOnly || status.dataset.tone === 'bad') return;
    if (ctx.emergency === true) {
      if (previewStop) previewStop();
      else status.textContent = '无法核实全部管理户，请刷新安全状态并核对权限。';
      return;
    }
    const item = body.querySelector('.safety-focus');
    if (item) item.focus();
    else if (ctx.focusRequestId) status.textContent = '当前可见范围内未找到该请求，请核对处理状态和权限。';
  }

  if (ctx.state?.demo || ctx.gpt?.demo) {
    tools.replaceChildren();
    status.textContent = '离线演示未连接安全服务。';
  } else {
    void enter();
  }
  return destroy;
}
