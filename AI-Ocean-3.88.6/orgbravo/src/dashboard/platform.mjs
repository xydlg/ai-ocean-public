import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import {localChannel, localWorker, secureServer} from '../runtime/local-channel.mjs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createMonitorSession } from '../../support/oceanengine-ad-monitor-egolite/scripts/monitor.mjs';
import { openAccountSpace } from '../../support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs';
import { anchorWorkspaceName, workspaceNameChoices } from '../../support/oceanengine-ad-monitor-egolite/scripts/workspace-name.mjs';
import { ledger as managedLedger } from './ledger.mjs';
import { missingDispatch,remainingGrant } from './platform-managed-scope.mjs';
import { draftAction,executeAction } from './platform-managed.mjs';
import { maxClickWindowMs } from './platform-page.mjs';
import { inventoryDay, normalizeTargetInventory } from './target-inventory.mjs';
import { availabilityListLimit, validAvailabilityCursor } from './ad-availability-page.mjs';
import { dashboardDirectoryForDatabase, matchesHistoricalManualReceipt } from '../../scripts/dashboard-manual-history.mjs';

const execute = promisify(execFile);
export {readLegacySpace} from './readonly-browser-space.mjs';
const readSpaceModule = new URL('./readonly-browser-space.mjs', import.meta.url).href;
const browserModule = new URL('./platform-page.mjs', import.meta.url).href;
const single = fileURLToPath(new URL('../../skills/oceanengine-ad-control-01/scripts/single_action.py', import.meta.url));
const scene = fileURLToPath(new URL('../../support/oceanengine-ad-monitor-egolite-02e/scripts/action_log.py', import.meta.url));
const word = value => value ? 'on' : 'off';
const numeric = value => typeof value === 'string' && /^\d{1,180}$/u.test(value);
const id = value => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 180 && !/[\x00-\x1f\x7f]/u.test(value);
const observed = receipt => receipt.observed === 'on' ? true : receipt.observed === 'off' ? false : undefined;

async function rebindIfChanged(accountId, spaceId, signal) {
  const lease = await openAccountSpace(accountId);
  try {
    const saved = lease.record;
    // The existing reader handles kept spaces. A scheduled reader leaves an
    // agent-controlled space instead; explicitly verify its replacement.
    if (!saved?.spaceId || saved.retained || saved.spaceId === spaceId) return;
    await invokeBrowser({operation:'rebind', accountId, spaceId, priorId:saved.spaceId, spaceName:saved.spaceName},signal);
    await lease.save({...saved,spaceId,retained:false});
  } finally { await lease.release(); }
}

const browserSpaces={legacy:['.legacy-id','标准版只读','标准版'],
  inventory:['.target-inventory-id','智擎定向任务盘点','智擎版','定向盘点'],
  standard:['.standard-availability-id','智擎广告开关只读','智擎版','开关检查'],
  marketing:['.marketing-availability-id','标准版广告开关只读','标准版','开关检查'],
  marketingPair:['.marketing-pair-id','标准版新广告调控','标准版','新广告调控'],
  marketingPairRead:['.marketing-pair-read-id','标准版新广告只读','标准版','新广告只读']};
function profileForAccount(accountId, source, label) {
  if (!source) return undefined;
  let bindings;
  try { bindings=JSON.parse(source); }
  catch { throw new Error(label+'浏览器配置映射不是有效 JSON。'); }
  if (!bindings || typeof bindings!=='object' || Array.isArray(bindings)) throw new Error(label+'浏览器配置映射必须是按户号设置的对象。');
  if (!Object.hasOwn(bindings,accountId)) return undefined;
  if (!id(bindings[accountId])) throw new Error('本户'+label+'浏览器配置标识无效。');
  return bindings[accountId];
}
export function readProfileForAccount(accountId) {
  return profileForAccount(accountId,process.env.AI_OCEAN_READ_PROFILE_BINDINGS,'只读');
}
export function managedProfileForAccount(accountId) {
  return profileForAccount(accountId,process.env.AI_OCEAN_MANAGED_PROFILE_BINDINGS,'调控');
}
async function withAccountBrowserSpace(lease, {accountId,anchor,signal}, kind, profileId, run, {bindingProfileId=profileId}={}) {
  // A room reports its real profile even when it used the default. Keep the
  // existing binding for an implicit profile and still verify the real one.
  const namedProfile=bindingProfileId??undefined;
  const key=createHash('sha256').update(namedProfile===undefined?accountId:JSON.stringify([accountId,namedProfile])).digest('hex');
  const base=process.env.CODEX_HOME || join(homedir(),'.codex');
  const [suffix,label,version,purpose]=browserSpaces[kind];
  const path=resolve(base,'oceanengine-ad-monitor-public','ego-spaces',key+suffix);
  let token;
  try { token=await readFile(path,'utf8'); }
  catch (error) {
    if (error.code!=='ENOENT') throw error;
    token=randomUUID();
    await writeFile(path,token,{flag:'wx',mode:0o600});
  }
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(token)) throw new Error(label+'工作区标识损坏。');
  const spaceName=[label,accountId,...(namedProfile===undefined?[]:[namedProfile]),token].join(' · ');
  const primary=anchorWorkspaceName(anchor,version);
  const preferredName=primary && (purpose ? `${primary}（${purpose}）` : primary);
  const bindingPath=path+'.binding.json';
  const reservation=preferredName ? await lease.reserveName(preferredName) : undefined;
  try {
    signal?.throwIfAborted();
    const names=workspaceNameChoices(preferredName,accountId,token.slice(0,8));
    const spaceBinding=preferredName || existsSync(bindingPath)
      ? {path:bindingPath,names:names.slice(reservation===null?1:0),
        ...(bindingProfileId===null && profileId!==undefined && {bindingProfileId:null})} : undefined;
    return await run({spaceName,...(profileId!==undefined && {profileId}),...(spaceBinding && {spaceBinding})});
  } finally { await reservation?.release(); }
}
function withReadOnlySpace(lease, request, kind, read) {
  return withAccountBrowserSpace(lease,request,kind,readProfileForAccount(request.accountId),read);
}

// A separate account/profile binding keeps the paid-action tabs out of the collector.
export async function withMarketingPairSpace(request, run) {
  request.signal?.throwIfAborted();
  const managed=managedProfileForAccount(request.accountId);
  const readOnly=managed===undefined ? readProfileForAccount(request.accountId) : undefined;
  if (request.write === true && readOnly !== undefined) {
    throw Object.assign(new Error('本户已配置只读登录。正式调控需要通过 AI_OCEAN_MANAGED_PROFILE_BINDINGS 绑定本户调控登录。'),
      {code:'EGO_MARKETING_PAIR_UNAVAILABLE'});
  }
  const lease = await openAccountSpace(request.accountId);
  try {
    return await withAccountBrowserSpace(lease,request,readOnly===undefined?'marketingPair':'marketingPairRead',managed??readOnly,run);
  }
  finally { await lease.release(); }
}

