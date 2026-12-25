import {adSwitchIdField,checkedAdSwitches} from '../observation/ad-switches.mjs';
import {basicReportTopics} from '../observation/api-daily.mjs';
import {adActivityFreshnessMs} from './ad-activity.mjs';
import {availabilityListLimit,validAvailabilityCursor} from './ad-availability-page.mjs';
import {scheduledCapturePolicy,scheduledOwnershipSql,usesSavedAdProbe} from './activity-windows.mjs';

const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const dayMs=86_400_000;
const editions=['standard','marketing'];
const apiId=id=>typeof id==='string' && /^[1-9]\d{0,19}$/u.test(id);
const browserId=id=>typeof id==='string' && /^\d{1,180}$/u.test(id);
const fresh=(time,at,now)=>Number.isSafeInteger(time) && time>=at && time<=now && now-time<adActivityFreshnessMs;
const authError=error=>error?.fatalAuth || [401,403].includes(error?.status);
const reason={enabled:'已核实有广告开启',disabled:'两版广告管理列表均已核实，无开启广告',unknown:'广告开关或列表覆盖范围待核，等待复查'};

// A navigation cursor is private scheduler state. Page fingerprints identify
// where to resume, while the current read must still prove every ad switch.
function updatedCursors(previous,updates,accountId,from,until) {
  const result={...previous};
  for (const edition of editions) {
    if (!updates || !Object.hasOwn(updates,edition)) continue;
    const cursor=updates[edition];
    if (cursor===null) delete result[edition];
    else if (cursor?.at>=from && validAvailabilityCursor(cursor,{accountId,edition,statDate:day.format(until)},until)) {
      const {statDate,at,page,total,size,sortKey,previousIdsKey}=cursor;
      result[edition]={accountId,edition,statDate,at,page,total,size,sortKey,previousIdsKey};
    }
  }
  return result;
}

function browserReceipt(raw,accountId,at,now,company) {
  const completedAt=raw?.completedAt??now;
  if (!fresh(completedAt,at,now) || raw?.readAt>completedAt || raw?.source!=='oceanengine-browser' || raw.accountId!==accountId || (raw.company!==undefined && raw.company!==company) ||
      (raw.advertiserId!==undefined && raw.advertiserId!==accountId) || !fresh(raw.readAt,at,now) ||
      raw.statDate!==day.format(at) || raw.statDate!==day.format(now) || !Object.hasOwn(reason,raw.status) ||
      (raw.status==='enabled' && (!editions.includes(raw.edition) || !browserId(raw.id))) ||
      (raw.status==='disabled' && raw.complete!==true)) return null;
  const receipt={source:raw.source,accountId,status:raw.status,readAt:raw.readAt,reason:reason[raw.status],
    ...(raw.status==='enabled' && {edition:raw.edition,id:raw.id})};
  const rows=raw.managedCandidates;
  if (Array.isArray(rows) && rows.length<=availabilityListLimit && fresh(raw.managedReadAt,at,now) && raw.managedReadAt<=completedAt &&
      rows.every(row=>browserId(row?.id) && typeof row.enabled==='boolean' && (row.edition===undefined || row.edition==='standard') &&
        (row.accountId===undefined || row.accountId===accountId)) && new Set(rows.map(row=>row.id)).size===rows.length) {
    if (receipt.status==='disabled' && rows.some(row=>row.enabled)) return null;
    receipt.managedReadAt=raw.managedReadAt;
    receipt.managedCandidates=rows.filter(row=>row.id.length<=64).map(({id,name,enabled})=>({id,name:typeof name==='string' && name.trim()?name.slice(0,180):id,enabled}));
  }
  return receipt;
}

function closedInventory(raw,browser,company,startedAt) {
  if (browser.status!=='disabled' || !company || !Array.isArray(raw.managedCandidates) ||
      editions.some(edition=>raw.cursors?.[edition]!=null)) return null;
  const projectCount=raw.managedCandidates.length;
  // Both editions were read in this round. An empty verified project list has
  // no candidate row in storage, and a list filtered at validation is incomplete.
  if (projectCount!==(browser.managedCandidates?.length??0) ||
      !projectCount && raw.managedReadAt!=null && browser.managedReadAt===undefined) return null;
  return {company,startedAt,statDate:raw.statDate,projectCount,projectsReadAt:projectCount?browser.managedReadAt:null};
}

