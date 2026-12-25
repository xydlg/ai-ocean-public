import {setTimeout as delay} from 'node:timers/promises';
import {filteredUnitUrl,readUnitScope} from '../../support/oceanengine-ad-monitor-egolite-03e/scripts/legacy-list.mjs';
import {legacyDrawerUnitId,matchesLegacyList} from '../../support/oceanengine-ad-monitor-egolite-03e/scripts/legacy-scope.mjs';
import {matchesProjectList,projectListPath,validProjectQuery} from '../../support/oceanengine-ad-monitor-egolite/scripts/zhiqing-controls.mjs';
import {projectRoot} from '../../support/oceanengine-ad-monitor-egolite/scripts/zhiqing-ego.mjs';
import {blankWorkspaceTab} from '../../support/oceanengine-ad-monitor-egolite/scripts/workspace-name.mjs';

const origin='https://ad.oceanengine.com';
const timeout=20_000;
const failure=(message,code='EGO_ROOM_READ_SCOPE')=>Object.assign(new Error(message),{code});

export function smartListUrl(accountId, clean=false) {
  const url=new URL(projectListPath,origin);
  url.searchParams.set('aadvid',accountId);
  if (clean) url.searchParams.set('filter','{}');
  return url.href;
}

function validList(role,address,accountId) {
  try {
    const url=new URL(address);
    if (role==='smart') {
      // A prior day's list is safe to leave. The reader separately requires today's dates.
      const date=/^%22(\d{4}-\d{2}-\d{2})%22$/u.exec(url.searchParams.get('st'))?.[1];
      return matchesProjectList(address,accountId,false,date);
    }
    return role==='legacy' && !url.hash && matchesLegacyList(url,accountId,true) &&
      [...url.searchParams.keys()].every(key=>/^(?:aadvid|uuid|filter_[a-z_]+)$/u.test(key) && url.searchParams.getAll(key).length===1);
  } catch { return false; }
}

function sameList(a,b) {
  const stable=address=>{
    const url=new URL(address);
    url.pathname=url.pathname.replace(/\/$/u,'');
    url.searchParams.delete('uuid');
    url.searchParams.sort();
    return url.href;
  };
  return stable(a)===stable(b);
}