async function runLegacyBrowser(request,signal) {
  const moduleUrl=new URL('../../support/oceanengine-ad-monitor-egolite-03e/scripts/read-legacy.mjs',import.meta.url).href;
  const source='const {readLegacyRound}=await import('+JSON.stringify(moduleUrl)+');'
    +'const {readLegacySpace:read}=await import('+JSON.stringify(readSpaceModule)+');'
    +'try {console.log("OE_RESULT "+JSON.stringify({ok:true,value:await read({listTaskSpaces,taskSpace},'
    +JSON.stringify(request)+',readLegacyRound)}))}catch(e){console.log("OE_RESULT "+JSON.stringify({ok:false,message:e.message,code:e.code}))}';
  return runBrowserProgram(source,signal,{label:'标准版只读采集',timeout:request.fullData?900_000:120_000,
    maxBuffer:(request.fullData?32:4)*1024*1024});
}

// Stdin also accepts inventories that can exceed the OS limit for one argv entry.
export function runBrowserModule(moduleUrl, name, args, signal, {api = ['listTaskSpaces','taskSpace'], ...limits}) {
  const parameters = args.map(arg => JSON.stringify(arg) ?? 'undefined').join(',');
  const source = `const {[${JSON.stringify(name)}]:run}=await import(${JSON.stringify(moduleUrl)});` +
    `try {console.log("OE_RESULT "+JSON.stringify({ok:true,value:await run({${api.join(',')}},${parameters})}));}` +
    'catch(error){console.log("OE_RESULT "+JSON.stringify({ok:false,code:error.code,message:error.message}));}';
  return runBrowserProgram(source, signal, {...limits, viaStdin:true});
}

export function runBrowserProgram(source, signal, {label,timeout,maxBuffer,viaStdin=false,spaceId}) {
  signal?.throwIfAborted();
  const ownGroup=process.platform!=='win32';
  const local=process.env.AI_OCEAN_STANDALONE==='1' ? localWorker() : null;
  if (local) viaStdin=true;
  const child=spawn(local ? process.execPath : 'ego-browser',local?.args ?? (viaStdin?['nodejs']:['nodejs','-e',source]),
    {env:local?.env,windowsHide:true,detached:ownGroup,stdio:[viaStdin?'pipe':'ignore','pipe','pipe']});
  return new Promise((resolve,reject)=>{
    let size=0,failure;
    const outputs=[[],[]];
    const stop=error=>{
      if (failure) return;
      failure=error;
      // ego-browser launches a nodejs worker. Stop the whole invocation before
      // releasing the account lease so a timed-out worker cannot keep reading.
      if (!child.pid) return;
      if (!ownGroup) child.kill('SIGKILL');
      else try { process.kill(-child.pid,'SIGKILL'); } catch (cause) { if (cause.code!=='ESRCH') child.kill('SIGKILL'); }
    };
    const abort=()=>stop(signal.reason);
    const timer=setTimeout(()=>stop(new Error(label+'超过 '+timeout/1000+' 秒。')),timeout);
    signal?.addEventListener('abort',abort,{once:true});
    if (signal?.aborted) abort();
    // Ego versions write the receipt on different streams. Keep their line
    // boundaries independent, with a single output budget for the invocation.
    for (const [index,stream] of [child.stdout,child.stderr].entries()) {
      stream.on('data',chunk=>{
        size+=chunk.length;
        if (size>maxBuffer) stop(new Error(label+'返回结果超过容量上限。'));
        else if (!failure) outputs[index].push(chunk);
      });
    }
    child.on('error',error=>{
      failure??=new Error(error.code==='ENOENT'?'本机未找到 ego-browser 命令。':label+'进程启动失败。',{cause:error});
    });
    child.once('close',code=>{
      clearTimeout(timer);
      signal?.removeEventListener('abort',abort);
      if (failure) return reject(failure);
      if (code!==0) return reject(new Error(label+'进程未能完成。'));
      try { resolve(browserResult(outputs.map(chunks=>Buffer.concat(chunks).toString('utf8')),spaceId)); }
      catch (error) { reject(error); }
    });
    if (viaStdin) {
      child.stdin.on('error',error=>{ if (error.code!=='EPIPE') stop(error); });
      child.stdin.end(source);
    }
  });
}

export async function captureLegacy({accountId,anchor,timeZone,signal,fullData=false,positiveSpendOnly=false,includeFunnel,includePayments,includeMaterialPayments,allowApproximateMaterials,workspaceReceiptPath},read=runLegacyBrowser) {
  if (!numeric(accountId)) throw new Error('标准版采集需要完整数字户号。');
  signal?.throwIfAborted();
  const lease=await openAccountSpace(accountId);
  try {
    const raw=await withReadOnlySpace(lease,{accountId,anchor,signal},'legacy',space=>read({accountId,timeZone,...space,...(fullData && {fullData:true}),
      ...(workspaceReceiptPath && {workspaceReceiptPath}),
      ...(positiveSpendOnly && {positiveSpendOnly:true}), ...(includeFunnel===false && {includeFunnel:false}),
      ...(includePayments===false && {includePayments:false}), ...(includeMaterialPayments!==undefined && {includeMaterialPayments}),
      ...(allowApproximateMaterials===true && {allowApproximateMaterials:true})},signal));
    signal?.throwIfAborted();
    if (raw?.accountId!==accountId || raw.edition!=='旧版' || !Array.isArray(raw.units) || raw.units.length!==raw.totalCount) {
      throw new Error('标准版采集结果与本户或单元总数不符。');
    }
    return {...raw,capturedAt:new Date().toISOString()};
  } finally { await lease.release(); }
}

async function runInventoryBrowser(request,signal) {
  const moduleUrl=new URL('./target-inventory.mjs',import.meta.url).href;
  return runBrowserModule(moduleUrl,'readInventorySpace',[request],signal,{label:'智擎定向任务盘点',timeout:request.roomInventory?150_000:135_000,maxBuffer:16*1024*1024});
}

