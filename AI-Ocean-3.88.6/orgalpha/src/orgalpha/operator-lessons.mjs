import {validAdRoom} from './operator-window-ad.mjs';
import {operatorHistory, operatorReference} from './decision-evidence.mjs';
import {decisionSignal, pauseTouchesClosing} from './decision-grade.mjs';
import {createHash} from 'node:crypto';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {staleMs} from './learning-policy.mjs';
import {knownOperatorChange, operatorKind, rateOperatorVotes} from './operator-reader.mjs';
import {earlierComparison, operatorClosing, operatorCriterion, operatorFinding, operatorRecheck,
  operatorSignal, operatorState, operatorTrends} from './operator-strategies.mjs';

export {operatorKind};

const minute = 60_000;
const stages = {opening: '开场', steady: '中段', late: '尾段'};
const editions = {marketing: '标准版单元', marketingProject: '营销项目', standard: '智擎项目', task: '定向溢价任务', project: '版别待核项目'};
const kinds = {bidUp: '提价', bidDown: '降价', budgetUp: '加预算', budgetDown: '减预算',
  rateUp: '上调溢价', rateDown: '下调溢价', pause: '暂停', enable: '开启'};
const states = {idle: '操作前无消耗无广告归因付费', zero: '操作前有消耗但无归因付费', priced: '操作前有消耗有广告归因付费',
  unpriced: '操作前有广告归因付费无同期消耗', missing: '操作前缺读数'};
const modes = {scale: '放量观察', control: '耗速与广告归因付费观察', closing: '收尾观察', ambiguous: '暂停原因待核', mixed: '组合观察', managed: '托管观察'};
const bands = {small: '调幅不超过 10%', medium: '调幅超过 10% 且不超过 30%', large: '调幅超过 30%', linked: '联动溢价'};
const reasons = {partial: '窗口不足', missing: '前后读数缺失', interference: '同期干扰', corrected: '数据订正',
  uncertain: '依据不足'};
const identity = room => JSON.stringify([room.anchorId, room.awemeId]);
const size = (rows, key) => new Set(rows.map(row => row[key])).size;
const duration = part => part.through - part.from;
const priced = part => part.spendFen > 0 && part.payments > 0;
const compare = (a, b, x, y) => BigInt(x(b)) * BigInt(y(a)) - BigInt(x(a)) * BigInt(y(b));
const payments = part => part.payments;
const stepKind = change => operatorKind({changes: [change]});
const linkedRate = change => change.rateAfter > change.rateBefore ? 'rateUp' : 'rateDown';
const targetOf = changes => size(changes, 'edition') === 1 ? editions[changes[0].edition] : '多版别';
const changesOf = rows => rows.flatMap(row => row.episode.changes);
const hourly = part => decimal(BigInt(part.spendFen) * 3600000n, duration(part));
const delta = change => Math.abs(change.previous - change.next);
const amount = change => change.previous;
const percent = change => decimal(BigInt(delta(change)) * 10000n, change.previous) + '%';

function decimal(value, divisor) {
  const n = BigInt(value), d = BigInt(divisor);
  const rounded = (n + d / 2n) / d;
  if (n && !rounded) return '不足 0.01';
  return `${rounded / 100n}.${String(rounded % 100n).padStart(2, '0')}`;
}

function actionText(change) {
  const {action, previous, next, edition} = change;
  const name = editions[edition] + kinds[stepKind(change)];
  if (action === 'enable' || action === 'pause') return name;
  if (action === 'adjust') return `${name} ${delta(change)} 个百分点（${previous}% → ${next}%）`;
  const linked = change.compound ? `，溢价 ${change.rateBefore}% → ${change.rateAfter}%` : '';
  return `${name} ${percent(change)}（${decimal(previous, 1)} → ${decimal(next, 1)} 元${linked}）`;
}

function amountBand(changes) {
  const [{action, compound, previous}] = changes;
  if (changes.length !== 1 || !['bid', 'budget'].includes(action)) return null;
  if (compound) return 'linked';
  const scaled = BigInt(delta(changes[0])) * 10n;
  return scaled <= BigInt(previous) ? 'small' : scaled <= 3n * BigInt(previous) ? 'medium' : 'large';
}

function directions(changes) {
  const steps = new Set(), links = new Set();
  for (const change of changes) {
    const step = stepKind(change);
    steps.add(step);
    if (!change.compound) continue;
    const rate = linkedRate(change);
    steps.add(rate);
    links.add(step + '/' + rate);
  }
  return {steps: Object.keys(kinds).filter(key => steps.has(key)), links: [...links].sort()};
}

