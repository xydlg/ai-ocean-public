import assert from 'node:assert/strict';
import test from 'node:test';
import {detailRows} from '../src/orgbravo/center-reports.mjs';
import {creationDirectory} from '../src/orgbravo/creation-client-policy.mjs';
import {inspectManaged, managedRequest} from '../src/orgbravo/managed-policy.mjs';
import {reviewManagedDecision} from '../src/orgbravo/managed.mjs';
import {managedObject, managedOptions, operationPlan, withinAdjustment} from '../src/orgbravo/operations-evidence.mjs';
import {checkLeaseRequest} from '../src/orgbravo/operations-leases.mjs';
import {roomGrowthAllowed, roomSample} from '../src/orgbravo/risk.mjs';
import {roomJudgment, selectedOperation} from '../src/orgbravo/room-managed.mjs';
import {roomPlan} from '../src/orgbravo/room-plan.mjs';

const at = Date.UTC(2026, 11, 11, 5);
const key = n => '911100000000000000' + n;
const roomId = key(1), anchorId = key(2), first = key(3), second = key(4), awemeId = 'ExampleAnchor888';
const grant = {action: 'start', roomId, accountIds: [first, second], model: 'local-test', targetCostFen: 2000, targetOrders: 50};
const growth = {mode: 'continuous', maxRoomSpendFen: 200000, maxAccountRiskFen: 200000,
  maxIncreaseFen: 20000, maxRoomIncreaseFen: 40000, maxAccountIncreaseFen: 30000,
  allowBid: true, allowRate: true, allowEnable: false, expiresAt: at + 900000,
  policyVersion: 'de'.repeat(32), settingsVersion: 'ed'.repeat(32)};
const reply = choice => ({text: JSON.stringify(choice)});

function account(accountId, n) {
  const ad = {name: '合成广告名称', awemeId, enabled: true, shows: 330, clicks: 40, spendFen: 5000, paid: 7,
    budgetMode: 'BUDGET_MODE_DAY', budgetFen: 50000, bidField: 'cpa_bid', bidFen: 2000};
  const projectId = key(n);
  const detail = detailRows({partial: false, materials: [],
    standard: [{...ad, id: projectId, projectId}, {...ad, id: key(n + 4), projectId: key(n + 4), awemeId: 'OtherHost', spendFen: 543210}],
    marketing: [{...ad, id: key(n + 1), projectId: key(n + 2), parentEnabled: true, enabled: accountId === second}],
    tasks: [{...ad, id: key(n + 3), projectId, awemeId: null, status: 'ADJUSTING', reasons: ['ENABLE'],
      budgetMode: 'BUDGET_MODE_SET', budgetFen: 20000, bidField: null, bidFen: 2400, settingType: 'RATIO',
      cpaRateOnly: true, cpaBidRate: 20, deepBidRate: null, rate: 20}],
  }, accountId, at);
  return {accountId, name: '合成户名', awemes: [{awemeId}, {awemeId: 'OtherHost'}], costAt: at, costFen: 553210,
    stale: false, detailAt: at, detailPartial: false, detailOmitted: false, detail};
}

function snapshot() {
  const room = {roomId, accountIds: [second, first], anchorId, awemeId, anchorName: '合成主播名',
    status: 'LIVING', startedAt: at - 600000, endedAt: null, observedAt: at - 2000, partial: false,
    orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
    sessionSpendFen: 5002, orderCount: 4, ordersAt: at - 1000,
    spendByAccount: [{accountId: second, fen: 3002, at: at - 2000}, {accountId: first, fen: 2000, at: at - 3000}],
    costBasis: {firstAt: at - 3000, through: at - 2000, orderCount: 3, spendFen: 5002, unmatchedSpendFen: 0}};
  return {company: 'orgbravo', version: '2.0', asOf: at, controlAccountIds: [first, second],
    health: {directoryReady: true, directoryAt: at, ordersEnabled: true, detailTruncated: false, safetyEnabled: true},
    accounts: [account(second, 20), account(first, 10)], rooms: [room]};
}

function template() {
  const row = {templateId: 'template_in_center', fingerprint: 'fd'.repeat(32), name: '合成模板名',
    budgetFen: 20000, bidFen: 1100, awemeId, expiresAt: at + 90000};
  const {templates} = creationDirectory({ok: true, templates: [row], rows: []}, {awemeId}, at);
  return {accountId: second, edition: 'marketing', ...templates[0]};
}

test('整场启动仅接受完整户集、模型与两项正整数目标，旧单户授权保持独立', () => {
  const request = managedRequest(grant);
  assert.deepEqual(request, grant);
  assert.notEqual(request.accountIds, grant.accountIds);
  for (const change of [{accountIds: []}, {accountIds: [first, first]}, {accountIds: [first, 3]}, {roomId: '01'},
    {model: ''}, {targetCostFen: 1.1}, {targetOrders: 0}, {targetOrders: Number.MAX_SAFE_INTEGER},
    {accountId: first}, {targets: []}, {maxActions: 1}, {durationMinutes: 2}, {roomLeaseId: key(6)}]) {
    assert.throws(() => managedRequest({...grant, ...change}), {status: 400});
  }
});

