import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { beforePageDeadline } from '../../oceanengine-ad-monitor-egolite/scripts/project-readback.mjs';
import { matchesProjectList } from '../../oceanengine-ad-monitor-egolite/scripts/zhiqing-controls.mjs';
import { inspectInventoryProjects, prepareInventoryProjects, turnInventoryProjectPage }
  from '../../oceanengine-ad-monitor-egolite/scripts/inventory-project-list.mjs';
import { inspectTargetTasks, leaveTargetTasks, openTargetTasks, priceStatus, turnTargetTaskPage }
  from '../../oceanengine-ad-monitor-egolite/scripts/target-task-drawer.mjs';
import { premiumDOM } from './premium-form-page.mjs';

const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
  .format(Date.now());
const id = v => typeof v === 'string' && /^\d{1,180}$/u.test(v);
const text = v => typeof v === 'string' && v.trim() === v && v.length > 0;
const knownStatus = v => text(v) && v.length <= 180 && !/^(?:[-—–…/]+|(?:未知|状态未知|未知状态|未核实|未记录|待核|加载中|获取中|暂无)(?:[.。…]*))$/u.test(v);
export { knownStatus as knownPremiumStatus };
const rate = v => typeof v === 'string' && /^(?:0|[1-9]\d{0,13})(?:\.\d{0,13}[1-9])?$/u.test(v);
const check = (ok, why) => { if (!ok) throw new Error(why); };
const expired = () => new Error('核实定向溢价任务已超时。');
const bounded = (end, fn) => beforePageDeadline(end, fn, expired);
const sameTask = (a, b, pricingOnly) => a.id === b.id && a.name === b.name && a.enabled === b.enabled &&
  (a.status === b.status || (pricingOnly && priceStatus(a.status) === priceStatus(b.status)));
const isRate = a => a.kind === 'premiumRate';
const observed = (a, d) => isRate(a) ? d.rate : d.enabled;
const target = a => isRate(a) ? a.targetRate : a.targetEnabled;
const original = a => isRate(a) ? a.expectedRate : a.expectedEnabled;
const context = a => ({ accountId: a.accountId, projectId: a.projectId, day: today() });
const dom = (page, ctx, op, extra = {}) => page.evaluate(premiumDOM, { ...ctx, op, ...extra });
const asInteger = v => { const [whole, fraction = ''] = v.split('.'); return BigInt(whole + fraction.padEnd(14, '0')); };

// Keep the proposal, unrelated account metadata and receipt bindings off the page.
function pageAction(a) {
  const { accountId, projectId, taskId, name, status, enabled, pricingMode, rate,
    parentBidFen, taskBidFen, audience, budget } = a.assetEvidence;
  return {
    kind: a.kind,
    ...(isRate(a)
      ? { expectedRate: a.expectedRate, targetRate: a.targetRate }
      : { expectedEnabled: a.expectedEnabled, targetEnabled: a.targetEnabled }),
    assetEvidence: { accountId, projectId, taskId, name, status, enabled, pricingMode, rate, parentBidFen, taskBidFen, audience, budget }
  };
}

function validateAction(a) {
  const e = a?.assetEvidence;
  check(a?.edition === 'standard' && ['premiumSwitch', 'premiumRate'].includes(a.kind) && [a.accountId, a.projectId, a.taskId].every(
    id) && !Object.hasOwn(a, 'materialId') &&
    e?.kind === a.kind && e.accountId === a.accountId && e.projectId === a.projectId && e.taskId === a.taskId && !Object.hasOwn(e,
      'materialId') &&
    typeof e.enabled === 'boolean' && knownStatus(e.status) && ['percent', 'absolute'].includes(e.pricingMode) &&
    (e.pricingMode === 'percent' ? rate(e.rate) : e.rate === null) && Number.isSafeInteger(e.parentBidFen) && e.parentBidFen > 0 &&
    Number.isSafeInteger(e.taskBidFen) && e.taskBidFen > 0 && ['regions', 'genders', 'ages'].every(k => Array.isArray(e.audience?.[
      k]) && e.audience[k].every(text)),
    '缺少本户、同一父项目和独立任务 ID 的溢价证据。');
  if (isRate(a)) check(e.pricingMode === 'percent' && a.expectedRate === e.rate && rate(a.targetRate) && a.targetRate !== a.expectedRate,
    '只支持已核实百分比任务的规范增幅，绝对价不能试填。');
  else check(a.expectedEnabled === e.enabled && typeof a.targetEnabled === 'boolean' && a.expectedEnabled !== a.targetEnabled,
    '任务开关原值或方向与证据不符。');
  const direction = isRate(a) ? (asInteger(a.targetRate) > asInteger(a.expectedRate) ? 'increase' : 'decrease') : (a.targetEnabled ?
    'enable' : 'pause');
  check(a.direction === undefined || a.direction === direction, '任务目标与授权方向不符。');
}

