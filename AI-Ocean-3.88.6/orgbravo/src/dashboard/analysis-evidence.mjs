// The project ledger uses the same six-minute lifetime for an automatic switch.
export const evidenceLifetimeMs=6*60_000;
const fresh=(at,now)=>Number.isSafeInteger(at) && at<=now && now-at<=evidenceLifetimeMs;

function hasApiEvidence(point) {
  const counters=['spendFen','impressions','clicks','conversions'];
  const measured=totals=>counters.some(key=>Number.isSafeInteger(totals?.[key]));
  const groups=point.editionReports??{single:{totals:point,apiReports:point.apiReports}};
  return Object.values(groups).some(group=>measured(group.totals) ||
    Object.values(group.apiReports??{}).some(report=>report.rows?.length>0));
}

export function analysisEvidenceIssue(point,capturedAt,now) {
  if (point.error) return '本轮采集失败，没有可分析的读数';
  let groups;
  if (point.source==='oceanengine-api') {
    if (point.empty || !hasApiEvidence(point)) return '本轮没有可分析的 API 读数';
    groups=[];
  } else {
    // A managed show sends only its Zhiqing projects. The side-read of
    // marketing units cannot supply evidence for a missing project round.
    groups=point.source==='oceanengine-browser'
      ? Object.values(point.browserEditions??{}).filter(group=>['ok','partial'].includes(group.status) && group.projects?.length)
      : point.projects?.length?[point]:[];
    if (!groups.length) return '本轮没有可分析的广告对象';
  }
  if (!fresh(capturedAt,now) || !fresh(point.sampledAt??capturedAt,now)) return '本轮采样时间已超出有效窗口';
  // A live read can have no published platform clock. Its capture time is
  // evidence for a suggestion, while switches still require both platform clocks.
  if (groups.length && groups.every(group=>group.platformAt!=null && !fresh(group.platformAt,now))) {
    return '本轮平台读数已超出有效窗口';
  }
  return null;
}
