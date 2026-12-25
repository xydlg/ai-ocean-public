import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {beijingDay} from '../core/src/simple/today-live-rooms-time.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {verifyLearning} from '../tools/verify-learning.mjs';

const minute = 60_000, day = 1440 * minute, epoch = Date.UTC(2026, 10, 10, 3);
const accountId = '380011', accountIds = [accountId], anchorId = '380012', awemeId = '核算测试主播';
const roomId = '380013', goal = {targetCostFen: 1000, targetOrders: 10};
const signal = new AbortController().signal;
const stage = (data, code) => data.funnel.stages.find(row => row.code === code);
const loss = (data, code) => data.funnel.losses.find(row => row.code === code);

async function notebook(t, company) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'learning-380-'));
  const file = join(directory, 'learning.sqlite'), config = join(directory, 'client.json');
  const centerUrl = 'http://127.0.0.1:39100/', token = randomBytes(32).toString('base64url');
  writeFileSync(config, JSON.stringify({centerUrl, token}), {mode: 0o600});
  const load = component => import('../' + company + '/src/' + company + '/' + component + '.mjs');
  const {centerConnection, deviceScope} = await load('client-config');
  const {createLearning} = await load('learning');
  const {createLearningStore} = await load('learning-store');
  const {ticket} = await load('operations-receipts');
  const db = new DatabaseSync(file);
  chmodSync(file, 0o600);
  t.after(() => {
    db.close();
    rmSync(directory, {recursive: true, force: true});
  });
  const scope = deviceScope(centerConnection(centerUrl, token), 'learning');
  const td = company === 'orgbravo';
  let view, service;
  function open() {
    service = createLearning({scope, db, now: () => view.asOf, demo: false});
  }
  open();
  function read(at, rooms) {
    view = {company, version: '2.0', asOf: at, rooms, controlAccountIds: accountIds,
      accounts: [{accountId, company, awemes: [{awemeId}]}], health: {
        directoryReady: true, directoryAt: at, ordersEnabled: td,
        knowledge: {local: true, admin: true, read: true, revision: '2'.repeat(64)}}};
    service.observe(view);
  }
  function observe(at, through, spendFen, orders, target, receivedAt = at) {
    const endedAt = through === at ? null : through;
    const room = {roomId, company, anchorId, awemeId, accountIds, anchorName: '同一主播', learningKey: 'c'.repeat(64),
      startedAt: epoch, observedAt: at, endedAt, status: endedAt ? 'END' : 'LIVING'};
    if (td) {
      Object.assign(room, {sessionSpendFen: spendFen, orderCount: orders, ordersAt: at,
        spendByAccount: [{accountId, at, fen: spendFen}], partial: false, spendCoverage: 'confirmed',
        spendScope: 'selectedAccounts', orderScope: 'anchorRoom',
        costBasis: {firstAt: through, through, spendFen, orderCount: orders, unmatchedSpendFen: 0}});
    } else {
      Object.assign(room, {adEligible: true, dataIssue: 'binding', partial: true, orderCount: null, ordersAt: null,
        adSamples: [{accountId, at, fen: spendFen, paid: orders}]});
      const settings = {mode: 'ad', ordersEnabled: false, adScope: 'room',
        targetCostFen: target?.targetCostFen, targetCount: target?.targetOrders};
      room.orderAnalysis = resolveOrderAnalysis(room, settings, at);
    }
    read(receivedAt, [room]);
    return room;
  }
  function start(target) {
    const room = observe(epoch + 5 * minute, epoch + 5 * minute, 1000, 1, target);
    if (td && target) assert.equal(service.inheritGoal(room, target), true);
    return room;
  }
  const request = body => service.request(body, {view, signal});
  const finish = (duration, delay, spendFen, orders, target) => {
    const end = epoch + 5 * minute + duration;
    return observe(end + delay, end, spendFen, orders, target);
  };
  return {open, read, start, finish, observe, ticket, request, load, store: createLearningStore({scope, db}),
    get service() {return service;},
    overview: () => request({action: 'overview'}), detail: () => request({action: 'detail', roomId}),
    report: () => verifyLearning({company, db: file, config, at: view.asOf})};
}

