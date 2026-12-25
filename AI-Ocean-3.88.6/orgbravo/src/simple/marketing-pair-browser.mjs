import {setTimeout as delay} from 'node:timers/promises';
import {clickPermit, maxClickWindowMs} from '../dashboard/platform-page.mjs';
import {openReadOnlySpace} from '../dashboard/readonly-browser-space.mjs';
import {companies} from '../dashboard/company-accounts.mjs';
import {evidenceLifetimeMs} from '../dashboard/analysis-evidence.mjs';
import {beforePageDeadline} from '../../support/oceanengine-ad-monitor-egolite/scripts/project-readback.mjs';
import {blankWorkspaceTab} from '../../support/oceanengine-ad-monitor-egolite/scripts/workspace-name.mjs';

const origin = 'https://ad.oceanengine.com';
const paths = {project:'/promotion/promote-manage/project', promotion:'/promotion/promote-manage/ad'};
const layers = ['project','promotion'];
const beijingDay = new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const states = {project:'projectEnabled',promotion:'promotionEnabled'};
const fullId = value => typeof value === 'string' && /^\d{1,64}$/u.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const unavailable = message => Object.assign(new Error(message),{code:'EGO_MARKETING_PAIR_UNAVAILABLE'});
const expired = () => unavailable('标准版项目和单元清单未能在规定时间内核实。');
const statusResult = (status, snapshot, note) => ({status,snapshot,note});

function scopeOf(input) {
  const {company, accountId, edition, projectId, promotionId} = input ?? {};
  if (!companies.includes(company) || edition !== 'marketing' || ![accountId,projectId,promotionId].every(fullId) || projectId === promotionId) {
    throw new TypeError('标准版调控需要已登记的企业、完整户号、项目 ID 和单元 ID。');
  }
  return {company,accountId,edition,projectId,promotionId};
}

function listUrl(accountId, layer) {
  const url = new URL(paths[layer],origin);
  url.searchParams.set('aadvid',accountId);
  return url.href;
}

function matchesList(address, {accountId}, layer) {
  try {
    const url = new URL(address);
    return url.origin === origin && !url.username && !url.password && !url.hash &&
      url.pathname.replace(/\/$/u,'') === paths[layer] && url.searchParams.getAll('aadvid').length === 1 &&
      url.searchParams.get('aadvid') === accountId;
  } catch { return false; }
}

