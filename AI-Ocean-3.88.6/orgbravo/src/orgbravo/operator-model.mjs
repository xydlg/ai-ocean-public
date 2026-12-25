import {isDeepStrictEqual} from 'node:util';
import {canUseOperatorEvidence, costState, evidenceNotice, indexOperatorComparisons, operatorBasis,
  prioritizeScenes, processGuide, processReview} from './operator-scene.mjs';
import {learningOpening} from './learning-policy.mjs';
import {operatorKind, operatorPageLimit, operatorStage, validOperatorLessons} from './operator-reader.mjs';

const stages = {opening: '开场', steady: '中段', late: '尾段'};
const kinds = {bidUp: '提高出价', bidDown: '降低出价', budgetUp: '增加预算', budgetDown: '降低预算',
  enable: '开启', pause: '暂停', rateUp: '上调溢价', rateDown: '下调溢价', mixed: '组合调整'};
const joint = {up: '提高出价并增加预算', down: '降低出价并降低预算'};
const levels = {stable: '稳定', reference: '可参考', emerging: '初步', disputed: '有争议', single: '单次', observation: '仅观察'};
const editions = {marketingProject: '营销项目', standard: '智擎项目', marketing: '标准版单元', task: '定向溢价任务', project: '项目（版别待核）'};
const actions = {bid: '出价', budget: '预算', enable: '开启', pause: '暂停', adjust: '溢价'};
const sources = {platform: '平台日志', manual: '人工回执', managed: '托管回执'};
const outcomes = {support: '支持', against: '反例', observed: '仅观察'};
const strategies = {scale: '放量', control: '控耗', switch: '切换', recover: '恢复', rollback: '回调',
  test: '试投', mixed: '综合', closing: '收尾', managed: '托管'};
const signals = {favorable: '改善信号', adverse: '风险信号', neutral: '待核'};
const reasons = {unknown: '未记录', scale: '主动放量', control: '控制消耗', stopLoss: '止损', test: '试探调整',
  recover: '恢复投放', closing: '下播收尾', other: '其他'};
const status = {ready: '读数齐全', partial: '时长不足', missing: '读数缺失', interference: '同期有其他干扰',
  corrected: '读数有订正', uncertain: '归属或变动待核'};
const limit = 6;
const maxChanges = 6;
const edge = maxChanges / 2;
const maxRequests = 12;
const unsupported = Symbol('unsupported');
const rank = {stable: 0, reference: 0, disputed: 1, emerging: 2, single: 3, observation: 4};

export const operatorInstructions = processGuide + '投手经验仅含开播前可见的匿名历史。先核对本场同期实测、目标和限制，再优先看同主播、同阶段、同户组且操作前状态相近的案例。'
  + '先核对反例，再看支持。仅稳定和可参考的经验在条件相符时可辅助判断。跨主播仅提示共性风险，不能推断本主播表现。'
  + '逐项核对开播时段、商品、活动、投放条件和订单回传。重开只作次要背景，不得建议停播重开。'
  + '团队事后补注不能证明当时的意图，原因未记录时不得猜测。收尾案例不能作为止损或放量依据。跨阶段案例仅提示复查。'
  + '策略按动作归类，不代表投手意图。按日志顺序核对整套操作，包括试投、切换、回调和恢复。超过六笔时操作明细仅列首尾各三笔。'
  + '对象顺序与整组路径逐笔对应，序号只在本案例内用于辨认重复调整，不能映射到本场或其他案例。缺序号时不得推断同一对象。'
  + '系统联动、同期新建相关任务只作背景，不另算投手决策。比较首笔前、操作期间和末笔后的整场消耗与企业乙实单，按实测时长核对耗速、单速和成本。'
  + '主窗口中段是前后采样之间的实测增量，只作背景，不并入前后段。操作间读数按整套笔次标明当时可见的中段累计值，不能相加，也不能用事后结果解释当时决策。'
  + '缺数不当零。不得拆分单笔贡献或将整场实单归因给某个广告。'
  + '缺前后读数的操作路径仅供核对，不得评价效果或作为托管依据。风险信号优先复查，改善信号也只提示。信号组数含已计票和仅观察的组，不另计票，不能据此认定正反例。'
  + '出价和预算同向组合按整组方向核对，综合调整只观察。切换、试投、恢复和回调按整组核对单速和实单成本。放量看每小时实单增加且成本不升，原先零单时另看是否有消耗并出单。'
  + '暂停及下调看耗速下降且成本不升，或成本下降且单速不降，原先零单时只核耗速，暂停后停耗单列。'
  + '无消耗、零单或缺数均不得推算成本。未记录操作的对照来自同场更早时段，无法推断投手有意维持。'
  + '每组只计一个主窗口，每位主播每个北京时间开播日最多一票，方向不一按反例。个案已计入归纳，各条经验与复盘可能重叠，不得重复计数。'
  + '有订正时按主窗口状态核对。存在干扰、窗口受订正影响、不足十分钟、仅观察、单次或初步时只提示复查，有争议时暂停引用。'
  + '操作前后差异不能证明因果，历史数值不属于本场，不能用来预测操作收益、替代本场实测或授予调控权限。';

