import { setTimeout as delay } from 'node:timers/promises';
import { matchesAccount, matchesProjectList, projectMaterialEntry } from './zhiqing-controls.mjs';
import { parseTable, tableFields } from './zhiqing-tables.mjs';

export const projectRoot = '.common-table-root:has(input[placeholder="输入项目ID或名称后回车搜索"])';
const materialRoot = '.common-table-root:has(#std-drawer-add-material-btn)';
const drawer = '.ovui-drawer:has(#std-drawer-add-material-btn)';
const dateScopes = {
  projects: '.oc-promotion-tool-bar',
  materials: drawer + ' .oc-promotion-data-overview-control-bar',
};
const filterSetting = '.config-area:has([data-auto-id="oc-select"][data-e2e*="_stat_cost__"])';
const columns = { spend: '消耗(元)', pay: '付费次数' };
const compact = value => String(value ?? '').normalize('NFKC').replace(/\s+/gu, '');
const validFilter = items => items?.length === 1 && /^项目消耗:大于等于0\.10*元$/u.test(compact(items[0]));
const ordinary = rows => rows.filter(row => row.id !== null);
const keys = rows => ordinary(rows).map(row => row.id).join(',');
const hasLive = rows => rows.some(row => row.id === null);
const descending = (rows, field) => rows.every((row, i) => i === 0 || rows[i - 1][field] >= row[field]);
const complete = (count, live, total) => count === total || (live && count + 1 === total);

class ViewTimeout extends Error {}

async function waitFor(check, name, timeout=8000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() >= deadline) throw new ViewTimeout('等待' + name + '超时。');
    await delay(120);
  }
}

function verifiedFilter(url, accountId) {
  if (!url || !matchesAccount(url, accountId)) return null;
  try {
    const raw = new URL(url).searchParams.get('filter');
    const data = JSON.parse(decodeURIComponent(raw));
    const cost = data.stat_cost;
    return Object.keys(data).length === 1 && String(cost.type) === '4' && Array.isArray(cost.value)
      && cost.value.length === 1 && /^0\.10*$/u.test(String(cost.value[0])) ? raw : null;
  } catch { return null; }
}

function projectView(url) {
  return /^\/ad\/web\/std\/manage\/?$/u.test(new URL(url).pathname);
}

function materialView(url, id) {
  return new RegExp('/std-drawer/material/' + id + '/[0-9]+/video/?$').test(new URL(url).pathname);
}

async function checkLogin(task, page, handOff = true) {
  const state = await page.evaluate(function recognizeLogin() {
    const body = document.body?.innerText.slice(0, 2200) ?? '';
    const challenge = /请完成(?:安全|滑块)验证|拖动滑块|扫码登录/u.test(body);
    const password = [...document.querySelectorAll('input[type="password"]')].some(el => el.getBoundingClientRect().width > 0);
    return { url: location.href, needsLogin: /登录|验证/u.test(document.title) || challenge || password };
  });
  if (state.needsLogin) {
    if (handOff) await task.handOff();
    const error = new Error('请在 ego lite 的投放页面完成登录或验证，完成后继续取数。');
    error.code = 'EGO_LOGIN_REQUIRED';
    throw error;
  }
  return state.url;
}

async function setToday(page, kind, day) {
  const scope = dateScopes[kind];
  const get = () => page.evaluate(function readDate(selector) {
    const root = document.querySelector(selector);
    const first = root?.querySelector('input[placeholder="请选择开始日期"]');
    const last = root?.querySelector('input[placeholder="请选择结束日期"]');
    return first && last ? [first.value, last.value] : null;
  }, scope);
  const pair = await waitFor(get, '日期范围');
  if (pair.every(value => value === day)) return;
  await page.click(scope + ' input[placeholder="请选择开始日期"]', { label: '打开投放日期范围' });
  await page.click('.oc-range-picker-shortcut-item:text-is("今天")', { label: '选择今天' });
  const datesMatch = async () => (await get())?.every(value => value === day);
  await waitFor(datesMatch, '当天起止日期');
  // 日期框先于表格更新，重载并验证新文档避免带回上一个日期的明细。
  await page.reload();
  await waitFor(datesMatch, '重新载入后的当天日期');
}

async function setFilter(page, clearSearch = false) {
  const get = () => page.evaluate(function readFilter(selector) {
    const root = document.querySelector(selector);
    return root && {
      status: root.querySelector('.oc-row-cascader input[readonly]')?.value,
      search: root.querySelector('input[placeholder="输入项目ID或名称后回车搜索"]')?.value,
      items: [...root.querySelectorAll('.oc-filter-echo-item')].map(item => item.innerText),
    };
  }, projectRoot);
  let current = await waitFor(async () => {
    const state = await get();
    return state?.status && (!clearSearch || typeof state.search === 'string') && state;
  }, '项目状态');
  let searchChanged = false;
  if (clearSearch && current.search !== '') {
    const search = projectRoot + ' input[placeholder="输入项目ID或名称后回车搜索"]';
    await page.fill(search, '');
    await page.press(search, 'Enter');
    current = await waitFor(async () => {
      const state = await get();
      return state?.status && state.search === '' && state;
    }, '清空项目名称或 ID 搜索');
    searchChanged = true;
  }
  const statusChanged = current.status !== '不限';
  if (statusChanged) {
    await page.click(projectRoot + ' .oc-row-cascader input[readonly]', { label: '打开项目状态筛选' });
    await page.click('text="不限"', { label: '选择全部项目状态' });
    current = await waitFor(async () => {
      const state = await get();
      return state?.status === '不限' && state;
    }, '全部项目状态回显');
  }
  if (validFilter(current.items)) return searchChanged || statusChanged;
  await page.click(projectRoot + ' [data-e2e="project_more_filter__promotionMoreFilter"] button', { label: '打开项目更多筛选' });
  if (current.items.some(item => !compact(item).startsWith('项目消耗:'))) {
    await page.click('text="重置筛选项"', { label: '清理其他项目筛选' });
  }
  await page.click('.title-item-text:text-is("项目消耗")', { label: '选择项目消耗' });
  const operator = await page.evaluate(selector => document.querySelector(selector)?.value, filterSetting + ' [data-auto-id="oc-select"] input');
  if (operator !== '大于等于') {
    await page.click(filterSetting + ' .ovui-select__input', { label: '打开消耗比较条件' });
    await page.click('span.oc-typography-value-int:text-is("大于等于")', { label: '选择大于等于' });
  }
  const amount = filterSetting + ' input[placeholder="请输入"]';
  await page.fill(amount, '0.1');
  await waitFor(() => page.evaluate(selector => /^0\.10*$/u.test(document.querySelector(selector)?.value), amount), '消耗金额 0.1 元');
  await page.click('.ovui-modal button:has-text("确定")', { label: '确认项目消耗筛选' });
  await waitFor(async () => validFilter((await get())?.items), '项目消耗筛选回显');
  return true;
}

