import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {archivedReceipt} from './helpers/control-history.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';
import {createSettlement} from '../src/orgbravo/settlement.mjs';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {createKnowledgeActivity} from '../src/orgbravo/knowledge-activity.mjs';
import {operationLogPage, operationLogWindow} from '../src/orgbravo/ocean-logs.mjs';
import {isRateGrant, operationPlan, readEvidence, validate} from '../src/orgbravo/operations-evidence.mjs';
import {operationsStore} from '../src/orgbravo/operations-receipts.mjs';

const startedAt = Date.parse('2026-12-10T09:00:00+08:00');
const when = startedAt + 1_200_000, endedAt = startedAt + 3_600_000, now = endedAt + 900_000;
const checkpoint = {status: 'ok', through: endedAt - 1, reconciled: now, last: now};
const accountId = '910', other = '911', projectId = '920', taskId = '9312345678901234567', unitId = '940';
const roomId = '950', awemeId = 'study_host', permitted = new Set([accountId, other]);
const room = {roomId, anchorId: '960', awemeId, startedAt, endedAt, status: 'END', accountIds: [accountId],
  orderBinding: 'a'.repeat(64)};
const live = {...room, status: 'LIVING', endedAt: null, observedAt: when, [Symbol.for('orgbravo.orderBinding')]: room.orderBinding};
const detail = {partial: false, materials: [], marketing: [{id: unitId, projectId: '921', awemeId}],
  standard: [{id: projectId, projectId, awemeId, enabled: true, bidField: 'cpa_bid', bidFen: 36000,
    budgetMode: 'BUDGET_MODE_DAY', budgetFen: 880000}],
  tasks: [{id: taskId, projectId, enabled: true, settingType: 'RATIO', bidField: null, bidFen: 41400,
    budgetMode: 'BUDGET_MODE_SET', budgetFen: 100000, cpaRateOnly: true, cpaBidRate: 15, rate: 15, deepBidRate: null}]};
const change = {content_title: '修改定向调控任务: ' + taskId + '(31以上)',
  content_log: ['修改 出价: 414.00 -> 378.00', '修改 出价增幅: 15% -> 5%']};
const pause = {content_title: '修改调控任务: ' + taskId, content_log: ['修改 启停状态: 启用 -> 暂停']};
const project = {content_title: '修改项目出价', content_log: ['修改 项目出价: 360 -> 350']};
const missing = {complete: false, events: [], interference: []};

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  createCenterStore(db).directory([...permitted].map(accountId => ({accountId, name: null})), startedAt);
  const store = createActivityStore(db);
  store.remember(live, accountId, detail, startedAt);
  const history = createKnowledgeActivity({db});
  function save(entries) {
    const logs = entries.map(({seconds = 0, ...row}) => ({advertiser_id: accountId, operator: '测试员甲',
      object_id: projectId, object_type: '项目', object_name: '内部名称',
      create_time: new Date(when + 8 * 3_600_000 + seconds * 1000).toISOString().slice(0, 19).replace('T', ' '), ...row}));
    const page_info = {page: 1, page_size: 20, total_page: Math.ceil(logs.length / 20), total_number: logs.length};
    const page = operationLogPage({logs, page_info}, accountId, operationLogWindow(startedAt, endedAt));
    assert.equal(page.partial, false);
    store.save(room, accountId, page.entries.map(item => item.row), checkpoint);
  }
  return {db, store, history, save, read: () => history.read(room, permitted, now),
    decisions: () => history.decisions(room, permitted, now)};
}