function change({at, edition, action, source, previous, next, compound, rateBefore, rateAfter}, startedAt) {
  const item = {开播后秒: (at - startedAt) / 1000, 来源: sources[source], 类型: editions[edition], 动作: actions[action],
    ...(compound && {多项联动: true})};
  if (action === 'enable' || action === 'pause') return {...item, 原开启: previous, 现开启: next};
  if (action === 'adjust') return {...item, 原增幅百分比: previous, 新增幅百分比: next, 变化百分点: next - previous};
  return {...item, 原金额分: previous, 新金额分: next, 变化分: next - previous,
    ...(rateBefore !== undefined && {原增幅百分比: rateBefore, 新增幅百分比: rateAfter})};
}

function step(item) {
  const name = kinds[operatorKind({changes: [item]})];
  if (!item.compound) return name;
  return name + '并' + (item.rateAfter > item.rateBefore ? kinds.rateUp : kinds.rateDown);
}

function path({changes, objects}, startedAt, hasWindow) {
  if (objects) return changes.map((item, index) => {
    const action = '对象' + objects[index] + step(item);
    if (index < edge || index >= changes.length - edge) return action;
    if (!hasWindow) return editions[item.edition] + action;
    const unit = item.action === 'adjust' ? '%' : '分';
    const values = typeof item.previous === 'number' ? `（${item.previous}至${item.next}${unit}）` : '';
    const rate = item.compound ? `（${item.rateBefore}%至${item.rateAfter}%）` : '';
    return `开播后${(item.at - startedAt) / 1000}秒${sources[item.source]}${editions[item.edition]}${action}${values}${rate}`;
  }).join(' → ');
  const steps = [];
  for (const item of changes) {
    const label = step(item);
    if (steps.at(-1)?.label === label) steps.at(-1).count++;
    else steps.push({label, count: 1});
  }
  const names = steps.map(({label, count}) => count === 1 ? label : label + ' ' + count + ' 笔');
  if (names.length > maxChanges) names.splice(edge, names.length - maxChanges, '…');
  return names.join(' → ');
}

const measured = row => row && {时长秒: (row.through - row.from) / 1000, 消耗分: row.spendFen, 实单数: row.orders};
const windowData = row => ({窗口分钟: row.minutes, 前段: measured(row.before),
  ...(Object.hasOwn(row, 'during') && {中段: measured(row.during)}), 后段: measured(row.after)});

function trends({before, after}) {
  const duration = part => part.through - part.from;
  function compare(key, divisor) {
    const diff = BigInt(after[key]) * BigInt(divisor(before)) - BigInt(before[key]) * BigInt(divisor(after));
    return diff > 0n ? '上升' : diff < 0n ? '下降' : '持平';
  }
  const priced = part => part.spendFen > 0 && part.orders > 0;
  return {耗速: compare('spendFen', duration), 单速: compare('orders', duration),
    实单成本: priced(before) && priced(after) ? compare('spendFen', part => part.orders) : null};
}

