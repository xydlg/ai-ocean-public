import {adSwitchIdField} from '../observation/ad-switches.mjs';
import {basicReportTopics} from '../observation/api-daily.mjs';

const editions=['marketing','standard'];
const dailyFields=['spendFen','impressions','clicks','conversions'];
const reportDay=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'});
const count=value=>Number.isSafeInteger(value) && value>=0;
const blank=()=>({spendFen:null,orders:null,spendRateFenPerMinute:null,rateFrom:null,sampledAt:null,measuredFrom:null});

function sameScope(report,scope) {
  return report && (report.source===undefined || report.source==='oceanengine-api') && (report.accountId===undefined || report.accountId===scope.accountId) &&
    (report.advertiserId===undefined || report.advertiserId===scope.accountId) &&
    (report.planId===undefined || report.planId===scope.planId) &&
    (report.company===undefined || report.company===scope.company);
}
function inScope(report,scope) {
  return sameScope(report,scope) && count(report.readAt) && Number.isFinite(new Date(report.readAt).getTime()) &&
    report.readAt>=scope.start && report.readAt<scope.end && report.readAt<=scope.asOf;
}
export function scopedCaptureSummary(report,scope,attemptedAt) {
  if (!sameScope(report,scope) || report.status==='forbidden' || (report.receivedAt!=null && (!count(report.receivedAt) ||
      report.receivedAt>scope.asOf || (report.readAt!=null && report.receivedAt<report.readAt)))) return null;
  return report.readAt==null || (inScope(report,scope) && (attemptedAt==null || report.readAt<=attemptedAt)) ? report : null;
}
function validDaily(point,edition,scope) {
  return inScope(point,scope) && sameScope(point.totals??{},scope) && point.statDate===reportDay.format(point.readAt) &&
    (point.edition===undefined || point.edition===edition) &&
    (point.dailyDataTopic===undefined || point.dailyDataTopic===basicReportTopics[edition]);
}
function roundDaily(report,edition,scope) {
  const group=report?.editionReports?.[edition];
  if (!inScope(report,scope) || !sameScope(group,scope) ||
      (report.reportEdition!==undefined && report.reportEdition!=='both' && report.reportEdition!==edition) ||
      !['ok','partial','empty'].includes(report.status) || !['ok','partial','empty'].includes(group.status) ||
      Object.hasOwn(group.errors ?? {},'daily') || reportDay.format(report.readAt)!==report.statDate) return null;
  const point={readAt:group.dailyReadAt ?? report.readAt,statDate:report.statDate,totals:group.totals,
    ...(group.dailyDataTopic!==undefined && {dailyDataTopic:group.dailyDataTopic})};
  if (!sameScope(group.totals ?? {},scope) || (group.edition!==undefined && group.edition!==edition) || (group.statDate!==undefined && group.statDate!==point.statDate) ||
      (group.status==='empty' && point.totals!==null) || point.readAt<report.readAt || !validDaily(point,edition,scope)) return null;
  return point;
}

// Each edition keeps one whole daily return. An explicit empty response clears
// it. A failed or deferred dimension has no new daily observation to contribute.
export function latestDailyReports(scope,previous,current) {
  const result={},today=reportDay.format(scope.asOf);
  for (const edition of editions) {
    let point=previous?.latestDaily===undefined ? roundDaily(previous,edition,scope) : previous.latestDaily?.[edition];
    const fresh=roundDaily(current,edition,scope);
    if (fresh && (fresh.totals===null || dailyFields.every(field=>count(fresh.totals?.[field])))) point=fresh;
    if (validDaily(point,edition,scope) && point.statDate===today && dailyFields.every(field=>count(point.totals?.[field]))) {
      result[edition]={readAt:point.readAt,statDate:point.statDate,
        totals:Object.fromEntries(dailyFields.map(field=>[field,point.totals[field]])),
        ...(point.dailyDataTopic!==undefined && {dailyDataTopic:point.dailyDataTopic})};
    }
  }
  return result;
}

function dailyPoint(report,edition,scope) {
  const point=roundDaily(report,edition,scope);
  // Rate windows use adjacent scheduler sample times, including pre-upgrade samples.
  return count(point?.totals?.spendFen) ? {at:report.readAt,fen:point.totals.spendFen,date:point.statDate} : null;
}

