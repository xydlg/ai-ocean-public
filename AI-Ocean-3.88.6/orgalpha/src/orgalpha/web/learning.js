import {decimal, orderReading, readGoal, roomMoney} from './insights.js';
import {archivedActivity} from './archive.js';
import {blindView, experimentOverview} from './experiment-view.js';

const pages = {sessions: '场次学习', cards: '总经验', more: '更多'};
const tools = {health: '健康看板', funnel: '学习漏斗', replay: '回测与影子', settings: '历史辅助'};
const factSources = {state: '工作台观测', archive: '归档记录', unknown: '早期记录，来源待核'};
const goalSources = {personal: '个人目标', ad: '广告目标', manual: '人工标注', analysis: '只读分析', managed: '托管', creation: '新建投放', legacy: '历史目标'};
const strategyModes = {shadow: '影子观察', manual: '人工确认', first: '首次放量', continuous: '连续放量'};
const strategyStates = {hold: '维持', shadow: '影子观察，未执行', pending: '待人工批准', approved: '已批准，待核实',
  verified: '已执行并核实', failed: '未完成', expired: '方案已过期', skipped: '已跳过'};
const lessonKinds = {observe: '观察经验', hold: '等待经验', failure: '失败经验', action: '达标经验'};
const shadowRule = '直播阶段相邻或调整幅度相近的宽松匹配仅用于影子预测，不参与正式验证或投放决策。';
const referenceRule = '来源场不计分。同一版本至少有 3 场独立支持、有效性达到 60 分、置信度达到 30 分，且通过近期表现及冲突检查，才可引用。';
const trustRule = '标为可信还需至少 8 场独立验证、有效性达到 75 分、置信度达到 65 分。';
const invalidation = '最近两场失准时停止引用，连续三场失准时暂停，连续五场失准时归档。超过 60 天未验证的经验等待近期独立证据。';
const holdout = '留出对照只采用两项目标完全一致、事先记录的预测。最近三场误差均增加且平均增幅达到 5 个百分点时，转为观察中并停止引用。';
const roles = {source: '来源', support: '支持', against: '反例', withdrawn: '撤回验证', previous: '旧版验证'};
const lifecycleKinds = {source: '提取经验', version: '版本变更', validated: '独立验证', revised: '证据订正',
  withdrawn: '撤回证据', restored: '恢复验证'};
const operatorSources = {manual: '已核实人工操作', platform: '平台操作日志'};
const operatorStates = {ready: '可比较', pending: '待核算', unavailable: '未纳入', confounded: '存在干扰'};
const costChanges = {lower: '成本下降', higher: '成本上升', equal: '成本持平', zero: '有消耗零次付费', unknown: '成本无法比较'};
const backupStates = {pending: '等待备份', syncing: '备份中', ready: '已备份', error: '备份失败'};
const backupErrors = {conflict: '版本冲突，请核对本机和中心备份。', incomplete: '上次备份尚未完成。',
  integrity: '备份校验未通过，请保留本机记录并核对中心备份。', permission: '请核对设备授权。',
  network: '无法连接中心，请检查网络。', throttled: '中心限流，请等待重试。', storage: '请检查本机存储空间和文件权限。'};
const publicationStates = {pending: '等待发布', ready: '已发布', error: '发布失败'};
const deviceStates = {active: '使用中', suspended: '已暂停', expired: '已到期'};
const states = {LIVING: '在播', PAUSE: '暂停', END: '已下播'};
const phases = {observed: '观察', hold: '维持', failed: '失败', skipped: '跳过', decided: '已决策', verified: '已核实', unconfirmed: '待核实'};
const origins = {analysis: '只读分析', managed: '托管', manual: '人工', creation: '新建投放'};
const editions = {marketingProject: '营销项目', project: '项目（版别待核）', room: '整场', standard: '智擎项目', marketing: '标准版单元', task: '定向溢价任务', mixed: '跨版'};
const actions = {observe: '观察', hold: '维持', pause: '暂停', enable: '开启', adjust: '调幅', budget: '调整预算', bid: '调整出价', create: '新建'};
const agentKinds = {decision: '决策', experience: '候选经验', review: '复盘'};
const agentSources = {mcp: 'MCP', desktop: '桌面端'};
const agentResults = {pending: '待核算', within: '成本达标', over: '成本超标', zero: '零实单', unknown: '证据不足',
  confounded: '存在干扰', corrected: '数据已订正'};
const validationStates = {observation: '仅供观察', candidate: '待验证', preliminary: '初步支持', validated: '已验证', disputed: '有争议'};
const validationTones = {preliminary: 'info', validated: 'live', disputed: 'warn'};
const patternScopes = {personal: '同主播', team: '跨主播'};
const patternTiers = {stable: '稳定', reference: '可参考', emerging: '初步规律', single: '单场', disputed: '有争议'};
const patternKinds = {adjacentCost: '相邻场成本', adjacentPace: '相邻场付费速度', recovery: '零次付费后恢复', spendPace: '消耗与付费速度',
  openingCost: '开场成本', lateCost: '尾段成本', actionCost: '操作前后成本', actionPace: '操作前后付费速度'};
const patternUsage = {single: '仅作个案参考，需更多场次核对。', emerging: '提示可能的规律，先核对本场条件。',
  reference: '作为辅助依据，同时核对反例。', stable: '优先参考，仍需核对本场数据。', disputed: '仅作反例提示，避免据此推断本场表现。'};
const patternOptions = {
  scope: ['经验范围', {'': '全部主播', ...patternScopes}],
  tier: ['经验级别', {'': '全部级别', ...patternTiers}],
  kind: ['经验类型', {'': '全部类型', ...patternKinds}],
};
const practiceViews = {episodes: '实战案例', lessons: '操作归纳', sequences: '决策回放', strategies: '决策归纳'};
const practiceCases = view => view === 'episodes' || view === 'sequences';
const wholeDecision = view => view === 'sequences' || view === 'strategies';
const practiceStrategies = {scale: '放量', control: '控耗', switch: '切换', recover: '恢复', rollback: '回调',
  test: '试投', mixed: '综合', closing: '收尾', managed: '托管'};
const decisionSignals = {favorable: '改善信号', adverse: '风险信号', neutral: '信号待核'};
const practiceKinds = {bidUp: '上调出价', bidDown: '下调出价', budgetUp: '上调预算', budgetDown: '下调预算',
  enable: '开启', pause: '暂停', rateUp: '上调溢价比例', rateDown: '下调溢价比例', mixed: '组合操作'};
const practiceSources = {...operatorSources, managed: '已核实托管操作'};
const practiceQualities = {comparable: '可比较', observed: '仅观察', incomplete: '证据不足'};
const practiceTiers = {...patternTiers, single: '单次 · 仅观察', observation: '仅观察'};
const practiceUsage = {
  stable: '先核对本场数据、操作前状态和反例，条件相近时优先参考。',
  reference: '同阶段、同类条件下可辅助判断，先核对反例。',
  emerging: '证据仍少，只提示复查同类条件。',
  disputed: '结论有分歧，先核对反例，暂停作为正向依据。',
  single: '仅有一份独立证据，单次仅观察，需其他开播日或主播继续验证。',
  observation: '缺少可独立计票的证据，仅回看操作和数据缺口。',
};
const practiceWindows = {ready: '可比较', partial: '时长不足', missing: '缺少读数', interference: '存在干扰',
  corrected: '此窗口有订正', uncertain: '条件待核'};
const practiceOutcomes = {support: '支持', against: '反例', observed: '仅观察'};
const decisionOutcomes = {...practiceOutcomes, support: '正例'};
const practiceReasons = {unknown: '未记录操作原因', scale: '主动放量', control: '控制消耗', stopLoss: '止损',
  test: '试探调整', recover: '恢复投放', closing: '下播收尾', other: '其他'};
const practiceMinutes = [3, 5, 10, 20, 30];
const practicePageSize = 20;
const practiceReadLimit = 50;
const practiceBatchSize = 4 * practiceReadLimit;
const practiceSteps = {
  bid: item => item.action === 'bid',
  budget: item => item.action === 'budget' && item.next > item.previous,
};
function practiceScene(row) {
  if (!row.strategy || !row.summary) return null;
  const match = /场景复核｜(开场|中段|尾段)｜(放量|控耗|切换|恢复|回调|试投)｜(已有转化|消耗无转化|无消耗)｜(改善提示|风险提示|改善复现|风险复现|存在分歧)｜([1-9]\d{0,5})｜(\d{1,6})｜(\d{1,6})｜([1-9]\d{0,5})$/u.exec(row.summary);
  if (!match) return null;
  const [, stage, action, before, level, votes, positive, negative, anchors] = match;
  if (action !== practiceStrategies[row.strategy] || stage !== {opening: '开场', steady: '中段', late: '尾段'}[row.stage] ||
      Number(positive) + Number(negative) !== Number(votes) || Number(anchors) > Number(votes)) return null;
  const label = stage + ' · ' + before + '后' + action;
  const stats = anchors + ' 位主播，' + votes + ' 份独立样本中有 ' + positive + ' 份改善、' + negative + ' 份走弱';
  return {level, label, stats, summary: row.summary.slice(0, match.index).trimEnd()};
}

const practiceMatches = {
  sceneRisk: row => practiceScene(row)?.level.startsWith('风险'),
  sceneGain: row => practiceScene(row)?.level.startsWith('改善'),
  sceneConflict: row => practiceScene(row)?.level === '存在分歧',
  bid: row => row.changes.some(practiceSteps.bid),
  budget: row => row.changes.some(practiceSteps.budget),
  sequence: row => row.changes.length > 1,
  joint: row => !!row.jointDirection,
  reference: row => ['stable', 'reference'].includes(row.tier),
  support: row => row.outcome === 'support' || row.support > 0,
  against: row => row.outcome === 'against' || row.against > 0,
  observed: row => row.outcome === 'observed' || row.observed > 0,
  adverse: row => row.outcome === 'observed' && row.risk === 'adverse' || row.adverse > 0,
};
const filterPractice = query => !!(query.match || wholeDecision(query.view) && query.strategy);
const teamHistory = action => ['sessionReviews', 'experiencePatterns', 'operatorLessons'].includes(action);
const rateDeltas = [-5, -4, -3, -2, -1, 1, 2, 3, 4, 5];
const rateText = value => (value < 0 ? '下调 ' : '上调 ') + Math.abs(value) + ' 个百分点';
const missingRate = row => row.action === 'adjust' && !rateDeltas.includes(row.rateDelta);
const amountAction = action => action === 'budget' || action === 'bid';
const positiveFen = value => Number.isSafeInteger(value) && value > 0;
const missingAmount = row => amountAction(row.action) &&
  (!positiveFen(row.previousFen) || !positiveFen(row.nextFen) || row.previousFen === row.nextFen);
const completeChange = row => !missingRate(row) && !missingAmount(row);
const eligible = card => card.eligible && completeChange(card.condition);
const stages = {opening: '开播不足 30 分钟', steady: '开播 30 至不足 120 分钟', late: '开播满 120 分钟'};
const weekGroups = {'': '每天', weekday: '周一至周五', weekend: '周六、周日'};
const openingPeriods = {'': '不限时段', night: '凌晨 0 至 6 时', morning: '上午 6 至 12 时',
  afternoon: '下午 12 至 18 时', evening: '晚间 18 至 24 时'};
const bands = {zero: '零次付费', within: '成本达标', over: '成本超标', unknown: '证据不足'};
const stances = {within: '预计成本达标', over: '预计有超标风险'};
const statuses = {candidate: '候选', validating: '验证中', active: '生效', trusted: '可信', watch: '观察中', paused: '已暂停', archived: '已归档'};
const axes = {effectiveness: '有效性', confidence: '置信度', relevance: '相关性', recency: '时效性', risk: '风险', utility: '留出效用'};
const reviews = {correct: '有效判断', incorrect: '偏差与不足', alternatives: '可选做法', confounders: '干扰因素', invalidation: '失效条件'};
const methods = {baseline: '本场基线', similar: '相似场次', knowledge: '知识库'};
const sources = {model: 'GPT 初判', comparison: 'GPT 历史复核', baseline: '本场程序外推'};
const experiments = {baseline: '只看本场', similar: '加入相似案例', knowledge: '加入已验证经验与反例'};
const pairs = {similarVsBaseline: '相似场次与本场基线', knowledgeVsBaseline: '知识库与本场基线', knowledgeVsSimilar: '知识库与相似场次'};
const transitions = {pause: '暂停', archive: '归档', restore: '恢复并复核', merge: '合并'};
const trials = {control: '对照组', assisted: '历史辅助组'};
const numeric = new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 2});
const missing = '未记录';
const scoreText = value => Number.isFinite(value) ? number(value) + ' 分' : '暂未评分';
const signed = value => (value > 0 ? '+' : '') + number(value);
const operatorNotice = '按整场核算，归因付费延迟回传可能影响分段结果，不能据此认定单笔操作或广告贡献。';
const matchingRule = '目标付费成本和目标归因付费次数必须精确匹配。';
const conversionError = '归因付费次数平均绝对误差';
const maturity = '整场消耗和广告归因付费次数核算至下播，至少在下播 15 分钟后复采，才计为已成熟。';
const byId = id => document.getElementById(id);
const newQuery = text => ({text, values: [], page: 0});
const validId = id => typeof id === 'string' && /^[1-9]\d{0,31}$/u.test(id);
const fingerprint = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const validTime = at => Number.isSafeInteger(at) && at > 0 && at <= 8.64e15;
const fresh = (at, now) => validTime(at) && at <= now && now - at < 300_000;
const metric = value => Number.isSafeInteger(value) && value >= 0;
const money = fen => roomMoney(fen) ?? missing;
const number = value => Number.isFinite(value) ? numeric.format(value) : missing;
const estimate = fen => Number.isFinite(fen) && fen >= 0 ? money(Math.round(fen)) : missing;
const pointsDelta = value => Number.isFinite(value) ? number(value * 100) + ' 个百分点' : '无法计算';
const percent = value => Number.isFinite(value) ? number(value * 100) + '%' : '无法计算';
const text = value => typeof value === 'string' && value.trim() ? value : missing;
const label = (dictionary, key) => Object.hasOwn(dictionary, key) ? dictionary[key] : missing;
const known = (map, key) => typeof key === 'string' && Object.hasOwn(map, key);
const stageAt = (start, at) => at - start < 1_800_000 ? 'opening' : at - start < 7_200_000 ? 'steady' : 'late';
const array = values => Array.isArray(values) ? values : [];
const name = row => row.anchorName || row.awemeId;
const roomRef = ({roomId, roomToken}) => ({roomId, roomToken});
const goal = row => row.targetCostFen && row.targetOrders ? money(row.targetCostFen) + '/次 · ' + number(row.targetOrders) + ' 次' : '未设置';
const outcome = row => row ? money(row.spendFen) + ' · ' + number(row.orders) + ' 次' : missing;
const sameGroup = (a, b) => a.awemeId === b.awemeId && a.accountIds.length === b.accountIds.length &&
  a.accountIds.every(id => b.accountIds.includes(id));

function cost(fen, orders) {
  if (!metric(fen) || !metric(orders)) return missing;
  if (!orders) return '零次付费';
  if (!fen) return '无消耗';
  const quantity = BigInt(orders);
  return money(Number((BigInt(fen) + quantity / 2n) / quantity));
}

function windowCost(row) {
  if (row.orders === 0) return row.spendFen ? '零次付费，无法计算成本' : '无消耗、无归因付费';
  if (row.spendFen === 0) return '无消耗，暂不比较成本';
  return '付费成本 ' + cost(row.spendFen, row.orders);
}

function bandFor(session) {
  const paired = session.paired;
  if (!paired) return 'unknown';
  if (!paired.orderCount) return 'zero';
  if (!session.targetCostFen || !paired.spendFen) return 'unknown';
  return BigInt(paired.spendFen) <= BigInt(session.targetCostFen) * BigInt(paired.orderCount) ? 'within' : 'over';
}

function element(tag, cls, ...children) {
  const node = document.createElement(tag);
  node.className = cls;
  node.append(...children.filter(child => child != null));
  return node;
}

const strong = value => element('strong', '', value);
const hint = value => element('p', 'form-message', value);
const group = (...children) => element('div', 'learning-group', ...children);
const stack = (...children) => element('div', 'learning-stack', ...children);
const heading = (...children) => element('div', 'section-heading', ...children);
const title = value => element('h3', '', value);
const section = (name, ...children) => element('section', 'learning-section', title(name), ...children);
const field = (name, input) => element('label', 'control-field', name, input);
const badge = (name, tone) => element('span', tone ? 'tag tag-' + tone : 'tag', name);
const empty = value => element('p', 'empty', value);
const fold = (name, ...children) => element('details', 'learning-fold', element('summary', '', name), ...children);
const control = (label, checked) => element('label', 'control-check',
  Object.assign(element('input', ''), {type: 'checkbox', checked, autocomplete: 'off'}), label);
const editor = (...children) => element('div', 'learning-fields', ...children);
const valueCell = (name, value) => element('div', '', element('dt', '', name), element('dd', '', value ?? missing));
const metrics = values => element('dl', 'learning-metrics', ...Object.entries(values).map(([k, v]) => valueCell(k, v)));
const facts = values => element('dl', 'learning-facts', ...Object.entries(values).map(([k, v]) => valueCell(k, v)));

function button(name, click, cls = 'button') {
  return Object.assign(element('button', cls, name), {type: 'button', onclick: click});
}

function select(entries, value) {
  const options = Object.entries(entries).map(([id, name]) => new Option(name, id));
  return Object.assign(element('select', '', ...options), {value, autocomplete: 'off'});
}

function input(value, maxLength, placeholder, type = 'text') {
  return Object.assign(element(type === 'textarea' ? 'textarea' : 'input', ''), {
    ...(type === 'textarea' ? {rows: 3} : {type}), value: value ?? '', maxLength, placeholder, autocomplete: 'off',
  });
}

function form(buttonText, save, ...fields) {
  const submit = Object.assign(element('button', 'button primary', buttonText), {type: 'submit'});
  const body = element('form', 'learning-stack', ...fields, group(submit));
  body.onsubmit = event => {
    event.preventDefault();
    if (event.isTrusted && !submit.disabled) save();
  };
  return {body, submit};
}

function targets(row, required) {
  const cost = input(row.targetCostFen ? decimal(row.targetCostFen) : '', 20, '最多两位小数');
  const orders = input(row.targetOrders, 16, '本场总付费次数');
  cost.inputMode = 'decimal';
  orders.inputMode = 'numeric';
  cost.required = orders.required = required;
  const node = editor(field('目标付费成本（元/次）', cost), field('目标归因付费次数（次）', orders));
  function read() {
    if (!required && !cost.value.trim() && !orders.value.trim()) return {targetCostFen: null, targetOrders: null};
    const result = readGoal(cost.value, orders.value);
    if (!result) {
      cost.setCustomValidity('请同时填写正数成本（最多两位小数）和正整数付费次数，且合计金额须在安全范围内。');
      cost.reportValidity();
    }
    return result;
  }
  node.oninput = () => cost.setCustomValidity('');
  return {node, read};
}

function table(name, columns, rows) {
  const header = element('tr', '', ...columns.map(title => Object.assign(element('th', '', title), {scope: 'col'})));
  const body = rows.map(row => element('tr', '', ...row.map((value, index) => {
    const cell = element('td', '', value ?? missing);
    if (index === row.length - 1 && row.length < columns.length) {
      cell.colSpan = columns.length - index;
      cell.dataset.label = '说明';
    } else cell.dataset.label = columns[index];
    return cell;
  })));
  const node = element('table', 'learning-table', element('thead', '', header), element('tbody', '', ...body));
  node.setAttribute('aria-label', name);
  return node;
}

function directory(snapshot, operator, now) {
  if (snapshot?.company !== 'orgalpha' || snapshot.version !== '2.0' || snapshot.health?.directoryReady !== true ||
      !fresh(snapshot.asOf, now) || !fresh(snapshot.health.directoryAt ?? snapshot.asOf, now) || snapshot.health.directoryAt > snapshot.asOf ||
      !Array.isArray(snapshot.accounts) || !Array.isArray(snapshot.rooms) ||
      operator && (!Array.isArray(operator.viewIds) || operator.status !== 'active' || operator.expiresAt != null && operator.expiresAt <= now)) return null;
  if (snapshot.health.collectorError || snapshot.rooms.some(row => !validId(row?.roomId) ||
      row.company !== undefined && row.company !== 'orgalpha')) return null;
  const demo = snapshot.demo === true;
  const policy = demo ? null : snapshot.health.knowledge;
  if (policy != null && (!fingerprint(policy.revision) || ![policy.admin, policy.local, policy.read].every(value => typeof value === 'boolean') ||
    policy.admin && (!policy.local || !policy.read))) return null;
  const admin = policy?.admin === true;
  const central = policy?.read === true;
  const local = demo || policy?.local === true && snapshot.health.ordersEnabled === false;
  const contribution = array(snapshot.health.agentContribution);
  if (!local && !central && !contribution.length) return null;
  const accounts = new Map();
  for (const account of snapshot.accounts) {
    const {accountId, awemes} = account;
    if (!validId(accountId) || accounts.has(accountId) || account.company && account.company !== 'orgalpha' ||
        !Array.isArray(awemes)) return null;
    const links = new Set();
    for (const item of awemes) {
      if (!item?.awemeId || links.has(item.awemeId) || item.company && item.company !== 'orgalpha' ||
          item.accountId && item.accountId !== accountId) return null;
      if (item.valid !== false) links.add(item.awemeId);
    }
    accounts.set(accountId, [...links].sort());
  }
  const agentAccounts = ids => Array.isArray(ids) && new Set(ids).size === ids.length &&
    ids.every(id => accounts.has(id) && (!operator || operator.viewIds.includes(id)));
  if (!agentAccounts(contribution)) return null;
  const key = JSON.stringify([demo, admin, central, local, policy?.revision, snapshot.health.knowledgeAccountIds,
    contribution.toSorted(), snapshot.health.ordersEnabled,
    [...accounts].sort(), [...array(snapshot.controlAccountIds)].sort(), operator?.deviceId,
    operator?.viewIds, operator?.controlIds, operator?.managedIds]);
  const rooms = new Map(snapshot.rooms.map(row => [row.roomId, row]));
  if (rooms.size !== snapshot.rooms.length) return null;
  const agentGroup = (roomId, ids) => {
    if (!validId(roomId) || !agentAccounts(ids) || !ids.length) return false;
    const current = rooms.get(roomId);
    return !current || Array.isArray(current.accountIds) && ids.length === current.accountIds.length &&
      ids.every(id => current.accountIds.includes(id));
  };
  const visible = row => !!row?.awemeId && (row.company === undefined || row.company === 'orgalpha') && agentAccounts(row.accountIds) && row.accountIds.length &&
    row.accountIds.every(id => accounts.get(id).includes(row.awemeId));
  const room = row => {
    if (!visible(row) || !validId(row.roomId) || !validTime(row.startedAt)) return false;
    const current = rooms.get(row.roomId);
    return !current || current.startedAt === row.startedAt && Array.isArray(current.accountIds) && sameGroup(current, row) &&
      (!current.anchorName || current.anchorName === row.anchorName);
  };
  const report = row => {
    if (!visible(row) || !validTime(row.startedAt) || !agentGroup(row.roomId, row.accountIds)) return false;
    const current = rooms.get(row.roomId);
    return !current || current.awemeId === row.awemeId && current.startedAt === row.startedAt &&
      (!row.anchorId || !current.anchorId || current.anchorId === row.anchorId) && current.endedAt === row.endedAt;
  };
  const session = row => room(row) && row.company === 'orgalpha' && row.sourceMetric === 'ad' && row.scope === 'room' &&
    validAdReading(row, now, row.orderCount, row.sessionSpendFen) && row.paired?.through === row.orderAnalysis.through &&
    row.paired.orderCount === row.orderCount && row.paired.spendFen === row.sessionSpendFen &&
    Object.hasOwn(states, row.status) && metric(row.updatedAt) &&
    typeof row.roomToken === 'string' && /^[1-9]\d{0,15}\.[a-f0-9]{64}$/u.test(row.roomToken);
  const controls = new Set(array(snapshot.controlAccountIds));
  const logs = row => admin || row.accountIds.every(id => controls.has(id));
  const card = row => visible(row) && row.id && metric(row.version) && validId(row.sourceRoomId) &&
    row.condition && (row.operator !== true || logs(row)) &&
    (row.condition.accountId === null || row.accountIds.includes(row.condition.accountId) &&
      (controls.has(row.condition.accountId) || row.operator === true && admin));
  return {key, demo, admin, central, local, visible, room, session, card, controls, logs, agentAccounts, agentGroup, report,
    canReadArchive: row => logs(row) && rooms.has(row.roomId),
    ad: !demo && snapshot.health.ordersEnabled === false,
    deviceId: operator?.deviceId, contribution,
    expiresAt: Math.min((snapshot.health.directoryAt ?? snapshot.asOf) + 300_000, operator?.expiresAt ?? Infinity)};
}

function validPatterns(rows, access) {
  return Array.isArray(rows) && rows.every(row => access.visible(row) && metric(row.totalRooms) && metric(row.rooms) &&
    Array.isArray(row.stages) && row.stages.length === 3 && row.stages.every((item, i) =>
      item?.stage === Object.keys(stages)[i] && metric(item.rooms) && metric(item.eligibleRooms) && item.rooms <= item.eligibleRooms));
}

function validAdReading(row, asOf, payments, spendFen) {
  const reading = orderReading(row, asOf, row.accountIds.length);
  return reading.source === 'ad' && reading.scope === 'room' && reading.count === payments &&
    reading.spendFen === spendFen && reading.costFen === row.orderAnalysis.costFen &&
    (!payments || !spendFen || metric(reading.costFen)) &&
    reading.targetCount === row.orderAnalysis.targetCount && reading.targetCostFen === row.orderAnalysis.targetCostFen;
}

const adPage = data => data?.source === 'ad' && data.scope === 'room' &&
  (data.company === undefined || data.company === 'orgalpha');

function validCentral(data, access, now) {
  if (data?.ok !== true || data.admin !== access.admin || !fresh(data.asOf, now) || !validPatterns(data.patterns, access) ||
      !Array.isArray(data.rooms) || !data.rooms.every(access.room) || !Array.isArray(data.cards)) return false;
  if (access.ad ? !adPage(data) || !data.cards.every(adPage) || !data.patterns.every(adPage) ||
      !data.rooms.every(row => validAdReading(row, data.asOf, row.orderAnalysis?.count, row.orderAnalysis?.spendFen)) :
      data.source === 'ad') return false;
  const {backup} = data;
  if (access.admin ? !validBackup(backup) : backup !== null) return false;
  const rooms = new Map(data.rooms.map(row => [row.roomId, row]));
  return rooms.size === data.rooms.length && data.cards.every(row => {
    const source = rooms.get(row?.sourceRoomId);
    if (!source || !access.visible(row) || !row.condition || !sameGroup(row, source) ||
        Object.hasOwn(row, 'operator') && row.operator !== true) return false;
    if (!access.ad) return true;
    const basis = source.orderAnalysis;
    return source.mature && !source.corrected && positiveFen(basis.targetCostFen) && positiveFen(basis.targetCount) &&
      row.condition.targetCostFen === basis.targetCostFen && row.condition.targetOrders === basis.targetCount &&
      ['active', 'trusted'].includes(row.status) && metric(row.support) && row.support >= 3 && metric(row.against);
  });
}

function validAgentOverview(data, access) {
  if (data?.ok !== true || data.admin !== access.admin || data.canRead !== access.central ||
      !access.agentAccounts(data.contributionIds) || data.canContribute !== (data.contributionIds.length > 0) ||
      !metric(data.queue?.pending) || !metric(data.queue.blocked) ||
      data.queue.lastError != null && typeof data.queue.lastError !== 'string' ||
      ![data.rows, data.cards, data.models].every(Array.isArray)) return false;
  if (access.ad && (!adPage(data) ||
      ![...data.cards, ...data.models, ...data.rows.map(row => row.outcome).filter(Boolean)]
        .every(item => item.source === 'ad' && item.scope === 'window'))) return false;
  const scope = new Set(data.contributionIds);
  if (scope.size !== access.contribution.length || !access.contribution.every(id => scope.has(id))) return false;
  if (!data.rows.every(row => access.agentGroup(row?.roomId, row?.accountIds) && data.canContribute &&
      row.accountIds.every(id => scope.has(id)) && (data.admin || !access.deviceId || row.deviceId === access.deviceId) &&
      Object.hasOwn(agentKinds, row.kind) && Object.hasOwn(actions, row.action) && validTime(row.at) &&
      (row.outcome === null || Object.hasOwn(agentResults, row.outcome?.status)))) return false;
  if (!data.canRead) return !data.cards.length && !data.models.length;
  return data.cards.every(row => access.agentGroup(row?.sourceRoomId, row?.accountIds) && Object.hasOwn(actions, row.action)) &&
    data.models.every(row => typeof row?.model === 'string' &&
      [row.decisions, row.evaluated, row.within, row.over, row.zero, row.rooms].every(metric));
}

function validReview(row, access, asOf) {
  const prose = value => typeof value === 'string';
  const lines = values => Array.isArray(values) && values.every(prose);
  return access.report(row) && validId(row.anchorId) && validAdReading(row, asOf, row.payments, row.sessionSpendFen) &&
    validTime(row.availableAt) && row.availableAt >= row.endedAt && row.availableAt <= asOf &&
    (!row.mature || !row.corrected && row.endedAt + 900_000 <= row.availableAt) &&
    row.costFen === (row.mature ? row.orderAnalysis.costFen : null) &&
    validTime(row.endedAt) && row.endedAt > row.startedAt && row.endedAt <= asOf &&
    [row.mature, row.corrected].every(value => typeof value === 'boolean') &&
    [row.sessionSpendFen, row.payments, row.costFen].every(value => value === null || metric(value)) &&
    [row.summary, row.lesson, row.nextCheck, row.operatorSummary, row.aiSummary].every(prose) &&
    lines(row.stages) && lines(row.limitations);
}

function validSessionReviews(data, access, now) {
  if (!access.ad || !adPage(data) || !access.central || data?.ok !== true || data.admin !== access.admin || !fresh(data.asOf, now) ||
      !metric(data.total) || typeof data.truncated !== 'boolean' || !Array.isArray(data.rows) || data.total < data.rows.length) return false;
  const rooms = new Map(data.rows.map(row => [row?.roomId, row]));
  if (rooms.size !== data.rows.length || data.truncated !== (data.rows.length < data.total)) return false;
  const prose = value => typeof value === 'string';
  return data.rows.every(row => {
    if (!validReview(row, access, data.asOf)) return false;
    const result = row.validation;
    if (!Object.hasOwn(validationStates, result?.status) || !prose(result.claim) || !prose(result.reason) ||
        !metric(result.support) || !metric(result.against) || !Array.isArray(result.supportRoomIds) ||
        !Array.isArray(result.againstRoomIds) || result.supportRoomIds.length !== Math.min(50, result.support) ||
        result.againstRoomIds.length !== Math.min(50, result.against)) return false;
    if (result.status !== 'observation' && (!row.mature || !result.claim) ||
        result.status === 'validated' && result.support < 3) return false;
    const ids = [...result.supportRoomIds, ...result.againstRoomIds];
    return new Set(ids).size === ids.length && ids.every(id => {
      const later = rooms.get(id);
      return validId(id) && later?.mature === true && row.anchorId === later.anchorId && sameGroup(row, later) &&
        later.startedAt > row.availableAt && row.orderAnalysis.targetCount === later.orderAnalysis.targetCount &&
        row.orderAnalysis.targetCostFen === later.orderAnalysis.targetCostFen;
    });
  });
}

