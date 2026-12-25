import {randomBytes} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {accountLiveAt} from './directory-coverage.mjs';
import {confirmedNoRecord} from './operations-evidence.mjs';
import {detailEligible} from './client-analysis-detail.mjs';
import {expertAudience, expertOrigin, expertDetailFields, expertDetailText, validExpertFields} from './expert-scope.mjs';
import {knowledgeRole} from './experience-reader.mjs';
import {hasFields, isAccountId, isAccountList} from './server-config.mjs';

const company = 'orgalpha';
const advice = Object.freeze({
  delay: '零付费时核对广告归因回传、前序操作和剩余额度。未调控也可能恢复，避免据此连续降价。',
  speed: '核对整场广告归因付费速度与单位成本。多对象停投后短窗改善也可能长窗反转。',
  cost: '仅用同截止的整场广告归因付费与消耗。零付费不算均价，不跨户补数。',
  scale: '短期转化高峰可能自然回落。先查持续性和真实预算瓶颈，不因短窗好转追价或连续放量。',
  object: '整场表现不能定位单个低效对象。检查当日对象实测、前序操作及相互干扰，避免批量开关。',
  cooldown: '调控后短窗只作初判，核对20、30分钟是否反转。嵌套窗口不相加，不延误止损。',
  budget: '核对目标、剩余额度及真实预算瓶颈。提高预算不能解决零转化，计划余量不可直接用作出价。',
  restart: '自然重开核对新场身份和授权，保留当日累计风险，不通过重开重置额度。'
});
const unit='广告归因付费';
const checks={
  delay:'核回传延迟及自然恢复', speed:'同时核转化速度、耗速与成本', cost:'核全户同截止，零转化不算均价',
  scale:'核峰值持续性，避免追价', object:'核单对象实测，勿按整场归因', cooldown:'核20及30分钟反转和干扰',
  budget:'核余量及瓶颈，零转化不靠提额', restart:'重开核授权，保留日内风险'
};
const prompt = '\n专家复核项是历史提示。先依据本场实时数据作判断，逐项核对适用条件。历史观察中箭头为转化数前后变化，对照和干扰须一并考虑，重叠窗口及同场样本不相加，不推断因果。场景不符或仅作背景时不能当作操作依据。逐项区分历史观察与本场核对。本场依据只取请求中的同口径读数、实际目标、可比增量和对象状态。历史数值已隔离时仅用核查问题，依据本场核对结果独立判断。仅作背景的历史可提醒核对数据缺口或风险，不能把旧变化幅度、票数或单场结果用于本场预测。只有这项核对确实用于本场判断才报used，否则报ignored；本场证据相反报conflict。check仅提示检查，risk仅作反例，均不授权，不指定对象和金额，不可单独触发操作，不延迟必要暂停、下调和止损。保留既定JSON输出及内层动作格式，仅在最外层另加expertUse数组，每项严格为{"token":"同输入","status":"used或ignored或conflict","basis":"cost或pace或delay或risk或data或none"}。每个token反馈一次，实际采用必须有本场依据，不能采用选ignored。';
const validVersion = version => typeof version === 'string' && /^[0-9a-f]{64}$/u.test(version);
const validRef = value => typeof value==='string' && /^[0-9a-f]{16}$/u.test(value);

function catalogItems(data) {
  if (!Array.isArray(data.catalog) || data.catalog.length>128 || !Number.isSafeInteger(data.published) ||
      data.published<=0 || data.published>8_640_000_000_000_000) return [];
  const rows=[], seen=new Set();
  for (const row of data.catalog) {
    if (!hasFields(row,['ref','checks','level','stage','condition'],['detail','background']) ||
        !validRef(row.ref) || seen.has(row.ref) || !validExpertFields(row) ||
        Object.hasOwn(row,'background') && row.background!==true) return [];
    const {ref,checks,level,stage,condition}=row;
    const fields=expertDetailFields(row.detail);
    if (Object.hasOwn(row,'detail') && !fields) return [];
    if (row.background && fields) fields.等级='仅作背景·'+fields.等级;
    const detail=fields && {口径:unit,...fields};
    const grade = row.background ? 'background' : row.detail?.grade;
    const topicOnly = level === 'check' && row.background === true && row.detail?.grade === 'pending' &&
      row.detail.scene === 'baseline' && isDeepStrictEqual(row.detail.facts, [{window:'total',change:'unknown'}]) &&
      isDeepStrictEqual(row.detail.limits,['partial','noProof']);
    rows.push({ref,checks:[...checks],level,stage,condition,grade,topicOnly,...(detail && {detail})});
    seen.add(ref);
  }
  return rows;
}

