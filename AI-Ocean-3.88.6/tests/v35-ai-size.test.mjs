import assert from 'node:assert/strict';
import test from 'node:test';

const at = Date.parse('2026-12-12T09:10:00+08:00');
const startedAt = at - 600_000, accountId = '70201', awemeId = 'ExampleLive01';
const grant = {roomId: '70101', accountIds: [accountId], targetCostFen: 1500, targetOrders: 60, model: 'local'};

function state(company, detail) {
  const room = {roomId: grant.roomId, anchorId: '70301', awemeId, startedAt, endedAt: null, observedAt: at,
    status: 'LIVING', partial: false, accountIds: grant.accountIds, spendByAccount: [{accountId, fen: 6000, at}]};
  const ordersEnabled = company === 'orgbravo';
  if (ordersEnabled) {
    Object.assign(room, {sessionSpendFen: 6000, orderCount: 5, ordersAt: at,
      costBasis: {firstAt: at, through: at, spendFen: 6000, orderCount: 5, unmatchedSpendFen: 0}});
  } else {
    Object.assign(room, {adEligible: true, orderAnalysis: {mode: 'ad', source: 'ad', scope: 'room', count: 5, spendFen: 6000,
      costFen: 1200, from: startedAt, through: at, reason: '本场归因付费', covered: 1, total: 1, targetCostFen: 1500, targetCount: 60}});
  }
  const account = {accountId, awemes: [{awemeId}], costAt: at, costFen: 48000, stale: false, detailAt: at,
    detailPartial: false, detailOmitted: false, detail};
  return {company, version: '2.0', asOf: at, controlAccountIds: grant.accountIds, accounts: [account], rooms: [room],
    health: {directoryReady: true, directoryAt: at, ordersEnabled, detailTruncated: false, safetyEnabled: true}};
}

for (const company of ['orgbravo', 'orgalpha']) {
  const {detailRows} = await import(`../${company}/src/${company}/center-reports.mjs`);
  const {roomPlan} = await import(`../${company}/src/${company}/room-plan.mjs`);
  const plan = standard => roomPlan(state(company, detailRows({standard, marketing: [], tasks: [], materials: [],
    partial: false}, accountId, at)), grant, at, []);

  test(company + ' 整场指令仅演示维持，复盘评估与实际选择分开核验', async () => {
    const {primaryInstructions, primaryResult} = await import(`../${company}/src/${company}/learning-model.mjs`);
    const id = '775000001';
    const room = plan([{id, projectId: id, awemeId, enabled: true, shows: 120, clicks: 10, paid: 1,
      spendFen: 800, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 40000, bidField: 'cpa_bid', bidFen: 1000}]);
    const hold = {text: JSON.stringify({action: 'hold'})};
    assert.equal(room.instructions.split('{"text":').length, 2);
    assert.ok(room.instructions.includes(JSON.stringify(hold)));
    assert.equal(room.decide(hold), null);
    const prompt = primaryInstructions(room.instructions, 'managed');
    assert.match(prompt, /assessment/u);
    assert.doesNotMatch(prompt, /唯一字段 text/u);
    const text = JSON.stringify({action: 'pause', index: 1});
    const evidence = {reason: 'risk', hold: null, chosen: null, review: 'next'};
    const checked = primaryResult({text, assessment: evidence}, 'managed', true);
    assert.ok(checked.assessment);
    assert.equal(room.decide(checked.result).target.id, id);
    assert.throws(() => primaryResult({text, assessment: {...evidence, action: 'enable'}}, 'managed', true));
  });

  test(company + ' 同户 48 个项目的模型输入可逐行无损还原，保留调整上下限和尾行目标', t => {
    const standard = Array.from({length: 48}, (_, i) => {
      const id = String(775000000 + i);
      return {id, projectId: id, name: '离线项目', awemeId, enabled: i % 5 !== 0, shows: 100 + i, clicks: i,
        paid: i % 4, spendFen: 530 + i, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 40000 + i, bidField: 'cpa_bid', bidFen: 1000 + i};
    });
    const result = plan(standard), data = JSON.parse(result.input);
    const [account] = data.广告户;
    const expected = standard.map((ad, i) => ({...JSON.parse(plan([ad]).input).广告户[0].当日广告[0], 序号: i + 1}));
    assert.equal(account.当日广告.length, expected.length);
    assert.doesNotMatch(result.input, /离线项目|ExampleLive01|7750000/u);
    assert.deepEqual(result.decide({text: '{"action":"pause","index":48}'}).target,
      {accountId, roomId: grant.roomId, edition: 'standard', id: standard.at(-1).id, enabled: false});
    assert.throws(() => result.decide({text: '{"action":"budget","index":48,"budgetFen":577}'}), {status: 409});
    assert.equal(result.decide({text: '{"action":"budget","index":48,"budgetFen":578}'}).target.budgetFen, 578);
    assert.equal(account.分表说明?.length, 1);
    const [{共同项, 列}] = account.分表说明;
    for (const [index, row] of account.当日广告.entries()) {
      const restored = {...共同项, ...Object.fromEntries(列.map((key, i) => [key, row[i]]))};
      for (const key of ['可调预算分', '可调出价分']) if (restored[key] === null) delete restored[key];
      assert.deepEqual(restored, expected[index]);
    }
    delete account.分表说明;
    account.当日广告 = expected;
    const before = Buffer.byteLength(JSON.stringify(data)), after = Buffer.byteLength(result.input);
    t.diagnostic(`同一模型输入按 UTF-8 计，逐行 ${before} 字节，分表 ${after} 字节`);
    assert.ok(after < before / 2);
  });
}
