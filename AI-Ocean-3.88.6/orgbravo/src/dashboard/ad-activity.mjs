import {basicReportTopics} from '../observation/api-daily.mjs';
import {adSwitchIdField,checkedAdSwitches} from '../observation/ad-switches.mjs';

const source='oceanengine-api';
const editionNames={standard:'智擎版',marketing:'标准版'};
const reportDay=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const pageSize=20,headPages=5,extraPages=5,maxPage=1000,maxRoundRows=(headPages+extraPages)*pageSize;
// At the 60-second cadence, allow one delayed round. An older increase cannot establish current activity.
export const adActivityFreshnessMs=120_000;
const validId=value=>typeof value==='string' && /^[1-9]\d{0,19}$/u.test(value);
const count=value=>Number.isSafeInteger(value) && value>=0;
const onDay=(time,day)=>count(time) && time<=8_640_000_000_000_000 && reportDay.format(time)===day;
const recent=(from,to)=>count(from) && count(to) && to>=from && to-from<=adActivityFreshnessMs;
const allowed=(actual,expected)=>actual===undefined || actual===expected;

function scoped(value,accountId,edition,day) {
  return value && allowed(value.source,source) && allowed(value.accountId,accountId) &&
    allowed(value.advertiserId,accountId) && allowed(value.edition,edition) && allowed(value.statDate,day) &&
    allowed(value.startDate,day) && allowed(value.endDate,day);
}

function adReport(group,{accountId,edition,statDate,at,now}) {
  const report=group?.apiReports?.ad, readAt=group?.adReadAt ?? at;
  if (!scoped(group,accountId,edition,statDate) || !scoped(report,accountId,edition,statDate) ||
      group.status==='error' || !allowed(report.level,'ad') || report.dataTopic!==basicReportTopics[edition] ||
      report.idField!==adSwitchIdField(edition) || !Array.isArray(report.rows) || report.rows.length>headPages*pageSize ||
      !onDay(at,statDate) || !onDay(now,statDate) || !onDay(readAt,statDate) ||
      readAt<at || readAt>now || !recent(at,now)) return null;
  if (report.ambiguousIds!==undefined && (!Array.isArray(report.ambiguousIds) || report.ambiguousIds.length>100 ||
      !report.ambiguousIds.every(validId))) return null;
  const invalid=new Set(report.ambiguousIds ?? []),amounts=new Map();
  for (const row of report.rows) {
    if (!validId(row?.id) || !count(row.spendFen) || !scoped(row,accountId,edition,statDate) || amounts.has(row.id)) invalid.add(row?.id);
    else amounts.set(row.id,row.spendFen);
  }
  for (const id of invalid) amounts.delete(id);
  const complete=report.complete===true && report.total===amounts.size && !invalid.size &&
    allowed(report.sampledRows,amounts.size) && !Object.hasOwn(group.errors ?? {},'ad');
  return {readAt,amounts,invalid,rowTimes:new Map(),rowPages:new Map(),complete};
}

function priorReport(previous,{accountId,edition,statDate,at}) {
  const group=previous?.editions?.[edition];
  if (previous?.source!==source || previous.accountId!==accountId || previous.statDate!==statDate ||
      !onDay(previous.sampledAt,statDate) || previous.sampledAt>=at ||
      group?.idField!==adSwitchIdField(edition) || group?.dataTopic!==basicReportTopics[edition] ||
      (group.readAt!==null && (!onDay(group.readAt,statDate) || group.readAt<previous.sampledAt || group.readAt>at)) ||
      !Array.isArray(group.rows) || group.rows.length>maxRoundRows || (group.readAt===null && group.rows.length) ||
      !Array.isArray(group.priorPeaks) || group.priorPeaks.length>maxRoundRows) return null;
  const rows=new Map(),peaks=new Map();
  for (const row of group.rows) {
    if (!validId(row?.id) || !count(row.spendFen) || !count(row.peakFen) || row.peakFen<row.spendFen || rows.has(row.id) ||
        !onDay(row.readAt,statDate) || row.readAt<group.readAt || row.readAt>at) return null;
    rows.set(row.id,row);
    peaks.set(row.id,row.peakFen);
  }
  for (const row of group.priorPeaks) {
    if (!validId(row?.id) || !count(row.peakFen) || peaks.has(row.id)) return null;
    peaks.set(row.id,row.peakFen);
  }
  return {readAt:group.readAt,complete:group.complete===true,rows,peaks,tail:group.tail};
}

