import {inventoryDay,normalizeTargetInventory,readTargetInventoryOnRoomPage} from '../dashboard/target-inventory.mjs';
import {readLegacyRound} from '../../support/oceanengine-ad-monitor-egolite-03e/scripts/read-legacy.mjs';
import {filteredUnitUrl,readUnitScope} from '../../support/oceanengine-ad-monitor-egolite-03e/scripts/legacy-list.mjs';
import {matchesLegacyList} from '../../support/oceanengine-ad-monitor-egolite-03e/scripts/legacy-scope.mjs';
import {matchesProjectList} from '../../support/oceanengine-ad-monitor-egolite/scripts/zhiqing-controls.mjs';
import {collect} from '../../support/oceanengine-ad-monitor-egolite/scripts/zhiqing-ego.mjs';
import {closeRoomSmartMaterial,prepareRoomList,restoreLegacyReadList,restoreRoomReadDrawer,restoreRoomSmartList,smartListUrl,verifyRoomListAccount,waitForCleanLegacyReadList} from './room-browser-read-page.mjs';

export {prepareRoomList,restoreRoomSmartList,verifyRoomListAccount} from './room-browser-read-page.mjs';

const timeZoneDefault='Asia/Shanghai';
const accountNumber=value=>typeof value==='string' && /^\d{1,180}$/u.test(value);
const failure=message=>Object.assign(new Error(message),{code:'EGO_ROOM_READ_SCOPE'});

function queryJson(raw) {
  try { return JSON.parse(raw); }
  catch { return JSON.parse(decodeURIComponent(raw)); }
}

function filteredSmartList(address,{accountId,statDate}) {
  if (!address || !matchesProjectList(address,accountId,false,statDate)) return false;
  try {
    const spec=queryJson(new URL(address).searchParams.get('filter'));
    const cost=spec.stat_cost;
    return Object.keys(spec).length===1 && String(cost.type)==='4' && Array.isArray(cost.value) &&
      cost.value.length===1 && /^0\.10*$/u.test(String(cost.value[0]));
  } catch { return false; }
}

function legacyListMatches(address,{accountId,statDate},unfiltered) {
  if (!address) return false;
  try {
    const url=new URL(address);
    if (url.hash || !matchesLegacyList(url,accountId)) return false;
    const query=url.searchParams;
    if (query.has('filter_stat_cost')===unfiltered) return false;
    for (const [key,raw] of query) {
      if (query.getAll(key).length!==1) return false;
      if (key==='aadvid' || key==='uuid') continue;
      const value=queryJson(raw);
      if (key==='filter_st' || key==='filter_et') {
        if (value!==statDate) return false;
      } else if (key==='filter_project_status' || key==='filter_promotion_status') {
        if (!Array.isArray(value) || value.length!==1 || Number(value[0])!==-1) return false;
      } else if (key==='filter_stat_cost') {
        if (value?.field!=='stat_cost' || !/^0+\.10*$/u.test(String(value.lower)) || value.upper!=='') return false;
      } else return false;
    }
    return true;
  } catch { return false; }
}

async function collectInventory(room,request,read) {
  const {accountId,statDate}=request;
  const loaded=await prepareRoomList(room,'smart',request,{destination:smartListUrl(accountId,true),refresh:true,
    reuseCurrent:address=>matchesProjectList(address,accountId,true,statDate)});
  const verifyPage=async (clean=false)=>{
    const current=await room.checkPage('smart',{clean});
    if (current.accountId!==accountId) throw failure('盘点页的完整户号已变化。');
    return current;
  };
  const result=await read(loaded.page,request,{verifyPage,roomReadSpaceId:room.entry.id});
  const after=await verifyPage(true);
  await verifyRoomListAccount(after.page,'smart',accountId,{address:after.tab.url});
  return result;
}

