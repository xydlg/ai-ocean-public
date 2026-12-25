import assert from 'node:assert/strict';
import test from 'node:test';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {createOperatorCatalog} from '../src/orgbravo/operator-catalog.mjs';
import {buildOperatorEpisodes} from '../src/orgbravo/operator-episodes.mjs';
import {buildOperatorLessons} from '../src/orgbravo/operator-lessons.mjs';
import {validOperatorLessons} from '../src/orgbravo/operator-reader.mjs';
import {episodeLedger, episodeSession} from './orgbravo-operator-episodes-fixture.mjs';

const minute = 60_000, day = 1440 * minute;
const start = Date.parse('2026-12-01T09:00:00+08:00');
const log = change => ({changes: [change]});
const project = change => ({...log(change), objectType: '项目', objectId: '92'});
const pause = '状态: 正常 -> 暂停', bid = '出价: 360 -> 380', budget = '日预算: 500 -> 600';
const priced = [[29, 1000, 1], [39, 3000, 3], [41, 3600, 4], [51, 5200, 7]];

function room(t, id, options) {
  const data = episodeSession(t, {roomId: String(95200000 + id), startedAt: start + id * day,
    samples: priced, ...options});
  const episodes = buildOperatorEpisodes(data);
  assert.equal(episodes.length, 1);
  return {...data.room, episodes};
}

function lessons(sessions, reference = null) {
  return buildOperatorLessons({sessions, reference, at: Math.max(...sessions.map(item => item.ordersAt))});
}

function decision(t, id, entries, samples) {
  const logs = [entries.map((item, i) => ({...item, at: start + id * day + 40 * minute + 1000 * i})), []];
  return room(t, id, {logs, samples});
}

function latePause(t, id, entries, points) {
  const startedAt = start + id * day;
  const logs = [entries.map(([seconds, change]) => ({...change, at: startedAt + 160 * minute + seconds * 1000})), []];
  const samples = points.map(([offset, spendFen, orders]) => [160 + offset / minute, spendFen, orders]);
  return room(t, id, {anchorId: String(97000 + id), awemeId: 'replay_' + id,
    logs, samples, endedMinutes: 190, finalSpendFen: 60_000});
}