export function expertAuditCatalog(data,accountIds) {
  if (data?.company!==company || !validVersion(data.version) || !Array.isArray(data.items) || data.items.length>32 ||
      accountIds!==undefined && (!isAccountList(accountIds) || !accountIds.length ||
        data.audience!==expertAudience(company,data.version,accountIds))) {
    return {version:null,count:0,published:null,catalog:[]};
  }
  const catalog=catalogItems(data).map(({detail,grade,topicOnly,...row})=>({...row,...(detail && {detail:unit+expertDetailText(detail)})}));
  const count=catalog.length || data.items.reduce((n,x)=>n+(x?.slots ? Object.keys(x.slots).length : 1),0);
  return {version:data.version,count,published:catalog.length ? data.published : null,catalog};
}

function currentReadOnly(account, room, asOf, now) {
  const reports = room.spendByAccount?.filter(row => row?.accountId === account.accountId);
  const liveAt = accountLiveAt(room, account.accountId);
  const current = at => Number.isSafeInteger(at) && at >= room.startedAt && at <= room.observedAt &&
    now - at < 120_000 && beijingDay(at) === beijingDay(now);
  return account.stale === true && account.analysisCore !== true && account.detailPartial === false &&
    (!account.detailIssues || Array.isArray(account.detailIssues) && !account.detailIssues.length) &&
    reports?.length === 1 && current(reports[0].at) && current(liveAt) &&
    confirmedNoRecord(account, reports[0].fen, room, asOf, now);
}

function permitted(view, room, kind, now, readOnly) {
  const role = knowledgeRole(view);
  const ids = view?.health?.knowledgeAccountIds;
  if (!Array.isArray(view?.accounts) || !isAccountId(room?.anchorId) || !room.awemeId || room.company && room.company!==company ||
      !Number.isSafeInteger(room.startedAt) || room.startedAt>room.observedAt ||
      !Number.isSafeInteger(room.observedAt) || !Number.isSafeInteger(view.asOf) ||
      view.asOf<room.observedAt || view.asOf-room.observedAt>=120000 || room.endedAt!==null) return false;
  if (room.dataIssue && !(room.dataIssue==='binding' && room.partial===true && room.adEligible===true) ||
      view.health?.ordersEnabled!==false || room.orderAnalysis?.source!=='ad' || room.orderAnalysis?.scope!=='room') return false;
  if (readOnly && (kind !== 'managed' || !isAccountList(readOnly) || !isAccountList(room.accountIds) ||
      readOnly.length >= room.accountIds.length || !readOnly.every(id => room.accountIds.includes(id)) ||
      !Array.isArray(room.spendByAccount))) return false;
  const accounts=new Map(view.accounts.map(a=>[a?.accountId,a]));
  const currentDetail = at => Number.isSafeInteger(at) && at>0 && at>=room.startedAt && at<=view.asOf && at<=now &&
    now-at<5*60_000 && beijingDay(at)===beijingDay(now);
  function bound(id) {
    const a=accounts.get(id);
    if (!ids.includes(id) || !a) return false;
    if (readOnly?.includes(id)) {
      if (!currentReadOnly(a, room, view.asOf, now)) return false;
    } else if (a.stale || a.analysisCore===true) {
      return kind==='analysis' && a.analysisCore===true && !view.health.detailTruncated &&
        detailEligible(a,room.awemeId,currentDetail);
    }
    return (!a.company || a.company===company) &&
      Array.isArray(a.awemes) && a.awemes.some(row=>row?.awemeId===room.awemeId && row.valid!==false &&
      (!row.company || row.company===company) && (!row.accountId || row.accountId===id));
  }
  return role?.read && isAccountList(ids) && room?.status === 'LIVING' && !room.demo &&
    !room.conflict && !room.adConflict && !room.mixed && !room.reportRegressed && !room.corrected &&
    isAccountList(room.accountIds) && room.accountIds.length && room.accountIds.every(bound);
}