function experiencePage(data, input, previous, access, now) {
  if (!access.ad || !adPage(data) || !access.central || data?.ok !== true || data.admin !== access.admin || !fresh(data.asOf, now) ||
      !metric(data.total) || !Array.isArray(data.rows) || !Array.isArray(data.sources)) return null;
  const {sessions, mature, groups, operators, windows} = data.coverage ?? {};
  if (![sessions, mature, groups, operators, windows?.[10], windows?.[20], windows?.[30]].every(metric) ||
      mature > sessions || operators > sessions) return null;
  const offset = input.offset ?? 0;
  if (offset && (previous?.rows.length !== offset || previous.total !== data.total ||
      JSON.stringify(previous.coverage) !== JSON.stringify(data.coverage))) return null;
  const count = offset + data.rows.length;
  if (count > data.total || data.total && !data.rows.length || data.truncated !== (count < data.total)) return null;
  const sources = new Map(offset ? previous.sources : []);
  const ids = new Set();
  for (const item of data.sources) {
    if (!access.report(item) || !validId(item.anchorId) || ids.has(item.roomId) || !validTime(item.endedAt) || item.startedAt >= item.endedAt ||
        !validTime(item.availableAt) || item.availableAt < item.endedAt + 900_000 || item.availableAt > data.asOf ||
        ![item.targetCostFen, item.targetCount].every(value => value === null || positiveFen(value))) return null;
    ids.add(item.roomId);
    const prior = sources.get(item.roomId);
    if (prior && !samePracticeSource(prior, item)) return null;
    sources.set(item.roomId, item);
  }
  const seen = new Set(offset ? previous.rows.map(row => row.id) : []);
  for (const row of data.rows) {
    if (!fingerprint(row?.id) || seen.has(row.id) || !Object.hasOwn(patternScopes, row.scope) ||
        !Object.hasOwn(patternTiers, row.tier) || !Object.hasOwn(patternKinds, row.kind) ||
        Object.keys(patternOptions).some(key => input[key] && row[key] !== input[key]) ||
        ![row.support, row.against, row.days, row.anchors].every(metric) || !validTime(row.lastAt) || row.lastAt > data.asOf ||
        ![row.anchorName, row.title, row.summary, row.nextCheck, row.caution].every(value => typeof value === 'string') ||
        !Array.isArray(row.evidence) || !row.evidence.length || !row.evidence.every(item =>
          typeof item?.support === 'boolean' && typeof item.anchorName === 'string' && typeof item.detail === 'string' &&
          validTime(item.at) && item.at <= data.asOf && Array.isArray(item.roomIds) && item.roomIds.length &&
          item.roomIds.every(id => ids.has(id)))) return null;
    if (row.kind === 'actionCost' || row.kind === 'actionPace') {
      if (![10, 20, 30].includes(row.minutes) || typeof row.action !== 'string') return null;
    }
    seen.add(row.id);
  }
  return {...data, sources, rows: offset ? [...previous.rows, ...data.rows] : data.rows};
}

function validDecision(row, primary) {
  const {objects, changes, linked, created, outcome, risk} = row;
  const measured = row.complete && primary?.during && primary.status !== 'corrected';
  if (row.checkpoints !== undefined && (!measured || !Array.isArray(row.checkpoints) || !row.checkpoints.length ||
      row.checkpoints.length >= changes.length || !row.checkpoints.every((p, i, points) => {
        const prior = points[i - 1], at = changes[p?.step - 1]?.at;
        return metric(p?.step) && p.step > (prior?.step ?? 1) && p.step <= changes.length && validTime(p.through) &&
          p.through > (prior?.through ?? row.at - 1) && p.through <= at && at - p.through <= 120_000 &&
          ['spendFen', 'payments'].every(key => metric(p[key]) && p[key] >= (prior?.[key] ?? 0) && p[key] <= primary.during[key]);
      }))) return false;
  if (row.reason?.code === 'closing' && row.strategy !== 'closing' || !Array.isArray(objects) || objects.length !== changes.length ||
      !objects.every(id => metric(id) && id > 0 && id <= 128) || ![linked, created].every(metric) || linked + created > 4096 ||
      typeof outcome !== 'string' || !Object.hasOwn(decisionOutcomes, outcome) ||
      typeof risk !== 'string' || !Object.hasOwn(decisionSignals, risk)) return false;
  if (!measured || ['closing', 'managed'].includes(row.strategy) || changes.some(item => item?.source === 'managed')) {
    return risk === 'neutral' && outcome === 'observed';
  }
  return outcome === 'observed' || row.quality === 'comparable' && risk === (outcome === 'support' ? 'favorable' : 'adverse');
}

function validPracticeEpisode(row, source, replay) {
  const segment = side => side === null || validTime(side?.from) && validTime(side.through) &&
    side.from >= source.startedAt && side.from < side.through && side.through <= source.endedAt &&
    metric(side.spendFen) && metric(side.payments);
  const pair = item => segment(item.before) && segment(item.after);
  const during = ({before, during, after}) => before && after ?
    segment(during) && during?.from === before.through && during.through === after.from : during === null;
  if (row.reason !== undefined && (!Object.hasOwn(practiceReasons, row.reason?.code) || !validTime(row.reason.updatedAt))) return false;
  if (!Array.isArray(row.changes) || !row.changes.length || !validTime(row.until) || !validTime(row.at) ||
      row.at < source.startedAt || row.at >= row.until || row.until > source.endedAt || row.at !== row.changes[0]?.at ||
      row.stage !== stageAt(source.startedAt, row.at) ||
      !Object.hasOwn(practiceQualities, row.quality) || ![row.corrected, row.complete].every(value => typeof value === 'boolean') ||
      !Array.isArray(row.windows) || row.windows.length !== practiceMinutes.length ||
      !row.windows.every((item, i) => item?.minutes === practiceMinutes[i] && Object.hasOwn(practiceWindows, item.status) &&
        pair(item) && (!replay || during(item)) &&
        (!item.before || item.before.through <= row.at) && (!item.after || item.after.from >= row.until) &&
        (item.status !== 'ready' || item.before && item.after && row.complete)) ||
      row.primary !== null && !practiceMinutes.includes(row.primary) ||
      row.baseline && (row.quality !== 'comparable' || row.primary !== row.baseline.minutes ||
        !row.baseline.before || !row.baseline.after || !pair(row.baseline))) return false;
  const primary = row.windows.find(item => item.minutes === row.primary);
  if (replay && !validDecision(row, primary)) return false;
  if ((row.quality === 'comparable') !== (primary?.status === 'ready' && primary.minutes >= 10)) return false;
  if (row.ownerEvidence !== undefined && (row.ownerEvidence !== 'historical' || row.complete ||
      row.windows.some(item => item.status === 'ready'))) return false;
  return row.changes.every((item, i) => {
    if (!validTime(item?.at) || item.at < row.at || item.at >= row.until || item.at < row.changes[i - 1]?.at ||
        !Object.hasOwn(practiceSources, item.source) || !['standard', 'marketing', 'marketingProject', 'project', 'task'].includes(item.edition) ||
        typeof item.compound !== 'boolean' || item.previous === item.next || item.compound &&
        (item.action !== 'bid' || ![item.rateBefore, item.rateAfter].every(metric)) ||
        !['budget', 'bid', 'adjust', 'enable', 'pause'].includes(item.action)) return false;
    const valid = item.action === 'enable' || item.action === 'pause' ? value => typeof value === 'boolean' : metric;
    return valid(item.previous) && valid(item.next);
  });
}

function validPracticeCounts(row, strategy) {
  const {episodes, actions, support, against, observed, favorable, adverse, jointDirection} = row;
  if (![episodes, actions, support, against, observed, row.days, row.anchors].every(metric) ||
      !episodes || actions < episodes || support + against + observed > episodes) return false;
  if (jointDirection !== undefined && (row.kind !== 'mixed' || !['up', 'down'].includes(jointDirection) || actions < 2 * episodes)) return false;
  if (!strategy) return row.kind !== 'mixed' || !!jointDirection || !support && !against;
  return [favorable, adverse].every(metric) && favorable + adverse <= episodes &&
    favorable >= support && adverse >= against && favorable + adverse >= episodes - observed &&
    (!['closing', 'managed'].includes(row.strategy) || !favorable && !adverse);
}

function practicePage(data, input, access, now) {
  if (!access.ad || !adPage(data) || !access.central || !Object.hasOwn(practiceViews, input.view) || data?.ok !== true || data.admin !== access.admin || !fresh(data.asOf, now) ||
      !metric(data.total) || !Array.isArray(data.rows) || !Array.isArray(data.sources)) return null;
  const {sessions, mature, withLogs, actions, episodes, comparable, observed, incomplete, windows} = data.coverage ?? {};
  const remaining = data.total - (input.offset ?? 0);
  if (![sessions, mature, withLogs, actions, episodes, comparable, observed, incomplete,
    ...practiceMinutes.map(minutes => windows?.[minutes])].every(metric) || mature > sessions || withLogs > sessions ||
      comparable + observed + incomplete !== episodes || actions < episodes ||
      data.rows.length !== Math.min(Math.max(remaining, 0), input.limit ?? practicePageSize) || data.truncated !== (remaining > data.rows.length)) return null;
  const sources = new Map();
  for (const row of data.sources) {
    if (!access.report(row) || !validId(row.anchorId) || sources.has(row.roomId) || !validTime(row.endedAt) || row.startedAt >= row.endedAt ||
        !validTime(row.availableAt) || row.availableAt < row.endedAt + 900_000 || row.availableAt > data.asOf ||
        ![row.targetCostFen, row.targetCount].every(value => value === null || positiveFen(value)) ||
        input.awemeId && row.awemeId !== input.awemeId || input.roomId && row.roomId !== input.roomId) return null;
    sources.set(row.roomId, row);
  }
  const ids = new Set(), used = new Set();
  const decision = wholeDecision(input.view);
  for (const row of data.rows) {
    if (!fingerprint(row?.id) || ids.has(row.id) || typeof row.anchorName !== 'string' ||
        (decision ? typeof row.strategy !== 'string' || !Object.hasOwn(practiceStrategies, row.strategy) : Object.hasOwn(row, 'strategy')) ||
        !Object.hasOwn(practiceKinds, row.kind) || !Object.hasOwn(stages, row.stage) ||
        ['kind', 'stage', 'scope', 'tier', 'quality'].some(key => input[key] && input[key] !== row[key])) return null;
    ids.add(row.id);
    if (practiceCases(input.view)) {
      const source = sources.get(row.roomId);
      if (!source || !validPracticeEpisode(row, source, decision)) return null;
      used.add(row.roomId);
      continue;
    }
    if (!Object.hasOwn(patternScopes, row.scope) || !Object.hasOwn(practiceTiers, row.tier) ||
        !validPracticeCounts(row, decision) ||
        ![row.title, row.summary, row.nextCheck, row.caution].every(value => typeof value === 'string') ||
        !validTime(row.lastAt) || row.lastAt > data.asOf || !Array.isArray(row.evidence) || !row.evidence.length ||
        !row.evidence.every(item => {
          const source = sources.get(item?.roomId);
          used.add(item?.roomId);
          return source && fingerprint(item.episodeId) && Object.hasOwn(practiceOutcomes, item.outcome) &&
            stageAt(source.startedAt, item.at) === row.stage &&
            validTime(item.at) && item.at >= source.startedAt && item.at < source.endedAt;
        })) return null;
  }
  return used.size === sources.size ? {...data, sources} : null;
}

function samePracticeSource(a, b) {
  return a && b && a.anchorId === b.anchorId && sameGroup(a, b) && a.startedAt === b.startedAt &&
    a.endedAt === b.endedAt && a.availableAt === b.availableAt && a.targetCostFen === b.targetCostFen && a.targetCount === b.targetCount;
}

function appendPracticePage(previous, page, offset, now) {
  if (!previous?.truncated || !fresh(previous.asOf, now) || previous.asOf > page.asOf ||
      previous.total !== page.total || previous.rows.length !== offset ||
      JSON.stringify(previous.coverage) !== JSON.stringify(page.coverage)) return null;
  const sources = new Map(previous.sources);
  for (const [id, source] of page.sources) {
    if (sources.has(id) && !samePracticeSource(sources.get(id), source)) return null;
    sources.set(id, source);
  }
  const rows = [...previous.rows, ...page.rows];
  if (new Set(rows.map(row => row.id)).size !== rows.length) return null;
  return {...page, rows, sources, asOf: previous.asOf};
}

function validPermissions(data, input) {
  const ids = rows => Array.isArray(rows) && new Set(rows).size === rows.length && rows.every(validId);
  if (data?.ok !== true || !metric(data.version) || !Array.isArray(data.operators) ||
    !data.operators.every(row => typeof row?.deviceId === 'string' && row.deviceId && typeof row.name === 'string' &&
      Object.hasOwn(deviceStates, row.status) && ids(row.viewIds) && ids(row.accountIds) && fingerprint(row.confirmation)) ||
    new Set(data.operators.map(row => row.deviceId)).size !== data.operators.length) return false;
  if (!['grant', 'agentGrant'].includes(input.action)) return true;
  const updated = data.operators.find(row => row.deviceId === input.deviceId);
  return data.version > input.version && updated?.accountIds.length === input.accountIds.length &&
    updated.accountIds.every(id => input.accountIds.includes(id));
}

function validFunnel({funnel, sessions, asOf}, access) {
  if (funnel === undefined) return true;
  const counts = (row, fields) => fields.every(key => metric(row?.[key]));
  const stages = rows => Array.isArray(rows) && rows.every(row => typeof row?.code === 'string' &&
    typeof row.label === 'string' && counts(row, ['rooms', 'points']));
  const compared = row => counts(row, ['improved', 'worse', 'tied']) && (row.delta === null || Number.isFinite(row.delta));
  const error = n => n === null || Number.isFinite(n) && n >= 0;
  const rooms = new Map(sessions.map(row => [row.roomId, row]));
  const group = row => Array.isArray(row.roomIds) && row.roomIds.length === row.rooms &&
    new Set(row.roomIds).size === row.rooms && row.roomIds.every(id => rooms.has(id) && sameGroup(rooms.get(id), row));
  return stages(funnel?.stages) && stages(funnel.losses) && stages(funnel.decisions) &&
    funnel.decisions.every(row => counts(row, ['count', 'within', 'over'])) &&
    counts(funnel.experience, ['cards', 'validated', 'eligible', 'paused', 'archived', 'watch', 'adopted', 'compared']) &&
    compared(funnel.experience) && Array.isArray(funnel.anchors) && funnel.anchors.every(row => access.visible(row) && group(row) &&
      counts(row, ['rooms', 'points', 'comparable']) && error(row.spendMaeFen) && error(row.ordersMae) && compared(row)) &&
    Array.isArray(funnel.withdrawn) && funnel.withdrawn.every(row => access.visible(row) && validId(row.roomId) &&
      Object.hasOwn(factSources, row.source) && validTime(row.asOf) && row.asOf <= asOf &&
      typeof row.reason === 'string' && metric(row.points)) &&
    sessions.every(row => counts(row.learningStatus, ['liveFacts', 'pairedFacts', 'goalFacts', 'points', 'comparable']));
}

function validOverview(data, access, now) {
  return data?.ok === true && access.local && adPage(data) && data.demo === access.demo && fresh(data.asOf, now) && data.health &&
    (data.patterns === undefined || validPatterns(data.patterns, access)) &&
    Array.isArray(data.controlAccountIds) && data.controlAccountIds.every(id => access.controls.has(id)) &&
    Array.isArray(data.sessions) && data.sessions.every(access.session) &&
    new Set(data.sessions.map(row => row.roomId)).size === data.sessions.length &&
    validFunnel(data, access) &&
    Array.isArray(data.cards) && data.cards.every(access.card) &&
    data.sessions.every(row => !row.operatorSummary || access.logs(row)) &&
    Array.isArray(data.diagnostics?.bias) && data.diagnostics.delay && data.diagnostics.bias.every(row =>
      data.sessions.some(session => row.awemeId === session.awemeId)) &&
    Array.isArray(data.diagnostics.adoptions) && data.diagnostics.adoptions.every(row =>
      data.cards.some(card => card.id === row.id && card.version >= row.version)) &&
    Array.isArray(data.settings) && data.settings.every(row => access.visible(row) &&
      data.sessions.some(session => session.roomId === row.roomId && session.identified &&
        session.roomToken === row.roomToken && sameGroup(session, row)) &&
      validId(row.roomId) && typeof row.history === 'boolean' && metric(row.updatedAt) && !(access.demo && row.history) &&
      (!row.trial || row.history));
}

function validOperatorHistory({session, operatorWindows, operatorHistory}, overview) {
  if (!Array.isArray(operatorHistory)) return false;
  if (!operatorHistory.length) return true;
  const rooms = new Map(overview.sessions.map(row => [row.roomId, row]));
  const ids = new Set(operatorWindows.map(row => row.id));
  return operatorHistory.every(row => {
    if (!row || !ids.delete(row.operatorId) || !metric(row.matched) || !row.matched ||
        !Array.isArray(row.examples) || row.examples.length > Math.min(4, row.matched)) return false;
    const counts = Object.keys(costChanges).map(key => row[key]);
    return counts.every(metric) && counts.reduce((sum, count) => sum + count, 0) === row.matched &&
      row.examples.every(item => {
        const prior = rooms.get(item?.roomId);
        return prior && sameGroup(prior, session) && validTime(prior.endedAt) && prior.endedAt <= session.startedAt &&
          validTime(item.at) && item.at >= prior.startedAt && item.at <= prior.endedAt &&
          Object.hasOwn(costChanges, item.result) && item.before && item.after;
      });
  });
}

function validDetail(data, access, roomId, overview) {
  const session = data?.session;
  const known = overview.sessions.find(row => row.roomId === roomId);
  return data?.ok === true && session?.roomId === roomId && access.session(session) && known &&
    sameGroup(known, session) && known.startedAt === session.startedAt &&
    Array.isArray(data.points) && Array.isArray(data.events) && Array.isArray(data.decisions) &&
    data.events.every(row => row && (row.goal?.accountId == null ||
      session.accountIds.includes(row.goal.accountId) && access.controls.has(row.goal.accountId))) &&
    [...data.decisions, ...data.points].every(row => row && (row.accountId == null ||
      session.accountIds.includes(row.accountId) && access.controls.has(row.accountId))) &&
    data.decisions.every(row => !row.operatorReference || access.logs(session) && metric(row.operatorReference.version) &&
      typeof row.operatorReference.id === 'string' && typeof row.operatorReference.text === 'string') &&
    Array.isArray(data.operatorWindows) && data.operatorWindows.every(row => row?.roomId === roomId && access.logs(session) &&
      session.accountIds.includes(row.accountId) && Object.hasOwn(operatorSources, row.source) && Object.hasOwn(operatorStates, row.status)) &&
    validOperatorHistory(data, overview) &&
    Array.isArray(data.contributions) && data.contributions.every(row => row && Object.hasOwn(roles, row.role) &&
      metric(row.version) && Array.isArray(row.evidence) && overview.cards.some(card => card.id === row.id && sameGroup(card, session)));
}

function validVersions(result, access, input, overview) {
  const current = overview.cards.find(card => card.id === input.id);
  const history = result?.lifecycle;
  if (!current || result?.ok !== true || !Array.isArray(result.versions) ||
      !result.versions.every(row => access.card(row) && row.id === input.id && sameGroup(current, row)) ||
      !result.versions.some(row => row.version === history?.version) ||
      input.version !== undefined && input.version !== history.version) return false;
  const rooms = new Map(overview.sessions.map(row => [row.roomId, row]));
  return history.reconstructed === true && metric(history.total) && history.offset === (input.offset ?? 0) &&
    (history.nextOffset === null || metric(history.nextOffset) && history.nextOffset > history.offset) &&
    Array.isArray(history.events) && history.events.every(row => row && Object.hasOwn(lifecycleKinds, row.kind) &&
      validTime(row.at) && row.after && Array.isArray(row.evidence) &&
      rooms.has(row.roomId) && sameGroup(current, rooms.get(row.roomId)));
}

function searchRow(row, search) {
  return [row.anchorName, row.awemeId, row.roomId, row.sourceRoomId, row.id, row.text, row.takeaway, row.product, row.condition?.product,
    row.model, row.reason, row.subjectId, row.requestId, row.referenceId, row.deviceId, ...array(row.accountIds)]
    .some(value => value && String(value).toLowerCase().includes(search));
}

function filters(query, options, rows, draw, noun, placeholder, location, reload) {
  const search = input(query.text, 128, placeholder, 'search');
  search.setAttribute('aria-label', '搜索' + noun);
  const tools = element('div', 'learning-filters', element('label', 'search-field', search));
  const result = stack(), count = element('p', 'form-message');
  const choices = element('div', 'learning-filter-options');
  const toggle = button('筛选', () => {
    query.expanded = !query.expanded;
    toggle.setAttribute('aria-expanded', String(query.expanded));
  }, 'button learning-filter-toggle');
  toggle.setAttribute('aria-expanded', String(!!query.expanded));
  if (options.length) tools.append(toggle, choices);
  count.setAttribute('role', 'status');
  const controls = options.map(([name, values], index) => {
    const choice = select(values, query.values[index] ?? '');
    choice.setAttribute('aria-label', name);
    choice.onchange = change;
    choices.append(choice);
    return choice;
  });
  const pageSize = 20;
  function render() {
    const selected = query.values.filter(Boolean).length;
    toggle.textContent = selected ? '筛选 ' + selected : '筛选';
    const keyword = query.text.trim().toLowerCase().replace(/^@/u, '');
    const list = rows.filter(row => (!keyword || searchRow(row, keyword)) &&
      options.every(([, , match], i) => !query.values[i] ||
        (typeof match === 'string' ? row[match] === query.values[i] : match(row, query.values[i]))));
    query.page = Math.min(query.page, Math.max(0, Math.ceil(list.length / pageSize) - 1));
    const start = query.page * pageSize;
    count.textContent = '共 ' + list.length + (noun === '场次' ? ' 场' : ' 条' + noun) + (list.length > pageSize ?
      ' · 第 ' + (query.page + 1) + ' / ' + Math.ceil(list.length / pageSize) + ' 页' : '');
    result.replaceChildren(...(list.length ? draw(list.slice(start, start + pageSize)) :
      [empty(rows.length ? '没有符合条件的' + noun + '。' : location + '暂无可查看的' + noun + '。')]));
    if (list.length <= pageSize) return;
    function move(step) {
      query.page += step;
      render();
      search.focus();
    }
    const prev = button('上一页', () => move(-1)), next = button('下一页', () => move(1));
    prev.disabled = start === 0;
    next.disabled = start + pageSize >= list.length;
    result.append(group(prev, next));
  }
  function change() {
    const changed = options.findIndex(([, , match], i) => typeof match === 'string' && controls[i].value !== (query.values[i] ?? ''));
    query.text = search.value;
    query.values = controls.map(input => input.value);
    query.page = 0;
    if (changed >= 0) return reload(changed);
    render();
  }
  search.oninput = change;
  tools.append(button('清空筛选', () => {
    search.value = '';
    for (const item of controls) item.value = '';
    change();
    search.focus();
  }));
  render();
  return stack(tools, count, result);
}

function sessionBadges(row) {
  return group(badge(label(states, row.status), row.status === 'LIVING' ? 'live' : ''),
    row.trial ? badge(label(trials, row.trial), 'info') : null,
    row.mature ? badge('已成熟', 'info') : !row.complete ? badge('证据不全', 'warn') :
      row.status === 'END' ? badge('待回传', 'warn') : null,
    row.promotion ? badge('促销', 'info') : null, row.manual && row.operatorSummary?.used ?
      badge('投手操作', 'info') : row.manual ? badge('人工干预', 'warn') : null);
}

function learningState(data, health, openFunnel) {
  const gaps = data.sessions.filter(row => !row.complete).length;
  const waiting = data.sessions.filter(row => row.status === 'END' && row.complete && !row.mature).length;
  const issues = [];
  if (health.collectorError) issues.push('采集异常，请先检查工作台的连接与采集状态。');
  if (!issues.length && !data.sessions.length) issues.push('等待采集首场有效的消耗和归因付费数据。');
  if (gaps) issues.push(gaps + ' 场缺少同一时点的消耗或归因付费，缺失读数不按零计算。');
  if (waiting) issues.push(waiting + ' 场下播后仍在等待归因付费回传。');
  const active = data.settings.filter(row => row.history).length;
  return element('section', 'learning-state', group(strong('学习状态'), badge('整场广告归因付费次数', 'info'), ['已成熟 ' + number(data.health.mature) + ' 场',
    '可引用 ' + number(data.health.eligible) + ' 条经验', active ? active + ' 个户组已开启历史辅助' : '历史辅助未开启'].join(' · ')),
  issues.length ? hint(issues.join('')) : null, data.funnel ? group(button('查看学习漏斗', () => openFunnel(), 'text-button')) : null);
}

function patternPanel(rows, query) {
  if (!rows.length) return section('主播经营规律', empty('暂无可查看的数据。请核对广告户组的完整授权和下播后的核算记录。'));
  const block = section('主播经营规律');
  const index = Math.max(0, rows.findIndex(row => query.selected && sameGroup(row, query.selected)));
  const groups = Map.groupBy(rows, row => row.awemeId);
  const options = rows.map((row, i) => {
    const ids = groups.get(row.awemeId).length > 1 ? row.accountIds.join('、') : row.accountIds.length + ' 户';
    return [i, [row.anchorName !== row.awemeId && row.anchorName, row.awemeId, ids].filter(Boolean).join(' · ')];
  });
  const choice = select(Object.fromEntries(options), String(index));
  const body = stack();
  const duration = value => metric(value) ? number(value / 60_000) + ' 分钟' : missing;
  const average = row => row.orders === 0 ? '零次付费' : money(row.costFen);
  function stageRow(item) {
    const stage = label(stages, item.stage);
    const count = number(item.rooms) + ' / ' + number(item.eligibleRooms);
    if (!item.rooms) return [stage, count, item.eligibleRooms ? '缺少可配对的阶段起止读数。' : '尚无场次到达该阶段。'];
    return [stack(stage, item.provisional ? badge('按采样估算', 'warn') : null),
      stack(count, hint('其中零次付费 ' + number(item.zeroOrderRooms) + ' 场')), duration(item.durationMs),
      number(item.orders), money(item.spendFen), number(item.ordersPerHour), money(item.spendFenPerHour), average(item)];
  }
  function render() {
    const row = rows[choice.selectedIndex];
    query.selected = {awemeId: row.awemeId, accountIds: row.accountIds};
    body.replaceChildren(hint('完整广告户组 ' + row.accountIds.join('、')),
      group(strong('已计入 ' + number(row.rooms) + ' / ' + number(row.totalRooms) + ' 场'),
        hint(['待成熟 ' + number(row.pendingRooms) + ' 场', '采集不全 ' + number(row.incompleteRooms) + ' 场',
          '人工干预 ' + number(row.manualRooms) + ' 场', '已订正 ' + number(row.correctedRooms) + ' 场'].join(' · '))));
    if (!row.rooms) {
      body.append(empty('暂无核算完整且已成熟的下播场次，暂不能计算经营规律。'));
      return;
    }
    body.append(metrics({付费成本: average(row), 累计归因付费: number(row.orders), 累计消耗: money(row.spendFen),
      每小时归因付费: number(row.ordersPerHour), 每小时消耗: money(row.spendFenPerHour), 零次付费场次: number(row.zeroOrderRooms)}),
    hint('合计直播 ' + duration(row.durationMs) + '。每小时数据按累计消耗、归因付费和时长折算。'),
    table('主播分阶段经营数据', ['直播阶段', '计入 / 到达场次', '采样时长', '归因付费', '消耗', '每小时归因付费', '每小时消耗', '付费成本'],
      row.stages.map(stageRow)),
    hint('各阶段仅计入起止读数完整的场次。缺少分段读数时，整场数据仍可计入。不同阶段的样本可能不同。'));
  }
  choice.onchange = render;
  block.append(field('主播与广告户组', choice), body);
  render();
  return block;
}

function adGoal(row) {
  return [row.targetCostFen && money(row.targetCostFen) + '/次', row.targetCount && number(row.targetCount) + ' 次']
    .filter(Boolean).join(' · ') || '未设置';
}

function adCost(row) {
  return metric(row.costFen) ? money(row.costFen) + '/次' : row.count === 0 ? '零次付费' : '暂无平均成本';
}

function adHistory(data, query, ctx) {
  const byRoom = Map.groupBy(data.cards, row => row.sourceRoomId);
  const options = [
    ['开播日', {'': '全部开播日', ...Object.fromEntries(data.rooms.map(row => [ctx.day(row.startedAt), ctx.day(row.startedAt)]))},
      (row, key) => ctx.day(row.startedAt) === key],
    ['核算状态', {'': '全部状态', mature: '已成熟', pending: '待核实', corrected: '已订正'},
      (row, key) => key === 'corrected' ? row.corrected : !row.corrected && row.mature === (key === 'mature')],
    ['经验来源', {'': '全部场次', source: '有来源经验'}, row => byRoom.has(row.roomId)],
  ];
  const draw = rooms => [table('整场广告归因', ['主播 / 房间号', '下播时间', '归因付费', '同期消耗', '付费成本', '核验状态', '操作'],
    rooms.map(row => {
      const a = row.orderAnalysis;
      const cards = byRoom.get(row.roomId);
      return [stack(roomName(row), cards && hint('来源经验 ' + number(cards.length) + ' 条')),
        ctx.stamp(row.endedAt), number(a.count) + ' 次', money(a.spendFen), adCost(a),
        row.corrected ? '已订正，排除验证' : row.mature ? '已成熟' : '待核实',
        button('查看详情', () => ctx.detail(row.roomId), 'button table-button')];
    }))];
  return stack(hint('仅展示完整授权且覆盖整场的广告归因记录。下播至少 15 分钟后复采、未订正的场次可参与团队经验核验。'),
    filters(query, options, data.rooms, draw, '场次', '主播、抖音号、房间号或户号', '中心'));
}

const crmCost = row => row.orderCount === 0 ? '零实单' : cost(row.sessionSpendFen, row.orderCount);

