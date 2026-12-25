import { isBlankTab, legacyDrawerUnitId, legacyMetricColumns, matchesLegacyList, unitEntry } from './legacy-scope.mjs';
export { isBlankTab, matchesLegacyList };

const amountGroup = "xpath=//div[contains(@class,'oc-more-filter-modal')]//div[contains(concat(' ',normalize-space(@class),' '),' group-filter-item ')][.//div[contains(@class,'sub-filter-item-title') and normalize-space(.)='消耗']]";
const visibleOptions = "xpath=//div[contains(concat(' ',normalize-space(@class),' '),' ovui-select__popper--show ')]//div[contains(concat(' ',normalize-space(@class),' '),' ovui-option ')";
const unitPager = "//table[.//tr[1]/*[normalize-space(.)='单元名称']]/ancestor::*[.//li[contains(@class,'ovui-page-turner__item')]][1]";

export function unfilteredUnits({fullData, positiveSpendOnly}) {
  return fullData === true && positiveSpendOnly !== true;
}

export function filteredUnitUrl(accountId, {unfiltered=false}={}) {
  if (typeof accountId !== 'string' || !/^\d+$/u.test(accountId)) throw new TypeError('户号必须是完整数字字符串');
  const url = new URL(unitEntry);
  url.searchParams.set('aadvid', accountId);
  for (const key of ['filter_project_status', 'filter_promotion_status']) {
    url.searchParams.set(key, encodeURIComponent('[-1]'));
  }
  if (!unfiltered) url.searchParams.set('filter_stat_cost', encodeURIComponent(JSON.stringify({ lower: '0.1', upper: '', field: 'stat_cost' })));
  return url.href;
}