function currentStage(elapsed) {
  return elapsed < 30*60_000 ? 'opening' : elapsed < 120*60_000 ? 'steady' : 'late';
}

function applicable(view, room, crossAccount, now, kind, readOnly) {
  const data = view?.health?.expert;
  if (view?.company !== company || data?.company !== company || !validVersion(data.version) || !Array.isArray(data.items) ||
      !data.items.length || data.items.length > 32 || !Number.isSafeInteger(now) || now<=0 || now>8_640_000_000_000_000 ||
      !permitted(view,room,kind,now,readOnly) || view.asOf>now || now-room.observedAt>=120000 ||
      data.published!==undefined && (!Number.isSafeInteger(data.published) || data.published>now || now-data.published>7*86400000) ||
      data.audience!==expertAudience(company,data.version,view.health.knowledgeAccountIds)) return null;
  const count = room.orderAnalysis.count;
  if (!Number.isSafeInteger(count) || count<0) return null;
  const stage=currentStage(room.observedAt-room.startedAt);
  if (currentStage(now-room.startedAt)!==stage) return null;
  const condition = count===0 ? 'zero' : 'positive';
  const local = expertOrigin(company,data.version,room);
  const catalog=new Map(catalogItems(data).map(row=>[row.ref,row]));
  const candidates=[];
  function add(code,level,at,when,origins) {
    if (!['any',stage].includes(at) || !['any',condition].includes(when) ||
        !Array.isArray(origins) || !origins.length || origins.length>128) return;
    for (const source of origins) {
      if (typeof source?.origin!=='string' || !/^[0-9a-f]{32}$/u.test(source.origin) ||
          !validRef(source.token) || source.origin!==local && crossAccount!==true) continue;
      const entry=catalog.get(source.ref);
      if (source.ref!==undefined && (!entry || !entry.checks.includes(code) || entry.level!==level ||
          entry.stage!==at || entry.condition!==when)) continue;
      const detail=entry?.detail;
      const {grade, topicOnly} = entry ?? {};
      const check=detail ? entry.checks.map(key=>checks[key]).join('。')+'。' : advice[code];
      candidates.push({code,level,stage:at,condition:when,source:entry?.ref ?? source.token,origin:source.origin,
        codes:entry?.checks ?? [code],grade,topicOnly,local:source.origin===local,slot:source.token,check,detail});
    }
  }
  for (const row of data.items) {
    if (typeof row?.code!=='string' || !Object.hasOwn(advice,row.code) || !['check','risk'].includes(row.level)) continue;
    if (!row.slots) add(row.code,row.level,row.stage,row.condition,row.origins);
    else for (let i=0;i<12;i++) {
      add(row.code,row.level,['any','opening','steady','late'][Math.floor(i/3)],['any','zero','positive'][i%3],row.slots[i]);
    }
  }
  return {stage,condition,candidates};
}

export function managedExpertKey(view, room, at, crossAccount) {
  const context = applicable(view, room, crossAccount, at, 'managed');
  if (!context?.candidates.length) return null;
  const {version} = view.health.expert;
  return JSON.stringify([version, view.health.knowledge.revision, context.stage, context.condition, context.candidates]);
}

