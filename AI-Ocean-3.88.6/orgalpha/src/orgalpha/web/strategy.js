const conversion = '广告归因付费', unit = '次';
const phases = new Map([['hold', '维持现状'], ['shadow', '影子观察 · 未执行'], ['pending', '待人工批准'],
  ['approved', '已授权 · 待核实'], ['verified', '已执行并核实'], ['skipped', '已跳过'], ['expired', '方案已过期'], ['failed', '未完成']]);
const stages = new Map([['opening', '开场'], ['steady', '稳定期'], ['late', '后期']]);
const bottlenecks = new Map([['data', '证据不全'], ['target', '目标已达或额度用尽'], ['cost', '成本偏高'],
  ['conversion', '转化不足'], ['traffic', '消耗不足'], ['budget', '日预算紧张'], ['pace', '进度落后'], ['none', '暂无']]);
const trends = new Map([['up', '上升'], ['down', '下降'], ['flat', '持平']]);
const pace = new Map([['behind', '落后'], ['onTrack', '按计划'], ['reached', '已达标']]);
const reviews = new Map([['next', '10 分钟后复核'], ['target', '目标变化时复核'], ['data', '数据不全时重查'],
  ['conditions', '投放条件变化时复核']]);
const reasons = new Map([['cost', conversion + '成本'], ['orders', conversion + '目标差距'], ['risk', '消耗风险'],
  ['insufficient', '证据不足'], ['stability', '保持节奏'], ['reserve', '备单需要']]);
const positive = value => Number.isSafeInteger(value) && value > 0;
const metric = value => Number.isSafeInteger(value) && value >= 0;
const id = value => typeof value === 'string' && /^[1-9]\d{0,31}$/u.test(value);
const points = value => metric(value) ? value / 100 + '%' : '待核实';
const average = (spend, quantity) => positive(spend) && positive(quantity) ?
  Number((BigInt(spend) + BigInt(quantity) / 2n) / BigInt(quantity)) : null;
const sameChoice = (a, b) => a && b && ['id', 'index', 'action', 'accountId', 'objectId', 'edition', 'from', 'to', 'requireApproval']
  .every(key => a[key] === b[key]);
const expires = ({strategy, growth}) => Math.min(strategy.expiresAt, growth?.expiresAt, growth?.plannedEndAt ?? Infinity);
const hasAutonomous = ({growth, strategy}) => [growth, strategy].some(row => row && Object.hasOwn(row, 'autonomous'));

function validChoice(row, accounts) {
  if (row?.action === 'hold') return row.id === 'C0';
  if (typeof row?.id !== 'string' || !/^C[1-9]\d*$/u.test(row.id) || !positive(row.index) ||
      !id(row.accountId) || !accounts.includes(row.accountId) || !id(row.objectId) ||
      !['standard', 'marketing', 'task'].includes(row.edition)) return false;
  if (row.action === 'pause') return row.from === true && row.to === false;
  return ['budget', 'bid', 'adjust'].includes(row.action) && positive(row.from) && positive(row.to) && row.from !== row.to;
}

function validSimulation(item, accounts) {
  return id(item.accountId) && accounts.includes(item.accountId) && id(item.objectId) && positive(item.index) &&
    ['standard', 'marketing'].includes(item.edition) && positive(item.from) && positive(item.to) &&
    item.increaseFen === Math.floor(item.from / 20) && item.to === item.from + item.increaseFen &&
    positive(item.minimumFen) && typeof item.reason === 'string' && item.reason.trim().length > 0;
}

function validChoices({accountIds, strategy: {choices, candidate}}) {
  return Array.isArray(choices) && choices.length <= 32 && choices.every(row => validChoice(row, accountIds)) &&
    new Set(choices.map(row => row.id)).size === choices.length && choices.some(row => sameChoice(row, candidate));
}

function approvedAction(growth, row) {
  if (row.to <= row.from || !['manual', 'continuous'].includes(growth.mode)) return false;
  if (row.action === 'budget') return growth.mode === 'manual' && row.edition !== 'task';
  return row.requireApproval === true && (row.action === 'bid' && growth.allowBid === true ||
    row.action === 'adjust' && growth.allowRate === true);
}

