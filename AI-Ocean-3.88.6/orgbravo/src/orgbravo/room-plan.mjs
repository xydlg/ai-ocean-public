import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {ambiguousCentYuan} from '../observation/api-daily.mjs';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {inspectCreation, timestamp, validTemplateRef} from './creation-client-policy.mjs';
import {allowsAdjustment, inspectManaged, intervalMs, ManagedError, managedRequest} from './managed-policy.mjs';
import {observationIndex, observationInput, observationLimits, observationRule} from './managed-observation.mjs';
import {InvalidStrategyReply, strategyInstructions, strategyPrompt} from './strategy-choices.mjs';
import {strategyPlan} from './strategy-plan.mjs';
import {strategyObject} from './strategy-windows.mjs';
import {activeManagedTask, confirmedNoRecord, isAmountFen, isAmountGrant, isRateGrant, managedOptions, managedPolicyFor,
  managedReadings, withinAdjustment, zeroSpendWithoutDetail} from './operations-evidence.mjs';
import {hasFields, isAccountId, parseServerJson} from './server-config.mjs';

const inputLimit = 256 * 1024;
const labels = {standard: '智擎项目', marketing: '标准版单元', task: '定向溢价任务'};
const adjustments = new Map([['adjust', ['rate', 'rateLimit']], ['budget', ['budgetFen', 'budgetLimit']], ['bid', ['bidFen', 'bidLimit']]]);
const budgetNames = new Map([['BUDGET_MODE_DAY', '日预算'], ['BUDGET_MODE_TOTAL', '总预算'],
  ['BUDGET_MODE_INFINITE', '不限预算'], ['BUDGET_MODE_SET', '任务独立预算']]);
const templateFields = ['accountId', 'edition', 'templateId', 'fingerprint', 'awemeId', 'budgetFen', 'bidFen', 'expiresAt'];
const metric = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const belongs = (row, id) => row && (row.accountId === undefined || row.accountId === id)
  && (row.company === undefined || row.company === 'orgbravo');
export class InfeasibleAdjustment extends ManagedError {
  constructor(action) {
    const label = {budget: '预算', bid: '出价', adjust: '增幅'}[action];
    super(409, '模型选择的' + label + '超出本场可执行范围，本轮未提交，下轮将按最新数据重新判断。');
  }
}

export class InvalidRoomReply extends ManagedError {
  constructor() {
    super(409, '模型返回的操作、对象或数值超出本场可执行范围。');
  }
}
const changed = () => new ManagedError(409, '本场关联广告户、消耗或广告明细不完整，请刷新后核实。');

export function roomDetailIssue({accountId, detail, detailIssues, analysisCore, detailPartial}) {
  if (detail && !belongs(detail, accountId)) throw changed();
  const lists = [detailIssues, detail?.issues].filter(row => row !== undefined);
  if (!lists.every(Array.isArray)) throw changed();
  const owner = ['marketingOwner', 'standardOwner', 'tasksOwner'].find(code => lists.some(list => list.includes(code)));
  if (owner) return owner;
  if (analysisCore) return 'materials';
  if (detailPartial || detail?.truncated || detail?.partial || lists.some(list => list.length)) return 'partial';
  return null;
}

const context = '先统一比较本场全部广告户、各户广告及目标订单缺口，再为整场选择一个操作，或维持。'
  + '金额单位为分。实单仅来自企业乙，实单成本仅使用同一核算截止时间的核算消耗分和核算实单数，成本显示值四舍五入。'
  + '本场消耗与实单为各自最新累计，禁止直接相除。核算后新增消耗已计入本场消耗。零单不推算均价。'
  + '核算消耗为零时，无论实单多少，成本待核，禁止判定成本达标、放量或新建。有消耗零单时须核对无单风险。'
  + '实单不能分摊到户或广告。各户本场消耗仅用于比较。广告指标为北京时间当日累计，平台归因付费不能替代实单，任务指标与父项目重叠，禁止相加。'
  + observationRule + '缺日报的户只读，不参与调控。表格首列为全场序号，按本户分表说明中的序号范围、共同项和列读取。';