test('两户同场统一按核算时段计价，户内父子广告、模板采用无身份标识的序号', () => {
  const view = snapshot(), card = template();
  const plan = roomPlan(view, grant, at, [card]);
  const input = JSON.parse(plan.input);
  assert.equal(input.允许放量, false);
  assert.equal(roomGrowthAllowed(roomSample(view, roomId, null, at).state, grant), true);
  assert.equal(input.本场实单数, 4);
  assert.equal(input.核算实单数, 3);
  assert.equal(input.核算实单成本分, 1667);
  assert.equal(input.本场关联广告户数, 2);
  assert.deepEqual(input.广告户.map(row => row.本场消耗分), [2000, 3002]);
  assert.deepEqual(input.广告户.map(row => row.当日广告.map(ad => ad.序号)), [[1, 2, 3], [4, 5, 6]]);
  assert.deepEqual(input.广告户[1].当日广告[0].可调预算分, [[5001, 49999]]);
  assert.deepEqual(input.广告户[1].当日广告[0].可调出价分, [[1, 1999]]);
  assert.equal(input.广告户[1].当日广告[2].父项目序号, 4);
  assert.equal(input.广告户[1].当日广告[2].当日平台归因付费数, 7);
  assert.equal(input.已授权模板[0].广告户序号, 2);
  assert.equal(input.已授权模板[0].发布时开启, false);
  for (const hidden of [key(''), awemeId, 'OtherHost', '合成', '543210', '553210', card.templateId, card.fingerprint, grant.model]) {
    assert.ok(!(plan.input + plan.instructions).includes(hidden), hidden);
  }
  assert.equal(plan.decide(reply({action: 'hold'})), null);
  const selection = plan.decide(reply({action: 'create', index: 1}));
  assert.equal(selection.template, card);
  assert.deepEqual(selection, {action: 'create', index: 1, template: card});
});

test('模型在全场精确选择暂停对象、增幅、预算及出价，各自通过中心单次授权和原值复核', () => {
  const view = snapshot();
  const plan = roomPlan(view, grant, at, []);
  assert.throws(() => plan.decide(reply({action: 'enable', index: 2})), {status: 409});
  const opening = {roomId, accountId: first, edition: 'marketing', id: key(11), enabled: true};
  assert.deepEqual(operationPlan(view, opening, 'trial', at).layers, ['promotion']);
  const controls = [
    [{action: 'pause', index: 1}, first, 'standard', key(10), {enabled: false}, {enable: false, pause: true}],
    [{action: 'pause', index: 5}, second, 'marketing', key(21), {enabled: false}, {enable: false, pause: true}],
    [{action: 'adjust', index: 6, rate: 17}, second, 'task', key(23), {rate: 17}, {rateLimit: {from: 20, to: 17}}],
    [{action: 'budget', index: 4, budgetFen: 45001}, second, 'standard', key(20),
      {budgetFen: 45001}, {budgetLimit: {from: 50000, to: 45001}}],
    [{action: 'bid', index: 5, bidFen: 1659}, second, 'marketing', key(21), {bidFen: 1659}, {bidLimit: {from: 2000, to: 1659}}],
  ];
  for (const [choice, accountId, edition, id, change, fields] of controls) {
    const {action, index} = choice;
    const result = plan.decide(reply(choice));
    const target = {roomId, accountId, edition, id, ...change};
    assert.deepEqual(result, {action, index, target, entry: {edition, id, ...fields}});
    const {layers} = operationPlan(view, result.target, 'managed', at);
    assert.equal(layers.length, 1);
    const {exact, before, result: review} = selectedOperation({...grant, leaseId: key(6)}, {view, at}, result);
    const {durationMinutes, maxActions, roomLeaseId, targets} = exact;
    assert.deepEqual(targets, [result.entry]);
    assert.equal(roomLeaseId, key(6));
    checkLeaseRequest({action: 'claimManaged', roomId, accountId, roomLeaseId, leaseId: key(7), durationMinutes, maxActions, targets});
    const selected = structuredClone(view);
    Object.assign(selected.accounts.find(row => row.accountId !== accountId), {detailOmitted: true, detail: null});
    const current = inspectManaged(selected, exact, at, before.baseline);
    assert.deepEqual(reviewManagedDecision(review, exact, before, current), {decision: {offset: 0, target}, outdated: false});
  }
});

