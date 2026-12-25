import {setTimeout as delay} from 'node:timers/promises';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {matchesDatedProjectList, projectListAddress} from './desktop-address.mjs';
import {hasFields, isAccountId} from './client-validation.mjs';
import {blankWorkspaceTab} from '../../support/oceanengine-ad-monitor-egolite/scripts/workspace-name.mjs';
import {inspectTable} from '../../support/oceanengine-ad-monitor-egolite/scripts/zhiqing-ego.mjs';
import {beforePageDeadline} from '../../support/oceanengine-ad-monitor-egolite/scripts/project-readback.mjs';
import {inspectInventoryProjects, turnInventoryProjectPage} from '../../support/oceanengine-ad-monitor-egolite/scripts/inventory-project-list.mjs';
import {inspectTargetTasks, leaveTargetTasks, openTargetTasks, priceStatus, turnTargetTaskPage} from '../../support/oceanengine-ad-monitor-egolite/scripts/target-task-drawer.mjs';
import {knownPremiumStatus, readPremiumTaskDetail} from '../../support/oceanengine-ad-monitor-egolite-02e/scripts/premium-action-page.mjs';
import {premiumDOM} from '../../support/oceanengine-ad-monitor-egolite-02e/scripts/premium-form-page.mjs';

const failed = () => new Error('本机页面的归属、开关或任务设置未核实，请检查登录和页面状态。');
const emptyPrices = {rate: null, parentBidFen: null, taskBidFen: null};
const positive = n => Number.isSafeInteger(n) && n > 0;
const signature = view => JSON.stringify([view.page, view.total, view.size, view.hasNext, view.sortKey, view.updated,
  view.rows.map(({id, name, enabled, status}) => [id, name, enabled, priceStatus(status)])]);

function check(value) {
  if (!value) throw failed();
}

function limitedPage(page, day, deadline) {
  const call = (limit, fn) => {
    check(beijingDay(Date.now()) === day);
    return beforePageDeadline(Math.min(deadline, Date.now() + limit), fn, failed);
  };
  return {
    url: () => call(4000, () => page.url()),
    goto: url => call(15_000, () => page.goto(url, {timeout: 14_000})),
    click: (selector, options) => call(4500, () => page.click(selector, {...options, timeout: 4000})),
    evaluate(...args) {
      const fields = args[1];
      if (['open', 'inspect', 'leave'].includes(fields?.operation)) {
        // 旧抽屉在非翻页请求里也带有两个未定义的分页字段。
        const {number, expectedPage, ...request} = fields;
        check(number === undefined && expectedPage === undefined);
        args[1] = request;
      }
      return call(5000, () => page.evaluate(...args));
    },
  };
}

async function stablePage(read, wanted, previous, deadline) {
  const end = Math.min(deadline, Date.now() + 5000);
  const departed = new Set(previous?.rows.map(row => row.id));
  let last;
  while (Date.now() < end) {
    const view = await beforePageDeadline(end, read, failed);
    check(!view.blocked);
    if (view.scopeKnown && view.pagerKnown && !view.busy && (!wanted || view.page === wanted) &&
        !view.rows.some(row => departed.has(row.id))) {
      const key = signature(view);
      if (last !== undefined) {
        check(key === last);
        return view;
      }
      last = key;
    } else last = undefined;
    await delay(110);
  }
  throw failed();
}

async function locate({read, turn, id, task, deadline}) {
  let view = await stablePage(read, null, null, deadline);
  const {size, total, sortKey, updated} = view;
  check(positive(size) && positive(total) && total <= (task ? 20_000 : 5000) && Math.ceil(total / size) <= 1000);
  const advance = async number => {
    await turn(number, view);
    view = await stablePage(read, number, view, deadline);
    check(view.total === total && view.size === size && view.sortKey === sortKey && view.updated === updated);
  };
  if (view.page !== 1) await advance(1);
  const seen = new Set(), pages = [], names = new Map();
  let selected;
  for (;;) {
    check(view.page === pages.length + 1 && view.hasNext === (view.page < Math.ceil(total / size)) &&
      view.rows.length === Math.min(size, total - (view.page - 1) * size));
    pages.push(signature(view));
    for (const row of view.rows) {
      check(isAccountId(row.id) && !seen.has(row.id));
      seen.add(row.id);
      const name = row.name?.normalize('NFKC').replace(/\s+/gu, '');
      if (task) {
        check(name);
        names.set(name, (names.get(name) ?? 0) + 1);
      }
      if (row.id === id) selected = {row, name, page: view.page};
    }
    if (!view.hasNext) break;
    await advance(view.page + 1);
  }
  check(seen.size === total && selected && typeof selected.row.enabled === 'boolean');
  if (task) check(names.get(selected.name) === 1 && knownPremiumStatus(priceStatus(selected.row.status)));
  while (view.page !== selected.page) {
    await advance(view.page > selected.page ? 1 : view.page + 1);
    check(signature(view) === pages[view.page - 1]);
  }
  return {row: {...selected.row, page: view.page}, view};
}