export async function captureInventoryWithLease(request,lease,profileId,read=runInventoryBrowser) {
  const {accountId,anchor,statDate,signal,readPartialDetails=false,openingOnly=false,workspaceReceiptPath,roomInventory=false,
    inventoryBindingProfileId}=request;
  if (!numeric(accountId)) throw new Error('智擎盘点需要完整数字户号。');
  if (roomInventory && (profileId!==undefined && !id(profileId) ||
      inventoryBindingProfileId!==undefined && (!id(inventoryBindingProfileId) || inventoryBindingProfileId!==profileId))) {
    throw Object.assign(new Error('本户盘点的浏览器配置与已核实的房间配置不符。'),{code:'EGO_ROOM_PROFILE_MISMATCH'});
  }
  signal?.throwIfAborted();
  const startedAt=Date.now(), day=inventoryDay(startedAt);
  if (statDate!==undefined && statDate!==day) throw new Error('智擎盘点需要北京时间当天的统计日期。');
  const scope={accountId,statDate:day,startedAt};
  const raw=await withAccountBrowserSpace(lease,{accountId,anchor,signal},'inventory',profileId,space=>
    read({...scope,timeZone:'Asia/Shanghai',...space,...(readPartialDetails===true && {readPartialDetails:true}),
      ...(workspaceReceiptPath && {workspaceReceiptPath}),...(roomInventory && {roomInventory:true}),
      ...(openingOnly===true && {openingOnly:true})},signal),
    {bindingProfileId:roomInventory ? inventoryBindingProfileId??null : profileId});
  signal?.throwIfAborted();
  return normalizeTargetInventory(raw,scope);
}

export async function captureInventory(request,read=runInventoryBrowser) {
  if (!numeric(request.accountId)) throw new Error('智擎盘点需要完整数字户号。');
  request.signal?.throwIfAborted();
  const lease=await openAccountSpace(request.accountId);
  try { return await captureInventoryWithLease(request,lease,readProfileForAccount(request.accountId),read); }
  finally { await lease.release(); }
}

async function runAvailabilityBrowser(request,signal) {
  const listUrl=new URL('./ad-availability-page.mjs',import.meta.url).href;
  const spaceUrl=new URL('./target-inventory.mjs',import.meta.url).href;
  const source='const {readBrowserAvailabilityList}=await import('+JSON.stringify(listUrl)+');'
    +'const {readInventorySpace}=await import('+JSON.stringify(spaceUrl)+');'
    +'const {readLegacySpace}=await import('+JSON.stringify(readSpaceModule)+');'
    +'const request='+JSON.stringify(request)+';const read=request.edition==="standard"?readInventorySpace:readLegacySpace;'
    +'try {console.log("OE_RESULT "+JSON.stringify({ok:true,value:await read({listTaskSpaces,taskSpace},request,'
    +'page=>readBrowserAvailabilityList(page,request))}))}catch(e){console.log("OE_RESULT "+JSON.stringify({ok:false,message:e.message,code:e.code}))}';
  return runBrowserProgram(source,signal,{label:'全状态广告开关只读检查',timeout:55_000,maxBuffer:1024*1024,viaStdin:true});
}

const manageableProjectId=value=>typeof value==='string' && /^\d{1,64}$/u.test(value);
function checkedBrowserAvailability(raw,{accountId,statDate,edition},startedAt) {
  const receivedAt=Date.now();
  if (raw?.accountId!==accountId || raw.statDate!==statDate || raw.edition!==edition ||
      typeof raw.complete!=='boolean' || !Number.isSafeInteger(raw.readAt) || raw.readAt<startedAt || raw.readAt>receivedAt ||
      inventoryDay(receivedAt)!==statDate || !Array.isArray(raw.rows) || raw.rows.length>availabilityListLimit ||
      !raw.rows.every(row=>numeric(row?.id) && typeof row.name==='string' && row.name.length<=180 &&
        Number.isSafeInteger(row.readAt) && startedAt<=row.readAt && row.readAt<=raw.readAt &&
        (row.page===undefined || Number.isSafeInteger(row.page) && row.page>0) &&
        (typeof row.enabled==='boolean' || !raw.complete && row.enabled===null)) ||
      new Set(raw.rows.map(row=>row.id)).size!==raw.rows.length || (raw.cursor!=null &&
      !validAvailabilityCursor(raw.cursor,{accountId,statDate,edition},receivedAt))) throw new Error('广告开关回读的账户、版本、日期或清单不符。');
  return raw;
}

export async function readAdAvailability({accountId,anchor,signal,cursors,previousEnabled},read=runAvailabilityBrowser) {
  if (!numeric(accountId)) throw new Error('广告开关检查需要完整数字户号。');
  signal?.throwIfAborted();
  const startedAt=Date.now(),statDate=inventoryDay(startedAt);
  const lease=await openAccountSpace(accountId);
  try {
    const editions=['standard','marketing'];
    const results=await Promise.allSettled(editions.map(async edition=>{
      const scope={accountId,statDate,edition};
      const value=cursors?.[edition];
      const cursor=validAvailabilityCursor(value,scope,startedAt)?value:undefined;
      const prior=previousEnabled?.edition===edition?previousEnabled:undefined;
      const raw=await withReadOnlySpace(lease,{accountId,anchor,signal},edition,space=>
        read({...scope,timeZone:'Asia/Shanghai',...space,cursor,previousEnabled:prior},signal));
      return checkedBrowserAvailability(raw,scope,startedAt);
    }));
    signal?.throwIfAborted();
    const completedAt=Date.now();
    if (inventoryDay(completedAt)!==statDate) throw new Error('本户广告开关检查已跨越北京时间自然日。');
    const checks=results.map(result=>result.status==='fulfilled'?result.value:null);
    const [smart]=checks;
    const enabled=checks.map(check=>({check,row:check?.rows.find(row=>row.enabled===true)})).find(candidate=>candidate.row);
    const complete=checks.every(check=>check?.complete);
    const status=enabled?'enabled':complete?'disabled':'unknown';
    const reason={enabled:'本机已核实有广告开启',disabled:'本机已核实两版广告列表均无开启广告',
      unknown:'本机浏览器尚未核实两版广告开关或清单完整性'}[status];
    const candidates=smart?.rows.filter(row=>manageableProjectId(row.id) && typeof row.enabled==='boolean') ?? [];
    const managedCandidates=candidates.map(({id,name,enabled})=>({id,name,enabled}));
    const previousCheck=previousEnabled && checks.find(check=>check?.edition===previousEnabled.edition);
    const previousRow=previousCheck?.rows.find(row=>row.id===previousEnabled.id && typeof row.enabled==='boolean');
    return {source:'oceanengine-browser',accountId,statDate,status,complete,completedAt,readAt:enabled?.row.readAt ?? completedAt,reason,
      ...(enabled && {edition:enabled.check.edition,id:enabled.row.id,...(enabled.row.page && {enabledPage:enabled.row.page})}),
      ...(previousRow && {previousEnabledObservation:{edition:previousCheck.edition,id:previousRow.id,enabled:previousRow.enabled,
        readAt:previousRow.readAt,page:previousRow.page}}),
      managedCandidates,managedReadAt:candidates.length?Math.min(...candidates.map(row=>row.readAt)):null,
      cursors:Object.fromEntries(checks.filter(check=>check?.cursor!==undefined).map(check=>[check.edition,check.cursor]))};
  } finally { await lease.release(); }
}

