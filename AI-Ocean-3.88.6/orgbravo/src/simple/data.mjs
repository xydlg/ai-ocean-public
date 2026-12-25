import {captureApiSample} from '../dashboard/api-sample.mjs';
import {createCompanyReportClients} from '../dashboard/classified-report-clients.mjs';
import {companies} from '../dashboard/company-accounts.mjs';
import {isId} from '../dashboard/managed-action-policy.mjs';
import {summarize} from '../dashboard/observations.mjs';
import {captureLiveSessionEvidence} from './live-session.mjs';
import {browserEditionView,collectionHealth,materialRule} from './collection-health.mjs';
import {rawStandard} from './switch-observation.mjs';

const timeZone='Asia/Shanghai';
const calendar=new Intl.DateTimeFormat('sv-SE',{timeZone});
const editions={marketing:'legacy',standard:'zhiqing'};
const browserMetrics={includePayments:false,includeMaterialPayments:true,allowApproximateMaterials:true};

function selectMaterials(group) {
  const notes = new Set(group.collectionNotes);
  const projects = group.projects.map(project => {
    if (['live_only','unverified'].includes(project.materialCoverage)) return project;
    const rows = project.materials;
    const missing = rows.filter(row => row.paid == null);
    if (missing.length) notes.add(`${project.name || project.id} · ${missing.length} 条素材缺少平台付费次数`);
    const materials = rows.filter(row => row.spendFen > materialRule.minSpendExclusiveFen ||
      row.paid >= materialRule.minPaidCount);
    return {...project, materials, materialSelection:{...materialRule,scannedCount:rows.length,selectedCount:materials.length}};
  });
  return browserEditionView({...group,projects,collectionNotes:[...notes]});
}
function reason(error) {
  const message=String(error?.message || '未能取得平台数据')
    .replace(/^JavaScript evaluation failed at line \d+, column \d+:\s*(?:Error:\s*)?/u,'')
    .split(/\r?\n\s+at |; expression: function /u,1)[0];
  if (message.includes('the Page is still unresponsive, even after Page.stopLoading')) return '只读页面未响应，本轮未取得该版数据。';
  if (/page\.goto timed out/iu.test(message)) return '投放管理页加载超时，本轮未能核实列表。';
  return message.slice(0,360);
}
const denied=()=>Object.assign(new Error('当前企业的授权目录无法核实该广告账户的归属'),{status:403,fatalAuth:true});