function roomAd(view, scope, index, layer) {
  const plan = roomPlan(view, scope, at, []);
  const ad = JSON.parse(plan.input).广告户[1].当日广告.find(row => row.序号 === index);
  assert.ok(ad);
  const decide = choice => plan.decide(reply({index, ...choice}));
  function verify(choice) {
    const selected = decide(choice);
    assert.deepEqual(operationPlan(view, selected.target, 'managed', at).layers, [layer]);
    const {exact} = selectedOperation({...scope, leaseId: key(6)}, {view, at}, selected);
    const {accountId, roomLeaseId, durationMinutes, maxActions, targets} = exact;
    checkLeaseRequest({action: 'claimManaged', roomId, accountId, roomLeaseId, leaseId: key(7), durationMinutes, maxActions, targets});
    return selected.entry;
  }
  const detail = view.accounts[0].detail;
  const edition = layer === 'task' ? 'task' : 'marketing';
  const [row] = layer === 'task' ? detail.tasks : detail.marketing;
  const {id} = row;
  const object = managedObject(detail, {edition, id, awemeId});
  const eligible = roomGrowthAllowed(roomSample(view, roomId, null, at).state, scope);
  const {options} = managedOptions(object, eligible);
  function approved(field, to) {
    const limit = {rate: 'rateLimit', bidFen: 'bidLimit', budgetFen: 'budgetLimit'}[field];
    const entry = {id, edition, [limit]: {from: row[field], to}};
    const target = {roomId, accountId: second, edition, id, [field]: to};
    const {exact, before, result} = selectedOperation({...managedRequest({...scope, growth}), leaseId: key(6)},
      {view, at}, {entry, target});
    assert.deepEqual(operationPlan(view, target, 'managed', at).layers, [layer]);
    assert.deepEqual(reviewManagedDecision(result, exact, before, before).decision.target, target);
    const {accountId, roomLeaseId, durationMinutes, maxActions, targets} = exact;
    checkLeaseRequest({action: 'claimManaged', roomId, accountId, roomLeaseId, leaseId: key(7), durationMinutes, maxActions, targets});
    return entry[limit];
  }
  return {ad, decide, verify, options, approved};
}

function roomTask(view, scope) {
  return roomAd(view, scope, 6, 'task');
}

function marketingUnit(pricing, spendFen, scope) {
  const view = snapshot(), account = view.accounts[0];
  const [unit] = account.detail.marketing;
  account.detail = detailRows({...account.detail, marketing: [{...unit, pricing, spendFen}]}, second, at);
  assert.equal(account.detail.marketing[0].pricing, pricing);
  return roomAd(view, scope, 5, 'promotion');
}

test('营销单元预算增减至少 100 元，允许非整百金额，仅 OCPM 适用 300 元下限', () => {
  for (const [pricing, minimum] of [['PRICING_OCPM', 30000], ['PRICING_OCPC', 20000]]) {
    const {ad, decide, verify, options, approved} = marketingUnit(pricing, 12001, grant);
    assert.ok(ad.允许操作.includes('budget'));
    assert.deepEqual(ad.可调预算分, [[minimum, 40000]]);
    assert.deepEqual(options.budgetFen, [[minimum, 40000], [60000, null]]);
    for (const budgetFen of [60000, 62109]) {
      assert.throws(() => decide({action: 'budget', budgetFen}), {status: 409});
      assert.deepEqual(approved('budgetFen', budgetFen), {from: 50000, to: budgetFen});
    }
    for (const budgetFen of [minimum, 37891, 40000]) {
      assert.deepEqual(verify({action: 'budget', budgetFen}).budgetLimit, {from: 50000, to: budgetFen});
    }
    for (const budgetFen of [minimum - 1, 40001, 50000, 59999]) {
      assert.equal(withinAdjustment(options, 'budgetFen', budgetFen), false);
      assert.throws(() => decide({action: 'budget', budgetFen}), {status: 409});
    }
  }
  const conflict = marketingUnit(null, 12001, grant);
  assert.ok(!conflict.ad.允许操作.includes('budget'));
  assert.deepEqual(conflict.ad.可调预算分 ?? [], []);
  assert.throws(() => conflict.decide({action: 'budget', budgetFen: 37891}), {status: 409});
  assert.equal(conflict.verify({action: 'pause'}).pause, true);
});

test('营销单元按当日消耗的 105% 向上取整到百元，禁放量且无可降金额时保留暂停和降价', () => {
  const reducing = {...grant, targetOrders: 4};
  const edge = marketingUnit('PRICING_OCPC', 38095, reducing);
  assert.deepEqual(edge.ad.可调预算分, [[40000, 40000]]);
  assert.deepEqual(edge.verify({action: 'budget', budgetFen: 40000}).budgetLimit, {from: 50000, to: 40000});
  assert.throws(() => edge.decide({action: 'budget', budgetFen: 39999}), {status: 409});
  const {ad, decide, verify} = marketingUnit('PRICING_OCPC', 38096, reducing);
  assert.deepEqual(ad.允许操作, ['pause', 'bid']);
  assert.deepEqual(ad.可调预算分 ?? [], []);
  assert.equal(verify({action: 'pause'}).pause, true);
  assert.deepEqual(verify({action: 'bid', bidFen: 1951}).bidLimit, {from: 2000, to: 1951});
  for (const budgetFen of [40000, 60000]) assert.throws(() => decide({action: 'budget', budgetFen}), {status: 409});
  const growing = marketingUnit('PRICING_OCPC', 38096, grant);
  assert.deepEqual(growing.ad.可调预算分 ?? [], []);
  assert.deepEqual(growing.options.budgetFen, [[60000, null]]);
  assert.deepEqual(growing.approved('budgetFen', 60713), {from: 50000, to: 60713});
});

