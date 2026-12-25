import { setTimeout as delay } from 'node:timers/promises';
import { createConnection } from 'node:net';
import {secureConnection} from '../runtime/local-channel.mjs';
import { matchesAccount } from '../../support/oceanengine-ad-monitor-egolite/scripts/zhiqing-controls.mjs';
import { inspectTable, projectRoot } from '../../support/oceanengine-ad-monitor-egolite/scripts/zhiqing-ego.mjs';
import { beforePageDeadline, captureProjectReadback } from '../../support/oceanengine-ad-monitor-egolite/scripts/project-readback.mjs';

import {managedPageAdapter, managedPageOperation} from './platform-managed-page.mjs';
export {managedPageOperation} from './platform-managed-page.mjs';

const switchSelector = 'td.td-switch [data-auto-id="oc-switch"] .ovui-switch[data-e2e="switch"]';
const numeric = value => typeof value === 'string' && /^\d{1,180}$/u.test(value);
const fail = (code, message) => Object.assign(new Error(message), {code});
export const maxClickWindowMs = 8000;

function landing(scope) {
  // Do not navigate away from an editor, a human-owned tab, or an unverified account.
  const shown = el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const visible = (selector, root = document) => [...root.querySelectorAll(selector)].filter(shown);
  const headers = visible('.navigator-ocean-navigator-user-account-info-description-default');
  const id = headers.length === 1 && /^ID\s*[:：]\s*(\d+)$/iu.exec(headers[0].innerText.trim())?.[1];
  if (id !== scope.accountId) return false;
  const material = /\/std-drawer\/material\/(\d+)\/\d+\/video\/?$/u.exec(location.pathname);
  const drawers = visible('.ovui-drawer');
  if (material) {
    const ids = drawers.length === 1 && visible('.tag-text-info__text', drawers[0]).map(el => el.innerText.trim())
      .filter(text => /^项目\s*ID\s*[:：]/iu.test(text));
    if (!ids || ids.length !== 1 || ids[0].match(/[:：]\s*(\d+)$/u)?.[1] !== material[1]
        || visible('#std-drawer-add-material-btn', drawers[0]).length !== 1) return false;
    if (visible('button, [role="button"]', drawers[0]).some(el => /^(?:保存|确定|提交|发布)$/u.test(el.innerText.trim()))) return false;
  } else if (drawers.length) return false;
  const editors = '.ovui-modal, [data-dirty="true"], [data-unsaved="true"], .edit-budget, .edit-bid, [contenteditable="true"], textarea:not([readonly]), .ovui-popover input, .ovui-popover button, tr td input:not([readonly]):is([type="text"],[type="number"],:not([type]))';
  return !visible(editors).length && !visible('[role="dialog"], [aria-modal="true"]').some(el => !(material && el.contains(drawers[0])));
}