export async function inspectTable(page, kind, details = false, allProjectColumns = false, readbackIds = null, includePayments = true) {
  return page.evaluate(function tableSnapshot({ rootSelector, dateSelector, kind, details, fields, allProjectColumns, readbackIds, includePayments }) {
    const root = document.querySelector(rootSelector);
    const date = document.querySelector(dateSelector);
    if (!root || !date) return null;
    const head = root.querySelector('.ovui-table__head-wrapper thead .ovui-th')?.parentElement;
    const body = root.querySelector('.ovui-table__body-wrapper tbody');
    const pager = root.querySelector('.ovui-pagination');
    const summary = root.querySelector('tr.ovui-t-summary');
    const panel = root.closest('.ovui-drawer');
    const visible = el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
    function readSwitch(row) {
      const found = row.querySelectorAll('td.td-switch [data-auto-id="oc-switch"] .ovui-switch[data-e2e="switch"]');
      const switches = readbackIds === null ? found : [...found].filter(visible);
      if (switches.length !== 1) return null;
      const control = switches[0];
      const on = control.classList.contains('ovui-switch--checked');
      const off = control.querySelector('.ovui-switch__thumb--to-unchecked') !== null;
      // disabled 只表示不能点击。控件尚未就绪或开关标记冲突时保留未知值。
      return on === off ? null : on;
    }
    const recordRows = [...(body?.rows ?? [])].filter(row => !row.matches('.ovui-t-summary, .custom-active-extra-row'));
    const total = pager?.querySelector('.ovui-page-total')?.innerText.match(/共\s*([\d,]+)\s*条记录/u)?.[1];
    const active = pager?.querySelector('.ovui-page-turner__item--active')?.textContent.trim();
    const next = pager?.querySelector('li:has(.ovui-page-turner__next-icon)');
    const sort = [...(head?.cells ?? [])].find(cell => cell.querySelector('.ovui-th__sorter-down--active'));
    const empty = (!total || Number(total) === 0) && /^(?:暂无数据|暂无记录|暂无素材|暂无项目|无数据)$/mu.test(root.innerText);
    const heads = Array.from(head?.cells ?? [], cell => cell.innerText.trim());
    const titles = heads.map(name => name.normalize('NFKC').replace(/\s+/gu, ''));
    const nameColumn = titles.indexOf(fields.name);
    const spendColumn = titles.indexOf(fields.spend);
    const wanted = new Set(Object.values(fields));
    const indexes = titles.flatMap((title, index) => (allProjectColumns || wanted.has(title)) &&
      (includePayments || title !== fields.pay) ? [index] : []);
    const cellAt = (row, column) => column < 0 ? undefined : row.cells[row.cells.length - heads.length + column];
    const cellText = (row, column) => cellAt(row, column)?.textContent?.trim() ?? '';
    const extract = row => indexes.map(index => (cellAt(row, index)?.innerText ?? '').split(/\n/u).map(s => s.trim()).filter(Boolean));
    const names = recordRows.map(row => cellText(row, nameColumn));
    const summaryCells = summary ? extract(summary) : null;
    const state = {
      url: location.href,
      account: document.querySelector('.navigator-ocean-navigator-user-account-info-description-default')?.innerText.match(/ID\s*[:：]\s*(\d+)/iu)?.[1],
      id: [...(panel?.querySelectorAll('.tag-text-info__text') ?? [])]
        .map(el => el.innerText.match(/^项目\s*ID\s*[:：]\s*(\d+)$/u)?.[1]).find(Boolean),
      start: date.querySelector('input[placeholder="请选择开始日期"]')?.value,
      end: date.querySelector('input[placeholder="请选择结束日期"]')?.value,
      items: [...root.querySelectorAll('.oc-filter-echo-item')].map(el => el.innerText),
      status: root.querySelector('.oc-row-cascader input[readonly]')?.value,
      search: root.querySelector('input[placeholder="输入项目ID或名称后回车搜索"]')?.value,
      updated: document.querySelector('.oc-promotion-tool-bar')?.innerText.match(/\d{2}-\d{2}\s+\d{2}:\d{2}更新/u)?.[0] ?? null,
      busy: [...root.querySelectorAll('[aria-busy="true"],.ovui-loading-mask,.ovui-skeleton')].some(visible),
      empty,
      total: total ? Number(total.replaceAll(',', '')) : !pager && empty ? 0 : null,
      page: active ? Number(active) : null,
      hasNext: !!next && !next.classList.contains('ovui-page-turner__item--disabled'),
      size: Number(pager?.querySelector('.ovui-page-select input')?.value.match(/^(\d+)\s*条/u)?.[1] ?? 0),
      sort: sort?.innerText,
      firstRowReady: kind === 'materials' && recordRows.some((row, index) =>
        (/素材\s*ID\s*[:：]\s*\d+/iu.test(names[index]) || names[index].startsWith('直播间画面'))
        && /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?(?:\s*元)?$/u.test(cellText(row, spendColumn))),
    };
    if (readbackIds !== null) {
      const visibleNodes = (selector, parent = document) => [...parent.querySelectorAll(selector)].filter(visible);
      const search = visibleNodes('input[placeholder="输入项目ID或名称后回车搜索"]', root);
      const accountHeader = visibleNodes('.navigator-ocean-navigator-user-account-info-description-default');
      const headerIds = [...(accountHeader[0]?.innerText ?? '').matchAll(/ID\s*[:：]\s*(\d+)/giu)];
      const scoped = head && body && visible(head) && visible(body) && titles.filter(name => name === fields.name).length === 1 &&
        root === visibleNodes(rootSelector)[0] && visibleNodes(rootSelector).length === 1 &&
        date === visibleNodes(dateSelector)[0] && visibleNodes(dateSelector).length === 1 &&
        accountHeader.length === 1 && headerIds.length === 1 && headerIds[0][1] === state.account &&
        search.length === 1 && visibleNodes('.oc-row-cascader input[readonly]', root).length === 1 &&
        visibleNodes('[data-e2e="project_more_filter__promotionMoreFilter"] button', root).length === 1 &&
        visibleNodes('input[placeholder="请选择开始日期"]', date).length === 1 &&
        visibleNodes('input[placeholder="请选择结束日期"]', date).length === 1 &&
        !visibleNodes('.ovui-drawer, .ovui-modal, [role="dialog"], [aria-modal="true"]').length &&
        !visibleNodes('tr td textarea, tr td [contenteditable="true"], tr td input:not([readonly]):is([type="text"],[type="number"],:not([type]))', root).length;
      const pagerKnown = visibleNodes('.ovui-pagination', root).length === 1 && pager &&
        visibleNodes('.ovui-page-total', pager).length === 1 && visibleNodes('.ovui-page-select input', pager).length === 1 &&
        (state.total === 0 || visibleNodes('.ovui-page-turner__item--active', pager).length === 1);
      const sortKey = Array.from(head?.cells ?? [], (cell, index) => {
        const active = cell.querySelector('[class*="sorter-"][class*="--active"]');
        return [index, cell.getAttribute('aria-sort'), active?.getAttribute('class') ?? null];
      }).filter(([, aria, marker]) => aria || marker);
      const allowed = new Set(readbackIds === true ? [] : readbackIds);
      const rowInfo = recordRows.map(row => {
        const markers = visibleNodes('.oc-promotion-product-adinfo-id-wrap', row);
        const id = markers.length === 1 && markers[0].innerText.trim().match(/^ID\s*[:：]\s*(\d+)$/iu)?.[1];
        return { id:id || null, ...((readbackIds === true || allowed.has(id)) && { switchOn:readSwitch(row) }) };
      });
      const emptyRows = recordRows.every(row => /^(?:暂无数据|暂无记录|暂无项目|无数据)$/u.test(row.innerText.trim()));
      return { url:state.url, account:state.account, start:state.start, end:state.end, scopeKnown:Boolean(scoped),
        status:state.status, items:state.items, search:search[0]?.value, busy:state.busy, pagerKnown:Boolean(pagerKnown),
        total:state.total, size:state.size, page:state.page ?? (state.total === 0 && empty ? 1 : null),
        hasNext:state.hasNext, updated:state.updated, sortKey:JSON.stringify(sortKey), empty:empty && emptyRows,
        rows:state.total === 0 && empty && emptyRows ? [] : rowInfo };
    }
    // 轮询只读身份列和汇总。页码、排序可能先于表体变化，两次观测还需核对明细身份。
    const idPattern = kind === 'materials' ? /素材\s*ID\s*[:：]\s*(\d+)/giu : /ID\s*[:：]\s*(\d+)/giu;
    const ids = names.map(name => [...name.matchAll(idPattern)].at(-1)?.[1]);
    state.rowKeys = ids.filter(Boolean).join(',');
    state.signature = JSON.stringify([state.total, state.page, state.hasNext, state.size, state.sort, empty, heads, summaryCells,
      ids.map((id, i) => id ?? names[i])]);
    if (details) {
      state.heads = indexes.map(index => heads[index]);
      state.summary = summaryCells;
      state.records = recordRows.map(row => ({
        cells: empty && !state.firstRowReady ? Array.from(row.cells, cell => [cell.innerText.trim()]) : extract(row),
        switchOn: readSwitch(row),
      }));
    }
    return state;
  }, { rootSelector: kind === 'projects' ? projectRoot : materialRoot, dateSelector: dateScopes[kind], kind, details,
    fields: tableFields[kind], allProjectColumns, readbackIds, includePayments });
}

