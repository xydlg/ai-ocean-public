import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {gradeDecision} from './decision-grade.mjs';
import {experienceTime} from './experience-reader.mjs';
import {staleMs} from './learning-policy.mjs';
import {operatorStage} from './operator-reader.mjs';
import {tenant} from './project-policy.mjs';

const stages = {opening: '开场', steady: '中段', late: '尾段'};
const strategies = {scale: '放量', control: '控耗', switch: '切换', recover: '恢复', rollback: '回调', test: '试投'};
const states = {priced: '已有转化', zero: '消耗无转化', idle: '无消耗'};
const levels = {support: {early: '改善提示', strong: '改善复现'}, against: {early: '风险提示', strong: '风险复现'}};
const distinct = (rows, field) => new Set(rows.map(row => row[field])).size;
const target = value => value === null || Number.isSafeInteger(value) && value > 0 && value <= 1_000_000_000;

export function visibleEvidence(room, cutoff) {
  if (!experienceTime(cutoff) || !experienceTime(room.startedAt) || !experienceTime(room.endedAt) ||
      room.startedAt >= room.endedAt || room.status !== 'END' || room.demo || room.conflict || room.mixed ||
      room.company !== undefined && room.company !== tenant || room.endedAt > cutoff) return false;
  const times = [room.availableAt, room.evidenceAt, room.observedAt, room.ordersAt, room.recheckedAt];
  const known = room.availableAt ?? room.evidenceAt;
  if (!experienceTime(known) || known < room.endedAt ||
      times.some(time => time != null && (!experienceTime(time) || time > cutoff))) return false;
  const a = room.orderAnalysis;
  if (tenant === 'orgbravo') return !a;
  return room.company === tenant && a?.source === 'ad' && a.scope === 'room' &&
    target(a.targetCostFen) && target(a.targetCount);
}

function completeEvidence(room) {
  return room.identified !== false && room.complete !== false && room.settled !== false &&
    !room.partial && !room.incomplete && !room.ordersPartial && !room.overlap && !room.reportRegressed &&
    !room.adConflict && room.adEligible !== false && !(room.historyOnly && room.corrected);
}

function sceneKey({episode, room, state, ambiguous, anchorId, day, person}, at) {
  if (!Object.hasOwn(stages, episode.stage) || !Object.hasOwn(strategies, episode.strategy) ||
      !Object.hasOwn(states, state) || ambiguous || episode.ambiguousPause ||
      episode.closing || episode.reason?.code === 'closing' || episode.complete !== true ||
      episode.ownerEvidence !== undefined || episode.reason?.updatedAt > at || !visibleEvidence(room, at) ||
      episode.company !== undefined && episode.company !== tenant ||
      episode.roomId !== undefined && episode.roomId !== room.roomId ||
      !anchorId || anchorId !== room.anchorId || !room.awemeId || !room.roomId || day !== beijingDay(room.startedAt) ||
      person !== JSON.stringify([anchorId, room.awemeId]) ||
      episode.stage !== operatorStage(episode.at, room.startedAt) || at - room.endedAt > staleMs ||
      room.mature !== true || !completeEvidence(room)) return;
  const a = room.orderAnalysis;
  return JSON.stringify([episode.stage, episode.strategy, state, a?.targetCostFen, a?.targetCount]);
}

function rated({outcome, room, episode}) {
  if (outcome !== 'support' && outcome !== 'against') return false;
  return gradeDecision(room, episode).level === (outcome === 'support' ? 'positive' : 'negative');
}

function consistentRooms(rows, roomOf) {
  const accepted = [];
  for (const group of Map.groupBy(rows, row => roomOf(row).roomId).values()) {
    const room = roomOf(group[0]);
    const agrees = other => other.anchorId === room.anchorId && other.awemeId === room.awemeId &&
      other.binding === room.binding && other.startedAt === room.startedAt && other.endedAt === room.endedAt;
    if (group.every(row => agrees(roomOf(row)))) accepted.push(...group);
  }
  return accepted;
}

export function operatorCutoff(reference, at) {
  return reference ? Math.min(reference.startedAt - 1, at) : at;
}

// 离线归纳可以传入一份带操作的历史场次来选择主播。
export function operatorReference(reference, personalOnly) {
  return reference?.status === 'END' && Array.isArray(reference.episodes) && personalOnly === undefined ? null : reference;
}