// The final scope, row, budget, original switch and browser clock are checked
// in the same DOM turn as the click. This code has no access to the Node process.
function inspectList({autonomous = false,accountId, projectId, promotionId, layer, day, path, act, pageClock, permit, signature, budgetFen, maxAgeMs, minimumUpdatedAt = 0}) {
  const shown = node => Boolean(node.getBoundingClientRect().width && node.getBoundingClientRect().height &&
    !node.closest('[hidden],[aria-hidden="true"]') && getComputedStyle(node).visibility === 'visible');
  const visible = (selector, root = document) => [...root.querySelectorAll(selector)].filter(shown);
  const single = (selector, root) => {
    const nodes = visible(selector, root);
    return nodes.length === 1 ? nodes[0] : null;
  };
  const text = node => node?.innerText?.normalize('NFKC').trim() ?? '';
  const label = node => text(node).replace(/\s/gu,'');
  const id = value => /^\d{1,64}$/u.test(value ?? '');
  const waiting = message => ({waiting:message});
  const nameColumn = layer === 'project' ? '项目名称' : '单元名称';
  const budgetColumn = layer === 'project' ? '项目预算' : '单元预算';
  const addr = new URL(location.href);
  const headersForAccount = visible('[data-e2e="ad__navigatorUser_dropdown_button_container"]');
  const header = headersForAccount.length === 1 ? headersForAccount[0] : null;
  const accountMarkers = header ? visible('.navigator-ocean-oc-typography-value-int',header)
    .map(node => /^ID\s*:\s*(\d+)$/iu.exec(text(node))?.[1]).filter(Boolean) : [];
  const pageAccountId = accountMarkers.length === 1 ? accountMarkers[0] : null;
  const wrongAddress = addr.origin !== 'https://ad.oceanengine.com' || addr.username || addr.password || addr.hash ||
    addr.pathname.replace(/\/$/u,'') !== path || addr.searchParams.getAll('aadvid').length !== 1 || addr.searchParams.get('aadvid') !== accountId;
  if (headersForAccount.length > 1 || accountMarkers.length > 1 || wrongAddress || (pageAccountId && pageAccountId !== accountId)) {
    return {blocked:'标准版地址或顶栏广告户不符，或顶栏有多个完整户号。'};
  }
  const blockedControls = '.ovui-modal,.oc-more-filter-modal,.info-drawer,[role="dialog"],[aria-modal="true"],input[type="password"],'+
    '[data-dirty="true"],[data-unsaved="true"],.edit-budget,.edit-bid,tr td [contenteditable="true"],'+
    'tr td textarea,tr td input:not([readonly]):is([type="text"],[type="number"],:not([type]))';
  const failed = /^(?:无(?:查看|访问|查询|操作)?权限|权限不足|未授权|请(?:重新)?登录|登录已过期|扫码登录|安全验证|加载失败|请求失败|网络异常|服务繁忙|限流)/u;
  if (visible(blockedControls).length || failed.test(document.title) || visible('main p,[role="alert"],.ovui-empty__description,.ovui-message').some(node => failed.test(text(node)))) {
    return {blocked:'标准版列表有编辑、确认、登录、权限或加载异常。'};
  }
  if (!header || pageAccountId !== accountId || document.readyState === 'loading') return waiting('尚未取得唯一可见的顶栏完整户号。');
  if (act === 'landing') return {landed:true};
  for (const [key, raw] of addr.searchParams) {
    if (addr.searchParams.getAll(key).length !== 1) return waiting('管理页地址存在重复的筛选参数。');
    if (['aadvid','uuid'].includes(key)) continue;
    let value;
    try { value = JSON.parse(raw); }
    catch { try { value = JSON.parse(decodeURIComponent(raw)); } catch { return waiting('管理页地址含无法识别的范围。'); } }
    if (['filter_st','filter_et'].includes(key) && value === day) continue;
    if (['filter_project_status','filter_promotion_status'].includes(key) && Array.isArray(value) &&
        value.length === 1 && (value[0] === -1 || value[0] === '-1')) continue;
    return waiting('管理页地址还有未核实的筛选或日期条件。');
  }

  const tables = visible('table');
  const headers = tables.filter(table => [...(table.rows[0]?.cells ?? [])].some(cell => label(cell) === nameColumn));
  const table = headers.length === 1 ? headers[0] : null;
  const root = table?.closest('.oc-table-wrapper') ?? table?.closest('.ovui-table__container');
  const more = single('[data-e2e="morefilter__promotionMoreFilter"]');
  const starts = single('input[placeholder="请选择开始日期"]');
  const ends = single('input[placeholder="请选择结束日期"]');
  if (!root || !more || text(more) !== '更多筛选' || !starts || !ends) return waiting('管理页缺少唯一可核实的名称表头、日期框或更多筛选。');
  if (starts.value !== day || ends.value !== day) return waiting('管理页起止日期与北京时间当天不符。');
  let toolbar = more.parentElement;
  while (toolbar && !toolbar.contains(root)) toolbar = toolbar.parentElement;
  if (!toolbar || toolbar === document.body) return waiting('未能确认工具栏与本层管理列表属于同一区域。');
  const before = (a, b) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  const outsideToolbar = 'aside,nav,header,footer,[role="dialog"],[role="menu"],[role="tooltip"],table';
  const filters = layer === 'project' ? ['项目状态'] : ['项目状态','单元状态'];
  const statusControls = new Map();
  const cursor = document.createTreeWalker(toolbar,NodeFilter.SHOW_TEXT);
  for (let node = cursor.nextNode(); node && before(node,table); node = cursor.nextNode()) {
    const parent = node.parentElement;
    if (!parent || !shown(parent) || parent.closest(outsideToolbar)) continue;
    const words = node.nodeValue.normalize('NFKC').trim();
    const filter = words.replace(/[:\s]/gu,'');
    if (!filters.includes(filter)) {
      if (before(more,node) && !more.contains(parent) && /^(?:清空$|\p{L}[^\d:]{0,24}:)/u.test(words)) return waiting('列表工具栏还有筛选标签。');
      continue;
    }
    for (let element = parent; element && element !== toolbar; element = element.parentElement) {
      const inputs = visible('input',element);
      if (!inputs.length) continue;
      if (inputs.length !== 1 || statusControls.has(filter)) return waiting('列表工具栏的状态控件不唯一。');
      statusControls.set(filter,inputs[0]);
      break;
    }
  }
  if (filters.some(filter => statusControls.get(filter)?.value.trim() !== '不限') ||
      visible('.oc-filter-echo-item,[class*="filter-chip"],[class*="filter-tag"]',toolbar).some(node => before(more,node) && before(node,table))) {
    return waiting('列表工具栏的状态或筛选范围尚未证实覆盖全部对象。');
  }
  const search = single(`input[placeholder="输入${layer === 'project' ? '项目' : '单元'}ID或名称后回车搜索"]`);
  if (!search || search.value.trim()) return waiting('列表搜索框缺失或仍含搜索词。');
  const picked = new Set([starts,ends,...statusControls.values()]);
  if (visible('input:not([readonly]):is([type="text"],[type="search"],:not([type]))',toolbar)
    .some(input => before(input,table) && !picked.has(input) && input.value.trim())) return waiting('列表还有可见的额外筛选输入。');
  if (visible('[aria-busy="true"],.ovui-table__loading,.ovui-loading-mask,.ovui-loading__loading,.ovui-skeleton',root).length) return waiting('列表仍在加载。');

  const columns = [...table.rows[0].cells].map(label);
  const column = name => columns.indexOf(name) === columns.lastIndexOf(name) ? columns.indexOf(name) : -1;
  const name = column(nameColumn);
  const budget = layer === 'project' && column(budgetColumn) < 0 ? column('预算') : column(budgetColumn);
  const parent = layer === 'promotion' ? column('项目ID') : -1;
  const projectBudget = layer === 'promotion' ? column('项目预算') : budget;
  if (name < 0 || (!autonomous && (budget < 0 || projectBudget < 0)) || (layer === 'promotion' && parent < 0)) return waiting('列表的层级、归属或预算表头缺失或重复。');
  const count = value => {
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/u.test(value ?? '')) return null;
    const n = Number(value.replaceAll(',',''));
    return Number.isSafeInteger(n) ? n : null;
  };
  const summary = [...table.rows].map(row => /^总计\s*([\d,]+)\s*项$/u.exec(text(row.cells[name]))?.[1]).filter(Boolean);
  const pager = single(`[data-e2e="oc_emptyKey_${path.slice(1)}_pagination_group"]`);
  if (!pager) return waiting('列表的独立分页区缺失或重复。');
  const total = count(/^共\s*([\d,]+)\s*条记录$/u.exec(text(single('.ovui-page-total',pager)))?.[1]);
  const sizeNodes = visible('input',pager).map(input => /^\s*(\d+)\s*条\s*\/\s*页\s*$/u.exec(input.value)?.[1]).filter(Boolean);
  const size = sizeNodes.length === 1 ? count(sizeNodes[0]) : null;
  const page = count(text(single('.ovui-page-turner__item--active',pager)));
  const next = single('li:has(.ovui-page-turner__next-icon)',pager);
  const disabled = node => Boolean(node?.closest(':disabled,[disabled]:not([disabled="false" i]),[inert],[aria-disabled="true"],'+
    '[aria-busy="true"],.ovui-page-turner__item--disabled,.ovui-switch--disabled,.ovui-switch--loading'));
  if (total === null || summary.length > 1 || (summary.length === 1 && count(summary[0]) !== total) ||
      !size || !page || !next || page > Math.max(1,Math.ceil(total/size)) ||
      disabled(next) !== (page >= Math.max(1,Math.ceil(total/size)))) return waiting('列表页码、记录总数或下一页状态不一致。');
  const clockBar = single('.oc-promotion-tool-bar[data-e2e="account_wallet__promotionToolBar"]');
  const updatedLabel = /^(\d\d-\d\d)\s+(\d\d):(\d\d)\s*更新$/u;
  const candidates = clockBar && before(clockBar,table)
    ? [clockBar,...visible('*',clockBar)].filter(node => updatedLabel.test(text(node))) : [];
  const stamps = candidates.filter(node => !candidates.some(descendant => node !== descendant && node.contains(descendant)));
  const tag = stamps.length === 1 ? updatedLabel.exec(text(stamps[0])) : null;
  const updatedAt = tag?.[1] === day.slice(5) && Number(tag[2]) < 24 && Number(tag[3]) < 60
    ? Date.parse(`${day}T${tag[2]}:${tag[3]}:00+08:00`) : NaN;
  const inspectedAt = Date.now();
  if (!Number.isSafeInteger(updatedAt) || updatedAt > inspectedAt || inspectedAt-updatedAt > maxAgeMs || updatedAt < minimumUpdatedAt) {
    return waiting('列表更新时刻不明、跨日、倒退或过期。');
  }

  function amount(cell) {
    const value = text(cell).replace(/\s+/gu,' ');
    if (/^(?:不限|不限制|无限额|不限预算|无预算限制)$/u.test(value)) return {kind:'unlimited',fen:null};
    const match = /^(?:(日预算|每日预算|日) ?[:：]? ?)?¥? ?(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))? ?(?:元)? ?(\/ ?[日天]|每[日天]|按日预算)?$/u.exec(value);
    if (!match) return {kind:'unknown',fen:null};
    const fen = BigInt(match[2].replaceAll(',',''))*100n + BigInt((match[3] ?? '').padEnd(2,'0'));
    if (fen <= 0n || fen > BigInt(Number.MAX_SAFE_INTEGER)) return {kind:'unknown',fen:null};
    return {kind:match[1] || match[4] ? 'daily' : 'amount',fen:Number(fen)};
  }
  const idMarker = layer === 'project' ? 'promotion_project_name_click__ocItemGroup_desc' : 'promotion_ad_name__ocItemGroup_desc';
  const switchMarker = layer === 'project' ? 'promotion_project_on-off' : 'promotion_promotion_on-off';
  const identity = tr => {
    const nameCell = tr.cells[name];
    const marker = nameCell && single(`[data-e2e="${idMarker}"] .oc-typography-value-int`,nameCell);
    return /^ID\s*:\s*(\d+)$/iu.exec(text(marker))?.[1] ?? null;
  };
  const bodies = visible('tbody.ovui-tbody',root).filter(body => [...body.rows].some(row => identity(row)));
  const rows = bodies.length === 1 ? [...bodies[0].rows].filter(row => shown(row) && row.matches('tr.ovui-tr') && identity(row)) : [];
  if (rows.length !== Math.min(size,total-(page-1)*size) || (total && bodies.length !== 1)) return waiting('列表明细行与分页记录数不一致。');
  const observed = rows.map(tr => {
    const control = single(`[data-e2e="${switchMarker}"] .ovui-switch[data-e2e="switch"]`,tr);
    const aria = control?.getAttribute('aria-checked');
    const on = aria === 'true' || Boolean(control?.classList.contains('ovui-switch--checked'));
    const off = aria === 'false' || Boolean(control?.classList.contains('ovui-switch--unchecked') || control?.querySelector('.ovui-switch__thumb--to-unchecked'));
    return {id:identity(tr),parentId:parent < 0 ? null : text(tr.cells[parent]),
      enabled:on === off ? null : on, budget:amount(tr.cells[budget]), parentBudget:parent < 0 ? null : amount(tr.cells[projectBudget]),
      clickable:Boolean(control && !disabled(control) && getComputedStyle(control).pointerEvents !== 'none'), control};
  });
  if (observed.some(row => !id(row.id) || (parent >= 0 && !id(row.parentId))) || new Set(observed.map(row => row.id)).size !== observed.length) {
    return waiting('列表中存在缺失、重复或无法归属的完整对象 ID。');
  }
  const wanted = layer === 'project' ? projectId : promotionId;
  const requestAll = autonomous && !wanted;
  const key = JSON.stringify([page,size,total,observed.map(({id,parentId,enabled,budget,parentBudget,clickable}) =>
    requestAll || id === wanted || parentId === projectId ? [id,parentId,enabled,budget,parentBudget,clickable] : [id,parentId])]);
  if (act === 'next' || act === 'first') {
    const first = visible('li.ovui-page-turner__item',pager).filter(node => text(node) === '1');
    const button = act === 'next' ? next : first.length === 1 ? first[0] : null;
    if (key !== signature || !button || disabled(button) || (act === 'first' && page === 1)) return null;
    button.click();
    return {moved:true,updatedAt};
  }
  const clock = {origin:performance.timeOrigin,start:performance.now()};
  if (act === 'switch') {
    const row = observed.find(item => item.id === wanted);
    const elapsed = pageClock && clock.start-pageClock.start;
    if (!permit || clock.origin !== pageClock?.origin || !Number.isFinite(elapsed) || elapsed < 0 || elapsed >= permit.validForMs ||
        Date.now() >= permit.expiresAt || key !== signature || !row?.clickable || typeof row.enabled !== 'boolean' ||
        (layer === 'promotion' && row.parentId !== projectId) || (budgetFen !== null && layer === 'project' &&
          (row.budget.kind !== 'daily' || row.budget.fen !== budgetFen))) return {clicked:false};
    row.control.click();
    return {clicked:true};
  }
  return {accountId:pageAccountId,total,size,page,updatedAt,key,clock,rows:observed.map(({control,...row}) => row)};
}