function jointOf(steps) {
  if (steps.length !== 2) return;
  if (steps.includes('bidUp') && steps.includes('budgetUp')) return 'up';
  if (steps.includes('bidDown') && steps.includes('budgetDown')) return 'down';
}

function modeOf(room, episode, kind, managed, jointDirection) {
  if (operatorClosing(room, episode)) return 'closing';
  if (episode.ambiguousPause === true) return 'ambiguous';
  if (managed) return 'managed';
  if (jointDirection) return jointDirection === 'up' ? 'scale' : 'control';
  if (kind === 'mixed') return 'mixed';
  return kind === 'enable' || kind.endsWith('Up') ? 'scale' : 'control';
}

function comparable({quality, complete, changes, ownerEvidence}, window) {
  return quality === 'comparable' && complete === true && ownerEvidence === undefined &&
    window?.status === 'ready' && window.minutes >= 10 &&
    !!window.before && !!window.after && changes.every(change => knownOperatorChange(change) &&
      (!change.compound || (change.next > change.previous) === (change.rateAfter > change.rateBefore)));
}

function outcome(episode, window, mode) {
  if (!['scale', 'control'].includes(mode) || !comparable(episode, window)) return 'observed';
  const signal = operatorSignal(mode, window);
  if (window.minutes === episode.primary && decisionSignal(mode, episode.windows, episode.primary) !== signal) return 'observed';
  return signal === 'favorable' ? 'support' : signal === 'adverse' ? 'against' : 'observed';
}

function sample(room, episode, day) {
  const {id, stage, at, changes, windows, primary} = episode;
  const managed = changes.some(row => row.source === 'managed');
  const kind = operatorKind(episode), {steps, links} = directions(changes);
  const jointDirection = jointOf(steps), mode = modeOf(room, episode, kind, managed, jointDirection);
  const window = windows.find(row => row.minutes === primary);
  const state = operatorState(window?.before);
  const band = amountBand(changes);
  const rule = JSON.stringify([room.orderAnalysis.targetCostFen, room.orderAnalysis.targetCount, stage, mode, managed, state, kind, steps, links]);
  return {room, episode, rule, kind, stage, mode, managed, state, steps, linked: links.length > 0, jointDirection,
    band, window, at, day, anchorId: room.anchorId,
    person: identity(room), binding: room.binding, unit: room.anchorId + '/' + day,
    evidence: {roomId: room.roomId, episodeId: id, at,
      outcome: pauseTouchesClosing(room, changes, window) ? 'observed' : outcome(episode, window, mode)}};
}

function dailyVotes(rows) {
  return [...Map.groupBy(rows, row => row.unit).values()].map(group => ({
    day: group[0].day, endedAt: group[0].room.endedAt, support: group.every(row => row.evidence.outcome === 'support'),
  }));
}

function rating(rows, rated, scope, at) {
  const votes = dailyVotes(rated);
  const n = votes.length;
  const segments = Map.groupBy(rated, row => scope === 'personal' ? row.binding : row.anchorId);
  const reversed = [...segments.values()].filter(group => {
    const part = segments.size === 1 ? votes : dailyVotes(group);
    return part.filter(row => row.support).length * 2 < part.length;
  }).length;
  const stale = n > 0 && at - votes[0].endedAt > staleMs;
  const eligible = !stale && !reversed && (scope === 'personal' || segments.size > 1);
  const {support, against, tier, recentMisses} = rateOperatorVotes(votes, eligible,
    rated.some(row => row.evidence.outcome === 'support'));
  return {support, against, tier, observed: rows.length - rated.length, reversed, stale, recentMisses,
    repeated: rated.length > n, oneAnchor: scope === 'team' && segments.size === 1};
}

function examples(rows, rated) {
  const selected = new Set([rows[0]]);
  for (const group of Map.groupBy(rows, row => row.evidence.outcome).values()) selected.add(group[0]);
  for (const group of Map.groupBy(rated, row => row.anchorId).values()) {
    if (selected.size >= 8) break;
    selected.add(group[0]);
  }
  if (selected.size < 8) {
    const other = rows.find(row => row.anchorId !== rows[0].anchorId);
    if (other) selected.add(other);
  }
  for (const row of rows) {
    if (selected.size >= 8) break;
    selected.add(row);
  }
  return rows.filter(row => selected.has(row)).map(row => row.evidence);
}