test('复核三组尾段暂停的同期读数，按整组实际时长归纳耗速和实单，跨主播只生成一条团队经验', t => {
  const one = latePause(t, 3, [[0, project(pause)]],
    [[-702563, 0, 0], [-70252, 24583, 0], [99221, 24583, 0], [749541, 26181, 0]]);
  const three = latePause(t, 1, [0, 1, 2].map(second => [second, log(pause)]),
    [[-725782, 0, 0], [-70352, 11509, 0], [84756, 11509, 0], [698179, 13507, 0]]);
  const ten = latePause(t, 2, [...Array.from({length: 9}, () => [0, log(pause)]), [10, project(pause)]],
    [[-686967, 0, 0], [-42873, 31962, 0], [42871, 31962, 0], [670954, 43151, 2]]);
  const sessions = [one, three, ten];
  assert.deepEqual(sessions.map(r => r.episodes[0].changes.length), [1, 3, 10]);
  assert.ok(sessions.every(r => r.episodes[0].quality === 'comparable'));
  const cards = lessons(sessions);
  assert.equal(cards.length, 4);
  const team = cards.find(row => row.scope === 'team');
  assert.partialDeepStrictEqual(team, {anchorName: '团队', stage: 'late', kind: 'pause', tier: 'single',
    episodes: 3, actions: 14, anchors: 3, days: 3, support: 1, against: 0, observed: 2});
  assert.match(team.title, /尾段.*有消耗零实单.*暂停.*耗速观察/u);
  assert.match(team.summary, /无法比较实单成本.*零单降耗仅观察/u);
  assert.match(team.summary, /每组 10 笔.*仅观察的记录中，每组 1、3 笔/u);
  assert.match(team.summary, /智擎项目 1 笔.*智擎项目 1 笔/u);
  assert.match(team.summary, /标准版单元 9 笔.*标准版单元 3 笔/u);
  assert.match(team.summary, /耗速下降 1 组.*仅观察的记录中.*耗速下降 2 组/u);
  assert.match(team.summary, /前后均未见实单 2 组/u);
  assert.match(team.summary, /后段出现实单 1 组/u);
  for (const pair of ['1399.61 → 88.46', '632.14 → 117.26', '1786.43 → 641.32', '实单 0 → 2 单']) {
    assert.ok(team.summary.includes(pair), team.summary);
  }
  assert.doesNotMatch(team.title + team.summary, /止损|控损|节省|导致|带来|促成|合成|replay_|广告户/u);
  assert.match(team.caution, /不能据此推断.*因果/u);
  assert.deepEqual(team.evidence.map(row => row.roomId), [one.roomId, ten.roomId, three.roomId]);
  assert.deepEqual(lessons([...sessions.toReversed(), one]), cards);
  assert.deepEqual(lessons(sessions, one).filter(row => row.scope === 'personal'), lessons([one]));
  assert.deepEqual(lessons(sessions, {...one, awemeId: 'another'}), [team]);
  const short = latePause(t, 4, [[0, log(pause)], [1, project(pause)]],
    [[-360000, 0, 0], [-60000, 2000, 0], [60000, 2500, 0], [360000, 6000, 9]]);
  assert.equal(short.episodes[0].quality, 'observed');
  const more = lessons([...sessions, short]).find(row => row.scope === 'team');
  assert.partialDeepStrictEqual(more, {id: team.id, observed: 3, episodes: 4, actions: 16, support: 1, against: 0});
  assert.match(more.summary, /短窗/u);
  assert.match(more.summary, /可比 1 组，涉及 1 位主播，每组 10 笔/u);
  assert.match(more.summary, /耗速下降 1 组.*仅观察的记录中.*耗速下降 2 组/u);
  assert.doesNotMatch(more.summary, /耗速上升|后段出现实单 2 组|9 单/u);
});

test('混合调整按全部方向组合归纳，无论顺序、版别、笔数，异向、纯提价和预算调整均分开', t => {
  const group = (id, entries) => decision(t, id, entries, priced);
  const combined = group(1, [log(budget), log(bid)]);
  const repeated = group(2, [project(bid), project('出价: 380 -> 420'), log('出价: 100 -> 150'), log(budget)]);
  const reduce = group(3, [log(bid), log('日预算: 500 -> 400')]);
  const lower = group(4, [log('出价: 380 -> 360'), log(budget)]);
  const reversal = group(5, [log(bid), log(budget), log(budget), log('出价: 380 -> 360')]);
  const onlyBid = group(6, [log(bid)]), onlyBudget = group(7, [log(budget)]);
  const rows = lessons([combined, repeated, reduce, lower, reversal, onlyBid, onlyBudget]);
  assert.equal(rows.length, 6);
  const mixed = rows.filter(row => row.kind === 'mixed');
  assert.equal(mixed.length, 4);
  assert.deepEqual(rows.filter(row => Object.hasOwn(row, 'jointDirection')).map(row => row.jointDirection), ['up']);
  assert.ok(mixed.slice(0, 3).every(item => item.observed === item.episodes && !item.support && !item.against &&
    item.tier === 'observation' && !Object.hasOwn(item, 'jointDirection')));
  const [joint] = mixed.filter(item => item.episodes === 2);
  assert.equal(joint.id, lessons([combined])[0].id);
  assert.partialDeepStrictEqual(joint, {jointDirection: 'up', actions: 6, tier: 'emerging', support: 2, against: 0, observed: 0});
  assert.match(joint.title, /提价、加预算/u);
  assert.match(joint.summary, /提价.*5\.56% 至 50\.00%.*加预算.*20\.00%/u);
  assert.match(joint.summary, /组合前后.*无法分摊/u);
  assert.match(mixed[0].title, /提价、降价、加预算/u);
  assert.match(mixed[1].title, /降价、加预算/u);
  assert.match(mixed[2].title, /提价、减预算/u);
  assert.deepEqual(rows.slice(0, 2).map(row => [row.kind, row.episodes, row.support]), [['budgetUp', 1, 1], ['bidUp', 1, 1]]);
});

