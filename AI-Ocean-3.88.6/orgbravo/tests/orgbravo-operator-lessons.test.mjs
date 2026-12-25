import assert from 'node:assert/strict';
import test from 'node:test';
import {buildOperatorEpisodes} from '../src/orgbravo/operator-episodes.mjs';
import {buildOperatorLessons, operatorKind} from '../src/orgbravo/operator-lessons.mjs';
import {episodeSession} from './orgbravo-operator-episodes-fixture.mjs';

const minute = 60_000, day = 1440 * minute;
const start = Date.parse('2026-12-01T09:00:00+08:00');
const bid = '出价: 360.00 -> 380.00', pause = '状态: 正常 -> 暂停';
const log = change => ({changes: [change]});
const task = change => ({...log(change), objectType: '定向溢价任务', objectId: '93'});
const samples = (spend, orders) => [[29, 1000, 1], [39, 3000, 3], [41, 3600, 4], [51, 3600 + spend, 4 + orders]];
const status = row => [row.episodes, row.support, row.against, row.observed, row.tier];
const inspect = sessions => buildOperatorLessons({sessions, at: Math.max(...sessions.map(row => row.ordersAt)), reference: null});

function session(t, id, options) {
  const data = episodeSession(t, {startedAt: start + id * day, roomId: String(98231000 + id), ...options});
  const episodes = buildOperatorEpisodes(data);
  assert.equal(episodes.length, 1);
  return {...data.room, episodes};
}

test('同一笔操作的五档轨迹只按主窗口计一次，按实际时长比较成本、出单速度和耗速', t => {
  const room = session(t, 0, {logs: [[log(bid)], []], samples: [
    [9, 900, 9], [19, 1900, 19], [29, 2900, 29], [34, 3400, 34], [36, 3600, 36], [39, 3900, 39],
    [41, 4100, 41], [44, 4500, 42], [46, 4900, 43], [52, 5600, 59], [61, 8000, 60], [71, 13000, 61],
  ]});
  const original = structuredClone(room), [event] = room.episodes;
  assert.deepEqual(event.windows.filter(row => row.status === 'ready').map(row => row.minutes), [3, 5, 10, 20, 30]);
  assert.equal(event.primary, 10);
  const [card] = inspect([room, original]);
  assert.deepEqual(status(card), [1, 0, 0, 1, 'observation']);
  assert.equal(card.kind, 'bidUp');
  assert.equal(card.stage, 'steady');
  assert.match(card.title, /中段.*操作前.*有实单.*标准版单元提价.*放量观察/u);
  assert.match(card.summary, /提价 5.56%.*360.00 → 380.00 元/u);
  assert.match(card.summary, /消耗 10.00 → 15.00 元.*实单 10 → 18 单.*成本 1.00 元\/单 → 0.83 元\/单/u);
  assert.match(card.summary, /每小时消耗 60.00 → 81.82 元.*每小时实单 60.00 → 98.18 单/u);
  assert.match(card.summary, /更长窗口的结果与主窗口不一致 1 组/u);
  assert.match(card.nextCheck, /10 分钟.*20、30 分钟/u);
  assert.match(card.caution, /主窗口.*因果/u);
  assert.deepEqual(card.evidence, [{roomId: room.roomId, episodeId: event.id, at: event.at, outcome: 'observed'}]);
  const short = session(t, 0, {logs: [[log(bid)], []], samples: [[29, 2900, 29], [39, 3900, 39],
    [41, 4100, 41], [52, 5600, 59]]});
  assert.deepEqual(status(inspect([short])[0]), [1, 1, 0, 0, 'single']);
  assert.deepEqual(room, original);
  assert.deepEqual(inspect([room]), [card]);
});

test('提价后无实单和加预算后单速加快但成本上升均保留反例，持平不算改善', t => {
  const zero = session(t, 0, {logs: [[log(bid)], []], samples: samples(2600, 0)});
  const cost = session(t, 1, {logs: [[log('日预算: 500 -> 600')], []], samples: samples(4600, 4)});
  const equal = session(t, 2, {});
  const [same, budget, price] = inspect([zero, cost, equal]);
  assert.deepEqual(status(same), [1, 0, 0, 1, 'observation']);
  assert.equal(same.evidence[0].outcome, 'observed');
  for (const card of [budget, price]) assert.deepEqual(status(card), [1, 0, 1, 0, 'single']);
  assert.match(price.summary, /有消耗零实单.*实单 2 → 0 单.*成本 10.00 元\/单 → 无法核算/u);
  assert.equal(budget.kind, 'budgetUp');
  assert.match(budget.summary, /实单成本上升.*加预算 20.00%.*成本 10.00 元\/单 → 11.50 元\/单/u);
  assert.match(same.summary, /持平/u);
});