function titleOf(rows, changes) {
  const {stage, state, mode, managed, steps, band} = rows[0];
  const name = steps.map(key => kinds[key]).join('、');
  const n = rows[0].episode.changes.length;
  let label = '';
  if (rows.every(row => row.episode.changes.length === n)) {
    label = n > 1 ? `${n} 笔组合` : band && size(rows, 'band') === 1 ? '单笔，' + bands[band] : '单笔';
  }
  let category = modes[mode];
  if (mode === 'closing' && managed) category = '托管收尾观察';
  if (mode === 'control' && state !== 'priced') category = '耗速观察';
  return `${stages[stage]} · ${states[state]} · ${targetOf(changes)}${name}${label ? '（' + label + '）' : ''} · ${category}`;
}

function adjustmentRange(step, changes) {
  const rate = step === 'rateUp' || step === 'rateDown';
  const points = item => item.compound ? Math.abs(item.rateAfter - item.rateBefore) : delta(item);
  const difference = rate ? (a, b) => points(b) - points(a) : (a, b) => compare(a, b, delta, amount);
  let min = changes[0], max = min;
  for (const change of changes) {
    if (difference(min, change) < 0) min = change;
    if (difference(max, change) > 0) max = change;
  }
  const format = rate ? points : percent;
  const from = format(min), to = format(max);
  return (from === to ? String(from) : `${from} 至 ${to}`) + (rate ? ' 个百分点' : '');
}

function variations(rows, changes) {
  const sizes = [...new Set(rows.map(row => row.episode.changes.length))].sort((a, b) => a - b);
  const counts = sizes.length <= 6 ? sizes.join('、') : `${sizes[0]} 至 ${sizes.at(-1)}`;
  const parts = [`每组 ${counts} 笔`];
  for (const [key, items] of Map.groupBy(changes, change => change.edition)) parts.push(`${editions[key]} ${items.length} 笔`);
  const groups = new Map(rows[0].steps.map(key => [key, []]));
  for (const change of changes) {
    groups.get(stepKind(change)).push(change);
    if (change.compound) groups.get(linkedRate(change)).push(change);
  }
  for (const step of rows[0].steps) {
    if (step === 'pause' || step === 'enable') continue;
    parts.push(`${kinds[step]}逐笔调幅 ${adjustmentRange(step, groups.get(step))}`);
  }
  return parts.join('，') + '。';
}

function observation({window, episode, room, evidence, kind}) {
  const {changes, at} = episode;
  let actions;
  if (changes.length > 1 && ['enable', 'pause'].includes(kind)) {
    actions = `${targetOf(changes)}${kinds[kind]} ${changes.length} 笔`;
  } else if (changes.length > 3) {
    actions = `共 ${changes.length} 笔，首笔${actionText(changes[0])}，末笔${actionText(changes.at(-1))}`;
  } else actions = changes.map(actionText).join('、');
  const label = evidence.outcome === 'observed' ? '最近一组' :
    evidence.outcome === 'against' ? '最近可比的一组反例' : '最近可比的一组正例';
  const text = `${label}在开播后第 ${Math.floor((at - room.startedAt) / minute)} 分钟，${actions}。`;
  const {before, after} = window ?? {};
  const cost = part => priced(part) ? decimal(part.spendFen, part.payments) + ' 元/次' : '无法核算';
  const pace = part => decimal(BigInt(part.payments) * 360000000n, duration(part));
  const minutes = part => decimal(BigInt(duration(part)) * 100n, minute).replace(/\.00$/u, '');
  if (!before || !after) {
    const part = before ?? after;
    if (!part) return text + '前后均缺同期读数。';
    return text + `仅有操作${before ? '前' : '后'} ${minutes(part)} 分钟读数，消耗 ${decimal(part.spendFen, 1)} 元，广告归因付费 ${part.payments} 次。`;
  }
  const pair = format => `${format(before)} → ${format(after)}`;
  const span = duration(before) === duration(after) ? `前后各 ${minutes(before)} 分钟` :
    `前段 ${minutes(before)} 分钟，后段 ${minutes(after)} 分钟`;
  const costs = priced(before) || priced(after) ? `，每次付费成本 ${pair(cost)}` : '';
  const paces = before.payments || after.payments ? `，每小时广告归因付费 ${pair(pace)} 次` : '';
  return text + span + `，消耗 ${pair(part => decimal(part.spendFen, 1))} 元，` +
    `广告归因付费 ${pair(payments)} 次${costs}，每小时消耗 ${pair(hourly)} 元${paces}。`;
}

