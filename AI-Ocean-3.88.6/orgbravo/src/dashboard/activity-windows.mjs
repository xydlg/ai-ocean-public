import {adActivityFreshnessMs} from './ad-activity.mjs';

// The API normalizes timestamps to UTC. Historical plans may retain a numeric
// offset. The shape guard also keeps SQLite's dynamic 'now' out of the index.
const epochSql=key=>`CASE WHEN substr(json_extract(config,'$.${key}'),11,1)='T'
  THEN CAST(round(unixepoch(json_extract(config,'$.${key}'),'subsec')*1000) AS INTEGER) END`;
export const planStartMsSql=epochSql('startsAt'),planEndMsSql=epochSql('endsAt');
export const scheduledCapturePolicy='scheduled';
export const usesSavedAdProbe=policy=>policy==='enabledAds' || policy===scheduledCapturePolicy;
const savedAdProbeSql=plan=>`coalesce(json_extract(${plan}.config,'$.capturePolicy') IN ('enabledAds','${scheduledCapturePolicy}'),0)`;

export function scheduledOwnershipSql(slot,plan,at) {
  return `(json_extract(${plan}.config,'$.capturePolicy') IS NOT '${scheduledCapturePolicy}' OR NOT EXISTS (
    SELECT 1 FROM plan_account_slots other WHERE other.account_id=${slot}.account_id AND other.slot_id<>${slot}.slot_id
      AND other.ends_at>${at} AND (other.starts_at<=${at} OR (${at}<${slot}.starts_at AND EXISTS (
        SELECT 1 FROM delivery_plans pending JOIN plan_capture_jobs j ON j.plan_id=pending.id AND j.account_id=other.account_id
        LEFT JOIN plan_capture_revocations g ON g.account_id=other.account_id
        WHERE pending.id=other.plan_id AND ${savedAdProbeSql('pending')} AND json_extract(pending.config,'$.captureFrom')<=${at}
          AND coalesce(json_extract(pending.config,'$.autoCollect'),1)=1 AND j.auth_generation=coalesce(g.generation,0)
          AND j.next_at IS NOT NULL AND j.status<>'forbidden')))))`;
}

