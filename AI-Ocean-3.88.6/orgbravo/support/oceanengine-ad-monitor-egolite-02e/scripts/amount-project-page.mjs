import { setTimeout as delay } from 'node:timers/promises';
import { matchesAccount } from '../../oceanengine-ad-monitor-egolite/scripts/zhiqing-controls.mjs';

const projectTable = '.common-table-root:has(input[placeholder="输入项目ID或名称后回车搜索"])';
const drawerClose = '[data-auto-id="drawer-close-btn"]';
const materialButton = '#std-drawer-add-material-btn';
const pagination = '.ovui-pagination';
const pageItem = '.ovui-page-turner__item';
const jumpInput = '.ovui-page-jumper__input input';

function readProjectPosition({ projectId, projectPage, projectTable, drawerClose, materialButton, pagination, pageItem, jumpInput }) {
  const visible = (selector, root = document) => [...root.querySelectorAll(selector)].filter(el => {
    const { width, height } = el.getBoundingClientRect();
    return width > 0 && height > 0 && getComputedStyle(el).visibility !== 'hidden';
  });
  const unique = elements => elements.length === 1 ? elements[0] : null;
  const text = el => el?.innerText.trim() ?? '';
  const account = text(unique(visible('.navigator-ocean-navigator-user-account-info-description-default')))
    .match(/^ID\s*[:：]\s*(\d+)$/iu)?.[1];
  const add = unique(visible(materialButton));
  const drawer = add?.closest('.ovui-drawer');
  const state = { url: location.href, account, drawer: !!drawer, ready: false };
  const dialog = visible('.ovui-drawer, .ovui-modal, [role="dialog"], [aria-modal="true"]');
  // The normal drawer can have a semantic dialog wrapper around the table.
  const foreign = dialog.some(el => el !== drawer && !(add && el.matches('[role="dialog"], [aria-modal="true"]')
    && !el.matches('.ovui-modal, .ovui-drawer') && el.contains(add)));
  const edits = visible('#project-popover-tel .edit-budget, #project-popover-tel .edit-bid, [data-dirty="true"], [data-unsaved="true"]');
  if (foreign || edits.length || visible('.ovui-popover').some(el => visible('input, textarea, button, [contenteditable="true"]', el).length)) {
    return { ...state, error: '页面已有编辑、弹窗或其他抽屉，请先核对现场。' };
  }
  if (drawer) {
    const ids = visible('.tag-text-info__text', drawer).flatMap(el => {
      const match = /^项目\s*ID\s*[:：]\s*(\d+)$/iu.exec(text(el));
      return match ? [match[1]] : [];
    });
    const pending = visible('button, [role="button"]', drawer).some(el => /^(?:保存(?:修改|更改)?|确认修改|确定|提交|发布)$/u.test(text(el)))
      || /(?:有未保存的(?:修改|更改)|尚未保存|待保存)/u.test(text(drawer))
      || visible('textarea:not([readonly]):not(:disabled), [contenteditable="true"], input:not([readonly]):not(:disabled)', drawer).some(el => {
        if (el.closest('.ovui-pagination')) return false;
        if (el.tagName !== 'INPUT') return true;
        if (el.type === 'checkbox') return el.checked;
        return el.placeholder !== '输入素材名称或ID后回车搜索' || el.value.trim() !== '';
      });
    if (pending) return { ...state, error: '素材抽屉里有可编辑或待保存内容，请先核对。' };
    if (ids.length !== 1 || visible(drawerClose, drawer).length !== 1) {
      return { ...state, error: '素材抽屉的项目 ID 或关闭按钮不唯一。' };
    }
    return { ...state, drawerId: ids[0] };
  }
  const roots = visible(projectTable);
  if (roots.length > 1) return { ...state, error: '项目表不唯一。' };
  const [root] = roots;
  if (!root || visible('[aria-busy="true"], .ovui-loading-mask, .ovui-skeleton', root).length) return state;
  if (visible('tr td textarea, tr td [contenteditable="true"], tr td input:not([readonly]):is([type="text"], [type="number"], :not([type]))', root).length) {
    return { ...state, error: '项目表已有行内编辑，请先核对草稿。' };
  }
  const markers = visible('tr .oc-promotion-product-adinfo-id-wrap', root);
  if (!markers.length) return /^(?:暂无数据|暂无记录|暂无项目|无数据)$/mu.test(text(root))
    ? { ...state, error: '当前项目列表为空，请核对项目清单。' } : state;
  const rows = new Set(markers
    .filter(el => text(el).match(/^ID\s*[:：]\s*(\d+)$/iu)?.[1] === projectId)
    .map(el => el.closest('tr')));
  const pagers = visible(pagination, root);
  if (pagers.length > 1 || rows.size > 1) return { ...state, error: '项目行或项目分页区不唯一。' };
  const pager = pagers[0];
  const active = pager && text(unique(visible('.ovui-page-turner__item--active', pager)));
  const pageNumber = active && /^[1-9]\d*$/u.test(active) ? Number(active) : null;
  const items = pager ? visible(pageItem, pager).filter(el => text(el) === String(projectPage)) : [];
  const jumps = pager ? visible(jumpInput, pager).filter(el => !el.disabled && !el.readOnly) : [];
  const total = pager && text(pager.querySelector('.ovui-page-total')).match(/共\s*([\d,]+)\s*条记录/u)?.[1];
  const size = pager?.querySelector('.ovui-page-select input')?.value.match(/^(\d+)\s*条/u)?.[1];
  return { ...state, ready: true, found: rows.size === 1, pageNumber, items: items.length, jumps: jumps.length,
    jumpValue: jumps[0]?.value, lastPage: total && Number(size) > 0 ? Math.ceil(Number(total.replaceAll(',', '')) / Number(size)) : null };
}