function tally(labels) {
  return [...Map.groupBy(labels, label => label)].map(([name, group]) => `${name} ${group.length} 组`).join('，');
}

function limits(rows) {
  const labels = [];
  for (const {window, episode} of rows) {
    if (episode.ownerEvidence === 'historical') labels.push('仅有其他时段快照，当场对象归属待核');
    else if (window?.status !== 'ready') labels.push(reasons[window?.status] ?? reasons.missing);
    else if (window.minutes < 10) labels.push('仅有短窗');
    else if (!comparable(episode, window)) labels.push(reasons.uncertain);
  }
  return labels.length ? `（${tally(labels)}）` : '';
}

function findings(rows) {
  const labels = [];
  for (const {window, kind, mode, evidence, episode} of rows) {
    const {before, after, minutes} = window;
    const {burn, pace, cost} = operatorTrends(window);
    labels.push(burn < 0n ? '耗速下降' : burn > 0n ? '耗速上升' : '耗速持平');
    if (!before.payments) labels.push(after.payments ? '后段出现广告归因付费' : '前后均未见广告归因付费');
    else labels.push(pace > 0n ? '归因付费速度加快' : pace < 0n ? '归因付费速度放慢' : '归因付费速度持平');
    if (before.payments && after.spendFen && !after.payments) labels.push('后段有消耗无归因付费');
    if (!after.spendFen) labels.push(kind === 'pause' ? '暂停后零消耗' : '后段零消耗');
    if (cost !== null) {
      labels.push(cost < 0n ? '每次付费成本下降' : cost > 0n ? '每次付费成本上升' : '每次付费成本持平');
    }
    if (burn < 0n && pace < 0n && mode === 'control' && after.spendFen) labels.push('需复查减量风险');
    if (episode.corrected) labels.push('其他窗口受订正影响');
    if (evidence.outcome === 'observed' && ['scale', 'control'].includes(mode)) {
      const initial = decisionSignal(mode, [window], minutes);
      if (initial !== 'neutral' && initial !== decisionSignal(mode, episode.windows, minutes)) {
        labels.push('更长窗口的结果与主窗口不一致');
      } else if (operatorSignal(mode, window) !== 'neutral') {
        labels.push('小幅波动或证据不足，仅观察');
      }
    }
  }
  return labels.length ? tally(labels) + '。' : '';
}

function summaryOf(rows, rated, changes, {support, against, observed}) {
  const first = rows[0];
  const unrated = rows.filter(row => row.evidence.outcome === 'observed');
  let summary = '';
  if (first.linked) summary += '出价和溢价同步变动，无法单独评价调价。';
  if (first.kind === 'mixed') summary += '只核对组合前后的整场读数，无法分摊每笔操作的贡献。';
  summary += operatorCriterion(first.mode, first.state) + `共 ${rows.length} 组 ${changes.length} 笔，`;
  if (rated.length) summary += `去重后 ${support} 份支持、${against} 份反例`;
  if (observed) summary += (rated.length ? `，另有 ${observed} 组仅观察` : '仅观察') + limits(unrated);
  summary += '。';
  if (rows.length > 1 || changes.length > 3) {
    if (rated.length) summary += `可比 ${rated.length} 组，涉及 ${size(rated, 'anchorId')} 位主播，`;
    summary += rated.length && observed ? variations(rated, changesOf(rated)) : variations(rows, changes);
  }
  const measured = rated.length ? rated : rows.filter(row => comparable(row.episode, row.window));
  if (!rated.length && measured.length && measured.length < rows.length) summary += `其中 ${measured.length} 组有完整主窗口，`;
  summary += findings(measured);
  const cases = [rated.find(row => row.evidence.outcome === 'against'),
    rated.find(row => row.evidence.outcome === 'support')].filter(Boolean);
  if (!cases.length) cases.push(first);
  const details = cases.map(row => observation(row) +
    (row.evidence.outcome === 'observed' || rated.length === 1 ? '' : operatorFinding(row.window)));
  if (rated.length <= 3) {
    for (const row of rated) if (!cases.includes(row)) details.push(observation(row));
  }
  for (const row of cases) {
    if (!row.episode.baseline || row.evidence.outcome === 'observed') continue;
    details.push((row.evidence.outcome === 'against' ? '反例对照，' : '正例对照，') + earlierComparison(row.episode));
  }
  if (rated.length && observed) {
    const recorded = unrated.filter(row => comparable(row.episode, row.window));
    details.push('仅观察的记录中，' + variations(unrated, changesOf(unrated)) + findings(recorded));
    for (const row of recorded.slice(0, 2)) details.push(observation(row));
  }
  for (const detail of details) if (summary.length + detail.length <= 1024) summary += detail;
  return summary;
}