// 在当前文档内取一次快照。表头、汇总和明细可分属不同 table，其他页签和抽屉不参与定位。
function readListDom({scopeOnly = false, availability = false, positiveSpendOnly = false,
  includePayments = true, includeFunnel = false} = {}) {
  const visible = el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  const insideList = el => !el.closest('.info-drawer,.ovui-modal');
  const shown = (root, selector) => [...root.querySelectorAll(selector)].filter(el => visible(el) && insideList(el));
  const text = el => el.innerText.trim();
  const columns = row => [...row.cells].map(text);
  const tables = shown(document, 'table');
  const headers = tables.filter(t => t.rows[0] && columns(t.rows[0]).includes('单元名称'));
  const header = availability && headers.length!==1 ? null : headers[0];
  // 生效标签位于单元工具栏的「更多筛选」之后、单元表之前。排除侧栏、弹层、表格和帮助文字。
  const outsideToolbar = 'aside,nav,header,footer,[role="complementary"],[role="dialog"],[role="tooltip"],[role="menu"],.info-drawer,.ovui-modal,table';
  const before = (a,b) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  const compact = s => s.normalize('NFKC').replace(/\s/gu,'');
  const more = header ? shown(document,'button,[role="button"]').filter(el => !el.closest(outsideToolbar) && text(el) === '更多筛选' && before(el,header)) : [];
  let area = more.length === 1 ? more[0].parentElement : null;
  while (area && !area.contains(header)) area = area.parentElement;
  function appliedChip() {
    if (!area) return {};
    const stream = document.createTreeWalker(area,NodeFilter.SHOW_TEXT);
    const labels = new Set(), clears = new Set();
    let first;
    for (let node = stream.nextNode(); node; node = stream.nextNode()) {
      if (!before(node,header)) break;
      const el = node.parentElement, token = compact(node.nodeValue);
      if (!el || !token || !before(more[0],node) || more[0].contains(el) || el.closest(outsideToolbar) || !visible(el)) continue;
      first ??= el;
      if (token === '清空') clears.add(el);
      if (!/^消耗(?:$|:)/u.test(token)) continue;
      for (let chip = el; chip && chip !== area && !chip.contains(header) && !chip.contains(more[0]); chip = chip.parentElement) {
        const label = compact(text(chip));
        if (/^消耗:[^:]+元$/u.test(label)) { labels.add(chip); break; }
      }
    }
    if (labels.size !== 1 || clears.size > 1) return {};
    const [chip] = labels, [clear] = clears;
    if (clear ? !before(chip,clear) : !chip.contains(first)) return {};
    return {filter: /^消耗:大于等于0+\.10*元$/u.test(compact(text(chip))), clear: Boolean(clear), chip};
  }
  const applied = appliedChip();
  const prefix = [], labels = ['项目状态','单元状态'], statuses = [null,null];
  const statusInputs = new Set();
  const boundary = more.length === 1 ? more[0] : header;
  if (boundary) {
    const walker = document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!before(n,boundary)) break;
      const el = n.parentElement, token = n.nodeValue.trim();
      if (!el || !token || el.closest('script,style,aside,[role="complementary"],[role="dialog"],.info-drawer,.ovui-modal,table') || !visible(el)) continue;
      prefix.push(token);
      const index = labels.indexOf(token.replace(/[:：\s]/gu,''));
      if (index < 0 || statuses[index] || !area?.contains(el) || el.closest(outsideToolbar)) continue;
      for (let wrap = el; wrap && wrap !== area; wrap = wrap.parentElement) {
        const selects = shown(wrap, 'input');
        if (!selects.length) continue;
        if (selects.length === 1) {
          statuses[index] = selects[0].value.trim();
          statusInputs.add(selects[0]);
        }
        break;
      }
    }
  }
  const top = prefix.join(' ').normalize('NFKC'), balanceBar = /日消耗\s*\(\s*元\s*\)/u.exec(top);
  const accountPart = balanceBar ? top.slice(0,balanceBar.index) : '';
  const accountMatch = /(?:^|\s)ID\s*:\s*(\d+)(?=\s|$)/u.exec(accountPart);
  const inputs = shown(document, 'input[placeholder="请选择开始日期"],input[placeholder="请选择结束日期"]');
  const common = {
    url: location.href, account: accountMatch?.[1] ?? null, drawer: [...document.querySelectorAll('.info-drawer')].some(visible),
    dates: ['请选择开始日期','请选择结束日期'].map(p => {
      const matches = inputs.filter(el => el.placeholder === p);
      return matches.length === 1 ? matches[0].value : null;
    }),
    statuses,
    filter: applied.filter === true, clear: applied.clear === true,
    updated: top.match(/\d\d-\d\d\s+\d\d:\d\d\s*更新/u)?.[0] ?? null,
    accountSpend: balanceBar ? /^\s*([\d,.]+)/u.exec(top.slice(balanceBar.index + balanceBar[0].length))?.[1] ?? null : null,
    heads: header ? columns(header.rows[0]) : []
  };
  if (availability || scopeOnly) {
    const failures = /(?:无(?:查看|访问|查询)?权限|权限不足|未授权|请(?:重新)?登录|登录已过期|扫码登录|安全验证|加载失败|请求失败|网络异常|(?:请求|访问|操作)(?:过于)?频繁|服务繁忙|限流)/u;
    // The platform can remove the detail fragment and its inner panel before
    // the outer drawer releases the list. This applies on ordinary returns too.
    const overlays='input[type="password"],.info-drawer,.ovui-drawer,.ovui-modal,[role="dialog"],[aria-modal="true"],'+
      '[data-dirty="true"],[data-unsaved="true"],[contenteditable="true"],textarea:not([readonly]),.oriented-control,'+
      '.edit-budget,.edit-bid,.ovui-popover input,.ovui-popover button,'+
      'tr td input:not([readonly]):is([type="text"],[type="number"],:not([type]))';
    const blocking=el=>visible(el) && !el.closest('[hidden]') && getComputedStyle(el).visibility==='visible';
    common.blocked=failures.test(document.title) || Boolean(globalThis.onbeforeunload) ||
      [...document.querySelectorAll(overlays)].some(blocking);
    const messages = document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
    for (let message=messages.nextNode();message && !common.blocked;message=messages.nextNode()) {
      const el=message.parentElement;
      if (failures.test(message.nodeValue) && el && !el.closest('script,style,tr') && visible(el)) {common.blocked=true;break;}
    }
  }
  if (availability) {
    const ids=[...accountPart.matchAll(/(?:^|\s)ID\s*:\s*(\d+)(?=\s|$)/gu)];
    common.account=ids.length===1?ids[0][1]:null;
    // 采集有消耗的单元时允许已核实的消耗标签，其他条件仍会缩小清单范围。
    const allowedChip=positiveSpendOnly && applied.filter ? applied.chip : null;
    let unfiltered=Boolean(area && more.length===1);
    if (unfiltered) {
      const inputs=shown(area,'input').filter(input=>before(input,header) && input.type==='text' && !input.readOnly &&
        !['请选择开始日期','请选择结束日期'].includes(input.placeholder));
      const chips=shown(area,'.oc-filter-echo-item,[class*="filter-chip"],[class*="filter-tag"]').filter(el=>before(more[0],el) && before(el,header));
      unfiltered=inputs.every(input=>!input.value.trim() || (allowedChip && statusInputs.has(input))) && chips.every(chip=>allowedChip && (chip.contains(allowedChip) || allowedChip.contains(chip)));
      const toolbar=document.createTreeWalker(area,NodeFilter.SHOW_TEXT);
      for (let node=toolbar.nextNode();unfiltered && node && before(node,header);node=toolbar.nextNode()) {
        const el=node.parentElement, token=compact(node.nodeValue);
        if (el && before(more[0],node) && !more[0].contains(el) && !el.closest(outsideToolbar) && visible(el) &&
            !(allowedChip && (allowedChip.contains(el) || token==='清空')) && /^(?:清空|[^:]{1,25}:)/u.test(token)) unfiltered=false;
      }
    }
    common.unfiltered=unfiltered && !allowedChip;
    if (positiveSpendOnly) common.onlySpendFilter=Boolean(unfiltered && allowedChip);
  }
  if (!header || scopeOnly) return common;
  const maskedColumns = includePayments ? [] : common.heads.map(heading => {
    const title = compact(heading);
    const funnelPayment = includeFunnel === true && /^(?:直播间)?(?:付款成交人数|点击支付率)$/u.test(title);
    return !funnelPayment && /付费|付款|成交|支付/u.test(title);
  });
  const dataColumns = row => [...row.cells].map((cell, i) => maskedColumns[i] ? '' : text(cell));
  const unitCol = common.heads.indexOf('单元名称');
  const root = header.closest('.oc-table-wrapper') || header.closest('.ovui-table__container') || header.parentElement;
  const bodies = tables.filter(t => [...t.rows].some(row => /(?:^|\n)ID\s*[:：]\s*\d+(?:$|\n)/u.test(row.cells[unitCol]?.innerText.trim() ?? '')));
  const scopedBodies=bodies.filter(t=>root.contains(t));
  const body = availability ? (scopedBodies.length===1?scopedBodies[0]:null) : scopedBodies[0] ?? (bodies.length === 1 ? bodies[0] : null);
  const rows = [...(body?.rows ?? [])].filter(row => /(?:^|\n)ID\s*[:：]\s*\d+(?:$|\n)/u.test(row.cells[unitCol]?.innerText.trim() ?? ''));
  let listArea = root;
  while (listArea.parentElement && !shown(listArea,availability?'.ovui-pagination':'.ovui-page-turner__item').length && listArea !== document.body) listArea = listArea.parentElement;
  const pagination=shown(listArea,'.ovui-pagination');
  const pager=availability && pagination.length===1?pagination[0]:listArea;
  const pageItems = shown(pager,'.ovui-page-turner__item');
  const activeItems=pageItems.filter(item=>item.classList.contains('ovui-page-turner__item--active'));
  const nextButtons=availability?shown(pager,'li').filter(el=>el.querySelector('.ovui-page-turner__next-icon')):[];
  const active=activeItems[0];
  const sizes=shown(pager,'input').map(el=>el.value).filter(s=>/^\s*\d+\s*条\s*\/\s*页\s*$/u.test(s));
  const size=availability && sizes.length!==1?null:sizes[0];
  const totalLabels=availability?shown(pager,'.ovui-page-total'):[];
  const footer=availability?(totalLabels.length===1?text(totalLabels[0]).match(/^共\s*([\d,]+)\s*条记录$/u):null):
    listArea.innerText.match(/(?:^|\n)共\s*([\d,]+)\s*条记录(?:\n|$)/u);
  const busy = shown(root,'[aria-busy="true"],.ovui-loading__loading,.ovui-table__loading').length > 0;
  function emptyAdTable() {
    // The unit table renders this empty state beside its data body. It can have
    // no pager and still retain the header's explicit total of zero units.
    const table = header.closest('.ovui-table__container.ovui-table__container--sticky.components-custom-table');
    if (document.readyState!=='complete' || !root.matches('.oc-table-wrapper') || table?.parentElement!==root ||
        root.matches('[aria-busy="true"]') || shown(root,'.ovui-loading-mask,.ovui-skeleton').length) return false;
    const overlays=shown(table,':scope > .ovui-table__empty-wrapper');
    if (overlays.length!==1) return false;
    const labels=shown(overlays[0],':scope > .no-data-container > .no-data-text');
    const bodies=root.querySelectorAll('tbody');
    return labels.length===1 && text(labels[0])==='暂无广告，点击上方按钮添加' &&
      header.tHead?.rows.length===2 && bodies.length===1 && bodies[0].parentElement!==header &&
      bodies[0].closest('.ovui-table__container')===table &&
      bodies[0].parentElement.matches('table.ovui-table') && bodies[0].rows.length===0;
  }
  const empty = /^(?:暂无单元|暂无数据|暂无记录|无数据)$/mu.test(root.innerText) ||
    (availability && positiveSpendOnly && !busy && !pagination.length && !pageItems.length && !nextButtons.length && emptyAdTable());
  return { ...common, summary: header.rows[1] ? dataColumns(header.rows[1]) : null,
    rows: rows.map(row => {
      if (availability) {
        const switches=[...(row.cells[0]?.querySelectorAll('.ovui-switch') ?? [])].filter(visible);
        const control=switches.length===1?switches[0]:null;
        const aria=control?.getAttribute('aria-checked');
        const on=aria==='true' || control?.classList.contains('ovui-switch--checked');
        const off=aria==='false' || control?.classList.contains('ovui-switch--unchecked') || Boolean(control?.querySelector('.ovui-switch__thumb--to-unchecked'));
        return {cells:dataColumns(row),enabled:Boolean(on)===Boolean(off)?null:Boolean(on)};
      }
      const sw = row.cells[0]?.querySelector('.ovui-switch');
      return { cells: dataColumns(row), enabled: sw ? sw.classList.contains('ovui-switch--checked') : null };
    }),
    ...(availability && {sortKey:JSON.stringify([...header.rows[0].cells].flatMap((cell,index)=>{
      const aria=cell.getAttribute('aria-sort'),marker=cell.querySelector('[class*="sorter-"][class*="--active"]')?.getAttribute('class');
      return aria || marker?[[index,aria,marker]]:[];
    })),pagerKnown:pagination.length===1 && activeItems.length<=1 && nextButtons.length<=1 && scopedBodies.length<=1 &&
      (scopedBodies.length===1 || !bodies.length) && listArea!==document.body,
      hasNext:nextButtons.length===1 && !nextButtons[0].matches('.ovui-page-turner__item--disabled,[disabled],[aria-disabled="true"]')}),
    empty, busy,
    page: active ? Number(text(active)) : null, pageSize: size ? parseInt(size,10) : null,
    pageButtons: pageItems.map(el => text(el)).filter(s => /^\d+$/u.test(s)).map(Number),
    footerCount: footer ? Number(footer[1].replaceAll(',','')) : null };
}