const ordered=(before,after,head)=>head.sortField===head.idField ? BigInt(before.id)<=BigInt(after.id) : before.spendFen>=after.spendFen;
function checkedTailPage(data,head,query,preceding,following,current) {
  const {page,advertiserId,edition,startDate}=query;
  if (data?.source!==source || data.advertiserId!==advertiserId || !allowed(data.edition,edition) ||
      data.startDate!==startDate || data.endDate!==startDate || data.level!=='ad' || data.dataTopic!==head.dataTopic ||
      data.idField!==head.idField || !Array.isArray(data.rows) || data.rows.length>pageSize) return false;
  // A repeated object from the same scoped report also invalidates its earlier copy
  // when a shifted page is rejected for a changed total or reversed ordering.
  for (const row of data.rows) if (current.amounts.has(row?.id)) {
    current.invalid.add(row.id);current.amounts.delete(row.id);current.rowTimes.delete(row.id);current.rowPages.delete(row.id);
  }
  if (data.page!==page || data.total!==head.total || data.pageSize!==pageSize || data.sortField!==head.sortField ||
      data.rows.length!==Math.min(pageSize,data.total-(page-1)*pageSize)) return false;
  for (const row of data.rows) {
    if (!validId(row?.id) || !count(row.spendFen) || !scoped(row,advertiserId,edition,startDate)) return false;
    if (!ordered(preceding,row,head)) return false;
    preceding=row;
  }
  return !following || ordered(preceding,following,head);
}

// The ordinary report/model retains five pages. Activity checks use at most five more,
// reading a large report's same segment twice before moving to the next comparable pair.
async function extendAds(client,group,current,scope,prior,signal,clock) {
  const head=group.apiReports.ad;
  if (!count(head.total) || head.total<=headPages*pageSize) return {};
  const pages=Math.ceil(head.total/pageSize),lastPage=Math.min(pages,maxPage),first=headPages+1;
  const next=prior?.tail;
  const resume=Number.isInteger(next?.page) && next.page>=first && next.page<=lastPage;
  const from=resume && pages>headPages+extraPages?next.page:first;
  const pin=pages>headPages+extraPages && Number.isInteger(next?.pinnedPage) && next.pinnedPage>=first &&
    next.pinnedPage<=lastPage && validId(next.pinnedId) && recent(next.pinnedAt,scope.now) ? next.pinnedPage : null;
  const capacity=pin && (pin<from || pin>=from+extraPages)?extraPages-1:extraPages;
  const end=Math.min(from+capacity-1,lastPage);
  const batch=Array.from({length:end-from+1},(_,i)=>from+i);
  const orderedPages=pin?[pin,...batch.filter(page=>page!==pin)]:batch;
  const tail={page:from,total:head.total};
  const coverage={total:head.total,fromPage:from,toPage:end,pagesRead:0,maxQueryablePage:maxPage,...(pin && {pinnedPage:pin})};
  const headEnd=head.rows.at(-1);
  if (head.page!==1 || head.pageSize!==pageSize || head.pagesRead!==headPages ||
      ![head.idField,'stat_cost'].includes(head.sortField) || !validId(headEnd?.id) || !count(headEnd.spendFen) ||
      Object.hasOwn(group.errors ?? {},'ad') || typeof client?.readAdSwitches!=='function' ||
      typeof client?.readReportDetails!=='function') return {tail,coverage,issue:'尚无可继续核对的广告明细页'};
  if (resume && count(next.retryAt) && next.retryAt>scope.now) return {tail:{...next},coverage,issue:'扩展广告明细等待读取重试'};
  let issue;
  const received=[];
  const query={advertiserId:scope.accountId,edition:scope.edition,startDate:scope.statDate,endDate:scope.statDate,level:'ad'};
  for (const page of orderedPages) {
    const request={...query,page};
    try {
      signal.throwIfAborted();
      const result=await client.readReportDetails(request,{signal});
      signal.throwIfAborted();
      const readAt=clock();
      const before=received.findLast(entry=>entry.page<page)?.last ?? headEnd;
      const after=received.find(entry=>entry.page>page)?.first;
      if (!onDay(readAt,scope.statDate) || !recent(scope.at,readAt) || !checkedTailPage(result,head,request,before,after,current)) {
        issue='扩展广告明细的时间、范围、页序或总数发生变化';break;
      }
      for (const row of result.rows) {
        if (current.invalid.has(row.id) || current.amounts.has(row.id)) {
          current.invalid.add(row.id);current.amounts.delete(row.id);current.rowTimes.delete(row.id);current.rowPages.delete(row.id);
        } else {
          current.amounts.set(row.id,row.spendFen);current.rowTimes.set(row.id,readAt);current.rowPages.set(row.id,page);
        }
      }
      coverage.pagesRead++;
      received.push({page,first:result.rows[0],last:result.rows.at(-1)});
      received.sort((a,b)=>a.page-b.page);
    } catch (error) {
      signal.throwIfAborted();
      if (error?.fatalAuth || [401,403].includes(error?.status)) throw error;
      issue=error?.status===429?'扩展广告明细读取受到限频':'扩展广告明细暂时无法读取';
      tail.failures=Math.min((resume && count(next.failures)?next.failures:0)+1,4);
      const retryMs=error?.status===429 && count(error.retryAfter)?Math.min(99_999,error.retryAfter)*1000:0;
      tail.retryAt=clock()+Math.max(60_000*2**tail.failures,retryMs);
      break;
    }
  }
  if (coverage.pagesRead===orderedPages.length) {
    current.complete=head.stablePages===true && from===first && end===pages &&
      !current.invalid.size && current.amounts.size===head.total;
    if (resume && next.page===from && Number.isInteger(next.pairedThrough) && next.pairedThrough>=from &&
        next.pairedThrough<from+extraPages && count(next.pairedAt) && next.pairedAt<scope.at && recent(next.pairedAt,scope.at)) {
      const pairedThrough=Math.min(end,next.pairedThrough);
      tail.page=pairedThrough===lastPage?first:pairedThrough+1;
    } else Object.assign(tail,{pairedAt:scope.at,pairedThrough:end});
  }
  return {tail,coverage,issue};
}