test('父项目基价 1245 分、当前增幅 20% 时无整分调幅目标，仍可暂停或调整任务预算', () => {
  const view = snapshot(), {standard, tasks} = view.accounts[0].detail;
  standard[0].bidFen = 1245;
  tasks[0].bidFen = 1494;
  const {ad, decide, verify} = roomTask(view, grant);
  for (let rate = 15; rate <= 25; rate++) assert.throws(() => decide({action: 'adjust', rate}), {status: 409});
  assert.equal(verify({action: 'pause'}).pause, true);
  assert.deepEqual(verify({action: 'budget', budgetFen: 17351}).budgetLimit, {from: 20000, to: 17351});
  assert.deepEqual(ad.允许操作, ['pause', 'budget']);
  assert.deepEqual(ad.可选增幅百分比 ?? [], []);
  assert.deepEqual(ad.可调预算分, [[10000, 19999]]);
  assert.deepEqual(roomTask(view, grant).options.budgetFen, [[10000, 19999], [20001, 50000]]);
});

test('调幅按父项目基价及任务预算筛选整分目标，允许放量时支持两个方向，禁止放量时仅可下调', () => {
  const reducing = {...grant, targetOrders: 4};
  for (const [parentBid, taskBid, from, scope, rates, budgetFen] of [
    [1240, 1488, 20, grant, [15, 25]],
    [1240, 1488, 20, reducing, [15]],
    [1028, 1234, 20, grant, [25]],
    [1028, 1234, 20, reducing, []],
    [2000, 2400, 20, grant, [15, 16, 17, 18, 19, 21, 22, 23, 24, 25]],
    [2000, 2100, 5, grant, [6, 7, 8, 9, 10]],
    [2000, 3000, 50, grant, [45, 46, 47, 48, 49]],
    [10000, 12000, 20, grant, [15, 16, 17, 18, 19, 21], 12100],
  ]) {
    const view = snapshot(), {standard, tasks} = view.accounts[0].detail;
    standard[0].bidFen = parentBid;
    Object.assign(tasks[0], {bidFen: taskBid, rate: from, cpaBidRate: from});
    if (budgetFen !== undefined) tasks[0].budgetFen = budgetFen;
    const {ad, decide, verify, approved, options} = roomTask(view, scope);
    const lower = rates.filter(value => value < from);
    assert.equal(ad.允许操作.includes('adjust'), lower.length > 0);
    assert.deepEqual(ad.可选增幅百分比 ?? [], lower);
    assert.deepEqual(options.rate ?? [], rates);
    for (let rate = from - 6; rate <= from + 6; rate++) {
      const change = {action: 'adjust', rate};
      assert.equal(withinAdjustment(options, 'rate', rate), rates.includes(rate));
      if (rates.includes(rate) && rate > from) assert.deepEqual(approved('rate', rate), {from, to: rate});
      if (lower.includes(rate)) assert.deepEqual(verify(change).rateLimit, {from, to: rate});
      else assert.throws(() => decide(change), {status: 409});
    }
  }
});

test('任务预算为 100 元且禁止放量时不提供预算调整，暂停和可执行的下调增幅保留', () => {
  const view = snapshot();
  view.accounts[0].detail.tasks[0].budgetFen = 10000;
  const {ad, decide, verify} = roomTask(view, {...grant, targetOrders: 4});
  for (const budgetFen of [9999, 10000, 10001]) assert.throws(() => decide({action: 'budget', budgetFen}), {status: 409});
  assert.equal(verify({action: 'pause'}).pause, true);
  assert.deepEqual(verify({action: 'adjust', rate: 19}).rateLimit, {from: 20, to: 19});
  assert.deepEqual(ad.允许操作, ['pause', 'adjust']);
  assert.deepEqual(ad.可调预算分 ?? [], []);
});

test('任务上调须有整场额度与有限父预算，存在一分空间也可精准核对', () => {
  for (const [budgetMode, ceiling, allowed, rejected] of [
    ['BUDGET_MODE_DAY', 10000, [], [9999, 10000, 10001]],
    ['BUDGET_MODE_TOTAL', 10001, [10001], [9999, 10000, 10002]],
    ['BUDGET_MODE_INFINITE', null, [10001, 17468, 99999900], [9999, 10000, 99999901]],
  ]) {
    const view = snapshot(), {standard, tasks} = view.accounts[0].detail;
    Object.assign(standard[0], {budgetMode, budgetFen: ceiling});
    tasks[0].budgetFen = 10000;
    const {ad, decide, approved, options} = roomTask(view, grant);
    assert.equal(ad.允许操作.includes('budget'), false, budgetMode);
    assert.deepEqual(ad.可调预算分 ?? [], []);
    assert.deepEqual(options.budgetFen ?? [], ceiling && allowed.length ? [[10001, allowed.at(-1)]] : []);
    for (const budgetFen of allowed) {
      assert.throws(() => decide({action: 'budget', budgetFen}), {status: 409});
      if (ceiling) assert.deepEqual(approved('budgetFen', budgetFen), {from: 10000, to: budgetFen});
      else assert.throws(() => approved('budgetFen', budgetFen), {status: 409});
    }
    for (const budgetFen of rejected) assert.throws(() => decide({action: 'budget', budgetFen}), {status: 409});
  }
});