function currentCheck(body, kind) {
  if (kind !== 'managed') return '';
  const {本场消耗分: fen, 本场归因付费次数: count, 目标付费成本分: cost, 目标付费次数: goal} = body;
  const gap = 0;
  const valid = value => Number.isSafeInteger(value) && value >= 0;
  if (![fen, count, cost, goal].every(valid) || !cost || !goal) return '';
  const compare = count === 0 ? '零转化，不能计算均价，请先排查回传延迟' : fen === 0 ?
    '核算消耗为零，成本待核' : BigInt(fen) > BigInt(count) * BigInt(cost) ?
      '同期成本超过本次目标，核对增量与单对象证据' : '同期成本未超本次目标，仍需核查持续性及真实预算瓶颈';
  const exhausted = BigInt(fen) >= BigInt(cost) * BigInt(goal) ? '已达本次目标总额，禁止放量。' : '';
  const unpaired = valid(gap) && gap > 0 ? '核算后有新增消耗，不能计入同期成本。' : '';
  return '\n本场' + unit + '核对结果：' + compare + '。' + exhausted + unpaired +
    '请在当前授权候选内独立判断。仅凭累计超标不能定位单户，若连续耗费无新增转化且具体对象证据充分，应核对可选控耗动作及其风险。';
}

export function managedCheck(input, instructions) {
  let data;
  try { data = JSON.parse(input); } catch { return instructions; }
  if (!data || typeof data !== 'object') return instructions;
  const check = currentCheck(data, 'managed');
  return instructions.length + check.length <= 16384 ? instructions + check : instructions;
}

const metric = n => Number.isSafeInteger(n) && n >= 0;

function liveChecks(body, room, kind, now, analysisCost) {
  if (kind !== 'managed' && kind !== 'analysis') return null;
  const basis = room.orderAnalysis;
  const {spendFen: spend, count, through} = basis;
  const cost = kind === 'analysis' ? basis.targetCostFen : body.目标付费成本分;
  const series = '新增广告归因付费次数';
  const {spendFen, count: paid, through: end} = kind === 'analysis' ? body.orderAnalysis ?? {} :
    {spendFen: body.本场消耗分, count: body.本场归因付费次数, through: body.核算截止时间毫秒};
  if (spendFen !== spend || paid !== count || end !== through ||
      basis.targetCostFen != null && basis.targetCostFen !== cost) return null;
  if (![through, spend, count, cost].every(metric) || !cost || through < room.startedAt ||
      through > now || now - through >= 120000 || body.本场判断?.complete === false) return null;
  const over = (fen, n) => BigInt(fen) > BigInt(cost) * BigInt(n);
  const result = {over: count > 0 && over(spend, count), zero: !count && spend > 0};
  const recent = body.本场最近核算时段;
  if (!Array.isArray(recent) || recent.length !== 2) return result;
  let until = through, available = spend, remaining = count;
  const pair = [];
  for (const row of recent) {
    const {起点毫秒: from, 截止毫秒: to, 新增消耗分: fen, [series]: n} = row ?? {};
    if (![from, to, fen, n].every(metric) || from < room.startedAt || to !== until ||
        to - from < 600000 || to - from > 720000 || fen > available || n > remaining) return result;
    pair.push({fen, n, ms: BigInt(to - from)});
    available -= fen;
    remaining -= n;
    until = from;
  }
  const [last, prior] = pair;
  const stalled = last.n === 0 && prior.n === 0 && last.fen > 0 && prior.fen > 0 && last.fen + prior.fen >= cost;
  const fading = BigInt(last.fen) * prior.ms >= BigInt(prior.fen) * last.ms &&
    BigInt(last.n) * prior.ms < BigInt(prior.n) * last.ms && last.fen >= cost && over(last.fen, last.n);
  const efficient = last.n > 0 && prior.n > 0 && last.fen > 0 && prior.fen > 0 &&
    !over(last.fen, last.n) && !over(prior.fen, prior.n);
  const latest = body.本场同截止增量窗口?.[0];
  const shortMs = latest?.实际时长毫秒, shortFen = latest?.新增消耗分, shortCount = latest?.[series];
  const turning = latest?.窗口分钟 === 5 && latest.截止毫秒 === through && metric(latest.起点毫秒) &&
    metric(shortMs) && shortMs === through - latest.起点毫秒 && shortMs >= 300000 && shortMs <= 420000 &&
    metric(shortFen) && shortFen >= cost && shortFen <= last.fen && metric(shortCount) && shortCount <= last.n &&
    over(shortFen, shortCount) && BigInt(shortFen) * last.ms >= BigInt(last.fen) * BigInt(shortMs) &&
    BigInt(shortCount) * last.ms < BigInt(last.n) * BigInt(shortMs) &&
    BigInt(last.fen) * prior.ms >= BigInt(prior.fen) * last.ms && BigInt(last.n) * prior.ms < BigInt(prior.n) * last.ms;
  return {...result, paired:true, stalled, fading, turning, efficient};
}

