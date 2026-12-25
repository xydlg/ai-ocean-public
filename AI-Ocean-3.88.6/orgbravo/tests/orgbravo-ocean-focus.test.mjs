import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer as httpServer} from 'node:http';
import {createServer as unixServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {detailRows} from '../src/orgbravo/center-reports.mjs';
import {createOcean} from '../src/orgbravo/ocean.mjs';
import {OceanAccessError, OceanDeadlineError, oceanPaths as paths} from '../src/orgbravo/ocean-data.mjs';
import {createOceanTransport} from '../src/orgbravo/ocean-transport.mjs';
import {readEvidence} from '../src/orgbravo/operations-evidence.mjs';
import {orgbravoAppId as appId} from '../src/orgbravo/spi-protocol.mjs';

const day = '2026-12-12';
const company = '示例乙企业有限公司';
const accountId = '9223372036854775001', other = '9223372036854775002', org = '9223372036854775003';
const awemeId = 'td_focus_01';
const project = i => String(9223372036854774100n + BigInt(i));
const parent = i => String(9223372036854774500n + BigInt(i));
const promotion = i => String(9223372036854775300n + BigInt(i));
const task = i => String(9223372036854775400n + BigInt(i));
const scope = {accountId, company: 'orgbravo', awemeId, roomId: '9223372036854775010',
  anchorId: '9223372036854775011', startedAt: Date.parse('2026-12-12T10:00:00+08:00')};
const unit = {...scope, edition: 'marketing', projectId: parent(124), id: promotion(25), enabled: true};
const standard = {...scope, edition: 'standard', projectId: project(124), id: project(124), enabled: false};
const premium = {...scope, edition: 'task', projectId: project(124), id: task(125), rate: 30};
const rawId = (key, value) => (key.endsWith('_id') || key === 'id') && /^\d+$/u.test(value) ? JSON.rawJSON(value) : value;

function inventory(db) {
  db.exec('CREATE TABLE inventory(path TEXT, position INTEGER, body TEXT, PRIMARY KEY(path,position)) STRICT');
  const save = db.prepare('INSERT OR REPLACE INTO inventory VALUES (?,?,?)');
  const put = (path, i, row) => save.run(path, i, JSON.stringify(row));
  for (let i = 0; i < 125; i++) {
    const handle = i === 124 ? awemeId : 'unrelated';
    put(paths.parents, i, {advertiser_id: accountId, project_id: parent(i), opt_status: 'DISABLE', delivery_type: 'NORMAL',
      native_setting: {aweme_id: handle}});
    put(paths.standard, i, {advertiser_id: accountId, project_id: project(i), aweme_id: handle,
      opt_status: 'ENABLE', budget_mode: 'BUDGET_MODE_DAY', budget: '6500.00', cpa_bid: '375.00'});
  }
  for (let i = 0; i < 42; i++) {
    put(paths.marketing, i, {advertiser_id: accountId, promotion_id: promotion(i), opt_status: 'DISABLE',
      project_id: i === 20 ? parent(0) : unit.projectId,
      delivery_setting: {budget_mode: 'BUDGET_MODE_TOTAL', budget: '220.50', cpa_bid: '25.25'}});
  }
  for (let i = 0; i < 242; i++) {
    put(paths.audience, i, {schedule_id: task(i), project_id: standard.id, first_status: 'UNADJUSTED',
      second_status: ['DISABLE'], budget_mode: 'BUDGET_MODE_SET', budget: '980.00',
      delivery_setting: {setting_type: 'RATIO', cpa_bid_rate: 20, cpa_bid: '450.00'}});
  }
  const get = db.prepare('SELECT body FROM inventory WHERE path=? AND position=?');
  return (path, i, patch) => {
    const original = JSON.parse(get.get(path, i).body);
    put(path, i, {...original, ...patch});
    return () => put(path, i, original);
  };
}

async function local(t) {
  const root = await mkdtemp(join(tmpdir(), 'tdf-'));
  const db = new DatabaseSync(join(root, 'ads.sqlite'));
  const update = inventory(db);
  const list = db.prepare('SELECT body FROM inventory WHERE path=? ORDER BY position LIMIT ? OFFSET ?');
  const count = db.prepare('SELECT count(*) AS total FROM inventory WHERE path=?');
  const token = randomBytes(28).toString('hex');
  const socketPath = join(root, 's');
  const broker = unixServer(socket => {
    socket.on('error', () => {});
    socket.end(JSON.stringify({app_id: appId, access_token: token, access_token_expires_at: Date.now() + 60_000}));
  });
  const state = {calls: [], failures: [], verified: true, fault: null, gate: null};
  const api = httpServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      const path = url.pathname.slice('/open_api/'.length), params = url.searchParams;
      assert.equal(request.method, 'GET');
      assert.ok((path === paths.grants ? params.get('access_token') : request.headers['access-token']) === token);
      const ok = data => response.end(JSON.stringify({code: 0, data}, rawId));
      if (path === paths.grants) return ok({list: [{account_id: org, account_type: 'PLATFORM_ROLE_ENTERPRISE_BP_ADMIN',
        account_name: company, is_valid: true}]});
      if (path === paths.enterprise) {
        assert.equal(params.get('enterprise_organization_id'), org);
        return ok({accounts: [{account_id: accountId, name: '合成户'}]});
      }
      if (path === paths.advertiser) {
        assert.deepEqual(JSON.parse(params.get('advertiser_ids')), [accountId]);
        if (state.gate?.path === path) {
          state.gate.entered.resolve();
          await state.gate.release.promise;
        }
        return ok([{id: accountId, company: state.verified ? company : '其他主体'}]);
      }
      assert.ok([paths.parents, paths.marketing, paths.standard, paths.audience].includes(path));
      assert.equal(params.get('advertiser_id'), accountId);
      const nested = path === paths.audience;
      const paging = nested ? JSON.parse(params.get('page_info')) :
        {page: Number(params.get('page')), page_size: Number(params.get('page_size'))};
      assert.equal(paging.page_size, path === paths.marketing ? 20 : 100);
      if (nested) {
        assert.equal(params.get('filtering'), '{"project_id":' + standard.id + ',"first_status":"ALL_INCLUDE_DELETED"}');
        assert.deepEqual([...params.keys()].sort(), ['advertiser_id', 'filtering', 'page_info']);
      } else {
        assert.equal(params.has('filtering'), false);
        assert.equal(params.has('fields'), false);
      }
      const {page, page_size} = paging;
      state.calls.push([path, page]);
      const gate = state.gate;
      if (gate?.path === path && gate.page === page) {
        response.once('close', () => gate.closed?.resolve(response.writableFinished));
        gate.entered.resolve();
        await gate.release.promise;
        if (response.destroyed) return;
      }
      const fault = state.fault?.path === path && state.fault.page === page ? state.fault : null;
      if (fault?.after) await fault.after;
      if (fault?.code) return response.end(JSON.stringify({code: fault.code, message: token}));
      const rows = list.all(path, page_size, (page - 1) * page_size).map(row => JSON.parse(row.body));
      if (fault?.missing) rows.pop();
      const total = count.get(path).total;
      const page_info = {page, page_size, total_number: total, total_page: Math.ceil(total / page_size), ...fault?.paging};
      ok({advertiser_id: accountId, list: rows, page_info});
    } catch (error) {
      state.failures.push(error);
      response.destroy();
    }
  });
  t.after(async () => {
    state.gate?.release.resolve();
    api.closeAllConnections();
    await Promise.all([api, broker].map(server => new Promise(resolve => server.close(resolve))));
    db.close();
    await rm(root, {recursive: true, force: true});
    assert.deepEqual(state.failures, []);
  });
  broker.listen(socketPath);
  await once(broker, 'listening');
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  const get = createOceanTransport({appId, socketPath, root: 'http://127.0.0.1:' + api.address().port + '/open_api/',
    apiTimeoutMs: 2_000, grantTimeoutMs: 1_000, maxResponseBytes: 1024 * 1024, onIssue: null, throttle: null});
  const ocean = createOcean({get});
  const read = identity => ocean.controlDetail(accountId, day, identity, AbortSignal.timeout(4_000));
  return {state, update, ocean, read};
}