const instructions = context + '仅可暂停或下调在投广告，另可使用已授权模板新建关闭广告。依据不足就维持。'
  + 'rate 必须是可选增幅中的目标整数百分比。预算和出价填调整后的正整数分，不能等于原值。'
  + '目标金额须在可调闭区间内，最多 ' + (ambiguousCentYuan * 100 - 1) + ' 分，上限 null 时也适用。'
  + '表格若省略区间，智擎预算下限为当日消耗加 1 分，智擎和标准版单元出价下限为 1 分。'
  + '预算须大于当日消耗。仅标准版单元预算单次增减至少 10000 分。任务预算须同时达到 10000 分和任务出价，且不超过父项目预算。'
  + '只返回 JSON 对象，唯一字段 text 为 JSON 字符串。维持返回 ' + JSON.stringify({text: JSON.stringify({action: 'hold'})})
  + '。其余操作在内层填写 action 和 index。create 原样新建一条关闭广告，index 用已授权模板序号。'
  + 'pause、adjust、budget、bid 的 index 用当日广告全场序号。仅 adjust 加 rate，budget 加 budgetFen，bid 加 bidFen，勿加其他字段。';

function unique(rows, disputed) {
  const indexed = new Map();
  for (const row of rows) {
    if (!isAccountId(row?.id)) continue;
    const prior = indexed.get(row.id);
    if (prior) disputed.add(prior.projectId);
    if (prior !== undefined) disputed.add(row.projectId);
    indexed.set(row.id, prior === undefined ? row : null);
  }
  return [...indexed.values()].filter(Boolean);
}

function advertisements(account, room, grant, grow, readOnly, objects, policy, observations) {
  const {accountId, detail} = account;
  const cooling = observations.blocked(accountId);
  const projects = new Map(), active = new Set(), disputed = new Set();
  for (const row of detail.tasks) {
    if (!row) continue;
    if (activeManagedTask(row)) active.add(row.projectId);
    if (!belongs(row, accountId) || typeof row.enabled !== 'boolean' ||
        row.awemeId != null && row.awemeId !== room.awemeId) disputed.add(row.projectId);
  }
  const unitConflicts = new Set(), parentStates = new Map();
  for (const row of detail.marketing) {
    if (!row) continue;
    const {projectId, parentEnabled} = row;
    if (!belongs(row, accountId) || typeof row.enabled !== 'boolean' || row.id === projectId ||
        parentStates.has(projectId) && parentStates.get(projectId) !== parentEnabled) unitConflicts.add(projectId);
    parentStates.set(projectId, parentEnabled);
  }
  const ads = [];
  const tasks = unique(detail.tasks, disputed);
  for (const [edition, rows, conflicts] of [['standard', unique(detail.standard, disputed), disputed],
    ['marketing', unique(detail.marketing, unitConflicts), unitConflicts], ['task', tasks, disputed]]) {
    for (const row of rows) {
      if (!belongs(row, accountId) || !isAccountId(row.projectId) || (edition === 'standard') !== (row.id === row.projectId)) continue;
      const project = edition === 'task' ? projects.get(row.projectId) : null;
      const parent = project?.row;
      if (edition === 'task' && !parent || (row.awemeId ?? parent?.awemeId) !== room.awemeId) continue;
      const parentEnabled = edition === 'standard' ? null : parent ? parent.enabled : row.parentEnabled;
      const index = objects.length + 1;
      if (edition === 'standard') projects.set(row.id, {row, index});
      const history = observations.history(accountId, edition, row.id);
      const limits = observationLimits(history, room, grant, row, null, cooling);
      const object = {row, parent, edition, parentEnabled, activeTask: edition === 'standard' && active.has(row.id)};
      const restricted = readOnly || conflicts.has(row.projectId) || !limits.reduce;
      const {actions = [], options = {}} = restricted ? {} : managedOptions(object, grow && limits.increase, policy);
      objects.push({...strategyObject(accountId, object, index), actions, options, waiting: !limits.increase,
        restricted, growth: actions.length ? managedReadings(object) : null,
        evidence: [row.enabled, parentEnabled, row.status, row.reasons, row.parentDeliveryType, row.pricing, row.budgetMode,
          row.bidField, row.settingType, row.cpaRateOnly, row.cpaBidRate, row.deepBidRate, row.spendFen, row.paid, row.shows, row.clicks]});
      ads.push({序号: index, 类型: labels[edition], 已开启: typeof row.enabled === 'boolean' ? row.enabled : null,
        父项目开启: typeof parentEnabled === 'boolean' ? parentEnabled : null, 父项目序号: project?.index ?? null,
        当日消耗分: metric(row.spendFen), 当日平台归因付费数: metric(row.paid), 当日展示数: metric(row.shows), 当日点击数: metric(row.clicks),
        预算方式: budgetNames.get(row.budgetMode) ?? null, 预算分: metric(row.budgetFen), 出价分: metric(row.bidFen),
        增幅百分比: metric(row.rate), 允许操作: actions, ...observationInput(history),
        ...(!limits.increase && limits.reduce && actions.length && {仅允许减量: true}),
        ...(options.rate?.length && {可选增幅百分比: options.rate}),
        ...(options.budgetFen?.length && {可调预算分: options.budgetFen}),
        ...(options.bidFen?.length && {可调出价分: options.bidFen})});
    }
  }
  return ads;
}