async function collectLegacy(room,request,read,readScope) {
  const {accountId,statDate,timeZone,fullData,positiveSpendOnly,includeFunnel,includePayments,
    includeMaterialPayments,allowApproximateMaterials}=request;
  const unfiltered=fullData===true && positiveSpendOnly!==true;
  const reuseCurrent=address=>legacyListMatches(address,request,unfiltered);
  let stage='采集前恢复单元列表';
  try {
    await restoreLegacyReadList(room,request);
    stage='准备并刷新单元列表';
    const loaded=await prepareRoomList(room,'legacy',request,{refresh:true,reuseCurrent,settleLegacyRead:true,
      destination:({lastListUrl})=>reuseCurrent(lastListUrl)?lastListUrl:filteredUnitUrl(accountId,{unfiltered})});
    if (reuseCurrent(loaded.address) && !loaded.lastListUrl) await room.commitPageAccount('legacy',{listUrl:loaded.address});
    stage='读取单元及素材';
    const raw=await read(loaded.page,{accountId,timeZone,fullData,positiveSpendOnly,includePayments,includeMaterialPayments,
      allowApproximateMaterials,includeAllMaterials:fullData,includeFunnel:fullData?includeFunnel!==false:undefined,useLoadedList:true});
    stage='采集后恢复单元列表';
    await restoreLegacyReadList(room,request);
    stage='采集后复核单元列表';
    const live=await waitForCleanLegacyReadList(room);
    const settled=await readScope(live.page,{accountId,day:statDate,fullData,positiveSpendOnly:fullData && positiveSpendOnly});
    if (!settled?.ready || live.accountId!==accountId) throw failure('标准版采集后未能再次核实原单元列表。');
    if (reuseCurrent(settled.url)) await room.commitPageAccount('legacy',{listUrl:settled.url});
    return raw;
  } catch (cause) {
    throw Object.assign(new Error(stage+' · '+cause.message,{cause}),{code:cause.code});
  }
}

async function collectSmart(room,request,read) {
  const {accountId,statDate,timeZone,fullData,positiveSpendOnly,includeFunnel,includePayments,
    includeMaterialPayments,allowApproximateMaterials,visibleOnly}=request;
  const unfiltered=fullData===true && positiveSpendOnly!==true;
  const reuseCurrent=address=>unfiltered ? matchesProjectList(address,accountId,true,statDate) : filteredSmartList(address,request);
  const loaded=await prepareRoomList(room,'smart',request,{refresh:true,reuseCurrent,
    destination:({lastListUrl})=> !unfiltered && reuseCurrent(lastListUrl)?lastListUrl:smartListUrl(accountId,unfiltered)});
  const verifyList=async address=>{
    const live=await room.checkPage('smart',{clean:true});
    if (live.accountId!==accountId) throw failure('智擎项目列表的完整户号已变化。');
    return verifyRoomListAccount(live.page,'smart',accountId,{address});
  };
  const roomPage={verifyList,
    async rememberList(address) {
      const url=await verifyList(address);
      if (filteredSmartList(url,request)) await room.commitPageAccount('smart',{listUrl:url});
    },
    closeMaterial:state=>closeRoomSmartMaterial(room,request,state),
  };
  const raw=await read(room.task,loaded.page,{accountId,timeZone,fullData,positiveSpendOnly,includePayments,includeMaterialPayments,
    allowApproximateMaterials,funnel:includeFunnel===false?false:visibleOnly?'visible':true,roomPage});
  const final=await room.checkPage('smart',{clean:true});
  if (final.accountId!==accountId || final.route!=='smartList') throw failure('智擎采集后未能确认已返回本户项目列表。');
  return {...raw,workspace:{spaceId:room.entry.id,spaceName:room.entry.name,pageLabel:loaded.tab.label}};
}

// This entry runs inside Ego's nodejs worker. The host holds the room lease
// until the worker exits, including when an abort stops the invocation.
export async function runRoomBrowserRead(api,binding,request,options={}) {
  const {accountId,company,statDate,operation}=request;
  if (!accountNumber(accountId) || binding.accountId!==accountId || binding.company!==company ||
      statDate!==inventoryDay(Date.now())) throw failure('房间采集回执范围的企业、户号或北京时间统计日不符。');
  if (!Object.hasOwn(browserLimits,operation)) throw new TypeError('未知的房间浏览器采集类型。');
  const openRoomBrowser=options.openSpace??(await import('./room-browser-space.mjs')).openRoomBrowser;
  if (operation==='prepare') {
    return {accountId,company,statDate,room:await openRoomBrowser(api,binding,{prepareOnly:true})};
  }
  if (operation==='restore' && !request.room) throw failure('恢复前缺少同轮双页登记。');
  const room=await openRoomBrowser(api,binding,{readRole:operation==='legacy'?'legacy':'smart',prepared:request.room});
  if (operation==='restore') {
    await restoreRoomSmartList(room);
    return {accountId,company,statDate};
  }
  if (operation!=='legacy') await restoreRoomReadDrawer(room,request);
  if (operation==='inventory') return collectInventory(room,request,options.readInventory??readTargetInventoryOnRoomPage);
  if (operation==='legacy') return collectLegacy(room,request,options.readLegacy??readLegacyRound,options.readLegacyScope??readUnitScope);
  return collectSmart(room,request,options.readSmart??collect);
}

