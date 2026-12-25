import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {experienceVotes} from './experience-reader.mjs';
import {validReviewRecheck} from './experience-validation.mjs';
import {learningOpening, staleMs} from './learning-policy.mjs';
import {handle, label} from './ocean-data.mjs';
import {isAccountId, isAccountList} from './server-config.mjs';

const minute = 60_000;
const hour = 60 * minute;
const stages = {opening: [0, 30], steady: [30, 120], late: [120, Infinity]};
const periods = {night: '0 至 6 时', morning: '6 至 12 时', afternoon: '12 至 18 时', evening: '18 至 24 时'};
const editions = {standard: '智擎项目', marketing: '标准版单元', marketingProject: '营销项目', task: '定向溢价任务'};
const actions = {enable: '开启', pause: '暂停', adjust: '溢价', bid: '出价', budget: '预算'};
const count = n => Number.isSafeInteger(n) && n >= 0;
const time = n => count(n) && n > 0 && n <= 8_640_000_000_000_000;
const person = row => JSON.stringify([row.anchorId, row.awemeId]);
const group = row => JSON.stringify([row.binding, row.anchorId, row.awemeId, row.accountIds.toSorted()]);
const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const order = (a, b) => a.startedAt - b.startedAt || a.roomId.localeCompare(b.roomId);
const measured = row => count(row?.spendFen) && count(row.orders) && count(row.durationMs) && row.durationMs > 0;
const compare = (a, b, numerator, divisor) =>
  BigInt(b[numerator]) * BigInt(a[divisor]) - BigInt(a[numerator]) * BigInt(b[divisor]);
const cheaper = (a, b) => compare(a, b, 'spendFen', 'orders') < 0n;
const faster = (a, b) => compare(a, b, 'orders', 'durationMs') > 0n;
const minutes = ms => decimal(BigInt(ms) * 100n, minute) + ' 分钟';
const spendRate = row => decimal(BigInt(row.spendFen) * BigInt(hour), row.durationMs);
const pace = row => decimal(BigInt(row.orders) * BigInt(hour) * 100n, row.durationMs);
const price = row => decimal(row.spendFen, row.orders);
const figures = row => `${minutes(row.durationMs)}，消耗 ${decimal(row.spendFen, 1)} 元，实单 ${row.orders} 单`;
const totals = (row, cost) => figures(row) + (cost ? `，每单 ${price(row)} 元` : `，每小时 ${pace(row)} 单`);

function decimal(value, divisor) {
  const n = BigInt(value), d = BigInt(divisor);
  const rounded = (n + d / 2n) / d;
  if (n && !rounded) return '不足 0.01';
  return `${rounded / 100n}.${String(rounded % 100n).padStart(2, '0')}`;
}

function eligible(row, cutoff) {
  const {startedAt, endedAt, observedAt, ordersAt, sessionSpendFen, orderCount, paired} = row;
  if (row.mature !== true || row.complete !== true || row.identified !== true || row.source !== 'archive' ||
      row.status !== 'END' || row.company !== undefined && row.company !== 'orgbravo' || row.demo || row.partial ||
      row.ordersPartial || row.incomplete || row.mixed || row.conflict || row.reportRegressed || row.dataIssue ||
      !isAccountId(row.anchorId) || !isAccountList(row.accountIds) || !row.accountIds.length || !label(row.binding) ||
      ![observedAt, ordersAt].every(time) || observedAt < endedAt || ordersAt < endedAt + 15 * minute ||
      !validReviewRecheck(row) ||
      Math.max(ordersAt, observedAt) > cutoff || !count(sessionSpendFen) || !count(orderCount)) return false;
  return startedAt < endedAt && (paired === undefined || paired?.firstAt === endedAt && paired.through === endedAt &&
    paired.spendFen === sessionSpendFen && paired.orderCount === orderCount && paired.unmatchedSpendFen === 0);
}

