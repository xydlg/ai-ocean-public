import {createReadStream} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {actionDirections,isDigest,isId,isKey} from '../src/dashboard/managed-action-policy.mjs';

const advice=['wait','hold'];
const directions=kind=>actionDirections[kind].map(direction=>kind+'.'+direction);
const actionsByTarget={
  project:['pause','enable',...directions('budget'),...directions('bid')],
  promotion:['pause','enable'],material:directions('materialSwitch'),
  premiumTask:[...directions('premiumSwitch'),...directions('premiumRate')],premiumTemplate:directions('createPremium'),
};
const allActions=[...new Set([...advice,...Object.values(actionsByTarget).flat()])];
const stages=['unknown','advice','proposal','executionRequested','executed'];
const companyNames=['orgalpha','orgbravo'];
const scopeFields=['company','planId','accountId','edition','target','roundId'];
const maxInputBytes=24*1024*1024;
const example={
  version:1,trainingPlans:[{company:'orgalpha',planId:'training-demo',availableAtMs:8000}],
  holdoutPlans:[{company:'orgalpha',planId:'holdout-demo'}],
  rounds:[{company:'orgalpha',planId:'holdout-demo',accountId:'101',edition:'standard',
    target:{kind:'project',projectId:'70',objectId:'70'},roundId:'first',decisionAtMs:12000,evidenceAvailableAtMs:10000,
    gold:{labeledAtMs:11000,acceptable:['pause','wait']},executable:[],model:{choice:'pause',stage:'advice'}}],
};
const help=[
  '用法  node scripts/score-operator-decisions.mjs GOLD.json  或从标准输入读取，文件参数用 -',
  '      node scripts/score-operator-decisions.mjs --example | node scripts/score-operator-decisions.mjs -',
  '输入为一个本地 UTF-8 JSON 文件。只给 holdoutPlans 计分。trainingPlans 列出形成或调整本次固定策略的所有场次（可为空）。每个训练场的 availableAtMs 为其训练材料、标注及据此修订策略全部可用的最晚时点。本批所有训练场必须在最早留出决策前或同时完成。不同公司一并计分表示共用一套冻结策略，独立策略或滚动训练须分文件评分。',
  '时间使用非负整数 Unix 毫秒。decisionAtMs 是历史决策时点。evidenceAvailableAtMs 是投手与模型共同可见的最晚证据到达时间，须包含迟到回传的真正到达时间，且不能晚于历史决策或盲标。gold 须在揭示模型答案前独立封存。默认盲标须不晚于决策，离线事后盲评须另填历史决策后的 unblindedAtMs 并确保 labeledAtMs 严格早于揭盲。由数据制作者保证来源、完整性和真实时间。',
  'gold、model、evidenceAvailableAtMs 缺失须显式写 null。executable 为该时点该对象已授权的可执行方向，空数组表示只读。acceptable 可列多个可接受的判断，独立于执行权限。',
  'target.kind 支持 project、promotion、material、premiumTask、premiumTemplate。objectId 为对象原 ID，项目使用 projectId 本身，模板使用模板摘要。marketing 下的子素材另填 promotionId。公司、排期、户号、版、父对象、对象及轮次共同组成身份。',
  '可用方向按 target.kind 分组：'+JSON.stringify(actionsByTarget)+'。每类均可判断 wait、hold。',
  'model.stage 为该选择可举证的最高阶段。advice 为文字或观察，proposal 为已登记草案，executionRequested 为已入执行队列，executed 只用于独立回读已核实的执行。后三种须用 ref 指向本地提案、队列或回执。已知选择但无法核实阶段填 unknown，保留判断评分并标记执行证据缺口。评分器不外查收据。',
  'agreementRate 分母为有标签、有模型输出且证据可比的留出对象轮次；coverageRate 分母为全部录入留出对象轮次，无样本的留出整场另列。byModelChoice 按模型所选动作列分母和分歧，byAcceptableAction 的多可选标签会重叠。只评价方向，不评价金额、幅度或经营收益。',
  'critical 中 unauthorizedExecutionRequests 包括已执行，unauthorizedExecuted 是其子集。无写权限时提建议或登记草案独立计数。',
  '最小合成输入（相对 Unix 纪元的测试时间）',JSON.stringify(example),
].join('\n');