export async function inspectUnitAvailability(page, scope) {
  const view=await page.evaluate(readListDom,{availability:true});
  checkPage(view,scope);
  const scopeKnown=scopeMatches(view,scope.day,true);
  const unitCol=view.heads.indexOf('单元名称');
  const total=Number(/^总计\s*([\d,]+)\s*项$/u.exec(view.summary?.[unitCol])?.[1]?.replaceAll(',',''));
  const rows=scopeKnown && !view.busy?(view.rows??[]).map(({cells,enabled})=>{
    const lines=cells[unitCol]?.split('\n').map(line=>line.trim()) ?? [];
    const ids=lines.map(line=>/^ID\s*[:：]\s*(\d+)$/iu.exec(line)?.[1]).filter(Boolean);
    return {id:ids.length===1?ids[0]:null,name:lines[0],enabled};
  }):[];
  return {scopeKnown:scopeKnown && Boolean(view.updated),blocked:view.blocked,busy:view.busy,pagerKnown:view.pagerKnown && total===view.footerCount,
    page:view.page ?? (total===0?1:null),size:view.pageSize,total,hasNext:view.hasNext,empty:view.empty,rows,updated:view.updated,sortKey:view.sortKey,
    reason:view.blocked?'标准版页面提示登录、验证、权限或读取异常。':'标准版列表的本户、日期、状态或筛选范围待核。'};
}