function receipt(db, source, target, state) {
  const account = {accountId, awemes: [{awemeId}], detailAt: when, detail, stale: false};
  const view = {company: 'orgbravo', version: '2.0', rooms: [live], accounts: [account], asOf: when};
  const requestId = '823456789011', sentAt = when + 100, expires = sentAt + 10_000;
  const plan = operationPlan(view, {roomId, accountId, ...target}, source, sentAt);
  plan.policyVersion = 'b'.repeat(64);
  if (source === 'managed') plan.leaseId = '823456789012';
  const receipts = operationsStore(db);
  receipts.reserve(requestId, 'device', receipts.owner, plan, when, expires);
  assert.ok(receipts.claim(requestId, receipts.owner, sentAt));
  assert.ok(receipts.send(requestId, receipts.owner, 0, sentAt, expires));
  if (state === 'pending') return;
  const after = {...detail};
  if (target.rate) {
    after.tasks = [{...detail.tasks[0], cpaBidRate: target.rate, rate: target.rate, bidFen: 360 * (100 + target.rate)}];
  } else if (target.edition === 'task') after.tasks = [{...detail.tasks[0], enabled: target.enabled}];
  else after.standard = [{...detail.standard[0], bidFen: target.bidFen}];
  const value = readEvidence(after, plan.identity);
  const observed = {observedAt: sentAt + 1200, value};
  const receipt = archivedReceipt(receipts.get(requestId), observed);
  assert.ok(receipts.settle(requestId, 1, state, observed, undefined, receipt));
}

test('项目日志中的任务启停和出价增幅联改按完整任务号复盘，多字段只记一次且不暴露原文', t => {
  const {save, read, db, decisions} = fixture(t);
  const entries = [change, {...pause, seconds: 1},
    {...change, seconds: 2, content_log: ['修改 年龄: 24-30 -> 31以上', '修改 出价增幅: 5% -> 4%', '修改 出价: 378 -> 374.40']},
    {...pause, seconds: 3, content_log: ['修改 启停状态: 暂停 -> 启用']}];
  save(entries);
  save(entries.toReversed());
  db.exec('PRAGMA query_only=ON');
  const result = decisions();
  assert.equal(result.complete, true);
  assert.equal(result.availableAt, now);
  assert.equal(Object.hasOwn(read(), 'availableAt'), false);
  assert.deepEqual(result.interference, [{at: when + 2000, until: when + 3000}]);
  const expected = [{action: 'bid', previous: 41400, next: 37800, rateBefore: 15, rateAfter: 5, compound: true},
    {action: 'pause', previous: true, next: false},
    {action: 'bid', previous: 37800, next: 37440, rateBefore: 5, rateAfter: 4, compound: true},
    {action: 'enable', previous: false, next: true}];
  assert.deepEqual(result.events, expected.map((delta, index) => ({id: result.events[index]?.id, roomId, accountId,
    targetId: taskId, at: when + index * 1000, until: when + (index + 1) * 1000, edition: 'task', source: 'platform', ...delta})));
  assert.doesNotMatch(JSON.stringify(result), /测试员|内部名称|年龄|31以上|修改/u);
  assert.deepEqual(createKnowledgeActivity({db}).decisions(room, permitted, now), result);
  assert.deepEqual(read().events, []);
  assert.equal(read().interference.length, entries.length);
});

test('大幅调幅和 4% 只在复盘中可见，旧窗口和托管授权仍用原边界', t => {
  const {save, read, decisions} = fixture(t);
  const task = {object_type: '定向溢价任务', object_id: taskId, content_title: '修改'};
  save([{...task, content_log: ['修改 出价增幅: 15% -> 5%']}, {...task, seconds: 1, content_log: ['增幅 5% → 4%']}]);
  assert.deepEqual(decisions().events.map(row => [row.action, row.previous, row.next]), [['adjust', 15, 5], ['adjust', 5, 4]]);
  assert.deepEqual(read().events, []);
  assert.equal(isRateGrant({edition: 'task', id: taskId, rateLimit: {from: 15, to: 5}}), false);
  assert.throws(() => validate({action: 'prepare', requestId: '210', source: 'managed', leaseId: '211',
    target: {roomId, accountId, edition: 'task', id: taskId, rate: 4}}));
});