const browserLimits={prepare:['核实直播间双页',150_000,1],restore:['恢复智擎原户列表',45_000,1],
  inventory:['智擎定向任务盘点',150_000,16],legacy:['标准版只读采集',900_000,32],smart:['智擎只读采集',900_000,32]};

async function runRoomProgram(binding,request,signal,{timeout}={}) {
  const {runBrowserModule}=await import('../dashboard/platform.mjs');
  const [label,limit,maxMb]=browserLimits[request.operation];
  return runBrowserModule(import.meta.url,'runRoomBrowserRead',[binding,request],signal,
    {label,timeout:Math.min(limit,timeout??limit),maxBuffer:maxMb*1024*1024});
}

async function useRoomBrowser(request,run,options) {
  const {withRoomBrowser}=await import('./room-browser-space.mjs');
  return withRoomBrowser(request,run,options);
}

async function useSeparateInventory(...args) {
  const {captureSeparateInventory}=await import('./room-inventory-lane.mjs');
  return captureSeparateInventory(...args);
}

async function settle(work) {
  try { return {status:'fulfilled',value:await work()}; }
  catch (reason) { return {status:'rejected',reason}; }
}

function editionRequest(target,request) {
  const {browserEdition='zhiqing',timeZone=timeZoneDefault,fullData=false,positiveSpendOnly=false,includeFunnel,
    includePayments,includeMaterialPayments,allowApproximateMaterials}=request;
  if (!['legacy','zhiqing'].includes(browserEdition)) throw new TypeError('未知的浏览器采集版本。');
  const visibleOnly=!fullData && (request.stopAtPlanEnd || request.browserEdition==='zhiqing' && !request.projectIds?.length);
  return {...target,operation:browserEdition==='legacy'?'legacy':'smart',timeZone,fullData,positiveSpendOnly,visibleOnly,
    includeFunnel,includePayments,includeMaterialPayments,allowApproximateMaterials};
}