// A lone reading supplies a baseline, even if the reported daily total is zero.
// Keep the carry exact across days. An unrepresentable JSON integer stays unknown.
function measuredFen(day) {
  if (!day || (day.latest_at===day.baseline_at && day.prior_days_fen===null)) return null;
  return BigInt(day.prior_days_fen ?? 0)+BigInt(day.latest_fen-day.baseline_fen);
}

function metrics(day,useRate) {
  const view=blank();
  if (!day) return view;
  const measured=measuredFen(day);
  if (measured!==null && measured<=BigInt(Number.MAX_SAFE_INTEGER)) view.spendFen=Number(measured);
  view.sampledAt=day.latest_at;
  view.measuredFrom=day.measured_from;
  if (useRate && day.rate_from!==null) {
    view.rateFrom=day.rate_from;
    view.spendRateFenPerMinute=(day.latest_fen-day.rate_base_fen)/((day.latest_at-day.rate_from)/60_000);
  }
  return view;
}

export function captureDeltaStore(db) {
  const last=db.prepare(`SELECT * FROM plan_capture_day_metrics
    WHERE plan_id=? AND account_id=? AND edition=? ORDER BY stat_date DESC LIMIT 1`);
  const save=db.prepare(`INSERT INTO plan_capture_day_metrics
    (plan_id,account_id,edition,stat_date,baseline_at,baseline_fen,latest_at,latest_fen,prior_days_fen,measured_from,rate_from,rate_base_fen)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(plan_id,account_id,edition,stat_date) DO UPDATE SET
      baseline_at=excluded.baseline_at,baseline_fen=excluded.baseline_fen,prior_days_fen=excluded.prior_days_fen,
      measured_from=excluded.measured_from,
      latest_at=excluded.latest_at,latest_fen=excluded.latest_fen,rate_from=excluded.rate_from,rate_base_fen=excluded.rate_base_fen`);
  const archive=db.prepare(`INSERT INTO plan_capture_upgrade_baselines(plan_id,account_id,summary,evidence)
    SELECT plan_id,account_id,summary,evidence FROM plan_capture_jobs WHERE plan_id=? AND account_id=?
    ON CONFLICT(plan_id,account_id) DO NOTHING`);
  const oldAds=db.prepare(`SELECT CASE WHEN json_valid(evidence) THEN
      json_remove(evidence,'$.standard.apiReports.material','$.marketing.apiReports.material') END AS ads
    FROM plan_capture_jobs WHERE plan_id=? AND account_id=?`);

  // The caller commits this checkpoint with the sample receipt, in the same transaction.
  return function record(scope,previous,previousAttemptAt,current,frame,observed) {
    const checkpoint={editionMetrics:{},projectUsage:{}};
    if (count(previous?.mixedAt) && previous.mixedAt>=scope.start) checkpoint.mixedAt=previous.mixedAt;
    const {planId,accountId}=scope;
    const priorReport=inScope(previous,scope) && (previousAttemptAt===null || previous.readAt<=previousAttemptAt) ? previous : null;
    const currentDate=reportDay.format(scope.asOf);
    let legacy;
    if (priorReport && !previous.editionMetrics) archive.run(planId,accountId);
    for (const edition of editions) {
      const key=[planId,accountId,edition], prior=dailyPoint(priorReport,edition,scope);
      let day=last.get(...key);
      if (day && day.measured_from<scope.start) day=null;
      function advance(point) {
        if (!point) return false;
        if (!day || point.date>day.stat_date) {
          const carry=measuredFen(day);
          day={stat_date:point.date,baseline_at:point.at,baseline_fen:point.fen,latest_at:point.at,
            latest_fen:point.fen,prior_days_fen:carry?.toString() ?? null,
            measured_from:carry===null?point.at:day.measured_from,rate_from:null,rate_base_fen:null};
        } else {
          // A downward revision can rebound to the old reading. Retain the last
          // verified amount until the counter catches up, without counting that rebound twice.
          if (point.date!==day.stat_date || point.at<day.latest_at || point.fen<day.latest_fen) return false;
          if (point.at===day.latest_at) return point.fen===day.latest_fen;
          const adjacent=previousAttemptAt===day.latest_at && prior?.at===day.latest_at && prior.fen===day.latest_fen;
          day.rate_from=adjacent?day.latest_at:null;
          day.rate_base_fen=adjacent?day.latest_fen:null;
          day.latest_at=point.at;
          day.latest_fen=point.fen;
        }
        save.run(...key,day.stat_date,day.baseline_at,day.baseline_fen,day.latest_at,day.latest_fen,
          day.prior_days_fen,day.measured_from,day.rate_from,day.rate_base_fen);
        return true;
      }
      // Pre-upgrade schedules kept only their most recent report. Its real value
      // can anchor the next difference. Their status-only event history cannot.
      let receipt=previous;
      if (prior?.date===currentDate) {
        if (!day) advance(prior);
        // The last raw report can restore a missing detail baseline only when
        // it is the actual first daily checkpoint of this date.
        const group=priorReport.editionReports[edition];
        if (day.baseline_at===prior.at && day.latest_at===prior.at && day.latest_fen===prior.fen &&
            !savedCoverage(previous,edition,scope) && completeAdReport(group,edition,scope)) {
          if (legacy===undefined) legacy=JSON.parse(oldAds.get(planId,accountId)?.ads??null);
          if (legacy?.[edition]?.apiReports?.ad?.total===group.apiReports.ad.total) {
            receipt={editionMetrics:{[edition]:metrics(day,false)},projectUsage:{}};
            recordAdCoverage(receipt,scope,edition,day,true,null,{sampledAt:prior.at,statDate:prior.date,editionReports:legacy},null);
          }
        }
      }
      const accepted=advance(dailyPoint(current,edition,scope));
      checkpoint.editionMetrics[edition]=metrics(day,accepted);
      if (day) recordAdCoverage(checkpoint,scope,edition,day,accepted,receipt,current && frame,observed);
    }
    return checkpoint;
  };
}

