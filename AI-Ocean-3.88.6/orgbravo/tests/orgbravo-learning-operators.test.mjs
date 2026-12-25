import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {verifiedJudgment} from '../src/orgbravo/advice.mjs';
import {buildAnalysis} from '../src/orgbravo/client-analysis.mjs';
import {reviewRequest, reviewResult} from '../src/orgbravo/learning-model.mjs';
import {reviewProposal} from '../src/orgbravo/learning-review.mjs';
import {historicalEvidence, operatorEvidence} from '../src/orgbravo/learning-operator-windows.mjs';
import {goal, minute, operatorStudy, roomNumber, targetId} from './orgbravo-learning-operator-history-fixture.mjs';

const accountIds = ['10123456', '10123457'];
const [accountId] = accountIds;
const awemeId = '成本与单量验证';
const learningKey = randomBytes(32).toString('hex');
const signal = new AbortController().signal;
const {firstAction, view, openNotebook} = operatorStudy({start: Date.parse('2026-11-01T07:00:00+08:00'), accountIds, awemeId,
  anchorId: '5000043', anchorName: '学习验收', learningKey});

async function notebook(t) {
  const dir = await mkdtemp(join(tmpdir(), 'td-operator-study-'));
  const data = openNotebook({dir, scope: randomBytes(32).toString('hex')});
  t.after(async () => {
    data.closeDb();
    await rm(dir, {recursive: true, force: true});
  });
  return data;
}