export async function prepareUnitAvailability(page, scope) {
  const target=filteredUnitUrl(scope.accountId,{unfiltered:true}),address=await page.url();
  if (!isBlankTab(address)) {
    const url=new URL(address),prior=await page.evaluate(readListDom,{scopeOnly:true,availability:true});
    if (!matchesLegacyList(url,scope.accountId,true) || url.hash ||
        prior.url!==address || (prior.account && prior.account!==scope.accountId) || prior.drawer || prior.blocked) {
      throw new Error('标准版专用标签已有不同范围、编辑或登录验证。');
    }
  }
  if (address===target) await page.reload({timeout:20_000});
  else await page.goto(target,{timeout:20_000});
  const lookup=()=>waitFor(page,'标准版本户单元筛选控件',async ()=>{
    const view=await page.evaluate(readListDom,{scopeOnly:true,availability:true});
    checkPage(view,scope);
    if (view.blocked) throw new Error('标准版页面提示登录、验证、权限或读取异常。');
    return unitScopeReady(view) ? view : null;
  });
  const first=await lookup();
  if (first.dates.some(date=>date!==scope.day)) {
    await selectToday(page);
    await waitFor(page,'标准版筛选日期为今天',async ()=>scopeMatches(await lookup(),scope.day,true));
    await page.reload({timeout:20_000});
  }
}

