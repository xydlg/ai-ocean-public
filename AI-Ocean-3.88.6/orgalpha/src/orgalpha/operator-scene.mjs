import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {samePerson} from './experience-reader.mjs';
import {halfLife, learningOpening, staleMs} from './learning-policy.mjs';
import {knownOperatorChange, operatorPath, rateOperatorVotes} from './operator-reader.mjs';

const stages = {opening: '开场', steady: '中段', late: '尾段'};
const strategies = {scale: '放量', control: '控耗', switch: '切换', recover: '恢复', rollback: '回调', test: '试投'};
const levels = ['风险复现', '风险提示', '存在分歧', '改善复现', '改善提示'];
const states = ['已有转化', '消耗无转化', '无消耗'];
const marker = '场景复核｜';
const metric = n => Number.isSafeInteger(n) && n >= 0;
const label = (table, value) => Object.hasOwn(table, value) && table[value];

function valid({阶段, 策略, 前态, 等级, 独立票, 正票, 反票, 主播数}) {
  if (!Object.values(stages).includes(阶段) || !Object.values(strategies).includes(策略) ||
      !states.includes(前态) || !levels.includes(等级) || ![独立票, 正票, 反票, 主播数].every(metric) ||
      独立票 < 2 || 正票 + 反票 !== 独立票 || 主播数 < 1 || 主播数 > 独立票) return false;
  if (等级 === '存在分歧') return true;
  return 等级.endsWith('提示') === (独立票 === 2) && (等级.startsWith('风险') ? 反票 : 正票) * 10 >= 独立票 * 7;
}

export function parseSceneSummary(summary) {
  if (typeof summary !== 'string' || summary.length > 1024) return;
  const start = summary.indexOf(marker);
  if (start < 0 || start && !['\n', ' '].includes(summary[start - 1])) return;
  const [阶段, 策略, 前态, 等级, ...numbers] = summary.slice(start + marker.length).split('｜');
  if (numbers.length !== 4 || !numbers.every(n => /^(?:0|[1-9]\d{0,15})$/u.test(n))) return;
  const [独立票, 正票, 反票, 主播数] = numbers.map(Number);
  const row = {阶段, 策略, 前态, 等级, 独立票, 正票, 反票, 主播数};
  if (valid(row)) return row;
}

function state(spend, count) {
  if (!metric(spend) || !metric(count)) return;
  if (!spend) return count ? undefined : '无消耗';
  return count ? '已有转化' : '消耗无转化';
}

export function sceneBasis(data, {startedAt, through, spendFen, count}) {
  if (!metric(startedAt) || !metric(through) || through < startedAt || !state(spendFen, count)) return;
  const recent = data?.本场最近核算时段;
  if (recent === undefined || Array.isArray(recent) && !recent.length) return {前态: state(spendFen, count), 匹配依据: '本场同期累计'};
  if (!Array.isArray(recent) || !recent[0]) return;
  const [latest] = recent;
  const {起点毫秒, 截止毫秒, 新增消耗分} = latest;
  const converted = latest.新增广告归因付费次数;
  if (!metric(起点毫秒) || 起点毫秒 < startedAt || 截止毫秒 !== through || through - 起点毫秒 < 600_000 ||
      through - 起点毫秒 > 720_000 || 新增消耗分 > spendFen || converted > count) return;
  const 前态 = state(新增消耗分, converted);
  if (前态) return {前态, 匹配依据: '最近核算时段'};
}

export function costState(spend, count, target) {
  if (!metric(spend) || !metric(count)) return null;
  if (!spend) return count ? '有归因付费但无同期消耗' : '无消耗';
  if (!count) return '有消耗且归因付费为零';
  if (!metric(target) || !target) return '有消耗且有归因付费';
  return BigInt(spend) <= BigInt(target) * BigInt(count) ? '成本在目标内' : '成本超出目标';
}

export function operatorBasis(data, actual, target) {
  const basis = actual && sceneBasis(data, actual);
  if (!basis) return {basis: null, state: null};
  const recent = data?.本场最近核算时段?.[0];
  const count = recent?.新增广告归因付费次数 ?? actual.count;
  return {basis, state: costState(recent?.新增消耗分 ?? actual.spendFen, count, target)};
}