function checkPages(state, expected) {
  const pages = expected.flatMap(([path, total]) => Array.from({length: total}, (_, i) => [path, i + 1]));
  assert.deepEqual(state.calls.splice(0).sort(), pages.sort());
}

function blockPage(path, page) {
  return {path, page, entered: Promise.withResolvers(), release: Promise.withResolvers(), closed: Promise.withResolvers()};
}

test('标准版独立回读完整单元和父项目分页，保留同父项目全部兄弟，每次查询最新开关', async t => {
  const {state, update, read} = await local(t);
  const detail = await read(unit);
  checkPages(state, [[paths.marketing, 3], [paths.parents, 2]]);
  assert.equal(detail.partial, false);
  assert.deepEqual([detail.standard, detail.tasks, detail.materials], [[], [], []]);
  assert.equal(detail.marketing.length, 41);
  assert.ok(detail.marketing.every(row => row.projectId === unit.projectId && row.spendFen === null &&
    row.awemeId === awemeId && row.bidFen === 2525 && row.budgetFen === 22050 &&
    row.bidField === 'cpa_bid' && row.budgetMode === 'BUDGET_MODE_TOTAL' && row.parentDeliveryType === 'NORMAL'));
  const before = readEvidence(detail, unit);
  assert.equal(before.enabled, false);
  assert.equal(before.parentEnabled, false);
  assert.equal(before.related.length, 40);
  assert.deepEqual(before.related.at(-1), [promotion(41), false]);
  update(paths.parents, 124, {opt_status: 'ENABLE', delivery_type: 'DURATION'});
  update(paths.marketing, 25, {opt_status: 'ENABLE'});
  update(paths.marketing, 41, {opt_status: 'ENABLE'});
  const refreshed = await read(unit);
  assert.ok(refreshed.marketing.every(row => row.parentDeliveryType === 'DURATION'));
  const amountTarget = {...scope, edition: 'marketing', id: unit.id, projectId: unit.projectId};
  assert.throws(() => readEvidence(refreshed, {...amountTarget, budgetFen: 23000}), /投放类型/u);
  assert.throws(() => readEvidence(refreshed, {...amountTarget, bidFen: 2700}), /投放类型/u);
  const after = readEvidence(refreshed, unit);
  assert.equal(after.enabled, true);
  assert.equal(after.parentEnabled, true);
  assert.deepEqual(after.related.at(-1), [promotion(41), true]);
  checkPages(state, [[paths.marketing, 3], [paths.parents, 2]]);
});