// Validate the top-bar account and the current document before moving a room tab.
// The drawer close is the only action sent by this browser-side function.
function inspectRoomSurface({address,role,accountId,projectRoot,projectId,legacyUnitId,statDate,close,allowFailedSource}) {
  if (location.href!==address) return {moving:true};
  const visible=el=>!el.closest('[hidden],[aria-hidden="true"]') && el.getBoundingClientRect().width>0 &&
    el.getBoundingClientRect().height>0 && getComputedStyle(el).visibility!=='hidden';
  const shown=(selector,root=document)=>[...root.querySelectorAll(selector)].filter(visible);
  const text=el=>String(el?.innerText??'').normalize('NFKC').trim();
  const exactAccount=/(?:^|\s)ID\s*:\s*(\d+)(?=\s|$)/giu;
  const failure=/权限不足|未授权|无权(?:访问|查看)|(?:没有|暂无|无)(?:查看|访问|查询|操作)?权限|访问受限|请(?:重新)?登录|登录已过期|扫码登录|安全验证|滑块验证|加载失败|请求失败|网络(?:异常|错误)|服务繁忙|请求频繁|访问频繁|限流|页面不存在/u;
  if (!document.body || document.readyState==='loading') return {pending:true};
  if (failure.test(document.title) || /登录|验证/u.test(document.title) || shown('input[type="password"]').length) {
    return {blocked:'投放页面提示登录、验证、权限或加载异常。'};
  }
  const smartRoots=role==='smart' && new URL(address).pathname.replace(/\/$/u,'')==='/ad/web/std/manage'?shown(projectRoot):[];
  const alerts=smartRoots.length===1?shown('[role="alert"]',smartRoots[0]):[];
  const retry=alerts.length===1?shown('button',alerts[0]):[];
  const messages=alerts.length===1?shown('p',alerts[0]):[];
  const loadError=messages.length===1 && text(messages[0])==='项目列表加载失败,请重试' &&
    retry.length===1 && text(retry[0])==='重试';
  const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);
  for (let node=walker.nextNode();node;node=walker.nextNode()) {
    const element=node.parentElement;
    if (loadError && messages[0].contains(node)) continue;
    if (failure.test(node.nodeValue) && element && !element.closest('script,style,tr') && visible(element)) {
      return {blocked:'投放页面提示登录、权限或加载异常。'};
    }
  }
  const drawers=shown('.ovui-drawer,.info-drawer');
  const legacyPanels=legacyUnitId ? shown('.info-drawer[data-e2e="ad_detail_drawer"]') : [];
  const legacy=legacyPanels.length===1?legacyPanels[0]:null;
  const outer=legacy?.closest('.ovui-drawer');
  const knownLegacy=outer && drawers.every(element=>element===legacy || element===outer);
  const drawer=knownLegacy?legacy:projectId && drawers.length===1 ? drawers[0] : null;
  const editing='.ovui-modal,.oc-more-filter-modal,.oriented-control,.edit-budget,.edit-bid,[data-dirty="true"],'+
    '[data-unsaved="true"],textarea:not([readonly]),[contenteditable="true"],.ovui-popover input,.ovui-popover button,'+
    'tr td input:not([readonly]):is([type="text"],[type="number"],:not([type]))';
  if (typeof window.onbeforeunload==='function' || shown(editing).length || (!drawer && drawers.length) ||
      shown('[role="dialog"],[aria-modal="true"]').some(element=>!drawer || !element.contains(drawer))) {
    return {blocked:'投放页面有未核实的抽屉、确认或未保存编辑。'};
  }
  if (role==='smart') {
    const selected=[...document.querySelectorAll('input[type="checkbox"]:checked')].some(input=>{
      const control=input.closest('label,.ovui-checkbox,.ovui-checkbox-item,[role="checkbox"]');
      return visible(input) || control && visible(control) || Array.from(input.labels??[]).some(visible);
    });
    if (selected || shown('[role="checkbox"][aria-checked="true"]').length) {
      return {blocked:'智擎页面有已勾选的项目或素材，已保留现场。'};
    }
    const pendingAction=drawer && shown('button,[role="button"]',drawer).some(button=>
      /^(?:保存(?:修改|更改)?|确认修改|确定|提交|发布)$/u.test(text(button)));
    if (pendingAction || document.querySelector('[data-dirty="true"],[data-unsaved="true"]') ||
        shown('.ovui-dropdown-menu,.ovui-select-dropdown,dialog[open]:not(.ovui-drawer)').length) {
      return {blocked:'智擎页面有待确认操作、展开的菜单或未保存编辑，已保留现场。'};
    }
    const searches='input[placeholder="输入项目ID或名称后回车搜索"],input[placeholder="输入素材名称或ID后回车搜索"]';
    if (shown(searches).some(input=>input.value!=='')) {
      return {blocked:'智擎页面的项目或素材搜索框已有输入，已保留现场。'};
    }
    const jumpers=shown('.ovui-page-jumper input:not([readonly]):not(:disabled),.ovui-page-jumper__input input:not([readonly]):not(:disabled)');
    const pendingJump=jumpers.some(input=>{
      if (!input.value.trim()) return false;
      const pager=input.closest('.ovui-pagination');
      const current=pager?shown('.ovui-page-turner__item--active',pager):[];
      return current.length!==1 || input.value.trim()!==text(current[0]);
    });
    const editedInput=shown('input:not([readonly]):not(:disabled)').some(input=>
      ['text','number','search'].includes(input.type) && input.value!==input.defaultValue &&
      !input.closest('.ovui-page-select,.ovui-page-jumper,.ovui-page-jumper__input') &&
      !['请选择开始日期','请选择结束日期'].includes(input.placeholder));
    if (pendingJump || editedInput) {
      return {blocked:'智擎页面有待提交的页码或填写内容，已保留现场。'};
    }
  }
  const bars=role==='legacy'?shown('[data-e2e="ad__navigatorUser_dropdown_button_container"]'):[];
  const headers=shown('.navigator-ocean-navigator-user-account-info-description-default');
  if (bars.length>1 || headers.length>1) return {blocked:'投放页面顶栏不唯一。'};
  const labels=bars.length ? shown('.navigator-ocean-oc-typography-value-int',bars[0]).map(text) : [];
  const marked=labels.flatMap(label=>[...label.matchAll(exactAccount)].map(match=>match[1]));
  const accounts=marked.length?marked:[...text(headers[0]).matchAll(exactAccount)].map(match=>match[1]);
  if (accounts.length>1 || accounts.length===1 && accounts[0]!==accountId) {
    return {blocked:'投放页面的顶栏完整户号不符或不唯一。'};
  }
  if (knownLegacy) {
    const unitIds=[...text(legacy).matchAll(/(?:^|\s)单元\s*ID\s*:\s*(\d+)(?=\s|$)/giu)].map(match=>match[1]);
    const date=placeholder=>shown('input[placeholder="'+placeholder+'"]',legacy);
    const dates=[date('请选择开始日期'),date('请选择结束日期')];
    const buttons=shown('.oc-drawer-close[data-e2e="sidekick_change_close"]',outer);
    if (accounts.length!==1 || unitIds.length!==1 || unitIds[0]!==legacyUnitId ||
        dates.some(inputs=>inputs.length!==1 || inputs[0].value!==statDate) || !text(legacy).includes('素材详情') ||
        buttons.length!==1 || buttons[0].closest('[disabled],[aria-disabled="true"]')) {
      return {blocked:'标准版详情的户号、单元 ID、日期或关闭控件尚未核实。'};
    }
    if (close) {
      const button=buttons[0], box=button.getBoundingClientRect();
      if (!button.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2))) {
        return {blocked:'标准版详情关闭控件被遮挡。'};
      }
      button.click();
    }
    return {verified:true,detail:true};
  }
  if (projectId) {
    if (accounts.length!==1 || !drawer?.querySelector('#std-drawer-add-material-btn')) return {pending:true};
    const ids=shown('.tag-text-info__text',drawer).map(text).filter(label=>/^项目\s*ID\s*:/iu.test(label));
    if (ids.length!==1 || /^项目\s*ID\s*:\s*(\d+)$/iu.exec(ids[0])?.[1]!==projectId) {
      return {blocked:'素材抽屉顶部的完整项目 ID 不符或不唯一。'};
    }
    if (statDate) {
      // A previous worker's material page is safe to leave only while the exact
      // parent row, active read-only tab and both daily dates still corroborate it.
      const lists=shown(projectRoot);
      const parents=lists.length===1 ? shown('.oc-promotion-product-adinfo-id-wrap',lists[0])
        .filter(el=>/^ID\s*:\s*(\d+)$/iu.exec(text(el))?.[1]===projectId) : [];
      const tabs=shown('[data-e2e="project_detail_tab_material"].tab--active',drawer);
      const dates=['请选择开始日期','请选择结束日期'].map(name=>shown('input[placeholder="'+name+'"]',drawer));
      if (parents.length!==1 || tabs.length!==1 || text(tabs[0])!=='素材' ||
          dates.some(inputs=>inputs.length!==1 || inputs[0].value!==statDate)) {
        return {blocked:'素材抽屉的父项目行、当前页签或统计日尚未核实。'};
      }
    }
    if (!close) return {verified:true};
    const buttons=shown('[data-auto-id="drawer-close-btn"]',drawer);
    const button=buttons.length===1?buttons[0]:null;
    if (!button || button.closest('[disabled],[aria-disabled="true"]')) return {verified:true,closeUnavailable:true};
    if (statDate) {
      const box=button.getBoundingClientRect();
      if (!button.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2))) {
        return {blocked:'素材抽屉关闭控件被遮挡。'};
      }
    }
    button.click();
    return {verified:true,closed:true};
  }
  const pathname=new URL(address).pathname.replace(/\/$/u,'');
  const name=pathname.endsWith('/project')?'项目名称':'单元名称';
  const list=role==='smart' ? shown(projectRoot) : shown('table').filter(table=>
    [...(table.rows[0]?.cells??[])].some(cell=>text(cell)===name));
  if (list.length>1) return {blocked:'投放页面的本版列表不唯一。'};
  if (!accounts.length) return list.length || bars.length || headers.length ? {accountPending:true} : {pending:true};
  if (loadError && !allowFailedSource) return {blocked:'平台项目列表加载失败，等待下一轮重新读取。'};
  return list.length ? {verified:true} : {pending:true};
}