test('逐场学习投手调整，按独立场次举证、评分、反查，历史辅助只读复用，缩权立即隐藏', async t => {
  const f = await notebook(t);
  let id;
  for (let n = 1; n <= 5; n++) {
    f.open(n);
    const {data, apply} = f.close(n, n === 5 ? 0 : 3, n % 2 === 1);
    const report = data({});
    assert.equal(report.rooms[0].windows[0].status, 'ready');
    assert.deepEqual(f.service.operators.pending(roomNumber(n)), [roomNumber(n)]);
    assert.ok(apply(report));
    const sequence = f.store.sequence();
    assert.ok(apply(report));
    assert.equal(f.store.sequence(), sequence);
    assert.deepEqual(f.service.operators.pending(roomNumber(n)), []);
    const overview = await f.request('overview');
    const card = overview.cards.find(row => row.operator && row.stance === 'within');
    id ??= card.id;
    assert.equal(card.id, id);
    assert.deepEqual([card.support, card.against, card.independent], [Math.min(3, n - 1), Number(n === 5), n - 1]);
    assert.equal(card.score === null, n === 1);
    assert.equal(card.eligible, n >= 4);
    const session = overview.sessions.find(row => row.roomId === roomNumber(n));
    const role = n === 1 ? 'source' : n === 5 ? 'against' : 'support';
    assert.ok(session.contributionCounts[role]);
    assert.equal(session.contributionCounts.id, id);
    if (role === 'support') assert.match(session.takeaway, /^支持 · /u);
    assert.ok(session.takeaway);
    if (n === 5) {
      assert.match(session.takeaway, /反例.*零实单.*达标判断相反/u);
      assert.match(session.takeaway, /操作前约 10 分钟 10\.00 元\/单，操作后约 11 分钟 消耗 27\.00 元，零实单/u);
      assert.doesNotMatch(session.takeaway, /整场消耗/u);
      assert.equal(overview.cards.filter(row => row.operator).length, 1);
    } else assert.match(session.takeaway, /操作前约 10 分钟 10\.00 元\/单，操作后约 11 分钟 9\.00 元\/单/u);
    assert.deepEqual(session.operatorSummary, {total: 1, comparable: 1, complete: true, used: 1});
    const detail = await f.detail(n);
    assert.equal(session.takeaway, detail.session.takeaway);
    assert.match(detail.session.review.correct, /1 笔纳入本场验证/u);
    assert.equal(detail.session.manual, n % 2 === 1);
    assert.equal(detail.session.manualMark, false);
    const hit = detail.contributions.find(item => item.id === id);
    assert.equal(hit.role, role);
    assert.equal(hit.evidence[0].operatorAt, firstAction(n));
    assert.equal(hit.evidence[0].spendFen, 2700);
    assert.equal(hit.evidence[0].orders, n === 5 ? 0 : 3);
    assert.equal(detail.operatorWindows[0].before.costFen, 1000);
    assert.equal(detail.operatorWindows[0].after.costFen, n === 5 ? null : 900);
    if (n === 5) {
      const roomId = roomNumber(n);
      const source = {session: {...f.store.get('session', roomId), ...f.store.get('annotation', roomId), manual: true, manualMark: false},
        samples: f.store.list('sample', {roomId}), decisions: f.store.list('decision', {roomId}), operatorWindows: detail.operatorWindows};
      const response = {text: JSON.stringify({correct: null, incorrect: 1, alternatives: 'compare', confounders: 'manual',
        invalidation: 'conditions', proposal: 1})};
      const reviewed = reviewResult(response, source);
      assert.equal(source.samples[reviewed.proposalPosition].operatorId, detail.operatorWindows[0].id);
      assert.deepEqual(reviewProposal(source, reviewed, detail.contributions),
        {links: [{id: hit.id, version: hit.version, role: 'against', windowRole: 'against'}]});
      assert.equal(reviewProposal(source, reviewed, []), null);
      assert.ok(!reviewRequest(source).input.includes('proposalPosition'));
    }
    assert.doesNotMatch(JSON.stringify(detail), new RegExp(learningKey));
    if (n === 1) {
      const roomId = roomNumber(n);
      const review = reviewRequest({session: {...f.store.get('session', roomId), ...f.store.get('annotation', roomId),
        manual: true, manualMark: false},
        decisions: f.store.list('decision', {roomId}), samples: f.store.list('sample', {roomId}), operatorWindows: detail.operatorWindows});
      assert.ok(review.input.includes('"operator":true'));
      for (const value of [roomId, targetId, learningKey, awemeId, accountId]) assert.ok(!review.input.includes(value));
    }
  }
  f.restart();
  const {lifecycle} = await f.request('versions', {id});
  assert.equal(lifecycle.total, 5);
  assert.equal(lifecycle.events[0].roomId, roomNumber(5));
  assert.ok(lifecycle.events[0].delta < 0);
  const [fifth, fourth] = lifecycle.events;
  assert.equal(fifth.previousScore, fourth.after.score);
  assert.equal(fifth.previousScore - fifth.before.score, 1);
  assert.equal(fifth.after.score - fifth.before.score, fifth.delta);
  f.open(6);
  const room = f.state.rooms[0];
  const begin = () => f.service.begin({kind: 'analysis', room, accountId: null, edition: 'room', paired: true,
    input: '{}', ...goal});
  const disabled = begin();
  await disabled.compare({action: 'observe', edition: 'room', signal});
  assert.equal(disabled.operatorInsight(), '');
  const {session} = await f.detail(6);
  await f.request('settings', {roomId: room.roomId, roomToken: session.roomToken, history: true, updatedAt: 0});
  const enabled = begin();
  await enabled.compare({action: 'observe', edition: 'room', signal});
  const text = enabled.operatorInsight();
  assert.match(text, /第 1 版，按本场条件评分 \d+ 分/u);
  assert.match(text, /380\.00 元.*360\.00 元.*3 场支持.*1 场反例/u);
  assert.ok(!text.includes(awemeId));
  enabled.record({action: 'observe', phase: 'observed', reason: '本场观察'});
  const [decision] = (await f.detail(6)).decisions;
  assert.equal(decision.policyVersion, 'td-learning-3');
  assert.equal(decision.operatorReference.id, id);
  f.observe({...f.state, controlAccountIds: [accountId]});
  const hidden = await f.detail(1);
  assert.deepEqual(hidden.operatorWindows, []);
  assert.equal(hidden.session.operatorSummary, null);
  assert.equal((await f.detail(6)).decisions[0].operatorReference, undefined);
  assert.match((await f.detail(6)).decisions[0].comparison, /不在当前授权范围/u);
  assert.ok(!(await f.request('overview')).cards.some(row => row.operator));
  await assert.rejects(f.request('versions', {id}), {status: 403});
  assert.equal(enabled.operatorInsight(), '');
  assert.ok(!(await readFile(join(f.dir, 'learning.sqlite'))).includes(Buffer.from('adjustment-1')));
});