export function createRoomBrowserReader({withBrowser=useRoomBrowser,runProgram=runRoomProgram,
  captureSeparateInventory=useSeparateInventory,clock=Date.now}={}) {
  function scope(request,startedAt) {
    const {accountId,company,signal}=request;
    const statDate=inventoryDay(startedAt);
    if (!accountNumber(accountId)) throw new TypeError('房间采集需要完整数字户号。');
    if (request.statDate!==undefined && request.statDate!==statDate) throw failure('房间采集需要北京时间当天的统计日期。');
    signal?.throwIfAborted();
    return {accountId,company,statDate};
  }

  function checkDay(args,signal) {
    signal?.throwIfAborted();
    if (inventoryDay(clock())!==args.statDate) throw failure('房间采集跨越北京时间自然日，请按新日期重读。');
  }

  function checkedReceipt(result,args,signal) {
    checkDay(args,signal);
    if (result?.accountId!==args.accountId || result.company!=null && result.company!==args.company) {
      throw failure('房间采集回执与本户或企业不符。');
    }
    return result;
  }

  async function invoke(request,args) {
    const result=await withBrowser(request,binding=>runProgram(binding,args,request.signal));
    return checkedReceipt(result,args,request.signal);
  }

  async function captureRoomInventory(request) {
    const startedAt=clock(), target=scope(request,startedAt);
    const raw=await invoke(request,{...target,operation:'inventory',openingOnly:request.openingOnly===true,
      readPartialDetails:request.readPartialDetails===true});
    return normalizeTargetInventory(raw,{...target,startedAt},clock());
  }

  async function captureRoomEdition(request) {
    const args=editionRequest(scope(request,clock()),request);
    return checkedEdition(await invoke(request,args),args);
  }

  function checkedEdition(raw,{operation,statDate,fullData,positiveSpendOnly}) {
    const scopeMismatch=operation==='legacy' ? raw.edition!=='旧版' || raw.date!==statDate || !Array.isArray(raw.units) || raw.units.length!==raw.totalCount :
      raw.day!==statDate || !Array.isArray(raw.projects);
    if (scopeMismatch || fullData && raw.fullData!==true || positiveSpendOnly && raw.spendFilterMinFen!==10) {
      throw failure('房间采集回执的版本、统计日或列表范围不符。');
    }
    return {...raw,capturedAt:new Date(clock()).toISOString()};
  }

  async function captureRoomRound(request,{beforeSmart,onSmartRead}={}) {
    const target=scope(request,clock());
    if (request.openingOnly===true) throw new TypeError('开播前盘点须使用房间盘点入口。');
    const stop=new AbortController();
    const signal=request.signal ? AbortSignal.any([request.signal,stop.signal]) : stop.signal;
    return withBrowser({...request,signal},async (binding,accountLease,{profileId,roomError,checkRoomLease}={})=>{
      async function whileLeased(work) {
        try {
          checkRoomLease?.();
          const result=await work();
          checkRoomLease?.();
          return result;
        } catch(error) {
          if (['EGO_ROOM_LOCK_LOST','EGO_SPACE_LOCK_LOST'].includes(error?.code)) stop.abort(error);
          throw error;
        }
      }
      async function read(args,limits) {
        checkDay(target,signal);
        return checkedReceipt(await whileLeased(()=>runProgram(binding,args,signal,limits)),target,signal);
      }
      const prepared=await settle(async ()=>{
        if (roomError) throw roomError;
        const raw=await read({...target,operation:'prepare'});
        const {room}=raw;
        if (raw.statDate!==target.statDate || !Number.isSafeInteger(room?.spaceId) || room.spaceId<=0 ||
            typeof room.profileId!=='string' || !room.profileId ||
            typeof room.restoreBeforeLegacy!=='boolean' || !['smart','legacy'].every(role=>typeof room.pageTargets?.[role]==='string' && room.pageTargets[role]) ||
            room.pageTargets.smart===room.pageTargets.legacy) throw failure('同轮双页回执的统计日或标签目标不符。');
        return room;
      });
      checkDay(target,signal);

      const inventoryBindingProfileId=binding?.profileId??profileId;
      const inventory=settle(async ()=>{
        const raw=checkedReceipt(await whileLeased(()=>captureSeparateInventory({...request,...target,signal,readPartialDetails:true},
          accountLease,{profileId:prepared.value?.profileId??inventoryBindingProfileId,inventoryBindingProfileId,signal})),target,signal);
        if (raw.statDate!==target.statDate) throw failure('独立盘点回执与本轮北京时间统计日不符。');
        return raw;
      });
      const restoring=prepared.value?.restoreBeforeLegacy && settle(async ()=>{
        const started=performance.now();
        const restored=await read({...target,operation:'restore',room:prepared.value});
        if (restored.statDate!==target.statDate) throw failure('恢复后的双页回执统计日不符。');
        return Math.max(1,browserLimits.smart[1]-Math.ceil(performance.now()-started));
      });
      const smart=settle(async ()=>{
        if (prepared.status==='rejected') throw prepared.reason;
        const restored=restoring ? await restoring : undefined;
        if (restored?.status==='rejected') throw restored.reason;
        try {
          await whileLeased(()=>beforeSmart?.());
          checkDay(target,signal);
        } catch (error) {
          stop.abort(error);
          throw error;
        }
        const args={...editionRequest(target,{...request,browserEdition:'zhiqing'}),room:prepared.value};
        return checkedEdition(await read(args,{timeout:restored?.value}),args);
      });
      const legacy=settle(async ()=>{
        if (prepared.status==='rejected') throw prepared.reason;
        if (restoring) await restoring;
        const args={...editionRequest(target,{...request,browserEdition:'legacy'}),room:prepared.value};
        return checkedEdition(await read(args),args);
      });

      const preview=Promise.all([inventory,smart]).then(async ([inventory,smart])=>{
        checkDay(target,signal);
        await whileLeased(()=>onSmartRead?.({inventory,smart}));
        return {inventory,smart};
      });
      try {
        const [partial,standard]=await Promise.all([preview,legacy]);
        checkDay(target,signal);
        return {...partial,legacy:standard};
      } catch (error) {
        stop.abort(error);
        // The account and room registrations stay leased until every worker exits.
        await Promise.allSettled([preview,legacy]);
        throw error;
      }
    },{allowIndependentRead:true});
  }

  return {captureRoomInventory,captureRoomEdition,captureRoomRound};
}

export const {captureRoomInventory,captureRoomEdition,captureRoomRound}=createRoomBrowserReader();