// The original plan is also the authorization boundary for sessions and writes.
// Keep the inferred, expiring read-only windows in their own tables.
export function migrateActivityWindows(db) {
  // Most historical schedules have no saved capture start. The evidence reader
  // needs just this optional timestamp, without opening each plan's JSON body.
  db.exec(`CREATE INDEX IF NOT EXISTS delivery_plans_capture_from ON delivery_plans(id,json_extract(config,'$.captureFrom'))
    WHERE json_extract(config,'$.captureFrom') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS delivery_plans_end_ms ON delivery_plans(${planEndMsSql},${planStartMsSql},id)
    WHERE json_extract(config,'$.deletedAt') IS NULL;
    CREATE INDEX IF NOT EXISTS delivery_plans_start_ms ON delivery_plans(${planStartMsSql})
    WHERE json_extract(config,'$.deletedAt') IS NULL`);
  const recordedEnds='CREATE INDEX IF NOT EXISTS plan_activity_last_capture ON plan_ad_activity(last_capture) WHERE last_capture IS NOT NULL';
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='plan_account_slots'").get()) {
    db.exec(recordedEnds);
    return;
  }
  function slots(row) {
    const date=key=>`json_extract(${row}.config,'$.${key}')`;
    const epoch=key=>`CAST(round(unixepoch(${date(key)},'subsec')*1000) AS INTEGER)`;
    const zoned=key=>`(substr(${date(key)},11,1)='T' AND (substr(${date(key)},-1)='Z' OR
      (substr(${date(key)},-6,1) IN ('+','-') AND substr(${date(key)},-3,1)=':'))
      AND date(substr(${date(key)},1,10),'+0 days')=substr(${date(key)},1,10))`;
    return `SELECT DISTINCT ${row}.id,a.value,${epoch('startsAt')},${epoch('endsAt')}
      FROM ${row==='p'?'delivery_plans p CROSS JOIN ':''}json_each(${row}.config,'$.accountIds') a
      WHERE json_extract(${row}.config,'$.deletedAt') IS NULL
        AND a.type='text' AND length(a.value) BETWEEN 1 AND 64 AND a.value NOT GLOB '*[^0-9]*'
        AND ${zoned('startsAt')} AND ${zoned('endsAt')} AND ${epoch('endsAt')}>${epoch('startsAt')}`;
  }
  const changed=['startsAt','endsAt','anchor','douyinId'].map(key=>
    `json_extract(NEW.config,'$.${key}') IS NOT json_extract(OLD.config,'$.${key}')`).join(' OR ');
  db.exec(`CREATE TABLE plan_account_slots (
    slot_id INTEGER PRIMARY KEY AUTOINCREMENT, plan_id TEXT NOT NULL REFERENCES delivery_plans(id),
    account_id TEXT NOT NULL, starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, UNIQUE(plan_id,account_id)
  ) STRICT;
  CREATE INDEX plan_slots_future ON plan_account_slots(starts_at,account_id);
  CREATE INDEX plan_slots_account_start ON plan_account_slots(account_id,starts_at);
  CREATE INDEX plan_slots_account_end ON plan_account_slots(account_id,ends_at);
  CREATE TABLE plan_api_rounds (
    slot_id INTEGER PRIMARY KEY REFERENCES plan_account_slots(slot_id) ON DELETE CASCADE,
    auth_generation INTEGER NOT NULL, sampled_at INTEGER NOT NULL, received_at INTEGER NOT NULL, stat_date TEXT NOT NULL,
    status TEXT NOT NULL, evidence TEXT NOT NULL
  ) STRICT;
  CREATE TABLE plan_ad_activity (
    slot_id INTEGER PRIMARY KEY REFERENCES plan_account_slots(slot_id) ON DELETE CASCADE,
    auth_generation INTEGER NOT NULL, round_at INTEGER NOT NULL, read_at INTEGER NOT NULL,
    phase TEXT NOT NULL, observation TEXT NOT NULL, baseline TEXT, watch_until INTEGER NOT NULL,
    recovery_until INTEGER NOT NULL, live_from INTEGER, live_until INTEGER,
    first_capture INTEGER, last_capture INTEGER
  ) STRICT;
  ${recordedEnds};
  CREATE INDEX plan_activity_watch ON plan_ad_activity(watch_until) WHERE watch_until>0;
  CREATE INDEX plan_activity_recovery ON plan_ad_activity(recovery_until) WHERE recovery_until>0;
  CREATE INDEX plan_activity_browser ON plan_ad_activity(live_until) WHERE phase IN ('early','extended') AND live_from IS NOT NULL;
  INSERT INTO plan_account_slots(plan_id,account_id,starts_at,ends_at) ${slots('p')};
  CREATE TRIGGER plan_slots_insert AFTER INSERT ON delivery_plans BEGIN
    INSERT INTO plan_account_slots(plan_id,account_id,starts_at,ends_at) ${slots('NEW')};
  END;
  CREATE TRIGGER plan_slots_update AFTER UPDATE OF config ON delivery_plans BEGIN
    DELETE FROM plan_account_slots WHERE plan_id=NEW.id AND (json_extract(NEW.config,'$.deletedAt') IS NOT NULL
      OR ${changed} OR account_id NOT IN (SELECT value FROM json_each(NEW.config,'$.accountIds')));
    INSERT OR IGNORE INTO plan_account_slots(plan_id,account_id,starts_at,ends_at) ${slots('NEW')};
  END;`);
}

const dayMs=86_400_000,beijingOffset=8*3_600_000;
// The scheduled Beijing calendar day is a known business date. For a slot
// near midnight allow its own duration of lead-in across midnight, capped at
// one day. An account with only a distant booking does not generate requests.
const probeFromSql=alias=>`min(${alias}.starts_at-(${alias}.starts_at+${beijingOffset})%${dayMs},
  ${alias}.starts_at-min(${alias}.ends_at-${alias}.starts_at,${dayMs}))`;
function probeFrom(slot) {
  const {starts_at:start,ends_at:end}=slot;
  return Math.min(start-(start+beijingOffset)%dayMs,start-Math.min(end-start,dayMs));
}

