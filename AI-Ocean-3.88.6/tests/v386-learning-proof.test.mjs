import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const minute = 60_000, day = 1440 * minute, delay = 15 * minute;
const start = Date.UTC(2026, 11, 1, 2);
const accountId = '3866101', accountIds = [accountId], anchorId = '3866102', awemeId = 'offline_learning_386';
const goal = {targetCostFen: 1000, targetOrders: 10};
const closing = {elapsed: 15 * minute, wait: delay, fen: 3000, count: 3, reportRegressed: false};

for (const [company, name] of [['orgbravo', '企业乙'], ['orgalpha', '企业甲']]) {
  const td = company === 'orgbravo';
  const {createLearning} = await import(`../${company}/src/${company}/learning.mjs`);

  function measurement(room, target, fen, count) {
    const {observedAt: at, endedAt} = room;
    if (td) {
      const through = endedAt ?? at;
      return {...room, partial: false, orderScope: 'anchorRoom', spendScope: 'selectedAccounts',
        spendCoverage: 'confirmed', orderCount: count, ordersAt: at, sessionSpendFen: fen,
        spendByAccount: [{accountId, at, fen}],
        costBasis: {firstAt: through, through, spendFen: fen, orderCount: count, unmatchedSpendFen: 0}};
    }
    const snapshot = {...room, adEligible: true, partial: true, dataIssue: 'binding', orderCount: null, ordersAt: null,
      adSamples: [{accountId, at, fen, paid: count}]};
    snapshot.orderAnalysis = resolveOrderAnalysis(snapshot, {mode: 'ad', ordersEnabled: false, adScope: 'room',
      targetCostFen: target.targetCostFen, targetCount: target.targetOrders}, at);
    if (room.reportRegressed) assert.equal(snapshot.orderAnalysis.source, 'none');
    else assert.partialDeepStrictEqual(snapshot.orderAnalysis, {source: 'ad', scope: 'room', count, spendFen: fen});
    return snapshot;
  }

  function notebook(t) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    let view, nextRoomId = 3866200;
    const connect = () => createLearning({db, scope: '6'.repeat(64), now: () => view.asOf, demo: false});
    let learning = connect();
    const request = body => learning.request(body, {view, signal: t.signal});
    const overview = () => request({action: 'overview'});

    function observe(asOf, rooms) {
      view = {company, version: '2.0', asOf, rooms, controlAccountIds: accountIds,
        accounts: [{company, accountId, awemes: [{awemeId}]}],
        health: {directoryReady: true, directoryAt: asOf, ordersEnabled: td,
          knowledge: {local: true, admin: true, read: true, revision: 'b'.repeat(64)}}};
      learning.observe(view);
    }

    function open(startedAt, target) {
      const roomId = String(nextRoomId++);
      const room = {company, roomId, anchorId, awemeId, accountIds, learningKey: 'a'.repeat(64), startedAt};
      function live(elapsed, fen, count) {
        const observedAt = startedAt + elapsed;
        const reading = {...room, observedAt, endedAt: null, status: 'LIVING', reportRegressed: false};
        observe(observedAt, [measurement(reading, target, fen, count)]);
      }
      function close({elapsed, wait, fen, count, reportRegressed}) {
        const endedAt = startedAt + elapsed, observedAt = endedAt + wait;
        const reading = {...room, observedAt, endedAt, status: 'END', reportRegressed};
        observe(observedAt, [measurement(reading, target, fen, count)]);
      }
      if (td) {
        live(minute, 200, 0);
        learning.saveGoal(roomId, target);
      }
      live(5 * minute, 1000, 1);
      return {roomId, live, close, detail: () => request({action: 'detail', roomId})};
    }

    function settle(startedAt) {
      const room = open(startedAt, goal);
      room.close(closing);
      return room;
    }

    async function checkCard(status, support, against) {
      const {cards, health, warning} = await overview();
      assert.equal(warning, null);
      assert.equal(cards.length, 1);
      const [card] = cards;
      const eligible = status === 'active' || status === 'trusted';
      assert.partialDeepStrictEqual(card, {status, support, against, independent: support + against, eligible});
      assert.equal(health.eligible, Number(eligible));
      assert.deepEqual(learning.sharedCards().map(row => row.card.id), eligible ? [card.id] : []);
      return card;
    }

    return {open, settle, request, overview, checkCard, advance: at => observe(at, []),
      restart() { learning = connect(); }};
  }

  test(name + ' 完整目标随在播预测留存，下播满十五分钟后须取得新读数才生成候选', async t => {
    const f = notebook(t), room = f.open(start, goal);
    const {points: [point]} = await room.detail();
    const frozen = {...goal, goalSource: td ? 'personal' : 'ad', goalVersion: 1, goalAt: start + (td ? 1 : 5) * minute};
    assert.partialDeepStrictEqual(point, {...frozen, through: start + 5 * minute, actual: null});
    assert.equal(point.prediction.knowledge.fallback, true);
    room.close({...closing, wait: delay - 1});
    const pending = await f.overview();
    assert.deepEqual(pending.cards, []);
    assert.partialDeepStrictEqual(pending.health, {complete: 1, mature: 0});
    assert.equal(pending.funnel.losses.find(row => row.code === 'immature').rooms, 1);
    f.advance(start + 30 * minute);
    assert.equal((await room.detail()).points[0].actual.mature, false);
    assert.deepEqual((await f.overview()).cards, []);
    room.close(closing);
    const card = await f.checkCard('candidate', 0, 0);
    assert.partialDeepStrictEqual(card, {origin: 'auto', sourceRoomId: room.roomId, version: 1,
      createdAt: start + 30 * minute, stance: 'within',
      condition: {...goal, action: 'observe', edition: 'room', stage: 'opening', band: 'within'}});
    assert.match(card.text, td ? /实单成本/u : /广告归因付费成本/u);
    const {session, points, contributions} = await room.detail();
    assert.partialDeepStrictEqual(session, {mature: true, corrected: false, learningStatus: {comparable: 1}});
    assert.equal(points.length, 1);
    assert.deepEqual(points[0].prediction, point.prediction);
    assert.partialDeepStrictEqual(points[0].actual, {...frozen, mature: true, confounded: false,
      spendFen: 2000, orders: 2, durationMs: 10 * minute});
    assert.partialDeepStrictEqual(contributions[0], {id: card.id, role: 'source', windowCount: 1});
    assert.equal(contributions[0].evidence[0].id, point.id);
  });

  test(name + ' 满十五分钟的报表标明回退时仍待核，恢复正常采样后只生成一张候选卡', async t => {
    const f = notebook(t), room = f.open(start, goal);
    room.close({...closing, wait: 0});
    room.close({...closing, reportRegressed: true});
    f.advance(start + 30 * minute + 1);
    const pending = await f.overview();
    assert.deepEqual(pending.cards, []);
    assert.partialDeepStrictEqual(pending.health, {complete: 1, mature: 0});
    assert.equal((await room.detail()).points[0].actual.mature, false);
    room.close({...closing, wait: delay + minute});
    const card = await f.checkCard('candidate', 0, 0);
    assert.equal(card.createdAt, start + 31 * minute);
  });

  test(name + ' 缺目标成本或数量均保留实测，收场补齐目标不能补造预测或经验', async t => {
    const f = notebook(t);
    for (const [i, field] of ['targetCostFen', 'targetOrders'].entries()) {
      const room = f.open(start + i * day, {...goal, [field]: null});
      room.close(closing);
      const {session, events, points} = await room.detail();
      assert.partialDeepStrictEqual(session, {complete: true, mature: true, orderCount: 3,
        sessionSpendFen: 3000, learningStatus: {goalFacts: 0}});
      assert.ok(events.length > 0 && events.every(row => row.goal === null));
      assert.deepEqual(points, []);
      const {roomId, roomToken, updatedAt} = session;
      const data = await f.request({action: 'annotate', roomId, roomToken, updatedAt, ...goal,
        manual: false, product: '', promotion: false, note: ''});
      assert.deepEqual(data.cards, []);
      assert.equal(data.funnel.losses.find(row => row.code === 'noGoal').rooms, i + 1);
      assert.deepEqual((await room.detail()).points, []);
    }
  });

  test(name + ' 单窗口新增一次转化不足以生成经验，零转化时新增消耗达到目标成本才生成风险卡', async t => {
    const f = notebook(t);
    f.open(start, goal).close({...closing, fen: 2000, count: 2});
    f.open(start + day, goal).close({...closing, fen: 1999, count: 1});
    const before = await f.overview();
    assert.equal(before.funnel.stages.find(row => row.code === 'positive').points, 2);
    assert.deepEqual(before.cards, []);
    const risk = f.open(start + 2 * day, goal);
    risk.close({...closing, fen: 2000, count: 1});
    const card = await f.checkCard('candidate', 0, 0);
    assert.partialDeepStrictEqual(card, {sourceRoomId: risk.roomId, stance: 'over'});
    assert.match(card.text, td ? /没有实单/u : /没有广告归因付费/u);
  });

  test(name + ' 实测十至十二分钟含两端，少一毫秒不生成候选，多一毫秒不增加验证', async t => {
    const f = notebook(t);
    f.open(start, goal).close({...closing, elapsed: 15 * minute - 1});
    assert.deepEqual((await f.overview()).cards, []);
    const source = f.settle(start + day);
    const {id} = await f.checkCard('candidate', 0, 0);
    const upper = f.open(start + 2 * day, goal);
    upper.close({...closing, elapsed: 17 * minute});
    assert.equal((await upper.detail()).points[0].actual.durationMs, 12 * minute);
    await f.checkCard('validating', 1, 0);
    f.open(start + 3 * day, goal).close({...closing, elapsed: 17 * minute + 1});
    const card = await f.checkCard('validating', 1, 0);
    assert.partialDeepStrictEqual(card, {id, sourceRoomId: source.roomId});
    assert.deepEqual(card.examples.map(row => row.roomId), [upper.roomId]);
    const {losses} = (await f.overview()).funnel;
    for (const code of ['short', 'missing']) assert.equal(losses.find(row => row.code === code).points, 1);
  });

  test(name + ' 生效时已开播的场次不验证，同场两窗口只算一场，三场可引用、八场高可信，超过六十天转观察', async t => {
    const f = notebook(t);
    const source = f.settle(start);
    const {id, createdAt} = await f.checkCard('candidate', 0, 0);
    f.settle(createdAt);
    await f.checkCard('candidate', 0, 0);
    const first = f.open(start + day, goal);
    first.live(15 * minute, 2000, 2);
    first.close({...closing, elapsed: 25 * minute});
    const {contributions, points} = await first.detail();
    assert.equal(points.length, 2);
    assert.partialDeepStrictEqual(contributions[0], {id, role: 'support', windowCount: 2});
    await f.checkCard('validating', 1, 0);
    f.settle(start + 2 * day);
    const third = f.open(start + 3 * day, goal);
    third.close({...closing, wait: delay - 1});
    await f.checkCard('validating', 2, 0);
    third.close(closing);
    const active = await f.checkCard('active', 3, 0);
    f.restart();
    assert.deepEqual(await f.checkCard('active', 3, 0), active);
    for (let i = 4; i <= 7; i++) f.settle(start + i * day);
    await f.checkCard('active', 7, 0);
    f.settle(start + 8 * day);
    const trusted = await f.checkCard('trusted', 8, 0);
    assert.partialDeepStrictEqual(trusted, {id, sourceRoomId: source.roomId, version: 1,
      lastValidatedAt: start + 8 * day + 15 * minute});
    const {lifecycle} = await f.request({action: 'versions', id});
    assert.deepEqual(lifecycle.events.map(row => row.kind), [...Array(8).fill('validated'), 'source']);
    assert.equal(new Set(lifecycle.events.map(row => row.roomId)).size, 9);
    const cutoff = trusted.lastValidatedAt + 60 * day;
    f.advance(cutoff);
    await f.checkCard('active', 8, 0);
    f.advance(cutoff + 1);
    await f.checkCard('watch', 8, 0);
  });

  test(name + ' 目标超出可比范围的场次不参与验证，同目标三场中只有两场支持仍不可引用', async t => {
    const f = notebook(t);
    f.settle(start);
    for (const [i, target] of [{...goal, targetCostFen: 1201}, {...goal, targetOrders: 13}].entries()) {
      const other = f.open(start + (i + 1) * day, target);
      other.close({...closing, fen: 2000, count: 2});
      const {session, contributions} = await other.detail();
      assert.partialDeepStrictEqual(session, {...target, mature: true, learningStatus: {comparable: 1}});
      assert.deepEqual(contributions, []);
    }
    await f.checkCard('candidate', 0, 0);
    f.settle(start + 3 * day);
    f.settle(start + 4 * day);
    f.open(start + 5 * day, goal).close({...closing, count: 2});
    await f.checkCard('watch', 2, 1);
    f.settle(start + 6 * day);
    await f.checkCard('active', 3, 1);
  });

  test(name + ' 来源订正后原证据不足，暂停旧卡并保留初版，新场重新提炼须从零验证', async t => {
    const f = notebook(t), source = f.settle(start);
    const {id} = await f.checkCard('candidate', 0, 0);
    source.close({...closing, wait: delay + minute, count: 2});
    const paused = await f.checkCard('paused', 0, 0);
    assert.partialDeepStrictEqual(paused, {id, version: 2, sourceInvalid: true, sourceRoomId: source.roomId});
    const {lifecycle} = await f.request({action: 'versions', id, version: 1});
    const [origin] = lifecycle.events;
    assert.partialDeepStrictEqual(origin, {kind: 'source', roomId: source.roomId, windowCount: 1});
    assert.partialDeepStrictEqual(origin.evidence[0], {orders: 2, spendFen: 2000});
    const fresh = f.settle(start + day);
    const {cards, health} = await f.overview();
    assert.equal(cards.length, 2);
    const replacement = cards.find(row => row.id !== id);
    assert.partialDeepStrictEqual(replacement, {sourceRoomId: fresh.roomId, status: 'candidate',
      version: 1, independent: 0, eligible: false});
    assert.partialDeepStrictEqual(cards.find(row => row.id === id), {supersededBy: replacement.id,
      status: 'archived', eligible: false});
    assert.equal(health.eligible, 0);
  });

  test(name + ' 同一截止时间补回转化后按各自口径复核，累计消耗回退撤回验证，保留原预测与撤回前证据', async t => {
    const f = notebook(t);
    for (let i = 0; i < 3; i++) f.settle(start + i * day);
    const last = f.settle(start + 3 * day);
    const {id} = await f.checkCard('active', 3, 0);
    const {points: [original]} = await last.detail();
    last.close({...closing, wait: delay + minute, count: 4});
    const revised = await last.detail();
    assert.partialDeepStrictEqual(revised.session, {corrected: true, mature: true, orderCount: 4});
    assert.partialDeepStrictEqual(revised.points[0].actual, {orders: 3, confounded: !td});
    await f.checkCard(td ? 'active' : 'validating', td ? 3 : 2, 0);
    last.close({...closing, wait: delay + 2 * minute, fen: 999, count: 4});
    f.restart();
    const {points, contributions, session} = await last.detail();
    assert.equal(session.learningStatus.comparable, 0);
    assert.deepEqual(points[0].prediction, original.prediction);
    assert.partialDeepStrictEqual(points[0].actual, {spendFen: null, confounded: true});
    assert.match(points[0].actual.reason, td ? /回退/u : /订正/u);
    assert.partialDeepStrictEqual(contributions[0], {id, role: 'withdrawn', windowCount: 1});
    assert.partialDeepStrictEqual(contributions[0].evidence[0], {id: original.id, spendFen: 2000, orders: td ? 3 : 2});
    await f.checkCard('validating', 2, 0);
    const {lifecycle} = await f.request({action: 'versions', id});
    assert.partialDeepStrictEqual(lifecycle.events[0], {kind: 'withdrawn', roomId: last.roomId,
      before: {support: 3, status: 'active'}, after: {support: 2, status: 'validating'}});
  });

  test(name + ' 窗口中途累计数量回退，终值恢复达标也不生成候选或验证其他场次', async t => {
    const f = notebook(t);
    async function interrupted(startedAt) {
      const room = f.open(startedAt, goal);
      room.live(8 * minute, 1500, 0);
      room.close(closing);
      const {session, points, contributions} = await room.detail();
      assert.partialDeepStrictEqual(session, {corrected: true, mature: true, learningStatus: {comparable: 0}});
      assert.partialDeepStrictEqual(points[0].actual, {orders: 2, spendFen: 2000, confounded: true});
      assert.match(points[0].actual.reason, /订正/u);
      assert.deepEqual(contributions, []);
    }
    await interrupted(start);
    assert.deepEqual((await f.overview()).cards, []);
    f.settle(start + day);
    await interrupted(start + 2 * day);
    await f.checkCard('candidate', 0, 0);
  });

  test(name + ' 连续两、三、五场反例依次观察、暂停和归档，恢复后只验证新场次', async t => {
    const f = notebook(t);
    for (let i = 0; i <= 3; i++) f.settle(start + i * day);
    const {id, version} = await f.checkCard('active', 3, 0);
    for (const [i, status] of ['active', 'watch', 'paused', 'paused', 'archived'].entries()) {
      f.open(start + (4 + i) * day, goal).close({...closing, count: 2});
      const card = await f.checkCard(status, 3, i + 1);
      assert.partialDeepStrictEqual(card, {id, version, lowStreak: i + 1});
    }
    f.advance(start + 8 * day + 31 * minute);
    await f.request({action: 'restore', id, version});
    const restored = await f.checkCard('candidate', 0, 0);
    assert.partialDeepStrictEqual(restored, {id, version: version + 1});
    f.settle(start + 9 * day);
    await f.checkCard('validating', 1, 0);
    const {versions} = await f.request({action: 'versions', id});
    assert.partialDeepStrictEqual(versions[1], {version, status: 'archived', support: 3, against: 5, eligible: false});
  });
}
