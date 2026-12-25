import {indexDecisionEvidence, operatorHistory, operatorReference} from './decision-evidence.mjs';
import {decisionSignal, pauseTouchesClosing} from './decision-grade.mjs';
import {createHash} from 'node:crypto';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {experienceVotes} from './experience-reader.mjs';
import {staleMs} from './learning-policy.mjs';
import {knownOperatorChange, operatorKind, operatorPath, rateOperatorVotes} from './operator-reader.mjs';
import {validAdRoom} from './operator-window-ad.mjs';

const minute = 60_000;
const stages = {opening: '开场', steady: '中段', late: '尾段'};
const strategies = {scale: '放量', control: '控耗', switch: '切换', recover: '恢复', rollback: '回调',
  test: '试投', mixed: '综合调整', closing: '收尾', managed: '托管'};
const steps = {bidUp: '提价', bidDown: '降价', budgetUp: '加预算', budgetDown: '减预算',
  rateUp: '上调溢价', rateDown: '下调溢价', pause: '暂停', enable: '开启'};
const editions = {standard: '智擎项目', marketing: '标准版单元', marketingProject: '营销项目', task: '溢价任务', project: '版别待核项目'};
const states = {idle: '无消耗且无广告归因付费', zero: '有消耗且无广告归因付费', priced: '有消耗且有广告归因付费',
  unpriced: '有广告归因付费但无同期消耗', missing: '缺读数'};
const person = room => JSON.stringify([room.anchorId, room.awemeId]);
const distinct = (rows, key) => new Set(rows.map(row => row[key])).size;
const primary = episode => episode.windows.find(w => w.minutes === episode.primary);
const toggle = change => change.action === 'enable' || change.action === 'pause';
const up = change => change.next > change.previous;
const step = change => operatorKind({changes: [change]});
const duration = part => part.through - part.from;
const count = part => part.payments;
const unit = '次', resultName = '广告归因付费次数', paceName = '归因付费速度', costName = '每次付费成本';
const spend = part => part.spendFen;
const comparableCost = part => spend(part) > 0 && count(part) > 0;
const compare = (a, b, x, y) => BigInt(x(b)) * BigInt(y(a)) - BigInt(x(a)) * BigInt(y(b));

export function operatorTrends({before, after}) {
  return {burn: compare(before, after, spend, duration), pace: compare(before, after, count, duration),
    cost: comparableCost(before) && comparableCost(after) ? compare(before, after, spend, count) : null};
}

export function operatorClosing(room, episode) {
  return episode.closing === true || episode.strategy === 'closing' || episode.reason?.code === 'closing' ||
    room.endedAt - episode.changes.at(-1).at <= 10 * minute;
}

function pattern(room, episode) {
  const {changes, objects} = episode;
  if (operatorClosing(room, episode)) return 'closing';
  if (changes.some(change => change.source === 'managed')) return 'managed';
  if (changes.every(up)) return 'scale';
  if (changes.every(change => !up(change))) return 'control';
  const switches = new Map(), previous = new Map();
  let rollback = false;
  for (const [i, change] of changes.entries()) {
    const object = objects[i];
    if (toggle(change)) {
      const path = switches.get(object) ?? [];
      path.push(change);
      switches.set(object, path);
      continue;
    }
    const key = object + '/' + change.action;
    const prior = previous.get(key);
    if (prior && prior.at < change.at && prior.next === change.previous && up(prior) !== up(change) &&
        prior.compound === change.compound && (!change.compound || prior.rateAfter === change.rateBefore)) rollback = true;
    previous.set(key, change);
  }
  const paths = [...switches.values()];
  if (paths.length && paths.every(path => path.length === 2 && path[0].at < path[1].at &&
      path[0].action !== path[1].action && path[0].action === paths[0][0].action)) {
    return paths[0][0].action === 'pause' ? 'recover' : 'test';
  }
  const net = paths.filter(path => path[0].previous !== path.at(-1).next);
  if (net.some(path => path[0].action === 'pause') && net.some(path => path[0].action === 'enable')) return 'switch';
  return rollback ? 'rollback' : 'mixed';
}

