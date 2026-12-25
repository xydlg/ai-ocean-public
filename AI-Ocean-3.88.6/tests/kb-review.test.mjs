import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const minute = 60_000, day = 1440 * minute;
const start = Date.parse('2026-12-07T09:00:00+08:00');
const awemeId = 'close_test', accountIds = ['81001', '81002'];
const accounts = accountIds.map(accountId => ({accountId, name: null, awemes: [{awemeId, name: '测试主播'}]}));
const objectId = '81004';
const settings = {mode: 'ad', adScope: 'room', targetCostFen: 200, targetCount: 80};

async function history(t, company) {
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const td = company === 'orgbravo';
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = start, rooms = [];
  const now = () => at;
  const summary = () => ({company, version: '2.0', asOf: at, accounts, rooms, health: {
    directoryReady: true, directoryAt: at, ordersEnabled: td, directory: {accounts: 2, rooms: 2, awemes: 2}}});
  (await load('center-store')).createCenterStore(db).directory(accounts, at);
  (await load('control-store')).controlStore(db);
  const activity = (await load('center-activity-store')).createActivityStore(db);
  const names = {[awemeId]: '测试主播'};
  const roster = (await load('roster')).createRoster({db, now, ...(td && {orderNames: names, anchorLabels: names})});
  const archive = (await load('archive')).createSessionArchive({db, now, orderBinding: roster.orderBinding});
  const adArchive = !td && createAdArchive(db);
  const scope = new Set(accountIds);
  const team = (await load('team')).createTeam({db, now, label: roster.label, collection: scope});
  const devices = (await load('server-config')).normalizeDevices([{id: 'admin', accountIds,
    expiresAt: start + 10 * day, tokenHash: randomBytes(32).toString('hex')}], true);
  team.configure(devices, ['admin'], summary(), []);
  const center = (await load('knowledge-center')).createKnowledgeCenter({db, now, team, roster, collectingLogs: true});
  const {validExperiencePatterns, validSessionReviews} = await load('experience-reader');
  const call = (request, allowedIds) => center.dispatch({grant: team.byId('admin'), scope, allowedIds, ready: true, request, summary});
  function read(action) {
    const request = {action};
    const page = JSON.parse(JSON.stringify(call(request, accountIds)));
    if (action === 'experiencePatterns' || !td) {
      const validate = action === 'experiencePatterns' ? validExperiencePatterns : validSessionReviews;
      const view = summary();
      const {admin, read, revision} = center.describe(team.byId('admin'), scope, accountIds);
      view.health.knowledge = {admin, read, revision, local: admin};
      assert.ok(validate(page, request, view, at));
      assert.equal(validate(page, request, {...view, company: td ? 'orgalpha' : 'orgbravo'}, at), false);
    }
    assert.equal(call(request, accountIds.slice(0, 1)).total, 0);
    assert.doesNotMatch(JSON.stringify(page), /测试投手|测试单元|targetId|objectId|binding|seal|learningKey/u);
    assert.doesNotMatch(JSON.stringify(page), td ? /广告归因付费|"payments"/u : /企业乙|实单|"orders"|"orderCount"/u);
    return page;
  }
  function add(index, pause, outcome) {
    const startedAt = start + index * day;
    const room = {company, roomId: String(82000 + index), awemeId, accountIds, anchorId: '81003', startedAt,
      status: 'LIVING', endedAt: null};
    activity.remember(room, accountIds[0], {marketing: [{id: objectId, projectId: '81005', awemeId}]}, startedAt + minute);
    for (let m = 1; m <= 90; m++) {
      const end = m === 90, through = startedAt + m * minute;
      at = through + (end ? 16 * minute : 0);
      const elapsed = Math.max(0, m - pause - 1);
      const spendFen = (m - (outcome === 'stopped' ? elapsed : 0)) * 150;
      const count = m + (outcome === 'flat' ? 0 : elapsed);
      const sample = {...room, observedAt: at, ...(end && {status: 'END', endedAt: through})};
      if (td) {
        Object.assign(sample, {ordersAt: at, partial: false, sessionSpendFen: spendFen, orderCount: count, paidCount: 999,
          orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
          spendByAccount: accountIds.map((accountId, i) => ({at, accountId, fen: i ? 0 : spendFen})),
          costBasis: {firstAt: through, through, spendFen, orderCount: count, unmatchedSpendFen: 0}});
      } else {
        Object.assign(sample, {adEligible: true, orderCount: 999, ordersAt: at, partial: false,
          adSamples: accountIds.map(accountId => ({accountId, at, fen: spendFen, paid: count}))});
        sample.orderAnalysis = resolveOrderAnalysis(sample, settings, at);
      }
      rooms = [sample];
      if (end) {
        const log = {at: startedAt + pause * minute, operator: '测试投手', objectId, objectType: '单元',
          objectName: '测试单元', title: '修改', changes: ['状态: 正常 -> 暂停']};
        for (const [i, id] of accountIds.entries()) activity.save(sample, id, i ? [] : [log],
          {through: through - 1, reconciled: at, last: at, status: 'ok', complete: true});
        if (!td) adArchive.record(rooms, at);
      }
      if (td) archive.record(summary());
      center.record(summary());
    }
    return room.roomId;
  }
  function markClosing(roomId) {
    const request = {action: 'operatorLessons', view: 'episodes', roomId};
    const [{id: episodeId}] = call(request, accountIds).rows;
    call({action: 'operatorReason', roomId, episodeId, code: 'closing', updatedAt: 0}, accountIds);
    const episodes = call(request, accountIds).rows;
    assert.equal(episodes[0].reason.code, 'closing');
    return episodes;
  }
  return {read, add, markClosing, db, summary, roster, now};
}

