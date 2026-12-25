import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {experienceTime} from './experience-reader.mjs';
import {handle, label} from './ocean-data.mjs';
import {knownOperatorChange, operatorBaselineDistance, operatorKind, operatorStage, validOperatorChange} from './operator-reader.mjs';
import {isAccountId, isAccountList} from './server-config.mjs';

const minute = 60_000;
const stages = {opening: '开场', steady: '中段', late: '尾段'};
const editions = {standard: '智擎项目', marketing: '标准版单元', marketingProject: '营销项目', task: '溢价任务'};
const names = {bidUp: '提价', bidDown: '降价', budgetUp: '加预算', budgetDown: '减预算',
  rateUp: '上调溢价', rateDown: '下调溢价', enable: '开启', pause: '暂停'};
const metric = n => Number.isSafeInteger(n) && n >= 0;
const target = n => n === null || metric(n) && n > 0 && n <= 1_000_000_000;

function session(entry, company) {
  const {room, availableAt, records} = entry ?? {};
  if (!room || room.company !== undefined && room.company !== company || room.status !== 'END' ||
      room.mature !== true || room.settled === false || room.identified === false || room.complete === false ||
      room.demo || room.partial || room.incomplete || room.ordersPartial || room.conflict || room.overlap ||
      room.mixed || room.adConflict || room.adEligible === false || room.reportRegressed || room.historyOnly && room.corrected ||
      !isAccountId(room.roomId) || !isAccountId(room.anchorId) || !handle(room.awemeId) || !label(room.binding) ||
      !isAccountList(room.accountIds) || !room.accountIds.length || !Array.isArray(records)) return;
  const {startedAt, endedAt, orderAnalysis: ad} = room;
  const times = [room.availableAt, room.observedAt, room.ordersAt, room.evidenceAt, room.recheckedAt].filter(t => t != null);
  if (![startedAt, endedAt, availableAt, ...times].every(experienceTime) || startedAt >= endedAt || availableAt < endedAt) return;
  if (company === 'orgalpha') {
    if (ad?.source !== 'ad' || ad.scope !== 'room' || !target(ad.targetCostFen) || !target(ad.targetCount) ||
        ad.total !== undefined && ad.total !== room.accountIds.length ||
        ad.covered !== undefined && ad.covered !== room.accountIds.length) return;
  } else if (ad || room.source !== 'archive' || room.complete !== true || room.identified !== true) return;
  const scope = JSON.stringify([room.binding, room.anchorId, room.awemeId, room.accountIds.toSorted(),
    ad ? ad.targetCostFen : room.targetCostFen, ad ? ad.targetCount : room.targetOrders ?? room.targetCount]);
  return {room, records, scope, day: beijingDay(startedAt), knownAt: Math.max(availableAt, ...times)};
}

function lookback(step, room, at, field) {
  if (step?.step !== 1 || step.at !== at || step.metric !== field || !Array.isArray(step.windows) ||
      !['observed', 'window'].includes(step.status)) return;
  const point = step.cumulative;
  if (step.status === 'window' && point != null) return;
  if (step.status === 'observed' && (!experienceTime(point?.evidenceAt) || point.evidenceAt > at ||
      point.through > point.evidenceAt || !metric(point.spendFen) || !metric(point[field]) ||
      (field === 'orders' ? 'payments' in point : 'orders' in point))) return;
  const before = step.windows.at(-1);
  if (![3, 5, 10].includes(before?.minutes) || !metric(before.spendFen) || !metric(before[field]) ||
      (field === 'orders' ? 'payments' in before : 'orders' in before) ||
      !experienceTime(before.from) || !experienceTime(before.through) || before.from < room.startedAt ||
      before.through > at || at - before.through > 2 * minute ||
      point && (before.through !== point.through || before.spendFen > point.spendFen || before[field] > point[field])) return;
  const extra = before.through - before.from - before.minutes * minute;
  if (extra >= 0 && extra <= 2 * minute) return before;
}

function actionAt(changes, at) {
  const actions = new Set();
  for (const change of changes) {
    if (change.at !== at) continue;
    actions.add(names[operatorKind({changes: [change]})]);
    if (change.compound) actions.add(change.rateAfter > change.rateBefore ? names.rateUp : names.rateDown);
  }
  return actions.size > 2 ? '同秒多项调整' : [...actions].join('并');
}