export function operatorState(before) {
  if (!before) return 'missing';
  if (!spend(before)) return count(before) ? 'unpriced' : 'idle';
  return count(before) ? 'priced' : 'zero';
}

export function operatorSignal(strategy, {before, after}) {
  const control = strategy === 'control';
  if (!spend(before) && (control || count(before) || !spend(after))) return 'neutral';
  if (!spend(after) && (control || count(after))) return 'neutral';
  const {burn, pace, cost} = operatorTrends({before, after});
  if (!count(before)) {
    if (!control) return count(after) ? 'favorable' : 'adverse';
    if (burn >= 0n) return 'adverse';
    return count(after) ? 'favorable' : 'neutral';
  }
  if (!count(after)) return 'adverse';
  if (strategy === 'scale') return pace > 0n && cost <= 0n ? 'favorable' : 'adverse';
  const better = control ? burn < 0n : pace > 0n;
  return better && cost <= 0n || cost < 0n && pace >= 0n ? 'favorable' : 'adverse';
}

function windowRisk(episode, strategy, window) {
  if (strategy === 'managed' || strategy === 'closing' || episode.ambiguousPause === true ||
      episode.complete !== true || episode.ownerEvidence !== undefined ||
      episode.quality === 'incomplete' || !window?.before || !window.after ||
      !['ready', 'interference', 'partial', 'uncertain'].includes(window.status) ||
      !episode.changes.every(knownOperatorChange)) return 'neutral';
  return operatorSignal(strategy, window);
}

export function classifyStrategy({room, episode}) {
  const strategy = pattern(room, episode);
  const window = primary(episode);
  const risk = pauseTouchesClosing(room, episode.changes, window) ? 'neutral' : windowRisk(episode, strategy, window);
  const rated = strategy !== 'mixed' && episode.quality === 'comparable' && window?.status === 'ready' && window.minutes >= 10;
  const outcome = !rated || risk === 'neutral' ? 'observed' : risk === 'favorable' ? 'support' : 'against';
  return {strategy, outcome, risk};
}

export function reviewedStrategy(room, episode) {
  const original = classifyStrategy({room, episode});
  if (original.outcome === 'observed') return original;
  const risk = decisionSignal(original.strategy, episode.windows, episode.primary);
  if (risk === original.risk) return original;
  return {strategy: original.strategy, risk: 'neutral', outcome: 'observed'};
}

function sample(room, episode, day) {
  const {id, stage, at, kind} = episode;
  const {strategy, outcome, risk} = reviewedStrategy(room, episode);
  const ambiguous = strategy !== 'closing' && episode.ambiguousPause === true;
  const window = primary(episode), state = operatorState(window?.before);
  const {path, coordinated, pattern} = operatorPath(episode, strategy);
  const {targetCostFen, targetCount} = room.orderAnalysis;
  const rule = JSON.stringify([targetCostFen, targetCount, stage, strategy, state, kind, pattern,
    ...(ambiguous ? ['ambiguousPause'] : [])]);
  return {room, episode: {...episode, strategy, risk, outcome}, window, state, path, rule, ambiguous,
    person: person(room), anchorId: room.anchorId, binding: room.binding,
    day, firstDay: day, coordinated, support: outcome === 'support', risk, outcome,
    evidence: {roomId: room.roomId, episodeId: id, at, outcome}};
}