const fixedPrice = {settingType: 'ABSOLUTE', rate: null, cpaBidRate: null, cpaRateOnly: false, bidField: 'cpa_bid'};

test('固定价任务的预算不能低于出价或降至当日消耗，出价仍可按分下调', () => {
  for (const [bidFen, spendFen, minimum] of [[12345, 5000, 12345], [2300, 12345, 12346]]) {
    const view = snapshot(), {standard, tasks} = view.accounts[0].detail;
    standard[0].spendFen = spendFen;
    Object.assign(tasks[0], fixedPrice, {bidFen, spendFen, budgetFen: minimum});
    const growing = roomTask(view, grant);
    const ranges = [[1, bidFen - 1]];
    if (bidFen < minimum) ranges.push([bidFen + 1, minimum]);
    assert.deepEqual(growing.ad.可调出价分, [[1, bidFen - 1]]);
    assert.deepEqual(growing.options.bidFen, ranges);
    assert.throws(() => growing.decide({action: 'bid', bidFen: minimum + 1}), {status: 409});
    if (bidFen < minimum) assert.deepEqual(growing.approved('bidFen', minimum), {from: bidFen, to: minimum});
    const scope = {...grant, targetOrders: 4};
    const {ad, decide, verify} = roomTask(view, scope);
    assert.deepEqual(ad.允许操作, ['pause', 'bid']);
    assert.deepEqual(ad.可调出价分, [[1, bidFen - 1]]);
    assert.deepEqual(ad.可调预算分 ?? [], []);
    assert.deepEqual(verify({action: 'bid', bidFen: bidFen - 1}).bidLimit, {from: bidFen, to: bidFen - 1});
    assert.throws(() => decide({action: 'budget', budgetFen: minimum - 1}), {status: 409});
    tasks[0].budgetFen++;
    const next = roomTask(view, scope);
    assert.deepEqual(next.ad.可调预算分, [[minimum, minimum]]);
    assert.deepEqual(next.verify({action: 'budget', budgetFen: minimum}).budgetLimit, {from: minimum + 1, to: minimum});
  }
});

test('不限预算的固定价任务出价为一分时也不可上调，混有比例字段时禁止调整金额', () => {
  const view = snapshot(), task = view.accounts[0].detail.tasks[0];
  Object.assign(task, fixedPrice, {budgetMode: 'BUDGET_MODE_INFINITE', budgetFen: null, bidFen: 1});
  const growing = roomTask(view, grant);
  assert.deepEqual(growing.ad.允许操作, ['pause']);
  assert.deepEqual(growing.options.bidFen ?? [], []);
  assert.throws(() => growing.approved('bidFen', 1243), {status: 409});
  Object.assign(task, {budgetMode: 'BUDGET_MODE_SET', budgetFen: 20000});
  assert.deepEqual(roomTask(view, grant).approved('bidFen', 1243), {from: 1, to: 1243});
  Object.assign(task, {budgetMode: 'BUDGET_MODE_INFINITE', budgetFen: null});
  const reducing = roomTask(view, {...grant, targetOrders: 4});
  assert.deepEqual(reducing.ad.允许操作, ['pause']);
  assert.deepEqual(reducing.ad.可调出价分 ?? [], []);
  for (const bidFen of [0, 1, 2]) assert.throws(() => reducing.decide({action: 'bid', bidFen}), {status: 409});
  task.cpaBidRate = 20;
  const mixed = roomTask(view, grant);
  assert.throws(() => mixed.decide({action: 'bid', bidFen: 1243}), {status: 409});
  assert.deepEqual(mixed.ad.允许操作, ['pause']);
});

test('比例任务的父项目基价或出价模式与已采集任务不匹配时只允许暂停', () => {
  for (const change of [{bidFen: 2001}, {bidField: 'bid'}]) {
    const view = snapshot();
    Object.assign(view.accounts[0].detail.standard[0], change);
    const {ad, decide, verify} = roomTask(view, grant);
    assert.equal(verify({action: 'pause'}).pause, true);
    assert.throws(() => decide({action: 'adjust', rate: 21}), {status: 409});
    assert.throws(() => decide({action: 'budget', budgetFen: 15003}), {status: 409});
    assert.deepEqual(ad.允许操作, ['pause']);
  }
});