test('同日不同版别和幅度的反例合并计票，托管回执与人工投手仍分开', t => {
  const first = room(t, 0, {logs: [[project('出价: 380 -> 210')], []]});
  const second = room(t, 1, {startedAt: start + 3 * 60 * minute, logs: [[log('出价: 380 -> 360'),
    {...log('出价: 360 -> 320'), at: start + 220 * minute + 1000}], []], samples: [...priced.slice(0, 3), [51, 6900, 5]]});
  const managed = room(t, 2, {logs: [[], []], controls: [{at: start + 2 * day + 40 * minute, source: 'managed', delay: 1000}]});
  const manual = room(t, 3, {logs: [[], []], controls: [{at: start + 3 * day + 40 * minute, source: 'manual', delay: 1000}]});
  const [human, automatic, ...others] = lessons([first, second, managed, manual]);
  assert.deepEqual(others, []);
  assert.partialDeepStrictEqual(human, {tier: 'disputed', days: 2, episodes: 3, actions: 4, support: 1, against: 1, observed: 0});
  assert.deepEqual(human.evidence.map(row => row.outcome), ['support', 'against', 'support']);
  assert.match(human.caution, /同日.*反例/u);
  assert.partialDeepStrictEqual(automatic, {tier: 'observation', actions: 1, support: 0, against: 0, observed: 1});
  assert.match(automatic.summary, /托管.*不作为投手经验计票/u);
});

test('联合降价减预算只核整组，反例与同向短窗保留，加入启停或溢价后禁止投票', t => {
  const down = log('出价: 380 -> 360'), cut = log('日预算: 600 -> 500');
  const a = decision(t, 0, [cut, down], priced);
  const b = decision(t, 1, [down, log('出价: 360 -> 340'), cut], [...priced.slice(0, 3), [51, 7800, 5]]);
  const short = decision(t, 2, [down, cut], [[34, 1000, 2], [39, 2000, 4], [41, 2100, 5], [46, 2600, 7]]);
  const [combined, ...other] = lessons([a, b, short]);
  assert.deepEqual(other, []);
  assert.partialDeepStrictEqual(combined, {jointDirection: 'down', kind: 'mixed', tier: 'disputed',
    episodes: 3, actions: 7, support: 1, against: 1, observed: 1});
  assert.deepEqual(combined.evidence.map(row => row.outcome), ['observed', 'against', 'support']);
  assert.match(combined.summary, /组合前后.*无法分摊.*耗速下降且实单成本未升.*仅有短窗.*实单成本上升 1 组/u);
  const task = {...log('增幅: 15% -> 10%'), objectType: '定向溢价任务', objectId: '93'};
  for (const [index, extra] of [log(pause), log('状态: 暂停 -> 正常'), task].entries()) {
    const item = decision(t, index + 3, [down, cut, extra], priced);
    assert.equal(item.episodes[0].quality, 'comparable');
    const [lesson] = lessons([item]);
    assert.partialDeepStrictEqual(lesson, {kind: 'mixed', tier: 'observation', support: 0, against: 0, observed: 1});
    assert.ok(!Object.hasOwn(lesson, 'jointDirection'));
  }
});