function matchesReference(room, reference) {
  if (tenant === 'orgbravo') return !reference.orderAnalysis;
  const a = reference.orderAnalysis;
  if (a?.source !== 'ad' || a.scope !== 'room' || a.targetCostFen !== room.orderAnalysis.targetCostFen ||
      a.targetCount !== room.orderAnalysis.targetCount) return false;
  return room.anchorId !== reference.anchorId || room.awemeId !== reference.awemeId ||
    room.accountIds?.toSorted().join() === reference.accountIds?.toSorted().join();
}

function visibleEpisode(episode, room, cutoff) {
  if (!experienceTime(episode?.at) || !experienceTime(episode.until) || episode.at >= episode.until ||
      episode.company !== undefined && episode.company !== tenant ||
      episode.roomId !== undefined && episode.roomId !== room.roomId ||
      episode.at < room.startedAt || episode.until > room.endedAt) return false;
  return [episode.availableAt, episode.evidenceAt, episode.recheckedAt, episode.reason?.updatedAt]
    .every(time => time == null || experienceTime(time) && time <= cutoff);
}

export function operatorHistory(sessions, at, reference) {
  if (!reference) {
    return consistentRooms(sessions.filter(room => room.episodes?.length && visibleEvidence(room, at)), room => room);
  }
  if (!experienceTime(reference.startedAt) || reference.company !== undefined && reference.company !== tenant) return [];
  const cutoff = operatorCutoff(reference, at);
  const visible = sessions.filter(room => room.roomId !== reference.roomId &&
    room.endedAt >= reference.startedAt - staleMs && visibleEvidence(room, cutoff) &&
    room.mature !== false && completeEvidence(room) && Array.isArray(room.episodes));
  const rows = consistentRooms(visible, room => room);
  return rows.filter(room => matchesReference(room, reference)).map(room => {
    const episodes = room.episodes.filter(episode => visibleEpisode(episode, room, cutoff));
    let availableAt = Math.max(room.availableAt ?? 0, room.evidenceAt ?? 0, room.observedAt ?? 0,
      room.ordersAt ?? 0, room.recheckedAt ?? 0);
    for (const episode of episodes) {
      availableAt = Math.max(availableAt, episode.availableAt ?? 0, episode.evidenceAt ?? 0,
        episode.recheckedAt ?? 0, episode.reason?.updatedAt ?? 0);
    }
    return {...room, availableAt, episodes};
  });
}

function independentDays(rows) {
  const days = new Map();
  for (const row of rows) {
    const {anchorId, day, room} = row;
    const key = JSON.stringify([anchorId, day]);
    const unit = days.get(key) ?? {anchorId, rows: [], endedAt: 0};
    unit.rows.push(row);
    unit.endedAt = Math.max(unit.endedAt, room.endedAt);
    days.set(key, unit);
  }
  return [...days.values()].sort((a, b) => b.endedAt - a.endedAt || a.anchorId.localeCompare(b.anchorId));
}

function reversedGroup(votes, field, direction) {
  const counts = new Map();
  for (const {rows} of votes) {
    const delta = rows[0].outcome === direction ? 1 : -1;
    for (const key of new Set(rows.map(row => row[field]))) counts.set(key, (counts.get(key) ?? 0) + delta);
  }
  return [...counts.values()].some(n => n < 0);
}

function contrast(votes) {
  const actions = {bidUp: '提价', bidDown: '降价', rateUp: '上调溢价', rateDown: '下调溢价',
    budgetUp: '加预算', budgetDown: '减预算', enable: '开启', pause: '暂停'};
  function path(sign) {
    const sample = votes.find(v => v.rows[0].outcome === sign)?.rows[0];
    if (!sample?.path?.length) return;
    const labels = sample.path.map(step => step.split('+').map(token => actions[token]).join('并'));
    return labels.length <= 6 ? labels.join('→') : [...labels.slice(0, 3), '…', ...labels.slice(-2)].join('→');
  }
  const good = path('support'), bad = path('against');
  if (good && bad && good !== bad) return '改善路径' + good + '，走弱路径' + bad + '。';
}