test('实单成本超出不足一分、零单、未配对消耗、单量或总消耗达标时，与中心一致仅能缩量', () => {
  for (const mode of ['cost', 'zero', 'unmatched', 'orders', 'spend']) {
    const view = snapshot(), room = view.rooms[0], scope = {...grant};
    if (mode === 'cost') scope.targetCostFen = 1667;
    if (mode === 'zero') room.costBasis.orderCount = room.orderCount = 0;
    if (mode === 'unmatched') Object.assign(room.costBasis, {through: at - 2500, spendFen: 4702, unmatchedSpendFen: 300});
    if (mode === 'orders') scope.targetOrders = 4;
    if (mode === 'spend') Object.assign(scope, {targetCostFen: 500, targetOrders: 10});
    const plan = roomPlan(view, scope, at, [template()]);
    const input = JSON.parse(plan.input);
    assert.equal(input.允许放量, false, mode);
    assert.equal(input.允许放量, roomGrowthAllowed(roomSample(view, roomId, null, at).state, scope));
    if (mode === 'zero') assert.equal(input.核算实单成本分, null);
    if (mode === 'cost') assert.equal(input.核算实单成本分, 1667);
    assert.deepEqual(input.已授权模板, []);
    for (const choice of [{action: 'enable', index: 2}, {action: 'adjust', index: 6, rate: 21},
      {action: 'budget', index: 5, budgetFen: 55000}, {action: 'bid', index: 1, bidFen: 2001}, {action: 'create', index: 1}]) {
      assert.throws(() => plan.decide(reply(choice)), {status: 409});
    }
    for (const choice of [{action: 'pause', index: 4}, {action: 'adjust', index: 6, rate: 17},
      {action: 'budget', index: 5, budgetFen: 25000}, {action: 'bid', index: 1, bidFen: 1751}]) {
      const result = plan.decide(reply(choice));
      assert.equal(result.action, choice.action);
      const exact = {roomId, accountId: result.target.accountId, targetCostFen: scope.targetCostFen,
        targetOrders: scope.targetOrders, targets: [result.entry]};
      inspectManaged(view, {...exact, roomLeaseId: key(6)}, at);
      if (mode === 'orders' || mode === 'spend') assert.throws(() => inspectManaged(view, exact, at), {status: 409});
    }
  }
});

test('逐户核实身份、完整消耗和明细，明确零消耗的无明细户保留在本场且不可操作', () => {
  for (const alter of [
    view => { view.rooms[0].costBasis = null; },
    view => { view.rooms[0].spendByAccount[0].fen++; },
    view => { view.accounts[0].detail = null; },
    view => { view.accounts[0].detailAt -= 120000; },
    view => { view.accounts[0].detail.accountId = first; },
    view => { view.accounts[0].awemes = []; },
    view => { view.accounts[0].detail.partial = true; },
    view => { view.accounts.push({...view.accounts[0]}); },
    view => { view.rooms[0].accountIds.pop(); },
    view => { view.rooms.push({...view.rooms[0], roomId: key(9)}); },
  ]) {
    const state = snapshot();
    alter(state);
    assert.throws(() => roomPlan(state, grant, at, []), {status: 409});
  }
  const view = snapshot();
  assert.throws(() => roomPlan(view, {...grant, accountIds: [first]}, at, []), {status: 409});
  assert.throws(() => roomPlan({...view, controlAccountIds: [first]}, grant, at, []), {status: 403});
  const [b, a] = view.rooms[0].spendByAccount;
  b.fen += a.fen;
  a.fen = 0;
  Object.assign(view.accounts[1], {detail: null, detailAt: null, costAt: null, costFen: null, stale: true});
  const plan = roomPlan(view, grant, at, []);
  const data = JSON.parse(plan.input);
  assert.equal(data.广告户[0].本场消耗分, 0);
  assert.equal(data.广告户[0].明细缺失, true);
  assert.equal(data.广告户[0].当日广告.length, 0);
  assert.equal(plan.decide(reply({action: 'pause', index: 1})).target.accountId, second);
  Object.assign(view.accounts[1], {costAt: at, costFen: 0});
  const zero = roomPlan(view, grant, at, []);
  assert.equal(JSON.parse(zero.input).广告户[0].明细缺失, true);
  assert.equal(zero.decide(reply({action: 'pause', index: 1})).target.accountId, second);
  for (const patch of [{costFen: 1}, {costAt: at - 120_000}, {costAt: at + 1}, {detailAt: at},
    {detailOmitted: true}, {detailPartial: true}]) {
    const invalid = structuredClone(view);
    Object.assign(invalid.accounts[1], patch);
    assert.throws(() => roomPlan(invalid, grant, at, []), {status: 409});
  }
});

test('拒绝跨户、跨主播、过期、重复或无效的模板和广告，不连带启用父项目或子任务', () => {
  const view = snapshot(), card = template(), detail = view.accounts[0].detail;
  const cards = [{...card, accountId: key(8)}, {...card, awemeId: 'OtherHost'}, {...card, expiresAt: at},
    {...card, fingerprint: 'invalid'}, {...card, roomId: key(9)}, card, {...card}];
  detail.standard[0].enabled = false;
  detail.marketing[0].accountId = first;
  detail.tasks[0].awemeId = 'OtherHost';
  view.accounts[1].detail.marketing[0].parentEnabled = false;
  const plan = roomPlan(view, grant, at, cards);
  const data = JSON.parse(plan.input);
  assert.deepEqual(data.已授权模板, []);
  assert.equal(data.广告户[1].当日广告.length, 1);
  assert.deepEqual(data.广告户[1].当日广告[0].允许操作, []);
  for (const choice of [{action: 'enable', index: 2}, {action: 'enable', index: 4}, {action: 'create', index: 1}]) {
    assert.throws(() => plan.decide(reply(choice)), {status: 409});
  }
});

