import {e,num,yuan,stamp,label,need,bound,plain,lines,facts,btn,form,input,select,val,query,boundSet,check,localTime,amount} from './delivery-ui.mjs';
const sends={expand:'可核对放量条件',maintain:'维持',limit:'限制放量',investigate:'待查'};
const cover=v=>v===true?'完整':v===false?'部分覆盖':'未知';
const windows=w=>Number.isSafeInteger(w?.from)&&Number.isSafeInteger(w?.to)?stamp(w.from)+' 至 '+stamp(w.to):'缺少可比交集';
const gapBlock=g=>g?.length?'<section class="delivery-gaps"><h4>数据缺口</h4>'+lines(g)+'</section>':'';
const metricRows=m=>[['覆盖户数',num(m?.coveredAccounts)+' / '+num(m?.totalAccounts)],['覆盖率',typeof m?.accountCoverageRate==='number'&&m.accountCoverageRate>=0&&m.accountCoverageRate<=1?(m.accountCoverageRate*100).toFixed(1)+'%':'—'],['可比窗口数',num(m?.comparableWindows)],['判断条数',num(m?.decisionCount)],
  ['判断延迟',Number.isSafeInteger(m?.decisionDelayMs)?num(m.decisionDelayMs)+' 毫秒':'—'],['已发布父项目追评',num(m?.parentProjectReviewCount)],['已核实暂停',num(m?.verifiedPauses)],['可比较的暂停',num(m?.comparablePauses)],['暂停后有归因回补',num(m?.pausesWithLaterPaid)]];
const rejections=m=>m?.rejections?.length?'<h4>人工否决原因</h4>'+lines(m.rejections.map(v=>num(v.count)+' 次 · '+v.reason)):'';
const editions={standard:'智擎版项目',marketing:'标准版单元'};
const countRows=(s,edition=s.metricsEdition)=>[['本组数字采用版别',label(editions,edition,'—')],['平台归因付费次数',num(s.platformAttributedPaid)],['商户实际出单','未接入'],['同窗可比消耗',yuan(s.attributedSpendFen)],['归因每单成本',yuan(s.attributedCostFen)]];
const textList=xs=>Array.isArray(xs)?xs.map(r=>typeof r==='string'?r:plain(r)?r.ref??r.evidenceId??r.id:null).filter(x=>typeof x==='string'):[];
function insight(r,plan) {
  need(plain(r)&&Array.isArray(r.accounts)&&r.accounts.every(a=>bound(plan,a)));
  return `<header class="dl-title"><p class="meta">整场读数 · ${e(stamp(r.asOf))}</p><h3>${e(label(sends,r.disposition,'等待可核实读数'))}</h3></header>
    <div class="tools">${btn('跨户额度试算','allocation-open')}</div>
    ${lines(r.reasons)}${gapBlock(r.gaps)}
    ${facts([['比较的时间交集',windows(r.commonWindow)],['剩余时长',Number.isSafeInteger(r.remainingSec)?Math.ceil(r.remainingSec/60)+' 分钟':'—'],
      ['覆盖',cover(r.complete)],['比较版别',label(editions,r.commonWindow?.edition,'—')],['共同窗口归因付费',num(r.platformAttributedPaid)],['共同窗口消耗',yuan(r.attributedSpendFen)],['共同窗口归因每单成本',yuan(r.attributedCostFen)],['证据有效至',stamp(r.expiresAt)],['实耗警戒线',yuan(r.risk?.spendAlertFen)],['距警戒线',yuan(r.risk?.remainingAlertFen)],['按当前速率预计触线',stamp(r.risk?.projectedExhaustionAt)],
      ['已授权的配置额度',yuan(r.budget?.authorizedFen)],['可用配置额度',yuan(r.budget?.availableFen)],['正在预占的调整额',yuan(r.budget?.reservedDeltaFen)]])}
    <p class="meta">预测仅供复查。缺少归属或共同窗口时，按户查看证据。贡献按同一版别、可比窗口内已观测对象的消耗计算。</p><h3>分户贡献</h3>
    ${r.accounts.map(a=>`<article class="delivery-record"><strong>户号 ${e(a.accountId)}</strong>${facts([['整户本场观测增量',yuan(a.observedSpendFen)],['同版同窗消耗占比',Number.isSafeInteger(a.contributionBps)?(a.contributionBps/100).toFixed(2)+'%':'—'],['读数',cover(a.complete)+(a.fresh===true?' · 有效':a.fresh===false?' · 时效不足':'')],
      ['可比时间',windows(a.window)],['窗口消耗',yuan(a.window?.spendFen)],['平台归因付费',num(a.window?.paid)],['归因每单成本',yuan(a.window?.costFen)]])}${lines(a.gaps)}</article>`).join('')}
    <h3>诊断与引用</h3>${(r.diagnostics||[]).filter(d=>!d.accountId||plan.accountIds.includes(d.accountId)).map(d=>`<div class="delivery-record"><strong>${d.kind==='material'?'同父素材观察':'共同因素待查'}</strong>
      <p>${e([d.accountId,d.projectId,d.unitId,d.materialId].filter(Boolean).join(' / '))}</p><p>${e(d.reason)}</p>${lines(textList(d.refs))}</div>`).join('')||'<p class="meta">暂无可定位的共同因素或异常素材。</p>'}${lines(textList(r.refs))}
    ${btn('刷新整场判断','open')}`;
}