export async function verifyRoomListAccount(page,role,accountId,{address,timeoutMs=8000,allowFailedSource=false}={}) {
  const until=Date.now()+timeoutMs;
  let state;
  do {
    const current=await page.url();
    if (!validList(role,current,accountId) || address && !sameList(current,address)) {
      throw failure('投放标签的列表地址或完整户号已变化。');
    }
    state=await page.evaluate(inspectRoomSurface,{address:current,role,accountId,projectRoot,allowFailedSource});
    if (state?.blocked) throw failure(state.blocked);
    if (state?.verified) return current;
    if (Date.now()<until) await delay(120);
  } while (Date.now()<until);
  throw state?.accountPending ? failure('投放页顶栏尚未回显完整户号。','EGO_ROOM_ACCOUNT_PENDING') :
    failure('未能核实本户投放列表。');
}

// The detail fragment and inner panel can disappear before the outer drawer
// finishes its exit animation. Recheck without interacting with the page.
export async function waitForCleanLegacyReadList(room) {
  const deadline=performance.now()+2500;
  while (true) {
    try { return await room.checkPage('legacy',{clean:true}); }
    catch (cause) {
      if (cause.code!=='EGO_ROOM_PAGE_DIRTY' || performance.now()>=deadline) throw cause;
      await delay(120);
    }
  }
}