const dayMs = 86_400_000;
const rounded = n => Math.round(n * 1000) / 1000;
const countOf = before => before?.payments;

function independent(rows) {
  const votes = [], days = Map.groupBy(rows, item => item.day);
  let conflicts = 0;
  for (const [day, group] of days) {
    const against = group.find(item => item.outcome === 'against');
    if (against && group.some(item => item.outcome === 'support')) conflicts++;
    votes.push({day, support: !against, endedAt: (against ?? group[0]).source.endedAt});
  }
  return {votes, conflicts};
}

function comparableSummary(rows, complete, current) {
  const matched = rows.filter(item => item.matches);
  const rated = matched.filter(item => item.outcome !== 'observed');
  const {votes, conflicts} = independent(rated);
  const {support, against, tier, recentMisses} = rateOperatorVotes(votes, complete, rated.some(item => item.outcome === 'support'));
  const weights = {support: 0, against: 0};
  for (const vote of votes) {
    weights[vote.support ? 'support' : 'against'] += 2 ** (-(current.room.startedAt - vote.endedAt) / halfLife);
  }
  const latest = rated.length ? Math.max(...rated.map(item => item.source.endedAt)) : null;
  const grade = tier === 'stable' ? '稳定' : tier === 'reference' ? '可参考' : '仅观察';
  return {匹配依据: !metric(current.target) || !current.target ? '目标待核' : current.basis?.匹配依据 ?? '读数待核',
    本场状态: current.state, 核验完整: complete,
    匹配组数: matched.length, 独立票: votes.length, 支持数: support, 反例数: against, 同日冲突数: conflicts, 最近两票均为反例: recentMisses,
    仅观察组数: matched.length - rated.length, 同期干扰组数: matched.filter(item => item.window.status === 'interference').length,
    已记录长短窗分歧组数: matched.filter(item => item.event.study?.level === 'conflict').length,
    最近可比距开播天数: latest === null ? null : rounded((current.room.startedAt - latest) / dayMs),
    半衰期天数: halfLife / dayMs, 加权支持: rounded(weights.support), 加权反例: rounded(weights.against), 等级: grade};
}

export function evidenceNotice(evidence) {
  if (!evidence) return '';
  if (!evidence.核验完整) return '，同条件明细不全，仅观察';
  return '，本场同条件' + evidence.支持数 + '票支持、' + evidence.反例数 + '票反例，' + evidence.等级;
}

export function canUseOperatorEvidence(row, evidence) {
  return row.scope === 'personal' && ['stable', 'reference'].includes(row.tier) &&
    evidence?.核验完整 === true && ['稳定', '可参考'].includes(evidence.等级);
}

function reliable({event, source, window, outcome}) {
  if (outcome === 'observed') return true;
  return ['support', 'against'].includes(outcome) && event.complete && !event.ownerEvidence &&
    event.quality === 'comparable' && window?.status === 'ready' && window.minutes >= 10 &&
    event.reason?.code !== 'closing' && source.endedAt - event.changes.at(-1).at > 600_000 &&
    event.changes.every(change => change.source !== 'managed' && knownOperatorChange(change));
}

function verifiedScene(scene, rows) {
  if (!scene || scene.范围 === '跨主播') return scene;
  const {votes, conflicts} = independent(rows);
  const support = votes.filter(vote => vote.support).length;
  if (support === scene.正票 && votes.length - support - conflicts === scene.反票) return scene;
}

