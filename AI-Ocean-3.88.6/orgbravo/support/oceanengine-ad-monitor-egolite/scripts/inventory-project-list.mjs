import { setTimeout as delay } from 'node:timers/promises';
import { beforePageDeadline } from './project-readback.mjs';
import { blankWorkspaceTab } from './workspace-name.mjs';
import { matchesProjectList, projectListPath, unfilteredProjectScope } from './zhiqing-controls.mjs';
import { inspectTable, projectRoot } from './zhiqing-ego.mjs';

export const inventoryLoginMessage='巨量引擎盘点页要求登录。请在 Ego Lite 重新登录有权查看该广告户的账号，盘点会自动重试。';
const searchBox = projectRoot + ' input[placeholder="输入项目ID或名称后回车搜索"]';
const unknown = (reason, blocked = false) => ({scopeKnown:false, pagerKnown:false, busy:false, blocked,
  page:null, size:null, total:null, hasNext:null, empty:false, rows:[], reason});

function checkScope({accountId, day}) {
  if (typeof accountId !== 'string' || !/^\d{1,180}$/u.test(accountId) ||
      typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(day)) throw new TypeError('需要完整数字户号和统计日期。');
}

// Only the verified list's identity and query controls may be used to leave or
// paginate a page. The performance reader deliberately has a different filter.
export function projectSurface({address, accountId, projectRoot}) {
  const visible = el => !el.closest('[hidden],[aria-hidden="true"]') && el.getBoundingClientRect().width > 0 &&
    el.getBoundingClientRect().height > 0 && getComputedStyle(el).visibility !== 'hidden';
  const shown = (selector, root = document) => [...root.querySelectorAll(selector)].filter(visible);
  const text = el => el?.innerText.trim() ?? '';
  const one = nodes => nodes.length === 1 ? nodes[0] : null;
  const refuse = reason => ({reason, blocked:true});
  const pending = reason => ({reason, pending:true});
  // The portal attaches a tracking UUID after navigation. Discard this read and
  // let the next iteration validate the entire new URL and account again.
  if (location.href !== address) return {...pending('项目列表地址在核实时发生变化。'), changedAddress:location.href};
  const issues = /(?:无(?:查看|访问|查询|操作)?权限|无权(?:访问|查看)|(?:没有|暂无|缺少).{0,12}权限|未获(?:得)?授权|权限不足|未授权|访问受限|请(?:重新)?登录|登录已过期|扫码登录|请完成(?:安全|滑块)验证|加载失败|请求失败|网络(?:异常|错误)|(?:请求|访问|操作)(?:过于)?频繁|服务繁忙|限流)/u;
  if (issues.test(document.title) || /登录|安全验证/u.test(document.title) || shown('input[type="password"]').length) {
    return refuse('项目页面提示登录、权限或加载异常。');
  }
  if (!document.body) return pending('项目列表尚未载入。');
  // Error messages can be unlabelled siblings of a perfectly formed empty table.
  // User-supplied project names in actual data rows are not error messages.
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!issues.test(node.nodeValue)) continue;
    const el = node.parentElement;
    if (el && !el.closest('script,style') && !el.closest('tr')?.querySelector('.oc-promotion-product-adinfo-id-wrap') && visible(el)) {
      return refuse('项目页面提示登录、权限或加载异常。');
    }
  }
  const editing = '.ovui-drawer, .ovui-modal, [role="dialog"], [aria-modal="true"], .oriented-control, .edit-budget, .edit-bid,' +
    ' [data-dirty="true"], [data-unsaved="true"], [contenteditable="true"], textarea:not([readonly]),' +
    ' .ovui-popover input, .ovui-popover button, tr td input:not([readonly]):is([type="text"],[type="number"],:not([type]))';
  if (shown(editing).length) return refuse('项目页面有抽屉、弹窗或未保存编辑。');
  const roots=shown(projectRoot);
  if (roots.length>1) return refuse('尚未核实唯一的通投项目表。');
  const headers = shown('.navigator-ocean-navigator-user-account-info-description-default');
  if (!headers.length) return pending('尚未显示投放户号。');
  const ids = [...text(one(headers)).matchAll(/(?:^|\s)ID\s*[:：]\s*(\d+)(?=\s|$)/giu)];
  if (ids.length !== 1 || ids[0][1] !== accountId) return refuse('顶栏完整户号不符或不唯一。');
  if (!roots.length) return pending('尚未核实唯一的通投项目表。');
  const [root]=roots;
  const busy = shown('[aria-busy="true"],.ovui-loading-mask,.ovui-skeleton,.ovui-table__loading', root).length > 0;
  const emptyLabel = /^(?:暂无数据|暂无记录|暂无项目|无数据)$/u;
  let empty = shown('.ovui-table__body-wrapper, .ovui-empty, .ovui-table__body-wrapper tr', root)
    .some(el => emptyLabel.test(text(el)));
  if (!empty && !busy && !root.matches('[aria-busy="true"]')) {
    // The project table can mount its empty message beside its zero-row body.
    const overlay = one(shown('.oc-table-wrapper[data-e2e="oc_emptyKey_ad/web/std/manage"] > ' +
      '.ovui-table__container > .ovui-table__empty-wrapper', root));
    if (overlay && text(one(shown('.table-no-data-text', overlay))) === '暂无项目') {
      const table = overlay.parentElement;
      const body = one(table.querySelectorAll(':scope > .ovui-table__body-wrapper > table.ovui-table > tbody'));
      const head = one(shown(':scope > .ovui-table__head-wrapper', table));
      empty = body?.rows.length === 0 && Boolean(head && one(shown('thead .ovui-th', head)
        .filter(cell => text(cell) === '项目名称')));
    }
  }
  const nonemptySummary = shown('tr.ovui-t-summary', root).some(row =>
    [...text(row).matchAll(/共\s*([\d,]+)\s*项/gu)].some(match => Number(match[1].replaceAll(',', '')) > 0));
  const names = [];
  for (const marker of shown('.ovui-table__body-wrapper .oc-promotion-product-adinfo-id-wrap', root)) {
    const label = text(marker);
    const id = /^ID\s*[:：]\s*(\d{1,180})$/iu.exec(label)?.[1];
    const lines = text(marker.closest('td')).split(/\n/u).map(line => line.trim()).filter(Boolean);
    if (id && lines.indexOf(label) > 0) names.push([id, lines[0]]);
  }
  // Footer numbers must come from the current project's own visible pager.
  const pagers = shown('.ovui-pagination', root);
  const pager = one(pagers);
  const totalLabel = pager && /^共\s*(\d+|\d{1,3}(?:,\d{3})+)\s*条记录$/u.exec(text(one(shown('.ovui-page-total', pager))));
  const total = totalLabel ? Number(totalLabel[1].replaceAll(',', '')) : null;
  return {ready:true, busy, total, names, hasPager:pagers.length > 0, empty:empty && !nonemptySummary};
}