test('暂停后零消耗单列，前后均为零单只核耗速，开投前无消耗也能观察是否出现实单', t => {
  const paused = session(t, 1, {logs: [[log(pause)], []], samples: samples(0, 0)});
  const empty = session(t, 2, {logs: [[log(pause)], []], samples: [[29, 3000, 1], [39, 5000, 1], [41, 5100, 1], [51, 5400, 1]]});
  const enabled = session(t, 3, {logs: [[log('状态: 暂停 -> 正常')], []],
    samples: [[29, 0, 0], [39, 0, 0], [41, 0, 0], [51, 3000, 2]]});
  const [open, noOrders, off] = inspect([paused, empty, enabled]);
  assert.deepEqual(status(open), [1, 1, 0, 0, 'single']);
  for (const card of [noOrders, off]) assert.deepEqual(status(card), [1, 0, 0, 1, 'observation']);
  assert.equal(off.kind, 'pause');
  assert.match(off.title, /耗速与实单观察/u);
  assert.doesNotMatch(off.title + off.summary, /止损|控损|节省/u);
  assert.match(off.summary, /暂停后零消耗.*每小时消耗 120.00 → 0.00/u);
  assert.match(noOrders.summary, /零单降耗仅观察.*前后均未见实单/u);
  assert.match(noOrders.nextCheck, /回传延迟/u);
  assert.doesNotMatch(noOrders.summary, /节省|元\/单|NaN|Infinity/u);
  assert.equal(open.kind, 'enable');
  assert.match(open.summary, /有消耗且出现实单.*实单成本 无法核算 → 15.00 元\/单/u);
});

test('短窗、收尾、单侧和没有读数均保留观察，订正和托管案例不参与投手计票', t => {
  const short = session(t, 0, {samples: [[34, 1000, 2], [39, 2000, 4], [41, 2100, 5], [46, 2600, 7]]});
  const ending = session(t, 1, {endedMinutes: 50});
  const missing = session(t, 2, {samples: []});
  const before = session(t, 3, {samples: [[29, 1000, 1], [39, 3000, 3]]});
  const corrected = session(t, 4, {samples: [[5, 800, 1], [6, 700, 1], ...samples(1000, 3)]});
  const managed = session(t, 5, {logs: [[], []], controls: [{at: start + 5 * day + 40 * minute, source: 'managed', delay: 1000}]});
  for (const room of [short, ending, missing, before, corrected, managed]) {
    const [card] = inspect([room]);
    assert.deepEqual(status(card), [1, 0, 0, 1, 'observation']);
    assert.equal(card.evidence[0].outcome, 'observed');
    assert.doesNotMatch(JSON.stringify(card), /undefined|NaN|Infinity/u);
  }
  assert.match(inspect([short])[0].summary, /短窗/u);
  assert.match(inspect([ending])[0].title, /收尾/u);
  assert.match(inspect([missing])[0].summary, /前后均缺/u);
  assert.match(inspect([before])[0].summary, /仅有操作前/u);
  assert.match(inspect([corrected])[0].summary, /订正/u);
  assert.match(inspect([managed])[0].summary, /托管/u);
  const grouped = inspect([short, ending, missing, before, corrected, managed]);
  assert.equal(grouped.reduce((n, item) => n + item.episodes, 0), 6);
  managed.episodes[0].reason = {code: 'closing', updatedAt: managed.ordersAt};
  const closure = inspect([ending, managed]);
  assert.equal(closure.length, 2);
  assert.match(closure[0].title, /托管收尾观察/u);
});

