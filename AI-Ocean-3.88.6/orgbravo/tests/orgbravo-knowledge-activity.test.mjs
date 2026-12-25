import assert from 'node:assert/strict';
import {hash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {archivedReceipt} from './helpers/control-history.mjs';
import {createSessionArchive} from '../src/orgbravo/archive.mjs';
import {activityKey, createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {createCenterStore} from '../src/orgbravo/center-store.mjs';
import {createCreationStore} from '../src/orgbravo/creation-center-store.mjs';
import {createKnowledgeActivity} from '../src/orgbravo/knowledge-activity.mjs';
import {operatorEvidence, validOperatorEvidence} from '../src/orgbravo/learning-operator-windows.mjs';
import {applyInterference} from '../src/orgbravo/learning-operators.mjs';
import {operationLogDetail, operationLogPage, operationLogWindow} from '../src/orgbravo/ocean-logs.mjs';
import {operationPlan, readEvidence} from '../src/orgbravo/operations-evidence.mjs';
import {initializeLeases} from '../src/orgbravo/operations-leases.mjs';
import {operationsStore} from '../src/orgbravo/operations-receipts.mjs';
import {createRoster} from '../src/orgbravo/roster.mjs';

const minute = 60_000;
const startedAt = Date.parse('2026-12-12T23:45:00+08:00'), endedAt = startedAt + 120 * minute;
const when = startedAt + 20 * minute, checkedAt = endedAt + 5 * minute, now = endedAt + 20 * minute;
const accountId = '981234567890123451', other = '981234567890123452';
const roomId = '981234567890123453', anchorId = '981234567890123454', awemeId = 'test_identity';
const room = {roomId, accountIds: [accountId], anchorId, awemeId, startedAt, endedAt, status: 'END',
  orderBinding: 'a'.repeat(64)};
const live = {...room, status: 'LIVING', endedAt: null, observedAt: when, [Symbol.for('orgbravo.orderBinding')]: room.orderBinding};
const checkpoint = {through: endedAt - 1, last: checkedAt, reconciled: checkedAt, status: 'ok'};
const permitted = new Set([accountId, other]);
const projectId = '981234567890123455', unitId = '981234567890123456', taskId = '981234567890123457';
const settings = {awemeId, enabled: true, bidField: 'cpa_bid', bidFen: 38000, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 880000};
const detail = {partial: false, materials: [], standard: [{...settings, id: projectId, projectId}],
  marketing: [{...settings, id: unitId, projectId: '91', parentEnabled: true}],
  tasks: [{id: taskId, projectId, enabled: true}]};
const missing = {complete: false, events: [], interference: []};
const raw = {advertiser_id: accountId, operator: '测试投手甲', object_type: '项目', object_id: projectId,
  object_name: '只供核验的名称', content_title: '修改', content_log: ['修改 项目出价: 380.00 -> 360.00'],
  create_time: '2026-12-13 00:05:00', opt_ip: '192.0.2.1'};

function page(entries) {
  const logs = entries.map(change => ({...raw, ...change}));
  const page_info = {page: 1, page_size: 20, total_number: logs.length, total_page: Math.ceil(logs.length / 20)};
  const parsed = operationLogPage({logs, page_info}, accountId, operationLogWindow(startedAt - 1000, endedAt));
  assert.equal(parsed.partial, false);
  return parsed.entries.map(item => item.row);
}

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const knowledge = createKnowledgeActivity({db});
  const read = () => knowledge.read(room, permitted, now);
  db.exec('PRAGMA query_only=ON');
  assert.deepEqual(read(), missing);
  db.exec('PRAGMA query_only=OFF');
  createCenterStore(db).directory([...permitted].map(accountId => ({accountId, name: null})), startedAt);
  const store = createActivityStore(db);
  store.remember(live, accountId, detail, startedAt);
  const save = entries => store.save(room, accountId, page(entries), checkpoint);
  return {db, read, knowledge, store, save};
}

function receipt(db, {source, sentAt, requestId, state, readBid, leaseId, unattributed}) {
  const target = {roomId, accountId, edition: 'standard', id: projectId, bidFen: 36000};
  const account = {accountId, awemes: [{awemeId}], detailAt: when, detail, stale: false};
  const snapshot = {company: 'orgbravo', version: '2.0', rooms: [live], accounts: [account], asOf: when};
  const plan = operationPlan(snapshot, target, source, sentAt);
  plan.policyVersion = 'b'.repeat(64);
  if (leaseId) plan.leaseId = leaseId;
  const control = operationsStore(db);
  control.reserve(requestId, 'device', control.owner, plan, sentAt - 1, sentAt + 10_000);
  assert.equal(control.claim(requestId, control.owner, sentAt), true);
  assert.equal(control.send(requestId, control.owner, 0, sentAt, sentAt + 10_000), true);
  if (state === 'pending') return;
  const after = {...detail, standard: [{...detail.standard[0], bidFen: readBid}]};
  const value = readEvidence(after, plan.identity);
  const observed = {observedAt: sentAt + 1400, value};
  const receipt = unattributed ? undefined : archivedReceipt(control.get(requestId), observed);
  assert.ok(control.settle(requestId, 1, state, observed, undefined, receipt));
}

const manual = {source: 'manual', sentAt: when + 150, requestId: '99900073001', state: 'verified', readBid: 36000};
const managed = {...manual, source: 'managed', leaseId: '99900073002'};
const linked = [taskId, '72', '73'].map(id => ({content_title: '修改定向调控任务(系统联动修改): ' + id + '(定向)',
  content_log: [id === '73' ? '修改 出价: 513.00 -> 486.00' : '修改 出价: 418.00 -> 396.00']}));

test('单场只读解析已归属的项目、单元与任务，跨日时间和金额精确，重复补录不增加样本且隐藏原文', t => {
  const {save, read, db} = fixture(t);
  const unit = {object_type: '单元', object_id: unitId};
  const entries = [{}, {...unit, content_log: ['日预算：1000.01元 → 2000.99元'], create_time: '2026-12-12 23:55:00'},
    {...unit, content_title: '暂停', content_log: ['修改 启停状态: 启用 -> 暂停'], create_time: '2026-12-13 00:06:00'},
    {content_title: '修改项目状态', content_log: ['暂停 → 正常'], create_time: '2026-12-13 00:07:00'},
    {object_type: '定向溢价任务', object_id: taskId, content_log: ['修改 增幅: 10% -> 15%'], create_time: '2026-12-13 00:08:00'}];
  save(entries);
  save(entries.toReversed());
  db.exec('PRAGMA query_only=ON');
  const result = read();
  assert.equal(result.complete, true);
  assert.deepEqual(result.interference, []);
  assert.deepEqual(result.events.map(row => [row.targetId, row.edition, row.action, row.previous, row.next]), [
    [unitId, 'marketing', 'budget', 100001, 200099], [projectId, 'standard', 'bid', 38000, 36000],
    [unitId, 'marketing', 'pause', true, false], [projectId, 'standard', 'enable', false, true], [taskId, 'task', 'adjust', 10, 15],
  ]);
  assert.ok(result.events.every(row => row.source === 'platform' && row.accountId === accountId &&
    row.roomId === roomId && row.until === row.at + 1000 && row.id.startsWith('ocean-')));
  assert.doesNotMatch(JSON.stringify(result), /投手甲|只供核验|192\.0\.2\.1|修改|operator|title|objectName/u);
  assert.deepEqual(createKnowledgeActivity({db}).read(room, permitted, now), result);
});

test('缺类型的修改项目状态只匹配本场智擎项目，单元、营销项目和旧归属分开处理', t => {
  const {save, read, db} = fixture(t);
  const status = {object_type: undefined, content_title: '修改项目状态', content_log: ['正常 → 暂停']};
  save([status, {...status, object_id: '91'}, {...status, object_id: unitId}, {...status, object_type: '智能项目'},
    {...status, content_title: '暂停'}, {...status, content_log: ['暂停 → 不可用']},
    {...status, object_type: '单元', object_id: unitId, content_title: '修改单元状态', create_time: '2026-12-13 00:06:00'},
    {...status, object_type: '项目', object_id: '91', create_time: '2026-12-13 00:07:00'}]);
  const result = read();
  assert.deepEqual(result.events.map(row => [row.targetId, row.edition, row.action, row.previous, row.next]), [
    [projectId, 'standard', 'pause', true, false], [unitId, 'marketing', 'pause', true, false],
    ['91', 'marketingProject', 'pause', true, false],
  ]);
  assert.equal(result.interference.length, 5);
  const tuples = JSON.parse(db.prepare('SELECT owners FROM td_activity_session').get().owners);
  db.prepare('UPDATE td_activity_session SET owners=?').run(JSON.stringify(tuples.map(([id, owner]) => [id, owner])));
  assert.deepEqual(read().events, [result.events[1], {...result.events[2], edition: 'project'}]);
  assert.equal(read().interference.length, 6);
});

test('大日志分行金额只读同一字段、有序的修改前和修改后，保留原详情', t => {
  const {save, read, store} = fixture(t);
  const summary = {...raw, second_log_id: '98', content_title: '修改预算', content_log: []};
  const {entries: [item]} = operationLogPage({logs: [summary],
    page_info: {page: 1, page_size: 20, total_number: 1, total_page: 1}}, accountId, operationLogWindow(startedAt, endedAt));
  const log = {...summary, content_log: ['修改前 100', '修改后 200']};
  const resolved = operationLogDetail({log}, accountId, item);
  assert.equal(resolved.partial, false);
  store.save(room, accountId, [resolved.row], checkpoint);
  const unit = {object_type: '单元', object_id: unitId, content_title: '修改单元出价',
    content_log: ['修改前 20.42元', '修改后 19.99元'], create_time: '2026-12-13 00:06:00'};
  const bad = [{content_title: '修改'}, {content_title: '修改项目预算'}, {content_title: '修改定向调控任务: 81(定向)'},
    {content_log: ['修改前 1', '修改前 2']}, {content_log: ['修改后 2', '修改前 1']},
    {content_log: ['修改前 1', '修改后 1']}, {content_log: ['修改前 1.234', '修改后 2']},
    {content_log: ['修改前 1', '修改后 2 预算']}, {content_log: ['修改前 1', '修改后 2', '备注']},
    {content_log: ['20.42 -> 19.99']}, {object_id: '999'}, {object_type: '标准单元'}];
  save([unit, ...bad.map(changes => ({...unit, create_time: '2026-12-13 00:07:00', ...changes}))]);
  const result = read();
  assert.deepEqual(result.events.map(row => [row.edition, row.action, row.previous, row.next]), [
    ['standard', 'budget', 10000, 20000], ['marketing', 'bid', 2042, 1999],
  ]);
  assert.equal(result.interference.length, bad.length);
  assert.deepEqual([...store.read(room, accountId, endedAt - 1)].at(-1).changes, log.content_log);
});

test('明确的智能调价来源只记干扰，不因操作人包含“智能”二字就判断自动调价', t => {
  const {save, read} = fixture(t);
  const automatic = ['智能', '智能调价', '智能出价', '智能调控', '智能投放', '智能优化', '智能助手'];
  save([...automatic.map(operator => ({operator})), {operator: '测试投手智能甲'}]);
  const result = read();
  assert.deepEqual(result.events.map(row => row.source), ['platform']);
  assert.equal(result.interference.length, automatic.length);
});

test('明确的修改项目出价标题兼容同秒多任务联动，不改变原日志或重复认领回响', t => {
  const parent = {content_title: '修改项目出价'};
  for (const operator of ['测试投手甲', 'API']) {
    const {save, read, db, store} = fixture(t);
    if (operator === 'API') receipt(db, manual);
    const entries = [parent, ...linked].map(row => ({...row, operator}));
    save(entries);
    save(entries.toReversed());
    const result = read();
    assert.deepEqual(result.interference, []);
    assert.deepEqual(result.events.map(row => [row.source, row.edition, row.action, row.previous, row.next]),
      [[operator === 'API' ? 'manual' : 'platform', 'standard', 'bid', 38000, 36000]]);
    assert.deepEqual([...store.read(room, accountId, endedAt - 1)].map(row => row.title),
      entries.map(row => row.content_title));
  }
});

test('联动任务号重复、前后溢价不符、手动任务、其他层级或多个父调整时保留干扰', t => {
  const parent = {content_title: '修改项目出价'};
  const [first, second] = linked;
  const conflicting = [{...second, content_log: ['修改 出价: 418.00 -> 399.00']},
    {...second, content_log: ['修改 预算: 418.00 -> 396.00']}, {...second, content_log: []},
    {...second, content_log: ['修改 出价: 418.00 -> 396.00', '备注']}, first,
    {...second, content_title: '修改定向调控任务: 72(定向)'}, parent];
  for (const extra of conflicting) {
    const {save, read} = fixture(t);
    save([parent, first, extra]);
    assert.equal(read().interference.length, extra === parent ? 1 : 2);
  }
  for (const different of [{operator: '投手乙'}, {object_id: '91'}, {create_time: '2026-12-13 00:06:00'}]) {
    const {save, read} = fixture(t);
    save([parent, {...first, ...different}]);
    assert.equal(read().interference.length, 1);
  }
});

test('系统联动不新增调整，系统、未归属、缺值、多字段、文案歧义和调幅超界仅记录干扰区间', t => {
  const {save, read, store} = fixture(t);
  const blocked = [{object_id: '999'}, {operator: ''}, {operator: '系统自动执行'}, {operator: 'API'},
    {content_log: []}, {content_log: ['预算 1 → 2', '出价 3 → 4']}, {content_log: ['出价 1.001 → 3']},
    {content_log: ['出价 0 → 2']}, {content_log: ['出价 3 → 3']}, {content_log: ['备注：修改 项目出价: 380.00 -> 360.00']},
    {content_title: '修改预算'}, {object_type: '定向调控任务', object_id: taskId, content_log: ['增幅 10% → 20%']},
    {object_type: '素材'}, {object_id: null}];
  save([{}, ...linked, ...blocked.map(row => ({...row, create_time: '2026-12-13 00:06:00'}))]);
  const result = read();
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].at, when);
  assert.deepEqual([result.events[0].edition, result.events[0].previous, result.events[0].next], ['standard', 38000, 36000]);
  assert.deepEqual(result.interference, blocked.map(() => ({at: when + minute, until: when + minute + 1000})));
  const original = [...store.read(room, accountId, endedAt - 1)].at(-1);
  assert.equal(original.title, '修改（联动 3 个任务）');
  assert.equal(original.changes.length, 7);
  assert.ok(!Object.hasOwn(original, 'ownerType'));
});