test('缺失中心时点使用本机同期读数，标注干扰及恢复、订单订正后均重核，未记录操作前目标不参与验证', async t => {
  const f = await notebook(t);
  f.open(1);
  const {data, apply} = f.close(1, 3, true);
  const missing = data({facts: []});
  assert.equal(missing.rooms[0].windows[0].status, 'unavailable');
  assert.ok(apply(missing));
  const initial = await f.detail(1);
  assert.equal(initial.operatorWindows[0].status, 'ready');
  const {session} = initial;
  const tag = {roomId: session.roomId, roomToken: session.roomToken, ...goal, product: '', promotion: false, note: ''};
  const edited = await f.request('annotate', {...tag, manual: true, updatedAt: session.updatedAt});
  assert.equal(edited.sessions[0].operatorSummary.used, 0);
  assert.equal(edited.cards.find(row => row.operator).status, 'paused');
  await f.request('annotate', {...tag, manual: false, updatedAt: edited.sessions[0].updatedAt});
  assert.equal((await f.detail(1)).session.operatorSummary.used, 1);
  f.observe(view(1, 56, 8500, 11));
  const corrected = await f.detail(1);
  assert.deepEqual(corrected.operatorWindows, []);
  assert.match(corrected.operatorNote, /订正/u);
  assert.equal(f.store.list('sample', {roomId: roomNumber(1)}).find(row => row.operator).confounded, true);
  f.observe(view(2, 5, 1000, 1));
  const second = f.close(2, 3, false);
  assert.ok(second.apply(second.data({})));
  f.service.saveGoal(roomNumber(2), goal);
  const after = await f.detail(2);
  assert.equal(after.session.operatorSummary.used, 0);
  assert.match(after.operatorNote, /操作前/u);
  assert.equal(f.store.list('sample', {roomId: roomNumber(2)}).length, 0);
});

test('过期、串场、异常金额、重复与干扰证据不得污染已核实窗口，当前归档撤回时停止引用', async t => {
  const f = await notebook(t);
  f.open(1);
  const {data, apply} = f.close(1, 3, false);
  const clean = data({});
  assert.ok(apply(clean));
  const sequence = f.store.sequence();
  for (const mutate of [
    data => { data.asOf -= 6 * minute; },
    data => { data.rooms.push(data.rooms[0]); },
    data => { data.rooms[0].learningKey = randomBytes(32).toString('hex'); },
    data => { data.rooms[0].accountIds = [accountId]; },
    data => { data.rooms[0].roomId = roomNumber(2); },
    data => { data.rooms[0].windows[0].after.spendFen++; },
    data => { data.rooms[0].windows.push(data.rooms[0].windows[0]); },
    data => { data.rooms[0].windows[0].operator = '外来字段'; },
    data => { data.rooms[0].interference.push({at: firstAction(1), until: firstAction(1) + 1}); },
  ]) {
    const bad = structuredClone(clean);
    mutate(bad);
    assert.equal(apply(bad), false, String(mutate));
    assert.equal(f.store.sequence(), sequence);
  }
  assert.ok(apply({...clean, rooms: []}));
  const overview = await f.request('overview');
  assert.equal(overview.cards.find(card => card.operator).status, 'paused');
  assert.equal(overview.sessions[0].operatorSummary.used, 0);
});