for (const [company, label] of [['orgbravo', '企业乙'], ['orgalpha', '企业甲']]) {
  test(label + '下播前的暂停与收尾时段重合，保留整场核算，排除操作效果票', async t => {
    const {read, add} = await history(t, company);
    for (const [index, pause] of [75, 79, 85].entries()) add(index, pause, 'faster');
    const page = read('experiencePatterns');
    assert.equal(page.coverage.operators, 3);
    assert.deepEqual(page.coverage.windows, {10: 0, 20: 0, 30: 0});
    assert.ok(page.rows.every(row => !row.action));
    const {rows} = read('sessionReviews');
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map(row => company === 'orgbravo' ? row.orderCount : row.payments), [94, 100, 104]);
    for (const row of rows) {
      assert.ok(row.mature && row.costFen > 0);
      assert.match(row.operatorSummary, /暂停.*收尾/u);
      assert.doesNotMatch(row.operatorSummary, /可对照|止损|改善/u);
      assert.doesNotMatch(row.nextCheck + row.validation.claim, /暂停|止损/u);
    }
  });

  test(label + '中段暂停保留独立成本与速度对照，持平计反例，停耗后回传不作效果证据', async t => {
    const {read, add} = await history(t, company);
    const faster = add(0, 40, 'faster'), flat = add(1, 40, 'flat');
    const stopped = add(2, 40, 'stopped');
    const page = read('experiencePatterns');
    assert.deepEqual(page.coverage.windows, {10: 2, 20: 2, 30: 2});
    const actions = page.rows.filter(row => row.action === 'pause');
    assert.equal(actions.length, 6);
    for (const card of actions) {
      assert.deepEqual([card.support, card.against], [1, 1]);
      assert.deepEqual(card.evidence.map(row => [row.roomIds, row.support]), [[[flat], false], [[faster], true]]);
      assert.match(card.summary, /暂停.*不能/u);
    }
    const {rows} = read('sessionReviews');
    assert.doesNotMatch(rows.find(row => row.roomId === stopped).operatorSummary, /可对照/u);
    assert.match(rows.find(row => row.roomId === faster).operatorSummary, /暂停记录不能确定操作原因或效果.*可对照/u);
  });

  test(label + '暂停后窗止于收尾起点可对照，跨入收尾的长窗口独立排除', async t => {
    const {read, add} = await history(t, company);
    const early = add(0, 49, 'faster');
    add(1, 50, 'faster');
    const page = read('experiencePatterns');
    assert.deepEqual(page.coverage.windows, {10: 2, 20: 2, 30: 1});
    const cards = page.rows.filter(row => row.action === 'pause');
    assert.equal(cards.length, 6);
    for (const row of cards) {
      assert.equal(row.support, row.minutes === 30 ? 1 : 2);
      if (row.minutes === 30) assert.deepEqual(row.evidence[0].roomIds, [early]);
    }
  });
}

test('企业甲中段暂停补注收尾后，单场和跨场同步撤回操作比较', async t => {
  const {read, add, markClosing} = await history(t, 'orgalpha');
  const roomId = add(0, 40, 'faster');
  assert.ok(read('experiencePatterns').rows.some(row => row.action === 'pause'));
  markClosing(roomId);
  assert.match(read('sessionReviews').rows[0].operatorSummary, /暂停.*收尾/u);
  const page = read('experiencePatterns');
  assert.deepEqual(page.coverage.windows, {10: 0, 20: 0, 30: 0});
  assert.ok(page.rows.every(row => !row.action));
});

test('企业乙经核验的收尾补注能排除已缓存窗口，保留分段核算', async t => {
  const {createKnowledgeRooms} = await import('../orgbravo/src/orgbravo/knowledge-rooms.mjs');
  const {buildExperiencePatterns} = await import('../orgbravo/src/orgbravo/experience-patterns.mjs');
  const {read, add, markClosing, db, summary, roster, now} = await history(t, 'orgbravo');
  const roomId = add(0, 40, 'faster');
  const {payload} = db.prepare('SELECT payload FROM td_knowledge_reviews WHERE roomId=?').get(roomId);
  const {review} = JSON.parse(payload);
  assert.equal(review.actions.length, 3);
  for (const row of review.actions) {
    assert.equal(row.after.through, row.at + (row.minutes + 1) * minute);
    delete row.after.through;
  }
  const library = createKnowledgeRooms({db, now, orderBinding: roster.orderBinding, label: roster.label});
  const [room] = library.reviewSessions(summary(), accountIds).sessions;
  const cards = episodes => buildExperiencePatterns({sessions: [{...room, ...review, episodes}], at: now()});
  assert.deepEqual(cards([]).map(row => row.id).sort(), read('experiencePatterns').rows.map(row => row.id).sort());
  const marked = cards(markClosing(roomId));
  assert.ok(marked.every(row => !row.action));
  assert.ok(marked.some(row => row.kind === 'openingCost'));
});
