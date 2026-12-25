const fields = ['budgetFen', 'bidFen'];
const amountKeys = ['maxValueFen', 'maxIncreaseFen', 'maxRoomIncreaseFen', 'maxAccountIncreaseFen'];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const invalid = () => new TypeError('调控金额上限、单次增量或累计上调额度无效。');

export function checkedManagedLimits(policy, isAmountFen) {
  if (!Object.hasOwn(policy, 'managedLimits')) return;
  const {managedLimits: limits, actions} = policy;
  if (!record(limits) || !Object.keys(limits).length || Object.keys(limits).some(key => !fields.includes(key))) throw invalid();
  const result = {};
  for (const field of fields) {
    if (!Object.hasOwn(limits, field)) continue;
    const rule = limits[field];
    if (!actions.includes(field) && !(field === 'bidFen' && actions.includes('rate')) ||
        !record(rule) || Object.keys(rule).length !== amountKeys.length + 1 ||
        !amountKeys.every(key => Object.hasOwn(rule, key) && isAmountFen(rule[key])) ||
        !Object.hasOwn(rule, 'maxIncreaseBps') || !positive(rule.maxIncreaseBps) || rule.maxIncreaseBps > 10_000) throw invalid();
    const {maxValueFen, maxIncreaseBps, maxIncreaseFen, maxRoomIncreaseFen, maxAccountIncreaseFen} = rule;
    result[field] = Object.freeze({maxValueFen, maxIncreaseBps, maxIncreaseFen, maxRoomIncreaseFen, maxAccountIncreaseFen});
  }
  return Object.freeze(result);
}

function checkBounds(limits, caps) {
  for (const [field, rule] of Object.entries(limits)) {
    const cap = caps?.[field];
    if (!cap || Object.keys(rule).some(name => rule[name] > cap[name])) throw invalid();
  }
}

export function checkedAccountLimits(policy, isAmountFen) {
  if (!Object.hasOwn(policy, 'accountLimits')) return;
  const {actions, managedLimits, accountLimits, controlAccountIds} = policy;
  if (!managedLimits || !record(accountLimits) || !Object.keys(accountLimits).length ||
      !Array.isArray(controlAccountIds)) throw invalid();
  const controlled = new Set(controlAccountIds), result = {};
  for (const [accountId, limits] of Object.entries(accountLimits)) {
    if (!controlled.has(accountId)) throw invalid();
    const rules = checkedManagedLimits({actions, managedLimits: limits}, isAmountFen);
    checkBounds(rules, managedLimits);
    result[accountId] = rules;
  }
  return Object.freeze(result);
}

export function checkedManualLimits(policy, isAmountFen) {
  if (!Object.hasOwn(policy, 'manualLimits')) return;
  const {manualLimits, actions} = policy;
  if (record(manualLimits) && !Object.keys(manualLimits).length) return Object.freeze({});
  const limits = checkedManagedLimits({actions, managedLimits: manualLimits}, isAmountFen);
  if (limits.budgetFen?.maxValueFen > policy.maxBudgetFen || limits.bidFen?.maxValueFen > policy.maxBidFen) throw invalid();
  return limits;
}

export function checkedManualAccountLimits(policy, isAmountFen) {
  if (!Object.hasOwn(policy, 'manualAccountLimits')) return;
  const {actions, controlAccountIds, manualLimits, manualAccountLimits} = policy;
  return checkedAccountLimits({actions, controlAccountIds, managedLimits: manualLimits, accountLimits: manualAccountLimits},
    isAmountFen);
}

function withLimits(policy, managedLimits, accountLimits) {
  // 人工路径不读取托管设置的动态 getter。
  const properties = Object.getOwnPropertyDescriptors(policy);
  properties.managedLimits = {value: managedLimits, enumerable: true};
  properties.accountLimits = {value: accountLimits, enumerable: true};
  return Object.create(Object.getPrototypeOf(policy), properties);
}

export function limitsForSource(policy, source) {
  if (source !== 'manual' || !policy || !Object.hasOwn(policy, 'manualLimits')) return policy;
  return withLimits(policy, policy.manualLimits, policy.manualAccountLimits);
}