function assess(rows, scope, at) {
  const rated = rows.filter(row => row.outcome !== 'observed');
  const votes = experienceVotes(rated);
  const n = votes.length;
  const personal = scope === 'personal';
  const groups = Map.groupBy(rated, row => personal ? row.binding : row.anchorId);
  const reversed = [...groups.values()].filter(group => {
    const part = experienceVotes(group);
    return part.filter(v => v.support).length * 2 < part.length;
  }).length;
  const stale = n > 0 && at - rated[0].room.endedAt > staleMs;
  const oneAnchor = !personal && groups.size === 1;
  const eligible = !stale && !reversed && !oneAnchor;
  const {support, against, tier, recentMisses} = rateOperatorVotes(votes, eligible, rated.some(row => row.support));
  const favorable = rows.filter(row => row.risk === 'favorable').length;
  const adverse = rows.filter(row => row.risk === 'adverse').length;
  return {support, against, favorable, adverse, tier, observed: rows.length - rated.length,
    repeated: rated.length > n, oneAnchor, reversed, recentMisses, stale};
}

function examples(rows) {
  const selected = new Set();
  for (const key of [row => row.outcome + '/' + row.risk, row => row.anchorId, row => row.anchorId + '/' + row.day]) {
    for (const group of Map.groupBy(rows, key).values()) {
      if (selected.size === 8) break;
      selected.add(group[0]);
    }
  }
  for (const row of rows) {
    if (selected.size === 8) break;
    selected.add(row);
  }
  return rows.filter(row => selected.has(row)).map(row => row.evidence);
}

function title({episode, state, path, coordinated, ambiguous}) {
  const {strategy, stage} = episode;
  const short = path.length > 6 ? [...path.slice(0, 3), '…', ...path.slice(-2)] : path;
  const labels = short.map(key => key === '…' ? key : key.split('+').map(code => steps[code]).join('并'));
  return `${stages[stage]} · 操作前${states[state]} · ${ambiguous ? '暂停原因待核' : strategies[strategy]}（${(coordinated ? [...new Set(labels)].join('、') : labels.join(' → '))}）`;
}

export function operatorCriterion(strategy, state) {
  if (strategy === 'closing') return '按下播时点、操作记录或复盘补注归为收尾，仅供复盘，不参与在播效果判断。';
  if (strategy === 'ambiguous') return '暂停原因待核，无法排除下播收尾，仅记录读数，不计票。';
  if (strategy === 'mixed') return '组合操作缺少可单独核对的共同目标，仅保留整组变化，不计票。';
  if (strategy === 'managed') return '涉及托管操作，不作为投手经验计票。';
  if (state === 'missing' || state === 'unpriced') return '缺少操作前的同期依据，仅保留观察。';
  if (strategy === 'control') {
    if (state === 'idle') return '操作前无消耗，无法判断耗速是否下降。';
    if (state === 'zero') {
      return '前段广告归因付费次数为零，无法比较每次付费成本。耗速下降且后段有消耗和归因付费才计支持，单纯停耗或无付费降耗仅观察。';
    }
    return `核对耗速下降且${costName}未升，或${costName}下降且${paceName}未降。停耗仅观察。`;
  }
  if (state !== 'priced') return '核对后段有消耗且出现广告归因付费，不能比较前后成本。';
  if (strategy === 'scale') return `核对${paceName}加快且${costName}未升。`;
  return `按整组核对${paceName}和${costName}，一项改善且另一项未变差才计支持。`;
}

function limitation({room, episode, window, outcome}) {
  if (outcome !== 'observed') return;
  if (episode.ownerEvidence) return '当场对象归属待核';
  if (!episode.complete) return '记录不全';
  if (window?.status === 'corrected') return '读数回退或订正';
  if (!room.mature) return '场次尚未成熟';
  if (!window?.before || !window.after) return '前后读数不全';
  if (window.status === 'interference') return '同期干扰';
  if (window.status === 'partial') return '时长不足';
  if (window.after.from - episode.until > 2 * minute) return '后段采样偏晚';
  if (window.status === 'uncertain') return '依据待核';
  if (window.minutes < 10) return '仅有短窗';
}

function decimal(value, divisor) {
  const n = BigInt(value), d = BigInt(divisor);
  const rounded = (n + d / 2n) / d;
  if (n && !rounded) return '不足 0.01';
  return `${rounded / 100n}.${String(rounded % 100n).padStart(2, '0')}`;
}