test('标准版父项目保留独立版别，旧归属继续待核', t => {
  const {save, read, db, store} = fixture(t);
  save([{}, {object_id: '91', create_time: '2026-12-13 00:06:00'}]);
  assert.deepEqual(read().events.map(row => row.edition), ['standard', 'marketingProject']);
  const known = db.prepare('SELECT owners FROM td_activity_session').get();
  const tuples = JSON.parse(known.owners);
  assert.deepEqual(tuples.find(([id]) => id === '91'), ['91', awemeId, 'marketingProject']);
  db.prepare('UPDATE td_activity_session SET owners=?').run(JSON.stringify(tuples.map(([id, owner]) => [id, owner])));
  store.remember(live, accountId, detail, when);
  assert.deepEqual(read().events.map(row => row.edition), ['project', 'project']);
  const logs = [...store.read(room, accountId, endedAt - 1)];
  assert.ok(logs.every(row => row.scope === 'room' && !Object.hasOwn(row, 'ownerType')));
});

test('本场手动调控以独立回读为准，平台回响不重复，合并后的区间包含原发送、读回与整秒', t => {
  const {save, read, db} = fixture(t);
  save([]);
  receipt(db, manual);
  const prior = read();
  assert.equal(prior.events.length, 1);
  const [event] = prior.events;
  assert.match(event.id, /^manual-[a-f0-9]{64}$/u);
  assert.deepEqual(event, {id: event.id, accountId, roomId, source: 'manual', targetId: projectId,
    edition: 'standard', at: manual.sentAt, until: manual.sentAt + 1401, action: 'bid', previous: 38000, next: 36000});
  save([{operator: 'API'}, {operator: 'API', content_title: '修改定向调控任务(系统联动修改): ' + taskId + '(定向)',
    content_log: ['修改 出价: 418.00 -> 396.00']}]);
  const result = read();
  assert.deepEqual(result, {complete: true, events: [{...event, at: when}], interference: []});
  assert.doesNotMatch(JSON.stringify(result), /99900073001|device|operations/u);
});