test('营销单元按所属项目保留计费方式，父子冲突单独标记，缺失时不从出价字段推断', async t => {
  const {state, update, read} = await local(t);
  update(paths.parents, 0, {pricing: 'PRICING_CPM'});
  const restore = update(paths.parents, 124, {pricing: 'PRICING_OCPM'});
  update(paths.marketing, 25, {pricing: 'PRICING_OCPC'});
  update(paths.marketing, 26, {delivery_setting: {pricing: 'PRICING_OCPM', cpa_bid: 25}});
  const inspect = async () => {
    const detail = await read(unit);
    checkPages(state, [[paths.marketing, 3], [paths.parents, 2]]);
    const result = detailRows(detail, accountId, scope.startedAt);
    assert.equal(result.partial, false);
    return new Map(result.marketing.map(row => [row.id, row]));
  };
  const rows = await inspect();
  assert.equal(rows.get(promotion(0)).pricing, 'PRICING_OCPM');
  assert.equal(rows.get(promotion(25)).pricing, null);
  assert.equal(rows.get(promotion(26)).pricing, 'PRICING_OCPM');
  restore();
  update(paths.marketing, 1, {pricing: 'PRICING_UNKNOWN'});
  update(paths.marketing, 2, {pricing: null});
  const direct = await inspect();
  for (const i of [0, 1, 2]) assert.equal(Object.hasOwn(direct.get(promotion(i)), 'pricing'), false);
  assert.equal(direct.get(promotion(25)).pricing, 'PRICING_OCPC');
  assert.equal(direct.get(promotion(26)).pricing, 'PRICING_OCPM');
  update(paths.parents, 124, {pricing: 'PRICING_OCPC', delivery_setting: {pricing: 'PRICING_OCPM'}});
  const conflicting = await inspect();
  assert.equal(conflicting.get(promotion(0)).pricing, null);
  assert.equal(conflicting.get(promotion(25)).pricing, null);
});