export function approvalRequest(session, at) {
  const {strategy: plan, growth, roomId, runId, accountIds} = session;
  if (hasAutonomous(session) || session.state !== 'running' || !id(roomId) || !id(runId) || !Array.isArray(accountIds) ||
      plan?.state !== 'pending' || !id(plan.proposalId) || !growth || plan.mode !== growth.mode ||
      !positive(at) || !positive(plan.createdAt) || plan.createdAt > at || !positive(plan.expiresAt) ||
      !positive(growth.expiresAt) || plan.expiresAt > growth.expiresAt || plan.expiresAt - plan.createdAt > 120_000 ||
      at >= expires(session) || plan.risk?.allowed !== true || plan.signals?.live !== true || plan.signals.complete !== true ||
      plan.signals.windowReady !== true || plan.signals.canIncrease !== true || !validChoices(session) ||
      !approvedAction(growth, plan.candidate)) return null;
  return {action: 'approve', roomId, runId, proposalId: plan.proposalId};
}

export function approvalReceipt(previous, job, proposalId) {
  const plan = job.strategy;
  return !hasAutonomous(previous) && !hasAutonomous(job) && previous.runId === job.runId && previous.roomId === job.roomId &&
    plan?.proposalId === proposalId && previous.strategy?.proposalId === proposalId &&
    ['approved', 'verified', 'skipped', 'expired', 'failed'].includes(plan.state) &&
    plan.createdAt === previous.strategy.createdAt && plan.expiresAt === previous.strategy.expiresAt &&
    positive(plan.approvedAt) && plan.approvedAt >= plan.createdAt && plan.approvedAt < plan.expiresAt &&
    plan.mode === previous.strategy.mode && sameChoice(previous.strategy.candidate, plan.candidate);
}

export function createApprovals({now, approve}) {
  const submitted = new Map();
  const key = session => [session.roomId, session.runId, session.strategy.proposalId].join('/');
  function sent(session) {
    const at = now();
    for (const [id, until] of submitted) if (until <= at) submitted.delete(id);
    return submitted.has(key(session));
  }
  function submit(event, session) {
    if (!event.isTrusted || !event.currentTarget.isConnected || event.currentTarget.disabled || sent(session)) return;
    const request = approvalRequest(session, now());
    if (!request) return;
    submitted.set(key(session), expires(session));
    event.currentTarget.disabled = true;
    void approve(request);
  }
  return {sent, submit};
}

