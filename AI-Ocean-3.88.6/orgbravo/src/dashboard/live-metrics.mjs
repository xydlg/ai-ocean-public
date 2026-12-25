import {usesSavedAdProbe} from './activity-windows.mjs';
import {wideOffsetPlans} from './plans.mjs';
import {listUnitCountsForPlans} from './live-units.mjs';
import {browserPlanMetrics} from './browser-plan-metrics.mjs';
import {sampleInScope,wallReader} from './live-activity.mjs';
import {manualApiRates} from './web/live-wall.mjs';
export {attachLivePlanRows} from './web/live-wall.mjs';

const count = value => Number.isSafeInteger(value) && value >= 0;
const comparable = point => point && !point.error && count(point.platformAt) &&
  ['baseline','ok','unchanged'].includes(point.collectionStatus);
const cost = (spend, orders) => count(spend) && count(orders) && orders > 0 ? Math.round(spend / orders) : null;
function total(rows, field) {
  if (!rows.length || rows.some(row => !count(row[field]))) return null;
  const sum = rows.reduce((n,row) => n + row[field], 0);
  return count(sum) ? sum : null;
}

// The older monitor has no plan ID. Use it only when its creation time, host and
// account match and the account is exclusive to the plan throughout this interval.
const statements=new WeakMap();
function readers(db) {
  if (statements.has(db)) return statements.get(db);
  const columns = `id,created,status,mode,blocked,json_extract(config,'$.accountId') AS accountId,
    json_extract(config,'$.snapshotDigest') AS digest,json_extract(config,'$.timeZone') AS zone,
    json_extract(config,'$.sampleSource') AS sampleSource,json_extract(config,'$.company') AS company,
    json_extract(config,'$.planAiMember') AS planAiMember`;
  const linked = db.prepare("SELECT "+columns+" FROM shows WHERE json_extract(config,'$.planId')=? AND created<=?");
  const unlinked = db.prepare(`WITH target(account_id) AS (
    SELECT account_id FROM plan_account_slots WHERE plan_id=:id UNION ALL SELECT value FROM json_each(:wide)
  ), exclusive AS (
    SELECT t.account_id FROM target t WHERE t.account_id NOT IN (SELECT value FROM json_each(:blocked)) AND NOT EXISTS (
      SELECT 1 FROM plan_account_slots other WHERE other.account_id=t.account_id AND other.plan_id<>:id
        AND other.starts_at<:finish AND other.ends_at>:start)
  ) SELECT ${columns} FROM shows WHERE json_extract(config,'$.anchor')=:anchor AND created BETWEEN :start AND :end
    AND json_extract(config,'$.planId') IS NULL AND json_extract(config,'$.accountId') IN (SELECT account_id FROM exclusive)`);
  const period = 'FROM samples WHERE sid=? AND at>=? AND at<=? AND packet IS NULL';
  // Capture time constrains the indexed scan. Platform time constrains which
  // cumulative counters belong inside the schedule, including a lagging first read.
  const first = db.prepare('SELECT id,summary '+period+` AND json_extract(summary,'$.error') IS NULL
    AND json_extract(summary,'$.collectionStatus') IN ('baseline','ok','unchanged')
    AND json_extract(summary,'$.platformAt')>=? AND json_extract(summary,'$.platformAt')<=?
    ORDER BY at,rowid`);
  const latest = db.prepare('SELECT id,at,summary '+period+' ORDER BY at DESC,rowid DESC LIMIT ?');
  const second = db.prepare('SELECT 1 FROM samples WHERE sid=? LIMIT 1 OFFSET 1');
  const daily = db.prepare('SELECT summary '+period+` AND json_extract(summary,'$.statDate')=?
    AND json_extract(summary,'$.error') IS NULL
    AND json_extract(summary,'$.collectionStatus') IN ('baseline','ok','unchanged','discontinuity')
    AND json_type(summary,'$.projectCount') IS NOT NULL
    ORDER BY at DESC,rowid DESC`);
  const read={db,linked,unlinked,first,latest,second,daily};
  statements.set(db,read);
  return read;
}