function catalog(templates, room, accountNumbers, at) {
  const approved = new Map();
  for (const template of templates) {
    if (!hasFields(template, templateFields, ['name', 'roomId']) || !accountNumbers.has(template.accountId)
        || !['standard', 'marketing'].includes(template.edition)
        || template.awemeId !== room.awemeId || template.roomId !== undefined && template.roomId !== room.roomId
        || !validTemplateRef(template) || !timestamp(template.expiresAt)
        || template.expiresAt <= at || !isAmountFen(template.budgetFen) || template.bidFen !== null && !isAmountFen(template.bidFen)) continue;
    const key = [template.accountId, template.edition, template.templateId].join('/');
    approved.set(key, approved.has(key) ? null : {template, terms: {...template}});
  }
  return [...approved.values()].filter(Boolean);
}

function compactCeiling(ad) {
  const row = {...ad};
  if (row.类型 === labels.standard && row.可调预算分) {
    row.可调预算上限分 = row.可调预算分.at(-1)[1];
    delete row.可调预算分;
  }
  if (row.类型 !== labels.task && row.可调出价分) {
    row.可调出价上限分 = row.可调出价分.at(-1)[1];
    delete row.可调出价分;
  }
  return row;
}

function compactAccount(account, ranges) {
  const ads = account.当日广告;
  if (ads.length < 2) return account;
  const rows = [], tables = [];
  const entries = ranges === 'ceilings' ? ads.map(compactCeiling) : ads;
  for (const group of Object.values(Object.groupBy(entries, ad => ad.类型))) {
    const first = group[0], common = {}, columns = ['序号'];
    for (const key of new Set(group.flatMap(Object.keys))) {
      if (key === '序号') continue;
      const derived = key === '可调预算分' && first.类型 === labels.standard ||
        key === '可调出价分' && first.类型 !== labels.task;
      if (derived && ranges === 'none') continue;
      if (group.every(row => row[key] === first[key] || isDeepStrictEqual(row[key], first[key]))) {
        common[key] = first[key];
      } else if (!derived || ranges === 'all') columns.push(key);
    }
    tables.push({首序号: first.序号, 末序号: group.at(-1).序号, 共同项: common, 列: columns});
    for (const ad of group) rows.push(columns.map(key => ad[key]));
  }
  return {...account, 分表说明: tables, 当日广告: rows};
}

function serialize(summary, accounts, cards, project) {
  for (const ranges of project ? ['all', 'ceilings'] : ['all', 'common', 'none']) {
    const rows = accounts.map(account => ranges === 'all' && account.当日广告.length < 8 ? account : compactAccount(account, ranges));
    const input = JSON.stringify({...summary, 广告户: rows, 已授权模板: cards});
    if (input.length <= inputLimit) return input;
  }
  throw new ManagedError(409, '本场广告明细超出模型单次输入容量，未提交不完整的场次数据。');
}

function checkIntegerSource(_, value, {source}) {
  if (!Number.isSafeInteger(value) || value <= 0) return value;
  const [decimal, exponent = 0] = source.split(/[eE]/u);
  const [whole, fraction = ''] = decimal.split('.');
  const scale = fraction.length - Number(exponent);
  if (scale > 0 && /[1-9]/u.test((whole + fraction).slice(-scale))) throw new InvalidRoomReply();
  return value;
}

function parse(reply) {
  if (!hasFields(reply, ['text'], []) || typeof reply.text !== 'string' || reply.text.length > 256) throw new InvalidRoomReply();
  let choice;
  try {
    choice = parseServerJson(Buffer.from(reply.text));
    if (/\d[.eE]/u.test(reply.text)) JSON.parse(reply.text, checkIntegerSource);
  } catch { throw new InvalidRoomReply(); }
  if (choice?.action === 'hold' && hasFields(choice, ['action'], [])) return null;
  const field = adjustments.get(choice?.action)?.[0];
  if (!hasFields(choice, field ? ['action', 'index', field] : ['action', 'index'], []) ||
      !Number.isSafeInteger(choice.index) || choice.index <= 0) throw new InvalidRoomReply();
  return choice;
}