const yuan = fen => decimal(fen, 1);
const minutes = part => decimal(BigInt(duration(part)) * 100n, minute).replace(/\.00$/u, '');
const hourly = part => decimal(BigInt(part.spendFen) * 3600000n, duration(part));
const pace = part => decimal(BigInt(count(part)) * 360000000n, duration(part));
const figures = part => `${minutes(part)} 分钟消耗 ${yuan(part.spendFen)} 元、${resultName} ${count(part)} ${unit}`;
const directionText = value => value < 0n ? '下降' : value > 0n ? '上升' : '持平';

export function operatorFinding(window) {
  const {before, after} = window;
  const {burn, pace, cost} = operatorTrends(window);
  if (!spend(after)) return count(after) ? '后段无同期消耗，需核对回传时间。' : '后段停耗，无法核算成本。';
  if (!count(after)) return `耗速${directionText(burn)}，后段有消耗但${resultName}为零，成本无法核算。`;
  if (!count(before)) return `耗速${directionText(burn)}，后段出现${resultName}，前段成本无法核算。`;
  if (cost === null) return '前段缺同期消耗，无法比较成本。';
  const speed = pace < 0n ? '放慢' : pace > 0n ? '加快' : '持平';
  const warning = burn < 0n && pace < 0n ? '需复查减量风险。' : '';
  return `耗速${directionText(burn)}，${paceName}${speed}，${costName}${directionText(cost)}。${warning}`;
}

export function earlierComparison({baseline}) {
  if (!baseline) return '';
  return `同场同阶段更早的无操作记录时段，前段 ${figures(baseline.before)}，后段 ${figures(baseline.after)}。仅供对照。`;
}

function movement(change) {
  const name = editions[change.edition] + steps[step(change)];
  if (toggle(change)) return name;
  const {previous, next, compound, rateBefore, rateAfter} = change;
  if (change.action === 'adjust') return `${name} ${previous}% → ${next}%`;
  const rate = compound ? `，溢价 ${rateBefore}% → ${rateAfter}%` : '';
  const amplitude = decimal(BigInt(Math.abs(next - previous)) * 10000n, previous);
  return `${name} ${yuan(previous)} → ${yuan(next)} 元（调幅 ${amplitude}%）${rate}`;
}

function detail({room, episode, window, outcome, risk}) {
  const {changes, objects, at} = episode;
  const label = outcome === 'support' ? '正例' : outcome === 'against' ? '反例' :
    risk === 'adverse' ? '仅观察的风险信号' : risk === 'favorable' ? '仅观察的改善信号' : '仅观察';
  const sameToggle = changes.length > 1 && toggle(changes[0]) && episode.kind !== 'mixed' && distinct(changes, 'edition') === 1;
  const moves = sameToggle ? `${movement(changes[0])} ${changes.length} 笔` : changes.length <= 3 ?
    changes.map(movement).join('、') : `共 ${changes.length} 笔，首笔${movement(changes[0])}，末笔${movement(changes.at(-1))}`;
  let text = `${label}一组，开播后第 ${Math.floor((at - room.startedAt) / minute)} 分钟，` +
    `涉及 ${new Set(objects).size} 个对象，${moves}。`;
  if (changes.length > 1) text += `首末笔间隔 ${(changes.at(-1).at - at) / 1000} 秒，按整组核对。`;
  const {before, during, after, minutes: span} = window ?? {};
  if (!before && !after) return text + '前后均缺同期读数。';
  if (!before || !after) return text + `仅有操作${before ? '前' : '后'} ${figures(before ?? after)}。`;
  const pair = format => `${format(before)} → ${format(after)}`;
  text += `主窗口 ${span} 分钟，前后实测时长 ${pair(minutes)} 分钟，消耗 ${pair(part => yuan(part.spendFen))} 元，` +
    `${resultName} ${pair(count)} ${unit}，每小时消耗 ${pair(hourly)} 元`;
  if (count(before) || count(after)) text += `，每小时${resultName} ${pair(pace)} ${unit}`;
  const cost = part => decimal(part.spendFen, count(part));
  if (comparableCost(before) && comparableCost(after)) {
    text += `，${costName} ${pair(cost)} 元/${unit}`;
  } else if (comparableCost(before) || comparableCost(after)) {
    const part = comparableCost(before) ? before : after;
    text += `，${part === before ? '前' : '后'}段${costName} ${cost(part)} 元，另一段无法核算`;
  }
  text += '。';
  if (risk !== 'neutral' || episode.strategy === 'control' && episode.ambiguousPause !== true && window.status === 'ready') {
    text += operatorFinding(window);
  }
  if (during) text += `两段之间实测 ${figures(during)}，另列。`;
  const checkpoint = episode.checkpoints?.at(-1);
  if (checkpoint) {
    text += `第 ${checkpoint.step} 笔前最近一次读数较前段结束时增加消耗 ${yuan(checkpoint.spendFen)} 元、广告归因付费次数 ${checkpoint.payments} 次。`;
  }
  return text;
}