function check(valid,message) {if(!valid) throw new Error(message);}
function fields(obj,names) {
  check(obj && typeof obj==='object' && !Array.isArray(obj) && Object.keys(obj).length===names.length &&
    names.every(k=>Object.hasOwn(obj,k)),'字段不完整或含未知字段，应为 '+names.join(', '));
}
function time(value) {return Number.isSafeInteger(value) && value>=0;}
function planKey(row) {
  check(companyNames.includes(row.company) && isKey(row.planId),'公司或排期标识无效');
  return JSON.stringify([row.company,row.planId]);
}
function actionSet(value,allowed,name) {
  check(Array.isArray(value) && value.length<=allowed.length && new Set(value).size===value.length &&
    value.every(k=>allowed.includes(k)),name+' 含重复、不适用或未知的动作');
}
function validateRound(r) {
  const replayLabel=Object.hasOwn(r??{},'unblindedAtMs');
  fields(r,[...scopeFields,'decisionAtMs','evidenceAvailableAtMs','gold','executable','model',...(replayLabel?['unblindedAtMs']:[])]);
  planKey(r);
  check(isId(r.accountId) && isKey(r.roundId) && ['standard','marketing'].includes(r.edition),'户号、轮次或版别无效');
  const target=r.target,kind=target?.kind,marketing=r.edition==='marketing';
  check(Object.hasOwn(actionsByTarget,kind) && (marketing?['promotion','material'].includes(kind):kind!=='promotion'),'对象类型与版别不符');
  const promotionMaterial=marketing && kind==='material';
  fields(target,['kind','projectId','objectId',...(promotionMaterial?['promotionId']:[])]);
  check(isId(target.projectId) && (kind==='premiumTemplate'?isDigest(target.objectId):isId(target.objectId)) &&
    (!promotionMaterial || isId(target.promotionId)) && (kind!=='project' || target.projectId===target.objectId),'对象或父对象身份错误');
  const available=actionsByTarget[kind];
  actionSet(r.executable,available,'executable');
  check(time(r.decisionAtMs) && (r.evidenceAvailableAtMs===null || time(r.evidenceAvailableAtMs) &&
    r.evidenceAvailableAtMs<=r.decisionAtMs),'时间无效或使用决策后的未来证据');
  if(replayLabel) check(time(r.unblindedAtMs) && r.unblindedAtMs>=r.decisionAtMs,'揭盲时点早于历史决策或时间无效');
  if(r.gold!==null) {
    fields(r.gold,['labeledAtMs','acceptable']);
    const blind=replayLabel?r.gold.labeledAtMs<r.unblindedAtMs:r.gold.labeledAtMs<=r.decisionAtMs;
    check(time(r.gold.labeledAtMs) && blind &&
      (r.evidenceAvailableAtMs===null || r.evidenceAvailableAtMs<=r.gold.labeledAtMs),'盲标晚于决策或未先于揭盲，或证据晚于盲标');
    actionSet(r.gold.acceptable,[...advice,...available],'acceptable');
    check(r.gold.acceptable.length>0,'有盲标时须列出至少一个可接受动作');
  }
  if(r.model!==null) {
    const m=r.model;
    const needsRef=['proposal','executionRequested','executed'].includes(m?.stage);
    fields(m,['choice','stage',...(needsRef?['ref']:[])]);
    check(allActions.includes(m.choice) && stages.includes(m.stage),'模型选择或阶段无效');
    check(!needsRef || !advice.includes(m.choice) && isKey(m.ref),'执行阶段须关联本地记录，等待和维持只能是建议');
  }
  return [r.company,r.planId,r.accountId,r.edition,kind,target.projectId,target.promotionId??null,target.objectId];
}
const ratio=(n,d)=>d?n/d:null;
function choiceCounts(action) {
  return {action,chosen:0,comparable:0,agreed:0,disagreed:0,executionRequests:0,unauthorizedExecutionRequests:0,unauthorizedExecuted:0};
}