function latest(versions) {
  if (versions.length === 1) return versions[0];
  const observedAt = Math.max(...versions.map(row => row.observedAt));
  const ordersAt = Math.max(...versions.map(row => row.ordersAt));
  const current = versions.filter(row => row.observedAt === observedAt && row.ordersAt === ordersAt)
    .map(row => isAccountList(row.accountIds) ? {...row, accountIds: row.accountIds.toSorted()} : row);
  if (current.length && current.every(row => isDeepStrictEqual(current[0], row))) return current[0];
  return {...versions.toSorted(order)[0], complete: false};
}

function timeline(sessions, cutoff, at, reference) {
  const earliest = reference ? Math.min(at, reference.startedAt ?? at) - staleMs : 0;
  const rows = sessions.filter(row => isAccountId(row?.roomId) && row.roomId !== reference?.roomId &&
    handle(row.awemeId) && time(row.startedAt) && time(row.endedAt) && row.startedAt < row.endedAt &&
    row.endedAt <= cutoff);
  const rooms = [];
  for (const versions of Map.groupBy(rows, row => row.roomId).values()) {
    const visible = versions.filter(row => !(row.observedAt > cutoff || row.ordersAt > cutoff ||
      row.recheckedAt > cutoff || row.evidenceAt > at));
    const row = visible.length ? latest(visible) : versions[0];
    const available = visible.length > 0 && row.endedAt >= earliest;
    const valid = available && eligible(row, cutoff);
    const {openingPeriod, weekGroup} = learningOpening(row.startedAt);
    const day = beijingDay(row.startedAt);
    const dayGroup = JSON.stringify([day, openingPeriod, isAccountList(row.accountIds) ? row.accountIds.toSorted() : null]);
    rooms.push({...row, valid, group: valid ? group(row) : null, person: person(row), day, dayGroup, openingPeriod, weekGroup,
      anchorName: label(row.anchorName) ?? '未命名主播', spendFen: row.sessionSpendFen, orders: row.orderCount,
      durationMs: row.endedAt - row.startedAt});
  }
  const timelines = Map.groupBy(rooms.sort(order), row => row.awemeId);
  for (const history of timelines.values()) {
    let previous;
    for (const room of history) {
      if (previous && room.startedAt < previous.endedAt) previous.valid = room.valid = false;
      if (!previous || room.endedAt > previous.endedAt) previous = room;
    }
  }
  return timelines;
}

function sample(room, kind, support, detail, roomIds, firstDay) {
  const {anchorId, anchorName, group, person, day, endedAt} = room;
  return {anchorId, anchorName, group, person, day, firstDay, endedAt, at: endedAt, kind, support, detail, roomIds};
}

function adjacent(a, b, samples) {
  if (!a?.valid || a.group !== b.group || !a.spendFen || !b.spendFen || b.startedAt - a.endedAt > 15 * minute) return;
  const ids = [a.roomId, b.roomId];
  const gap = `间隔 ${minutes(b.startedAt - a.endedAt)}。`;
  const detail = cost => gap + `前场 ${totals(a, cost)}。后场 ${totals(b, cost)}。`;
  if (a.orders && b.orders) samples.push(sample(b, 'adjacentCost', cheaper(a, b), detail(true), ids, a.day));
  samples.push(sample(b, 'adjacentPace', faster(a, b), detail(false), ids, a.day));
  if (!a.orders) samples.push(sample(b, 'recovery', b.orders > 0, detail(false), ids, a.day));
}

function daily(rooms) {
  const sum = field => rooms.reduce((total, row) => total + row[field], 0);
  const totals = {durationMs: sum('durationMs'), orders: sum('orders'), spendFen: sum('spendFen')};
  if (!measured(totals) || !totals.spendFen) return null;
  const last = rooms.at(-1);
  const ids = rooms.map(room => room.roomId);
  const detail = `${last.day} 合计 ${ids.length} 场，${figures(totals)}，每小时 ${spendRate(totals)} 元、${pace(totals)} 单。`;
  return {...totals, last, ids, detail};
}

