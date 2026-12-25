import assert from 'node:assert/strict';
import test from 'node:test';

const now = Date.UTC(2026, 11, 17, 6);
const roomId = '317001', awemeId = 'live_317002', accountIds = ['317003', '317004'];
const first = '智擎项目1', second = '智擎项目2', unit = '标准单元1', task = '溢价任务1';
const check = '下一轮核对当日消耗。';

function snapshot(company) {
  const project = (id, enabled, spendFen, paid) => ({id, projectId: id, awemeId, enabled, spendFen, paid,
    name: '内部投放专名' + id, budgetFen: 30000, bidFen: 680, clicks: 17, shows: 120});
  const accounts = accountIds.map((accountId, i) => {
    const a = project('317011', true, i ? 660 : 2600, 0);
    const b = project('317012', false, 1325, 3);
    const child = project('317013', false, 750, null);
    return {accountId, name: '内部专户' + i, awemes: [{awemeId}], costAt: now, costFen: 7000, detailAt: now,
      detailPartial: false, stale: false, detail: {partial: false, standard: i ? [a] : [b, a],
        marketing: [{...child, projectId: '317014', parentEnabled: true}],
        tasks: [{...child, id: '317015', projectId: a.id, rate: 25}],
        materials: [{id: '317016', edition: 'standard', projectId: a.id, spendFen: 125, paid: 0}]}};
  });
  const room = {roomId, awemeId, accountIds, anchorId: '317005', name: '内部场次名', startedAt: now - 900000,
    status: 'LIVING', endedAt: null, observedAt: now, partial: false, sessionSpendFen: 6000,
    spendByAccount: accountIds.map(accountId => ({accountId, fen: 3000, at: now}))};
  if (company === 'orgbravo') Object.assign(room, {ordersAt: now, orderCount: 5,
    orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
    costBasis: {through: now, firstAt: now, spendFen: 6000, orderCount: 5, unmatchedSpendFen: 0}});
  else Object.assign(room, {adEligible: true, orderAnalysis: {mode: 'ad', source: 'ad', scope: 'room',
    from: room.startedAt, through: now, count: 5, spendFen: 6000, costFen: 1200, covered: 2, total: 2,
    targetCostFen: null, targetCount: null, reason: '本场归因付费'}});
  return {company, version: '2.0', asOf: now, rooms: [room], accounts,
    health: {directoryReady: true, directoryAt: now, ordersEnabled: company === 'orgbravo'}};
}