test('单笔和同向连调合并归纳，异向组合及任务溢价单列，组合不拆票', t => {
  const single = session(t, 0, {logs: [[log(bid)], []], samples: samples(2500, 3)});
  const entries = (id, change) => [[log(bid), {...log(change), at: start + id * day + 40 * minute + 20000}], []];
  const repeat = session(t, 1, {logs: entries(1, '出价: 380 -> 390'), samples: samples(2500, 3)});
  const mixed = session(t, 2, {logs: entries(2, '日预算: 900 -> 720'), samples: samples(2500, 3)});
  const premium = session(t, 3, {logs: [[task('增幅: 15% -> 10%')], []], samples: samples(1200, 3)});
  const linked = session(t, 4, {logs: [[{objectType: '项目', objectId: '92', title: '修改定向调控任务: 93(31以上)',
    changes: ['修改 出价: 414.00 -> 378.00', '修改 出价增幅: 15% -> 5%']}], []]});
  const rows = inspect([single, repeat, mixed, premium, linked]);
  assert.equal(rows.length, 4);
  assert.equal(new Set(rows.map(row => row.id)).size, 4);
  assert.deepEqual(rows.map(row => [row.kind, row.actions, row.support, row.observed]), [
    ['bidDown', 1, 0, 1], ['rateDown', 1, 1, 0], ['mixed', 2, 0, 1], ['bidUp', 3, 2, 0],
  ]);
  assert.equal(operatorKind(repeat.episodes[0]), 'bidUp');
  assert.deepEqual(status(rows[0]), [1, 0, 0, 1, 'observation']);
  assert.equal(linked.episodes[0].quality, 'comparable');
  assert.match(rows[0].summary, /同步变动.*溢价 15% → 5%/u);
  assert.match(rows[1].summary, /下调溢价 5 个百分点/u);
  assert.match(rows[2].summary, /提价.*减预算/u);
  assert.deepEqual(status(rows[3]), [2, 2, 0, 0, 'emerging']);
  assert.equal(rows[3].id, inspect([single])[0].id);
  assert.equal(rows[3].id, inspect([repeat])[0].id);
  assert.match(rows[3].summary, /每组 1、2 笔.*2\.63% 至 5\.56%/u);
  assert.deepEqual(rows[3].evidence.map(item => item.roomId), [repeat.roomId, single.roomId]);
  assert.doesNotMatch(JSON.stringify(rows), /合成投手|合成广告|31以上|合成业务姓名|accountIds|anchorId|targetId/u);
});

test('同一主播按北京时间开播日去重，冲突合计一份反例，跨日新场另计', t => {
  const first = session(t, 0, {startedAt: start + 12 * 60 * minute, samples: samples(1600, 2)});
  const second = session(t, 1, {startedAt: start + (14 * 60 + 30) * minute, samples: samples(3000, 1)});
  const third = session(t, 2, {startedAt: start + day, samples: samples(1600, 2)});
  const [mixed] = inspect([first, second]);
  assert.deepEqual(status(mixed), [2, 0, 1, 0, 'disputed']);
  assert.equal(mixed.days, 1);
  assert.deepEqual(mixed.evidence.map(row => row.outcome), ['against', 'support']);
  assert.match(mixed.caution, /同日.*反例/u);
  const [combined] = inspect([third, second, first]);
  assert.deepEqual(status(combined), [3, 1, 1, 0, 'disputed']);
  assert.equal(combined.days, 2);
});

test('可信分层依赖独立日期和反例，截断仍保留旧反例，新增两次反例和过期会降级', t => {
  const rooms = Array.from({length: 13}, (_, id) => session(t, id, {samples: id && id < 11 ? samples(2700, 3) : samples(2700, 1)}));
  const get = count => inspect(rooms.slice(0, count))[0];
  assert.deepEqual(status(get(3)), [3, 2, 1, 0, 'emerging']);
  assert.deepEqual(status(get(4)), [4, 3, 1, 0, 'reference']);
  assert.deepEqual(status(get(5)), [5, 4, 1, 0, 'stable']);
  const card = get(11);
  assert.deepEqual(status(card), [11, 10, 1, 0, 'stable']);
  assert.equal(card.evidence.length, 8);
  assert.equal(card.evidence.at(-1).roomId, rooms[0].roomId);
  assert.equal(card.evidence.at(-1).outcome, 'against');
  assert.equal(card.lastAt, card.evidence[0].at);
  const [stale] = buildOperatorLessons({sessions: rooms.slice(0, 11), reference: null, at: start + 72 * day});
  assert.equal(stale.tier, 'emerging');
  assert.match(stale.caution, /60 天/u);
  const recent = get(13);
  assert.equal(recent.tier, 'disputed');
  assert.match(recent.caution, /最近两份/u);
});

