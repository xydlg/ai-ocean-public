import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {episodeLedger} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {createOperatorCatalog} from '../orgbravo/src/orgbravo/operator-catalog.mjs';
import {decisionPatterns} from '../orgbravo/src/orgbravo/decision-patterns.mjs';
import {createExperienceCatalog} from '../orgbravo/src/orgbravo/experience-catalog.mjs';
import {buildExperiencePatterns} from '../orgbravo/src/orgbravo/experience-patterns.mjs';
import {buildSessionReview} from '../orgbravo/src/orgbravo/experience-review.mjs';
import {validateSessionReviews} from '../orgbravo/src/orgbravo/experience-validation.mjs';
import {staleMs} from '../orgbravo/src/orgbravo/learning-policy.mjs';
import {experiencePage} from '../orgalpha/src/orgalpha/experience-catalog.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const minute = 60_000, day = 1440 * minute;
const start = Date.parse('2026-12-07T09:00:00+08:00');
const identity = {awemeId: 'kb04', accountIds: ['81004'], anchorName: '历史主播', anchorId: '73004', binding: '原组'};
const goal = {mode: 'ad', adScope: 'room', targetCostFen: 1000, targetCount: 10};

function session(company, i, offset, orders) {
  const startedAt = start + day * i + minute * offset, endedAt = startedAt + 30 * minute;
  const observedAt = endedAt + 15 * minute;
  const row = {...identity, company, roomId: String(8100400 + 1000 * i + offset), startedAt, endedAt,
    observedAt, status: 'END', corrected: false, mature: true, actions: []};
  if (company === 'orgalpha') {
    const room = {...row, availableAt: observedAt, adEligible: true,
      adSamples: [{accountId: identity.accountIds[0], at: observedAt, fen: 3000, paid: orders}]};
    return {...room, orderAnalysis: resolveOrderAnalysis(room, goal, observedAt)};
  }
  const room = {...row, ordersAt: observedAt, evidenceAt: observedAt, complete: true, identified: true, source: 'archive',
    sessionSpendFen: 3000, orderCount: orders,
    paired: {firstAt: endedAt, through: endedAt, spendFen: 3000, orderCount: orders, unmatchedSpendFen: 0}};
  return {...room, ...buildSessionReview({room, at: observedAt})};
}

test('企业乙双回执齐全后又经复核，复核时刻及此前开播的场次不能补足三份验证', () => {
  const sessions = [0, 1, 2, 3].map(i => session('orgbravo', i, 0, 3));
  const [first, second, third, last] = sessions;
  const validate = recheckedAt => validateSessionReviews([{...first, recheckedAt}, second, third, last],
    last.observedAt).get(first.roomId);
  const before = validate(second.startedAt - 1);
  assert.deepEqual([before.status, before.support], ['validated', 3]);
  const equal = validate(second.startedAt);
  assert.deepEqual([equal.status, equal.supportRoomIds], ['preliminary', [last.roomId, third.roomId]]);
  assert.equal(validate(last.observedAt).support, 0);
  assert.equal(validate(last.observedAt + 1), undefined);
  assert.equal(validate(first.observedAt - 1).status, 'observation');
  assert.equal(validateSessionReviews([first, second, third, {...last, recheckedAt: last.observedAt + 1}],
    last.observedAt).get(first.roomId).support, 2);
});

test('企业乙上场对照与开播检索共用复核截止，普通回填仍按原双回执', () => {
  const a = session('orgbravo', 0, 0, 3), b = session('orgbravo', 0, 35, 4);
  const current = session('orgbravo', 1, 0, 3), at = current.observedAt;
  const read = recheckedAt => {
    const sessions = [a, {...b, recheckedAt, evidenceAt: at}];
    const review = buildSessionReview({room: current, previous: [sessions[1]], at});
    const rows = buildExperiencePatterns({sessions, reference: current, at});
    return [review.summary.includes('上一可比场'), rows.length];
  };
  assert.deepEqual(read(undefined), [true, 2]);
  assert.deepEqual(read(current.startedAt - 1), [true, 2]);
  assert.deepEqual(read(current.startedAt), [false, 0]);
  assert.deepEqual(read(b.observedAt - 1), [false, 0]);
});

function decision(t, i, logs) {
  const ledger = episodeLedger(t, {startedAt: start + i * day, roomId: String(8200400 + i), logs: [logs, []]});
  const {room, at} = ledger.read();
  createOperatorCatalog(ledger).record([room], at);
  const row = ledger.db.prepare('SELECT * FROM knowledge_decision_history WHERE roomId=?').get(room.roomId);
  assert.equal(row.status, 'analyzed');
  return {room, availableAt: row.availableAt, ...JSON.parse(row.payload)};
}

