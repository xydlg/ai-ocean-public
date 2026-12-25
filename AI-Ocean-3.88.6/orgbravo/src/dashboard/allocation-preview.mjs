import {readTransaction} from '../runtime/transaction.mjs';
import {evidenceLifetimeMs} from './analysis-evidence.mjs';
import {companies} from './company-accounts.mjs';
import {directoryEvidenceAfter,storedDirectoryScope} from './directory-continuity.mjs';
import {fields,fail,isCount,isId,projectBudgetCaps,validateAllocation} from './managed-action-policy.mjs';
import {budgetAvailability,checkHeldAllocation,pending} from './managed-action-store.mjs';
import {attributedCostTarget,attributedCostWithinTarget} from './managed-policy.mjs';
import {planAiStartsAt} from './plan-ai.mjs';
import {buildPlanInsights} from './plan-insights.mjs';
import {getPlan} from './plans.mjs';

const minute=60_000;
const issue=(code,message)=>({code,message});

function sharingPolicy(db,plan,at,restoredAt) {
  const saved=db.prepare(`SELECT p.policy,p.generation,p.confirmed_at FROM plan_policy_versions p
    JOIN live_plan_ai a ON a.plan_id=p.plan_id
    WHERE p.plan_id=? ORDER BY p.generation DESC LIMIT 1`).get(plan.id);
  const policy=JSON.parse(saved?.policy??'null');
  if (saved?.confirmed_at>at || policy?.sharePlanSummary!==true) return null;

  // Use the account directory decision carried by each live scheduler receipt.
  // A stale, suspended or revoked reading supplies no scope for this local view.
  const members=db.prepare(`SELECT m.mode,m.created,m.blocked,m.config,j.auth_state,j.status AS jobStatus,
      j.auth_generation,coalesce(r.generation,0) AS currentGeneration,
      max(coalesce(j.auth_after,-1),coalesce(r.revoked_at,-1)) AS cutoff,
      api.sampled_at,api.received_at,api.status AS apiStatus
    FROM shows m
    LEFT JOIN plan_capture_jobs j ON j.plan_id=? AND j.account_id=m.config->>'$.accountId' AND j.ends_at>?
    LEFT JOIN plan_capture_revocations r ON r.account_id=j.account_id
    LEFT JOIN plan_account_slots s ON s.plan_id=j.plan_id AND s.account_id=j.account_id
    LEFT JOIN plan_api_rounds api ON api.slot_id=s.slot_id AND api.auth_generation=j.auth_generation
    WHERE json_extract(m.config,'$.planId')=? AND m.config->>'$.planAiMember'=1 AND m.status='running'
    LIMIT ?`).all(plan.id,at,plan.id,plan.accountIds.length+1);
  const remaining=new Set(plan.accountIds);
  if (members.length!==remaining.size) return null;
  let expiresAt=Date.parse(plan.endsAt);
  for (const m of members) {
    const c=JSON.parse(m.config);
    const cutoff=Math.max(m.cutoff,restoredAt?.get(c.accountId)??-1);
    if (!remaining.delete(c.accountId) || m.created>at || m.blocked || c.aiOff===true || c.shutdownId!=null ||
        !['suggest','auto'].includes(m.mode) || c.company!=null && c.company!==plan.company ||
        c.policyV1?.sharePlanSummary!==true || c.policyGeneration!==saved.generation || c.policyConfirmedAt!==saved.confirmed_at ||
        m.auth_state!=null || m.jobStatus==='forbidden' || m.auth_generation!==m.currentGeneration ||
        !['ok','empty','partial'].includes(m.apiStatus) || !isCount(m.sampled_at) || !isCount(m.received_at) ||
        m.sampled_at<=cutoff || m.sampled_at>m.received_at || m.received_at>at || at-m.sampled_at>=minute) return null;
    expiresAt=Math.min(expiresAt,m.sampled_at+minute);
  }
  return {policy,expiresAt};
}