async function listView(page, request, layer, deadline, matches = () => true, waitNote) {
  const fields = {...request,layer,path:paths[layer]};
  const until = Math.min(deadline,Date.now()+10_000);
  let pending = waitNote;
  const waitExpired = () => pending ? unavailable((layer === 'project' ? '标准版项目' : '标准版单元')+'未就绪。'+pending) : expired();
  while (Date.now() < until) {
    const view = await beforePageDeadline(until,() => page.evaluate(inspectList,fields),waitExpired);
    if (view?.blocked) throw unavailable(view.blocked);
    if (view?.waiting) pending = view.waiting;
    else if (view && matches(view)) return view;
    await delay(140);
  }
  throw waitExpired();
}

async function moveList(page, request, layer, view, action, deadline, {seen, expectedKey} = {}) {
  const move = await beforePageDeadline(deadline,() => page.evaluate(inspectList,{...request,layer,path:paths[layer],
    act:action,signature:view.key,minimumUpdatedAt:view.updatedAt}),expired);
  if (!move?.moved) throw unavailable('标准版列表分页或筛选已变化。');
  const wantedPage = action === 'first' ? 1 : view.page+1;
  const priorPageIds = new Set(view.rows.map(row => row.id));
  const waitNote = expectedKey === undefined ? '翻页后明细页码、记录数或对象 ID 尚未齐全。' :
    '二次核对发现完整 ID、父子归属或目标读数与原页不符。';
  // The pager can advance before the table body changes. Only the original
  // navigation is sent, then the new records and page number must agree.
  const next = await listView(page,request,layer,deadline,result => result.page === wantedPage && result.total === view.total &&
    result.size === view.size && result.rows.every(row => !priorPageIds.has(row.id) && !seen?.has(row.id)) &&
    (expectedKey === undefined || result.key === expectedKey),waitNote);
  if (next.updatedAt < move.updatedAt) throw unavailable('标准版翻页时平台更新时间倒退。');
  return next;
}