function spendPace(history, samples) {
  const blocked = new Set(history.filter(room => !room.valid).map(room => room.dayGroup));
  const byPeriod = Map.groupBy(history.filter(room => room.valid),
    room => JSON.stringify([room.group, room.weekGroup, room.openingPeriod]));
  for (const rows of byPeriod.values()) {
    let a;
    for (const rooms of Map.groupBy(rows, row => row.day).values()) {
      const b = blocked.has(rooms[0].dayGroup) ? null : daily(rooms);
      if (a && b && compare(a, b, 'spendFen', 'durationMs') > 0n) {
        const {openingPeriod, weekGroup} = b.last;
        const condition = (weekGroup === 'weekday' ? '周一至周五' : '周末') + ` ${periods[openingPeriod]}开播。`;
        samples.push(sample(b.last, 'spendPace', !faster(a, b), condition + a.detail + b.detail, [...a.ids, ...b.ids], a.last.day));
      }
      a = b;
    }
  }
}

function stageCosts(room, samples) {
  const parts = room.hypothesis?.stages;
  if (room.corrected !== false || room.receiptCorrected || !Array.isArray(parts) || parts.length < 2) return;
  const indexed = new Map();
  let spend = 0, orders = 0;
  for (const part of parts) {
    if (!measured(part) || !Object.hasOwn(stages, part.stage) || indexed.has(part.stage)) return;
    const [left, right] = stages[part.stage];
    const span = Math.min(right * minute, room.durationMs) - left * minute;
    const margin = (left ? 2 * minute : 0) + (right * minute < room.durationMs ? 2 * minute : 0);
    if (part.durationMs > span || part.durationMs < span - margin) return;
    spend += part.spendFen;
    orders += part.orders;
    indexed.set(part.stage, part);
  }
  if (spend > room.spendFen || orders > room.orders) return;
  for (const [kind, from, to, first, last] of [['openingCost', 'opening', 'steady', '开场', '中段'],
    ['lateCost', 'steady', 'late', '中段', '尾段']]) {
    const a = indexed.get(from), b = indexed.get(to);
    if (!a?.spendFen || !b?.spendFen || !a.orders || !b.orders) continue;
    samples.push(sample(room, kind, cheaper(a, b), `${first} ${totals(a, true)}。${last} ${totals(b, true)}。`, [room.roomId], room.day));
  }
}

function actionName({action, direction, edition}) {
  const change = action === 'enable' || action === 'pause' ? '' : direction === 'increase' ? '上调' : '下调';
  return change ? editions[edition] + actions[action] + change : actions[action] + editions[edition];
}

const containsPause = row => row.action === 'pause' || row.changes?.some(change => change.action === 'pause');
const markedClosing = row => row.closing === true || row.reason?.code === 'closing' || row.strategy === 'closing';

export function isClosingAction(room, row, after) {
  if (markedClosing(row)) return true;
  if (!row.changes && room.episodes?.some(episode => markedClosing(episode) && episode.changes.some(change =>
    change.at === row.at && change.action === row.action && change.edition === row.edition && change.source === row.source))) return true;
  if (!containsPause(row)) return false;
  const closingAt = room.endedAt - 10 * minute;
  const lastAt = row.changes?.at(-1)?.at ?? row.at;
  if (lastAt >= closingAt) return true;
  if (!after) return false;
  if (after.through !== undefined) return !time(after.through) || after.through > closingAt;
  // 旧缓存未记录后窗起点，按操作核实和首个同期读数允许的最大延迟核对。
  const verification = row.source === 'platform' ? 1000 : 2 * minute + 1;
  return lastAt + verification + 2 * minute + after.durationMs > closingAt;
}