function example(row, source, outcome, current) {
  const {changes, primary, windows, baseline} = row;
  const window = windows.find(item => item.minutes === primary);
  const before = window?.before;
  const state = costState(before?.spendFen, before?.orders, current.target);
  const visible = changes.length <= maxChanges ? changes : [...changes.slice(0, edge), ...changes.slice(-edge)];
  const common = {
    ...processReview(row),
    结果: outcomes[outcome],
    同主播: source.anchorId === current.anchorId && source.awemeId === current.awemeId,
    同户组: source.accountIds.toSorted().join() === current.accounts,
    同开播时段: isDeepStrictEqual(learningOpening(source.startedAt), current.opening),
    ...(row.strategy && {信号: signals[row.risk], 对象顺序: row.objects, 系统联动条数: row.linked, 同期新建相关任务数: row.created}),
    操作路径: path(row, source.startedAt, !!window),
    ...(changes.length > maxChanges && {另有未列操作笔数: changes.length - maxChanges}),
  };
  if (!window) return {...common, 主窗口: null, 日志完整: row.complete,
    ...(!row.complete && {归属限制: '仅有其他时段的同户对象快照，当场对象归属待核'}),
    操作: visible.map(item => ({类型: editions[item.edition], 动作: step(item)}))};
  return {
    ...common,
    团队事后补注: reasons[row.reason?.code ?? 'unknown'],
    临近下播: source.endedAt - changes.at(-1).at <= 10 * 60_000,
    操作前状态: state, 本场核算状态: current.state,
    操作: visible.map(item => change(item, source.startedAt)),
    ...(row.checkpoints && {操作间读数: row.checkpoints.map(({step, through, spendFen, orders}) => ({
      笔次: step, 距该笔秒: (changes[step - 1].at - through) / 1000, 中段已过秒: (through - window.during.from) / 1000,
      中段累计消耗分: spendFen, 中段累计实单数: orders,
    }))}),
    日志完整: row.complete, 有订正: row.corrected,
    主窗口: {...windowData(window), 状态: status[window.status]},
    ...(row.quality === 'comparable' && {整组变化: trends(window)}),
    ...(baseline && {同场较早无操作对照: windowData(baseline)}),
  };
}

function matchesDirection(direction, changes) {
  if (!direction) return true;
  const fields = new Set(changes.map(item => item.action));
  return fields.size === 2 && fields.has('bid') && fields.has('budget') &&
    changes.every(item => !item.compound && (item.next > item.previous) === (direction === 'up'));
}

function withDirection(row, episodes) {
  if (!row.strategy || row.kind !== 'mixed' || row.jointDirection || row.episodes !== row.evidence.length) return row;
  const direction = row.strategy === 'scale' ? 'up' : row.strategy === 'control' ? 'down' : null;
  if (!direction || !row.evidence.every(({episodeId}) => episodes.has(episodeId) &&
      matchesDirection(direction, episodes.get(episodeId).changes))) return row;
  return {...row, jointDirection: direction};
}

function usableEvent(row, event, current) {
  if (event.changes.some(item => item.source === 'managed') || !matchesDirection(row.jointDirection, event.changes)) return false;
  const historical = event.ownerEvidence === 'historical';
  if (event.quality !== 'incomplete') return !historical && event.complete;
  if (!current.allowPath || event.primary !== null || row.scope !== 'personal' ||
      row.stage !== current.stage || row.tier !== 'observation' || event.changes.some(item => item.edition === 'project')) return false;
  return historical ? current.allowHistorical && !event.complete : event.complete;
}

function consistentEvidence(row, episodes) {
  let favorable = 0, adverse = 0, actions = 0, found = 0;
  for (const {roomId, episodeId, at, outcome} of row.evidence) {
    const event = episodes.get(episodeId);
    if (!event) continue;
    if (event.roomId !== roomId || event.at !== at || event.kind !== row.kind || event.stage !== row.stage ||
        event.strategy !== row.strategy || row.strategy && event.outcome !== outcome) return false;
    if (event.risk === 'favorable') favorable++;
    if (event.risk === 'adverse') adverse++;
    actions += event.changes.length;
    found++;
  }
  const missing = row.episodes - found;
  return actions + missing <= row.actions && row.actions <= actions + 128 * missing &&
    (!row.strategy || favorable <= row.favorable && adverse <= row.adverse &&
      row.favorable + row.adverse <= favorable + adverse + missing);
}