test('托管回响、回读与原请求不符、订单身份变化或核验待定时不得形成投手样本', t => {
  for (const changes of [{source: 'managed'}, {readBid: 36001}, {state: 'pending'}, {binding: 'b'.repeat(64)}]) {
    const {save, knowledge, db} = fixture(t);
    save([{}]);
    receipt(db, {...manual, ...changes});
    const result = knowledge.read({...room, orderBinding: changes.binding ?? room.orderBinding}, permitted, now);
    const until = changes.state === 'pending' ? endedAt : manual.sentAt + 1401;
    assert.deepEqual(result, {complete: true, events: [], interference: [{at: when, until}]});
  }
});

test('同值但来源不明的手动或托管操作只算干扰，不能计为投手样本或托管实绩', t => {
  for (const setting of [manual, managed]) {
    const {save, read, db, knowledge} = fixture(t);
    receipt(db, {...setting, unattributed: true});
    save([{operator: 'API'}]);
    for (const report of [read(), knowledge.decisions(room, permitted, now)]) {
      assert.equal(report.complete, true);
      assert.deepEqual(report.events, []);
      assert.deepEqual(report.interference, [{at: when, until: setting.sentAt + 1401}]);
    }
  }
});

test('仅已核实托管回执以请求摘要标识自身干扰，单条相符回响仍归并，歧义时撤销标识', t => {
  const {save, read, db} = fixture(t);
  save([]);
  receipt(db, managed);
  const requestHash = hash('sha256', managed.requestId);
  const until = managed.sentAt + 1401;
  assert.deepEqual(read(), {complete: true, events: [], interference: [{at: managed.sentAt, until, requestHash}]});
  save([{operator: 'API'}]);
  assert.deepEqual(read(), {complete: true, events: [], interference: [{at: when, until, requestHash}]});
  assert.doesNotMatch(JSON.stringify(read()), /99900073001|99900073002|device|operations/u);
  save([{operator: '另一投手'}]);
  assert.deepEqual(read(), {complete: true, events: [], interference: [{at: when, until},
    {at: when, until: when + 1000}]});
});