function centralRooms(data, query, ctx) {
  if (data.source === 'ad') return adHistory(data, query, ctx);
  const byRoom = Map.groupBy(data.cards, row => row.sourceRoomId);
  const options = [
    ['开播日', {'': '全部开播日', ...Object.fromEntries(data.rooms.map(row => [ctx.day(row.startedAt), ctx.day(row.startedAt)]))},
      (row, key) => ctx.day(row.startedAt) === key],
    ['核算状态', {'': '全部状态', mature: '已成熟', pending: '待核实'}, (row, key) => row.mature === (key === 'mature')],
    ['经验来源', {'': '全部场次', source: '有来源经验'}, row => byRoom.has(row.roomId)],
  ];
  function draw(rooms) {
    return [roomTable('中心场次', rooms.map(row => {
      const cards = byRoom.get(row.roomId) ?? [];
      return [roomName(row), stack(ctx.stamp(row.startedAt),
        hint(row.endedAt ? '下播 ' + ctx.stamp(row.endedAt) : '尚未下播')),
      stack(strong(cards.length ? '来源经验 ' + cards.length + ' 条' : '暂无可见的来源经验'), cards[0]?.text),
      stack(row.mature ? crmCost(row) : badge('待核实', 'warn'),
        hint(money(row.sessionSpendFen) + ' · ' + number(row.orderCount) + ' 单')),
      button('查看详情', () => ctx.detail(row.roomId), 'button table-button')];
    }))];
  }
  return stack(hint('仅展示已获完整授权的户组。未成熟场次暂不计算实单成本。'),
    filters(query, options, data.rooms, draw, '场次', '主播、抖音号、房间号或户号', '中心'));
}

function centralRoomDetail(row, data, ctx) {
  const cards = data.cards.filter(card => card.sourceRoomId === row.roomId);
  if (data.source === 'ad') {
    const a = row.orderAnalysis;
    return stack(heading(group(button(ctx.backLabel(), ctx.back), title(name(row)), badge('整场广告归因', 'info'))),
      hint('房间号 ' + row.roomId + ' · 广告户 ' + row.accountIds.join('、')),
      hint(ctx.stamp(a.from) + ' 至 ' + ctx.stamp(a.through) + ' · 覆盖 ' + a.covered + '/' + a.total + ' 户'),
      metrics({归因付费: number(a.count) + ' 次', 同期消耗: money(a.spendFen), 付费成本: adCost(a), 广告目标: adGoal(a)}),
      hint(a.reason), hint(row.corrected ? '下播后数据已订正，排除验证。' : row.mature ? '已成熟' : '等待下播后复采。'),
      section('来源经验 · ' + cards.length, hint('来源场次不参与独立验证。中心只展示已共享的经验和来源。'),
        ...(cards.length ? cards.map(card => cardEntry(card, ctx, true)) : [empty('本场暂无可见的来源经验。')])));
  }
  return stack(heading(group(button(ctx.backLabel(), ctx.back), title(name(row)),
    badge(row.mature ? '已成熟' : '待核实', row.mature ? 'live' : 'warn'))),
  hint('抖音号 ' + row.awemeId + ' · 房间号 ' + row.roomId + ' · 广告户 ' + row.accountIds.join('、')),
  metrics({本场消耗: money(row.sessionSpendFen), 实单: number(row.orderCount), 实单成本: row.mature ?
    crmCost(row) : '待核实'}),
  hint('开播 ' + ctx.stamp(row.startedAt) + ' · ' + (row.endedAt ? '下播 ' + ctx.stamp(row.endedAt) : '尚未下播')),
  section('来源经验 · ' + cards.length, hint('来源场次不参与独立验证。中心只展示已共享的经验和来源。'),
    ...(cards.length ? cards.map(card => cardEntry(card, ctx, true)) : [empty('本场暂无可见的来源经验。')])));
}

function validBackup(row) {
  return known(backupStates, row?.state) && metric(row.records) && (row.at === null || validTime(row.at)) &&
    (row.total == null || metric(row.total)) && (row.error == null || known(backupErrors, row.error)) &&
    (row.publication == null || known(publicationStates, row.publication)) &&
    [row.retryAt, row.stalledSince].every(at => at == null || validTime(at));
}

export function backupReminder({state, stalledSince}, now) {
  if (state === 'ready' || !validTime(stalledSince)) return null;
  const minutes = Math.floor((now - stalledSince) / 60_000);
  if (minutes < 15) return null;
  const notice = element('p', 'learning-caution', '有待备份记录，已连续 ' + minutes + ' 分钟没有进展。',
    minutes >= 30 ? '请尽快核查。' : null);
  if (minutes >= 30) notice.dataset.tone = 'bad';
  return notice;
}

function backupStatus(row, stamp, now, openExpert) {
  if (!row) return null;
  const {state, records, total, publication} = row;
  const issues = [backupErrors[row.error], row.retryAt > now && '预计 ' + stamp(row.retryAt) + ' 重试。'].filter(Boolean);
  const progress = total > 0 && records <= total ? Object.assign(element('progress', ''), {max: total, value: records}) : null;
  progress?.setAttribute('aria-label', '备份进度');
  const note = issues.length ? element('p', 'learning-caution', issues.join(' ')) : null;
  if (note && row.error) note.dataset.tone = 'bad';
  return element('section', 'learning-backup',
    group(strong('自动备份'), badge(backupStates[state], state === 'ready' ? 'live' : 'warn'), progress,
      hint(number(records) + (total == null ? '' : ' / ' + number(total)) + ' 条记录'),
      row.at ? hint('上次备份 ' + stamp(row.at)) : null,
      publication ? badge('共享经验卡 · ' + publicationStates[publication], publication === 'ready' ? 'live' : 'warn') : null,
      openExpert ? button('本机专家经验', openExpert, 'text-button') : null),
    note, backupReminder(row, now));
}

function segmented(name, items, selected, activate) {
  const list = element('div', 'segmented');
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', name);
  for (const [key, label] of Object.entries(items)) {
    const item = button(label, () => activate(key), '');
    item.setAttribute('aria-pressed', String(key === selected));
    list.append(item);
  }
  return list;
}

const resultStatus = row => row.outcome?.status ?? (row.kind === 'decision' ? 'pending' : null);

function agentCase(row, stamp, ad) {
  const result = row.outcome, status = resultStatus(row);
  const measures = [];
  if (ad) measures.push('广告目标 ' + adGoal(row.baseline ?? row));
  else if (positiveFen(row.targetCostFen)) measures.push('目标成本 ' + money(row.targetCostFen) + '/单');
  if (!ad && metric(row.targetOrders)) measures.push('目标 ' + number(row.targetOrders) + ' 单');
  if (metric(row.expectedSpendFen)) measures.push('预计消耗 ' + money(row.expectedSpendFen));
  if (!ad && metric(row.expectedOrders)) measures.push('预计 ' + number(row.expectedOrders) + ' 单');
  const record = element('div', 'learning-agent-record',
    group(badge(label(agentKinds, row.kind), 'info'), strong(label(actions, row.action)), '上报模型 ' + text(row.model), hint(stamp(row.at))),
    element('p', 'learning-note', text(row.reason)), measures.length ? hint(measures.join(' · ')) : null,
    hint('房间号 ' + row.roomId + ' · 广告户 ' + row.accountIds.join('、')),
    fold('来源与关联记录', facts({事件编号: text(row.id), 来源: label(agentSources, row.source),
      贡献设备: text(row.deviceId), 中心接收: stamp(row.receivedAt),
      ...(row.subjectId && {对象编号: text(row.subjectId)}), ...(row.requestId && {请求编号: text(row.requestId)}),
      ...(row.referenceId && {关联事件: text(row.referenceId)})})));
  const observation = element('div', 'learning-proof', group(strong(ad ? '决策后新增归因付费' : '同期结果'),
    status ? badge(ad && status === 'zero' ? '零次付费' : label(agentResults, status), status === 'within' ? 'live' : status === 'pending' ? '' : 'warn') : null));
  if (!status) observation.append(hint('仅记录判断依据，未单独核算。'));
  else if (ad && validTime(result?.through)) {
    observation.append(hint(stamp(result.from) + ' 至 ' + stamp(result.through)), facts({新增消耗: money(result.spendFen),
      新增付费: number(result.count) + ' 次', 付费成本: adCost(result)}));
    if (!result.count) observation.append(hint('回传可能延迟。'));
  } else if (ad) observation.append(hint(status === 'pending' ? '等待中心复采。' : '本次不比较付费成本。'));
  else if (validTime(result?.through)) {
    const comparable = metric(result.spendFen) && metric(result.orders) && result.orders > 0 &&
      ['within', 'over', 'unknown'].includes(status) && metric(result.costPerOrderFen);
    observation.append(hint('核算至 ' + stamp(result.through)), facts({消耗: money(result.spendFen),
      企业甲实单: metric(result.orders) ? number(result.orders) + ' 单' : missing,
      实单成本: comparable ? money(result.costPerOrderFen) : '无法计算'}));
  } else observation.append(hint(status === 'pending' ? '等待中心核对同期消耗与实单。' : '本次不比较实单成本。'));
  return element('article', 'learning-card learning-agent-case', record, observation);
}

function agentCard(card) {
  return element('article', 'learning-card',
    group(badge(label(statuses, card.status), 'info'), strong(label(stances, card.stance)),
      badge('支持 ' + number(card.support) + ' 场', 'live'), badge('反例 ' + number(card.against) + ' 场', card.against ? 'warn' : '')),
    element('p', 'learning-note', text(card.text)),
    hint([label(actions, card.action), label(stages, card.stage), card.source === 'ad' && card.band === 'zero' ? '零次付费' : label(bands, card.band),
      card.source === 'ad' ? '广告目标 ' + adGoal(card) : card.targetCostFen && card.targetOrders && '目标 ' + goal(card)].filter(Boolean).join(' · ')),
    hint('来源房间 ' + card.sourceRoomId + ' · 广告户 ' + card.accountIds.join('、')));
}

function reviewedResult(row) {
  const average = row.mature ? adCost({count: row.payments, costFen: row.costFen}) : '付费成本待核实';
  return stack(strong(average), hint(money(row.sessionSpendFen) + ' · ' + number(row.payments) + ' 次'));
}

function reviewBody(row, stamp) {
  const lines = values => element('ul', 'learning-review-lines', ...values.map(value => element('li', '', value)));
  return stack(hint('抖音号 ' + row.awemeId + ' · 广告户 ' + row.accountIds.join('、') + ' · 下播 ' + stamp(row.endedAt)),
    facts({广告目标: adGoal(row.orderAnalysis), 核算范围: stamp(row.orderAnalysis.from) + ' 至 ' +
      stamp(row.orderAnalysis.through) + ' · 覆盖 ' + row.orderAnalysis.covered + '/' + row.orderAnalysis.total + ' 户',
      经验教训: text(row.lesson), 下次核对: strong(text(row.nextCheck)),
      阶段表现: row.stages.length ? lines(row.stages) : '暂无可核实的分阶段读数。',
      人工操作: text(row.operatorSummary), 'AI 判断': text(row.aiSummary),
      ...(row.limitations.length && {数据局限: lines(row.limitations)})}));
}

function previewReview(preview, trigger, other, stamp) {
  const close = button('收起场次', () => {
    preview.replaceChildren();
    trigger.focus();
  }, 'button table-button');
  preview.replaceChildren(element('section', 'learning-proof',
    heading(group(strong(name(other)), stamp(other.startedAt), '房间号 ' + other.roomId), close),
    reviewedResult(other), element('p', '', other.summary), reviewBody(other, stamp)));
  close.focus();
}

function reviewEvidence(row, rooms, stamp, compare) {
  const {claim, reason, support, against, supportRoomIds, againstRoomIds} = row.validation;
  const preview = stack();
  function link(id) {
    const other = rooms.get(id);
    const trigger = button(id, () => previewReview(preview, trigger, other, stamp), 'text-button');
    trigger.setAttribute('aria-label', '查看复盘 ' + id);
    return trigger;
  }
  function evidence(title, total, ids) {
    if (!total) return null;
    return group(strong(title + ' ' + number(total) + ' 场'), ...ids.map(link),
      total > ids.length ? hint('列出最近 ' + number(ids.length) + ' 场') : null);
  }
  return element('section', 'learning-review-evidence',
    compare ? group(strong('验证依据'), reason) : stack(group(strong('跨场验证'), claim || null), hint(reason)),
    evidence('支持', support, supportRoomIds), evidence('反例', against, againstRoomIds), preview);
}

function reviewEntry(row, rooms, stamp, compare) {
  const {status, claim, support, against} = row.validation;
  const identity = stack(group(strong(name(row)), row.corrected ? badge('已订正', 'warn') :
    row.mature ? null : badge('待核实', 'warn')), hint('开播 ' + stamp(row.startedAt)), hint('房间号 ' + row.roomId));
  const judgment = group(badge(label(validationStates, status), validationTones[status]),
    status !== 'observation' ? hint('支持 ' + number(support) + ' 场 · 反例 ' + number(against) + ' 场') : null);
  const summary = element('summary', '', identity, stack(judgment,
    element('span', '', compare && claim || row.summary)), reviewedResult(row));
  const entry = element('details', 'learning-review', summary);
  entry.ontoggle = () => {
    if (!entry.open || entry.childElementCount > 1) return;
    const report = reviewBody(row, stamp), proof = reviewEvidence(row, rooms, stamp, compare);
    if (compare) {
      if (claim) report.prepend(group(strong('来源场次'), row.summary));
      entry.append(proof, report);
    } else entry.append(report, proof);
  };
  return entry;
}

function sessionReviews(data, query, {stamp, day}, compare, loadMore) {
  const {rows, total} = data;
  const rooms = new Map(rows.map(row => [row.roomId, row]));
  const choices = {'': '全部验证状态'};
  const priority = ['validated', 'disputed', 'preliminary', 'candidate', 'observation'];
  for (const status of priority) {
    const count = rows.filter(row => row.validation.status === status).length;
    choices[status] = validationStates[status] + '（' + number(count) + '）';
  }
  const options = [
    ['验证状态', choices, (row, key) => row.validation.status === key],
    ['复盘范围', {'': '全部场次', lessons: '有具体经验', support: '有支持', against: '有反例', pending: '待核实', zero: '零次付费'},
      (row, key) => key === 'lessons' ? row.validation.status !== 'observation' : key === 'pending' ? !row.mature :
        key === 'zero' ? row.payments === 0 : row.validation[key] > 0],
    ['开播日', {'': '全部开播日', ...Object.fromEntries(rows.map(row => [day(row.startedAt), day(row.startedAt)]))},
      (row, key) => day(row.startedAt) === key],
  ];
  const records = rows.map(row => ({...row, text: [row.summary, row.lesson, row.nextCheck, row.operatorSummary, row.aiSummary,
    ...row.stages, ...row.limitations, row.validation.claim, row.validation.reason,
    ...(compare ? [...row.validation.supportRoomIds, ...row.validation.againstRoomIds] : [])].join(' ')}));
  if (compare) records.sort((a, b) => priority.indexOf(a.validation.status) - priority.indexOf(b.validation.status));
  const intro = compare ? '逐场核对来源场次的预测，按验证状态排列。只用同一主播、同一户组、相同目标的后续独立场次验证，含历史回测。来源场次不计入支持或反例。' :
    '中心按下播时间从近到远列出授权户组的自动复盘，含历史场次。按整场消耗与广告归因付费次数核算，整场变化无法归因到单次操作。';
  return stack(hint(intro),
    total > rows.length ? group(strong('已载入 ' + number(rows.length) + ' / ' + number(total) + ' 场'),
      button('载入更早场次', loadMore, 'button table-button'), hint('仅在已载入的场次中搜索和筛选。')) : null,
    filters(query, options, records, list => list.map(row => reviewEntry(row, rooms, stamp, compare)),
      compare ? '跨场经验' : '复盘', '主播、房间号、户号、经验或核对事项', '中心'));
}

function patternEvidence(row, stamp, readReview) {
  const intro = strong('来源证据（列出 ' + number(row.evidence.length) + ' 条）');
  const list = element('ul', 'learning-pattern-evidence');
  const entries = row.evidence.map(item => {
    const preview = stack();
    const links = item.roomIds.map(id => {
      const link = button(id, () => readReview(id, other => previewReview(preview, link, other, stamp)), 'text-button');
      link.setAttribute('aria-label', '查看复盘 ' + id);
      return link;
    });
    return element('li', '', group(badge(item.support ? '支持' : '反例', item.support ? 'live' : 'warn'),
      strong(item.anchorName), hint(stamp(item.at))), element('p', '', item.detail), group('查看复盘', ...links), preview);
  });
  list.append(...entries);
  const mixed = row.evidence.some(item => item.support !== row.evidence[0].support);
  const toggle = mixed ? control('只看反例', false) : null;
  if (toggle) toggle.onchange = event => {
    entries.forEach((entry, i) => { entry.hidden = event.target.checked && row.evidence[i].support; });
  };
  return element('section', 'learning-review-evidence', heading(intro, toggle),
    hint('按时间由近到远列出至多 20 条原始比较，保留反例。统计时合并同一主播同日或复用场次的记录。'), list);
}

function patternEntry(row, {stamp}, readReview) {
  const tone = {stable: 'live', reference: 'info', disputed: 'warn'}[row.tier];
  const identity = stack(group(badge(patternTiers[row.tier], tone), patternScopes[row.scope]),
    strong(row.scope === 'personal' ? row.anchorName : number(row.anchors) + ' 位主播'),
    hint('覆盖 ' + number(row.days) + ' 个开播日'));
  const statement = stack(strong(row.title), element('span', '', row.summary));
  const counts = stack(strong('支持 ' + number(row.support) + ' 份'),
    element('span', row.against ? 'learning-caution' : '', '反例 ' + number(row.against) + ' 份'),
    element('span', 'learning-pattern-link', '查看证据'));
  const entry = element('details', 'learning-review learning-pattern', element('summary', '', identity, statement, counts));
  entry.ontoggle = () => {
    if (!entry.open || entry.childElementCount > 1) return;
    entry.append(stack(facts({下次核对: strong(row.nextCheck), 注意事项: row.caution, 'AI 如何引用': patternUsage[row.tier],
      最近证据: stamp(row.lastAt)})),
      patternEvidence(row, stamp, readReview));
  };
  return entry;
}

function experiencePatterns(data, query, ctx, {readTeam, readReview}) {
  const {rows, total, coverage, sources} = data;
  const {sessions, mature, groups, operators, windows} = coverage;
  const spans = group(...[10, 20, 30].map(minutes => element('span', '', minutes + ' 分钟 ' + number(windows[minutes]) + ' 次')));
  const coveragePanel = element('section', 'learning-state learning-pattern-coverage',
    group(strong('跨场统计'), '复盘 ' + number(sessions) + ' 场 · 已成熟 ' + number(mature) + ' 场 · ' + number(groups) + ' 个户组'),
    group(strong('操作前后'), '有投手日志 ' + number(operators) + ' 场 · 可核实窗口', spans));
  const options = [
    ...Object.entries(patternOptions).map(([key, [name, values]]) => [name, values, key]),
    ['操作时长', {'': '操作时长不限', any: '全部操作', 10: '10 分钟', 20: '20 分钟', 30: '30 分钟'},
      (row, key) => key === 'any' ? !!row.minutes : row.minutes === Number(key)],
    ['反例筛选', {'': '全部证据', against: '有反例'}, row => row.against > 0],
  ];
  const records = rows.map(row => {
    const terms = [row.title, row.summary, row.nextCheck, row.caution, patternKinds[row.kind]];
    for (const item of row.evidence) {
      terms.push(item.anchorName, item.detail);
      for (const id of item.roomIds) {
        const source = sources.get(id);
        terms.push(id, source.awemeId, ...source.accountIds);
      }
    }
    return {...row, text: terms.join(' ')};
  });
  const view = filters(query, options, records, list => list.map(row => patternEntry(row, ctx, readReview)),
    '归纳经验', '主播、房间号、户号或经验', '当前范围内', index => readTeam('patterns', 0, index));
  view.classList.add('learning-pattern-list');
  return stack(coveragePanel, hint('支持和反例按主播、日期统计。操作前后比较全部关联户的同期消耗和广告归因付费次数，不能据此认定因果关系。'),
    fold('AI 如何引用归纳经验', facts({
      开场与定期分析: '获得历史参考授权后，仅使用同主播、同一户组、相同广告目标且在开播前已成熟的匿名历史。跨主播风险提示需另行授权。',
      托管: '须已获本场托管授权并明确开启历史辅助。引用经验不增加投放权限。',
      判断依据: '先核对反例和本场条件。跨主播经验只提示共性风险。不同范围、时长的记录可能重叠，请勿相加。对照组不引用。逐场预测和结果见「跨场验证」。',
    })),
    total > rows.length ? group(strong('已载入 ' + number(rows.length) + ' / ' + number(total) + ' 条'),
      button('载入更多经验', () => readTeam('patterns', rows.length), 'button table-button'),
      hint('搜索、操作时长和反例筛选仅覆盖已载入的经验。')) : null,
    view);
}

function practiceChange(item) {
  const value = n => typeof n === 'boolean' ? (n ? '开启' : '关闭') : item.action === 'adjust' ? number(n) + '%' : money(n);
  const rate = item.compound ? '，溢价比例 ' + number(item.rateBefore) + '% → ' + number(item.rateAfter) + '%' : '';
  const delta = item.next - item.previous;
  const amount = amountAction(item.action) && item.previous > 0 ? delta / item.previous * 100 : null;
  const change = item.action === 'adjust' ? signed(delta) + ' 个百分点' :
    amount && Math.abs(amount) >= 0.005 ? signed(amount) + '%' : '';
  return value(item.previous) + ' → ' + value(item.next) + (change ? '（' + change + '）' : '') + rate;
}

function practiceDuration(ms) {
  const mins = Math.floor(ms / 60_000), seconds = ms % 60_000 / 1000;
  return [mins && number(mins) + ' 分', seconds && seconds + ' 秒'].filter(Boolean).join(' ') || '0 秒';
}

function practiceGoal(source) {
  return [source.targetCostFen && decimal(source.targetCostFen) + ' 元/次', source.targetCount && number(source.targetCount) + ' 次']
    .filter(Boolean).join(' · ') || '未设置';
}

function practiceReadings(side) {
  return money(side.spendFen) + ' · ' + number(side.payments) + ' 次';
}

function practiceCost({spendFen, payments}) {
  if (!payments) return '零次付费，暂无付费成本';
  if (!spendFen) return '无消耗，暂不比较成本';
  const count = BigInt(payments);
  const fen = Number((BigInt(spendFen) + count / 2n) / count);
  return '付费成本 ' + decimal(fen) + ' 元/次';
}

function practiceSegment(side, stamp, comparable) {
  if (!side) return hint('缺少读数');
  const first = stamp(side.from), last = stamp(side.through);
  const range = (first.slice(0, 10) === last.slice(0, 10) ? first.slice(11) + '–' + last.slice(11) :
    first + ' 至 ' + last) + ' · ' + practiceDuration(side.through - side.from);
  return stack(strong(practiceReadings(side)), comparable ? practiceCost(side) : null, hint(range));
}

function practiceWindowState({minutes, status}, row) {
  if (status === 'uncertain' && row.ownerEvidence === 'historical') return '归属待核';
  return status === 'ready' && minutes < 10 ? '短时观察' : practiceWindows[status];
}

function practiceWindowsTable(row, stamp) {
  const columns = row.strategy ? ['前后时长', '操作前', '操作中', '操作后', '证据'] : ['前后时长', '操作前', '操作后', '证据'];
  const result = table('整场同期消耗与广告归因付费次数', columns, row.windows.map(item => {
    const {minutes, before, after, status} = item;
    const comparable = status === 'ready' && minutes >= 10;
    return [group(minutes + ' 分钟', row.primary === minutes ? badge('主时段', 'info') : null),
      practiceSegment(before, stamp, comparable), ...(row.strategy ? [practiceSegment(item.during, stamp, false)] : []),
      practiceSegment(after, stamp, comparable),
      element('span', comparable ? '' : 'learning-caution', practiceWindowState(item, row))];
  }));
  result.classList.add('learning-practice-windows');
  if (row.strategy) result.classList.add('learning-decision-windows');
  return result;
}

function practiceDirection({action, next, previous}) {
  if (typeof next === 'boolean') return actions[action];
  const field = action === 'adjust' ? 'rate' : action;
  return practiceKinds[field + (next > previous ? 'Up' : 'Down')];
}

function practiceChanges(row, {stamp}) {
  return element('ol', 'learning-changes', ...row.changes.map((item, i) => element('li', '',
    row.strategy ? stack(strong('第 ' + (i + 1) + ' 步 · 对象 ' + row.objects[i]), element('time', '', stamp(item.at))) :
      element('time', '', stamp(item.at)),
    strong(row.strategy ? practiceDirection(item) : item.action === 'adjust' ? '调整溢价比例' : actions[item.action]),
    strong(practiceChange(item)), hint(editions[item.edition] + ' · ' + practiceSources[item.source]))));
}

function feedbackReadings(row, stamp) {
  if (row.changes.length < 2) return null;
  if (!row.checkpoints?.length) return hint('缺少分步实测读数，无法核对下一步操作前的变化。');
  return stack(strong('分步实测'), hint('从首笔操作前的读数起算。此前已记录的付费次数不计入后续调整的结果。'),
    ...row.checkpoints.map(point => group(strong('第 ' + number(point.step) + ' 步前'),
      '截至 ' + stamp(point.through) + '，累计消耗 ' + money(point.spendFen) + '，新增广告归因付费 ' + number(point.payments) + ' 次')));
}

function decisionResult(outcome) {
  return badge(decisionOutcomes[outcome], {support: 'live', against: 'warn'}[outcome]);
}

function decisionHeading(row) {
  return group(strong(practiceStrategies[row.strategy]), decisionResult(row.outcome),
    element('span', row.risk === 'adverse' ? 'learning-caution' : 'form-message',
      decisionSignals[row.risk] + (row.outcome === 'observed' ? ' · 不计票' : '')),
    row.quality === 'observed' && !row.ownerEvidence ? null : practiceQuality(row));
}

function decisionSize(row) {
  return number(row.changes.length) + ' 笔 · ' + number(new Set(row.objects).size) + ' 个对象';
}

function decisionSteps(row) {
  return group(strong('操作顺序'), decisionSize(row),
    row.changes.length > 1 ? ' · 首末相隔 ' + practiceDuration(row.changes.at(-1).at - row.at) : null,
    hint('系统联动 ' + number(row.linked) + ' 条 · 同期新建相关任务 ' + number(row.created) + ' 个'),
    hint('对象按场次编号，同一场内相同编号代表同一对象。'));
}

function practiceReason(row, stamp, saveReason) {
  const container = group();
  function render() {
    const code = row.reason?.code ?? 'unknown';
    const tagged = code !== 'unknown';
    const note = tagged ? strong('团队复盘标注 · ' + practiceReasons[code]) :
      element('span', 'learning-caution', practiceReasons.unknown);
    container.replaceChildren(note);
    if (tagged) container.append(hint('标注于 ' + stamp(row.reason.updatedAt)));
    if (!saveReason) return;
    const choice = select({...practiceReasons, unknown: tagged ? '清除标注' : '选择原因'}, code);
    const save = button('保存标注', event => {
      if (event.isTrusted && !save.disabled) saveReason(row, choice.value, render);
    }, 'button table-button');
    save.disabled = true;
    choice.onchange = () => { save.disabled = choice.value === code; };
    const editor = fold(tagged ? '修改标注' : '补充标注', group(field('操作原因', choice), save),
      hint('仅在已核实原因时补充。标注对有权查看本场的成员可见，不会调整广告。'));
    container.append(editor);
  }
  render();
  return container;
}

function practiceBody(row, source, ctx, saveReason) {
  const {stamp} = ctx;
  const {baseline, changes} = row;
  const risks = [];
  if (changes.length > 1) risks.push('连续操作按整组观察，比较首笔前和末笔后的结果，无法拆分每笔影响。');
  if (changes.some(item => item.source === 'managed')) risks.push('含托管操作，仅作观察，不计入人工操作的支持或反例。');
  if (changes.some(item => item.compound)) risks.push('出价和溢价比例同时调整，无法单独比较。');
  const corrected = row.windows.filter(item => item.status === 'corrected').map(item => item.minutes);
  if (corrected.length) risks.push('订正涉及 ' + corrected.join('、') + ' 分钟窗口，受影响的窗口不参与验证。');
  if (changes.some(item => item.edition === 'project')) risks.push('项目版别待核。');
  if (row.ownerEvidence === 'historical') {
    risks.push('归属待核。只有同户其他时段的对象快照与主播一致，缺少本场归属快照。仅作操作线索，不得用于效果验证。');
  } else if (!row.complete) risks.push('关联户日志不完整，无法排除其他操作。');
  if (row.quality === 'incomplete') risks.push('没有同时取得前后读数的窗口，仅供回看。');
  if (row.quality === 'observed' && row.ownerEvidence !== 'historical') risks.push('没有通过核对的长窗口，仅供回看。');
  const info = stack(group(strong('当时条件'), stages[row.stage] + ' · 开播后 ' + practiceDuration(row.at - source.startedAt),
    hint('末笔距下播 ' + practiceDuration(source.endedAt - changes.at(-1).at) + ' · 房间号 ' + row.roomId + ' · @' + source.awemeId)),
  group(strong('广告目标'), practiceGoal(source), hint('广告户 ' + source.accountIds.join('、'))),
  row.strategy ? decisionSteps(row) : null,
  practiceChanges(row, ctx),
  row.study ? element('section', 'learning-proof',
    strong('决策过程与结果'),
    row.study.phase ? element('p', 'form-message', row.study.phase) : null,
    row.study.control ? element('p', 'learning-caution', row.study.control) : null,
    row.study.effect ? element('p', 'form-message', row.study.effect) : null,
    hint('笔间变化与整组窗口可能重叠，不能相加。控耗线索只用于复查。')) : null,
  row.strategy ? feedbackReadings(row, stamp) : null,
  row.strategy && !row.reason ? null : practiceReason(row, stamp, row.strategy ? null : saveReason),
  risks.length ? element('p', 'learning-caution', risks.join('')) : null,
  row.strategy ? group(strong('整场同期消耗与广告归因付费次数'),
    hint('操作中取前段末次和后段首次读数之间的增量，时长以实测为准。各窗口可能重叠，请勿相加。')) : null,
  practiceWindowsTable(row, stamp));
  if (baseline) info.append(element('section', 'learning-proof', strong('同场较早的无操作时段 · 前后各约 ' + baseline.minutes + ' 分钟'),
    hint('直播阶段相同，消耗速度和付费情况相近。这段时间未见操作记录，原因未知，仅供对照。'),
    element('dl', 'learning-window', valueCell('前段', practiceSegment(baseline.before, stamp, false)),
      valueCell('后段', practiceSegment(baseline.after, stamp, false)))));
  else info.append(hint('暂无可用的同场无操作对照。'));
  return info;
}

function practiceReview(id, preview, stamp, readReview) {
  const open = button('查看原复盘', () => readReview(id, other => previewReview(preview, open, other, stamp)), 'text-button');
  open.setAttribute('aria-label', '查看复盘 ' + id);
  return open;
}

function practiceQuality(row) {
  if (row.ownerEvidence === 'historical') return badge('归属待核 · 操作线索', 'warn');
  return badge(practiceQualities[row.quality], row.quality === 'comparable' ? 'info' : 'warn');
}

