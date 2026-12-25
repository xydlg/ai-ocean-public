import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {episodeLedger} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {createOperatorCatalog as orgbravoCatalog} from '../orgbravo/src/orgbravo/operator-catalog.mjs';
import {validOperatorLessons as orgbravoValid} from '../orgbravo/src/orgbravo/operator-reader.mjs';
import {buildOperatorLessons} from '../orgbravo/src/orgbravo/operator-lessons.mjs';
import {buildOperatorStrategies, classifyStrategy} from '../orgbravo/src/orgbravo/operator-strategies.mjs';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {createActivityStore} from '../orgalpha/src/orgalpha/center-activity-store.mjs';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {createKnowledgeActivity} from '../orgalpha/src/orgalpha/knowledge-activity.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createRoster} from '../orgalpha/src/orgalpha/roster.mjs';
import {createOperatorCatalog as orgalphaCatalog} from '../orgalpha/src/orgalpha/operator-catalog.mjs';
import {validOperatorLessons as orgalphaValid} from '../orgalpha/src/orgalpha/operator-reader.mjs';

const minute = 60_000, day = 1440 * minute;
const start = Date.parse('2026-12-01T09:00:00+08:00');
const pause = '状态: 正常 -> 暂停', up = '出价: 360 -> 380', down = '出价: 380 -> 360';
const budget = '日预算: 500 -> 600';

function readPages(view, read, valid) {
  const rows = {};
  for (const name of ['episodes', 'lessons', 'sequences', 'strategies']) {
    const request = {action: 'operatorLessons', view: name};
    const page = JSON.parse(JSON.stringify(read(request)));
    assert.equal(valid(page, request, view, view.asOf), true, name);
    assert.equal(page.total, 1);
    rows[name] = page.rows[0];
    page.rows[0].ambiguousPause = true;
    assert.equal(valid(page, request, view, view.asOf), false);
    delete page.rows[0].ambiguousPause;
  }
  assert.equal(rows.strategies.evidence[0].episodeId, rows.sequences.id);
  assert.equal(rows.strategies.evidence[0].outcome, rows.sequences.outcome);
  assert.equal(rows.lessons.evidence[0].episodeId, rows.episodes.id);
  assert.equal(rows.lessons.evidence[0].outcome, rows.sequences.outcome);
  return rows;
}

function view(company, at, room) {
  return {company, version: '2.0', asOf: at, rooms: [room],
    accounts: room.accountIds.map(accountId => ({accountId, awemes: [{awemeId: room.awemeId}]})),
    health: {directoryReady: true, directoryAt: at, ordersEnabled: company === 'orgbravo',
      knowledge: {admin: true, local: true, read: true, revision: 'a'.repeat(64)}}};
}

function orgbravo(t, index, changes, before, after) {
  const startedAt = start + index * day;
  const logs = [changes.map((change, i) => ({at: startedAt + 40 * minute + 1000 * i, changes: [change]})), []];
  const samples = [[29, 0, 0], [39, ...before], [41, before[0] + 500, before[1] + 2],
    [51, before[0] + 500 + after[0], before[1] + 2 + after[1]]];
  const ledger = episodeLedger(t, {startedAt, roomId: String(763000 + index), logs, samples});
  const {room, at} = ledger.read();
  const catalog = orgbravoCatalog(ledger);
  ledger.db.exec('PRAGMA query_only=ON');
  const rows = readPages(view('orgbravo', at, room), request =>
    catalog.read({sessions: [room], reference: null, asOf: at, request, admin: true}), orgbravoValid);
  assert.doesNotMatch(JSON.stringify(rows), /归因付费|payments|元\/次|合成广告|合成投手/u);
  return {room, at, ...rows};
}

function orgalpha(t, change, before, after) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const accountIds = ['87001', '87002'], awemeId = 'value_check';
  const base = {company: 'orgalpha', roomId: '87003', anchorId: '87004', accountIds, awemeId,
    startedAt: start, adEligible: true};
  const endedAt = start + 100 * minute;
  let clock = start;
  const now = () => clock;
  const archive = createAdArchive(db);
  const catalog = orgalphaCatalog({db, activity: createKnowledgeActivity({db}), roster: createRoster({db, now}), now});
  createCenterStore(db).directory(accountIds.map(accountId => ({accountId, name: null, awemes: [{awemeId}]})), start);
  const store = createActivityStore(db);
  const live = {...base, status: 'LIVING', endedAt: null};
  const closed = {...base, status: 'END', endedAt};
  for (const [i, id] of accountIds.entries()) {
    store.remember(live, id, {marketing: [{id: '721', projectId: '720', awemeId}]}, start + minute);
    const logs = [{at: start + 65 * minute, operator: '测试操作人', objectType: '单元', objectId: '721',
      objectName: '测试对象', title: '修改', changes: [change]}];
    const last = endedAt + 5 * minute;
    store.save(closed, id, i ? [] : logs, {through: endedAt - 1, reconciled: last, last, status: 'ok'});
  }
  const settings = {mode: 'ad', adScope: 'room', targetCostFen: 160, targetCount: 108};
  for (let m = 1; m <= 100; m++) {
    const at = start + m * minute + (m === 100 ? 15 * minute : 0);
    clock = at + (m === 100 ? 0 : 5000);
    const total = i => Math.min(m, 66) * before[i] + Math.max(0, m - 66) * after[i];
    const item = {...(m === 100 ? closed : live), observedAt: at, adSamples: accountIds.map(accountId =>
      ({accountId, at, paid: total(1), fen: total(0)}))};
    const room = {...item, orderAnalysis: resolveOrderAnalysis(item, settings, at)};
    const full = view('orgalpha', clock, room);
    if (m === 100) archive.record([room], clock);
    catalog.record(full);
    if (m < 100) continue;
    db.exec('PRAGMA query_only=ON');
    const rows = readPages(full, request => catalog.read({full, accountIds, admin: true, request}), orgalphaValid);
    assert.doesNotMatch(JSON.stringify(rows), /实单|orders|元\/单|测试操作人|测试对象/u);
    return rows;
  }
}