function switchFailure(error) {
  switch (error?.status) {
    case 404: return '只读服务尚未提供广告开关接口';
    case 422: return '该版本或账户未提供可配对的广告开关';
    case 429: return '广告开关读取受到限频';
    case 504: return '广告开关读取超时';
    default: return error?.name==='TimeoutError'?'广告开关读取超时':'广告开关读取失败';
  }
}

async function readSwitches(client,accountId,edition,ids,signal,clock) {
  const states=new Map();
  if (typeof client?.readAdSwitches!=='function') return {states,issue:'当前只读服务未配置广告开关接口'};
  for (let offset=0;offset<ids.length;offset+=100) {
    const query={advertiserId:accountId,edition,ids:ids.slice(offset,offset+100)};
    let response;
    try {
      signal.throwIfAborted();
      response=await client.readAdSwitches(query,{signal});
      signal.throwIfAborted();
    } catch (error) {
      signal.throwIfAborted();
      if (error?.fatalAuth || [401,403].includes(error?.status)) throw error;
      return {states,issue:switchFailure(error)};
    }
    let checked;
    try {checked=checkedAdSwitches(response,query);}
    catch {return {states,issue:'广告开关响应的账户、版本、维度或对象状态无法核实'};}
    const readAt=clock();
    for (const {id,enabled} of checked.rows) states.set(id,{enabled,readAt});
  }
  return {states};
}