function assess(candidate, live) {
  const {detail, codes} = candidate;
  if (!live || !detail || candidate.grade === 'background' && !(candidate.topicOnly && live.paired)) return;
  const has = (...names) => names.some(name => codes.includes(name));
  if (live.stalled && has('delay','speed','cost','scale','budget','cooldown'))
    return {risk:true, text:'相邻两段均耗费且无新增转化，合计达到单次目标成本。核回传和可控对象。'};
  if (live.fading && has('speed','cost','scale','budget','cooldown'))
    return {risk:true, text:'后段耗速未降、转化变慢且增量成本不达标，复核追价风险。'};
  if (live.zero && has('delay','budget','cost')) return {text:'有消耗无转化，先查回传，不能用提额纠正。'};
  if (live.turning && has('scale','speed'))
    return {risk:true, text:'后十分钟转化放慢且耗速未降，末段继续恶化并超出目标成本。避免追涨。'};
  if (live.over && has('cost','object','speed','scale','budget')) return {text:'同期成本偏高，逐个核对对象，不可整场归因。'};
  if (live.efficient && has('scale','budget','speed'))
    return {text:'相邻两段均有转化且增量成本达标，核实预算瓶颈、余量及授权后再判断。'};
  if (has('speed','scale','cooldown')) return {text:'暂未证实持续改善或恶化，勿把单个短窗外推至全场。'};
  if (has('object','budget')) return {text:'仅按当日对象证据和授权额度判断，不能用整场均值定位对象。'};
  if (has('restart')) return {text:'按本场身份和当日累计额度复查，重开不能重置风险。'};
  if (has('cost','delay')) return {text:'本场需区分同期成本和回传时差，勿用旧场回单推算。'};
}

function reviewPlan(items, live, kind) {
  if (kind !== 'managed' || !live) return;
  const rules = new Set();
  let restrict = false, warning = false;
  for (const item of items) {
    if (!item.review) continue;
    if (item.review.risk) warning = true;
    for (const code of item.codes) rules.add(code === 'speed' ? 'pace' : code);
    if (item.review?.risk && ['counter','observe'].includes(item.grade)) restrict = true;
  }
  if (rules.size) return {rules:[...rules], restrict, warning};
}

export function expertDecision(plan, action, growth, priorHold, invalidFeedback, confirmedConflict) {
  const hold = priorHold || growth && (invalidFeedback || plan?.restrict === true);
  if (!plan || invalidFeedback && !confirmedConflict) return {hold};
  const initial = ['budget','bid'].includes(action) ? 'adjust' : action;
  const outcome = confirmedConflict ? 'review' : plan.restrict && growth && !priorHold ? 'blocked' :
    plan.restrict || plan.warning ? 'review' : 'checked';
  return {hold, impact:{rules:plan.rules, outcome, initial, final:hold ? 'hold' : initial}};
}

export function expertCurrent(expert, view, crossAccount, now=view?.asOf) {
  if (!expert) return true;
  const room=Array.isArray(view?.rooms) && view.rooms.find(r=>r?.roomId===expert.roomId);
  const current=applicable(view,room,crossAccount,now,expert.kind,expert.readOnly);
  return !!(current && expert.company===company && view.health.expert.version===expert.version &&
    view.health.knowledge.revision===expert.access && (crossAccount===true)===expert.crossAccount &&
    room.anchorId===expert.anchorId && room.awemeId===expert.awemeId && room.startedAt===expert.startedAt &&
    room.observedAt>=expert.observedAt &&
    room.accountIds.toSorted().join()===expert.group && current.stage===expert.stage && current.condition===expert.condition &&
    expert.items.every(item=>current.candidates.some(s=>s.source===item.source && s.origin===item.origin &&
      s.slot===item.slot && s.grade===item.grade && s.topicOnly===item.topicOnly && isDeepStrictEqual(s.codes,item.codes) && s.check===item.check && isDeepStrictEqual(s.detail,item.detail) &&
      s.code===item.code && s.level===item.level && s.stage===item.stage && s.condition===item.condition)));
}