function practiceResults(row) {
  const primary = row.windows.find(item => item.minutes === row.primary);
  if (!primary) return stack(hint(row.strategy ? '操作前、中、后均缺少读数' : '操作前后均缺少读数'));
  const {before, during, after, minutes} = primary;
  const even = before && after && before.through - before.from === minutes * 60_000 && after.through - after.from === minutes * 60_000;
  const value = side => side ? practiceReadings(side) + (even && side !== during ? '' : ' · ' + practiceDuration(side.through - side.from)) : '缺少读数';
  const span = even ? '前后各 ' + minutes + ' 分钟' : minutes + ' 分钟窗口';
  return stack(hint(span + ' · ' + practiceWindowState(primary, row)),
    element('span', '', '操作前 ' + value(before)), row.strategy ? element('span', '', '操作中 ' + value(during)) : null,
    strong('操作后 ' + value(after)));
}

function practiceEpisode(row, source, ctx, {readReview, saveReason}) {
  const {changes} = row;
  const sequence = changes.length > 1;
  const identity = stack(strong(row.anchorName), hint(ctx.stamp(row.at)), hint(stages[row.stage]));
  const title = practiceKinds[row.kind] + (sequence ? ' · 连续操作 ' + number(changes.length) + ' 笔' : '');
  const line = (item, i) => element('span', '', (row.strategy ? '对象 ' + row.objects[i] + ' · ' : '') +
    (sequence || row.strategy ? practiceDirection(item) + ' ' : '') + practiceChange(item));
  const amount = element('span', 'learning-change-value');
  if (changes.length <= 3) amount.append(...changes.map(line));
  else amount.append(line(changes[0], 0), element('span', 'form-message', '中间 ' + number(changes.length - 2) + ' 笔'),
    line(changes.at(-1), changes.length - 1));
  const description = row.strategy ? decisionSize(row) :
    sequence ? '按整组核对' : editions[changes[0].edition];
  const change = stack(row.strategy ? decisionHeading(row) : group(strong(title), practiceQuality(row)),
    amount, hint(description + ' · ' + practiceSources[changes[0].source]));
  if (changes.length > 3 && row.kind === 'mixed') change.append(hint([...new Set(changes.map(practiceDirection))].join('、')));
  const entry = element('details', 'learning-review learning-episode', element('summary', '', identity, change, practiceResults(row)));
  if (row.strategy) entry.classList.add('learning-sequence');
  entry.ontoggle = () => {
    if (!entry.open || entry.childElementCount > 1) return;
    const body = practiceBody(row, source, ctx, saveReason), preview = stack();
    body.append(group(practiceReview(row.roomId, preview, ctx.stamp, readReview),
      hint('广告户 ' + source.accountIds.join('、') + ' · ' + interval(source.startedAt, source.endedAt, ctx.stamp))), preview);
    entry.append(body);
  };
  return entry;
}

function practiceProof(item, lesson, ctx, {practice, readEpisode, readReview}) {
  const {roomId, outcome} = item;
  const source = practice.sources.get(roomId);
  const preview = stack();
  const detail = lesson.strategy ? '回放' : '案例';
  const open = button('查看' + detail, () => readEpisode(item, row => {
    if (!row || row.kind !== lesson.kind || row.stage !== lesson.stage || row.strategy !== lesson.strategy ||
        lesson.strategy && row.outcome !== outcome ||
        lesson.jointDirection && !row.changes.every(change => amountAction(change.action) &&
          (change.next > change.previous) === (lesson.jointDirection === 'up')) ||
        outcome !== 'observed' && row.quality !== 'comparable') {
      preview.replaceChildren(hint(lesson.strategy ? '原决策证据缺失或已变化，请刷新后重新核对。' : '原案例缺失或已变化，请刷新后重新核对。'));
      return;
    }
    const close = button('收起' + detail, () => {
      preview.replaceChildren();
      open.focus();
    }, 'button table-button');
    const title = row.strategy ? group(strong(row.anchorName), decisionHeading(row)) :
      group(strong(row.anchorName + ' · ' + practiceKinds[row.kind]), practiceQuality(row), hint('整组 ' + number(row.changes.length) + ' 笔'));
    preview.replaceChildren(element('section', 'learning-proof', heading(title, close), practiceBody(row, source, ctx)));
    close.focus();
    if (row.strategy) preview.scrollIntoView({block: 'start'});
  }), 'text-button');
  return element('li', '', group(lesson.strategy ? decisionResult(outcome) : badge(practiceOutcomes[outcome], outcome === 'against' ? 'warn' : ''),
    strong('@' + source.awemeId), ctx.stamp(item.at), hint('开播后 ' + practiceDuration(item.at - source.startedAt) + ' · 房间号 ' + roomId + ' · 广告目标 ' + practiceGoal(source)),
    open, practiceReview(roomId, preview, ctx.stamp, readReview)), preview);
}

function practiceEvidence(row, ctx, history) {
  const examples = row.evidence.toSorted((a, b) => Number(b.outcome === 'against') - Number(a.outcome === 'against'));
  const entries = examples.map(item => practiceProof(item, row, ctx, history));
  const toggle = row.against && examples.some(item => item.outcome !== 'against') ? control('只看反例', false) : null;
  if (toggle) toggle.onchange = event => {
    entries.forEach((entry, index) => { entry.hidden = event.target.checked && examples[index].outcome !== 'against'; });
  };
  return element('section', 'learning-review-evidence',
    heading(strong((row.strategy ? '决策回放' : '引用案例') + ' · ' + number(entries.length) + ' / ' + number(row.episodes) + ' 组'), toggle),
    hint('同一主播每个开播日最多计一票。仅观察的组不计票。' + (row.strategy ? '正例' : '支持') + '表示符合归纳条件，不能据此认定操作有效。'),
    element('ul', 'learning-pattern-evidence', ...entries));
}

function practiceLesson(row, ctx, history) {
  const {tier, scope, support, against, observed, strategy} = row;
  const scene = practiceScene(row);
  const sceneDetail = scene ? stack(group(badge(scene.level, scene.level.startsWith('改善') ? 'info' : 'warn'),
    strong(scene.label)), row.contrast ? hint(row.contrast + ' 只列代表路径，结果有分歧，先核对本场条件。') : null, hint(scene.stats + '。同一场景可能出现在多条归纳中，不重复计票。')) : null;
  const identity = stack(group(badge(practiceTiers[tier], {stable: 'live', reference: 'info', disputed: 'warn'}[tier]),
    patternScopes[scope]), strong(scope === 'team' ? number(row.anchors) + ' 位主播' : row.anchorName),
    hint((strategy ? practiceStrategies[strategy] + ' · ' : '') + stages[row.stage]));
  const joint = row.jointDirection === 'up' ? '提价与加预算' : '降价与减预算';
  const statement = stack(strong(row.title), sceneDetail, row.jointDirection ? hint(joint + '按整组核对，只计整组结果。') : null,
    element('span', 'learning-lesson-summary', strategy ? '下次验证 · ' + row.nextCheck : row.summary),
    strategy ? group(hint('改善信号 ' + number(row.favorable) + ' 组'),
      element('span', row.adverse ? 'learning-caution' : 'form-message', '风险信号 ' + number(row.adverse) + ' 组'),
      hint('信号不单独计票')) : null);
  const counts = stack(strong((strategy ? '正例 ' : '支持 ') + number(support) + ' 票'), element('span', against ? 'learning-caution' : '',
    '反例 ' + number(against) + ' 票'), observed ? hint('未计票 ' + number(observed) + ' 组') : null,
    element('span', 'learning-pattern-link', strategy ? '查看回放与验证条件' : '查看验证依据'));
  const entry = element('details', 'learning-review learning-lesson', element('summary', '', identity, statement, counts));
  if (strategy) entry.classList.add('learning-strategy');
  entry.ontoggle = () => {
    if (!entry.open || entry.childElementCount > 1) return;
    const usage = scope === 'team' ? '跨主播仅提示共性风险。' +
      (['stable', 'reference'].includes(tier) ? '不能据此推断本主播表现。' : practiceUsage[tier]) : practiceUsage[tier];
    entry.append(stack(facts({验证依据: number(row.days) + ' 个开播日 · ' + number(row.episodes) + ' 组 · ' + number(row.actions) +
        ' 笔操作 · 去重后 ' + number(support + against) + ' 票',
      ...(strategy && {归纳说明: scene?.summary || row.summary}),
      ...(scene && {场景复核: '汇总同阶段、同类操作前状态与决策目标，允许不同操作顺序。上方正反票仅统计本条具体操作路径。场景信号仅提示复查，不能直接触发调控。'}), [strategy ? '下次验证' : '下次核对']: strong(row.nextCheck),
      风险提示: row.caution, 'AI 使用限制': usage,
      最近记录: ctx.stamp(row.lastAt)})),
    practiceEvidence(row, ctx, history));
  };
  return entry;
}

function practiceFields(view) {
  return ['awemeId', 'kind', 'stage', ...(practiceCases(view) ? ['quality'] : ['tier', 'scope'])];
}

function practiceRequest(query) {
  const input = {action: 'operatorLessons', view: query.view};
  for (const key of practiceFields(query.view)) if (query[key]) input[key] = query[key];
  if (query.match === 'joint') input.kind = 'mixed';
  return input;
}

function practiceShortcuts(query, readTeam) {
  const cases = practiceCases(query.view), decision = wholeDecision(query.view);
  const group = element('div', 'learning-practice-shortcuts');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', '快捷筛选');
  function add(name, key, value) {
    const active = query[key] === value && !(key === 'scope' && cases);
    const option = button(name, () => {
      if (key === 'scope') {
        if (cases) {
          query.view = decision ? 'strategies' : 'lessons';
          query.match = query.tier = '';
        }
        query.awemeId = '';
      }
      if (key === 'match' && (!decision || !['support', 'against', 'adverse', 'observed'].includes(value))) query[cases ? 'kind' : 'tier'] = '';
      if (value === 'joint') query.kind = '';
      if (key === 'kind' || key === 'tier') query.match = '';
      query[key] = active ? '' : value;
      readTeam('practice', 0, value);
    }, 'button table-button');
    option.dataset.shortcut = value;
    option.setAttribute('aria-pressed', String(active));
    group.append(option);
  }
  if (decision) {
    add(cases ? '只看正例' : '有正例', 'match', 'support');
    add(cases ? '只看反例' : '有反例', 'match', 'against');
    add(cases ? '仅风险信号' : '有风险信号', 'match', 'adverse');
    add(cases ? '只看未计票' : '有观察记录', 'match', 'observed');
  }
  add('跨主播归纳', 'scope', 'team');
  if (cases) {
    add('含加预算', 'match', 'budget');
    add('含调价', 'match', 'bid');
    add('连续操作', 'match', 'sequence');
    add('组合操作', 'kind', 'mixed');
    add('只看可比较', 'quality', 'comparable');
  } else {
    if (decision) {
      add('跨场风险', 'match', 'sceneRisk');
      add('跨场改善', 'match', 'sceneGain');
      add('跨场分歧', 'match', 'sceneConflict');
    }
    add('稳定与可参考', 'match', 'reference');
    if (!decision) add('有反例', 'match', 'against');
    add('单次观察', 'tier', 'single');
    if (!decision) add('同向组合', 'match', 'joint');
  }
  return group;
}

function practiceTools(query, {readTeam, accounts}) {
  const anchors = Object.fromEntries(accounts.flatMap(row => row.awemes.filter(item => item.valid !== false)
    .map(({awemeId, name}) => [awemeId, name && name !== awemeId ? name + ' · @' + awemeId : '@' + awemeId])));
  const options = {
    awemeId: ['主播', {'': '全部主播', ...anchors}],
    strategy: ['决策类型', {'': '全部决策', ...practiceStrategies}],
    kind: ['操作类型', {'': '全部操作', ...practiceKinds}],
    stage: ['直播阶段', {'': '全部阶段', ...stages}],
    quality: ['证据质量', {'': '全部证据', ...practiceQualities}],
    tier: ['归纳级别', {'': '全部级别', ...practiceTiers}],
    scope: ['归纳范围', {'': '全部范围', ...patternScopes}],
  };
  const keys = practiceFields(query.view);
  if (wholeDecision(query.view)) keys.splice(1, 0, 'strategy');
  const mode = segmented('投手实战视图', practiceViews, query.view, view => {
    if (view === query.view) return;
    query.view = view;
    if (!wholeDecision(view)) query.strategy = '';
    query.match = '';
    readTeam('practice', 0, 'view');
  });
  const selected = keys.filter(key => query[key]).length + Number(!!query.match);
  const toggle = button(selected ? '筛选 ' + selected : '筛选', () => {
    query.expanded = !query.expanded;
    toggle.setAttribute('aria-expanded', String(query.expanded));
  }, 'button learning-filter-toggle');
  toggle.setAttribute('aria-expanded', String(!!query.expanded));
  const choices = element('div', 'learning-filter-options');
  for (const key of keys) {
    const [name, values] = options[key];
    const choice = select(values, query[key] ?? '');
    choice.setAttribute('aria-label', name);
    choice.dataset.field = key;
    choice.onchange = () => {
      query[key] = choice.value;
      if (key === 'tier' || key === 'kind' && (practiceCases(query.view) || query.match === 'joint')) query.match = '';
      if (key === 'awemeId' && query.awemeId && query.scope === 'team') query.scope = '';
      if (key === 'scope' && query.scope === 'team') query.awemeId = '';
      readTeam('practice', 0, key);
    };
    choices.append(choice);
  }
  const reset = button('清空筛选', () => {
    for (const key of Object.keys(options)) delete query[key];
    query.match = '';
    readTeam('practice', 0, 'view');
  });
  reset.disabled = !selected;
  return element('div', 'learning-filters learning-practice-tools', mode, toggle, choices, reset,
    practiceShortcuts(query, readTeam));
}

function practiceCoverage(coverage, query) {
  const {sessions, mature, withLogs, actions, episodes, comparable, observed, incomplete, windows} = coverage;
  const decision = wholeDecision(query.view);
  const overview = group(strong(query.awemeId ? '所选主播' : '全部主播'), '复盘 ' + number(sessions) + ' 场 · 已核实 ' +
    number(mature) + ' 场 · 有操作 ' + number(withLogs) + ' 场');
  const summary = element('dl', 'learning-practice-counts', valueCell('操作记录', number(actions) + ' 笔'),
    valueCell(decision ? '决策回放' : '合并后', number(episodes) + ' 组'), valueCell('可比较', number(comparable) + ' 组'),
    valueCell('仅观察', number(observed) + ' 组'), valueCell('证据不足', number(incomplete) + ' 组'));
  const more = fold('数据口径与 AI 引用', facts({
    数据范围: '按所选主播汇总，其他筛选只影响下方列表。一个案例可同时被同主播和跨主播归纳引用，归纳条数不能相加计算操作量。',
    ...(decision && {决策回放: '按整套决策统计操作和时段。可比较表示前后时段符合核对条件，仍需结合具体决策判断能否计票。',
      信号与票数: '改善信号和风险信号按组统计，包含仅观察的记录。正例和反例按主播和开播日去重计票。仅有风险信号时不能认定为反例。'}),
    完整时段: practiceMinutes.map(m => m + ' 分钟 ' + number(windows[m]) + ' 组').join(' · '),
    前后核对: '整组取首笔前和末笔后的实际时段。优先看 10 分钟，其次看 20、30 分钟。3、5 分钟仅供观察。窗口可重叠，请勿相加。',
    证据缺口: '归属待核的记录仅作操作线索。订正按窗口核对，缺读数不按零计算。归因付费可能延迟回传，零次付费、零消耗或依据不足时不计算付费成本。',
    使用限制: '单次仅观察，初步规律需复查。有争议时先看反例。跨主播只提示风险，本场实测优先。',
    历史参考: '按本场授权使用匿名归纳，先核对广告目标、操作前状态和反例。引用经验不增加投放权限。',
  }));
  return element('section', 'learning-state learning-practice-coverage', overview, more, summary,
    element('p', 'learning-caution', '只读回放，无法修改广告。仅按整场同期消耗和广告归因付费次数核对，结果不能证明因果关系。'));
}

function practiceMatchCount(rows, match) {
  if (!Object.hasOwn(practiceSteps, match)) return '';
  const steps = rows.reduce((n, row) => n + row.changes.filter(practiceSteps[match]).length, 0);
  const pending = rows.filter(row => row.ownerEvidence === 'historical').length;
  return ' · ' + (match === 'bid' ? '调价 ' : '加预算 ') + number(steps) + ' 笔' +
    (pending ? ' · 归属待核 ' + number(pending) + ' 组' : '');
}

function practicePanel(query, ctx, history) {
  const {practice, readTeam} = history;
  const {sources, coverage} = practice;
  const {view, offset, match} = query;
  const local = filterPractice(query);
  const selected = local ? practice.rows.filter(row => (!match || practiceMatches[match](row)) &&
    (!query.strategy || row.strategy === query.strategy)) : practice.rows;
  const rows = local ? selected.slice(offset, offset + practicePageSize) : selected;
  const total = local ? selected.length : practice.total;
  const truncated = local ? offset + rows.length < total : practice.truncated;
  const partial = local && practice.truncated;
  const count = hint((partial ? '已筛查 ' + number(practice.rows.length) + ' / ' + number(practice.total) + '，找到 ' : '共 ') +
    number(total) + (view === 'episodes' ? ' 组案例' : view === 'sequences' ? ' 组回放' : ' 条归纳') + practiceMatchCount(selected, match) +
    (total > practicePageSize ? ' · 第 ' + number(offset / practicePageSize + 1) + ' / ' + number(Math.ceil(total / practicePageSize)) + ' 页' : ''));
  count.setAttribute('role', 'status');
  const list = stack(...rows.map(row => practiceCases(view) ?
    practiceEpisode(row, sources.get(row.roomId), ctx, history) : practiceLesson(row, ctx, history)));
  if (!rows.length) list.append(empty(partial ? '已筛查的记录中暂无匹配项，可继续筛查。' : coverage.episodes ?
    '没有符合条件的' + practiceViews[view] + '，可调整筛选条件。' :
    '当前范围暂无可核实的操作记录。可在「每场复盘」查看已归档场次。'));
  const nav = group(count);
  if (offset || truncated) {
    const previous = button('上一页', () => readTeam('practice', offset - practicePageSize, 'page'), 'button table-button');
    const next = button('下一页', () => readTeam('practice', offset + practicePageSize, 'page'), 'button table-button');
    previous.disabled = !offset;
    next.disabled = !truncated;
    nav.append(previous, next);
  }
  if (partial) nav.append(button('继续筛查', () => readTeam('practice', practice.rows.length, 'more'), 'button table-button'));
  const notes = {episodes: '快捷筛选可查组合内的调价和加预算。', lessons: '归纳可能引用同一组操作，单次仅观察。',
    sequences: '按整套决策核对操作前、中、后实测。「仅风险信号」只看未计票的风险记录。',
    strategies: '具体操作路径和相似场景分别复核。风险、改善和分歧按独立主播日统计，不与原案例的正反票相加。'};
  nav.append(hint(notes[view]));
  return stack(practiceCoverage(coverage, query), practiceTools(query, history), nav, list);
}

function agentPanel(data, query, ctx, history, flush, toggleSharing) {
  const {stamp} = ctx;
  const {reports, patterns, practice, readTeam, enabled} = history;
  const ad = data.source === 'ad';
  const results = ad ? {...agentResults, zero: '零次付费'} : agentResults;
  const {queue, canRead, canContribute, contributionIds, admin, rows, cards, models} = data;
  const upload = element('section', 'learning-state',
    heading(group(title('本机上传'), badge('待上传 ' + number(queue.pending) + ' 条', queue.pending ? 'info' : ''),
      badge('受阻 ' + number(queue.blocked) + ' 条', queue.blocked ? 'warn' : '')),
    canContribute ? button('手动补传', event => { if (event.isTrusted) flush(); }) : null),
    queue.lastError ? element('p', 'learning-caution', '上次上传异常 · ' + queue.lastError) : null,
    toggleSharing && (canContribute || data.sharing) ? group(
      button(data.sharing ? '停止自动归集' : '开启自动归集', event => { if (event.isTrusted) toggleSharing(!data.sharing); }),
      hint('开启后，本机内置 AI 的新判断会上传到团队中心，包含场次、广告户、模型、业务摘要及目标。关闭后已排队的记录仍会补传。')) : null,
    data.truncated ? hint('当前仅显示部分记录。可通过 MCP 按场次查询并逐页获取案例。') : null,
    canContribute ? fold('可贡献的广告户（' + contributionIds.length + ' 户）', hint(contributionIds.join('、'))) :
      hint('本设备暂未获贡献权限，无法上传。'),
    hint('同一场次的广告户须全部获准。贡献权限不授予知识库读取或广告写入权限。'));
  if (!canRead && !canContribute) return stack(upload, empty('团队 AI 经验暂不可用，请联系管理员核对设备授权。'));
  const choices = {...(enabled && practice !== null && {practice: '投手实战'}),
    ...(enabled && patterns !== null && {patterns: '归纳经验'}),
    ...(enabled && reports !== null && {reports: '每场复盘', validation: '跨场验证'}),
    ...(canContribute && {cases: '案例与同期结果'}), ...(canRead && {cards: '经验验证', models: '模型表现'})};
  const keys = Object.keys(choices);
  const current = Object.hasOwn(choices, query.view) ? query.view : keys[0];
  const controls = keys.length > 1 ? segmented('团队 AI 经验', choices, current, selectView) : title(choices[current]);
  if (canRead) controls.classList.add('learning-agent-nav');
  const content = stack();
  function selectView(key) {
    query.view = key;
    const review = key === 'reports' || key === 'validation';
    const historyPage = key === 'practice' ? practice : key === 'patterns' ? patterns : review ? reports : null;
    if (historyPage !== null && !fresh(historyPage?.asOf, history.now())) return readTeam(key);
    for (const [index, item] of [...controls.children].entries()) item.setAttribute('aria-pressed', String(keys[index] === key));
    if (key === 'practice') {
      content.replaceChildren(practicePanel(query.practice, ctx, history));
      return;
    }
    if (key === 'patterns') {
      content.replaceChildren(experiencePatterns(patterns, query.patterns, ctx, history));
      return;
    }
    if (review) {
      content.replaceChildren(sessionReviews(reports, query[key], ctx, key === 'validation', () => readTeam(key, reports.rows.length)));
      return;
    }
    let view;
    if (key === 'cases') {
      const options = [
        ['案例类型', {'': '全部类型', ...agentKinds}, (row, kind) => row.kind === kind],
        ['记录动作', {'': '全部动作', ...actions}, (row, action) => row.action === action],
        ['同期结果', {'': '全部结果', ...results}, (row, status) => resultStatus(row) === status],
      ];
      view = filters(query.cases, options, rows, list => list.map(row => agentCase(row, stamp, ad)),
        '案例', '模型、判断依据、房间号、户号或事件编号', admin ? '授权范围内' : '本设备');
    } else if (key === 'cards') {
      view = filters(query.cards, [], cards, list => list.map(agentCard),
        '经验', '来源房间、户号或经验内容', '独立场次验证后');
    } else {
      view = models.length ? table('模型表现', ['上报模型', '覆盖场次', '决策数', '已评估', '成本达标', '成本超标', ad ? '零次付费' : '零实单'],
        models.map(row => [ad ? stack(text(row.model), hint('广告目标 ' + adGoal(row))) : text(row.model), ...[row.rooms, row.decisions, row.evaluated, row.within, row.over, row.zero].map(number)])) :
        empty('暂无可评估的模型决策。');
    }
    const scope = key === 'cases' ? admin ? '仅展示中心已接收的授权范围内团队案例。' : '仅展示中心已接收的本设备贡献范围内的案例。' :
      '仅统计读取权限覆盖的完整户组和已成熟场次。' + (metric(data.sampleSize) ? '本次样本共 ' + number(data.sampleSize) + ' 条决策。' : '');
    content.replaceChildren(element('p', 'control-impact', ad ?
      '仅使用经核验的整场广告归因读数，比较决策后约 10 分钟内的新增付费和消耗。观测期数据不作为整场依据。动作仅供预演，结果不代表因果关系。' :
      '按整场同期消耗与企业甲实单核算。记录中的动作不代表已执行，同期结果不能证明因果关系。'),
    hint(scope + (data.truncated ? '本次只返回部分记录。' : '')), view);
  }
  selectView(current);
  const sharing = canRead && canContribute ?
    fold('本机上传 · ' + (data.sharing ? '已自动归集' : '未开启自动归集') +
      (queue.pending || queue.blocked ? ' · 待上传 ' + number(queue.pending) + ' 条 · 受阻 ' + number(queue.blocked) + ' 条' : ''), upload) : upload;
  if (sharing !== upload) {
    sharing.open = !!queue.blocked || !!queue.lastError || !!query.upload;
    sharing.ontoggle = () => { query.upload = sharing.open; };
  }
  const uploadPanel = canRead && !canContribute && !data.sharing && !queue.pending && !queue.blocked && !queue.lastError ? null : sharing;
  if (canRead) return stack(element('div', 'learning-team-tools', controls, uploadPanel), content);
  return stack(uploadPanel, hint('本设备暂无团队经验读取权限，无法查看经验验证和模型表现。'), controls, content);
}

function permissionsPanel(data, query, accounts, action, grant) {
  const {operators, version} = data;
  const contribution = action === 'agentGrant';
  const permission = contribution ? '贡献权限' : '查看权限';
  const block = stack(heading(title(permission), hint('版本 ' + version)),
    hint(contribution ? '仅允许所选设备在已授权的广告户范围内上传 AI 决策、经验和复盘。贡献权限不授予知识库读取或广告写入权限。' :
      '选择投手设备，在已有广告户查看范围内单独授权。投手仅可读取中心知识库，不增加广告调控、托管或本机复盘权限。'),
    element('p', 'control-impact', contribution ? '同一场次的广告户须全部勾选才可贡献。撤回任一户后，该设备将无法继续上传该户组的记录。' :
      '同一场次涉及多个广告户时，须全部勾选后才能查看该户组的内容。撤回任一户，该组内容将不再可见。'));
  if (!operators.length) {
    block.append(empty('暂无可设置' + permission + '的投手设备。'));
    return block;
  }
  const names = new Map(accounts.map(row => [row.accountId, row]));
  const identity = row => row.name && row.name !== row.deviceId ? row.name + ' · ' + row.deviceId : row.deviceId;
  const selected = operators.find(row => row.deviceId === query.deviceId) ?? operators[0];
  const device = select(Object.fromEntries(operators.map(row => [row.deviceId, identity(row) + ' · ' +
    label(deviceStates, row.status) + ' · 已授权 ' + row.accountIds.length + ' 户'])), selected.deviceId);
  const body = stack();
  function render() {
    const row = operators.find(item => item.deviceId === device.value);
    query.deviceId = row.deviceId;
    const active = row.status === 'active';
    const allowed = new Set(row.viewIds), prior = new Set(row.accountIds), chosen = new Set(prior);
    const ids = [...new Set([...allowed, ...prior])];
    const find = input('', 128, '户名、户号或抖音号', 'search');
    find.setAttribute('aria-label', '筛选广告户');
    const choices = element('div', 'learning-accounts');
    const count = hint('');
    count.setAttribute('role', 'status');
    const save = button('核对变更', () => preview([...chosen]), 'button primary');
    const revoke = button('撤回全部', () => preview([]));
    revoke.disabled = !prior.size;
    const picker = stack(heading(group(strong('广告户'), count), element('label', 'search-field', find)),
      active ? null : hint('该设备已暂停或到期，仅可撤回已有授权。'), choices, group(save, revoke));
    function update() {
      count.textContent = '已授权 ' + prior.size + ' 户 · 已选 ' + chosen.size + ' 户';
      save.disabled = !active || [...chosen].some(id => !allowed.has(id)) ||
        chosen.size === prior.size && [...chosen].every(id => prior.has(id));
    }
    function filter() {
      const search = find.value.trim().toLowerCase().replace(/^@/u, '');
      const list = [];
      for (const id of ids) {
        const account = names.get(id);
        const anchors = array(account?.awemes).map(item => item.awemeId);
        if (search && ![id, account?.name, ...anchors].some(value => value?.toLowerCase().includes(search))) continue;
        const option = control(stack(strong(account?.name || '广告户'), hint(id),
          !allowed.has(id) ? hint('已超出设备查看范围') : anchors.length ? hint(anchors.join('、')) : null), chosen.has(id));
        const check = option.firstElementChild;
        check.setAttribute('aria-label', '广告户 ' + id);
        check.disabled = !active || !allowed.has(id) && !chosen.has(id);
        check.onchange = () => {
          if (check.checked) chosen.add(id);
          else chosen.delete(id);
          check.disabled = !allowed.has(id);
          update();
        };
        list.push(option);
      }
      choices.replaceChildren(...(list.length ? list : [empty(ids.length ? '没有匹配的广告户。' : '设备暂无可授权的广告户。')]));
    }
    function preview(accountIds) {
      const next = new Set(accountIds);
      const confirm = button(accountIds.length ? '确认保存' : '确认撤回', event => {
        if (event.isTrusted) grant({action, deviceId: row.deviceId, confirmation: row.confirmation, version, accountIds});
      }, 'button primary');
      const cancel = button('取消', () => {
        device.disabled = false;
        body.replaceChildren(picker);
        (accountIds.length ? save : revoke).focus();
      });
      device.disabled = true;
      body.replaceChildren(title('核对' + permission), facts({投手设备: identity(row),
        新增广告户: accountIds.filter(id => !prior.has(id)).join('、') || '无',
        撤回广告户: row.accountIds.filter(id => !next.has(id)).join('、') || '无',
        [contribution ? '保存后可贡献' : '保存后可查看']: accountIds.join('、') || '全部撤回'}), group(cancel, confirm));
      cancel.focus();
    }
    find.oninput = filter;
    update();
    filter();
    body.replaceChildren(picker);
  }
  device.onchange = render;
  render();
  block.append(field('投手设备', device), body);
  return block;
}

function roomName(row) {
  return stack(strong(name(row)), hint(row.awemeId), hint(row.roomId));
}

function roomTable(name, rows) {
  const heading = name === '中心场次' ? '实单成本 / 消耗与实单' : '付费成本 / 消耗与归因付费';
  const node = table(name, ['主播 / 房间号', '开播时间 / 状态', '本场学习成果', heading, '操作'], rows);
  node.classList.add('learning-rooms');
  return node;
}

function operationSummary(row) {
  const info = row.operatorSummary;
  if (!info || info.complete && !info.total) return null;
  if (!info.total) return hint('操作记录待补齐');
  return hint('操作 ' + number(info.total) + ' 笔 · 可比较 ' + number(info.comparable) + ' 笔' +
    (metric(info.used) ? ' · 纳入 ' + number(info.used) + ' 笔' : '') +
    (info.complete ? '' : ' · 日志不全'));
}

function sourceCounts(row) {
  const stats = row.contributionCounts;
  if (!stats) return null;
  const counts = ['source', 'support', 'against'].filter(key => stats[key]).map(key =>
    badge(roles[key] + ' ' + number(stats[key]) + ' 条', key === 'against' ? 'warn' : key === 'support' ? 'live' : 'info'));
  return counts.length ? group(...counts) : null;
}

const missingGoal = row => row.learningStatus?.pairedFacts > row.learningStatus?.goalFacts;

function evidenceFilter(row, key) {
  const status = row.learningStatus;
  if (key === 'pending') return row.complete && !row.mature;
  if (key === 'gaps') return !row.complete;
  if (key === 'missingGoal') return status?.pairedFacts > 0 && status.goalFacts === 0;
  if (key === 'noPoint') return status?.goalFacts > 0 && status.points === 0;
  if (key === 'comparable') return status?.comparable > 0;
  return row[key];
}