function matching(rows, episodes, sources, current, coverage) {
  const result = [];
  const comparison = indexOperatorComparisons(episodes, sources, current, coverage);
  const sameState = ({item}) => current.state !== null && item.操作前状态 === current.state;
  for (const row of rows) {
    if (row.scope === 'team' && !current.crossAccount || row.strategy === 'managed' || !consistentEvidence(row, episodes)) continue;
    const cases = [];
    const {evidence, examples, sceneFor} = comparison(row);
    for (const {roomId, episodeId, outcome} of examples) {
      const source = sources.get(roomId);
      const event = episodes.get(episodeId);
      if (!source || !event || !usableEvent(row, event, current)) continue;
      const item = example(event, source, outcome, current);
      if (row.scope === 'personal' && !item.同主播) continue;
      if (!item.主窗口 && !item.同户组) continue;
      if (outcome !== 'observed' && (event.quality !== 'comparable' || !event.complete ||
          item.临近下播 || event.reason?.code === 'closing')) continue;
      cases.push({episodeId, outcome, risk: event.risk, event, item});
    }
    if (!cases.length || row.against && !cases.some(c => c.outcome === 'against') ||
        row.support && !cases.some(c => c.outcome === 'support')) continue;
    cases.sort((a, b) => Number(!!b.item.主窗口) - Number(!!a.item.主窗口) || Number(b.item.日志完整) - Number(a.item.日志完整) ||
      Number(a.item.同主播) - Number(b.item.同主播) || Number(b.item.同户组) - Number(a.item.同户组) ||
      Number(sameState(b)) - Number(sameState(a)) || Number(b.item.同开播时段) - Number(a.item.同开播时段));
    const pathOnly = !cases[0].item.主窗口;
    const voted = row.support + row.against > 0;
    const selected = pathOnly ? cases.slice(0, 1) :
      cases.filter(c => c.item.主窗口 && (!voted || c.outcome !== 'observed' || c.risk === 'adverse'));
    result.push({scene: sceneFor(selected), evidence, row: withDirection(row, episodes), cases: selected, pathOnly,
      group: selected.some(c => c.item.同户组), state: selected.some(sameState)});
  }
  return result;
}

function purpose(row, selected, current, pathOnly, evidence) {
  if (pathOnly) return '仅核对操作路径，' + (selected[0].item.日志完整 ? '' : '当场对象归属待核，') + '缺少前后读数，不能判断效果或作为执行依据';
  if (row.strategy === 'closing') return '仅复查收尾和迟到实单，不作效果依据';
  if (row.tier === 'disputed') return '仅复查反例，暂停引用';
  if (row.scope === 'team') return '仅提示跨主播共性风险';
  if (row.stage !== current.stage) return '跨阶段，仅提示复查';
  if (rank[row.tier] > 0) return '仅提示复查，不作效果依据';
  return canUseOperatorEvidence(row, evidence) ?
    '核实本场条件后辅助判断' : '同条件证据不足，仅提示复查，不作效果依据';
}

function recheck(row, pathOnly) {
  if (pathOnly) return '核对投放对象、调整顺序、操作前后同期读数和其他干扰';
  if (row.strategy === 'closing') return '核对下播时点、末笔后新增消耗与迟到实单';
  if (row.jointDirection) return '核对出价和预算整组变化，比较首笔前和末笔后的' +
    (row.jointDirection === 'up' ? '单速和实单成本，排除回传延迟' : '耗速、单速和实单成本，区分下播收尾');
  if (row.strategy === 'switch') return '核对各对象启停顺序和重叠时段，比较切换前、中、后的整场耗速和实单';
  if (row.strategy === 'rollback') return '核对同一对象的调整与回调顺序，比较整组前、中、后的耗速、单速与实单成本';
  if (row.strategy === 'recover') return '核对恢复前是否停耗、恢复后的耗速和实单，排除延迟回传';
  if (row.strategy === 'test') return '核对试投时长、对象和后续调整，复查同期消耗、实单与迟到订单';
  if (row.actions > row.episodes || row.kind === 'mixed') {
    return '按整组核对首笔前与末笔后的耗速、单速和实单成本，排查同时调价、预算变动和其他干扰';
  }
  return row.kind === 'enable' || row.kind.endsWith('Up') ?
    '核对实单回传、单速是否提高及成本是否上升' : '核对耗速、实单成本与单速，区分暂停后停耗和下播收尾';
}