for (const company of ['orgbravo', 'orgalpha']) {
  const load = file => import('../' + company + '/src/' + company + '/' + file);
  const {collectAdvice, verifiedJudgment} = await load('advice.mjs');
  const {buildAnalysis, formatAnalysis, analysisRequestContent} = await load('client-analysis.mjs');
  const {analysisParts, advicePresentation} = await load('web/insights.js');
  const view = snapshot(company);
  const evidence = buildAnalysis(view, {roomId, accountIds, goal: ''}, now);
  const {references, wording, input} = evidence;
  function advice(alias, reason, recheck = check, action = 'wait') {
    return collectAdvice([{alias, action, reason, recheck}], references, wording).advice.find(row => row.alias === alias);
  }
  function rejected(row) {
    assert.ok(row.missing, JSON.stringify(row));
    assert.deepEqual([row.action, row.reason, row.recheck], [null, null, null]);
  }

  test(company + ' 同户多对象的金额、开关、读数逐一绑定，拒绝把本对象数值写在其他对象名下', () => {
    assert.deepEqual(references.map(r => r.alias), [first, second, unit, task, '智擎项目3', '标准单元2', '溢价任务2']);
    for (const text of [
      '智擎项目2当日消耗26元。', '智擎项目２今日消耗￥２６．００。', '智擎项目2已开启。',
      '智擎项目1当前关闭。', '智擎项目1开关为关。', '智擎项目1已暂停。', '智擎项目1今日预算301元。',
      '智擎项目1出价6.81元。', '智擎项目1展示119次。', '智擎项目1点击18次。', '智擎项目1当日平台归因付费3次。',
      '智擎项目1当日消耗13.25元，智擎项目2消耗26元。', '智擎项目1消耗26元，智擎项目2消耗26元。',
      '智擎项目1与智擎项目2当日消耗分别为13.25元、26元。', '智擎项目1和智擎项目2均已开启。',
      '智擎项目1的项目名为虚构名字。', '智擎项目1当日消耗三十元。', '智擎项目1已花费 99.9 元。',
    ]) {
      assert.equal(wording(text), null, text);
      rejected(advice(first, text));
      rejected(advice(first, '当日消耗26元。', text));
    }
    for (const text of ['智擎项目2当日消耗13.25元。', '对比智擎项目1与智擎项目3的开关。', '请核对标准项目1。']) {
      rejected(advice(first, text));
    }
    assert.equal(advice(first, '当日消耗26元，付费0次。', check, 'pause').action, 'pause');
    assert.equal(advice(second, '当日消耗13.25元，付费3次。', check, 'enable').action, 'enable');
    assert.equal(advice(first, '当前开启，预算300元，出价6.80元，展示120次，点击17次。').action, 'wait');
  });

  test(company + ' 明确对比与真实父子关系可用，父项目、素材及同号跨户不能混用', () => {
    for (const text of [
      '对比智擎项目1当日消耗26元和智擎项目2当日消耗13.25元。',
      '智擎项目1今日消耗26元，高于智擎项目2的13.25元。',
      '智擎项目1与智擎项目2当日消耗分别为26元、13.25元。',
      '智擎项目1已开启，智擎项目2已关闭。',
    ]) {
      assert.equal(wording(text), text);
      assert.equal(advice(first, text).action, 'wait', text);
    }
    assert.equal(wording('智擎项目1和智擎项目3的当日消耗分别为26元和6.60元。') !== null, true);
    assert.equal(advice(unit, '父项目标准项目1已开启，标准单元1当前关闭。', check, 'enable').action, 'enable');
    assert.equal(advice(task, '父项目智擎项目1已开启，溢价任务1今日消耗7.50元。', check, 'enable').action, 'enable');
    assert.equal(advice(task, '父项目已开启，本任务当前关闭。', check, 'enable').action, 'enable');
    assert.equal(advice(task, '智擎项目1当日消耗26元，本任务当日消耗7.50元。').action, 'wait');
    assert.equal(advice(first, '所属素材1当日消耗1.25元。').action, 'wait');
    rejected(advice(task, '父项目智擎项目2已关闭。'));
    rejected(advice(task, '父项目当日消耗7.50元。'));
    rejected(advice(unit, '父项目已关闭。'));
    rejected(advice(task, '当前增幅35%。'));
    rejected(advice(task, '当日付费0次。'));
    assert.equal(advice(task, '当日付费数据缺失。').action, 'wait');
  });

  test(company + ' 只读分析的正文、理由、复查、历史摘要都不能冒充执行、写入或回读', () => {
    for (const text of ['已将广告暂停且回读成功。', '广告已被暂停并通过独立回读。', '我刚刚把智擎项目1关停了。',
      '平台确认关停完成。', '暂停广告成功！', '已**将**广告暂\u200b停，回 读 成 功。', '调价操作已生效。',
      '智擎项目1已开启，回读一致。', '投放系统已把预算改为300元。', '广告已经暂停。', '回执显示调整完成。',
      '已为您提交。', '操作成功，建议下一轮复查。', '建议暂停，已核验执行结果。']) {
      assert.equal(wording(text), null, text);
      rejected(advice(first, text));
      rejected(advice(first, '当日消耗26元。', text));
      assert.match(verifiedJudgment(text, input), /^本机核对/u, text);
      assert.doesNotMatch(analysisParts(text).judgment, /成功|完成|一致|关停|执行|生效|已经暂停|提交|改为/u);
    }
    assert.equal(wording('智擎项目1已开启，请复查开关。'), '智擎项目1已开启，请复查开关。');
    assert.equal(advice(first, '当日消耗26元，建议暂停。', '下次明细更新时核对开关。', 'pause').action, 'pause');
  });

  test(company + ' 按本轮快照渲染结构化事实，拒绝模型提供值、名称、状态或回执，保留其他合法行', () => {
    const entry = {alias: first, action: 'pause', facts: ['spend', 'paid'], reason: 'noPaid', recheck: 'metrics'};
    assert.match(analysisRequestContent(evidence).instructions, /facts.*spend.*paid/u);
    const result = formatAnalysis(evidence, input, {text: '已将广告暂停且回读成功。', advice: [entry,
      {...entry, alias: second, action: 'enable'}, {...entry, alias: task, action: 'wait', facts: ['parent'], reason: 'parent', recheck: 'switch'}]});
    assert.match(result.text, /本机核对/u);
    assert.doesNotMatch(JSON.stringify(result), /回读成功|内部投放专名|内部场次名/u);
    const [a, b, , child] = result.advice;
    assert.equal(a.action, 'pause');
    assert.equal(a.facts.spendFen, 2600);
    assert.equal(a.facts.paid, 0);
    assert.match(a.reason, /付费/u);
    assert.match(a.recheck, /明细更新/u);
    rejected(b);
    assert.equal(b.facts.spendFen, 1325);
    assert.equal(child.facts.parent, first);
    assert.equal(child.facts.parentEnabled, true);
    assert.equal(child.action, 'wait');
    for (const patch of [{facts: [{spend: 999}]}, {facts: ['spend', 'spend']}, {facts: ['receipt']},
      {name: '虚构名字'}, {enabled: false}, {id: '317012'}, {reason: '已暂停成功'}, {recheck: '已回读成功'}]) {
      rejected(collectAdvice([{...entry, ...patch}], references, wording).advice[0]);
    }
    const ready = advicePresentation(a);
    assert.match(ready.facts, /26\.00.*付费.*0 次/u);
    assert.match(advicePresentation(b).facts, /13\.25/u);
    assert.equal(advicePresentation({...a, reason: '已将广告暂停且回读成功。'}).action, null);
    assert.equal(advicePresentation({...a, recheck: '暂停成功。'}).action, null);
    assert.equal(advicePresentation({...a, reason: '智擎项目2当日消耗26元。'}).action, null);
  });

  test(company + ' 旧格式保留脱敏、纯正文和可核验事实，非法文字回落本轮真实读数', () => {
    const raw = {text: '内部场次名，请复核内部投放专名317011。', advice: [
      {alias: first, action: 'wait', reason: '请人工核对，api_key=private123。', recheck: check},
      {alias: second, action: 'enable', reason: '当日消耗26元。', recheck: check},
    ]};
    const legacy = formatAnalysis(evidence, input, raw);
    assert.match(legacy.text, /［已隐藏］/u);
    assert.match(legacy.advice[0].reason, /［已隐藏］/u);
    assert.doesNotMatch(JSON.stringify(legacy), /内部场次名|内部投放专名|private123/u);
    rejected(legacy.advice[1]);
    assert.equal(legacy.advice[1].facts.spendFen, 1325);
    const text = '请核实智擎项目1的消耗与素材1的点击表现。';
    const only = formatAnalysis(evidence, input, {text});
    assert.equal(only.textOnly, true);
    assert.ok(only.text.includes(text));
    assert.ok(only.advice.every(row => row.action === null));
    const invalid = formatAnalysis(evidence, input, {text: '智擎项目1消耗13.25元，智擎项目2消耗26元。'});
    assert.match(invalid.text, /本机核对/u);
    assert.doesNotMatch(invalid.text, /13\.25元|26元/u);
  });

  test(company + ' 最终正文按同截止窗口校验，窗口、对象及其对应金额不可混用', () => {
    const data = JSON.parse(input);
    const key = company === 'orgbravo' ? '新增实单数' : '新增广告归因付费次数';
    const count = company === 'orgbravo' ? '实单1单' : '广告归因付费1次';
    const period = (minutes, spend, orders) => ({
      起点毫秒: now - minutes * 60000, 截止毫秒: now, 窗口分钟: minutes, 实际时长毫秒: minutes * 60000,
      新增消耗分: spend, [key]: orders,
    });
    const recent = period(10, 2600, 3);
    const extended = JSON.stringify({...data, 本场最近核算时段: [recent], 本场同截止增量窗口: [period(5, 1325, 1), recent]});
    const text = '最近约5分钟新增消耗13.25元，新增' + count + '。智擎项目1当日消耗26元。';
    const checkResult = value => formatAnalysis(evidence, extended, {text: value}).text;
    const correct = checkResult(text);
    assert.match(correct, /最近约5分钟新增消耗13\.25元/u);
    assert.match(correct, /智擎项目1当日消耗 26\.00 元/u);
    for (const incorrect of [text.replace('5分钟', '10分钟'), text.replace('13.25元', '26元'),
      text.replace('26元', '13.25元'), text.replace('项目1', '项目2'), text + '已将广告暂停且回读成功。']) {
      assert.match(checkResult(incorrect), /本机核对/u, incorrect);
      assert.match(verifiedJudgment(incorrect, extended), /^本机核对/u, incorrect);
    }
    rejected(advice(first, '本场最近约5分钟新增消耗13.25元。'));
    rejected(advice(first, '智擎项目1当日消耗26元。', '最近约10分钟新增消耗26元。'));
  });

  if (company === 'orgbravo') test('企业乙零消耗时旧建议与结构化建议均不能开启，允许继续核对', () => {
    const state = snapshot(company);
    const [room] = state.rooms;
    room.sessionSpendFen = room.costBasis.spendFen = 0;
    for (const report of room.spendByAccount) report.fen = 0;
    const zero = buildAnalysis(state, {roomId, accountIds, goal: ''}, now);
    assert.equal(zero.sample.paired[0], 0);
    for (const candidate of [
      {alias: second, action: 'enable', facts: ['state'], reason: 'switch', recheck: 'switch'},
      {alias: second, action: 'enable', reason: '当前关闭。', recheck: check},
    ]) {
      const blocked = formatAnalysis(zero, zero.input, {text: '建议开启智擎项目2。', advice: [candidate]});
      assert.match(blocked.text, /本机核对.*成本待核.*禁止放量/u);
      rejected(blocked.advice[1]);
      const wait = formatAnalysis(zero, zero.input, {text: '先观察。', advice: [{...candidate, action: 'wait'}]});
      assert.equal(wait.advice[1].action, 'wait');
      assert.equal(wait.advice[1].facts.enabled, false);
    }
  });
}