export function indexOperatorComparisons(events, sources, current, coverage) {
  const {room, stage, basis, target} = current;
  const opening = learningOpening(room.startedAt);
  const items = new Map();
  for (const event of events.values()) {
    const source = sources.get(event.roomId);
    if (!source || !samePerson(room, source) || source.roomId === room.roomId ||
        source.availableAt >= room.startedAt || room.startedAt - source.endedAt > staleMs) continue;
    const window = event.windows.find(item => item.minutes === event.primary);
    const before = window?.before, count = countOf(before);
    const prior = learningOpening(source.startedAt);
    const band = state(before?.spendFen, count);
    const matches = !!basis && metric(target) && target > 0 && event.stage === stage && band === basis.前态 &&
      source.accountIds.toSorted().join() === current.accounts &&
      prior.weekGroup === opening.weekGroup && prior.openingPeriod === opening.openingPeriod &&
      costState(before.spendFen, count, target) === current.state;
    const key = event.strategy && JSON.stringify([event.stage, event.kind, event.strategy, band,
      operatorPath(event, event.strategy).pattern]);
    items.set(event.id, {event, source, window, key, matches, day: beijingDay(source.startedAt), outcome: event.outcome});
  }
  const groups = Map.groupBy(items.values(), item => item.key);
  const scenes = Map.groupBy([...items.values()].filter(item =>
    item.matches && item.event.strategy && item.outcome !== 'observed' && reliable(item)), item => item.event.strategy);
  return row => {
    const sceneFor = cases => matchScene(row, cases, current, coverage);
    if (row.scope !== 'personal') return {examples: row.evidence, sceneFor};
    const listed = row.evidence.flatMap(({episodeId, outcome}) => {
      const item = items.get(episodeId);
      return item ? [{...item, outcome}] : [];
    });
    // 序列页含按原规则复核的全部结果。旧版明细没有结果，只核对可追溯的样例。
    const rows = row.strategy ? groups.get(listed[0]?.key) ?? [] : listed;
    const sorted = rows.toSorted((a, b) => b.event.at - a.event.at || a.event.id.localeCompare(b.event.id));
    const rated = sorted.filter(item => item.outcome !== 'observed');
    const {votes} = independent(rated);
    const complete = rows.length === row.episodes && listed.length === row.evidence.length &&
      listed.every(item => item.key === listed[0].key) && rated.length + row.observed === row.episodes &&
      votes.length === row.support + row.against && votes.filter(vote => vote.support).length === row.support &&
      rated.every(reliable) && sorted.reduce((n, item) => n + item.event.changes.length, 0) === row.actions &&
      (!row.strategy || sorted.filter(item => item.event.risk === 'adverse').length === row.adverse &&
        sorted.filter(item => item.event.risk === 'favorable').length === row.favorable);
    const evidence = comparableSummary(sorted.filter(reliable), complete, current);
    const examples = [...row.evidence];
    if (complete && rows.length > examples.length) {
      for (const outcome of ['against', 'support']) {
        const item = rated.find(item => item.matches && item.outcome === outcome);
        if (!item || examples.some(example => example.episodeId === item.event.id)) continue;
        const {id, roomId, at} = item.event;
        examples.push({episodeId: id, roomId, at, outcome});
      }
    }
    return {evidence, examples, sceneFor: cases =>
      complete ? verifiedScene(sceneFor(cases), scenes.get(row.strategy) ?? []) : undefined};
  };
}

export function matchScene(row, cases, {stage, basis, crossAccount}, coverage) {
  const scene = parseSceneSummary(row.summary);
  if (!basis || !scene || scene.阶段 !== label(stages, stage) || row.stage !== stage ||
      scene.策略 !== label(strategies, row.strategy) || scene.前态 !== basis.前态 ||
      scene.独立票 > Math.min(coverage.comparable, coverage.withLogs)) return;
  const shared = scene.主播数 > 1;
  if (shared && crossAccount !== true || !shared && row.scope !== 'personal') return;
  const measured = cases.some(({event}) => {
    const window = event.windows.find(item => item.minutes === event.primary);
    if (event.quality !== 'comparable' || window?.status !== 'ready' || !window.before || !window.after) return false;
    return state(window.before.spendFen, window.before.payments) === scene.前态;
  });
  if (measured) return {范围: shared ? '跨主播' : '同主播', ...scene, 匹配依据: basis.匹配依据};
}

export function priorityScene(scene) {
  return !!scene && (scene.范围 === '同主播' || !scene.等级.startsWith('改善'));
}