// Check identity, previous value, disabled state and dispatch in one synchronous DOM turn.
// A changed row cannot be toggled by a selector resolved after the check.
export function inspectOrClick({accountId, projectId, rootSelector, switchSelector, expected, click, expiresAt, day, measureClock, pageClock, validForMs, datedAddress}) {
  const shown = el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0 && getComputedStyle(el).visibility !== 'hidden';
  const visible = (selector, root = document) => [...root.querySelectorAll(selector)].filter(shown);
  const single = (selector, root) => { const nodes = visible(selector, root); return nodes.length === 1 ? nodes[0] : null; };
  const url = new URL(location.href);
  const header = single('.navigator-ocean-navigator-user-account-info-description-default');
  const table = single(rootSelector);
  const date = single('.oc-promotion-tool-bar');
  const filter = url.searchParams.getAll('filter');
  const params = url.searchParams;
  const validAddress = datedAddress === undefined
    ? [...params.keys()].every(k => ['aadvid','filter'].includes(k))
    : url.href === datedAddress && filter[0] === '{}' && params.size === (params.has('uuid') ? 5 : 4) &&
      params.get('st') === '%22' + day + '%22' && params.get('et') === params.get('st') &&
      new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Shanghai'}).format(Date.now()) === day;
  if (url.origin !== 'https://ad.oceanengine.com' || url.username || url.password || url.hash
      || !/^\/ad\/web\/std\/manage\/?$/u.test(url.pathname) || url.searchParams.getAll('aadvid').length !== 1
      || url.searchParams.get('aadvid') !== accountId || !validAddress
      || filter.length > 1 || (filter.length && !['{}','%7B%7D'].includes(filter[0]))
      || header?.innerText.trim().match(/^ID\s*[:：]\s*(\d+)$/iu)?.[1] !== accountId || !table || !date
      || single('input[placeholder="请选择开始日期"]', date)?.value !== day || single('input[placeholder="请选择结束日期"]', date)?.value !== day
      || single('input[placeholder="输入项目ID或名称后回车搜索"]', table)?.value !== ''
      || single('.oc-row-cascader input[readonly]', table)?.value !== '不限' || visible('.oc-filter-echo-item', table).length
      || visible('.ovui-modal, .ovui-drawer, [role="dialog"], [aria-modal="true"], .edit-budget, .edit-bid, [data-dirty="true"], [data-unsaved="true"], .ovui-popover input, .ovui-popover button').length
      || visible('[aria-busy="true"], .ovui-loading-mask, .ovui-skeleton, tr td textarea, tr td [contenteditable="true"], tr td input:not([readonly]):is([type="number"],[type="text"],:not([type]))', table).length) {
    throw new Error('当前页面、账户、日期、筛选或编辑状态与项目列表不符。');
  }
  const markers = visible('.oc-promotion-product-adinfo-id-wrap', table)
    .filter(el => el.innerText.trim().match(/^ID\s*[:：]\s*(\d+)$/iu)?.[1] === projectId);
  const row = markers.length === 1 && markers[0].closest('tr');
  const control = row && single(switchSelector, row);
  if (!control) throw new Error('无法唯一定位指定项目行的开关。');
  const on = control.classList.contains('ovui-switch--checked');
  const off = !!control.querySelector('.ovui-switch__thumb--to-unchecked');
  if (on === off) throw new Error('项目开关标记未知或冲突。');
  const disabled = !!control.closest('[disabled], [aria-disabled="true"], [aria-busy="true"], .ovui-switch--disabled, .ovui-switch--loading');
  const elapsed = pageClock && performance.now()-pageClock.start;
  const expired = pageClock && (performance.timeOrigin !== pageClock.origin || !Number.isFinite(elapsed) ||
    elapsed < 0 || !Number.isSafeInteger(validForMs) || validForMs <= 0 || elapsed >= validForMs);
  if (!click || disabled || on !== expected || expired || !Number.isSafeInteger(expiresAt) || Date.now() >= expiresAt) {
    return {observed:on, disabled, clicked:false,
      ...(measureClock && {pageClock:{origin:performance.timeOrigin,start:performance.now()}})};
  }
  control.click();
  return {observed:on, disabled:false, clicked:true};
}

const switchScanExpired = () => new Error('单项目定位超过 120 秒，请重新回读。');
async function stable(read, test, scanDeadline) {
  let last;
  const deadline = Math.min(Date.now() + 8000, scanDeadline);
  const expired = () => Date.now() >= scanDeadline ? switchScanExpired() : new Error('当天、无筛选的项目列表或页码未稳定。');
  while (Date.now() < deadline) {
    const value = await beforePageDeadline(deadline,read,expired);
    if (value && test(value)) {
      const signature = JSON.stringify([value.page,value.total,value.size,value.rows,value.sortKey,value.updated]);
      if (signature === last && Date.now() < deadline) return value;
      last = signature;
    } else last = undefined;
    const remaining = deadline - Date.now();
    if (remaining > 0) await delay(Math.min(120,remaining));
  }
  throw expired();
}