for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 缺目标仍保留在播读数和收场分层，事后补录不改变同期事实或产生预测', async t => {
    const f = await notebook(t, company);
    f.start(null);
    f.observe(epoch + 15 * minute, epoch + 15 * minute, 2900, 2, null);
    f.finish(20 * minute, 15 * minute - 1, 4100, 4, null);
    assert.equal(loss(await f.overview(), 'immature').rooms, 1);
    f.finish(20 * minute, 15 * minute, 4100, 4, null);
    const {session} = await f.detail();
    const data = await f.request({action: 'annotate', roomId, roomToken: session.roomToken, updatedAt: session.updatedAt,
      ...goal, promotion: false, manual: false, note: '', product: ''});
    assert.equal(stage(data, 'live').rooms, 1);
    assert.equal(stage(data, 'goal').rooms, 0);
    assert.equal(stage(data, 'forecast').points, 0);
    assert.equal(loss(data, 'noGoal').rooms, 1);
    const detail = await f.detail();
    assert.equal(detail.session.learningStatus.liveFacts, 2);
    assert.equal(detail.session.learningStatus.goalFacts, 0);
    assert.equal(detail.session.targetOrders, goal.targetOrders);
    assert.match(detail.session.review.confounders, /缺少可比目标/u);
    assert.match(detail.session.takeaway, /未记录经营目标/u);
    assert.equal(data.sessions[0].takeaway, detail.session.takeaway);
    assert.ok(detail.events.every(row => row.goal === null));
    assert.deepEqual(detail.points, []);
    const report = await f.report();
    assert.deepEqual(report.funnel.stages, data.funnel.stages);
    assert.deepEqual(report.funnel.losses, data.funnel.losses);
    assert.ok(!JSON.stringify(report.funnel).includes(awemeId));
  });

  test(company + ' 有同期目标但读数迟到，后续版本已变更，保留当时目标并单列未留点原因', async t => {
    const f = await notebook(t, company);
    const room = f.start(null);
    f.service.saveGoal(roomId, goal);
    f.read(epoch + 6 * minute, [room]);
    f.service.saveGoal(roomId, {...goal, targetOrders: 12});
    const through = epoch + 5.5 * minute;
    f.observe(through, through, 1200, 1, null, epoch + 7 * minute);
    f.finish(20 * minute, 15 * minute, 3400, 4, null);
    const detail = await f.detail();
    assert.equal(detail.events.find(row => row.through === through).goal.targetOrders, 10);
    assert.equal(detail.session.targetOrders, 12);
    assert.deepEqual(detail.points, []);
    for (const data of [await f.overview(), await f.report()]) {
      assert.equal(stage(data, 'goal').rooms, 1);
      assert.equal(stage(data, 'forecast').rooms, 0);
      assert.equal(loss(data, 'noPoint').rooms, 1);
      assert.equal(loss(data, 'noGoal'), undefined);
    }
  });

  test(company + ' 收场后改标不改动已核对窗口、预测误差和复盘采用的经营目标', async t => {
    const f = await notebook(t, company);
    const room = f.start(goal);
    const ticket = f.service.begin({kind: 'managed', room, accountId: null, edition: 'room', ...goal,
      model: 'local', paired: true, input: JSON.stringify({orderAnalysis: room.orderAnalysis})});
    ticket.primary({text: JSON.stringify({candidateId: 'C0'}), assessment: {reason: 'stability',
      hold: {spendFen: 2000, orders: 2}, chosen: null, review: 'next'}}, {action: 'hold', accountId: null});
    ticket.record({action: 'hold', phase: 'hold', reason: '维持'});
    f.finish(10 * minute, 15 * minute, 3000, 3, goal);
    const before = await f.detail(), {session} = before;
    const original = await f.overview();
    assert.equal(original.health.forecastCount, 1);
    assert.ok(original.cards.length);
    assert.equal(session.learningStatus.comparable, 2);
    const data = await f.request({action: 'annotate', roomId, roomToken: session.roomToken, updatedAt: session.updatedAt,
      targetCostFen: 400, targetOrders: 1, promotion: false, manual: false, note: '', product: ''});
    const after = await f.detail();
    assert.equal(after.session.targetCostFen, 400);
    assert.equal(after.session.review.correct, session.review.correct);
    assert.equal(after.session.review.incorrect, session.review.incorrect);
    assert.deepEqual(after.points.map(row => row.actual), before.points.map(row => row.actual));
    assert.equal(data.health.forecastCount, 1);
    assert.equal(after.session.learningStatus.comparable, 2);
    for (const {id} of original.cards) {
      const card = data.cards.find(row => row.id === id);
      assert.equal(card.status, 'paused');
      assert.equal(card.eligible, false);
    }
  });

  test(company + ' 投手验证须同时符合当前标注和当时目标，改标撤回后仍可追溯原窗口', async t => {
    const f = await notebook(t, company);
    f.start(goal);
    for (const [offset, fen] of [[15, 3000], [16, 3100]]) {
      const at = epoch + offset * minute;
      f.observe(at, at, fen, 3, goal);
    }
    f.finish(21 * minute, 15 * minute, 5200, 6, goal);
    const {operatorEvidence} = await f.load('learning-operator-windows');
    const session = f.store.get('session', roomId);
    const {learningKey, startedAt, endedAt, sessionSpendFen, orderCount, orderAnalysis, evidenceAt} = session;
    const at = epoch + 15 * minute + 5000;
    const events = [{id: 'history001', accountId, roomId, targetId: '380079', at, until: at + 1000,
      source: 'platform', edition: 'marketing', action: 'bid', previous: 38000, next: 36000}];
    const facts = f.store.list('session', {roomId, versions: true});
    const evidence = operatorEvidence({session, facts, at: evidenceAt, events, interference: [], complete: true});
    assert.equal(evidence.windows[0].status, 'ready');
    const record = {roomId, learningKey, accountIds, startedAt, endedAt, sessionSpendFen, orderCount,
      ...(orderAnalysis && {orderAnalysis}), ...evidence};
    const refresh = () => assert.ok(f.service.operators.accept([roomId], {asOf: evidenceAt, rooms: [record]}));
    refresh();
    const sample = f.store.list('sample', {roomId}).find(row => row.operator);
    assert.equal(sample.confounded, false);
    assert.equal((await f.detail()).session.operatorSummary.used, 1);
    const change = async targetOrders => {
      const {session: {roomToken, updatedAt}} = await f.detail();
      await f.request({action: 'annotate', roomId, roomToken, updatedAt, ...goal, targetOrders,
        promotion: false, manual: false, note: '', product: ''});
    };
    await change(goal.targetOrders + 1);
    f.open();
    await f.overview();
    refresh();
    const altered = await f.detail();
    assert.equal(altered.session.operatorSummary.used, 0);
    assert.equal(altered.operatorWindows[0].status, 'ready');
    assert.equal(f.store.get('sample', sample.id).confounded, true);
    assert.deepEqual(f.store.list('sample', {id: sample.id, versions: true}).at(-1), sample);
    await change(goal.targetOrders);
    assert.equal((await f.detail()).session.operatorSummary.used, 1);
    const restored = f.store.get('sample', sample.id);
    assert.equal(restored.confounded, false);
    assert.equal(restored.goalVersion, sample.goalVersion);
    assert.equal(restored.goalAt, sample.goalAt);
  });

  test(company + ' 归档 V2 盲测的 CLI 统计与知识库一致，剔除模型名、场次、账号和预测点标识', async t => {
    const f = await notebook(t, company);
    f.start(goal);
    f.finish(10 * minute, 15 * minute, 3400, 4, goal);
    const {store} = f;
    const {blindRequests, blindResult} = await f.load('learning-experiment');
    const [point] = store.list('point');
    const {id: pointId, binding} = point;
    const actual = store.get('sample', pointId);
    const requests = blindRequests({point, points: [point], samples: store.list('sample'), cards: store.list('card')});
    const replies = {realtime: {text: JSON.stringify({spendFen: 2250, orders: 2})}};
    const at = actual.availableAt, model = 'private-model-380';
    const result = {...blindResult({point, actual, replies, requests}), model, at};
    const fingerprint = store.digest('blindV2', binding, pointId, point.prediction.inputHash,
      point.prediction.sourceHash, model, requests);
    store.transaction(() => store.append('experimentV2', pointId, {roomId, binding, pointId, availableAt: at,
      availableSequence: actual.availableSequence ?? 0, replies, result, fingerprint}, at));
    const {recordedBlindV2} = await f.report();
    const {blindV2} = await f.overview();
    assert.equal(recordedBlindV2.hasSamples, true);
    const [{model: name, ...metrics}] = blindV2;
    assert.equal(name, model);
    assert.equal(metrics.count, 1);
    assert.equal(metrics.methods.realtime.count, 1);
    assert.deepEqual(recordedBlindV2.models, [metrics]);
    for (const id of [binding, pointId, model, roomId, accountId, awemeId]) {
      assert.ok(!JSON.stringify(recordedBlindV2).includes(id));
    }
  });

  for (const duration of [10 * minute - 1, 10 * minute, 12 * minute, 12 * minute + 1]) {
    test(company + ' 最早与最晚实测边界 ' + duration + ' 毫秒，按十分钟折算误差', async t => {
      const f = await notebook(t, company);
      f.start(goal);
      f.finish(duration, 15 * minute, 3400, 4, goal);
      const data = await f.overview(), [anchor] = data.funnel.anchors;
      assert.equal(stage(data, 'forecast').points, 1);
      assert.deepEqual(anchor.roomIds, [roomId]);
      const {points: [point]} = await f.detail();
      assert.equal(point.goalVersion, 1);
      assert.equal(point.goalSource, company === 'orgbravo' ? 'personal' : 'ad');
      assert.equal(point.goalAt, epoch + 5 * minute);
      if (duration < 10 * minute || duration > 12 * minute) {
        assert.equal(stage(data, 'window').points, 0);
        assert.equal(loss(data, duration < 10 * minute ? 'short' : 'missing').points, 1);
        assert.match(point.actual.reason, /10 分钟|10 至 12 分钟/u);
        assert.equal(anchor.ordersMae, null);
        assert.equal(anchor.spendMaeFen, null);
        return;
      }
      assert.equal(stage(data, 'positive').rooms, 1);
      assert.equal(stage(data, 'positive').points, 1);
      assert.equal(anchor.comparable, 1);
      assert.equal(anchor.spendMaeFen, duration === 10 * minute ? 400 : 0);
      assert.equal(anchor.ordersMae, duration === 10 * minute ? 1 : 0.5);
      assert.equal(anchor.delta, null);
      assert.equal(point.actual.durationMs, duration);
      assert.equal(data.funnel.experience.compared, 0);
      assert.equal(data.funnel.experience.delta, null);
    });
  }

  test(company + ' 维持可留点，未获批准、影子和等待均不计作实际增长，重复判断只核对一次', async t => {
    const f = await notebook(t, company);
    const room = f.start(goal);
    const begin = () => f.service.begin({kind: 'managed', accountId: null, room, ...goal,
      edition: 'mixed', model: 'local', input: '{}'});
    for (const state of ['hold', 'hold', 'shadow', 'pending', 'skipped', 'failed']) {
      const ticket = begin();
      const hold = state === 'hold';
      const strategy = {proposalId: '391012', state, mode: state === 'shadow' ? 'shadow' : 'manual',
        candidate: {id: hold ? 'C0' : 'C1', action: hold ? 'hold' : 'budget', extra: '隐藏字段'}};
      if (state !== 'skipped') ticket.primary({text: JSON.stringify({candidateId: strategy.candidate.id}),
        assessment: {reason: 'stability', hold: {spendFen: 2000, orders: 2}, chosen: null, review: 'next'}},
      {accountId: hold ? null : accountId, action: strategy.candidate.action, strategy});
      const phase = ['skipped', 'failed'].includes(state) ? state : 'hold';
      ticket.record({action: 'hold', phase, edition: 'mixed', reason: '保留本轮结果', strategy});
    }
    f.finish(10 * minute, 15 * minute, 3000, 3, goal);
    const data = await f.overview(), detail = await f.detail();
    const decisions = Object.fromEntries(data.funnel.decisions.map(row => [row.code, row]));
    assert.deepEqual([decisions.hold.count, decisions.hold.points, decisions.hold.within], [2, 1, 1]);
    assert.equal(detail.points.filter(point => point.action === 'hold').length, 1);
    for (const code of ['pending', 'shadow', 'skipped', 'failed']) {
      assert.equal(decisions[code].count, 1);
      assert.equal(decisions[code].points, 0);
    }
    assert.equal(stage(data, 'positive').points, 2);
    assert.equal(stage(data, 'independent').points, 1);
    assert.equal(loss(data, 'overlap').points, 1);
    assert.ok(detail.decisions.every(row => row.goalVersion === 1));
    assert.ok(!JSON.stringify(detail.decisions).includes('隐藏字段'));
    assert.equal(data.health.forecastCount, 1);
  });

  test(company + ' 归档两次完整缺席才撤回，独立列明来源和预测点，重启和重新确认不篡改原预测', async t => {
    const f = await notebook(t, company);
    f.start(goal);
    const source = f.finish(10 * minute, 15 * minute, 3000, 3, goal);
    const before = await f.detail();
    const at = epoch + day;
    f.read(at, []);
    const receipt = {company, day: beijingDay(source.endedAt), rows: [], truncated: false};
    f.service.recordArchive({...receipt, asOf: at - 200});
    f.service.recordArchive({...receipt, asOf: at - 150, truncated: true});
    assert.equal(stage(await f.overview(), 'positive').points, 1);
    f.service.recordArchive({...receipt, asOf: at - 100});
    f.open();
    const data = await f.overview();
    assert.equal(data.sessions.length, 0);
    assert.equal(stage(data, 'recorded').points, 1);
    assert.equal(stage(data, 'retained').points, 0);
    const [withdrawn] = data.funnel.withdrawn;
    assert.equal(withdrawn.code, 'absentTwice');
    assert.equal(withdrawn.points, 1);
    assert.equal(withdrawn.source, 'state');
    assert.equal(withdrawn.firstMissingAt, at - 200);
    assert.equal(withdrawn.archiveEmpty, true);
    assert.equal(withdrawn.confirmedAt, null);
    assert.match(withdrawn.reason, /连续两次/u);
    assert.equal(data.replay.count, 0);
    await assert.rejects(f.detail(), {status: 403});
    const report = await f.report();
    assert.deepEqual(report.funnel.stages, data.funnel.stages);
    assert.equal(report.funnel.withdrawals[0].points, 1);
    assert.equal(report.funnel.withdrawals[0].roomsWithPoints, 1);
    assert.deepEqual(report.funnel.withdrawals[0].sources, {state: 1});
    assert.doesNotMatch(JSON.stringify(report), /roomId|accountIds|awemeId|anchorName|同一主播/u);
    const {binding, asOf} = f.store.get('withdrawal', roomId);
    f.store.transaction(() => f.store.checkpoint('withdrawal', roomId, {roomId, binding, asOf, active: true}, at));
    const [old] = (await f.overview()).funnel.withdrawn;
    assert.equal(old.code, company === 'orgbravo' ? 'legacyRepeated' : 'legacy');
    assert.equal(old.archiveEmpty, null);
    assert.equal((await f.report()).funnel.withdrawals[0].code, old.code);
    f.service.recordArchive({...receipt, asOf: at, rows: [source]});
    const restored = await f.overview();
    assert.equal(restored.funnel.withdrawn.length, 0);
    assert.equal(stage(restored, 'positive').points, 1);
    assert.deepEqual((await f.detail()).points, before.points);
  });

  test(company + ' 归档先确认后缺席，新记录保留依据，旧记录仅按可证明的口径归类', async t => {
    const f = await notebook(t, company);
    f.start(goal);
    const source = f.finish(10 * minute, 15 * minute, 3000, 3, goal);
    const at = epoch + day;
    f.read(at, []);
    const receipt = {company, day: beijingDay(source.endedAt), truncated: false};
    f.service.recordArchive({...receipt, rows: [source], asOf: at - 200});
    f.service.recordArchive({...receipt, rows: [], asOf: at - 100});
    const [withdrawn] = (await f.overview()).funnel.withdrawn;
    assert.equal(withdrawn.code, 'confirmedAbsent');
    assert.equal(withdrawn.confirmedAt, at - 200);
    assert.equal(withdrawn.firstMissingAt, null);
    assert.equal(withdrawn.archiveEmpty, true);
    assert.equal(withdrawn.points, 1);
    assert.equal((await f.report()).funnel.withdrawals[0].code, 'confirmedAbsent');
    const {binding, asOf} = f.store.get('withdrawal', roomId);
    f.store.transaction(() => f.store.append('withdrawal', roomId, {roomId, binding, active: true, asOf}, at));
    f.open();
    const [prior] = (await f.overview()).funnel.withdrawn;
    assert.equal(prior.source, 'state');
    assert.equal(prior.confirmedAt, at - 200);
    assert.equal(prior.code, company === 'orgbravo' ? 'legacyConfirmed' : 'legacy');
    if (company === 'orgbravo') assert.match(prior.reason, /推断/u);
    assert.equal((await f.report()).funnel.withdrawals[0].code, prior.code);
    f.store.transaction(() => f.store.append('confirmed', roomId, {roomId, binding: 'f'.repeat(64), asOf: at - 200}, at));
    assert.equal((await f.overview()).funnel.withdrawn[0].code, 'legacy');
    assert.equal((await f.report()).funnel.withdrawals[0].code, 'legacy');
  });

  test(company + ' 网关确认未发后，原待核回执清除发送时间，学习窗口恢复', async t => {
    const f = await notebook(t, company);
    const room = f.start(goal);
    const target = {roomId, accountId, id: '380032', edition: 'standard', enabled: false};
    const plan = JSON.stringify({target, before: {enabled: true}, source: 'manual', route: 'api'});
    const receipt = {requestId: '380030', plan, createdAt: room.observedAt, sentAt: room.observedAt};
    f.service.receipt(f.ticket({...receipt, state: 'pending'}));
    f.finish(10 * minute, 15 * minute, 3000, 3, goal);
    assert.equal(loss(await f.overview(), 'manual').points, 1);
    f.service.receipt(f.ticket({...receipt, state: 'skipped', notSubmitted: true}));
    f.service.receipt(f.ticket({...receipt, state: 'pending'}));
    const {decisions: [entry]} = await f.detail();
    assert.equal(entry.notSubmitted, true);
    assert.equal(entry.sentAt, null);
    assert.equal(entry.phase, 'failed');
    assert.match(entry.reason, /未发送/u);
    const data = await f.overview();
    assert.equal(stage(data, 'positive').points, 1);
    assert.equal(data.funnel.decisions.find(row => row.code === 'notSubmitted').count, 1);
  });

  test(company + ' 整场托管按已封存的未发送结果清理旧时间，迟到待核不得再次污染观察窗口', async t => {
    const f = await notebook(t, company);
    const room = f.start(goal);
    const ticket = f.service.begin({kind: 'managed', accountId: null, room, ...goal, edition: 'mixed',
      model: 'local', input: '{}'});
    const operation = {action: 'budget', accountId, edition: 'standard', previous: 20_000, next: 21_000};
    const strategy = {proposalId: '380170', mode: 'manual', state: 'approved', candidate: {id: 'C1', action: 'budget'}};
    ticket.primary({text: JSON.stringify({candidateId: 'C1'})}, {...operation, strategy});
    await ticket.compare(operation);
    const row = {...operation, requestId: '380171', sentAt: room.observedAt};
    ticket.record({...row, phase: 'decided'});
    ticket.record({...row, phase: 'skipped', state: 'cancelled', notSubmitted: true, sentAt: null,
      strategy: {...strategy, state: 'skipped'}});
    ticket.record({...row, phase: 'unconfirmed'});
    f.finish(10 * minute, 15 * minute, 3000, 3, goal);
    const {decisions: [entry], points} = await f.detail();
    assert.equal(entry.notSubmitted, true);
    assert.equal(entry.sentAt, null);
    assert.equal(entry.phase, 'skipped');
    assert.equal(entry.strategy.state, 'skipped');
    assert.equal(points.find(point => point.action === 'observe').actual.confounded, false);
    assert.equal(points.find(point => point.action === 'budget').actual.confounded, true);
    const data = await f.overview();
    assert.equal(stage(data, 'positive').points, 1);
    assert.equal(data.funnel.decisions.find(row => row.code === 'notSubmitted').count, 1);
  });
}