test('标题须为完整任务号，排除未归属、同号冲突、自动来源、联动和无关多字段', t => {
  const {save, store, decisions} = fixture(t);
  store.remember(live, accountId, {tasks: [{id: '88', projectId: '77', awemeId: 'other'}]}, when);
  const entries = [{...change, object_id: '77'}, {...pause, object_id: '921'}, {...pause, object_id: unitId},
    ...[projectId, unitId, '88', '0', '0123', taskId + '备注'].map(id => ({...pause, content_title: '修改调控任务: ' + id})),
    ...['系统', '机器人', '自动规则', 'API', '托管', '未知'].map(operator => ({...change, operator})),
    {...change, content_title: '修改定向调控任务(系统联动修改): ' + taskId},
    {...change, content_log: [...change.content_log, '修改 预算: 300 -> 400']},
    {...change, content_log: [change.content_log[0], '修改 出价增幅: 15% -> 15%']},
    {...change, content_log: [change.content_log[0], '修改 出价增幅: 15% -> 15%', change.content_log[1]]},
    {...change, content_log: [change.content_log[0], change.content_log[0]]}];
  save(entries);
  assert.deepEqual(decisions().events, []);
  assert.equal(decisions().interference.length, entries.length);
});

test('预算的前后值须顺序正确、精确到分，复制和无法核对的预算不计调整', t => {
  const {save, decisions, read} = fixture(t);
  const budget = {content_title: '修改项目预算', content_log: ['修改前：￥1,200.03 元', '修改后: 2,000.99元']};
  const unit = {object_type: '单元', object_id: unitId, content_title: '修改单元日预算', content_log: ['修改前 800', '修改后 900']};
  const blocked = [{...budget, content_title: '复制预算'}, {...unit, content_title: '复制'},
    {content_title: '复制', content_log: ['修改 预算: 800 -> 900']},
    {...unit, content_log: ['修改后 900', '修改前 800']}, {...unit, content_log: ['修改前: 80,0', '修改后: 900']},
    {...unit, content_log: ['修改前: 800', '修改后: 900.011']}, {...unit, content_log: ['修改前: 800', '修改后: 800']},
    {...unit, content_log: ['修改前: 800', '修改后: 900', '备注']}, {...unit, content_title: '修改项目预算'}];
  save([budget, {...unit, seconds: 1}, ...blocked]);
  assert.deepEqual(decisions().events.map(row => [row.action, row.edition, row.previous, row.next]),
    [['budget', 'standard', 120003, 200099], ['budget', 'marketing', 80000, 90000]]);
  assert.equal(decisions().interference.length, blocked.length);
  assert.deepEqual(read().events.map(row => row.targetId), [unitId]);
});

test('同秒系统联动并入项目出价，迟到一秒的联动只记干扰，同秒任务顺序不变', t => {
  const {save, decisions} = fixture(t);
  const linked = {content_title: '修改定向调控任务(系统联动修改): ' + taskId + '(定向)', content_log: ['修改 出价: 414.00 -> 402.50']};
  save([project, linked, {...linked, seconds: 1}, {...pause, seconds: 2}, {...change, seconds: 2}]);
  const result = decisions();
  assert.deepEqual(result.events.map(row => [row.edition, row.action]), [['standard', 'bid'], ['task', 'pause'], ['task', 'bid']]);
  assert.deepEqual(result.interference, [{at: when + 1000, until: when + 2000}]);
});