// The platform can finish opening the previous round's detail late, or leave
// the fragment on the bare list. Verify the surface before restoring either.
export async function restoreLegacyReadList(room,{accountId,statDate,fullData,positiveSpendOnly}) {
  const current=await room.checkPage('legacy');
  if (current.route!=='legacyDrawer') return;
  const original=current.tab.url, saved=current.lastListUrl;
  const list=new URL(original);
  const pendingUnitId=legacyDrawerUnitId(list.hash);
  list.hash='';
  if (current.previousAccountId!==accountId || current.accountId!==accountId || current.pendingAccountId!==null ||
      !validList('legacy',saved,accountId) || !validList('legacy',list.href,accountId) || !sameList(list.href,saved)) {
    throw failure('标准版详情地址与已核实的本户单元列表不符。');
  }
  const checked=await room.checkPage('legacy');
  if (checked.tab.url!==original) throw failure('核实遗留单元详情时，专用标签地址已变化。');
  const inspect=async (page,close=false)=>{
    const state=await page.evaluate(inspectRoomSurface,{address:original,role:'legacy',accountId,projectRoot,
      legacyUnitId:pendingUnitId,statDate,close});
    if (!state?.verified) throw failure(state?.blocked??'无法核实遗留详情地址下的单元列表或素材抽屉。');
    return state;
  };
  if ((await inspect(checked.page)).detail) {
    const ready=await room.checkPage('legacy');
    if (ready.tab.url!==original) throw failure('关闭前，标准版单元详情地址已变化。');
    await inspect(ready.page,true);
    const until=Date.now()+2500;
    while (true) {
      const next=await room.checkPage('legacy');
      if (next.route==='legacyList' && sameList(next.tab.url,saved)) {
        const clean=await waitForCleanLegacyReadList(room);
        await verifyRoomListAccount(clean.page,'legacy',accountId,{address:saved});
        return;
      }
      if (next.tab.url!==original) throw failure('关闭详情后，标准版单元列表地址已变化。');
      if (!(await inspect(next.page)).detail) break;
      if (Date.now()>=until) throw failure('标准版单元详情尚未关闭。');
      await delay(120);
    }
  }
  const scope=await readUnitScope(checked.page,{accountId,day:statDate,fullData,positiveSpendOnly},{pendingUnitId});
  if (!scope.ready || scope.url!==original) throw failure('单元列表的日期、状态或筛选尚未核实。');
  const live=await room.checkPage('legacy');
  if (live.tab.url!==original) throw failure('返回已登记单元列表前，专用标签地址已变化。');
  await live.page.goto(saved,{timeout});
  await verifyRoomListAccount(live.page,'legacy',accountId,{address:saved});
}