async function readList(page, request, layer, deadline) {
  const url = await beforePageDeadline(deadline,() => page.url(),expired);
  if (blankWorkspaceTab(url)) {
    await beforePageDeadline(deadline,() => page.goto(listUrl(request.accountId,layer),{timeout:20_000}),expired);
  } else {
    if (!matchesList(url,request,layer)) throw unavailable('标准版受控标签的地址已变化。');
    await listView(page,{...request,act:'landing'},layer,deadline,view => view.landed);
    await beforePageDeadline(deadline,() => page.reload({timeout:20_000}),expired);
  }
  let view = await listView(page, request, layer, deadline);
  if (view.page !== 1) view = await moveList(page,request,layer,view,'first',deadline);
  const {total,size} = view;
  const pageCount = Math.max(1,Math.ceil(total/size));
  if (total > 5000 || pageCount > 250) throw unavailable('标准版无筛选清单超过本次核验范围。');
  const rows = new Map(), pages = [];
  for (let number=1; number<=pageCount; number++) {
    if (number > 1) view = await moveList(page,request,layer,view,'next',deadline,{seen:rows});
    if (view.accountId !== request.accountId || view.page !== number || view.size !== size || view.total !== total ||
        view.rows.some(row => rows.has(row.id))) throw unavailable('标准版翻页时户号、总数或对象发生变化。');
    pages.push(view.key);
    for (const row of view.rows) rows.set(row.id,{...row,page:number});
  }
  if (rows.size !== total) throw unavailable('标准版完整分页与平台总数不符。');
  const wanted = rows.get(layer === 'project' ? request.projectId : request.promotionId);
  const listing = request.autonomous && !request.projectId && !request.promotionId;
  if (!wanted && !listing) throw unavailable('未在本户无筛选列表找到完整的广告 ID。');
  if (pageCount > 1) {
    // 分页可以刷新统计时刻。再走一遍对照完整 ID、父归属和目标读数，以免跨页混入两套清单。
    view = await moveList(page,request,layer,view,'first',deadline,{expectedKey:pages[0]});
    for (let number=1; number<=pageCount; number++) {
      if (number > 1) view = await moveList(page,request,layer,view,'next',deadline,{expectedKey:pages[number-1]});
    }
  }
  if (listing) return {rows};
  if (view.page !== wanted.page) {
    view = await moveList(page,request,layer,view,'first',deadline,{expectedKey:pages[0]});
    while (view.page < wanted.page) view = await moveList(page,request,layer,view,'next',deadline,{expectedKey:pages[view.page]});
  }
  if (view.key !== pages[wanted.page-1]) throw unavailable('回到新广告所在页时，标准版列表已变化。');
  return {rows,wanted,view};
}