test('订正后本机独立核对投手操作，中心返回可比较结果也只展示观测，重启和缩权后不恢复旧验证', async t => {
  const f = await notebook(t);
  f.observe(view(1, 3, 700, 2));
  f.observe(view(1, 4, 900, 1));
  f.open(1);
  const {input, data, apply} = f.close(1, 3, true);
  const detail = async () => {
    const result = await f.detail(1);
    assert.deepEqual(result.session.operatorSummary, {total: 1, comparable: 0, complete: false, used: 0});
    assert.match(result.operatorNote, /订正.*未纳入经验验证/u);
    assert.equal(result.operatorWindows[0].status, 'unavailable');
    assert.deepEqual([result.operatorWindows[0].before.costFen, result.operatorWindows[0].after.costFen], [1000, 900]);
    assert.deepEqual(result.operatorHistory, []);
    assert.ok(!f.store.list('sample', {roomId: roomNumber(1)}).some(row => row.operator));
  };
  await detail();
  const report = data({});
  Object.assign(report.rooms[0], historicalEvidence(input));
  assert.equal(report.rooms[0].windows[0].status, 'ready');
  assert.ok(apply(report));
  await detail();
  const conflict = structuredClone(report);
  const {after} = conflict.rooms[0].windows[0];
  after.spendFen += after.orders;
  after.costFen++;
  assert.equal(apply(conflict), false);
  f.restart();
  f.observe(view(1, 56, 8500, 10));
  await detail();
  f.observe({...f.state, controlAccountIds: [accountId]});
  assert.deepEqual((await f.detail(1)).operatorWindows, []);
});

test('首次收到空的未完成日志即暂停场次验证，补齐后再按真实证据判断', async t => {
  const f = await notebook(t);
  for (let n = 1; n <= 4; n++) {
    f.open(n);
    const {apply, data} = f.close(n, 3, false, true);
    if (n < 4) {
      assert.ok(apply(data({events: []})));
      continue;
    }
    const at = firstAction(n) - minute;
    const observation = () => f.store.list('sample', {roomId: roomNumber(n)}).find(row => row.through === at);
    assert.equal(observation().confounded, false);
    assert.ok(apply(data({events: [], complete: false})));
    assert.equal(observation().confounded, true);
    assert.match((await f.detail(n)).operatorNote, /补齐前/u);
    assert.ok((await f.request('overview')).cards.every(card => !card.eligible));
    f.restart();
    f.observe(view(n, 56, 8500, 10));
    assert.equal(observation().confounded, true);
    assert.ok(apply(data({events: []})));
    assert.equal(observation().confounded, false);
    assert.ok((await f.request('overview')).cards.some(card => card.eligible && card.support === 3));
    assert.ok(apply(data({})));
    assert.equal(observation().confounded, true);
  }
});

test('调价后整段实单仅供投手验证，不兼作普通观察，后续独立结果保留', async t => {
  const f = await notebook(t);
  for (let n = 1; n <= 4; n++) {
    f.observe(view(n, 5, 1000, 1));
    f.observe(view(n, 7, 1200, 1));
    assert.ok(f.service.inheritGoal(f.state.rooms[0], goal));
    const {input, apply, data} = f.close(n, 3, false);
    const {roomId, startedAt} = input.session;
    assert.ok(apply(data({})));
    const samples = f.store.list('sample', {roomId});
    const rows = samples.filter(row => row.through === startedAt + 17 * minute);
    assert.equal(rows.length, 2);
    assert.equal(rows.find(row => row.operator).confounded, false);
    assert.equal(rows.find(row => !row.operator).confounded, true);
    assert.equal(samples.find(row => row.through === startedAt + 28 * minute).confounded, false);
    const {session} = await f.detail(n);
    assert.equal(session.operatorSummary.used, 1);
    assert.match(session.review.correct, /1 笔纳入本场验证/u);
  }
  const {cards} = await f.request('overview');
  const active = cards.filter(card => card.eligible);
  assert.deepEqual(active.map(row => [!!row.operator, row.support]).sort(), [[false, 3], [true, 3]]);
  const {contributions} = await f.detail(4);
  for (const row of active) {
    const {evidence} = contributions.find(item => item.id === row.id);
    assert.deepEqual(evidence.map(item => item.through - firstAction(4)), [(row.operator ? 1 : 12) * minute]);
  }
});