function validateTask(scope, task) {
  check(id(scope?.accountId) && id(scope.projectId) && /^\d{4}-\d{2}-\d{2}$/u.test(scope.day) &&
    id(task?.id) && (!task.projectId || task.projectId === scope.projectId) && text(task.name) && knownStatus(task.status) &&
    typeof task.enabled === 'boolean' && Number.isSafeInteger(task.page) && task.page > 0, '任务所属项目、名称、完整 ID、状态、日期或页码不明确。');
}

// The inventory owner already established cross-page uniqueness. Recheck this
// page before entering the editor, then verify the same row again after exit.
async function verifyRow(page, { scope, task, mode, pricingOnly }, deadline) {
  validateTask(scope, task);
  const inspect = () => inspectTargetTasks(page, scope);
  let view = await bounded(deadline, inspect);
  if (mode === 'read' && pricingOnly) {
    const until = Math.min(deadline, Date.now() + 1200);
    while (view?.busy && !view.blocked && (view.page == null || view.page === task.page) && Date.now() < until) {
      await delay(Math.min(85, Math.max(0, until - Date.now())));
      if (Date.now() >= until) break;
      view = await beforePageDeadline(until, inspect, () => new Error(view.reason || expired().message));
    }
  }
  const matches = view?.rows?.filter(r => r.id === task.id);
  check(view?.scopeKnown && view.pagerKnown && !view.busy && !view.blocked && view.page === task.page &&
    matches?.length === 1 && sameTask(matches[0], task, pricingOnly),
    view?.reason || '原任务在当前项目、页码或任务明细中不再唯一匹配。');
}

// A changed page number can precede the new body. Wait for two equal views,
// exclude IDs on the left page and retain the entire catalog for the return trip.
async function locateUnique({ id: wanted, read, turn, deadline, limit }) {
  async function stable(page, departed = new Set()) {
    const end = Math.min(deadline, Date.now() + 6000);
    let prev;
    while (Date.now() < end) {
      const v = await bounded(end, read);
      check(!v.blocked, v.reason || '无法核实任务或项目的归属和权限。');
      const ids = v.rows?.map(r => r.id) ?? [];
      if (v.scopeKnown && !v.busy && v.pagerKnown && (!page || v.page === page) && !ids.some(i => departed.has(i))) {
        check(Number.isSafeInteger(v.total) && v.total > 0 && v.total <= limit && Number.isSafeInteger(v.size) && v.size > 0 &&
          Number.isSafeInteger(v.page) && v.page > 0 && v.page <= Math.ceil(v.total / v.size) && v.hasNext === (v.page < Math.ceil(v.total / v.size)) &&
          ids.length === Math.min(v.size, v.total - (v.page - 1) * v.size) && ids.every(id) && new Set(ids).size === ids.length,
          '项目或任务不在可完整核实的分页清单内。');
        const sig = JSON.stringify([v.page, v.total, v.size, v.sortKey, v.updated, v.rows]);
        if (sig === prev) return v;
        prev = sig;
      } else prev = undefined;
      await delay(85);
    }
    throw new Error('未能稳定读取项目或任务表及其分页。');
  }
  const go = async (v, n) => { await bounded(deadline, () => turn(n)); return stable(n, new Set(v.rows.map(r => r.id))); };
  let view = await stable();
  if (view.page !== 1) view = await go(view, 1);
  const original = JSON.stringify([view.total, view.size, view.sortKey, view.updated]);
  const checked = () => check(JSON.stringify([view.total, view.size, view.sortKey, view.updated]) === original, '翻页时清单或排序已变化。');
  const seen = new Set(),
    pages = [];
  let found;
  for (;;) {
    checked();
    check(view.page <= 1000, '项目或任务列表已达到分页上限。');
    pages.push(JSON.stringify(view.rows));
    for (const row of view.rows) {
      check(!seen.has(row.id), '项目或任务 ID 跨页重复。');
      seen.add(row.id);
      if (row.id === wanted) found = { ...row, page: view.page };
    }
    if (!view.hasNext) break;
    view = await go(view, view.page + 1);
  }
  check(found && seen.size === view.total, '未在完整清单中找到唯一指定项目或任务。');
  while (view.page !== found.page) {
    view = await go(view, view.page > found.page ? 1 : view.page + 1);
    checked();
    check(JSON.stringify(view.rows) === pages[view.page - 1], '返回原对象时列表已变化。');
  }
  return found;
}