function documentState() {
  const issue = /无权|暂无.{0,8}权限|权限不足|未授权|访问受限|请(?:重新)?登录|登录已过期|加载失败|请求失败|网络异常|(?:请求|访问|操作)(?:过于)?频繁|服务繁忙|限流|安全验证/u;
  const notices = [...document.querySelectorAll('[role="alert"], [aria-live="assertive"], .ovui-message, .ovui-notification')];
  const navigation = performance.getEntriesByType('navigation')[0];
  const blocked = navigation?.type === 'reload' || navigation?.redirectCount > 0 || issue.test(document.title) ||
    notices.some(el => el.getClientRects().length && issue.test(el.innerText));
  return {origin: performance.timeOrigin, address: location.href, blocked};
}

async function checkDocument(page, origin, address) {
  const state = await page.evaluate(documentState);
  check(!state.blocked && state.origin === origin && state.address === address);
}

async function projectSwitch(page, scope, view, address, drawerOpen) {
  const current = await inspectTable(page, 'projects', false, false, [scope.projectId], false);
  check(current?.url === address && (drawerOpen || current.scopeKnown) &&
    current.account === scope.accountId && current.start === scope.day &&
    current.end === scope.day && !current.busy && current.pagerKnown && current.search === '' &&
    current.status === '不限' && !current.items.length && current.page === view.page &&
    current.size === view.size && current.total === view.total && current.sortKey === view.sortKey &&
    current.updated === view.updated && current.hasNext === view.hasNext && current.rows.length === view.rows.length &&
    current.rows.every((entry, i) => entry.id === view.rows[i].id));
  return current.rows.find(entry => entry.id === scope.projectId)?.switchOn;
}

async function locateProject(page, scope, deadline) {
  const {accountId, day, projectId} = scope;
  const requested = projectListAddress(accountId, day);
  await page.goto(requested);
  const initial = await page.evaluate(documentState);
  const {origin} = initial;
  check(Number.isFinite(origin) && !initial.blocked);
  let address = requested, locked = false;
  // 平台可在首屏加载期间追加一次跟踪参数，首张可读表格即固定地址。
  function observe(current) {
    if (current === address) return;
    check(!locked && address === requested && current.startsWith(requested + '&uuid=') &&
      matchesDatedProjectList(current, accountId, day));
    address = current;
  }
  observe(initial.address);
  const list = {
    async url() {
      const state = await page.evaluate(documentState);
      check(!state.blocked && state.origin === origin);
      observe(state.address);
      return address;
    },
    async evaluate(...args) {
      const value = await page.evaluate(...args);
      if (value?.changedAddress !== undefined) observe(value.changedAddress);
      if (value?.url !== undefined) observe(value.url);
      return value;
    },
    async click(selector, options) {
      check(locked);
      await checkDocument(page, origin, address);
      return page.click(selector, options);
    },
  };
  const read = async () => {
    const view = await inspectInventoryProjects(list, scope);
    if (!view.scopeKnown || !view.pagerKnown || view.busy) return view;
    locked = true;
    const row = view.rows.find(entry => entry.id === projectId);
    if (row) row.enabled = await projectSwitch(list, scope, view, address, false);
    return view;
  };
  const project = await locate({read, turn: number => turnInventoryProjectPage(list, scope, number),
    task: false, id: projectId, deadline});
  return {origin, address, project};
}

async function checkParent(page, scope, project, address, drawerOpen) {
  check(await projectSwitch(page, scope, project.view, address, drawerOpen) === project.row.enabled);
}

async function enterTasks(page, scope, onProjectOpened) {
  await openTargetTasks({
    evaluate(...args) {
      const fields = args[1];
      check(args.length === 2 && fields?.operation === 'open');
      // 复用抽屉已有的只读日期分支，禁止自动改日期和重新加载。
      args[1] = {...fields, done: [...fields.done, 'refreshed']};
      return page.evaluate(...args);
    },
  }, scope, {onProjectOpened});
}