function horizons(rows) {
  const counts = new Map();
  let conflicts = 0;
  for (const {room, episode} of rows) {
    if (pauseTouchesClosing(room, episode.changes, primary(episode))) continue;
    const original = windowRisk(episode, episode.strategy, primary(episode));
    let opposite = false;
    for (const window of episode.windows) {
      if (window.status !== 'ready' || window.minutes === episode.primary || pauseTouchesClosing(room, episode.changes, window)) continue;
      const other = windowRisk(episode, episode.strategy, window);
      if (other === 'neutral') continue;
      const group = counts.get(window.minutes) ?? {favorable: 0, adverse: 0};
      group[other]++;
      counts.set(window.minutes, group);
      if (original !== 'neutral' && other !== original) opposite = true;
    }
    if (opposite) conflicts++;
  }
  if (!counts.size) return '';
  const parts = [...counts].sort(([a], [b]) => a - b).map(([n, group]) =>
    `${n} 分钟改善 ${group.favorable} 组、风险 ${group.adverse} 组`);
  const note = conflicts ? `其中 ${conflicts} 组与主窗口方向不一致。` : '';
  return `其他窗口只作复查，${parts.join('，')}。${note}`;
}

function summary(rows, actions, {support, against, observed, favorable, adverse}, {text: comparison, marker}) {
  const first = rows[0];
  // 旧版 experienceText 会拒绝换行符，末尾标记用空格分隔。
  const suffix = marker ? ' ' + marker : '';
  const limit = 1024 - suffix.length;
  let text = operatorCriterion(first.ambiguous ? 'ambiguous' : first.episode.strategy, first.state) +
    `共 ${rows.length} 组 ${actions} 笔，去重后 ${support} 票支持、${against} 票反例，` +
    `${observed} 组仅观察。主窗口有改善信号 ${favorable} 组、风险信号 ${adverse} 组。`;
  if (rows.some(row => row.outcome === 'observed' && classifyStrategy(row).outcome !== 'observed')) {
    text += '速度和成本变化在10%内按持平复查，证据不足或长窗反向时不计票。';
  }
  if (against >= 2 && against > support) text += '多个独立样本出现反例，同类操作优先复查风险。';
  const limits = [...Map.groupBy(rows, limitation)].filter(([key]) => key);
  if (limits.length) text += limits.map(([key, group]) => `${key} ${group.length} 组`).join('，') + '。';
  const linked = rows.reduce((n, row) => n + row.episode.linked, 0);
  const created = rows.reduce((n, row) => n + row.episode.created, 0);
  if (linked || created) text += `另有系统联动 ${linked} 条、同期新建相关任务 ${created} 个，均不另计票。`;
  if (comparison && text.length + comparison.length + 8 <= limit) text += '同场景另行统计。' + comparison;
  const cases = [rows.find(r => r.outcome === 'against') ?? rows.find(r => r.risk === 'adverse'),
    rows.find(r => r.outcome === 'support') ?? rows.find(r => r.risk === 'favorable')].filter(Boolean);
  if (!cases.length) cases.push(rows[0]);
  const prior = cases.filter(row => row.outcome !== 'observed' && row.episode.baseline)
    .map(row => (row.outcome === 'against' ? '反例对照，' : '正例对照，') + earlierComparison(row.episode));
  for (const part of [...cases.map(detail), horizons(rows), ...prior]) {
    if (text.length + part.length <= limit) text += part;
  }
  return text + suffix;
}