async function readSurface(page, scope) {
  const address = await page.url();
  const problem = value => inventoryLoginTransfer(value) ? inventoryLoginMessage :
    matchesProjectList(value, scope.accountId, false, scope.day) ? null : '当前地址不是本户智擎通投项目列表。';
  const invalid=problem(address);
  if (invalid) return {reason:invalid,blocked:true};
  const surface = await page.evaluate(projectSurface, {address, accountId:scope.accountId, projectRoot});
  const redirected=surface.changedAddress!==undefined && problem(surface.changedAddress);
  return redirected ? {reason:redirected,blocked:true} : {address,...surface};
}

async function readList(page, scope, switches = false) {
  const {address,...surface}=await readSurface(page,scope);
  if (!surface.ready) return unknown(surface.reason, surface.blocked);
  const view = await inspectTable(page, 'projects', false, false, switches ? true : [], false);
  if (!view?.scopeKnown || view.url !== address || view.account !== scope.accountId) return unknown('项目表、户号或范围控件尚未核实。');
  const scopeKnown = unfilteredProjectScope(view, scope.accountId, scope.day);
  const busy = surface.busy || view.busy;
  const empty = scopeKnown && !busy && view.total === 0 && view.empty && surface.empty;
  const pages = Math.max(1, Math.ceil(view.total / view.size));
  const pagerKnown = scopeKnown && !busy && view.pagerKnown && Number.isSafeInteger(surface.total) &&
    surface.total === view.total && Number.isSafeInteger(view.size) && view.size > 0 &&
    Number.isSafeInteger(view.page) && view.page > 0 && view.page <= pages &&
    view.hasNext === (view.page < pages) && (view.total > 0 || empty);
  const names = new Map(surface.names);
  return {...view, ready:true, scopeKnown, pagerKnown, busy, empty,
    rows:scopeKnown && !busy ? view.rows.map(({id,switchOn}) => ({id,...(names.has(id) && {name:names.get(id)}),
      ...(switches && {enabled:switchOn ?? null})})) : [],
    ...(!scopeKnown && {reason:'项目列表的统计日期、搜索、状态或消耗等筛选未核实。'})};
}

export async function inspectInventoryProjects(page, scope, {switches=false}={}) {
  checkScope(scope);
  const view = await readList(page, scope, switches);
  if (!view.scopeKnown) return {...unknown(view.reason, view.blocked), busy:view.busy};
  const {scopeKnown, pagerKnown, busy, page:current, size, total, hasNext, empty, rows, sortKey, updated} = view;
  return {scopeKnown, pagerKnown, busy, page:current, size, total, hasNext, empty, rows, sortKey, updated};
}