export function createStrategyView({element, button, tag, timestamp, amount, editions, now, approvalIssue, approve}) {
  const approvals = createApprovals({now, approve});
  const money = fen => metric(fen) ? amount(fen) : '待核实';
  const count = value => metric(value) ? value + ' ' + unit : '待核实';
  const cost = fen => metric(fen) ? money(fen) + '/' + unit : '未计算';
  const signed = (value, format) => (value > 0 ? '+' : value < 0 ? '−' : '') + format(Math.abs(value));
  const objectName = row => `广告户 ${row.accountId} · #${row.index} ${editions.get(row.edition)} ${row.objectId}`;

  function change(row) {
    if (row.action === 'hold') return '维持现状';
    if (row.action === 'pause') return '开启 → 暂停';
    const {from, to} = row;
    if (row.action === 'adjust') return `溢价 ${from}% → ${to}%（${signed(to - from, String)} 个百分点）`;
    const label = row.action === 'budget' ? (to > from ? '日预算' : '预算') : '出价';
    const ratio = Number(BigInt(Math.abs(to - from)) * 10_000n / BigInt(from));
    const rate = ratio ? points(ratio) : '不足 0.01%';
    return `${label} ${money(from)} → ${money(to)}（${signed(to - from, money)}，${to > from ? '上调' : '下调'}${rate}）`;
  }

  function choice(row) {
    const node = element('div', 'strategy-choice', element('strong', '', change(row)));
    if (row.action !== 'hold') node.append(element('span', 'muted', objectName(row)));
    return node;
  }

  function simulation(item, accounts) {
    if (!validSimulation(item, accounts)) return element('p', 'form-message', '模拟方案信息待核实。');
    return element('div', 'strategy-simulation',
      element('strong', '', '模拟提预算，未纳入可执行候选'),
      element('p', 'muted', objectName(item)),
      element('p', '', `原日预算 ${money(item.from)} · 5% 增量 ${money(item.increaseFen)} · 模拟目标 ${money(item.to)}`),
      element('p', '', '平台最低步长 ' + money(item.minimumFen) + ' · ' + item.reason));
  }

  function evidence(s) {
    const live = s.live === true ? '在播' : '在播状态待核实';
    const stage = stages.get(s.stage);
    const remaining = positive(s.remaining) ? ' · 还差 ' + count(s.remaining) : '';
    const near = Array.isArray(s.nearBudgetIndexes) ? s.nearBudgetIndexes.filter(positive) : [];
    const budgetTime = value => metric(value) ? `约 ${value} 分钟后耗尽` : '耗尽时间待核实';
    const budget = near.length ? near.map(index => {
      const item = Array.isArray(s.opportunities) && s.opportunities.find(row => row?.index === index && row.action === 'budget');
      return '#' + index + ' · ' + budgetTime(item ? item.minutes : s.budgetMinutes);
    }).join('、') : budgetTime(s.budgetMinutes);
    const facts = [
      ['直播状态', stage ? live + ' · ' + stage : live], ['主要瓶颈', bottlenecks.get(s.bottleneck) ?? '待核实'],
      ['近两段成本趋势', trends.get(s.costTrend) ?? '无法比较'],
      ['目标节奏', (pace.get(s.pace) ?? '待核实') + remaining],
      [conversion + '进度 / 消耗进度', points(s.conversionProgressBps) + ' / ' + points(s.spendProgressBps)],
      ['日预算耗尽预估', budget],
    ];
    return element('dl', 'strategy-facts', ...facts.map(([key, value]) =>
      element('div', '', element('dt', '', key), element('dd', '', value))));
  }

  function riskSummary(risk, growth) {
    if (!risk || !growth || !metric(risk.roomRiskFen) || !metric(risk.accountRiskFen)) return null;
    const used = (value, limit) => money(value) + ' / ' + money(limit);
    return element('div', 'strategy-risk',
      element('p', '', element('strong', '', '放量前风险 / 上限'), ' · 本场 ' + used(risk.roomRiskFen, growth.maxRoomSpendFen) +
        ' · 广告户 ' + used(risk.accountRiskFen, growth.maxAccountRiskFen)),
      element('p', '', '已累计上调 · 本场 ' + used(risk.roomIncreaseFen, growth.maxRoomIncreaseFen) +
        ' · 广告户 ' + used(risk.accountIncreaseFen, growth.maxAccountIncreaseFen) +
        ' · 本次可上调 ' + money(risk.remainingFen) + ' · 候选增量 ' + money(risk.increaseFen)));
  }

  function autonomousOptions(plan) {
    const groups = new Map();
    for (const row of plan.choices) {
      if (!(row.to > row.from)) continue;
      const key = [row.accountId, row.edition, row.objectId, row.action].join('/');
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    if (!groups.size) return element('p', 'form-message', '本轮没有符合条件的上调档位。');
    const section = element('div', 'strategy-risk', element('strong', '', plan.mode === 'shadow' ?
      '本轮模拟增量 · 不提交调控' : '本轮候选增量 · 每轮最多选择一项'));
    for (const rows of groups.values()) {
      const {index, action} = rows[0];
      const label = action === 'budget' ? '日预算' : '出价';
      const amounts = rows.map(row => '+' + money(row.to - row.from) + (row.id === plan.candidate.id ? '（已选）' : ''));
      section.append(element('p', '', '#' + index + ' · ' + label + ' ' + amounts.join('、')));
      const items = plan.signals.opportunities;
      const item = Array.isArray(items) && items.find(entry => entry?.index === index && entry.action === action);
      if (!item?.previous || !item.current) continue;
      const {previous, current} = item;
      const observations = [['spendFen', '消耗', money], ['shows', '展示', String], ['paid', '广告归因付费次数', String]]
        .filter(([key]) => metric(previous[key]) && metric(current[key]))
        .map(([key, name, format]) => name + ' ' + format(previous[key]) + ' → ' + format(current[key]));
      if (observations.length) section.append(element('p', 'muted', '近两段 · ' + observations.join(' · ')));
    }
    return section;
  }

  function comparison(plan) {
    const {signals: s, assessment} = plan;
    const forecast = plan.forecast ?? assessment;
    const cell = (label, value) => element(label, '', value);
    const row = (name, values) => element('tr', '', cell('th', name), ...values.map(value => cell('td', value)));
    const actual = (name, spend, quantity) => row(name, [money(spend), count(quantity), cost(average(spend, quantity))]);
    function prediction(name, item) {
      if (!metric(item?.spendFen) || !metric(item.orders)) {
        const missing = cell('td', '依据不足，暂无预测');
        missing.colSpan = 3;
        return element('tr', '', cell('th', name), missing);
      }
      return actual(name, item.spendFen, item.orders);
    }
    const reads = element('tbody', '', actual('整场同期', s.spendFen, s.count));
    if (s.windowReady) {
      if (Array.isArray(plan.intervals) && plan.intervals.length === 2) {
        for (const interval of plan.intervals) {
          const from = timestamp(interval?.from), through = timestamp(interval?.through);
          if (from && through) reads.append(actual(from.slice(-8, -3) + ' – ' + through.slice(-8, -3), interval.spendFen, interval.count));
        }
      }
      reads.append(actual('近两段合计', s.windowSpendFen, s.windowCount));
    }
    const estimates = element('tbody', 'strategy-estimates', prediction('维持现状', forecast?.hold), prediction('所选方案', forecast?.chosen));
    if ([forecast?.chosen, forecast?.hold].every(item => metric(item?.spendFen) && metric(item.orders))) {
      const {hold, chosen} = forecast;
      const before = average(hold.spendFen, hold.orders), after = average(chosen.spendFen, chosen.orders);
      estimates.append(row('预测差额', [signed(chosen.spendFen - hold.spendFen, money), signed(chosen.orders - hold.orders, count),
        before === null || after === null ? '—' : signed(after - before, cost)]));
    }
    const title = element('th', '', '未来 10 分钟整场新增预测');
    title.colSpan = 4;
    const table = element('table', 'strategy-table',
      element('thead', '', element('tr', '', ...['口径', '消耗', conversion, '平均成本'].map(name => cell('th', name)))),
      reads, element('tbody', 'strategy-caption', element('tr', '', title)), estimates);
    table.setAttribute('aria-label', '整场核算与未来 10 分钟预测');
    return table;
  }

  function alternatives(session) {
    const {candidate, choices, proposalId} = session.strategy;
    const other = choices.filter(row => row.id !== candidate.id);
    if (!other.length) return null;
    const section = element('details', 'strategy-alternatives', element('summary', '', `其余候选方案（${other.length}）`), ...other.map(choice));
    section.id = 'strategy-' + session.runId + '-' + proposalId;
    section.open = section.ownerDocument.getElementById(section.id)?.open === true;
    return section;
  }

  function approval(session, busy, badge) {
    const plan = session.strategy;
    const deadline = expires(session);
    const message = element('span', '', '');
    const submit = button('批准本次上调', 'button primary', event => {
      if (event.isTrusted && check()) approvals.submit(event, session);
    });
    submit.dataset.focusKey = [session.roomId, session.runId, plan.proposalId, 'approve'].join('/');
    function disable(reason) {
      submit.disabled = true;
      message.textContent = reason;
    }
    function check() {
      const at = now();
      if (approvals.sent(session)) return disable('已提交批准，请刷新状态核实。');
      if (at >= deadline) {
        badge.textContent = '方案已过期';
        return disable('已过期，请等待下一轮决策。');
      }
      const request = approvalRequest(session, at);
      if (!request) return disable('方案与当前授权或投放条件不符，无法批准。');
      const reason = busy ? '正在核实托管状态…' : approvalIssue(session);
      if (reason) return disable(reason);
      return request;
    }
    function countdown() {
      if (submit.disabled) return;
      const remaining = deadline - now();
      if (remaining <= 0) return check();
      message.textContent = `批准截止 ${timestamp(deadline)} · 剩余 ${Math.ceil(remaining / 1000)} 秒`;
      setTimeout(() => { if (submit.isConnected) countdown(); }, Math.min(1000, remaining));
    }
    if (check()) countdown();
    return element('div', 'strategy-approval', message, submit);
  }

  function append(record, session, busy) {
    const plan = session.strategy;
    if (!plan || !Array.isArray(session.accountIds)) return;
    if (!phases.has(plan.state) || !plan.signals || !validChoices(session)) {
      record.append(element('p', 'form-message', '本轮决策不完整，请刷新托管状态。'));
      return;
    }
    const autonomous = hasAutonomous(session);
    if (autonomous && (session.growth?.autonomous !== true || plan.autonomous !== true || plan.mode !== session.growth.mode ||
        !['continuous', 'shadow'].includes(plan.mode) || plan.state === 'pending' || plan.approvedAt != null)) {
      record.append(element('p', 'control-impact', '本轮决策与纯 AI 托管授权不符，请刷新后核实。'));
      return;
    }
    const {signals: s, candidate, assessment} = plan;
    const state = plan.mode === 'shadow' ? 'shadow' : plan.state;
    const tone = state === 'verified' ? 'tag-live' : ['pending', 'failed', 'expired'].includes(state) ? 'tag-warn' : 'tag-info';
    const badge = tag(state === 'approved' && plan.approvedAt ? '已批准 · 待核实' : phases.get(state), tone);
    const selected = choice(candidate);
    if (state === 'hold' && candidate.action !== 'hold') selected.prepend(element('span', 'muted', '复核前的候选方案'));
    const card = element('section', 'strategy', element('div', 'record-heading', element('h3', '', autonomous ? '纯 AI 托管 · 本轮决策' : '本轮决策'), badge,
      element('span', 'muted', timestamp(plan.createdAt) ?? '时间待核实')), selected);
    if (timestamp(plan.approvedAt)) card.append(element('p', 'muted', '人工批准时间 ' + timestamp(plan.approvedAt)));
    card.append(evidence(s));
    const reason = typeof s.reason === 'string' ? s.reason : '';
    const rationale = typeof plan.explanation === 'string' && plan.explanation || reasons.get(assessment?.reason);
    card.append(element('p', '', element('strong', '', '目标成本 ' + cost(s.targetCostFen)), ' · 剩余消耗额度 ' + money(s.remainingSpendFen)));
    if (autonomous) card.append(autonomousOptions(plan));
    if (rationale || reason) card.append(element('p', '', [rationale, reason].filter(Boolean).join(' ')));
    if (!s.windowReady) card.append(element('p', 'muted', '相邻两段约 5 分钟的读数尚不完整。'));
    card.append(comparison(plan));
    const review = reviews.get(plan.forecast?.review ?? assessment?.review);
    const note = [review, plan.forecast?.uncertainty === 'insufficient' ? '预测依据不足' : '', '整场预测仅供比较，无法归因到单个广告。'].filter(Boolean);
    card.append(element('p', 'form-message', note.join(' · ')));
    const summary = riskSummary(plan.risk, session.growth);
    if (summary) card.append(summary);
    if (!autonomous && plan.mode === 'shadow' && plan.simulation) card.append(simulation(plan.simulation, session.accountIds));
    const more = alternatives(session);
    if (more) card.append(more);
    if (state === 'pending') {
      const risk = candidate.action === 'budget' ? '批准后将复核本次上调，预算增加可能产生额外消耗。' :
        '出价受限的原因尚未核实，本次上调可能增加消耗和转化成本。';
      card.append(element('p', 'control-impact', risk), approval(session, busy, badge));
    }
    record.append(card);
  }

  return {append};
}