export function createDataSources({clients=createCompanyReportClients(),platform,clock=Date.now,
  liveSessionFile=process.env.AI_OCEAN_101_LIVE_SESSION_FILE}={}) {
  const stop=new AbortController();
  const active=signal=>signal?AbortSignal.any([stop.signal,signal]):stop.signal;

  function clientFor({company,accountId}) {
    if (!companies.includes(company) || !isId(accountId)) {
      throw Object.assign(new Error('请选择企业和完整的数字广告户号'),{status:400});
    }
    if (!clients[company]) throw new Error('企业报表接口尚未配置');
    return clients[company];
  }

  async function accessAllowed(client,accountId,signal) {
    signal.throwIfAborted();
    const allowed=await client.checkSharedAccounts([accountId],{signal});
    signal.throwIfAborted();
    return allowed===true;
  }
  const checkAccess=async ({company,accountId,signal})=>accessAllowed(clientFor({company,accountId}),accountId,active(signal));

  async function requireAccess(client,accountId,signal,startedAt) {
    if (!await accessAllowed(client,accountId,signal)) throw denied();
    if (startedAt === undefined) return;
    const latest=client.knownSharedAccountScope?.([accountId]);
    if (latest?.blocked || latest?.restoredAt?.get(accountId)>startedAt) throw denied();
  }

  async function listAccounts({includeAuthorization=false}={}) {
    stop.signal.throwIfAborted();
    const results=await Promise.allSettled(companies.map(async company=>clients[company].listReportAccounts({signal:stop.signal})));
    stop.signal.throwIfAborted();
    const accounts=[],errors={},listed=new Map(),authoritativeCompanies=[],conflictingAccountIds=[];
    for (const [i,result] of results.entries()) {
      const company=companies[i];
      if (result.status==='rejected') { errors[company]=reason(result.reason);continue; }
      authoritativeCompanies.push(company);
      for (const {advertiserId:accountId,name} of result.value.advertisers) {
        if (!listed.has(accountId)) listed.set(accountId,[]);
        listed.get(accountId).push({company,accountId,name:name || accountId});
      }
    }
    for (const matches of listed.values()) {
      if (matches.length===1) accounts.push(matches[0]);
      else {
        conflictingAccountIds.push(matches[0].accountId);
        for (const {company} of matches) errors[company]='部分户号的企业归属重复，已从可选账户中移除';
      }
    }
    return {accounts,errors,...(includeAuthorization && {authoritativeCompanies,conflictingAccountIds})};
  }

  async function captureApi({company,accountId,signal}) {
    signal=active(signal);
    const client=clientFor({company,accountId});
    await requireAccess(client,accountId,signal);
    const startedAt=clock();
    const frame=await captureApiSample(client,{accountId,reportEdition:'both'},startedAt,signal,{clock,fullReport:true,skipZhiqingMaterials:true});
    await requireAccess(client,accountId,signal,startedAt);
    for (const group of Object.values(frame.editionReports)) {
      if (group.status!=='error' && Object.values(group.apiReports).some(report=>!report.complete)) group.status='partial';
    }
    const result={...frame,accountId,company,completedAt:clock()};
    result.collectionStatus=collectionHealth(result).status;
    return result;
  }

  async function captureBrowser({company,accountId,anchorId,anchorName,signal,recoverMissingSpace=true,openingOnly=false,
    sessionManaged=false,includeFunnel=false,onSmartRead}) {
    signal=active(signal);
    const client=clientFor({company,accountId});
    // A standalone report collector never needs the Mac browser runtime or its assets.
    let reader = platform;
    if (!reader && anchorId) {
      const {captureRoomInventory, captureRoomEdition, captureRoomRound} = await import('./room-browser-read.mjs');
      reader = {captureInventory: captureRoomInventory, capture: captureRoomEdition, captureRoomRound};
    }
    reader ??= await import('../dashboard/platform.mjs');
    const startedAt=clock(),statDate=calendar.format(startedAt);
    const browserScope={company,accountId,signal,...(anchorId && {anchorId}),...(anchorName!==undefined && {anchor:anchorName})};
    const receipts=sessionManaged && !anchorId ? await import('./browser-workspaces.mjs') : null;
    const workspace=(role)=>receipts ? {workspaceReceiptPath:receipts.browserWorkspaceReceiptPath({company,accountId,role})} : {};
    const verify=async()=>{
      await requireAccess(client,accountId,signal,startedAt);
      if (calendar.format(clock())!==statDate) throw new Error('采集跨越北京时间自然日，请按新日期重读');
    };

    const fullRead={timeZone,...browserMetrics,fullData:true,positiveSpendOnly:true,includeFunnel:includeFunnel===true};
    const settle=async read=>{
      try { return {status:'fulfilled',value:await read()}; }
      catch (reason) { return {status:'rejected',reason}; }
    };
    let inventory,smartRaw;
    const browserEditions={};

    function acceptInventory(result) {
      signal.throwIfAborted();
      if (result.status==='fulfilled') {
        const raw=result.value;
        if (raw?.accountId===accountId && raw.statDate===statDate && (raw.company==null || raw.company===company)) {
          inventory=raw;
          return;
        }
      }
      const issue=result.status==='rejected'?reason(result.reason):'定向溢价任务盘点回执与所选账户或统计日不符';
      inventory={complete:false,projects:[],error:issue};
    }

    function acceptEdition(key,result) {
      signal.throwIfAborted();
      try {
        if (result.status==='rejected') throw result.reason;
        const raw=result.value;
        if (raw?.fullData!==true || raw.spendFilterMinFen!==10) throw new Error('浏览器尚未核实消耗 ≥ 0.10 元的列表范围');
        // The other page can finish much later. Keep the time of this page's receipt.
        const now=clock(), received=Date.parse(raw.capturedAt);
        const capturedAt=received>=startedAt && received<=now ? received : now;
        const group=summarize(raw,{accountId,timeZone,...browserMetrics},capturedAt,editions[key]);
        if (group.statDate!==statDate || raw.company!=null && raw.company!==company) throw new Error('本轮浏览器数据的统计日或企业不符');
        const status=group.status ?? (group.projectCount?'ok':'empty');
        browserEditions[key]=selectMaterials(browserEditionView({...group,status,capturedAt}));
        if (key==='standard') smartRaw=raw;
      } catch (error) {
        browserEditions[key]={status:'error',error:reason(error),capturedAt:null,projects:[],projectCount:null};
      }
    }

    async function publishSmart() {
      if (anchorId && onSmartRead && smartRaw) {
        await verify();
        await onSmartRead({source:'oceanengine-browser',accountId,company,statDate,sampledAt:startedAt,completedAt:clock(),
          browserEditions:{standard:browserEditions.standard},inventory,pendingEdition:'marketing'});
      }
    }

    await verify();
    if (anchorId && !openingOnly && reader.captureRoomRound) {
      const smartReady=async result=>{
        acceptInventory(result.inventory);
        acceptEdition('standard',result.smart);
        await publishSmart();
      };
      const result=await reader.captureRoomRound({...browserScope,...fullRead,statDate,readPartialDetails:true},
        {beforeSmart:verify,onSmartRead:smartReady});
      // A failure during room initialization can return all three errors without a preview.
      if (!browserEditions.standard) await smartReady(result);
      acceptEdition('marketing',result.legacy);
    } else {
      acceptInventory(await settle(()=>reader.captureInventory({...browserScope,...workspace('inventory'),statDate,
        ...(openingOnly?{openingOnly:true}:{readPartialDetails:true})})));
      const steps=Object.entries(editions);
      if (anchorId && onSmartRead) steps.reverse();
      for (const [key,browserEdition] of openingOnly ? [] : steps) {
        await verify();
        acceptEdition(key,await settle(()=>reader.capture({...browserScope,...workspace(browserEdition),browserEdition,...fullRead,
          ...(browserEdition==='zhiqing' && anchorName===undefined && {anchor:'投放 '+accountId}),
          ...(browserEdition==='zhiqing' && recoverMissingSpace===true && {recoverMissingSpace:true})})));
        if (key==='standard') await publishSmart();
      }
    }
    await verify();
    const frame={source:'oceanengine-browser',accountId,company,statDate,sampledAt:startedAt,browserEditions,inventory};
    frame.collectionStatus=collectionHealth(frame).status;
    if (liveSessionFile) {
      await captureLiveSessionEvidence(frame,liveSessionFile);
      await verify();
    }
    frame.completedAt=clock();
    // The ledger consumes the platform receipt inside this process. Browser
    // space metadata is deliberately excluded from HTTP and disk snapshots.
    if (smartRaw) Object.defineProperty(frame,rawStandard,{value:smartRaw});
    return frame;
  }

  async function releaseBrowser(input) {
    if (input.anchorId && input.releaseRoom !== false) {
      const {releaseRoomBrowser}=await import('./room-browser-space.mjs');
      await releaseRoomBrowser(input, {canRelease: input.canReleaseRoom});
    }
    if (input.releaseLegacy !== false && (!input.canReleaseLegacy || input.canReleaseLegacy())) {
      const {releaseBrowserWorkspaces}=await import('./browser-workspaces.mjs');
      await releaseBrowserWorkspaces(input);
    }
  }

  return {listAccounts,checkAccess,captureApi,captureBrowser,releaseBrowser,close(){
    stop.abort();
    clients.directory?.close();
  }};
}