/** Return to the exact project on the existing filtered list. The snapshot page is only a hint. */
export async function positionAmountProject(page, { accountId, projectId, projectPage }) {
  if (![accountId, projectId].every(id => typeof id === 'string' && /^\d+$/u.test(id))) {
    throw new Error('需要完整数字户号和项目 ID。');
  }
  const args = { projectId, projectPage, projectTable, drawerClose, materialButton, pagination, pageItem, jumpInput };
  async function observe() {
    const view = await page.evaluate(readProjectPosition, args);
    if (!matchesAccount(view.url, accountId) || view.account !== accountId) throw new Error('页面地址与顶栏未同时匹配本户。');
    if (view.error) throw new Error(view.error);
    view.routeId = new URL(view.url).pathname.match(/\/std-drawer\/material\/(\d+)\/\d+\/video\/?$/u)?.[1];
    return view;
  }
  async function waitUntil(view, check, failure) {
    const until = performance.now() + 4500;
    while (!check(view)) {
      if (performance.now() >= until) throw new Error(failure);
      await delay(100);
      view = await observe();
    }
    return view;
  }
  let view = await observe();
  const closedDrawer = !!view.routeId;
  if (closedDrawer || view.drawer) {
    if (!view.routeId || !view.drawer || view.routeId !== view.drawerId) throw new Error('素材抽屉项目 ID 与地址不一致。');
    await page.click('.ovui-drawer:has(' + materialButton + ') ' + drawerClose, { label: '关闭已核实的素材抽屉' });
    view = await observe();
  }
  const onList = state => !state.routeId && !state.drawer && state.ready;
  view = await waitUntil(view, onList, '未能返回本户项目列表，请核对页面。');
  if (view.found) return { projectPage: view.pageNumber, closedDrawer, changedPage: false };
  if (!Number.isSafeInteger(projectPage) || projectPage < 1 || !view.pageNumber) {
    throw new Error('当前页未找到该项目，缺少可核实的项目页码，请重新核对项目清单。');
  }
  if (view.pageNumber === projectPage || (view.lastPage !== null && projectPage > view.lastPage)) {
    throw new Error('快照所记页上未找到该项目，请重新核对项目清单。');
  }
  const pager = projectTable + ' ' + pagination;
  if (view.items === 1) {
    await page.click(pager + ' ' + pageItem + ':text-is("' + projectPage + '")', { label: '前往目标项目所在页' });
  } else if (view.items === 0 && view.jumps === 1) {
    const selector = pager + ' ' + jumpInput;
    const from = view.pageNumber;
    if (view.jumpValue && ![String(from), String(projectPage)].includes(view.jumpValue)) {
      throw new Error('项目跳转框已有其他页码，请先核对。');
    }
    if (view.jumpValue !== String(projectPage)) await page.fill(selector, String(projectPage));
    view = await observe();
    if (onList(view) && view.pageNumber === from && view.jumps === 1 && view.jumpValue === String(projectPage)) {
      await page.press(selector, 'Enter');
    } else if (!onList(view) || view.pageNumber !== projectPage) {
      throw new Error('跳页框或项目列表已变化，请重新核对。');
    }
  } else throw new Error('项目分页中未找到唯一的目标页按钮或跳转框。');
  view = await waitUntil(await observe(), state => onList(state) && state.pageNumber === projectPage && state.found,
    '未在项目第 ' + projectPage + ' 页核实目标项目 ID，请重新核对项目清单。');
  return { projectPage: view.pageNumber, closedDrawer, changedPage: true };
}