function summaries(items, current) {
  const {stage} = current;
  items.sort((a, b) => Number(a.pathOnly) - Number(b.pathOnly) ||
    Number(b.row.stage === stage) - Number(a.row.stage === stage) || rank[a.row.tier] - rank[b.row.tier] ||
    Number(!!b.row.against) - Number(!!a.row.against) || Number(!!b.row.adverse) - Number(!!a.row.adverse) ||
    Number(b.row.scope === 'personal') - Number(a.row.scope === 'personal') ||
    Number(b.row.tier === 'stable') - Number(a.row.tier === 'stable') ||
    Number(b.group) - Number(a.group) || Number(b.state) - Number(a.state) ||
    Number(b.row.kind === 'mixed') - Number(a.row.kind === 'mixed') ||
    b.row.days - a.row.days || b.row.lastAt - a.row.lastAt || a.row.id.localeCompare(b.row.id));
  prioritizeScenes(items);
  const team = items.findIndex(({row}) => row.stage === stage && row.scope === 'team' && rank[row.tier] === 0);
  if (team >= limit && !items[limit - 1].scene) items.splice(limit - 1, 0, ...items.splice(team, 1));
  const used = new Set(), rows = [];
  for (const {row, cases, pathOnly, scene, evidence} of items) {
    if (pathOnly && rows.length) break;
    const available = cases.filter(({episodeId}) => !used.has(episodeId));
    if (!available.length) continue;
    const against = available.find(c => c.outcome === 'against');
    const support = available.find(c => c.outcome === 'support');
    const adverse = available.find(c => c.risk === 'adverse');
    const favorable = available.find(c => c.risk === 'favorable');
    const selected = [...new Set([against ?? adverse, support ?? favorable, ...available].filter(Boolean))].slice(0, 2);
    for (const {episodeId} of selected) used.add(episodeId);
    rows.push({
      范围: row.scope === 'personal' ? '同主播' : '跨主播', 阶段: stages[row.stage], 与本场同阶段: row.stage === stage,
      ...(scene && {场景复核: scene, ...(row.contrast && {分歧路径: row.contrast})}),
      操作类别: kinds[row.kind], 等级: levels[row.tier], 反例数: row.against, 支持数: row.support,
      ...(row.strategy && {策略: strategies[row.strategy], 风险信号组数: row.adverse, 改善信号组数: row.favorable}),
      ...(row.jointDirection && {组合方向: joint[row.jointDirection]}),
      仅观察组数: row.observed, 操作组数: row.episodes, 总笔数: row.actions, 开播天数: row.days, 主播数: row.anchors,
      ...(evidence && {同条件证据: evidence}),
      用途: purpose(row, selected, current, pathOnly, evidence), 核对事项: recheck(row, pathOnly),
      ...(row.against && !against && {反例已在前列: true}),
      案例: selected.map(({item}) => item),
    });
    if (rows.length === limit) break;
  }
  return rows;
}