function unlinkedShows(read,plan,start,finish,end) {
  read.widePlans??=wideOffsetPlans(read.db);
  let wide=[];
  const blocked=new Set();
  for (const window of read.widePlans) {
    if (window.start>=finish || window.end<=start) continue;
    if (window.id===plan.id) wide=window.accounts;
    else for (const account of window.accounts) if (plan.accountIds.includes(account)) blocked.add(account);
  }
  return read.unlinked.iterate({id:plan.id,anchor:plan.anchor,start,finish,end,wide:JSON.stringify(wide),blocked:JSON.stringify([...blocked])});
}

function inRange(point, start, end) {
  return comparable(point) && point.platformAt >= start && point.platformAt <= end;
}

function measuredDelta(last, first, field) {
  if (!first || !last || last.platformAt < first.platformAt || last.statDate !== first.statDate) return null;
  // Ledger deltas stay null across counter resets and incomplete baselines.
  if (last.platformAt === first.platformAt && first.collectionStatus !== 'baseline') return null;
  const value = last[field];
  const base = first.collectionStatus === 'baseline' ? 0 : first[field];
  return count(value) && count(base) && value >= base ? value - base : null;
}

function scopedPoint(row,scope) {
  const point=JSON.parse(row.summary);
  return sampleInScope(point,scope) ? {...point,receiptId:row.id} : null;
}
function* scopedPoints(rows,scope) {
  for (const row of rows) {
    const point=scopedPoint(row,scope);
    if (point) yield point;
  }
}

function projectDay(read,show,start,end,scope,recent) {
  const from=Math.max(start,end-26*3_600_000);
  const counted=p=>p && [p.spendFen,p.paid,p.impressions,p.clicks,p.platformAt,p.projectCount].every(count);
  const candidates=recent?.filter(({at,point})=>at>=from && counted(point) && point.error==null &&
    ['baseline','ok','unchanged','discontinuity'].includes(point.collectionStatus)).map(row=>row.point);
  if (candidates?.length===0) return null;
  const zone=show.zone??'UTC';
  if (!read.dates.has(zone)) {
    try { read.dates.set(zone,new Intl.DateTimeFormat('sv-SE',{timeZone:zone})); }
    catch (error) {
      if (!(error instanceof RangeError)) throw error;
      read.dates.set(zone,null);
    }
  }
  const clock=read.dates.get(zone);
  if (!clock) return null;
  const day=clock.format(end);
  // The indexed cursor is needed only for monitors with more than two observations.
  for (const point of candidates??scopedPoints(read.daily.iterate(show.id,from,end,day),scope)) {
    const {spendFen,paid,impressions,clicks,platformAt,projectCount,collectionStatus,statDate}=point;
    if (counted(point) && statDate===day && platformAt>=start && platformAt<=end && clock.format(platformAt)===day) {
      return {spendFen,paid,impressions,clicks,platformAt,projectCount,collectionStatus,statDate};
    }
  }
  return null;
}

function readRun(read,show,start,end,scope) {
  // A third row signals older history. Otherwise the two adjacent reads also contain
  // every possible baseline, daily snapshot and browser edition in this window.
  const rows=read.latest.all(show.id,start,end,3);
  const recent=rows.slice(0,2).map(row=>({at:row.at,point:scopedPoint(row,scope)}));
  const [last,prior]=recent.map(row=>row.point);
  const complete=rows.length<3;
  const usable=p=>inRange(p,start,end) && p.error==null;
  const first=complete ? [prior,last].find(usable) :
    scopedPoints(read.first.iterate(show.id,start,end,start,end),scope).find(usable);
  const latest = inRange(last,start,end) ? last : null;
  // The recorded recent delta is for two advancing platform points within a
  // single statistics day. Repeated platform clocks cannot produce a rate.
  const hasRate = latest && inRange(prior,start,end) && prior.statDate === last.statDate &&
    last.platformAt > prior.platformAt && count(last.recentSpendFen) &&
    count(last.spendFen) && count(prior.spendFen) && last.recentSpendFen === last.spendFen - prior.spendFen;
  return {
    ...(last?.browserEditions && {browserReading:{readAt:rows[0].at,editions:Object.fromEntries(
      Object.entries(last.browserEditions).map(([edition,{status,error,platformAt,statDate,spendFen,paid,impressions,clicks,projectCount}])=>
        [edition,{status,error,platformAt,statDate,spendFen,paid,impressions,clicks,projectCount}]))}}),
    possibleMarketing:!complete || recent.some(({point})=>Object.hasOwn(point?.browserEditions??{},'marketing')),
    projectDaily:projectDay(read,show,start,end,scope,complete?recent:null),
    collectionStatus:last?.error ? 'error' : last?.collectionStatus ?? null,
    snapshot:show.status==='stopped' && show.mode==='observe' && /^[a-f0-9]{64}$/i.test(show.digest) &&
      latest?.collectionStatus==='baseline' && latest.deltaSpendFen==null && latest.deltaPaid==null &&
      rows.length===1 && !read.second.get(show.id),
    refs:[...new Set([first?.receiptId,latest?.receiptId].filter(Boolean).map(id=>'round:'+id))],
    receivedAt:latest?rows[0].at:null,since:first?.platformAt ?? null, sampledAt:latest?.platformAt ?? null,
    spendFen:measuredDelta(latest,first,'deltaSpendFen'), orders:measuredDelta(latest,first,'deltaPaid'),
    spendRateFenPerMinute:hasRate ? last.recentSpendFen * (60_000 / (last.platformAt - prior.platformAt)) : null,
    rateFrom:hasRate ? prior.platformAt : null
  };
}

