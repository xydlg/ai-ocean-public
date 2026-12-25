import {isDeepStrictEqual} from 'node:util';
import {canUseOperatorEvidence, costState, evidenceNotice, indexOperatorComparisons, operatorBasis,
  prioritizeScenes, processGuide, processReview} from './operator-scene.mjs';
import {learningOpening} from './learning-policy.mjs';
import {knowledgeRole, samePerson} from './experience-reader.mjs';
import {knownOperatorChange, operatorKind, operatorPageLimit, operatorStage, validOperatorLessons} from './operator-reader.mjs';

const stages = {opening: '开场', steady: '中段', late: '尾段'};
const kinds = {bidUp: '提高出价', bidDown: '降低出价', budgetUp: '增加预算', budgetDown: '降低预算',
  enable: '开启', pause: '暂停', rateUp: '上调溢价', rateDown: '下调溢价', mixed: '组合调整'};
const tiers = {stable: '稳定', reference: '可参考', emerging: '初步', disputed: '有争议', single: '单次', observation: '仅观察'};
const editions = {marketingProject: '营销项目', standard: '智擎项目', marketing: '标准单元', task: '定向溢价任务'};
const outcomes = {support: '支持', against: '反例', observed: '仅观察'};
const strategies = {scale: '放量', control: '控耗', switch: '切换', recover: '恢复', rollback: '回调',
  test: '试投', mixed: '综合调整', closing: '收尾'};
const reasons = {unknown: '未知', scale: '放量', control: '控耗', stopLoss: '止损', test: '试投', recover: '恢复',
  closing: '下播收尾', other: '其他'};
const signals = {favorable: '改善信号', adverse: '风险信号', neutral: '待核'};
const statuses = {ready: '读数齐全', partial: '时长不足', missing: '读数缺失', interference: '同期有其他干扰',
  corrected: '读数有订正', uncertain: '归属或变动待核'};
const checks = {
  scale: '比较每小时广告归因付费次数和成本，先排查归因延迟',
  control: '比较消耗速度、归因付费速度和成本，区分暂停后停耗与下播收尾',
  switch: '核对各对象启停顺序和重叠时段，比较切换前、中、后的同期读数',
  rollback: '核对同一对象的调整与回调顺序，比较整组操作前后的消耗和归因付费速度',
  recover: '核对暂停期间是否停耗、恢复后的消耗和归因付费，排查延迟回传',
  test: '核对试投时长、涉及对象和后续调整，排查同期干扰',
  mixed: '核对整组操作顺序和同期干扰，不拆分各动作的贡献',
  closing: '仅核对下播时点、末笔后消耗和延迟归因',
};
const priority = {stable: 0, reference: 1, disputed: 2, emerging: 3, single: 4, observation: 5};
const maxLessons = 6;

export const operatorInstructions = processGuide + '投手经验来自开播前已成熟、同阶段且目标设置相同的匿名广告归因记录。同主播案例要求完整户组相同。'
  + '跨主播归纳仅提示本企业共性风险，不能推断本主播效果或作为决策依据，禁止套用其他主播的操作。不同归纳可能重叠，禁止相加。'
  + '正文先依据本场实测判断。先核对反例和风险信号，再看支持，说明复查时点和什么读数会改变判断。'
  + '历史读数仅为相应时段整场消耗和广告归因付费次数，成本单位元/次。归因可能延迟，不能解释为成交笔数或人数。'
  + '按对象顺序核对整套操作。对象序号只在本案例内有效，不得映射到本场或其他案例。系统联动和同期新建仅作背景。'
  + '比较首笔前和末笔后按实测时长折算的消耗速度、归因付费速度和同期成本。主窗口中段单列，不并入前后段。'
  + '团队事后补注仅代表复盘时的分类，不能推断当时意图。缺少前后读数的操作路径仅供核对。'
  + '操作间读数按笔次给出当时可见的中段累计值，不得相加。缺数不当零，零次或同期无消耗不计算成本。'
  + '同场较早无操作对照仅表示未记录到操作。每组只计一个主窗口，每位主播每个北京时间开播日最多一票。'
  + '案例已计入归纳，信号组数包含仅观察的组，不另计票。收尾、干扰、短窗口、缺数和弱证据只提示复查，有争议时暂停引用。'
  + '仅稳定或可参考且本场条件相符时可辅助判断。前后差异不能证明因果，不能把付费归因给单个对象或动作。'
  + '不得复述历史数值、猜测投手意图、预测收益、复制历史金额或据此给出逐条操作建议。历史记录不授予任何执行权限。';