function sessionList(data, query, ctx, anchor) {
  const {stamp, day, detail} = ctx;
  const cards = new Map(data.cards.map(card => [card.id, card]));
  const selected = anchor && new Set(anchor.roomIds);
  const sessions = selected ? data.sessions.filter(row => selected.has(row.roomId)) : data.sessions;
  function outcome(row) {
    const lead = cards.get(row.contributionCounts?.id);
    const sources = sourceCounts(row);
    if (lead && sources) {
      const score = Number.isFinite(lead.score) ? '本条当前 ' + scoreText(lead.score) : '本条暂未评分';
      sources.append(button(score, () => ctx.versions(lead), 'text-button learning-linked-score'));
    }
    const status = row.learningStatus;
    return stack(sources, element('span', '', text(row.takeaway)), operationSummary(row),
      status ? hint('预测点 ' + number(status.points) + ' · 可核对 ' + number(status.comparable) +
        (status.reason ? ' · ' + status.reason : '')) : null);
  }
  const options = [
    ['开播日', {'': '全部开播日', ...Object.fromEntries(sessions.map(row => [day(row.startedAt), day(row.startedAt)]))},
      (row, key) => day(row.startedAt) === key],
    ['直播状态', {'': '全部状态', ...states}, (row, key) => row.status === key],
    ['证据状态', {'': '全部证据', mature: '已成熟', pending: '待成熟', gaps: '证据不全', missingGoal: '缺同期目标',
      noPoint: '有同期目标但无预测点', comparable: '有可核对预测', manual: '人工干预', promotion: '促销'}, evidenceFilter],
    ['学习成果', {'': '全部成果', source: '来源经验', support: '提供支持', against: '出现反例', operations: '有操作记录'},
      (row, key) => key === 'operations' ? row.operatorSummary?.total : row.contributionCounts?.[key]],
  ];
  function draw(rows) {
    return [roomTable('本机复盘场次', rows.map(row => [
      roomName(row), stack(stamp(row.startedAt), sessionBadges(row)),
      outcome(row),
      stack(strong(cost(row.paired?.spendFen, row.paired?.orderCount)),
        hint(money(row.paired?.spendFen) + ' · ' + number(row.paired?.orderCount) + ' 次'),
        row.targetCostFen ? hint('目标 ' + goal(row)) : null, row.product ? hint(row.product) : null),
      button('查看详情', () => detail(row.roomId), 'button table-button'),
    ]))];
  }
  const summary = anchor ? group(button('返回学习漏斗', () => ctx.openFunnel()), title(name(anchor)),
    hint('有预测点的成熟场次 · ' + anchor.accountIds.join('、'))) : learningState(data, ctx.health(), ctx.openFunnel);
  return stack(summary, filters(query, options, sessions, draw, '场次', '主播、房间号、户号、产品或学习成果', '本机'));
}

function syncPanel(ctx) {
  const dates = Array.from({length: 30}, (_, index) => ctx.day(ctx.now() - index * 86_400_000));
  const date = select(Object.fromEntries(dates.map(value => [value, value])), dates[0]);
  return section('按下播日补录', hint('按北京时间核对最近 30 天内的指定下播日。'),
    group(field('下播日', date), button('补录中心场次', () =>
      ctx.save({action: 'sync', day: date.value}, '已核对所选下播日的中心记录。', 'sessions'))));
}

function annotation(row, save) {
  const goals = targets(row, false);
  const product = input(row.product, 40, '产品名称或标签');
  const promotion = control('本场有促销', row.promotion);
  const manual = control('存在人工干预', row.manualMark ?? row.manual);
  const note = input(row.note, 180, '如换品、换价、额外流量等，最多 180 字', 'textarea');
  const {body} = form('保存标注', () => {
    const values = goals.read();
    if (!values) return;
    save({action: 'annotate', ...roomRef(row), updatedAt: row.updatedAt, ...values, product: product.value.trim(),
      promotion: promotion.firstElementChild.checked, manual: manual.firstElementChild.checked, note: note.value.trim()},
    '已保存本场标注。');
  }, hint('两个目标需同时填写或同时留空。标注不会改写既有决策。产品或促销变化后，条件不一致的旧窗口不再参与验证。勾选人工干预会隔离本场样本，包括已记录的操作。'),
  goals.node, editor(field('产品', product), group(promotion, manual)), field('业务说明', note));
  return fold('编辑目标与业务标注', body);
}

function reviewView(row) {
  return facts(Object.fromEntries(Object.entries(reviews).map(([key, name]) => [name, text(row[key])])));
}

function modelPermission(ctx, title, purpose, disclosure, submitText, request) {
  const available = ctx.models();
  if (!available.length) return hint('请先在场次工作台连接 GPT，再刷新知识库。');
  const model = select({'': '请选择模型', ...Object.fromEntries(available.map(id => [id, id]))}, '');
  const consent = control(disclosure, false);
  const check = consent.firstElementChild;
  const submit = button(submitText, event => {
    if (!event.isTrusted || !check.checked || !model.value || !ctx.models().includes(model.value)) return;
    check.checked = false;
    submit.disabled = true;
    request(model.value);
  }, 'button primary');
  check.disabled = submit.disabled = true;
  model.onchange = () => {
    check.checked = false;
    check.disabled = !available.includes(model.value);
    submit.disabled = true;
  };
  check.onchange = () => { submit.disabled = !check.checked || check.disabled; };
  return fold(title, hint(purpose), field('选择模型', model), consent, group(submit));
}

function modelReview(result, data, ctx) {
  const {session: row, proposal} = result;
  const review = row.aiReview;
  const block = section('GPT 复盘');
  if (review) {
    if (review.summary) block.append(strong(review.summary));
    block.append(hint(text(review.model) + ' · ' + ctx.stamp(review.at)), reviewView(review));
    if (review.proposal && row.identified) {
      if (proposal?.links) {
        for (const ref of proposal.links) {
          const match = result.contributions.find(item => item.id === ref.id && item.version === ref.version);
          const windowResult = ref.windowRole === 'support' ? '所选窗口支持该经验' : '所选窗口是该经验的反例';
          const summary = ref.role === 'source' ? '所选窗口是该经验的初始来源，不计入验证。' :
            ref.windowRole === ref.role ? '所选窗口与本场综合判断一致，计为 1 场' + label(roles, ref.role) + '。' :
              windowResult + '，本场综合计为' + label(roles, ref.role) + '。';
          if (match) block.append(group(strong(summary),
            button('查看关联经验 · ' + scoreText(match.score), () => ctx.versions(match), 'text-button')));
        }
      } else if (proposal?.draft) {
        block.append(group(strong('候选经验'), review.proposal,
          button('核对并新建经验', () => ctx.edit(row, null, proposal.draft))));
      } else {
        if (![review.correct, review.incorrect].includes(review.proposal)) block.append(hint(review.proposal));
        block.append(hint('此窗口仅供回看，不另建经验或重复计入验证。'));
      }
    }
  }
  if (review && !ctx.models().length) return block;
  if (data.demo) block.append(hint('离线演示不调用 GPT。'));
  else if (!row.complete) block.append(hint('待整场核算完整后可单独请求 GPT 复盘。'));
  else block.append(modelPermission(ctx, '单次复盘授权', '模型从本场证据中挑选值得复查的窗口。复盘不会修改投放或增加验证次数。',
    '我同意本次将该场脱敏后的经营数据和决策证据发送给所选 GPT 模型进行复盘。', review ? '重新生成 GPT 复盘' : '生成 GPT 复盘',
    model => ctx.save({action: 'review', ...roomRef(row), model, updatedAt: row.updatedAt}, 'GPT 复盘已生成。')));
  return block;
}

function decisionEvidence(source, stamp) {
  if (!source) return hint('本轮未记录输入快照。');
  let values;
  try { values = JSON.parse(source); } catch { return element('p', 'learning-note', text(source)); }
  const evidence = stack();
  const basis = values?.orderAnalysis;
  if (basis?.source === 'ad' && basis.scope === 'room') {
    evidence.append(facts({核算至: stamp(basis.through), 核算消耗: money(basis.spendFen),
      广告归因付费次数: number(basis.count), 付费成本: adCost(basis), 广告目标: adGoal(basis)}));
  } else if (values?.本场消耗分 != null || values?.核算消耗分 != null) {
    evidence.append(facts({
      本场消耗: money(values.本场消耗分), 本场归因付费: number(values.本场归因付费次数),
      核算至: stamp(values.核算截止时间毫秒), 未配对消耗: money(values.核算后新增消耗分),
      核算消耗: money(values.核算消耗分), 核算付费次数: number(values.核算广告归因付费次数),
    }));
  }
  evidence.append(fold('完整脱敏快照', element('pre', 'learning-evidence', JSON.stringify(values, null, 2))));
  return evidence;
}

function recordedGoal(row, stamp) {
  if (!positiveFen(row?.targetCostFen) || !positiveFen(row.targetOrders)) return '缺少同期目标';
  const details = [Object.hasOwn(goalSources, row.goalSource) ? goalSources[row.goalSource] : null,
    positiveFen(row.goalVersion) ? '版本 ' + row.goalVersion : null, validTime(row.goalAt) ? stamp(row.goalAt) : null];
  return stack(goal(row), hint(details.filter(Boolean).join(' · ') || '旧记录未保存目标来源和版本'));
}

function decisionView(row, ctx, cards) {
  const {stamp} = ctx;
  const {forecast, operatorReference: reference} = row;
  const value = input => {
    if (amountAction(row.action)) return positiveFen(input) ? money(input) : missing;
    if (row.action === 'adjust') return Number.isFinite(input) ? number(input) + '%' : missing;
    return typeof input === 'boolean' ? input ? '开启' : '关闭' : missing;
  };
  const initial = amountAction(row.initialAction) && positiveFen(row.initialPreviousFen) && positiveFen(row.initialNextFen)
    ? actionText({action: row.initialAction, previousFen: row.initialPreviousFen, nextFen: row.initialNextFen})
    : label(actions, row.initialAction);
  const proposal = row.strategy && row.strategy.state !== 'hold';
  const action = proposal ? '提议' + label(actions, row.strategy.candidate?.action) : label(actions, row.action);
  const status = row.notSubmitted ? '网关已确认未发送' : proposal ? label(strategyStates, row.strategy.state) : label(phases, row.phase);
  const result = fold(stamp(row.at) + ' · ' + label(origins, row.kind) + ' · ' + action + ' · ' + status,
  facts({
    决策编号: text(row.id), 模型: text(row.model), 策略版本: row.policyVersion ?? missing, 决策时目标: recordedGoal(row, stamp),
    广告户: row.accountId || '整场', 对象: row.edition ? label(editions, row.edition) + ' ' + (row.targetId ?? '') : missing,
    本场初判: initial, 初判依据: text(row.initialReason), 历史对照: text(row.comparison), 最终判断: label(actions, row.action),
    调整前后: value(row.previous) + ' → ' + value(row.next), 判断依据: text(row.reason),
    预测来源: label(sources, row.forecastSource), 维持预测: outcome(forecast?.hold),
    初判方案预测: outcome(forecast?.chosen), 复核条件: text(forecast?.review),
    请求号: text(row.requestId), 回执状态: label(phases, row.phase), 请求时间: stamp(row.at),
    初判时间: stamp(row.judgedAt), 决定时间: stamp(row.decidedAt), 下发时间: stamp(row.sentAt),
    回读时间: stamp(row.receivedAt), 记录时间: stamp(row.recordedAt),
  }));
  if (row.strategy) {
    const {proposalId, mode, state, candidate} = row.strategy;
    result.append(strong('策略提案'), facts({提案编号: text(proposalId), 放量模式: label(strategyModes, mode),
      提案状态: label(strategyStates, state), 候选动作: label(actions, candidate?.action), 候选编号: text(candidate?.id)}));
  }
  if (reference) {
    const known = cards.some(card => card.id === reference.id && card.version >= reference.version);
    const source = reference.reviewed ? (reference.used ? 'GPT 参考的投手经验' : 'GPT 未采纳的投手经验') : '本机参考的投手经验';
    result.append(group(strong(source), '版本 ' + reference.version + ' · 当时评分 ' + scoreText(reference.score),
      known ? button('查看当时版本', () => ctx.versions(reference), 'text-button') : hint('该版本当前不可查看。')),
    element('p', '', text(reference.text)));
  }
  if (row.forecastSource === 'comparison' && row.originalForecast) {
    result.append(strong('额外复核前的 GPT 初判预测'), facts({维持预测: outcome(row.originalForecast.hold),
      初判方案预测: outcome(row.originalForecast.chosen), 复核条件: text(row.originalForecast.review)}));
  }
  if (['unconfirmed', 'decided'].includes(row.phase)) result.append(element('p', 'control-impact',
    '尚无已核实的执行结果。请在调控历史或安全与接管页按原请求核对，避免重复提交。'));
  if (row.referencesHidden) return result;
  result.append(strong('决策时可见的证据'), row.omitted ? hint('本次展示的快照已达 4 MiB，原记录保留在本机。') : decisionEvidence(row.input, stamp));
  if (array(row.offered).length) {
    result.append(table('历史经验引用', ['经验 / 版本', '判断', '内容', '评分', '采用情况'],
      row.offered.map(item => [item.id + ' · 版本 ' + item.version, label(stances, item.stance), text(item.text),
        number(item.score), row.reviewUnavailable ? '复核未完成' : array(row.adopted).includes(item.id) ? '已采用' : '未采用'])));
  } else if (!reference?.reviewed) {
    result.append(hint(reference?.unavailable ? '本轮复核未完成，只展示本机证据。' :
      reference?.sent ? '已发送匿名摘要，回复未通过核对，本轮只展示本机证据。' :
      reference ? '此条本机投手经验未发送给模型。' : '本轮未额外复核本机经验。'));
  }
  return result;
}

function predictions(prediction) {
  if (!prediction) return hint('本次观测没有可用预测。');
  const references = array(prediction.cards).map(item => item.id + '（版本 ' + item.version + '）');
  const rows = Object.entries(methods).map(([key, name]) => {
    const row = prediction[key];
    const source = row?.fallback ? key === 'knowledge' ? '沿用相似场次' : '沿用本场基线' :
      key === 'baseline' ? '本场平均速度' : key === 'similar' ? number(prediction.cases) + ' 个历史场次' :
        references.join('、') || '未引用经验';
    return [name, estimate(row?.spendFen), number(row?.orders),
      row?.risk === true ? '有超标风险' : row?.risk === false ? '未提示超标' : '未知', row ? source : '无可用预测'];
  });
  return table('未来 10 分钟影子预测', ['预测方法', '预计消耗', '预计归因付费', '成本风险', '参考依据'], rows);
}

function experimentView(point, session, ctx) {
  const layered = point.blindEligible || point.blind ?
    blindView(point, session, ctx, {modelPermission, roomRef, stack, strong, hint, table}) : null;
  const result = point.experiment;
  if (result) {
    return stack(layered, strong('GPT 三组盲测 · ' + text(result.model)), hint(ctx.stamp(result.at) +
      (result.rescored ? ' · 已按订正后的实测重新计分，沿用原预测' : '')),
      table('GPT 三组盲测', ['模型可见信息', '预计消耗', '预计归因付费', '成本风险', '消耗误差', '归因付费误差', '综合误差'],
        Object.entries(experiments).map(([key, name]) => {
          const row = result[key];
          return [name, estimate(row.spendFen), number(row.orders), row.risk ? '有超标风险' : '未提示超标',
            estimate(row.spendErrorFen), number(row.ordersError), percent(row.loss)];
        })),
      hint('三组均按 10 分钟核对。综合误差为 0 至 100%，越低越好。单次比较不能证明历史信息对投放结果的因果影响。'));
  }
  if (layered || point.experimentEligible !== true) return layered;
  return modelPermission(ctx, 'GPT 三组盲测',
    '同一模型分别只看本场、参考相似案例、参考已验证经验与反例，预测后续 10 分钟。仅用于比较预测误差，不操作广告。',
    '我同意为这个窗口向所选 GPT 模型发送最多 3 次匿名请求，可能产生模型费用。中断后仅补做未完成的组。', '开始 GPT 三组盲测',
    model => ctx.save({action: 'experiment', ...roomRef(session), pointId: point.id, model}, '已完成三组盲测。'));
}

function pointView(point, session, demo, ctx, selected) {
  const actual = point.actual;
  const state = actual?.reason || (actual?.confounded ? '存在干扰' : actual?.mature ? '已成熟' : '待回传');
  const status = demo ? '' : point.blind ? ' · 已完成 AI 预测盲测' : point.experiment ? ' · 已完成 GPT 盲测' :
    point.blindEligible && point.blindCards ? ' · 可做 GPT 三组盲测，并与基础统计比较' :
    point.blindEligible ? ' · 可做 AI 预测盲测' : point.experimentEligible === true ? ' · 可做 GPT 三组盲测' : '';
  const panel = fold(ctx.stamp(point.at) + ' · ' + actionText(point) + ' · ' + state + status);
  panel.ontoggle = () => {
    if (!panel.open) return;
    panel.ontoggle = null;
    const period = positiveFen(actual?.durationMs) ? interval(point.through, point.through + actual.durationMs, ctx.stamp) +
      '（' + number(actual.durationMs / 60_000) + ' 分钟）' : '暂无完整窗口';
    panel.append(facts({观测编号: text(point.id), 核算至: ctx.stamp(point.through), 决策时累计: outcome(point),
      同期目标: recordedGoal(point, ctx.stamp), 实测窗口: period, 后续实测: metric(actual?.spendFen) && metric(actual.orders) ?
        outcome(actual) : '尚无结果', 核算状态: state, 结果入库: ctx.stamp(actual?.availableAt)}), predictions(point.prediction));
    if (point.similarCounts && !point.blindEligible && !point.blind) {
      const {exact, ratio, goal, stage} = point.similarCounts;
      panel.append(strong('开播前相似场次 · 只读'), metrics({严格匹配: number(exact), 调整幅度相近: number(ratio),
        目标相近: number(goal), 直播阶段相邻: number(stage)}), hint('按独立场次计数，最多取 8 场。' + matchingRule + shadowRule));
    }
    const experiment = !demo && experimentView(point, session, ctx);
    if (experiment) panel.append(experiment);
  };
  if (selected) panel.open = true;
  return panel;
}

function interval(start, end, stamp) {
  if (!validTime(start) || !validTime(end)) return missing;
  const from = stamp(start), to = stamp(end);
  return from + ' 至 ' + (from.slice(0, 10) === to.slice(0, 10) ? to.slice(11) : to);
}

function proofRows(item, ctx) {
  const rows = array(item.evidence);
  if (!rows.length) return null;
  return stack(...rows.map(row => {
    const operator = row.operator ? label(operatorSources, row.operatorSource) + ' · ' + ctx.stamp(row.operatorAt) : null;
    const period = metric(row.durationMs) && validTime(row.through) ?
      interval(row.through, row.through + row.durationMs, ctx.stamp) : '观测于 ' + ctx.stamp(row.at);
    const source = row.support == null ? '来源窗口' : row.support ? '支持窗口' : '反例窗口';
    return element('div', 'learning-proof', hint([source, operator, period].filter(Boolean).join(' · ')),
      group(strong(outcome(row)), element('span', '', windowCost(row)), row.targetCostFen ? hint('当时目标 ' + goal(row)) : null));
  }), item.windowCount > rows.length ? hint('共 ' + number(item.windowCount) + ' 个窗口，列出其中 ' + rows.length + ' 个。') : null);
}

function scoreChange(label, before, after, delta) {
  const scores = before === undefined ? scoreText(after) : scoreText(before) + ' → ' + scoreText(after);
  return group(strong(label + scores), Number.isFinite(delta) ? badge(signed(delta) + ' 分',
    delta === 0 ? '' : delta > 0 ? 'live' : 'warn') : null);
}

function roomChange(change) {
  if (!change) return null;
  const titles = {validated: '本场入库时 ', revised: '本场订正时 ', withdrawn: '本场撤回时 ', restored: '本场恢复时 '};
  const line = scoreChange(titles[change.kind], change.before, change.after, change.delta);
  if (change.simultaneous) line.append(hint('多场同时入库，只计算本场的影响。'));
  return line;
}

function contributions(result, ctx) {
  const rows = result.contributions;
  const block = section('本场对经验的贡献', strong(text(result.session.takeaway)),
    rows.length > 1 ? sourceCounts(result.session) : null);
  if (rows.some(row => row.role === 'previous')) block.append(hint('旧版验证保留被替换前的结果，不计入当前版本。'));
  if (result.contributionReason) block.append(hint(result.contributionReason));
  if (!rows.length) return block;
  for (const item of rows) {
    const role = label(roles, item.role);
    const tag = badge(role, item.role === 'source' ? 'info' : item.role === 'support' ? 'live' : 'warn');
    block.append(element('article', 'learning-contribution',
      heading(group(tag, lessonBadge(item), '第 ' + item.version + ' 版',
        hint((item.role === 'previous' ? '替换前' : '经验状态 · ') + label(statuses, item.status))),
        group((item.role === 'previous' ? '替换前重算 ' : '当前评分 ') + scoreText(item.score),
          button('查看经验', () => ctx.versions(item), 'text-button'))),
      roomChange(item.change),
      experienceLink(item, ctx),
      group(strong(label(stances, item.stance)), '经验目标 ' + goal(item)),
      item.reason ? hint(item.reason) : null, proofRows(item, ctx)));
  }
  return block;
}

function adjustmentHistory(history, change, ctx) {
  const totals = Object.entries(costChanges).filter(([key]) => history[key]).map(([key, name]) =>
    name + ' ' + number(history[key]) + ' 场');
  const side = item => stack(strong(metric(item.costFen) ? money(item.costFen) : item.spendFen ? '零次付费' : '无消耗'),
    hint(outcome(item)));
  const samples = history.examples.map(row => [
    stack(button('场次 ' + row.roomId, () => ctx.detail(row.roomId), 'text-button'), hint(ctx.stamp(row.at))),
    stack(change(row), strong(label(costChanges, row.result))), side(row.before), side(row.after),
  ]);
  return fold('过去同类调整 · ' + number(history.matched) + ' 场',
    strong(totals.join(' · ')),
    hint('近 30 天内本场开播前已结束的场次，户组、广告户、投放版本、直播阶段、商品和促销标注相同。每场只取首次可比较的同向调整，幅度可不同。'),
    hint('比较调整前后的整场付费成本，无需经营目标。仅供回看，不参与评分或 AI 分析。'),
    history.matched > samples.length ? hint('列出其中 ' + samples.length + ' 场，优先展示不同结果。') : null,
    table('同类调整前后对比', ['历史场次', '调整与结果', '操作前', '操作后'], samples));
}

function operatorWindow(row, ctx, history) {
  const amount = value => {
    if (typeof value === 'boolean') return value ? '开启' : '关闭';
    if (!Number.isFinite(value)) return missing;
    return row.action === 'adjust' ? number(value) + '%' : money(value);
  };
  const change = item => amount(item.previous) + ' → ' + amount(item.next);
  const side = item => item ? stack(strong(money(item.spendFen) + ' · ' + number(item.orders) + ' 次'),
    element('span', '', windowCost(item)),
    hint(interval(item.from, item.through, ctx.stamp))) : '缺少完整核算';
  return element('article', 'learning-contribution',
    heading(group(badge(label(operatorSources, row.source), row.source === 'manual' ? 'info' : ''), strong(label(actions, row.action)), change(row)),
    badge(label(operatorStates, row.status), row.status === 'ready' ? 'live' : 'warn')),
    hint([ctx.stamp(row.at), label(stages, row.stage), '广告户 ' + row.accountId,
      label(editions, row.edition) + ' ' + row.targetId].join(' · ')),
    row.status !== 'ready' && row.reason ? element('p', 'learning-caution', row.reason) : null,
    element('dl', 'learning-window', valueCell('操作前', side(row.before)), valueCell('操作后', side(row.after))),
    validTime(row.through) ? hint('操作前累计核算至 ' + ctx.stamp(row.through) + ' · ' + outcome(row)) : null,
    history ? adjustmentHistory(history, change, ctx) : null);
}

function operatorPanel(result, ctx) {
  const rows = result.operatorWindows;
  if (!rows.length && !result.operatorNote && !result.session.operatorSummary) return null;
  const summary = result.session.operatorSummary;
  const block = section('投手操作前后', group(operationSummary(result.session),
    summary?.comparable > 0 && summary.used === 0 ? badge('未纳入验证', 'warn') : null),
    result.operatorNote ? hint(result.operatorNote) : null);
  if (!rows.length) {
    if (!result.operatorNote) block.append(hint(summary?.complete ? '本场没有可见的操作记录。' : '操作日志暂不完整。'));
    return block;
  }
  if (!/付费.*回传/u.test(result.operatorNote)) block.append(hint(operatorNotice));
  const histories = new Map(result.operatorHistory.map(item => [item.operatorId, item]));
  for (const item of rows) block.append(operatorWindow(item, ctx, histories.get(item.id)));
  return block;
}

function sessionEvidence(row) {
  const status = row.learningStatus;
  if (!status) return null;
  return section('本场学习进度', metrics({在播观测: number(status.liveFacts), 同期证据: number(status.pairedFacts),
    有同期目标: number(status.goalFacts), 预测点: number(status.points), 可核对预测: number(status.comparable)}),
  status.reason ? hint(status.reason) : null, missingGoal(row) ?
    hint('有 ' + number(status.pairedFacts - status.goalFacts) + ' 条同期证据缺少同期目标。事后设置目标不能补算当时的预测。') : null);
}

function sessionDetail(result, data, ctx, pointId) {
  const {session: row, decisions, points, events} = result;
  const {paired} = row;
  const {stamp} = ctx;
  const orders = metric(row.orderCount) ? number(row.orderCount) + ' 次' + (row.complete ? '' : '（核算待确认）') : missing;
  const view = stack(heading(group(button(ctx.backLabel(), ctx.back), title(name(row)), sessionBadges(row)),
    row.identified ? button('新建经验', () => ctx.edit(row)) :
      hint('缺少已核实的主播身份，本场仅供查看与复盘。')),
  hint(stamp(row.startedAt) + ' 开播 · ' + (row.endedAt ? stamp(row.endedAt) + ' 下播' : '尚未下播') + ' · 房间号 ' + row.roomId),
  metrics({核算消耗: money(paired?.spendFen), 核算付费次数: number(paired?.orderCount), 付费成本: cost(paired?.spendFen, paired?.orderCount),
    经营目标: goal(row) + (row.goalSource === 'personal' ? ' · 沿用个人目标' : '')}),
  sessionEvidence(row), contributions(result, ctx), operatorPanel(result, ctx), ctx.activity(row),
  row.aiReview ? modelReview(result, data, ctx) : null,
  row.review ? (row.aiReview ? fold : section)('自动复盘', reviewView(row.review)) : null,
  row.note ? facts({业务说明: row.note}) : null,
  fold('核算与场次信息', facts({
    抖音号: row.awemeId, 广告户: row.accountIds.join('、'),
    本场消耗: money(row.sessionSpendFen) + ' · ' + stamp(row.observedAt),
    广告归因付费次数: orders + ' · ' + stamp(row.ordersAt),
    同时点核算至: stamp(paired?.through), 尚未配对消耗: money(paired?.unmatchedSpendFen),
    产品: row.product || '未标注', 促销活动: row.promotion ? '有' : '未标注',
    人工干预标注: (row.manualMark ?? row.manual) ? '有' : '未标注',
    证据更新: stamp(row.evidenceAt), 标注更新: row.updatedAt ? stamp(row.updatedAt) : '暂无标注',
  }), hint(maturity)), row.identified === undefined ? null : annotation(row, ctx.save));
  if (row.status === 'END' && !row.aiReview) view.append(modelReview(result, data, ctx));
  const unresolved = decisions.filter(item => ['decided', 'unconfirmed'].includes(item.phase)).length;
  if (unresolved) view.append(element('p', 'control-impact', '有 ' + unresolved + ' 笔决定尚待核实，请按原请求核对，避免重复提交。'));
  view.append(fold('决策快照与回执 · ' + decisions.length,
    row.decisionCount > decisions.length ? hint('本场共 ' + row.decisionCount + ' 条，仅显示最近 ' + decisions.length + ' 条。') : null,
    ...(decisions.length ? decisions.map(item => decisionView(item, ctx, data.cards)) : [hint('暂无本机决策记录。')])));
  const latest = points.filter(point => point.prediction).toSorted((a, b) => b.at - a.at)[0];
  const shadow = fold('影子预测与实测 · ' + points.length,
    hint('本机程序预测未来 10 分钟的新增消耗和归因付费，不调用模型。只比较当时可见的信息，未执行的方案没有实测收益。'));
  if (!data.demo) shadow.append(hint('完整成熟且无干扰的窗口，若存在同条件历史案例和开播前可用的已验证经验，可单独授权 GPT 三组盲测。'));
  if (latest && row.status === 'LIVING') shadow.append(hint('最近一次预测 ' + stamp(latest.at)), predictions(latest.prediction));
  if (!points.length) shadow.append(hint('暂无可核对的预测窗口。'));
  else for (const point of points) shadow.append(pointView(point, row, data.demo, ctx, point.id === pointId));
  if (pointId) shadow.open = true;
  const eventCount = result.eventCount ?? row.eventCount ?? events.length;
  view.append(shadow, fold('原始观测与订正 · ' + eventCount,
    hint('按记录时间倒序。' + (eventCount > events.length ? '仅显示最近 ' + events.length + ' 次观测。' : '')), events.length ?
    table('原始观测与订正', ['记录时间 / 来源', '消耗观测', '归因付费观测', '核算至', '同期消耗 / 归因付费', '同期目标', '状态'],
      events.map(event => [stack(stamp(event.at), hint(label(factSources, event.source))),
        stamp(event.observedAt), stamp(event.ordersAt), stamp(event.through), outcome(event),
        event.goal ? recordedGoal(event.goal, stamp) : '观测未记录目标',
        [label(states, event.status), event.complete ? '完整' : event.spendCoverage === 'unknown' ?
          '消耗覆盖待核实' : event.spendCoverage === 'incomplete' ? '消耗覆盖不全' : '不完整',
          event.corrected && '已订正'].filter(Boolean).join(' · ')])) : hint('暂无观测记录。')));
  return view;
}

function actionText(row) {
  if (amountAction(row.action)) {
    return actions[row.action] + (missingAmount(row) ? '（缺少有效金额）' : ' · ' + money(row.previousFen) + ' → ' + money(row.nextFen));
  }
  if (row.action !== 'adjust') return label(actions, row.action);
  return missingRate(row) ? '调幅（缺少方向或幅度）' : '调幅 · ' + rateText(row.rateDelta);
}

function conditionText(condition) {
  const scope = condition.accountId ? '广告户 ' + condition.accountId + ' · ' + label(editions, condition.edition) :
    condition.edition ? label(editions, condition.edition) : '';
  return [scope, actionText(condition), label(stages, condition.stage), label(bands, condition.band),
    ...(condition.weekGroup || condition.openingPeriod ?
      [weekGroups[condition.weekGroup ?? ''] + ' · ' + openingPeriods[condition.openingPeriod ?? ''] + '开播'] : []),
    '产品 ' + (condition.product || '未标注'), condition.promotion ? '有促销' : '无促销标注', goal(condition)].filter(Boolean).join(' · ');
}