async function selectDown(page, name) {
  // 固定列可能盖住箭头。触发该列自己的 DOM 控件，再核对活动箭头和实际行序。
  await page.evaluate(function clickDescending({ rootSelector, name }) {
    const headers = [...(document.querySelector(rootSelector)?.querySelectorAll('.ovui-table__head-wrapper th.ovui-th') ?? [])]
      .filter(el => el.innerText.normalize('NFKC').replace(/\s+/gu, '') === name);
    const arrow = headers.length === 1 && headers[0].querySelector('.ovui-th__sorter-down');
    if (!arrow) throw new Error('未找到唯一的「' + name + '」降序箭头。');
    if (!arrow.classList.contains('ovui-th__sorter-down--active')) arrow.click();
  }, { rootSelector: materialRoot, name });
}

function pageComplete(raw, normalCount, live) {
  if (!raw.size) return raw.page === 1 && !raw.hasNext && complete(normalCount, live, raw.total);
  const start = (raw.page - 1) * raw.size;
  // 部分表的总数包含置顶直播间，另一些表将它独立于常规分页。
  const totals = live ? [raw.total, raw.total - 1] : [raw.total];
  return totals.some(total => normalCount === Math.min(raw.size, Math.max(0, total - start))
    && raw.hasNext === (start + raw.size < total));
}