export function readEditionMetrics(report,status,scope) {
  const result={};
  for (const edition of editions) {
    const stored=report?.editionMetrics?.[edition];
    if (status==='forbidden' || (stored?.sampledAt!=null && !inScope({readAt:stored.sampledAt},scope))) result[edition]=blank();
    else if (!stored) {
      const at=dailyPoint(report,edition,scope)?.at ?? null;
      result[edition]={...blank(),sampledAt:at,measuredFrom:at};
    }
    else if (status==='error' || (count(stored.sampledAt) &&
        reportDay.format(stored.sampledAt)!==reportDay.format(Math.min(scope.asOf,scope.end-1)))) {
      result[edition]={...stored,rateFrom:null,spendRateFenPerMinute:null};
    }
    else result[edition]=stored;
  }
  return result;
}

// Save one offset per edition at the first accepted read in this takeover.
// The ordinary checkpoint already carries measured differences across Beijing
// midnights. Never subtract two unsegmented account daily totals across days.
export function captureManagedWindow(scope,member,previous,current,metrics) {
  const since=member?.managedFrom;
  if (!count(since) || since>scope.asOf) return null;
  const saved=previous?.managedWindow;
  const versions=saved?.since===since && saved.sid===member.id ? {...saved.versions} : {};
  for (const edition of editions) {
    const old=versions[edition],m=metrics[edition],point=dailyPoint(current,edition,scope);
    if (old && (old.from<Math.max(since,scope.start) || old.at>scope.asOf)) delete versions[edition];
    if (member.mode!=='auto' || member.status!=='running' || !point || point.at<since || point.at!==m.sampledAt) continue;
    const absolute=m.spendFen ?? (m.measuredFrom===point.at ? 0 : null);
    if (!count(absolute)) continue;
    let baseline=versions[edition];
    if (!baseline || baseline.origin!==m.measuredFrom) {
      // A real baseline after takeover is usable even in a pre-upgrade receipt.
      const from=m.measuredFrom>=since?m.measuredFrom:point.at;
      baseline={origin:m.measuredFrom,from,baseFen:from===m.measuredFrom?0:absolute};
    }
    if (point.at<baseline.from || absolute<baseline.baseFen) continue;
    const paired=count(baseline.spendFen) || count(baseline.at) && baseline.at<point.at && reportDay.format(baseline.at)===point.date ||
      m.measuredFrom>=since && m.measuredFrom<point.at && count(m.spendFen);
    versions[edition]={...baseline,at:point.at,spendFen:paired?absolute-baseline.baseFen:null};
  }
  return {sid:member.id,since,versions};
}