test('已核实回执唯一匹配平台回响，区分托管、手动和原生平台，旧投手读取继续隔离托管', t => {
  const actions = [
    [{edition: 'standard', id: projectId, bidFen: 35000}, project, 'bid', 36000, 35000],
    [{edition: 'task', id: taskId, enabled: false}, pause, 'pause', true, false],
    [{edition: 'task', id: taskId, rate: 10}, {...change, content_log: ['修改 出价: 414 -> 396', '修改 出价增幅: 15% -> 10%']},
      'adjust', 15, 10],
  ];
  for (const source of ['manual', 'managed']) {
    for (const [target, echo, action, previous, next] of actions) {
      const {db, save, read, decisions} = fixture(t);
      receipt(db, source, target, 'verified');
      save([{...echo, operator: 'API'}, {...project, seconds: 200}]);
      db.exec('PRAGMA query_only=ON');
      const {events, interference} = decisions();
      assert.deepEqual(interference, []);
      assert.equal(events.length, 2);
      assert.equal(events[1].source, 'platform');
      assert.ok(events[0].id.startsWith(source + '-'));
      assert.deepEqual(events[0], {id: events[0].id, accountId, roomId, targetId: target.id, edition: target.edition,
        at: when, until: when + 1301, source, action, previous, next});
      assert.doesNotMatch(JSON.stringify(events), /82345678901|device|lease|operations|测试员/u);
      if (source === 'managed') assert.deepEqual(read().events.map(row => row.source), ['platform']);
    }
  }
});

test('同请求待核、重复回响、同任务年龄联改或出价不符时不转为独立动作', t => {
  const echo = {...change, operator: 'API', content_log: ['修改 出价: 414 -> 396', '修改 出价增幅: 15% -> 10%']};
  const target = {edition: 'task', id: taskId, rate: 10};
  for (const [state, entries] of [['pending', [echo]], ['verified', [echo, {...echo, operator: '另一个投手'}]],
    ['verified', [{...echo, content_log: [...echo.content_log, '修改 年龄: 24-30 -> 31以上']}]],
    ['verified', [{...echo, content_log: ['修改 出价: 414 -> 395', echo.content_log[1]]}]]]) {
    const {db, save, decisions} = fixture(t);
    receipt(db, 'managed', target, state);
    save(entries);
    const result = decisions();
    assert.equal(result.complete, true);
    assert.deepEqual(result.events, []);
    assert.ok(result.interference.length);
  }
});

test('旧记录仅知父项目归属或缺少任务盘点时保留观察，标记同秒干扰', t => {
  const {db, save, decisions} = fixture(t);
  save([pause, {...project, seconds: 1}]);
  for (const owners of [[[projectId, awemeId, 'standard']], [[projectId, awemeId], [taskId, awemeId]]]) {
    db.prepare('UPDATE td_activity_session SET owners=?').run(JSON.stringify(owners));
    const result = decisions();
    assert.deepEqual(result.events.map(row => [row.edition, row.targetId]),
      [['task', taskId], [owners[0][2] ?? 'project', projectId]]);
    assert.deepEqual(result.interference, [{at: when, until: when + 1000}]);
  }
});

test('全户补齐后以最后一个账户的复核时刻为准，拒绝缺户、失权、越期、缺行和未复核场次', t => {
  const {db, save, store, history} = fixture(t);
  const multi = {...room, accountIds: [accountId, other]};
  const at = now + 40_000;
  const inspect = () => history.decisions(multi, permitted, at);
  save([change]);
  assert.deepEqual(inspect(), missing);
  store.save(multi, other, [], {...checkpoint, complete: false});
  assert.deepEqual(inspect(), missing);
  store.save(multi, other, [], {...checkpoint, reconciled: at - 1000, last: at});
  assert.equal(inspect().availableAt, at - 1000);
  assert.equal(inspect().events.length, 1);
  assert.deepEqual(history.decisions(multi, new Set([accountId]), at), missing);
  assert.deepEqual(history.decisions(multi, permitted, now), missing);
  assert.deepEqual(history.decisions(multi, permitted, at + 31 * 86_400_000), missing);
  db.exec('DELETE FROM td_activity_record');
  assert.deepEqual(inspect(), missing);
});

