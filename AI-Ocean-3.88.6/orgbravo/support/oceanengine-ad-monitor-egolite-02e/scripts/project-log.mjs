import { setTimeout as delay } from 'node:timers/promises';
import { matchesAccount, projectMaterialEntry } from '../../oceanengine-ad-monitor-egolite/scripts/zhiqing-controls.mjs';
import { positionAmountProject } from './amount-project-page.mjs';

const logTab = '[data-e2e="project_detail_tab_log"] .drawer-tab';
const activeLogDrawer = '.ovui-drawer:has(.ovui-tabs__tab--active [data-e2e="project_detail_tab_log"])';
export const projectLogControls = {
  open: '.ovui-drawer:has(#std-drawer-add-material-btn) ' + logTab + ':text-is("日志")',
  next: activeLogDrawer + ' .tab-content .ovui-pagination li.ovui-page-turner__item:not(.ovui-page-turner__item--disabled):has(.ovui-page-turner__next-icon)',
  materials: activeLogDrawer + ' [data-e2e="project_detail_tab_material"] .drawer-tab:text-is("素材")',
};
const columns = { time: '操作时间', operator: '操作人', action: '操作动作', result: '操作结果' };

function projectView(href, accountId, projectId) {
  const url = new URL(href);
  const route = url.pathname;
  // Only this read-only operation accepts the log route. Keep delivery controls on their existing routes.
  url.pathname = '/ad/web/std/manage';
  if (!matchesAccount(url.href, accountId)) throw new Error('页面网址与所选投放户不符。');
  if (/^\/ad\/web\/std\/manage\/?$/u.test(route)) return 'list';
  const match = /^\/ad\/web\/std\/manage\/std-drawer\/(material|log)\/(\d+)\/\d+\/(video|material)\/?$/u.exec(route);
  if (match?.[2] !== projectId || match[3] !== (match[1] === 'log' ? 'material' : 'video')) {
    throw new Error('当前页面不是所选项目的素材或日志。');
  }
  return match[1];
}

// Runs inside the browser. Only read the log table whose four visible headers identify it.
function logSurface({ accountId, projectId, logTab, columns }) {
  const visible = el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0
    && getComputedStyle(el).visibility !== 'hidden';
  const shown = (root, selector) => [...root.querySelectorAll(selector)].filter(visible);
  const text = el => el.innerText.trim();
  const headers = shown(document, '.navigator-ocean-navigator-user-account-info-description-default');
  if (headers.length > 1) throw new Error('当前可见的投放账户不唯一。');
  const [header] = headers;
  if (header && text(header).match(/^ID\s*[:：]\s*(\d+)$/iu)?.[1] !== accountId) throw new Error('顶栏户号不符。');
  const state = { url: location.href, identified: false, canOpen: false, data: null };
  const drawers = shown(document, '.ovui-drawer');
  if (drawers.length > 1) throw new Error('多个项目面板同时可见。');
  const [drawer] = drawers;
  if (!header || !drawer) return state;
  const ids = shown(drawer, '.tag-text-info__text').map(el => text(el).match(/^项目\s*ID\s*[:：]\s*(\d+)$/iu)?.[1]).filter(Boolean);
  if (!ids.length) return state;
  if (ids.length !== 1 || ids[0] !== projectId) throw new Error('面板中的项目 ID 不符。');
  if (shown(document, '.ovui-modal, [aria-modal="true"]:not(.ovui-drawer), #project-popover-tel .edit-budget, #project-popover-tel .edit-bid').length) {
    throw new Error('页面已有其他弹窗，请保留当前编辑。');
  }
  state.identified = true;
  const tabs = shown(drawer, logTab).filter(el => text(el) === '日志');
  if (tabs.length > 1) throw new Error('项目日志标签不唯一。');
  if (!tabs.length) return state;
  const active = tabs[0].closest('.ovui-tabs__tab')?.classList.contains('ovui-tabs__tab--active');
  if (!active) {
    if (shown(drawer, '[data-dirty="true"], [data-unsaved="true"], input[type="checkbox"]:checked, textarea:not([readonly]), [contenteditable="true"]').length) {
      throw new Error('素材面板中已有选择或编辑，请保留当前页面。');
    }
    state.canOpen = true;
    return state;
  }
  const tables = shown(drawer, '.tab-content table').filter(table => {
    const names = [...table.querySelectorAll('thead th')].map(text);
    return Object.values(columns).every(name => names.filter(n => n === name).length === 1);
  });
  if (tables.length > 1) throw new Error('多个可见表格包含相同的日志表头。');
  const [table] = tables;
  if (!table) return state;
  const panel = table.closest('.tab-content');
  if (shown(panel, '[aria-busy="true"], .ovui-loading-mask, .ovui-skeleton').length) return state;
  const heads = [...table.querySelectorAll('thead th')].map(text);
  const entries = [];
  for (const row of shown(table, 'tbody tr')) {
    if (row.cells.length === 1 && row.cells[0].colSpan > 1) continue;
    if (row.cells.length !== heads.length) return state;
    const record = Object.fromEntries(Object.entries(columns).map(([key, name]) => [key, text(row.cells[heads.indexOf(name)])]));
    if (!record.time || !record.action) return state;
    entries.push(record);
  }
  const wrapper = table.closest('.oc-table-wrapper') ?? table;
  const empty = /^(?:暂无(?:操作)?(?:日志|数据|记录)|无数据|没有操作记录)$/mu.test(wrapper.innerText.trim());
  if (!entries.length && !empty) return state;
  const [pager] = shown(panel, '.ovui-pagination');
  const current = pager?.querySelector('.ovui-page-turner__item--active');
  const next = pager?.querySelector('.ovui-page-turner__next-icon')?.closest('.ovui-page-turner__item');
  state.data = { pageNumber: current && /^\d+$/u.test(text(current)) ? Number(text(current)) : null,
    hasNext: next ? !next.classList.contains('ovui-page-turner__item--disabled') : null, entries };
  return state;
}

/** Opens 素材 → 日志 and reads the visible page. The project log stays open for inspection. */
export async function readProjectLogPage(page, { accountId, projectId, projectPage }) {
  if (![accountId, projectId].every(id => typeof id === 'string' && /^\d+$/u.test(id))) throw new Error('需要完整户号和项目 ID。');
  const args = { accountId, projectId, logTab, columns };
  const start = projectView(await page.url(), accountId, projectId);
  if (start === 'list') {
    await positionAmountProject(page, { accountId, projectId, projectPage });
    await page.click(projectMaterialEntry(projectId), { label: '打开该项目的素材' });
  }
  let clicked = false;
  const deadline = Date.now() + 8000;
  do {
    const state = await page.evaluate(logSurface, args);
    const view = projectView(state.url, accountId, projectId);
    if (view === 'log' && state.identified && state.data) return { accountId, projectId, ...state.data };
    if (view === 'material' && state.canOpen && !clicked) {
      await page.click(projectLogControls.open, { label: '打开项目操作日志' });
      clicked = true;
    }
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error('未能核实当前项目的日志明细或空表提示。');
}