async function pairSnapshot(pages, scope, deadline, autonomous = false) {
  const request = {...scope,autonomous,day:beijingDay.format(new Date()),maxAgeMs:evidenceLifetimeMs};
  // Finish both list traversals before the caller restores shared tabs.
  const lists = await Promise.allSettled(layers.map(layer => readList(pages[layer],request,layer,deadline)));
  const [projects,promotions] = lists.map(list => {
    if (list.status === 'rejected') throw list.reason;
    return list.value;
  });
  if (autonomous && !scope.projectId && !scope.promotionId) {
    const ads = [];
    for (const unit of promotions.rows.values()) {
      const parent = projects.rows.get(unit.parentId);
      if (typeof parent?.enabled === 'boolean' && typeof unit.enabled === 'boolean') {
        ads.push({id:unit.id,projectId:parent.id,enabled:parent.enabled && unit.enabled});
      }
    }
    if (beijingDay.format(new Date()) !== request.day) throw unavailable('标准版全量盘点跨日。');
    const complete = ads.length === promotions.rows.size;
    return {...scope,ads,readAt:Date.now(),complete,...(!complete && {issue:'部分标准版单元的父项目归属或开关待核。'})};
  }
  const project = projects.wanted, promotion = promotions.wanted;
  if (promotion.parentId !== scope.projectId || ![project.enabled,promotion.enabled].every(value => typeof value === 'boolean') ||
      beijingDay.format(new Date()) !== request.day) throw unavailable('标准版父子关系、开关或北京时间统计日未能核实。');
  const childIds = [...promotions.rows.values()].filter(row => row.parentId === scope.projectId).map(row => row.id);
  if (!autonomous && project.budget.fen !== null && promotion.parentBudget.fen !== null && project.budget.fen !== promotion.parentBudget.fen) {
    throw unavailable('标准版项目列表与单元列表回显的项目预算不一致。');
  }
  return {request,views:{project:projects.view,promotion:promotions.view},clickable:{project:project.clickable,promotion:promotion.clickable},
    snapshot:{...scope,projectEnabled:project.enabled,promotionEnabled:promotion.enabled,
      projectBudgetFen:project.budget.kind === 'daily' ? project.budget.fen : null, projectBudgetKind:project.budget.kind,
      promotionBudgetFen:promotion.budget.kind === 'daily' ? promotion.budget.fen : null,promotionBudgetKind:promotion.budget.kind,
      ...(autonomous && {siblingsOff:[...promotions.rows.values()].every(unit => unit.parentId !== scope.projectId ||
        unit.id === scope.promotionId || unit.enabled === false)}),childIds,childrenComplete:true,observedAt:Date.now()}};

}