export function completeAdReport(group,edition,scope) {
  const ad=group?.apiReports?.ad;
  return !!(sameScope(group,scope) && sameScope(ad,scope) && ['ok','partial','empty'].includes(group.status) &&
    !Object.hasOwn(group.errors??{},'ad') && ad.complete===true && count(ad.total) && ad.sampledRows===ad.total &&
    ad.idField===adSwitchIdField(edition) && ad.dataTopic===basicReportTopics[edition] &&
    !ad.ambiguousIds?.length && (ad.edition===undefined || ad.edition===edition));
}

const limit=200;
const adId=id=>typeof id==='string' && /^\d{1,64}$/u.test(id);
const validIds=ids=>Array.isArray(ids) && ids.length<=limit && ids.every(adId);
function adRows(frame,edition,scope) {
  const group=frame?.editionReports?.[edition];
  if (!completeAdReport(group,edition,scope)) return null;
  const at=group.adReadAt??frame.sampledAt,{rows,total}=group.apiReports.ad;
  const matches=row=>sameScope(row,scope) && (row.edition===undefined || row.edition===edition) &&
    (row.statDate===undefined || row.statDate===frame.statDate) && (row.startDate===undefined || row.startDate===frame.statDate) &&
    (row.endDate===undefined || row.endDate===frame.statDate);
  if (!sameScope(frame,scope) || !count(at) || at<frame.sampledAt || at>scope.asOf || at>=scope.end || reportDay.format(at)!==frame.statDate ||
      !matches(group) || !matches(group.apiReports.ad) || !Array.isArray(rows) || rows.length!==total || total>limit ||
      rows.some(r=>!adId(r?.id) || !count(r.spendFen) || !matches(r))) return null;
  const amounts=new Map(rows.map(r=>[r.id,r.spendFen]));
  return amounts.size===total?amounts:null;
}

// An older Zhiqing checkpoint may contain measured project differences.
// Coverage flags and contributor IDs alone cannot establish the amount.
function savedCoverage(report,edition,scope) {
  const m=report?.editionMetrics?.[edition],usage=report?.projectUsage;
  if (!count(m?.measuredFrom) || !count(m.sampledAt) || m.measuredFrom<scope.start ||
      m.sampledAt<m.measuredFrom || m.sampledAt>scope.asOf || m.sampledAt>=scope.end) return null;
  const saved=usage?.[edition],standard=edition==='standard';
  if (saved) {
    if (saved.from!==m.measuredFrom || saved.at!==m.sampledAt || !count(saved.deltaFen) ||
        typeof saved.unknown!=='boolean' || typeof saved.anchored!=='boolean' || typeof saved.valid!=='boolean') return null;
    if (standard && (!validIds(usage.contributors) ||
        (saved.pendingIds!==undefined && !validIds(saved.pendingIds)))) return null;
    if (typeof saved.rollback!=='boolean') return null;
    if (count(saved.detailDeltaFen) && (saved.verifiedFen===null || count(saved.verifiedFen))) return saved;
    if (standard && count(saved.projectCoverageFen) && count(saved.coveredFen) && typeof saved.priorProjectGap==='boolean') {
      const verified=saved.projectCoverageFen>0 && saved.projectCoverageFen===saved.deltaFen &&
        saved.coveredFen===saved.deltaFen && !saved.rollback && !saved.unknown;
      return {...saved,detailDeltaFen:saved.projectCoverageFen,verifiedFen:verified?saved.deltaFen:null,
        unknown:saved.unknown || saved.priorProjectGap};
    }
    return null;
  }
  const noSpend=m.spendFen===0 || m.spendFen===null && m.sampledAt===m.measuredFrom;
  if (!standard || !noSpend || usage?.unknown!==false || !validIds(usage.contributors) || usage.contributors.length ||
      !count(usage.from) || usage.from<m.measuredFrom || usage.from>m.sampledAt || usage.day!==reportDay.format(usage.from) ||
      usage.day!==reportDay.format(m.sampledAt) || report.readAt!==m.sampledAt ||
      !completeAdReport(report.editionReports?.[edition],edition,scope)) return null;
  return {from:m.measuredFrom,at:m.sampledAt,anchored:true,unknown:false,deltaFen:0,
    detailDeltaFen:0,verifiedFen:null,rollback:false,valid:true};
}