function exclusion(room, row, window) {
  if (isClosingAction(room, row, window?.after)) return 'closing';
  if (row.ambiguousPause || !row.changes && room.episodes?.some(episode => episode.ambiguousPause &&
      episode.changes.some(change => change.at === row.at && change.action === row.action &&
        change.edition === row.edition && change.source === row.source))) return 'spend';
  if (containsPause(row) && (!window?.before?.spendFen || !window?.after?.spendFen)) return 'spend';
  return null;
}

export function comparableAction(room, row, window) {
  return exclusion(room, row, window) === null;
}

export function reviewActions(room, rows, sample) {
  const groups = Map.groupBy(rows, row => exclusion(room, row, sample(row)));
  const candidates = groups.get(null) ?? [];
  let note = '';
  if (groups.has('closing')) note += '操作或对照时段涉及下播收尾，仅作记录，不评价效果。';
  if (groups.has('spend')) note += '暂停前后缺少可比较的消耗，仅作记录。';
  if (candidates.some(containsPause)) note += '仅凭暂停记录不能确定操作原因或效果。';
  return {candidates, note};
}

function validActionWindow(row, room) {
  const {before, after, minutes, source, action, direction, edition, at} = row;
  const duration = minutes * minute;
  return time(at) && ['manual', 'platform'].includes(source) && [10, 20, 30].includes(minutes) &&
    Object.hasOwn(actions, action) && Object.hasOwn(editions, edition) && (edition !== 'marketingProject' || source === 'platform') &&
    ['increase', 'decrease'].includes(direction) &&
    (action !== 'enable' || direction === 'increase') && (action !== 'pause' || direction === 'decrease') &&
    (action !== 'adjust' || edition === 'task') && [before, after].every(part => measured(part) &&
      part.durationMs >= duration && part.durationMs <= duration + 2 * minute) &&
    at - before.durationMs >= room.startedAt && at + after.durationMs <= room.endedAt && after.spendFen > 0 &&
    before.spendFen + after.spendFen <= room.spendFen && before.orders + after.orders <= room.orders;
}

function operation(room, samples) {
  if (!Array.isArray(room.actions) || room.receiptCorrected || room.corrected && room.receiptCorrected !== false) return;
  for (const same of Map.groupBy(room.actions, row => JSON.stringify([row?.at, row?.minutes])).values()) {
    const [row] = same;
    if (!row || !validActionWindow(row, room) || !comparableAction(room, row, row) ||
        !same.every(item => isDeepStrictEqual(row, item))) continue;
    const {at, action, direction, edition, minutes: span, before: a, after: b} = row;
    const name = (row.source === 'manual' ? '人工回执' : '平台日志') + `记录开播后 ${minutes(at - room.startedAt)}${actionName(row)}。`;
    const entry = (kind, support, cost) => {
      const detail = name + `操作前 ${totals(a, cost)}。操作后 ${totals(b, cost)}。`;
      return {...sample(room, kind, support, detail, [room.roomId], room.day), at, action, direction, edition, minutes: span};
    };
    if (a.spendFen && a.orders && b.orders) samples.push(entry('actionCost', cheaper(a, b), true));
    samples.push(entry('actionPace', faster(a, b), false));
  }
}

function comparisons(sessions, cutoff, at, reference, kind) {
  const samples = [];
  const restarts = !kind || ['adjacentCost', 'adjacentPace', 'recovery'].includes(kind);
  const stages = !kind || ['openingCost', 'lateCost'].includes(kind);
  const actions = !kind || ['actionCost', 'actionPace'].includes(kind);
  for (const history of timeline(sessions, cutoff, at, reference).values()) {
    for (const [i, room] of history.entries()) {
      if (!room.valid) continue;
      if (restarts) adjacent(history[i - 1], room, samples);
      if (stages) stageCosts(room, samples);
      if (actions) operation(room, samples);
    }
    if (!kind || kind === 'spendPace') spendPace(history, samples);
  }
  return samples;
}