export function limitsForAccount(limits, overrides, fundAccountMode) {
  const listed = fundAccountMode === 'listed';
  if (!limits || !overrides) return listed ? {} : limits;
  const effective = listed ? {} : {...limits};
  for (const [field, cap] of Object.entries(overrides)) {
    const rule = limits[field];
    if (rule) effective[field] = Object.fromEntries(Object.keys(rule).map(key => [key, Math.min(rule[key], cap[key])]));
  }
  return effective;
}

export function managedCeiling(policy, action, from, remaining) {
  if (!policy.actions.includes(action) || !positive(from)) return 0;
  const field = action === 'rate' ? 'bidFen' : action;
  const cap = field === 'bidFen' ? policy.maxBidFen : policy.maxBudgetFen;
  const absolute = action === 'rate' && cap === 0 ? from : cap;
  const rule = policy.managedLimits?.[field];
  if (!rule) return Math.min(absolute, from);
  const single = Number(BigInt(from) * BigInt(rule.maxIncreaseBps) / 10_000n);
  const left = remaining === undefined ? Infinity : positive(remaining[field]) ? remaining[field] : 0;
  const delta = Math.min(single, rule.maxIncreaseFen, rule.maxRoomIncreaseFen, rule.maxAccountIncreaseFen, left);
  return Math.min(absolute, Math.max(from, rule.maxValueFen), from + Math.min(delta, Number.MAX_SAFE_INTEGER - from));
}

export function equivalentBid(base, rate, observed) {
  if (!positive(base) || !positive(rate) || rate < 5 || rate > 50) return null;
  const product = BigInt(base) * BigInt(100 + rate);
  if (!observed && product % 100n) return null;
  const fen = (product + (observed ? 50n : 0n)) / 100n;
  return fen > 0n && fen < 2n ** 46n * 100n ? Number(fen) : null;
}

const limited = (mode, fen) => ['BUDGET_MODE_DAY', 'BUDGET_MODE_TOTAL'].includes(mode) && positive(fen);
const unlimited = (mode, fen) => mode === 'BUDGET_MODE_INFINITE' && fen == null;

export function taskBidAllowed(before, bid) {
  if (!positive(bid) || !positive(before.bidFen)) return false;
  const lower = bid <= before.bidFen;
  const own = before.budgetMode === 'BUDGET_MODE_SET' && positive(before.budgetFen) && bid <= before.budgetFen;
  const parent = limited(before.parentBudgetMode, before.parentBudgetFen) && bid <= before.parentBudgetFen;
  return (own || lower && unlimited(before.budgetMode, before.budgetFen)) &&
    (parent || lower && unlimited(before.parentBudgetMode, before.parentBudgetFen));
}

export function taskStateIssue(task) {
  const reasons = task.reasons ?? [];
  if (!Array.isArray(reasons) || task.id === task.projectId) return '定向溢价任务的归属或状态无效。';
  if (['DELETED', 'TERMINAL', 'FINISH'].includes(task.status) ||
      reasons.some(reason => ['ADJUST_DELETED', 'ADJUST_TERMINATED', 'PROJECT_DELETED',
        'PROJECT_TERMINATED', 'PROJECT_COMPLETED'].includes(reason))) {
    return '该定向溢价任务或所属项目已删除或已结束。';
  }
  if (!Object.hasOwn(task, 'status') && !Object.hasOwn(task, 'reasons')) return;
  const stopped = reasons.includes('DISABLE'), started = reasons.includes('ENABLE');
  if (!['ADJUSTING', 'UNADJUSTED'].includes(task.status) || stopped && started || reasons.includes('DISABLE_BY_QUOTA') ||
      (task.enabled ? stopped || !started && task.status !== 'ADJUSTING' : !stopped)) {
    return '定向溢价任务自身的开关状态未核实。';
  }
}

export function fixedPrice(row) {
  return row.settingType === 'ABSOLUTE' && row.bidField === 'cpa_bid' && row.cpaRateOnly === false &&
    row.rate === null && row.cpaBidRate === null && row.deepBidRate === null;
}