function readList(page, request, dated) {
  const {accountId, projectId, day, scanDeadline = Infinity} = request;
  return async (pageNo, before) => stable(() => inspectTable(page, 'projects', false, false, projectId ? [projectId] : []), view => {
    if (dated && !dated.matchesDatedProjectList(view.url, accountId, day)) {
      throw fail('EGO_PAGE_MISMATCH','项目列表的账户、日期或筛选条件已变化。');
    }
    const filter = new URL(view.url).searchParams.getAll('filter');
    const pages = Math.max(1, Math.ceil(view.total / view.size));
    return matchesAccount(view.url, accountId) && /^\/ad\/web\/std\/manage\/?$/u.test(new URL(view.url).pathname)
      && filter.length < 2 && (!filter.length || ['{}','%7B%7D'].includes(filter[0]))
      && view.scopeKnown && view.pagerKnown && !view.busy && view.account === accountId && view.start === day && view.end === day
      && view.search === '' && view.status === '不限' && view.items.length === 0 && (!pageNo || view.page === pageNo)
      && Number.isSafeInteger(view.total) && view.total >= 0 && Number.isSafeInteger(view.size) && view.size > 0
      && Number.isSafeInteger(view.page) && view.page >= 1 && view.page <= pages && Array.isArray(view.rows)
      && view.rows.length === Math.min(view.size, view.total - (view.page - 1) * view.size)
      && view.hasNext === (view.page < pages)
      && (view.total ? view.rows.every(r => numeric(r.id) && !before?.has(r.id)) : view.empty);
  },scanDeadline);
}

async function refreshList(page, request, dated) {
  const {accountId} = request;
  const current = await page.url();
  const valid = dated ? dated.matchesDatedProjectList(current, accountId, request.day) : matchesAccount(current, accountId);
  if (!valid || !await page.evaluate(landing, {accountId})) {
    throw fail('EGO_PAGE_MISMATCH','户号、标签或已有编辑内容无法核实，已保留现场。');
  }
  let address;
  if (dated) address = dated.projectListAddress(accountId, request.day);
  else {
    const clean = new URL('https://ad.oceanengine.com/ad/web/std/manage');
    clean.searchParams.set('aadvid', accountId);
    clean.searchParams.set('filter', '{}');
    address = clean.href;
  }
  const latest = await page.url();
  if (dated && latest !== current && (new URL(current).searchParams.has('uuid') ||
      !dated.matchesDatedProjectList(latest, accountId, request.day) || !new URL(latest).searchParams.has('uuid'))) {
    throw fail('EGO_PAGE_MISMATCH','刷新前项目列表地址已变化。');
  }
  if (latest === address) await page.reload();
  else await page.goto(address);
  const read = readList(page, request, dated);
  let view = await read();
  if (view.page !== 1) {
    await page.click(projectRoot + ' ul.ovui-page-turner li:text-is("1")', {label:'返回全量项目首页'});
    view = await read(1);
  }
  return view;
}

export async function readSwitch(page, request, options) {
  const dated = options?.beijingDate === true ? await import('../orgbravo/desktop-address.mjs') : null;
  const scanDeadline = Date.now() + 120_000;
  const scope = {...request,scanDeadline};
  const call = (method,...args) => beforePageDeadline(scanDeadline,()=>page[method](...args),switchScanExpired);
  // Table reads already have their shorter per-page deadline in stable().
  const initialPage = {url:()=>call('url'),reload:()=>call('reload'),goto:url=>call('goto',url),
    click:(...args)=>call('click',...args),
    evaluate:(fn,args)=>fn===landing ? call('evaluate',fn,args) : page.evaluate(fn,args)};
  let view = await refreshList(initialPage, scope, dated);
  const read = readList(page, scope, dated);
  const {total, size, sortKey, updated} = view;
  const seen = new Set();
  for (;;) {
    if (view.total !== total || view.size !== size || view.sortKey !== sortKey || view.updated !== updated
      || view.rows.some(r => seen.has(r.id)) || new Set(view.rows.map(r => r.id)).size !== view.rows.length) {
      throw new Error('翻页期间项目列表发生变化。');
    }
    for (const row of view.rows) seen.add(row.id);
    if (Date.now() >= scanDeadline) throw switchScanExpired();
    if (view.rows.some(r => r.id === request.projectId)) {
      const datedAddress = dated ? view.url : undefined;
      const row = await call('evaluate',inspectOrClick,{...request,rootSelector:projectRoot,switchSelector,click:false,datedAddress});
      return dated ? {...row, datedAddress} : row;
    }
    if (!view.hasNext) throw new Error('在本户无消耗筛选的项目列表中未找到指定项目。');
    // Each next page must advance by one within the original total and page size.
    await call('click',projectRoot + ' ul.ovui-page-turner > li:has(.ovui-page-turner__next-icon)', {label:'读取下一页项目'});
    view = await read(view.page + 1, seen);
  }
}