const missingQuote = '调控任务设置的出价没有明确金额或单位。';
const priceIssues = new Map([
  ['父项目行与任务表单的当前出价或单位不符。', 'parentBidFen'],
  ['无法核实增幅的百分比单位或绝对价的元单位。', 'rate'],
  ['调控出价的原项目、修改规则与任务设置三列不明确。', 'table'],
  ['未核实既有任务的计价方式。', 'table'],
]);

// 原读取器要求三个字段齐全。仅在它已核对表单身份并明确报告缺价时，保留同一行可独立辨认的值。
function incompletePrice() {
  const visible = (root, selector) => [...root.querySelectorAll(selector)]
    .filter(el => el.getClientRects().length && window.getComputedStyle(el).visibility !== 'hidden' &&
      !el.closest('[hidden],[aria-hidden="true"]'));
  const only = list => list.length === 1 ? list[0] : null;
  const text = el => el.innerText.normalize('NFKC').replace(/\s+/gu, '');
  const form = only(visible(document, '.oriented-control'));
  if (!form) return null;
  const head = only(visible(form, '.control-table > .table-header, .table > .table-row')
    .filter(el => [...el.children].slice(-3).map(text).join('|') === '当前项目设置|调控修改规则|调控任务设置'));
  if (!head) return null;
  const row = only(visible(head.parentElement, ':scope > .table-row')
    .filter(el => el.children.length >= 3 && /^出价(?::|\(元\)|$)/u.test(text(el.firstElementChild))));
  if (!row || ![3, 4].includes(row.children.length)) return null;
  const [parent, rule, task] = [...row.children].slice(-3);
  const input = only(visible(rule, '.oc-row-input-number input'));
  const modes = visible(form, '.ovui-radio-item--checked').map(text).filter(s => ['按百分比', '按绝对值'].includes(s));
  if (only(modes) !== '按百分比' || text(rule) !== '增幅%' || visible(task, 'input').length) return null;
  const amount = value => {
    const match = /^(\d+)(?:\.(\d{1,2}))?(元?)$/u.exec(value);
    if (!match || !match[3] && text(row.firstElementChild) !== '出价(元)') return null;
    const fen = Number(match[1] + (match[2] ?? '').padEnd(2, '0'));
    return Number.isSafeInteger(fen) && fen > 0 ? fen : null;
  };
  const percent = input?.value ?? '';
  const base = text(parent).replace(/^出价:/u, ''), quote = text(task);
  const rate = /^\d{1,14}(?:\.\d{1,14})?$/u.test(percent) ? Number(percent) : null;
  const parentBidFen = amount(base), taskBidFen = amount(quote);
  const absent = value => /^(?:[-—–]+|暂无|未设置)?(?:元)?$/u.test(value);
  if (parentBidFen === null && !absent(base) || taskBidFen === null && !absent(quote) ||
      rate === null && !absent(percent)) return null;
  return {rate, parentBidFen, taskBidFen};
}

async function readPrices(page, scope, row, deadline) {
  const hasEditor = await page.evaluate(() => [...document.querySelectorAll('.adjustTask .oc-promotion-operation-action-item')]
    .some(el => el.getClientRects().length && el.innerText.trim() === '编辑'));
  if (!hasEditor) return emptyPrices;
  let cancelled = false, missing, partial, priceError;
  const readonly = {
    async evaluate(...args) {
      const [fn, fields] = args;
      check(args.length === 2 && fields);
      if (fn !== premiumDOM) {
        check(fields.operation === 'inspect');
        return page.evaluate(...args);
      }
      check(fields.mode === 'read' && fields.pricingOnly === true && ['open', 'detail', 'cancel', 'afterCancel'].includes(fields.op));
      if (fields.op === 'cancel' && missing && missing !== 'table') {
        try { partial = await page.evaluate(incompletePrice); }
        catch { partial = null; }
      }
      if (fields.op !== 'detail') {
        const result = await page.evaluate(...args);
        if (fields.op === 'afterCancel' && result?.cleaned === true) cancelled = true;
        return result;
      }
      try {
        const result = await page.evaluate(...args);
        missing = result?.note === missingQuote ? 'taskBidFen' : null;
        return result;
      } catch (error) {
        priceError = error;
        const line = error?.message?.split('\n')[0].replace(/^(?:page\.evaluate: )?(?:Error: )?/u, '');
        missing = priceIssues.get(line);
        throw error;
      }
    },
  };
  let result;
  try {
    result = await readPremiumTaskDetail(readonly, scope, row, {
      pricingOnly: true, deadline: Math.min(deadline, Date.now() + 11_000),
    });
  } catch (error) {
    check(cancelled && missing && (error === priceError || error?.message === missingQuote));
    if (missing === 'table') return emptyPrices;
    check(partial && partial[missing] === null);
    return partial;
  }
  check(cancelled && result?.accountId === scope.accountId && result.projectId === scope.projectId &&
    result.taskId === row.id && result.name === row.name && result.enabled === row.enabled &&
    result.status === row.status && positive(result.parentBidFen) && positive(result.taskBidFen));
  const rate = result.pricingMode === 'percent' && typeof result.rate === 'string' ? Number(result.rate) : null;
  check(result.pricingMode === 'absolute' && result.rate === null || Number.isFinite(rate) && rate >= 0);
  return {rate, parentBidFen: result.parentBidFen, taskBidFen: result.taskBidFen};
}