test('无人工窗口的系统干预、已知证据暂时消失及恢复，仍按相同场次核对', async t => {
  const f = await notebook(t);
  f.open(1);
  const {input, apply, data} = f.close(1, 3, false, true);
  const at = input.events[0].at;
  const observation = () => f.store.list('sample').find(row => row.through === at - minute);
  assert.equal(observation().confounded, false);
  const partial = data({events: [], complete: false});
  partial.rooms[0].uncertain = true;
  assert.ok(apply(partial));
  assert.equal(observation().confounded, true);
  assert.match((await f.detail(1)).operatorNote, /无法排除同期干扰/u);
  assert.ok(apply(data({events: []})));
  assert.equal(observation().confounded, false);
  const automated = data({events: [], interference: [{at, until: at + 1000}]});
  assert.ok(apply(automated));
  assert.equal(observation().confounded, true);
  assert.ok(apply(data({events: [], complete: false})));
  assert.equal(observation().confounded, true);
  assert.ok(apply(data({events: []})));
  assert.equal(observation().confounded, false);
  assert.ok(apply(data({})));
  assert.equal(observation().confounded, true);
  assert.ok(apply(data({events: [], complete: false})));
  assert.equal(observation().confounded, true);
  assert.equal(f.store.list('sample').find(row => row.operator).confounded, true);
});

test('整场缩权时收到订正，重新授权不可复活旧样本，降级回执不触发循环补查', async t => {
  const f = await notebook(t);
  f.open(1);
  const {apply, data} = f.close(1, 3, true);
  const before = await f.detail(1);
  assert.equal(before.operatorWindows[0].source, 'manual');
  assert.equal(before.operatorWindows[0].after.spendFen, 2700);
  assert.equal(before.session.operatorSummary.used, 0);
  assert.equal(before.session.operatorSummary.complete, false);
  assert.ok(apply(data({})));
  const corrected = view(1, 56, 8500, 11);
  f.observe({...corrected, controlAccountIds: []});
  assert.equal((await f.detail(1)).session.operatorSummary, null);
  f.observe(corrected);
  const overview = await f.request('overview');
  assert.equal(overview.cards.find(row => row.operator).status, 'paused');
  assert.equal(f.store.list('sample').find(row => row.operator).confounded, true);
  const report = data({});
  report.rooms[0].orderCount = 11;
  assert.ok(apply(report));
  assert.deepEqual(f.service.operators.pending(), []);
  assert.equal((await f.detail(1)).operatorWindows[0].status, 'confounded');
});

async function tagRoom(f, n, changes) {
  const {session} = await f.detail(n);
  return f.request('annotate', {roomId: session.roomId, roomToken: session.roomToken, ...goal,
    product: '', promotion: false, manual: false, note: '', updatedAt: session.updatedAt, ...changes});
}

test('常用目标只在实时整场首次登记，明确清空、手动修改和事后补录均不覆盖', async t => {
  const f = await notebook(t);
  const live = view(1, 5, 1000, 1);
  f.observe(live);
  const [room] = live.rooms;
  for (const patch of [{learningKey: null}, {awemeId: '另一个抖音号'}, {anchorId: '888'},
    {startedAt: room.startedAt - 1}, {accountIds: [accountId]}, {status: 'END'}]) {
    assert.equal(f.service.inheritGoal({...room, ...patch}, goal), false);
  }
  assert.equal(f.service.canInheritGoal(room), true);
  assert.equal(f.service.inheritGoal(room, goal), true);
  const saved = (await f.detail(1)).session;
  assert.equal(saved.goalSource, 'personal');
  assert.equal(saved.updatedAt, live.asOf);
  assert.equal(f.service.canInheritGoal(room), false);
  assert.equal(f.service.inheritGoal(room, {...goal, targetOrders: 20}), false);
  assert.equal((await f.detail(1)).session.targetOrders, goal.targetOrders);
  const {data, apply} = f.close(1, 3, false);
  assert.ok(apply(data({})));
  assert.equal((await f.detail(1)).session.operatorSummary.used, 1);
  const next = view(2, 5, 1000, 1);
  f.observe(next);
  await tagRoom(f, 2, {targetCostFen: null, targetOrders: null});
  f.restart();
  f.observe(next);
  assert.equal(f.service.inheritGoal(next.rooms[0], goal), false);
  assert.equal((await f.detail(2)).session.targetCostFen, null);
  const late = f.close(2, 3, true);
  assert.ok(late.apply(late.data({})));
  assert.equal(f.service.inheritGoal(f.state.rooms[0], goal), false);
  assert.equal((await f.detail(2)).session.operatorSummary.used, 0);
  const incomplete = view(3, 5, 1000, 1);
  Object.assign(incomplete.rooms[0], {partial: true, costBasis: null, ordersAt: null, orderCount: null});
  f.observe(incomplete);
  assert.equal(f.service.canInheritGoal(incomplete.rooms[0]), false);
  assert.equal(f.service.inheritGoal(incomplete.rooms[0], goal), false);
});