export async function clickPermit(socketPath,ready) {
  const secure = process.env.AI_OCEAN_STANDALONE==='1' || process.platform==='win32';
  if (!socketPath || (!secure && typeof socketPath !== 'string')) throw new Error('缺少本次开关提交通道。');
  const socket = secure ? secureConnection(socketPath) : createConnection(socketPath);
  socket.setTimeout(25_000,() => socket.destroy(new Error('看板未及时确认本次开关授权。')));
  let reply = '';
  try {
    if (ready!==undefined) socket.write(JSON.stringify(ready)+'\n');
    for await (const part of socket) {
      reply += part.toString('ascii');
      if (reply.length > 64) throw new Error('本次开关提交许可无效。');
    }
  } finally { socket.destroy(); }
  if (!reply) return null;
  const grant = JSON.parse(reply);
  if (!Number.isSafeInteger(grant.expiresAt) || !Number.isSafeInteger(grant.validForMs) ||
      grant.validForMs<1 || grant.validForMs>maxClickWindowMs) throw new Error('本次开关提交许可无效。');
  return grant;
}

// Premium controls can stay on their dedicated drawer route after a lost
// receipt. Admit that route only for this account and the frozen parent. The
// selected page adapter verifies the header, unique parent, active tab and
// control identity again in the DOM before reading or interacting with it.
export function matchesManagedTab(address,request) {
  const {accountId,action}=request;
  if (!action || action.accountId!==accountId || !numeric(accountId) || !numeric(action.projectId)) return false;
  if (matchesAccount(address,accountId)) return true;
  if (!['managedDraft','managedCommit','managedReadback'].includes(request.operation) ||
      !['createPremium','premiumRate','premiumSwitch'].includes(action.kind)) return false;
  let url;
  try {url=new URL(address);} catch{return false;}
  const route=/^\/ad\/web\/std\/manage\/std-drawer\/[a-zA-Z0-9_-]+\/(\d+)(?:\/[a-zA-Z0-9_-]+)*\/?$/u.exec(url.pathname);
  const filters=url.searchParams.getAll('filter');
  return url.origin==='https://ad.oceanengine.com' && !url.hash && !url.username && !url.password &&
    route?.[1]===action.projectId && url.searchParams.getAll('aadvid').length===1 &&
    url.searchParams.get('aadvid')===accountId && [...url.searchParams.keys()].every(k=>k==='aadvid'||k==='filter') &&
    filters.length<=1 && (!filters.length || ['{}','%7B%7D'].includes(filters[0]));
}

async function projectSwitchOperation(page, scope, checkPage) {
  if (scope.operation === 'read') {
    const result = await readSwitch(page, scope);
    await checkPage?.();
    return result;
  }
  const {socketPath,...pageScope} = scope;
  const args = {...pageScope, rootSelector:projectRoot, switchSelector, datedAddress:undefined};
  const ready = await page.evaluate(inspectOrClick, {...args,click:false,measureClock:true});
  if (ready.disabled || ready.observed !== scope.expected) return ready;
  if (!Number.isFinite(ready.pageClock?.origin) || !Number.isFinite(ready.pageClock.start)) throw new Error('无法核实提交页面的计时起点。');
  await checkPage?.();
  const grant = await clickPermit(socketPath);
  if (!grant) return ready;
  await checkPage?.();
  const effect = await page.evaluate(inspectOrClick, {...args,...grant,pageClock:ready.pageClock,click:true});
  if (effect.clicked) {
    const until = Date.now() + 3500;
    do {
      await delay(150);
      const value = await page.evaluate(inspectOrClick, {...args,click:false});
      if (value.observed !== scope.expected) break;
    } while (Date.now() < until);
  }
  await checkPage?.();
  return effect;
}