test('模型输出须为唯一动作并严格核实对象、金额、步长、任务模式、预算和原值', () => {
  const view = snapshot(), plan = roomPlan(view, grant, at, [template()]);
  const invalid = [{action: 'hold', index: 1}, {action: 'pause', index: 1, accountId: second},
    {action: 'pause', index: 0}, {action: 'pause', index: '1'}, {action: 'pause', index: 9},
    {action: 'pause', index: 2}, {action: 'enable', index: 1}, {action: 'create', index: 1, enabled: true},
    {action: 'adjust', index: 1, rate: 18}, {action: 'adjust', index: 6, rate: 26}, {action: 'adjust', index: 3, rate: 20},
    {action: 'budget', index: 1, budgetFen: 5000}, {action: 'budget', index: 1, budgetFen: 50000},
    {action: 'budget', index: 3, budgetFen: 9999}, {action: 'budget', index: 6, budgetFen: 50001},
    {action: 'bid', index: 1, bidFen: 11.5}, {action: 'bid', index: 4, bidFen: -1}, {action: 'bid', index: 6, bidFen: 2401},
    {action: 'bid', index: 4, bidFen: 1200, budgetFen: 11111}];
  for (const value of [{}, {text: 'invalid'}, {text: '{"action":"pause","index":1,"index":4}'},
    {text: '{"action":"hold"}', advice: []}, ...invalid.map(reply)]) {
    assert.throws(() => plan.decide(value), {status: 409});
  }
  view.accounts[0].detail.standard[0].bidFen++;
  assert.throws(() => plan.decide(reply({action: 'bid', index: 4, bidFen: 3000})), {status: 409});
  assert.throws(() => plan.decide(reply({action: 'adjust', index: 6, rate: 22})), {status: 409});
});

test('整场只跳过超范围数值，下一轮仍能独立决定，错误对象、格式和未授权动作继续拒绝', () => {
  const view = snapshot();
  const plan = roomPlan(view, grant, at, []);
  for (const value of [{action: 'budget', index: 5, budgetFen: 59999}, {action: 'adjust', index: 6, rate: 30},
    {action: 'budget', index: 4, budgetFen: 5000}, {action: 'bid', index: 5, bidFen: 21.5}]) {
    const result = roomJudgment(plan, reply(value));
    assert.match(result.skipped, /本轮未提交.*下轮/u);
    assert.equal(result.choice, undefined);
  }
  assert.deepEqual(roomJudgment(plan, reply({action: 'hold'})), {choice: null});
  const next = roomPlan(view, grant, at, []);
  const {choice} = roomJudgment(next, reply({action: 'budget', index: 5, budgetFen: 39787}));
  assert.equal(choice.target.budgetFen, 39787);
  assert.deepEqual(selectedOperation({...grant, leaseId: key(6)}, {view, at}, choice).exact.targets, [choice.entry]);
  for (const bad of [{action: 'bid', index: 50, bidFen: 110}, {action: 'bid', index: 5, bidFen: '1000'},
    {action: 'budget', index: 2, budgetFen: 50000}, {action: 'bid', index: 6, bidFen: 1500}]) {
    assert.throws(() => roomJudgment(plan, reply(bad)), {status: 409});
  }
});

test('两万条同户广告保留逐行读数，写前容量不足时只阻止该户超限操作', () => {
  const view = snapshot(), detail = view.accounts[1].detail;
  const standard = Array.from({length: 20000}, (_, i) => {
    const id = String(9000000000000000000n + BigInt(i));
    return {...detail.standard[0], id, projectId: id, spendFen: i};
  });
  view.accounts[1].detail = detailRows({partial: false, standard, marketing: detail.marketing, tasks: [], materials: []}, first, at);
  const plan = roomPlan(view, grant, at, [template()]);
  assert.ok(plan.input.length <= 256 * 1024);
  const [a, b] = JSON.parse(plan.input).广告户;
  assert.equal(a.当日广告.length, 20001);
  assert.equal(a.分表说明[0].共同项.类型, '智擎项目');
  assert.deepEqual(a.分表说明[0].列, ['序号', '当日消耗分']);
  assert.deepEqual(a.当日广告.at(-2), [20000, 19999]);
  assert.equal(b.当日广告.at(-1)[0], 20004);
  assert.throws(() => plan.decide(reply({action: 'pause', index: 20000})), /写前核验读取容量不足/u);
  assert.throws(() => plan.decide(reply({action: 'enable', index: 20001})), {status: 409});
  const tail = plan.decide(reply({action: 'adjust', index: 20004, rate: 19}));
  assert.equal(tail.target.accountId, second);
  assert.equal(tail.target.id, key(23));
  const account = view.accounts[1];
  account.detail.standard = standard.slice(-801);
  assert.throws(() => roomPlan(view, grant, at, []).decide(reply({action: 'pause', index: 801})), /写前核验读取容量不足/u);
  account.detail.standard = standard.slice(-800);
  account.detail.marketing[0].enabled = true;
  const covered = roomPlan(view, grant, at, []);
  assert.equal(covered.decide(reply({action: 'pause', index: 800})).target.id, standard.at(-1).id);
  assert.equal(covered.decide(reply({action: 'pause', index: 801})).target.id, detail.marketing[0].id);
});

