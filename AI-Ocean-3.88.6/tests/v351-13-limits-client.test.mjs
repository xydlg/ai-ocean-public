import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

const version = '1b'.repeat(32);
const read = {action: 'read'};
const save = manual => ({action: 'save', version, manual});
const budget = {maxValueFen: 230000, maxIncreaseBps: 1000, maxIncreaseFen: 6000,
  maxRoomIncreaseFen: 30000, maxAccountIncreaseFen: 17000};
const empty = {version, asOf: Date.now(), days: 60, defaults: {}, manual: {}, effective: {},
  samples: {budgetFen: {rooms: 0, changes: 0}, bidFen: {rooms: 0, changes: 0}}};

for (const tenant of ['orgbravo', 'orgalpha']) {
  const load = name => import('../' + tenant + '/src/' + tenant + '/' + name + '.mjs');
  const {startClient} = await load('client');
  const {validLimitReply} = await load('client-workspace');

  test(tenant + ' 本机客户端在转发前校验投放设置读写、版本、字段和数值边界', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'limit-check-'));
    const client = await startClient({directory, port: 0});
    t.after(async () => {
      await client.close();
      await rm(directory, {recursive: true, force: true});
    });
    async function check(request, status, domain = 'limits') {
      const response = await fetch(client.url + '/api/workspace', {method: 'POST', headers: {
        Origin: client.url, ['X-' + tenant]: '2.0', 'Content-Type': 'application/json'},
        body: JSON.stringify({domain, request})});
      assert.equal(response.status, status, JSON.stringify(request));
      const result = await response.json();
      assert.deepEqual(Object.keys(result), ['error']);
      if (status === 503) assert.match(result.error, /请先配置.*中心/u);
    }
    await check(read, 503);
    await check(save({}), 503);
    await check(save({budgetFen: {maxIncreaseBps: 1}, bidFen: {maxValueFen: Number.MAX_SAFE_INTEGER}}), 503);
    await check(save({bidFen: {...budget, maxIncreaseBps: 10000}, budgetFen: budget}), 503);
    await check({action: 'suspend', deviceId: 'admin', version}, 400, 'team');
    await check({action: 'suspend', deviceId: 'admin', version: 0}, 503, 'team');
    for (const request of [{action: 'list'}, {...read, manual: {}}, {...read, version},
      {action: 'save', version}, {action: 'save', manual: {}}, {...save({}), accountId: '1'},
      {...save({}), defaults: {}}, {...save({}), effective: {}}, {...save({}), admin: true}]) await check(request, 400);
    for (const invalid of [1, null, version.toUpperCase(), version.slice(1), version + '0', 'g'.repeat(64)]) {
      await check({...save({}), version: invalid}, 400);
    }
    for (const invalid of [null, [], '1', {budget: budget}, {bidFen: {}}, {bidFen: null}, {budgetFen: []},
      {bidFen: {...budget, enabled: true}}, {budgetFen: {maxIncreaseBps: 10001}},
      {bidFen: {maxIncreaseBps: '100'}}, {bidFen: {constructor: 1}}]) await check(save(invalid), 400);
    for (const key of Object.keys(budget)) {
      for (const n of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null, true, [1]]) {
        await check(save({budgetFen: {[key]: n}}), 400);
      }
    }
  });

  test(tenant + ' 限额回包逐项核对经验、手工值、实际生效值、样本数和保存回读', () => {
    assert.ok(validLimitReply(empty, read));
    const manual = {budgetFen: {maxIncreaseBps: 1875}, bidFen: {maxValueFen: 17}};
    const data = {...empty, version: 'a'.repeat(64), defaults: {budgetFen: budget}, manual,
      effective: {budgetFen: {...budget, maxIncreaseBps: 1875}},
      samples: {...empty.samples, budgetFen: {rooms: 7, changes: 18}}};
    assert.ok(validLimitReply(data, read));
    assert.ok(validLimitReply(data, save(manual)));
    assert.ok(!validLimitReply(data, save({})));
    assert.ok(validLimitReply({...data, manual: {}, effective: data.defaults}, save({})));
    const complete = {bidFen: {...budget, maxIncreaseBps: 10_000}};
    assert.ok(validLimitReply({...empty, manual: complete, effective: complete}, save(complete)));
    const bounds = {budgetFen: null, bidFen: {...complete.bidFen, maxValueFen: 1500}};
    const capped = {...data, bounds, manual: complete, effective: {bidFen: {...complete.bidFen, maxValueFen: 1500}}};
    assert.ok(validLimitReply(capped, save(complete)));
    assert.ok(!validLimitReply({...capped, effective: complete}, read));
    assert.ok(!validLimitReply({...capped, effective: {...capped.effective, budgetFen: budget}}, read));
    const absoluteOnly = {...capped, bounds: {...bounds, bidFen: {maxValueFen: 1500}}};
    assert.ok(!validLimitReply(absoluteOnly, save(complete)));
    assert.ok(validLimitReply({...absoluteOnly, effective: {}}, save(complete)));
    assert.ok(validLimitReply({...empty, bounds: {budgetFen: budget, bidFen: {}}, effective: {budgetFen: budget}}, read));
    for (const invalid of [null, {}, {bidFen: bounds.bidFen}, {...bounds, extra: null},
      {...bounds, bidFen: {maxValueFen: -1}}, {...bounds, bidFen: {maxIncreaseBps: 1500}},
      {...bounds, budgetFen: {...budget, maxIncreaseBps: 10001}}]) {
      assert.ok(!validLimitReply({...capped, bounds: invalid}, read));
    }
    for (const invalid of [{asOf: 0}, {asOf: 1.5}, {days: 59}, {version: 'B'.repeat(64)}, {version: 3},
      {accountId: '1'}, {defaults: {budgetFen: {maxValueFen: 1}}}, {defaults: {otherFen: budget}},
      {manual: null}, {manual: {bidFen: {maxIncreaseFen: 0}}}, {manual: {bidFen: {maxIncreaseBps: 10001}}},
      {effective: undefined}, {effective: {}}, {effective: data.defaults},
      {effective: {...data.effective, bidFen: manual.bidFen}}, {effective: {...data.effective, bidFen: budget}},
      {samples: {budgetFen: data.samples.budgetFen}}, {samples: {...data.samples, account: 1}}]) {
      assert.ok(!validLimitReply({...data, ...invalid}, read), JSON.stringify(invalid));
    }
    for (const invalid of [{}, {rooms: 1}, {rooms: -1, changes: 1}, {rooms: 1, changes: 1.5},
      {rooms: 1, changes: Number.MAX_SAFE_INTEGER + 1}, {rooms: 1, changes: 1, samples: 2}]) {
      assert.ok(!validLimitReply({...data, samples: {...data.samples, bidFen: invalid}}, read));
    }
    for (const key of Object.keys(budget)) {
      const row = {...budget, [key]: 0};
      assert.ok(!validLimitReply({...empty, defaults: {budgetFen: row}, effective: {budgetFen: row}}, read));
    }
  });

  test(tenant + ' 经验参考值不能覆盖项目上限，来源和排除统计须与各组样本一致', () => {
    const excluded = {short: 0, watch: 1, adverse: 0, interference: 0, closing: 0, managed: 0, coverage: 0, invalid: 0};
    const budgetFen = {version, manual: 2, platform: 8, positive: 6, neutral: 4, accountDays: 3, excluded};
    const bidFen = {version, manual: 0, platform: 0, positive: 0, neutral: 0, accountDays: 0, excluded};
    const limit = {...budget, maxIncreaseBps: 1100};
    const data = {...empty, bounds: {budgetFen: limit, bidFen: null}, defaults: {budgetFen: budget},
      effective: {budgetFen: limit}, samples: {...empty.samples, budgetFen: {rooms: 5, changes: 10}},
      evidence: {budgetFen, bidFen}};
    assert.ok(validLimitReply(data, read));
    assert.ok(!validLimitReply({...data, effective: data.defaults}, read));
    for (const invalid of [{version: '0'}, {manual: -1}, {manual: 3}, {platform: 7}, {neutral: 5}, {positive: 0},
      {accountDays: 11}, {accountDays: 0}, {excluded: {}}, {excluded: {...excluded, interference: -1}},
      {excluded: {...excluded, unknown: 1}}, {accountId: '1'}]) {
      assert.ok(!validLimitReply({...data, evidence: {budgetFen: {...budgetFen, ...invalid}, bidFen}}, read));
    }
    assert.ok(!validLimitReply({...data, evidence: {budgetFen}}, read));
    assert.ok(!validLimitReply({...data, evidence: null}, read));
  });
}