// Called in the ego-browser nodejs process; it never claims a user-controlled space.
export async function browserStep(api, request) {
  const {listTaskSpaces, taskSpace, claimTaskSpace, takeOverTaskSpace} = api;
  const {accountId, spaceId, spaceName} = request;
  if (request.roomBinding!==undefined) {
    const {openRoomSwitchPage}=await import('../simple/room-browser-control.mjs');
    const {page,check}=await openRoomSwitchPage(api,request);
    const day = new Intl.DateTimeFormat('en-CA', {timeZone:request.timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).format(Date.now());
    const scope = {...request, day};
    delete scope.roomBinding;
    return projectSwitchOperation(page,scope,check);
  }
  const spaces = await listTaskSpaces();
  const entry = spaces.find(item => item.id === spaceId);
  if (!entry || entry.name !== spaceName) throw fail('EGO_SPACE_MISMATCH','已登记的投放空间发生变化，请核对原空间编号。');
  if (request.operation === 'rebind') {
    if (!request.priorId || spaces.some(space => space.id === request.priorId)
      || spaces.filter(space => space.name === spaceName).length !== 1) {
      throw fail('EGO_SPACE_MISMATCH','原空间仍在或名称归属不唯一；请核对原工作区。');
    }
    let task;
    if (entry.ownership === 'agent') task = await taskSpace(spaceId);
    else if (entry.ownership === 'user') task = await claimTaskSpace(spaceId);
    else if (entry.ownership === 'agentDelegatedToUser') task = await takeOverTaskSpace(spaceId);
    else throw fail('EGO_USER_CONTROL','新编号的空间尚不能接收交回。');
    try {
      const tabs = await task.tabs();
      const matches = tabs.filter(tab => matchesAccount(tab.url, accountId));
      if (matches.length !== 1 || !['agent','unknown'].includes(matches[0].openedBy)
        || tabs.some(tab => tab.openedBy === 'agent' && tab !== matches[0] && tab.url !== 'about:blank')) {
        throw fail('EGO_PAGE_AMBIGUOUS','新编号没有唯一可核实的本户原标签。');
      }
      const page = matches[0].label ? task.page(matches[0].label) : await task.adopt(matches[0].page);
      if (!await page.evaluate(landing,{accountId})) throw fail('EGO_PAGE_MISMATCH','新编号标签顶栏与完整户号不符或有未保存编辑。');
      return {spaceId};
    } catch (error) {
      if (entry.ownership !== 'agent') await task.handOff();
      throw error;
    }
  }
  if (entry.ownership !== 'agent') throw fail('EGO_USER_CONTROL','请在原投放空间完成操作并明确交回。');
  const task = await taskSpace(spaceId);
  const managed=['managedDraft','managedCommit','managedReadback','materialSupplement','bidSupplement'].includes(request.operation);
  const matches = (await task.tabs()).filter(tab=>managed?matchesManagedTab(tab.url,request):matchesAccount(tab.url,accountId));
  if (matches.length !== 1 || !matches[0].label || !['agent','unknown'].includes(matches[0].openedBy)) {
    throw fail('EGO_PAGE_AMBIGUOUS','已绑定空间内未找到唯一的本户受控投放标签。');
  }
  const page = task.page(matches[0].label);
  const day = new Intl.DateTimeFormat('en-CA', {timeZone:request.timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).format(Date.now());
  const scope = {...request, day};
  if (request.operation==='bidSupplement') {
    const action=request.action;
    if (action?.kind!=='bid' || action.edition!=='standard' || !numeric(action.projectId) || action.accountId!==accountId ||
        !Number.isSafeInteger(action.expectedFen) || action.expectedFen<0) throw new Error('补证出价与本户父项目或原值不符。');
    const {readBidSupplement}=await import('./amount-actions.mjs');
    return readBidSupplement(page,action);
  }
  if (request.operation==='materialSupplement') {
    const action=request.action;
    if (!numeric(action?.materialId) || !numeric(action.projectId) || action.accountId!==accountId) throw new Error('补证素材与本户父项目不符。');
    const {readMaterialSupplement}=await import('../../support/oceanengine-ad-monitor-egolite-02e/scripts/material-action-page.mjs');
    return readMaterialSupplement(page,action);
  }
  if (['managedDraft','managedCommit','managedReadback'].includes(request.operation)) {
    const action=request.action;
    if (action?.accountId!==accountId || action.edition!=='standard') throw fail('EGO_PAGE_MISMATCH','动作与受控账户或版本不一致。');
    const adapter=await managedPageAdapter(action.kind);
    return managedPageOperation(page,request.operation,action,adapter,
      request.operation==='managedCommit' ? ready=>clickPermit(request.socketPath,ready) : undefined,maxClickWindowMs);
  }
  if (['read','click'].includes(request.operation)) return projectSwitchOperation(page,scope);
  if (request.operation === 'verify') {
    await refreshList(page, scope);
    return captureProjectReadback(page, request);
  }
  throw new Error('未知的看板控件操作。');
}