function decision(view, grant, at, objects, templates, reply) {
  const choice = parse(reply);
  if (!choice) return null;
  const {action, index} = choice;
  if (action === 'create') {
    const approved = templates[index - 1];
    if (!approved) throw new InvalidRoomReply();
    const {template, terms} = approved;
    if (!isDeepStrictEqual(template, terms) ||
        !inspectManaged(view, {...grant, accountId: terms.accountId, targets: []}, at).canIncrease) throw changed();
    inspectCreation(view, {...grant, ...template}, at);
    return {action, index, template};
  }
  const object = objects[index - 1];
  if (!object?.actions.includes(action)) throw new InvalidRoomReply();
  const [field, limit] = adjustments.get(action) ?? [];
  const {accountId, edition, id} = object;
  const target = {roomId: grant.roomId, accountId, edition, id};
  const entry = {edition, id};
  if (field) {
    if (!Number.isFinite(choice[field])) throw new InvalidRoomReply();
    if (!withinAdjustment(object.options, field, choice[field])) throw new InfeasibleAdjustment(action);
    entry[limit] = {from: object[field], to: choice[field]};
    if (!(isRateGrant(entry) || isAmountGrant(entry))) throw new InvalidRoomReply();
    target[field] = choice[field];
  } else {
    target.enabled = entry.enable = action === 'enable';
    entry.pause = !entry.enable;
  }
  const checked = inspectManaged(view, {...grant, accountId, targets: [entry]}, at);
  if (field && !allowsAdjustment(checked.objects[0], {field, ...entry[limit]})) throw new InfeasibleAdjustment(action);
  if (!isDeepStrictEqual(checked.baseline.rows[0].growth, object.growth) ||
      entry.enable && !checked.objects[0].允许开启 || entry.pause && !checked.objects[0].允许暂停) throw changed();
  return {action, index, target, entry};
}

function roomReadings(view, grant, checked, rows, objects, approved) {
  const {room, baseline, totals, canIncrease} = checked;
  const {safetyEnabled, managedOnly, knowledge} = view.health;
  const {accountIds, model, targetCostFen, targetOrders, history, crossAccount} = grant;
  const accounts = rows.map((row, i) => [accountIds[i], baseline.dailyReports.get(accountIds[i]).costFen,
    row.本场消耗分, row.日报缺失, row.明细缺失]);
  const templates = approved.map(({terms: t}) =>
    [t.accountId, t.edition, t.templateId, t.fingerprint, t.budgetFen, t.bidFen]);
  const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  // 序号只供本轮选择，比较对象本身，忽略表格排序和采集时刻。
  const ads = objects.map(({index, ...row}) => row).sort((a, b) => compare(a.accountId, b.accountId) ||
    compare(a.edition, b.edition) || compare(a.id, b.id));
  return createHash('sha256').update(JSON.stringify([baseline.identity, totals, canIncrease, room.learningKey,
    model, targetCostFen, targetOrders, history, crossAccount, safetyEnabled, managedOnly,
    knowledge?.revision, knowledge?.local, knowledge?.read, knowledge?.admin, accounts, ads, templates.sort()])).digest('hex');
}