function actionName(change) {
  const name = kinds[operatorKind({changes: [change]})];
  return change.compound ? name + '并' + (change.rateAfter > change.rateBefore ? kinds.rateUp : kinds.rateDown) : name;
}

function operation(change, startedAt) {
  const {at, edition, action, previous, next, compound, rateBefore, rateAfter} = change;
  const row = {开播后秒: (at - startedAt) / 1000, 类型: editions[edition], 动作: actionName(change)};
  if (action === 'enable' || action === 'pause') return {...row, 原开启: previous, 现开启: next};
  if (action === 'adjust') return {...row, 原增幅百分比: previous, 新增幅百分比: next};
  return {...row, 原金额分: previous, 新金额分: next, ...(compound && {原增幅百分比: rateBefore, 新增幅百分比: rateAfter})};
}

const measured = part => part && {时长秒: (part.through - part.from) / 1000, 消耗分: part.spendFen, 广告归因付费次数: part.payments};
const windowData = row => ({窗口分钟: row.minutes, 前段: measured(row.before),
  ...(Object.hasOwn(row, 'during') && {中段: measured(row.during)}), 后段: measured(row.after)});

function trends({before, after}) {
  const duration = part => part.through - part.from;
  function compare(key, divisor) {
    const diff = BigInt(after[key]) * BigInt(divisor(before)) - BigInt(before[key]) * BigInt(divisor(after));
    return diff > 0n ? '上升' : diff < 0n ? '下降' : '持平';
  }
  const priced = part => part.payments > 0 && part.spendFen > 0;
  return {消耗速度: compare('spendFen', duration), 归因付费速度: compare('payments', duration),
    广告归因付费成本: priced(before) && priced(after) ? compare('spendFen', part => part.payments) : null};
}

function example({event, source, beforeState, sameOpening}, current) {
  const {changes, objects, primary, windows, baseline, checkpoints} = event;
  const window = windows.find(item => item.minutes === primary);
  const aliases = new Map([...new Set(objects)].map((id, index) => [id, index + 1]));
  const order = objects?.map(id => aliases.get(id));
  return {
    ...processReview(event),
    结果: outcomes[event.outcome], 同开播时段: sameOpening, 日志完整: event.complete,
    ...(event.reason && {团队事后补注: reasons[event.reason.code]}),
    操作前状态: beforeState, 本场核算状态: current.state,
    ...(order && {信号: signals[event.risk], 对象顺序: order, 系统联动条数: event.linked, 同期新建相关任务数: event.created}),
    操作路径: changes.map((item, i) => (order ? '对象' + order[i] : '') + actionName(item)).join(' → '),
    操作: changes.map(item => window ? operation(item, source.startedAt) : {类型: editions[item.edition], 动作: actionName(item)}),
    ...(checkpoints && {操作间读数: checkpoints.map(({step, through, spendFen, payments}) => ({
      笔次: step, 距该笔秒: (changes[step - 1].at - through) / 1000, 中段已过秒: (through - window.during.from) / 1000,
      中段累计消耗分: spendFen, 中段累计广告归因付费次数: payments,
    }))}),
    主窗口: window ? {...windowData(window), 状态: statuses[window.status]} : null,
    ...(event.quality === 'comparable' && {整组变化: trends(window)}),
    ...(baseline && {同场较早无操作对照: windowData(baseline)}),
  };
}