function listAfterDrawer(address, drawer, projectId) {
  const list = new URL(address), current = new URL(drawer);
  if (current.search === list.search) return address;
  const uuid = list.searchParams.get('uuid');
  const suffix = '&uuid=' + uuid;
  const segment = current.pathname.match(/\/(\d+)\/audience$/u)?.[1];
  check(uuid && segment && address.endsWith(suffix));
  // 定向抽屉会把同一标识移到首位、展开空筛选，关闭后保留这两处变化。
  const query = '?uuid=' + uuid + '&' + list.search.slice(1, -suffix.length).replace('&filter=%7B%7D&', '&filter={}&');
  const base = list.origin + list.pathname;
  check(drawer === base + '/std-drawer/control/' + projectId + '/' + segment + '/audience' + query);
  return base + query;
}

async function inspect(page, scope, id, edition, deadline) {
  check(blankWorkspaceTab(await page.url()));
  const {origin, address, project} = await locateProject(page, scope, deadline);
  await checkParent(page, scope, project, address, false);
  await checkDocument(page, origin, address);
  if (edition === 'standard') return {enabled: project.row.enabled, ...emptyPrices};

  let opened = false, drawer, back;
  try {
    await enterTasks(page, scope, () => { opened = true; });
    check(opened);
    drawer = await page.url();
    back = listAfterDrawer(address, drawer, scope.projectId);
    return await inspectTask(page, scope, project, id, origin, drawer, deadline);
  } finally {
    if (opened) {
      drawer ??= await page.url();
      back ??= listAfterDrawer(address, drawer, scope.projectId);
      await checkDocument(page, origin, drawer);
      await leaveTargetTasks(page, scope);
      await checkParent(page, scope, project, back, false);
      await checkDocument(page, origin, back);
    }
  }
}

async function inspectTask(page, scope, project, id, origin, drawer, deadline) {
  await checkDocument(page, origin, drawer);
  const read = () => inspectTargetTasks(page, scope);
  const task = await locate({
    read, turn: (number, previous) => turnTargetTaskPage(page, scope, number, previous),
    task: true, id, deadline,
  });
  await checkParent(page, scope, project, drawer, true);
  await checkDocument(page, origin, drawer);
  const prices = await readPrices(page, scope, task.row, deadline);
  const after = await stablePage(read, task.view.page, null, deadline);
  check(signature(after) === signature(task.view));
  await checkParent(page, scope, project, drawer, true);
  await checkDocument(page, origin, drawer);
  return {enabled: task.row.enabled, ...prices};
}

export async function runInspectionPage(page, input) {
  check(hasFields(input, ['accountId', 'edition', 'id', 'projectId', 'day'], []));
  const {accountId, edition, id, projectId, day} = input;
  check([accountId, projectId, id].every(isAccountId) && beijingDay(Date.now()) === day &&
    (edition === 'standard' && id === projectId || edition === 'task' && id !== projectId));
  const deadline = Date.now() + 52_000;
  try {
    const result = await inspect(limitedPage(page, day, deadline), {accountId, projectId, day}, id, edition, deadline);
    check(Date.now() < deadline && beijingDay(Date.now()) === day);
    return result;
  } catch {
    throw failed();
  }
}
