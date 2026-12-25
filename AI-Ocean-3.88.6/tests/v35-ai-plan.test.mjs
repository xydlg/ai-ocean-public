import assert from 'node:assert/strict';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const at = Date.parse('2026-12-18T11:00:00+08:00');
const awemeId = 'local_room_35', accountIds = ['351', '352'];
const grant = {action: 'start', model: 'local', roomId: '350', accountIds, targetCostFen: 1000, targetOrders: 10};
const card = {accountId: accountIds[1], edition: 'marketing', awemeId, templateId: 'local_35', fingerprint: 'fe'.repeat(32),
  budgetFen: 20000, bidFen: 1300, expiresAt: at + 60000};
const reply = value => ({text: JSON.stringify(value)});

function paidEvidence(room, paid) {
  room.adEligible = true;
  room.adSamples = room.spendByAccount.map(row => ({...row, paid}));
  room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'account', ordersEnabled: false}, at);
  room.adAttribution = room.orderAnalysis.adAttribution;
  delete room.adSamples;
}

function snapshot(company, detailRows) {
  const spendByAccount = accountIds.map(accountId => ({accountId, fen: 900, at}));
  const room = {roomId: grant.roomId, accountIds, anchorId: '359', awemeId, status: 'LIVING', startedAt: at - 300000,
    observedAt: at, endedAt: null, partial: false, spendByAccount};
  const ordersEnabled = company === 'orgbravo';
  if (ordersEnabled) {
    Object.assign(room, {orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
        sessionSpendFen: 1800, orderCount: 2, ordersAt: at,
      costBasis: {firstAt: at, through: at, spendFen: 1800, unmatchedSpendFen: 0, orderCount: 2}});
  } else paidEvidence(room, 1);
  const accounts = accountIds.toReversed().map(accountId => {
    const projectId = '3101';
    const ad = {awemeId, enabled: true, spendFen: 900, paid: 1, clicks: 7, shows: 20, budgetFen: 50000,
      budgetMode: 'BUDGET_MODE_DAY', bidFen: 2000, bidField: 'cpa_bid'};
    const detail = detailRows({partial: false, standard: [{...ad, projectId, id: projectId}],
      marketing: [{...ad, id: '3102', projectId: '3103', pricing: 'PRICING_OCPM', parentEnabled: true, enabled: accountId === accountIds[1]}],
      tasks: [{...ad, id: '3104', projectId, status: 'ADJUSTING', reasons: ['ENABLE'], budgetMode: 'BUDGET_MODE_SET',
        budgetFen: 10000, settingType: 'RATIO', rate: 20, cpaRateOnly: true, cpaBidRate: 20, deepBidRate: null,
        bidField: null, bidFen: 2400}], materials: []}, accountId, at);
    return {accountId, awemes: [{awemeId}], costFen: 900, costAt: at, stale: false, detail, detailAt: at,
      detailPartial: false, detailOmitted: false};
  });
  return {company, version: '2.0', asOf: at, controlAccountIds: accountIds, rooms: [room], accounts,
    health: {directoryReady: true, directoryAt: at, ordersEnabled, safetyEnabled: true}};
}