test('单元未声明抖音号时，独立回读核对父项目顶层或列表中的唯一抖音号', async t => {
  const {update, read} = await local(t);
  for (const fields of [{aweme_id: awemeId, native_setting: null}, {native_setting: {aweme_ids: [awemeId]}}]) {
    const restore = update(paths.parents, 124, fields);
    const detail = await read(unit);
    assert.ok(detail.marketing.every(row => row.awemeId === awemeId));
    assert.equal(readEvidence(detail, unit).related.length, 40);
    restore();
  }
  for (const fields of [{aweme_id: 'another'}, {native_setting: {aweme_ids: [awemeId, 'another']}},
    {aweme_id: awemeId, native_setting: {aweme_ids: ['another']}}]) {
    const restore = update(paths.parents, 124, fields);
    await assert.rejects(read(unit), /抖音号/u);
    restore();
  }
});

test('独立回读逐字段核对单元的顶层与嵌套设置，出价有歧义时不生成可写字段', async t => {
  const {read, update} = await local(t);
  const current = async () => (await read(unit)).marketing.find(row => row.id === unit.id);
  update(paths.marketing, 25, {budget_mode: 'BUDGET_MODE_DAY', budget: 220.5,
    delivery_setting: {budget: '220.50', bid: 9.01, pricing: 'PRICING_CPC'}});
  const row = await current();
  assert.deepEqual([row.budgetMode, row.budgetFen, row.bidField, row.bidFen], ['BUDGET_MODE_DAY', 22050, 'bid', 901]);
  for (const change of [{budget: '220.49'}, {budget_mode: 'BUDGET_MODE_TOTAL'}, {bid: 3}]) {
    update(paths.marketing, 25, {delivery_setting: {bid: 9.01, ...change}, bid: 9.01});
    await assert.rejects(current(), /设置存在冲突/u);
  }
  for (const change of [{roi_goal: 2}, {first_roi_goal: 1}, {deep_cpabid: 10}, {bid_type: 'NO_BID'},
    {pricing: 'PRICING_OCPM'}, {cpa_bid: 0.01}, {deep_bid_type: 'ROI_PACING'}]) {
    update(paths.marketing, 25, {delivery_setting: change});
    assert.equal((await current()).bidField, null);
  }
});