// The scheduler owns the plan, company and authorization generation of `previous`.
// This function only accepts adjacent, scoped ad counters, never daily/material totals.
export async function readAdActivity(client,{accountId,statDate,editionReports,previous,at,clock=Date.now,signal}) {
  const stop=new AbortController();
  const requestSignal=signal?AbortSignal.any([signal,stop.signal]):stop.signal;
  requestSignal.throwIfAborted();
  const baseline={source,accountId,statDate,sampledAt:at,editions:{}};
  const now=clock(),issues={},coverage={},evidence=[],comparisonStarts=new Map();
  await Promise.all(Object.keys(editionNames).map(async edition=>{
    const scope={accountId,edition,statDate,at,now};
    const group=editionReports?.[edition],current=validId(accountId) && adReport(group,scope);
    const prior=priorReport(previous,scope);
    let extended={};
    try {if (current) extended=await extendAds(client,group,current,scope,prior,requestSignal,clock);}
    catch (error) {stop.abort(error);return;}
    if (extended.coverage) coverage[edition]={...extended.coverage,sampledRows:current.amounts.size,complete:current.complete};
    // Keep a bounded high-water mark for recently missing ads. A report failure or
    // a moving page boundary must not make an old counter rebound look like growth.
    const priorPeaks=[...(prior?.peaks ?? [])].filter(([id])=>!current?.amounts?.has(id)).slice(0,maxRoundRows)
      .map(([id,peakFen])=>({id,peakFen}));
    const rows=[],growth=new Map(),notes=new Set();
    baseline.editions[edition]={dataTopic:basicReportTopics[edition],idField:adSwitchIdField(edition),readAt:current?.readAt ?? null,
      complete:current?.complete===true,rows,priorPeaks,tail:extended.tail ?? prior?.tail};
    if (!current) {issues[edition]='缺少本户当日该版本的新鲜广告明细';return;}
    if (extended.issue) notes.add(extended.issue);
    if (group.apiReports.ad.total>maxPage*pageSize) notes.add('广告明细接口最多可查询前 1000 页，超出部分待核');
    if (!current.complete) notes.add('本轮广告明细未完整覆盖');
    if (!prior || !recent(prior.readAt,current.readAt) || prior.readAt>=current.readAt) notes.add('等待同一统计日的相邻广告读数');
    else {
      comparisonStarts.set(edition,prior.readAt);
      if (!prior.complete || prior.rows.size!==current.amounts.size) notes.add('两轮广告覆盖范围不完整或已变化');
    }
    for (const [id,spendFen] of current.amounts) {
      const before=prior?.rows.get(id),readAt=current.rowTimes.get(id) ?? current.readAt;
      rows.push({id,spendFen,readAt,peakFen:Math.max(spendFen,prior?.peaks.get(id) ?? 0)});
      if (!before) {notes.add('有广告缺少可比基线');continue;}
      if (before.readAt>=readAt || !recent(before.readAt,readAt)) {notes.add('等待相邻的广告消耗读数');continue;}
      // Counter corrections can rebound to their old value. Resume counting once a new
      // observation has reached that high-water mark and the following read advances.
      if (before.spendFen<before.peakFen || spendFen<before.peakFen) {notes.add('广告消耗已回撤，等待新的可比窗口');continue;}
      if (spendFen>before.spendFen) growth.set(id,{fromAt:before.readAt,spendReadAt:readAt,fromSpendFen:before.spendFen,spendFen});
    }
    let switches;
    try {switches=await readSwitches(client,accountId,edition,[...current.amounts.keys()],requestSignal,clock);}
    catch (error) {stop.abort(error);return;}
    if (switches.issue) notes.add(switches.issue);
    let activePage;
    for (const id of current.amounts.keys()) {
      const state=switches.states.get(id),delta=growth.get(id);
      if (!state) {notes.add('部分广告的开关无法核实');continue;}
      if (!onDay(state.readAt,statDate) || !recent(current.rowTimes.get(id) ?? current.readAt,state.readAt) ||
          (delta && !recent(delta.fromAt,state.readAt))) {notes.add('广告开关与消耗读数已超出近期窗口');continue;}
      if (state.enabled && delta) {
        evidence.push({edition,id,idField:adSwitchIdField(edition),enabled:true,readAt:state.readAt,
          ...delta,deltaSpendFen:delta.spendFen-delta.fromSpendFen});
        const page=current.rowPages.get(id);
        if (page && (!activePage || id===prior?.tail?.pinnedId)) activePage={pinnedPage:page,pinnedId:id,pinnedAt:state.readAt};
      }
    }
    // Re-read one proven active tail page every round; the other four slots keep rotating.
    // A temporary gap may reserve that page only until the last real receipt expires.
    if (group.apiReports.ad.total>maxRoundRows && extended.tail) {
      const old=prior?.tail;
      if (activePage) Object.assign(extended.tail,activePage);
      else if (extended.coverage.pinnedPage && !switches.states.has(old.pinnedId) && recent(old.pinnedAt,clock())) {
        Object.assign(extended.tail,{pinnedPage:old.pinnedPage,pinnedId:old.pinnedId,pinnedAt:old.pinnedAt});
      }
    }
    if (notes.size) issues[edition]=[...notes].join('。');
  }));
  requestSignal.throwIfAborted();
  const readAt=clock();
  // The other edition may have taken long enough for an earlier positive receipt to expire.
  const fresh=evidence.filter(row=>onDay(readAt,statDate) && recent(row.fromAt,readAt));
  if (!onDay(readAt,statDate) || !recent(at,readAt) || [...comparisonStarts.values()].some(from=>!recent(from,readAt))) {
    issues.window='广告活动证据已过期';
  }
  const status=fresh.length?'active':Object.keys(issues).length?'unknown':'inactive';
  fresh.sort((a,b)=>a.edition.localeCompare(b.edition) || a.id.length-b.id.length || a.id.localeCompare(b.id));
  const reason=status==='active'?'已核实同一广告开启且近期消耗增加':status==='inactive'?
    '两版完整的可比广告中，均未观察到开启且消耗增加的广告':
    Object.entries(issues).map(([edition,note])=>(editionNames[edition] ?? '')+note).join('。');
  return {source,accountId,statDate,readAt,status,reason,issues,coverage,evidence:fresh,baseline};
}