test('中心托管回执经过窗口传到本机，仅同请求的已核实决策点可以排除自身干扰', t => {
  const {save, read, db} = fixture(t);
  receipt(db, managed);
  save([{operator: 'API'}]);
  const session = {...room, binding: room.orderBinding, identified: true, mature: true, complete: true,
    observedAt: now, ordersAt: now, evidenceAt: now, sessionSpendFen: 5000, orderCount: 3,
    paired: {firstAt: endedAt, through: endedAt, spendFen: 5000, orderCount: 3, unmatchedSpendFen: 0}};
  const own = {pointId: 'own', kind: 'managed', phase: 'verified', requestId: managed.requestId};
  const actions = [own, {...own, pointId: 'other', requestId: '555'}, {...own, pointId: 'pending', phase: 'unconfirmed'}];
  function compare() {
    const data = operatorEvidence({session, facts: [session], ...read(), at: now});
    assert.ok(data.complete && validOperatorEvidence(data, session, now));
    const samples = ['own', 'observe', 'other', 'pending'].map(id => ({id, through: when - minute,
      durationMs: 10 * minute, confounded: false}));
    applyInterference(samples, actions, data);
    return samples.map(row => row.confounded);
  }
  assert.deepEqual(compare(), [false, true, true, true]);
  save([{operator: '系统', create_time: '2026-12-13 00:07:00'}]);
  assert.deepEqual(compare(), [true, true, true, true]);
});