export async function readOperatorLessons({sync, view, room, signal, now, target, input, allowPath, allowHistorical, crossAccount}) {
  const stage = operatorStage(room.observedAt, room.startedAt);
  const data = JSON.parse(input);
  const through = data.核算截止时间毫秒;
  const actual = through === room.costBasis?.through && stage === operatorStage(through, room.startedAt) &&
    data.核算消耗分 === room.costBasis?.spendFen && data.核算实单数 === room.costBasis?.orderCount &&
    {startedAt: room.startedAt, through, spendFen: data.核算消耗分, count: data.核算实单数};
  const current = {room, stage, ...operatorBasis(data, actual, target), crossAccount: crossAccount === true,
    anchorId: room.anchorId, awemeId: room.awemeId, accounts: room.accountIds.toSorted().join(),
    opening: learningOpening(room.startedAt), target, allowPath, allowHistorical};
  const checks = [], sources = new Map();
  let coverage, budget = maxRequests;
  async function fetchPage(type, filters, offset) {
    if (budget <= 0 || signal.aborted) return;
    budget--;
    const request = {action: 'operatorLessons', view: type, referenceRoomId: room.roomId, limit: operatorPageLimit, offset, ...filters};
    let page;
    try { page = await sync.request(request, view, signal); }
    catch (error) {
      if (!offset && [400, 404].includes(error?.status)) return unsupported;
      return;
    }
    const check = (latest, at) => validOperatorLessons(page, request, latest, at, view.asOf, room);
    if (!signal.aborted && check(view, now())) return {page, check};
  }
  async function pages(type, filters, count) {
    const rows = new Map();
    let total;
    for (let i = 0; i < count && budget > 0 && !signal.aborted; i++) {
      const result = await fetchPage(type, filters, rows.size);
      if (!result?.page) return result;
      const {page, check} = result;
      if (coverage && !isDeepStrictEqual(coverage, page.coverage) ||
          total !== undefined && total !== page.total || page.rows.some(row => rows.has(row.id)) ||
          page.sources.some(row => sources.has(row.roomId) && !isDeepStrictEqual(sources.get(row.roomId), row))) return;
      checks.push(check);
      coverage = page.coverage;
      total = page.total;
      for (const source of page.sources) sources.set(source.roomId, source);
      for (const row of page.rows) rows.set(row.id, row);
      if (!page.truncated) break;
    }
    if (total !== undefined) return {rows, truncated: rows.size < total};
  }
  async function collect(filters, legacy) {
    const primary = !!filters.stage;
    const cards = legacy ? 'lessons' : 'strategies', events = legacy ? 'episodes' : 'sequences';
    const [lessons, episodes] = await Promise.all([
      pages(cards, primary && current.crossAccount ? filters : {...filters, scope: 'personal'}, 2), pages(events, filters, 3),
    ]);
    if (lessons === unsupported && episodes === unsupported && primary && !legacy) return unsupported;
    if (!lessons?.rows || !episodes?.rows) return;
    const rows = [...lessons.rows.values()].filter(row => primary || row.stage !== stage);
    if (primary && current.crossAccount && lessons.truncated && !rows.some(row => row.scope === 'team')) {
      const team = await pages(cards, {stage, scope: 'team'}, 1);
      if (team?.rows) rows.push(...team.rows.values());
    }
    if (episodes.truncated) {
      const missing = rows.filter(row => (rank[row.tier] <= 1 || row.against) &&
        row.evidence.some(item => item.outcome !== 'observed' && !episodes.rows.has(item.episodeId)));
      for (const kind of new Set(missing.map(row => row.kind))) {
        if (!budget || signal.aborted) break;
        const extra = await pages(events, {quality: 'comparable', ...filters, kind}, 2);
        if (!extra?.rows) continue;
        for (const [id, event] of extra.rows) {
          if (episodes.rows.has(id) && !isDeepStrictEqual(episodes.rows.get(id), event)) return;
          episodes.rows.set(id, event);
        }
      }
    }
    return matching(rows, episodes.rows, sources, current, coverage);
  }
  let rows = await collect({stage}, false);
  const legacy = rows === unsupported || !!rows && coverage.sessions > 0 && coverage.episodes === 0;
  if (legacy) {
    coverage = undefined;
    checks.length = 0;
    sources.clear();
    rows = await collect({stage}, true);
  }
  if (!rows || !coverage.episodes) return;
  if (!rows.some(({row}) => row.scope === 'personal' && row.tier !== 'observation') && !signal.aborted && budget >= 2) {
    const other = await collect({}, legacy);
    if (other) rows.push(...other);
  }
  if (!rows.length || signal.aborted) return;
  return {rows: summaries(rows, current), valid: (latest, at) => checks.every(check => check(latest, at))};
}

export function operatorNotice(rows) {
  if (!rows?.length) return '';
  const details = rows.map(row => row.范围 + row.阶段 + row.操作类别 + (row.策略 ? '·' + row.策略 : '') +
    (row.组合方向 ? '·' + row.组合方向 : '') +
    (row.案例[0].主窗口 ? '（' + row.等级 + '，' + row.支持数 + ' 票支持、' + row.反例数 + ' 票反例' +
      (row.风险信号组数 ? '，' + row.风险信号组数 + ' 组风险信号' : '') + evidenceNotice(row.同条件证据) + '）' :
      '（' + row.用途 + '）'));
  return rows.length + ' 条匿名投手经验，含 ' + rows.reduce((n, row) => n + row.案例.length, 0) +
    ' 组案例。' + details.join('、') + '。';
}
