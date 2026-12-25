import {readOpeningAvailability} from './ad-availability.mjs';
import {usesSavedAdProbe} from './activity-windows.mjs';
import {fail,fields,isCount,isId} from './managed-action-policy.mjs';
import {automaticProjects} from './managed-fusion.mjs';
import {attributedCostTarget} from './managed-policy.mjs';

const triggers=['scheduled','operatorConfirmed'];

function selection(query,plan) {
  fields(query,['accountId','projectId','trigger']);
  const {accountId=null,projectId=null,trigger=null}=query;
  if (Object.hasOwn(query,'accountId') && !isId(accountId) ||
      Object.hasOwn(query,'projectId') && (!isId(projectId) || !accountId) ||
      Object.hasOwn(query,'trigger') && !triggers.includes(trigger)) {
    fail('请选择有效的开播条件、完整户号和对应的智擎项目');
  }
  if (accountId && !plan.accountIds.includes(accountId)) fail('投放户不属于本排期',403);
  return {accountId,projectId,trigger};
}

function triggerView(plan,kind,now) {
  const startsAt=Date.parse(plan.startsAt),endsAt=Date.parse(plan.endsAt);
  const view={kind,startsAt:Number.isFinite(startsAt)?startsAt:null,endsAt:Number.isFinite(endsAt)?endsAt:null,
    liveEvidence:null};
  const state=(status,reason)=>({...view,status,reason});
  if (!kind) return state('unselected','尚未选择本次首开要核对的开播条件');
  if (!Number.isFinite(startsAt) || !Number.isFinite(endsAt) || now>=endsAt ||
      now<(plan.captureFrom??startsAt) && kind==='operatorConfirmed') {
    return state('outsideWindow','当前时间超出本排期可核对的开播条件时段');
  }
  if (kind==='operatorConfirmed') return state('operatorUnverified','人工开播确认待核，当前缺少可核实的本场开播信号');
  if (now<startsAt) return state('beforeSchedule','尚未到达计划开播时刻');
  return state('scheduleReached','已到计划开播时刻，实际开播状态待核');
}

function authorityBlockers(engine,context,summary,target) {
  const {plan,shows,policyV1}=context,blocks=[];
  const add=(code,reason)=>blocks.push({code,reason});
  if (summary.scheduledClosing || engine.shutdownPlans.active(plan.id)) {
    add('handoff','本场已有待处理的关停或交接，请按原批次核对');
  } else if (summary.partial) add('mode','请逐户核对本场 AI 状态及预约');
  else if (summary.mode==='observe') add('mode','关闭模式仅取数和展示');
  else if (summary.mode==='suggest') add('mode','分析模式仅提供建议');
  if (summary.mode!=='auto') return blocks;
  if (engine.planAI.hasPending(plan.id)) add('pending','本场已有待处理或待核指令，须按原键核实');
  if (!target?.projectId) return blocks;

  const {accountId,projectId}=target,s=shows.get(accountId);
  if (s?.planAiMember!==true || s.planId!==plan.id || s.accountId!==accountId ||
      s.mode!=='auto' || s.status!=='running' || s.sampleSource!=='browser' || s.dualSource!==true ||
      s.aiOff || s.blocked || plan.company!==engine.fusion.company ||
      s.allowEnable!==true || !s.projectIds?.includes(projectId) || !automaticProjects(s)?.includes(projectId)) {
    add('enableGrant','缺少当前托管下该户该智擎项目的明确开启授权');
  } else {
    if (!engine.planAI.policyMatches(s)) add('policyVersion','该户托管许可与当前整场策略版本不一致');
    if (engine.retired.get(s.id)) add('revocation','该户原账本许可撤权仍待核实');
  }
  if (policyV1?.lockedProjects?.some(row=>row.accountId===accountId && row.projectId===projectId)) {
    add('locked','该智擎项目已人工锁定');
  }
  if (attributedCostTarget(policyV1)===null) {
    add('costGoalMissing','本场平台归因付费成本目标待确认');
  } else if (!isCount(policyV1.review?.lagSec)) {
    add('lagUnknown','本场归因付费回传延迟待确认');
  }
  try {
    engine.planAI.checkWriters(plan.id,new Map([[accountId,{accountId,projectIds:[projectId]}]]));
  } catch (error) {
    if (error.status!==409) throw error;
    add('accountConflict',error.message);
  }
  return blocks;
}

export function planOpeningReadiness(engine,id,query={}) {
  const plan=engine.planAI.need(id),scope=selection(query,plan),now=engine.clock();
  const context=engine.planAI.contexts([plan]).get(plan.id);
  const accounts=readOpeningAvailability(engine.db,plan,now,scope.accountId);
  const allOff=accounts.length>0 && accounts.every(row=>row.status==='disabled');
  const inventoryStatus=allOff?'allOff':accounts.some(row=>row.status==='enabled')?'hasEnabled':'unknown';
  const selected=accounts.find(row=>row.accountId===scope.accountId);
  const target=selected?{accountId:scope.accountId,projectId:scope.projectId,
    listed:scope.projectId && Array.isArray(selected.projects)?selected.projects.some(p=>p.id===scope.projectId):null}:null;
  const summary=engine.planAI.visibleMode(plan.id,context.summary);
  const trigger=triggerView(plan,scope.trigger,now),blockers=authorityBlockers(engine,context,summary,target);
  if (!allOff) blockers.push({code:'inventory',reason:inventoryStatus==='hasEnabled'?
    '至少一户已有广告开启，当前不属于全关首开':'尚未取得全部绑定户的新鲜、完整两版全关清单'});
  if (!target?.projectId) blockers.push({code:'target',reason:'尚未选择本次要核对的智擎项目'});
  else if (target.listed!==true) blockers.push({code:'target',reason:'未在本户最新完整全关清单核实所选智擎项目'});
  if (trigger.status!=='scheduleReached') blockers.push({code:'trigger',reason:trigger.reason});
  // The ordinary switch ledger has no independent opening intent. For both
  // saved probe policies, a valid automated round still requires an enabled ad.
  blockers.push({code:'openingPermitUnavailable',
    reason:usesSavedAdProbe(plan.capturePolicy)?
      '现有托管开关要求本户先通过广告已开启的采集校验。开关账本缺少绑定本次开播条件和首开意图的一次性许可。':
      '当前开关账本缺少绑定本次开播条件和首开意图的一次性许可。'});
  return {company:plan.company,planId:plan.id,asOf:now,mode:summary.mode,modePartial:summary.partial===true,
    ...(summary.scheduledClosing && {scheduledClosing:true}),
    inventoryStatus,accounts,target,trigger,canSubmit:false,blockers};
}