function ledgerSnapshot(db,plan,policy) {
  const allocation=validateAllocation(policy.budgetAllocation,policy.extraGrants??[],plan);
  const accounts=new Map(plan.accountIds.map(id=>[id,{accountId:id,configuredFen:null,heldAllocationFen:0,
    projectCaps:new Map(),pendingBudgetCount:0,pendingIncreaseFen:0}]));
  for (const row of allocation.accounts) accounts.get(row.accountId).configuredFen=row.limitFen;
  for (const [key,fen] of projectBudgetCaps(policy.extraGrants)) {
    const [accountId,projectId]=key.split('/');
    accounts.get(accountId).projectCaps.set(projectId,fen);
  }
  const holds=db.prepare(`SELECT account_id,direction,delta_fen,hold FROM managed_actions WHERE plan_id=?
    AND kind='budget' AND status IN ${pending} LIMIT ?`).all(plan.id,plan.accountIds.length+1);
  for (const row of holds) {
    const a=accounts.get(row.account_id),hold=JSON.parse(row.hold);
    if (!a || a.pendingBudgetCount || hold?.accountId!==row.account_id || !isCount(hold.limitFen) || !isCount(row.delta_fen) ||
        !['increase','decrease'].includes(row.direction) || !hold.caps || typeof hold.caps!=='object' || Array.isArray(hold.caps) ||
        Object.keys(hold.caps).length>2000) fail('原预算预占待核',409);
    for (const [id,fen] of Object.entries(hold.caps)) {
      if (!isId(id) || !isCount(fen)) fail('原项目上限待核',409);
      a.projectCaps.set(id,Math.max(a.projectCaps.get(id)??0,fen));
    }
    a.heldAllocationFen=hold.limitFen;
    a.pendingBudgetCount=1;
    if (row.direction==='increase') a.pendingIncreaseFen=row.delta_fen;
  }
  checkHeldAllocation(db,plan.id,policy);
  const availability=budgetAvailability(db,plan.id,policy);
  if (!isCount(availability.reservedDeltaFen)) fail('预占金额待核',409);
  const rows=[...accounts.values()].map(({projectCaps,...a})=>{
    const occupiedProjectFen=[...projectCaps.values()].reduce((sum,n)=>sum+n,0);
    const retainedFloorFen=Math.max(occupiedProjectFen,a.heldAllocationFen);
    // Reducing only the nominal donor limit could spend the unassigned plan
    // pot when the old donor limit is still held. Keep the held floor intact.
    return {...a,occupiedProjectFen,retainedFloorFen,
      transferableFen:a.configuredFen===null?null:Math.max(0,a.configuredFen-retainedFloorFen)};
  });
  return {allocation,rows,budget:{authorizedFen:availability.authorizedFen,unallocatedFen:availability.unallocatedFen,
    configuredFen:allocation.accounts.reduce((sum,a)=>sum+a.limitFen,0),reservedDeltaFen:availability.reservedDeltaFen}};
}

function commonCostWindow(view,policy,at) {
  const w=view.commonWindow,lag=policy.review?.lagSec;
  if (view.complete!==true || view.mature!==true || !isCount(lag) || !w || w.source!=='oceanengine-browser' ||
      !['standard','marketing'].includes(w.edition) || w.scope!==(w.edition==='standard'?'selected-projects':'selected-units') ||
      !isCount(w.from) || !isCount(w.to) || w.from>=w.to ||
      w.to-w.from>evidenceLifetimeMs || !isCount(view.expiresAt) || view.expiresAt<=at ||
      w.to+lag*1000>at || at-w.to-lag*1000>=evidenceLifetimeMs) return null;
  return {from:w.from,to:w.to,source:w.source,edition:w.edition,scope:w.scope,lagSec:lag};
}

function accountCost(a,common) {
  const w=a?.window;
  if (!w || !common || !a.complete || !a.fresh || ['from','to','source','edition','scope'].some(key=>w[key]!==common[key]) ||
      !isCount(w.spendFen) || !isCount(w.paid)) return null;
  const costFen=w.spendFen>0 && w.paid>0?Math.round(w.spendFen/w.paid):null;
  return {spendFen:w.spendFen,paid:w.paid,costFen,refs:w.refs};
}