function readManagedMaterial(request,action,signal) {
  return withAccount({...request,signal},call=>call('materialSupplement',{action},signal));
}
function readManagedBid(request,action,signal) {
  return withAccount({...request,signal},call=>call('bidSupplement',{action},signal));
}
export async function capture(request, makeReader = createMonitorSession, rebind = rebindIfChanged, readSupplement = readManagedMaterial, readBid = readManagedBid) {
  const {accountId, anchor, timeZone, spaceId, resumeControl = false, stopAtPlanEnd = false, signal,browserEdition,recoverMissingSpace} = request;
  if (browserEdition==='legacy') return captureLegacy(request);
  if (browserEdition!==undefined && browserEdition!=='zhiqing') throw new Error('未知的浏览器采集版本。');
  if (resumeControl && (!Number.isSafeInteger(spaceId) || spaceId < 1)) throw new Error('明确交回时请提供目标空间的正整数编号。');
  if (resumeControl) await rebind(accountId,spaceId,signal);
  const reader = makeReader({spaceId:spaceId ?? undefined, resumeControl, scheduledRead:true,
    ...(request.workspaceReceiptPath && {workspaceReceiptPath:request.workspaceReceiptPath})});
  let packet;
  try {
    // Timed observation must not reopen or modify the operator's column settings each minute.
    const visibleOnly = !request.fullData && (stopAtPlanEnd || (browserEdition==='zhiqing' && !request.projectIds?.length));
    const raw = await reader.readRound({accountId, anchor, timeZone, versionLabel:'智擎版',
      funnel:request.includeFunnel===false ? false : visibleOnly ? 'visible' : true,
      ...(request.fullData && {fullData:true}),
      ...(request.includePayments===false && {includePayments:false}),
      ...(request.includeMaterialPayments!==undefined && {includeMaterialPayments:request.includeMaterialPayments}),
      ...(request.allowApproximateMaterials===true && {allowApproximateMaterials:true}),
      ...(request.positiveSpendOnly === true && {positiveSpendOnly:true}),
      ...(browserEdition==='zhiqing' && recoverMissingSpace===true && spaceId==null && !resumeControl && {recoverMissingSpace:true}), signal});
    packet={...raw, capturedAt:new Date().toISOString()};
  } catch (error) {
    error.spaceId ??= reader.spaceId;
    throw error;
  } finally {
    await reader.releaseScheduled();
  }
  if (packet.projects?.some(p=>p && Object.hasOwn(p,'controlMaterials')) || request.planAiMember===true && request.mode==='auto' &&
      request.policyV1?.extraGrants?.some(g=>g?.kind==='materialSwitch' && g.accountId===accountId)) {
    const {collectMaterialRoundSupplement}=await import('./material-actions.mjs');
    packet=await collectMaterialRoundSupplement(packet,request,(action,readSignal)=>readSupplement(request,action,readSignal));
  }
  if (packet.projects?.some(p=>p && Object.hasOwn(p,'bidTerms')) || request.planAiMember===true &&
      request.policyV1?.extraGrants?.some(g=>g?.kind==='bid' && g.accountId===accountId)) {
    const {collectBidRoundSupplement}=await import('./amount-actions.mjs');
    packet=await collectBidRoundSupplement(packet,request,(action,readSignal)=>readBid(request,action,readSignal));
  }
  return packet;
}

async function invokeBrowser(request, signal) {
  return runBrowserModule(browserModule,'browserStep',[request],signal,{
    api:['listTaskSpaces','taskSpace','claimTaskSpace','takeOverTaskSpace'],label:'智擎浏览器',
    timeout:request.operation==='verify'?270_000:['read','managedDraft','managedCommit','managedReadback','materialSupplement','bidSupplement'].includes(request.operation)?150_000:60_000,
    maxBuffer:2*1024*1024,spaceId:request.spaceId});
}

function browserResult(outputs,spaceId) {
  const invalid=()=>Object.assign(new Error('浏览器未返回唯一可核实的操作回执。'),{code:'EGO_INVALID_RECEIPT'});
  let body;
  for (const output of outputs) {
    for (const match of output.matchAll(/(?:^|\n)OE_RESULT ([^\n]*)/gu)) {
      if (body!==undefined) throw invalid();
      body=match[1];
    }
  }
  if (body===undefined) throw invalid();
  let packet;
  try { packet=JSON.parse(body); } catch { throw invalid(); }
  if (typeof packet?.ok!=='boolean') throw invalid();
  if (!packet.ok) throw Object.assign(new Error(packet.message),{code:packet.code,spaceId});
  return packet.value;
}