function cardEditor(session, card, proposal, controls, ctx, split) {
  const condition = card?.condition ?? proposal?.condition;
  const goals = targets(condition ?? session, true);
  const content = input(proposal?.text ?? card?.text, 180, '写清适用条件和判断依据，最多 180 字', 'textarea');
  content.required = true;
  const stance = select(stances, card?.stance ?? proposal?.stance ?? '');
  if (!card && !proposal) {
    stance.prepend(new Option('请选择判断方向', '', true, true));
    stance.required = true;
  }
  const stage = select(stages, condition?.stage ?? stageAt(session.startedAt, session.endedAt ?? session.observedAt));
  const week = select(weekGroups, condition?.weekGroup ?? '');
  const period = select(openingPeriods, condition?.openingPeriod ?? '');
  const band = select(bands, condition?.band ?? bandFor(session));
  const product = input(condition?.product ?? session.product, 40, '与场次标注一致');
  const promotion = control('有促销活动', condition?.promotion ?? session.promotion);
  const restricted = card ? condition.accountId : session.accountId;
  const ids = session.accountIds.filter(id => controls.includes(id) && (!restricted || id === restricted));
  const action = select(ids.length ? actions : {observe: '观察'}, condition?.action ?? 'observe');
  const delta = element('select', '', new Option('请选择方向和幅度', ''),
    ...rateDeltas.map(value => new Option(rateText(value), String(value))));
  delta.autocomplete = 'off';
  if (rateDeltas.includes(condition?.rateDelta)) delta.value = String(condition.rateDelta);
  const change = field('调幅（百分点）', delta);
  const before = input(positiveFen(condition?.previousFen) ? decimal(condition.previousFen) : '', 20, '最多两位小数');
  const after = input(positiveFen(condition?.nextFen) ? decimal(condition.nextFen) : '', 20, '最多两位小数');
  before.inputMode = after.inputMode = 'decimal';
  const amounts = editor(field('调整前金额（元）', before), field('调整后金额（元）', after));
  amounts.oninput = () => after.setCustomValidity('');
  const edition = select(editions, condition?.edition ?? 'room');
  const accounts = Object.fromEntries(ids.map(id => [id, id]));
  const account = select(accounts, condition?.accountId ?? '');
  function choices() {
    const scope = action.value === 'observe';
    delta.required = action.value === 'adjust';
    change.hidden = delta.disabled = !delta.required;
    before.required = after.required = amountAction(action.value);
    amounts.hidden = before.disabled = after.disabled = !before.required;
    after.setCustomValidity('');
    const objects = ['standard', 'marketing', 'task'];
    const allowed = {observe: ['room'], hold: [...objects, 'mixed'], adjust: ['task'],
      create: ['standard', 'marketing'], pause: objects, enable: objects, budget: objects, bid: objects};
    const ids = allowed[action.value], previous = edition.value;
    edition.replaceChildren(...ids.map(id => new Option(editions[id], id)));
    if (ids.includes(previous)) edition.value = previous;
    edition.disabled = account.disabled = scope;
    const selected = account.value;
    const all = restricted ? {[restricted]: '整场 · 目标来自 ' + restricted} : {'': '整场全部关联户'};
    account.replaceChildren(...Object.entries(scope ? all : {'': '请选择广告户', ...accounts})
      .map(([id, value]) => new Option(value, id)));
    account.value = restricted || (scope ? '' : selected || (session.accountIds.length === 1 ? session.accountIds[0] : ''));
    account.required = !scope;
  }
  choices();
  action.onchange = choices;
  const {body} = form(split ? '拆分为新候选' : card ? '保存新版本' : '保存为候选', () => {
    const values = goals.read();
    if (!values) return;
    if (!content.value.trim()) {
      content.setCustomValidity('请填写经验内容。');
      content.reportValidity();
      return;
    }
    const next = {
      ...values, stage: stage.value, band: band.value, edition: edition.value, action: action.value,
      ...(action.value === 'adjust' && {rateDelta: Number(delta.value)}),
      product: product.value.trim(), promotion: promotion.firstElementChild.checked, accountId: account.value || null,
      ...(week.value && {weekGroup: week.value}), ...(period.value && {openingPeriod: period.value}),
    };
    if (missingRate(next)) return;
    if (amountAction(next.action)) {
      next.previousFen = readGoal(before.value, '1')?.targetCostFen;
      next.nextFen = readGoal(after.value, '1')?.targetCostFen;
      if (missingAmount(next)) {
        after.setCustomValidity('请填写两个不同的正数金额，最多保留两位小数。');
        after.reportValidity();
        return;
      }
    }
    if (split && Object.keys({...next, ...condition}).every(key => next[key] === condition[key])) {
      stage.setCustomValidity('拆分时请至少改变一个适用条件。');
      stage.reportValidity();
      return;
    }
    const command = card ? {action: split ? 'split' : 'edit', id: card.id, version: card.version} :
      {action: 'create', ...roomRef(session)};
    const note = split ? '已拆分为新候选，原经验保持不变。' : card ? '已保存新版本。' : '已新建候选经验。';
    ctx.save({...command, text: content.value.trim(), stance: stance.value, condition: next},
      note + '等待独立场次验证。', 'cards');
  }, field('经验内容', content), hint('请勿填写身份信息、网址、凭据或长编号。'), editor(field('判断方向', stance), field('产品', product)),
  hint('按未来 10 分钟的付费成本判断。有消耗而零次付费视为超标，无消耗时不计入成本验证。'),
  !ids.length ? hint('该场次没有可调控的广告户，仅支持整场观察。') : null,
  editor(field('投放动作', action), change, field('广告户', account), field('投放对象', edition)), amounts,
  editor(field('直播阶段', stage),
    field('当前成本状态', band), group(promotion), field('开播星期', week), field('开播时段', period)),
  hint('按北京时间的开播时刻划分，跨日不换组。时段包含起始时刻，不包含结束时刻。'), goals.node,
  hint(matchingRule + shadowRule + '新版本须由其他场次独立验证，保存经验不会直接操作广告。'));
  content.oninput = () => content.setCustomValidity('');
  body.oninput = () => stage.setCustomValidity('');
  const editorTitle = split ? '拆分条件 · 来源版本 ' + card.version : card ? '编辑经验 · 当前版本 ' + card.version : '新建经验';
  return stack(heading(title(editorTitle), button('取消编辑', ctx.back)),
    split ? hint('至少修改一项适用条件，如产品、促销、阶段、经营目标或调幅。新候选单独验证，原经验及版本不变。') : null,
    condition && missingRate(condition) ? hint('这条旧经验缺少调幅方向或幅度，不能正式引用。请补全后重新验证。') : null,
    condition && missingAmount(condition) ? hint('请补齐调整前后金额，再重新验证。') : null,
    facts({来源场次: session.roomId, 抖音号: session.awemeId, 完整广告户组: session.accountIds.join('、')}), body);
}

function lessonBadge(row) {
  if (!Object.hasOwn(lessonKinds, row.lessonKind)) return null;
  const kind = lessonKinds[row.lessonKind] + (row.origin === 'manual' ? '（人工假设）' : '');
  return badge(kind, row.lessonKind === 'failure' ? 'warn' : '');
}

function cardBadge(row) {
  const phase = (row.replacedAt ? '替换前' : '') + label(statuses, row.status);
  return group(badge(phase, eligible(row) ? 'live' : row.status === 'watch' ? 'warn' : ''),
    badge(row.operator ? '操作观察' : row.origin === 'auto' ? '自动提取' : '人工录入', 'info'), lessonBadge(row),
    missingRate(row.condition) ? badge('调幅不全，不能引用', 'warn') :
      missingAmount(row.condition) ? badge('金额不全，不能引用', 'warn') : eligible(row) ? badge('可引用', 'live') : null,
    array(row.conflicts).length ? badge('有冲突', 'warn') : null, array(row.duplicates).length ? badge('有重复', 'warn') : null);
}

function cardEvidence(card, ctx) {
  const examples = array(card.examples);
  const priorGoal = row => {
    if (row.originalTargetCostFen == null && row.originalTargetOrders == null) return null;
    const prior = goal({targetCostFen: row.originalTargetCostFen ?? card.condition.targetCostFen,
      targetOrders: row.originalTargetOrders ?? card.condition.targetOrders});
    return hint('原目标 ' + prior + (row.originalStance ? ' · ' + label(bands, row.originalStance) : ''));
  };
  const info = stack(facts({
    经验编号: card.id, 来源房间: card.sourceRoomId, 适用抖音号: card.awemeId, 完整广告户组: card.accountIds.join('、'),
    条件: conditionText(card.condition), 判断方向: label(stances, card.stance), 最近验证: ctx.stamp(card.lastValidatedAt),
    最近连续反例: number(card.lowStreak), 留出对照场次: number(card.utilitySamples), 版本更新时间: ctx.stamp(card.updatedAt),
    变更原因: text(card.changeReason), 状态依据: text(card.reason),
    ...(card.splitFrom && {拆分自: card.splitFrom.id + ' · 版本 ' + card.splitFrom.version}),
    ...(card.mergedInto && {合并至: card.mergedInto}), ...(card.merged?.length && {已合并: card.merged.join('、')}),
  }), metrics(Object.fromEntries(Object.entries(axes).map(([key, name]) => [name, number(card.axes?.[key])]))),
  hint('分项按 0 到 100 分展示，风险越高表示历史超成本风险越大。留出效用 50 分表示加入该经验后预测误差持平。无可比证据时不打分。'));
  if (examples.length) {
    if (examples.some(row => row.originalTargetCostFen != null || row.originalTargetOrders != null)) {
      info.append(hint('支持与反例按本条经验的目标成本核算。原场次目标不同时另列原目标，目标成本不同时附上原判断。'));
    }
    info.append(table('支持证据与反例', ['判断', '独立场次', '窗口起点', '消耗', '归因付费', '成本'],
      examples.map(row => [stack(badge(row.support ? '支持' : '反例', row.support ? 'live' : 'warn'), priorGoal(row)),
        button(row.roomId, () => ctx.detail(row.roomId), 'text-button'), ctx.stamp(row.at), money(row.spendFen),
        number(row.orders), cost(row.spendFen, row.orders)])));
  } else info.append(hint('暂无独立场次的证据或反例。'));
  if (card.segments?.length) info.append(table('按开播时间核对', ['开播星期', '开播时段', '支持场次', '反例场次'],
    card.segments.map(row => [weekGroups[row.weekGroup], openingPeriods[row.openingPeriod],
      number(row.support), number(row.against)])),
  hint('按北京时间分组，每场只计一次。可将反例集中的时段拆分为新候选，观察后续场次。'));
  return info;
}

function experienceLink(card, ctx) {
  return button(text(card.text), () => ctx.versions(card), 'text-button learning-note');
}

function canManage(card, data) {
  return !card.supersededBy && (card.condition.accountId === null || data.controlAccountIds.includes(card.condition.accountId));
}

function cardActions(card, ctx, includeVersion) {
  const actions = group();
  if (includeVersion) actions.append(button('版本记录', () => ctx.versions(card)));
  actions.append(button('编辑', () => ctx.edit(null, card)), button('拆分条件', () => ctx.edit(null, card, null, true)));
  if (card.status !== 'archived') {
    if (card.status !== 'paused') actions.append(button('暂停', () => ctx.transition('pause', card)));
    actions.append(button('归档', () => ctx.transition('archive', card)));
  }
  if (!card.awaitingEvidence && completeChange(card.condition) && ['watch', 'paused', 'archived'].includes(card.status)) {
    actions.append(button('恢复并复核', () => ctx.transition('restore', card)));
  }
  return fold('管理经验', actions);
}

function cardEntry(card, ctx, central) {
  const summary = group(strong(name(card)), central ? badge(label(statuses, card.status), 'info') : cardBadge(card),
    central ? (card.operator ? badge('操作观察', 'info') : null) : hint('版本 ' + card.version));
  const score = button(scoreText(card.score), () => ctx.versions(card), 'text-button learning-score');
  score.setAttribute('aria-label', '查看评分依据');
  const view = element('article', 'learning-card learning-entry', heading(summary, score), experienceLink(card, ctx),
    group(strong(label(stances, card.stance)), hint(conditionText(card.condition))),
    card.reason && !eligible(card) ? hint(card.reason) : null);
  const links = group(strong('支持 ' + number(card.support) + ' 场'),
    card.against ? badge('反例 ' + number(card.against) + ' 场', 'warn') : '反例 0 场',
    button('来源场次 ' + card.sourceRoomId, () => ctx.detail(card.sourceRoomId), 'text-button'));
  if (!central) links.append(button('评分与逐场记录', () => ctx.versions(card), 'text-button'));
  view.append(heading(links, !central && ctx.canManage(card) ? cardActions(card, ctx, true) : null));
  return view;
}

const noLocalCards = '本机经验卡为 0。自动提取需要场次已下播、核算数据成熟、目标完整，并有可比的预测或操作窗口。可在「更多」的「学习漏斗」查看缺失原因。';

function cardList(data, query, ctx, central) {
  const sessions = central ? data.rooms : data.sessions.filter(row => row.identified);
  const rooms = new Map(sessions.map(row => [row.roomId, row]));
  const rank = card => central || eligible(card) ? 0 : ['paused', 'archived'].includes(card.status) ? 2 : 1;
  const rows = data.cards.map(card => ({...card, anchorName: rooms.get(card.sourceRoomId)?.anchorName}))
    .sort((a, b) => rank(a) - rank(b) || (b.score ?? -1) - (a.score ?? -1) || b.updatedAt - a.updatedAt);
  const options = [
    ['经验状态', central ? {'': '全部状态', active: '生效', trusted: '可信'} : {'': '全部状态', ...statuses}, (row, key) => row.status === key],
    ['投放动作', {'': '全部动作', ...actions}, (row, key) => row.condition.action === key],
  ];
  const tools = heading(strong(central ? '中心共享 ' + rows.length + ' 条经验' :
    '可引用 ' + rows.filter(eligible).length + ' 条 · 有反例 ' + rows.filter(row => row.against).length + ' 条'));
  if (!central) {
    const source = select(Object.fromEntries(sessions.map(row =>
      [row.roomId, name(row) + ' · ' + ctx.stamp(row.startedAt) + ' · ' + row.roomId])), sessions[0]?.roomId ?? '');
    const add = button('新建经验', () => ctx.edit(rooms.get(source.value)), 'button primary');
    source.disabled = add.disabled = !sessions.length;
    const create = fold('手动添加经验', sessions.length ? group(field('选择来源场次', source), add) :
      hint('有已核实主播身份的场次后才能新建经验。'));
    create.classList.add('learning-add');
    tools.append(create);
    options.push(['经验来源', {'': '所有来源', auto: '自动提取', manual: '人工录入', operator: '操作观察'},
      (row, key) => key === 'operator' ? row.operator : !row.operator && row.origin === key],
    ['经验类别', {'': '全部类别', ...lessonKinds}, (row, key) => row.lessonKind === key],
    ['校验结果', {'': '全部结果', eligible: '可引用', conflicts: '有冲突', duplicates: '有重复', against: '有反例'},
      (row, key) => key === 'eligible' ? eligible(row) : Array.isArray(row[key]) ? row[key].length : row[key]]);
  }
  const note = rows.length ? null : hint(central ?
    '当前授权范围内的共享经验卡为 0。这里只统计已共享的经验卡，专家目录单独发布。' : noLocalCards);
  return stack(tools, note, filters(query, options, rows, list => list.map(card => cardEntry(card, ctx, central)),
    '经验', '主播、抖音号、房间号、户号、内容或产品', central ? '中心' : '本机'));
}

function scoreExplanation(card) {
  const axes = card.axes, breakdown = card.scoreBreakdown;
  const block = section('评分依据', heading(group(strong((card.replacedAt ? '替换前重算 ' : '综合评分 ') + scoreText(card.score)),
    '支持 ' + number(card.support) + ' 场 · 反例 ' + number(card.against) + ' 场'), cardBadge(card)),
  element('p', eligible(card) || card.replacedAt ? '' : 'learning-caution', (card.replacedAt ? '替换前，' : '') + text(card.reason)));
  if (Number.isFinite(card.score)) {
    const factors = [['有效性', axes.effectiveness, '权重 55%'], ['置信度', axes.confidence, '权重 20%'],
      ['时效性', axes.recency, '权重 15%'], ['风险', axes.risk, '反向计 10%']];
    const line = element('dl', 'learning-breakdown', ...factors.map(([name, value, weight]) =>
      valueCell(name, group(strong(number(value)), hint(weight)))));
    block.append(line);
    if (Number.isFinite(breakdown?.base) && Number.isFinite(breakdown?.adjustment)) {
      const base = strong('基础分 ' + number(breakdown.base));
      block.append(card.operator ? group(base, hint('按以上四项加权后取整。')) :
        group(base, '留出修正 ' + signed(breakdown.adjustment) + ' 分',
          hint(card.utilitySamples ? '按 ' + number(card.utilitySamples) + ' 场留出对照修正后取整。' : '无留出对照，基础分取整。')));
    }
  }
  const total = card.support + card.against;
  const utility = axes?.utility;
  const improvement = !Number.isFinite(utility) || !card.utilitySamples ? '暂无留出对照，无法判断额外改善。' :
    '留出效用 ' + number(utility) + ' 分 · ' + number(card.utilitySamples) + ' 场。相比不参考本条经验，预测误差' +
      (utility === 50 ? '基本持平。' : utility > 50 ? '更小。' : '更大。');
  const accuracy = strong(total ? '预测一致率 ' + percent(card.support / total) : '尚无独立验证');
  if (card.operator) {
    block.append(group(accuracy, hint('一致率按支持场次占独立验证场次的比例计算。分数反映预测表现，不能证明调整带来的收益。')));
  } else {
    block.append(group(accuracy, element('span', '', improvement)),
      hint('一致率按支持场次占独立验证场次的比例计算。留出效用 50 分表示误差持平，分数变化不能证明投放收益。'));
  }
  block.append(hint('来源场不计分。验证按场计数，同场按互不重叠的窗口多数判断，平票记反例。'),
    fold('评分和引用条件', hint('每过 30 天，验证场次的权重减半。有效性按加权支持场次加 1，除以加权总场次加 2。置信度按加权总场次除以该数加 3。时效性取最近验证场的权重。'),
      hint(matchingRule + shadowRule), hint(invalidation + (card.operator ? '' : holdout)),
      hint('风险越高，得分越低。综合分中风险项按 100 减风险分计算。' + (card.operator ?
        '投手经验只用同条件下的操作验证。宽泛的同向调整仅供回看。' : '留出对照比较加入经验前后的预测误差，没有对照时不修正。')),
      hint('本页按经验自身目标核算。' + referenceRule + trustRule + '参考具体场次时另核对适用条件和目标相关性。')));
  return block;
}

function linkedCards(card, data, ctx) {
  const related = [];
  for (const other of data.cards) {
    if (card.supersededBy === other.id) related.push(group(strong('重新提炼的经验'), experienceLink(other, ctx)));
    if (other.supersededBy === card.id) related.push(group(strong('原来源已失效'), experienceLink(other, ctx)));
  }
  for (const [field, name] of [['conflicts', '冲突经验'], ['duplicates', '重复经验']]) {
    for (const id of array(card[field])) {
      const other = data.cards.find(item => item.id === id);
      if (!other) continue;
      const row = group(strong(name), experienceLink(other, ctx));
      if (field === 'duplicates' && card.mode === 'auto' && other.mode === 'auto' && ctx.canManage(card) && ctx.canManage(other)) {
        row.append(button('合并重复经验', () => ctx.transition('merge', card, other)));
      }
      related.push(row);
    }
  }
  return related.length ? section('相关经验', ...related) : null;
}

function sourceInfo(card, ctx) {
  return stack(heading(group(button(ctx.backLabel(), ctx.back), title(name(card)), strong(label(stances, card.stance))),
    button('来源场次 ' + card.sourceRoomId, () => ctx.detail(card.sourceRoomId), 'text-button')),
  element('p', 'learning-note', text(card.text)), hint(conditionText(card.condition)));
}

function centralExperience(card, ctx) {
  return stack(sourceInfo(card, ctx), section('中心评分',
    heading(group(strong('综合评分 ' + scoreText(card.score)), badge(label(statuses, card.status), 'info')),
      '支持 ' + number(card.support) + ' 场 · 反例 ' + number(card.against) + ' 场'),
    hint('中心只提供共享时的综合评分和验证场数，未共享分项和逐场验证详情。来源场次不计入验证。'),
    facts({适用抖音号: card.awemeId, 完整广告户组: card.accountIds.join('、'), 经验更新时间: ctx.stamp(card.updatedAt)})));
}

function lifecycleEntry(event, ctx) {
  const {before, after} = event;
  const direction = !before || event.kind === 'version' ? null : after.support > before.support ? '支持' :
    after.against > before.against ? '反例' : null;
  const state = item => item ? label(statuses, item.status) : '尚未建立';
  const detail = scoreChange(before && event.kind !== 'version' ? '入库时 ' : '', before?.score, after.score, event.delta);
  const status = before && before.status !== after.status ? state(before) + ' → ' + state(after) : state(after);
  return element('li', 'learning-event',
    heading(group(strong(ctx.stamp(event.at)), label(lifecycleKinds, event.kind),
      direction ? badge(direction, direction === '支持' ? 'live' : 'warn') : null,
      button('场次 ' + event.roomId, () => ctx.detail(event.roomId), 'text-button')), detail),
    group(strong(status), '累计支持 ' + number(after.support) + ' 场 · 反例 ' + number(after.against) + ' 场'),
    Number.isFinite(event.previousScore) ? hint('上次入库后 ' + scoreText(event.previousScore) +
      '，到本次入库前按时间减权重算为 ' + scoreText(before.score) + '。这部分变化不计入本场。') : null,
    event.reason ? hint(event.reason) : null,
    before && before.status !== after.status && after.reason ? hint(after.reason) : null, proofRows(event, ctx));
}

function lifecyclePanel(result, ctx) {
  const {lifecycle: history, versions} = result;
  const card = versions.find(row => row.version === history.version);
  const block = section('逐场迭代 · ' + number(history.total) + ' 条',
    hint('按当前权限、现存证据和现行规则重算，最近入库在前。分差只比较同一时刻计入前后，不能相加。证据随时间减权，当前评分可能不同。状态与最终引用资格分开核对。'));
  if (history.events.length) block.append(element('ol', 'learning-history',
    ...history.events.map(row => lifecycleEntry(row, ctx))));
  else block.append(hint('该版本暂无可核对的逐场证据。'));
  if (history.offset || history.nextOffset != null) {
    const newer = button('较新记录', () => ctx.versions(card, Math.max(0, history.offset - 20), true));
    const older = button('更早记录', () => ctx.versions(card, history.nextOffset, true));
    newer.disabled = !history.offset;
    older.disabled = history.nextOffset == null;
    block.append(group(newer, history.offset + 1 + '–' + (history.offset + history.events.length) + ' / ' + history.total, older));
  }
  return block;
}

function experienceView(result, data, ctx) {
  const {versions, lifecycle} = result;
  const card = versions.find(row => row.version === lifecycle.version);
  const source = data.sessions.find(row => row.roomId === card.sourceRoomId);
  const version = select(Object.fromEntries(versions.map(row => [row.version, '版本 ' + row.version])), String(card.version));
  version.onchange = () => ctx.versions(versions.find(row => String(row.version) === version.value), 0, true);
  const info = versionList(versions, ctx);
  return stack(sourceInfo({...card, anchorName: source?.anchorName}, ctx),
    heading(element('div', 'learning-version', versions.length > 1 ? field('查看版本', version) : strong('版本 ' + card.version),
      hint(text(card.changeReason))),
      !card.replacedAt && canManage(card, data) ? cardActions(card, ctx, false) : null),
    card.replacedAt ? group(element('p', 'control-impact', '旧版已于 ' + ctx.stamp(card.replacedAt) + ' 被替换，不可引用。以下为替换前的重算结果。'),
      button('查看现行版', () => ctx.versions(versions.find(row => !row.replacedAt), 0, true), 'text-button')) : null,
    scoreExplanation(card), lifecyclePanel(result, ctx), card.replacedAt ? null : linkedCards(card, data, ctx), info);
}

function versionList(versions, ctx) {
  return fold('版本记录与适用范围 · ' + versions.length, ...versions.map(card =>
    element('article', 'learning-card', heading(strong('版本 ' + card.version), cardBadge(card)),
      card.replacedAt ? hint('已于 ' + ctx.stamp(card.replacedAt) + ' 被替换。以下为替换前的验证结果，旧版不可再引用。') : null,
      element('p', 'learning-note', text(card.text)), cardEvidence(card, ctx))));
}

function diagnostics({delay, bias, adoptions}) {
  const fraction = (n, total) => total ? number(n) + ' / ' + number(total) : '暂无样本';
  const duration = ms => !metric(ms) ? '暂无样本' : ms >= 60_000 ? number(ms / 60_000) + ' 分钟' : number(ms / 1000) + ' 秒';
  const revision = section('归因付费回传延迟',
    hint('核对已成熟场次中截止时间和消耗相同的多次读数。回传延迟从首次完整观测算到最后一次付费次数增加，不能代表真实付费时间。'),
    metrics({
      可比场次: number(delay.comparableRooms), 出现延迟回传: number(delay.lateRooms),
      零次转有付费: fraction(delay.zeroFlips, delay.initialZeroRooms), 超标转达标: fraction(delay.riskFlips, delay.riskRooms),
      延迟中位数: duration(delay.p50Ms), 延迟第90百分位: duration(delay.p90Ms),
    }),
    hint('分母分别为首次零次付费场次、首次有明确目标且成本超标的场次。有消耗无归因付费计为超标。'));
  const prediction = section('模型与程序的预测偏差',
    hint('按主播、预测来源、模型和阶段分组。平均偏差为预测减实测，正值表示高估，负值表示低估。成本偏差只计预测和实测均有归因付费的窗口。'));
  if (!bias.length) prediction.append(hint('暂无可核对的成熟预测。'));
  else prediction.append(table('预测偏差分组', ['主播 / 直播阶段', '预测来源 / 模型', '场次 / 窗口', '平均付费次数偏差 / 高估窗口',
    '平均成本偏差 / 低估窗口', '维持后超标', '复核误差增加'], bias.map(row => [
    stack(strong(name(row)), hint([row.anchorName && row.awemeId, label(stages, row.stage)].filter(Boolean).join(' · '))),
    stack(strong(label(sources, row.source)), row.model ? hint(row.model) : null),
    number(row.rooms) + ' / ' + number(row.count), stack(number(row.ordersBias) + ' 次', hint(fraction(row.overOrders, row.count))),
    stack(row.costBiasFen == null ? '无法计算' : number(row.costBiasFen / 100) + ' 元', hint(fraction(row.underCost, row.costCount))),
    fraction(row.holdWorse, row.holdWithin), row.source === 'comparison' ? fraction(row.comparisonWorse, row.comparisonCount) : '不适用',
  ])), hint('维持后超标按原先达标并选择维持的可比窗口计算。复核误差增加按初判和复核都预测了实际采用方案的窗口计算。同一窗口可在不同来源中各计一次。'));
  const results = section('不同模型采用同一条经验后的预测变化',
    hint('仅统计单独提供并采用一条经验、初判与复核均预测了实际方案的窗口。同场取平均，各场等权。误差下降为正值，只反映预测变化，无法直接推断投放收益。'));
  if (adoptions.length) results.append(table('单条经验与模型对照', ['经验 / 版本', '模型', '场次 / 窗口', '改善 / 变差场次', '综合误差下降'],
    adoptions.map(row => [stack(strong(row.text), hint(row.id + ' · 版本 ' + row.version)), row.model,
      number(row.rooms) + ' / ' + number(row.count), number(row.improved) + ' / ' + number(row.worse), pointsDelta(row.delta)])));
  else results.append(hint('尚无可比较的单条经验记录。'));
  return [revision, prediction, results];
}

function funnelCounts(name, rows, totals) {
  if (!rows.length) return hint('暂无' + name + '。');
  const count = (value, key) => {
    const total = totals?.[key];
    if (!total) return number(value);
    const bar = Object.assign(element('progress', ''), {max: total, value, title: '占已记录总数的 ' + percent(value / total)});
    bar.setAttribute('aria-hidden', 'true');
    return element('div', 'learning-funnel-value', bar, number(value));
  };
  const result = table(name, [name, '场次', '预测点'],
    rows.map(row => [row.label, count(row.rooms, 'rooms'), count(row.points, 'points')]));
  result.className = 'learning-funnel-counts';
  return result;
}

function withdrawnEvidence(rows, query, ctx) {
  if (!rows.length) return section('已撤回证据', hint('当前授权范围内暂无撤回记录。'));
  function reason(row) {
    const lines = [validTime(row.confirmedAt) && '前次确认 ' + ctx.stamp(row.confirmedAt),
      validTime(row.firstMissingAt) && '首次缺席 ' + ctx.stamp(row.firstMissingAt),
      row.archiveEmpty && '本次完整归档返回 0 场'].filter(Boolean);
    return lines.length ? stack(row.reason, hint(lines.join(' · '))) : row.reason;
  }
  const draw = list => [table('已撤回证据', ['主播 / 房间号', '证据来源', '撤回时间', '撤回预测点', '撤回原因'],
    list.map(row => [roomName(row), label(factSources, row.source), ctx.stamp(row.asOf), number(row.points), reason(row)]))];
  const withPoints = rows.filter(row => row.points > 0);
  const removed = withPoints.reduce((sum, row) => sum + row.points, 0);
  return section('已撤回证据 · ' + number(rows.length) + ' 场',
    hint('其中 ' + number(withPoints.length) + ' 场有预测点，共 ' + number(removed) + ' 个。已撤回的场次和预测点不参与当前核算。'),
    filters(query, [], rows, draw, '撤回记录', '主播、房间号、户号或撤回原因', '本机'));
}

function anchorErrors(rows, query, ctx) {
  const draw = list => [table('分主播预测误差', ['主播 / 广告户组', '场次 / 预测点', '可核对预测点', '消耗平均绝对误差',
    conversionError, '改善 / 持平 / 变差（场）', '误差降幅'], list.map(row => [
    stack(button(name(row), () => ctx.openFunnel(row.roomIds[0]), 'text-button'), hint(row.awemeId), hint(row.accountIds.join('、')),
      row.targetCostFen ? hint('目标 ' + goal(row)) : null),
    number(row.rooms) + ' / ' + number(row.points), number(row.comparable),
    row.comparable ? estimate(row.spendMaeFen) : '暂无样本', row.comparable ? number(row.ordersMae) : '暂无样本',
    [row.improved, row.tied, row.worse].map(number).join(' / '), pointsDelta(row.delta),
  ]))];
  return section('分主播预测误差',
    hint('点击主播查看同一户组下有预测点的成熟场次。平均绝对误差只统计有新增消耗的可核对预测点，按原知识库预测与实测折算为 10 分钟。'),
    rows.length ? filters(query, [], rows, draw, '主播记录', '主播、抖音号或户号', '本机') : hint('暂无可查看的主播。'),
    hint('仅在本场基线、相似场次和知识库均有独立依据时，比较加入经验后相对只看相似场次的误差变化。同场取不重叠窗口的均值，各场等权。降幅为正表示改善。'));
}