export function operatorRecheck(strategy, state, changes) {
  if (strategy === 'closing') return `只复盘收尾，核对实际下播时刻、末笔后新增消耗和延迟回传的${resultName}，不用于在播调控。`;
  if (strategy === 'ambiguous') return `先核实下播时刻、暂停对象和后续在播记录，对照前后 10 分钟和随后 20、30 分钟的剩余消耗和${resultName}回传。原因未明时不引用。`;
  if (strategy === 'managed') return '核对托管回执和生效时点，区分人工操作与系统联动。';
  const checks = {switch: '各对象启停顺序和重叠时长', recover: '同一对象停投时长和恢复后的消耗',
    test: '同一对象开启至暂停的时长和期间消耗', rollback: '同一对象的原值、调整幅度和回调间隔',
    mixed: '各对象的调整方向、顺序与间隔'};
  const actions = new Set(changes.map(change => change.action));
  const items = [];
  if (actions.has('budget')) items.push('预算余量、调幅及生效时点');
  if (actions.has('bid')) items.push('原出价及调价幅度');
  if (actions.has('adjust') || changes.some(c => c.compound)) items.push('溢价与实际出价的联动');
  if (actions.has('enable')) items.push('开启对象和起量时间');
  if (actions.has('pause')) items.push('是否仍在播、暂停对象及其他广告的剩余消耗');
  const zero = state === 'zero' ? `先核实${resultName}为零是否因回传延迟。` : '';
  const risk = strategy === 'scale' ? `若仅消耗增加、${paceName}未增或成本上升，复查放量风险。` :
    strategy === 'control' ? `若${paceName}放慢，复查减量风险。仅停耗不能证明止损有效。` : '按整组复核，不拆分单笔贡献。';
  return `${zero}下次同阶段核对户组、商品、活动、版别及${checks[strategy] ?? items.join('、')}。` +
    `首笔前和末笔后各取约 10 分钟，按实测时长比较耗速、${paceName}和${costName}，排除同期干扰，20、30 分钟再复查。${risk}`;
}

function caution(rows, scope, reference, stats, marker) {
  const notes = ['每组只计可比主窗口，每位主播每个北京时间开播日最多一票。信号包含仅观察的组，不另计票。'];
  if (scope === 'team') notes.push('跨主播仅提示共性风险，需复查本场条件。');
  if (stats.repeated) notes.push('本条策略同日结果不一致时合计一份反例。');
  if (marker) notes.push('场景复核合并不同操作路径，同一主播同日方向冲突不计票。场景票数与各条策略票数不能相加。');
  if (stats.oneAnchor) notes.push('可计票记录仅来自一位主播。');
  if (stats.reversed && stats.support) {
    notes.push(`有 ${stats.reversed} ${scope === 'team' ? '位主播' : '个户组'}的反例多于支持，需分别核对。`);
  }
  if (stats.recentMisses) notes.push('最近两份独立记录均为反例。');
  if (stats.stale) notes.push('最近 60 天缺少新的可比记录。');
  if (scope === 'personal' && distinct(rows, 'binding') > 1) notes.push('各次对照均在原完整户组内进行，户组间条件可能不同。');
  if (scope === 'personal' && reference && rows.some(r => r.binding !== reference.binding)) notes.push('部分历史户组与本场不同。');
  notes.push('操作按日志归类，不能据此推断投手意图、单个广告贡献或因果关系。广告归因付费次数可能延迟回传，次数或同期消耗为零时不核算成本。');
  return notes.join('');
}