for (const [name, replay] of [['企业乙', (t, action, a, b) => orgbravo(t, 0, [action], a, b)], ['企业甲', orgalpha]]) {
  test(name + '按实际成交与消耗判定，停耗和零成交降耗均不能计支持，读回四种视图', t => {
    for (const [action, before, after, expected] of [
      [pause, [150, 1], [0, 0], 'observed'], [pause, [150, 0], [50, 0], 'observed'],
      [down, [150, 0], [50, 0], 'observed'], [down, [150, 0], [200, 0], 'against'],
      [down, [150, 1], [100, 1], 'support'], [budget, [150, 1], [200, 2], 'support'],
      [budget, [150, 1], [350, 2], 'against'], [up, [150, 1], [200, 0], 'against'],
      [up, [150, 1], [0, 2], 'observed'],
    ]) {
      const {strategies, lessons, sequences} = replay(t, action, before, after);
      assert.equal(sequences.outcome, expected);
      assert.equal(sequences.risk, {observed: 'neutral', against: 'adverse', support: 'favorable'}[expected]);
      for (const row of [strategies, lessons]) {
        assert.equal(row.support, Number(expected === 'support'));
        assert.equal(row.against, Number(expected === 'against'));
        assert.equal(row.observed, Number(expected === 'observed'));
        assert.match(row.summary, /消耗 [0-9.]+ → [0-9.]+ 元/u);
        assert.match(row.nextCheck, /10 分钟.*20、30 分钟/u);
        if (expected === 'against') assert.match(row.summary, /反例/u);
        if (action === budget) assert.match(row.nextCheck, /预算余量/u);
        if (action === up) assert.match(row.nextCheck, /调价幅度/u);
        if (name === '企业甲' && expected === 'support') assert.match(row.summary, /同场同阶段更早/u);
      }
    }
  });
}

test('已判收尾和暂停原因待核均隔离，旧快照的支持票不可沿用，旧客户端只接收既有字段', t => {
  const {room, at, episodes, sequences} = orgbravo(t, 0, [pause], [2000, 2], [1500, 3]);
  for (const closing of [true, false]) {
    const marked = closing ? {strategy: 'closing', risk: 'neutral', outcome: 'observed'} : {ambiguousPause: true};
    const sequence = {...sequences, strategy: 'control', risk: 'favorable', outcome: 'support', ...marked};
    const item = {...episodes, closing, ambiguousPause: !closing};
    assert.deepEqual(classifyStrategy({room, episode: sequence}), {
      strategy: closing ? 'closing' : 'control', risk: 'neutral', outcome: 'observed'});
    for (const [build, row] of [[buildOperatorStrategies, sequence], [buildOperatorLessons, item]]) {
      const sessions = [{...room, episodes: [row]}];
      const [card] = build({sessions, reference: null, at});
      assert.partialDeepStrictEqual(card, {tier: 'observation', support: 0, against: 0, observed: 1});
      assert.match(card.title, closing ? /收尾/u : /暂停原因待核/u);
      assert.doesNotMatch(JSON.stringify(card), /ambiguousPause|"closing":|正例/u);
      assert.deepEqual(build({sessions, reference: room, at}), []);
    }
  }
});

test('同向调价与预算联调保留早期失败样例，整组分列中段读数，不重复计票', t => {
  const history = Array.from({length: 10}, (_, i) =>
    orgbravo(t, i, [up, budget], [2000, 2], i ? [2500, 3] : [3500, 3]));
  for (const [build, key] of [[buildOperatorStrategies, 'sequences'], [buildOperatorLessons, 'episodes']]) {
    const sessions = history.map(entry => ({...entry.room, episodes: [entry[key]]}));
    const [card] = build({sessions, reference: null, at: history.at(-1).at});
    assert.partialDeepStrictEqual(card, {support: 9, against: 1, actions: 20, tier: 'stable'});
    assert.equal(card.evidence.length, 8);
    assert.equal(card.evidence.at(-1).outcome, 'against');
    assert.match(card.summary, /反例.*20.00 → 35.00 元.*成本上升.*正例.*20.00 → 25.00 元/u);
    assert.match(card.nextCheck, /预算余量.*调价幅度/u);
    if (key === 'sequences') assert.match(card.summary, /两段之间实测 2 分钟消耗 5.00 元、实单 2 单/u);
  }
});