test('同主播严格核对主播 ID、抖音号，团队保留另一位主播和反例，不将一人的方向推广为团队稳定经验', t => {
  const own = Array.from({length: 9}, (_, id) => session(t, id + 1, {samples: samples(1600, 2)}));
  const other = session(t, 0, {samples: samples(3000, 1), anchorId: '900002', anchorName: '乙主播', awemeId: 'private_2'});
  const history = [other, ...own], at = history.at(-1).ordersAt;
  const reference = {...own[0], roomId: '99', startedAt: at + minute};
  const build = reference => buildOperatorLessons({sessions: history, reference, at: at + day});
  const cards = build(null);
  const team = cards.find(row => row.scope === 'team');
  assert.equal(cards.length, 3);
  assert.deepEqual([team.anchors, team.days, team.support, team.against, team.tier], [2, 10, 9, 1, 'emerging']);
  assert.ok(team.evidence.some(item => item.roomId === other.roomId));
  assert.match(team.caution, /1 位主播.*反例/u);
  assert.doesNotMatch(JSON.stringify(team), /乙主播|展示名|private_2|合成广告|合成投手/u);
  assert.equal(build(reference).length, 2);
  assert.deepEqual(build({...reference, awemeId: 'elsewhere'}), [team]);
  assert.deepEqual(build({...reference, anchorId: other.anchorId}), [team]);
  assert.deepEqual(inspect(history.toReversed()), cards);
});

test('出价和预算调幅不拆分同向决策，单笔展示仍按原值精确区分 10% 与 30% 边界', t => {
  for (const [field, values, kind] of [['出价', [110, 110.01, 130, 130.01], 'bidUp'],
    ['日预算', [90, 89.99, 70, 69.99], 'budgetDown']]) {
    const rooms = values.map((target, id) =>
      session(t, id, {logs: [[log(`${field}: 100 -> ${target}`)], []], samples: samples(1600, 3)}));
    const [card, ...others] = inspect(rooms);
    assert.deepEqual(others, []);
    assert.equal(card.kind, kind);
    assert.deepEqual(status(card), [4, 4, 0, 0, 'reference']);
    assert.match(card.summary, /10\.00% 至 30\.01%/u);
    assert.doesNotMatch(card.title, /超过/u);
    const cards = rooms.map(room => inspect([room])[0]);
    assert.ok(cards.every(row => row.kind === kind && row.support === 1 && row.id === card.id));
    assert.match(cards[0].title, /不超过 10%/u);
    assert.match(cards[1].title, /超过 10% 且不超过 30%/u);
    assert.match(cards[2].title, /超过 10% 且不超过 30%/u);
    assert.match(cards[3].title, /超过 30%/u);
  }
});

test('事后补注下播收尾仅留观察，其他原因不反推操作意图，未配置展示名仍可查看', t => {
  const room = session(t, 0, {anchorName: null, samples: samples(1500, 2)});
  const [original] = inspect([room]);
  assert.equal(original.anchorName, '未命名主播');
  assert.equal(original.support, 1);
  for (const code of ['scale', 'control', 'stopLoss', 'test', 'recover', 'other', 'unknown']) {
    room.episodes[0].reason = {code, updatedAt: room.ordersAt};
    assert.deepEqual(inspect([room]), [original]);
  }
  room.episodes[0].reason = {code: 'closing', updatedAt: room.ordersAt};
  const [review] = inspect([room]);
  assert.deepEqual(status(review), [1, 0, 0, 1, 'observation']);
  assert.match(review.title, /收尾观察/u);
  assert.match(review.summary, /复盘补注/u);
});

test('长窗口缺少 10 分钟端点仍采用 20 分钟对照，短窗只作观察且不能提升证据等级', t => {
  const room = session(t, 0, {samples: [[19, 1000, 1], [39, 3000, 3], [41, 3600, 4], [61, 5300, 6]]});
  assert.equal(room.episodes[0].primary, 20);
  const short = session(t, 1, {samples: [[34, 1000, 2], [39, 2000, 4], [41, 2100, 5], [46, 2600, 7]]});
  const [card] = inspect([room, short]);
  assert.deepEqual(status(card), [2, 1, 0, 1, 'single']);
  assert.equal(card.days, 2);
  assert.match(card.summary, /最近可比的一组.*前后各 20 分钟/u);
  assert.deepEqual(card.evidence.map(row => row.outcome), ['observed', 'support']);
});