function candidate(row, sequences, sources, current, comparison) {
  const team = row.scope === 'team';
  if (team && !current.crossAccount || row.stage !== current.stage ||
      row.strategy && !Object.hasOwn(strategies, row.strategy)) return;
  const {evidence, examples, sceneFor} = comparison(row);
  const cases = [];
  let adverse = 0, favorable = 0, actions = 0;
  for (const {roomId, episodeId, at, outcome} of examples) {
    const source = sources.get(roomId), event = sequences.get(episodeId);
    if (!source || !event || event.roomId !== roomId || event.at !== at || row.strategy && event.outcome !== outcome || event.stage !== row.stage ||
        event.kind !== row.kind || event.strategy !== row.strategy || !event.complete || event.ownerEvidence || event.corrected ||
        !event.primary && (!current.allowPath || team || row.tier !== 'observation') ||
        outcome !== 'observed' && (event.quality !== 'comparable' || event.reason?.code === 'closing' ||
          source.endedAt - event.changes.at(-1).at <= 600_000) ||
        row.jointDirection && (new Set(event.changes.map(c => c.action)).size !== 2 ||
          event.changes.some(c => c.compound || !['bid', 'budget'].includes(c.action) ||
            (c.next > c.previous) !== (row.jointDirection === 'up'))) ||
        event.changes.some(change => change.source === 'managed' || !knownOperatorChange(change))) return;
    const same = samePerson(source, current.room);
    if (same ? source.accountIds.toSorted().join() !== current.accounts : !team) return;
    if (event.risk === 'adverse') adverse++;
    if (event.risk === 'favorable') favorable++;
    actions += event.changes.length;
    if (team && (same || outcome === 'observed')) continue;
    const before = event.windows.find(item => item.minutes === event.primary)?.before;
    const beforeState = costState(before?.spendFen, before?.payments, current.target);
    const sameOpening = isDeepStrictEqual(learningOpening(source.startedAt), current.opening);
    cases.push({event: {...event, outcome}, source, beforeState, sameOpening, similar: sameOpening && beforeState === current.state});
  }
  const missing = row.episodes - examples.length;
  if (!cases.length || actions + missing > row.actions || actions + 128 * missing < row.actions ||
      row.strategy && (adverse > row.adverse || favorable > row.favorable || row.adverse && !adverse ||
      row.adverse + row.favorable > adverse + favorable + missing)) return;
  cases.sort((a, b) => Number(b.similar) - Number(a.similar) ||
    Number(b.event.primary !== null) - Number(a.event.primary !== null) || b.event.at - a.event.at);
  const scene = sceneFor(cases);
  if (team && priority[row.tier] > 1 && !scene) return;
  return {row, team, cases, scene, evidence, similar: evidence?.独立票 > 0};
}

function summarize({row, team, cases, evidence, scene}, current, used) {
  if (team && priority[row.tier] > 1) {
    if (!scene) return;
    return {范围: '跨主播', 阶段: stages[row.stage], 与本场同阶段: true, 策略: strategies[row.strategy],
      场景复核: scene, ...(row.contrast && {分歧路径: row.contrast}), 用途: '仅提示本企业共性风险，不能作为决策依据'};
  }
  const available = cases.filter(c => !used.has(c.event.id));
  if (!available.length) return;
  const risk = available.find(c => c.event.outcome === 'against') ?? available.find(c => c.event.risk === 'adverse');
  const benefit = available.find(c => c.event.outcome === 'support') ?? available.find(c => c.event.risk === 'favorable');
  const selected = [...new Set([risk, benefit, ...available].filter(Boolean))].slice(0, 2);
  for (const item of selected) used.add(item.event.id);
  const use = !selected[0].event.primary ? '仅核对操作路径，缺少前后读数，不能作为效果依据' : team ? '仅提示本企业跨主播共性风险，不能推断本主播效果或作为决策依据' : row.tier === 'disputed' ? '仅复查反例，暂停引用' :
    canUseOperatorEvidence(row, evidence) ? '核实本场条件后辅助判断' : '仅提示复查，不作效果依据';
  return {
    ...(scene && {场景复核: scene, ...(row.contrast && {分歧路径: row.contrast})}),
    范围: team ? '跨主播' : '同主播', 阶段: stages[row.stage], 与本场同阶段: true, 操作类别: kinds[row.kind],
    ...(row.strategy && {策略: strategies[row.strategy], 风险信号组数: row.adverse, 改善信号组数: row.favorable}),
    ...(row.jointDirection && {组合方向: row.jointDirection === 'up' ? '出价和预算同升' : '出价和预算同降'}),
    ...(evidence && {同条件证据: evidence}),
    等级: tiers[row.tier], 反例数: row.against, 支持数: row.support,
    仅观察组数: row.observed, 操作组数: row.episodes, 总笔数: row.actions, 开播天数: row.days,
    主播数: row.anchors, 用途: use, 核对事项: checks[row.strategy] ?? '核对同类操作前后的实际时长、消耗、付费速度和成本，排除同期干扰', 案例: selected.map(item => example(item, current)),
  };
}