const cents = yuan => Math.round(yuan * 100);
const spendInCents = rows => rows.reduce((sum, row) => sum + cents(row.spend), 0);
const payments = rows => rows.reduce((sum, row) => sum + row.pay, 0);
function remainingAtMost100(totalCents, readCents) {
  const remaining = totalCents - readCents;
  return remaining >= 0 && remaining <= 10000;
}
const materialChange = message => Object.assign(new Error(message), { code: 'EGO_MATERIAL_DATA_CHANGED' });

function matchesMaterialTotals(dataset, totals, pageNumber, liveRow) {
  if (pageNumber === 1 && Boolean(liveRow) !== Boolean(dataset.liveRow)) return false;
  // 后页可重复显示固定行，也可连同它的金额和付费一起扣除。两项必须同时对齐。
  if (liveRow && (!dataset.liveRow || cents(liveRow.spend) !== cents(dataset.liveRow.spend) || liveRow.pay !== dataset.liveRow.pay)) return false;
  const spend = cents(totals.spend);
  if (spend === dataset.spendCents && totals.pay === dataset.pay) return true;
  return pageNumber > 1 && !liveRow && dataset.liveRow
    && spend + cents(dataset.liveRow.spend) === dataset.spendCents && (dataset.pay === undefined || totals.pay + dataset.liveRow.pay === dataset.pay);
}

function materialTotalsIssue(dataset, totals, pageNumber, liveRow) {
  const withPay = dataset.pay !== undefined;
  const receipt = (spendCents, pay) => `${spendCents} 分${withPay ? `、付费 ${pay} 次` : ''}`;
  const fixed = row => row ? receipt(cents(row.spend), row.pay) : '未显示';
  const metrics = withPay ? '消耗或付费' : '消耗';
  return `当前页素材${metrics}与首页汇总未对齐。第 ${pageNumber} 页汇总 ${receipt(cents(totals.spend), totals.pay)}，首页 ${receipt(dataset.spendCents, dataset.pay)}。`
    + `固定直播间画面本页 ${fixed(liveRow)}，首页 ${fixed(dataset.liveRow)}。`;
}

function materialDataset(state) {
  return { count: state.total, spendCents: cents(state.totals.spend), pay: state.totals.pay,
    liveRow: state.rows.find(row => row.id === null) };
}

function fullMaterialSpendIssue(spendCents, dataset, pages) {
  return `全量素材消耗与首页汇总不一致。读完 ${pages} 页后明细 ${spendCents} 分，首页 ${dataset.spendCents} 分。`;
}