test('智擎固定浅层出价与比例、深层和多目标任务严格区分，独立读取任务预算', async t => {
  const {read, update} = await local(t);
  const absolute = {setting_type: 'ABSOLUTE', cpa_bid: '401.01'};
  update(paths.audience, 125, {delivery_setting: absolute});
  const invalid = [{deep_bid: 5}, {deep_bid_rate: 10}, {roi_goal: 1.2}, {seven_roi_goal_rate: 12},
    {cpa_bid_rate: 5}, {cpa_bid_rate: 0}, {other_goal: 1}, {cpa_bid: null}, {setting_type: null}];
  invalid.forEach((change, i) => update(paths.audience, i, {delivery_setting: {...absolute, ...change}}));
  update(paths.audience, 130, {first_status: 'FINISH', second_status: [], delivery_setting: absolute});
  update(paths.audience, 140, {budget_mode: 'BUDGET_MODE_INFINITE', budget: null});
  update(paths.standard, 124, {budget_mode: 'BUDGET_MODE_INFINITE', pricing: 'PRICING_OCPM'});
  const detail = await read(premium);
  const {tasks, standard: [project]} = detail;
  assert.equal(Object.hasOwn(project, 'pricing'), false);
  assert.deepEqual([project.budgetMode, project.budgetFen, project.bidField, project.bidFen],
    ['BUDGET_MODE_INFINITE', null, 'cpa_bid', 37500]);
  const fixed = tasks[125];
  assert.deepEqual([fixed.budgetMode, fixed.budgetFen, fixed.bidField, fixed.bidFen, fixed.settingType,
    fixed.cpaRateOnly, fixed.cpaBidRate, fixed.deepBidRate, fixed.rate],
    ['BUDGET_MODE_SET', 98000, 'cpa_bid', 40101, 'ABSOLUTE', false, null, null, null]);
  const target = {...scope, edition: 'task', projectId: standard.id, id: fixed.id};
  const fixedBid = {...target, bidFen: 40501};
  assert.throws(() => readEvidence(detail, fixedBid), /任务预算与父项目预算/u);
  update(paths.standard, 124, {budget_mode: 'BUDGET_MODE_DAY', budget: '405.00'});
  const insufficient = await read(premium);
  assert.throws(() => readEvidence(insufficient, fixedBid), /任务预算与父项目预算/u);
  update(paths.standard, 124, {budget: '405.01'});
  const covered = await read(premium);
  assert.equal(readEvidence(covered, fixedBid).bidField, 'cpa_bid');
  assert.equal(readEvidence(covered, fixedBid).parentBudgetFen, 40501);
  update(paths.audience, 125, {budget: '405.00'});
  const lowTask = await read(premium);
  assert.throws(() => readEvidence(lowTask, fixedBid), /任务预算与父项目预算/u);
  assert.equal(readEvidence(detail, {...target, budgetFen: 100000}).budgetMode, 'BUDGET_MODE_SET');
  assert.ok(tasks.filter(row => row.id !== premium.id).every(row => row.bidField === null));
  assert.equal(tasks[130].enabled, false);
  assert.deepEqual([tasks[140].budgetMode, tasks[140].budgetFen, tasks[140].cpaRateOnly],
    ['BUDGET_MODE_INFINITE', null, true]);
});

test('智擎只读指定父项目的任务分页，独立核实增幅、预算、原价、任务开关及兄弟变化', async t => {
  const {state, update, read} = await local(t);
  const detail = await read(premium);
  checkPages(state, [[paths.standard, 2], [paths.audience, 3]]);
  assert.deepEqual([detail.partial, detail.marketing, detail.materials], [false, [], []]);
  assert.deepEqual(detail.standard.map(row => row.id), [standard.id]);
  assert.equal(detail.tasks.length, 242);
  assert.ok(detail.tasks.every(row => row.spendFen === null && row.cpaRateOnly && row.bidFen === 45000));
  const before = readEvidence(detail, premium);
  assert.equal(before.rate, 20);
  assert.equal(before.enabled, false);
  assert.equal(before.parentEnabled, true);
  assert.equal(before.budgetFen, 98000);
  assert.equal(before.parentBidFen, 37500);
  assert.equal(before.parentBudgetFen, 650000);
  assert.equal(before.related.length, 241);
  assert.deepEqual(detail.tasks.map(row => row.id), Array.from({length: 242}, (_, i) => task(i)));
  update(paths.audience, 125, {delivery_setting: {setting_type: 'RATIO', cpa_bid_rate: 30, cpa_bid: '487.50'}});
  update(paths.audience, 241, {first_status: 'ADJUSTING', second_status: []});
  const refreshed = await read(standard);
  checkPages(state, [[paths.standard, 2], [paths.audience, 3]]);
  assert.equal(readEvidence(refreshed, standard).related.length, 242);
  assert.deepEqual(readEvidence(refreshed, standard).related.at(-1), [task(241), true]);
  assert.equal(readEvidence(refreshed, premium).rate, 30);
  update(paths.audience, 125, {delivery_setting: {setting_type: 'RATIO', cpa_bid_rate: 30, roi_goal_rate: 10}});
  const mixed = await read(premium);
  assert.equal(mixed.tasks[125].cpaRateOnly, false);
  assert.throws(() => readEvidence(mixed, premium), /浅层转化出价/u);
});