function readyIssue(snapshot, request) {
  const {layer,enabled,expected,budgetFen,remainingFen,promotionId} = request;
  if (request.autonomous === true) {
    if (!snapshot.childrenComplete || !snapshot.childIds?.includes(promotionId) ||
        layers.some(name => snapshot[states[name]] !== expected[states[name]])) return '标准版父子归属或开关原值已变化。';
    if (layer === 'project' && (!enabled || !snapshot.promotionEnabled || snapshot.siblingsOff !== true)) {
      return '开启父项目会影响其他单元，或目标单元仍未开启。';
    }
    if (enabled && !snapshot.projectEnabled && snapshot.siblingsOff !== true) return '此父项目下有其他开启或状态待核的单元。';
    return null;
  }
  if (snapshot.childrenComplete !== true || snapshot.childIds?.length !== 1 || snapshot.childIds[0] !== promotionId) {
    return '未能核实本场新项目下仅有指定单元。';
  }
  if (layers.some(name => snapshot[states[name]] !== expected[states[name]])) return '标准版父子开关原值已变化。';
  if (enabled && (snapshot.projectBudgetFen !== budgetFen || budgetFen > remainingFen)) return '本户项目日预算或场次剩余额度与授权不符。';
  if ((layer === 'promotion' && snapshot.projectEnabled) || (layer === 'project' && enabled && !snapshot.promotionEnabled)) {
    return '标准版父子开关顺序尚未满足。';
  }
  return null;
}

function checkBrowserSnapshot(snapshot, scope) {
  if (!snapshot || Object.entries(scope).some(([key,value]) => snapshot[key] !== value) ||
      !layers.every(layer => typeof snapshot[states[layer]] === 'boolean') || !Array.isArray(snapshot.childIds) ||
      snapshot.childIds.length > 5000 || !snapshot.childIds.every(fullId) || !snapshot.childIds.includes(scope.promotionId) ||
      new Set(snapshot.childIds).size !== snapshot.childIds.length || snapshot.childrenComplete !== true ||
      !Number.isSafeInteger(snapshot.observedAt) || snapshot.observedAt > Date.now()) throw unavailable('标准版双层浏览器回执范围或读数无效。');
  return snapshot;
}

async function pairTabs(task, request) {
  const current = await task.tabs();
  const p1 = current.find(tab => tab.label === 'p1'), p2 = current.find(tab => tab.label === 'p2');
  function permitted(tab, layer) {
    return tab?.openedBy === 'agent' && (blankWorkspaceTab(tab.url) || matchesList(tab.url,request,layer));
  }
  if (current.length < 1 || current.length > 2 || !permitted(p1,'project') ||
      (current.length === 2 && !permitted(p2,'promotion'))) throw unavailable('标准版调控工作区的专用标签或控制权已变化。');
  if (p2) return {project:task.page(p1.label),promotion:task.page(p2.label)};
  const second = await task.newPage();
  if (second.label !== 'p2' || second.openedBy !== 'agent' || !blankWorkspaceTab(await second.url())) {
    throw unavailable('未能核实标准版单元的专用空白标签。');
  }
  return {project:task.page(p1.label),promotion:second};
}

export async function runMarketingPairBrowser(api, request) {
  const listing = request.operation === 'listAutonomous';
  if (listing && (!companies.includes(request.company) || !fullId(request.accountId) || request.edition !== 'marketing')) {
    throw unavailable('标准版全量盘点需要已核实的企业和完整广告户。');
  }
  const scope = listing ? {company:request.company,accountId:request.accountId,edition:request.edition} : scopeOf(request);
  if (!['read','managedCommit','listAutonomous'].includes(request.operation)) throw new TypeError('未知的标准版浏览器操作。');
  if (request.roomBinding!==undefined) {
    if (request.operation==='managedCommit' && request.roomBinding?.write!==true) {
      throw unavailable('本次标准版房间连接只有读取许可。');
    }
    const {withRoomMarketingPages} = await import('./room-browser-control.mjs');
    const destinations = {project:listUrl(scope.accountId,'project'),promotion:listUrl(scope.accountId,'promotion')};
    return withRoomMarketingPages(api,request.roomBinding,scope,destinations,
      (pages, check) => runPairOnPages(pages,scope,request,check));
  }
  const {task,entry,remember} = await openReadOnlySpace(api,request,'标准版新广告调控');
  const pages = await pairTabs(task,request);
  await remember?.();
  const check = async () => {
    const current = (await api.listTaskSpaces()).find(item => item.id === task.spaceId);
    const latest = await task.tabs();
    if (current?.ownership !== 'agent' || current.name !== (entry?.name ?? task.name) ||
        (request.profileId !== undefined && current.profileId !== request.profileId) || latest.length !== 2 ||
        layers.some(name => !latest.some(tab => tab.label === pages[name].label && tab.targetId === pages[name].targetId &&
          tab.openedBy === 'agent' && matchesList(tab.url,request,name)))) {
      throw unavailable('标准版工作区或标签归属已变化。');
    }
  };
  return runPairOnPages(pages,scope,request,check);
}

