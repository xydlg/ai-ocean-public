import {sampleInScope} from './live-activity.mjs';

// Standard-edition browser counters are cumulative per filtered unit list.
// Zhiqing account increments belong to the existing project ledger.
const maxRounds = 256;
const maxEvidenceBytes = 32 * 1024 * 1024;
const maxUnits = 4096;
const dbReaders = new WeakMap();
const integer = value => Number.isSafeInteger(value) && value >= 0;
const id = value => typeof value === 'string' && /^\d{1,64}$/u.test(value);
const unknown = () => ({spendFen:null,orders:null,spendRateFenPerMinute:null,rateFrom:null,sampledAt:null,measuredFrom:null});

function remember(cache,key,value,limit) {
  cache.set(key,value);
  if (cache.size>limit) cache.delete(cache.keys().next().value);
}

function reader(db) {
  if (dbReaders.has(db)) return dbReaders.get(db);
  const snapshots = new Map();
  const scopes = new Map();
  const comparisons = new Map();
  let storedUnits = 0;
  const show = db.prepare(`SELECT created,json_extract(config,'$.timeZone') AS zone,
      json_extract(config,'$.planId') AS planId,json_extract(config,'$.company') AS company,
      (SELECT company FROM workspace_owner WHERE id=1) AS owner FROM shows
    WHERE id=? AND json_extract(config,'$.accountId')=? AND coalesce(json_extract(config,'$.sampleSource'),'browser')='browser'`);
  // Do not select data or summary in the polling query. Finalized samples are
  // immutable. New commits, historical queries and inserted rows change the IDs.
  const rows = db.prepare(`SELECT rowid AS seq,id,at,octet_length(data) AS bytes
    FROM samples WHERE sid=? AND at BETWEEN ? AND ? AND packet IS NULL
    ORDER BY at DESC,rowid DESC LIMIT ?`);
  const marketingRecorded = db.prepare(`SELECT summary FROM samples
    WHERE rowid IN (SELECT value FROM json_each(?)) AND json_type(summary,'$.browserEditions.marketing') IS NOT NULL`);
  const header = db.prepare('SELECT summary FROM samples WHERE rowid=?');
  const units = db.prepare(`WITH report AS MATERIALIZED (
      SELECT jsonb(data) AS full,jsonb_extract(data,'$.browserEditions.marketing') AS body FROM samples
      WHERE rowid=? AND id=? AND json_type(data,'$.browserEditions.marketing')='object'
    ), projects AS MATERIALIZED (
      SELECT jsonb_extract(body,'$.projects') AS list FROM report
      WHERE NOT EXISTS (SELECT 1 FROM json_each(?) field
        WHERE coalesce(json_extract(full,'$.'||field.key),field.value) IS NOT field.value
          OR coalesce(json_extract(body,'$.'||field.key),field.value) IS NOT field.value)
        AND body ->> '$.status'='ok' AND body ->> '$.listReconciliation'='matched'
        AND body ->> '$.error' IS NULL AND body ->> '$.platformAt'=? AND body ->> '$.statDate'=?
        AND body ->> '$.spendFen'=? AND body ->> '$.paid'=?
        AND body ->> '$.projectCount'=? AND json_type(body,'$.projects')='array'
    ) SELECT unit.value ->> '$.entityType' AS type,unit.value ->> '$.id' AS id,
      unit.value ->> '$.projectId' AS parent,unit.value ->> '$.spendFen' AS spendFen,unit.value ->> '$.paid' AS paid
    FROM projects,jsonb_each(projects.list) unit
    WHERE json_array_length(projects.list)=? AND unit.type='object'
      AND json_type(unit.value,'$.spendFen')='integer' AND json_type(unit.value,'$.paid')='integer'`);

  function unitScope(point) {
    if (scopes.has(point.key)) return scopes.get(point.key);
    const byId=new Map();
    let spendFen=0, paid=0;
    for (const unit of units.iterate(point.seq,point.id,point.scopeKey,point.at,point.day,point.spendFen,point.paid,point.count,point.count)) {
      if (unit.type!=='unit' || !id(unit.id) || !id(unit.parent) || byId.has(unit.id) ||
          !integer(unit.spendFen) || !integer(unit.paid)) return null;
      byId.set(unit.id,unit);
      spendFen+=unit.spendFen;
      paid+=unit.paid;
    }
    if (byId.size!==point.count || spendFen!==point.spendFen || paid!==point.paid) return null;
    scopes.set(point.key,byId);
    storedUnits+=byId.size;
    while (storedUnits>16_384) {
      const oldest=scopes.keys().next().value;
      storedUnits-=scopes.get(oldest).size;
      scopes.delete(oldest);
    }
    return byId;
  }

  function snapshot(row,scope,scopeKey) {
    const key=scopeKey+row.id;
    if (snapshots.has(key)) return snapshots.get(key);
    const pointSummary=JSON.parse(header.get(row.seq).summary);
    const group=sampleInScope(pointSummary,scope) && pointSummary.browserEditions?.marketing;
    // undefined denotes a historical sample without this edition. null marks a
    // recorded edition that cannot establish a counter or a comparable scope.
    let point = group ? null : undefined;
    if (group?.status==='ok' && !group.error && group.listReconciliation==='matched' &&
        integer(group.platformAt) && group.platformAt<=row.at && /^\d{4}-\d{2}-\d{2}$/u.test(group.statDate) &&
        integer(group.projectCount) && group.projectCount>0 && group.projectCount<=maxUnits &&
        integer(group.spendFen) && integer(group.paid)) {
      const candidate={id:row.id,key,scopeKey,seq:row.seq,at:group.platformAt,day:group.statDate,
        count:group.projectCount,spendFen:group.spendFen,paid:group.paid};
      if (unitScope(candidate)) point=candidate;
    }
    remember(snapshots,key,point,8192);
    return point;
  }

  function comparable(older,newer) {
    if (older.day!==newer.day || older.at>newer.at || older.count!==newer.count ||
        (older.at===newer.at && (older.spendFen!==newer.spendFen || older.paid!==newer.paid))) return false;
    // A verified comparison of two immutable samples stays valid even if the
    // individual unit maps were evicted or a backfill changes their neighbors.
    const cached=comparisons.get(newer.key);
    if (cached?.olderKey===older.key) return cached.matches;
    const matches=unitsRemainComparable(unitScope(older),unitScope(newer));
    remember(comparisons,newer.key,{olderKey:older.key,matches},8192);
    return matches;
  }
  const read={show,rows,marketingRecorded,snapshot,comparable,windows:new Map()};
  dbReaders.set(db,read);
  return read;
}