export async function restoreRoomReadDrawer(room,{accountId,statDate}) {
  const current=await room.checkPage('smart',{allowLegacyProject:true});
  if (current.route!=='smartDrawer') return;
  const address=current.tab.url, url=new URL(address);
  const material=/^\/ad\/web\/std\/manage\/std-drawer\/material\/(\d+)\/\d+\/video\/?$/u.exec(url.pathname);
  if (material) {
    const list=new URL(address), saved=current.lastListUrl;
    list.pathname=projectListPath;
    if (!current.currentTargetVerified || current.pendingAccountId!==null || current.temporary || current.accountId!==accountId ||
        !matchesProjectList(saved,accountId,false,statDate) || !matchesProjectList(list.href,accountId,false,statDate) ||
        !sameList(list.href,saved)) throw failure('智擎素材抽屉与已登记的本户项目列表不符，已保留现场。');
    return closeRoomSmartMaterial(room,{accountId},{id:material[1],returnUrl:saved},
      {address,targetId:current.tab.targetId,statDate});
  }
  // The pricing editor also requires the original document's expired read marker.
  const match=/^\/ad\/web\/std\/manage\/std-drawer\/control\/(\d+)\/\d+\/audience\/?$/u.exec(url.pathname);
  if (!match || !current.currentTargetVerified || current.pendingAccountId!==null || current.temporary ||
      current.accountId!==accountId || !validProjectQuery(url,true,statDate)) return;
  const stopped=reason=>failure('智擎版项目 '+match[1]+' 的定向溢价抽屉尚未退出。'+reason+
    '请在直播间的智擎标签核对当前表单并返回项目列表，自动采集会在下一轮重试。','EGO_ROOM_PAGE_DIRTY');
  const {recoverPremiumRead}=await import('../../support/oceanengine-ad-monitor-egolite-02e/scripts/premium-action-page.mjs');
  const {leaveTargetTasks}=await import('../../support/oceanengine-ad-monitor-egolite/scripts/target-task-drawer.mjs');
  const scope={accountId,day:statDate};
  const roomReadSpaceId=room.entry.id;
  if (!Number.isSafeInteger(roomReadSpaceId) || roomReadSpaceId<=0) throw stopped('直播间工作区编号待核。');
  let projectId;
  try { projectId=await recoverPremiumRead(current.page,scope,{roomReadSpaceId}); }
  catch (error) {
    if (error.code) throw error;
    // Only surface the recovery helper's business-level reason.
    const reason=String(error.message).split('\n')[0];
    throw stopped(/^[\p{Script=Han} ID、，。]+$/u.test(reason)?reason:'原盘点表单的归属或退出状态待核。');
  }
  if (projectId!==match[1]) throw stopped('当前页面缺少此直播间当日可复核的只读盘点标记。');
  const checked=await room.checkPage('smart');
  if (checked.tab.targetId!==current.tab.targetId || checked.tab.url!==address) throw stopped('回读时标签或地址发生变化。');
  await leaveTargetTasks(checked.page,{...scope,projectId});
  const listed=await room.checkPage('smart',{clean:true});
  if (listed.tab.targetId!==current.tab.targetId || listed.accountId!==accountId || listed.route!=='smartList') {
    throw stopped('退出后尚未核实原户项目列表。');
  }
  await verifyRoomListAccount(listed.page,'smart',accountId,{address:listed.tab.url});
}