export function roomPlan(view, grant, at, templates, history) {
  const {accountIds, roomId, model, targetCostFen, targetOrders} = grant;
  const scope = managedRequest({action: 'start', roomId, accountIds, model, targetCostFen, targetOrders,
    ...(grant.growth && {growth: grant.growth})});
  if (!Array.isArray(view?.accounts)) throw changed();
  const accounts = new Map(view.accounts.map(row => [row?.accountId, row]));
  const accountId = accountIds.find(id => {
    const account = accounts.get(id);
    return account?.detail && account.stale === false && metric(account.costFen) !== null;
  }) ?? accountIds[0];
  const checked = inspectManaged(view, {...scope, accountId, targets: []}, at);
  const {room, baseline, input} = checked;
  checked.canIncrease &&= accountIds.every(id => {
    const account = accounts.get(id);
    return account.costFen !== null || confirmedNoRecord(account, baseline.reports.get(id).fen, room, view.asOf, at);
  });
  const {canIncrease} = checked;
  if (!timestamp(view.asOf) || view.asOf > at || at - view.asOf >= intervalMs || !timestamp(view.health.directoryAt)) throw changed();
  const summary = JSON.parse(input);
  delete summary.当日授权对象;
  const observations = observationIndex(view, room, at - intervalMs);
  const objects = [], accountNumbers = new Map();
  const rows = accountIds.map((id, i) => {
    const account = accounts.get(id);
    const {detail, detailAt} = account;
    if (roomDetailIssue(account)) throw changed();
    const report = baseline.reports.get(id);
    const missing = report.fen === 0 && account.costFen === null && account.costAt === null;
    const data = {序号: i + 1, 本场消耗分: report.fen, 本场消耗观测时间毫秒: report.at, 当日广告: []};
    if (missing) {
      data.日报缺失 = true;
      baseline.dailyReports.get(id).costQueriedAt = account.costQueriedAt;
    }
    const complete = belongs(detail, id) && !account.detailPartial && !account.detailOmitted && detail.partial === false &&
      !detail.truncated && ['standard', 'marketing', 'tasks', 'materials'].every(key => Array.isArray(detail[key])) &&
      timestamp(detailAt) && detailAt >= room.startedAt && detailAt <= view.asOf && at - detailAt < intervalMs &&
      beijingDay(detailAt) === beijingDay(at);
    if (!complete && (missing || zeroSpendWithoutDetail(account, report.fen) && account.costAt <= view.asOf)) {
      return {...data, 明细缺失: true};
    }
    if (!complete || !missing && (account.stale !== false || account.costAt > view.asOf)) throw changed();
    if (!missing && !observations.blocked(id)) accountNumbers.set(id, i + 1);
    baseline.dailyReports.get(id).detailAt = detailAt;
    data.当日明细采集时间毫秒 = detailAt;
    const policy = managedPolicyFor(view, room, id);
    data.当日广告 = advertisements(account, room, scope, canIncrease && !!scope.growth, missing, objects, policy, observations);
    return data;
  });
  const approved = canIncrease && !grant.growth && !view.health.managedOnly ? catalog(templates, room, accountNumbers, at) : [];
  const cards = approved.map(({template}, i) => ({序号: i + 1, 广告户序号: accountNumbers.get(template.accountId),
    版本: template.edition === 'standard' ? '智擎版' : '标准版', 日预算分: template.budgetFen, 出价分: template.bidFen,
    自动出价: template.bidFen === null, 发布时开启: false}));
  const waiting = !cards.length && objects.some(row => row.waiting) && !objects.some(row => row.actions.length);
  const readings = roomReadings(view, grant, checked, rows, objects, approved);
  const decide = reply => decision(view, scope, at, objects, approved, reply);
  if (grant.growth) {
    const plan = strategyPlan({view, checked, grant, at, objects, history, readings});
    for (const account of rows) {
      for (const ad of account.当日广告) {
        delete ad.允许操作;
        delete ad.可调预算分;
        delete ad.可调出价分;
        delete ad.可选增幅百分比;
      }
    }
    function judge(reply) {
      try { return plan.judge(reply, decide); }
      catch (error) {
        if (error instanceof InvalidStrategyReply) throw new InvalidRoomReply();
        throw error;
      }
    }
    const guide = grant.growth.autonomous === true
      ? context + '自主调控时，结合本轮可用经验、目标进度、相邻核算窗口和对应广告表现，区分预算将尽、出价受限与成本恶化。'
        + '逐档核对候选与额度，选择能解决当前问题且风险较低的方案。额度只是上限，不要求用完。历史经验不能代替本场证据。'
      : context;
    return {input: serialize({...summary, ...plan.summary}, rows, [], true), waiting, baseline,
      instructions: guide + strategyInstructions, directInstructions: guide + strategyPrompt,
      readings: plan.evidence, strategyEvidence: plan.evidence, judge, decide: reply => judge(reply).choice};
  }
  const project = Object.hasOwn(view.health, 'managedPolicy');
  const modelInput = serialize({...summary, 允许放量: false}, rows, cards, project);
  const limits = '可调预算上限分、可调出价上限分均为闭区间上限，按上述下限取值并排除原值。不得超出表中各项限制。';
  return {input: modelInput, instructions: project ? instructions + limits : instructions,
    waiting, readings, baseline, decide};
}