function unitsRemainComparable(older,newer) {
  if (!older || !newer) return false;
  for (const [key,unit] of older) {
    const next=newer.get(key);
    if (!next || next.parent!==unit.parent || next.spendFen<unit.spendFen || next.paid<unit.paid) return false;
  }
  return true;
}

function windowMetrics(read,rows,start,zone,scope,scopeKey) {
  const recorded=()=>read.marketingRecorded.iterate(JSON.stringify(rows.map(row=>row.seq)))
    .some(row=>sampleInScope(JSON.parse(row.summary),scope));
  const result=unknown();
  let clock;
  try {
    clock=new Intl.DateTimeFormat('sv-SE',{timeZone:zone ?? 'UTC'});
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  if (!clock) return recorded() ? result : null;
  let bytes=0,hasEdition=false,latest,earliest,ratePoint;
  for (const row of rows) {
    bytes+=row.bytes;
    if (bytes>maxEvidenceBytes) break;
    const point=read.snapshot(row,scope,scopeKey);
    if (point!==undefined) hasEdition=true;
    if (!point || point.at<start || clock.format(point.at)!==point.day) {
      break;
    }
    if (!latest) {
      latest=earliest=point;
      result.sampledAt=point.at;
      continue;
    }
    if (!read.comparable(point,earliest)) break;
    if (earliest===latest && point.at<latest.at) ratePoint=point;
    earliest=point;
  }
  // Distinguish a historical single-edition run from missing or oversized
  // evidence in a dual run without loading its full observations.
  if (!hasEdition) return recorded() ? result : null;
  if (latest && earliest.at<latest.at) {
    result.measuredFrom=earliest.at;
    result.refs=['round:'+earliest.id,'round:'+latest.id];
    result.receivedAt=rows[0].at;
    result.spendFen=latest.spendFen-earliest.spendFen;
    result.orders=latest.paid-earliest.paid;
    if (ratePoint) {
      result.rateFrom=ratePoint.at;
      result.spendRateFenPerMinute=(latest.spendFen-ratePoint.spendFen)*60_000/(latest.at-ratePoint.at);
    }
  }
  return result;
}

/** Pass shows already attributed to this plan and end clipped to the plan/current time.
 * All bounds are epoch milliseconds, inclusive. Use only the newest matching
 * browser show with standard-edition evidence; never add overlapping sessions.
 */
export function browserPlanMetrics(db,accountId,shows,start,end,plan,{evidence=false}={}) {
  if (!integer(start) || !integer(end) || end<start) return {};
  const candidates=shows.filter(s=>s.accountId===accountId && s.sampleSource!=='api')
    .sort((a,b)=>b.created-a.created || b.id.localeCompare(a.id));
  if (!candidates.length) return {};
  const read=reader(db);
  let remaining=maxRounds;
  for (const candidate of candidates.slice(0,maxRounds)) {
    const show=read.show.get(candidate.id,accountId);
    if (!show || (show.company!=null && show.company!==show.owner) || (plan?.company!=null && plan.company!==show.owner) ||
        (plan && show.planId!=null && show.planId!==plan.id)) continue;
    const from=Math.max(start,candidate.windowStart??start,show.created);
    const rows=read.rows.all(candidate.id,from,end,remaining);
    if (!rows.length) continue;
    remaining-=rows.length;
    const scope={accountId,sessionId:candidate.id,planId:plan?.id??show.planId,company:show.owner};
    const scopeKey=JSON.stringify({...scope,sid:candidate.id,advertiserId:accountId});
    const key=JSON.stringify([scopeKey,from,show.zone]);
    const stamp=JSON.stringify(rows.map(r=>r.id));
    const cached=read.windows.get(key);
    let metrics;
    if (cached?.stamp===stamp) metrics=cached.metrics;
    else {
      metrics=windowMetrics(read,rows,from,show.zone,scope,scopeKey);
      remember(read.windows,key,{stamp,metrics},256);
    }
    if (metrics) {
      const {refs,receivedAt,...screen}=metrics;
      return {marketing:evidence?{...metrics}:screen};
    }
    if (!remaining) break;
  }
  return {};
}
