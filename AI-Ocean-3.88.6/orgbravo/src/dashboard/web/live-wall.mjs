const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const integer = new Intl.NumberFormat('zh-CN');
const decimal = new Intl.NumberFormat('zh-CN', {minimumFractionDigits:2, maximumFractionDigits:2});
const clock = new Intl.DateTimeFormat('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
const dateTime = value => Number.isFinite(value) ? clock.format(value) : '—';
const count = value => Number.isFinite(value) ? integer.format(value) : '—';
const money = value => Number.isFinite(value) ? '¥'+decimal.format(value/100) : '—';
const editions = {standard:'智擎版',marketing:'标准版',both:'标准版与智擎版'};
export const broadcastLabels = {upcoming:'待开播',live:'开播中'};
export function liveBroadcast(plan,now=Date.now()) {
  const activity=plan.adActivity;
  if (!activity) return {status:plan.status,label:broadcastLabels[plan.status],note:''};
  const start=Date.parse(plan.startsAt),end=Date.parse(plan.endsAt);
  const scheduled=now<start?'upcoming':now<end?'live':'ended';
  // The server has already resolved same-account attribution across plans.
  // Retain the evidence timestamp when a browser tab displays a cached view.
  const readAt=activity.readAt;
  const recent=at=>safeCount(at) && at<=now && now-at<120_000;
  const ad=activity.source==='oceanengine-api' && activity.status==='active' && recent(readAt) &&
    Array.isArray(activity.evidence) && activity.evidence.find(row=>row && plan.accountIds?.includes(row.accountId) &&
      recent(row.readAt) && row.enabled===true && safeCount(row.deltaSpendFen) && row.deltaSpendFen>0 &&
      Object.hasOwn(entityDimensions,row.edition));
  if (ad) {
    const phase=scheduled==='upcoming'?'提前开播':scheduled==='ended'?'延长采集':'广告活动已核实';
    const note=phase+' · API 核实 '+ad.accountId+' 户的'+editions[ad.edition]+entityDimensions[ad.edition].name+' '+ad.id+
      ' 已开启，新增消耗 '+money(ad.deltaSpendFen)+' · 北京时间 '+inventoryClock.format(ad.readAt);
    return {status:'live',label:broadcastLabels.live,note};
  }
  const note=scheduled==='live'?'依据直播排期':activity.status==='unknown' && readAt!=null?activity.reason:'';
  return {status:scheduled,label:broadcastLabels[scheduled],note:note || ''};
}
const statuses = {pending:'等待读取',reading:'正在读取',missed:'排期内未取得采样',forbidden:'账户授权失效',baseline:'基线采样',ok:'已采样',
  partial:'部分读取',unchanged:'平台时间未更新',discontinuity:'数据断点',error:'读取失败',empty:'平台无数据'};
const receipts = {queued:'排队中',running:'正在处理',verified:'目标值已核实',unchanged:'已是目标值',uncertain:'待核实',
  failed:'执行失败',skipped:'已跳过'};
const sources = {auto:'AI 操作',manual:'人工操作',close:'下播关停'};
const requestSources = {auto:'AI 调控指令',manual:'人工指令',close:'下播关停'};
const collectionSources = {api:'API 报表采样',browser:'浏览器采样',fusion:'API 与浏览器'};
const analysisStates = {off:'本轮未启动后台分析',pending:'等待分析',running:'正在分析',failed:'分析失败',
  skipped:'已跳过分析',missing_evidence:'本分钟未分析',no_action:'本轮无操作',unknown:'分析状态未知'};
const decisionActions = {hold:'维持现状',wait:'等待数据',enable:'开启',pause:'暂停'};
const decisionStates = {no_action:'无操作',suggested:'未执行'};
const proposalActions = {budget:'预算草案',bid:'出价草案',create:'建投草案'};
const browserClicks = {clicked:'浏览器已点击',not_clicked:'浏览器确认未点击'};
const labelFor = (labels,key,fallback) => Object.hasOwn(labels,key) ? labels[key] : fallback;
const toggleText = value => value===true ? '开启' : value===false ? '关闭' : '未记录';
const logValue = value => value===null || value===undefined || value==='' ? '未记录' : value;

function logTime(at) {
  if (!Number.isFinite(at)) return '时间未记录';
  const date=new Date(at);
  return Number.isFinite(date.getTime())?`<time datetime="${date.toISOString()}">${dateTime(at)}</time>`:'时间未记录';
}

function logItem(item,company,source,title,details) {
  const sourceClass=['auto','ai'].includes(item.source)?'lw-ai':['manual','close'].includes(item.source)?'lw-human':'';
  const updated=item.kind==='operation' && Number.isFinite(item.updatedAt) && item.updatedAt>item.at;
  const timeLabel=updated?'最近更新':item.status==='missing_evidence'?'记录':item.kind && item.kind!=='operation'?'采样':'登记';
  return `<li class="lw-action"><div class="lw-row-head"><strong class="${sourceClass}">${esc(source)}</strong>
    <span>${timeLabel} ${logTime(updated?item.updatedAt:item.at)}</span></div><h3>${esc(title)}</h3>
    ${updated?`<p>登记 ${logTime(item.at)}</p>`:''}${details}
    ${item.sessionId?`<button type="button" class="lw-action-link" data-ui="monitor-activity" data-company="${esc(company)}" data-id="${esc(item.sessionId)}" data-record="${esc(item.id)}">查看判断与操作</button>`:''}</li>`;
}

function logScope(item) {
  const parts=['户号 '+logValue(item.accountId)];
  if (item.projectId) {
    const edition=labelFor(editions,item.edition,'');
    const object=item.objectLabel || (item.edition==='marketing'?'单元':item.edition==='standard' || item.kind==='operation'?'项目':'广告对象');
    parts.push([edition,object,item.projectId].filter(Boolean).join(' '));
  } else if (item.kind==='proposal' && item.action==='create') parts.push('拟建广告');
  if (item.analysisSource==='fusion') {
    return `<p>${esc(parts.join(' · '))}</p><p>本分钟分析依据 · API 报表采样 ${logTime(item.apiSampledAt)} · 浏览器采样 ${logTime(item.browserSampledAt)}</p>`;
  }
  if (item.kind!=='operation' && item.source!==item.collectionSource && Object.hasOwn(collectionSources,item.collectionSource)) {
    parts.push(collectionSources[item.collectionSource]);
  }
  return `<p>${esc(parts.join(' · '))}</p>`;
}

function operationEventLabel({phase,status,observed}) {
  if (phase==='dispatched') return status==='dispatched'?'提交许可已签发':'提交许可状态未知';
  if (phase==='browser') return labelFor(browserClicks,status,'浏览器点击情况未知');
  if (phase==='precheck' || phase==='readback') {
    const step=phase==='precheck'?'实页原值':'独立刷新回读';
    return step+' '+toggleText(status==='observed'?observed:null);
  }
  if (phase==='recheck' && status==='running') return '开始只读复核';
  if (phase!=='recheck' && phase!=='result') return '回执阶段未知';
  const outcome=phase==='recheck' && status==='failed'?'复核失败':labelFor(receipts,status,'状态未知');
  return (phase==='recheck'?'后续复核回执':'操作回执')+' · '+outcome+' · 回执记录值 '+toggleText(observed);
}

function operationEvents(events,truncated) {
  const steps=events.filter(event=>event.phase!=='queued');
  if (!steps.length) return '';
  const items=steps.map(event=>`<li>${logTime(event.at)} · ${esc(operationEventLabel(event))}
    ${event.note?`<p>${esc(event.note)}</p>`:''}</li>`).join('');
  return `<ol class="lw-receipts" aria-label="回执与后续回读">${items}</ol>${truncated?'<p>已显示最早和最近的回执，中间记录已省略。</p>':''}`;
}

function actionItem(action,company) {
  const legacy=action.kind!=='operation';
  const source=labelFor(legacy?sources:requestSources,action.source,'其他来源');
  const title=['项目开关',labelFor(browserClicks,action.browserClick,''),labelFor(receipts,action.status,'状态未知')].filter(Boolean).join(' · ');
  const events=Array.isArray(action.events)?action.events:[];
  const reason=action.reason || events.find(event=>event.phase==='queued')?.note;
  const note=action.note && action.note!==reason && !events.some(event=>event.note===action.note) ? action.note : '';
  const before=typeof action.oldObserved==='boolean'?'实页原值 '+toggleText(action.oldObserved):'期望原值 '+toggleText(action.expected);
  const mismatch=typeof action.oldObserved==='boolean' && typeof action.expected==='boolean' && action.oldObserved!==action.expected;
  const observed=typeof action.readbackObserved==='boolean'?'独立回读 '+toggleText(action.readbackObserved):
    (legacy?'收据回读 ':'回执记录值 ')+toggleText(action.observed);
  return logItem(action,company,source,title,`
    ${legacy?`<p>户号 ${esc(logValue(action.accountId))} · 项目 ${esc(logValue(action.projectId))}</p>`:logScope(action)}
    <p>${before} → 目标 ${toggleText(action.desired)} · ${observed}${mismatch?' · 期望原值 '+toggleText(action.expected):''}</p>
    ${!legacy?`<p>原因 ${esc(logValue(reason))}</p><p>请求键 ${esc(logValue(action.id))}</p>`:''}
    ${note?`<p>${esc(note)}</p>`:''}${operationEvents(events,action.eventsTruncated)}`);
}

function analysisItem(item,company) {
  let title,source,values='';
  if (item.kind==='decision') {
    source='AI 建议';
    const action=labelFor(decisionActions,item.action,'');
    const suggestion=item.status==='suggested' && (item.action==='enable' || item.action==='pause');
    title=action?(suggestion?'仅建议':'')+action+' · '+labelFor(decisionStates,item.status,'状态未知'):'判断动作未知';
    if (item.action==='enable' || item.action==='pause') {
      const desired=item.desired ?? (item.action==='enable');
      values=`<p>采样原值 ${toggleText(item.expected)} → 建议目标 ${toggleText(desired)}</p>`;
    }
  } else if (item.kind==='proposal') {
    source='AI 建议';
    title=labelFor(proposalActions,item.action,'投放草案')+' · 未执行';
    values=`<p>${item.action==='create'?'拟用配置':`采样原值 ${esc(logValue(item.expected))} → 草案目标`} ${esc(logValue(item.target))}</p>`;
  } else if (item.kind==='analysis') {
    source=item.source==='ai'?'AI 分析':labelFor(collectionSources,item.source,'来源未记录');
    title=labelFor(analysisStates,item.status,'分析状态未知');
  } else { source='来源未记录'; title='记录类型未知'; }
  return logItem(item,company,source,title,logScope(item)+values+`
    ${item.reason===title?'':`<p>${item.kind==='analysis'?'说明':'原因'} ${esc(logValue(item.reason))}</p>`}
    ${item.reviewWhen?`<p>复查条件 ${esc(item.reviewWhen)}</p>`:''}`);
}

function wallActivity(plan) {
  const wall=plan.wall;
  if (Array.isArray(wall?.activity)) {
    const items=wall.activity.map(item=>item.kind==='operation'?actionItem(item,plan.company):analysisItem(item,plan.company));
    const hint=plan.autoCollect || plan.scheduledCapture?.enabled?'。排期自动采样只读取投放数据。':'';
    return items.join('') || `<li class="lw-empty">暂无本场 AI 判断或广告操作记录${hint}</li>`;
  }
  if (Array.isArray(wall?.actions)) return wall.actions.map(item=>actionItem(item,plan.company)).join('') || '<li class="lw-empty">暂无本场广告操作记录</li>';
  return '<li class="lw-empty">当前服务未提供本场操作记录，服务升级后刷新查看。</li>';
}

export function liveRateText(spendRateFenPerMinute) {
  if (!validRate(spendRateFenPerMinute)) return '—';
  if (spendRateFenPerMinute>0 && spendRateFenPerMinute<1) return '<0.01';
  return decimal.format(spendRateFenPerMinute/100);
}

export function liveRateHint(row,planStatus) {
  if (validRate(row?.spendRateFenPerMinute)) return '';
  if (row?.statusKey==='forbidden') return '账户授权失效';
  if (row?.statusKey==='authUnavailable') return '报表授权待复核';
  if (typeof row?.rateReason==='string' && row.rateReason.trim()) return row.rateReason;
  if (planStatus==='upcoming') return '等待开播采样';
  if (planStatus==='ended') return '排期内缺少可比读数';
  if (row?.statusKey==='error') return '最近读取失败';
  if (['baseline','pending','reading'].includes(row?.statusKey) ||
      (Number.isFinite(row?.sampledAt) && row.sampledAt===row.measuredFrom && row.spendFen==null)) return '等待两次可比采样';
  if ([row?.spendFen,row?.sampledAt,row?.measuredFrom,row?.rateFrom].some(Number.isFinite)) return '近期窗口不可比';
  return '等待可比读数';
}

const axisTime = new Intl.DateTimeFormat('zh-CN', {hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const axisNumber = new Intl.NumberFormat('zh-CN', {notation:'compact',maximumSignificantDigits:3});

function rateChart(points) {
  const measured=points.filter(point=>validRate(point.spendRateFenPerMinute));
  if (!measured.length) return '<p class="lw-chart-empty">暂无可比采样</p>';
  const first=points[0].at, last=points.at(-1).at;
  const left=46, right=348, top=12, bottom=156;
  const maxRate=Math.max(...measured.map(point=>point.spendRateFenPerMinute))/100 || 1;
  const x=at=>first===last?(left+right)/2:left+(at-first)/(last-first)*(right-left);
  const y=fen=>bottom-(fen/100)/maxRate*(bottom-top);
  const grid=[1,.5,0].map(fraction=>{
    const height=bottom-fraction*(bottom-top);
    return `<line x1="${left}" x2="${right}" y1="${height}" y2="${height}"/>
      <text x="${left-8}" y="${height+4}" text-anchor="end">${axisNumber.format(maxRate*fraction)}</text>`;
  }).join('');
  let connected=false;
  const path=[], dots=[];
  for (const point of points) {
    if (!validRate(point.spendRateFenPerMinute)) {
      connected=false;
      continue;
    }
    const px=x(point.at).toFixed(2), py=y(point.spendRateFenPerMinute).toFixed(2);
    path.push((connected?'L':'M')+px+' '+py);
    connected=true;
    dots.push(`<circle cx="${px}" cy="${py}" r="${point===measured.at(-1)?3.4:2}"><title>${dateTime(point.at)} · ${esc(liveRateText(point.spendRateFenPerMinute))} 元/分钟</title></circle>`);
  }
  const timestamps=first===last
    ? `<text x="${x(first)}" y="180" text-anchor="middle">${axisTime.format(first)}</text>`
    : `<text x="${left}" y="180">${axisTime.format(first)}</text><text x="${right}" y="180" text-anchor="end">${axisTime.format(last)}</text>`;
  return `<svg viewBox="0 0 360 188" role="img" aria-label="消耗速率趋势，最近一次可比采样 ${esc(liveRateText(measured.at(-1).spendRateFenPerMinute))} 元/分钟">
    <g class="lw-axis">${grid}${timestamps}</g><path class="lw-trend-line" d="${path.join(' ')}"/>${dots.join('')}</svg>`;
}

function wallMetrics(plan,now) {
  const selected=new Map();
  const daily=resolveTodayReport(plan,now,selected).total;
  const total=livePlanRows(plan).total;
  const dayHint='北京时间今天 0 点起的账户日报合计';
  const note=scheduledReadNote(plan,selected,now);
  const items=[
    ['今日账户消耗',money(plan.evidence?plan.evidence.todaySpendFen:daily.spendFen),dayHint],
    ['本场观测增量',money(plan.evidence?.observedSpendFen),'保存排期后首个有效基线起，含预定开播前的可比增量'],
    ['AI 接管以来增量',money(plan.evidence?.managedSpendFen),'本轮 AI 接管后的可比增量'],
    ['展示',count(daily.impressions),dayHint],
    ['点击',count(daily.clicks),dayHint],
    ['消耗速率 <small>元/分钟</small>',liveRateText(total.spendRateFenPerMinute),liveRateHint(total,plan.status) || '最近可比采样窗口'],
  ];
  return `<section class="lw-panel lw-metrics" aria-label="本场投放指标">
    <dl class="lw-kpis">${items.map(([label,value,hint])=>`<div title="${esc(hint)}"><dt>${label}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>
    ${plan.evidence?`<p class="lw-empty">${esc(coverageText(plan.evidence))}<br>观测起算 ${logTime(plan.evidence.from)}${plan.evidence.fromLatest>plan.evidence.from?' 至 '+logTime(plan.evidence.fromLatest):''} · AI 接管 ${logTime(plan.evidence.managedFrom)}</p>`:''}
    ${note?`<p class="meta lw-empty">${esc(note)}</p>`:''}
    <figure class="lw-trend"><figcaption>消耗速率趋势 <small>元/分钟</small></figcaption>
    ${rateChart(liveRateTrend(plan,now))}</figure>${wallInventory(plan)}</section>`;
}

export function coverageText(value) {
  if (!value) return '尚无覆盖信息';
  const coverage=value.complete===true?'覆盖完整':value.complete===false?'部分覆盖，仅计已知读数':'覆盖待核';
  return coverage+' · '+(value.fresh===true?'读取时数据有效':'数据时效待核')+
    (value.complete===true && value.fresh===true?'':' · 不可据此放量');
}

const textList=items=>Array.isArray(items)?items.filter(item=>typeof item==='string' && item).join('、'):'';
const evidenceRefs=refs=>Array.isArray(refs)?refs.map(ref=>typeof ref==='string'?ref:ref?.id).filter(Boolean).join('、'):'';
const handoffIds=value=>textList(value) || '未列出';
const factSources={'oceanengine-api':'API 报表','oceanengine-browser':'浏览器采样','operation-readback':'独立回读','availability-history':'历史开关观测','manual-api':'手动 API 报表','manual-daily':'手动账户日报'};
function scopeText(scope) {
  if (typeof scope==='string') return scope;
  const level={'selected-projects':'监控入选智擎项目','selected-units':'监控入选标准版单元',account:'账户日报'};
  return labelFor(level,scope?.level,'待核')+(Number.isSafeInteger(scope?.reportedAds)?' · 报告列出 '+count(scope.reportedAds)+' 个广告对象'+(scope.adReportComplete?'':'，范围不全'):'');
}
function accountEvidence(plan) {
  const e=plan.evidence,byId=new Map((e?.accounts || []).map(account=>[account.accountId,account]));
  if (!e) return '<p class="lw-empty">当前服务未提供逐户证据，增量和覆盖范围待核。</p>';
  return `<div class="lw-action"><strong>${esc(coverageText(e))}</strong><p>最近数据 ${logTime(e.asOf)}</p>${e.gaps?.length?`<p>缺口 · ${esc(textList(e.gaps))}</p>`:''}</div>`+
    (plan.accountIds || []).map(id=>{
      const a=byId.get(id);
      return `<details class="lw-account" data-preserve="${esc('account/'+id)}"><summary>户号 ${esc(id)} · 本场 ${money(a?.observedSpendFen)}</summary>
        <p>今日 ${money(a?.todaySpendFen)} · AI 接管以来 ${money(a?.managedSpendFen)}</p>
        <p>观测起算 ${logTime(a?.from)}${a?.fromLatest>a?.from?' 至 '+logTime(a.fromLatest):''} · 接管 ${logTime(a?.managedFrom)} · 最近数据 ${logTime(a?.asOf)}</p>
        <p>${esc(coverageText(a))}${a?.gaps?.length?' · '+esc(textList(a.gaps)):''}</p>
        ${['marketing','standard'].map(edition=>{
          const v=a?.versions?.[edition];
          if (!v) return `<p>${editions[edition]} · 尚无本版证据</p>`;
          return `<div class="lw-edition"><h4>${editions[edition]}</h4>
            <p>今日 ${money(v.todaySpendFen)} · 本场 ${money(v.observedSpendFen)} · AI 接管以来 ${money(v.managedSpendFen)}</p>
            <p>${['selected-projects','selected-units'].includes(v.scope?.level)?'监控起点':'观测起算'} ${logTime(v.from)} · 接管 ${logTime(v.managedFrom)} · 接管后观测基线 ${logTime(v.managedBaselineFrom)} · ${v.comparable===true?'可比':'可比性待核'}</p>
            <p>来源 ${esc(labelFor(factSources,v.source,v.source || '未记录'))} · 范围 ${esc(scopeText(v.scope))}</p>
            ${v.todaySource?`<p>今日日报 · ${esc(labelFor(factSources,v.todaySource,v.todaySource))} · ${logTime(v.todayAt)}</p>`:''}
            <p>平台时间 ${logTime(v.platformAt)} · 接收时间 ${logTime(v.receivedAt)}</p>
            <p>证据 ${esc(evidenceRefs(v.refs) || '未记录')}${v.gaps?.length?' · '+esc(textList(v.gaps)):''}</p></div>`;
        }).join('')}</details>`;
    }).join('');
}

const reviewStates={waiting:'等待回传',comparable:'可比较',insufficient:'证据不足',confounded:'存在同期干扰'};
function effectWindow(label,w) {
  return w?`<p>${label} · ${logTime(w.from)} 至 ${logTime(w.to)}<br>消耗 ${money(w.spendFen)} · 归因付费 ${count(w.paid)} · 每单成本 ${money(w.costFen)} · 速率 ${liveRateText(w.spendFenPerMin)} 元/分钟</p>`:'';
}
function reviewBlock(r) {
  return `<div class="lw-review"><h4>后续表现 · ${esc(labelFor(reviewStates,r.status,'状态待核'))}</h4>
      <p>${esc(r.reason)} · 窗口 ${count(r.windowSec)} 秒 · 回传延迟 ${count(r.lagSec)} 秒</p>
      <p>${r.timeBasis==='readback'?'以回读时间估计生效':'生效时间'} ${logTime(r.effectiveAt)} · 观察截至 ${logTime(r.observedUntil)} · 评估到期 ${logTime(r.dueAt)}</p>
      ${effectWindow('动作前',r.before)}${effectWindow('动作后',r.after)}
      <p>追评 ${esc(r.evidenceId ?? '—')} · 修订 ${esc(r.revision ?? '—')}${r.evidenceRefs?.length?' · '+esc(evidenceRefs(r.evidenceRefs)):''}</p></div>`;
}
export function archivedReviews(items) {
  if (!Array.isArray(items) || !items.length) return '';
  return '<h4>复盘引用的动作追评</h4>'+items.map(r=>`<details class="lw-account"><summary>户号 ${esc(r.accountId)} · 智擎项目 ${esc(r.projectId)} · ${esc(labelFor(decisionActions,r.action,'动作'))} · ${esc(labelFor(reviewStates,r.status,'状态待核'))}</summary>
    <p>原指令 ${esc(r.operationKey ?? '—')} · 归档引用 ${esc(r.evidenceId)}</p>${reviewBlock(r)}</details>`).join('');
}
function decisionRecord(item) {
  const warning=item.action==='warning',op=warning?null:item.operation,r=warning?null:item.review,p=item.permission,feedback=warning?null:item.feedback;
  const permission=warning?'仅提醒':p?.allowed===true?'已放行':p?.allowed===false?'未放行':'许可未记录';
  const planWarnings=new Set((item.policyStatus?.warnings || []).filter(w=>typeof w==='string' && w));
  const warnings=(p?.warnings || []).filter(w=>!planWarnings.has(w) && w!==p.reason && w!==item.reason);
  const clicked=op?.clicked===true?'已点击':op?.clicked===false?'已确认未点击':'点击情况待核';
  return `<li class="lw-action"><div class="lw-row-head"><strong class="${warning?'lw-risk':'lw-ai'}">${warning?'项目风险提醒':esc(labelFor(decisionActions,item.action,labelFor(proposalActions,item.action,'本轮判断')))}</strong>${logTime(item.at)}</div>
    <h3>户号 ${esc(item.accountId)} · ${esc(labelFor(editions,item.edition,'版本待核'))} ${item.edition==='marketing'?'单元':'项目'} ${esc(item.projectId || '—')}</h3>
    <p>${warning?'提醒原因':'判断依据'} · ${esc(item.reason || '未记录')}</p>
    ${item.operatorGuidance?`<details><summary>本轮提供给模型的投手经验 · 版本 ${esc(item.operatorGuidance.version)}</summary>
      <p>适用条件 · ${esc(item.operatorGuidance.condition)}</p><p>投手判断 · ${esc(item.operatorGuidance.advice)}</p>
      <p>例外 · ${esc(item.operatorGuidance.exception)}</p><p>复查条件 · ${esc(item.operatorGuidance.review)}</p></details>`:''}
    ${item.target?'<p>草案目标 · '+esc(item.target)+'</p>':''}
    <p>证据 ${esc(evidenceRefs(item.evidenceRefs) || '未记录')}${item.roundId?' · 采样 '+esc(item.roundId):''}</p>
    <p>${permission}${p?.reason && p.reason!==item.reason?' · '+esc(p.reason):''} · 权限版本 ${esc(p?.revision ?? '—')}${p?.policyGeneration!=null?' · 策略版本 '+esc(p.policyGeneration):''}</p>
    ${p?.asOf || p?.expiresAt?`<p>有效数据 ${logTime(p.asOf)} · 许可截至 ${logTime(p.expiresAt)}</p>`:''}
    ${planWarnings.size?'<p>整场提醒 · '+esc(textList([...planWarnings]))+'</p>':''}
    ${warnings.length?'<p>许可检查提醒 · '+esc(textList(warnings))+'</p>':''}
    ${p?.resumeWhen?'<p>恢复条件 · '+esc(p.resumeWhen)+'</p>':''}
    ${item.missing?.length?'<p>缺口 · '+esc(textList(item.missing))+'</p>':''}
    ${item.expectedEffect?'<p>预期变化 · '+esc(item.expectedEffect)+'</p>':''}
    ${item.reviewWhen?'<p>复查条件 · '+esc(item.reviewWhen)+'</p>':''}
    ${op?`<p>${esc(labelFor(requestSources,op.source,'原操作'))} · 原指令 ${esc(op.id)} · ${esc(labelFor(receipts,op.status,'状态待核'))} · ${clicked}${op.clickedAt?' · '+logTime(op.clickedAt):''}</p>
      <p>目标 ${toggleText(op.desired)} · ${op.readbackAt?'独立回读 '+toggleText(op.observed)+' · '+logTime(op.readbackAt):'独立回读待核'}${op.note?' · '+esc(op.note):''}</p>`:'<p>无执行指令</p>'}
    ${r?reviewBlock(r):
      op?'<p>后续表现 · 暂无可核实的追评</p>':''}
    ${feedback?`<p>人工${feedback.outcome==='adopted'?'采纳':'否决'} · ${esc(feedback.reason)} · ${logTime(feedback.at)}</p>`:
      !warning && item.canFeedback===true?`<button type="button" class="lw-action-link" data-ui="plan-feedback" data-decision="${esc(item.decisionId)}">记录人工意见</button>`:''}</li>`;
}
export function decisionRecords(activity,accountIds) {
  return (activity?.items || []).filter(item=>accountIds.includes(item.accountId)).map(decisionRecord).join('') ||
    '<li class="lw-empty">暂无本场判断记录。</li>';
}
const reviewLabels={armed:'已预约',pending:'等待生成',running:'生成中',cancelled:'已撤回',done:'已归档',failed:'生成失败',interrupted:'生成中断'};
function switchEvidence(label,rows,enabledIds) {
  const seen=new Set((rows || []).map(row=>row.id));
  const items=[...(rows || []),...(enabledIds || []).filter(id=>!seen.has(id)).map(id=>({id,enabled:true}))];
  const historical=r=>r.historical===true || r.source==='availability-history';
  const on=items.filter(r=>r.enabled===true && !historical(r)).map(r=>r.id),past=items.filter(r=>r.enabled===true && historical(r)).map(r=>r.id);
  return `<details class="lw-switch-facts"><summary>${label} · 最后观测开启 ${esc(handoffIds(on))}${past.length?' · 曾开启，当前待核 '+esc(past.join('、')):''}</summary>
    ${items.map(row=>`<p>${label} ${esc(row.id)} · ${historical(row)?'历史观测 '+toggleText(row.enabled)+'，当前待核':toggleText(row.enabled)} · ${logTime(row.asOf)} · ${esc(labelFor(factSources,row.source,'来源未记录'))}</p>`).join('') || '<p>没有可核实的对象读数。</p>'}</details>`;
}
const queueOf=op=>op.queue===undefined?'switch':op.queue;
const queueText=op=>({managed:'逐笔动作',switch:'项目开关'})[queueOf(op)]??'来源待核';
function previewMembers(members,frozen=false) {
  return (members || []).map(m=>`<article class="lw-action"><h3>户号 ${esc(m.accountId)}${m.bound===false?' · 已移出排期的历史户':''}</h3>
    <p>${frozen?'交接时快照内最新观测':'本户最新观测'} ${logTime(m.asOf)}${m.uncovered?' · 未覆盖':''}</p>
    ${switchEvidence('智擎项目',m.projects,m.enabledProjectIds)}${switchEvidence('标准版单元（只读）',m.units,m.enabledUnitIds)}
    <p>已登记智擎项目 · ${esc(handoffIds(m.grantedProjectIds))}</p><p>人工锁定 · ${esc(handoffIds(m.lockedProjectIds))}</p>
    <p>清单外 · ${esc(handoffIds(m.outOfScopeProjectIds))}</p>
    ${m.outcome?`<p>交接时结论 · ${esc(m.outcome)} · 权限截至 ${logTime(m.authorityUntil)}</p>`:''}
    ${m.releaseStatus?`<p>本户账本与在途回执 · ${m.releaseStatus==='confirmed'?'已确认':m.releaseStatus==='pending'?'等待确认':'状态待核'}${m.releaseIssue?' · '+esc(m.releaseIssue):''}${m.nextRetryAt?' · 下次核对 '+logTime(m.nextRetryAt):''}</p>`:''}
    ${m.followUp?'<p>待办 · '+esc(m.followUp)+'</p>':''}
    ${(m.pending || []).map(op=>`<p>未决原指令 ${esc(op.operationKey)} · ${esc(queueText(op))} · 项目 ${esc(op.projectId || '—')} · ${esc(labelFor(receipts,op.status,'状态待核'))}</p>`).join('')}
    ${m.gaps?.length?'<p>缺口 · '+esc(textList(m.gaps))+'</p>':''}${m.blocked?'<p>后台阻塞 · '+esc(typeof m.blocked==='string'?m.blocked:m.blocked.message || '请核对工作区')+'</p>':''}
    ${m.modelIssue?`<p>模型故障 · ${esc(m.modelIssue.reason)} · 轮次 ${esc(m.modelIssue.roundId)} · ${logTime(m.modelIssue.at)}</p>`:''}
    ${Array.isArray(m.reviews)?m.reviews.map(r=>`<p>${r.inScope?'本场范围内预约':'独立监控预约，本次交接不改变，请到原场次处理'} · ${esc(r.sid)} · ${esc(labelFor(reviewLabels,r.status,r.status || '状态待核'))}</p>`).join('') || '<p>未列出已有预约。</p>':
      `<p>当前场次复盘 · ${esc(labelFor(reviewLabels,m.reviewStatus,m.reviewStatus || '未记录'))}</p>`}</article>`).join('');
}
export function handoffRecords(data,{preview=false}={}) {
  if (!data) return '';
  const alerts=(data.alerts || []).map(a=>`<div class="lw-action"><strong>${a.readAt?'已读':'待核提醒'} · ${esc(a.message)}</strong>
    <p>户号 ${esc(a.accountId || '—')}${a.readAt?' · '+logTime(a.readAt):''}</p>
    ${!preview && !a.readAt?`<button type="button" class="lw-action-link" data-ui="plan-alert-ack" data-alert="${esc(a.key)}">标为已读</button>`:''}</div>`).join('');
  const latest=data.latest;
  const stage=latest?.status==='releasing'?'正在等待在途许可结束，仍需核实':latest?.status==='handedOff'?'已完成交接':'交接状态待核';
  const receipt=latest?`<details class="lw-account" data-preserve="handoff-receipt"><summary>最近交接 · ${stage} · ${dateTime(latest.at)} · 交接时快照</summary>
    <p>交接凭据 ${esc(latest.id)} · 登记 ${logTime(latest.at)}${latest.status==='handedOff'?' · 交接完成 '+logTime(latest.finishedAt):''} · ${latest.keepReview?'保留范围内已有预约复盘':'不保留范围内预约复盘'}。以下各项保留交接时的观测。</p>${previewMembers(latest.members,true)}</details>`:'';
  const pending=(data.members || []).flatMap(m=>(m.pending || []).map(op=>`<p>户号 ${esc(m.accountId)} · 未决原指令 ${esc(op.operationKey)}
    · ${esc(queueText(op))} ${op.status==='uncertain' && op.sid && ['managed','switch'].includes(queueOf(op)) && (!op.planId||op.planId===data.planId)?`<button type="button" class="lw-action-link" data-ui="plan-reconcile" data-queue="${esc(queueOf(op))}" data-account="${esc(m.accountId)}" data-sid="${esc(op.sid)}" data-key="${esc(op.operationKey)}">按原键只读复核</button>`:''}</p>`)).join('');
  return (preview?previewMembers(data.members):pending?`<div class="lw-action">${pending}</div>`:'')+alerts+receipt+
    (preview?`<p class="meta">${esc(data.notice || '本机休眠或服务离线时无法保证定时动作。')}</p>`:'');
}

export function renderLiveWall(plan,{scheduleHref='#new-delivery', fullscreen=false, now=Date.now(), controls='', activity, handoff, activityError, handoffError}={}) {
  const {status,label,note}=liveBroadcast(plan,now);
  const badge=label?`<span class="lw-state" data-status="${esc(status)}">${esc(label)}</span>`:'';
  return `<div class="lw-shell"><header class="lw-nav"><nav class="lw-nav-inner" aria-label="大屏导航">
    <a class="lw-brand" href="#live-plans"><span class="lw-brandmark" aria-hidden="true"><i></i><i></i><i></i></span>AI-Ocean</a>
    <a href="#live-plans">直播投流台</a><div class="lw-nav-tools">
    <a class="lw-utility" href="${esc(scheduleHref)}">直播排期</a>
    <button class="lw-utility" type="button" data-ui="live-refresh">刷新数据</button>
    ${fullscreen?'<button class="lw-utility" type="button" data-ui="live-fullscreen">切换全屏</button>':''}</div>
    </nav></header>
    <div class="lw-workspace"><header class="lw-heading"><div class="lw-title"><h1>${esc(plan.anchor)}</h1>${badge}</div>
    <p>抖音号 ${esc(plan.douyinId)} · ${dateTime(Date.parse(plan.startsAt))} 至 ${dateTime(Date.parse(plan.endsAt))}${status==='ended'?' · 排期已结束':''}</p>
    ${note?`<p class="live-broadcast-source">${esc(note)}</p>`:''}${controls}</header>
    <div class="lw-columns">
    ${wallMetrics(plan,now)}
    <section class="lw-panel lw-center" aria-label="逐户证据与交接"><h2>逐户证据与交接</h2>
      <div class="lw-scroll" tabindex="0" aria-label="各户数据与未决事项">${handoffError?`<p class="lw-empty" role="status">交接清单读取失败 · ${esc(handoffError)}</p>`:''}
      ${handoffRecords(handoff)}${accountEvidence(plan)}</div></section>
    <section class="lw-panel lw-logs"><h2>${Array.isArray(plan.wall?.activity)?'AI 判断与操作记录':'广告操作记录'}</h2>
    <div class="lw-scroll" tabindex="0" aria-label="本场记录列表">${activityError?`<p class="lw-empty" role="status">判断与追评读取失败 · ${esc(activityError)}</p>`:''}
      ${activity?`<ol aria-label="逐笔判断与追评">${decisionRecords(activity,plan.accountIds)}</ol>
        ${activity.nextCursor?'<button type="button" class="lw-action-link" data-ui="plan-activity-more">查看更早判断</button>':''}
        <h2>采样与操作回执</h2>`:''}<ol>${wallActivity(plan)}</ol></div></section>
    </div></div></div>`;
}

// A BASIC_DATA row represents a standard-edition unit only at promotion ID
// granularity. The smart-edition report must group by project ID.
const entityDimensions = {
  marketing:{topic:'BASIC_DATA',id:'cdp_promotion_id',name:'单元'},
  standard:{topic:'STD_BASIC_DATA',id:'cdp_project_id',name:'项目'},
};
const safeCount=value=>Number.isSafeInteger(value) && value>=0;
const validRate=value=>Number.isFinite(value) && value>=0;
const reportStatuses={...statuses,authUnavailable:'报表授权待复核',unknown:'暂无采样',upcoming:broadcastLabels.upcoming};

function sumCounts(values) {
  if (!values.length || !values.every(safeCount)) return null;
  const sum=values.reduce((n,v)=>n+v,0);
  return safeCount(sum)?sum:null;
}
function summedMetrics(points) {
  const spendFen=sumCounts(points.map(p=>p?.spendFen));
  const orders=sumCounts(points.map(p=>p?.orders));
  const rateFrom=points.length && points.every(p=>safeCount(p?.rateFrom))?Math.max(...points.map(p=>p.rateFrom)):null;
  const sampledAt=points.length && points.every(p=>safeCount(p?.sampledAt))?Math.min(...points.map(p=>p.sampledAt)):null;
  const starts=points.map(p=>p?.measuredFromMin ?? p?.measuredFrom);
  const ends=points.map(p=>p?.measuredFromMax ?? p?.measuredFrom);
  const measuredFromMin=starts.length && starts.every(safeCount)?Math.min(...starts):null;
  const measuredFromMax=ends.length && ends.every(safeCount)?Math.max(...ends):null;
  const measuredFrom=measuredFromMin===measuredFromMax?measuredFromMin:null;
  const periodText=measuredFrom!==null?'起算 '+dateTime(measuredFrom):
    measuredFromMin!==null && measuredFromMax!==null?'各读数分别起算于 '+dateTime(measuredFromMin)+' 至 '+dateTime(measuredFromMax):null;
  const sources=new Set(points.map(p=>p?.metricSource).filter(Boolean));
  const mixedManual=sources.has('manual-api') && sources.size>1;
  let rate=null;
  if (!mixedManual && points.length && points.every(p=>validRate(p?.spendRateFenPerMinute)) &&
      (points.length===1 || (rateFrom!==null && sampledAt!==null && rateFrom<sampledAt))) {
    const sum=points.reduce((n,p)=>n+p.spendRateFenPerMinute,0);
    if (Number.isFinite(sum)) rate=sum;
  }
  const metricSource=sources.size>1?'mixed':sources.values().next().value ?? null;
  const sourceText={api:'排期 API','manual-api':'手动 API',browser:'浏览器入选对象',mixed:'分户分版选用 API 或浏览器'}[metricSource] ?? null;
  return {spendFen,orders,costPerOrderFen:spendFen!==null && orders>0?Math.round(spendFen/orders):null,
    spendRateFenPerMinute:rate,rateFrom,sampledAt,measuredFrom,measuredFromMin,measuredFromMax,periodText,metricSource,sourceText};
}
function counted(value,exact,source,readAt=null) {
  return safeCount(value)?{value,exact,source,readAt}:null;
}
function captureWindow(plan,reading) {
  const start=Date.parse(plan.startsAt),end=Date.parse(plan.endsAt);
  return {start:safeCount(reading?.captureStartsAt)?Math.min(start,reading.captureStartsAt):start,
    end:safeCount(reading?.captureEndsAt)?Math.max(end,reading.captureEndsAt):end};
}
function inventoryTime(plan,accountId,reading,now,cutoff,required,window) {
  if (!sameDailyScope(plan,accountId,reading)) return false;
  const {readAt,statDate}=reading;
  if (readAt==null && statDate==null) return !required && cutoff<0;
  if (!safeCount(readAt) || !Number.isFinite(new Date(readAt).getTime()) ||
      readAt<=cutoff || readAt>now || statDate!==accountReportDay.format(readAt)) return false;
  return readAt>=window.start && readAt<window.end &&
    (plan.status==='ended' || statDate===accountReportDay.format(now));
}
function reportBase(group,edition,readAt) {
  const ad=group?.apiReports?.ad, dimension=entityDimensions[edition];
  if (!ad || !['ok','partial','empty'].includes(group.status) || ad.dataTopic!==dimension.topic ||
      ad.idField!==dimension.id || !safeCount(ad.total)) return null;
  if (ad.complete===true && !Object.hasOwn(group.errors ?? {},'ad') && ad.sampledRows===ad.total) {
    return counted(ad.total,true,'完整广告报表',readAt);
  }
  // readPages deduplicates IDs across partially read or moving pages.
  return ad.sampledRows>0?counted(ad.sampledRows,false,'部分广告报表',readAt):null;
}
const countLabels={promotionCount:'标准版单元',projectCount:'项目',targetTaskCount:'定向溢价任务',premiumMaterialCount:'溢价素材'};
const inventoryClock=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',
  hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
export function inventoryNotes(row) {
  const parts=[],byOrigin=new Map();
  for (const [key,point] of Object.entries(row?.unitEvidence ?? {})) {
    const label=countLabels[key];
    if (!label) continue;
    const value=point.overflow?'超出范围':point.exact?count(point.known):safeCount(point.known)?'至少 '+count(point.known):'待核';
    parts.push(label+' '+value+(key==='premiumMaterialCount'?'（单列）':''));
    if (!point.sources?.length) continue;
    const time=safeCount(point.from)?' · 北京时间 '+inventoryClock.format(point.from)+
      (point.to>point.from?' 至 '+inventoryClock.format(point.to):''):'';
    const origin=point.sources.join('、')+time;
    if (!byOrigin.has(origin)) byOrigin.set(origin,[]);
    byOrigin.get(origin).push(label);
  }
  return {counts:parts.join(' · '),sources:[...byOrigin].map(([origin,fields])=>fields.join('、')+'取自'+origin).join('。')};
}
function wallInventory(plan) {
  const rows=livePlanRows(plan);
  const groups=[['total','合计'],['marketing','标准版'],['standard','智擎版']];
  return `<section class="lw-inventory" aria-label="投放单元"><h2>投放单元</h2>${groups.map(([key,label])=>{
    const row=rows[key],notes=inventoryNotes(row);
    return `<div class="lw-empty"><strong>${label} ${esc(row.unitLabel || count(row.unitCount))}</strong>
      ${key==='standard' && notes.counts?`<p>${esc(notes.counts)}</p>`:''}
      ${key==='standard' && row.inventoryIssue?`<p>${esc(row.inventoryIssue)}</p>`:''}
      ${key!=='total' && notes.sources?`<p>${esc(notes.sources)}</p>`:''}</div>`;
  }).join('')}</section>`;
}
function inventoryPart(plan,accountId,account,edition,scheduled,manualGroup,browser,blocked,now) {
  const smart=edition==='standard', name=smart?'zhiqing':'legacy', part={edition};
  if (blocked) return part;
  const record=account.inventories?.[name] ?? (account.inventory?.edition===name?account.inventory:null);
  const cutoff=scheduled?.authorizationAfter ?? -1;
  const inventory=cutoff<0 && sameDailyScope(plan,accountId,record)?record:null;
  const manual=counted(smart?inventory?.projectCount:inventory?.unitCount,true,'人工盘点');
  const scheduledWindow=captureWindow(plan,scheduled),manualWindow=captureWindow(plan);
  const reading=account.apiReading;
  const reports=[[scheduled,scheduled?.editionReports?.[edition]],[reading,manualGroup]]
    .filter(([point,group])=>sameDailyScope(plan,accountId,group) &&
      inventoryTime(plan,accountId,point,now,cutoff,false,point===scheduled?scheduledWindow:manualWindow))
    .map(([point,group])=>reportBase(group,edition,point.readAt)).filter(Boolean)
    .sort((a,b)=>Number(b.exact)-Number(a.exact) || (b.readAt ?? 0)-(a.readAt ?? 0));
  const observation=browser ?? (smart?account.projectDaily:null);
  const observedAt=observation?.platformAt;
  const selected=observation?.projectCount>0 && !observation.error && cutoff<0 &&
    inventoryTime(plan,accountId,{...observation,readAt:observedAt},now,cutoff,false,manualWindow)
    ? counted(observation.projectCount,false,'浏览器入选清单',observedAt) : null;
  if (!smart) return {...part,promotionCount:manual ?? reports[0] ?? selected};

  const census=scheduled?.browserInventory;
  if (sameDailyScope(plan,accountId,census) && census.source==='oceanengine-browser' && census.status==='error' &&
      census.attemptedAt>cutoff && census.error) part.inventoryIssue='户号 '+accountId+' · '+census.error;
  const usable=census?.accountId===accountId && (census.edition===undefined || census.edition==='zhiqing') &&
    census.source==='oceanengine-browser' && inventoryTime(plan,accountId,census,now,cutoff,true,scheduledWindow) &&
    !['forbidden','authUnavailable','revoked'].includes(census?.status);
  const source=['error','limited','invalid','interrupted'].includes(census?.status)?'上次有效浏览器盘点':'浏览器盘点';
  const projects=usable?counted(census.projectCount,census.projectComplete===true,source,census.readAt):null;
  const tasks=usable?counted(census.targetTaskCount,census.targetTaskComplete===true && census.complete===true,source,census.readAt):null;
  // A complete browser census already contains the projects also seen by the
  // ad report. A report only covers objects which reported on its statistics day.
  const reported=reports[0] && {...reports[0],exact:false};
  const lower=[projects,reported,selected].filter(Boolean).sort((a,b)=>b.value-a.value)[0];
  const bestManual=manual && (!projects || manual.value>=projects.value)?manual:null;
  part.projectCount=projects?.exact?projects:bestManual ?? lower;
  const empty=part.projectCount?.exact && part.projectCount.value===0 && !(tasks?.value>0);
  part.targetTaskCount=tasks ?? (empty?counted(0,true,part.projectCount.source,part.projectCount.readAt):null);
  part.premiumMaterialCount=counted(inventory?.premiumMaterialCount,true,'人工盘点') ??
    (empty?counted(0,true,part.projectCount.source,part.projectCount.readAt):null);
  return part;
}
function countedTogether(parts,field) {
  const points=parts.map(part=>part[field]).filter(Boolean);
  const known=sumCounts(points.map(p=>p.value));
  const exact=points.length===parts.length && points.every(p=>p.exact) && known!==null;
  const times=points.map(point=>point.readAt).filter(at=>safeCount(at) && Number.isFinite(new Date(at).getTime()));
  return {known,exact,overflow:points.length>0 && known===null,
    sources:[...new Set(points.map(p=>p.source))],from:times.length?Math.min(...times):null,to:times.length?Math.max(...times):null};
}
function unitSummary(parts) {
  const evidence={},breakdown={};
  for (const field of Object.keys(countLabels)) {
    const edition=field==='promotionCount'?'marketing':'standard';
    const relevant=parts.filter(part=>part.edition===edition);
    if (!relevant.length) continue;
    const aggregate=countedTogether(relevant,field);
    evidence[field]=aggregate;
    breakdown[field]=aggregate.exact?aggregate.known:null;
  }
  const fields=Object.keys(evidence).filter(key=>key!=='premiumMaterialCount');
  const missing=fields.filter(field=>!evidence[field].exact);
  const values=fields.map(field=>evidence[field].known).filter(safeCount);
  const sum=sumCounts(values),overflow=fields.some(field=>evidence[field].overflow) || (values.length>0 && sum===null);
  const unitCount=missing.length || overflow?null:sum;
  const unitLabel=overflow?'数量超出范围':!values.length?'待盘点':missing.length?
    '已知 '+sum+'，'+missing.map(field=>countLabels[field]).join('、')+'待核':null;
  const issues=parts.map(part=>part.inventoryIssue).filter(Boolean);
  return {unitCount,unitLabel,...(issues.length && {inventoryIssue:issues.join(' ')}),unitSource:[...new Set(fields.flatMap(field=>evidence[field].sources))].join('、') || null,
    unitBreakdown:breakdown,unitEvidence:evidence};
}
function rowStatus(keys) {
  const counts=new Map();
  for (const key of keys) counts.set(key,(counts.get(key) ?? 0)+1);
  if (counts.size<=1) {
    const key=keys[0] || 'unknown';
    return {statusKey:key,statusText:reportStatuses[key] || '状态未知'};
  }
  return {statusKey:'partial',statusText:[...counts].map(([key,n])=>(reportStatuses[key] || '状态未知')+' '+n+' 户').join('、')};
}
// The database query and the selected company snapshot both supply adjacent rounds
// in descending order from one session. Never fill a missing version from flat totals.
export function manualApiRates(rounds,{start,end,accountId,planId,sessionId,company}) {
  const [latest,prior]=rounds;
  const accepted=value=>value==='ok' || value==='partial';
  const matches=row=>row && (row.accountId===undefined || row.accountId===accountId) &&
    (row.advertiserId===undefined || row.advertiserId===accountId) && (row.planId===undefined || row.planId===planId) &&
    (row.sessionId===undefined || row.sessionId===sessionId) && (row.sid===undefined || row.sid===sessionId) &&
    (row.company===undefined || row.company===company);
  const usable=row=>matches(row) && row.source==='oceanengine-api' && !row.error && !row.fatalAuth &&
    accepted(row.collectionStatus) && !Object.values(row.editionReports ?? {}).some(g=>g?.status==='forbidden') &&
    safeCount(row.sampledAt) && safeCount(row.at) &&
    start<=row.sampledAt && row.sampledAt<=row.at && row.at<=end && Number.isFinite(new Date(row.at).getTime()) &&
    row.statDate===accountReportDay.format(row.sampledAt) && row.statDate===accountReportDay.format(row.at);
  const result={};
  if (!usable(prior) || !usable(latest) || prior.statDate!==latest.statDate || prior.sampledAt>=latest.sampledAt ||
      prior.at>latest.at || prior.reportEdition!==latest.reportEdition) return result;
  for (const [edition,{topic}] of Object.entries(entityDimensions)) {
    if (latest.reportEdition!==edition && latest.reportEdition!=='both') continue;
    const groups=[prior.editionReports?.[edition],latest.editionReports?.[edition]];
    if (!groups.every(g=>matches(g) && accepted(g.status) && g.dailyDataTopic===topic &&
        !Object.hasOwn(g.errors ?? {},'daily') && safeCount(g.totals?.spendFen))) continue;
    const delta=groups[1].totals.spendFen-groups[0].totals.spendFen;
    if (delta>=0) result[edition]={spendRateFenPerMinute:delta/((latest.sampledAt-prior.sampledAt)/60_000),
      rateFrom:prior.sampledAt,sampledAt:latest.sampledAt};
  }
  return result;
}

function missingManualRate(rows) {
  for (const [edition,other] of [['marketing','standard'],['standard','marketing']]) {
    if (rows[edition].metricSource==='manual-api' && !validRate(rows[other].spendRateFenPerMinute)) {
      return '缺少'+editions[other]+'可比速率';
    }
  }
}

export function liveManualRateFallback(plan,state,stateCompany) {
  const session=state?.session,accountId=plan.accountIds?.[0],company=plan.company;
  if (!['orgalpha','orgbravo'].includes(company) || stateCompany!==company || (state?.company && state.company!==company) ||
      !session?.id || session.sampleSource!=='api' || session.blocked || session.historical ||
      (session.company && session.company!==company) || !plan.id || session.planId!==plan.id ||
      !accountId || plan.accountIds.length!==1 || session.accountId!==accountId || !Array.isArray(state.rounds) ||
      plan.autoCollect || plan.scheduledCapture?.enabled || plan.scheduledCapture?.accounts?.length) return plan;
  const account=plan.accounts?.find(a=>a.accountId===accountId),reading=account?.apiReading ?? plan.apiReading;
  if (plan.accounts && (!account || plan.accounts.length!==1)) return plan;
  if (!reading || !sameDailyScope(plan,accountId,reading) || !['ok','partial'].includes(reading.status) ||
      reading.readAt!==state.rounds[0]?.sampledAt || reading.reportEdition!==state.rounds[0]?.reportEdition) return plan;
  const rows=livePlanRows(plan),accountRows=account?.aggregationRows;
  const hasExistingEvidence=r=>r.statusKey==='forbidden' || r.metricSource ||
    validRate(r.spendRateFenPerMinute) || safeCount(r.spendFen) || safeCount(r.orders);
  if ([rows,accountRows].some(group=>group && Object.values(group).some(hasExistingEvidence))) return plan;
  const rates=manualApiRates(state.rounds,{start:Math.max(Date.parse(plan.startsAt),session.createdAt),
    end:Math.min(Date.parse(plan.endsAt)-1,Date.now()),accountId,planId:plan.id,sessionId:session.id,company});
  for (const edition of Object.keys(rates)) {
    const group=reading.editionReports?.[edition],latest=state.rounds[0].editionReports[edition];
    if (group?.status!==latest.status || group.totals?.spendFen!==latest.totals.spendFen ||
        (group.dailyDataTopic!==undefined && group.dailyDataTopic!==entityDimensions[edition].topic) ||
        Object.hasOwn(group.errors ?? {},'daily')) return plan;
  }
  if (!Object.keys(rates).length) return plan;
  function withRates(original) {
    const updated={...original};
    for (const [edition,point] of Object.entries(rates)) {
      updated[edition]={...original[edition],...point,metricSource:'manual-api',sourceText:'手动 API'};
    }
    const total=summedMetrics([updated.marketing,updated.standard]);
    updated.total={...original.total,spendRateFenPerMinute:total.spendRateFenPerMinute,
      rateFrom:total.rateFrom,sampledAt:total.sampledAt,rateReason:missingManualRate(updated)};
    return updated;
  }
  return {...plan,aggregationRows:withRates(rows),...(account && {accounts:[{...account,aggregationRows:withRates(accountRows ?? rows)}]})};
}

function editionEvidence(accountId,account,scheduled,edition,plan,now) {
  const group=scheduled?.editionReports?.[edition];
  const api=account.apiReading;
  const manualGroup=api?.editionReports?.[edition] ?? (api?.reportEdition===edition?api:null);
  const browser=account.browserReading?.editions?.[edition];
  const scheduledPoint=scheduled?.editionMetrics?.[edition];
  const smart=edition==='standard';
  const editionPoint=account.browserEditionMetrics?.[edition];
  const browserPoint=editionPoint ?? (smart?account:null);
  const observed=p=>safeCount(p?.spendFen) || safeCount(p?.orders) || validRate(p?.spendRateFenPerMinute);
  const browserMeasured=observed(browserPoint);
  const blocked=scheduled?.status==='forbidden' || scheduled?.authorizationStatus==='revoked' ||
    group?.status==='forbidden' || api?.status==='forbidden' || manualGroup?.status==='forbidden';
  // Keep the spend, paid count and window of one measurement together. An API
  // observation must never acquire orders from a differently filtered browser run.
  let metrics=null;
  if (!blocked) {
    const browserPaid=safeCount(browserPoint?.spendFen) && safeCount(browserPoint?.orders);
    const apiPaid=safeCount(scheduledPoint?.spendFen) && safeCount(scheduledPoint?.orders);
    if (browserMeasured && ((!apiPaid && browserPaid) || !observed(scheduledPoint))) {
      metrics={...browserPoint,metricSource:'browser'};
    } else if (observed(scheduledPoint) || safeCount(scheduledPoint?.sampledAt)) metrics={...scheduledPoint,metricSource:'api'};
    else if (safeCount(browserPoint?.sampledAt)) metrics={...browserPoint,metricSource:'browser'};
    else if (!scheduled && !plan.autoCollect && !plan.scheduledCapture?.enabled && api?.manualRates?.[edition]) {
      metrics={...api.manualRates[edition],metricSource:'manual-api'};
    }
  }
  const part=inventoryPart(plan,accountId,account,edition,scheduled,manualGroup,browser,
    blocked || scheduled?.authorizationStatus==='unverified',now);
  const tracked=!!(scheduled || plan.scheduledCapture?.enabled || plan.autoCollect || group || manualGroup || browser ||
    editionPoint || metrics || part.promotionCount || part.projectCount || (smart && account.collectionStatus));
  const jobState=scheduled?.status;
  let statusKey;
  if (scheduled?.authorizationStatus==='unverified') statusKey='authUnavailable';
  else if (['forbidden','error','reading','missed'].includes(jobState)) statusKey=jobState;
  else statusKey=group?.status ?? jobState ?? manualGroup?.status ?? browser?.status ??
    (smart?account.collectionStatus:null) ?? (observed(metrics)?'ok':plan.status==='upcoming'?'upcoming':'unknown');
  return {metrics,part,tracked,statusKey};
}
function bundledRows(accounts,plan) {
  const grouped={};
  for (const edition of ['marketing','standard']) {
    const observed=accounts.map(account=>account[edition]);
    grouped[edition]={...summedMetrics(observed.map(row=>row.metrics)),...unitSummary(observed.map(row=>row.part)),
      accountCount:observed.some(row=>row.tracked)?observed.filter(row=>row.tracked).length:null,
      ...rowStatus(observed.map(row=>row.statusKey))};
  }
  // Plans from the original browser monitor only measured smart-edition
  // projects. Preserve that observed scope until another edition is in scope.
  const legacyBrowserOnly=accounts.length && accounts.every(row=>!row.marketing.tracked) &&
    accounts.some(row=>row.standard.metrics?.metricSource==='browser');
  const points=legacyBrowserOnly?[grouped.standard]:[grouped.marketing,grouped.standard];
  const parts=accounts.flatMap(row=>[row.marketing.part,row.standard.part]);
  const total={...summedMetrics(points),...unitSummary(parts),accountCount:accounts.length,
    statusKey:plan.status ?? 'unknown',statusText:broadcastLabels[plan.status] ?? (plan.status==='ended'?'排期已结束':'状态未知')};
  const reason=missingManualRate(grouped);
  if (reason) total.rateReason=reason;
  return {total,...grouped};
}
function planEvidence(plan,now=Date.now()) {
  const accounts=new Map((plan.accounts ?? []).map(account=>[account.accountId,account]));
  const scheduled=new Map((plan.scheduledCapture?.accounts ?? []).map(account=>[account.accountId,account]));
  const ids=[...new Set(plan.accountIds ?? [...accounts.keys(),...scheduled.keys()])];
  return ids.map(accountId=>{
    const account=accounts.get(accountId) ?? (ids.length===1?plan:{});
    const candidate=scheduled.get(accountId);
    const capture=sameDailyScope(plan,accountId,candidate)?candidate:null;
    return {accountId,marketing:editionEvidence(accountId,account,capture,'marketing',plan,now),
      standard:editionEvidence(accountId,account,capture,'standard',plan,now)};
  });
}
function summaryRows(plan,evidence) {
  const rows=bundledRows(evidence,plan);
  if (!plan.accounts && !plan.aggregationRows) {
    if (evidence.length>1 && evidence.every(row=>!row.standard.metrics && !['forbidden','authUnavailable'].includes(row.standard.statusKey)) &&
        [plan.orders,plan.spendFen,plan.spendRateFenPerMinute].some(validRate)) {
      const browser=summedMetrics([{...plan,metricSource:'browser'}]);
      Object.assign(rows.standard,browser,{accountCount:evidence.length});
      Object.assign(rows.total,summedMetrics(rows.marketing.accountCount===null?[browser]:[rows.marketing,browser]));
    }
  }
  return rows;
}
function compatibleRows(stored,computed) {
  if (!stored) return computed;
  const rows={};
  for (const key of ['total','marketing','standard']) {
    // v2 summed projects and premium materials. Preserve unrelated metrics
    // while rebuilding the inventory from the evidence supplied by older hosts.
    const {unitCount,unitLabel,unitSource,unitEvidence,unitBreakdown,inventoryIssue}=computed[key];
    rows[key]={...stored[key],unitCount,unitLabel,unitSource,unitEvidence,unitBreakdown,inventoryIssue};
  }
  return rows;
}
export function livePlanRows(plan) {
  if (plan.unitInventoryVersion===3 && plan.aggregationRows) return plan.aggregationRows;
  return compatibleRows(plan.aggregationRows,summaryRows(plan,planEvidence(plan)));
}

const accountReportDay=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const dailyEditions=['marketing','standard'];
const dailyFields=['spendFen','impressions','clicks','conversions'];

function dailyValues(totals) {
  return Object.fromEntries(dailyFields.map(field=>[field,safeCount(totals?.[field])?totals[field]:null]));
}
function sumDailyReports(reports) {
  return Object.fromEntries(dailyFields.map(field=>[field,sumCounts(reports.map(report=>report?.[field]))]));
}
function spendAmounts(report) {
  return {total:report.total.spendFen,marketing:report.marketing.spendFen,standard:report.standard.spendFen};
}

function legacyBasicDaily(reading) {
  return [reading.legacyDailyDataTopic,reading.dailyDataTopic,reading.dataTopic]
    .every(topic=>topic===undefined || topic==='BASIC_DATA') && !Object.hasOwn(reading.errors ?? {},'daily');
}
function sameDailyScope(plan,accountId,reading) {
  return reading && (reading.accountId===undefined || reading.accountId===accountId) &&
    (reading.advertiserId===undefined || reading.advertiserId===accountId) &&
    (reading.planId===undefined || reading.planId===plan.id) &&
    (reading.company===undefined || reading.company===plan.company);
}
function inReportDay(point,start,end,now,today) {
  return point.statDate===today && safeCount(point.readAt) && point.readAt>=start && point.readAt<end &&
    point.readAt<=now && accountReportDay.format(point.readAt)===today;
}
function scheduledDayPoint(plan,reading,edition) {
  const {accountId}=reading, daily=reading.latestDaily?.[edition];
  const group=reading.editionReports?.[edition];
  if (!sameDailyScope(plan,accountId,reading) || !sameDailyScope(plan,accountId,daily) ||
      reading.status==='forbidden' || (sameDailyScope(plan,accountId,group) && group.status==='forbidden') ||
      (daily.edition!==undefined && daily.edition!==edition) ||
      (daily.dailyDataTopic!==undefined && daily.dailyDataTopic!==entityDimensions[edition].topic) ||
      !dailyFields.every(field=>safeCount(daily.totals?.[field]))) return null;
  return {accountId,status:'ok',statDate:daily.statDate,readAt:daily.readAt,[edition]:daily.totals};
}
function scheduledReadNote(plan,selected,now) {
  const ids=new Set(plan.accountIds);
  const jobs=(plan.scheduledCapture?.accounts ?? []).filter(r=>ids.has(r.accountId) && sameDailyScope(plan,r.accountId,r));
  if (jobs.some(r=>r.status==='forbidden' && r.authorizationStatus!=='unverified')) return '账户授权失效';
  const pending=jobs.filter(r=>r.authorizationStatus==='unverified');
  if (pending.length) {
    const retryAt=Math.min(...pending.map(r=>r.nextAt).filter(at=>safeCount(at) && at>now));
    return '报表授权待复核'+(Number.isFinite(retryAt)?' · 下次复核 '+dateTime(retryAt):'');
  }
  if (!jobs.some(r=>['error','partial'].includes(r.status))) return '';
  const notes=[jobs.every(r=>r.status==='error')?'本轮读取失败':'本轮部分读取'];
  for (const edition of dailyEditions) {
    const bySource=new Map();
    for (const job of jobs) {
      if (job.status!=='error' && !Object.hasOwn(job.editionReports?.[edition]?.errors ?? {},'daily')) continue;
      const point=selected.get(edition)?.get(job.accountId);
      if (!point) continue;
      if (!bySource.has(point.source)) bySource.set(point.source,[]);
      bySource.get(point.source).push(point.readAt);
    }
    for (const [source,times] of bySource) {
      const first=Math.min(...times),last=Math.max(...times);
      notes.push(editions[edition]+'采用 '+dateTime(first)+(last===first?'':' 至 '+dateTime(last))+' 的'+source);
    }
  }
  return notes.join(' · ');
}
function apiDayReport(plan,accountId,reading,allowLegacy) {
  if (!sameDailyScope(plan,accountId,reading)) return null;
  const {status,statDate,readAt,editionReports}=reading;
  const point={accountId,status,statDate,readAt};
  if (editionReports) {
    for (const edition of dailyEditions) {
      const group=editionReports[edition];
      if (!sameDailyScope(plan,accountId,group)) continue;
      if (group.status==='forbidden') (point.forbiddenEditions ??= []).push(edition);
      if ((allowLegacy || reading.latestDaily===undefined) &&
          ['ok','partial'].includes(group.status) && !Object.hasOwn(group.errors ?? {},'daily') &&
          (group.dailyDataTopic===undefined || group.dailyDataTopic===entityDimensions[edition].topic)) {
        point[edition]=group.totals;
      }
    }
  } else if (allowLegacy && reading.reportEdition!=='both' && legacyBasicDaily(reading)) {
    // Historical reportEdition identified the detail report. Its flat account
    // daily always queried BASIC_DATA, including when reportEdition was standard.
    point.marketing=reading;
  }
  return point;
}
function resolveTodayReport(plan,now,selected) {
  const ids=new Set(plan.accountIds ?? []);
  const {start,end}=captureWindow(plan,plan),manualWindow=captureWindow(plan);
  if (!ids.size || !Number.isFinite(start) || !Number.isFinite(end) || end<=start ||
      (plan.status==='upcoming' && !['enabledAds','scheduled'].includes(plan.capturePolicy)) || now<start || !safeCount(now) || !Number.isFinite(new Date(now).getTime())) {
    return {total:dailyValues(),marketing:dailyValues(),standard:dailyValues()};
  }
  const today=accountReportDay.format(now);
  const cutoffs=new Map((plan.scheduledCapture?.accounts ?? []).filter(row=>ids.has(row.accountId) &&
    sameDailyScope(plan,row.accountId,row) && safeCount(row.authorizationAfter)).map(row=>[row.accountId,row.authorizationAfter]));
  const saved=!plan.accounts && plan.todaySpendSnapshot;
  const useSnapshot=saved?.statDate===today && safeCount(saved.asOf) && saved.asOf>=start && saved.asOf<=now &&
    (saved.planId===undefined || saved.planId===plan.id) && (saved.company===undefined || saved.company===plan.company) &&
    (saved.accountIds===undefined || (Array.isArray(saved.accountIds) && new Set(saved.accountIds).size===ids.size &&
      saved.accountIds.every(id=>ids.has(id)))) &&
    [...cutoffs.values()].every(at=>saved.asOf>at) &&
    accountReportDay.format(saved.asOf)===today && accountReportDay.format(end-1)>=today;
  const latest=new Map([...ids].map(id=>[id,{}]));
  const forbidden=new Set();
  function consider(point,source,window=manualWindow) {
    if (!point || !ids.has(point.accountId)) return;
    for (const edition of point.status==='forbidden'?dailyEditions:point.forbiddenEditions ?? []) forbidden.add(edition);
    if (!['ok','partial','reading'].includes(point.status) || !inReportDay(point,window.start,window.end,now,today) ||
        point.readAt<=(cutoffs.get(point.accountId) ?? -1)) return;
    const account=latest.get(point.accountId);
    for (const edition of dailyEditions) {
      const totals=point[edition];
      if (dailyFields.some(field=>safeCount(totals?.[field])) && (!account[edition] || point.readAt>=account[edition].readAt)) {
        account[edition]={readAt:point.readAt,totals,source};
      }
    }
  }
  if (ids.size===1) {
    const [id]=ids, daily=plan.daily;
    if (daily?.accountId===id && sameDailyScope(plan,id,daily)) {
      consider({accountId:id,readAt:daily.readAt,statDate:daily.date,
        marketing:legacyBasicDaily(daily)?daily.totals:null,
        status:['paused','ended','loading'].includes(daily.status)?'ok':daily.status},'独立账户日报');
    }
    consider(apiDayReport(plan,id,plan.apiReading,true),'手动 API 日报');
  }
  for (const account of plan.accounts ?? []) consider(apiDayReport(plan,account.accountId,account.apiReading,true),'手动 API 日报');
  for (const reading of plan.scheduledCapture?.accounts ?? []) {
    const window=captureWindow(plan,reading);
    consider(apiDayReport(plan,reading.accountId,reading,false),'排期日报',window);
    for (const edition of dailyEditions) consider(scheduledDayPoint(plan,reading,edition),'排期日报',window);
  }
  function sumEdition(edition) {
    if (forbidden.has(edition)) return dailyValues();
    const points=[...latest.values()].map(account=>account[edition]);
    if (useSnapshot) {
      // A compact list can omit newer, per-account API readings. Old snapshots
      // prove only spend. Never fill their other fields from a different source.
      if (!points.some(point=>point && point.readAt>saved.asOf)) {
        return dailyValues(saved.report ? saved.report[edition] : {spendFen:saved.amounts?.[edition]});
      }
      if (points.some(point=>!point || point.readAt<saved.asOf)) return dailyValues();
    }
    const totals=sumDailyReports(points.map(point=>point?.totals));
    if (selected && dailyFields.some(field=>totals[field]!==null)) {
      selected.set(edition,new Map([...latest].map(([id,account])=>[id,account[edition]])));
    }
    return totals;
  }
  const marketing=sumEdition('marketing'),standard=sumEdition('standard');
  return {total:sumDailyReports([marketing,standard]),marketing,standard};
}
export function liveTodayReport(plan,now=Date.now()) {
  return resolveTodayReport(plan,now);
}
export function liveTodaySpend(plan,now=Date.now()) {
  return spendAmounts(liveTodayReport(plan,now));
}

export function liveAccountRows(plan,accountId) {
  const account=plan.accounts?.find(row=>row.accountId===accountId);
  if (plan.unitInventoryVersion===3 && account?.aggregationRows) return account.aggregationRows;
  return compatibleRows(account?.aggregationRows,bundledRows(planEvidence(plan).filter(row=>row.accountId===accountId),plan));
}
export function attachLivePlanRows(plan,{now=Date.now()}={}) {
  const evidence=planEvidence(plan,now);
  const accounts=new Map((plan.accounts ?? []).map(account=>[account.accountId,account]));
  // The list omits per-account monitor evidence. Keep the checked daily sums
  // and the previous spend-only projection for clients with a cached module.
  const asOf=now;
  const report=plan.accounts?.some(account=>account.apiReading) ? liveTodayReport(plan,asOf) : null;
  const snapshot=report && {planId:plan.id,company:plan.company,accountIds:[...new Set(plan.accountIds)],
    statDate:accountReportDay.format(asOf),asOf,report,amounts:spendAmounts(report)};
  const aggregationRows=summaryRows(plan,evidence);
  return {...plan,unitInventoryVersion:3,unitCount:aggregationRows.total.unitCount,aggregationRows,
    ...(snapshot && {todaySpendSnapshot:snapshot}),
    accounts:evidence.map(row=>{
      const aggregationRows=bundledRows([row],plan);
      return {...accounts.get(row.accountId),accountId:row.accountId,unitCount:aggregationRows.total.unitCount,aggregationRows};
    })};
}

const rateHistoryKey='ai-ocean.wall.rates.v1';
let rateHistories;
function readRateHistories() {
  if (rateHistories) return rateHistories;
  try {
    const entries=JSON.parse(globalThis.window?.sessionStorage.getItem(rateHistoryKey) ?? '[]');
    rateHistories=new Map(entries.slice(-8));
  } catch {
    rateHistories=new Map();
  }
  return rateHistories;
}

function saveRateHistory(key,points,cutoff,deniedIds) {
  rateHistories.delete(key);
  if (cutoff>=0) rateHistories.set(key,{points,cutoff,...(deniedIds?.length && {deniedIds})});
  else if (points.length) rateHistories.set(key,points);
  if (rateHistories.size>8) rateHistories.delete(rateHistories.keys().next().value);
  try {
    globalThis.window?.sessionStorage.setItem(rateHistoryKey,JSON.stringify([...rateHistories]));
  } catch {
    // Storage can be disabled. This tab still tracks new samples in memory.
  }
}

// Capture events in older databases contain only a status. Accumulate measured
// aggregate rates from incoming snapshots; a page poll is never a new observation.
export function liveRateTrend(plan,now=Date.now()) {
  const window=captureWindow(plan,plan),start=window.start,end=Math.min(now,window.end-1);
  if (!plan.id || !plan.company || !safeCount(start) || !safeCount(end) || end<start ||
      (plan.status==='upcoming' && !['enabledAds','scheduled'].includes(plan.capturePolicy))) return [];
  const accountIds=new Set(plan.accountIds);
  const ids=[...accountIds].sort();
  const key=JSON.stringify([plan.company,plan.id,plan.startsAt,plan.endsAt,ids]);
  const histories=readRateHistories();
  const scheduled=plan.scheduledCapture?.accounts ?? [];
  const entry=histories.get(key);
  const previousCutoff=safeCount(entry?.cutoff)?entry.cutoff:-1;
  // Older tabs persisted a plain array before the cutoff was stored with it.
  const saved=Array.isArray(entry)?entry:entry?.points;
  const previousDenials=Array.isArray(entry?.deniedIds)?entry.deniedIds:[];
  const denials=new Map();
  const recovered=new Set();
  let cutoff=previousCutoff;
  function observe(id,r) {
    if (!accountIds.has(id) || !sameDailyScope(plan,id,r)) return;
    const after=safeCount(r.authorizationAfter)?r.authorizationAfter:-1;
    cutoff=Math.max(cutoff,after);
    if (r.status==='forbidden' || Object.values(r.editionReports ?? {}).some(g=>sameDailyScope(plan,id,g) && g.status==='forbidden')) {
      denials.set(id,Math.max(after,denials.get(id) ?? -1));
    } else if (['ok','partial','empty'].includes(r.status) && safeCount(r.readAt) && r.readAt>previousCutoff && r.readAt<=now) recovered.add(id);
  }
  for (const r of scheduled) observe(r?.accountId,r);
  for (const a of plan.accounts ?? []) observe(a?.accountId,a?.apiReading);
  observe(plan.apiReading?.accountId ?? plan.apiReading?.advertiserId ?? (ids.length===1?ids[0]:null),plan.apiReading);
  if (denials.size) {
    const deniedIds=[...denials.keys()].sort();
    for (const [id,after] of denials) {
      // A legacy denial has no server timestamp. Fence it at its first
      // observation, including when another account already has a watermark.
      if (after<0 && !previousDenials.includes(id)) cutoff=Math.max(cutoff,end);
    }
    if (saved?.length || cutoff>previousCutoff || deniedIds.join(',')!==previousDenials.join(',')) {
      saveRateHistory(key,[],cutoff,deniedIds);
    }
    return [];
  }
  const inRange=at=>safeCount(at) && at>=start && at<=end && at>cutoff;
  const unresolved=previousDenials.filter(id=>!recovered.has(id));
  // Cached chart points only retained their end time. On a new watermark
  // rebuild from the incoming rate, whose start and end can both be checked.
  const points=cutoff===previousCutoff && Array.isArray(saved)?saved.filter(p=>p && inRange(p.at) &&
    (p.spendRateFenPerMinute===null || validRate(p.spendRateFenPerMinute))).slice(-60):[];
  const last=points.at(-1);
  const {sampledAt,rateFrom,spendRateFenPerMinute}=livePlanRows(plan).total;
  if (validRate(spendRateFenPerMinute) && inRange(sampledAt) && inRange(rateFrom) && rateFrom<sampledAt &&
      accountReportDay.format(rateFrom)===accountReportDay.format(sampledAt)) {
    if (last && (last.at>sampledAt || (last.at===sampledAt && last.spendRateFenPerMinute===spendRateFenPerMinute))) return points;
    if (last?.at===sampledAt) points.pop();
    // Jobs for multiple accounts can be staggered. A tiny gap between their
    // common windows does not mean a round was missed. A full window does.
    if (last && last.spendRateFenPerMinute!==null && last.at<rateFrom &&
        (ids.length===1 || accountReportDay.format(last.at)!==accountReportDay.format(sampledAt) || rateFrom-last.at>=sampledAt-rateFrom)) {
      points.push({at:rateFrom,spendRateFenPerMinute:null});
    }
    points.push({at:sampledAt,spendRateFenPerMinute});
  } else {
    const at=plan.wall?.samples?.[0]?.at ?? sampledAt;
    if (!last || last.spendRateFenPerMinute===null || !inRange(at) || at<=last.at) {
      if (cutoff>previousCutoff || unresolved.length!==previousDenials.length) saveRateHistory(key,points,cutoff,unresolved);
      return points;
    }
    points.push({at,spendRateFenPerMinute:null});
  }
  const recent=points.slice(-60);
  saveRateHistory(key,recent,cutoff);
  return recent;
}