// A reported ad's current switch can prove a positive when the browser is
// unavailable. Even a complete report has no evidence about unreported ads.
async function reportedSwitch(reports,accountId,edition,page,at,signal,exclude) {
  const date=day.format(at);
  const query={advertiserId:accountId,edition,startDate:date,endDate:date,level:'ad',page};
  const data=await reports.readReportDetails(query,{signal});
  if (data?.source!=='oceanengine-api' || data.advertiserId!==accountId ||
      (data.edition!==undefined && data.edition!==edition) || data.startDate!==date || data.endDate!==date ||
      data.level!=='ad' || data.page!==page || data.pageSize!==20 || !Number.isSafeInteger(data.total) || data.total<0 ||
      data.dataTopic!==basicReportTopics[edition] || data.idField!==adSwitchIdField(edition) ||
      !Array.isArray(data.rows) || data.rows.length>20) return {nextPage:1};
  const ids=data.rows.map(row=>row?.id);
  if (!ids.length || !ids.every(apiId) || new Set(ids).size!==ids.length) return {nextPage:1};
  const wanted={advertiserId:accountId,edition,ids};
  const checked=checkedAdSwitches(await reports.readAdSwitches(wanted,{signal}),wanted);
  const id=checked.rows.find(row=>row.enabled && row.id!==exclude)?.id;
  return {id,edition,nextPage:id?page:page*20<data.total && page<1000?page+1:1};
}

function previousEnabled(previous,accountId,cursorAfter,at) {
  if (previous?.accountId!==accountId || !['oceanengine-browser','oceanengine-api'].includes(previous.source)) return null;
  const last=previous.status==='enabled'?{edition:previous.edition,id:previous.id,readAt:previous.readAt,
    page:previous.enabledPage}:previous.lastEnabled;
  if (!last || !editions.includes(last.edition) || !browserId(last.id) || !Number.isSafeInteger(last.readAt) ||
      last.readAt<=cursorAfter || last.readAt>at || day.format(last.readAt)!==day.format(at)) return null;
  return {edition:last.edition,id:last.id,readAt:last.readAt,
    ...(Number.isSafeInteger(last.page) && last.page>0 && {page:last.page})};
}