async function runPairOnPages(pages, scope, request, check) {
  const deadline = Date.now()+105_000;
  const autonomous = request.autonomous === true || request.operation === 'listAutonomous';
  const before = await pairSnapshot(pages,scope,deadline,autonomous);
  if (request.operation === 'listAutonomous') { await check(); return before; }
  if (request.operation === 'read') return before.snapshot;
  const issue = readyIssue(before.snapshot,request);
  if (issue) return {clicked:false,snapshot:before.snapshot,note:issue};
  const {layer,enabled,budgetFen} = request;
  if (before.snapshot[states[layer]] === enabled) return {clicked:false,snapshot:before.snapshot,unchanged:true};
  if (!before.clickable[layer]) return {clicked:false,snapshot:before.snapshot,note:'标准版目标行没有可操作的唯一开关。'};
  const inspect = (name, minimumUpdatedAt = before.views[name].updatedAt) =>
    pages[name].evaluate(inspectList,{...before.request,layer:name,path:paths[name],minimumUpdatedAt});
  const currentViews = await Promise.all(layers.map(name => inspect(name)));
  if (layers.some((name, index) => currentViews[index]?.key !== before.views[name].key)) {
    return {clicked:false,snapshot:null,note:'标准版完整清单读取后，父子对象或预算已变化。'};
  }
  const selected = currentViews[layers.indexOf(layer)];
  if (request.roomBinding) await check();
  const permit = await clickPermit(request.socketPath,{observed:before.snapshot[states[layer]],before:before.snapshot});
  if (!permit) return {clicked:false,snapshot:before.snapshot,note:'未取得本次提交许可。'};
  try { await check(); }
  catch (cause) { return {clicked:false,snapshot:null,note:cause.message}; }
  const peer = layer === 'project' ? 'promotion' : 'project';
  if (autonomous && layer === 'project' && before.snapshot.childIds.length > 1) {
    // A sibling on another page can change while the ready browser waits for permission.
    // Recheck the complete child set with the same short-lived permit.
    try {
      const list = await readList(pages.promotion,before.request,'promotion',Math.min(deadline,permit.expiresAt));
      const children = [...list.rows.values()].filter(unit => unit.parentId === scope.projectId);
      const expectedIds = new Set(before.snapshot.childIds);
      if (children.length !== expectedIds.size || children.some(unit => !expectedIds.has(unit.id) ||
          unit.enabled !== (unit.id === scope.promotionId))) {
        return {clicked:false,snapshot:null,note:'父项目下的单元或开关已变化，未开启项目。'};
      }
    } catch { return {clicked:false,snapshot:null,note:'本次许可内未能重新核实完整的兄弟单元开关。'}; }
  }
  const peerView = await inspect(peer,currentViews[layers.indexOf(peer)].updatedAt);
  if (peerView?.key !== before.views[peer].key || beijingDay.format(new Date()) !== before.request.day) {
    return {clicked:false,snapshot:null,note:'标准版另一层的开关、归属、预算或日期已变化。'};
  }
  const effect = await pages[layer].evaluate(inspectList,{...before.request,layer,path:paths[layer],act:'switch',
    signature:selected.key,pageClock:selected.clock,minimumUpdatedAt:selected.updatedAt,permit,budgetFen:enabled ? budgetFen : null});
  if (!effect || effect.clicked !== true) return {clicked:false,snapshot:null,note:'标准版提交前的页面、原值或一次性许可已变化。'};
  // A confirmation of an unverified type is left alone. A new invocation may
  // only reconcile it through the service's original receipt and fresh reads.
  const changeUntil = Math.min(Date.now()+3000,deadline);
  while (Date.now()<changeUntil) {
    const current = await beforePageDeadline(changeUntil,() => pages[layer].evaluate(inspectList,{...before.request,layer,path:paths[layer]}),expired);
    if (current?.blocked) return {clicked:true,snapshot:null,note:'开关点击后出现待核实的确认或平台提示。'};
    if (current?.rows?.some(row => row.id === request[layer === 'project' ? 'projectId' : 'promotionId'] && row.enabled === enabled)) break;
    await delay(120);
  }
  const after = await pairSnapshot(pages,scope,deadline,autonomous);
  return {clicked:true,snapshot:after.snapshot};
}

export async function withMarketingPairBrowser(request, run) {
  const {withMarketingPairSpace,runBrowserProgram,clickWhenReady} = await import('../dashboard/platform.mjs');
  const runWithBinding = binding => {
    const call = (operation, fields = {}, signal = request.signal) => {
      if (!['read','listAutonomous'].includes(operation) && request.write !== true) throw unavailable('本次标准版浏览器连接只有读取许可。');
      const args = {...request.scope,...binding,...fields,operation};
      const entry = JSON.stringify(import.meta.url);
      const source = `const {runMarketingPairBrowser:run}=await import(${entry});\n`
        + `try {console.log('OE_RESULT '+JSON.stringify({ok:true,value:await run({listTaskSpaces,taskSpace},${JSON.stringify(args)})}));}`
        + "catch(error){console.log('OE_RESULT '+JSON.stringify({ok:false,code:error.code,message:error.message}));}";
      return runBrowserProgram(source,signal,{label:'标准版双层广告调控',timeout:binding.roomBinding ? 190_000 : 115_000,
        maxBuffer:1024*1024,viaStdin:true});
    };
    return run(call,(fields, commit) => clickWhenReady(call,fields,commit,request,{operation:'managedCommit'}));
  };
  if (request.roomBrowser!==undefined) {
    const {withRoomControlSpace} = await import('./room-browser-control.mjs');
    return withRoomControlSpace(request, roomBinding => runWithBinding({roomBinding}), {write:request.write===true});
  }
  return withMarketingPairSpace(request,runWithBinding);
}

