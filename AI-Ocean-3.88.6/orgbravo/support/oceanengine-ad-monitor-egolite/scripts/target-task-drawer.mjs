import { setTimeout as delay } from 'node:timers/promises';
import { projectRoot } from './zhiqing-ego.mjs';
import { projectUuidPattern } from './zhiqing-controls.mjs';

export const taskPageBusyBeforeTurn = 'EGO_TASK_PAGE_BUSY_BEFORE_TURN';

// Runs in the controlled page. Resolve and use each navigation control in the
// same DOM turn as the account, project and drawer checks.
function taskDrawer({ accountId, projectId, day, projectRoot, projectUuidPattern, operation, done, number, expectedPage }) {
  const visible = el => !el.closest('[hidden], [aria-hidden="true"]') && el.getBoundingClientRect().width > 0 &&
    el.getBoundingClientRect().height > 0 && getComputedStyle(el).visibility !== 'hidden';
  const shown = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
  const only = nodes => nodes.length === 1 ? nodes[0] : null;
  const one = (root, selector) => only(shown(root, selector));
  const text = el => el?.innerText.trim() ?? '';
  const clue = el => [el.getAttribute('placeholder'), el.getAttribute('aria-label'),
    ...[...(el.labels ?? [])].map(text)].filter(Boolean).join(' ');
  const searchField = el => {
    const label = clue(el);
    return el.matches('input') && /名称|任务名/u.test(label) && /ID/iu.test(label);
  };
  const compact = value => value.normalize('NFKC').replace(/\s+/gu, '');
  const emptyLabel = /^(?:暂无(?:任务|数据|记录|定向溢价任务)|没有(?:数据|记录|任务)|无数据)$/u;
  const tableEmptySelector = '.ovui-table__empty-wrapper .oc-empty[data-auto-id="oc-empty"]';
  const busySelector = '[aria-busy="true"], .ovui-loading-mask, .ovui-skeleton';
  const isBusy = root => root.matches(busySelector) || shown(root, busySelector).length > 0 ||
    /(?:^|\n)加载中[.…。]*(?:$|\n)/u.test(text(root));
  const disabled = el => !!el?.closest('[disabled], [aria-disabled="true"], .ovui-page-turner__item--disabled, .ovui-radio-item--disabled');
  const unknown = (reason, busy = false, blocked = false) => ({scopeKnown:false, reason, busy, blocked, pagerKnown:false,
    total:null, size:null, page:null, hasNext:null, empty:false, rows:[]});
  const navigate = (el, step) => {
    if (operation !== 'open' || done.includes(step) || !el || disabled(el)) return unknown('等待核实项目抽屉的导航控件');
    el.click();
    return {step};
  };
  function tableLayout(root) {
    const ovuiHeads = shown(root, '.ovui-table__head-wrapper thead tr');
    const head = only((ovuiHeads.length ? ovuiHeads : shown(root,'thead tr')).filter(row =>
      [...row.cells].some(cell => /任务名称/u.test(text(cell))) && [...row.cells].some(cell => compact(text(cell)) === '任务状态')));
    const titles = [...(head?.cells ?? [])].map(cell => compact(text(cell)));
    const index = pattern => titles.filter(title => pattern.test(title)).length === 1 ? titles.findIndex(title => pattern.test(title)) : -1;
    const split = shown(root, '.ovui-table__body-wrapper').flatMap(part => [...part.querySelectorAll('table > tbody')]);
    const body = split.length ? only(split) : only([...(head?.closest('table')?.tBodies ?? [])]);
    return {head,titles,body,nameIndex:index(/^任务名称(?:[和与及、/（(]?ID[）)]?)?$/iu),
      statusIndex:index(/^任务状态$/u),idIndex:index(/^(?:任务)?ID$/iu),spendIndex:index(/^消耗(?:\((?:人民币)?元\))?$/u)};
  }
  function taskIdentity(row, {titles, nameIndex, idIndex}) {
    const offset = row.cells.length - titles.length;
    const cell = index => offset < 0 || index < 0 ? null : row.cells[offset + index];
    const field = cell(nameIndex), nameCell = text(field), idCell = text(cell(idIndex));
    const separateId = idCell.match(/^(?:(?:任务\s*)?ID\s*[:：]\s*)?(\d{1,180})$/iu)?.[1];
    const labelledId = /^(?:任务\s*)?ID\s*[:：]\s*(\d{1,180})$/iu;
    // A name can itself contain "ID: 123". Require an ID column, a
    // separate labelled element/line or an explicit combined column.
    const labels = field ? shown(field, '*').filter(el => labelledId.test(text(el)) &&
      ![...el.children].some(child => labelledId.test(text(child)))).map(text) : [];
    if (!labels.length) labels.push(...nameCell.split('\n').map(value => value.trim()).filter(value => labelledId.test(value)));
    let id = separateId ?? null, name = nameCell;
    if (labels.length) {
      const labelled = labels.length === 1 && labelledId.exec(labels[0])[1];
      id = labelled && (idIndex < 0 || labelled === separateId) ? labelled : null;
      if (id) name = nameCell.replace(labels[0], '').trim();
    } else if (idIndex < 0 && /ID/iu.test(titles[nameIndex] ?? '')) {
      const pair = /^(.*?)\n\s*(\d{1,180})\s*$/su.exec(nameCell);
      if (pair) { name = pair[1].trim(); id = pair[2]; }
    }
    return {id,name:name || null};
  }

  const drawers = shown(document, '.ovui-drawer');
  const drawer = only(drawers);
  const projectTags = drawer ? shown(drawer, '.tag-text-info__text').map(text).filter(label => /^项目\s*ID\s*[:：]/iu.test(label)) : [];
  const drawerProject = projectTags.length === 1 && /^项目\s*ID\s*[:：]\s*(\d{1,180})$/iu.exec(projectTags[0])?.[1];
  if (operation === 'previous' && drawerProject) projectId = drawerProject;
  const url = new URL(location.href);
  const list = /^\/ad\/web\/std\/manage\/?$/u.test(url.pathname);
  // The targeting route suffix is not documented. Use the live project segment
  // and the selected tab/radio; never construct or navigate to a guessed route.
  const route = /^\/ad\/web\/std\/manage\/std-drawer\/[^/]+\/(\d+)(?:\/[^/]+)*\/?$/u.exec(url.pathname);
  const filters = url.searchParams.getAll('filter');
  const uuids = url.searchParams.getAll('uuid');
  const startDates = url.searchParams.getAll('st'), endDates = url.searchParams.getAll('et');
  const validDates = (!startDates.length && !endDates.length) ||
    (startDates.length === 1 && endDates.length === 1 && startDates[0] === '%22' + day + '%22' && endDates[0] === startDates[0]);
  const returningToList = list && !drawers.length && (operation === 'leave' || operation === 'previous');
  if (url.origin !== 'https://ad.oceanengine.com' || url.username || url.password || url.hash ||
      (!list && (!route || route[1] !== projectId)) || url.searchParams.getAll('aadvid').length !== 1 ||
      url.searchParams.get('aadvid') !== accountId || !validDates ||
      [...url.searchParams.keys()].some(key => !['aadvid', 'filter', 'uuid', 'st', 'et'].includes(key)) ||
      uuids.length > 1 || (uuids.length === 1 && !new RegExp(projectUuidPattern, 'i').test(uuids[0])) ||
      filters.length > 1 || (!returningToList && filters.length && !['{}', '%7B%7D'].includes(filters[0]))) {
    return unknown('管理页地址的户号、项目或筛选范围不符', false, true);
  }
  const headerSelector = '.navigator-ocean-navigator-user-account-info-description-default';
  const header = one(document, headerSelector);
  const shellReloadKey = 'ai-ocean.inventory.list-shell-reload';
  // A completed list document can be parked with both application mounts empty.
  // The dedicated inventory tab can reload this shell once without touching a drawer or form.
  if (operation === 'previous' && list && (!filters.length || ['{}', '%7B%7D'].includes(filters[0])) &&
      document.readyState === 'complete' && document.title === '巨量引擎广告投放平台' && text(document.body) === '' &&
      document.querySelectorAll('body > #root-common-header.common-navigator:empty').length === 1 &&
      document.querySelectorAll('body > #app.ocean-bg:empty').length === 1 &&
      !document.querySelector(`${headerSelector}, iframe, form, input, select, button, textarea, [contenteditable],
        [role="dialog"], [aria-modal="true"], .ovui-drawer, .ovui-modal, .oriented-control, .edit-budget, .edit-bid,
        [data-dirty="true"], [data-unsaved="true"]`)) {
    if (done.includes('shell-reload')) return unknown('盘点页重新加载后尚未显示本户项目列表');
    // Session storage belongs to this tab and survives the reload and the next collection process.
    try {
      if (sessionStorage.getItem(shellReloadKey)) return unknown('盘点页空壳已尝试重新加载，请核对该标签', false, true);
      sessionStorage.setItem(shellReloadKey, '1');
    } catch { return unknown('无法确认盘点页是否已尝试重新加载', false, true); }
    return {shellUrl:url.href};
  }
  const accounts = [...text(header).matchAll(/ID\s*[:：]\s*(\d+)(?=\s|$)/giu)];
  if (accounts.length !== 1 || accounts[0][1] !== accountId) return unknown('不能核实管理页顶栏户号', false, accounts.length > 0);

  const editors = '.ovui-modal, .oriented-control, .edit-budget, .edit-bid, [data-dirty="true"], [data-unsaved="true"], textarea:not([readonly]), [contenteditable="true"], input[type="password"], input[type="checkbox"]:checked, tr td input:not([readonly]):is([type="text"], [type="number"], :not([type]))';
  const ownCalendar = el => operation === 'open' && done.includes('calendar') &&
    shown(el, '.oc-range-picker-shortcut-item').some(item => text(item) === '今天');
  if (drawers.length > 1 || shown(document, editors).length ||
      shown(document, '[role="dialog"], [aria-modal="true"]').some(el => !el.contains(drawer) && !ownCalendar(el))) {
    return unknown('页面有其他弹窗、选中项或未保存编辑', false, true);
  }
  if (operation === 'previous' || operation === 'leave') {
    // Recheck on the same DOM turn that can dispatch the close. A prior
    // observation of a read-only drawer does not cover later manual input.
    const pending = shown(document, 'input').some(input => {
      if (searchField(input)) return input.value !== '';
      if (input.disabled || input.readOnly || !['text', 'number', 'search'].includes(input.type) ||
          input.closest('.ovui-page-select')) return false;
      if (input.closest('.ovui-page-jumper, .ovui-page-jumper__input')) {
        const pager = input.closest('.ovui-pagination');
        const active = pager && one(pager, '.ovui-page-turner__item--active');
        return input.value.trim() !== '' && input.value.trim() !== text(active);
      }
      return input.value !== input.defaultValue;
    });
    if (pending) return unknown('页面有尚未提交的搜索、页码或填写内容，已保留现场', false, true);
    const menuOrSelection = '[role="checkbox"][aria-checked="true"], .ovui-dropdown-menu, .ovui-select-dropdown';
    if (window.onbeforeunload || document.querySelector('[data-dirty="true"], [data-unsaved="true"]') ||
        shown(document, menuOrSelection).length) {
      return unknown('页面有展开的菜单、选中项或未保存编辑，已保留现场', false, true);
    }
  }
  if (!drawer) {
    const root = one(document, projectRoot);
    if (!list || !root) return unknown('尚未核实本户项目列表');
    if (returningToList) {
      if (operation === 'previous' && !isBusy(root)) {
        try { sessionStorage.removeItem(shellReloadKey); }
        catch { /* Tab storage may be unavailable even when the list is usable. */ }
      }
      return {listed:true};
    }
    if (operation !== 'open') return unknown('未打开本项目调控抽屉');
    const markers = shown(root, '.oc-promotion-product-adinfo-id-wrap').filter(el =>
      /^ID\s*[:：]\s*(\d+)$/iu.exec(text(el))?.[1] === projectId);
    const row = only(markers)?.closest('tr');
    const entry = row && only(shown(row, '.oc-promotion-product-adinfo-more-info-text').filter(el => text(el) === '素材'));
    return navigate(entry, 'project');
  }
  if (!drawerProject || drawerProject !== projectId) return unknown('抽屉顶部的父项目 ID 不符或不唯一', false, projectTags.length > 0);
  if (operation === 'previous') return {projectId:drawerProject};
  const control = only(shown(drawer, '[data-e2e="project_detail_tab_control"]').filter(el => text(el) === '调控'));
  const active = el => !!el?.closest('.ovui-tabs__tab--active, [role="tab"][aria-selected="true"]');
  const material = active(one(drawer, '[data-e2e="project_detail_tab_material"]')) ||
    (/\/std-drawer\/material\/\d+\/\d+\/video\/?$/u.test(url.pathname) && !!one(drawer, '#std-drawer-add-material-btn'));
  if (operation === 'leave') {
    if (!active(control) && !material) return unknown('无法确认当前是该项目的只读素材或调控抽屉');
    const close = one(drawer, '[data-auto-id="drawer-close-btn"]');
    if (!close || disabled(close)) return unknown('未找到当前项目可用的关闭控件');
    if (!done.includes('close')) { close.click(); return {step:'close'}; }
    return unknown('等待返回项目列表');
  }
  if (!active(control)) {
    if (operation === 'open' && material && control) return navigate(one(control, '.drawer-tab') ?? control, 'control');
    return unknown('项目调控页签尚未选中');
  }
  const radios = shown(drawer, '.ovui-radio-item').filter(el => ['定向溢价', '素材起量'].includes(text(el)));
  const target = only(radios.filter(el => text(el) === '定向溢价'));
  const radioGroup = target?.closest('[role="radiogroup"], [data-auto-id="oc-radio-group"], .ovui-radio-group') ?? drawer;
  const checked = only(shown(radioGroup, '.ovui-radio-item--checked'));
  if (!target || !checked) return unknown('未能核实调控任务类型');
  if (target !== checked) {
    if (operation === 'open' && radios.includes(checked) && !done.includes('target')) {
      const before = one(drawer, '.adjustTask');
      const previous = before && tableLayout(before);
      const ids = [...(previous?.body?.rows ?? [])].filter(visible).map(row => taskIdentity(row,previous).id).filter(Boolean);
      const oldEmpty = before && !ids.length && shown(before,'tbody tr, .ovui-empty, '+tableEmptySelector).find(el => emptyLabel.test(text(el)));
      if (!oldEmpty || disabled(target)) return {...navigate(target, 'target'), previousIds:ids};
      // Both modes can legitimately show zero. A radio or header change alone
      // still leaves the old mode's empty proof on screen. Observe its own
      // table being replaced or reloaded before reusing an identical zero.
      return new Promise(resolve => {
        let loading = false;
        const finish = refreshed => {
          clearTimeout(timer);
          observer.disconnect();
          resolve({step:'target', previousIds:ids, oldEmptyUnverified:!refreshed});
        };
        const observe = () => {
          const root = one(drawer, '.adjustTask');
          const selected = shown(drawer,'.ovui-radio-item--checked').some(el => text(el) === '定向溢价');
          if (!root || !selected) return;
          if (isBusy(root)) loading = true;
          else if (loading || !oldEmpty.isConnected || !visible(oldEmpty) || !emptyLabel.test(text(oldEmpty))) finish(true);
        };
        const observer = new MutationObserver(observe);
        observer.observe(drawer,{subtree:true, childList:true, attributes:true, characterData:true});
        const timer = setTimeout(() => finish(false), 3500);
        target.click();
        observe();
      });
    }
    return unknown('调控尚未选中定向溢价');
  }
  const root = one(drawer, '.adjustTask');
  const report = root?.closest('.tab-content') ?? root ?? drawer;
  const denial = /无权|(?:暂无|没有|无)[^\n。]{0,10}权限|权限不足|未授权|访问受限|请(?:重新)?登录|登录已过期|加载失败|请求失败|网络异常/u;
  if (denial.test(document.title) || shown(document,'[role="alert"], [aria-live="assertive"]')
      .some(el => denial.test(text(el)))) {
    return unknown('当前页面提示权限、登录或加载异常', false, true);
  }
  if (denial.test(text(report))) {
    const notice = [...report.querySelectorAll('*')].some(el => visible(el) &&
      (!el.closest('tr') || el.closest('td[colspan], [role="alert"]')) && (!el.childElementCount || el.matches('[role="alert"],.ovui-empty')) &&
      denial.test(text(el)));
    if (notice) return unknown('定向溢价任务报表提示权限、登录或加载异常', false, true);
  }
  if (!root) return unknown('未找到该项目的定向溢价任务表');
  if (isBusy(report)) return {...unknown('任务报表正在加载', true), ...(operation === 'turn' && {turnNotSent:true})};

  const startSelector = 'input[placeholder="请选择开始日期"]', endSelector = 'input[placeholder="请选择结束日期"]';
  const dateSelector=startSelector+','+endSelector;
  let dateArea=shown(root,dateSelector).length?root:report;
  let sharedDates=false;
  if (!shown(dateArea,dateSelector).length) {
    // Current project drawers put the tab's reporting date above the tabs.
    // Use only this verified drawer's sibling indicator card and read it as-is.
    const tabs=report.parentElement, inner=tabs?.parentElement;
    if (report.matches('.tab-content') && tabs?.matches('.drawer-tabs') && inner?.matches('.drawer-content-inner') &&
        inner.closest('.ovui-drawer')===drawer) {
      const shared=one(inner,':scope > .promotion-data-overview > .oc-promotion-data-overview[data-e2e="indicator_card"] > .custom-std-control-bar');
      if (shared) { dateArea=shared; sharedDates=true; }
    }
  }
  const start = one(dateArea, startSelector), end = one(dateArea, endSelector);
  if (!start || !end) return unknown('未能唯一核实任务报表自己的日期范围');
  if (start.value !== day || end.value !== day) {
    if (!sharedDates && operation === 'open' && !done.includes('refreshed')) {
      if (!done.includes('calendar')) {
        if (shown(document, '.oc-range-picker-shortcut-item').length) return unknown('已有其他打开的日期面板', false, true);
        return navigate(start, 'calendar');
      }
      const today = only(shown(document, '.oc-range-picker-shortcut-item').filter(el => text(el) === '今天'));
      return navigate(today, 'today');
    }
    return unknown('定向溢价任务报表起止日期与统计日不符');
  }

  // A task search and an unrestricted task-status control must both be visible.
  // A missing or blank status label cannot prove the absence of a filter.
  const form = shown(report, 'input:not([type="hidden"]), select, [role="combobox"]').filter(el =>
    !el.closest('thead, tbody, .ovui-pagination, .ovui-radio-item') && el !== start && el !== end &&
    (el.matches('input,select') || !el.querySelector('input,select')));
  const search = only(form.filter(searchField));
  function taskStatus(el) {
    if (el === search) return false;
    const wrap = el.closest('[data-auto-id="oc-select"], .oc-row-cascader, .ovui-select, [role="combobox"]') ?? el;
    return /任务状态/u.test(clue(el)) || [el, wrap, wrap.parentElement].some(node =>
      node && /^任务状态[:：]?$/u.test(compact(text(node.previousElementSibling))));
  }
  const status = only(form.filter(taskStatus));
  const statusValue = status?.tagName === 'SELECT' ? text(status.selectedOptions[0]) :
    String(status?.value || status?.getAttribute('aria-valuetext') ||
      text(status?.closest('.ovui-select, [data-auto-id="oc-select"], [role="combobox"]') ?? status)).trim();
  if (!search || search.value !== '' || !status || !/^(?:(?:任务)?状态[:：]?)?(?:不限|全部(?:任务)?(?:状态)?)$/u.test(compact(statusValue)) ||
      form.some(el => el !== search && el !== status) || shown(report, '.oc-filter-echo-item').length) {
    return unknown('任务搜索、任务状态不限或其他筛选条件未核实');
  }

  // OVUI may split the header/body across tables. Bind both to .adjustTask;
  // a material boost table can be mounted briefly while switching task type.
  const layout = tableLayout(root), {head,titles,nameIndex,statusIndex,idIndex,body} = layout;
  if (!head || nameIndex < 0 || statusIndex < 0 || titles.some(title => /调控素材|调控时长/u.test(title))) {
    return unknown('任务表头缺失、重复或仍显示素材起量明细');
  }
  // The live empty OVUI table keeps a zero-height tbody and removes the pager.
  // Require the table's own empty component, unique split head/body and no
  // rows (including hidden ones) before accepting this specific zero state.
  const emptyComponent = one(root,tableEmptySelector);
  const zeroBody = only([...root.querySelectorAll('.ovui-table__body-wrapper table > tbody')]);
  const tableContainer = head.closest('.ovui-table__head-wrapper')?.parentElement;
  const widgetZero = !!emptyComponent && emptyLabel.test(text(emptyComponent)) &&
    text(one(emptyComponent,'[data-auto-id="oc-msg-single"]')) === text(emptyComponent) &&
    tableContainer?.matches('.ovui-table__container') === true && zeroBody?.rows.length === 0 &&
    zeroBody.closest('.ovui-table__body-wrapper').parentElement === tableContainer &&
    emptyComponent.closest('.ovui-table__empty-wrapper').parentElement === tableContainer &&
    root.querySelectorAll('table').length === 2 && root.querySelectorAll('tbody').length === 1;
  const taskBody = body ?? (widgetZero ? zeroBody : null);
  if (!taskBody) return unknown('无法唯一确定定向溢价任务表体');
  const emptyRow = row => row.cells.length === 1 && emptyLabel.test(text(row));
  const rows = [], summaryCounts = [];
  for (const row of [...taskBody.rows].filter(visible)) {
    if (emptyRow(row)) continue;
    const offset = row.cells.length - titles.length;
    const cell = column => offset < 0 || column < 0 ? null : row.cells[offset + column];
    const field = cell(nameIndex);
    const nameCell = text(field), idCell = text(cell(idIndex));
    const summary = compact(nameCell).match(/^共([\d,]+)项$/u);
    if (row.matches('.ovui-t-summary') || (summary && !idCell)) {
      const summaryLabel = summary ?? text(row).match(/共\s*([\d,]+)\s*项/u);
      if (summaryLabel) summaryCounts.push(Number(summaryLabel[1].replaceAll(',', '')));
      continue;
    }
    const toggle = one(row, 'td.td-switch [data-auto-id="oc-switch"] .ovui-switch[data-e2e="switch"]');
    const on = toggle?.classList.contains('ovui-switch--checked');
    const off = !!toggle?.querySelector('.ovui-switch__thumb--to-unchecked');
    const loading = toggle?.closest('[aria-busy="true"], .ovui-switch--loading');
    // Read the task's own daily report cell. Blanks, rounded amounts and other monetary columns stay unknown.
    const spend = offset === 0 ? text(cell(layout.spendIndex)).normalize('NFKC').trim() : '';
    const parts = /^(?:¥\s*)?(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?$/u.exec(spend);
    const spendFen = parts ? Number(parts[1].replaceAll(',', '') + (parts[2] ?? '').padEnd(2,'0')) : null;
    rows.push({...taskIdentity(row,layout), status:text(cell(statusIndex)) || null, enabled:toggle && !loading && on !== off ? on : null,
      ...(Number.isSafeInteger(spendFen) && {spendFen})});
  }

  const pagers = shown(root, '.ovui-pagination');
  let pager = only(pagers);
  // Some OVUI pagers are siblings of the table. Accept a sibling only if
  // this wrapper contains the one task table and no other visible table.
  if (!pagers.length && root !== report) {
    for (let part = root.parentElement; part && report.contains(part); part = part.parentElement) {
      if (shown(part, 'table').some(table => !root.contains(table))) break;
      const candidates = shown(part, '.ovui-pagination');
      if (candidates.length) { pager = only(candidates); break; }
    }
  }
  const totalLabel = pager && text(one(pager, '.ovui-page-total')).match(/^共\s*(\d+|\d{1,3}(?:,\d{3})+)\s*条记录$/u);
  const unpagedZero = widgetZero && !report.querySelector('.ovui-pagination');
  const total = totalLabel ? Number(totalLabel[1].replaceAll(',', '')) : unpagedZero ? 0 : null;
  const sizeLabel = pager && one(pager, '.ovui-page-select input')?.value.match(/^(\d+)\s*条(?:\/页)?$/u);
  const size = sizeLabel ? Number(sizeLabel[1]) : null;
  const activePages = pager ? shown(pager, '.ovui-page-turner__item--active') : [];
  const activePage = text(only(activePages));
  const empty = !rows.length && summaryCounts.every(count => count === 0) &&
    (widgetZero || [...taskBody.rows].some(row => visible(row) && emptyRow(row)) || shown(root, '.ovui-empty').some(el => emptyLabel.test(text(el))));
  const current = activePage && /^\d+$/u.test(activePage) ? Number(activePage) : total === 0 && empty ? 1 : null;
  const nextIcons = pager ? shown(pager, '.ovui-page-turner__next-icon') : [];
  const next = only(nextIcons)?.closest('li,button,[role="button"]');
  const hasNext = next ? !disabled(next) : false;
  const pages = size > 0 ? Math.ceil(total / size) : null;
  const pagerKnown = (!!pager || unpagedZero) && Number.isSafeInteger(total) && Number.isSafeInteger(current) && current > 0 &&
    (total === 0 ? empty && current === 1 && !hasNext : Number.isSafeInteger(size) && size > 0 && current <= pages && hasNext === (current < pages)) &&
    activePages.length <= 1 && nextIcons.length <= 1 && (!nextIcons.length || !!next) && (!empty || total === 0);
  const sortKey = JSON.stringify([...head.cells].map((cell, i) =>
    [i, titles[i], cell.getAttribute('aria-sort'), cell.querySelector('[class*="sorter-"][class*="--active"]')?.className ?? null])
    .filter(([, , aria, marker]) => aria || marker));
  const view = {scopeKnown:true, busy:false, pagerKnown, total, size, page:current, hasNext, empty, rows, sortKey};
  if (operation !== 'turn') return view;
  if (!pagerKnown || !Number.isSafeInteger(number) || number < 1) return unknown('无法核实任务分页');
  const rowIdentity = list => JSON.stringify(list, (key, value) => key === 'spendFen' ? undefined : value);
  if (expectedPage && (current !== expectedPage.page || total !== expectedPage.total || size !== expectedPage.size ||
      hasNext !== expectedPage.hasNext || sortKey !== expectedPage.sortKey || rowIdentity(rows) !== rowIdentity(expectedPage.rows))) {
    return unknown('翻页前任务清单或原页归属已变化');
  }
  if (number === current) return {turned:true};
  let button;
  if (number === 1) button = only(shown(pager, 'li, button').filter(el => text(el) === '1'));
  else if (number === current + 1 && hasNext) button = next;
  if (!button || disabled(button)) return unknown('无法定位任务表自己的首页或下一页');
  button.click();
  return {turned:true};
}

function run(page, {accountId, projectId, day}, operation, done = [], number, expectedPage) {
  const ids = operation === 'previous' ? [accountId] : [accountId, projectId];
  if (!ids.every(id => typeof id === 'string' && /^\d{1,180}$/u.test(id)) ||
      typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(day)) throw new TypeError('需要完整户号、父项目 ID 和统计日期');
  return page.evaluate(taskDrawer, {accountId, projectId, day, projectRoot, projectUuidPattern, operation, done, number, expectedPage});
}

export const inspectTargetTasks = (page, scope) => run(page, scope, 'inspect');

export async function openTargetTasks(page, scope, {loadingGraceMs=0,onProjectOpened}={}) {
  let until = Date.now() + 8000;
  const done = [];
  let last, previousIds = new Set(), oldEmptyUnverified = false;
  do {
    last = await run(page, scope, 'open', done);
    if (last.blocked) throw new Error(last.reason);
    if (last.scopeKnown && last.rows.some(row => previousIds.has(row.id))) {
      last = {reason:'定向溢价页仍显示切换前的素材起量任务 ID'};
    } else if (last.scopeKnown && last.empty && oldEmptyUnverified) {
      last = {reason:'尚未核实素材起量空表已切换为定向溢价空表'};
    } else if (last.scopeKnown) {
      // Date inputs can update before the rows. Reload once and verify the
      // report date and selected task type on the new document.
      if (!done.includes('today') || done.includes('refreshed')) return;
      await page.reload();
      done.splice(0, done.length, 'refreshed');
      previousIds.clear();
      oldEmptyUnverified = false;
    } else if (last.step) {
      done.push(last.step);
      if (last.step==='project') onProjectOpened?.();
      if (last.step === 'target') {
        previousIds = new Set(last.previousIds);
        oldEmptyUnverified = !!last.oldEmptyUnverified;
      }
    }
    await delay(100);
    if (Date.now() >= until && last.busy && loadingGraceMs > 0) {
      // The drawer, parent and selected task type have already been checked by
      // taskDrawer. Give the same report one bounded chance to finish loading.
      until += Math.min(4000,loadingGraceMs);
      loadingGraceMs = 0;
    }
  } while (Date.now() < until);
  throw new Error(last?.reason ?? '未能核实该项目的定向溢价任务列表');
}

export async function turnTargetTaskPage(page, scope, number, expectedPage) {
  const result = await run(page, scope, 'turn', [], number, expectedPage);
  if (result.turned) return;
  const error = new Error(result.reason ?? '任务分页控件未能确认');
  if (result.turnNotSent === true) error.code = taskPageBusyBeforeTurn;
  throw error;
}

export async function leaveTargetTasks(page, scope) {
  const until = Date.now() + 4000;
  const done = [];
  do {
    const result = await run(page, scope, 'leave', done);
    if (result.listed) return;
    if (result.step) done.push(result.step);
    else if (!done.length) throw new Error(result.reason);
    await delay(100);
  } while (Date.now() < until);
  throw new Error('关闭项目抽屉后无法核实本户项目列表');
}

export async function closePreviousTargetDrawer(page, {accountId, day}) {
  const scope = {accountId, day};
  let result = await run(page, scope, 'previous');
  if (result.shellUrl) {
    if (await page.url() !== result.shellUrl) throw new Error('重新加载前，专用盘点标签地址已变化');
    await page.reload({timeout:8000});
    const until = Date.now() + 4000;
    do {
      result = await run(page, scope, 'previous', ['shell-reload']);
      if (result.projectId) throw new Error('盘点页重新加载后出现项目抽屉，请核对原页面');
      if (result.listed || result.blocked) break;
      await delay(100);
    } while (Date.now() < until);
  }
  if (result.listed) return;
  if (!result.projectId) throw new Error(result.reason);
  await leaveTargetTasks(page, {accountId, day, projectId:result.projectId});
}

// OVUI mounts its separate cost-protection badge after the business status.
export const priceStatus = status => typeof status==='string'
  ? status.split('\n').filter(line=>line.trim()!=='保').join('\n') : status;
