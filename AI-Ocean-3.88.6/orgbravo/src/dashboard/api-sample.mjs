const reportDate=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
export const apiSamplePageLimit=5;
const sampleTimeoutMs=120_000;
const editions=['standard','marketing'];
const fatalAuth=error=>error?.fatalAuth===true || [401,403].includes(error?.status);
const issueText=error=>String(error?.message || '报表读取失败').slice(0,300);
function checkScope(row,fields) {
  if (!row || fields.some(([key,value])=>row[key]!==undefined && row[key]!==value)) {
    throw new Error('返回报表与本轮账户、日期、版本或层级不符');
  }
}

// The scoped client verifies the account, date, dimensions and individual
// page. Across requests the running campaign can move the pagination boundary.
async function readPages(client,query,level,signal,requestSlot,pageLimit) {
  const identity=Object.entries({...query,source:'oceanengine-api',accountId:query.advertiserId,statDate:query.startDate,level});
  const getPage=page=>requestSlot(async()=>{
    signal.throwIfAborted();
    const result=await client.readReportDetails({...query,level,page},{signal});
    checkScope(result,[...identity,['page',page]]);
    for (const row of result.rows) checkScope(row,identity);
    return result;
  });
  const first=await getPage(1);
  const {pageSize,dataTopic,idField,idLabel,sortField}=first;
  const rows=new Map(),ambiguousIds=new Set();
  let previous,coverageIssue;
  function append(page) {
    for (const row of page.rows) {
      if (previous && (sortField===idField
        ? BigInt(previous.id)>=BigInt(row.id) : previous.spendFen<row.spendFen)) coverageIssue ??= '报表行排序在读取期间发生变化';
      previous=row;
      if (rows.has(row.id)) ambiguousIds.add(row.id);
      else rows.set(row.id,row);
    }
  }
  append(first);
  let last=first,pagesRead=1,issue,stalled=false;
  while (pagesRead<pageLimit && pagesRead*pageSize<last.total) {
    let next;
    try { next=await getPage(pagesRead+1); }
    catch (error) {
      if (fatalAuth(error)) throw error;
      issue=error;
      break;
    }
    if (next.idField!==idField || next.dataTopic!==dataTopic || next.sortField!==sortField ||
        next.pageSize!==pageSize || next.page!==pagesRead+1) {
      issue=new Error('翻页期间报表维度、排序或分页发生变化，请重新采样');
      break;
    }
    const totalGrew=next.total>last.total;
    if (next.total!==last.total) coverageIssue = `翻页期间平台总数由 ${last.total} 变为 ${next.total}`;
    const previousCount=rows.size;
    append(next);
    pagesRead++;
    last=next;
    if (pageLimit===Infinity && totalGrew && rows.size===previousCount && pagesRead*pageSize<last.total) {
      stalled=true;
      issue=new Error(`平台总数增加，但第 ${pagesRead} 页未返回新的明细 ID，等待重试`);
      break;
    }
  }
  const total=last.total;
  return {report:{rows:[...rows.values()],total,page:1,pageSize,pagesRead,sampledRows:rows.size,
    complete:!issue && !coverageIssue && !ambiguousIds.size && rows.size===total,dataTopic,idField,idLabel,sortField,
    ...(coverageIssue && {coverageIssue}),
    ...(level==='ad' && pagesRead*pageSize<total && {stablePages:!issue && !coverageIssue && !ambiguousIds.size}),
    ...(ambiguousIds.size && {ambiguousIds:[...ambiguousIds]})},issue,
    drift:(!issue || stalled) && Boolean(coverageIssue || ambiguousIds.size)};
}