export async function turnUnitAvailabilityPage(page,scope,number) {
  const current=await inspectUnitAvailability(page,scope);
  const next=number===current.page+1 && current.hasNext;
  const previous=number===current.page-1;
  if (!current.scopeKnown || current.busy || !current.pagerKnown || !Number.isSafeInteger(number) || number<1 ||
      !(number===1 || next || previous)) throw new Error('标准版单元分页待核。');
  if (number===current.page) return;
  const target=number===1?"//li[contains(@class,'ovui-page-turner__item') and normalize-space(.)='1']":
    "//li[not(contains(@class,'--disabled')) and not(@aria-disabled='true') and not(@disabled)]//*[contains(@class,'ovui-page-turner__"+
      (next?'next':'prev')+"-icon')]";
  await page.click('xpath='+unitPager+target,{label:'翻阅本户单元列表'});
}

function checkPage(view, {accountId}) {
  const url = new URL(view.url);
  if (!matchesLegacyList(url, accountId) || (view.account && view.account !== accountId)) {
    throw new Error('当前页面的旧版单元地址或顶栏户号与本轮不符');
  }
  if (view.drawer || url.hash.includes('drawer_target_id') || new URLSearchParams(url.hash.replace(/^#\??/u, '')).has('drawer_target_id')) {
    throw new Error('当前单元详情尚未关闭');
  }
}

// URL 提供冲突检查；真正的生效证据来自单元工具栏。标签未伴随「清空」时还需链接明确证实。
function filterMatches(view, day, unfiltered = false) {
  if (view.onlySpendFilter !== undefined && (view.blocked || !view.onlySpendFilter)) return false;
  const url = new URL(view.url);
  if (unfiltered ? view.blocked || !view.unfiltered || url.hash : !view.filter) return false;
  const query = url.searchParams;
  try {
    for (const [key, raw] of query) {
      if (!key.startsWith('filter_')) {
        if ((unfiltered || view.onlySpendFilter) && (!['aadvid','uuid'].includes(key) || query.getAll(key).length !== 1)) return false;
        continue;
      }
      if (query.getAll(key).length !== 1) return false;
      let value;
      try { value = JSON.parse(raw); } catch { value = JSON.parse(decodeURIComponent(raw)); }
      if (key === 'filter_st' || key === 'filter_et') {
        if (value !== day) return false;
      } else if (key === 'filter_project_status' || key === 'filter_promotion_status') {
        if (!Array.isArray(value) || value.length !== 1 || Number(value[0]) !== -1) return false;
      } else if (key === 'filter_stat_cost' && !unfiltered) {
        if (value?.field !== 'stat_cost' || !/^0+\.10*$/u.test(String(value.lower)) || value.upper !== '') return false;
      } else return false;
    }
    return unfiltered || query.has('filter_stat_cost') || view.clear === true;
  } catch { return false; }
}

function scopeMatches(v, day, unfiltered = false) {
  return Boolean(v.account && v.heads.includes('单元名称') && v.dates.length === 2 && v.dates.every(d => d === day)
    && v.statuses.length === 2 && v.statuses.every(s => s === '不限') && filterMatches(v,day,unfiltered));
}

function unitScopeReady(view) {
  return view.account && view.heads.includes('单元名称') && view.dates.every(Boolean) && view.statuses.every(Boolean);
}

async function selectToday(page) {
  await page.click('input[placeholder="请选择开始日期"]',{label:'打开单元日期范围'});
  await page.click('text="今天"',{label:'选择今天的单元数据'});
}

export async function readUnitScope(page, context, {pendingUnitId} = {}) {
  const {accountId, day, fullData, positiveSpendOnly} = context;
  const view = await page.evaluate(readListDom,{scopeOnly:true,availability:fullData,positiveSpendOnly});
  const address = new URL(view.url);
  if (pendingUnitId !== undefined && address.hash) {
    const id=legacyDrawerUnitId(address.hash);
    if (!id || id!==pendingUnitId) throw new Error('等待中的单元详情与所选单元 ID 不一致');
    address.hash = '';
  }
  const list = {...view, url:address.href};
  checkPage(list,{accountId});
  return {ready:!view.blocked && scopeMatches(list,day,unfilteredUnits(context)),url:view.url};
}

async function waitFor(page, description, read, timeoutError) {
  for (let i = 0; i < 65; i++) {
    const result = await read();
    if (result) return result;
    if (i < 64) await page.waitForTimeout(150);
  }
  throw timeoutError?.() ?? new Error('未能核实' + description);
}

class IncompleteFirstPage extends Error {}

function numberOf(raw) {
  if (typeof raw !== 'string' || !/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/u.test(raw.trim())) return null;
  const number = Number(raw.replaceAll(',',''));
  return Number.isFinite(number) ? number : null;
}

function unitData(v, accountId, day, funnel, unfiltered, includePayments = true) {
  if (!scopeMatches(v,day,unfiltered) || !v.updated || v.busy || !v.summary) return null;
  const h = v.heads;
  const metricsToRead = Object.entries(legacyMetricColumns).filter(([key]) => includePayments || key !== 'paid');
  const required = ['单元名称','项目ID','单元状态','项目预算','单元预算','项目出价','单元出价',...metricsToRead.map(([, name]) => name)];
  if (required.some(k => h.indexOf(k) < 0 || h.indexOf(k) !== h.lastIndexOf(k))) throw new Error('旧版单元列表的必需表头缺失或重复');
  const cell = (cells, key) => cells[h.indexOf(key)]?.trim() || null;
  const value = (cells, key) => cell(cells,key)?.replace(/\s+/gu,' ') ?? null;
  const metrics = cells => Object.fromEntries(metricsToRead.map(([k, col]) => [k, numberOf(cell(cells,col))]));
  const counted = /^总计\s*([\d,]+)\s*项$/u.exec(cell(v.summary,'单元名称'));
  if (!counted) return null;
  const totalCount = numberOf(counted[1]);
  if (!Number.isSafeInteger(totalCount)) return null;
  if (v.footerCount !== null && v.footerCount !== totalCount) return null;
  const summary = metrics(v.summary);
  const result = { accountId, date: day, updated: v.updated, accountSpend: numberOf(v.accountSpend), summary, totalCount,
    page: v.page ?? 1, pageSize: v.pageSize, units: [] };
  if (totalCount === 0) {
    if (!v.empty || v.rows.length || Object.values(summary).some(x => x != null && x !== 0)) return null;
    for (const k of Object.keys(summary)) summary[k] = 0;
    return result;
  }
  if (!v.page || !v.pageSize || Object.values(summary).some(x => x == null)) return null;
  const expected = Math.min(v.pageSize, totalCount - (v.page-1)*v.pageSize);
  if (v.rows.length !== expected) {
    if (v.page === 1 && v.footerCount === totalCount && v.rows.length > 0 && v.rows.length < expected) {
      return new IncompleteFirstPage('旧版单元列表第 1 页应有 ' + expected + ' 条明细，实际只有 ' + v.rows.length + ' 条。');
    }
    return null;
  }
  const seen = new Set();
  const readFunnel = funnel?.pageFunnelReader(h);
  for (const {cells, enabled} of v.rows) {
    const label = cell(cells,'单元名称') ?? '';
    const id = /(?:^|\n)ID\s*[:：]\s*(\d+)(?:$|\n)/u.exec(label)?.[1];
    const row = metrics(cells);
    const projectId = cell(cells,'项目ID'), name = label.split('\n')[0].trim();
    if (!id || seen.has(id) || !name || !/^\d+$/u.test(projectId ?? '') || row.spend == null || row.spend < (unfiltered ? 0 : 0.1)) return null;
    seen.add(id);
    result.units.push({ id, name, projectId, status: cell(cells,'单元状态')?.split('\n')[0] ?? null, enabled,
      projectBudget: value(cells,'项目预算'), unitBudget: value(cells,'单元预算'), projectBid: value(cells,'项目出价'), unitBid: value(cells,'单元出价'), ...row,
      ...(readFunnel ? { funnel: readFunnel(cells) } : {}) });
  }
  return result;
}

function snapshotUnitList(page, {fullData, positiveSpendOnly, includePayments, includeFunnel} = {}) {
  return page.evaluate(readListDom, {availability:fullData, positiveSpendOnly, includePayments, includeFunnel});
}

async function settled(page, context, accept = () => true, initial) {
  let emptyReads = 0;
  let shortPage;
  const unfiltered = unfilteredUnits(context);
  const funnel = context.includeFunnel ? await import('../../oceanengine-ad-monitor-egolite/scripts/funnel-columns.mjs') : null;
  return waitFor(page, '旧版单元的日期、筛选、页码与完整明细', async () => {
    const v = initial ?? await snapshotUnitList(page, context);
    initial = undefined;
    checkPage(v, context);
    const data = unitData(v, context.accountId, context.day, funnel, unfiltered, context.includePayments);
    shortPage = data instanceof IncompleteFirstPage ? data : null;
    if (!data || shortPage || !accept(data)) { emptyReads = 0; return null; }
    if (data.totalCount === 0 && ++emptyReads < 5) return null;
    return data;
  }, () => shortPage);
}

export async function readUnitPage(page, context) {
  return settled(page, context);
}

async function applySpendFilter(page) {
  await page.click('text="更多筛选"',{label:'打开单元消耗筛选'});
  await page.click("xpath=//div[contains(@class,'oc-more-filter-modal')]//div[contains(@class,'left-content')]//div[contains(@class,'sub-title-item') and normalize-space(.)='消耗']",{label:'定位单元消耗条件'});
  await page.click(amountGroup+"//input[@placeholder='请选择']",{label:'选择消耗比较方式'});
  await page.click(visibleOptions+" and normalize-space(.)='大于等于']",{label:'选中大于等于'});
  await page.fill(amountGroup+"//input[@placeholder='请输入']",'0.1');
  const checked = await page.evaluate(function checkedAmountFilter() {
    const group = [...document.querySelectorAll('.oc-more-filter-modal .group-filter-item')].find(g => g.querySelector('.sub-filter-item-title')?.innerText.trim() === '消耗');
    return group?.querySelector('input[placeholder="请选择"]')?.value === '大于等于' && Number(group.querySelector('input[placeholder="请输入"]')?.value) === 0.1;
  });
  if (!checked) throw new Error('筛选金额和比较条件未回显');
  await page.click("xpath=//div[contains(concat(' ',normalize-space(@class),' '),' ovui-modal ')][.//*[contains(@class,'oc-more-filter-modal')]]//button[normalize-space(.)='确定']",{label:'应用单元消耗筛选'});
}

export async function prepareUnitList(page, context) {
  const {accountId, day, includeFunnel, fullData, positiveSpendOnly} = context;
  const unfiltered = unfilteredUnits(context);
  const target = filteredUnitUrl(accountId,{unfiltered});
  const readList=()=>snapshotUnitList(page, context);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) throw new TypeError('需要本轮客户端日期 YYYY-MM-DD');
  const currentUrl = await page.url(), before = new URL(currentUrl);
  const reuse = ((fullData && positiveSpendOnly) || context.useLoadedList) && !before.hash && matchesLegacyList(before,accountId);
  before.hash = '';
  const navigate=currentUrl!==target && !reuse;
  if (navigate) await page.goto(target, {timeout:20000});
  if (navigate || context.useLoadedList) {
    // 平台可能在列表渲染后补发 UUID，过早点名称会在详情打开后被带回列表。
    try {
      await page.waitForFunction(() => Boolean(new URL(location.href).searchParams.get('uuid')) &&
        document.readyState === 'complete', undefined, {timeout:4000});
    } catch (error) {
      if (!/^page\.waitForFunction timed out after 4000ms\b/u.test(error.message)) throw error;
    }
  }
  // The room reader has just loaded this list itself. The scope and row
  // checks below still apply, including recovery if a date or filter changes.
  if ((reuse || before.href === target) && !context.useLoadedList) await page.reload({timeout:20000});
  const scope = () => waitFor(page,'本户顶栏、单元表和筛选区',async () => {
    const v = await readList();
    checkPage(v,context);
    return unitScopeReady(v) ? v : null;
  });
  let v = await scope();
  let changed = false;
  if (!v.dates.every(d => d === day)) {
    await selectToday(page);
    v = await waitFor(page, '单元起止日期都是本轮日期',async () => {
      const current = await readList();
      checkPage(current,context);
      return current.dates.every(d => d === day) && current;
    });
    changed = true;
  }
  if (!v.statuses.every(s => s === '不限')) throw new Error('旧版列表的项目状态和单元状态应均为「不限」');
  if (unfiltered && !filterMatches(v,day,true)) throw new Error('无法核实本户单元列表已清除筛选。');
  if (!unfiltered && !filterMatches(v,day)) {
    await applySpendFilter(page);
    await waitFor(page,'单元消耗筛选回显',async () => (await readUnitScope(page,context)).ready);
    changed = true;
  }
  if (changed) {
    // 日期或筛选回显可先于新数据返回。仅在走恢复路径时重载，避免把上次的汇总当成本轮读数。
    await page.reload({timeout:20000});
    v = await scope();
  }
  let funnelColumns;
  if (includeFunnel) {
    if (!scopeMatches(v,day,unfiltered)) await waitFor(page, '配置数据列前的本户日期和筛选', async () =>
      (await readUnitScope(page,context)).ready);
    const { ensureFunnelColumns } = await import('../../oceanengine-ad-monitor-egolite/scripts/funnel-columns.mjs');
    funnelColumns = await ensureFunnelColumns(page, { version: 'legacy', accountId });
    v = undefined; // 配置列后重新抓取表头与数据行。
  }
  let data;
  try {
    data = await settled(page, context, undefined, v);
  } catch (error) {
    if (!(error instanceof IncompleteFirstPage) || !(includeFunnel || (fullData && positiveSpendOnly))) throw error;
    const current = await readList();
    checkPage(current,context);
    if (current.page !== 1 || !scopeMatches(current,day,unfiltered)) throw error;
    // 平台偶发返回非空但不完整的首页。保持相同查询，只重载一次，再按完整条数核实。
    await page.reload({timeout:20000});
    data = await settled(page,context);
  }
  const first = data.page === 1 ? data : await goToUnitPage(page,1,context);
  return includeFunnel ? { ...first, funnelColumns } : first;
}

export async function goToUnitPage(page, pageNumber, expectedContext) {
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) throw new TypeError('需要正整数单元页码');
  const v = await snapshotUnitList(page, expectedContext);
  const context = expectedContext ?? {accountId:v.account, day:v.dates?.[0]};
  if (!context.accountId || !context.day) throw new Error('尚未核实单元列表的户号和日期');
  checkPage(v,context);
  if (expectedContext && v.dates.some(d => d && d !== context.day)) throw new Error('翻页前的列表日期与本轮不符');
  let current = await settled(page,context,undefined,v);
  if (current.page === pageNumber) return current;
  if (!current.pageSize || pageNumber > Math.ceil(current.totalCount/current.pageSize)) throw new RangeError('目标页超出单元列表范围');
  while (current.page !== pageNumber) {
    const step = pageNumber > current.page ? 1 : -1;
    const expected = current.page + step;
    const dir = step > 0 ? 'next' : 'prev';
    const oldIds = new Set(current.units.map(u => u.id));
    const selector = 'xpath=' + unitPager + "//li[not(contains(@class,'--disabled'))]//*[contains(@class,'ovui-page-turner__" + dir + "-icon')]";
    await page.click(selector,{label:step > 0 ? '读取下一页单元' : '返回上一页单元'});
    current = await settled(page,context,d => d.page === expected && d.totalCount === current.totalCount && d.units.every(u => !oldIds.has(u.id)));
  }
  return current;
}