function reportCoverage(reports) {
  const apiReports={};
  for (const level of ['ad','material']) {
    if (!reports?.[level]?.idField) continue;
    const {idField,idLabel,dataTopic,total,sampledRows,complete}=reports[level];
    apiReports[level]={idField,idLabel,dataTopic,total,sampledRows,complete};
  }
  return Object.keys(apiReports).length?{apiReports}:{};
}
function accountMetrics(read, accountId, shows, inventories, start, end,plan,browserStart) {
  const ordered=shows.sort((a,b)=>a.created-b.created);
  const scope={accountId,company:plan.company,planId:plan.id};
  const all = ordered.filter(s=>s.sampleSource!=='api').map(show=>readRun(read,show,show.windowStart??start,end,{...scope,sessionId:show.id}));
  const api=ordered.findLast(s=>s.sampleSource==='api');
  const rounds=api ? read.latest.all(api.id,api.windowStart??start,end,2).map(row=>{
    const point=scopedPoint(row,{...scope,sessionId:api.id});
    return point && {...point,at:row.at};
  }) : [];
  const [point]=rounds;
  let apiReading;
  if (point && (!point.source || point.source==='oceanengine-api')) {
    const rates=api.blocked?{}:manualApiRates(rounds,{start:Math.max(start,api.created),end,accountId,
      planId:plan.id,sessionId:api.id,company:plan.company});
    apiReading={readAt:point.sampledAt??point.at,statDate:point.statDate,reportEdition:point.reportEdition,
      status:point.error?'error':point.collectionStatus,spendFen:point.spendFen,impressions:point.impressions,
      clicks:point.clicks,conversions:point.conversions,...(Object.keys(rates).length && {manualRates:rates}),adCount:point.apiReports?.ad?.total??null,
      materialCount:point.apiReports?.material?.total??null,...reportCoverage(point.apiReports)};
    if (point.editionReports) {
      apiReading.editionReports=Object.fromEntries(Object.entries(point.editionReports).map(([edition,group])=>[
        edition,{status:group.status,totals:group.totals,
          ...(group.dailyDataTopic!==undefined && {dailyDataTopic:group.dailyDataTopic}),
          ...(group.dailyReadAt!==undefined && {dailyReadAt:group.dailyReadAt}),
          adCount:group.apiReports?.ad?.total??null,
          materialCount:group.apiReports?.material?.total??null,errors:group.errors,...reportCoverage(group.apiReports)},
      ]));
    }
  }
  // A single imported baseline records no monitored interval. Keep its daily
  // reading, but never bridge its counters to the next monitor's own baseline.
  const runs = all.filter(run=>!run.snapshot);
  const projectDaily=all.reduce((best,run)=>run.projectDaily &&
    (!best || run.projectDaily.platformAt>=best.platformAt) ? run.projectDaily : best,null);
  const last = runs.at(-1);
  // A monitor created earlier may collect its first reading after a later monitor has finished.
  if (runs.some((run,i)=>i>0 && run.since!=null && runs[i-1].since>run.since)) {
    runs.sort((a,b)=>(a.since??Infinity)-(b.since??Infinity));
  }
  const overlap = runs.some((current,i) => i > 0 && current.since != null &&
    runs[i-1].sampledAt != null && current.since < runs[i-1].sampledAt);
  const spendFen = overlap ? null : total(runs,'spendFen');
  const orders = overlap ? null : total(runs,'orders');
  const editions=Object.fromEntries(inventories.map(item=>[item.edition,item]));
  const inventory=inventories.length===1 ? inventories[0] : null;
  const browserEditions=all.some(run=>run.possibleMarketing) && browserPlanMetrics(read.db,accountId,shows,browserStart,end,plan,{evidence:true});
  return {...(browserEditions.marketing && {browserEditionMetrics:browserEditions}),accountId, unitCount:total([editions.legacy ?? {},editions.zhiqing ?? {}],'unitCount'), inventory, inventories:editions,
    ...(all.at(-1)?.browserReading && {browserReading:all.at(-1).browserReading}),
    ...(last && {monitorRefs:uniqueRefs(runs),monitorReceivedAt:last.receivedAt}),
    ...(apiReading && {apiRoundId:point.receiptId,apiReceivedAt:point.at}),
    spendFen, orders, costPerOrderFen:cost(spendFen,orders),...(apiReading && {apiReading}),
    sampledAt:(last ?? all.at(-1))?.sampledAt ?? null,
    collectionStatus:all.at(-1)?.collectionStatus ?? null,
    projectDaily, measuredFrom:spendFen!==null || orders!==null ? runs[0].since : null,
    spendRateFenPerMinute:last?.spendRateFenPerMinute ?? null, rateFrom:last?.rateFrom ?? null};
}

