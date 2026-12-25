// The managed bridge owns the tab, the account lease and the final grant. This
// adapter can navigate a verified list and toggle one row on its original page.
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {inspectInventoryProjects} from '../../oceanengine-ad-monitor-egolite/scripts/inventory-project-list.mjs';
import {beforePageDeadline} from '../../oceanengine-ad-monitor-egolite/scripts/project-readback.mjs';
import {projectRoot} from '../../oceanengine-ad-monitor-egolite/scripts/zhiqing-ego.mjs';

const id = x => typeof x === 'string' && /^\d{1,180}$/u.test(x);
const reads = new WeakMap(), drafts = new WeakMap();
const scanMs = 120_000;
function scopeFor(a,readOnly=false) {
  const observation = readOnly && a?.expectedEnabled===undefined && a?.targetEnabled===undefined && a?.direction===undefined;
  if (a?.kind !== 'materialSwitch' || a.edition !== 'standard' || Object.hasOwn(a,'taskId') ||
      ![a.accountId,a.projectId,a.materialId].every(id) || (!observation && (typeof a.expectedEnabled !== 'boolean' ||
      typeof a.targetEnabled !== 'boolean' || a.targetEnabled === a.expectedEnabled ||
      (a.direction != null && a.direction !== (a.targetEnabled ? 'enable' : 'pause'))))) {
    throw new Error('素材动作须包含智擎版完整户号、父项目、唯一视频 ID 及对应启停方向。');
  }
  const {accountId,projectId,materialId,expectedEnabled,targetEnabled} = a;
  const timeZone = a.timeZone ?? 'Asia/Shanghai';
  const day = new Intl.DateTimeFormat('sv-SE',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).format(Date.now());
  if ([a.statDate,a.day].some(value => value != null && value !== day)) throw new Error('素材动作证据不是本统计日。');
  const e = a.assetEvidence;
  if (e && ((e.kind != null && e.kind !== 'materialSwitch') || Object.hasOwn(e,'taskId') ||
      ['accountId','projectId','materialId'].some(k => e[k] != null && e[k] !== a[k]))) throw new Error('停投证据与本户父子视频不一致。');
  const stopReason = typeof e?.stopReason === 'string' && e.stopReason.trim().length <= 500 ? e.stopReason.trim() : '';
  const lastDigest = ['confirm','confirmed'].includes(a.source) && a.lastMaterialConfirmed === true &&
    typeof a.proposalDigest === 'string' && /^[a-f0-9]{64}$/u.test(a.proposalDigest) &&
    a.lastMaterialDigest === a.proposalDigest ? a.proposalDigest : null;
  const name = typeof e?.name === 'string' ? e.name.trim() : null;
  const receipt = typeof e?.stopReceiptId === 'string' ? e.stopReceiptId.trim() : '';
  return {accountId,projectId,materialId,expectedEnabled,targetEnabled,timeZone,day,stopReason,lastDigest,name,receipt};
}