async function waitForProjectView(read, accept) {
  const deadline = Date.now() + 8000;
  let reason = '项目查询条件未稳定。';
  const expired = () => new Error(reason);
  for (;;) {
    const view = await beforePageDeadline(deadline, read, expired);
    if (view.blocked) throw new Error(view.reason);
    if (accept(view)) return view;
    reason = view.reason || reason;
    await delay(Math.min(120, Math.max(0, deadline - Date.now())));
  }
}

function waitForList(page, scope, accept) {
  return waitForProjectView(() => readList(page,scope), view => view.ready && !view.busy && accept(view));
}

export function inventoryLoginTransfer(address) {
  let url;
  try { url=new URL(address); } catch { return false; }
  return url.origin==='https://business.oceanengine.com' && !url.username && !url.password && !url.hash &&
    url.pathname==='/bp/api/common/transfer' && url.searchParams.size===2 &&
    url.searchParams.has('appKey') && url.searchParams.has('scene');
}

// This runs only on the caller's verified agent-owned inventory tab.
export async function prepareInventoryProjects(page, scope, loginTransfer, {useLoadedList=false}={}) {
  checkScope(scope);
  const {accountId, day} = scope;
  let address = await page.url();
  if (loginTransfer!==undefined && (address!==loginTransfer || !inventoryLoginTransfer(address))) {
    throw new Error('重新打开本户盘点页前，专用标签地址已变化。');
  }
  if (!blankWorkspaceTab(address) && loginTransfer===undefined) {
    if (!matchesProjectList(address, accountId, false, day)) throw new Error('现有标签不是本户智擎项目列表。');
    const surface = await waitForProjectView(async () => {
      const view = await readSurface(page,scope);
      if (!view.ready && !view.pending) throw new Error(view.reason);
      return view;
    }, view => view.ready);
    address=surface.address;
  }
  const clean = new URL(projectListPath, 'https://ad.oceanengine.com');
  clean.searchParams.set('aadvid', accountId);
  clean.searchParams.set('filter', '{}');
  if (!useLoadedList || !matchesProjectList(address, accountId, true, day)) {
    if (address === clean.href) await page.reload();
    else await page.goto(clean.href);
  }
  let view = await waitForList(page, scope, () => true);
  if (view.scopeKnown) return;

  if (view.start !== day || view.end !== day) {
    await page.click('.oc-promotion-tool-bar input[placeholder="请选择开始日期"]', {label:'打开项目统计日期'});
    await page.click('.oc-range-picker-shortcut-item:text-is("今天")', {label:'选择今天'});
    view = await waitForList(page, scope, v => v.start === day && v.end === day);
  }
  if (view.search !== '') {
    await page.fill(searchBox, '');
    await page.press(searchBox, 'Enter');
    view = await waitForList(page, scope, v => v.search === '');
  }
  if (view.status !== '不限') {
    await page.click(projectRoot + ' .oc-row-cascader input[readonly]', {label:'打开项目状态筛选'});
    await page.click(':is(.ovui-cascader-panel__selection-item, [role="option"]):text-is("不限")', {label:'选择全部项目状态'});
    view = await waitForList(page, scope, v => v.status === '不限');
  }
  if (view.items.length) {
    const filter = '.ovui-modal:has-text("项目消耗"):has-text("重置筛选项")';
    await page.click(projectRoot + ' [data-e2e="project_more_filter__promotionMoreFilter"] button', {label:'打开项目更多筛选'});
    await page.click(filter + ' :text-is("重置筛选项")', {label:'清空项目列表筛选'});
    await page.click(filter + ' button:text-is("确定")', {label:'确认项目查询筛选'});
  }
  // The query controls can echo earlier than the table; verify a new document.
  await waitForList(page, scope, v => v.scopeKnown);
  await page.reload();
  await waitForList(page, scope, v => v.scopeKnown);
}

export async function turnInventoryProjectPage(page, scope, number) {
  const view = await inspectInventoryProjects(page, scope);
  const pages = Math.max(1, Math.ceil(view.total / view.size));
  if (!view.scopeKnown || view.busy || !view.pagerKnown || !Number.isSafeInteger(view.page) ||
      !Number.isSafeInteger(number) || number < 1 || number > pages) throw new Error(view.reason || '项目分页未核实。');
  if (number === view.page) return;
  const pager = projectRoot + ' .ovui-pagination ul.ovui-page-turner > li:not(.ovui-page-turner__item--disabled):not([aria-disabled="true"]):not([disabled])';
  const target = number === view.page + 1 && view.hasNext ? ':has(.ovui-page-turner__next-icon)' : ':text-is("' + number + '")';
  await page.click(pager + target, {label:'进入项目第 ' + number + ' 页'});
}