const allocationPath='insights/allocation-preview';
function allocationPanel(r,plan,intent,enteredAmount='') {
  need(r?.planId===plan.id && r.company===plan.company && r.simulation===true &&
    ['ready','blocked','choose','simulated'].includes(r.status) && Array.isArray(r.accounts) && r.accounts.every(a=>bound(plan,a)) &&
    Array.isArray(r.blockers) && Array.isArray(r.candidates) && r.candidates.every(id=>r.accounts.some(a=>a.accountId===id)));
  const eligible=r.accounts.filter(a=>Number.isSafeInteger(a.configuredFen));
  const options=eligible.map(a=>[a.accountId,a.accountId]);
  const canEnter=eligible.length>=2 && (r.status!=='blocked'||intent||r.blockers.some(x=>x.code==='noPair'));
  const s=r.scenario;
  if (r.status==='simulated') need(s && intent?.toAccountId && s.fromAccountId===intent.fromAccountId &&
    s.toAccountId===intent.toAccountId && s.amountFen===intent.amountFen && Array.isArray(s.accounts) &&
    s.accounts.length===2 && s.accounts[0]?.accountId===s.fromAccountId && s.accounts[1]?.accountId===s.toAccountId);
  const candidateList=intent && r.status!=='simulated' && r.candidates.length?
    `<h4>合格接收户</h4><div class="tools">${r.candidates.map(id=>
      btn('选 '+id+' 试算','allocation-pick','data-account-id="'+e(id)+'"')).join('')}</div>`:'';
  return `<section class="dl-section" aria-label="跨户额度试算">
    <header class="dl-title"><p class="meta">本机模拟 · ${e(stamp(r.asOf))}</p><h3>跨户额度试算</h3></header>
    <p class="note">只演算本场固定配置额度。金额由运营填写，真实调整须另行授权。平台归因成本只描述已观察的窗口。</p>
    <div class="tools">${btn('返回整场判断','open')}${btn('更新试算依据','allocation-open')}</div>
    ${canEnter?form('allocation-calculate',`<div class="policy-grid">
      ${select('转出户','fromAccountId',[['','请选择'],...options],intent?.fromAccountId,'required')}
      ${select('接收户','toAccountId',[['','先查看合格候选'],...options],intent?.toAccountId)}
      ${input('转移配置额度（元）','amount','text','inputmode="decimal" maxlength="17" required value="'+e(enteredAmount)+'"')}</div>`,'运行模拟') :''}
    <div data-allocation-result>
      ${lines(r.blockers.map(x=>x.message))}${candidateList}
      ${r.status==='simulated'?`<section class="delivery-record"><h4>模拟结果</h4>
        ${facts([['转出户',s.fromAccountId],['接收户',s.toAccountId],['转移配置额度',yuan(s.amountFen)],
          ['转出户当前额度',yuan(s.accounts[0].beforeFen)],['接收户当前额度',yuan(s.accounts[1].beforeFen)],
          ['转出户模拟后保留',yuan(s.accounts[0].afterFen)],['接收户模拟后额度',yuan(s.accounts[1].afterFen)]])}</section>`:''}
    </div>
    ${r.budget?`<section class="delivery-record"><h4>本场试算依据</h4>${facts([
      ['整场固定配置上限',yuan(r.budget.authorizedFen)],['各户固定配置合计',yuan(r.budget.configuredFen)],
      ['扣除原预占后的未分配额度',yuan(r.budget.unallocatedFen)],['原指令预占上调额',yuan(r.budget.reservedDeltaFen)],
      ['成熟共同窗口',windows(r.commonWindow)],['观察版别',label(editions,r.commonWindow?.edition,'—')],
      ['归因每单成本目标',yuan(r.targetCostFen)],['本次读数有效至',stamp(r.expiresAt)]])}
      ${r.commonWindow?`<p class="meta">来源为平台浏览器读数，已过本场确认的 ${e(num(r.commonWindow.lagSec))} 秒回传延迟。成本按原始消耗和归因付费次数比较，显示到分。</p>`:''}</section>`:''}
    ${r.accounts.length?`<details><summary>分户配置、预占与实耗</summary>${r.accounts.map(a=>`<article class="delivery-record"><strong>户号 ${e(a.accountId)}</strong>${facts([
      ['当前固定配置额度',yuan(a.configuredFen)],['已占项目上限',yuan(a.occupiedProjectFen)],['未决冻结的原户额度',yuan(a.heldAllocationFen)],
      ['未决预算笔数',num(a.pendingBudgetCount)],['未决上调预占额',yuan(a.pendingIncreaseFen)],['须保留的配置下限',yuan(a.retainedFloorFen)],
      ['可调配的配置额度上限',yuan(a.transferableFen)],['整户本场观测实耗增量',yuan(a.observedSpendFen)],
      ['同窗入选对象消耗',yuan(a.window?.spendFen)],['同窗平台归因付费',num(a.window?.paid)],['归因每单成本',yuan(a.window?.costFen)]])}
      ${lines(textList(a.window?.refs))}</article>`).join('')}</details>`:''}
  </section>`;
}
function summary(r,plan,replay=false) {
  need(r.planId===plan.id && Array.isArray(r.accounts)&&r.accounts.every(a=>bound(plan,a)));
  return `<section><h3>${replay?'截至该时点的记录':'本场经营摘要'}</h3>${facts([['统计截至',stamp(r.asOf)],...countRows(r),...metricRows(r.metrics)])}
    <p class="meta">暂停后有归因回补仅表示后来收到平台归因付费，无法据此认定误停。</p>${gapBlock(r.gaps)}${!replay&&plain(r.currentCommonWindow)?'<section class="delivery-record"><h4>当前共同窗口</h4><p class="meta">这些为当前整场判断的同版读数，未计入历史回放或归档金额。</p>'+facts([['比较时段',windows(r.currentCommonWindow.commonWindow)],['整窗覆盖',cover(r.currentCommonWindow.complete)],['回传',r.currentCommonWindow.mature===true?'已过确认延迟':'成熟度尚未核实'],...countRows(r.currentCommonWindow,r.currentCommonWindow.commonWindow?.edition)])+lines(r.currentCommonWindow.gaps)+'</section>':''}<details><summary>分户与引用证据</summary><p class="meta">全场按覆盖户数较多的一版汇总，覆盖相同时优先智擎版。两版单列。</p>${r.accounts.map(a=>`<div class="delivery-record"><strong>户号 ${e(a.accountId)}</strong>${facts(countRows(a,r.metricsEdition))}${Object.entries(editions).filter(([key])=>plain(a.byEdition?.[key])).map(([key,title])=>`<section><h4>${title}</h4>${facts([['可比窗口数',num(a.byEdition[key].windows)],['覆盖时段',windows(a.byEdition[key])],...countRows(a.byEdition[key],key).slice(1)])}</section>`).join('')}${lines(a.gaps)}</div>`).join('')}
    ${lines(textList(r.evidence))}${(r.evidence??[]).filter(x=>x.kind==='parentReview'&&(!x.accountId||plan.accountIds.includes(x.accountId))).map(x=>`<p>父项目观察 ${e(x.projectId)} · ${e(x.evidenceId)} · ${e(x.status)}。只描述同期父项目。</p>`).join('')}</details>
    ${rejections(r.metrics)}</section>`;
}
const phases=[['all','全场'],['prelive','开播前'],['live','直播中'],['postlive','下播后']];
const bases=[['platformAttributedPaid','平台归因付费'],['merchantOrders','商户实际出单（未接入）']];
export function createPanel(c) {
  const {plan}=c;let args={},lastTime='',anchor=plan.anchor||'',goal='',reports=[],reference=null,saved=null,localOnly=false,revokeMode=null;
  const allocationForm='[data-dl-form="allocation-calculate"]';
  const clearAllocationResult=()=>c.root.querySelector('[data-allocation-result]')?.replaceChildren();
  if (c.tool==='insights') c.root.addEventListener('input',event=>{
    if (event.target.closest(allocationForm)) clearAllocationResult();
  });
  async function readAllocation(intent) {
    try {return await c.request(allocationPath,intent);}
    catch (error) {
      if ([401,403,404].includes(error.status) && c.root.querySelector('[data-allocation-result]'))
        c.show(`<div class="tools">${btn('返回整场判断','open')}${btn('更新试算依据','allocation-open')}</div>`);
      throw error;
    }
  }
  async function simulateAllocation(el) {
    clearAllocationResult();
    const fromAccountId=val(el,'fromAccountId'),toAccountId=val(el,'toAccountId'),enteredAmount=val(el,'amount');
    need(plan.accountIds.includes(fromAccountId)&&(!toAccountId||plan.accountIds.includes(toAccountId)&&toAccountId!==fromAccountId),'请选择本场两个不同的投放户。');
    const intent={fromAccountId,amountFen:amount(enteredAmount),...(toAccountId&&{toAccountId})};
    const response=await readAllocation(intent);
    if (response?.accounts?.length && (val(el,'fromAccountId')!==fromAccountId || val(el,'toAccountId')!==toAccountId || val(el,'amount')!==enteredAmount)) return;
    return c.show(allocationPanel(response,plan,intent,enteredAmount));
  }
  const summarize=async(part,params,replay=false)=>{
    const r=await c.request(query(part,params));
    need(!replay || r.asOf===params.asOf,'回执不属于所选回放时点，请重新读取。');
    need((!params.phase||r.phase===params.phase)&&(!params.basis||r.basis===params.basis)&&(!params.accountId||r.accounts?.every(a=>a.accountId===params.accountId)),'经营回执不属于所选账户、阶段或口径。');
    show(summary(r,plan,replay));return r;
  };
  function show(content) {
    const accountOptions=[['','全部投放户'],...plan.accountIds.map(id=>[id,id])];
    const filters=`<div class="policy-grid">${select('投放户','accountId',accountOptions,args.accountId)}${select('经营阶段','phase',phases,args.phase)}${select('数据口径','basis',bases,args.basis)}</div>`;
    c.show(`<p class="note">平台记录广告归因付费。商户实际出单尚未接入，平台次数不会填入商户列。</p>${content}
      ${saved?'<p class="note">已冻结归档版本 '+e(saved.revision)+' · '+e(stamp(saved.recordedAt))+'</p>':''}
      <section class="dl-section"><h3>查询与回放</h3><form class="form" data-dl-form="query">${filters}
        ${input('回放时点','asOf','datetime-local','step="1" max="'+e(localTime(Date.now()))+'" value="'+e(lastTime)+'"')}<div class="tools">
        <button type="submit" class="btn" value="summary" data-query="summary">查询本场</button><button type="submit" class="btn" data-query="replay">按时点回放</button></div></form></section>
      <section class="dl-section"><h3>历史参考与留出评估</h3>${form('history','<div class="policy-grid">'+input('检索主播','anchor','text','maxlength="80" value="'+e(anchor)+'"')+input('检索目标','goal','text','maxlength="180" value="'+e(goal)+'"')+'</div>','检索历史复盘')}
      <p class="meta">仅检索在本场开场前已冻结、且在本场历史分享范围内的参考。留出对照单列缺口。</p></section>
      ${plan.status==='ended'||Date.parse(plan.endsAt)<=Date.now()?btn('冻结本场复盘','archive-view'):''}`);
  }
  return async function handle(act,el,submitter) {
    if(c.tool==='insights') {
      if(act==='allocation-open') {
        clearAllocationResult();
        return c.show(allocationPanel(await readAllocation(),plan));
      }
      if(act==='allocation-calculate') return simulateAllocation(el);
      if(act==='allocation-pick') {
        const form=c.root.querySelector(allocationForm);
        form.elements.toAccountId.value=el.dataset.accountId;
        return simulateAllocation(form);
      }
      const res=await c.request('insights');return c.show(insight(res.insights??res,plan));
    }
    if(act==='open')return summarize('business',args);
    if(act==='query') {
      args={accountId:val(el,'accountId'),basis:val(el,'basis'),phase:val(el,'phase')};lastTime=val(el,'asOf');
      if(submitter?.dataset.query==='replay'){
        const asOf=Date.parse(lastTime);need(Number.isSafeInteger(asOf)&&asOf<=Date.now(),'请选择已经过去的回放时点。');
        return summarize('business/replay',{...args,asOf},true);
      }
      return summarize('business',args);
    }
    if(act==='history'){
      anchor=val(el,'anchor');goal=val(el,'goal');const q=c.root.querySelector('[data-dl-form=query]');
      args={accountId:val(q,'accountId'),basis:val(q,'basis'),phase:val(q,'phase')};lastTime=val(q,'asOf');
      return history();
    }
    if(act==='revoke-view'){
      need(localOnly);const m=await c.request('mode?mode=suggest');
      need(m.planId===plan.id && typeof m.revision==='string' && m.mode==='observe' && boundSet(plan,m.accounts),'当前排期模式或范围有变化，请重新核对。');
      revokeMode=m;
      c.show(form('revoke-local',facts([['排期',plan.id],['当前版本',m.revision],['已有待处理复盘预约',num(m.pendingReviews??0)]])+
        '<p class="alert">将按当前版本关闭本场 AI，撤回自然到期后保留的本机历史比较，并撤回本场尚未完成的复盘预约。不会关停广告。</p>'+
        check('确认撤回本机历史比较','ack','required'),'确认撤回比较')+btn('返回经营摘要','open'));return;
    }
    if(act==='revoke-local'){
      need(localOnly && revokeMode && el.elements.ack.checked);
      const m=await c.request('mode',{expectedRevision:revokeMode.revision,mode:'observe'});
      need(m.planId===plan.id && m.mode==='observe' && typeof m.revision==='string');
      revokeMode=null;return history('本机历史比较已撤回。');
    }
    async function history(notice=''){
      const r=await c.request(query('business/history',{...args,anchor,goal,limit:25}));localOnly=r.localOnly===true;
      need(Array.isArray(r.references));reports=r.references;
      show(`<h3>已冻结的历史参考</h3>${notice?'<p class="note">'+e(notice)+'</p>':''}${localOnly?btn('撤回本机历史比较','revoke-view'):''}${r.localOnly===true?'<p class="note">这场已自然到期，先前获准的参考仅限本机对照。关闭 AI 或撤回后不再可用，也不会用于模型分享。</p>':''}${reports.map((p,i)=>`<article class="delivery-record"><strong>${e(p.anchor)} · ${e(p.goal)}</strong>
        ${facts([['参考排期',p.planId],['归档版本',p.revision],['冻结时刻',stamp(p.recordedAt)],...countRows(p.summary??{})])}
        ${btn('与本场作留出对照','evaluate','data-index="'+i+'"',p.planId===plan.id)}</article>`).join('')||'<p class="meta">本次检索没有可分享的历史参考。</p>'}${gapBlock(r.gaps)}`);return;
    }
    if(act==='evaluate'){
      reference=reports[Number(el.dataset.index)];need(reference && typeof reference.planId==='string' && reference.planId!==plan.id);
      const r=await c.request(query('business/evaluation',{...args,referencePlanId:reference.planId}));need(r.holdout?.planId===plan.id && r.reference?.planId===reference.planId,'留出场次或参考场次与所选范围不符。');
      show(`<h3>留出场次与参考场次</h3><p>${r.holdoutComplete===true?'本场已结束，以下为留出评估。':'本场完整结算尚未核实，当前为阶段结果。'}</p>${facts([['留出场次',plan.id],['参考排期',reference.planId],['参考版本',r.reference?.revision??reference.revision]])}
        <div class="delivery-compare">${[['本场留出',r.holdout],['历史参考',r.reference]].map(([title,p])=>`<section><h4>${title}</h4>${facts([...countRows(p?.summary??p??{}),...metricRows(p?.metrics??p?.summary?.metrics)])}${rejections(p?.metrics??p?.summary?.metrics)}</section>`).join('')}</div>
        ${gapBlock(r.gaps)}<p class="meta">记录为历史观察。没有可比对照时，无法判定策略带来的收益变化。</p>`);return;
    }
    if(act==='archive-view'){
      c.show(form('archive','<p>按当前可见证据冻结本场复盘，作为后续历史检索的版本。</p>','确认归档')+btn('返回本场摘要','open'));return;
    }
    if(act==='archive'){
      const slot='business/archive',r=await c.confirm('business/archive',{requestKey:c.key(slot)},{retryConflict:true});need(r.planId===plan.id && Number.isSafeInteger(r.revision)&&r.revision>0);saved=r;c.releaseKey(slot);
      show('<h3>本场复盘已归档</h3>');return summarize('business',args);
    }
    throw new Error('未知经营查询');
  };
}
