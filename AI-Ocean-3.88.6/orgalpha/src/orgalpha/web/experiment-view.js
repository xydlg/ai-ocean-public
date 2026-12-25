const conversion = '归因付费';
const methods = {baseline: '基础统计', realtime: 'AI 只看本场', similar: 'AI 加入相似历史', knowledge: 'AI 再加入正式经验'};
const comparisons = {realtimeVsBaseline: '本场 AI 与基础统计', similarVsRealtime: '相似历史带来的变化',
  knowledgeVsSimilar: '正式经验带来的变化', knowledgeVsRealtime: '历史和经验合计变化'};
const deadline = new Intl.DateTimeFormat('zh-CN', {timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short'});
const format = new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 2});
const number = x => Number.isFinite(x) ? format.format(x) : '—';
const money = x => Number.isFinite(x) ? number(x / 100) + ' 元' : '—';
const percent = x => Number.isFinite(x) ? number(100 * x) + '%' : '—';
const percentagePoints = x => Number.isFinite(x) ? number(100 * x) + ' 个百分点' : '—';
const outcome = row => row.zeroSpend ? '零消耗' : row.zeroOrders ? '消耗后无' + conversion : row.risk ? '成本超标' : '成本达标';

export function blindView(point, session, ctx, {modelPermission, roomRef, stack, strong, hint, table}) {
  const {blind: result, blindCases, blindCards} = point;
  const {exact, ratio, goal, stage} = point.similarCounts ?? {};
  const evidence = '可用相似场次 ' + number(blindCases) + '，正式经验 ' + number(blindCards) + ' 条。';
  const tiers = Number.isInteger(exact) ? '只读相似检索找到 ' + exact + ' 场严格匹配、' + ratio + ' 场调整比例相近、' +
    goal + ' 场目标相近和 ' + stage + ' 场阶段相邻的历史。' : '';
  if (!result) return stack(hint(tiers + evidence), modelPermission(ctx, '比较统计基线和 AI 预测',
    '基础统计沿用当时的消耗和转化速度。同一模型逐组增加开播前可见的相似历史和正式经验，缺少依据的组会跳过。' +
    '核对随后约 10 分钟的整场结果，仅用于评估预测。',
    '我同意为此窗口向所选模型发送最多 3 次匿名请求，可能产生费用。中断后仅补做未完成的组。', '开始预测盲测',
    model => ctx.save({action: 'experiment', version: 2, ...roomRef(session), pointId: point.id, model}, '预测盲测已完成。')));
  const values = (name, row) => row ? [name, money(row.spendFen), number(row.orders), money(row.costFen), outcome(row),
    money(row.spendErrorFen), number(row.ordersError), percent(row.loss)] : [name, '当时缺少可用依据'];
  return stack(strong('预测盲测 · ' + result.model), hint(ctx.stamp(result.at) + (result.rescored ? ' · 根据订正结果重新计分' : '')),
    hint(tiers + evidence), table('统计与 AI 预测盲测', ['方法', '消耗', conversion, '成本', '状态', '消耗误差', conversion + '误差', '综合误差'],
      [values('成熟实测', result.actual), ...Object.entries(methods).map(([key, name]) => values(name, result[key]))]),
    hint('所有窗口统一折算为 10 分钟。零消耗和有消耗无' + conversion + '的窗口均单列，综合误差越低越好。'));
}

function blindPanel(row, {section, table, hint, fold}) {
  const entries = Object.entries(methods).filter(([key]) => row.methods[key]?.count);
  const errors = data => [number(data.count), number(data.hits), number(data.misses), number(data.falseAlarms)].join(' / ');
  return section('预测盲测 · ' + row.model,
    hint(number(row.rooms) + ' 个独立场次，' + number(row.count) + ' 个不重叠窗口。先在同一场内平均误差，再比较相同窗口。'),
    table('盲测误差对照', ['方法', '场次', '窗口', '消耗平均绝对误差', conversion + '平均绝对误差', '状态误判率', '综合误差'],
      entries.map(([key, name]) => {
        const m = row.methods[key];
        return [name, number(m.rooms), number(m.count), money(m.spendMaeFen), number(m.ordersMae), percent(m.categoryErrorRate), percent(m.loss)];
      })),
    fold('查看成本、零投放与零转化风险',
      table('盲测成本和风险', ['方法', '正消耗且有转化', '实测总成本', '预测总成本', '可比成本窗口', '成本平均绝对误差', '零消耗', '消耗后无' + conversion],
        entries.map(([key, name]) => {
          const {positive: p, zeroSpend, zeroOrders} = row.methods[key];
          return [name, number(p.count), money(p.costFen), money(p.predictedCostFen), number(p.comparable),
            money(p.costMaeFen), errors(zeroSpend), errors(zeroOrders)];
        })),
      hint('状态分为零消耗、有消耗无转化、成本达标和成本超标。最后两列依次列出实测、命中、漏报和误报次数。'),
      hint('成本按同批正消耗且有转化窗口的总消耗除以总转化。成本误差仅统计预测与实测都能计算成本的窗口。')),
    table('相同窗口下的误差变化', ['比较', '场次', '窗口', '平均误差降幅', '改善 / 持平 / 变差'],
      Object.entries(comparisons).map(([key, name]) => {
        const c = row.comparisons[key];
        return [name, number(c.rooms), number(c.count), percentagePoints(c.delta), [c.improved, c.tied, c.worse].map(number).join(' / ')];
      })), hint('正值表示误差下降。预测准确度的变化不能直接说明真实投放收益。'));
}