test('待核、归属或回读不符、缺步骤、时段错开及同期目标冲突的托管干扰不附请求摘要', t => {
  for (const fault of ['pending', 'mismatch', 'identity', 'binding', 'steps', 'delay', 'conflict']) {
    const {save, db, read} = fixture(t);
    const logs = {conflict: [{content_log: ['修改 项目出价: 380.00 -> 330.00']}], delay: [{create_time: '2026-12-13 00:06:00'}]};
    save(logs[fault] ?? []);
    receipt(db, {...managed, state: fault === 'pending' ? 'pending' : 'verified', readBid: fault === 'mismatch' ? 35000 : 36000});
    const plan = JSON.parse(db.prepare('SELECT plan FROM td_control_receipt').get().plan);
    if (fault === 'identity') plan.identity.anchorId = '998';
    if (fault === 'binding') plan.orderBinding = 'f'.repeat(64);
    if (fault === 'steps') plan.layers.push('project');
    db.prepare('UPDATE td_control_receipt SET plan=?').run(JSON.stringify(plan));
    const result = read();
    assert.equal(result.complete, true, fault);
    assert.deepEqual(result.events, [], fault);
    assert.equal(result.interference.length, fault === 'conflict' ? 2 : 1, fault);
    assert.ok(result.interference.every(item => !Object.hasOwn(item, 'requestHash')), fault);
  }
});