test('出价和增幅联改核实同一底价后按整组计票，底价、方向、归属待核不计票', t => {
  const linked = (from, to, target, objectId) => ({objectType: '项目', objectId: '92',
    title: '修改定向调控任务: ' + objectId + '(31以上)',
    changes: ['修改 出价: 414.00 -> ' + target, '修改 出价增幅: ' + from + '% -> ' + to + '%']});
  const group = (id, ...entries) => decision(t, id, entries, priced);
  const up = group(0, linked(15, 25, '450.00', '93'));
  const down = group(1, linked(15, 5, '378.00', '93'));
  const another = group(2, linked(15, 7, '385.20', '93'));
  const plain = group(3, log('出价: 414.00 -> 378.00'));
  const [single, pair, raised] = lessons([up, down, another, plain]);
  assert.partialDeepStrictEqual(single, {kind: 'bidDown', episodes: 1, support: 1});
  assert.partialDeepStrictEqual(pair, {kind: 'bidDown', episodes: 2, support: 2, actions: 2});
  assert.partialDeepStrictEqual(raised, {kind: 'bidUp', episodes: 1, support: 1});
  assert.match(pair.summary, /出价和溢价同步变动.*无法单独评价调价.*下调溢价.*8 至 10 个百分点/u);
  assert.ok([single, pair, raised].every(row => !Object.hasOwn(row, 'jointDirection')));
  const uncertain = group(4, linked(15, 5, '378.01', '93'));
  const opposite = group(5, linked(15, 25, '378.00', '93'));
  const interference = group(6, linked(15, 5, '378.00', '94'));
  const compoundBudget = group(7, linked(15, 25, '450.00', '93'), project(budget));
  assert.equal(compoundBudget.episodes[0].quality, 'comparable');
  for (const item of [uncertain, opposite, interference, compoundBudget]) {
    const [row] = lessons([item]);
    assert.partialDeepStrictEqual(row, {tier: 'observation', support: 0, against: 0, observed: 1});
    assert.ok(!Object.hasOwn(row, 'jointDirection'));
  }
  const separated = lessons([uncertain, opposite, interference, down]);
  assert.equal(separated.length, 2);
  assert.partialDeepStrictEqual(separated[0], {episodes: 3, observed: 2, support: 1, tier: 'single'});
  assert.match(separated[0].summary, /同期干扰 1 组.*依据不足 1 组/u);
  assert.match(separated[1].title, /降价、上调溢价/u);
});

test('中心读取同向联合操作，终值订正只影响长窗，主窗口按整组计一票并通过桌面校验', t => {
  const ledger = episodeLedger(t, {startedAt: start, samples: [...priced, [60, 7000, 10]], endedMinutes: 61,
    finalSpendFen: 7100, finalOrders: 10, unmatchedOrders: 0, logs: [[project(bid),
      {...project(budget), at: start + 40 * minute + 7000}], []]});
  const {room, at} = ledger.settle(16, 7200, 10);
  const catalog = createOperatorCatalog(ledger);
  ledger.db.exec('PRAGMA query_only=ON');
  const request = {action: 'operatorLessons', kind: 'mixed'};
  const page = catalog.read({sessions: [room], reference: null, asOf: at, request, admin: true});
  assert.partialDeepStrictEqual(page.coverage, {comparable: 1, actions: 2, episodes: 1, windows: {10: 1, 20: 0}});
  assert.partialDeepStrictEqual(page.rows[0], {kind: 'mixed', jointDirection: 'up', tier: 'single', support: 1, against: 0});
  assert.match(page.rows[0].summary, /其他窗口受订正影响 1 组/u);
  assert.doesNotMatch(JSON.stringify(page.rows), /合成投手|合成广告|targetId|objectId|accountId|operatorCorrectionFrom/u);
  const view = {company: 'orgbravo', version: '2.0', asOf: at, rooms: [],
    accounts: room.accountIds.map(accountId => ({accountId, awemes: [{awemeId: room.awemeId}]})),
    health: {directoryReady: true, ordersEnabled: true, directoryAt: at,
      knowledge: {admin: true, local: true, read: true, revision: 'a'.repeat(64)}}};
  const verify = value => validOperatorLessons(value, request, view, at);
  assert.equal(verify(JSON.parse(JSON.stringify(page))), true);
  for (const mutate of [row => { delete row.jointDirection; }, row => { row.jointDirection = 'both'; },
    row => { row.actions = 1; }, row => { row.adjustments = []; }]) {
    const copy = structuredClone(page);
    mutate(copy.rows[0]);
    assert.equal(verify(copy), false);
  }
});