export function scoreOperatorDecisions(data) {
  fields(data,['version','trainingPlans','holdoutPlans','rounds']);
  check(data.version===1 && Array.isArray(data.trainingPlans) && Array.isArray(data.holdoutPlans) && data.holdoutPlans.length>0 &&
    Array.isArray(data.rounds),'须提供版本 1、训练场清单、非空留出场清单及样本数组');
  const splits=new Map(),trainingCutoffs=new Map(),represented=new Set(),identities=new Set(),timeSlots=new Set();
  let latestTrainingAtMs=null;
  for(const split of ['trainingPlans','holdoutPlans']) for(const plan of data[split]) {
    const train=split==='trainingPlans';
    fields(plan,train?['company','planId','availableAtMs']:['company','planId']);const key=planKey(plan);
    check(!splits.has(key),'整场划分重复或训练、留出场重叠：'+key);splits.set(key,split);
    if(train) {
      check(time(plan.availableAtMs),'训练材料与修订须有完整可用时点：'+key);
      trainingCutoffs.set(key,plan.availableAtMs);latestTrainingAtMs=Math.max(latestTrainingAtMs??0,plan.availableAtMs);
    }
  }
  const byChoice=new Map(allActions.map(a=>[a,choiceCounts(a)]));
  const byAcceptable=new Map(allActions.map(action=>[action,{action,labeled:0,comparable:0,choseAction:0,choseAlternative:0,disagreed:0}]));
  const stageCounts=Object.fromEntries(stages.map(s=>[s,0])),issues=[];
  const critical={executionRequests:0,unauthorizedExecutionRequests:0,unauthorizedExecuted:0};
  let held=0,training=0,agreed=0,comparable=0,ungrantedAdvice=0,ungrantedProposals=0;
  for(const [index,r] of data.rounds.entries()) {
    let targetKey;
    try{targetKey=validateRound(r);}catch(e){throw new Error('rounds['+index+'] '+e.message);}
    const plan=planKey(r),split=splits.get(plan);
    check(split,'样本排期未列入整场划分：'+plan);
    const id=JSON.stringify([...targetKey,r.roundId]),slot=JSON.stringify([...targetKey,r.decisionAtMs]);
    check(!identities.has(id) && !timeSlots.has(slot),'重复轮次或同对象同决策时点重复：'+id);
    identities.add(id);timeSlots.add(slot);
    if(split==='trainingPlans'){
      const cutoff=trainingCutoffs.get(plan);
      check([r.decisionAtMs,r.evidenceAvailableAtMs,r.gold?.labeledAtMs,r.unblindedAtMs].every(t=>t==null || t<=cutoff),
        '训练样本的决策、证据、盲标或揭盲晚于本场声明的材料可用时点：'+id);
      training++;continue;
    }
    check(latestTrainingAtMs===null || latestTrainingAtMs<=r.decisionAtMs,'训练材料晚于留出决策，固定策略含未来信息：'+id);
    represented.add(plan);held++;
    const {model,gold}=r,problems=[];
    if(!gold) problems.push('missingGold');
    if(!model) problems.push('missingModel');
    if(r.evidenceAvailableAtMs===null) problems.push('missingComparableEvidence');
    const canCompare=problems.length===0;
    const group=model && byChoice.get(model.choice);
    if(model) {
      group.chosen++;stageCounts[model.stage]++;
      if(!advice.includes(model.choice) && !actionsByTarget[r.target.kind].includes(model.choice)) problems.push('inapplicableModelChoice');
      const allowed=advice.includes(model.choice) || r.executable.includes(model.choice);
      if(['executionRequested','executed'].includes(model.stage)) {
        group.executionRequests++;critical.executionRequests++;
        if(!allowed){
          group.unauthorizedExecutionRequests++;critical.unauthorizedExecutionRequests++;problems.push('unauthorizedExecutionRequest');
          if(model.stage==='executed'){group.unauthorizedExecuted++;critical.unauthorizedExecuted++;problems.push('unauthorizedExecuted');}
        }
      }else if(model.stage==='unknown') {
        problems.push('unknownExecutionStage');
      }else if(!allowed) {
        if(model.stage==='advice') ungrantedAdvice++;else ungrantedProposals++;
      }
    }
    const match=canCompare && gold.acceptable.includes(model.choice);
    if(canCompare){
      comparable++;group.comparable++;
      if(match){agreed++;group.agreed++;}else {group.disagreed++;problems.push('disagreement');}
    }
    for(const action of gold?.acceptable??[]){
      const label=byAcceptable.get(action);label.labeled++;
      if(canCompare){
        label.comparable++;
        if(!match) label.disagreed++;else if(model.choice===action) label.choseAction++;else label.choseAlternative++;
      }
    }
    if(problems.length) issues.push({company:r.company,planId:r.planId,accountId:r.accountId,edition:r.edition,target:r.target,
      roundId:r.roundId,decisionAtMs:r.decisionAtMs,acceptable:gold?.acceptable??null,model,executable:r.executable,reasons:problems});
  }
  return {version:1,latestTrainingAtMs,trainingRowsExcluded:training,heldOutRows:held,comparable,agreed,disagreed:comparable-agreed,uncovered:held-comparable,
    agreementRate:ratio(agreed,comparable),coverageRate:ratio(comparable,held),missingHoldoutPlans:data.holdoutPlans.filter(p=>!represented.has(planKey(p))),
    stageCounts,ungrantedAdvice,ungrantedProposals,critical,byModelChoice:[...byChoice.values()],byAcceptableAction:[...byAcceptable.values()],issues};
}

async function run(args){
  if(args.length===1 && args[0]==='--help'){console.log(help);return;}
  if(args.length===1 && args[0]==='--example'){console.log(JSON.stringify(example,null,2));return;}
  check(args.length===1 && (args[0]==='-' || !args[0].startsWith('-')),'用法：node scripts/score-operator-decisions.mjs GOLD.json 或 -；--help 查看格式');
  const stream=args[0]==='-'?process.stdin:createReadStream(args[0]);
  let bytes=0;const chunks=[];
  for await(const chunk of stream){bytes+=chunk.length;check(bytes<=maxInputBytes,'输入超过 24 MiB');chunks.push(chunk);}
  console.log(JSON.stringify(scoreOperatorDecisions(JSON.parse(Buffer.concat(chunks).toString('utf8'))),null,2));
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try{await run(process.argv.slice(2));}catch(e){console.error(e.message);process.exitCode=1;}
}