export function observedRate(value) {
  if (!Number.isFinite(value)) return null;
  const nearest = Math.round(value);
  return nearest >= 5 && nearest <= 50 && Math.abs(value - nearest) <= nearest * Number.EPSILON ? nearest : null;
}

export function rateMatches(task, parent) {
  const parentBidFen = parent.bidFen;
  if (Object.hasOwn(parent, 'bidField') && parent.bidField !== 'cpa_bid') return false;
  const rate = observedRate(task.cpaBidRate);
  return task.settingType === 'RATIO' && task.bidField == null && task.deepBidRate === null &&
    task.cpaRateOnly === true && rate !== null && observedRate(task.rate) === rate &&
    positive(parentBidFen) && positive(task.bidFen) && task.bidFen === equivalentBid(parentBidFen, rate, true);
}

export function linkedBidAllowed(detail, target, before) {
  if (target.edition !== 'standard') return true;
  const opening = target.enabled === true && before.enabled === false;
  if (!opening && !(target.bidFen > before.bidFen)) return true;
  return Array.isArray(detail.tasks) && detail.tasks.every(task => {
    if (task.projectId !== target.id) return true;
    if (task.enabled === false && ['DELETED', 'TERMINAL', 'FINISH'].includes(task.status)) return true;
    if (typeof task.enabled !== 'boolean' || taskStateIssue(task)) return false;
    return !task.enabled || !opening && fixedPrice(task) && positive(task.bidFen);
  });
}

export function activationAllowed(policy, edition, evidence, parentEnabled) {
  if (!record(evidence)) return false;
  const {budgetFen, bidFen, budgetMode, parentBudgetFen, parentBudgetMode, parentBidFen} = evidence;
  const budget = Math.min(policy.maxBudgetFen, policy.managedLimits?.budgetFen?.maxValueFen ?? 0);
  const price = Math.min(policy.maxBidFen, policy.managedLimits?.bidFen?.maxValueFen ?? 0);
  if (!positive(budgetFen) || !(budgetFen <= budget) || !positive(bidFen) || !(bidFen <= price)) return false;
  if (edition === 'standard' && !['bid', 'cpa_bid'].includes(evidence.bidField)) return false;
  if (edition === 'marketing') {
    if (parentEnabled === false) {
      if ((parentBudgetFen != null || parentBudgetMode != null) &&
          (!limited(parentBudgetMode, parentBudgetFen) || parentBudgetFen > budget)) return false;
      if ((parentBidFen != null || evidence.parentBidField != null) &&
          (!positive(parentBidFen) || parentBidFen > price || !['bid', 'cpa_bid'].includes(evidence.parentBidField))) return false;
    }
    const {bidField, pricing} = evidence;
    if (bidField === 'bid') {
      if (pricing != null && !['PRICING_CPC', 'PRICING_CPM'].includes(pricing)) return false;
    } else if (bidField !== 'cpa_bid' || pricing != null && !['PRICING_OCPC', 'PRICING_OCPM'].includes(pricing)) return false;
  }
  if (edition !== 'task') return limited(budgetMode, budgetFen);
  const verified = evidence.settingType === 'RATIO'
    ? rateMatches(evidence, {bidField: evidence.parentBidField, bidFen: parentBidFen})
    : fixedPrice(evidence);
  return verified && budgetMode === 'BUDGET_MODE_SET' && bidFen <= budgetFen && limited(parentBudgetMode, parentBudgetFen) &&
    parentBudgetFen <= budget && bidFen <= parentBudgetFen && positive(parentBidFen) && parentBidFen <= price;
}

export function managedChange(target, before) {
  if (Object.hasOwn(target, 'rate')) {
    const to = equivalentBid(before.parentBidFen, target.rate, false);
    if (!to) throw invalid();
    return {field: 'bidFen', from: before.bidFen, to};
  }
  const field = Object.hasOwn(target, 'budgetFen') ? 'budgetFen' : 'bidFen';
  return {field, from: before[field], to: target[field]};
}