test('来源操作暂缺时暂停，补齐相同证据后重新验证，人工暂停和归档始终保留', async t => {
  for (const action of [null, 'pause', 'archive']) {
    const f = await notebook(t);
    f.open(1);
    const {data, apply} = f.close(1, 3, false);
    assert.ok(apply(data({})));
    const original = (await f.request('overview')).cards.find(card => card.operator);
    const {id, version} = original;
    if (action) await f.request(action, {id, version});
    f.observe(view(1, 57, 8500, 10));
    const absent = data({});
    assert.ok(apply({...absent, rooms: []}));
    const read = async () => (await f.request('overview')).cards.find(card => card.id === id);
    const pending = await read();
    assert.equal(pending.eligible, false);
    assert.equal(pending.status, action === 'archive' ? 'archived' : 'paused');
    if (!action) {
      assert.equal(pending.awaitingEvidence, true);
      await assert.rejects(f.request('restore', {id, version: pending.version}), {status: 409});
    }
    f.restart();
    f.observe(view(1, 63, 8500, 10));
    assert.ok(apply(data({})));
    const resumed = await read();
    assert.equal(resumed.version, action ? 2 : 3);
    assert.equal(resumed.status, action ? pending.status : 'candidate');
    assert.equal(resumed.awaitingEvidence, undefined);
    assert.equal(resumed.independent, 0);
    for (let n = 2; n <= 4; n++) {
      f.open(n);
      const api = f.close(n, 3, false);
      assert.ok(api.apply(api.data({})));
    }
    const verified = await read();
    assert.equal(verified.support, 3);
    assert.equal(verified.eligible, action === null);
    assert.equal(verified.status, action ? pending.status : 'active');
  }
});

test('缩权后仅改备注、重启、恢复权限及末段补单，已核实的系统干扰仍排除普通观察窗口', async t => {
  const f = await notebook(t);
  async function finish(n) {
    f.observe(view(n, 5, 1000, 1));
    await tagRoom(f, n, {});
    return f.close(n, 3, false);
  }
  for (let n = 1; n <= 3; n++) await finish(n);
  const {input, apply, data} = await finish(4);
  const {startedAt, roomId} = input.session;
  const interference = [9, 35].map(offset => {
    const at = startedAt + offset * minute;
    return {at, until: at + 1000};
  });
  const report = () => data({events: [], interference});
  const {cards: [card]} = await f.request('overview');
  assert.deepEqual([card.support, card.eligible], [3, true]);
  const windows = () => f.store.list('sample', {roomId}).filter(row => row.durationMs).map(row => row.confounded);
  assert.deepEqual(windows(), [false, false]);
  async function excluded() {
    assert.deepEqual(windows(), [true, true]);
    const overview = await f.request('overview');
    const current = overview.cards.find(row => row.id === card.id);
    assert.deepEqual([current.support, current.eligible], [2, false]);
    const detail = await f.detail(4);
    assert.equal(detail.contributions.find(row => row.id === card.id).role, 'withdrawn');
    return detail.session;
  }
  f.observe(view(4, 56, 8500, 10));
  assert.ok(apply(report()));
  assert.equal((await excluded()).operatorSummary.complete, true);
  f.observe({...view(4, 57, 8500, 10), controlAccountIds: [accountId]});
  assert.equal((await excluded()).operatorSummary, null);
  await tagRoom(f, 4, {note: '仅补充备注'});
  assert.equal((await excluded()).note, '仅补充备注');
  f.restart();
  assert.equal((await excluded()).operatorSummary, null);
  f.observe(view(4, 58, 8500, 10));
  assert.ok(apply(report()));
  assert.equal((await excluded()).operatorSummary.complete, true);
  f.observe(view(4, 59, 8500, 10));
  assert.ok(apply(data({events: []})));
  assert.deepEqual(windows(), [false, false]);
  const restored = (await f.request('overview')).cards.find(row => row.id === card.id);
  assert.deepEqual([restored.support, restored.eligible], [3, true]);
  f.observe(view(4, 60, 8500, 10));
  assert.ok(apply(report()));
  await excluded();
  f.observe(view(4, 61, 8500, 11));
  const corrected = await excluded();
  assert.deepEqual([corrected.corrected, corrected.orderCount], [true, 11]);
});

