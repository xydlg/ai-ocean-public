import {createHash,randomUUID} from 'node:crypto';
import {openPrivateDb} from '../runtime/private-db.mjs';
import {ledger} from '../dashboard/ledger.mjs';
import {setEnabled} from '../dashboard/platform.mjs';
import {transaction} from '../runtime/transaction.mjs';
import {hasSwitchObservation,rawStandard,switchObservation} from './switch-observation.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const inProgress=new Set();
const grantScope=({anchor,projectIds,allowEnable,allowPause})=>JSON.stringify([anchor,[...projectIds].sort(),allowEnable,allowPause]);
const sameRoomAccount=(room,account)=>room && room.company===account.company && room.accountId===account.accountId;

export function createControl({directory,anchorId=null,book=ledger,submit=setEnabled}) {
  const db=openPrivateDb(directory,'simple-control.sqlite3');
  transaction(db,()=>{
    db.exec(`CREATE TABLE IF NOT EXISTS grants(
        id TEXT PRIMARY KEY, anchor_id TEXT, company TEXT, account_id TEXT, configuration TEXT, configured INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS switch_receipts(
        id TEXT PRIMARY KEY, company TEXT NOT NULL, account_id TEXT NOT NULL, request TEXT NOT NULL, status TEXT NOT NULL, anchor_id TEXT
      ); CREATE INDEX IF NOT EXISTS unresolved_switch ON switch_receipts(company,account_id) WHERE status='uncertain'`);
    for (const [table,columns] of [['grants',{anchor_id:'TEXT',company:'TEXT',account_id:'TEXT',
      configuration:'TEXT',configured:'INTEGER NOT NULL DEFAULT 1'}],['switch_receipts',{anchor_id:'TEXT'}]]) {
      const names=new Set(db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map(row=>row.name));
      for (const [column,type] of Object.entries(columns)) {
        if (!names.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
    }
  });
  const pending=db.prepare(`SELECT id,request,anchor_id FROM switch_receipts
    WHERE company=? AND account_id=? AND status='uncertain' ORDER BY rowid LIMIT 1`);
  const settle=db.prepare('UPDATE switch_receipts SET status=? WHERE id=?');
  const owned=db.prepare('SELECT id,configured FROM grants WHERE anchor_id IS ? AND id=? AND company=? AND account_id=?');
  const savedGrant=db.prepare(`SELECT configured,configuration FROM grants
    WHERE anchor_id IS ? AND company=? AND account_id=? AND configuration IS NOT NULL`);
  const remove=db.prepare('DELETE FROM grants WHERE anchor_id IS ? AND id=?');
  const register=db.prepare('INSERT INTO grants(id,anchor_id,company,account_id,configuration,configured) VALUES(?,?,?,?,?,0)');
  const markConfigured=db.prepare('UPDATE grants SET configured=1 WHERE id=?');
  const claim=db.prepare(`INSERT OR IGNORE INTO switch_receipts(id,company,account_id,request,status,anchor_id)
    SELECT ?,?,?,?,'uncertain',? WHERE NOT EXISTS (
      SELECT 1 FROM switch_receipts WHERE company=? AND account_id=? AND status='uncertain'
    )`);
  const localBook={...book,dashboardDirectory:directory};
  const ownerOf=grant=>owned.get(anchorId,grant.id,grant.company,grant.accountId);
  let grantWork=Promise.resolve();
  function changeGrants(work) {
    grantWork=grantWork.then(work,work);
    return grantWork;
  }
  async function release(grant) {
    // Includes a grant left active by an interrupted process. Handoff only ends
    // the local grant. The platform switch stays in its last observed position.
    const rows=grant?[ownerOf(grant)].filter(Boolean):db.prepare('SELECT id FROM grants WHERE anchor_id IS ?').all(anchorId);
    for (const row of rows) {
      await localBook.end(row,false,undefined,{allowMissing:true});
      remove.run(anchorId,row.id);
    }
  }
  async function open(selection,scope,at) {
    if (anchorId===null) await release();
    const {company,accountId,anchor='投放看板1.01'}=selection;
    const {projectIds,allowEnable,allowPause}=scope;
    const saved=savedGrant.get(anchorId,company,accountId);
    let grant=saved && JSON.parse(saved.configuration);
    if (grant && grantScope(grant)!==grantScope({...scope,anchor})) {
      await release(grant);
      grant=null;
    }
    if (grant && saved.configured===1) return grant;
    if (!grant) {
      grant={id:'simple-'+randomUUID(),revision:1,mode:'auto',anchor,goal:'依据当户广告数据判断项目启停',
        timeZone:'Asia/Shanghai',createdAt:at,company,accountId,projectIds,allowEnable,allowPause,
        ...(anchorId!==null && {simpleSwitchObservations:true})};
      register.run(grant.id,anchorId,company,accountId,JSON.stringify(grant));
    }
    await localBook.configure(grant);
    markConfigured.run(grant.id);
    return grant;
  }
  async function record(grant,browser,signal) {
    const raw=browser?.[rawStandard], group=browser?.browserEditions?.standard;
    if (ownerOf(grant)?.configured!==1 || browser?.company!==grant.company || browser.accountId!==grant.accountId ||
        !['ok','partial'].includes(group?.status) || raw?.accountId!==grant.accountId || raw.day!==browser.statDate ||
        (raw.company!=null && raw.company!==grant.company) ||
        !Number.isSafeInteger(group.capturedAt) || group.capturedAt<grant.createdAt ||
        !Number.isFinite(Date.parse(raw.capturedAt)) || Date.parse(raw.capturedAt)<grant.createdAt) return null;
    const switchOnly=grant.simpleSwitchObservations===true && hasSwitchObservation(browser);
    let packet;
    if (switchOnly) {
      const observation=switchObservation(browser,grant.projectIds);
      packet={dashboardRevision:grant.revision,
        simpleSwitchObservation:{company:grant.company,platformAt:observation?.platformAt??null},
        reports:observation ? [observation.report] : [],
        errors:observation ? [] : [{accountId:grant.accountId,error:'本轮智擎项目采集范围或时钟待核实'}]};
      packet.roundId='simple-switch-round-'+hash([grant.id,raw.capturedAt,packet]);
    } else {
      if (group.projects?.some(p=>p.materialAccuracy==='approximate')) return null;
      if (Array.isArray(raw.projects) && raw.projects.some(row => row.pay == null)) {
        throw new Error('自动项目启停需要项目级订单证据。企业乙订单仅提供主播场次总数。');
      }
      const digest=hash([browser.accountId,browser.company,group.projects]);
      const roundId='simple-round-'+hash([grant.id,raw.capturedAt,digest]);
      packet={roundId,reports:[raw],errors:[],dashboardRevision:grant.revision,browserEvidenceDigest:digest};
    }
    const result=await localBook.record(grant,packet,signal);
    return {roundId:result.dashboardEvidenceRoundId??null,expiresAt:result.dashboardEvidenceUntilMs??0,
      switchProjects:result.dashboardSwitchProjects??(switchOnly?[]:null),recent:result.accounts?.[0]?.recent??null};
  }
  async function reconcile({company,accountId},signal,checkReportAccess,roomBrowser) {
    const previous=pending.get(company,accountId);
    if (!previous) return null;
    const reassigned=previous.anchor_id!==null && previous.anchor_id!==anchorId;
    if (inProgress.has(previous.id) || (reassigned && !checkReportAccess)) {
      return {status:'uncertain',note:'本户还有待核实的项目开关收据'};
    }
    if (checkReportAccess && await checkReportAccess(signal)!==true) return {status:'uncertain',note:'本户授权已变化，等待核实开关回执'};
    signal?.throwIfAborted();
    // Old single-account receipts have no anchor ID. Use the original account,
    // ledger session and key, and never grant another browser submission.
    const request=JSON.parse(previous.request);
    if (request.accountId!==accountId || (request.company!=null && request.company!==company) || request.key!==previous.id) {
      throw new Error('原开关收据的账户或请求键不一致');
    }
    if ((roomBrowser!==undefined || request.roomBrowser!==undefined) &&
        (!sameRoomAccount(roomBrowser,{company,accountId}) || roomBrowser.anchorId!==anchorId)) {
      return {status:'uncertain',note:'本户的主播房间尚未核实，原开关请求待回读'};
    }
    const read=await submit({...request,...(roomBrowser && {roomBrowser}),signal,reconcileOnly:true});
    const outcome=(status,detail)=>reassigned
      ? {status,note:status==='uncertain'?'本户上一条开关仍待核实':'本户上一条开关已按原请求完成回读'}
      : {status,note:detail,projectId:request.projectId};
    if (read.status==='skipped' || (['verified','unchanged'].includes(read.status) && read.observed===request.enabled)) {
      settle.run(read.status,previous.id);
      return outcome(read.status,read.note??null);
    }
    return outcome('uncertain',read.note??'平台开关尚待核实');
  }
  async function apply({grant,window,decision,expected,expiresAt,signal,checkAllowed,checkReportAccess,roomBrowser}) {
    const target=decision.action==='enable';
    if (ownerOf(grant)?.configured!==1 || checkAllowed()!==true || typeof expected!=='boolean' || expected===target ||
        !window?.roundId || (window.switchProjects && !window.switchProjects.includes(decision.projectId)) ||
        !grant.projectIds.includes(decision.projectId) ||
        !(decision.action==='enable' ? grant.allowEnable : decision.action==='pause' && grant.allowPause)) {
      return {status:'skipped',note:'该项目或方向的托管许可已撤销'};
    }
    if (roomBrowser!==undefined && (!sameRoomAccount(roomBrowser,grant) || roomBrowser.anchorId!==anchorId)) {
      return {status:'skipped',note:'本户的主播房间或绑定已变化'};
    }
    if (pending.get(grant.company,grant.accountId)) {
      const read=await reconcile(grant,signal,checkReportAccess,roomBrowser);
      return {status:'skipped',note:'本轮先核对上次开关结果。'+(read?.note??'')};
    }
    const request={sessionId:grant.id,revision:grant.revision,company:grant.company,accountId:grant.accountId,projectId:decision.projectId,
      anchor:grant.anchor,timeZone:grant.timeZone,browserEdition:'zhiqing',enabled:target,expected,
      reason:decision.reason,roundId:window.roundId,source:'auto',expiresAt,
      key:'simple-switch-'+hash([grant.id,window.roundId,decision.projectId]),...(roomBrowser && {roomBrowser})};
    // One attempt per project/evidence window, including crashes after dispatch.
    const reservation=claim.run(request.key,grant.company,grant.accountId,JSON.stringify(request),anchorId,grant.company,grant.accountId);
    if (!reservation.changes) return {status:'skipped',note:'本项目同一观测窗口已有指令，或本户还有待核实的收据'};
    let delivery;
    const onBrowserCommit=(_deadline,validForMs)=>{
      if (signal?.aborted || checkAllowed()!==true) throw new Error('本场托管许可已撤销');
      const {promise,resolve}=Promise.withResolvers();
      const timer=setTimeout(resolve,validForMs);
      delivery=promise;
      return ()=>{clearTimeout(timer);resolve();};
    };
    inProgress.add(request.key);
    try {
      let result;
      try {
        result=await submit({...request,signal,permissionSignal:signal,checkAllowed,checkReportAccess,onBrowserCommit});
      } finally {
        // A ready browser may already have received the short-lived permit.
        // Finish the handoff only after acknowledgement or its original deadline.
        await delivery;
      }
      if (!['verified','unchanged','skipped','uncertain'].includes(result.status) ||
          (['verified','unchanged'].includes(result.status) && result.observed!==target)) {
        throw new Error('平台未能核实操作回读，保留原请求键');
      }
      settle.run(result.status,request.key);
      return {status:result.status,note:result.note??null};
    } finally {
      inProgress.delete(request.key);
    }
  }
  return {open:(...args)=>changeGrants(()=>open(...args)),record,apply,reconcile,
    release:grant=>changeGrants(()=>release(grant)),close:()=>db.close()};
}