function assess(rows, team) {
  const days = independentDays(rows);
  const votes = days.filter(unit => distinct(unit.rows, 'outcome') === 1);
  const independent = votes.length, conflicts = days.length - independent;
  const support = votes.filter(v => v.rows[0].outcome === 'support').length;
  const against = independent - support, anchors = distinct(votes, 'anchorId');
  const valid = votes.flatMap(v => v.rows);
  const paths = distinct(valid, 'rule');
  const noConversion = valid.every(({window: {after}}) => after.spendFen > 0 && (after.orders ?? after.payments) === 0);
  const stats = {independent, support, against, conflicts, anchors, paths, reversed: false, direction: null, level: 'none'};
  if (independent < 2 || team && anchors < 2) return stats;
  const direction = support > against ? 'support' : 'against';
  const reversed = support !== against && (votes.slice(0, 2).every(v => v.rows[0].outcome !== direction) ||
    reversedGroup(votes, team ? 'anchorId' : 'binding', direction) || reversedGroup(votes, 'rule', direction));
  if (reversed || days[0] !== votes[0] || Math.max(support, against) * 10 < days.length * 7) {
    const paths = contrast(votes);
    return {...stats, level: 'disputed', reversed, ...(paths && {contrast: paths})};
  }
  return {...stats, direction, level: independent === 2 ? 'early' : 'strong', noConversion};
}

function describe(label, stats, included, metric) {
  const {independent, support, against, conflicts, level, direction, reversed, noConversion} = stats;
  const counts = label + independent + '场' + included + '，改善' + support + '场、走弱' + against + '场' +
    (conflicts ? '，另有' + conflicts + '次同一主播同日结果冲突' : '') + '。';
  if (reversed) return counts + '存在反向结果，需分开复查。';
  if (level === 'disputed') return counts + '结果有分歧，暂不判断方向。';
  if (direction === 'support') return counts + (level === 'early' ? '仅有同向线索' : '改善证据较强') + '，仍需验证。';
  const detail = noConversion && metric ? '末笔后主窗口均有消耗但无' + metric + '，' : '';
  return counts + (level === 'early' ? '早期警示，' : '走弱证据较强，') + detail + '优先复查。';
}

function summary(focus, personal, team, chosen) {
  const own = personal && personal.level !== 'none', shared = team.level !== 'none';
  if (!own && !shared) return '';
  const metric = tenant === 'orgalpha' ? '广告归因付费' : '实单';
  const status = {priced: '已有', zero: '有消耗无', idle: '无消耗无'}[focus.state];
  const scene = stages[focus.episode.stage] + status + metric + '时' + strategies[focus.episode.strategy];
  const paths = (shared ? team : personal).paths;
  const title = scene + (paths > 1 ? '，涉及' + paths + '种操作路径。' : '。');
  const self = own ? describe('本主播', personal, '', shared && team.noConversion ? '' : metric) : '';
  const included = personal?.independent && !team.conflicts ? '（含本主播' + personal.independent + '场）' : '';
  const group = shared ? describe('团队' + team.anchors + '位主播共', team, included, metric) : '';
  const main = chosen === team ? group : self;
  return [title + self + group, scene + '。' + self + group, self + group, main].find(text => text.length <= 125) ?? '';
}

function preferred(personal, team) {
  if (team.direction === 'against') return team;
  if (personal?.direction === 'against') return personal;
  if (team.level === 'disputed') return team;
  if (personal && personal.level !== 'none') return personal;
  if (team.level !== 'none') return team;
}

function marker({episode, state}, stats) {
  if (!stats) return '';
  const {direction, level, independent, support, against, anchors} = stats;
  const label = level === 'disputed' ? '存在分歧' : levels[direction][level];
  return ['场景复核', stages[episode.stage], strategies[episode.strategy], states[state], label,
    independent, support, against, anchors].join('｜');
}

export function indexDecisionEvidence(samples, at, personalOnly) {
  const keys = new Map();
  for (const row of samples) {
    const key = sceneKey(row, at);
    if (key) keys.set(row, key);
  }
  const scenes = new Map();
  for (const [key, rows] of Map.groupBy(consistentRooms(keys.keys(), row => row.room), row => keys.get(row))) {
    const votes = rows.filter(rated);
    const personal = new Map();
    for (const [person, group] of Map.groupBy(votes, row => row.person)) personal.set(person, assess(group, false));
    scenes.set(key, {personal, team: personalOnly ? null : assess(votes, true)});
  }
  return (focus, scope) => {
    const scene = ['personal', 'team'].includes(scope) ? scenes.get(sceneKey(focus, at)) : null;
    const personal = scope === 'personal' ? scene?.personal.get(focus.person) ?? assess([], false) : null;
    const team = scene?.team ?? assess([], true);
    const chosen = preferred(personal, team);
    return {text: summary(focus, personal, team, chosen), marker: marker(focus, chosen), ...(chosen?.contrast && {contrast: chosen.contrast}), personal, team};
  };
}

export function decisionEvidence(samples, focus, scope, at) {
  return indexDecisionEvidence(samples, at, false)(focus, scope);
}