export async function readAccountAvailability({reports,readBrowser,company,accountId,previous,cursorAfter=-1,at,clock,signal}) {
  let cursors=updatedCursors({},previous?.browserCursors,accountId,cursorAfter+1,at);
  let browser,last=previousEnabled(previous,accountId,cursorAfter,at),closed;
  if (readBrowser) {
    // Leave time for the API fallback and the report round if a browser hangs.
    const browserSignal=AbortSignal.any([signal,AbortSignal.timeout(60_000)]);
    try {
      const raw=await readBrowser({accountId,timeZone:'Asia/Shanghai',cursors:structuredClone(cursors),...(last && {previousEnabled:{...last}}),signal:browserSignal});
      browserSignal.throwIfAborted();
      browser=browserReceipt(raw,accountId,at,clock(),company);
      if (browser) {
        const resumed=Object.keys(cursors).length>0;
        cursors=updatedCursors(cursors,raw.cursors,accountId,at,raw.completedAt??clock());
        if (browser.status==='disabled' && (resumed || Object.keys(cursors).length)) {
          browser={...browser,status:'unknown',reason:reason.unknown};
        }
        if (browser.status==='enabled' && Number.isSafeInteger(raw.enabledPage) && raw.enabledPage>0) browser.enabledPage=raw.enabledPage;
        if (browser.status!=='unknown') {
          const inventory=closedInventory(raw,browser,company,at);
          return {...browser,...(inventory && {closedInventory:inventory}),browserCursors:cursors};
        }
        const observed=raw.previousEnabledObservation;
        if (last && observed?.edition===last.edition && observed.id===last.id && typeof observed.enabled==='boolean' &&
            fresh(observed.readAt,at,raw.completedAt??clock()) && observed.readAt<=clock()) {
          if (observed.enabled) return {...browser,edition:last.edition,id:last.id,readAt:observed.readAt,status:'enabled',
            reason:reason.enabled,browserCursors:cursors,...(Number.isSafeInteger(observed.page) && observed.page>0 && {enabledPage:observed.page})};
          closed=last;
          last=null;
        } else if (last?.edition==='standard' && browser.managedCandidates?.some(row=>row.id===last.id && !row.enabled)) {
          closed=last;
          last=null;
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      if (authError(error)) throw error;
    }
  }
  // A partial browser sweep may have moved past the last open ad. Its ID
  // can be checked directly even when a zero-spend ad has no report row.
  if (browser && last && apiId(last.id)) {
    const query={advertiserId:accountId,edition:last.edition,ids:[last.id]};
    try {
      const checked=checkedAdSwitches(await reports.readAdSwitches(query,{signal}),query);
      signal.throwIfAborted();
      const readAt=clock(),state=checked.rows[0]?.enabled;
      if (state===true && fresh(at,at,readAt) && day.format(readAt)===day.format(at)) {
        return {...browser,source:'oceanengine-api',edition:last.edition,id:last.id,readAt,
          status:'enabled',reason:reason.enabled,browserCursors:cursors};
      }
      if (state===false) {closed=last;last=null;}
    } catch (error) {
      signal.throwIfAborted();
      if (authError(error)) throw error;
    }
  }
  const results=await Promise.allSettled(editions.map(async edition=>{
    try {
      const check=await reportedSwitch(reports,accountId,edition,previous?.nextPages?.[edition]??1,at,signal,closed?.edition===edition?closed.id:null);
      return {...check,edition,readAt:clock()};
    } catch (error) {
      signal.throwIfAborted();
      if (authError(error)) throw error;
      return {edition,nextPage:error?.status===400?1:previous?.nextPages?.[edition]??1};
    }
  }));
  signal.throwIfAborted();
  const failed=results.find(result=>result.status==='rejected');
  if (failed) throw failed.reason;
  const now=clock(),checks=results.map(result=>result.value);
  const enabled=checks.find(c=>c.id && fresh(c.readAt,at,now) && fresh(at,at,now) && day.format(at)===day.format(now));
  return {...browser,source:enabled?'oceanengine-api':browser?.source??'oceanengine-api',accountId,status:enabled?'enabled':'unknown',
    readAt:enabled?.readAt??browser?.readAt??null,reason:enabled?reason.enabled:reason.unknown,...(enabled && {edition:enabled.edition,id:enabled.id}),
    ...(!enabled && last && {lastEnabled:last}),browserCursors:cursors,nextPages:Object.fromEntries(checks.map(c=>[c.edition,c.nextPage]))};
}

export function ensureAdAvailability(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS plan_ad_checks (
    slot_id INTEGER PRIMARY KEY REFERENCES plan_account_slots(slot_id) ON DELETE CASCADE,
    auth_generation INTEGER NOT NULL, checked_at INTEGER NOT NULL, observation TEXT NOT NULL CHECK(json_valid(observation))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS plan_recent_enabled_ads ON plan_ad_checks(checked_at)
    WHERE json_extract(observation,'$.status')='enabled';
  CREATE TABLE IF NOT EXISTS plan_ad_candidates (
    slot_id INTEGER PRIMARY KEY REFERENCES plan_ad_checks(slot_id) ON DELETE CASCADE,
    auth_generation INTEGER NOT NULL,read_at INTEGER NOT NULL,candidates TEXT NOT NULL CHECK(json_valid(candidates))
  ) STRICT`);
}

function currentReceipt(slot,now) {
  if (slot?.auth_state!=null || slot?.auth_generation==null || slot.auth_generation!==(slot.generation??0) ||
      slot.check_generation!==slot.auth_generation || slot.checked_at<=(slot.auth_after??-1) ||
      !fresh(slot.checked_at,slot.capture_from,now) || now>=slot.ends_at || day.format(slot.checked_at)!==day.format(now)) return null;
  return JSON.parse(slot.ad_check);
}

export function availabilityView(slot,now) {
  const receipt=currentReceipt(slot,now);
  if (!receipt) return {source:null,accountId:slot?.account_id,status:'unknown',readAt:null,reason:'等待核实本户当前广告开关'};
  const {nextPages,browserCursors,lastEnabled,enabledPage,managedReadAt,managedCandidates,closedInventory,...result}=receipt;
  return result;
}

const openingReaders=new WeakMap();
function openingSlots(db,plan,accountId,now) {
  if (!openingReaders.has(db)) {
    // Read the check and its candidate list in one snapshot, decoding a full
    // project list only when this request selects that account.
    openingReaders.set(db,db.prepare(`SELECT s.account_id,s.ends_at,j.attempted_at,j.auth_generation,j.auth_state,
      max(coalesce(j.auth_after,-1),coalesce(g.revoked_at,-1)) AS auth_after,g.generation,
      json_extract(p.config,'$.captureFrom') AS capture_from,c.auth_generation AS check_generation,c.checked_at,c.observation AS ad_check,
      l.read_at AS list_at,${scheduledOwnershipSql('s','p',':now')} AS owns_scope,
      CASE WHEN s.account_id=:accountId THEN l.candidates END AS candidate_rows
      FROM plan_account_slots s JOIN delivery_plans p ON p.id=s.plan_id JOIN workspace_owner w ON w.id=1
      LEFT JOIN plan_capture_jobs j USING(plan_id,account_id)
      LEFT JOIN plan_capture_revocations g ON g.account_id=s.account_id
      LEFT JOIN plan_ad_checks c ON c.slot_id=s.slot_id
      LEFT JOIN plan_ad_candidates l ON l.slot_id=c.slot_id AND l.auth_generation=c.auth_generation
      WHERE s.plan_id=:id AND w.company=:company AND coalesce(json_extract(p.config,'$.revision'),1)=:revision
        AND json_extract(p.config,'$.capturePolicy') IN ('enabledAds','${scheduledCapturePolicy}') AND coalesce(json_extract(p.config,'$.autoCollect'),1)=1
        AND json_extract(p.config,'$.deletedAt') IS NULL`));
  }
  return new Map(openingReaders.get(db).all({id:plan.id,company:plan.company,revision:plan.revision,accountId,now})
    .map(row=>[row.account_id,row]));
}

export function readOpeningAvailability(db,plan,now,selectedAccount=null) {
  const canRead=usesSavedAdProbe(plan.capturePolicy) && plan.autoCollect && plan.company && Number.isSafeInteger(plan.captureFrom);
  const slots=canRead?openingSlots(db,plan,selectedAccount,now):new Map(),statDate=day.format(now);
  const dayEndsAt=Date.parse(statDate+'T00:00:00+08:00')+dayMs;
  return plan.accountIds.map(accountId=>{
    const unknown=(reason,readAt=null)=>({accountId,status:'unknown',readAt,expiresAt:null,projectCount:null,reason});
    if (!canRead) return unknown('本排期没有两版全状态开关采集记录');
    const slot=slots.get(accountId);
    if (!slot || slot.auth_generation==null || slot.auth_state!=null || slot.auth_generation!==(slot.generation??0)) {
      return unknown('本户采集授权待核或已撤回');
    }
    if (now>=slot.ends_at) return unknown('排期已结束，当前开关未核实');
    if (!slot.owns_scope) return unknown('同户时段存在其他排期，当前盘点归属待核');
    const receipt=currentReceipt(slot,now);
    if (!receipt || receipt.accountId!==accountId || receipt.readAt!==slot.checked_at ||
        slot.attempted_at>slot.checked_at) return unknown('等待本户新的有效开关读数');
    const expiresAt=from=>Math.min(from+adActivityFreshnessMs,slot.ends_at,dayEndsAt);
    if (receipt.status==='enabled' && ['oceanengine-browser','oceanengine-api'].includes(receipt.source) &&
        editions.includes(receipt.edition) && browserId(receipt.id)) {
      return {accountId,status:'enabled',readAt:receipt.readAt,expiresAt:expiresAt(receipt.readAt),projectCount:null,reason:'本户已有广告开启'};
    }
    const proof=receipt.closedInventory;
    if (receipt.source!=='oceanengine-browser' || receipt.status!=='disabled' || proof?.company!==plan.company ||
        proof.statDate!==statDate || proof.startedAt!==slot.attempted_at || !Number.isSafeInteger(slot.capture_from) ||
        !fresh(proof.startedAt,Math.max(slot.capture_from,slot.auth_after+1),now) || proof.startedAt>receipt.readAt ||
        !Number.isSafeInteger(proof.projectCount) || proof.projectCount<0 || proof.projectCount>availabilityListLimit ||
        (proof.projectCount===0 ? proof.projectsReadAt!==null || slot.list_at!==null :
          !fresh(proof.projectsReadAt,proof.startedAt,receipt.readAt) || proof.projectsReadAt!==slot.list_at)) {
      return unknown('本户两版开关或完整项目清单待核',receipt.readAt);
    }
    const view={accountId,status:'disabled',readAt:receipt.readAt,projectCount:proof.projectCount,
      expiresAt:expiresAt(proof.startedAt),reason:'本户两版广告均已核实为关闭'};
    if (accountId===selectedAccount) {
      const rows=proof.projectCount?JSON.parse(slot.candidate_rows):[];
      if (!Array.isArray(rows) || rows.length!==proof.projectCount ||
          rows.some(row=>!browserId(row?.id) || row.id.length>64 || row.enabled!==false ||
            typeof row.name!=='string' || row.name.length>180) || new Set(rows.map(row=>row.id)).size!==rows.length) {
        return unknown('本户智擎项目清单无法与开关读数核对',receipt.readAt);
      }
      view.projects=rows.map(({id,name})=>({id,name}));
    }
    return view;
  });
}