export async function restoreRoomSmartList(room) {
  let live=await room.checkPage('smart',{allowLegacyProject:true});
  const temporary=live.temporary;
  if (!temporary) return;
  const {accountId,restoreUrl}=temporary;
  live=await room.checkPage('smart',{allowLegacyProject:true,clean:true});
  if (live.accountId!==accountId || !validList('smart',restoreUrl,accountId)) throw failure('智擎借位恢复登记的范围已变化。');
  if (live.route==='legacyProject') {
    const source=await verifyRoomListAccount(live.page,'legacy',accountId,{address:live.tab.url});
    const checked=await room.checkPage('smart',{allowLegacyProject:true,clean:true});
    if (checked.route!=='legacyProject' || checked.temporary?.restoreUrl!==restoreUrl || !sameList(checked.tab.url,source)) {
      throw failure('恢复智擎页前，标准版项目页或借位登记已变化。');
    }
    await checked.page.goto(restoreUrl,{timeout});
  }
  await verifyRoomListAccount(live.page,'smart',accountId,{address:restoreUrl});
  await room.endLegacyProject();
}

export async function prepareRoomList(room,role,{accountId},{destination,requirePreviouslyVerified=false,refresh=false,reuseCurrent,settleLegacyRead=false}={}) {
  if (role==='smart') await restoreRoomSmartList(room);
  const initial=settleLegacyRead && role==='legacy' ? await waitForCleanLegacyReadList(room) : await room.checkPage(role,{clean:true});
  if (requirePreviouslyVerified && initial.targetPreviouslyVerified!==true) throw failure('本户尚无此版房间标签的已核实读取。');
  const selected=typeof destination==='function'?destination(initial):destination;
  const target=selected??(role==='smart'?smartListUrl(accountId):filteredUnitUrl(accountId));
  if (!validList(role,target,accountId)) throw failure('房间列表目的地址与本版或本户不符。');

  let source=initial.tab.url;
  if (initial.accountId) {
    // The list's own recoverable empty state may serve as the source for the
    // already scheduled refresh. The post-load read still requires a healthy list.
    const allowFailedSource=role==='smart' && refresh && initial.currentTargetVerified && initial.accountId===accountId &&
      initial.pendingAccountId===null && !initial.temporary;
    source=await verifyRoomListAccount(initial.page,role,initial.accountId,{address:source,allowFailedSource});
    if (initial.accountId===accountId && initial.pendingAccountId!==null) await room.commitPageAccount(role);
  }
  const changingAccount=initial.accountId!==accountId;
  const navigated=changingAccount || (selected!=null && !sameList(source,target) && !reuseCurrent?.(source));
  if (navigated || refresh) {
    const checked=changingAccount?await room.beginAccountNavigation(role):await room.checkPage(role,{clean:true});
    if (checked.accountId!==initial.accountId || checked.tab.targetId!==initial.tab.targetId ||
        (initial.accountId?!sameList(checked.tab.url,source):!blankWorkspaceTab(checked.tab.url) || !blankWorkspaceTab(source))) {
      throw failure('重新加载或切户前，房间标签的原地址已变化。');
    }
    if (navigated) await checked.page.goto(target,{timeout});
    else await checked.page.reload({timeout});
  }

  const expected=navigated?target:source;
  let address;
  try { address=await verifyRoomListAccount(initial.page,role,accountId,{address:expected}); }
  catch (error) {
    if (role!=='legacy' || !initial.freshBlank || initial.pendingAccountId!==null || !navigated ||
        error.code!=='EGO_ROOM_ACCOUNT_PENDING') throw error;
    const checked=await room.checkPage(role,{clean:true});
    if (checked.accountId!==accountId || checked.pendingAccountId!==accountId || !sameList(checked.tab.url,target)) throw error;
    // A fresh standard tab occasionally reaches the list shell with a blank
    // account header. Only this invocation's freshly opened target may retry.
    await checked.page.reload({timeout});
    address=await verifyRoomListAccount(checked.page,role,accountId,{address:target});
  }
  await room.commitPageAccount(role);
  const live=await room.checkPage(role,{clean:true});
  if (live.accountId!==accountId || !sameList(live.tab.url,address)) throw failure('核实后，投放标签的列表或完整户号已变化。');
  return {page:live.page,tab:live.tab,address,lastListUrl:live.lastListUrl,navigated};
}