// The account daily and ad details can arrive in either order. Increasing
// delivery on a lagging daily would understate the spend used by its limits.
const spendGap=state=>state.rollback || state.detailDeltaFen!==state.deltaFen;

// Keep coverage in the same transaction and on the same accepted daily
// checkpoints as the money. A missing middle sample can be bridged by two
// complete endpoints. A missing start with spend, or an uncovered positive
// tail at midnight, cannot be repaired by tomorrow's counters.
function recordAdCoverage(checkpoint,scope,edition,day,accepted,previous,frame,observed) {
  const usage=checkpoint.projectUsage;
  const old=savedCoverage(previous,edition,scope);
  const oldDate=old && reportDay.format(old.at);
  const today=old && oldDate===day.stat_date && old.from===day.measured_from && old.at<=day.latest_at?old:null;
  const prior=old && oldDate<day.stat_date?old:today;
  const rows=frame?.statDate===day.stat_date && frame.sampledAt>=day.latest_at?adRows(frame,edition,scope):null;
  const deltaFen=day.latest_fen-day.baseline_fen;
  const completeRound=!!(accepted && rows && frame.sampledAt===day.latest_at);
  const carryGap=prior
    ?prior.unknown || (!today && (spendGap(prior) || (prior.verifiedFen??0)!==prior.deltaFen))
    :BigInt(day.prior_days_fen??0)>0n;
  const state=usage[edition]={from:day.measured_from,at:day.latest_at,deltaFen,
    unknown:carryGap || (!today?.anchored && deltaFen>0),anchored:completeRound || !!today?.anchored,
    detailDeltaFen:today?.detailDeltaFen??0,verifiedFen:today?.verifiedFen??null,rollback:!!today?.rollback,valid:!!rows};

  const before=prior && previous.projectUsage;
  const standard=edition==='standard', stored=before?.peaks;
  const storedPeaks=today?.anchored?(Array.isArray(stored) && standard?stored:stored?.[edition]):[];
  const validPeaks=Array.isArray(storedPeaks) && storedPeaks.length<=limit &&
    storedPeaks.every(pair=>Array.isArray(pair) && pair.length===2 && adId(pair[0]) && count(pair[1]));
  const peaks=new Map(validPeaks?storedPeaks:[]);
  if (!validPeaks || peaks.size!==storedPeaks.length) state.unknown=true;

  // Only Zhiqing projects have an observation list. Keep contributors even
  // before takeover, independently of whether the two amounts reconcile.
  const seen=standard?new Set(before?.contributors??[]):null;
  const allowed=standard && validIds(observed)?new Set(observed):null;
  const pending=today?.pendingIds;
  if (standard) usage.scoped=!!(before?.scoped || allowed?.size);
  if (rows && state.anchored) {
    state.rollback=[...peaks].some(([id,peak])=>(rows.get(id)??0)<peak);
    for (const [id,fen] of rows) {
      const peak=peaks.get(id);
      if (today?.anchored && fen>(peak??0)) {
        // A newly reported positive amount may predate the window. Only
        // a known prior reading can establish how much was spent in the window.
        if (peak===undefined) state.unknown=true;
        else {
          const detailDeltaFen=state.detailDeltaFen+(fen-peak);
          if (count(detailDeltaFen)) state.detailDeltaFen=detailDeltaFen;
          else state.unknown=true;
        }
        seen?.add(id);
        if (pending && !pending.includes(id)) state.unknown=true;
        if (allowed && usage.scoped && !allowed.has(id)) checkpoint.mixedAt??=frame.sampledAt;
      }
      peaks.set(id,Math.max(peak??0,fen));
    }
  }
  // A later grant cannot attribute an earlier increase. Until the ad totals
  // catch up, keep the intersection of scopes in force when the daily rose.
  if (standard && (!completeRound || spendGap(state))) {
    state.pendingIds=pending;
    if (deltaFen>(today?.deltaFen??0) && usage.scoped && allowed) state.pendingIds=pending?.filter(id=>allowed.has(id))??observed;
  }
  // Forgetting an absent zero can only remove a future comparison. Never
  // evict a positive high-water mark and then count its return as new spend.
  if (peaks.size>limit) for (const [id,fen] of peaks) {
    if (!fen && !rows?.has(id)) peaks.delete(id);
    if (peaks.size<=limit) break;
  }
  if (peaks.size>limit || seen?.size>limit) state.unknown=true;
  if (!state.unknown && completeRound && today?.anchored && today.at<day.latest_at && !spendGap(state)) state.verifiedFen=deltaFen;
  // The scheduled evidence projection omits this field, including both sets
  // of per-object baselines, from list and permission reads.
  usage.peaks??={};
  usage.peaks[edition]=[...peaks].slice(0,limit);
  if (seen) usage.contributors=[...seen].slice(0,limit);
}