test('日报缺行但本场官方零消耗的首户仍列只读明细，另一户独立通过调价复核', () => {
  const view = snapshot(), [b, a] = view.rooms[0].spendByAccount;
  b.fen += a.fen;
  a.fen = 0;
  Object.assign(view.accounts[1], {costAt: null, costFen: null, costQueriedAt: at, stale: true});
  const card = template();
  const plan = roomPlan(view, grant, at, [{...card, accountId: first}, card]);
  const data = JSON.parse(plan.input);
  assert.equal(data.广告户[0].本场消耗分, 0);
  assert.equal(data.广告户[0].日报缺失, true);
  assert.equal(data.广告户[0].当日广告.length, 3);
  assert.equal(data.广告户[0].当日广告[0].当日消耗分, 5000);
  assert.ok(data.广告户[0].当日广告.every(ad => ad.允许操作.length === 0));
  assert.equal(data.已授权模板.length, 1);
  assert.equal(data.已授权模板[0].广告户序号, 2);
  assert.throws(() => plan.decide(reply({action: 'pause', index: 1})), {status: 409});
  assert.throws(() => plan.decide(reply({action: 'bid', index: 4, bidFen: 2100})), {status: 409});
  const choice = plan.decide(reply({action: 'bid', index: 4, bidFen: 1900}));
  assert.equal(choice.target.accountId, second);
  const {exact, before, result} = selectedOperation({...grant, leaseId: key(6)}, {view, at}, choice);
  Object.assign(view.accounts[1], {detail: null, detailOmitted: true});
  const current = inspectManaged(view, exact, at, before.baseline);
  assert.deepEqual(reviewManagedDecision(result, exact, before, current).decision.target, choice.target);
  a.fen++;
  b.fen--;
  assert.throws(() => roomPlan(view, grant, at, []), {status: 409});
});

test('所有户均无日报且本场明确零消耗时，只可维持，不能使用当日明细或模板发起操作', () => {
  const view = snapshot(), room = view.rooms[0];
  for (const row of view.accounts) Object.assign(row, {costAt: null, costFen: null, costQueriedAt: at, stale: true});
  for (const report of room.spendByAccount) report.fen = 0;
  room.sessionSpendFen = room.costBasis.spendFen = 0;
  const plan = roomPlan(view, grant, at, [template()]);
  const data = JSON.parse(plan.input);
  assert.equal(data.允许放量, false);
  assert.ok(data.广告户.every(row => row.日报缺失 && row.当日广告.length === 3));
  assert.deepEqual(data.已授权模板, []);
  assert.equal(plan.decide(reply({action: 'hold'})), null);
  assert.throws(() => plan.decide(reply({action: 'pause', index: 5})), {status: 409});
});

test('整场对比不受只读分析 12 户展示上限影响，末户可按真实对象和场次调控', () => {
  const view = snapshot(), room = view.rooms[0], accountIds = [...grant.accountIds];
  for (let i = 0; i < 12; i++) {
    const accountId = key(40 + i);
    view.accounts.push(account(accountId, 30 + 5 * i));
    view.controlAccountIds.push(accountId);
    room.accountIds.push(accountId);
    room.spendByAccount.push({accountId, fen: 0, at: room.observedAt});
    accountIds.push(accountId);
  }
  const plan = roomPlan(view, {...grant, accountIds}, at, []);
  const data = JSON.parse(plan.input);
  assert.equal(data.广告户.length, 14);
  const last = data.广告户.at(-1).当日广告.at(-1);
  const choice = plan.decide(reply({action: 'pause', index: last.序号}));
  assert.equal(choice.target.accountId, accountIds.at(-1));
  assert.equal(choice.target.id, view.accounts.at(-1).detail.tasks[0].id);
});

test('任务终止或预算已耗尽时不提供放量动作，固定价任务可单独调整出价', () => {
  const view = snapshot(), [b, a] = view.accounts;
  Object.assign(a.detail.tasks[0], {status: 'UNADJUSTED', enabled: false, reasons: ['DISABLE', 'ADJUST_TERMINATED']});
  Object.assign(a.detail.marketing[0], {budgetFen: 5000});
  Object.assign(b.detail.tasks[0], {settingType: 'ABSOLUTE', rate: null, cpaBidRate: null, cpaRateOnly: false, bidField: 'cpa_bid'});
  const plan = roomPlan(view, grant, at, []);
  const data = JSON.parse(plan.input);
  assert.deepEqual(data.广告户[0].当日广告[1].允许操作, []);
  assert.deepEqual(data.广告户[0].当日广告[2].允许操作, []);
  assert.deepEqual(data.广告户[1].当日广告[2].允许操作, ['pause', 'budget', 'bid']);
  assert.throws(() => plan.decide(reply({action: 'enable', index: 3})), {status: 409});
  assert.throws(() => plan.decide(reply({action: 'bid', index: 6, bidFen: 20001})), {status: 409});
  const result = plan.decide(reply({action: 'bid', index: 6, bidFen: 2379}));
  assert.deepEqual(result.entry.bidLimit, {from: 2400, to: 2379});
});
