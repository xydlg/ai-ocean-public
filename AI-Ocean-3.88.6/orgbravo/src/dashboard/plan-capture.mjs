import {transaction} from '../runtime/store.mjs';
import {captureApiSample} from './api-sample.mjs';
import {summaryOnly} from './observations.mjs';
import {captureDeltaStore,captureManagedWindow,latestDailyReports,readEditionMetrics,scopedCaptureSummary} from './capture-deltas.mjs';
import {accountCaptureObservation} from './plan-evidence.mjs';
import {activityWindows,scheduledCapturePolicy,scheduledOwnershipSql,usesSavedAdProbe} from './activity-windows.mjs';
import {adActivityFreshnessMs,readAdActivity} from './ad-activity.mjs';
import {availabilityView,readAccountAvailability} from './ad-availability.mjs';
import {scheduledInventory} from './scheduled-inventory.mjs';
import {accountReportReader,recordAccountReport} from './managed-fusion.mjs';

const interval=60_000;
const batchSize=8;
const wallLimit=60;
const reportDay=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const forbidden=error=>error?.fatalAuth===true || [401,403].includes(error?.status);

// One scheduler per company database, protected by openDashboard's worker lock.
// It only receives the company report client and an account membership check.
export function planCapture(db,client,checkAccounts,clock=Date.now,{captureInventory,readAdAvailability}={}) {
  const shutdown=new AbortController();
  const recordDeltas=captureDeltaStore(db);
  const windows=activityWindows(db);
  const canProbe=typeof client?.readAdSwitches==='function';
  const company=db.prepare('SELECT company FROM workspace_owner WHERE id=1').get()?.company;
  const limit=db.prepare('SELECT next_at FROM plan_capture_limits WHERE scope=?');
  const reserve=db.prepare(`INSERT INTO plan_capture_limits(scope,next_at) VALUES(?,?)
    ON CONFLICT(scope) DO UPDATE SET next_at=max(next_at,excluded.next_at)`);
  const retries=db.prepare('SELECT edition,level,failures,next_at FROM plan_capture_dimension_retries WHERE account_id=?');
  const defer=db.prepare(`INSERT INTO plan_capture_dimension_retries(account_id,edition,level,failures,next_at) VALUES(?,?,?,?,?)
    ON CONFLICT(account_id,edition,level) DO UPDATE SET failures=excluded.failures,next_at=excluded.next_at`);
  const recovered=db.prepare('DELETE FROM plan_capture_dimension_retries WHERE account_id=? AND edition=? AND level=?');
  const clearRetries=db.prepare('DELETE FROM plan_capture_dimension_retries WHERE account_id=?');
  // A single account marker isolates all earlier jobs, including archived
  // ones. Their original summaries, detail evidence and checkpoints stay intact.
  const revoke=db.prepare(`INSERT INTO plan_capture_revocations(account_id,generation,revoked_at) VALUES(?,1,?)
    ON CONFLICT(account_id) DO UPDATE SET generation=generation+1,revoked_at=max(revoked_at,excluded.revoked_at)`);
  const stopRevoked=db.prepare(`UPDATE plan_capture_jobs SET status='forbidden',next_at=NULL
    WHERE account_id=? AND next_at=? AND attempted_at=? AND status='reading'`);
  const currentGrant=`j.auth_generation=coalesce((SELECT generation FROM plan_capture_revocations WHERE account_id=j.account_id),0)
    AND EXISTS (SELECT 1 FROM plan_account_slots slot JOIN delivery_plans p ON p.id=slot.plan_id
      WHERE slot.plan_id=j.plan_id AND slot.account_id=j.account_id AND coalesce(json_extract(p.config,'$.autoCollect'),1)=1)`;
  const assigned=scheduledOwnershipSql('s','p',':now');
  const directoryJoin='LEFT JOIN plan_directory_gaps d ON d.slot_id=s.slot_id';
  const directoryFields=`coalesce(d.generation,0) AS directory_generation,coalesce(d.missing,0) AS directory_missing,
    coalesce(d.changed_at,-1) AS directory_after`;
  const authorizationCutoff=`max(coalesce(j.auth_after,-1),coalesce(g.revoked_at,-1),coalesce(d.changed_at,-1))`;
  const directoryState=db.prepare(`SELECT ${directoryFields} FROM plan_directory_gaps d WHERE slot_id=?`);
  const suspend=db.prepare(`UPDATE plan_capture_jobs SET auth_state='unverified',auth_after=max(coalesce(auth_after,-1),?),status='error',next_at=?,failures=?
    WHERE plan_id=? AND account_id=?`);
  const expire=db.prepare(`UPDATE plan_capture_jobs SET next_at=NULL WHERE ends_at<=? AND next_at IS NOT NULL`);
  const isGated=`coalesce(json_extract(p.config,'$.capturePolicy') IN ('enabledAds','${scheduledCapturePolicy}'),0)`;
  const due=db.prepare(`SELECT j.account_id,${isGated} AS gated FROM plan_capture_jobs j JOIN delivery_plans p ON p.id=j.plan_id
    JOIN plan_account_slots s USING(plan_id,account_id)
    LEFT JOIN plan_capture_limits l ON l.scope=j.account_id
    WHERE j.next_at<=:now AND coalesce(l.next_at,0)<=:now AND j.ends_at>:now AND ${currentGrant} AND ${assigned}
      AND j.account_id NOT IN (SELECT value FROM json_each(:busy)) AND CASE WHEN ${isGated} THEN :gated ELSE :legacy END
    ORDER BY j.next_at,j.rowid LIMIT 1`);
  const recipients=db.prepare(`SELECT s.slot_id,s.starts_at,j.plan_id,j.ends_at,j.failures,j.attempted_at,j.auth_generation,j.auth_state,j.summary,
    ${authorizationCutoff} AS auth_after,json_extract(p.config,'$.capturePolicy') AS capture_policy,${directoryFields}
    FROM plan_capture_jobs j JOIN delivery_plans p ON p.id=j.plan_id JOIN plan_account_slots s USING(plan_id,account_id)
    LEFT JOIN plan_capture_revocations g ON g.account_id=j.account_id
    ${directoryJoin}
    WHERE j.account_id=:account AND j.next_at<=:now AND j.ends_at>:now AND ${currentGrant} AND ${assigned}`);
  const claim=db.prepare(`UPDATE plan_capture_jobs AS j SET next_at=?,attempted_at=?,status='reading'
    WHERE account_id=? AND plan_id IN (SELECT value FROM json_each(?))`);
  const reading=db.prepare(`SELECT j.plan_id,j.ends_at,s.slot_id,${assigned} AS assigned,${authorizationCutoff} AS auth_after,${directoryFields}
    FROM plan_capture_jobs j JOIN delivery_plans p ON p.id=j.plan_id JOIN plan_account_slots s USING(plan_id,account_id)
    LEFT JOIN plan_capture_revocations g ON g.account_id=j.account_id
    ${directoryJoin}
    WHERE j.account_id=:account AND j.attempted_at=:at AND j.next_at IS NOT NULL
      AND ((j.next_at=:lease AND j.status='reading') OR j.plan_id IN (SELECT value FROM json_each(:collected))) AND ${currentGrant}`);
  const changedSlot=db.prepare(`UPDATE plan_capture_jobs SET status=coalesce(json_extract(summary,'$.status'),'pending'),next_at=?
    WHERE plan_id=? AND account_id=? AND next_at=? AND attempted_at=? AND status='reading'`);
  const saveCheck=db.prepare(`INSERT INTO plan_ad_checks(slot_id,auth_generation,checked_at,observation) VALUES(?,?,?,?)
    ON CONFLICT(slot_id) DO UPDATE SET auth_generation=excluded.auth_generation,checked_at=excluded.checked_at,observation=excluded.observation`);
  const saveCandidates=db.prepare(`INSERT INTO plan_ad_candidates(slot_id,auth_generation,read_at,candidates) VALUES(?,?,?,?)
    ON CONFLICT(slot_id) DO UPDATE SET auth_generation=excluded.auth_generation,read_at=excluded.read_at,candidates=excluded.candidates`);
  const clearCandidates=db.prepare('DELETE FROM plan_ad_candidates WHERE slot_id=?');
  const candidates=db.prepare('SELECT read_at,candidates FROM plan_ad_candidates WHERE slot_id=? AND auth_generation=? AND read_at>=? AND read_at<=?');
  const waitForAds=db.prepare(`UPDATE plan_capture_jobs SET status=coalesce(json_extract(summary,'$.status'),'pending'),
    next_at=?,failures=0,auth_state=NULL,auth_after=? WHERE plan_id=? AND account_id=?`);
  const oneJob=db.prepare('SELECT * FROM plan_capture_jobs WHERE plan_id=? AND account_id=?');
  const rememberRound=db.prepare(`INSERT INTO plan_api_rounds(slot_id,auth_generation,sampled_at,received_at,stat_date,status,evidence)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(slot_id) DO UPDATE SET auth_generation=excluded.auth_generation,sampled_at=excluded.sampled_at,
    received_at=excluded.received_at,stat_date=excluded.stat_date,status=excluded.status,evidence=excluded.evidence`);
  const lastRound=db.prepare('SELECT * FROM plan_api_rounds WHERE slot_id=? AND auth_generation=? AND sampled_at>?');
  const denyProbe=db.prepare("UPDATE plan_capture_jobs SET auth_state='unverified',auth_after=max(coalesce(auth_after,-1),?) WHERE plan_id=? AND account_id=?");
  const restoreProbe=db.prepare("UPDATE plan_capture_jobs SET auth_state=NULL,auth_after=max(coalesce(auth_after,-1),?) WHERE plan_id=? AND account_id=?");
  const saveProbe=db.prepare(`UPDATE plan_capture_jobs SET auth_state=NULL,auth_after=?,status=?,attempted_at=?,failures=0,summary=?,evidence=?
    WHERE plan_id=? AND account_id=?`);
  const finish=db.prepare(`UPDATE plan_capture_jobs SET auth_state=NULL,auth_after=?,status=?,next_at=?,failures=?,summary=?,evidence=?
    WHERE plan_id=? AND account_id=?`);
  const endRead=db.prepare(`UPDATE plan_capture_jobs SET next_at=NULL,status=coalesce(json_extract(summary,'$.status'),'error')
    WHERE plan_id=? AND account_id=?`);
  const record=db.prepare(`INSERT INTO plan_capture_events(plan_id,account_id,at,status) VALUES(?,?,?,?)
    ON CONFLICT(plan_id,at,account_id) DO UPDATE SET status=excluded.status`);
  const trim=db.prepare(`DELETE FROM plan_capture_events WHERE plan_id=? AND (at,account_id) < (
    SELECT at,account_id FROM plan_capture_events WHERE plan_id=? ORDER BY at DESC,account_id DESC LIMIT 1 OFFSET ?)`);
  const recent=db.prepare(`SELECT account_id AS accountId,at,status FROM plan_capture_events
    WHERE plan_id=? AND at>=? AND at<? AND account_id IN (SELECT value FROM json_each(?))
    ORDER BY at DESC,account_id DESC LIMIT ?`);
  const jobs=db.prepare(`SELECT j.plan_id,j.account_id,j.status,j.attempted_at,j.ends_at,
    CASE WHEN j.auth_generation<g.generation THEN 'revoked' WHEN d.missing=1 THEN 'unverified' ELSE j.auth_state END AS auth_state,
    ${authorizationCutoff} AS auth_after,${directoryFields},
    CASE WHEN j.auth_generation<g.generation OR j.auth_state IS NOT NULL OR d.missing=1 THEN NULL ELSE j.summary END AS summary,
    max(j.next_at,coalesce(l.next_at,0),?) AS next_at FROM delivery_plans p
    CROSS JOIN json_each(p.config,'$.accountIds') a
    JOIN plan_capture_jobs j ON (j.plan_id,j.account_id)=(p.id,a.value)
    LEFT JOIN plan_account_slots s USING(plan_id,account_id)
    LEFT JOIN plan_capture_revocations g ON g.account_id=j.account_id
    ${directoryJoin}
    LEFT JOIN plan_capture_limits l ON l.scope=j.account_id WHERE p.id IN (SELECT value FROM json_each(?))`);
  const lastMember=db.prepare(`SELECT id,mode,status,json_extract(config,'$.managedFrom') AS managedFrom,
      coalesce(json_extract(config,'$.observedProjectIds'),json_extract(config,'$.projectIds'),'[]') AS observedProjectIds
      FROM shows WHERE json_extract(config,'$.planId')=?
      AND json_extract(config,'$.accountId')=? AND json_extract(config,'$.planAiMember')=1
      AND coalesce(json_extract(config,'$.company'),?) IS ? AND created<=?
      ORDER BY (status='running') DESC,created DESC,rowid DESC LIMIT 1`);
  function directorySlot(slot,gap=slot && directoryState.get(slot.slot_id)) {
    return slot && gap?.directory_generation ? {...slot,directory_generation:gap.directory_generation,
      directory_missing:gap.directory_missing,directory_after:gap.directory_after,
      auth_after:Math.max(slot.auth_after??-1,gap.directory_after),auth_state:slot.auth_state??(gap.directory_missing?'unverified':null)} : slot;
  }
  function directoryCurrent(before,current,at) {
    return !!before && !!current && before.slot_id===current.slot_id &&
      (before.directory_generation??0)===(current.directory_generation??0) && !current.directory_missing && at>(current.directory_after??-1);
  }
  function snapshot(scope,previous,attemptedAt,summary,frame,status) {
    const member=lastMember.get(scope.planId,scope.accountId,company,company,scope.asOf);
    const observed=member?.status==='running' && member.mode==='auto' && Number.isSafeInteger(member.managedFrom) && member.managedFrom<=frame?.sampledAt
      ?JSON.parse(member.observedProjectIds):null;
    const recorded=recordDeltas(scope,previous,attemptedAt,summary,frame,observed);
    const managedWindow=captureManagedWindow(scope,member,previous,summary,recorded.editionMetrics);
    return {...summary,source:'oceanengine-api',accountId:scope.accountId,planId:scope.planId,company:scope.company,
      receivedAt:scope.asOf,status,...recorded,...(managedWindow && {managedWindow}),latestDaily:latestDailyReports(scope,previous,summary)};
  }
  const workers=new Map();
  let pending,remaining=0,wake,failure;
  const grant=db.prepare('SELECT generation FROM plan_capture_revocations WHERE account_id=?');
  function revokeAccount(accountId,now) {
    revoke.run(accountId,now);
    clearRetries.run(accountId);
    workers.get(accountId)?.cancelUnused?.();
  }
  function remember(slot,summary,evidence,completedAt) {
    if (slot && evidence && ['ok','partial','empty'].includes(summary.status)) {
      rememberRound.run(slot.slot_id,slot.auth_generation,summary.readAt,completedAt,summary.statDate,summary.status,evidence);
    }
  }
  const browser=scheduledInventory(db,{captureInventory,checkAccounts,clock,
    confirmedRevocation,onRevoke:revokeAccount});
  // The reservation survives a crash. Mark interrupted reads without inventing a sample.
  db.exec("UPDATE plan_capture_jobs SET status='error' WHERE next_at IS NOT NULL AND status='reading'");

  function retryAfter(error) {
    if (error?.status===429) {
      const seconds=Number.isSafeInteger(error.retryAfter) && error.retryAfter>0 ? error.retryAfter : 60;
      reserve.run('*',clock()+Math.min(seconds,99_999)*1000);
    }
  }
  function nextDimensionRead(accountId,at,state,groups,throttled,levels=['daily','ad','material']) {
    let earliest=Infinity;
    for (const [edition,group] of Object.entries(groups)) for (const level of levels) {
      const last=state[edition][level];
      let next=at+interval;
      if (last?.next_at>at) next=last.next_at;
      else if (Object.hasOwn(group.errors,level)) {
        if (!throttled[edition].has(level)) {
          const failures=Math.min((last?.failures ?? 0)+1,4);
          next=at+interval*2**failures;
          defer.run(accountId,edition,level,failures,next);
          (group.retryAt ??= {})[level]=next;
        }
      } else if (last) recovered.run(accountId,edition,level);
      earliest=Math.min(earliest,next);
    }
    return earliest;
  }
  async function confirmedRevocation(error,accountId,signal) {
    if (error?.status!==403 || error.fatalAuth) return false;
    if (error.code==='ACCOUNT_SCOPE_UNVERIFIED') return false;
    if (signal.aborted || typeof client?.accountAccess!=='function' || (limit.get('*')?.next_at ?? 0)>clock()) {
      return error.code==='ACCOUNT_NOT_AUTHORIZED';
    }
    try {
      return await client.accountAccess(accountId,{signal})==='revoked' && !signal.aborted;
    } catch (error) {retryAfter(error);return false;}
  }
  async function collect(accountId,at,probe) {
    const reader=accountReportReader(db,accountId,at);
    const scope=directorySlot(probe ?? (canProbe?windows.owner(accountId,at):null));
    const rows=transaction(db,()=>{
      reserve.run(accountId,at+interval);
      if (probe) return [];
      const batch=recipients.all({account:accountId,now:at});
      claim.run(at+interval,at,accountId,JSON.stringify(batch.map(row=>row.plan_id)));
      return batch;
    });
    const scheduled=rows.filter(row=>row.capture_policy===scheduledCapturePolicy);
    const withinSchedule=new Set(scheduled.filter(row=>row.starts_at<=at).map(row=>row.plan_id));
    const collected=[];
    const original=new Map(rows.map(row=>[row.plan_id,row]));
    const finishesAt=row=>{
      const plan=original.get(row.plan_id);
      return plan.capture_policy===scheduledCapturePolicy && at<plan.starts_at ? plan.starts_at : row.ends_at;
    };
    const end=probe?at+adActivityFreshnessMs:rows.reduce((last,row)=>Math.max(last,finishesAt(row)),at);
    const activeRecipients=()=>reading.all({account:accountId,at,lease:at+interval,now:clock(),collected:JSON.stringify(collected)});
    const stillAssigned=row=>row.assigned && (original.get(row.plan_id)?.capture_policy!==scheduledCapturePolicy ||
      row.slot_id===original.get(row.plan_id).slot_id);
    const stillAuthorized=row=>{
      const requested=original.get(row.plan_id);
      if (!requested || !stillAssigned(row)) return false;
      if (requested.slot_id===row.slot_id) return directoryCurrent(requested,row,at);
      // An old plan can rebuild its slot when its metadata changes. Keep the
      // report for the same recipient only if its directory grant stayed intact.
      return !requested.directory_generation && !row.directory_generation && row.auth_after===requested.auth_after;
    };
    const sameOwner=(checkDirectory=true)=>{
      const current=windows.owner(accountId,clock());
      return windows.same(scope,current) && (!checkDirectory || directoryCurrent(scope,directorySlot(current),at));
    };
    const deadline=(checkDirectory=true)=>probe?(sameOwner(checkDirectory)?end:0):activeRecipients()
      .filter(checkDirectory?stillAuthorized:stillAssigned).reduce((last,row)=>Math.max(last,finishesAt(row)),0);
    const cancelled=new AbortController();
    // Keep the directory check alive after a gap so this job can observe its restoration.
    workers.get(accountId).cancelUnused=()=>{if (deadline(false)<=clock()) cancelled.abort();};
    // An account shared by overlapping plans can finish for the longer plan.
    // Each recipient is checked again before its own result is committed.
    const signal=AbortSignal.any([shutdown.signal,cancelled.signal,AbortSignal.timeout(Math.max(1,Math.min(end-at,adActivityFreshnessMs)))]);
    const throttled={marketing:new Set(),standard:new Set()};
    // A sibling's 429 gates new requests, while an actual 422 still counts for
    // its own dimension, including when the failing page was not the first.
    async function request(edition,level,method,args) {
      if (clock()>=deadline()) throw new Error('直播排期已结束');
      if ((limit.get('*')?.next_at ?? 0)>clock()) {
        throttled[edition].add(level);
        throw new Error('报表服务限频，等待重试');
      }
      if (typeof client?.[method]!=='function') throw new Error('当前公司尚未配置这项报表服务');
      try { return await client[method](...args); }
      catch (error) {
        if (error?.status===429) throttled[edition].add(level);
        retryAfter(error);
        throw error;
      }
    }
    const reports={
      readReportRange:(id,from,to,options)=>request(options.edition,'daily','readReportRange',[id,from,to,options]),
      readReportDetails:(query,options)=>request(query.edition,query.level,'readReportDetails',[query,options]),
      async readAdSwitches(query,options) {
        const key='switch/'+accountId+'/'+query.edition;
        if ((limit.get(key)?.next_at ?? 0)>clock()) throw Object.assign(new Error('开关读取待重试'),{status:422});
        try {return await request(query.edition,'switch','readAdSwitches',[query,options]);}
        catch (error) {
          if (!forbidden(error) && error?.status!==429 && !signal.aborted) {
            reserve.run(key,clock()+interval*([404,422].includes(error.status)?5:2));
          }
          throw error;
        }
      },
    };
    const state={marketing:{},standard:{}};
    for (const row of retries.all(accountId)) state[row.edition][row.level]=row;
    let summary=null,evidence=null,status,directoryFailed=false,activity,frame,nextDimension;
    const sampling={clock,deferredUntil:(edition,level)=>state[edition][level]?.next_at};
    let retryFreshDirectory=scheduled.length>0;
    async function verifyAccount() {
      try {await checkAccounts([accountId],{signal,...(scheduled.length && {fresh:true})});}
      catch (error) {
        // A temporary directory outage can be rechecked once per round. The
        // second request must verify the live account scope before data is used.
        const temporary=[503,504].includes(error?.status) && (!forbidden(error) || error.directoryServiceUnavailable===true);
        if (retryFreshDirectory && temporary && error.retryAfter==null && !signal.aborted &&
            (limit.get('*')?.next_at ?? 0)<=clock() && clock()<deadline(false)) {
          retryFreshDirectory=false;
          return verifyAccount();
        }
        directoryFailed=!signal.aborted;
        throw error;
      }
    }
    const gated=rows.filter(row=>usesSavedAdProbe(row.capture_policy));
    let availability,publishing=false;
    async function readFrame() {
      frame=await captureApiSample(reports,{accountId,reportEdition:'both'},at,signal,{...sampling,adOnly:!!probe});
    }
    async function observeActivity() {
      if (scope && sameOwner()) {
        activity=await readAdActivity(reports,{accountId,statDate:frame.statDate,editionReports:frame.editionReports,
          previous:windows.baseline(scope,at),at,clock,signal});
        const activeProbe=activity.status==='active' && scope.mode!=='handoff';
        const managedRead=reader && accountReportReader(db,accountId,at);
        const sameReader=managedRead && reader.sid===managedRead.sid && reader.rev===managedRead.rev;
        if (probe && (activeProbe || sameReader) && sameOwner()) {
          frame=await captureApiSample(reports,{accountId,reportEdition:'both'},at,signal,
            {...sampling,observedAds:frame.editionReports});
        }
      }
    }
    function summarizeFrame() {
      const {editionReports}=summaryOnly(frame);
      for (const group of Object.values(editionReports)) {
        group.adCount=group.apiReports.ad?.total ?? null;
        group.materialCount=group.apiReports.material?.total ?? null;
      }
      status=frame.collectionStatus;
      summary={status,accountId,readAt:at,statDate:frame.statDate,editionReports};
      evidence=JSON.stringify(frame.editionReports);
    }
    function saveReport(row,now) {
      const ended=now>=row.ends_at,limited=(limit.get('*')?.next_at ?? 0)>at;
      const failures=!summary && !limited?Math.min(row.failures+1,4):0;
      const next=nextDimension ?? now+interval*2**failures;
      reserve.run(accountId,next);
      if (status==='authUnavailable') suspend.run(now,ended?null:next,failures,row.plan_id,accountId);
      else {
        const cutoff=row.auth_state==='unverified'?Math.max(row.auth_after,at-1):row.auth_after;
        const slot=directorySlot(windows.forPlan(row.plan_id,accountId),row);
        const bounds=slot?windows.bounds(slot):{start:row.starts_at,end:row.ends_at};
        const scope={planId:row.plan_id,accountId,company,...bounds,start:Math.max(bounds.start,cutoff+1),asOf:now};
        const previous=scopedCaptureSummary(JSON.parse(row.summary),scope,row.attempted_at);
        const observed=snapshot(scope,previous,row.attempted_at,summary,frame,status);
        finish.run(cutoff<0?null:cutoff,status,next,failures,JSON.stringify(observed),evidence,row.plan_id,accountId);
        remember(slot,summary,evidence,now);
      }
      if (!ended) {
        record.run(row.plan_id,accountId,at,status);
        trim.run(row.plan_id,row.plan_id,wallLimit-1);
      }
    }
    try {
      await verifyAccount();
      signal.throwIfAborted();
      if (clock()>=deadline()) throw new Error('本轮采集范围或目录授权已变化');
      if (withinSchedule.size) {
        // Publish scheduled reports before the optional switch inspection.
        // Browser inventory and report persistence have independent deadlines.
        await readFrame();
        summarizeFrame();
        await verifyAccount();
        signal.throwIfAborted();
        const now=clock();
        publishing=true;
        transaction(db,()=>{
          const ready=activeRecipients().filter(row=>withinSchedule.has(row.plan_id) && row.ends_at>now && stillAuthorized(row));
          if (!ready.length) return;
          nextDimension=nextDimensionRead(accountId,at,state,summary.editionReports,throttled);
          for (const {plan_id} of ready) {
            saveReport(original.get(plan_id),now);
            collected.push(plan_id);
          }
          if (reader?.explicit) recordAccountReport(db,reader,frame,now);
        });
        publishing=false;
      }
      if (gated.length && clock()<deadline()) {
        const prior=gated.map(row=>directorySlot(windows.forPlan(row.plan_id,accountId)))
          .filter((slot,i)=>slot?.ad_check && directoryCurrent(gated[i],slot,at) && slot.auth_state==null &&
            slot.auth_generation===(slot.generation??0) && slot.check_generation===slot.auth_generation &&
            slot.checked_at>(slot.auth_after??-1) && slot.checked_at<=at && slot.ends_at>at &&
            reportDay.format(slot.checked_at)===reportDay.format(at)).sort((a,b)=>b.checked_at-a.checked_at)[0];
        availability=await readAccountAvailability({reports,readBrowser:readAdAvailability,company,accountId,
          previous:prior && JSON.parse(prior.ad_check),cursorAfter:Math.max(prior?.auth_after??-1,(prior?.capture_from??0)-1),at,clock,signal});
      }
      if (!frame && (probe || rows.length>gated.length || availability?.status==='enabled')) await readFrame();
      if (frame && clock()<deadline()) {
        await observeActivity();
        summarizeFrame();
      }
      await verifyAccount();
      signal.throwIfAborted();
    } catch(error) {
      if (publishing) throw error;
      if (collected.length && forbidden(error) && !directoryFailed && !signal.aborted) {
        // An auxiliary source can lose its own credential independently. Recheck
        // the company directory before keeping or hiding the published report.
        try {await verifyAccount();}
        catch (accessError) {error=accessError;}
      }
      summary=null;
      evidence=null;
      availability=null;
      retryAfter(error);
      status=await confirmedRevocation(error,accountId,signal)?'forbidden':
        directoryFailed || forbidden(error)?'authUnavailable':'error';
    }
    if (shutdown.signal.aborted && status!=='forbidden') return;
    const now=clock();
    transaction(db,()=>{
      const remaining=new Map(activeRecipients().map(row=>[row.plan_id,row]));
      const gatedOff=availability && availability.status!=='enabled';
      if (status==='forbidden') {
        // Permission is shared by all this company's schedules for this account,
        // including ended schedules and accounts removed from a plan's current list.
        if ((grant.get(accountId)?.generation ?? 0)===(scope?.auth_generation ?? rows[0]?.auth_generation)) revokeAccount(accountId,now);
        stopRevoked.run(accountId,at+interval,at);
      } else if (nextDimension===undefined && summary && rows.some(row=>now<row.ends_at && remaining.has(row.plan_id) &&
          stillAuthorized(remaining.get(row.plan_id)) && !(gatedOff && usesSavedAdProbe(row.capture_policy) && !withinSchedule.has(row.plan_id)))) {
        nextDimension=nextDimensionRead(accountId,at,state,summary.editionReports,throttled);
      }
      const matched=scope && sameOwner();
      if (matched && activity && summary) {
        if (probe && scope.auth_state==='unverified') restoreProbe.run(at-1,scope.plan_id,accountId);
        windows.record(scope,activity,at,now);
      }
      if (!probe && reader?.explicit && summary && !collected.length && [...remaining.values()].some(stillAuthorized)) {
        recordAccountReport(db,reader,frame,now);
      }
      if (probe) {
        if (!matched || status==='forbidden') return;
        if (status==='authUnavailable') {
          denyProbe.run(now,scope.plan_id,accountId);
          // Only probe work backs off; an explicitly scheduled full report can still recover normally.
          reserve.run('probe/'+accountId,now+2*interval);
          return;
        }
        if (!summary || !activity) {
          reserve.run('probe/'+accountId,now+2*interval);
          return;
        }
        const admitted=activity.status==='active' && scope.mode!=='handoff' &&
          now<activity.readAt+adActivityFreshnessMs;
        if (reader && (reader.explicit || !admitted)) recordAccountReport(db,reader,frame,now);
        const next=nextDimensionRead(accountId,at,state,summary.editionReports,throttled,
          admitted?undefined:['ad']);
        reserve.run('probe/'+accountId,next);
        if (!admitted) return;
        const job=oneJob.get(scope.plan_id,accountId);
        const bounds=windows.bounds(directorySlot(windows.forPlan(scope.plan_id,accountId),scope));
        const cutoff=Math.max(job.auth_after??-1,scope.directory_after??-1,job.auth_state==='unverified'?at-1:-1);
        const metricScope={planId:scope.plan_id,accountId,company,...bounds,start:Math.max(bounds.start,cutoff+1),asOf:now};
        const previous=scopedCaptureSummary(JSON.parse(job.summary),metricScope,job.attempted_at);
        const observed=snapshot(metricScope,previous,job.attempted_at,summary,frame,status);
        saveProbe.run(cutoff<0?null:cutoff,status,at,JSON.stringify(observed),evidence,scope.plan_id,accountId);
        remember(scope,summary,evidence,now);
        record.run(scope.plan_id,accountId,at,status);
        trim.run(scope.plan_id,scope.plan_id,wallLimit-1);
        return;
      }
      for (const row of rows) {
        const current=remaining.get(row.plan_id);
        if (!current || status==='forbidden') continue;
        const reported=collected.includes(row.plan_id);
        const gatedRow=usesSavedAdProbe(row.capture_policy);
        const ended=now>=row.ends_at;
        if (ended && status!=='authUnavailable') {
          if (!reported) endRead.run(row.plan_id,accountId);
          continue;
        }
        if (!stillAuthorized(current) || (status!=='authUnavailable' && now>=finishesAt(row) && !ended)) {
          if (!reported) changedSlot.run(Math.max(now,at+interval),row.plan_id,accountId,at+interval,at);
          continue;
        }
        if (gatedRow && !ended && availability) {
          const slot=windows.forPlan(row.plan_id,accountId);
          if (!slot || slot.auth_generation!==row.auth_generation) continue;
          if (slot.slot_id!==row.slot_id) {
            changedSlot.run(Math.max(now,at+interval),row.plan_id,accountId,at+interval,at);
            continue;
          }
          const {managedCandidates,managedReadAt,...check}=availability;
          if (row.capture_policy===scheduledCapturePolicy) check.reportAttemptAt=at;
          saveCheck.run(slot.slot_id,slot.auth_generation,check.readAt??now,JSON.stringify(check));
          if (managedCandidates?.length) saveCandidates.run(slot.slot_id,slot.auth_generation,managedReadAt,JSON.stringify(managedCandidates));
          else clearCandidates.run(slot.slot_id);
          if (gatedOff && !withinSchedule.has(row.plan_id)) {
            const cutoff=row.auth_state==='unverified'?Math.max(row.auth_after,at-1):row.auth_after;
            waitForAds.run(Math.max(now,at+interval),cutoff<0?null:cutoff,row.plan_id,accountId);
            continue;
          }
        }
        if (!reported || status==='authUnavailable' && directoryFailed) saveReport(row,now);
      }
    });
  }
  function dispatch() {
    while (remaining>0 && !shutdown.signal.aborted && !failure) {
      const at=clock(),busy=[...workers.keys()];
      if ((limit.get('*')?.next_at ?? 0)>at) break;
      const gated=[...workers.values()].filter(work=>work.gated).length;
      const legacy=workers.size-gated;
      if (gated>=2 && legacy) break;
      const job=due.get({now:at,busy:JSON.stringify(busy),legacy:Number(!legacy),gated:Number(gated<2)});
      const accountId=job?.account_id ?? (!legacy && canProbe && windows.dueProbe(at,busy));
      if (!accountId) break;
      remaining--;
      const probe=job?null:windows.owner(accountId,at);
      if (!job && (!probe || usesSavedAdProbe(probe.capture_policy))) {
        reserve.run('probe/'+accountId,at+interval);
        continue;
      }
      const work={gated:Boolean(job?.gated)};
      workers.set(accountId,work);
      // Two local checks can proceed independently. Legacy API reads retain a
      // separate serial lane and all three share durable per-account reservations.
      work.promise=collect(accountId,at,probe).catch(error=>{failure??=error;}).finally(()=>{
        workers.delete(accountId);
        wake?.();
      });
    }
  }
  async function run() {
    try {
      do {
        dispatch();
        if (!workers.size) break;
        const changed=Promise.withResolvers();
        wake=changed.resolve;
        await changed.promise;
      } while (workers.size || remaining>0);
      if (failure) throw failure;
    } finally {wake=null;failure=null;}
  }
  function tick() {
    if (!shutdown.signal.aborted) {
      expire.run(clock());
      for (const work of workers.values()) work.cancelUnused?.();
      remaining=batchSize;
      if (pending) wake?.();
      else pending=run().finally(()=>{pending=undefined;});
    }
    return pending;
  }
  function enrich(plans,now=clock()) {
    const byPlan=new Map(plans.map(p=>[p.id,{start:Date.parse(p.startsAt),end:Date.parse(p.endsAt),accounts:new Map(),slots:new Map()}]));
    for (const slot of windows.forPage([...byPlan.keys()])) byPlan.get(slot.plan_id).slots.set(slot.account_id,slot);
    const rows=jobs.all(limit.get('*')?.next_at ?? 0,JSON.stringify(plans.map(p=>p.id)));
    for (const r of rows) {
      const ended=r.ends_at<=now;
      const status=r.auth_state?'forbidden':ended && r.status==='pending'?'missed':ended && r.status==='reading'?'error':r.status;
      const plan=byPlan.get(r.plan_id),{accounts,slots}=plan;
      const slot=directorySlot(slots.get(r.account_id),r);
      const bounds=slot?windows.bounds(slot):{start:plan.start,end:r.ends_at};
      const conflict=!ended && slot?.capture_policy===scheduledCapturePolicy && now>=bounds.start && !windows.assigned(slot,now);
      const adAvailability=usesSavedAdProbe(slot?.capture_policy) && (conflict
        ? {source:null,accountId:r.account_id,status:'unknown',readAt:null,reason:'当前时段无法唯一归入本场'}
        : availabilityView(slot,now));
      if (adAvailability) delete adAvailability.reportAttemptAt;
      plan.start=Math.min(plan.start,bounds.start);
      plan.end=Math.max(plan.end,bounds.end);
      const scope={planId:r.plan_id,accountId:r.account_id,company,...bounds,start:Math.max(bounds.start,(r.auth_after ?? -1)+1),asOf:now};
      const snapshot=status==='forbidden'?null:scopedCaptureSummary(JSON.parse(r.summary),scope,r.attempted_at);
      const {readAt=null,statDate=null,editionReports={}}=snapshot ?? {};
      accounts.set(r.account_id,{accountId:r.account_id,status,reportEdition:'both',
        captureStartsAt:bounds.start,captureEndsAt:bounds.end,
        ...(slot && {adActivity:windows.observation(slot,now,canProbe)}),
        ...(adAvailability && {adAvailability}),...(conflict && {collectionConflict:true}),
        ...(r.auth_state && {authorizationStatus:r.auth_state}),...(r.auth_after>=0 && {authorizationAfter:r.auth_after}),
        attemptedAt:r.attempted_at,nextAt:!ended && !conflict && r.auth_state!=='revoked' && r.next_at<r.ends_at?r.next_at:null,
        readAt,statDate,editionReports,latestDaily:latestDailyReports(scope,snapshot),
        editionMetrics:readEditionMetrics(snapshot,status,scope)});
    }
    const enriched=plans.map(plan=>{
      const {start,end,accounts}=byPlan.get(plan.id);
      const scheduledCapture={enabled:plan.autoCollect,intervalSec:interval/1000,
        accounts:plan.accountIds.filter(id=>accounts.has(id)).map(id=>accounts.get(id))};
      const observations=scheduledCapture.accounts.map(a=>a.adActivity).filter(Boolean);
      const active=observations.filter(row=>row.status==='active').sort((a,b)=>b.readAt-a.readAt)[0];
      const inactive=observations.length>0 && observations.every(row=>row.status==='inactive');
      const latest=observations.filter(row=>row.readAt!=null).sort((a,b)=>b.readAt-a.readAt)[0];
      const adActivity={source:'oceanengine-api',status:active?'active':inactive?'inactive':'unknown',
        readAt:(active ?? latest)?.readAt ?? null,reason:(active ?? (inactive?latest:observations.find(row=>row.status==='unknown')))?.reason ??
          '本场未启用自动采集',evidenceCount:observations.reduce((n,row)=>n+(row.evidenceCount ?? row.evidence.length),0),
        evidence:observations.flatMap(({accountId,evidence})=>evidence.map(ad=>({...ad,accountId}))).slice(0,20)};
      const view={...plan,...(active && {status:'live'}),adActivity,captureStartsAt:start,captureEndsAt:end,scheduledCapture};
      if (!plan.wall) return view;
      const scheduled=recent.all(plan.id,start,end,JSON.stringify(plan.accountIds),wallLimit).map(row=>({...row,id:'scheduled-'+row.at+'-'+row.accountId,
        source:'api',scheduled:true,reportEdition:'both'}));
      const samples=[...scheduled,...plan.wall.samples].sort((a,b)=>b.at-a.at).slice(0,wallLimit);
      return {...view,wall:{...plan.wall,samples}};
    });
    return browser.enrich(enriched,now);
  }
  function currentRound(slot,now) {
    const {start,end}=windows.bounds(slot);
    if (now<start || now>=end) return null;
    const round=lastRound.get(slot.slot_id,slot.auth_generation,slot.auth_after ?? -1);
    if (!round || round.sampled_at<start || round.received_at>now || now-round.sampled_at>=adActivityFreshnessMs ||
        round.stat_date!==reportDay.format(now)) return null;
    return round;
  }
  function switchForRound(slot,round,now) {
    if (!round || round.sampled_at!==slot.attempted_at) return false;
    const check=availabilityView(slot,now);
    return check.status==='enabled' && check.reportAttemptAt===round.sampled_at;
  }
  // Analysis can join its own scheduled reports. Default consumers require
  // the same attempt's independently verified enabled switch.
  function latestApi({company:requestedCompany,planId,accountId},now=clock(),{withObservation=false,readOnly=false}={}) {
    if (!company || requestedCompany!==company || typeof planId!=='string' || typeof accountId!=='string') return null;
    const slot=directorySlot(windows.forPlan(planId,accountId));
    if (!windows.permitted(slot) || slot.auth_state || !windows.assigned(slot,now)) return null;
    if (usesSavedAdProbe(slot.capture_policy)) {
      if (!(slot.capture_policy===scheduledCapturePolicy && readOnly && now>=slot.starts_at) &&
          availabilityView(slot,now).status!=='enabled') return null;
    } else if (now<slot.starts_at || now>=slot.ends_at) {
      if (windows.observation(slot,now,canProbe).status!=='active') return null;
    }
    const round=currentRound(slot,now);
    if (!round || slot.capture_policy===scheduledCapturePolicy && !readOnly && !switchForRound(slot,round,now)) return null;
    const accountObservation=withObservation && accountCaptureObservation(db,{company,planId,accountId},round.sampled_at,now);
    return {source:'oceanengine-api',company,planId,accountId,reportEdition:'both',...(accountObservation && {accountObservation}),
      sampledAt:round.sampled_at,readAt:round.sampled_at,completedAt:round.received_at,statDate:round.stat_date,
      collectionStatus:round.status,editionReports:JSON.parse(round.evidence)};
  }
  function executionScopeAllowed(slot,now) {
    if (!slot || slot.directory_missing || now>=slot.ends_at) return false;
    if (!usesSavedAdProbe(slot.capture_policy)) return true;
    if (slot.capture_policy===scheduledCapturePolicy) {
      return windows.permitted(slot) && !slot.auth_state && windows.assigned(slot,now) && switchForRound(slot,currentRound(slot,now),now);
    }
    return now>=slot.capture_from && availabilityView(slot,now).status==='enabled';
  }
  function accountCaptureAllowed(planId,accountId,now=clock()) {
    return executionScopeAllowed(directorySlot(windows.forPlan(planId,accountId)),now);
  }
  function accountReadAllowed(planId,accountId,now=clock()) {
    const slot=directorySlot(windows.forPlan(planId,accountId));
    if (slot?.capture_policy!==scheduledCapturePolicy) return executionScopeAllowed(slot,now);
    return windows.permitted(slot) && !slot.auth_state && now>=slot.capture_from && now<slot.ends_at && windows.assigned(slot,now) &&
      (now>=slot.starts_at || availabilityView(slot,now).status==='enabled');
  }
  function managedCandidates(planId,accountId,now=clock()) {
    const slot=directorySlot(windows.forPlan(planId,accountId));
    if (!windows.permitted(slot) || slot.auth_state || now>=slot.ends_at || !windows.assigned(slot,now)) return [];
    const from=Math.max(now-adActivityFreshnessMs+1,slot.capture_from,(slot.auth_after??-1)+1);
    const evidence=candidates.get(slot.slot_id,slot.auth_generation,from,now);
    return evidence && reportDay.format(evidence.read_at)===reportDay.format(now)?JSON.parse(evidence.candidates):[];
  }
  return {tick,tickBrowser:browser.tick,enrich,latestApi,accountReadAllowed,accountCaptureAllowed,managedCandidates,cancelUnusedRead(){for (const work of workers.values()) work.cancelUnused?.();browser.cancelUnusedRead();},
    async close(){shutdown.abort();await Promise.allSettled([pending,browser.close(),...[...workers.values()].map(work=>work.promise)]);}};
}