const restartCheck = '如遇自然重开，核对前后两场的时长、商品和活动，再按各自完整消耗与企业乙实单复查。';
const restartCaution = '两场时长、开播时段和流量可能不同，无法把差异归因于重开，不宜据此主动停播。';
const stageCheck = '在开播后第 30、120 分钟及下播时核对同期累计消耗和实单，复查两段每单成本。';
const stageCaution = '只比较边界读数齐全且两段均有消耗和实单的场次。回传延迟可能改变分段结果。';
const descriptions = {
  adjacentCost: ['15 分钟内重开后，每单成本是否下降？', '对', '每单成本下降', restartCheck, restartCaution],
  adjacentPace: ['15 分钟内重开后，每小时实单是否增加？', '对', '每小时实单增加', restartCheck, restartCaution],
  recovery: ['前场有消耗却零单，15 分钟内重开后是否出单？', '对', '重开后有实单',
    '先核实前场零单的回传和归属，如遇自然重开，再核实后场是否有实单。', restartCaution],
  spendPace: ['每小时消耗增加后，出单速度持平或下降了吗？', '次', '每小时实单持平或减少',
    '下次在相同开播时段，合并当日同组各场的实际直播时长、消耗和实单，核对每小时消耗和出单速度。',
    '按北京时间区分工作日与周末和每 6 小时开播时段，同日合并后与上一可比日比较。商品、活动和流量差异仍会影响结果。'],
  openingCost: ['中段每单成本是否低于开场？', '场', '中段每单成本低于开场', stageCheck, stageCaution],
  lateCost: ['尾段每单成本是否低于中段？', '场', '尾段每单成本低于中段', stageCheck, stageCaution],
};

function description(row) {
  if (!row.action) return descriptions[row.kind];
  const claim = row.kind === 'actionCost' ? '每单成本下降' : '每小时实单增加';
  return [`${actionName(row)}前后各约 ${row.minutes} 分钟，${claim}了吗？`, '次', claim,
    `下次出现同类操作时，核对前后各约 ${row.minutes} 分钟的实际时长、消耗和企业乙实单，排除其他操作和直播中断。`,
    '比较完整户组的同期读数。订单回传可能延迟，前后差异不能归因于一次操作或单个广告。'];
}

function assess(rows, scope, at) {
  const units = experienceVotes(rows);
  const n = units.length, support = units.filter(unit => unit.support).length, against = n - support;
  const days = new Set(units.map(unit => unit.day)).size;
  const anchors = new Set(units.map(unit => unit.anchorId)).size;
  const subsets = scope === 'team' ? Map.groupBy(units, row => row.anchorId) :
    Map.groupBy(rows, row => row.group);
  let reversed = 0, positive = 0;
  for (const part of subsets.values()) {
    const items = scope === 'team' ? part : experienceVotes(part);
    const balance = items.filter(row => row.support).length * 2 - items.length;
    if (balance > 0) positive++;
    if (balance < 0) reversed++;
  }
  const mixed = rows.some(row => row.support) && rows.some(row => !row.support);
  const stale = at - rows[0].endedAt > staleMs;
  const recentMisses = n >= 2 && !units[0].support && !units[1].support ? units.slice(0, 2) : [];
  let tier = 'emerging';
  if (n === 1 && !mixed) tier = 'single';
  else if (recentMisses.length || support <= against || reversed && reversed >= positive) tier = 'disputed';
  else if (!stale && n >= 5 && support * 5 >= n * 4 && days >= 2 && !reversed) tier = 'stable';
  else if (!stale && n >= 3 && support * 10 >= n * 7) tier = 'reference';
  return {support, against, days, anchors, tier, reversed, stale, recentMisses};
}