export async function collect(task, page, { accountId, timeZone, previousUrl, onProgress, funnel = false,
  fullData = false, positiveSpendOnly = false, includePayments = true, includeMaterialPayments = includePayments,
  allowApproximateMaterials = false, roomPage }) {
  if (typeof accountId !== 'string' || !/^\d+$/u.test(accountId)) throw new TypeError('投放户号必须是数字字符串。');
  if (typeof timeZone !== 'string' || !timeZone) throw new TypeError('需要统计时区。');
  const started = Date.now();
  const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const day = formatter.format(started);
  const allProjects = fullData && positiveSpendOnly !== true;
  const canUseReference = allowApproximateMaterials === true && fullData === true &&
    positiveSpendOnly === true && includeMaterialPayments === true;
  const stats = { projectPages: 0, materialPages: 0, datasetRestarts: 0, payPassesSkipped: 0 };
  const projects = [];
  const funnelReader = funnel ? await import('./funnel-columns.mjs') : null;
  let funnelColumns;
  const pageUpdates = [];
  let openedMaterial;
  const checkLoginPage = () => checkLogin(task, page, !roomPage);
  const projectUrl = new URL('https://ad.oceanengine.com/ad/web/std/manage');
  projectUrl.searchParams.set('aadvid', accountId);

  function matchesView(view, kind, id) {
    if (!view || view.busy || !matchesAccount(view.url, accountId) || view.account !== accountId ||
        view.start !== day || view.end !== day) return false;
    return kind === 'materials' ? view.id === id && materialView(view.url, id)
      : projectView(view.url) && view.status === '不限' && (allProjects
        ? matchesProjectList(view.url,accountId) && view.items.length === 0 && view.search === ''
        : validFilter(view.items) && (positiveSpendOnly !== true || view.search === '' && matchesProjectList(view.url, accountId, false, day)));
  }

  async function current(kind, id, { targetPage, targetSort, dataset, accept, firstMaterialPage, onRows, deferMaterialTotals = false } = {}) {
    const allProjectColumns = Boolean(funnelReader) && kind === 'projects';
    const readPayments = kind === 'materials' ? includeMaterialPayments : includePayments;
    let signature, stableSince, lastRead, lastIssue, resetFrom, mismatch;
    try {
      const state = await waitFor(async () => {
        const view = await inspectTable(page, kind, false, allProjectColumns, null, readPayments);
        if (!matchesView(view, kind, id)) { signature = undefined; return null; }
        if (view.firstRowReady) onRows?.();
        if (firstMaterialPage && view.page > 1 && !resetFrom) {
          resetFrom = new Set(view.rowKeys.split(',').filter(Boolean));
          await clickPage('materials', id, view, 1);
          signature = undefined;
          return null;
        }
        const { total } = view;
        if (!Number.isSafeInteger(total) || total < 0 || (targetPage && (view.page ?? 1) !== targetPage) ||
            (targetSort && compact(view.sort) !== targetSort)) { signature = undefined; return null; }
        if (resetFrom && view.rowKeys.split(',').some(key => resetFrom.has(key))) {
          mismatch = '回首页后的素材 ID 与离开的后页重叠。';
          signature = undefined;
          return null;
        }
        const emptyCandidate = total === 0 && !view.firstRowReady;
        if (emptyCandidate && (!view.empty || view.hasNext)) { signature = undefined; return null; }
        if (dataset && total !== dataset.count) {
          mismatch = `第 ${view.page} 页素材分页总数 ${total}，与首页 ${dataset.count} 不同。`;
          return null;
        }
        const now = Date.now();
        if (signature !== view.signature) {
          signature = view.signature;
          stableSince = now;
          lastRead = undefined;
        }
        // 等首屏固定行或空状态挂载时，无需反复传输所有单元格。
        const settleMs = emptyCandidate ? 650 : firstMaterialPage ? 180 : 0;
        if (now - stableSince < settleMs || (lastRead !== undefined && now - lastRead < 500)) return null;
        lastRead = now;
        const raw = await inspectTable(page, kind, true, allProjectColumns, null, readPayments);
        if (!matchesView(raw, kind, id) || raw.signature !== signature) { signature = undefined; return null; }
        if (total === 0 && !raw.firstRowReady) {
          const labels = raw.records.flatMap(row => (row.cells ?? row).flat()).map(compact).filter(Boolean);
          if (!raw.empty || raw.hasNext || labels.some(text => !/^(?:暂无数据|暂无记录|暂无素材|暂无项目|无数据)$/u.test(text))) {
            signature = undefined;
            return null;
          }
          if (kind === 'projects' && positiveSpendOnly === true) {
            const {projectSurface} = await import('./inventory-project-list.mjs');
            const surface = await page.evaluate(projectSurface, {address:raw.url, accountId, projectRoot});
            if (surface.blocked) throw new Error(surface.reason);
            if (!surface.ready || surface.busy || !surface.empty || (surface.hasPager && surface.total !== 0)) return null;
          }
          if (kind === 'materials' && raw.summary) {
            try {
              const { totals } = parseTable({ ...raw, records: [] }, kind, null, readPayments);
              if (!totals || totals.count !== 0 || totals.spend !== 0 || readPayments && totals.pay !== 0) {
                mismatch = '素材表显示为空，汇总仍有记录或数值。';
                return null;
              }
            } catch (error) { lastIssue = error; return null; }
          }
          const empty = { ...raw, rows: [], totals: null, page: 1 };
          return (!accept || accept(empty)) && empty;
        }
        if (total === 0 && raw.page == null) raw.page = 1;
        if (!Number.isSafeInteger(raw.page) || raw.page < 1 || !raw.records.length) return null;
        let parsed;
        try {
          const readCells = kind === 'projects' && funnelReader?.pageFunnelReader(raw.heads);
          parsed = parseTable(raw, kind, readCells && ((heads, cells) => readCells(cells)), readPayments);
        }
        catch (error) { lastIssue = error; return null; }
        const { rows, totals } = parsed;
        if (!rows.length || (kind === 'projects' && !allProjects && rows.some(row => row.spend < 0.1))) return null;
        onRows?.();
        const normal = ordinary(rows);
        const liveRow = rows.find(row => row.id === null);
        const liveOnly = kind === 'materials' && total === 0 && liveRow && rows.length === 1 && !raw.hasNext;
        if (total === 0 && !liveOnly) return null;
        if (kind === 'materials') {
          if (!totals) return null;
          if (total !== totals.count && !(liveOnly && totals.count === 1)) {
            mismatch = `第 ${raw.page} 页素材汇总条数 ${totals.count}，与分页总数 ${total} 不符。`;
            return null;
          }
        }
        if (new Set(normal.map(row => row.id)).size !== normal.length || rows.length - normal.length > 1) return null;
        if (!pageComplete(raw, normal.length, Boolean(liveRow || dataset?.liveRow))) {
          if (dataset) mismatch = '当前页素材条数与分页总数不符。';
          return null;
        }
        if (kind === 'materials' && !deferMaterialTotals && raw.page === 1 && !raw.hasNext &&
            (spendInCents(rows) !== cents(totals.spend) || readPayments && payments(rows) !== totals.pay)) {
          mismatch = readPayments ? '单页素材明细的消耗或付费与素材汇总不符。' : '单页素材明细的消耗与素材汇总不符。';
          return null;
        }
        if (dataset && !deferMaterialTotals && !matchesMaterialTotals(dataset, totals, raw.page, liveRow)) {
          mismatch = materialTotalsIssue(dataset, totals, raw.page, liveRow);
          return null;
        }
        const result = { total, page: raw.page, size: raw.size, hasNext: raw.hasNext, sort: compact(raw.sort), updated: raw.updated, rows, totals };
        return (!accept || accept(result)) && result;
      }, kind === 'projects' ? '本户的项目列表和筛选回显' : '该项目的完整素材页');
      await onProgress?.();
      return state;
    } catch (error) {
      if (!(error instanceof ViewTimeout)) throw error;
      if (mismatch) throw materialChange(mismatch);
      if (lastIssue) error.message += ' ' + lastIssue.message;
      throw error;
    }
  }

  async function clickPage(kind, id, state, number) {
    const root = kind === 'materials' ? materialRoot : projectRoot;
    const target = number === 1 ? ' ul.ovui-page-turner li:text-is("1")' : ' ul.ovui-page-turner > li:has(.ovui-page-turner__next-icon)';
    try {
      await page.click(root + target, { label: kind === 'materials' ? '翻到素材目标页' : '翻到项目目标页' });
    } catch (error) {
      // A wide drawer can clip the pager, including when a changed dataset
      // requires reading it again from page one.
      if (kind !== 'materials' || !/not visible in the viewport/u.test(error.message)) throw error;
      const check = await inspectTable(page, kind, false, false, null, includeMaterialPayments);
      const first = number===1;
      if (!matchesView(check,kind,id) || check.page!==state.page ||
          (first ? check.page<=1 : !check.hasNext || number!==state.page+1)) throw error;
      await page.evaluate(({selector,url,first})=>{
        const buttons = first ? [...document.querySelectorAll(selector)].filter(el=>el.innerText.trim()==='1')
          : document.querySelectorAll(selector);
        if (location.href!==url || buttons.length!==1 || !buttons[0].getBoundingClientRect().width ||
            buttons[0].matches('[aria-disabled="true"],[disabled]')) throw new Error(first?'无法核对素材首页':'无法核对素材下一页');
        buttons[0].click();
      },{selector:root+(first?' ul.ovui-page-turner > li':target),url:check.url,first});
    }
  }

  async function turnPage(kind, id, state, number, dataset, deferMaterialTotals = false) {
    await clickPage(kind, id, state, number);
    const before = keys(state.rows);
    return current(kind, id, { targetPage: number, dataset, deferMaterialTotals, accept: value => keys(value.rows) !== before });
  }

  async function prepareMaterials(id) {
    await waitFor(async () => {
      const url = await page.url();
      return matchesAccount(url, accountId) && materialView(url, id);
    }, '所选项目的素材页面');
    await setToday(page, 'materials', day);
  }

  async function reloadMaterials(id) {
    const view = await inspectTable(page, 'materials', false, false, null, includeMaterialPayments);
    if (!matchesView(view, 'materials', id)) {
      await checkLoginPage();
      throw materialChange('重读前无法核实本户、项目或统计日期。');
    }
    await page.reload();
    await prepareMaterials(id);
  }

  async function confirmMaterialHomepage(id, firstPage, onRows, deferMaterialTotals) {
    // 新文档重新请求独立的首页汇总，同时核实最先读取的一页归属、排序和素材身份。
    await reloadMaterials(id);
    const fresh = await current('materials', id, { targetPage: 1, firstMaterialPage: true, onRows, deferMaterialTotals });
    const firstIds = keys(firstPage.rows).split(',').sort().join(',');
    const freshIds = keys(fresh.rows).split(',').sort().join(',');
    if (fresh.total !== firstPage.total || fresh.size !== firstPage.size || fresh.sort !== firstPage.sort ||
        fresh.hasNext !== firstPage.hasNext || hasLive(fresh.rows) !== hasLive(firstPage.rows) || freshIds !== firstIds) {
      throw materialChange('重新载入的首页素材范围、排序或明细身份已变化。');
    }
    stats.materialPages++;
    return fresh;
  }

  async function approximateMaterialReport(id, rows, materialCount, issue) {
    if (rows.length !== materialCount) throw materialChange('素材明细数与分页总数不符。');
    const view = await inspectTable(page, 'materials', false, false, null, includeMaterialPayments);
    const url = await checkLoginPage();
    if (url !== view?.url || !matchesView(view, 'materials', id)) {
      throw materialChange('发布参考素材前无法核实本户、项目或统计日期。');
    }
    return { materialCount, materials: rows.sort((a, b) => b.spend - a.spend),
      materialAccuracy: 'approximate', materialIssue: issue };
  }

  async function readMaterials(id, onRows, exhaustive = false, recheckTotals = false) {
    const allowReference = canUseReference && exhaustive && recheckTotals;
    let state = await current('materials', id, { targetPage: 1, firstMaterialPage: true, onRows, deferMaterialTotals: allowReference });
    if (!state.rows.length) { stats.materialPages++; return { materialCount: 0, materials: [] }; }
    const firstPage = state;
    const total = state.total;
    let dataset = materialDataset(state);
    const included = new Map();
    const includedPay = () => payments([...included.values()]);
    function include(rows) {
      for (const row of rows) {
        if (!includeMaterialPayments || fullData || row.spend > 100 || row.pay > 0) {
          const key = row.id ?? row.name;
          const switchOn = row.switchOn ?? included.get(key)?.switchOn ?? null;
          included.set(key, { ...row, switchOn });
        }
      }
    }

    // 消耗非负。未读素材的消耗总和不超过 100 元、付费又已收齐时，无需依赖排序箭头。
    const firstPageCoversAll = includeMaterialPayments && !exhaustive && state.hasNext && payments(state.rows) === dataset.pay
      && remainingAtMost100(dataset.spendCents, spendInCents(state.rows));
    // 如果换序要重载整页，而余下最多一页，顺读并对齐全部明细更直接。
    const multiPage = state.hasNext;
    const readInPlace = !includeMaterialPayments || !multiPage || exhaustive || firstPageCoversAll
      || (state.sort !== columns.spend && state.size > 0 && total <= 2 * state.size);
    const fields = readInPlace ? [null] : Object.keys(columns);
    let materialCount = total;
    let readPayPass = false;
    for (const field of fields) {
      if (field === 'pay') {
        if (includedPay() === dataset.pay) break;
        readPayPass = true;
      }
      if (state.page > 1) state = await turnPage('materials', id, state, 1, dataset);
      const title = field ? columns[field] : state.sort;
      const before = ordinary(state.rows);
      const switched = state.sort !== title;
      if (switched) await selectDown(page, title);
      if (field && (switched || !descending(before, field))) {
        state = await current('materials', id, { targetPage: 1, targetSort: title, dataset,
          accept: value => descending(ordinary(value.rows), field),
        });
      }
      const after = ordinary(state.rows);
      // 如果切换前后第一页无法区分，继续翻页到末页，防止在旧顺序上提前截断。
      const confirmed = switched && (!descending(before, field) || keys(before) !== keys(after)
        || before.some((row, i) => row[field] !== after[i]?.[field]));
      const seen = new Set();
      const conflictingPages = [];
      let live = false, allRead = false, normalSpendCents = 0, last = Infinity;
      for (;;) {
        if (state.sort !== title) throw materialChange('素材排序在翻页期间变化。');
        if (state.size !== firstPage.size) throw materialChange('素材每页条数在翻页期间变化。');
        stats.materialPages++;
        const normal = ordinary(state.rows);
        for (const row of normal) {
          if (seen.has(row.id) || (field && row[field] > last)) throw materialChange('素材分页重复或跨页顺序发生变化。');
          seen.add(row.id);
          if (field) last = row[field];
          normalSpendCents += cents(row.spend);
        }
        const liveRow = state.rows.find(row => row.id === null);
        live ||= Boolean(liveRow);
        if (live && !dataset.liveRow) throw materialChange('后页出现首页未核实的固定直播间画面。');
        if (recheckTotals && !matchesMaterialTotals(dataset, state.totals, state.page, liveRow)) {
          conflictingPages.push({ number: state.page, totals: state.totals, liveRow });
        }
        include(state.rows);
        let seenCents = normalSpendCents + (live ? cents(dataset.liveRow.spend) : 0);
        if (!state.hasNext) {
          if (!complete(seen.size, live, total)) throw materialChange('素材明细数与分页总数不符。');
          materialCount = seen.size + Number(live);
          if (recheckTotals && (conflictingPages.length || seenCents !== dataset.spendCents ||
              includeMaterialPayments && includedPay() !== dataset.pay)) {
            // 后页可能先刷新。整轮 ID 唯一且分页范围对齐后，用新首页核实所有异于旧首页的页脚，
            // 再用更新的首页行和已读后页逐分、逐次复算。参考结果只保留独立核验前的同一遍明细。
            const lastComplete = allowReference ? [...included.values()] : null;
            const fresh = await confirmMaterialHomepage(id, firstPage, onRows, allowReference);
            dataset = materialDataset(fresh);
            const conflict = conflictingPages.find(({ number, totals, liveRow }) =>
              !matchesMaterialTotals(dataset, totals, number, liveRow));
            if (conflict) {
              const issue = materialTotalsIssue(dataset, conflict.totals, conflict.number, conflict.liveRow);
              if (lastComplete) return approximateMaterialReport(id, lastComplete, materialCount, issue);
              throw materialChange(issue);
            }
            include(fresh.rows);
            seenCents = spendInCents([...included.values()]);
            if (lastComplete) {
              const pay = includedPay();
              const issues = [];
              if (seenCents !== dataset.spendCents) issues.push(fullMaterialSpendIssue(seenCents, dataset, state.page));
              if (pay !== dataset.pay) issues.push(`全量素材付费与首页汇总不一致。明细 ${pay} 次，首页 ${dataset.pay} 次。`);
              if (issues.length) return approximateMaterialReport(id, lastComplete, materialCount, issues.join(''));
            }
          }
          if (seenCents !== dataset.spendCents) {
            throw materialChange(fullMaterialSpendIssue(seenCents, dataset, state.page));
          }
          allRead = true;
          break;
        }
        if (firstPageCoversAll) break;
        if (field === 'spend' && (remainingAtMost100(dataset.spendCents, seenCents)
            || (confirmed && live && normal.some(row => row.spend < 100)))) break;
        if (field === 'pay' && includedPay() === dataset.pay) break;
        state = await turnPage('materials', id, state, state.page + 1, dataset, recheckTotals);
      }
      if (allRead) break;
    }
    const materials = [...included.values()].sort((a, b) => b.spend - a.spend);
    if (includeMaterialPayments && includedPay() !== dataset.pay) throw materialChange('入选素材的付费合计和平台汇总不一致。');
    if (multiPage && !exhaustive && !readPayPass) stats.payPassesSkipped++;
    return { materialCount: Math.max(materialCount, materials.length), materials };
  }

  async function readProjects() {
    const initialUrl = await page.url();
    const filter = verifiedFilter(previousUrl, accountId) || verifiedFilter(initialUrl, accountId);
    if (allProjects) projectUrl.searchParams.set('filter','{}');
    else if (filter) projectUrl.searchParams.set('filter', filter);
    if (roomPage) await roomPage.verifyList(initialUrl);
    else if (initialUrl === projectUrl.href) await page.reload();
    else await page.goto(projectUrl.href);
    await waitFor(async () => {
      const url = await checkLoginPage();
      return matchesAccount(url, accountId) && projectView(url);
    }, '所选账户管理页面');
    await setToday(page, 'projects', day);
    // 筛选文字可先于项目明细更新。只有改变过条件才重载已筛选视图。
    if (allProjects) {
      const {prepareInventoryProjects}=await import('./inventory-project-list.mjs');
      await prepareInventoryProjects(page,{accountId,day},undefined,{useLoadedList:Boolean(roomPage)});
    } else if (await setFilter(page, positiveSpendOnly === true)) await page.reload();
    let state;
    if (funnelReader) {
      const view = await waitFor(async () => {
        const view = await inspectTable(page, 'projects', false, false, null, includePayments);
        return matchesView(view,'projects') && (view.rowKeys || view.empty) && view;
      }, '本户当天的项目表格和筛选回显', 20000);
      if (positiveSpendOnly === true && view.empty && view.total === 0) state = await current('projects');
      if (!state || state.total > 0) {
        funnelColumns = await funnelReader.ensureFunnelColumns(page, { version: 'smart', accountId, visibleOnly: funnel === 'visible' });
        state = undefined;
      }
    }
    state ??= await current('projects');
    if (state.page > 1) state = await turnPage('projects', null, state, 1);
    const listAddress = await page.url();
    const applied = verifiedFilter(listAddress, accountId);
    if (applied) {
      projectUrl.searchParams.set('filter', applied);
      await roomPage?.rememberList(listAddress);
    }
    const total = state.total;
    const seen = new Set();
    for (;;) {
      const { page: currentPage, hasNext, rows } = state;
      const pageIds = keys(rows);
      pageUpdates.push({ page: currentPage, updated: state.updated ?? null });
      stats.projectPages++;
      for (const [index, project] of rows.entries()) {
        const id = project.id;
        if (seen.has(id)) throw new Error('项目分页出现重复 ID。');
        seen.add(id);
        const openedAt = performance.now();
        let firstRowsMs = null;
        const onRows = () => { firstRowsMs ??= Math.round(performance.now() - openedAt); };
        const returnUrl = roomPage && await roomPage.verifyList(await page.url());
        await page.click(projectMaterialEntry(id), { label: '打开该项目的素材' });
        if (roomPage) openedMaterial = {id, returnUrl};
        await prepareMaterials(id);
        let result;
        try { result = await readMaterials(id, onRows, fullData); }
        catch (error) {
          if (error.code !== 'EGO_MATERIAL_DATA_CHANGED') throw error;
          // 仅翻回首页仍可能复用与后页不同批次的汇总，重载已核实的抽屉后重新对账。
          stats.datasetRestarts++;
          try {
            await reloadMaterials(id);
            result = await readMaterials(id, onRows, true, fullData && positiveSpendOnly);
          }
          catch (retryError) {
            if (retryError.code !== 'EGO_MATERIAL_DATA_CHANGED') throw retryError;
            throw materialChange('项目 ' + id + ' · ' + retryError.message);
          }
        }
        const totalMs = Math.round(performance.now() - openedAt);
        if (result.materialCount === 0) firstRowsMs = null;
        const materialTiming = { firstRowsMs, afterFirstRowsMs: firstRowsMs === null ? null : totalMs - firstRowsMs, totalMs };
        projects.push({ ...project, ...result, projectPage: currentPage, materialTiming });
        const moreProjects = index + 1 < rows.length || hasNext;
        if (roomPage) {
          const ownDrawer = openedMaterial;
          openedMaterial = undefined;
          await roomPage.closeMaterial(ownDrawer);
        }
        if (moreProjects) {
          if (!roomPage) await page.click(drawer + ' [data-auto-id="drawer-close-btn"]', { label: '返回项目列表' });
          state = await current('projects');
          if (state.total !== total || state.page > currentPage) throw new Error('返回后的项目分页已变化。');
          while (state.page < currentPage) state = await turnPage('projects', null, state, state.page + 1);
          if (keys(state.rows) !== pageIds) throw new Error('返回后项目列表已变化。');
        }
      }
      if (!hasNext) break;
      state = await turnPage('projects', null, state, currentPage + 1);
      if (state.total !== total) throw new Error('翻页时项目总数发生变化。');
    }
    if (seen.size !== total || formatter.format(Date.now()) !== day) throw new Error('本轮项目数或统计日发生变化。');
  }

  try { await readProjects(); }
  catch (error) {
    if (openedMaterial) await roomPage.closeMaterial(openedMaterial).catch(() => {});
    // 平台接管、页面已关闭等浏览器错误应原样传播，不再操作该页。
    if (error instanceof ViewTimeout) {
      try { await checkLoginPage(); }
      catch (loginError) { if (loginError.code === 'EGO_LOGIN_REQUIRED') throw loginError; }
    }
    throw error;
  }
  const listUpdates = [...new Set(pageUpdates.map(row => row.updated).filter(Boolean))];
  const updated = listUpdates.length === 1 && pageUpdates.every(row => row.updated === listUpdates[0])
    ? listUpdates[0] : null;
  return { accountId, day, updated, listUpdates, pageUpdates, projects, ...(fullData && {fullData:true}),
    ...(positiveSpendOnly === true && {spendFilterMinFen:10}), ...(funnelColumns && { funnelColumns }), projectUrl: projectUrl.href,
    stats, elapsedSeconds: (Date.now() - started) / 1000 };
}