export function expertReference({view,room,input,instructions,kind,now,crossAccount,audit,readOnly,analysisCost}) {
  const current=applicable(view,room,crossAccount,now,kind,readOnly);
  if (current?.candidates.length === 0) audit?.noMatch();
  if (!current ||
      typeof input !== 'string' || typeof instructions !== 'string' || instructions.length+prompt.length > 16384) return null;
  const {stage,condition,candidates}=current;
  const priority = condition==='zero' ? ['delay','cost','budget','object','cooldown'] :
    kind==='creation' ? ['object','budget','scale','cooldown'] : ['scale','speed','object','budget','cooldown','cost'];
  let body;
  try { body=JSON.parse(input); } catch { return null; }
  if (!body || Array.isArray(body) || typeof body!=='object' || Object.hasOwn(body,'专家复核项')) return null;
  const live = liveChecks(body, room, kind, now, analysisCost);
  for (const candidate of candidates) candidate.review = assess(candidate, live);
  const codes=new Set(), items=[], notes=[];
  body.专家复核项=notes;
  const available=256*1024-JSON.stringify(body).length+2;
  function weight(s) {
    const i=priority.indexOf(s.code);
    return (s.review?.risk?80:s.review?16:0)+(s.local?48:0)+(s.grade==='background'?0:4)+(s.stage===stage?8:0)+(s.condition!=='any'?8:0)+(s.level==='risk'?4:0)+(i<0?0:6-i);
  }
  function include(candidate) {
    const {code,level,detail,check}=candidate;
    if (detail && items.some(item=>item.source===candidate.source || isDeepStrictEqual(item.detail,detail) && item.check===check)) return;
    const token=randomBytes(8).toString('hex');
    const note={token,level,核对:check,...(detail && {历史观察:detail})};
    if (candidate.review) note.本场核对 = (candidate.topicOnly ? '只用核查问题，历史数值已隔离。' : '') + candidate.review.text;
    const payload=JSON.stringify([...notes,note]);
    if (payload.length>available || Buffer.byteLength(payload)>2048) return;
    codes.add(code);
    items.push({...candidate,token});
    notes.push(note);
  }
  const ranked=candidates.sort((a,b)=>weight(b)-weight(a));
  for (const candidate of ranked) {
    if (!codes.has(candidate.code)) include(candidate);
    if (items.length===3) break;
  }
  if (items.length<3) for (const candidate of ranked) {
    if (candidate.detail) include(candidate);
    if (items.length===3) break;
  }
  if (!items.length) return null;
  const content=JSON.stringify(body);
  const review = kind === 'managed' && instructions.includes('本场' + unit + '核对结果：') ? '' : currentCheck(body, kind);
  const plan = reviewPlan(items, live, kind);
  const context = (kind === 'managed' ?
    instructions.replace('外层仅含 text 和 assessment。', '外层仅含 text、assessment 和 expertUse。') : instructions) + prompt +
    (plan?.restrict ? '本场连续增量风险已核实，本轮不可扩大投放，仍须独立判断维持或已授权的减量方案。' : '');
  if (context.length > 16384) return null;
  return {input:content,plan,instructions:context.length + review.length <= 16384 ? context + review : context,version:view.health.expert.version,items,company,kind,stage,condition,crossAccount:crossAccount===true,
    roomId:room.roomId,anchorId:room.anchorId,awemeId:room.awemeId,startedAt:room.startedAt,observedAt:room.observedAt,
    ...(readOnly?.length && {readOnly:[...readOnly]}), group:room.accountIds.toSorted().join(),access:view.health.knowledge.revision};
}