export async function readOperatorLessons({sync, view, room, signal, now, crossAccount, allowPath, input}) {
  if (view?.company !== 'orgalpha' || view.health?.ordersEnabled !== false || !room?.orderAnalysis ||
      room.company !== undefined && room.company !== 'orgalpha') return;
  const {source, scope, through, count, spendFen, targetCostFen} = room.orderAnalysis;
  if (!knowledgeRole(view)?.read || source !== 'ad' || scope !== 'room' || room.status !== 'LIVING') return;
  const stage = operatorStage(through, room.startedAt);
  const actual = stage === operatorStage(room.observedAt, room.startedAt) &&
    {startedAt: room.startedAt, through, spendFen, count};
  const current = {room, stage, ...operatorBasis(input && JSON.parse(input), actual, targetCostFen),
    crossAccount: crossAccount === true, allowPath: allowPath === true, accounts: room.accountIds.toSorted().join(),
    opening: learningOpening(room.startedAt), target: targetCostFen};
  const validations = [], sources = new Map();
  let coverage;
  async function pages(type, maxPages) {
    const rows = new Map();
    let total;
    for (let i = 0; i < maxPages; i++) {
      signal.throwIfAborted();
      const request = {action: 'operatorLessons', view: type, referenceRoomId: room.roomId, stage,
        offset: rows.size, limit: operatorPageLimit};
      if (!current.crossAccount && ['strategies', 'lessons'].includes(type)) request.scope = 'personal';
      const data = await sync.request(request, view, signal);
      signal.throwIfAborted();
      const valid = (latest, at) => validOperatorLessons(data, request, latest, at, view.asOf, room);
      if (data?.ok !== true || !valid(view, now()) || coverage && !isDeepStrictEqual(coverage, data.coverage) ||
          total !== undefined && total !== data.total || data.rows.some(row => rows.has(row.id)) ||
          data.sources.some(row => sources.has(row.roomId) && !isDeepStrictEqual(sources.get(row.roomId), row))) return;
      validations.push(valid);
      coverage = data.coverage;
      total = data.total;
      for (const source of data.sources) sources.set(source.roomId, source);
      for (const row of data.rows) rows.set(row.id, row);
      if (!data.truncated) break;
    }
    return rows;
  }
  async function collect(cardsView, casesView) {
    const [cards, cases] = await Promise.all([pages(cardsView, 2), pages(casesView, 3)]);
    if (!cards || !cases) return;
    const comparison = indexOperatorComparisons(cases, sources, current, coverage);
    return Array.from(cards.values(), row => candidate(row, cases, sources, current, comparison)).filter(Boolean);
  }
  let matches;
  try {
    matches = await collect('strategies', 'sequences');
  } catch (error) {
    if (![400, 404].includes(error?.status)) throw error;
    matches = [];
  }
  if (matches && !matches.length && !signal.aborted) {
    coverage = undefined;
    sources.clear();
    validations.length = 0;
    matches = await collect('lessons', 'episodes');
  }
  if (!matches?.length) return;
  matches.sort((a, b) => Number(!!b.row.against) - Number(!!a.row.against) ||
    Number(!!b.row.adverse) - Number(!!a.row.adverse) || Number(a.team) - Number(b.team) || Number(b.similar) - Number(a.similar) ||
    priority[a.row.tier] - priority[b.row.tier] || b.row.days - a.row.days || b.row.lastAt - a.row.lastAt);
  prioritizeScenes(matches);
  const used = new Set(), rows = [];
  for (const item of matches) {
    const row = summarize(item, current, used);
    if (row) rows.push(row);
    if (rows.length === maxLessons) break;
  }
  if (rows.length) return {rows, valid: (latest, at) => validations.every(check => check(latest, at))};
}

export function operatorNotice(lessons) {
  const rows = lessons?.filter(row => row.案例?.length);
  if (!rows?.length) return '';
  const details = rows.map(row => row.范围 + row.阶段 + (row.策略 ?? row.操作类别) + '（' + row.等级 + '，反例 ' + row.反例数 + ' 票，支持 ' + row.支持数 + ' 票' +
    (row.风险信号组数 ? '，风险信号 ' + row.风险信号组数 + ' 组' : '') + evidenceNotice(row.同条件证据) + '）');
  const warning = rows.some(row => row.反例数 || row.风险信号组数) ? '优先复查反例或风险信号，留意归因延迟。' : '';
  const team = rows.some(row => row.范围 === '跨主播') ? '跨主播案例仅供排查共性风险。' : '';
  return warning + '已向模型提供匿名广告归因案例，' + details.join('、') + '。' + team;
}