test('自动补采从下播清单查找完全没有档案和漏户的场次，空日志与中断分页分别核对', t => {
  const {db, store} = fixture(t);
  const {orderBinding} = createRoster({db, now: Date.now, orderNames: {}, anchorLabels: {}});
  createSessionArchive({db, now: Date.now, orderBinding});
  createSettlement({db, now: Date.now, binding: orderBinding, resolve: orderBinding.resolve, version: orderBinding.version});
  const prior = {...room, roomId: '9200', accountIds: [accountId, other]};
  const pending = {...room, roomId: '9201'};
  const insert = db.prepare('INSERT INTO td_session_archive VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1)');
  insert.run('marker', prior.roomId, awemeId, prior.anchorId, JSON.stringify(prior.accountIds),
    startedAt, endedAt, now, now, 1000, 2, 'seal');
  const settle = db.prepare("INSERT INTO td_settlement VALUES (?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,NULL,'pending','',0,NULL,NULL,0)");
  settle.run(pending.roomId, awemeId, room.anchorId, JSON.stringify(room.accountIds), startedAt, endedAt, now);
  const at = now + 6 * 86_400_000;
  const missingRooms = () => createActivityStore(db).unfinished(at).map(r => r.roomId);
  assert.deepEqual(missingRooms(), [prior.roomId, pending.roomId]);
  store.save(prior, accountId, [], checkpoint);
  store.save(pending, accountId, [], checkpoint);
  assert.deepEqual(missingRooms(), [prior.roomId]);
  store.save(prior, other, [], {...checkpoint, status: 'partial', reconciled: undefined});
  assert.deepEqual(missingRooms(), [prior.roomId]);
  store.save(prior, other, [], checkpoint);
  assert.deepEqual(missingRooms(), []);
  assert.deepEqual(createActivityStore(db).unfinished(now + 31 * 86_400_000), []);
});

test('项目改名同时提价保留金额，不外传项目名，目标年龄变化仍作干扰', t => {
  const {save, decisions, history} = fixture(t);
  save([{content_title: '修改', content_log: ['修改 项目出价: 450.00 -> 475.00', '修改 项目名称: 旧名称 -> 新名称']},
    {seconds: 5, content_title: '修改', content_log: ['修改 项目出价: 475 -> 490', '修改 目标: A -> B']}]);
  const result = decisions();
  assert.equal(result.events.length, 1);
  assert.equal(result.interference.length, 1);
  assert.deepEqual([result.events[0].previous, result.events[0].next], [45000, 47500]);
  assert.doesNotMatch(JSON.stringify(result), /名称/u);
  assert.deepEqual(history.candidates(room, now), {logs: 2, bid: 1, budget: 0,
    examples: [{at: when, action: 'bid', previous: 45000, next: 47500}]});
});

test('缺原场对象归属时其他时段相同户的唯一归属仅供查阅，冲突、越权及未来快照不能补证', t => {
  const {store, save, history} = fixture(t);
  save([project]);
  const offset = 86400000;
  const past = {...room, roomId: '949', startedAt: startedAt - offset, endedAt: endedAt - offset, identified: true, mature: true};
  const prior = {status: 'ok', through: past.endedAt - 1, reconciled: now - offset, last: now - offset};
  const entry = {at: when - offset, operator: '投手', title: '修改', objectId: projectId, objectType: '项目',
    objectName: '', changes: ['修改 项目出价: 430.00 -> 420.00']};
  store.save(past, accountId, [entry], prior);
  const review = at => history.decisions(past, permitted, at);
  assert.deepEqual(review(now - offset).events, []);
  assert.deepEqual(history.decisions(past, new Set(), now), missing);
  const result = review(now);
  assert.equal(result.availableAt, now);
  assert.equal(result.ownerEvidence, 'historical');
  assert.equal(result.complete, false);
  assert.equal(result.events.length, 1);
  assert.deepEqual(history.read(past, permitted, now).events, []);
  const alt = {...room, roomId: '998', awemeId: 'different'};
  store.remember({...alt, status: 'LIVING', endedAt: null}, accountId,
    {standard: [{id: projectId, awemeId: alt.awemeId}]}, when);
  store.save(alt, accountId, [], checkpoint);
  assert.deepEqual(review(now).events, []);
});