async function locate(page, scope, taskId, deadline) {
  const address = await bounded(deadline, () => page.url());
  const token = randomUUID();
  // The control tab can be rendered in-place without changing the list URL.
  // Both navigation helpers independently verify the account before acting.
  const hasDrawer = () => page.evaluate(() => [...document.querySelectorAll('.ovui-drawer')].some(el =>
    !el.closest('[hidden],[aria-hidden="true"]') && el.getBoundingClientRect().width > 0 &&
    el.getBoundingClientRect().height > 0 && getComputedStyle(el).visibility !== 'hidden'));
  const fromList = matchesProjectList(address, scope.accountId, false) && !await bounded(deadline, hasDrawer);
  if (fromList) {
    // This helper verifies the account and any existing editors before a full
    // document navigation, including when the target project had zero spend.
    await bounded(deadline, () => dom(page, { scope, token }, 'markList'));
    await bounded(deadline, () => prepareInventoryProjects(page, scope));
    await bounded(deadline, () => dom(page, { scope, token }, 'fresh'));
    await locateUnique({
      id: scope.projectId,
      read: () => inspectInventoryProjects(page, scope),
      turn: n => turnInventoryProjectPage(page, scope, n),
      deadline,
      limit: 5000
    });
  }
  await bounded(deadline, () => openTargetTasks(page, scope));
  const find = () => locateUnique({
    id: taskId,
    read: () => inspectTargetTasks(page, scope),
    turn: n => turnTargetTaskPage(page, scope, n),
    deadline,
    limit: 20000
  });
  let task = await find();
  if (!fromList) {
    await bounded(deadline, () => dom(page, { scope, task, token }, 'guardRefresh'));
    await bounded(deadline, () => page.reload());
    await bounded(deadline, () => dom(page, { scope, token }, 'fresh'));
    // The original task page can reopen with material boost selected.
    await bounded(deadline, () => openTargetTasks(page, scope));
    task = await find();
  }
  return task;
}

function makeContext(scope, task, mode) {
  return {
    scope: { accountId: scope.accountId, projectId: scope.projectId, day: scope.day },
    task: { id: task.id, name: task.name, status: task.status, enabled: task.enabled, page: task.page },
    token: randomUUID(),
    mode
  };
}