export function prioritizeScenes(items) {
  const matches = new Map();
  for (const {scene} of items) {
    if (!scene) continue;
    const key = scene.范围 + scene.策略;
    if (!matches.has(key)) matches.set(key, scene);
    else if (JSON.stringify(matches.get(key)) !== JSON.stringify(scene)) matches.set(key, null);
  }
  const rank = scene => priorityScene(scene) ? levels.indexOf(scene.等级) : levels.length;
  for (const item of items) {
    if (!item.scene) continue;
    const key = item.scene.范围 + item.scene.策略;
    item.scene = matches.get(key);
    matches.delete(key);
  }
  items.sort((a, b) => rank(a.scene) - rank(b.scene));
}

export function lessonScenes(lessons) {
  if (!Array.isArray(lessons)) return;
  return sceneSnapshot(lessons.map(row => row.场景复核).filter(Boolean));
}

export function sceneSnapshot(scenes, stage) {
  if (!Array.isArray(scenes) || !scenes.length || scenes.length > 6) return;
  const rows = [];
  for (const scene of scenes) {
    if (!scene || !valid(scene) || stage !== undefined && scene.阶段 !== label(stages, stage) ||
        scene.范围 !== (scene.主播数 > 1 ? '跨主播' : '同主播') ||
        !['本场同期累计', '最近核算时段'].includes(scene.匹配依据)) return;
    const {范围, 阶段, 策略, 前态, 等级, 独立票, 正票, 反票, 主播数, 匹配依据} = scene;
    rows.push({范围, 阶段, 策略, 前态, 等级, 独立票, 正票, 反票, 主播数, 匹配依据});
  }
  return rows;
}

export const processGuide = '同条件证据只取本场开播前已知、下播距本场开播不超过60天的记录，核对同主播、同户组、同开播时段、同阶段、同类操作和按本场目标划分的操作前状态。' +
  '外层等级和票数是整组历史，场景复核合并多条路径，均不能代替同条件证据。案例只作说明，不另计票。' +
  '同日冲突已按一票反例统计，干扰只观察。加权数按30天半衰期折算，不增加独立票。' +
  '同条件证据不全、支持不足3票或仅观察时只提示复查。整组和同条件均达可参考或稳定才可辅助判断。' +
  '决策过程里的阶段变化和整组结果分开复核。重点核对调价和加预算的先后、停启后耗速与转化，' +
  '不得把笔间读数当成后续操作的收益。控耗观察不能证明止损成功，预约金额不等于消耗。' +
  '出现分歧时核对两条代表路径和当前条件，只提示复查，不照搬动作和金额，不改变授权。';

export function processReview(event) {
  const study = event.study;
  if (!study || !event.complete || event.ownerEvidence || event.corrected ||
      ['closing', 'managed'].includes(event.strategy) || event.reason?.code === 'closing') return {};
  const levels = {path: '过程', watch: '观察', neutral: '方向未明', conflict: '长短窗分歧', negative: '走弱', positive: '改善'};
  return {决策过程: {证据: levels[study.level], ...(study.phase && {阶段变化: study.phase}),
    ...(study.control && {控耗观察: study.control}), ...(study.effect && {整组结果: study.effect})}};
}

export function sceneNotice(scenes) {
  if (!scenes?.length) return '';
  const details = scenes.map((row, i) => '第 ' + (i + 1) + ' 条，' + row.范围 + '，按' + row.匹配依据 + '匹配，' +
    row.阶段 + row.前态 + '时' + row.策略 + '，' + row.等级 +
    '（' + row.主播数 + ' 位主播，' + row.独立票 + ' 票中正票 ' + row.正票 + '、反票 ' + row.反票 + '）');
  return '已向模型提供场景复核。' + details.join('。') + '。仅供复查。';
}

export const sceneInstructions = '场景复核中的转化只指整场广告归因付费次数，留意归因延迟。'
  + '按本场阶段和转化状态匹配。累计只作粗略参考，先核对最近时段。策略仅指历史操作类别，不表示本场已采取或应采取该操作。'
  + '不同路径按主播和开播日去重，正票表示改善、反票表示走弱。与投手经验、其他范围的样本可能重叠，不相加，不改变原策略等级。'
  + '先复查风险，存在分歧时不判断方向。提示仅是线索，复现也不证明因果。跨主播仅提示共性风险。'
  + '仅用于提醒复查同期消耗、转化速度、成本和回传延迟。不得据此预测收益、改变投放、选择对象或金额、调整预算、启停或创建广告。';