function isMaterial(address,accountId,id) {
  const url=new URL(address);
  return url.origin===origin && !url.username && !url.password && !url.hash &&
    new RegExp('^'+projectListPath+'/std-drawer/material/'+id+'/[0-9]+/video/?$','u').test(url.pathname) &&
    url.searchParams.getAll('aadvid').length===1 && url.searchParams.get('aadvid')===accountId;
}

export async function closeRoomSmartMaterial(room,{accountId},{id,returnUrl},recovery) {
  if (!/^\d+$/u.test(id) || !validList('smart',returnUrl,accountId)) throw failure('缺少本轮素材抽屉的项目或原列表证据。');
  const verifyDrawer=async (live,close)=>{
    if (live.accountId!==accountId || !isMaterial(live.tab.url,accountId,id)) throw failure('当前不是本轮打开的本户素材抽屉。');
    if (recovery && (live.tab.targetId!==recovery.targetId || live.tab.url!==recovery.address)) {
      throw failure('核实上轮素材抽屉时，原标签或详情地址已变化。');
    }
    const state=await live.page.evaluate(inspectRoomSurface,{address:live.tab.url,role:'smart',accountId,
      projectRoot,projectId:id,close,statDate:recovery?.statDate});
    if (!state?.verified) throw failure(state?.blocked??'无法核实本轮打开的只读素材抽屉。');
    return state;
  };
  let live=await room.checkPage('smart');
  let verifiedDrawer=false;
  if (recovery && live.tab.url!==recovery.address) throw failure('上轮素材抽屉已经变化。');
  if (isMaterial(live.tab.url,accountId,id)) {
    const result=await verifyDrawer(live,true);
    verifiedDrawer=true;
    if (result.closed) {
      const until=Date.now()+2500;
      do {
        live=await room.checkPage('smart');
        if (!isMaterial(live.tab.url,accountId,id)) break;
        if (Date.now()<until) await delay(120);
      } while (Date.now()<until);
    }
  }
  if (isMaterial(live.tab.url,accountId,id)) {
    if (recovery) throw failure('上轮素材抽屉未能通过原页关闭控件返回列表。');
    await verifyDrawer(live,false);
    await live.page.goto(returnUrl,{timeout});
  } else {
    if (recovery && (live.tab.targetId!==recovery.targetId || live.route!=='smartList' ||
        !validList('smart',live.tab.url,accountId) || !sameList(live.tab.url,returnUrl))) {
      throw failure('退出遗留智擎素材抽屉后，未回到已登记的本户筛选列表，已保留当前页面。');
    }
    const current=await verifyRoomListAccount(live.page,'smart',accountId,{address:recovery?returnUrl:live.tab.url});
    const checked=await room.checkPage('smart',{clean:true});
    if (checked.accountId!==accountId || !sameList(checked.tab.url,current)) throw failure('返回前，投放列表的户号或地址已变化。');
    if (!sameList(current,returnUrl)) {
      if (!verifiedDrawer) throw failure('本轮素材抽屉的收尾无法核实原筛选列表。');
      await checked.page.goto(returnUrl,{timeout});
    }
  }
  await verifyRoomListAccount(live.page,'smart',accountId,{address:returnUrl});
}