/** The caller owns the scene grant, the unique receipt for each layer and reconciliation. */
export function createMarketingPairBrowser({useBrowser = withMarketingPairBrowser} = {}) {
  async function listAutonomous(input) {
    const {company,accountId,edition,anchor,signal,roomBrowser} = input;
    const scope = {company,accountId,edition};
    return useBrowser({...scope,scope,anchor,signal,roomBrowser},call => call('listAutonomous'));
  }
  async function readPair(input, autonomous = false) {
    const scope = scopeOf(input);
    const {anchor,signal,roomBrowser} = input;
    return useBrowser({...scope,scope,anchor,signal,...(roomBrowser!==undefined && {roomBrowser})},
      async call => checkBrowserSnapshot(await call('read',autonomous ? {autonomous:true} : {}),scope));
  }

  async function setPairLayerEnabled(input, autonomous = false) {
    const scope = scopeOf(input);
    const {anchor,layer,enabled,expected,budgetFen,remainingFen,checkAllowed,beforeClick,signal,roomBrowser,
      permissionSignal = signal} = input;
    if (!layers.includes(layer) || typeof enabled !== 'boolean' || !layers.every(name => typeof expected?.[states[name]] === 'boolean') ||
        typeof checkAllowed !== 'function' || typeof beforeClick !== 'function' ||
        (!autonomous && enabled && (!positive(budgetFen) || !Number.isSafeInteger(remainingFen) || remainingFen < 0))) {
      throw new TypeError('标准版开关需要两层明确原值、动作方向和本场逐笔提交许可。');
    }
    const action = {...(autonomous && {autonomous:true}),layer,enabled,expected:{projectEnabled:expected.projectEnabled,promotionEnabled:expected.promotionEnabled},
      budgetFen:enabled && !autonomous ? budgetFen : null,remainingFen:enabled && !autonomous ? remainingFen : null};
    let issued = false;
    const currentPermission = async (snapshot, permitSignal) => !permitSignal?.aborted && !permissionSignal?.aborted &&
      !signal?.aborted && await checkAllowed(snapshot,permitSignal) === true;
    try {
      if (!await currentPermission(null,signal)) return statusResult('skipped',null,'本场标准版授权已变化。');
      const runSignal = signal && permissionSignal && signal !== permissionSignal ? AbortSignal.any([signal,permissionSignal]) : signal ?? permissionSignal;
      return await useBrowser({...scope,scope,anchor,signal:runSignal,permissionSignal,write:true,
        ...(roomBrowser!==undefined && {roomBrowser})},async (_call, gatedClick) => {
        const result = await gatedClick(action,async (issue, permitSignal, ready) => {
          const snapshot = checkBrowserSnapshot(ready?.before,scope);
          if (ready.observed !== expected[states[layer]] || ready.observed === enabled || readyIssue(snapshot,{...scope,...action}) ||
              !await currentPermission(snapshot,permitSignal)) return;
          if (await beforeClick(snapshot) !== true || !await currentPermission(snapshot,permitSignal) || permitSignal?.aborted) return;
          const now = Date.now();
          const expiresAt = Math.min(now+maxClickWindowMs,autonomous && input.permitDeadline ? input.permitDeadline() : Infinity);
          if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return;
          issued = true;
          issue(expiresAt,expiresAt-now);
        });
        const snapshot = result?.snapshot ? checkBrowserSnapshot(result.snapshot,scope) : null;
        if (issued && result?.clicked === true && snapshot?.[states[layer]] === enabled &&
            layers.filter(name => name !== layer).every(name => snapshot[states[name]] === expected[states[name]]) &&
            (autonomous || snapshot.childIds.length === 1 && (!enabled || snapshot.projectBudgetFen === budgetFen))) {
          return statusResult('verified',snapshot,'已刷新标准版项目和单元并核实开关。');
        }
        if (!issued && result?.unchanged === true && snapshot?.[states[layer]] === enabled && !readyIssue(snapshot,{...scope,...action})) {
          return statusResult('unchanged',snapshot,'目标开关已由本次浏览器回读核实。');
        }
        if (issued && result?.clicked !== false) return statusResult('uncertain',snapshot,result?.note ?? '标准版开关结果待按原收据核实。');
        return statusResult('skipped',snapshot,result?.note ?? '标准版未取得有效的操作许可或页面条件不符。');
      });
    } catch (error) {
      const roomIssue = typeof error.code==='string' && error.code.startsWith('EGO_ROOM_');
      return statusResult(issued ? 'uncertain' : 'skipped',null,roomIssue || error.code==='EGO_MARKETING_PAIR_UNAVAILABLE' ? error.message :
        issued ? '标准版浏览器中断，按原收据复核开关。' : '标准版浏览器无法核实账户、页面或操作许可。');
    }
  }
  return {readPair:input=>readPair(input),setPairLayerEnabled:input=>setPairLayerEnabled(input),listAutonomous,
    readAutonomous:input=>readPair(input,true),setAutonomousLayer:input=>setPairLayerEnabled(input,true)};
}