async function waitForm(page, ctx, op, deadline, extra = {}) {
  const end = Math.min(Date.now() + 4500, deadline);
  let previous, reason;
  const timeout = () => ctx.mode === 'read' && ctx.pricingOnly && op === 'detail' && reason ? new Error(reason) : expired();
  while (Date.now() < end) {
    const value = await beforePageDeadline(end, () => dom(page, ctx, op, { ...extra, deadline: end }), timeout);
    if (!value?.pending) {
      if (op === 'afterCancel') return value;
      const sig = JSON.stringify(value);
      if (sig === previous) return value;
      previous = sig;
    } else {
      previous = undefined;
      reason = value.note ?? reason;
    }
    await delay(60);
  }
  throw new Error(reason || '原任务表单或取消后的详情列表未稳定，保留现场。');
}

async function clean(page, ctx, deadline, alreadyCancelling = false) {
  if (!alreadyCancelling) await bounded(deadline, () => dom(page, ctx, 'cancel'));
  const result = await waitForm(page, ctx, 'afterCancel', deadline);
  await verifyRow(page, ctx, deadline);
  return result;
}

async function open(page, ctx, deadline) {
  await verifyRow(page, ctx, deadline);
  await bounded(deadline, () => dom(page, ctx, 'open', { deadline }));
}

// Close only a verified read-only drawer. A failure to restore the list after
// independent readback cannot undo the evidence or authorize a second click.
async function restoreList(page, scope) {
  try {
    await bounded(Date.now() + 5000, () => leaveTargetTasks(page, scope));
    return '';
  } catch { return '未能安全回到本户项目列表，已保留现场，请人工核对。'; }
}

export async function recoverPremiumRead(page,scope,{roomReadSpaceId}={}) {
  const deadline=Date.now()+6000;
  const previous=await bounded(deadline,()=>dom(page,{scope,mode:'read'},'identifyRead',{roomReadSpaceId}));
  if (previous) {
    validateTask(previous.scope,previous.task);
    await clean(page,previous,deadline,previous.alreadyCancelling);
    return previous.scope.projectId;
  }
  return null;
}

export async function readPremiumTaskDetail(page, scope, task, { deadline = Date.now() + 12_000, pricingOnly=false, roomReadSpaceId } = {}) {
  validateTask(scope, task);
  check(Number.isSafeInteger(deadline) && deadline > Date.now(), '任务详情读取已过期。');
  const ctx = makeContext(scope, task, 'read');
  ctx.pricingOnly=pricingOnly;
  if (pricingOnly && Number.isSafeInteger(roomReadSpaceId) && roomReadSpaceId>0) ctx.roomReadSpaceId=roomReadSpaceId;
  await open(page, ctx, deadline);
  try {
    return await waitForm(page, ctx, 'detail', deadline - 1000, {pricingOnly});
  } finally {
    await clean(page, ctx, deadline);
  }
}

function matchesEvidence(a, d, { after = false } = {}) {
  const e = a.assetEvidence;
  return d.accountId === e.accountId && d.projectId === e.projectId && d.taskId === e.taskId && (!e.name || d.name === e.name) &&
    d.pricingMode === e.pricingMode && d.parentBidFen === e.parentBidFen && ['regions', 'genders', 'ages'].every(k => JSON.stringify(e.audience[k]) === JSON.stringify(d.audience[k])) &&
    (!e.budget || (d.budget?.mode === e.budget.mode && d.budget.amountFen === e.budget.amountFen)) &&
    (isRate(a) ? d.enabled === e.enabled && d.status === e.status && (d.rate !== e.rate || d.taskBidFen === e.taskBidFen) :
      (after || d.status === e.status) && d.rate === e.rate && d.taskBidFen === e.taskBidFen);
}