function card(rows, scope, reference, at, evidence) {
  const first = rows[0], personal = scope === 'personal';
  const {kind, stage, strategy} = first.episode;
  const key = ['orgalpha', 'ad', 'room', 'operator-strategy-v1', scope, personal ? first.person : null, first.rule];
  const id = createHash('sha256').update(JSON.stringify(key)).digest('hex');
  const stats = assess(rows, scope, at);
  const comparison = evidence(rows.find(row => row.outcome !== 'observed') ?? first, scope);
  const {support, against, favorable, adverse, observed, tier} = stats;
  const changes = rows.flatMap(row => row.episode.changes);
  const actions = changes.length;
  return {id, scope, anchorName: personal ? first.room.anchorName || '未命名主播' : '团队',
    kind, stage, strategy, tier, title: title(first), summary: summary(rows, actions, stats, comparison),
    nextCheck: operatorRecheck(first.ambiguous ? 'ambiguous' : strategy, first.state, changes),
    ...(comparison.contrast && {contrast: comparison.contrast}),
    caution: caution(rows, scope, reference, stats, comparison.marker),
    episodes: rows.length, actions, support, against, observed, favorable, adverse, days: distinct(rows, 'day'),
    anchors: distinct(rows, 'anchorId'), lastAt: first.episode.at, evidence: examples(rows)};
}

export function buildOperatorStrategies({sessions, reference, at, personalOnly}) {
  if (reference?.company !== undefined && reference.company !== 'orgalpha') return [];
  const live = operatorReference(reference, personalOnly);
  const ratedAt = live ? live.startedAt : at;
  if (reference && (reference.orderAnalysis?.source !== 'ad' || reference.orderAnalysis.scope !== 'room')) return [];
  const samples = [], seen = new Set();
  for (const room of operatorHistory(sessions, at, live)) {
    if (personalOnly && reference && person(room) !== person(reference)) continue;
    if (!validAdRoom(room, at)) continue;
    if (reference && (reference.orderAnalysis.targetCostFen !== room.orderAnalysis.targetCostFen ||
        reference.orderAnalysis.targetCount !== room.orderAnalysis.targetCount)) continue;
    if (reference && person(room) === person(reference) &&
        room.accountIds.toSorted().join() !== reference.accountIds?.toSorted().join()) continue;
    const day = beijingDay(room.startedAt);
    for (const episode of room.episodes) {
      if (seen.has(episode.id) || episode.reason?.updatedAt > at ||
          episode.roomId !== undefined && episode.roomId !== room.roomId ||
          episode.company !== undefined && episode.company !== 'orgalpha' ||
          reference && (operatorClosing(room, episode) || episode.ambiguousPause === true ||
            pauseTouchesClosing(room, episode.changes, primary(episode)))) continue;
      seen.add(episode.id);
      samples.push(sample(room, episode, day));
    }
  }
  samples.sort((a, b) => b.episode.at - a.episode.at || a.episode.id.localeCompare(b.episode.id));
  const cards = [];
  const evidence = indexDecisionEvidence(samples, ratedAt, personalOnly);
  for (const rows of Map.groupBy(samples, row => row.rule).values()) {
    for (const [identity, group] of Map.groupBy(rows, row => row.person)) {
      if (!reference || identity === person(reference)) {
        cards.push(card(group, 'personal', reference, ratedAt, evidence));
      }
    }
    if (!personalOnly && distinct(rows, 'anchorId') > 1) cards.push(card(rows, 'team', reference, ratedAt, evidence));
  }
  return cards.sort((a, b) => b.lastAt - a.lastAt || a.id.localeCompare(b.id));
}