export function managedAllowed(policy, target, before, remaining) {
  if (policy.collectionPaused || !Array.isArray(policy.actions)) return false;
  if (Object.hasOwn(target, 'enabled')) {
    if (target.enabled === false) return policy.actions.includes('disable');
    return target.enabled === true && policy.actions.includes('enable') &&
      activationAllowed(policy, target.edition, before?.activation, before?.parentEnabled);
  }
  const {field, from, to} = managedChange(target, before);
  const rate = Object.hasOwn(target, 'rate');
  if (field === 'budgetFen' && target.edition === 'marketing' && Math.abs(to - from) < 10_000) return false;
  if (rate && (target.rate > before.rate && to <= from ||
      equivalentBid(before.parentBidFen, before.rate, true) !== from)) return false;
  if (field === 'bidFen' && (rate || target.edition === 'task') && !taskBidAllowed(before, to)) return false;
  return positive(to) && to <= managedCeiling(policy, rate ? 'rate' : field, from, remaining);
}

export function increaseUsage() {
  const rooms = new Map(), accounts = new Map(), pairs = new Map();
  function charge(map, key, field, delta) {
    const used = map.get(key) ?? {budgetFen: 0, bidFen: 0};
    used[field] = Math.min(Number.MAX_SAFE_INTEGER, used[field] + delta);
    map.set(key, used);
  }
  function add(roomId, accountId, target, before, today) {
    const {field, from, to} = managedChange(target, before);
    if (!positive(from) || !positive(to)) throw invalid();
    if (to <= from) return;
    if (today) charge(accounts, accountId, field, to - from);
    if (!roomId) return;
    charge(rooms, roomId, field, to - from);
    charge(pairs, roomId + '/' + accountId, field, to - from);
  }
  function remaining(limits, roomId, accountId, except) {
    const result = {};
    const roomUsed = rooms.get(roomId), dayUsed = accounts.get(accountId), pairUsed = pairs.get(roomId + '/' + accountId);
    for (const [field, rule] of Object.entries(limits)) {
      let room = roomUsed?.[field] ?? 0, day = dayUsed?.[field] ?? 0, pair = pairUsed?.[field] ?? 0;
      if (except?.field === field && positive(except.to) && positive(except.from)) {
        const delta = except.to - except.from;
        if (delta > 0 && delta <= Math.min(room, day, pair) && Math.max(room, day, pair) < Number.MAX_SAFE_INTEGER) {
          room -= delta;
          day -= delta;
          pair -= delta;
        }
      }
      // 同场跨日不重置本户额度，同日换场仍计入本户上调总额。
      const account = Math.max(day, pair);
      result[field] = Math.max(0, Math.min(rule.maxRoomIncreaseFen - room, rule.maxAccountIncreaseFen - account));
    }
    return result;
  }
  return {add, remaining};
}

export function approvedLimits(policy, evidence, accountId) {
  policy = limitsForSource(policy, evidence.source);
  let limits = policy?.managedLimits;
  if (Object.hasOwn(evidence, 'managedLimits')) {
    if (!['manual', 'managed'].includes(evidence.source) || !policy?.policyVersion || !limits || !evidence.roomId) throw invalid();
    const empty = evidence.source === 'manual' && policy.manualLimits && !Object.keys(policy.manualLimits).length &&
      record(evidence.managedLimits) && !Object.keys(evidence.managedLimits).length;
    const declared = empty ? policy.manualLimits : checkedManagedLimits({actions: policy.actions, managedLimits: evidence.managedLimits},
      value => positive(value) && value < 2 ** 46 * 100);
    checkBounds(declared, limits);
    limits = declared;
  }
  if ((policy?.accountLimits || policy?.fundAccountMode === 'listed') && !accountId) throw invalid();
  const managedLimits = limitsForAccount(limits, policy?.accountLimits?.[accountId], policy?.fundAccountMode);
  return managedLimits === policy?.managedLimits ? policy : withLimits(policy, managedLimits, policy.accountLimits);
}