function observation(record, room, company, field) {
  const episode = record?.episode;
  if (!episode || episode.complete !== true || episode.ownerEvidence !== undefined || episode.ambiguousPause ||
      episode.closing || episode.reason?.code === 'closing' || record.grade?.level === 'closing' ||
      !['scale', 'control', 'switch', 'test', 'recover', 'rollback', 'mixed'].includes(episode.strategy) ||
      episode.roomId !== undefined && episode.roomId !== room.roomId ||
      episode.company !== undefined && episode.company !== company) return;
  const {changes, at, stage} = episode;
  if (!Array.isArray(changes) || !changes.length || changes.length > 128 || changes[0]?.at !== at || !experienceTime(at) ||
      stage !== operatorStage(at, room.startedAt) || !changes.every((c, i) => validOperatorChange(c) &&
        knownOperatorChange(c) && c.source !== 'managed' && c.at >= (i ? changes[i - 1].at : room.startedAt) &&
        c.at < room.endedAt - 10 * minute)) return;
  const before = lookback(record.steps?.[0], room, at, field);
  if (!before) return;
  const edition = changes[0].edition;
  if (changes.some(change => change.edition !== edition)) return;
  const key = [stage, edition, before.minutes, !!before.spendFen, !!before[field]].join('/');
  const later = changes.find(change => change.at > at);
  return {at, key, stage, edition, before, first: actionAt(changes, at), next: later && actionAt(changes, later.at)};
}

function frequencies(rows, key, limit) {
  const groups = [...Map.groupBy(rows, key)].sort((a, b) => b[1].length - a[1].length);
  const items = groups.slice(0, limit).map(([name, list]) => name + list.length + '天');
  const rest = groups.slice(limit).reduce((sum, [, list]) => sum + list.length, 0);
  if (rest) items.push('其他' + rest + '天');
  return items.join('、');
}

function summary(scene, rows, field) {
  const {stage, edition, before} = scene;
  const unit = field === 'orders' ? '实单' : '归因付费';
  const spend = before.spendFen ? '耗速相近' : '均无消耗';
  const pace = !before[field] ? '均无' + unit : !before.spendFen ? '均有' + unit :
    field === 'orders' ? '出单速度相近' : '归因付费速度相近';
  const intro = stages[stage] + editions[edition] + '，操作前约' + before.minutes + '分钟' + spend + '、' + pace +
    '。此前' + rows.length + '天各取首组，投手首步';
  const more = rows.filter(row => row.next);
  const follow = '。同组有后续操作' + more.length + '天';
  const note = '。仅记录选择，不评价效果。';
  for (const limit of [2, 1]) {
    const paths = more.length ? '，' + frequencies(more, row => row.first + '后' + row.next, limit) : '';
    const text = intro + frequencies(rows, row => row.first, limit) + follow + paths + note;
    if (text.length <= 115) return text;
  }
  return intro + frequencies(rows, row => row.first, 1) + follow + note;
}

function matches(prior, scene, session) {
  const days = new Map();
  for (const row of prior) {
    if (row.day === session.day || days.has(row.day) || row.knownAt >= session.room.startedAt ||
        row.roomId === session.room.roomId) continue;
    if (scene.before.spendFen && !Number.isFinite(operatorBaselineDistance(row.before, scene.before))) continue;
    days.set(row.day, row);
  }
  return days;
}

function pattern(session, samples, company, field, targets) {
  const {room, records, day, knownAt} = session;
  const scenes = records.map(record => observation(record, room, company, field)).filter(Boolean)
    .sort((a, b) => a.at - b.at);
  let selected, best = new Map();
  for (const scene of scenes) {
    const prior = samples.get(scene.key) ?? [];
    const days = (!targets || targets.has(room.roomId)) && matches(prior, scene, session);
    if (days && days.size > best.size) {
      best = days;
      selected = scene;
    }
    prior.push({...scene, day, knownAt, roomId: room.roomId});
    samples.set(scene.key, prior);
  }
  if (selected) return summary(selected, [...best.values()], field);
}

export function decisionPatterns(history, company, targets) {
  const result = new Map();
  if (!Array.isArray(history) || !['orgbravo', 'orgalpha'].includes(company)) return result;
  const field = company === 'orgbravo' ? 'orders' : 'payments';
  const sessions = history.map(entry => session(entry, company)).filter(Boolean)
    .sort((a, b) => a.room.startedAt - b.room.startedAt || a.room.roomId.localeCompare(b.room.roomId));
  for (const group of Map.groupBy(sessions, row => row.scope).values()) {
    const samples = new Map();
    for (const entry of group) {
      const text = pattern(entry, samples, company, field, targets);
      if (text) result.set(entry.room.roomId, text);
    }
  }
  return result;
}
