import {kinds,directions,stages,e,yuan,num,stamp,label,need,bound,plain,facts,btn,form,check,query,objectKey,idString,lines} from './delivery-ui.mjs';

const switchWord=v=>v===true?'开启':v===false?'暂停':'—';
const showValue=(kind,v)=>['budget','bid'].includes(kind)?yuan(v):['materialSwitch','premiumSwitch'].includes(kind)?switchWord(v):
  kind==='premiumRate'&&typeof v==='string'?v+'%':typeof v==='string'?v:'—';
function fieldsFor(p) {
  const q=p.proposal??p,kind=p.kind,valueKey=kind==='budget'||kind==='bid'?'Fen':kind==='premiumRate'?'Rate':'Enabled';
  return [['动作',label(kinds,kind)],['户号',p.accountId],['智擎父项目',p.projectId],
    ...(q.materialId?[['视频素材',q.materialId]]:[]),...(q.taskId?[['溢价任务',q.taskId]]:[]),
    ['方向',label(directions,p.direction??q.direction,'见原值与目标')],['当前证据原值',showValue(kind,q['expected'+valueKey])],['建议目标',showValue(kind,q['target'+valueKey])],
    ...(valueKey==='Fen' && Number.isSafeInteger(q.targetFen)&&Number.isSafeInteger(q.expectedFen)?[['差额',yuan(q.targetFen-q.expectedFen)]]:[]),
    ...(q.effective?[['生效方式',q.effective==='now'?'立即':q.effective]]:[])];
}
const signedBid=p=>p.kind!=='bid'||(typeof p.evidence?.bidTerms?.optimizationGoal==='string' && p.evidence.bidTerms.optimizationGoal.trim() && typeof p.evidence.bidTerms.pricingBasis==='string' && p.evidence.bidTerms.pricingBasis.trim() && Number.isSafeInteger(p.evidence.bidTerms.stepFen)&&p.evidence.bidTerms.stepFen>0);
const mayConfirm=p=>p?.permission?.allowed===true&&signedBid(p);
const draftBlocks=d=>!!d && (d.handoff===true || ['handoff','skipped','failed','blocked'].includes(d.status) || d.preview?.platformValid===false || d.cleanup?.cleaned===false);
function bidImpact(p,details) {
  if(p.kind!=='bid')return '';
  const effects=details?details.impact:p.evidence?.bidEffects,terms=details?details.bidTerms:p.evidence?.bidTerms,group=p.evidence?.premiumImpact;
  const n=details?.impactCount??(Array.isArray(effects)?effects.length:null);
  return `<section class="delivery-record"><h4>${details?'本次试填的计价信息与影响':'冻结提案的计价信息与影响'}</h4>${!details&&!signedBid(p)?'<p class="alert">冻结证据缺少优化目标、计价口径或步长。可核对草稿，无法提交本笔。</p>':''}${facts([['优化目标',terms?.optimizationGoal],['计价口径',terms?.pricingBasis],['平台步长',yuan(terms?.stepFen)],['任务盘点时刻',stamp(group?.readAt)],['关联任务数',num(n)]])}
    ${Array.isArray(effects)?effects.slice(0,100).map(t=>`<p>任务 ${e(t.taskId)} · ${e(switchWord(t.enabled))} · 平台状态 ${e(t.status??'待核')} · 配置出价 ${e(yuan(t.oldTaskFen))} → ${e(yuan(t.newTaskFen))} · 条件有效出价 ${e(yuan(t.oldEffectiveFen))} → ${e(yuan(t.newEffectiveFen))} · ${t.premiumApplies===true?'任务生效且受众匹配时采用溢价':t.premiumApplies===false?'按基础出价':'溢价影响待核'}</p>`).join('')||(n===0?'<p>已核实无关联任务。</p>':''):'<p>关联任务影响待核，不能把缺少清单视为零任务。</p>'}
    ${details?.impactTruncated||n>100?'<p>仅展示前 100 条任务影响，请结合完整盘点核对。</p>':''}</section>`;
}
function evidence(p) {
  const v=p.evidence??{},a=v.assetEvidence;
  return facts([['冻结证据轮次',v.evidenceRoundId??p.roundId],['上一轮',v.previousId],['API 读数时刻',stamp(v.apiAt)],
    ...(a?[['实测对象',a.name??a.materialId??a.taskId],...(p.kind==='materialSwitch'?[['同父可投素材数',num(a.enabledCount)],['原停投原因',a.stopReason]]:
      [['项目基价',yuan(a.parentBidFen)],['平台原任务价',yuan(a.taskBidFen)],['任务出价方式',label({percent:'按百分比',absolute:'指定金额'},a.pricingMode)],['任务溢价比例',a.rate!=null?String(a.rate)+'%':'—'],['原任务开关',switchWord(a.enabled)],['原平台状态',a.status],
        ...(p.kind==='premiumRate'?[['按父价预计目标任务价',yuan(a.projectedTaskBidFen)],['预计任务价差',yuan(a.deltaTaskBidFen)]]:[]),
        ...[['regions','地域'],['genders','性别'],['ages','年龄']].filter(([k])=>Array.isArray(a.audience?.[k])).map(([k,l])=>[l,a.audience[k].join('、')||'未指定'])])]:[])])+ (p.kind==='premiumRate'?'<p class="meta">调整比例不会重新开启已暂停的任务。预计任务价须经平台计算金额复核，实际应用取决于任务状态与受众匹配。</p>':'');
}
function cleared(draft) {
  if(!draft)return '—';const c=draft.cleanup??draft.preview?.cleanup;
  return draft.handoff||draft.status==='handoff'||c?.cleaned===false?'需人工接手，已保留现场':c?.cleaned===true||c==='cancelled'?'已取消本次草稿':c?.note||'待核实';
}
function stage(row) {
  const got=row.observed!==null&&row.observed!==undefined;
  if(row.status==='verified'&&!got)return '回读值缺失，待核实';
  return label(stages,row.status,'状态待核');
}
function parentReview(row) {
  const r=row.review;if(!r || r.scope!=='parentProject' || r.projectId!==row.projectId || r.kind!==row.kind)return '';
  const window=w=>w?stamp(w.from)+' 至 '+stamp(w.to)+' · 消耗 '+yuan(w.spendFen)+' · 平台归因付费 '+num(w.paid)+' · 归因每单成本 '+yuan(w.costFen):'缺少可比窗口';
  return `<section class="dl-section"><h4>父项目同期观察</h4><p class="meta">观察对象是智擎父项目 ${e(row.projectId)}，不能据此推断素材或任务本身效果。</p>
    ${facts([['观察状态',label({waiting:'等待回传',comparable:'可比较',insufficient:'证据不足',confounded:'存在同期干扰'},r.status)],['依据',r.reason],['窗口 / 回传延迟（秒）',num(r.windowSec)+' / '+num(r.lagSec)],
      ['生效时间',stamp(r.effectiveAt)],['观察截至',stamp(r.observedUntil)],['到期核对',stamp(r.dueAt)],['之前',window(r.before)],['之后',window(r.after)],['证据编号',r.evidenceId],['证据版本',r.revision]])}</section>`;
}
function receipt(row,buttons=true) {
  return `<article class="delivery-record"><h4>${e(label(kinds,row.kind))} · ${e(stage(row))}</h4>${facts([['户号 / 父项目',row.accountId+' / '+row.projectId],['原请求键',row.requestKey],['来源',label({confirmed:'人工逐笔确认',confirm:'人工逐笔确认',auto:'本场自动授权'},row.source)],
    ['实际点击',row.clicked===true?'已记录点击':row.clicked===false?'未点击':'待核实'],['独立回读',showValue(row.kind,row.observed)],['下次只读复查',stamp(row.recheckAt)],['说明',row.note||'—']])}
    ${parentReview(row)}${buttons?'<div class="tools">'+(row.status==='uncertain'?btn('按原键复核','reconcile','data-key="'+e(row.requestKey)+'"'):'')+
    (['queued','running','uncertain'].includes(row.status)?btn('撤销后续派发','cancel-preview','data-key="'+e(row.requestKey)+'"'):'')+'</div>':''}</article>`;
}
const proposalId=p=>p.proposalId??p.id;
function capabilityRows(value) {
  // Release settings only describe server availability. They grant no account rights.
  if(!Array.isArray(value))return [];
  return value.filter(c=>plain(c)&&Object.hasOwn(kinds,c.kind)&&Object.hasOwn(directions,c.direction)).map(c=>label(kinds,c.kind)+' · '+label(directions,c.direction)+' · 逐笔'+(c.confirmed===true?'已放行':'关闭')+' · 自动'+(c.automatic===true?'已放行':'关闭'));
}
export function createPanel(c) {
  const {plan}=c;let list,proposal,draft,activeRows=[],payload=null,action;
  async function open(cursor) {
    const result=await c.request(query('actions',{cursor}));
    need(Array.isArray(result.proposals)&&Array.isArray(result.actions)&&[...result.proposals,...result.actions].every(p=>bound(plan,p)));
    list=result;activeRows=result.actions;
    const caps=capabilityRows(result.capabilities);
    c.show(`<p class="note">新增动作按类型和方向独立放行，默认关闭。项目开关授权不会授予预算、出价、素材、溢价或创建权限。</p>
      <details><summary>服务端动作放行范围</summary>${lines(caps,'<p>未列出已放行的动作，请核对逐笔预览。</p>')}</details>
      <div class="dl-section"><h3>待核对提案</h3>${result.proposals.map(p=>`<article class="delivery-record"><strong>${e(label(kinds,p.kind))}</strong><p>户号 ${e(p.accountId)} · 智擎项目 ${e(p.projectId)}</p><p>${e((p.proposal??p).reason||'尚无理由记录')}</p>
        ${btn('核对提案','preview','data-id="'+e(proposalId(p))+'"')}</article>`).join('')||'<p class="meta">暂无结构化提案。历史文字建议可在判断记录中查看。</p>'}</div>
      <h3>操作回执</h3>${activeRows.map(r=>receipt(r)).join('')||'<p class="meta">尚无逐笔动作。</p>'}<div class="tools">${btn('刷新逐笔动作','open')}${result.nextCursor?btn('下一页提案','next'):''}</div>`);
  }
  function showPreview() {
    const p=proposal,q=p.proposal??p;const d=draft?.preview??draft;
    c.show(`<h3>${e(label(kinds,p.kind))}提案</h3>${facts([...fieldsFor(p),['判断依据',q.reason],['复查条件',q.reviewWhen],['授权版本',p.expectedRevision],['提案编号',proposalId(p)],['本次摘要',p.digest],['有效期至',stamp(p.expiresAt)]])}
      ${evidence(p)}${bidImpact(p)}${d?bidImpact(p,d):''}<p class="${p.permission?.allowed===true?'note':'alert'}">${mayConfirm(p)?'可逐笔核对。':'当前不可提交。'}${e(p.permission?.reason)}${p.requiresLastMaterialConfirmation?'<br>最后一条可投视频仍需运营单独勾选影响。':''}</p>
      ${p.draftIssue?'<p>试填条件 · '+e(p.draftIssue)+'</p>':''}${p.action?receipt(p.action):''}${d?`<section class="delivery-record"><h4>草稿未提交</h4>${facts([['原值',yuan(d.oldFen)],['目标',yuan(d.targetFen)],['试填值',yuan(d.draftFen)],
        ['平台校验',d.platformValid===true?'通过':d.platformValid===false?'未通过':'待核'],['平台提示',d.validationMessage||draft.note],['生效方式',d.effectiveMode],['预算方式',d.budgetMode],['现场恢复',cleared(draft)],['处理说明',draft.note]])}</section>`:''}
      <div class="tools">${btn('返回逐笔动作','open')}${p.canDraft===true&&['budget','bid'].includes(p.kind)?btn('试填金额草稿','draft'):''}
        ${!p.action&&p.kind!=='createPremium'?btn('逐笔确认','confirm-view','',!mayConfirm(p)||draftBlocks(draft)):''}</div>
      ${p.kind==='createPremium'?'<p>创建须在「模板与创建」核对冻结清单。</p>':''}`);
  }
  function showReceipt(row) {
    need(bound(plan,row)&&idString(row.requestKey));activeRows=[row];
    c.show(receipt(row)+btn('返回逐笔动作','open'));
  }
  return async function handle(act,el) {
    if(act==='open'||act==='next')return open(act==='next'?list.nextCursor:undefined);
    if(act==='preview') {
      const id=el.dataset.id,listed=list.proposals.find(p=>proposalId(p)===id);need(listed);
      const p=await c.request('actions/'+objectKey(id)+'/preview');
      need(bound(plan,p)&&proposalId(p)===id&&p.accountId===listed.accountId&&p.projectId===listed.projectId&&p.kind===listed.kind&&idString(p.digest)&&idString(p.expectedRevision));
      need(!p.action||bound(plan,p.action)&&p.action.accountId===p.accountId&&p.action.projectId===p.projectId);
      proposal=p;draft=null;payload=null;activeRows=p.action?[p.action]:[];return showPreview();
    }
    if(act==='preview-local')return showPreview();
    if(act==='draft') {
      need(proposal?.canDraft===true && ['budget','bid'].includes(proposal.kind));const path='actions/'+objectKey(proposalId(proposal))+'/draft';
      const res=await c.request(path,{expectedRevision:proposal.expectedRevision,digest:proposal.digest});
      need((res.submitted===false||res.preview?.submitted===false)&&res.submitted!==true&&res.preview?.submitted!==true,'未取得明确的未提交草稿回执，请核对当前工作区。');
      need((res.accountId==null||res.accountId===proposal.accountId)&&(res.projectId==null||res.projectId===proposal.projectId));
      draft=res;return showPreview();
    }
    if(act==='confirm-view') {
      need(mayConfirm(proposal)&&!draftBlocks(draft)&&!proposal.action&&proposal.kind!=='createPremium');
      const q=proposal.proposal??proposal,maybeLast=proposal.kind==='materialSwitch' && q.targetEnabled===false;
      c.show(`<h3>确认本笔实盘意图</h3>${facts([...fieldsFor(proposal),['有效期至',stamp(proposal.expiresAt)],['冻结摘要',proposal.digest]])}${evidence(proposal)}${bidImpact(proposal)}${draft?.preview?bidImpact(proposal,draft.preview):''}
        <p class="alert">提交后后台会重新核对原值、授权和证据。派发与平台回读分开记录。</p>
        ${form('confirm',(maybeLast?check('若实页核实为最后一条可投视频，我也确认暂停该素材，父项目可能失去可投视频','lastMaterial',proposal.requiresLastMaterialConfirmation===true?'required':''):'')+
          check('已核对本笔对象、原值和目标','confirmed','required'),'确认提交本笔',true)}${btn('返回提案','preview-local')}`);
      return;
    }
    if(act==='confirm') {
      need(mayConfirm(proposal)&&el.elements.confirmed.checked);
      const last=proposal.kind==='materialSwitch' && (proposal.proposal??proposal).targetEnabled===false && el.elements.lastMaterial?.checked;
      need(!proposal.requiresLastMaterialConfirmation || last,'请单独核对暂停最后一条可投视频的影响。');
      if(!payload)payload={expectedRevision:proposal.expectedRevision,digest:proposal.digest,requestKey:c.key('action/'+proposalId(proposal)+'/'+proposal.digest),...(last?{lastMaterialDigest:proposal.digest}:{})};
      for(const field of el.querySelectorAll('input'))field.disabled=true;
      const result=await c.confirm('actions/'+objectKey(proposalId(proposal))+'/confirm',payload),row=result.action??result;
      need(row.requestKey===payload.requestKey&&row.proposalId===proposalId(proposal)&&row.accountId===proposal.accountId&&row.projectId===proposal.projectId);
      return showReceipt(row);
    }
    if(act==='cancel-preview'||act==='reconcile') {
      action=activeRows.find(a=>a.requestKey===el.dataset.key);need(bound(plan,action));
      if(act==='cancel-preview'){
        c.show(receipt(action,false)+form('cancel',check('停止本笔后续派发，保留原回执','confirmed','required'),'确认撤销')+btn('返回逐笔动作','open'));return;
      }
    }
    if(act==='cancel'||act==='reconcile') {
      need(action&&(act==='cancel'?el.elements.confirmed.checked:action.status==='uncertain'));
      const r=await c.request('actions/'+objectKey(action.requestKey)+'/'+act,{}),row=r.action??r;
      need(row.requestKey===action.requestKey&&row.accountId===action.accountId&&row.projectId===action.projectId);
      return showReceipt(row);
    }
    throw new Error('未知逐笔动作');
  };
}