// The ready browser connects only after it has located the target. Its process
// cannot grant itself a click, including if the dashboard dies or times out.
function readyObservation(socket, signal, maxBytes) {
  return new Promise((resolve,reject)=>{
    let buf='';
    const finish=(err,data)=>{
      socket.off('data',part);
      signal.removeEventListener('abort',abort);
      if (err) reject(err); else resolve(data);
    };
    const abort=()=>finish(signal.reason??new Error('页面就绪连接已关闭。'));
    const part=chunk=>{
      buf+=chunk.toString('utf8');
      if (Buffer.byteLength(buf)>maxBytes) return finish(new Error('浏览器就绪报文超限。'));
      if (!buf.includes('\n')) return;
      try {
        const ready=JSON.parse(buf);
        if (!ready || Array.isArray(ready) || Object.keys(ready).some(k=>!['observed','before'].includes(k)) || !Object.hasOwn(ready,'observed')) throw new Error();
        finish(null,ready);
      } catch { finish(new Error('浏览器就绪报文无效。')); }
    };
    socket.on('data',part);
    signal.addEventListener('abort',abort,{once:true});
    if (signal.aborted) abort();
  });
}
export async function clickWhenReady(call, fields, commit, {signal, permissionSignal}, {operation='click'}={}) {
  const managed=operation==='managedCommit';
  if (!managed && operation!=='click') throw new Error('未知的提交类型。');
  const endpoint = process.env.AI_OCEAN_STANDALONE==='1' || process.platform==='win32' ? localChannel() : null;
  const directory = endpoint ? null : await mkdtemp(join(tmpdir(),'oe-switch-'));
  const socketPath = endpoint?.channel ?? join(directory,'ready');
  const gate = new AbortController();
  const revoke = () => gate.abort(permissionSignal.reason);
  permissionSignal?.addEventListener('abort',revoke,{once:true});
  if (permissionSignal?.aborted) revoke();
  const lifetime = signal ? AbortSignal.any([signal,gate.signal]) : gate.signal;
  let peer, decision, failure;
  const connected = socket => {
    socket.on('error',() => socket.destroy());
    if (peer || lifetime.aborted) { socket.destroy(); return; }
    peer = socket;
    const disconnected = () => gate.abort(new Error('浏览器的提交连接已关闭。'));
    socket.once('close',disconnected);
    const issue=(expiresAt,validForMs) => {
      socket.removeListener('close',disconnected);
      permissionSignal?.removeEventListener('abort',revoke);
      socket.end(JSON.stringify({expiresAt,validForMs}));
    };
    decision = (async()=>{
      // An autonomous parent check can carry the verified IDs of every sibling.
      const readyLimit = fields.autonomous === true ? 384*1024 : 4096;
      const ready=managed ? await readyObservation(socket,lifetime,readyLimit) : undefined;
      lifetime.throwIfAborted();
      await commit(issue,lifetime,ready);
    })().catch(error => { failure = error; }).finally(() => {
      socket.removeListener('close',disconnected);
      if (!socket.writableEnded) socket.end();
    });
  };
  const server = endpoint ? secureServer(socketPath,connected) : createServer(connected);
  server.maxConnections=8;
  try {
    server.listen(endpoint?.channel.path ?? socketPath);
    await once(server,'listening');
    lifetime.throwIfAborted();
    const effect = await call(operation,{...fields,socketPath},managed?signal:lifetime).catch(error => { throw failure ?? error; });
    if (failure) throw failure;
    return effect;
  } finally {
    gate.abort(new Error('本次浏览器提交通道已结束。'));
    permissionSignal?.removeEventListener('abort',revoke);
    peer?.destroy();
    server.close();
    // A worker timing out during the Python check must never commit later.
    await decision;
    if (endpoint) endpoint.close();
    else await rm(directory,{recursive:true,force:true});
  }
}

async function withAccount(request, run) {
  request.signal?.throwIfAborted();
  if (request.roomBrowser!==undefined) {
    const {withRoomControlSpace}=await import('../simple/room-browser-control.mjs');
    return withRoomControlSpace(request, roomBinding => {
      const call = (operation, fields = {}, signal = request.signal) => invokeBrowser({operation, roomBinding,
        accountId:request.accountId, timeZone:request.timeZone ?? 'Asia/Shanghai', ...fields},signal);
      return run(call,(fields,commit,options) => clickWhenReady(call,fields,commit,request,options));
    },{write:request.reconcileOnly!==true});
  }
  const lease = await openAccountSpace(request.accountId);
  try {
    const binding = lease.record;
    const call = (operation, fields = {}, signal = request.signal) => {
      if (!binding?.spaceId || binding.creating) throw new Error('请先在看板完成本户采集，以核实工作区和标签。');
      return invokeBrowser({operation, spaceId:binding.spaceId,
        spaceName:binding.spaceName, accountId:request.accountId, timeZone:request.timeZone, ...fields},signal);
    };
    return await run(call,(fields,commit,options) => clickWhenReady(call,fields,commit,request,options));
  } finally {
    await lease.release();
  }
}

export {withAccount as withProjectSwitchBrowser};

export async function verifyStopped({accountId, projectIds, otherProjectIds = [], revision, timeZone, signal,browserEdition}, useAccount = withAccount) {
  if (browserEdition!==undefined && browserEdition!=='zhiqing') throw new TypeError('只能核验智擎项目的关停结果。');
  if (!numeric(accountId) || !Array.isArray(projectIds) || !Array.isArray(otherProjectIds)
    || projectIds.length > 5000 || !projectIds.every(numeric) || !otherProjectIds.every(numeric)
    || new Set([...projectIds,...otherProjectIds]).size !== projectIds.length + otherProjectIds.length
    || !Number.isSafeInteger(revision) || revision < 1) throw new TypeError('请提供有效的户号、清单版本和互不重叠的完整项目 ID。');
  return useAccount({accountId,timeZone,signal}, call => call('verify',{projectIds,otherProjectIds,revision}));
}

function receiptSession(request) {
  return request.source === 'manual' ? 'control-once-' + createHash('sha256').update(request.key).digest('hex') : request.sessionId;
}

function receiptPath() {
  const base = process.env.CODEX_HOME || join(homedir(), '.codex');
  return join(base, 'oceanengine-ad-monitor-public','0.2e','sessions.sqlite3');
}

function dashboardReceiptDirectory(request) {
  return request.dashboardDatabasePath ? dashboardDirectoryForDatabase(request.dashboardDatabasePath) : process.env.AI_OCEAN_DASHBOARD_DIR;
}

function inspectReceipt(request) {
  const path = receiptPath();
  if (!existsSync(path)) return null;
  const db = new DatabaseSync(path, {readOnly:true, timeout:6000});
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='actions'").get()) return null;
    const row=db.prepare('SELECT * FROM actions WHERE sessionId=? AND actionKey=?').get(receiptSession(request),request.key);
    if (row && request.source==='manual' && request.sessionId!=null && row.dashboardSessionId==null) {
      const dashboardDirectory=dashboardReceiptDirectory(request);
      if (!dashboardDirectory || !matchesHistoricalManualReceipt(db,{dashboardDirectory,ledgerId:request.sessionId,actionKey:request.key})) {
        throw Object.assign(new Error('现有单笔收据缺少本看板场次的原指令归属证据'),{code:'MANUAL_RECEIPT_SCOPE'});
      }
    }
    if (row && request.source==='auto' &&
        db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='browser_switch_acknowledgments'").get()) {
      const ack=db.prepare('SELECT clicked FROM browser_switch_acknowledgments WHERE session_id=? AND action_key=?')
        .get(row.sessionId,row.actionKey);
      if (ack) return {...row,clicked:ack.clicked===1};
    }
    return row ?? null;
  } finally { db.close(); }
}