for (const [field, changes] of [
  ['商品', {product: '秋季组合'}], ['目标单量', {targetOrders: 20}], ['目标成本', {targetCostFen: 5100}],
]) {
  test('缩权时修改' + field + '，恢复权限后相同的投手记录不再支持原经验', async t => {
    const f = await notebook(t);
    function finish(n) {
      f.open(n);
      const {apply, data} = f.close(n, 3, true);
      const refresh = () => assert.ok(apply(data({})));
      refresh();
      return refresh;
    }
    for (let n = 1; n <= 3; n++) finish(n);
    const refresh = finish(4);
    const card = (await f.request('overview')).cards.find(row => row.operator);
    assert.deepEqual([card.support, card.eligible], [3, true]);
    assert.equal((await f.detail(4)).session.operatorSummary.used, 1);
    f.observe({...view(4, 56, 8500, 10), controlAccountIds: [accountId]});
    const hidden = await tagRoom(f, 4, changes);
    assert.ok(!hidden.cards.some(row => row.operator));
    assert.equal((await f.detail(4)).session.operatorSummary, null);
    f.restart();
    f.observe(view(4, 57, 8500, 10));
    refresh();
    const current = (await f.request('overview')).cards.find(row => row.id === card.id);
    assert.deepEqual([current.support, current.eligible], [2, false]);
    const detail = await f.detail(4);
    assert.equal(detail.session.operatorSummary.used, 0);
    assert.equal(detail.contributions.find(row => row.id === card.id).role, 'withdrawn');
    f.observe(view(4, 58, 8500, 10));
    const original = await tagRoom(f, 4, {note: '核实后恢复原条件'});
    const restored = original.cards.find(row => row.id === card.id);
    assert.deepEqual([restored.support, restored.eligible], [3, true]);
    assert.equal((await f.detail(4)).session.operatorSummary.used, 1);
  });
}

test('前后时段中短暂切换促销、商品、目标或人工干预均退出验证，普通样本保留原始预测', async t => {
  const f = await notebook(t);
  const changes = [{promotion: true}, {product: '春装'}, {manual: true}, {targetCostFen: null, targetOrders: null}];
  for (const [index, change] of changes.entries()) {
    const n = index + 1;
    f.open(n);
    f.observe(view(n, 15, 3000, 3));
    f.observe(view(n, 17, 3400, 4));
    f.observe(view(n, 20, 3700, 4));
    await tagRoom(f, n, change);
    f.observe(view(n, 23, 4300, 5));
    await tagRoom(f, n, {});
    f.observe(view(n, 28, 6100, 7));
    f.observe(view(n, 55, 8500, 10));
    const roomId = roomNumber(n);
    const session = f.store.get('session', roomId);
    assert.equal(f.store.list('sample', {roomId}).find(row => row.through === session.startedAt + 15 * minute).confounded, true);
    const at = firstAction(n);
    const event = {id: 'action-' + n, accountId, targetId, roomId, source: 'platform', edition: 'marketing',
      action: 'bid', previous: 38000, next: 36000, at, until: at + 1000};
    const evidence = operatorEvidence({session, events: [event], facts: f.store.list('session', {roomId, versions: true}),
      interference: [], complete: true, at: f.state.asOf});
    assert.equal(evidence.windows[0].status, 'ready');
    const {startedAt, endedAt, sessionSpendFen, orderCount} = session;
    assert.ok(f.service.operators.accept([roomId], {asOf: f.state.asOf, rooms: [
      {roomId, accountIds, learningKey, startedAt, endedAt, sessionSpendFen, orderCount, ...evidence},
    ]}));
    const detail = await f.detail(n);
    assert.equal(detail.session.operatorSummary.used, 0);
    assert.ok(!detail.contributions.some(row => row.operator));
  }
});