test('回读拒绝跨户、跨项目、错误抖音号及不完整分页，管理列表失败后不查询报表', async t => {
  const {state, update, read, ocean} = await local(t);
  for (const fields of [{company: 'other'}, {accountId: other}, {edition: 'other'}, {id: Number(unit.id)},
    {projectId: '1e3'}, {awemeId: ''}, {projectId: unit.id}]) {
    await assert.rejects(read({...unit, ...fields}), TypeError);
  }
  await assert.rejects(ocean.controlDetail(accountId, '2026-02-29', unit, AbortSignal.timeout(500)), TypeError);
  await assert.rejects(ocean.controlDetail(other, day, {...unit, accountId: other}, AbortSignal.timeout(2_000)), OceanAccessError);
  assert.deepEqual(state.calls, []);
  for (const [identity, path, index, change, reason] of [
    [unit, paths.marketing, 25, {project_id: parent(3)}, /归属/u],
    [unit, paths.marketing, 41, {advertiser_id: other}, /广告户/u],
    [unit, paths.parents, 124, {native_setting: {aweme_id: 'another'}}, /抖音号/u],
    [unit, paths.marketing, 25, {native_setting: {aweme_ids: [awemeId, 'another']}}, /抖音号/u],
    [unit, paths.marketing, 25, {native_setting: {aweme_ids: [null]}}, /抖音号/u],
    [unit, paths.marketing, 41, {opt_status: null}, /开关未知/u],
    [unit, paths.marketing, 41, {promotion_id: promotion(0)}, /重复/u],
    [unit, paths.parents, 124, {opt_status: null}, /父项目开关/u],
    [unit, paths.parents, 124, {project_id: parent(0)}, /重复/u],
    [unit, paths.parents, 124, {project_id: parent(126)}, /缺失/u],
    [premium, paths.audience, 241, {project_id: project(2)}, /范围外/u],
    [premium, paths.audience, 241, {schedule_id: task(0)}, /重复/u],
    [premium, paths.audience, 241, {second_status: []}, /开关状态/u],
    [premium, paths.audience, 241, {second_status: ['ENABLE', 'DISABLE']}, /开关状态/u],
    [standard, paths.standard, 124, {aweme_id: 'another'}, /抖音号/u],
    [standard, paths.standard, 124, {project_id: project(0)}, /重复/u],
    [standard, paths.standard, 124, {project_id: project(126)}, /缺失/u],
  ]) {
    const restore = update(path, index, change);
    await assert.rejects(read(identity), reason);
    restore();
  }
  await assert.rejects(read({...premium, id: task(280)}), /唯一/u);
  state.fault = {path: paths.audience, page: 3, paging: {total_number: 244}};
  await assert.rejects(read(standard), /分页/u);
  state.fault = {path: paths.marketing, page: 2, code: 40000};
  await assert.rejects(read(unit), {kind: 'business', code: 40000});
  state.fault = {path: paths.audience, page: 1, code: 40101};
  await assert.rejects(read(premium), OceanAccessError);
  const count = state.calls.length;
  await assert.rejects(read(unit), OceanAccessError);
  assert.equal(state.calls.length, count);
});