async function ledgerCommand(request, command, args) {
  const once = request.source === 'manual';
  const argv = [once ? single : scene,command,'--key',request.key,'--account',request.accountId,
    '--project',request.projectId,'--field','project-switch'];
  if (!once) argv.push('--session',request.sessionId);
  else if (request.sessionId != null) {
    argv.push('--dashboard-session',request.sessionId);
    const directory=dashboardReceiptDirectory(request);
    if (directory) argv.push('--dashboard-directory',directory);
  }
  if (command === 'prepare') {
    argv.push('--reason',String(request.reason || ('看板 ' + request.source)).slice(0,1000));
    if (once) argv.push('--anchor',request.anchor);
    if (request.source === 'auto') argv.push('--round',request.roundId,'--evidence-scope','project');
  }
  const result = await execute('python3',[...argv,...args],{timeout:15_000,maxBuffer:64*1024,
    env:{...process.env,PYTHONDONTWRITEBYTECODE:'1',OCEANENGINE_PROJECT_DIR:fileURLToPath(new URL('../../',import.meta.url))}}).catch(error => {
    throw new Error(String(error.stderr || '操作账本未返回结果。').trim().slice(0,750));
  });
  return JSON.parse(result.stdout);
}

// Python has validated this exact one-use reservation under the normal ledger
// transaction. Consume it synchronously in the same event-loop turn as the grant
// to the ready browser. A busy, revoked, closed or already-spent row fails closed.
function commitReceipt(request, permit) {
  const db = new DatabaseSync(receiptPath(),{timeout:0});
  try {
    const at = new Date().toISOString().replace('Z','+00:00');
    const owner = request.source==='manual' ? request.sessionId ?? null : null;
    const automaticScope=db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='dashboard_automatic_scopes'").get()
      ? `AND NOT EXISTS (SELECT 1 FROM dashboard_automatic_scopes scope WHERE scope.session_id=actions.sessionId
          AND NOT EXISTS (SELECT 1 FROM json_each(scope.project_ids) WHERE value=actions.projectId))` : '';
    const oldOnly=db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='dashboard_action_intents'").get()
      ? 'AND NOT EXISTS (SELECT 1 FROM dashboard_action_intents i WHERE i.sid=actions.sessionId AND i.action_key=actions.actionKey)' : '';
    return db.prepare(`UPDATE actions SET status='dispatched',dispatchedAt=?,updatedAt=?,browserPermit=NULL
      WHERE sessionId=? AND actionKey=? AND status='prepared' AND dispatchedAt IS NULL AND browserPermit=? ${oldOnly}
        AND EXISTS (SELECT 1 FROM sessions WHERE id=actions.sessionId AND active=1)
        AND (? IS NULL OR EXISTS (SELECT 1 FROM sessions WHERE id=? AND active=1))
        AND (?='manual' OR
          (EXISTS (SELECT 1 FROM delivery_lifecycle WHERE session_id=actions.sessionId AND stopping_at IS NOT NULL))=(?='close'))
        AND (?<>'auto' OR (
          EXISTS (SELECT 1 FROM action_scope WHERE sessionId=actions.sessionId
            AND field IN ('project-switch','project-switch:' || actions.newValue))
          AND EXISTS (SELECT 1 FROM delivery_projects WHERE session_id=actions.sessionId
            AND account_id=actions.accountId AND project_id=actions.projectId)
          ${automaticScope}
          AND roundId=(SELECT CASE
            WHEN json_type(r.result,'$.dashboardEvidenceRoundId') IS NULL THEN r.round_id
            WHEN d.revision=json_extract(r.result,'$.dashboardRevision') AND ?
              BETWEEN json_extract(r.result,'$.dashboardCapturedMs') AND json_extract(r.result,'$.dashboardEvidenceUntilMs')
            THEN json_extract(r.result,'$.dashboardEvidenceRoundId') END
            FROM rounds r LEFT JOIN dashboard_config d ON d.session_id=r.session_id
            WHERE r.session_id=actions.sessionId ORDER BY r.rowid DESC LIMIT 1)))`)
      .run(at,at,receiptSession(request),request.key,permit,owner,owner,request.source,request.source,request.source,Date.parse(at)).changes===1;
  } finally { db.close(); }
}

function acknowledgeAutoSwitch(request, clicked) {
  const db = new DatabaseSync(receiptPath(),{timeout:6000});
  try {
    // The live browser returns this callback result under the same account lease
    // that consumed the permit. Persist it before requesting a fresh page read.
    const ack=db.prepare(`INSERT INTO browser_switch_acknowledgments(session_id,action_key,clicked)
      SELECT sessionId,actionKey,? FROM actions WHERE sessionId=? AND actionKey=? AND accountId=? AND projectId=?
        AND materialId='' AND field='project-switch' AND oldValue=? AND newValue=? AND roundId=?
        AND status IN ('dispatched','uncertain') AND dispatchedAt IS NOT NULL AND browserPermit IS NULL
      ON CONFLICT(session_id,action_key) DO UPDATE SET clicked=excluded.clicked
        WHERE browser_switch_acknowledgments.clicked=excluded.clicked RETURNING clicked`)
      .get(Number(clicked),receiptSession(request),request.key,request.accountId,request.projectId,
        word(request.expected),word(request.enabled),request.roundId);
    if (!ack) throw new Error('原键缺少已派发的项目开关收据，或浏览器点击反馈与已登记值不符。');
  } finally { db.close(); }
}

const realLedger = {inspect:inspectReceipt, command:ledgerCommand, commit:commitReceipt, acknowledgeAuto:acknowledgeAutoSwitch};

function assertReceipt(request, receipt) {
  if (request.source==='manual' && receipt.dashboardSessionId != null && receipt.dashboardSessionId !== request.sessionId) {
    throw Object.assign(new Error('已有单笔收据与本次看板场次不一致。'),{code:'MANUAL_RECEIPT_SCOPE'});
  }
  if (receipt.accountId !== request.accountId || receipt.projectId !== request.projectId || receipt.field !== 'project-switch'
    || receipt.materialId || receipt.newValue !== word(request.enabled)
    || (typeof request.expected === 'boolean' && receipt.oldValue !== word(request.expected))
    || (request.source === 'auto' && String(receipt.roundId) !== request.roundId)
    || (request.source === 'close' && receipt.roundId != null)) throw new Error('已有收据与此请求的目标、轮次或原值不一致。');
}

function finalResult(receipt) {
  if (receipt.status === 'verified') return {status:receipt.clicked===false?'unchanged':'verified',
    observed:observed(receipt),note:receipt.note,...(typeof receipt.clicked==='boolean' && {clicked:receipt.clicked})};
  if (receipt.status !== 'skipped') return null;
  const same = receipt.observed === receipt.newValue;
  return {status:same ? 'unchanged' : 'skipped',observed:observed(receipt),note:receipt.note,
    ...(typeof receipt.clicked==='boolean' && {clicked:receipt.clicked})};
}

function problemInfo(error) {
  return {note:String(error.message || error).slice(0,500), ...(error.code && {code:error.code}),
    ...(error.spaceId && {spaceId:error.spaceId})};
}