// A new competing plan invalidates an inferred browser window immediately,
// even if the next API cycle or a job that started inside the old window is still pending.
export const observedWindowsSql=`SELECT s.plan_id,s.account_id,c.checked_at AS starts_at,min(s.ends_at,c.checked_at+${adActivityFreshnessMs},
    c.checked_at+${dayMs}-(c.checked_at+${beijingOffset})%${dayMs}) AS ends_at
  FROM plan_ad_checks c JOIN plan_account_slots s USING(slot_id) JOIN plan_capture_jobs j USING(plan_id,account_id)
  WHERE json_extract(c.observation,'$.status')='enabled' AND c.checked_at>:now-${adActivityFreshnessMs}
    AND c.auth_generation=j.auth_generation
    AND c.checked_at>coalesce(j.auth_after,-1) AND j.next_at IS NOT NULL
  UNION ALL
  SELECT s.plan_id,s.account_id,a.live_from,a.live_until FROM plan_ad_activity a
  JOIN plan_account_slots s ON s.slot_id=a.slot_id
  JOIN plan_capture_jobs j USING(plan_id,account_id)
  JOIN delivery_plans p ON p.id=s.plan_id
  WHERE NOT ${savedAdProbeSql('p')} AND a.phase IN ('early','extended') AND a.live_from IS NOT NULL AND a.auth_generation=j.auth_generation
    AND a.round_at>coalesce(j.auth_after,-1) AND NOT EXISTS (
    SELECT 1 FROM plan_account_slots other WHERE other.account_id=s.account_id AND other.slot_id<>s.slot_id
    AND other.ends_at>a.round_at AND ((a.phase='extended' AND ${probeFromSql('other')}<=a.round_at)
      OR (a.phase='early' AND other.starts_at<s.ends_at)))`;

export const inventoryWindowsSql=`SELECT j.plan_id,j.account_id,s.starts_at,j.ends_at
  FROM plan_capture_jobs j JOIN plan_account_slots s USING(plan_id,account_id) JOIN delivery_plans p ON p.id=j.plan_id
  WHERE j.next_at IS NOT NULL AND json_extract(p.config,'$.capturePolicy') IS NOT 'enabledAds'
  UNION ALL ${observedWindowsSql}`;

const interval=60_000;
const grace=3*interval;