function experienceEffect(stats, cards) {
  const kinds = Map.groupBy(cards, row => row.lessonKind);
  const counts = Object.fromEntries(Object.entries(lessonKinds).map(([key, label]) => [label, number(kinds.get(key)?.length ?? 0)]));
  return section('经验效果',
    metrics({经验总数: number(stats.cards), 有独立验证: number(stats.validated), 可引用: number(stats.eligible),
      观察中: number(stats.watch), 已暂停: number(stats.paused), 已归档: number(stats.archived)}),
    metrics(counts), hint('等待经验记录维持后的表现，失败经验仅提示操作后成本超标的风险。人工录入的判断需独立验证。'),
    strong('采用经验后的预测变化'),
    metrics({采用轮次: number(stats.adopted), 可比较场次: number(stats.compared), 改善场次: number(stats.improved),
      持平场次: number(stats.tied), 变差场次: number(stats.worse), 平均误差降幅: pointsDelta(stats.delta)}),
    hint(stats.compared ? '只比较单独采用一条经验、初判和复核均预测了实际方案的窗口。同场取不重叠窗口平均，各场等权。正值表示误差下降，不能推断投放收益。' :
      '暂无单独采用一条经验且初判和复核均可核对的成熟场次，暂不能判断是否改善。'),
    fold('经验匹配与自动失效', hint(matchingRule + shadowRule),
      hint(referenceRule + trustRule),
      hint(invalidation), hint(holdout)));
}

function funnelPanel(data, query, ctx) {
  if (!data.funnel) return empty('当前版本未提供学习漏斗，请更新本机服务后刷新。');
  const {stages, losses, decisions, anchors, withdrawn, experience} = data.funnel;
  const anchor = query.roomId && anchors.find(row => row.roomIds.includes(query.roomId));
  if (anchor) return sessionList(data, query.sessions, ctx, anchor);
  return stack(section('学习漏斗', hint(maturity + '核对预测时，只用当时已记录的目标和同期证据。后续实测窗口须为 10 至 12 分钟。'),
    element('div', 'learning-funnel', funnelCounts('学习阶段', stages, stages.find(row => row.code === 'recorded')),
      funnelCounts('缺失与排除原因', losses, null)),
    hint('场次和预测点分别计数。同一场可有多个预测点，也可能同时涉及多项原因，各行不可相加。')),
  section('决策与窗口', decisions.length ? table('决策与窗口', ['决策状态', '决策轮次', '场次', '预测点', '成本达标点', '成本超标点'],
    decisions.map(row => [row.label, number(row.count), number(row.rooms), number(row.points), number(row.within), number(row.over)])) :
    hint('暂无本机决策记录。'), hint('维持也会记录决策。等待确认和执行失败不作为已执行操作验证。只有可核对且有消耗的窗口才比较成本。')),
  anchorErrors(anchors, query.anchors, ctx), experienceEffect(experience, data.cards), withdrawnEvidence(withdrawn, query.withdrawn, ctx));
}

function healthPanel(data, query) {
  const rows = data.health;
  return stack(data.patterns?.length ? patternPanel(data.patterns, query) : null,
    section('场次覆盖', hint(maturity), metrics({本机场次: number(rows.rooms), 完整下播场次: number(rows.complete),
    数据成熟: number(rows.mature), 发生订正: number(rows.corrected), 人工干预: number(rows.manual), 零次付费场次: number(rows.zeroOrderRooms),
    可比窗口占比: data.replay.count + data.replay.skipped ? percent(data.replay.count / (data.replay.count + data.replay.skipped)) : '暂无已结算窗口'}),
  hint('下列合计仅包含已下播且核算完整的场次，可能含尚未成熟的数据。'),
  metrics({核算消耗: money(rows.spendFen), 广告归因付费次数: number(rows.orders), 付费成本: cost(rows.spendFen, rows.orders)})),
  section('决策与执行', metrics({决策次数: number(rows.decisions), 已核实: number(rows.verified), 待核实: number(rows.unconfirmed),
    提供经验: number(rows.offered), 采用经验: number(rows.adopted),
    采用率: rows.offered ? percent(rows.adopted / rows.offered) : '无法计算'}), hint('采用率按有历史参考的决策次数计算。采用不代表执行成功或带来增量。')),
  section('经验质量', metrics({经验总数: number(rows.cards), 已独立验证: number(rows.validated), 可引用: number(rows.eligible),
    独立验证比例: rows.cards ? percent(rows.validated / rows.cards) : '暂无经验',
    过期: number(rows.stale), 冲突对数: number(rows.conflicts), 重复对数: number(rows.duplicates)})),
  section('已采用方案的预测误差', metrics({可评价预测: number(rows.forecastCount),
    消耗平均绝对误差: estimate(rows.spendMaeFen), 归因付费平均绝对误差: number(rows.ordersMae)}),
  hint('按 10 分钟折算，使用决策时记录的预测与后续实测进行核对。没有成熟样本时不计算误差。')),
  ...diagnostics(data.diagnostics));
}

function delayPanel(result) {
  const names = {baseline: '沿用初读超标', similar: '按历史平均延迟回传', knowledge: '按同条件转达标比例'};
  const panel = section('延迟回传误判回测',
    hint('仅比较首次完整下播读数超标、之后消耗与截止时间均未改变的场次。判断在归因付费成熟前记录，不参与投放。'),
    metrics({可比场次: number(result.count), 延迟回传转达标: number(result.resolved), 历史不足: number(result.insufficient),
      等待回传: number(result.pending)}));
  if (result.count) panel.append(table('延迟回传误判对照', ['判断依据', '误报超标', '漏报超标', '总误判率'],
    Object.entries(names).map(([key, name]) => {
      const row = result.scores[key];
      return [name, number(row.falseAlarms), number(row.misses), percent((row.falseAlarms + row.misses) / result.count)];
    })));
  else panel.append(hint('尚无足够的成熟记录，不能判断延迟回传经验是否减少误报。'));
  return stack(panel, fold('查看延迟回传回测条件', hint('每场要求开播前已有至少 3 场可比记录，最多取最近 8 场。主播、户组、目标来源、产品、促销和初读是否零次付费需一致。' + matchingRule + '达到成本目标所缺归因付费按 1 次、2 次、3 次及以上分别比较。'),
    hint('平均延迟回传法按历史平均新增归因付费补足缺口。比例法用转达标场次加 1，除以可比场次加 2，达到 70% 且最近两场至少一场转达标才预计恢复。误报指初判超标而最终达标，漏报指预期达标而最终仍超标。')));
}

function blindPanel(groups) {
  const panel = section('GPT 三组盲测汇总',
    hint('仅汇总手动授权并完成三组预测的窗口。各模型按场次等权比较综合误差，实测订正后沿用原预测重新计分。'));
  if (!groups.length) panel.append(hint('可在场次学习的预测窗口中选择合格场次进行盲测。暂无已完成的三组对照。'));
  else panel.append(table('盲测分模型对照', ['模型', '场次 / 窗口', '只看本场', '参考案例', '参考经验', '经验改善 / 变差'],
    groups.map(row => [row.model, number(row.rooms) + ' / ' + number(row.count), percent(row.scores.baseline),
      percent(row.scores.similar), percent(row.scores.knowledge), number(row.improved) + ' / ' + number(row.worse)])),
  hint('改善和变差均相对只看本场计算，单场先取多次预测的平均误差。盲测由用户选取，结果仅代表这些场次。'));
  return panel;
}

function pairedTable(name, comparisons) {
  return table(name, ['前者与后者', '前者改善', '前者变差', '持平', '平均误差降幅'],
    Object.entries(pairs).map(([key, name]) => {
      const row = comparisons[key];
      return [name, number(row.improved), number(row.worsened), number(row.tied), pointsDelta(row.delta)];
    }));
}

function replayPanel(data, ctx) {
  const result = data.replay;
  const block = stack(heading(title('滚动回测'), button('运行回测', () =>
    ctx.save({action: 'replay'}, '回测结果已更新。'), 'button primary')),
  hint('本机程序计算三种方法的误差，不调用模型。每场仅参考开播前已可见的其他场次和经验版本。比较同一批成熟且无干扰的 10 至 12 分钟窗口，统一折算为 10 分钟。'),
  hint(matchingRule + shadowRule));
  if (result) {
    block.append(metrics({独立场次: number(result.rooms), 可比窗口: number(result.count), 待回传: number(result.pending),
      已排除: number(result.skipped)}));
    if (!result.count) block.append(hint('暂无可比的成熟窗口，不能判断加入经验后是否有改善。'));
    block.append(table('三种方法的预测误差', ['方法', '消耗平均绝对误差', '归因付费平均绝对误差', '风险误判', '误判率', '综合误差', '回退窗口'],
      Object.entries(methods).map(([key, name]) => {
        const row = result.methods[key];
        return [name, estimate(row.spendMaeFen), number(row.ordersMae), number(row.riskErrors), percent(row.riskErrorRate),
          percent(row.loss), number(row.fallbacks)];
      })),
    hint('综合误差越低越好。若没有匹配经验，知识库采用相似场次预测。若没有相似场次，则沿用本场基线。'),
    section('逐场对照', pairedTable('独立场次预测对照', result.comparisons),
      hint('同一场中的多个窗口先取平均值，再按场次比较。差值为正表示前者误差更小。')),
    section('同时有相似案例和经验的窗口',
      hint('排除未匹配到案例或经验而回退的窗口。影子预测也会测试待验证的经验，不代表它们已获准参与正式判断。'),
      metrics({独立场次: number(result.covered.rooms), 匹配窗口: number(result.covered.count),
        匹配比例: result.count ? percent(result.covered.count / result.count) : '暂无样本'}),
      result.covered.rooms ? pairedTable('完整匹配的逐场对照', result.covered.comparisons) :
        hint('暂无三组都有独立依据的成熟窗口，暂不能区分案例与经验的额外作用。')));
  } else block.append(hint('尚无回测结果，请运行回测。'));
  const active = data.sessions.filter(row => row.status === 'LIVING');
  const live = section('实时影子比较',
    hint('本场基线按核算至今的平均速度外推。相似场次最多取近期八场。知识库再按经验判断调整预计付费次数，最多调整一次。影子预测不操作广告。'));
  for (const row of active) {
    const point = row.latestPoint;
    live.append(heading(group(strong(name(row)), hint(row.roomId + ' · ' + goal(row))),
      button('查看本场预测', () => ctx.detail(row.roomId))), point?.prediction ?
      stack(hint(ctx.stamp(point.at) + ' · ' + actionText(point) + ' · 核算至 ' + ctx.stamp(point.through)),
        predictions(point.prediction)) : hint('有本场目标和同期完整读数后，等待下一次观测。'));
  }
  if (!active.length) live.append(hint('暂时没有可查看的在播场次。'));
  block.append(live, delayPanel(data.diagnostics.delayReplay), blindPanel(data.blind));
  if (data.experimentStats || data.blindV2?.length) {
    block.append(experimentOverview(data, ctx, {stack, strong, hint, table, section, metrics, fold}));
  }
  if (data.trial && !data.experimentStats?.some(row => row.experiment === 'experience')) {
    const rooms = data.sessions.filter(row => row.trial && row.mature && row.trialGoal);
    const trial = section('整场随机对照',
      hint('仅汇总已设完整目标并且数据成熟的分组场次。分组差异可能受样本量、人工干预和场次条件影响，不能单独证明历史辅助的因果效果。'),
      table('整场随机对照', ['分组', '独立场次', '核算消耗', '归因付费', '付费成本', '零次付费场次', '人工干预', '目标达成', '采用经验'],
        Object.entries(trials).map(([key, name]) => {
          const row = data.trial[key];
          return [name, number(row.rooms), money(row.spendFen), number(row.orders), cost(row.spendFen, row.orders),
            number(row.zeroOrderRooms), number(row.manualRooms), number(row.goalMet), number(row.adoptedRooms)];
        })));
    const difference = data.trialComparison;
    if (difference.strata) trial.append(strong('相同目标和经营条件下的场均差异'),
      metrics({可比条件组: number(difference.strata), 对照场次: number(difference.control), 辅助场次: number(difference.assisted),
        场均归因付费差: number(difference.orders) + ' 次', 场均消耗差: number(difference.spendFen / 100) + ' 元',
        人工干预率差: pointsDelta(difference.manual)}),
      hint('历史辅助组减去对照组。仅比较同一主播、广告户组、目标来源、产品、促销和初始经营目标均相同的场次。各条件组等权计算。'));
    else trial.append(hint('暂无经营条件相同且两组都有成熟实测的场次。'));
    if (rooms.length) trial.append(fold('查看分组场次 · ' + rooms.length,
      table('参与对照的独立场次', ['分组', '主播', '房间号', '时间', '核算消耗', '归因付费', '目标'],
        rooms.map(row => [label(trials, row.trial), name(row), button(row.roomId, () => ctx.detail(row.roomId), 'text-button'),
          ctx.stamp(row.startedAt), money(row.paired?.spendFen), number(row.paired?.orderCount), goal(row.trialGoal)]))));
    block.append(trial);
  }
  return block;
}

const commonExpertChecks = {delay: '回传延迟', scale: '放量条件', object: '对象归因', cooldown: '调控后复查',
  budget: '预算余量', cost: '成本口径', restart: '重开场次'};
const expertChecks = {...commonExpertChecks, speed: '转化速度'};
const expertRules = {...commonExpertChecks, pace: '消耗与转化速度'};
const expertImpacts = {checked: '已核对', blocked: '实际拦截', review: '提示复核'};
const impactActions = {hold: '维持', enable: '开启', adjust: '调整', pause: '暂停', create: '新建'};
const expertKinds = {analysis: '只读分析', managed: '托管', creation: '新建投放'};
const expertActions = {...actions, wait: '等待'};
const expertPhases = {returned: '本轮已返回', skipped: '本轮跳过', failed: '本轮失败'};
const expertOutcomes = {verified: '回读已核实', unconfirmed: '操作待核', failed: '本轮失败', skipped: '未提交', hold: '维持投放',
  blocked: '规则或授权拦截'};
const expertReports = {used: '自报采纳', ignored: '自报忽略', conflict: '自报冲突', unknown: '无回执'};
const expertBases = {cost: '成本', pace: '进度', delay: '回传延迟', risk: '风险', data: '数据', none: '未提供'};
const expertReasons = {referenced: '已匹配', history_off: '历史辅助未开启或未获授权', control: '对照组或试验未分入辅助组',
  no_catalog: '无可用目录', not_eligible: '场次条件或权限未满足', no_match: '未匹配适用经验',
  reference_changed: '引用已变更', unchanged: '本轮观测未变化'};
const expertModels = {not_sent: '未请求模型', failed: '模型请求失败', returned: '模型已返回'};
const expertDelivery = {sent: '确认送达', pending: '送达待核', stopped: '未发送', none: '未引用'};
const expertLevels = {check: '核对提示', risk: '风险反例'};
const expertStages = {any: '不限阶段', ...stages};
const expertConditions = {any: '不限付费次数', zero: '零次归因付费', positive: '已有归因付费'};
const expertVersion = version => version ? version.slice(0, 12) + '…' : '暂无版本';
const expertId = id => typeof id === 'string' && /^[a-f0-9]{16}$/u.test(id);

function validExpertSource(row) {
  return expertId(row?.ref) && known(expertStages, row.stage) && known(expertConditions, row.condition) &&
    known(expertLevels, row.level) && Array.isArray(row.checks) && row.checks.length > 0 && row.checks.length <= 3 &&
    row.checks.every(code => known(expertChecks, code)) &&
    (row.detail === undefined || typeof row.detail === 'string' && row.detail.length <= 144 && !/[\p{C}\p{Zl}\p{Zp}]/u.test(row.detail));
}

function validExpertImpact({impact, kind, usage, model, reason}) {
  if (kind !== 'managed' || !usage || model !== undefined && model !== 'returned' ||
      reason !== undefined && reason !== 'referenced' || !impact || typeof impact !== 'object' ||
      Array.isArray(impact) || Object.keys(impact).length !== 4) return false;
  const {rules, outcome, initial, final} = impact;
  return known(expertImpacts, outcome) && known(impactActions, initial) && known(impactActions, final) &&
    Array.isArray(rules) && rules.length > 0 && rules.length <= Object.keys(expertRules).length &&
    new Set(rules).size === rules.length && Array.from(rules).every(rule => known(expertRules, rule));
}

function validExpertEvent(row) {
  if (!validTime(row?.at) || !known(expertKinds, row.kind) || !known(expertPhases, row.phase) ||
      row.outcome !== undefined && !known(expertOutcomes, row.outcome) ||
      row.model !== undefined && !known(expertModels, row.model) ||
      row.reason !== undefined && !known(expertReasons, row.reason) ||
      row.round != null && !expertId(row.round) || row.room != null && !expertId(row.room) ||
      row.requestTail !== undefined && !(typeof row.requestTail === 'string' && /^[0-9]{8}$/u.test(row.requestTail)) ||
      row.outcome === 'verified' && (row.kind === 'analysis' || row.phase !== 'returned' || !row.requestTail) ||
      row.impact !== undefined && !validExpertImpact(row)) return false;
  const {usage} = row;
  if (usage === null) return row.reason !== undefined && row.reason !== 'referenced';
  return fingerprint(usage?.version) && (usage.proof === undefined || fingerprint(usage.proof)) &&
    Array.isArray(usage.items) && usage.items.length > 0 && usage.items.length <= 3 &&
    usage.items.every(item => known(expertChecks, item?.code) && known(expertReports, item.status) &&
      known(expertBases, item.basis) && (item.status !== 'used' || item.basis !== 'none') &&
      (item.source === undefined || expertId(item.source)));
}

function validExpertAudit(result) {
  return result?.ok === true && metric(result.count) && (fingerprint(result.version) ||
    result.version === null && result.count === 0) && (result.published == null || validTime(result.published)) &&
    (result.catalog === undefined || Array.isArray(result.catalog) && result.catalog.length <= 128 &&
      result.catalog.every(validExpertSource) && (!result.catalog.length || result.version && result.count)) &&
    (result.storage === undefined || ['local', 'memory'].includes(result.storage)) &&
    (result.backup == null || validBackup(result.backup)) &&
    Array.isArray(result.events) && result.events.length <= 100 && result.events.every(validExpertEvent);
}

const expertScope = row => expertStages[row.stage] + ' · ' + expertConditions[row.condition];
const expertTopics = row => row.checks.map(code => expertChecks[code]).join('、');

function expertDirectory({version, count, published, catalog}, stamp, now) {
  if (!version) return hint('暂无可用的专家经验目录。请核对最近 7 天的发布记录和知识库授权。');
  const header = group(strong('目录版本 ' + expertVersion(version)), hint('可用条目 ' + number(count)));
  if (published) {
    const expires = published + 7 * 86_400_000;
    header.append(hint(stamp(published) + ' 发布'), hint('有效期 7 天 · ' + stamp(expires) + ' 到期'));
    if (expires - now <= 48 * 3_600_000) {
      header.append(badge((expires <= now ? '目录已到期' : '48 小时内到期') + '，请复核后重新发布', 'warn'));
    }
  } else header.append(hint('中心未提供发布时间，无法判断到期时间。'));
  if (!catalog?.length) return stack(header, hint('中心未提供目录明细。'));
  const background = catalog.filter(row => row.detail?.includes('仅作背景')).length;
  if (background) header.append(hint(number(background) + ' 条仅作背景，只用于提示核对本场风险，不能单独决定调控。'));
  const rows = catalog.map(row => ({...row, text: [row.ref, expertScope(row), expertLevels[row.level],
    expertTopics(row), row.detail].join(' ')}));
  const draw = list => table('已发布目录', ['来源编号', '用途', '适用条件', '核对项与要点'],
    list.map(row => [row.ref, expertLevels[row.level], expertScope(row),
      stack(strong(expertTopics(row)), row.detail ? hint(row.detail) : null)]));
  const content = filters(newQuery(''), [
    ['用途', {'': '全部用途', ...expertLevels}, (row, key) => row.level === key],
    ['核对项', {'': '全部核对项', ...expertChecks}, (row, key) => row.checks.includes(key)],
  ], rows, list => [draw(list)], '已发布经验', '搜索来源编号、条件或核对项', '当前目录');
  return stack(header, fold('已发布目录 · ' + number(rows.length) + ' 条经验', content));
}

function expertFeedback(item, source) {
  const {code, status, basis} = item;
  const line = group(strong(expertChecks[code]),
    badge(expertReports[status], status === 'used' ? 'info' : status === 'conflict' ? 'warn' : ''),
    status !== 'unknown' ? hint('依据 · ' + expertBases[basis]) : null);
  if (!item.source) return line;
  const ref = '来源 ' + item.source;
  const info = source?.checks.includes(code) ? fold(ref, hint(expertLevels[source.level] + ' · ' + expertScope(source)),
    source.detail ? hint(source.detail) : null) : hint(ref + ' · 当前目录无法核对');
  return element('div', 'learning-expert-feedback', line, info);
}

function expertDecision({impact, kind, ruleText}) {
  if (!impact) return kind === 'managed' ? hint('规则影响未记录') : missing;
  const {initial, final, outcome} = impact;
  return stack(strong('原动作 · ' + impactActions[initial]),
    group(badge(expertImpacts[outcome], outcome === 'blocked' ? 'warn' : outcome === 'review' ? 'info' : '')),
    hint(ruleText), hint('核对后动作 · ' + impactActions[final]));
}

function expertPanel(data, stamp, now, cardCount) {
  const {version, events, storage, backup} = data;
  const sources = new Map(array(data.catalog).map(row => [row.ref, row]));
  const rows = events.toSorted((a, b) => b.at - a.at).map(row => {
    const {kind, action, usage, round, room, requestTail, model, reason, outcome, impact} = row;
    const delivery = !usage ? 'none' : usage.proof ? 'sent' : model === 'not_sent' ? 'stopped' : 'pending';
    const suggestion = known(expertActions, action) ? expertActions[action] : null;
    const ruleText = impact?.rules.map(rule => expertRules[rule]).join('、');
    const items = usage?.items ?? [];
    const text = [expertKinds[kind], expertDelivery[delivery], expertReasons[reason], expertModels[model],
      ruleText, expertImpacts[impact?.outcome], impactActions[impact?.initial], impactActions[impact?.final],
      expertOutcomes[outcome], round, room, usage?.version, requestTail, suggestion, ...items.flatMap(item =>
        [expertChecks[item.code], expertReports[item.status], item.source])].join(' ');
    return {...row, items, delivery, suggestion, ruleText, text};
  });
  const reports = rows.filter(row => row.delivery === 'sent' && (row.model === undefined ?
    row.phase === 'returned' : row.model === 'returned' && row.reason === 'referenced')).flatMap(row => row.items);
  const tally = status => number(reports.filter(item => item.status === status).length);
  const impacts = rows.filter(row => row.impact);
  const countImpact = outcome => number(impacts.filter(row => row.impact.outcome === outcome).length);
  const draw = list => table('本机专家经验记录', ['时间与任务', '请求与模型', '核对项与模型回执', '原动作与规则影响', '执行核实'],
    list.map(row => [
      stack(strong(expertKinds[row.kind]), hint(stamp(row.at)), row.round ? hint('轮次 ' + row.round) : null,
        row.room ? hint('场次 ' + row.room) : null),
      stack(group(badge(expertDelivery[row.delivery], row.delivery === 'sent' ? 'live' : row.delivery === 'pending' ? 'warn' : '')),
        row.model ? hint(expertModels[row.model]) : null, row.usage ? hint('版本 ' + expertVersion(row.usage.version)) : null,
        row.usage && row.reason && row.reason !== 'referenced' ? hint(expertReasons[row.reason]) : null),
      row.items.length ? stack(...row.items.map(item => expertFeedback(item,
        row.usage.version === version ? sources.get(item.source) : null))) : expertReasons[row.reason],
      expertDecision(row),
      stack(expertOutcomes[row.outcome] ?? expertPhases[row.phase],
        row.suggestion && !row.impact ? hint('建议动作 · ' + row.suggestion) : null,
        row.requestTail ? hint('请求尾号 ' + row.requestTail) : null)]));
  const records = rows.length ? filters(newQuery(''), [
    ['任务', {'': '全部任务', ...expertKinds}, (row, key) => row.kind === key],
    ['送达状态', {'': '全部送达状态', ...expertDelivery}, (row, key) => row.delivery === key],
    ['模型回执', {'': '全部回执', ...expertReports}, (row, key) => row.items.some(item => item.status === key)],
    ['规则影响', {'': '全部影响', ...expertImpacts}, (row, key) => row.impact?.outcome === key],
    ['本轮结果', {'': '全部结果', ...expertOutcomes}, (row, key) => row.outcome === key],
  ], rows, list => [draw(list)], '核对记录', '搜索规则、动作、来源、轮次、场次或请求尾号', '本机') : empty('本机暂无专家经验记录。');
  const history = storage === 'local' ? '本机保存' : storage === 'memory' ? '本机保存异常，重启可能丢失记录' : '仅本机记录';
  return element('section', 'learning-stack learning-expert',
    heading(title('专家经验'), hint(history + ' · 最近 100 轮 · 点击右上角「刷新」更新')),
    cardCount === 0 ? hint(noLocalCards + '专家目录单独发布，仍可按授权匹配核对项。') :
      cardCount == null ? hint('本机经验卡与专家目录分别统计。即使经验卡为 0，仍可按授权匹配已发布的专家核对项。') : null,
    expertDirectory(data, stamp, now), backupStatus(backup, stamp, now),
    metrics({'本机记录（轮）': number(rows.length), '已送达（轮）': number(rows.filter(row => row.delivery === 'sent').length),
      '未引用（轮）': number(rows.filter(row => row.delivery === 'none').length),
      '托管回读核实（轮）': number(rows.filter(row => row.kind === 'managed' && row.outcome === 'verified').length),
      '自报采纳（项）': tally('used'), '自报忽略（项）': tally('ignored'), '自报冲突（项）': tally('conflict'), '无回执（项）': tally('unknown'),
      ...(impacts.length && {'有规则记录（轮）': number(impacts.length), '已核对（轮）': countImpact('checked'),
        '实际拦截（轮）': countImpact('blocked'), '提示复核（轮）': countImpact('review')})}),
    hint('送达须有请求摘要。采纳按模型返回的有效引用逐项统计。拦截与提示以本机规则记录为准，执行结果以回读核实为准。'),
    group(fold('如何核对记录', hint('展开来源编号可查看同一版本的目录要点。场次和轮次编号均已脱敏。'),
      hint('托管已发送专家核对项时，回执缺失、格式错误或存在冲突会阻止本轮放量。仍可按授权暂停或下调。'),
      hint('回读结果以本轮结束时为准。请按时间和请求尾号到「调控历史」或「新建记录」核实最新结果。')),
    fold('如何开启历史辅助与跨户授权',
      hint('专家核对项不授予投放权限。本场数据触发风险规则时，托管可拦截放量或提示复核。'),
      hint('在「更多」中选择「历史辅助」，找到对应主播和完整广告户组，勾选同意发送匿名历史摘要，再点「开启历史辅助」。对照组不引用专家经验。'),
      hint('企业甲的两项归因目标均留空时，托管可按本次授权的目标成本和次数匹配经验。只填一项或与授权不符时，不引用专家经验。'),
      hint('企业甲启动整场分析或托管时，勾选允许本次任务发送匿名经验和操作记录。多户场次还需勾选「同时允许引用企业甲其他主播或户组的匿名风险案例」以授权跨户参考。'))),
    records);
}

function historyPanel(data, ctx) {
  const block = stack(title('本机历史辅助'),
    hint('默认关闭。仅适用于本机、同一主播和相同的完整广告户组。分析或托管时还须明确允许参考历史，多户场次需另行允许跨户参考。开关不会授予新的投放权限。'),
    fold('本机如何处理经验', facts({
      收集与复盘: '本机自动保存可核实的场次和决策。下播后按完整读数生成复盘，提取可验证的候选经验。关闭历史辅助仍保留本机复盘和程序回测。',
      独立验证: '来源场次不计入验证。新版本须得到至少三个独立场次支持，并通过有效性和置信度检查，才可供历史复核引用。相反且条件重叠的有效经验暂停引用。',
      匹配范围: matchingRule + shadowRule,
      暂停与归档: invalidation + holdout,
      人工处理: '可编辑、拆分、合并、暂停或归档。恢复后生成新版本，重新独立验证。可在版本记录中查看每次变更的原因。',
    })));
  if (data.demo) block.append(element('p', 'control-impact', '离线演示只使用本机合成数据，不能开启历史辅助或向 GPT 发送历史。'));
  else block.append(element('p', 'control-impact',
    '开启后，后续 GPT 分析、托管和新建投放可额外调用一次模型，对比本轮初判和匿名历史。仅提供结构化摘要，不发送自由文本、产品名称或身份信息。只读分析可参考同阶段的投手调整、支持与反例，确定下一次复查重点。历史辅助仅可建议暂缓新增放量或新建，不会改动暂停、下调或添加新动作。'),
  hint('可选整场随机对照。从设置后新开播的场次开始，每场分组固定。对照组保留初判，历史辅助组可参考经验。关闭历史辅助会立即停止后续复核。'));
  if (!data.settings.length) block.append(empty('本机暂无可设置的主播和广告户组。'));
  for (const row of data.settings) {
    const session = data.sessions.find(item => item.roomId === row.roomId);
    const card = element('article', 'learning-card',
      heading(group(strong(session ? name(session) : row.awemeId), badge(row.history ? '已开启' : '未开启', row.history ? 'live' : '')),
        hint(row.updatedAt ? '更新于 ' + ctx.stamp(row.updatedAt) : '默认设置')),
      facts({抖音号: row.awemeId, 完整广告户组: row.accountIds.join('、')}));
    if (session?.orderAnalysis) card.append(facts({房间号: row.roomId, 归因目标: adGoal(session.orderAnalysis)}));
    const trial = control('按整场随机留出一半作对照', !!row.trial);
    const check = trial.firstElementChild;
    if (data.demo) card.append(group(Object.assign(button('开启历史辅助', null), {disabled: true})));
    else if (row.history) {
      const update = button('保存对照设置', event => {
        if (event.isTrusted) ctx.settings(row, true, check.checked);
      });
      update.disabled = true;
      check.onchange = () => { update.disabled = check.checked === !!row.trial; };
      card.append(group(trial, update, button('关闭历史辅助', event => {
        if (event.isTrusted) ctx.settings(row, false, false);
      })));
    } else {
      const consent = control('我同意仅在上述范围内向所选 GPT 模型发送匿名历史摘要。', false);
      const submit = button('开启历史辅助', event => {
        if (!event.isTrusted || !consent.firstElementChild.checked) return;
        consent.firstElementChild.checked = false;
        submit.disabled = true;
        ctx.settings(row, true, check.checked);
      }, 'button primary');
      check.disabled = submit.disabled = true;
      consent.onchange = () => {
        check.disabled = submit.disabled = !consent.firstElementChild.checked;
        if (check.disabled) check.checked = false;
      };
      card.append(consent, group(trial, submit));
    }
    block.append(card);
  }
  return block;
}