const status = {incomplete: '尚有未成熟、失访或执行状态不明的场次', conflict: '分配记录存在冲突',
  unmatched: '两组缺少可比条件', insufficient: '独立样本不足', estimated: '已估算组间差异'};
const advice = {hold: '继续观察', review: '需人工核查', aa_pass: '分组检验通过', ab_review: '可提交人工复核'};
const interval = (x, display) => {
  if (!Number.isFinite(x?.estimate)) return '无法估计';
  if (![x.lower, x.upper].every(Number.isFinite)) return display(x.estimate) + '，区间暂不可估';
  return display(x.estimate) + '（' + display(x.lower) + ' 至 ' + display(x.upper) + '）';
};
function experiencePanel(arms, table, hint, fold) {
  if (arms.some(([, arm]) => !arm.quality)) return null;
  const rows = read => arms.map(([label, arm]) => [label, ...read(arm.quality)]);
  return fold('查看预测误差、无效放量与人工纠正',
    table('经验辅助预测误差', ['组别', '可评估场次', '独立窗口', '消耗平均绝对误差', conversion + '平均绝对误差'],
      rows(x => [number(x.forecastRooms), number(x.forecastCount), money(x.spendMaeFen), number(x.ordersMae)])),
    hint('用执行或维持原方案时的预测对比随后约 10 分钟实测。排除人工干预和口径不一致的窗口，每场等权。'),
    table('放量结果与纠正', ['组别', '已核实放量次数', '无效放量次数', '判定不足次数', '人工纠正场次'],
      rows(x => [x.increases, x.ineffective, x.insufficient, x.manualCorrections].map(number))),
    hint('仅统计核实后的托管放量。随后约 10 分钟整场有消耗且无转化或成本超标，记为无效放量。零消耗、窗口有干扰或数据不足时单列。'),
    hint('人工纠正指托管执行后 10 分钟内，人工对同一投放对象反向调整并经核实。时间先后不能证明操作造成了结果变化。'),
    table('已采用经验的预测变化', ['组别', '可比较场次', '误差下降', '误差上升', '平均误差降幅'],
      rows(x => [number(x.adoptionRooms), number(x.improved), number(x.worse), percentagePoints(x.adoptionDelta)])),
    hint('只比较同一方案采用经验前后都留有预测的窗口。具体经验的支持、反例和失准记录可在经验详情中查看。'));
}