test('一层智擎和两层标准版创建均须全部核实，摘要仅覆盖本请求，独立平台日志仍为干扰', t => {
  for (const edition of ['standard', 'marketing']) {
    const {save, db, read} = fixture(t);
    save([{operator: '系统', content_title: '新增', object_id: '1001', content_log: ['新增 项目']}]);
    const {requestId} = managed;
    operationsStore(db);
    initializeLeases(db);
    let at = when;
    const center = createCreationStore(db, () => at);
    const target = {roomId, accountId, edition};
    const layers = edition === 'standard' ? ['project'] : ['project', 'promotion'];
    const plan = {source: 'managed', target, layers, grantId: 'one', original: [projectId, unitId, taskId],
      template: {templateId: 'template', awemeId, fingerprint: 'c'.repeat(64), budgetFen: 500000, bidFen: null},
      identity: {company: 'orgbravo', ...target, anchorId, awemeId, startedAt}};
    const row = center.reserve('device', requestId, plan, at + minute);
    const current = () => center.lookup({principal: 'device'}, {...target, requestId, operation: 'review'});
    const issued = [];
    for (const layer of layers) {
      at += 100;
      const parentId = layer === 'project' ? null : '1001';
      const confirm = () => assert.equal(current().state, parentId ? 'pending' : 'checking');
      assert.ok(center.permit(row, plan, {requestId, layer, parentId}, confirm));
      assert.equal(current().state, 'pending');
      assert.deepEqual(read().interference.map(item => item.requestHash), [undefined, undefined]);
      issued.push({layer, id: parentId ? '1002' : '1001', createStatus: 'received', enabled: false,
        budgetFen: parentId ? null : plan.template.budgetFen, verifiedAt: at});
    }
    at += 100;
    center.finish(requestId, plan, {state: 'verified', enabled: false, layers: issued, projectId: '1001',
      promotionId: edition === 'marketing' ? '1002' : null}, false, false);
    const {state, sentAt} = center.ticket(requestId);
    assert.equal(state, 'verified');
    assert.equal(sentAt, when + 100);
    assert.deepEqual(read(), {complete: true, events: [], interference: [{at: when, until: when + 1000},
      {at: sentAt, until: at + 1, requestHash: hash('sha256', requestId)}]});
    db.prepare("UPDATE td_control_receipt SET observed=json_set(observed,'$.projectId',?)").run(projectId);
    assert.deepEqual(read().interference.map(item => item.requestHash), [undefined, undefined]);
  }
});

test('同一对象在操作期间记录了不同的目标值，两项均为干扰，不认领为人工调整', t => {
  const {save, read, db} = fixture(t);
  receipt(db, manual);
  save([{content_log: ['修改 项目出价: 380.00 -> 370.00']}]);
  assert.deepEqual(read(), {complete: true, events: [], interference: [
    {at: when, until: when + 1000}, {at: manual.sentAt, until: manual.sentAt + 1401},
  ]});
});