function uniqueRefs(runs) {
  return [...new Set(runs.flatMap(run=>run.refs))];
}
function combinedRate(accounts) {
  if (accounts.some(a => a.spendRateFenPerMinute === null)) return null;
  if (Math.max(...accounts.map(a => a.rateFrom)) >= Math.min(...accounts.map(a => a.sampledAt))) return null;
  return accounts.reduce((n,a) => n+a.spendRateFenPerMinute,0);
}

export function enrichLivePlans(db, plans, now=Date.now(), {detail=false}={}) {
  if (!plans.length) return [];
  const read = {...readers(db),dates:new Map()};
  const readWall=detail && wallReader(db);
  const counts = listUnitCountsForPlans(db,plans.map(plan => plan.id));
  return plans.map(plan => {
    const start = Date.parse(plan.startsAt), finish = Date.parse(plan.endsAt);
    const status = now < start ? 'upcoming' : now < finish ? 'live' : 'ended';
    const captureStart=usesSavedAdProbe(plan.capturePolicy) && count(plan.captureFrom)?plan.captureFrom:start;
    const end = Math.min(now,finish-1);
    const shows = new Map(plan.accountIds.map(accountId => [accountId,[]]));
    if (now>=Math.min(start,captureStart)) {
      for (const show of read.linked.all(plan.id,end)) {
        const windowStart=show.planAiMember===1 || usesSavedAdProbe(plan.capturePolicy)?Math.max(captureStart,show.created):start;
        if ((show.company==null || show.company===plan.company) && windowStart<=end) shows.get(show.accountId)?.push({...show,windowStart});
      }
    }
    if (now >= start) {
      for (const show of unlinkedShows(read,plan,start,finish,end)) {
        if (show.company==null || show.company===plan.company) shows.get(show.accountId)?.push({...show,windowStart:start});
      }
    }
    const inventory = Map.groupBy(counts.get(plan.id),row=>row.accountId);
    const accounts = plan.accountIds.map(accountId=>accountMetrics(read,accountId,shows.get(accountId),
      inventory.get(accountId)??[],start,end,plan,Math.min(start,captureStart)));
    const spendFen = total(accounts,'spendFen'), orders = total(accounts,'orders');
    return {...plan,status,accountCount:accounts.length,unitInventoryVersion:2,unitCount:total(accounts,'unitCount'),
      ...(readWall && {wall:readWall(plan,shows,Math.min(start,captureStart),end,now)}),
      spendFen,orders,costPerOrderFen:cost(spendFen,orders),spendRateFenPerMinute:combinedRate(accounts),
      ...(accounts.length===1 && accounts[0].apiReading && {apiReading:accounts[0].apiReading}),
      ...(accounts.length===1 && {projectDaily:accounts[0].projectDaily,measuredFrom:accounts[0].measuredFrom,
        collectionStatus:accounts[0].collectionStatus}),
      accounts};
  });
}