// This function is serialized into the browser. In particular, the final check
// and click operate on the same node, with no await or second selector lookup.
function materialSurface({s,projectRoot,op,from,number,expected,token,grant,origin,force}) {
  const bad = note => ({blocked:true,note,clicked:false});
  const waiting = note => ({waiting:true,note,clicked:false});
  const visible = el => !el.closest('[hidden],[aria-hidden="true"],[inert]') && el.getBoundingClientRect().width > 0 &&
    el.getBoundingClientRect().height > 0 && getComputedStyle(el).visibility !== 'hidden';
  const all = (root,selector) => [...root.querySelectorAll(selector)].filter(visible);
  const only = nodes => nodes.length === 1 ? nodes[0] : null;
  const one = (root,selector) => only(all(root,selector));
  const text = el => el?.innerText.trim() ?? '';
  const compact = value => value.normalize('NFKC').replace(/\s+/gu,'');
  const disabled = el => !!el.closest('[disabled],[aria-disabled="true"],[aria-busy="true"],.ovui-switch--disabled,.ovui-switch--loading,.ovui-page-turner__item--disabled');
  const accounts = all(document,'.navigator-ocean-navigator-user-account-info-description-default');
  const accountHeader = only(accounts);
  const url = new URL(location.href);
  const list = /^\/ad\/web\/std\/manage\/?$/u.test(url.pathname);
  const project = /^\/ad\/web\/std\/manage\/std-drawer\/material\/(\d+)\/\d+\/video\/?$/u.exec(url.pathname)?.[1];
  const filters = url.searchParams.getAll('filter');
  const refreshKey = Symbol.for('ai-ocean.material.refresh'), binding = Symbol.for('ai-ocean.material.switch');
  if (op === 'newDocument') return {fresh:document[refreshKey] !== token && Number.isFinite(performance.timeOrigin) && performance.timeOrigin!==origin};
  // The performance collector may have left its exact project cost query on
  // this leased tab. Never reset arbitrary filters or leave an unknown drawer.
  let collected=false;
  if (op==='land' && filters.length===1) {
    try {
      const parsed=JSON.parse(decodeURIComponent(filters[0])), cost=parsed.stat_cost;
      collected=Object.keys(parsed).length===1 && String(cost.type)==='4' && Array.isArray(cost.value) &&
        cost.value.length===1 && /^0\.10*$/u.test(String(cost.value[0]));
    } catch { /* not a recognized collector query */ }
  }
  if (url.origin !== 'https://ad.oceanengine.com' || url.username || url.password || url.hash ||
      (!list && (!project || op!=='land' && project !== s.projectId)) || url.searchParams.getAll('aadvid').length !== 1 ||
      url.searchParams.get('aadvid') !== s.accountId || [...url.searchParams.keys()].some(k => !['aadvid','filter'].includes(k)) ||
      filters.length > 1 || (filters.length && !collected && !['{}','%7B%7D'].includes(filters[0]))) {
    return bad('素材页面的户号、父项目、类型或筛选地址不符，已保留原标签。');
  }
  if (accounts.length>1) return bad('素材页面的户号不唯一。');
  if (!accountHeader) return waiting('等待唯一的本户顶栏。');
  if (/^ID\s*[:：]\s*(\d+)$/iu.exec(text(accountHeader))?.[1] !== s.accountId) return bad('素材页面顶栏户号不符。');
  if (new Intl.DateTimeFormat('sv-SE',{timeZone:s.timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).format(Date.now()) !== s.day) {
    return bad('素材盘点已跨统计日。');
  }
  const drawers = all(document,'.ovui-drawer'), drawer = only(drawers);
  if (list && drawers.length || drawers.length > 1) return bad('页面已有其他抽屉，已保留现场。');
  if (!list && !drawer) return waiting('等待项目素材抽屉。');
  const side = drawer ?? document;
  const ids = drawer && all(drawer,'.tag-text-info__text').map(text).filter(t => /^项目\s*ID\s*[:：]/iu.test(t));
  if (drawer && (!ids || ids.length !== 1 || /^项目\s*ID\s*[:：]\s*(\d+)$/iu.exec(ids[0])?.[1] !== project)) {
    return bad('素材抽屉的父项目与网址不一致或不唯一。');
  }
  const foreign = all(document,'.ovui-modal,.oriented-control,.edit-budget,.edit-bid,[data-dirty="true"],[data-unsaved="true"],' +
    'textarea:not([readonly]),[contenteditable="true"],input[type="password"],input[type="checkbox"]:checked,[role="checkbox"][aria-checked="true"],' +
    '.ovui-popover input,.ovui-popover button,.ovui-dropdown-menu,.ovui-select-dropdown,' +
    'tr td input:not([readonly]):is([type="text"],[type="number"],:not([type]))');
  if (foreign.length || document.querySelector('[data-dirty="true"],[data-unsaved="true"]') ||
      all(document,'[role="dialog"],[aria-modal="true"]').some(el => !drawer || !el.contains(drawer)) ||
      (drawer && all(drawer,'button,[role="button"]').some(el => /^(?:保存(?:修改|更改)?|确定|提交|发布|确认修改)$/u.test(text(el))))) {
    return bad('已有弹层、已选素材或人工草稿，保留现场。');
  }
  // An unknown editable field may hold an unfinished operator action. Do not
  // clear even a query or a page jumper with a pending, unsubmitted value.
  for (const el of all(document,'input:not(:disabled)')) {
    const p = el.placeholder, v = el.value.trim();
    if (['输入项目ID或名称后回车搜索','输入素材名称或ID后回车搜索'].includes(p)) {
      if (v) return bad('当前搜索已有内容，不能据此盘点或刷新。');
    } else if (el.closest('.ovui-page-jumper') && v && v !== text(one(el.closest('.ovui-pagination') ?? document,'.ovui-page-turner__item--active'))) {
      return bad('分页框已有待跳转页码，请保留人工操作。');
    } else if (!el.readOnly && !['checkbox','radio','button','hidden'].includes(el.type) &&
        !el.closest('.ovui-page-select,.ovui-page-jumper') && !['请选择开始日期','请选择结束日期'].includes(p)) {
      return bad('页面已有其他可编辑字段，不能核实是否有人工草稿。');
    }
  }
  const issues = /无(?:查看|访问|操作)?权限|权限不足|未获授权|请(?:重新)?登录|扫码登录|请完成(?:安全|滑块)验证|加载失败|请求失败|网络(?:异常|错误)|服务繁忙|操作(?:过于)?频繁/u;
  if (/登录|验证/u.test(document.title) || all(document,'[role="alert"],.ovui-toast,.ovui-message,.ovui-empty').some(el => issues.test(text(el)))) {
    return bad('平台提示登录、权限或加载异常。');
  }
  const projectDates=all(document,'.oc-promotion-tool-bar');
  const date = list ? only(projectDates) : one(side,'.oc-promotion-data-overview-control-bar');
  const root = one(side,list ? projectRoot : '.common-table-root:has(#std-drawer-add-material-btn)');
  if (projectDates.length>1) return bad('项目统计日期及更新时间不唯一。');
  if (!root || !date) return waiting('等待目标项目表或视频素材表。');
  if ([date,...(drawer?projectDates:[])].some(bar=>one(bar,'input[placeholder="请选择开始日期"]')?.value !== s.day ||
      one(bar,'input[placeholder="请选择结束日期"]')?.value !== s.day)) {
    return bad('项目或素材的起止日期未同时核实为今天。');
  }
  const search = one(root,list ? 'input[placeholder="输入项目ID或名称后回车搜索"]' : 'input[placeholder="输入素材名称或ID后回车搜索"]');
  const filterSelects = all(root,'.oc-row-cascader input,[data-auto-id="oc-select"] input,select').filter(el => !el.closest('.ovui-pagination'));
  const chips = all(document,'.oc-filter-echo-item');
  const inherited = collected && chips.length===1 && !drawer?.contains(chips[0]) && /^项目消耗:大于等于0\.10*元$/u.test(compact(text(chips[0])));
  if (search?.value !== '' || (chips.length && !inherited) ||
      filterSelects.some(el => !['不限','全部','全部状态','全部素材'].includes(el.value.trim())) ||
      (list && one(root,'.oc-row-cascader input[readonly]')?.value !== '不限')) return bad('搜索或筛选不为空，无法核实完整的本户素材范围。');
  if (root.closest('[aria-busy="true"]') || all(root,'[aria-busy="true"],.ovui-loading-mask,.ovui-skeleton,.ovui-table__loading').length) return waiting('素材数据正在加载。');
  if (drawer && !one(root,'#std-drawer-add-material-btn')) return bad('当前不是唯一的视频与直播间素材表。');
  const activeTabs = drawer ? all(drawer,'.ovui-tabs__tab--active [data-e2e^="project_detail_tab_"],[role="tab"][aria-selected="true"][data-e2e^="project_detail_tab_"]') : [];
  if (activeTabs.length && (activeTabs.length !== 1 || activeTabs[0].getAttribute('data-e2e') !== 'project_detail_tab_material')) {
    return bad('当前选中的页签不是该项目的素材。');
  }
  const timeLabels=[...text(only(projectDates)).matchAll(/(?<!\d)(\d{2}-\d{2})\s+(\d\d):(\d\d)更新/gu)];
  const stamp=only(timeLabels);
  const platformTime=stamp && stamp[1]===s.day.slice(5) && Number(stamp[2])<24 && Number(stamp[3])<60 ?
    stamp[1]+' '+stamp[2]+':'+stamp[3]+'更新' : null;
  if (op === 'land') {
    const restart=collected || !!drawer && project!==s.projectId;
    if (!restart && !force) return {ready:true};
    if (!Number.isFinite(performance.timeOrigin)) return bad('页面时钟无法核实，已保留现场。');
    const origin=performance.timeOrigin;
    // Check for human input and request navigation in the same DOM turn.
    document[refreshKey]=token;
    if (restart) {
      const clean=new URL('/ad/web/std/manage',url.origin);
      clean.searchParams.set('aadvid',s.accountId);
      clean.searchParams.set('filter','{}');
      location.assign(clean.href);
    } else location.reload();
    return {reloading:true,origin};
  }
  const pager = one(root,'.ovui-pagination');
  if (!pager) return waiting('尚未核实本表的唯一分页区。');
  const totalText = /^共\s*(\d+|\d{1,3}(?:,\d{3})+)\s*条记录$/u.exec(text(one(pager,'.ovui-page-total')))?.[1];
  const total = totalText == null ? NaN : Number(totalText.replaceAll(',',''));
  const active = text(one(pager,'.ovui-page-turner__item--active'));
  const page = /^[1-9]\d*$/u.test(active) ? Number(active) : null;
  const size = Number(/^(\d+)\s*条(?:\/页)?$/u.exec(one(pager,'.ovui-page-select input')?.value.trim())?.[1]);
  const icons = all(pager,'.ovui-page-turner__next-icon'), next = only(icons)?.closest('li,button,[role="button"]');
  const hasNext = !!next && !disabled(next);
  if (!Number.isSafeInteger(total) || total < 0 || total > 5000 || !Number.isSafeInteger(size) || size < 1 || size > 5000 ||
      !Number.isSafeInteger(page) || page < 1 || page > Math.max(1,Math.ceil(total/size)) || icons.length > 1 || (icons.length && !next)) {
    return bad('素材或项目分页、页长及总数未核实。');
  }
  if (op === 'turn') {
    if (from.page !== page || from.total !== total || from.size !== size || from.hasNext !== hasNext || from.list !== list) {
      return bad('翻页前本表范围已改变。');
    }
    const button = number === page+1 && hasNext ? next : only(all(pager,'li,button').filter(el => text(el) === String(number)));
    if (!button || disabled(button) || !Number.isSafeInteger(number) || number < 1 || number > Math.max(1,Math.ceil(total/size))) {
      return bad('未找到已核实的本表目标页控件。');
    }
    button.click();
    return {turned:true};
  }
  if (list) {
    if (op === 'open') {
      const markers = all(root,'.ovui-table__body-wrapper .oc-promotion-product-adinfo-id-wrap')
        .filter(el => /^ID\s*[:：]\s*(\d+)$/iu.exec(text(el))?.[1] === s.projectId);
      const row = only(markers)?.closest('tr');
      const entry = row && only(all(row,'.oc-promotion-product-adinfo-more-info-text').filter(el => el.closest('tr')===row && text(el) === '素材'));
      if (!entry || disabled(entry) || page !== from.page || total !== from.total || size !== from.size) return bad('未唯一核实本项目同行的素材入口。');
      entry.click();
      return {opened:true};
    }
    return {list:true,page,total,size,hasNext};
  }
  const head = only(all(root,'.ovui-table__head-wrapper thead tr').filter(row => [...row.cells].some(cell=>compact(text(cell))==='素材名称和ID')));
  const body = one(root,'.ovui-table__body-wrapper tbody');
  if (!head || !body) return waiting('尚未核实素材表头与表体。');
  const titles = [...head.cells].map(cell => compact(text(cell)));
  const positions = values => titles.flatMap((title,i) => values.includes(title) ? [i] : []);
  const names = positions(['素材名称和ID']), statuses = positions(['素材状态','投放状态','状态']), reasons = positions(['停投原因','暂停原因','停用原因','关停原因']);
  if (names.length !== 1 || statuses.length > 1 || reasons.length > 1) return bad('素材名称、状态或停投原因表头有歧义。');
  const sort = JSON.stringify([...head.cells].map(cell => [text(cell),cell.getAttribute('aria-sort'),
    cell.querySelector('[class*="sorter-"][class*="--active"]')?.className ?? null]));
  const label = /^素材\s*ID\s*[:：]\s*(\d{1,180})$/iu;
  const rows = [], nodes = [], summaries = [];
  for (const row of [...body.rows].filter(visible)) {
    if (row.matches('.custom-active-extra-row')) continue;
    const at = idx => row.cells.length >= titles.length && idx != null ? row.cells[row.cells.length-titles.length+idx] : null;
    const field = at(names[0]), nameText = text(field);
    if (row.matches('.ovui-t-summary')) {
      const count = /^共(\d+|\d{1,3}(?:,\d{3})+)项$/u.exec(compact(nameText))?.[1];
      if (count == null) return bad('素材总计行未能核实。');
      summaries.push(Number(count.replaceAll(',','')));
      continue;
    }
    if (row.cells.length===1 && /^(?:暂无数据|暂无素材|暂无记录|无数据)$/u.test(text(row))) continue;
    if (!field) return bad('素材身份列与表头不对应。');
    const elements = all(field,'*').filter(el => label.test(text(el)) && ![...el.children].some(child => label.test(text(child))));
    const lines = nameText.split(/\n/u).map(x => x.trim()).filter(Boolean);
    const matches = elements.length ? elements.map(text) : lines.filter(t => label.test(t));
    const id = matches.length===1 ? label.exec(matches[0])[1] : null;
    const name = id ? nameText.replace(matches[0],'').trim().split('\n')[0].trim() : nameText;
    if (!name || (id ? name==='直播间画面' || matches.length!==1 : matches.length || name!=='直播间画面')) {
      return bad('视频完整素材 ID 或固定直播间画面不唯一，不能以名称或任务 ID 替代。');
    }
    const sw = only(all(row,'td.td-switch [data-auto-id="oc-switch"] div.ovui-switch[data-e2e="switch"]')
      .filter(el=>el.closest('tr')===row && el.closest('.common-table-root')===root));
    const on = sw?.classList.contains('ovui-switch--checked'), off = !!sw?.querySelector('.ovui-switch__thumb--to-unchecked');
    const aria=sw?.getAttribute('aria-checked');
    const observed = sw && !sw.closest('[aria-busy="true"],.ovui-switch--loading') && on !== off &&
      !(off && sw.querySelector('.ovui-switch__thumb--to-checked')) && (aria===null || aria===String(on)) ? on : null;
    const unavailable = !sw || disabled(sw), status = text(at(statuses[0]));
    const reasonText = text(at(reasons[0]));
    const statusReason=/^(?:停投|关停|暂停)原因\s*[:：]\s*(.{1,160})$/u.exec(status)?.[1] ??
      (/^(?:运营|用户|人工|手动)(?:手动)?(?:关闭|暂停|停投)$/u.test(status)?status:null);
    const columnReason=!reasonText || /^(?:[-—]+|暂无|无|未知)$/u.test(reasonText) ? null : reasonText;
    if (columnReason && statusReason && columnReason!==statusReason) return bad('实页素材状态与停投原因互相矛盾。');
    const stopReason=columnReason ?? statusReason;
    // A switch is a setting. A second row protects against losing the last
    // candidate only when the page positively confirms delivery eligibility.
    // Apply the same test to the fixed live picture. Never infer eligibility
    // from an approval, spend, or an unchecked absence of platform warnings.
    const serving=/^(?:投放中|正在投放|可投放|可投|投放正常|正常投放|直播间可投放)$/u.test(compact(status));
    const warnings=[...row.cells].filter(cell=>cell!==field).map(text).join(' ');
    const restricted=/审核不通过|审核未通过|审核失败|未通过审核|审核中|违规|封禁|已删除|下架|无权|欠费|过期|拒绝|限制投放|投放受限|平台限制|失效|不可投|无法投|禁止投|未开播|已下播|已结束/u.test(warnings);
    const contradicted=serving && (observed===false || !!stopReason || restricted || /已暂停|未投放|已停用|已关停|未生效/u.test(warnings));
    const candidate=unavailable || observed===null || contradicted ? null : observed===false ? false :
      serving && !stopReason && !restricted ? true : null;
    rows.push({id,name,observed,disabled:unavailable,candidate,status,stopReason,restricted,contradicted});
    nodes.push({row,sw});
  }
  const ordinary = rows.filter(r=>r.id!==null);
  if (new Set(ordinary.map(r=>r.id)).size !== ordinary.length || rows.length-ordinary.length>1) return bad('本素材页有重复 ID 或多个固定直播间画面。');
  if (summaries.length>1 || (summaries.length && summaries[0]!==total && !(total===0&&rows.length===1&&!rows[0].id&&summaries[0]===1))) {
    return bad('素材总计行与分页总数不符。');
  }
  const view = {list:false,page,total,size,hasNext,sort,rows,reasonColumn:!!reasons.length,platformTime};
  if (op !== 'pin' && op !== 'click') return view;
  if (JSON.stringify(view) !== expected) return bad('目标素材行、同页可投素材或分页范围已经改变。');
  const i = rows.findIndex(r=>r.id===s.materialId), hit = rows[i], sw = nodes[i]?.sw, row = nodes[i]?.row;
  if (!sw || hit.disabled || hit.observed!==s.expectedEnabled) return bad('目标素材已由他人调整或开关不可用。');
  if (s.targetEnabled && (!s.stopReason || (hit.stopReason ? hit.stopReason!==s.stopReason : !s.receipt || reasons.length) ||
      hit.restricted || hit.contradicted || /审核|限制/u.test(hit.status))) return bad('恢复前无法核实原停投原因或实页存在限制。');
  const confirmedLast=s.allowLast && hit.candidate===true && rows.every((r,j)=>j===i || r.candidate===false);
  if (!s.targetEnabled && !rows.some((r,j)=>j!==i && r.candidate===true) && !confirmedLast) {
    return bad('当前页无法证明还有可投素材。暂停最后一条须另行明确确认影响。');
  }
  if (op === 'pin') {
    document[binding]={token,root,drawer,body,row,sw,address:url.href};
    return {pinned:true};
  }
  const own = document[binding];
  if (!own || own.token!==token || own.root!==root || own.drawer!==drawer || own.body!==body || own.row!==row || own.sw!==sw || own.address!==url.href) {
    return bad('同一素材控件已替换，提交许可没有用于新控件。');
  }
  delete document[binding];
  const clock = grant?.pageClock, elapsed = clock && performance.now()-clock.start;
  if (!Number.isSafeInteger(grant?.expiresAt) || Date.now()>=grant.expiresAt ||
      !Number.isSafeInteger(grant?.validForMs) || grant.validForMs < 1 || grant.validForMs > 8000 ||
      !clock || !Number.isFinite(clock.origin) || !Number.isFinite(clock.start) || clock.start<0 ||
      clock.origin!==performance.timeOrigin || !Number.isFinite(elapsed) || elapsed<0 || elapsed>=grant.validForMs) return bad('素材提交许可的时钟已过期或与页面不符。');
  sw.click();
  return {clicked:true};
}

const call = (page,{lastDigest,receipt,...s},op,detail={}) =>
  page.evaluate(materialSurface,{s:{...s,allowLast:!!lastDigest,receipt:!!receipt},projectRoot,op,...detail});
const message = value => value?.note || '无法核实本项目完整素材页。';

async function scan(page,s) {
  const started=Date.now(),deadline=started+scanMs;
  const expired = () => new Error('素材盘点超过时限或页面未稳定，请重新核实。');
  const bounded = (fn,ms=deadline) => beforePageDeadline(Math.min(deadline,ms),fn,expired);
  // The page number may update before its rows. Require two matching reads
  // and, on a page turn, new ordinary IDs. Fixed live rows may repeat.
  async function stable(fetch,accept=()=>true) {
    const until = Math.min(Date.now()+6000,deadline);
    let previous, issue;
    while (Date.now()<until) {
      const v = await bounded(fetch,until);
      if (v?.blocked) throw new Error(message(v));
      if (v && !v.waiting && !v.busy && accept(v)) {
        const sig = JSON.stringify(v);
        if (sig===previous) return v;
        previous=sig;
      } else {previous=undefined;issue=v?.note;}
      await delay(Math.min(65,Math.max(0,until-Date.now())));
    }
    throw new Error(issue || expired().message);
  }
  const read = () => call(page,s,'read');
  const nav = async (op,detail,flag) => {
    const v = await bounded(()=>call(page,s,op,detail));
    if (!v?.[flag]) throw new Error(message(v));
  };
  async function projects() {
    const raw = await inspectInventoryProjects(page,s);
    if (!raw.scopeKnown || !raw.pagerKnown || raw.busy) return {blocked:raw.blocked,waiting:true,note:raw.reason};
    const v = {...raw,list:true};
    if (v.rows.some(r=>!id(r.id)) || v.rows.length!==Math.min(v.size,v.total-(v.page-1)*v.size) ||
        new Set(v.rows.map(r=>r.id)).size!==v.rows.length) return {blocked:true,note:'项目清单条数或 ID 不唯一。'};
    return v;
  }
  let v = await stable(read);
  if (v.list) {
    let p = await stable(projects);
    const turnProject = async (number, previous) => {
      await nav('turn',{from:p,number},'turned');
      return stable(projects,x=>x.page===number && (!previous || x.rows.every(row=>!previous.has(row.id))));
    };
    if (p.page!==1) p=await turnProject(1);
    const {total,size,sortKey,updated} = p, seen = new Set();
    let target;
    for (;;) {
      if (p.total!==total || p.size!==size || p.sortKey!==sortKey || p.updated!==updated) throw new Error('项目翻页时列表范围改变。');
      for (const row of p.rows) {
        if (seen.has(row.id)) throw new Error('项目清单 ID 跨页重复。');
        seen.add(row.id);if(row.id===s.projectId) target=p;
      }
      if (!p.hasNext) break;
      p=await turnProject(p.page+1,seen);
    }
    if (seen.size!==total || !target) throw new Error('完整本户项目清单中未找到唯一父项目。');
    if (p.page!==target.page) {
      while (p.page!==target.page) {
        const no=p.page>target.page?1:p.page+1, old=new Set(p.rows.map(r=>r.id));
        p=await turnProject(no,old);
        if (p.total!==total || p.size!==size || p.sortKey!==sortKey || p.updated!==updated) throw new Error('返回目标项目时清单范围改变。');
      }
      if (JSON.stringify(p.rows)!==JSON.stringify(target.rows)) throw new Error('返回后的项目页与原清单不符。');
    }
    await nav('open',{from:p},'opened');
    v=await stable(read,x=>!x.list);
  }
  const currentVideoIds = () => new Set(v.rows.map(row=>row.id).filter(Boolean));
  const turnMaterial = async (number, previous) => {
    await nav('turn',{from:v,number},'turned');
    return stable(read,x=>!x.list && x.page===number && x.rows.every(row=>row.id===null || !previous.has(row.id)));
  };
  if (v.page!==1) v=await turnMaterial(1,currentVideoIds());
  const {total,size,sort,platformTime} = v, videos = new Map();
  let fixed, targetView, modes = new Set(['outside','included','ordinary']);
  for (;;) {
    if (v.total!==total || v.size!==size || v.sort!==sort || v.platformTime!==platformTime) throw new Error('素材翻页期间总数、排序、页长或更新时间改变。');
    const regular = v.rows.filter(r=>r.id!==null), pinned = v.rows.find(r=>r.id===null);
    if (pinned) {
      if (!fixed && v.page!==1 || fixed && JSON.stringify(fixed)!==JSON.stringify(pinned)) throw new Error('固定直播间跨页状态或位置不一致。');
      fixed=pinned;
    }
    const offset=(v.page-1)*size;
    // Deployments can include the pinned live picture in the count, exclude
    // it, or paginate it as a normal row. Keep one interpretation for all pages.
    modes = new Set([...modes].filter(mode=>{
      const n=total-(mode==='included'?1:0);
      return (mode!=='included'||fixed) && n>=0 && (mode==='ordinary'?v.rows.length:regular.length)===Math.min(size,Math.max(0,n-offset)) &&
        v.hasNext===(offset+size<n);
    }));
    if (!modes.size) throw new Error('素材分页和明细条数不符，需核实全量清单。');
    for (const r of regular) {
      if (videos.has(r.id)) throw new Error('素材 ID 跨页重复。');
      videos.set(r.id,r);
      if (r.id===s.materialId) targetView=v;
    }
    if (!v.hasNext) break;
    v=await turnMaterial(v.page+1,videos);
  }
  const rows=[...videos.values(),...(fixed?[fixed]:[])], hit=videos.get(s.materialId);
  const countOK=[...modes].some(mode=>mode==='outside'?videos.size===total:rows.length===total);
  if (!countOK || !hit || !targetView || hit.observed===null) throw new Error('完整素材清单中未能唯一确认目标视频与实页开关。');
  if (s.name!==null && hit.name.slice(0,180)!==s.name) throw new Error('当前素材名称与冻结证据不一致。');
  if (v.page!==targetView.page) {
    // When a far page number is ellipsized, return to the first page and
    // follow the verified next control; do not write into a person's jumper.
    v=await turnMaterial(1,currentVideoIds());
    while (v.page<targetView.page) {
      v=await turnMaterial(v.page+1,currentVideoIds());
      if (v.total!==total || v.size!==size || v.sort!==sort) throw new Error('返回目标素材时分页已改变。');
    }
    if (JSON.stringify(v)!==JSON.stringify(targetView)) throw new Error('返回后的目标素材页与全量盘点不符。');
  }
  const enabledCount=rows.every(r=>r.candidate!==null)?rows.filter(r=>r.candidate).length:null;
  const other=r=>r.id!==s.materialId && r.candidate===true;
  const lastMaterial=rows.some(other) || hit.candidate===false ? false : enabledCount===null ? null : enabledCount===1;
  return {hit,enabledCount,lastMaterial,witness:v.rows.some(other),
    ambiguousName:rows.filter(r=>r.name===hit.name).length!==1,view:v,at:started};
}

async function readCurrent(page,action) {
  const s=scopeFor(action,true);
  await land(page,s,false);
  const data=await scan(page,s);
  const value={accountId:s.accountId,projectId:s.projectId,materialId:s.materialId,observed:data.hit.observed,
    name:data.hit.name,day:s.day,platformTime:data.view.platformTime,
    disabled:data.hit.disabled,enabledCount:data.enabledCount,lastMaterial:data.lastMaterial,
    ...(data.hit.stopReason && {stopReason:data.hit.stopReason}),status:data.hit.status || null};
  reads.set(value,{page,key:JSON.stringify(s),data});
  return value;
}

// A supplement is one read-only point. The caller binds it to a real sample
// and independently requires two valid platform times. Never infer a timestamp.
export async function readMaterialSupplement(page,action) {
  const v=await readCurrent(page,action);
  if (!v.platformTime) throw new Error('未核实本次页面唯一的当天平台更新时间，不能用于素材补证。');
  if (reads.get(v).data.ambiguousName) throw new Error('素材同名行待核，仅可查看，不能用于补证。');
  return v;
}

async function prepareDraft(page,action,{mode,current}={}) {
  const s=scopeFor(action), key=JSON.stringify(s);
  let packet=reads.get(current);
  if (!packet || packet.page!==page || packet.key!==key || Date.now()-packet.data.at>scanMs) {
    current=await readCurrent(page,action);packet=reads.get(current);
  }
  const {data}=packet,{hit,enabledCount,view}=data;
  const preview={accountId:s.accountId,projectId:s.projectId,materialId:s.materialId,name:hit.name,observed:hit.observed,target:s.targetEnabled,
    enabledCount,lastMaterial:data.lastMaterial,stopReason:s.targetEnabled?s.stopReason||null:hit.stopReason,status:hit.status || null};
  const refuse=note=>({ready:false,observed:hit.observed,preview:{...preview,note},note});
  if (!['commit','draft'].includes(mode)) return refuse('素材草稿模式不明确。');
  if (hit.observed!==s.expectedEnabled || hit.disabled || data.ambiguousName) return refuse('目标素材原值、可用性或同名行需人工核对。');
  if (!s.targetEnabled && !data.witness) {
    if (data.lastMaterial===null) return refuse('素材的可投资格或停投限制待人工核实，暂不能判断最后一条的影响。');
    if (!data.lastMaterial) return refuse('其他可投素材不在当前页，点击时无法同步核实，请人工核对。');
    if (!s.lastDigest) return refuse('暂停最后一条可投素材须逐笔确认影响。');
    preview.note='本次已逐笔确认暂停最后一条可投素材，暂停后项目可能无法投放。';
  }
  const token=randomUUID(), expected=JSON.stringify(view);
  const pinned=await call(page,s,'pin',{expected,token});
  if (!pinned.pinned) return refuse(message(pinned));
  const state=Object.freeze({});
  drafts.set(state,{page,key,mode,token,expected,at:data.at});
  return {ready:true,observed:hit.observed,preview,state};
}

async function cancelDraft(_page,_action,prepared) {
  // The control is click-to-save. Preparation never opens an editor, types or
  // changes a switch; there is no user-visible edit to close or restore.
  drafts.delete(prepared?.state);
  return {cleaned:true};
}

async function commitOnce(page,action,prepared,grant) {
  const entry=drafts.get(prepared?.state);
  drafts.delete(prepared?.state);
  if (!entry || entry.page!==page || entry.mode!=='commit') return {clicked:false,note:'没有本次提交的素材控件，禁止重发。'};
  const s=scopeFor(action);
  if (entry.key!==JSON.stringify(s) || Date.now()-entry.at>scanMs) return {clicked:false,note:'素材动作或全量盘点时效改变。'};
  const result=await call(page,s,'click',{token:entry.token,expected:entry.expected,grant});
  if (!result.clicked) return {clicked:false,note:message(result)};
  // As with the project switch, give an asynchronous save a chance to finish
  // before the independent refresh. A local echo is never a verified result.
  const until=Date.now()+3500;
  try {
    while (Date.now()<until) {
      await delay(120);
      const echo=await beforePageDeadline(until,()=>call(page,s,'read'),()=>new Error('等待素材回显超时。'));
      if (echo.blocked || echo.list || echo.rows?.find(r=>r.id===s.materialId)?.observed===s.targetEnabled) break;
    }
  } catch {
    // The synchronous turn already reported a click. Keep that evidence even
    // when the page disappears. Only the bridge's readBack can settle the key.
  }
  return {clicked:true};
}

async function land(page,s,force) {
  const token=randomUUID(),until=Date.now()+8000;
  let refresh;
  const timed=()=>new Error(refresh?.note || '刷新后的独立文档未能核实，素材结果待核。');
  // A new document can exist before the SPA renders its account header.
  // Only an explicit pending result is safe to retry; a navigation is never replayed.
  do {
    refresh=await beforePageDeadline(until,()=>call(page,s,'land',{token,force}),timed);
    if (refresh?.waiting) await delay(80);
  } while (refresh?.waiting);
  if (!force && refresh?.ready) return;
  if (!refresh?.reloading) throw new Error(message(refresh));
  for (;;) {
    let loaded;
    try {loaded=await beforePageDeadline(until,()=>call(page,s,'newDocument',{token,origin:refresh.origin}),timed);}
    catch (error) {
      if (!/execution context was destroyed|cannot find context with specified id/iu.test(error.message)) throw error;
    }
    if (loaded?.blocked) throw new Error(message(loaded));
    if (loaded?.fresh) break;
    if (Date.now()>=until) throw timed();
    await delay(80);
  }
}

async function readBack(page,action) {
  const s=scopeFor(action);
  await land(page,s,true);
  const result=await readCurrent(page,action);
  const {hit,ambiguousName}=reads.get(result).data;
  if (ambiguousName || hit.contradicted) return {...result,verified:false,note:'回读素材同名或状态矛盾，请人工核对。'};
  return {...result,verified:result.observed===s.targetEnabled};
}

export const materialPageAdapter = Object.freeze({readCurrent,prepareDraft,cancelDraft,commitOnce,readBack});