export async function captureApiSample(client,s,at,signal,{clock,deferredUntil,adOnly=false,observedAds,fullReport=false,skipZhiqingMaterials=false}={}) {
  const {accountId,reportEdition='both'}=s;
  if (!['both',...editions].includes(reportEdition)) throw new Error('API 报表版本无效');
  signal?.throwIfAborted();
  const selected=reportEdition==='both'?editions:[reportEdition];
  const statDate=reportDate.format(at);
  const stop=new AbortController();
  const deadlineAt=performance.now()+sampleTimeoutMs;
  const deadline=AbortSignal.timeout(sampleTimeoutMs);
  const requestSignal=AbortSignal.any(signal?[signal,stop.signal,deadline]:[stop.signal,deadline]);
  const editionReports=Object.fromEntries(selected.map(edition=>[edition,{totals:null,apiReports:{},errors:{}}]));
  let throttled=false;
  async function collect(edition,level,requestSlot,recheck=false) {
    const group=editionReports[edition];
    let retry;
    try {
      requestSignal.throwIfAborted();
      if (level==='ad' && observedAds) {
        const observed=observedAds[edition];
        if (observed.apiReports.ad) group.apiReports.ad=observed.apiReports.ad;
        if (observed.adReadAt!=null) group.adReadAt=observed.adReadAt;
        if (observed.errors.ad) group.errors.ad=observed.errors.ad;
        if (observed.retryAt?.ad) (group.retryAt ??= {}).ad=observed.retryAt.ad;
        return;
      }
      const retryAt=deferredUntil?.(edition,level);
      if (retryAt>at) {
        (group.retryAt ??= {})[level]=retryAt;
        group.errors[level]='上次读取失败，等待重试';
        return;
      }
      if (level==='daily') {
        const daily=await client.readReportRange(accountId,statDate,statDate,{signal:requestSignal,edition});
        checkScope(daily,Object.entries({source:'oceanengine-api',accountId,advertiserId:accountId,edition,statDate,startDate:statDate,endDate:statDate}));
        if (clock) group.dailyReadAt=clock();
        group.totals=daily.days.length?daily.totals:null;
        if (daily.dataTopic!==undefined) group.dailyDataTopic=daily.dataTopic;
      } else {
        const query={advertiserId:accountId,startDate:statDate,endDate:statDate,edition};
        const started=performance.now();
        const {report,issue,drift}=await readPages(client,query,level,requestSignal,requestSlot,fullReport?Infinity:apiSamplePageLimit);
        if (fullReport && !recheck && drift) retry={level,elapsed:performance.now()-started};
        // Keep one traversal and its read time. A failed recheck may have returned only its first page.
        if (!recheck || !issue || report.sampledRows>group.apiReports[level].sampledRows) {
          group.apiReports[level]=report;
          if (clock) group[level+'ReadAt']=clock();
        }
        if (recheck) delete group.errors[level];
        if (issue) throw issue;
      }
    } catch (error) {
      if (error?.status===429) throttled=true;
      if (fatalAuth(error)) stop.abort(error);
      else group.errors[level]=deadline.aborted?'API 采样超过 120 秒':issueText(error);
    }
    if (recheck) group.apiReports[level].rechecked=true;
    return retry;
  }
  // A slow version must not consume the other version's time budget. In dual
  // mode each gets one active request slot; ad and material pages take turns.
  await Promise.all(selected.map(async edition=>{
    if (!adOnly) await collect(edition,'daily');
    let waiting=Promise.resolve();
    const requestSlot=read=>{
      if (selected.length===1) return read();
      const next=waiting.then(read);
      waiting=next.catch(error=>{if (fatalAuth(error)) stop.abort(error);});
      return next;
    };
    const skipMaterials=edition==='standard' && skipZhiqingMaterials===true;
    if (skipMaterials && !adOnly) editionReports[edition].skippedReports=['material'];
    const retries=await Promise.all((adOnly || skipMaterials?['ad']:['ad','material']).map(level=>collect(edition,level,requestSlot)));
    for (const retry of retries) {
      if (retry && !throttled && !requestSignal.aborted && performance.now()+retry.elapsed<deadlineAt) {
        await collect(edition,retry.level,requestSlot,true);
      }
    }
  }));
  stop.signal.throwIfAborted();
  signal?.throwIfAborted();
  let empty=true;
  const groups=Object.values(editionReports);
  for (const group of groups) {
    // Keep persisted evidence comparable when parallel requests finish in a different order.
    group.apiReports=Object.fromEntries(['ad','material']
      .filter(key=>Object.hasOwn(group.apiReports,key)).map(key=>[key,group.apiReports[key]]));
    group.errors=Object.fromEntries(['daily','ad','material']
      .filter(key=>Object.hasOwn(group.errors,key)).map(key=>[key,group.errors[key]]));
    const failures=Object.keys(group.errors).length;
    const evidence=group.totals!==null || Object.values(group.apiReports).some(report=>report.rows.length>0);
    if (evidence) empty=false;
    group.status=evidence?'ok':'empty';
    if (failures) group.status=failures===(adOnly?1:group.skippedReports?2:3) && !evidence?'error':'partial';
  }
  const allFailed=groups.every(group=>group.status==='error');
  let collectionStatus=empty?'empty':'ok';
  if (groups.some(group=>['partial','error'].includes(group.status))) collectionStatus=allFailed?'error':'partial';
  const single=editionReports[reportEdition],totals=single?.totals;
  return {source:'oceanengine-api',statDate,reportEdition,sampledAt:at,editionReports,
    platformAt:null,platformTime:null,paid:null,spendFen:totals?.spendFen??null,
    impressions:totals?.impressions??null,clicks:totals?.clicks??null,conversions:totals?.conversions??null,
    projects:[],projectCount:null,deltaSpendFen:null,deltaPaid:null,empty,collectionStatus,apiReports:single?.apiReports??{},
    ...(allFailed && {error:skipZhiqingMaterials?'所选版本的已启用报表均读取失败':'所选版本的日报、广告和素材均读取失败'})};
}