function donorIssue(donor,amountFen) {
  if (donor.configuredFen===null) return issue('donorAllocation','转出户缺少本场固定额度。');
  if (amountFen>donor.transferableFen) return issue('donorFloor','输入金额超出转出户可调配上限，须保留项目已占上限和原指令预占。');
  if (donor.window?.costFen==null) return issue('donorCost','转出户需在共同窗口内同时有消耗增量和新增归因付费。');
  return null;
}

function receiverIssue(donor,receiver,targetFen) {
  if (receiver.configuredFen===null) return issue('receiverAllocation','接收户缺少本场固定额度。');
  if (receiver.pendingBudgetCount) return issue('receiverPending','接收户仍有预算原指令未决，须先核实。');
  if (receiver.window?.costFen==null) return issue('receiverCost','接收户需在共同窗口内同时有消耗增量和新增归因付费。');
  const to=receiver.window,from=donor.window;
  if (attributedCostWithinTarget(to,targetFen)!==true)
    return issue('receiverTarget','接收户的同窗归因付费成本高于本场目标。');
  if (BigInt(to.spendFen)*BigInt(from.paid)>=BigInt(from.spendFen)*BigInt(to.paid))
    return issue('receiverComparison','接收户的同窗归因付费成本须低于转出户。');
  return null;
}