test('多个可能的回响、自动规则与不一致的版别不能合并为单次已核实人工', t => {
  for (const entries of [[{operator: '系统'}], [{operator: 'API'}, {operator: '其他投手'}],
    [{object_type: '单元', content_log: ['修改 出价: 380 -> 360']}], [{operator: '未知'}]]) {
    const {save, read, db} = fixture(t);
    receipt(db, manual);
    save(entries);
    const {events, interference} = read();
    assert.deepEqual(events, []);
    assert.equal(interference.length, 2);
  }
});

test('全户授权与完整核验缺一不可，补齐后恢复，撤权和目录中其他场次同户拒绝均立即生效', t => {
  const {save, store, knowledge} = fixture(t);
  const multi = {...room, accountIds: [accountId, other]};
  const read = () => knowledge.read(multi, permitted, now);
  save([{}]);
  assert.deepEqual(read(), missing);
  for (const fault of [{status: 'partial'}, {complete: false}, {truncated: true}, {through: endedAt - 2},
    {reconciled: checkedAt - 1}, {reconciled: now + 1}, {last: now + 1}]) {
    store.save(multi, other, [], {...checkpoint, ...fault});
    assert.deepEqual(read(), missing);
  }
  store.save(multi, other, [], checkpoint);
  assert.equal(read().events.length, 1);
  assert.deepEqual(knowledge.read(multi, new Set([accountId]), now), missing);
  assert.deepEqual(knowledge.read(multi, permitted, checkedAt - 1), missing);
  assert.deepEqual(knowledge.read(multi, permitted, now + 31 * 86_400_000), missing);
  const next = {...multi, roomId: '991', startedAt: endedAt, endedAt: endedAt + minute};
  store.save(next, other, [], {...checkpoint, status: 'denied', retry: now + 1000});
  assert.deepEqual(read(), missing);
});

test('同户同抖音号的场次重叠时拒绝两场，相邻场次仅按开播含、下播不含取原场日志', t => {
  const {save, store, knowledge, read} = fixture(t);
  save([{}, {create_time: '2026-12-12 23:44:59'}, {create_time: '2026-12-12 23:45:00'},
    {create_time: '2026-12-13 01:45:00'}]);
  const simultaneous = {...room, roomId: '992', startedAt: startedAt + minute};
  store.remember({...simultaneous, status: 'LIVING', endedAt: null}, accountId, detail, when);
  store.save(simultaneous, accountId, page([{}]), checkpoint);
  assert.deepEqual(read(), missing);
  assert.deepEqual(knowledge.read(simultaneous, permitted, now), missing);
  const prior = {...room, roomId: '993', startedAt: startedAt - minute, endedAt: startedAt};
  const priorCheckpoint = {...checkpoint, through: startedAt - 1};
  store.remember({...prior, status: 'LIVING', endedAt: null}, accountId, detail, prior.startedAt);
  store.save(prior, accountId, page([{create_time: '2026-12-12 23:44:59'}, {create_time: '2026-12-12 23:45:00'}]), priorCheckpoint);
  assert.deepEqual(knowledge.read(prior, permitted, now).events.map(row => row.at), [startedAt - 1000]);
});

test('按原身份核对归属和行时间，外户、错绑、损坏与重复会话不得生成有效样本', t => {
  const {db, read, store, save, knowledge} = fixture(t);
  const foreign = {...detail, standard: [{...detail.standard[0], awemeId: 'foreign'}]};
  store.remember(live, accountId, foreign, when);
  save([{}]);
  assert.deepEqual(read(), {complete: true, events: [], interference: [{at: when, until: when + 1000}]});
  for (const change of [{anchorId: '995'}, {awemeId: 'foreign'}, {startedAt: startedAt - 1},
    {company: 'foreign'}, {demo: true}, {status: 'LIVING'},
    {endedAt: endedAt + 1}, {accountIds: [accountId, accountId]}]) {
    assert.deepEqual(knowledge.read({...room, ...change}, permitted, now), missing);
  }
  const {value} = db.prepare('SELECT value FROM td_activity_record').get();
  const row = JSON.parse(value);
  for (const change of [{accountId: other}, {source: 'automatic'}, {at: when + 1000}, {id: 'x'}]) {
    db.prepare('UPDATE td_activity_record SET value=?').run(JSON.stringify({...row, ...change}));
    assert.deepEqual(read(), missing);
  }
  db.prepare('UPDATE td_activity_record SET value=?').run(value);
  db.prepare('UPDATE td_activity_session SET checkpoint=? WHERE identity=?').run('{', activityKey(room, accountId));
  assert.deepEqual(read(), missing);
});