test('独立回读遇第二页缺行、总数变动、页长错误或缺失总数时停止核实', async t => {
  for (const [identity, path, total, peer] of [[unit, paths.marketing, 42, paths.parents],
    [unit, paths.parents, 125, paths.marketing], [standard, paths.standard, 125, paths.audience],
    [premium, paths.audience, 242, paths.standard]]) {
    for (const [name, fault] of [
      ['缺行', {missing: true}], ['总数变动', {paging: {total_number: total + 1}}],
      ['页长错误', {paging: {page_size: path === paths.marketing ? 100 : 20}}], ['缺失总数', {paging: {total_number: null}}],
    ]) {
      await t.test(path + ' 第二页' + name, {timeout: 6000}, async scenario => {
        const {state, read} = await local(scenario);
        state.gate = blockPage(peer, 1);
        state.fault = {path, page: 2, ...fault, after: state.gate.entered.promise};
        await assert.rejects(read(identity), /分页/u);
        assert.equal(await state.gate.closed.promise, false);
        assert.deepEqual(state.calls.filter(([request]) => request === path), [[path, 1], [path, 2]]);
        assert.deepEqual(state.calls.filter(([request]) => request !== path), [[peer, 1]]);
      });
    }
  }
});

test('一路分页失败后中止另一路在途连接，保留原始错误，下次回读从第一页开始且各页只发送一次', {timeout: 8000}, async t => {
  const {state, read} = await local(t);
  for (const [identity, failed, blocked] of [[unit, paths.parents, paths.marketing],
    [premium, paths.standard, paths.audience]]) {
    const gate = blockPage(blocked, 2);
    state.gate = gate;
    state.fault = {path: failed, page: 2, missing: true, after: gate.entered.promise};
    await assert.rejects(read(identity), /分页行数与总数不一致/u);
    assert.equal(await gate.closed.promise, false);
    checkPages(state, [[failed, 2], [blocked, 2]]);
    state.gate = null;
    state.fault = null;
    gate.release.resolve();
    const fresh = await read(identity);
    assert.equal(fresh.partial, false);
    checkPages(state, [[failed, 2], [blocked, 3]]);
  }
});

test('等待共用企业目录时可单独取消调控回读，授权校验完成后允许新的读取', {timeout: 6_000}, async t => {
  const {state, ocean, read} = await local(t);
  const gate = {path: paths.advertiser, entered: Promise.withResolvers(), release: Promise.withResolvers()};
  state.gate = gate;
  const controller = new AbortController();
  const pending = assert.rejects(ocean.controlDetail(accountId, day, unit, controller.signal), OceanDeadlineError);
  await gate.entered.promise;
  const shared = ocean.directory();
  controller.abort();
  await pending;
  assert.deepEqual(state.calls, []);
  gate.release.resolve();
  const directory = await shared;
  assert.deepEqual(directory.map(row => row.accountId), [accountId]);
  assert.deepEqual(state.calls, []);
  assert.equal((await read(unit)).marketing.length, 41);
  checkPages(state, [[paths.marketing, 3], [paths.parents, 2]]);
});

test('调用方取消和授权目录收回会中断在途回读，停止请求后续分页', {timeout: 8_000}, async t => {
  const {state, read, ocean} = await local(t);
  await assert.rejects(ocean.controlDetail(accountId, day, unit, AbortSignal.abort()), OceanDeadlineError);
  assert.deepEqual(state.calls, []);
  for (const revoke of [false, true]) {
    const controller = new AbortController();
    const gate = {path: paths.audience, page: 2, entered: Promise.withResolvers(), release: Promise.withResolvers()};
    state.gate = gate;
    const pending = assert.rejects(ocean.controlDetail(accountId, day, premium, controller.signal),
      revoke ? OceanAccessError : OceanDeadlineError);
    await gate.entered.promise;
    if (revoke) {
      state.verified = false;
      assert.deepEqual(await ocean.directory(), []);
    } else controller.abort();
    await pending;
    gate.release.resolve();
    state.gate = null;
    assert.equal(state.calls.filter(([path, page]) => path === paths.audience && page === 3).length, 0);
  }
  await assert.rejects(read(unit), OceanAccessError);
});