function previewSnapshot(db,input,intent,at,knownScope) {
  const plan=getPlan(db,input?.id);
  if (!plan || !companies.includes(plan.company) || input.company!==plan.company) fail('本公司没有该排期',404);
  const result={planId:plan.id,company:plan.company,simulation:true,asOf:at,expiresAt:null,
    status:'blocked',commonWindow:null,budget:null,targetCostFen:null,accounts:[],blockers:[],candidates:[],scenario:null};
  const block=reason=>({...result,blockers:[reason]});
  if (intent && (!plan.accountIds.includes(intent.fromAccountId) ||
      intent.toAccountId!==undefined && !plan.accountIds.includes(intent.toAccountId))) fail('请选择本场绑定的投放户');
  const sharingIssue=issue('sharing','本场需保持监控或托管，并取得各户的本场摘要分享同意及当前公司归属证据。');
  const known=knownScope?.(plan.accountIds);
  if (known===true || known?.blocked===true) return block(sharingIssue);
  const stored=storedDirectoryScope(db,plan.id);
  if (stored.blocked) return block(sharingIssue);
  const {restoredAt}=stored;
  for (const [id,after] of known?.restoredAt??[]) restoredAt.set(id,Math.max(restoredAt.get(id)??-1,after));
  const start=Date.parse(plan.startsAt),end=Date.parse(plan.endsAt);
  if (!(at>=planAiStartsAt(plan) && at<end)) return block(issue('inactive','试算只适用于本场有效采集时段。'));
  if (plan.accountIds.length<2) return block(issue('members','至少需要两户本场投放户。'));
  if (db.prepare(`SELECT 1 FROM plan_closes WHERE plan_id=? AND finished_at IS NULL
      UNION ALL SELECT 1 FROM plan_shutdowns WHERE plan_id=? AND finished_at IS NULL LIMIT 1`).get(plan.id,plan.id))
    return block(issue('closing','本场正在关停或交接，暂缓额度试算。'));
  const scope=sharingPolicy(db,plan,at,restoredAt);
  if (!scope) return block(sharingIssue);
  const {policy}=scope;
  if (policy.allowFrom!=='confirmation' && at<start) return block(issue('beforeStart','尚未到达本场策略允许的开播时刻。'));
  if (!policy.budgetAllocation) return block(issue('allocation','本场缺少已确认的户级固定额度。'));
  let ledger;
  try {ledger=ledgerSnapshot(db,plan,policy);}
  catch (error) {
    if (![400,409].includes(error.status)) throw error;
    return block(issue('ledger','本场固定额度、项目上限或原指令预占待核，暂缓试算。'));
  }

  const view=buildPlanInsights(db,plan,at),common=commonCostWindow(view,policy,at);
  // The latest receipt alone cannot clear a gap. Both the shared cost
  // window and the restored account's spend baseline must follow it.
  if (restoredAt.size && (!common || !directoryEvidenceAfter(view,restoredAt))) return block(sharingIssue);
  const observed=new Map(view.accounts.map(a=>[a.accountId,a]));
  const targetFen=attributedCostTarget(policy);
  Object.assign(result,{commonWindow:common,budget:ledger.budget,targetCostFen:targetFen,
    expiresAt:common?Math.min(scope.expiresAt,view.expiresAt,common.to+common.lagSec*1000+evidenceLifetimeMs):scope.expiresAt,
    accounts:ledger.rows.map(row=>{
      const a=observed.get(row.accountId);
      return {...row,observedSpendFen:a?.complete && a.fresh && isCount(a.observedSpendFen)?a.observedSpendFen:null,
        window:accountCost(a,common)};
    })});
  if (['netPayment','controlFirstOrderCost'].includes(policy.objective) || policy.targetNetPaymentFen)
    return block(issue('costBasis','本场原经营目标采用商户口径，请先确认平台归因付费成本目标。'));
  if (targetFen===null) return block(issue('costGoalMissing','尚未确认本场平台归因付费成本目标，暂缓额度试算。'));
  if (!isCount(policy.review?.lagSec)) return block(issue('maturity','本场尚未确认平台归因付费回传延迟。'));
  if (!common || result.accounts.some(a=>!a.window))
    return block(issue('evidence','各户需有覆盖完整、时效有效且已过回传延迟的同源、同版、同时间窗证据。'));
  if (isCount(policy.spendAlertFen) && (!isCount(view.risk?.remainingAlertFen) || view.risk.remainingAlertFen===0))
    return block(issue('spendAlert','本场实耗已触及警戒线或缺少可核实的警戒线余量。'));

  if (!intent) {
    const possible=result.accounts.some(from=>!donorIssue(from,1) && result.accounts.some(to=>
      from!==to && !receiverIssue(from,to,targetFen)));
    return possible?{...result,status:'ready'}:block(issue('noPair','当前缺少可转出的固定额度或归因付费成本更低的合格接收户。'));
  }
  const {fromAccountId,toAccountId,amountFen}=intent;
  const from=result.accounts.find(a=>a.accountId===fromAccountId),failure=donorIssue(from,amountFen);
  if (failure) return block(failure);
  result.candidates=result.accounts.filter(to=>to!==from && !receiverIssue(from,to,targetFen)).map(a=>a.accountId);
  if (toAccountId===undefined) return result.candidates.length?{...result,status:'choose'}:
    block(issue('noReceiver','当前没有同窗归因成本更低、符合本场成本目标且预算指令已结案的接收户。'));
  const to=result.accounts.find(a=>a.accountId===toAccountId),rejected=receiverIssue(from,to,targetFen);
  if (rejected) return block(rejected);

  const accounts=ledger.allocation.accounts.map(a=>({...a,limitFen:a.limitFen+
    (a.accountId===fromAccountId?-amountFen:a.accountId===toAccountId?amountFen:0)}));
  try {checkHeldAllocation(db,plan.id,{...policy,budgetAllocation:{...ledger.allocation,accounts}});}
  catch (error) {
    if (error.status!==409) throw error;
    return block(issue('heldAllocation','试算分配与本场未决预占冲突。'));
  }
  return {...result,status:'simulated',scenario:{fromAccountId,toAccountId,amountFen,accounts:[
    {accountId:fromAccountId,beforeFen:from.configuredFen,afterFen:from.configuredFen-amountFen},
    {accountId:toAccountId,beforeFen:to.configuredFen,afterFen:to.configuredFen+amountFen},
  ]}};
}

// Keep policy, coverage and action holds on one synchronous SQLite read snapshot.
export function buildAllocationPreview(db,plan,intent,at=Date.now(),knownScope) {
  if (!isCount(at) || !Number.isFinite(new Date(at).getTime())) fail('试算时间无效');
  if (intent!==undefined) {
    fields(intent,['fromAccountId','toAccountId','amountFen']);
    if (!isId(intent.fromAccountId) || Object.hasOwn(intent,'toAccountId') && !isId(intent.toAccountId) ||
        intent.fromAccountId===intent.toAccountId || !isCount(intent.amountFen) || intent.amountFen===0)
      fail('请指定转出户和正整数分金额，接收户须为另一本场投放户');
  }
  return readTransaction(db,()=>previewSnapshot(db,plan,intent,at,knownScope));
}