async function read(page, a, after) {
  validateAction(a);
  const scope = context(a),
    deadline = Date.now() + 110_000;
  const row = await locate(page, scope, a.taskId, deadline);
  const data = await readPremiumTaskDetail(page, scope, row, { deadline });
  const value = observed(a, data),
    same = matchesEvidence(a, data, { after: after || value === target(a) });
  const cleanup = after || !same || value !== original(a) ? await restoreList(page, scope) : '';
  if (!after) check(same, '当前任务配置、状态、人群或父出价与冻结证据不符。' + cleanup);
  const verified = same && value === target(a);
  const yuan = fen => Math.trunc(fen / 100) + '.' + String(fen % 100).padStart(2, '0');
  const description = '任务开关' + (data.enabled ? '开启' : '关闭') + '，平台状态为' + data.status + '。父项目出价' + yuan(data.parentBidFen) +
    '元，' + (data.pricingMode === 'percent' ? '增幅' + data.rate + '%' : '按绝对值计价') + '，任务出价' + yuan(data.taskBidFen) + '元。';
  const note = description + (after && !verified ? '刷新后原任务未满足全部核实条件，请复核原指令。' : '') + cleanup;
  check(today() === scope.day, '任务读取跨越北京时间统计日，须重新核实。');
  return { ...data, page: row.page, day: scope.day, observed: value, note, ...(after && { verified }) };
}

async function prepareDraft(page, a, { mode, current }) {
  validateAction(a);
  check(['draft', 'commit'].includes(mode) && current?.day === today() && current.observed === original(a) && matchesEvidence(a,
      current),
    '任务原值、平台状态或本次准备方式不符。');
  const row = { id: a.taskId, name: current.name, status: current.status, enabled: current.enabled, page: current.page };
  const ctx = makeContext(context(a), row, mode),
    deadline = Date.now() + 16_000;
  await open(page, ctx, deadline);
  try {
    const before = await waitForm(page, ctx, 'detail', deadline);
    check(matchesEvidence(a, before) && observed(a, before) === original(a) && JSON.stringify(before.budget) === JSON.stringify(
        current.budget),
      '准备前任务旧值、预算或平台设置已变化。');
    const action = pageAction(a);
    const stage = await bounded(deadline, () => dom(page, ctx, 'stage', { action, deadline }));
    const preview = stage.switchReady ? before : await waitForm(page, ctx, 'preview', deadline, { action });
    return {
      ready: true,
      observed: original(a),
      preview: { ...before, observed: original(a), target: target(a), previewBidFen: preview.taskBidFen },
      state: { ctx, action: JSON.stringify(a) }
    };
  } catch (error) {
    try { await clean(page, ctx, deadline); } catch { throw new Error('任务准备失败，不能安全退出原表单，请人工核对现场。', { cause: error }); }
    const note = await restoreList(page, ctx.scope);
    if (note) throw new Error(error.message + ' ' + note, { cause: error });
    throw error;
  }
}

async function cancelDraft(page, a, prepared) {
  try {
    const state = prepared?.state;
    check(state && state.action === JSON.stringify(a), '任务准备记录不符。');
    if (state.released) await dom(page, state.ctx, 'finishSwitch');
    else await clean(page, state.ctx, Date.now() + 6000);
    const note = await restoreList(page, state.ctx.scope);
    return note ? { cleaned: false, note: '本次表单已退出。' + note } : { cleaned: true };
  } catch { return { cleaned: false, note: '无法证明当前仍是本次任务的编辑，请人工核对现场。' }; }
}

async function commitOnce(page, a, prepared, grant) {
  validateAction(a);
  const state = prepared?.state;
  if (!prepared?.ready || state?.ctx?.mode !== 'commit' || state.action !== JSON.stringify(a) || state.used) return { clicked: false };
  state.used = true;
  const action = pageAction(a);
  if (!isRate(a)) {
    // Re-read the original editor after the grant. Its only permissible button
    // is Cancel. Release it before checking and clicking the original row.
    const result = await dom(page, state.ctx, 'releaseSwitch', { action, grant });
    if (result.clicked === false) return result;
    await clean(page, state.ctx, Date.now() + 4500, true);
    state.released = true;
  }
  // Never translate a lost browser response to a definite non-click. The
  // bridge reconciles this receipt by readBack and cannot issue it again.
  return dom(page, state.ctx, isRate(a) ? 'save' : 'switch', { action, grant });
}
export const premiumPageAdapter = {
  readCurrent: (page, a) => read(page, a, false),
  prepareDraft,
  cancelDraft,
  commitOnce,
  readBack: (page, a) => read(page, a, true),
};