test('同户历史快照只能补充操作记录，归属待核的联合调整不影响实测组数和独立票', t => {
  const ledger = episodeLedger(t, {startedAt: start, samples: [...priced.slice(0, 3), [51, 9000, 4]],
    logs: [[project(bid), {...project(budget), at: start + 40 * minute + 7000}], []]});
  const {room: current} = ledger.read(), [accountId] = current.accountIds;
  ledger.db.prepare("UPDATE td_activity_session SET owners='[]' WHERE roomId=? AND accountId=?").run(current.roomId, accountId);
  assert.deepEqual(ledger.read().source.events, []);
  const store = createActivityStore(ledger.db);
  const past = {...current, roomId: '999701', startedAt: start - day, status: 'LIVING', endedAt: null};
  store.remember(past, accountId, {standard: [{id: '92', projectId: '92', awemeId: current.awemeId}]}, past.startedAt + minute);
  const endedAt = past.startedAt + 30 * minute, last = endedAt + 10 * minute;
  store.save({...past, status: 'END', endedAt}, accountId, [], {through: endedAt - 1, reconciled: last, last, status: 'ok'});
  ledger.db.exec('PRAGMA query_only=ON');
  const data = ledger.read(), episodes = buildOperatorEpisodes(data);
  assert.partialDeepStrictEqual(episodes[0], {ownerEvidence: 'historical', quality: 'observed', complete: false});
  const historical = {...data.room, episodes};
  const [only] = lessons([historical]);
  assert.partialDeepStrictEqual(only, {jointDirection: 'up', tier: 'observation', observed: 1, support: 0, against: 0});
  assert.match(only.summary, /仅观察.*当场对象归属待核 1 组/u);
  const verified = decision(t, 1, [log(bid), log(budget)], priced);
  const [card] = lessons([historical, verified]);
  assert.partialDeepStrictEqual(card, {kind: 'mixed', jointDirection: 'up', episodes: 2, actions: 4, tier: 'single',
    support: 1, against: 0, observed: 1});
  assert.match(card.summary, /当场对象归属待核 1 组.*可比 1 组.*标准版单元 2 笔.*仅观察的记录中.*智擎项目 2 笔/u);
  assert.doesNotMatch(card.summary, /耗速上升|后段有消耗零实单/u);
});

test('128 笔整组保留全部方向和首末笔，标题、摘要与核对提示均在原有长度内', t => {
  const changes = [log('出价: 100 -> 110'), project('出价: 200 -> 175'), log(budget), project('日预算: 800 -> 400'),
    {...log('增幅: 10% -> 19%'), objectType: '定向溢价任务', objectId: '93'},
    {...log('增幅: 30% -> 10%'), objectType: '定向溢价任务', objectId: '93'},
    log(pause), project('状态: 暂停 -> 正常')];
  const entries = Array.from({length: 128}, (_, i) => changes[i % changes.length]);
  const [card] = lessons([decision(t, 0, entries, [[29, 1000, 1], [39, 3000, 3], [43, 3600, 4], [53, 5300, 7]])]);
  assert.partialDeepStrictEqual(card, {kind: 'mixed', episodes: 1, actions: 128, observed: 1, tier: 'observation'});
  assert.ok(!Object.hasOwn(card, 'jointDirection'));
  assert.match(card.title, /提价、降价、加预算、减预算、上调溢价、下调溢价、暂停、开启/u);
  assert.match(card.summary, /上调溢价.*9 个百分点.*下调溢价.*20 个百分点.*首笔标准版单元提价.*末笔智擎项目开启/u);
  for (const [key, limit] of [['title', 100], ['summary', 1024], ['nextCheck', 256], ['caution', 1024]]) {
    assert.ok(card[key].length > 0 && card[key].length <= limit);
    assert.doesNotMatch(card[key], /合成|undefined|NaN|Infinity/u);
  }
});