for (const company of ['orgbravo', 'orgalpha']) {
  const base = '../' + company + '/src/' + company + '/';
  const {roomPlan, InvalidRoomReply} = await import(base + 'room-plan.mjs');
  const {roomJudgment, selectedOperation} = await import(base + 'room-managed.mjs');
  const {managedDecision} = await import(base + 'managed-policy.mjs');
  const {detailRows} = await import(base + 'center-reports.mjs');
  const {operationPlan} = await import(base + 'operations-evidence.mjs');
  const build = () => snapshot(company, detailRows);

  test(company + ' 同一广告 ID 按全场序号区分两户，未授权放量时暂停和调价只生成一条对应授权', () => {
    const view = build(), plan = roomPlan(view, grant, at, [card]);
    const input = JSON.parse(plan.input);
    assert.deepEqual(input.广告户.map(row => row.当日广告.map(ad => ad.序号)), [[1, 2, 3], [4, 5, 6]]);
    assert.equal(input.已授权模板[0].广告户序号, 2);
    assert.equal(input.已授权模板[0].发布时开启, false);
    assert.equal(plan.decide(reply({action: 'hold'})), null);
    assert.equal(plan.decide(reply({action: 'create', index: 1})).template, card);
    assert.equal(input.允许放量, false);
    assert.throws(() => plan.decide(reply({action: 'enable', index: 2})), InvalidRoomReply);
    for (const out of [{action: 'adjust', index: 3, rate: 25}, {action: 'bid', index: 4, bidFen: 2001}]) {
      assert.match(roomJudgment(plan, reply(out)).skipped, /本轮未提交/u);
    }
    for (const [text, accountId, edition, id, change] of [
      ['{"action":"pause","index":1.0}', '351', 'standard', '3101', {enabled: false}],
      ['{"action":"pause","index":4}', '352', 'standard', '3101', {enabled: false}],
      ['{"action":"adjust","index":3,"rate":15}', '351', 'task', '3104', {rate: 15}],
      ['{"action":"budget","index":5,"budgetFen":30000}', '352', 'marketing', '3102', {budgetFen: 30000}],
      ['{"action":"bid","index":4,"bidFen":19990e-1}', '352', 'standard', '3101', {bidFen: 1999}],
    ]) {
      const {choice} = roomJudgment(plan, {text});
      const target = {roomId: grant.roomId, accountId, edition, id, ...change};
      assert.deepEqual(choice.target, target);
      const {exact, before, result} = selectedOperation({...grant, leaseId: '3509'}, {view, at}, choice);
      assert.equal(exact.maxActions, 1);
      assert.deepEqual(exact.targets, [choice.entry]);
      assert.deepEqual(managedDecision(result, exact, before, before).target, target);
      assert.equal(operationPlan(view, target, 'managed', at).layers.length, 1);
    }
  });

  test(company + ' 尾数被浮点舍入的索引、金额和调幅不能生成指令，拒绝重复字段和附加目标', () => {
    const plan = roomPlan(build(), grant, at, [card]);
    for (const text of [
      '{"action":"pause","index":1.00000000000000001}',
      '{"action":"create","index":0.9999999999999999999}',
      '{"action":"adjust","index":3,"rate":25.000000000000000001}',
      '{"action":"budget","index":1,"budgetFen":50000.999999999999999999}',
      '{"action":"bid","index":4,"bidFen":199900000000000000001e-17}',
      '{"action":"bid","index":4,"bidFen":1e999}',
      '{"action":"pause","index":1,"\\u0069ndex":4}',
      '{"action":"hold","action":"create","index":1}',
      '{"action":"pause","index":4,"accountId":"351"}',
      '{"action":"bid","index":4,"bidFen":"1000"}',
      '{"action":"create","index":1,"enabled":true}',
    ]) assert.throws(() => roomJudgment(plan, {text}), InvalidRoomReply, text);
  });

  test(company + ' 未授权动作与超限数值分开处理，仍可下调至合法边界', () => {
    const plan = roomPlan(build(), {...grant, targetOrders: 2}, at, [card]);
    assert.deepEqual(JSON.parse(plan.input).广告户[0].当日广告[2].允许操作, ['pause', 'adjust']);
    for (const choice of [{action: 'budget', index: 3, budgetFen: 10100}, {action: 'create', index: 1},
      {action: 'enable', index: 2}, {action: 'bid', index: 3, bidFen: 1000}]) {
      assert.throws(() => roomJudgment(plan, reply(choice)), InvalidRoomReply);
    }
    for (const choice of [{action: 'bid', index: 4, bidFen: 2001}, {action: 'bid', index: 4, bidFen: 20.5},
      {action: 'budget', index: 5, budgetFen: 29999}, {action: 'budget', index: 5, budgetFen: 40001},
      {action: 'budget', index: 1, budgetFen: 900}, {action: 'adjust', index: 6, rate: 21}]) {
      assert.match(roomJudgment(plan, reply(choice)).skipped, /本轮未提交/u);
    }
    assert.equal(plan.decide(reply({action: 'budget', index: 1, budgetFen: 901})).target.budgetFen, 901);
    assert.equal(plan.decide(reply({action: 'bid', index: 4, bidFen: 1})).target.bidFen, 1);
  });

  test(company + ' 预算缺失或不限额均禁止自动开启，试投须核对在投任务', () => {
    const view = build(), {standard, marketing, tasks} = view.accounts[1].detail;
    const before = roomPlan(view, grant, at, []);
    marketing[0].budgetFen = null;
    assert.throws(() => before.decide(reply({action: 'enable', index: 2})), {status: 409});
    Object.assign(tasks[0], {status: 'UNADJUSTED', reasons: ['PROJECT_PAUSED']});
    const plan = roomPlan(view, grant, at, []);
    const rows = JSON.parse(plan.input).广告户[0].当日广告;
    assert.deepEqual(rows[1].允许操作, []);
    assert.deepEqual(rows[2].允许操作, []);
    assert.throws(() => plan.decide(reply({action: 'enable', index: 2})), InvalidRoomReply);
    assert.throws(() => plan.decide(reply({action: 'pause', index: 3})), InvalidRoomReply);
    assert.equal(plan.decide(reply({action: 'pause', index: 1})).target.id, standard[0].id);
    marketing[0].budgetMode = 'BUDGET_MODE_INFINITE';
    const unlimited = roomPlan(view, grant, at, []);
    assert.throws(() => unlimited.decide(reply({action: 'enable', index: 2})), InvalidRoomReply);
    const trial = {roomId: grant.roomId, accountId: accountIds[0], edition: 'standard', id: standard[0].id, enabled: true};
    assert.throws(() => operationPlan(view, {...trial, edition: 'marketing', id: marketing[0].id}, 'trial', at));
    standard[0].enabled = false;
    Object.assign(tasks[0], {enabled: false, reasons: ['ENABLE']});
    const conflict = roomPlan(view, grant, at, []);
    assert.throws(() => conflict.decide(reply({action: 'enable', index: 1})), InvalidRoomReply);
    assert.throws(() => operationPlan(view, trial, 'trial', at));
    tasks[0].reasons = ['DISABLE'];
    const stopped = roomPlan(view, grant, at, []);
    assert.throws(() => stopped.decide(reply({action: 'enable', index: 1})), InvalidRoomReply);
    assert.deepEqual(operationPlan(view, trial, 'trial', at).layers, ['project']);
  });

  test(company + ' 同一父项目开关冲突时只读，另一户的同号项目不受影响，达标后不能沿用模板', () => {
    const view = build(), {marketing} = view.accounts[1].detail;
    marketing.push({...marketing[0], id: '3105', enabled: true, parentEnabled: false});
    const plan = roomPlan(view, grant, at, [card]);
    const units = JSON.parse(plan.input).广告户[0].当日广告.slice(1, 3);
    assert.deepEqual(units.map(row => row.允许操作), [[], []]);
    assert.throws(() => plan.decide(reply({action: 'enable', index: 2})), InvalidRoomReply);
    assert.equal(plan.decide(reply({action: 'pause', index: 6})).target.accountId, '352');
    const [room] = view.rooms;
    if (company === 'orgbravo') room.orderCount = room.costBasis.orderCount = grant.targetOrders;
    else paidEvidence(room, 5);
    assert.equal(JSON.parse(roomPlan(view, grant, at, [card]).input).允许放量, false);
    assert.throws(() => plan.decide(reply({action: 'create', index: 1})), {status: 409});
  });

  test(company + ' 拒绝重复候选和变更后的父项目或授权模板', () => {
    const view = build(), mutable = {...card};
    const plan = roomPlan(view, grant, at, [mutable]);
    view.accounts[0].detail.marketing[0].projectId = '3109';
    mutable.accountId = accountIds[0];
    assert.throws(() => plan.decide(reply({action: 'pause', index: 5})), {status: 409});
    assert.throws(() => plan.decide(reply({action: 'create', index: 1})), {status: 409});
    const {tasks} = view.accounts[1].detail;
    tasks.push({...tasks[0]});
    const duplicates = roomPlan(view, grant, at, [card, {...card, fingerprint: 'ab'.repeat(32)}]);
    const data = JSON.parse(duplicates.input);
    assert.deepEqual(data.已授权模板, []);
    assert.equal(data.广告户[0].当日广告.length, 2);
    assert.deepEqual(data.广告户[0].当日广告[0].允许操作, []);
    assert.throws(() => duplicates.decide(reply({action: 'create', index: 1})), InvalidRoomReply);
    assert.throws(() => duplicates.decide(reply({action: 'pause', index: 1})), InvalidRoomReply);
    assert.equal(duplicates.decide(reply({action: 'pause', index: 3})).target.accountId, '352');
  });

  test(company + ' 大表保留共用金额区间及末户序号，出价上限逐分核验', () => {
    const view = build(), detail = view.accounts[1].detail;
    detail.standard = Array.from({length: 20000}, (_, i) => {
      const id = String(800000 + i);
      return {...detail.standard[0], id, projectId: id, spendFen: i};
    });
    detail.tasks = [];
    const plan = roomPlan(view, grant, at, [card]);
    assert.ok(plan.input.length <= 256 * 1024);
    const {广告户: [first, last]} = JSON.parse(plan.input);
    assert.deepEqual(first.分表说明[0].共同项.可调出价分, [[1, 1999]]);
    assert.deepEqual(first.当日广告[19999], [20000, 19999]);
    assert.equal(last.当日广告.at(-1)[0], 20004);
    const bid = bidFen => roomJudgment(plan, reply({action: 'bid', index: 20002, bidFen}));
    const ceiling = 2 ** 46 * 100;
    assert.ok(plan.instructions.includes(String(ceiling - 1)));
    assert.equal(bid(1999).choice.target.bidFen, 1999);
    const target = {roomId: grant.roomId, accountId: '352', edition: 'standard', id: '3101'};
    assert.throws(() => operationPlan(view, {...target, bidFen: ceiling - 1}, 'managed', at), /溢价任务/u);
    const independent = structuredClone(view);
    independent.accounts[0].detail.tasks = [];
    assert.equal(operationPlan(independent, {...target, bidFen: ceiling - 1}, 'managed', at).target.bidFen, ceiling - 1);
    assert.throws(() => operationPlan(independent, {...target, bidFen: ceiling}, 'managed', at));
    assert.match(bid(ceiling - 1).skipped, /本轮未提交/u);
    assert.match(bid(ceiling).skipped, /本轮未提交/u);
    assert.equal(plan.decide(reply({action: 'adjust', index: 20004, rate: 19})).target.accountId, '352');
    const count = company === 'orgbravo' ? 32 : 34;
    const templates = Array.from({length: count}, (_, i) => ({...card, templateId: 'local_35_' + i}));
    const full = roomPlan(view, grant, at, templates);
    const data = JSON.parse(full.input);
    assert.ok(full.input.length <= 256 * 1024);
    assert.equal(data.广告户[1].当日广告.at(-1)[0], 20004);
    assert.equal(data.已授权模板.length, count);
    assert.equal(full.decide(reply({action: 'create', index: count})).template, templates.at(-1));
    assert.throws(() => full.decide(reply({action: 'budget', index: 20000, budgetFen: 20000})), /写前核验读取容量不足/u);
    const extra = [{...card, templateId: 'more_1'}, {...card, templateId: 'more_2'}];
    assert.throws(() => roomPlan(view, grant, at, [...templates, ...extra]), /超出模型单次输入容量/u);
    detail.standard = detail.standard.slice(-800);
    const covered = roomPlan(view, grant, at, templates);
    assert.equal(covered.decide(reply({action: 'budget', index: 800, budgetFen: 20000})).target.id, '819999');
  });
}