test('日志同秒和先后跨版操作不归入单一版别的选择频次，同版组合保留', t => {
  const project = {objectType: '项目', objectId: '92', title: '修改项目出价', changes: ['修改 项目出价: 360 -> 390']};
  const same = decision(t, 0, [{}, {changes: ['修改 日预算: 500 -> 600']}]);
  const joint = decision(t, 1, [{}, project]);
  const follow = decision(t, 2, [{}, {...project, at: start + 2 * day + 42 * minute}]);
  const current = decision(t, 3, [{}]);
  for (const entry of [joint, follow]) {
    assert.deepEqual(entry.records[0].episode.changes.map(row => row.edition), ['marketing', 'standard']);
  }
  const choices = rows => decisionPatterns([...rows, current], 'orgbravo').get(current.room.roomId);
  const baseline = choices([same]);
  assert.match(baseline, /此前1天.*降价并加预算1天/u);
  assert.equal(choices([joint, follow]), undefined);
  assert.equal(choices([same, joint, follow]), baseline);
  assert.equal(decisionPatterns([same, joint], 'orgbravo').size, 0);
});

for (const company of ['orgbravo', 'orgalpha']) {
  const {buildExperiencePatterns: selectPatterns} = await import('../' + company + '/src/' + company + '/experience-patterns.mjs');
  const {validExperiencePatterns} = await import('../' + company + '/src/' + company + '/experience-reader.mjs');
  function reader(t) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const read = company === 'orgbravo' ? createExperienceCatalog(db).read : experiencePage;
    const request = {action: 'experiencePatterns', kind: 'adjacentCost', scope: 'personal'};
    const accounts = identity.accountIds.map(accountId => ({accountId, awemes: [{awemeId: identity.awemeId}]}));
    return (sessions, asOf) => {
      const page = read({sessions, asOf, reference: null, request, admin: false});
      const health = {directoryReady: true, ordersEnabled: company === 'orgbravo', directoryAt: asOf,
        knowledge: {admin: false, read: true, local: true, revision: '4'.repeat(64)}};
      const view = {company, asOf, health, accounts, rooms: [], version: '2.0'};
      assert.equal(validExperiencePatterns(page, request, view, asOf), true);
      assert.equal(validExperiencePatterns(page, request, {...view, accounts: []}, asOf), false);
      return page.rows[0];
    };
  }

  function series(hits) {
    return [...hits].flatMap((hit, i) => [session(company, i, 0, 3), session(company, i, 35, hit === '+' ? 4 : 2)]);
  }

  test(company + ' 近期两份独立反例覆盖长期多数，方向相同的早期反例不误伤', t => {
    const read = reader(t);
    const old = series('--++++++++'), recent = series('++++++++--');
    const at = old.at(-1).observedAt;
    const stable = read(old, at), disputed = read(recent.toReversed(), at);
    assert.deepEqual([stable.support, stable.against, stable.tier], [8, 2, 'stable']);
    assert.deepEqual(disputed.evidence.slice(0, 2).map(row => row.support), [false, false]);
    assert.deepEqual([disputed.support, disputed.against, disputed.tier], [8, 2, 'disputed']);
    assert.match(disputed.caution, /最近两份独立.*反例/u);
  });

  test(company + ' 过期案例能回查，超过六十天不再标为稳定或可参考', t => {
    const read = reader(t);
    const rows = series('+++++'), limit = rows.at(-1).endedAt + staleMs;
    assert.equal(read(rows, limit).tier, 'stable');
    const stale = read(rows, limit + 1);
    assert.deepEqual([stale.support, stale.against, stale.tier, stale.evidence.length], [5, 0, 'emerging', 5]);
    assert.match(stale.caution, /六十天/u);
    assert.equal(read(rows.slice(-6), limit + 1).tier, 'emerging');
  });

  test(company + ' 按开播时点检索时剔除过期场次，近期单例不能借用旧多数', () => {
    const history = series('+++++');
    const select = (i, sessions, when) => {
      const reference = session(company, i, 0, 3);
      const at = when ?? reference.observedAt;
      return selectPatterns({sessions, reference, at}).find(row => row.kind === 'adjacentCost');
    };
    const today = session(company, 70, 0, 3).observedAt;
    assert.deepEqual(select(6, history, today), select(6, history));
    assert.equal(select(6, history).tier, 'stable');
    assert.equal(select(70, history), undefined);
    const recent = [session(company, 69, 0, 3), session(company, 69, 35, 4)];
    const single = select(70, [...history, ...recent]);
    assert.deepEqual([single.support, single.tier], [1, 'single']);
    assert.deepEqual(single.evidence[0].roomIds, recent.map(row => row.roomId));
  });

  test(company + ' 证据截断时保留触发降级的两份反例，同一开播日多次比较只算一票', t => {
    const read = reader(t);
    const rows = series('++++++++--');
    for (let n = 2; n <= 24; n++) rows.push(session(company, 9, n * 35, n + 1));
    const card = read(rows, rows.at(-1).observedAt);
    assert.equal(card.evidence.length, 20);
    assert.deepEqual([card.support, card.against, card.days], [8, 2, 10]);
    assert.deepEqual(card.evidence.filter(row => !row.support).map(row => row.roomIds[0]),
      [rows[18].roomId, rows[16].roomId]);
    assert.ok(card.evidence.every((row, i, list) => !i || list[i - 1].at > row.at));
    const one = read(rows.filter(row => row.roomId !== rows[16].roomId), rows.at(-1).observedAt);
    assert.deepEqual([one.support, one.against, one.tier], [8, 1, 'stable']);
  });
}