test('无操作前目标仍能回看同类调整，保留升降和零单，跨方向、跨产品、未来场次和超期记录不混入', async t => {
  const f = await notebook(t);
  for (const [n, result, price] of [[1, 2, 35500], [2, 0, 32000], [3, 3, 39500], [4, 4, 36000],
    [5, 3, 36000], [6, 3, 36000], [7, 3, 36000], [8, 3, 36000], [9, 3, 36000], [40, 3, 36000]]) {
    f.observe(view(n, 5, 1000, 1));
    if (n === 4) await tagRoom(f, n, {product: '单独的一款商品'});
    const {input, data, apply} = f.close(n, result, false);
    const events = [{...input.events[0], next: price}];
    assert.ok(apply(data({events})));
    if (n === 6) f.restart();
  }
  const early = await f.detail(1);
  assert.deepEqual(early.operatorHistory, []);
  assert.deepEqual((await f.detail(3)).operatorHistory, []);
  assert.deepEqual((await f.detail(4)).operatorHistory, []);
  const active = await f.detail(9);
  const [summary] = active.operatorHistory;
  assert.equal(active.session.operatorSummary.used, 0);
  assert.equal(summary.matched, 6);
  assert.equal(summary.higher, 1);
  assert.equal(summary.lower, 4);
  assert.equal(summary.zero, 1);
  assert.equal(summary.examples.length, 4);
  assert.deepEqual(new Set(summary.examples.map(row => row.result)), new Set(['lower', 'higher', 'zero']));
  assert.equal(summary.examples.find(row => row.result === 'zero').roomId, roomNumber(2));
  assert.equal((await f.detail(40)).operatorHistory.length, 0);
  const existing = await f.request('overview');
  assert.ok(existing.cards.every(card => !card.operator || !card.eligible));
  f.observe({...f.state, controlAccountIds: [accountId]});
  assert.deepEqual((await f.detail(9)).operatorHistory, []);
});

test('只读初判只引入本场最近两段真实同期增量，暂停、错位、订正和跨场均不补造', async t => {
  const f = await notebook(t);
  const recent = () => {
    const room = f.state.rooms[0];
    const input = buildAnalysis(f.state, {accountIds, roomId: room.roomId}, f.state.asOf);
    const ticket = f.service.begin({kind: 'analysis', room, accountId: null, edition: 'room',
      input: input.input, paired: !!input.sample.paired});
    const request = JSON.parse(ticket.analysisInput);
    if (request.本场最近核算时段?.length === 2) {
      assert.match(verifiedJudgment(null, ticket.analysisInput), /^本机核对.*最近约 10 分钟整场新增消耗 14\.00 元、实单 0 单/u);
    }
    for (const id of [learningKey, room.roomId, awemeId, accountId]) assert.ok(!ticket.analysisInput.includes(id));
    return request.本场最近核算时段;
  };
  f.open(1);
  assert.equal(recent(), undefined);
  f.observe(view(1, 15, 3100, 3));
  assert.equal(recent().length, 1);
  f.observe(view(1, 25, 4500, 3));
  assert.deepEqual(recent().map(row => [row.截止毫秒 - row.起点毫秒, row.新增消耗分, row.新增实单数]),
    [[10 * minute, 1400, 0], [10 * minute, 2100, 2]]);
  const pause = view(1, 27, 4700, 3);
  Object.assign(pause.rooms[0], {status: 'PAUSE', costBasis: null});
  f.observe(pause);
  f.observe(view(1, 35, 5200, 4));
  assert.equal(recent(), undefined);
  f.open(2);
  assert.equal(recent(), undefined);
  const delayed = view(2, 15, 2000, 3);
  delayed.rooms[0].costBasis.orderCount = 2;
  f.observe(delayed);
  assert.equal(recent(), undefined);
  f.observe(view(2, 25, 1500, 2));
  assert.equal(recent(), undefined);
});