function examples(rows, personal, recentMisses) {
  const selected = new Set([rows[0]]);
  const opposite = rows.find(row => row.support !== rows[0].support);
  if (opposite) selected.add(opposite);
  for (const unit of recentMisses) {
    selected.add(rows.find(row => !row.support && unit.keys.has(row.anchorId + '/' + row.day)));
  }
  for (const row of rows) {
    if (selected.size === 20) break;
    selected.add(row);
  }
  return rows.filter(row => selected.has(row)).map(({roomIds, at, anchorName, support, detail}) =>
    ({roomIds, at, anchorName: personal ? rows[0].anchorName : anchorName, support, detail}));
}

function card(scope, rows, reference, at) {
  const first = rows[0], personal = scope === 'personal';
  const {kind, action, edition, direction, minutes} = first;
  const operation = action ? {action, edition, direction, minutes} : {};
  const {support, against, days, anchors, tier, reversed, stale, recentMisses} = assess(rows, scope, reference?.startedAt ?? at);
  const [title, unit, claim, nextCheck, note] = description(first);
  const hits = rows.filter(row => row.support).length;
  const groups = new Set(rows.map(row => row.group));
  const summary = `同一主播、抖音号及完整户组内共比较 ${rows.length} ${unit}，其中 ${hits} ${unit}${claim}，` +
    `${rows.length - hits} ${unit}未支持。按主播和北京时间开播日去重后，${support} 份支持、${against} 份反例。` +
    (action === 'pause' ? '暂停仅说明广告开关变化，前后差异不能证明暂停有效。' : '');
  const cautions = [];
  if (recentMisses.length) cautions.push('最近两份独立记录均为反例，暂缓引用。');
  if (stale) cautions.push('超过六十天没有新的可比记录，需重新验证。');
  if (personal && groups.size > 1) cautions.push(`涉及 ${groups.size} 个不同绑定户组，每次只在原组内比较。`);
  if (personal && reference && isAccountList(reference.accountIds)) {
    const matched = rows.filter(row => row.group === group(reference)).length;
    if (matched < rows.length) cautions.push(`其中 ${matched} ${unit}与本场完整绑定户组一致，其他户组需另行核对。`);
  }
  if (reversed && hits) cautions.push(`有 ${reversed} ${personal ? '个绑定户组' : '位主播'}的反例多于支持，需分别核对。`);
  if (rows.length > support + against) cautions.push('同一主播涉及相同开播日的比较合并计票，方向不一致时计为反例。');
  cautions.push(note, '仅反映历史关联。');
  const id = digest(['experience-v1', scope, personal ? first.person : null, kind, operation]);
  return {id, scope, anchorName: personal ? first.anchorName : '团队', kind, ...operation, tier, title, summary,
    nextCheck, caution: cautions.join(''), support, against, days, anchors, lastAt: first.at,
    evidence: examples(rows, personal, recentMisses)};
}

export function buildExperiencePatterns({sessions, reference, at, kind, scope}) {
  if (!Array.isArray(sessions) || !time(at)) return [];
  const cutoff = time(reference?.startedAt) ? Math.min(at, reference.startedAt - 1) : at;
  const rows = comparisons(sessions, cutoff, at, reference, kind);
  rows.sort((a, b) => b.at - a.at || a.roomIds.at(-1).localeCompare(b.roomIds.at(-1)));
  const cards = [];
  const rule = row => JSON.stringify([row.kind, row.action, row.edition, row.direction, row.minutes]);
  for (const matches of Map.groupBy(rows, rule).values()) {
    if (kind && matches[0].kind !== kind) continue;
    if (scope !== 'team') for (const [key, personal] of Map.groupBy(matches, row => row.person)) {
      if (!reference || key === person(reference)) cards.push(card('personal', personal, reference, at));
    }
    if (scope !== 'personal' && new Set(matches.map(row => row.anchorId)).size > 1) cards.push(card('team', matches, reference, at));
  }
  return cards.sort((a, b) => b.lastAt - a.lastAt || a.id.localeCompare(b.id));
}