function trialPanel(row, {section, table, hint, metrics, fold}) {
  const budget = row.experiment === 'budget';
  const aa = row.phase === 'aa';
  const name = (budget ? '首次预算上调' : '经验辅助') + (aa ? ' · A/A 分组检验' : ' · A/B 对照');
  const arms = [['对照组', row.control], [aa ? '同策略组' : '实验组', row.treatment]];
  const c = row.comparison, plan = c.sampleSize;
  const methodsText = aa ? '两组均不自动上调预算。' : budget ? '仅实验组可在已授权范围内首次上调预算。' :
    '两组使用相同的本场可见窗口。实验组可引用历史归纳、投手经验与专家建议，比较的是整套经验辅助的效果。';
  const grouping = row.plan ? '批次 ' + row.batchId + '，截止北京时间 ' + deadline.format(row.cutoffAt) +
    (row.closed ? '（已结案）' : '（跟踪中）') + (row.scopeVersion ? '，授权范围 ' + row.scopeVersion.slice(0, 12) : '') + '。' +
    '每周一开始入组，跟踪至次周一结束。每组至少 ' + row.plan.minimumClustersPerArm + ' 个可用独立单位，' +
    '零消耗与失访合计不超过原分组的 ' + percent(row.plan.maxMissingRate) + '。有缺失须等结案，回执或覆盖仍待核时暂停比较。' :
    '历史记录未登记分析批次，保留原分母供核查。';
  return section(name, hint(methodsText + ' 按最初分配保留全部场次，结果仅使用已成熟的整场数据。' +
    (row.policyVersion ? ' 策略版本 ' + row.policyVersion.slice(0, 12) : '')),
    hint(grouping),
    table(name + '样本覆盖', ['组别', '最初分配', '独立分组单位', budget ? '已核实执行' : '已采用经验', '未执行', '执行未知', '人工干预', '已成熟', '待成熟', '失访'],
      arms.map(([label, x]) => [label, ...[x.assigned, x.clusters, budget ? x.executed : x.adoptedRooms, x.notExecuted,
        x.unknownExecution, x.manualRooms, x.mature, x.pending, x.lost].map(number)])),
    table(name + '执行与暴露', ['组别', budget ? '授权已下发' : '接触历史经验', '已采纳', '已核实执行', '回执待核', '证据不足', '分组与暴露冲突'],
      arms.map(([label, x]) => [label, ...[x.exposedRooms, x.adoptedRooms, x.executed, x.unresolvedRooms,
        x.insufficientRooms, x.exposureConflicts].map(number)])),
    budget ? hint('两组专家资格相同，仅比较首次上调权限。发现暴露冲突时不估计效果。') :
      table('经验初判与引用', ['组别', '无初判', '仅有定时记录', '初判未采纳', '已确认未提交', '收到本场窗口', '收到专家建议', '采纳后执行'],
        arms.map(([label, x]) => [label, ...[x.noInitialRooms, x.periodicOnlyRooms, x.unusedRooms, x.notSubmittedRooms, x.windowRooms,
          x.expertRooms, x.adoptedExecutedRooms].map(number)])),
    table(name + '成熟结果', ['组别', '总消耗', conversion + '合计', '整体成本', '零消耗场次', '零转化场次', '可核算风险', '超标场次', '超标率', '两项目标达标'],
      arms.map(([label, x]) => [label, money(x.spendFen), number(x.orders), money(x.costFen), number(x.zeroSpendRooms),
        number(x.zeroOrderRooms), number(x.riskRooms), number(x.overTargetRooms), percent(x.overTargetRate), number(x.goalMet)])),
    hint('整体成本为总消耗除以总' + conversion + '。超标率按目标有效且有消耗的成熟场次计算，有消耗无转化计入超标。'),
    hint((status[c.status] ?? '等待核验') + '，' + (advice[c.recommendation] ?? '暂缓判断') + '。'),
    budget ? null : experiencePanel(arms, table, hint, fold),
    fold('查看分层比较、置信区间和样本量',
      hint('同条件下' + arms[1][0] + '减对照组，括号内为按独立分组单位估计的 95% 置信区间。' +
        (budget ? '共享广告户的场次合并为一个独立样本。' : '每个场次计为一个独立样本。')),
      metrics({可比条件组: number(c.matchedStrata) + ' / ' + number(c.strata), ['场均' + conversion + '差']: interval(c.orders, number),
        场均消耗差: interval(c.spendFen, money), 整体成本差: interval(c.costFen, money), 超标率差: interval(c.overTargetRate, percentagePoints)}),
      table('按最初分配核算超标率的范围', ['组别', '超标率下限', '超标率上限'],
        arms.map(([label, x]) => [label, percent(x.riskBounds?.lower), percent(x.riskBounds?.upper)])),
      hint('上下限将无法核算风险的场次分别按全部未超标和全部超标计算，分母为最初分配的全部场次。'),
      hint(plan ? '按场均' + conversion + '变化 ' + number(plan.minimumEffect) + '、检验功效 ' + percent(plan.power) +
        ' 和当前波动估计，所需独立分组单位 ' + number(plan.requiredClusters) + '，已观测 ' + number(plan.observedClusters) + '。' : '波动数据不足，暂不能估计所需样本量。'),
      hint('结果用于预定分析时点的复核。重复查看可能夸大差异，报告不会自动开启实验。')));
}

export function experimentOverview(data, ctx, controls) {
  const {stack, hint} = controls;
  return stack(...(data.blindV2 ?? []).map(row => blindPanel(row, controls)),
    ...(data.experimentStats ?? []).map(row => trialPanel(row, controls)),
    data.growthTrialUnavailable ? hint('中心实验数据暂不可用，首次预算上调对照暂未显示。') : null);
}