// The dashboard grants a manual command or an explicitly managed session independently.
// Legacy scene approval, receipt uniqueness and dispatch are enforced by the existing Python ledger.
export async function setEnabled(request, {ledger = realLedger, useAccount = withAccount, book = managedLedger} = {}) {
  if (request.source==='close' && (request.planAiMember || request.closeGrant!=null || request.shutdownId)) {
    request=boundedCloseRequest(request);
    ledger=closeReceipts(request,book);
  } else if (request.closeGrant!=null) throw new Error('整场关停许可不能用于其他动作。');
  if (request.browserEdition!==undefined && request.browserEdition!=='zhiqing') throw new TypeError('仅支持操作智擎项目开关。');
  const {accountId,projectId,key,source,sessionId,roundId,anchor,enabled,expected,checkAllowed,signal,expiresAt,reconcileOnly = false} = request;
  if (!numeric(accountId) || !numeric(projectId) || !id(key) || !['auto','close','manual'].includes(source)
    || typeof enabled !== 'boolean' || (source === 'close' ? enabled || (expected != null && typeof expected !== 'boolean') : typeof expected !== 'boolean')
    || (source !== 'manual' && !id(sessionId)) || (source === 'auto' && !id(roundId))
    || (source === 'manual' && !id(anchor)) || (!reconcileOnly && typeof checkAllowed !== 'function')
    || (expiresAt != null && (!Number.isSafeInteger(expiresAt) || expiresAt < 0))) {
    throw new TypeError('项目启停需要完整账户、项目、授权来源、请求键、目标值及对应场次或原值。');
  }
  const command = (action, fields) => ledger.command(request,action,fields);
  const finish = (status, note, actual) => command('finish',['--status',status,'--note',note,
    ...(typeof actual === 'boolean' ? ['--observed',word(actual)] : [])]);
  const {permissionSignal} = request;
  const preparation = signal && permissionSignal ? AbortSignal.any([signal,permissionSignal]) : permissionSignal ?? signal;
  const authorized = async () => {
    preparation?.throwIfAborted();
    if (request.checkReportAccess && !await request.checkReportAccess(preparation)) throw new Error('本场广告户的报表权限已变化。');
    if (await checkAllowed() !== true) throw new Error('这次操作的场次、对象、时效或授权已变化。');
    preparation?.throwIfAborted();
  };
  const inspect = async () => {
    const row = await ledger.inspect(request);
    if (row) assertReceipt(request,row);
    return row;
  };
  let receipt;
  try {receipt=await inspect();} catch(error) {
    if (!request.closeGrant) throw error;
    return {status:'uncertain',clicked:typeof request.knownClicked==='boolean'?request.knownClicked:null,...problemInfo(error)};
  }
  const conflict=request.closeGrant && missingDispatch(request,receipt);
  if (conflict) return conflict;
  if (receipt && finalResult(receipt)) return finalResult(receipt);
  const settleError = async (error, ownsLease) => {
    const info = problemInfo(error);
    try {
      receipt = await inspect();
      const conflict=request.closeGrant && missingDispatch(request,receipt);
      if (conflict) return conflict;
      if (!receipt) return {status:'skipped',...info};
      const done = finalResult(receipt);
      if (done) return done;
      const click=receipt.dispatchedAt && typeof receipt.clicked==='boolean'?{clicked:receipt.clicked}:{};
      if (!ownsLease) return {status:'uncertain',...click,...info};
      // Only an unspent reservation can be skipped without a browser observation.
      const status = receipt.dispatchedAt ? 'uncertain' : 'skipped';
      await finish(status,info.note);
      return {status,...click,...info};
    } catch (failure) {
      return {status:'uncertain',...info,note:info.note+' 原键收据待核实：'+problemInfo(failure).note};
    }
  };
  const run = async (call, whenReady) => {
    receipt = await inspect(); // A different holder may have settled before we got the lease.
    const conflict=request.closeGrant && missingDispatch(request,receipt);
    if (conflict) return conflict;
    if (receipt && finalResult(receipt)) return finalResult(receipt);
    const read = async (readSignal,phase) => {
      const value = await call('read',{projectId},readSignal);
      if (typeof value?.observed !== 'boolean' || typeof value?.disabled !== 'boolean') throw new Error('浏览器未返回可核实的开关。');
      request.onBrowserObservation?.(phase,value.observed);
      return value;
    };
    const reconcile = async (clicked=receipt.clicked??(request.closeGrant ? request.knownClicked : undefined)) => {
      const {observed:actual} = await read(signal,'readback');
      const confirmedOriginal=clicked===false && word(actual)===receipt.oldValue;
      const status=actual===enabled?'verified':confirmedOriginal?'skipped':'uncertain';
      const note=status==='verified' ? (clicked===false?'浏览器确认未点击，原键独立回读已达目标。':'按原户及项目 ID 刷新回读到目标值。') :
        status==='skipped'?'浏览器确认未点击，独立回读仍为原值。':'已发出过提交许可，请按原户和项目 ID 核对平台开关及操作日志。';
      await finish(status,note,actual);
      return {status:status==='verified' && clicked===false?'unchanged':status,observed:actual,note,
        ...(typeof clicked==='boolean' && {clicked})};
    };
    if (receipt?.dispatchedAt) return reconcile();
    if (reconcileOnly || receipt?.browserPermit) {
      const note = '原键未交付浏览器提交许可，已跳过。';
      if (receipt) await finish('skipped',note);
      return {status:'skipped',note};
    }
    if (request.closeGrant && typeof whenReady!=='function') throw new Error('批次关停缺少已核实页面的一次性提交通道。');
    const state = await read(preparation,'precheck');
    const old = receipt ? receipt.oldValue === 'on' : (expected ?? state.observed);
    await authorized();
    if (!receipt) {
      if (expected === enabled && state.observed !== expected) return {status:'skipped',observed:state.observed,note:'实页状态与预期旧值不一致。'};
      receipt = (await command('prepare',['--old',word(old),'--new',word(enabled)])).receipt;
      assertReceipt(request,receipt);
      if (finalResult(receipt)) return finalResult(receipt);
      if (receipt.dispatchedAt) return reconcile();
    }
    if (state.observed !== old || state.disabled) {
      const note = state.disabled ? '目标开关已禁用。' : '目标开关的旧值已变化。';
      return finalResult((await finish('skipped',note,state.observed)).receipt);
    }
    await authorized();
    const ticket = randomUUID();
    let committed = false, delivered;
    // Production calls this only through the ready page's private socket. Local
    // adapters without a preparation stage hand the command directly to call().
    const commit = async (send,readySignal) => {
      readySignal?.throwIfAborted();
      const permit = await command('dispatch',['--observed',word(state.observed),'--browser-permit',ticket]);
      receipt = permit.receipt;
      assertReceipt(request,receipt);
      if (!permit.proceed) return;
      if (receipt.status !== 'prepared' || receipt.dispatchedAt || receipt.browserPermit !== ticket) throw new Error('原键没有可用的一次性浏览器许可。');
      await authorized();
      preparation?.throwIfAborted();
      readySignal?.throwIfAborted();
      const steady=performance.now(), now = Date.now(), deadline = Math.min(now+maxClickWindowMs,expiresAt ?? Infinity,permit.expiresAt??Infinity);
      if (!Number.isSafeInteger(deadline) || now >= deadline || ledger.commit(request,ticket)!==true) throw new Error('浏览器提交前原键许可已失效。');
      committed = true;
      const registered=remainingGrant(deadline,now,steady);
      if (!registered) throw new Error('账本消费完成时提交许可已过期。');
      delivered = request.onBrowserCommit?.(registered.expiresAt,registered.validForMs);
      const granted=remainingGrant(registered.expiresAt,registered.wall,registered.steady);
      if (!granted || readySignal?.aborted || preparation?.aborted || request.closeGrant && typeof delivered!=='function') {
        throw new Error('批次许可未登记在途、已撤回或到期，未交付点击。');
      }
      send(granted.expiresAt,granted.validForMs);
    };
    const fields = {projectId,expected:old};
    let effect;
    if (whenReady) effect = await whenReady(fields,commit);
    else {
      let pending;
      await commit((deadline,validForMs) => { pending = call('click',{...fields,expiresAt:deadline,validForMs},signal); },preparation);
      effect = pending ? await pending : {clicked:false};
    }
    if (!committed) {
      if (receipt.dispatchedAt) return reconcile();
      if (finalResult(receipt)) return finalResult(receipt);
      const note = '提交前旧值、页面或许可已变化，原键未交付点击。';
      return finalResult((await finish('skipped',note,effect?.observed)).receipt);
    }
    if (typeof effect?.clicked !== 'boolean') throw new Error('目标开关的提交结果不明。');
    if (source==='auto') {
      try {
        await ledger.acknowledgeAuto?.(request,effect.clicked);
      } finally {
        delivered?.(effect.clicked);
      }
      return reconcile(effect.clicked);
    }
    delivered?.(effect.clicked);
    if (request.closeGrant) ({receipt}=await ledger.acknowledge(effect.clicked));
    if (!effect.clicked) {
      const {observed:actual} = await read(signal,'readback');
      const same = actual === enabled;
      const note = same ? '页面未点击，刷新后已是目标值。' : '页面未点击，刷新后仍为原值。';
      await finish(same ? 'verified' : 'skipped',note,actual);
      return {status:same ? 'unchanged' : 'skipped',observed:actual,note,...(request.closeGrant && {clicked:false})};
    }
    return reconcile();
  };
  try {
    // Settle under the same account lease as the browser. A competing caller
    // that failed to acquire the lease may inspect but cannot retire a receipt.
    return await useAccount(request,(...args) => run(...args).catch(error => settleError(error,true)));
  } catch (error) {
    return settleError(error,false);
  }
}