async function stylesheet() {
  const link = Object.assign(element('link', ''), {rel: 'stylesheet', href: '/learning.css'});
  await new Promise((resolve, reject) => {
    link.onload = resolve;
    link.onerror = () => { link.remove(); reject(new Error('知识库样式加载失败。')); };
    document.head.append(link);
  });
}

export async function createLearning({now, timestamp, day, notify, send, models, readArchive}) {
  await stylesheet();
  const dialog = byId('learning-dialog'), panel = byId('learning-content'), nav = byId('learning-nav');
  const status = byId('learning-message'), refresh = byId('learning-refresh'), time = byId('learning-time');
  const tabs = new Map();
  const sourceSwitch = button('', () => switchSource(), 'button table-button learning-source');
  const agentSwitch = button('', () => choose(page === 'agent' ? 'sessions' : 'agent'), 'button table-button learning-agent-switch');
  const contributionSwitch = button('', () => choose('agent', tool === 'agentPermissions' ? null : 'agentPermissions'),
    'button table-button learning-agent-switch');
  byId('learning-mode').after(sourceSwitch, agentSwitch, contributionSwitch);
  const trail = [];
  let snapshot, operator, access, data, central, agent, reports, patterns, practice, pending, expiry, page, queries, shared, tool, route;
  const stamp = at => validTime(at) ? timestamp(at) : missing;
  const current = () => directory(snapshot, operator, now());
  const ctx = {stamp, day, now, models, detail, edit, versions, transition, save, back, backLabel, activity,
    health: () => snapshot.health, canManage: card => canManage(card, data),
    openFunnel: roomId => {
      queries.funnel.roomId = roomId;
      queries.funnel.sessions = newQuery('');
      choose('more', 'funnel');
    },
    settings: (row, history, trial) => {
      if (!data.demo) save({action: 'settings', ...roomRef(row), updatedAt: row.updatedAt, history, trial},
        !history ? '已关闭该户组的本机历史辅助。' : row.history ? '已保存新场次的对照设置。' : '已为该主播和广告户组开启历史辅助。');
    }};

  function message(value, error = false) {
    const warning = typeof data?.warning === 'string' ? data.warning.trim() : '';
    status.textContent = [value, warning].filter(Boolean).join(' ');
    status.hidden = !status.textContent;
    status.dataset.tone = error || warning ? 'bad' : '';
  }

  function busy(job) {
    pending = job;
    refresh.disabled = sourceSwitch.disabled = agentSwitch.disabled = contributionSwitch.disabled = panel.inert = nav.inert = !!job;
    panel.setAttribute('aria-busy', String(!!job));
  }

  let reading, expires;
  function stopReading() {
    reading?.abort();
    reading = null;
    clearTimeout(expires);
  }

  function activity(session) {
    if (shared || access.demo || !readArchive || session.status !== 'END' || !session.complete || !access.canReadArchive(session) ||
        day(session.endedAt) < day(now() - 29 * 86_400_000)) return null;
    const output = stack();
    const block = fold('核对巨量操作日志', output);
    block.addEventListener('toggle', async () => {
      if (!block.isConnected) return;
      stopReading();
      output.replaceChildren();
      if (!block.open || !access?.logs(session)) return;
      output.append(hint('正在核对本场巨量后台的操作记录…'));
      const job = new AbortController();
      reading = job;
      try {
        const result = await readArchive({day: day(session.endedAt), roomId: session.roomId}, job.signal);
        if (reading !== job || !block.isConnected || !block.open) return;
        sync(snapshot, operator, false);
        if (!dialog.open || reading !== job || !access?.logs(session)) return;
        if (!archivedActivity(output, result, session, snapshot, now())) {
          output.replaceChildren(hint('本场归属、核算或日志已变化，请刷新知识库后再核对。'));
          return;
        }
        expires = setTimeout(() => {
          output.replaceChildren(hint('本次读取已过期，收起后重新展开可刷新操作日志。'));
        }, Math.max(0, result.asOf + 300_000 - now()));
      } catch (error) {
        if (reading !== job || !block.isConnected) return;
        if ([401, 403].includes(error.status)) return close('操作记录的授权已变化，请重新打开知识库。');
        output.replaceChildren(hint('本次未能读取操作日志，收起后重新展开可重试。'));
      }
    });
    return block;
  }

  function clear() {
    stopReading();
    clearTimeout(expiry);
    pending?.abort();
    busy(null);
    panel.replaceChildren();
    delete panel.dataset.ready;
    data = central = agent = reports = patterns = practice = route = null;
    trail.length = 0;
    time.textContent = '';
    message('');
  }

  function close(reason) {
    clear();
    access = queries = page = tool = null;
    sourceSwitch.hidden = agentSwitch.hidden = contributionSwitch.hidden = true;
    nav.replaceChildren();
    tabs.clear();
    byId('learning-mode').textContent = '';
    panel.removeAttribute('aria-labelledby');
    if (dialog.open) dialog.close();
    if (reason) notify(reason, 'bad');
  }

  function sync(state, user, poll = true) {
    snapshot = state;
    operator = user;
    if (!dialog.open) return;
    const next = current();
    if (!next || next.key !== access.key || data && !data.sessions.every(next.session) ||
        central && !central.rooms.every(next.room) || agent && !validAgentOverview(agent, next) ||
        reports && !reports.rows.every(next.report) || patterns && ![...patterns.sources.values()].every(next.report) ||
        practice && ![...practice.sources.values()].every(next.report)) {
      return close('连接、场次归属或授权范围已变化，请重新打开知识库。');
    }
    access = next;
    clearTimeout(expiry);
    expiry = setTimeout(() => sync(snapshot, operator), Math.max(0, access.expiresAt - now()));
    if (!poll || pending || route || document.hidden) return;
    if (page === 'more' && tool === 'replay' && data && now() - data.asOf >= 60_000) {
      load({action: 'overview'}, () => draw(null, false));
    }
    if (shared && ['pending', 'syncing'].includes(central?.backup?.state) &&
        now() - central.asOf >= 15_000 && !panel.querySelector(':focus')) {
      load({action: 'central'}, () => draw(null, false));
    }
  }

  function accept(input, result) {
    const {action} = input;
    if (action === 'expertAudit') return permitted(action) && validExpertAudit(result);
    if (['permissions', 'grant', 'agentPermissions', 'agentGrant'].includes(action)) return validPermissions(result, input);
    if (action === 'operatorReason') {
      return result?.ok === true && result.roomId === input.roomId && result.episodeId === input.episodeId &&
        result.reason?.code === input.code && validTime(result.reason.updatedAt) && result.reason.updatedAt > input.updatedAt;
    }
    if (action === 'operatorLessons') {
      const page = practicePage(result, input, access, now());
      if (!page) return false;
      if (input.roomId) return practiceCases(input.view) &&
        (input.view === 'sequences' ? queries.agent.practice.view === 'strategies' : queries.agent.practice.view === 'lessons');
      const query = queries.agent.practice;
      if (input.view !== query.view) return false;
      const append = filterPractice(query) && !!input.offset;
      practice = append ? appendPracticePage(practice, page, input.offset, now()) : page;
      if (!practice) return false;
      if (!append) query.offset = input.offset ?? 0;
      time.textContent = '北京时间 ' + stamp(practice.asOf);
      return true;
    }
    if (action === 'experiencePatterns') {
      const page = experiencePage(result, input, patterns, access, now());
      if (!page) return false;
      patterns = page;
      time.textContent = '北京时间 ' + stamp(page.asOf);
      return true;
    }
    if (action === 'sessionReviews') {
      if (input.roomId) {
        const source = (queries.agent.view === 'practice' ? practice : patterns)?.sources.get(input.roomId);
        const row = result?.rows?.[0];
        return source && adPage(result) && result?.ok === true && result.admin === access.admin && fresh(result.asOf, now()) &&
          result.total === 1 && !result.truncated && result.rows?.length === 1 && validReview(row, access, result.asOf) &&
          row.mature && row.roomId === source.roomId && samePracticeSource(source, {...row,
            targetCostFen: row.orderAnalysis.targetCostFen, targetCount: row.orderAnalysis.targetCount});
      }
      if (input.offset && (input.offset !== reports?.rows.length || reports.total !== result?.total || !result.rows?.length)) return false;
      const page = input.offset ? {...result, rows: [...reports.rows, ...result.rows]} : result;
      if (!validSessionReviews(page, access, now())) return false;
      reports = page;
      time.textContent = '北京时间 ' + stamp(page.asOf);
      return true;
    }
    if (action === 'agentOverview' || action === 'agentFlush' || action === 'agentSharing') {
      if (!validAgentOverview(result, access)) return false;
      agent = result;
      time.textContent = '北京时间 ' + stamp(result.asOf ?? now());
      return true;
    }
    if (action === 'detail') return validDetail(result, access, input.roomId, data);
    if (action === 'versions') return validVersions(result, access, input, data);
    if (action === 'central') {
      if (!validCentral(result, access, now())) return false;
      central = result;
    } else {
      if (!validOverview(result, access, now())) return false;
      data = result;
    }
    time.textContent = '北京时间 ' + stamp(result.asOf);
    return true;
  }

  function permitted(action) {
    if (action === 'expertAudit') return page === 'more' && tool === action && access.admin && access.local && !shared && !access.demo;
    if (page === 'agent') {
      if (access.demo) return false;
      if (tool === 'agentPermissions') return access.admin && ['agentPermissions', 'agentGrant'].includes(action);
      if (action === 'operatorReason') return access.ad && access.admin && agent?.canRead && queries.agent.view === 'practice' &&
        queries.agent.practice.view === 'episodes';
      if (teamHistory(action)) return access.ad && access.central && agent?.canRead && agent.source === 'ad';
      return action === 'agentOverview' || action === 'agentFlush' && agent?.canContribute ||
        action === 'agentSharing' && (agent?.sharing || access.local && agent?.canContribute);
    }
    const adminPage = page === 'more' && tool === 'permissions';
    if (['permissions', 'grant'].includes(action)) return access.admin && adminPage;
    return !adminPage && !teamHistory(action) && action !== 'operatorReason' && !action.startsWith('agent') &&
      (action === 'central' ? access.central && shared : access.local && !shared);
  }

  async function load(input, render, note = '') {
    if (pending || !dialog.open) return;
    stopReading();
    sync(snapshot, operator, false);
    if (!dialog.open || pending) return;
    const action = input.action;
    if (!permitted(action)) return close('当前设备无权查看此页，请核对授权。');
    const job = new AbortController();
    busy(job);
    const read = teamHistory(action) || ['overview', 'detail', 'versions', 'central', 'permissions', 'agentOverview', 'agentPermissions', 'expertAudit'].includes(action);
    const progress = {review: '正在生成 GPT 复盘…', experiment: '正在进行 GPT 三组盲测…',
      expertAudit: '正在读取本机专家经验记录…',
      central: '正在读取授权范围内的中心知识库…', permissions: '正在核对设备与广告户…', grant: '正在保存查看权限…',
      agentOverview: '正在读取团队 AI 经验…', agentFlush: '正在补传本机记录…',
      operatorLessons: input.roomId ? '正在核对本场操作明细…' : '正在读取投手实战与同期结果…',
      operatorReason: '正在保存团队复盘标注…',
      experiencePatterns: '正在核对归纳经验与来源场次…', sessionReviews: '正在读取历史复盘与跨场验证…',
      agentPermissions: '正在核对贡献权限…', agentGrant: '正在保存贡献权限…',
      replay: '正在进行滚动回测…', sync: '正在核实所选下播日的中心记录…'};
    message(progress[action] ?? (read ? '正在核对本机数据与授权范围…' : '正在保存…'));
    try {
      const result = await send(input, job.signal);
      if (pending !== job) return;
      sync(snapshot, operator);
      if (pending !== job) return;
      const newCards = action === 'detail' && array(result?.contributions).some(item =>
        !data.cards.some(card => card.id === item?.id && card.version >= item?.version));
      const newRooms = action === 'versions' && array(result?.lifecycle?.events).some(item =>
        !data.sessions.some(row => row.roomId === item?.roomId));
      if (newCards || newRooms) {
        const overview = await send({action: 'overview'}, job.signal);
        if (pending !== job) return;
        sync(snapshot, operator);
        if (pending !== job) return;
        if (!accept({action: 'overview'}, overview)) throw new Error('知识库目录未通过核验。');
      }
      if (!accept(input, result)) throw new Error('知识库响应未通过核验。');
      busy(null);
      render(result);
      if (!pending) message(action === 'sync' ? '中心返回 ' + number(result.synced) + ' 场。' +
        (result.truncated ? '结果已截断，仅核对当日最近 512 场。' : '') : note);
    } catch (cause) {
      if (job.signal.aborted || pending && pending !== job) return;
      busy(null);
      if (cause.status === 401 || cause.status === 403 && (page !== 'agent' || access.admin || teamHistory(action))) {
        return close('无法核实当前查看权限，请核对设备授权。');
      }
      if (action === 'operatorLessons' && wholeDecision(input.view) && !input.roomId &&
          [400, 404, 405, 501, 503].includes(cause.status)) {
        const query = queries.agent.practice;
        query.view = input.view === 'sequences' ? 'episodes' : 'lessons';
        query.match = query.strategy = '';
        practice = undefined;
        panel.replaceChildren();
        return load(practiceRequest(query), showAgent,
          '中心暂未提供' + practiceViews[input.view] + '，已重新核对权限并显示' + practiceViews[query.view] + '。');
      }
      if (action === 'operatorLessons' && practice === undefined && !input.roomId && !input.offset &&
          [400, 404, 405, 501, 503].includes(cause.status)) {
        practice = null;
        queries.agent.view = 'patterns';
        panel.replaceChildren();
        return load({action: 'experiencePatterns'}, showAgent,
          '本次未取得投手实战，已重新核对权限并显示归纳经验。请核对中心版本或稍后刷新。');
      }
      if (action === 'experiencePatterns' && patterns === undefined && !input.offset && [400, 404, 405, 501, 503].includes(cause.status)) {
        patterns = null;
        return load({action: 'sessionReviews'}, showAgent,
          '本次未取得归纳经验，仍可查看每场复盘和跨场验证。请核对中心版本或稍后刷新。');
      }
      if (action === 'sessionReviews' && !input.roomId && !input.offset && [400, 404, 405, 501, 503].includes(cause.status)) {
        reports = null;
        showAgent();
        message('本次未取得自动复盘。其他团队记录仍可查看，请核对中心版本或稍后刷新。', true);
        return;
      }
      if (action === 'operatorReason') {
        message(cause.status === 409 ? '标注或案例已变化，请刷新后核对。' : '未能确认标注是否保存，请刷新后核对。', true);
        return refresh.focus();
      }
      if (action === 'expertAudit') {
        message('本机专家经验记录暂不可用，请刷新后重试。', true);
        return refresh.focus();
      }
      const known = Number.isInteger(cause.status) && /\p{Script=Han}/u.test(cause.message);
      if (cause.status !== 400 || !data) clear();
      if (page === 'agent') {
        const unavailable = access.admin && cause.status === 503 ? '团队 AI 经验暂不可用，仍可单独管理贡献权限。' :
          '团队 AI 经验暂不可用，请核对设备授权和服务版本后刷新。';
        message(teamHistory(action) ? '历史数据、连接或查看权限已变化，请刷新后重新核对。' :
          action === 'agentOverview' || cause.status === 403 ? unavailable :
          known ? cause.message : '本次操作结果待核实，请刷新后核对。', true);
        return refresh.focus();
      }
      const uncertain = !read && (!cause.status || cause.status >= 500);
      message(uncertain ? '结果待核实。请刷新后核对原记录，避免重复提交。' :
        known ? cause.message : '知识库数据、连接或授权范围未通过核验，请刷新后重试。', true);
      if (!data) refresh.focus();
    }
  }

  function show(node, focus = true) {
    stopReading();
    const scroll = panel.scrollTop;
    panel.replaceChildren(node);
    panel.dataset.ready = 'true';
    panel.scrollTop = focus ? 0 : scroll;
    if (focus) panel.focus({preventScroll: true});
  }

  const selectedPage = () => route?.kind === 'room' ? 'sessions' : route?.kind === 'experience' ? 'cards' : page;

  function activeTab() {
    const active = selectedPage();
    for (const [key, tab] of tabs) {
      tab.setAttribute('aria-selected', String(key === active));
      tab.tabIndex = key === active ? 0 : -1;
    }
    const team = page === 'agent';
    nav.hidden = team;
    panel.setAttribute('role', team ? 'region' : 'tabpanel');
    panel.setAttribute('aria-labelledby', team ? 'learning-mode' : tabs.get(active).id);
    const mode = byId('learning-mode');
    mode.textContent = team ? '团队 AI 经验' : access.demo ? '离线演示' : tool === 'permissions' ? '管理员' : shared ? '中心只读' : '本机';
    mode.className = access.demo ? 'tag tag-warn' : 'tag tag-info';
    agentSwitch.hidden = access.demo || !access.central && !access.local;
    agentSwitch.textContent = team ? '返回知识库' : '团队 AI 经验';
    contributionSwitch.hidden = !team || !access.admin;
    contributionSwitch.textContent = tool === 'agentPermissions' ? '返回团队 AI 经验' : '贡献权限';
    sourceSwitch.hidden = team || !(access.central && access.local);
    sourceSwitch.textContent = shared ? '本机' : '中心只读';
    sourceSwitch.setAttribute('aria-label', sourceSwitch.textContent);
    sourceSwitch.title = '切换至' + sourceSwitch.textContent;
  }

  function utilities() {
    return {...(shared ? {patterns: '经营规律'} : tools),
      ...(!shared && access.local && access.admin && !access.demo && {expertAudit: '专家经验'}),
      ...(!shared && !access.demo && {sync: '补录场次'}),
      ...(access.admin && {permissions: '查看权限'})};
  }

  function toolPanel(body) {
    const items = utilities();
    const buttons = Object.keys(items).length > 1 ?
      segmented('更多工具', items, tool, key => choose('more', key)) : null;
    return stack(buttons, body);
  }

  function rootView() {
    const query = shared ? queries.central : queries;
    const result = shared ? central : data;
    if (page === 'cards') return cardList(result, query.cards, ctx, shared);
    if (page === 'sessions') return shared ? centralRooms(central, query.sessions, ctx) : sessionList(data, query.sessions, ctx);
    const views = {patterns: () => patternPanel(central.patterns, query), funnel: () => funnelPanel(data, queries.funnel, ctx),
      health: () => healthPanel(data, queries.health), replay: () => replayPanel(data, ctx),
      settings: () => historyPanel(data, ctx), sync: () => syncPanel(ctx)};
    return toolPanel(views[tool]());
  }

  function draw(body, focus = true) {
    activeTab();
    const content = body ?? rootView();
    const backup = shared && !route && central && backupStatus(central.backup, stamp, now(),
      access.local && access.admin && !access.demo ? () => switchSource('expertAudit') : null);
    show(backup ? stack(backup, content) : content, focus);
  }

  const controls = () => [...panel.querySelectorAll('button, summary, input, select, textarea')];
  function position() {
    const expanded = [...panel.querySelectorAll('details')].flatMap((node, index) => node.open ? [index] : []);
    return {route, expanded, top: panel.scrollTop, focus: controls().indexOf(document.activeElement)};
  }

  function restore(saved) {
    if (!saved) return;
    const folds = panel.querySelectorAll('details');
    for (const index of saved.expanded) if (folds[index]) folds[index].open = true;
    panel.scrollTop = saved.top;
    controls()[saved.focus]?.focus({preventScroll: true});
  }

  function choose(next, key) {
    if (pending || (next === 'agent' ? access.demo : !tabs.has(next))) return;
    if (next === 'agent' && key && (key !== 'agentPermissions' || !access.admin)) return;
    if (next === 'more' && key && !Object.hasOwn(utilities(), key)) return;
    if (page === 'agent' || next === 'agent' || tool === 'permissions' || key === 'permissions') clear();
    if (tool === 'expertAudit' && data) time.textContent = '北京时间 ' + stamp(data.asOf);
    page = next;
    tool = key ?? (next === 'more' ? Object.keys(utilities())[0] : null);
    route = null;
    trail.length = 0;
    message('');
    activeTab();
    if (tool === 'permissions' || tool === 'expertAudit' || !(shared ? central : data)) return reload();
    draw();
  }

  function switchSource(tool) {
    if (pending || !access?.local || !access.central) return;
    if (tool && (!shared || access.demo || !access.admin)) return;
    const destination = tool ? 'more' : selectedPage();
    clear();
    shared = !shared;
    choose(destination, tool);
  }

  const sharedId = card => JSON.stringify([card.sourceRoomId, card.stance, card.condition, !!card.operator]);

  function visit(next, saved, note = '', pointId) {
    route = next;
    if (!next) {
      draw();
      return restore(saved);
    }
    const render = node => {
      draw(node);
      restore(saved);
      if (pointId) panel.querySelector('details[open] details[open] > summary')?.focus();
    };
    if (shared) {
      const selected = next.kind === 'room' ? central.rooms.find(row => row.roomId === next.roomId) :
        central.cards.find(row => sharedId(row) === next.key);
      if (!selected) return choose(page);
      return render(next.kind === 'room' ? centralRoomDetail(selected, central, ctx) : centralExperience(selected, ctx));
    }
    if (next.kind === 'room') {
      if (!data.sessions.some(row => row.roomId === next.roomId)) return choose(page);
      return load({action: 'detail', roomId: next.roomId}, result =>
        render(sessionDetail(result, data, ctx, pointId)), note);
    }
    const {id, version, offset} = next;
    if (!data.cards.some(card => card.id === id)) return choose(page);
    return load({action: 'versions', id, version, ...(offset ? {offset} : {})}, result =>
      render(experienceView(result, data, ctx)));
  }

  function detail(roomId) {
    trail.push(position());
    visit({kind: 'room', roomId});
  }

  function versions(card, offset = 0, replace = false) {
    if (!replace) trail.push(position());
    const key = shared ? {key: sharedId(card)} : {id: card.id, version: card.version, offset};
    visit({kind: 'experience', ...key});
  }

  function save(input, note, destination = page) {
    if (!data || shared || data.demo && ['settings', 'sync', 'review', 'experiment'].includes(input.action)) return;
    load(input, () => {
      if (['annotate', 'review', 'experiment'].includes(input.action)) {
        return visit({kind: 'room', roomId: input.roomId}, null, note, input.pointId);
      }
      if (['create', 'split'].includes(input.action)) queries.cards = newQuery('');
      choose(destination, destination === 'more' ? tool : null);
    }, note);
  }

  function edit(source, card, proposal, split) {
    if (shared || !source && !card || card && !canManage(card, data)) return;
    trail.push(position());
    route = {kind: 'edit'};
    const session = source ?? {roomId: card.sourceRoomId, awemeId: card.awemeId, accountIds: card.accountIds};
    show(cardEditor(session, card, proposal, data.controlAccountIds, ctx, split));
  }

  function transition(action, card, other) {
    if (shared || !canManage(card, data) || other && !canManage(other, data)) return;
    trail.push(position());
    route = {kind: 'confirm'};
    const input = {action, id: card.id, version: card.version};
    if (other) Object.assign(input, {otherId: other.id, otherVersion: other.version});
    const label = transitions[action];
    const detail = other ? '保留上方经验并归档以下重复经验。' : action === 'restore' ?
      '恢复后生成新版本，重新等待独立场次验证。' : '后续判断不再引用此经验。历史版本和引用仍可查看。';
    const confirm = button('确认' + label, event => {
      if (event.isTrusted) save(input, '已' + label + '。', 'cards');
    }, 'button primary');
    show(stack(title(label + '经验'), strong(card.text), hint(card.id + ' · 版本 ' + card.version),
      facts({适用范围: conditionText(card.condition)}), element('p', 'control-impact', detail),
      other ? stack(strong(other.text), hint(other.id + ' · 版本 ' + other.version)) : null, group(button('取消', back), confirm)));
  }

  function backLabel() {
    const previous = trail.at(-1)?.route;
    if (previous?.kind === 'room') return '返回场次';
    if (previous?.kind === 'experience') return '返回经验';
    return page === 'cards' ? '返回总经验' : '返回列表';
  }

  function back() {
    message('');
    const previous = trail.pop();
    visit(previous?.route ?? null, previous);
  }

  function permissions(result) {
    const team = page === 'agent';
    const name = team ? '贡献权限' : '查看权限';
    const body = permissionsPanel(result, team ? queries.agent.permissions : queries.permissions, snapshot.accounts,
      team ? 'agentGrant' : 'grant', input => load(input, permissions,
        input.accountIds.length ? '已保存该设备的' + name + '。' : '已撤回该设备的全部知识库' + name + '。'));
    draw(team ? body : toolPanel(body));
  }

  function readTeam(view, offset, focus) {
    if (view === 'practice') {
      const query = queries.agent.practice;
      function display() {
        showAgent();
        const tools = panel.querySelector('.learning-practice-tools');
        if (!tools || !focus) return;
        const field = tools.querySelector('[data-field="' + focus + '"], [data-shortcut="' + focus + '"]');
        (field ?? tools.querySelector('[aria-pressed="true"]'))?.focus();
      }
      const local = filterPractice(query);
      if (local && focus === 'page' && fresh(practice?.asOf, now())) {
        query.offset = offset;
        return display();
      }
      const input = practiceRequest(query);
      if (!local) return load(offset ? {...input, offset} : input, display);
      const start = focus === 'more' && fresh(practice?.asOf, now()) ? offset : 0;
      function scan(index) {
        return load({...input, limit: practiceReadLimit, offset: index}, () => {
          if (practice.truncated && practice.rows.length - start < practiceBatchSize) return scan(practice.rows.length);
          display();
        });
      }
      return scan(start);
    }
    const input = {action: view === 'patterns' ? 'experiencePatterns' : 'sessionReviews'};
    if (offset) input.offset = offset;
    if (view === 'patterns') {
      const {values} = queries.agent.patterns;
      Object.keys(patternOptions).forEach((key, index) => { if (values[index]) input[key] = values[index]; });
    }
    return load(input, () => {
      showAgent();
      if (focus != null) panel.querySelectorAll('.learning-pattern-list select')[focus]?.focus();
    });
  }

  function readReview(roomId, render) {
    load({action: 'sessionReviews', roomId}, data => render(data.rows[0]));
  }

  function readEpisode(item, render, offset = 0) {
    const view = queries.agent.practice.view === 'strategies' ? 'sequences' : 'episodes';
    const input = {action: 'operatorLessons', view, roomId: item.roomId, limit: practiceReadLimit};
    if (offset) input.offset = offset;
    return load(input, result => {
      if (!samePracticeSource(practice.sources.get(item.roomId), result.sources.find(row => row.roomId === item.roomId))) return render(null);
      const target = result.rows.find(row => row.roomId === item.roomId && row.id === item.episodeId && row.at === item.at);
      if (target) return render(target);
      if (!result.truncated) return render(null);
      return readEpisode(item, render, offset + result.rows.length);
    });
  }

  function saveReason(row, code, render) {
    if (row.strategy || !practice?.rows.includes(row) || !Object.hasOwn(practiceReasons, code)) return;
    const input = {action: 'operatorReason', roomId: row.roomId, episodeId: row.id, updatedAt: row.reason?.updatedAt ?? 0, code};
    return load(input, result => {
      row.reason = result.reason;
      render();
    }, code === 'unknown' ? '已清除团队复盘标注。' : '已保存团队复盘标注。');
  }

  function showAgent() {
    const history = {patterns, reports, practice, accounts: snapshot.accounts, readTeam, readReview, readEpisode, now,
      enabled: access.ad && access.central && agent.canRead,
      saveReason: access.admin ? saveReason : null};
    draw(agentPanel(agent, queries.agent, ctx, history,
      () => load({action: 'agentFlush'}, showAgent, '已核对补传后的本机队列。'),
      access.local || agent.sharing ? enabled => load({action: 'agentSharing', enabled}, showAgent,
        enabled ? '已开启本机内置 AI 判断归集。' : '已停止归集新的内置 AI 判断。') : null));
  }

  function agentOverview(result) {
    reports = patterns = practice = undefined;
    const view = queries.agent.view ?? 'practice';
    if (result.canRead && access.ad && ['practice', 'patterns', 'reports', 'validation'].includes(view)) return readTeam(view);
    showAgent();
  }

  function reload(saved) {
    if (page === 'agent') {
      if (tool === 'agentPermissions') return load({action: 'agentPermissions'}, permissions);
      return load({action: 'agentOverview'}, agentOverview);
    }
    if (tool === 'permissions') return load({action: 'permissions'}, permissions);
    if (tool === 'expertAudit') {
      time.textContent = '';
      draw(toolPanel(null), false);
      return load({action: 'expertAudit'}, result => {
        time.textContent = '读取于北京时间 ' + stamp(now());
        draw(toolPanel(expertPanel(result, stamp, now(), data?.cards.length)));
      });
    }
    load({action: shared ? 'central' : 'overview'}, () => visit(saved?.route ?? null, saved));
  }

  function open(roomId) {
    if (dialog.open) return;
    access = current();
    if (!access) return notify('当前授权目录不可用或已过期，请刷新工作台。', 'bad');
    shared = !access.local || access.ad && access.central;
    const anchor = snapshot.rooms.find(row => row.roomId === roomId)?.awemeId ?? '';
    queries = {sessions: newQuery(''), cards: newQuery(''), health: {}, permissions: {},
      funnel: {anchors: newQuery(''), withdrawn: newQuery('')},
      agent: {practice: {view: 'sequences', awemeId: anchor}, cases: newQuery(roomId ?? ''), cards: newQuery(''),
        patterns: newQuery(''), reports: newQuery(anchor),
        validation: newQuery(anchor), permissions: {}},
      central: {sessions: newQuery(roomId ?? ''), cards: newQuery('')}};
    const teamOnly = !access.local && !access.central;
    for (const [key, value] of Object.entries(teamOnly ? {} : pages)) {
      const tab = button(value, () => choose(key), '');
      tab.id = 'learning-' + key;
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-controls', panel.id);
      tabs.set(key, tab);
      nav.append(tab);
    }
    dialog.showModal();
    page = teamOnly ? 'agent' : 'sessions';
    activeTab();
    if (roomId && !shared) {
      trail.push(position());
      return reload({route: {kind: 'room', roomId}, expanded: [], top: 0, focus: -1});
    }
    reload();
  }

  nav.onkeydown = event => {
    const list = [...tabs.values()], index = list.indexOf(event.target);
    const keys = {Home: 0, End: list.length - 1, ArrowLeft: (index + list.length - 1) % list.length,
      ArrowRight: (index + 1) % list.length};
    if (index < 0 || !Object.hasOwn(keys, event.key)) return;
    event.preventDefault();
    const next = list[keys[event.key]];
    next.click();
    next.focus();
  };
  refresh.onclick = () => reload(['edit', 'confirm'].includes(route?.kind) ? trail.pop() : position());
  byId('learning-close').onclick = () => close();
  dialog.oncancel = event => {
    event.preventDefault();
    if (!pending && tool === 'agentPermissions') choose('agent');
    else if (!pending && route) back();
    else close();
  };
  dialog.onclose = () => { if (!dialog.open) close(); };
  window.addEventListener('pagehide', () => close());
  window.addEventListener('offline', () => { if (dialog.open) close('连接中断，知识库已关闭。'); });
  return {open, sync};
}