test('跨户明细无法为本户日志建立对象归属，同编号项目与单元的冲突也不推断版别', t => {
  const {save, read, store} = fixture(t);
  const foreign = {id: '992', accountId: other, awemeId};
  store.remember(live, accountId, {marketing: [foreign, {id: projectId, awemeId}]}, when);
  store.remember(live, accountId, {accountId: other, standard: [{id: '993', awemeId}]}, when);
  save([{}, {object_id: foreign.id, object_type: '单元', content_log: ['出价 1 → 2']}, {object_id: '993'}]);
  const result = read();
  assert.deepEqual(result.events, []);
  assert.equal(result.interference.length, 3);
});

test('完整标记存在但日志行已遗失时不接受其余事件，损坏记录也不能充当无操作的证明', t => {
  const {save, read, db} = fixture(t);
  save([{}, {operator: '系统', create_time: '2026-12-13 00:06:00'}]);
  const before = read();
  assert.equal(before.events.length, 1);
  assert.equal(before.interference.length, 1);
  db.prepare('DELETE FROM td_activity_record WHERE at=?').run(when + minute);
  assert.deepEqual(read(), missing);
});

test('事件超过上限整批撤回，不能用截断片段证明窗口无干扰', t => {
  const {store, read} = fixture(t);
  const [entry] = page([{}]);
  const rows = Array.from({length: 128}, (_, i) => ({...entry, at: when + i * 1000}));
  store.save(room, accountId, rows, checkpoint);
  assert.equal(read().events.length, 128);
  store.save(room, accountId, [{...entry, at: when - 1000}], checkpoint);
  assert.deepEqual(read(), missing);
});

test('已有归档和回执补建检索索引时数据不变，无同户操作表的重叠归档仍会阻止跨场归因', t => {
  const {save, read, db} = fixture(t);
  receipt(db, manual);
  save([{}]);
  const clock = () => now;
  const {orderBinding} = createRoster({db, now: clock, orderNames: {[awemeId]: '合成业务甲'}, anchorLabels: {}});
  const archive = createSessionArchive({db, now: clock, orderBinding});
  const state = {company: 'orgbravo', version: '2.0', asOf: now, accounts: [{accountId, awemes: [{awemeId}]}],
    health: {directoryReady: true, ordersEnabled: true, directoryAt: now, directory: {accounts: 1, awemes: 1, rooms: 1}}};
  const closed = {...room, observedAt: now, ordersAt: now, sessionSpendFen: 200, orderCount: 1, partial: false,
    spendByAccount: [{accountId, at: now, fen: 200}],
    costBasis: {firstAt: endedAt, through: endedAt, spendFen: 200, orderCount: 1, unmatchedSpendFen: 0}};
  archive.record({...state, rooms: [closed]});
  const rows = () => ['td_control_receipt', 'td_session_archive'].map(table => db.prepare('SELECT * FROM ' + table).all());
  const expected = rows();
  assert.deepEqual(expected.map(rows => rows.length), [1, 1]);
  db.exec('DROP INDEX td_control_sent_by_account; DROP INDEX td_session_archive_anchor; DROP INDEX td_session_archive_aweme');
  const before = read();
  assert.equal(before.events.length, 1);
  operationsStore(db);
  createSessionArchive({db, now: clock, orderBinding});
  assert.deepEqual(rows(), expected);
  assert.deepEqual(read(), before);
  archive.record({...state, rooms: [{...closed, roomId: '999'}]});
  assert.equal(rows()[1].length, 2);
  assert.deepEqual(read(), missing);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});