function boundedCloseRequest(request) {
  const g=request.closeGrant;
  if (!g || !id(g.closeId) || !Number.isSafeInteger(g.revision) || g.revision<1 ||
      !Number.isSafeInteger(g.inventoryRevision) || g.inventoryRevision<1 ||
      (request.shutdownId!=null && request.shutdownId!==g.closeId) ||
      (!request.reconcileOnly && request.revision!=null && request.revision!==g.revision) ||
      !numeric(g.accountId) || g.accountId!==request.accountId || !Array.isArray(g.projectIds) || g.projectIds.length>5000 ||
      !g.projectIds.every(numeric) || new Set(g.projectIds).size!==g.projectIds.length || !g.projectIds.includes(request.projectId) ||
      !Number.isSafeInteger(g.expiresAt) || g.expiresAt<=0 || request.enabled!==false ||
      (!request.reconcileOnly && typeof request.onBrowserCommit!=='function')) throw new Error('缺少与本户项目和版本一致的独立关停批次授权。');
  return {...request,revision:g.revision,closeGrant:structuredClone(g),expiresAt:Math.min(g.expiresAt,request.expiresAt??g.expiresAt)};
}

// The existing switch workflow retains the page-ready interlock and independent
// readback. Only its receipt operations differ for separately authorized plan closes.
function closeReceipts(request,book) {
  let q=book.closeRequest(request,request.expected??null);
  return {
    inspect:async()=> {
      let r=await book.inspectManaged(q);
      if (r && ['off','on'].includes(r.oldValue)) q=book.closeRequest(request,r.oldValue==='on');
      if (request.reconcileOnly && r?.dispatchedAt && r.clicked==null && typeof request.knownClicked==='boolean') {
        // The original dashboard acknowledged this particular grant before the
        // ledger recorded the click. Persist that fact even if the next read fails.
        const status=['verified','skipped'].includes(r.status)?r.status:'uncertain',actual=observed(r);
        ({receipt:r}=await book.finishManaged(q,{status,clicked:request.knownClicked,note:r.note || '公司库已记录原键点击回执，等待独立回读。',
          ...(typeof actual==='boolean' && {observed:actual})}));
        if (r?.clicked!==request.knownClicked) throw new Error('原键账本未能保存已登记的点击回执。');
      }
      return r;
    },
    command:async(_req,cmd,args)=>{
      const values=new Map();
      for (let i=0;i<args.length;i+=2) values.set(args[i],args[i+1]);
      if (cmd==='prepare') {
        q=book.closeRequest(request,values.get('--old')==='on');
        return book.prepareManaged(q);
      }
      if (cmd==='dispatch') return book.reserveManaged(q,values.get('--observed')==='on',values.get('--browser-permit'));
      if (cmd==='finish') return book.finishManaged(q,{status:values.get('--status'),note:values.get('--note'),
        ...(values.has('--observed') && {observed:values.get('--observed')==='on'})});
      throw new Error('未知的关停账本操作。');
    },
    acknowledge:clicked=>book.finishManaged(q,{status:'uncertain',clicked,note:clicked?'浏览器已报告点击，等待独立关停回读。':'浏览器确认未点击，等待独立关停回读。'}),
    commit:(_req,ticket)=>book.consumeManaged(q,ticket)
  };
}

export async function draftManagedAction(request,{useAccount=withAccount}={}) {
  return draftAction(request,useAccount);
}
export async function executeManagedAction(request,{ledger=managedLedger,useAccount=withAccount}={}) {
  return executeAction(request,{ledger,useAccount,maxWindow:maxClickWindowMs});
}