function caution(rows, scope, stats, reference) {
  const notes = ['每位主播每个北京时间开播日最多一票，每组只计主窗口。'];
  if (stats.observed) notes.push('仅观察的组不计票。');
  if (stats.repeated) notes.push('同日结果不一致时合计一份反例。');
  if (stats.reversed && stats.support) notes.push(`有 ${stats.reversed} ${scope === 'team' ? '位主播' : '个户组'}反例较多，需分别核对。`);
  if (stats.oneAnchor) notes.push('可计票的样本仅来自一位主播。');
  if (stats.recentMisses) notes.push('最近两份独立记录均为反例。');
  if (stats.stale) notes.push('最近 60 天缺少新的可比记录。');
  if (scope === 'personal' && size(rows, 'binding') > 1) notes.push('各组均在原完整户组内对照，户组间条件可能不同。');
  if (scope === 'personal' && reference && rows.some(row => row.binding !== reference.binding)) notes.push('部分历史户组与本场不一致。');
  notes.push('前后读数按完整户组核对，广告归因付费可能迟报。不能据此推断投手意图、单个广告贡献或因果关系。');
  return notes.join('');
}

function lesson(rows, scope, reference, at) {
  const first = rows[0], personal = scope === 'personal';
  const {kind, stage, rule, person, jointDirection} = first;
  const changes = changesOf(rows);
  const id = createHash('sha256').update(JSON.stringify(['orgalpha', 'ad', 'room', 'operator-v1', scope, personal ? person : null, rule])).digest('hex');
  const rated = rows.filter(row => row.evidence.outcome !== 'observed');
  const stats = rating(rows, rated, scope, at);
  const {support, against, observed, tier} = stats;
  const actions = changes.length, title = titleOf(rows, changes), summary = summaryOf(rows, rated, changes, stats);
  return {id, anchorName: personal ? first.room.anchorName || '未命名主播' : '团队', scope, kind, stage, tier, title, summary,
    nextCheck: operatorRecheck(first.mode, first.state, changes), caution: caution(rows, scope, stats, reference), episodes: rows.length, actions,
    support, against, observed, days: size(rows, 'day'), anchors: size(rows, 'anchorId'), lastAt: first.at,
    evidence: examples(rows, rated), ...(jointDirection && {jointDirection})};
}

export function buildOperatorLessons({sessions, reference, at, personalOnly}) {
  if (reference?.company !== undefined && reference.company !== 'orgalpha') return [];
  const live = operatorReference(reference, personalOnly);
  const ratedAt = live ? live.startedAt : at;
  const rows = [], seen = new Set();
  for (const room of operatorHistory(sessions, at, live)) {
    if (personalOnly && reference && identity(room) !== identity(reference)) continue;
    if (!validAdRoom(room, at)) continue;
    if (reference && (reference.orderAnalysis?.source !== 'ad' || reference.orderAnalysis.scope !== 'room' ||
        reference.orderAnalysis.targetCostFen !== room.orderAnalysis.targetCostFen ||
        reference.orderAnalysis.targetCount !== room.orderAnalysis.targetCount)) continue;
    const day = beijingDay(room.startedAt);
    for (const episode of room.episodes) {
      if (seen.has(episode.id) || reference && (operatorClosing(room, episode) || episode.ambiguousPause === true)) continue;
      seen.add(episode.id);
      rows.push(sample(room, episode, day));
    }
  }
  rows.sort((a, b) => b.at - a.at || a.episode.id.localeCompare(b.episode.id));
  const cards = [];
  for (const matches of Map.groupBy(rows, row => row.rule).values()) {
    for (const [person, group] of Map.groupBy(matches, row => row.person)) {
      if (!reference || identity(reference) === person) cards.push(lesson(group, 'personal', reference, ratedAt));
    }
    if (!personalOnly && size(matches, 'anchorId') > 1) cards.push(lesson(matches, 'team', reference, ratedAt));
  }
  return cards.sort((a, b) => b.lastAt - a.lastAt || a.id.localeCompare(b.id));
}