function attributionGap(report,scope,edition,member) {
  const state=savedCoverage(report,edition,scope);
  const usage=report?.projectUsage;
  if (edition==='standard') {
    if (count(report?.mixedAt) && report.mixedAt>=scope.start) return 'mixed';
    const ids=member?.observedProjectIds;
    if (member && !validIds(ids)) return 'attribution';
    if (usage?.scoped || ids?.length) {
      if (!ids || !validIds(usage?.contributors)) return 'attribution';
      if (usage.contributors.some(id=>!ids.includes(id))) return 'mixed';
    }
  }
  if (!state || state.unknown || state.verifiedFen!==state.deltaFen || spendGap(state)) return 'attribution';
  // Metadata-only summaries can look complete even when row values or
  // collection times failed validation. Ordinary paging gaps are already shown.
  return !state.valid && completeAdReport(report.editionReports?.[edition],edition,scope)?'attribution':null;
}

export function scheduledEditionEvidence(report,scope,edition,member,dates) {
  const m=readEditionMetrics(report,report?.status,scope)[edition],daily=dates[edition],group=report?.editionReports?.[edition];
  const identity=!group || sameScope(group,scope) && sameScope(group.totals??{},scope) &&
    (group.edition===undefined || group.edition===edition) && (group.statDate===undefined || group.statDate===report.statDate) &&
    (group.dailyDataTopic===undefined || group.dailyDataTopic===basicReportTopics[edition]);
  const stored=report?.editionMetrics?.[edition];
  const valid=identity && (!stored || sameScope(stored,scope) && (stored.edition===undefined || stored.edition===edition)) &&
    m && count(m.measuredFrom) && count(m.sampledAt) && m.sampledAt>=m.measuredFrom &&
    m.measuredFrom>=scope.start && m.sampledAt<scope.end && m.sampledAt<=scope.asOf;
  const point=dailyPoint(report,edition,scope);
  const managed=member && member.id===report?.managedWindow?.sid && member.managedFrom===report.managedWindow.since
    ? report.managedWindow.versions?.[edition]:null;
  const usable=identity && managed && count(managed.from) && count(managed.at) && managed.from>=Math.max(scope.start,member.managedFrom) &&
    managed.at>=managed.from && managed.at<=scope.asOf && managed.at<scope.end;
  return {attributionGap:valid && stored?attributionGap(report,scope,edition,member):null,
    todaySpendFen:identity?(daily?.totals.spendFen??null):null,
    observedSpendFen:valid && count(m.spendFen)?m.spendFen:null,from:valid?m.measuredFrom:null,
    managedSpendFen:usable && count(managed.spendFen)?managed.spendFen:null,managedBaselineFrom:usable?managed.from:null,
    sampledAt:valid?m.sampledAt:null,dailyReadAt:identity?(daily?.readAt??null):null,
    accepted:!!(valid && point && point.at===m.sampledAt),
    // A retained high-water mark is useful history, but a rollback, a first
    // point of the new day, or a missing adjacent read cannot release an enable.
    comparable:!!(valid && point && point.at===m.sampledAt && count(m.rateFrom) && m.rateFrom<m.sampledAt &&
      reportDay.format(m.rateFrom)===point.date && count(m.spendFen))};
}