export function activityWindows(db) {
  const columns=`s.*,json_extract(p.config,'$.capturePolicy') AS capture_policy,json_extract(p.config,'$.captureFrom') AS capture_from,
    c.auth_generation AS check_generation,c.checked_at,CASE WHEN coalesce(json_extract(p.config,'$.autoCollect'),1)=1 THEN j.auth_generation END AS auth_generation,
    j.attempted_at,j.auth_after,j.auth_state,g.generation,a.round_at,a.read_at,a.phase,
    a.watch_until,a.recovery_until,a.live_from,a.live_until,a.first_capture,a.last_capture,
    a.auth_generation AS observed_generation`;
  const joined=`FROM plan_account_slots s JOIN delivery_plans p ON p.id=s.plan_id LEFT JOIN plan_capture_jobs j USING(plan_id,account_id)
    LEFT JOIN plan_capture_revocations g ON g.account_id=s.account_id LEFT JOIN plan_ad_activity a ON a.slot_id=s.slot_id
    LEFT JOIN plan_ad_checks c ON c.slot_id=s.slot_id`;
  const present=db.prepare(`SELECT ${columns} ${joined} WHERE s.account_id=? AND s.ends_at>? AND s.starts_at<=? LIMIT 2`);
  const past=db.prepare(`SELECT ${columns} ${joined} WHERE s.account_id=? AND s.ends_at<=? ORDER BY s.ends_at DESC LIMIT 2`);
  const future=db.prepare(`SELECT ${columns} ${joined} WHERE s.account_id=? AND s.starts_at>? ORDER BY s.starts_at LIMIT 2`);
  const forPlan=db.prepare(`SELECT ${columns},c.observation AS ad_check,a.observation ${joined} WHERE s.plan_id=? AND s.account_id=?`);
  const forPage=db.prepare(`SELECT ${columns},c.observation AS ad_check,a.observation ${joined} WHERE s.plan_id IN (SELECT value FROM json_each(?))`);
  const ownsScheduled=db.prepare(`SELECT 1 FROM plan_account_slots s JOIN delivery_plans p ON p.id=s.plan_id
    WHERE s.slot_id=:slot AND ${scheduledOwnershipSql('s','p',':at')}`);
  const previous=db.prepare('SELECT baseline FROM plan_ad_activity WHERE slot_id=?');
  const intervening=db.prepare(`SELECT 1 FROM plan_account_slots WHERE account_id=? AND slot_id<>?
    AND starts_at<? AND ends_at>? LIMIT 1`);
  // Spell out the partial-index predicates so idle polls can seek past expired windows.
  const probe=db.prepare(`WITH candidates(account_id) AS (
    SELECT s.account_id FROM plan_account_slots s JOIN plan_capture_jobs j USING(plan_id,account_id)
      JOIN delivery_plans d ON d.id=s.plan_id WHERE NOT ${savedAdProbeSql('d')}
      AND s.starts_at>:now AND s.starts_at<=:horizon AND ${probeFromSql('s')}<=:now
    UNION SELECT s.account_id FROM plan_ad_activity a JOIN plan_account_slots s USING(slot_id) JOIN delivery_plans d ON d.id=s.plan_id
      WHERE a.watch_until>:now AND a.watch_until>0 AND NOT ${savedAdProbeSql('d')}
    UNION SELECT s.account_id FROM plan_ad_activity a JOIN plan_account_slots s USING(slot_id) JOIN delivery_plans d ON d.id=s.plan_id
      WHERE a.recovery_until>:now AND a.recovery_until>0 AND NOT ${savedAdProbeSql('d')})
    SELECT c.account_id FROM candidates c LEFT JOIN plan_capture_limits l ON l.scope=c.account_id
      LEFT JOIN plan_capture_limits p ON p.scope='probe/'||c.account_id
    WHERE coalesce(l.next_at,0)<=:now AND coalesce(p.next_at,0)<=:now
      AND c.account_id NOT IN (SELECT value FROM json_each(:busy)) AND NOT EXISTS (
      SELECT 1 FROM plan_account_slots s WHERE s.account_id=c.account_id AND s.starts_at<=:now AND s.ends_at>:now)
    ORDER BY max(coalesce(l.next_at,0),coalesce(p.next_at,0)),c.account_id LIMIT 1`);
  const save=db.prepare(`INSERT INTO plan_ad_activity(slot_id,auth_generation,round_at,read_at,phase,
    observation,baseline,watch_until,recovery_until,live_from,live_until,first_capture,last_capture)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(slot_id) DO UPDATE SET
    auth_generation=excluded.auth_generation, round_at=excluded.round_at, read_at=excluded.read_at,
    phase=excluded.phase, observation=excluded.observation, baseline=excluded.baseline,
    watch_until=excluded.watch_until, recovery_until=excluded.recovery_until,
    live_from=excluded.live_from,live_until=excluded.live_until,first_capture=excluded.first_capture,last_capture=excluded.last_capture`);
  function permitted(row) {
    return row?.auth_generation!=null && row.auth_generation===(row.generation ?? 0);
  }
  function assigned(row,at) {
    return !!row && (row.capture_policy!==scheduledCapturePolicy || !!ownsScheduled.get({slot:row.slot_id,at}));
  }
  function current(row) {
    return permitted(row) && row.observed_generation===row.auth_generation && !row.auth_state &&
      row.round_at>(row.auth_after ?? -1);
  }
  function owner(accountId,at) {
    const live=present.all(accountId,at,at);
    if (live.length) return live.length===1 && permitted(live[0]) ? {...live[0],mode:'scheduled'} : null;
    const [last,tied]=past.all(accountId,at);
    const [first,other]=future.all(accountId,at);
    const next=first && probeFrom(first)<=at ? first : null;
    const following=next && (!other || other.starts_at>=next.ends_at);
    // Both sides of a gap may use the same ad. Wait for a verified quiet
    // window before the next plan can claim early activity. A regular slot
    // always takes over at its scheduled start.
    if (permitted(last) && !usesSavedAdProbe(last.capture_policy) && last.observed_generation===last.auth_generation && last.ends_at!==tied?.ends_at &&
        (last.watch_until>at || last.recovery_until>at)) {
      return {...last,mode:next?'handoff':'extended'};
    }
    return following && permitted(next) ? {...next,mode:'early'} : null;
  }
  function same(a,b) {
    return !!a && !!b && a.slot_id===b.slot_id && a.auth_generation===b.auth_generation && a.mode===b.mode;
  }
  function baseline(scope,at) {
    if (!current(scope) || intervening.get(scope.account_id,scope.slot_id,at,scope.round_at)) return null;
    return JSON.parse(previous.get(scope.slot_id)?.baseline ?? null);
  }
  function record(scope,activity,at,completedAt) {
    const {baseline:point,...result}=activity;
    // Receipts and wall views need a bounded witness list. The private cursor
    // and per-ad counters live in baseline and are never returned to the UI.
    result.evidenceCount=result.evidence.length;
    result.evidence=result.evidence.slice(0,10);
    const previous=current(scope);
    // A temporary directory outage clears usable account data. The fixed
    // deadline may survive re-verification under the same grant so another
    // ad-only read can compare against a new baseline.
    const sameGrant=permitted(scope) && scope.observed_generation===scope.auth_generation;
    const handoff=scope.mode==='handoff',positive=result.status==='active' && !handoff;
    const until=result.readAt+adActivityFreshnessMs;
    const open=positive && until>completedAt;
    const from=open && previous && scope.phase===scope.mode && scope.live_until>=at?scope.live_from:at;
    const checking=scope.mode==='scheduled' || positive;
    const watch=checking?result.readAt+grace:result.status==='unknown' && sameGrant?scope.watch_until:0;
    // On restart or after a Retry-After, rebuild a baseline for the latest
    // positively observed slot. Unknown samples cannot renew this deadline.
    const recovery=positive?result.readAt+Math.min(dayMs,Math.max(60*interval,scope.ends_at-scope.starts_at)):
      result.status!=='inactive' && sameGrant?scope.recovery_until:0;
    let first=previous?scope.first_capture:null,last=previous?scope.last_capture:null;
    if (open && scope.mode!=='scheduled') {
      first=Math.min(first ?? at,at);
      last=Math.max(last ?? completedAt,completedAt);
    }
    if (handoff) Object.assign(result,{status:'unknown',evidence:[],evidenceCount:0,reason:'同户上场延播与下场提前开播的归属待核'});
    save.run(scope.slot_id,scope.auth_generation,at,result.readAt,scope.mode,JSON.stringify(result),JSON.stringify(point??null),
      watch,recovery,open?from:null,open?until:null,first,last);
  }
  function bounds(row) {
    if (usesSavedAdProbe(row.capture_policy)) return {start:row.capture_from,end:row.ends_at};
    if (!current(row)) return {start:row.starts_at,end:row.ends_at};
    return {start:Math.min(row.starts_at,row.first_capture ?? row.starts_at),
      end:Math.max(row.ends_at,(row.last_capture ?? 0)+1,row.phase==='extended'?(row.live_until ?? 0):0)};
  }
  function observation(row,now,available) {
    const empty={source:'oceanengine-api',accountId:row.account_id,status:'unknown',readAt:null,evidence:[]};
    if (!permitted(row) || row.auth_state) return {...empty,reason:'账户权限待核或已终止'};
    if (!assigned(row,now)) return {...empty,reason:'当前时段无法唯一归入本场'};
    if (!current(row)) return {...empty,reason:available?'等待同户可比广告读数':'只读广告开关接口未配置'};
    const result=JSON.parse(row.observation);
    if (now<row.read_at || now-row.read_at>=adActivityFreshnessMs) return {...empty,readAt:row.read_at,reason:'最近的广告状态已过期'};
    if (result.status==='active') {
      const expected=owner(row.account_id,now);
      if (!expected || expected.slot_id!==row.slot_id || (expected.mode!=='scheduled' && expected.mode!==row.phase)) {
        return {...empty,readAt:row.read_at,reason:'当前时段无法唯一归入本场'};
      }
    }
    return {...result,phase:row.phase};
  }
  return {owner,same,baseline,record,bounds,observation,current,permitted,assigned,
    forPlan:(planId,accountId)=>forPlan.get(planId,accountId),
    forPage:ids=>forPage.all(JSON.stringify(ids)),dueProbe:(at,busy=[])=>probe.get({now:at,horizon:at+dayMs,busy:JSON.stringify(busy)})?.account_id};
}
