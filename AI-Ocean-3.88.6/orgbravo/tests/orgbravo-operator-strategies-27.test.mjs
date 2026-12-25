import assert from 'node:assert/strict';
import test from 'node:test';
import {createActivityStore} from '../src/orgbravo/center-activity-store.mjs';
import {createOperatorCatalog} from '../src/orgbravo/operator-catalog.mjs';
import {validOperatorLessons} from '../src/orgbravo/operator-reader.mjs';
import {buildOperatorSequences} from '../src/orgbravo/operator-sequences.mjs';
import {buildOperatorStrategies, classifyStrategy} from '../src/orgbravo/operator-strategies.mjs';
import {episodeLedger, episodeSession} from './orgbravo-operator-episodes-fixture.mjs';

const minute = 60_000, day = 1440 * minute;
const start = Date.parse('2026-12-01T09:00:00+08:00');
const pause = '状态: 正常 -> 暂停', enable = '状态: 暂停 -> 正常';
const down = '出价: 380 -> 360', up = '出价: 360 -> 380';
const log = change => ({changes: [change]});
const project = change => ({...log(change), objectType: '项目', objectId: '92'});
const readings = (spend, orders) => [[29, 100, 0], [39, 2100, 2], [41, 2500, 3], [51, 2500 + spend, 3 + orders]];
const at = (index, offset) => start + index * day + offset * minute;
const sessionsAt = sessions => Math.max(...sessions.map(room => room.ordersAt));
const cards = sessions => buildOperatorStrategies({sessions, at: sessionsAt(sessions), reference: null});
const result = episode => [episode.strategy, episode.outcome, episode.risk];
const votes = row => [row.support, row.against, row.observed, row.favorable, row.adverse, row.tier];

function session(t, index, options) {
  const data = episodeSession(t, {roomId: String(9360000 + index), startedAt: start + index * day,
    samples: readings(1500, 3), ...options});
  const episodes = buildOperatorSequences(data);
  assert.equal(episodes.length, 1);
  const [episode] = episodes;
  assert.deepEqual(classifyStrategy({room: data.room, episode}), {
    strategy: episode.strategy, outcome: episode.outcome, risk: episode.risk,
  });
  return {...data.room, episodes};
}

test('同对象回调区分先降后升与先升后降，启停区分恢复、试投和不同对象切换', t => {
  const pair = (index, first, second) => session(t, index, {
    samples: [[29, 100, 0], [39, 2100, 2], [44, 2800, 4], [46, 3500, 5], [56, 5000, 8]],
    logs: [[first, {...second, at: at(index, 45)}], []],
  });
  const rooms = [pair(0, log(down), log(up)), pair(1, log(up), log(down)), pair(2, log(pause), log(enable)),
    pair(3, log(enable), log(pause)), pair(4, log(pause), project(enable)), pair(5, log(enable), project(pause)),
    pair(6, log(down), project(up)), pair(7, log(down), log('日预算: 360 -> 380')),
    pair(8, log(down), log('出价: 350 -> 370'))];
  assert.deepEqual(rooms.map(r => r.episodes[0].strategy),
    ['rollback', 'rollback', 'recover', 'test', 'switch', 'switch', 'mixed', 'mixed', 'mixed']);
  for (const room of rooms.slice(0, 6)) {
    const [episode] = room.episodes;
    assert.deepEqual(result(episode), [episode.strategy, 'support', 'favorable']);
    assert.equal(episode.kind, 'mixed');
    assert.deepEqual(episode.objects, episode.strategy === 'switch' ? [1, 2] : [1, 1]);
    const [row] = cards([room]);
    assert.deepEqual(votes(row), [1, 0, 0, 1, 0, 'single']);
    assert.equal(row.actions, 2);
    assert.equal(row.evidence[0].episodeId, episode.id);
  }
  const [rise, fall] = cards(rooms.slice(0, 2));
  assert.notEqual(rise.id, fall.id);
  assert.match(rise.title, /回调.*提价.*降价/u);
  assert.match(fall.title, /回调.*降价.*提价/u);
  assert.match(fall.summary, /380\.00 → 360\.00 元.*360\.00 → 380\.00 元.*实单 2 → 3 单/u);
  assert.match(fall.summary, /两段之间实测 7 分钟消耗 14\.00 元、实单 3 单/u);
  assert.match(fall.summary, /第 2 笔前最近一次读数.*消耗 7\.00 元、实单 2 单/u);
  assert.match(fall.nextCheck, /回调间隔.*10 分钟.*20、30 分钟/u);
});

test('真实目录读取多窗回调，主窗按实际时长核算，长窗反向不计票且响应可校验', t => {
  const ledger = episodeLedger(t, {startedAt: start, logs: [[log(down), {...log(up), at: at(0, 45)}], []],
    samples: [[9, 900, 9], [19, 1900, 19], [29, 2900, 29], [34, 3400, 34], [36, 3600, 36], [39, 3900, 39],
      [42, 4200, 42], [45, 4500, 45], [46, 5100, 51], [49, 5800, 52], [51, 6100, 53], [57, 6600, 69],
      [66, 12900, 70], [76, 18200, 71]]});
  const {room, at: now} = ledger.read();
  const catalog = createOperatorCatalog(ledger);
  ledger.db.exec('PRAGMA query_only=ON');
  const view = {company: 'orgbravo', version: '2.0', asOf: now, rooms: [],
    accounts: room.accountIds.map(accountId => ({accountId, awemes: [{awemeId: room.awemeId}]})),
    health: {directoryReady: true, ordersEnabled: true, directoryAt: now,
      knowledge: {admin: true, local: true, read: true, revision: 'b'.repeat(64)}}};
  const read = mode => {
    const request = {action: 'operatorLessons', view: mode, kind: 'mixed'};
    const page = catalog.read({sessions: [room], reference: null, asOf: now, request, admin: true});
    assert.partialDeepStrictEqual(page.coverage, {episodes: 1, actions: 2, comparable: 1});
    assert.equal(validOperatorLessons(JSON.parse(JSON.stringify(page)), request, view, now), true);
    assert.equal(page.total, 1);
    return page.rows[0];
  };
  const sequence = read('sequences'), row = read('strategies');
  assert.deepEqual(sequence.windows.filter(w => w.status === 'ready').map(w => w.minutes), [3, 5, 10, 20, 30]);
  assert.equal(sequence.primary, 10);
  assert.deepEqual(result(sequence), ['rollback', 'observed', 'neutral']);
  assert.deepEqual(votes(row), [0, 0, 1, 0, 0, 'observation']);
  assert.equal(row.evidence[0].outcome, 'observed');
  assert.match(row.summary, /长窗反向时不计票/u);
  assert.equal(row.evidence[0].episodeId, sequence.id);
  assert.match(row.summary, /20 分钟.*30 分钟.*1 组与主窗口方向不一致/u);
  assert.match(row.summary, /消耗 10\.00 → 15\.00 元.*实单 10 → 18 单.*每小时消耗 60\.00 → 81\.82 元/u);
  assert.match(row.summary, /每小时实单 60\.00 → 98\.18 单.*实单成本 1\.00 → 0\.83 元/u);
  assert.doesNotMatch(JSON.stringify(row), /合成投手|合成广告|合成业务姓名|objectId|accountId|anchorId|targetId|awemeId/u);
});

test('放量核对单速与实单成本，控耗区分零单、停耗和无同期消耗，零单不计算成本', t => {
  const testCase = (index, change, samples) => session(t, index, {logs: [[log(change)], []], samples});
  const scale = testCase(0, up, readings(2500, 3));
  const dearer = testCase(1, up, readings(3500, 3));
  const slow = testCase(2, down, readings(1000, 1));
  const failed = testCase(3, down, readings(1500, 1));
  const stopped = testCase(4, pause, readings(0, 0));
  const zero = testCase(5, pause, [[29, 0, 0], [39, 3000, 0], [41, 3200, 0], [51, 4000, 0]]);
  const empty = testCase(6, enable, [[29, 0, 0], [39, 0, 0], [41, 0, 0], [51, 3000, 0]]);
  const newOrders = testCase(7, enable, [[29, 0, 0], [39, 0, 0], [41, 0, 0], [51, 3000, 2]]);
  const delayed = testCase(8, up, readings(0, 2));
  assert.deepEqual([scale, dearer, slow, failed, stopped, zero, empty, newOrders, delayed].map(r => result(r.episodes[0])),
    [['scale', 'support', 'favorable'], ['scale', 'against', 'adverse'], ['control', 'support', 'favorable'],
      ['control', 'against', 'adverse'], ['control', 'observed', 'neutral'], ['control', 'observed', 'neutral'],
      ['scale', 'against', 'adverse'], ['scale', 'support', 'favorable'], ['scale', 'observed', 'neutral']]);
  assert.match(cards([zero])[0].summary, /前段零实单.*耗速.*每小时消耗 180\.00 → 48\.00 元/u);
  for (const row of cards([zero, stopped, empty, newOrders, delayed])) {
    assert.doesNotMatch(row.summary, /元\/单|NaN|Infinity|undefined/u);
  }
  const [compared] = cards([scale, dearer]);
  assert.deepEqual(votes(compared), [1, 1, 0, 1, 1, 'disputed']);
  assert.match(compared.summary, /反例.*35\.00 元.*正例.*25\.00 元/u);
});

test('短窗、采样延迟和同期干扰保留信号，缺失、订正、托管、收尾和归属待核无法推断成败', t => {
  const short = session(t, 0, {samples: [[34, 100, 0], [39, 2100, 2], [41, 2500, 3], [46, 4000, 6]]});
  const late = session(t, 1, {samples: [[29, 100, 0], [39, 2100, 2], [42.5, 2500, 3], [52.5, 4000, 6]]});
  const interference = session(t, 2, {samples: readings(4500, 1), logs: [[log(down),
    {...project('项目名称: 甲 -> 乙'), title: '修改项目名称', at: at(2, 47)}], []]});
  const incomplete = session(t, 3, {samples: readings(1500, 3).slice(0, 2)});
  const corrected = session(t, 4, {samples: [[5, 90, 0], [6, 80, 0], ...readings(1500, 3)]});
  const managed = session(t, 5, {logs: [[], []], controls: [{source: 'managed', at: at(5, 40), delay: 1000}]});
  const ending = session(t, 6, {endedMinutes: 50});
  const ledger = episodeLedger(t, {startedAt: start, logs: [[project(down)], []], samples: readings(1500, 3)});
  const {room} = ledger.read(), [accountId] = room.accountIds;
  ledger.db.prepare("UPDATE td_activity_session SET owners='[]' WHERE roomId=? AND accountId=?").run(room.roomId, accountId);
  const store = createActivityStore(ledger.db);
  const past = {...room, roomId: '938754', startedAt: start - day, status: 'LIVING', endedAt: null};
  store.remember(past, accountId, {standard: [{id: '92', projectId: '92', awemeId: room.awemeId}]}, past.startedAt + minute);
  const endedAt = past.startedAt + 30 * minute, last = endedAt + 10 * minute;
  store.save({...past, status: 'END', endedAt}, accountId, [], {through: endedAt - 1, reconciled: last, last, status: 'ok'});
  const historical = {...room, episodes: buildOperatorSequences(ledger.read())};
  assert.equal(historical.episodes[0].ownerEvidence, 'historical');
  for (const item of [incomplete, corrected, managed, ending, historical]) {
    const [row] = cards([item]);
    assert.deepEqual(votes(row), [0, 0, 1, 0, 0, 'observation']);
    assert.equal(item.episodes[0].risk, 'neutral');
  }
  assert.match(cards([historical])[0].summary, /归属待核/u);
  assert.equal(managed.episodes[0].strategy, 'managed');
  assert.equal(ending.episodes[0].strategy, 'closing');
  const [observed] = cards([short, late, interference]);
  assert.deepEqual(votes(observed), [0, 0, 3, 2, 1, 'observation']);
  assert.match(observed.summary, /同期干扰.*短窗/u);
  assert.ok(observed.evidence.every(item => item.outcome === 'observed'));
  const [withSupport] = cards([short, late, interference, session(t, 7, {})]);
  assert.deepEqual(votes(withSupport), [1, 0, 3, 3, 1, 'single']);
});

test('按北京时间开播日去重，跨午夜仍归原开播日，同日正反冲突记一票反例', t => {
  const earlier = session(t, 0, {startedAt: at(0, 720)});
  const overnight = session(t, 1, {startedAt: at(0, 870), samples: readings(3500, 1)});
  const following = session(t, 2, {startedAt: at(1, 0)});
  const [conflict] = cards([earlier, overnight]);
  assert.deepEqual(votes(conflict), [0, 1, 0, 1, 1, 'disputed']);
  assert.equal(conflict.days, 1);
  assert.deepEqual(conflict.evidence.map(e => e.outcome), ['against', 'support']);
  assert.match(conflict.caution, /同日.*反例/u);
  const rooms = [earlier, overnight, following];
  const [row] = cards(rooms);
  assert.deepEqual(votes(row), [1, 1, 0, 2, 1, 'disputed']);
  assert.equal(row.days, 2);
  const original = structuredClone(rooms);
  assert.deepEqual(cards([...rooms.toReversed(), overnight]), [row]);
  assert.deepEqual(rooms, original);
});

test('历史证据截断保留旧反例，按独立票数、支持比例、时效和最近两份反例分层', t => {
  const rooms = Array.from({length: 13}, (_, i) =>
    session(t, i, {samples: i && i < 11 ? readings(1500, 3) : readings(3500, 1)}));
  const get = n => cards(rooms.slice(0, n))[0];
  assert.deepEqual([1, 2, 3, 4, 5].map(n => get(n).tier), ['single', 'disputed', 'emerging', 'reference', 'stable']);
  const stable = get(11);
  assert.deepEqual(votes(stable), [10, 1, 0, 10, 1, 'stable']);
  assert.equal(stable.evidence.length, 8);
  assert.equal(stable.lastAt, stable.evidence[0].at);
  assert.equal(stable.evidence.at(-1).roomId, rooms[0].roomId);
  assert.equal(stable.evidence.at(-1).outcome, 'against');
  const [stale] = buildOperatorStrategies({sessions: rooms.slice(0, 11), reference: null, at: at(72, 0)});
  assert.equal(stale.tier, 'emerging');
  assert.match(stale.caution, /60 天/u);
  assert.deepEqual(votes(get(13)), [10, 3, 0, 10, 3, 'disputed']);
  assert.match(get(13).caution, /最近两份/u);
});

test('跨主播归纳保留个人差异，证据达八组仍包含另一主播、反例和仅观察的风险信号', t => {
  const own = Array.from({length: 10}, (_, i) => session(t, i + 2, {}));
  const other = session(t, 0, {anchorId: '936020', awemeId: 'other_20', anchorName: '其他主播', samples: readings(3500, 1)});
  const short = session(t, 1, {samples: [[34, 100, 0], [39, 2100, 2], [41, 2500, 3], [46, 6000, 4]]});
  const sessions = [other, short, ...own], at = sessionsAt(sessions);
  const build = reference => buildOperatorStrategies({sessions, reference, at});
  const all = build(null), team = all.find(row => row.scope === 'team');
  assert.equal(all.length, 3);
  assert.deepEqual(votes(team), [10, 1, 1, 10, 2, 'emerging']);
  assert.partialDeepStrictEqual(team, {anchors: 2, days: 12, episodes: 12, actions: 12});
  assert.match(team.caution, /1 位主播.*反例/u);
  assert.equal(team.evidence.length, 8);
  assert.ok(team.evidence.some(item => item.roomId === other.roomId && item.outcome === 'against'));
  assert.ok(team.evidence.some(item => item.roomId === short.roomId && item.outcome === 'observed'));
  assert.doesNotMatch(JSON.stringify(team), /其他主播|other_20|合成广告|合成投手/u);
  assert.equal(build(own[0]).length, 2);
  assert.deepEqual(build({...own[0], anchorId: other.anchorId}), [team]);
  assert.deepEqual(build({...own[0], awemeId: other.awemeId}), [team]);
  assert.equal(cards([...own, short]).length, 1);
});

test('团队稳定等级至少跨两日，只有一位主播有票时不能升为可参考', t => {
  const rooms = Array.from({length: 5}, (_, i) => session(t, i, {startedAt: start,
    anchorId: String(931100 + i), awemeId: 'host_' + i}));
  const team = rooms => cards(rooms).find(row => row.scope === 'team');
  assert.deepEqual(votes(team(rooms)), [5, 0, 0, 5, 0, 'reference']);
  const another = session(t, 5, {});
  assert.deepEqual(votes(team([...rooms, another])), [6, 0, 0, 6, 0, 'stable']);
  const short = session(t, 6, {anchorId: '931199', awemeId: 'host_last',
    samples: [[34, 100, 0], [39, 2100, 2], [41, 2500, 3], [46, 4000, 6]]});
  const own = Array.from({length: 4}, (_, i) => session(t, i + 7, {}));
  const one = team([another, short, ...own]);
  assert.deepEqual(votes(one), [5, 0, 1, 6, 0, 'emerging']);
  assert.match(one.caution, /仅来自一位主播/u);
});

test('系统联动和同期新建任务只补充回放背景，不增加动作数、信号和票数', t => {
  const first = {...project(up), title: '修改项目出价'};
  const linked = {...project('出价: 414 -> 437'), at: at(0, 40) + 1000, title: '修改定向调控任务(系统联动修改): 93(定向)'};
  const created = {...project(''), title: '新建定向调控任务: 94(定向)', changes: [], at: at(0, 42)};
  const second = {...project(down), at: at(0, 47)};
  const room = session(t, 0, {logs: [[first, linked, created, second], []],
    samples: [[29, 100, 0], [39, 2100, 2], [46, 2800, 4], [48, 3500, 5], [58, 7400, 6]]});
  const [episode] = room.episodes, [row] = cards([room]);
  assert.partialDeepStrictEqual(episode, {linked: 1, created: 1, strategy: 'rollback', risk: 'adverse', outcome: 'against'});
  assert.equal(row.actions, 2);
  assert.deepEqual(votes(row), [0, 1, 0, 0, 1, 'single']);
  assert.match(row.summary, /系统联动 1 条.*同期新建相关任务 1 个/u);
  assert.doesNotMatch(JSON.stringify(row), /系统联动修改|93\(定向\)|94\(定向\)|合成广告/u);
});

test('主窗可回退至二十分钟，订正只影响覆盖订正时点的窗口，联改底价待核时保留中性观察', t => {
  const twenty = session(t, 0, {samples: [[19, 100, 0], [39, 2100, 2], [41, 2500, 3], [61, 4000, 6]]});
  assert.equal(twenty.episodes[0].primary, 20);
  assert.deepEqual(votes(cards([twenty])[0]), [1, 0, 0, 1, 0, 'single']);
  const ledger = episodeLedger(t, {startedAt: start, samples: [...readings(1500, 3), [60, 7000, 10]],
    endedMinutes: 61, finalSpendFen: 7100, finalOrders: 10, unmatchedOrders: 0});
  const {room, at: now} = ledger.settle(16, 7200, 10);
  const page = createOperatorCatalog(ledger).read({sessions: [room], reference: null, asOf: now,
    request: {action: 'operatorLessons', view: 'strategies'}, admin: true});
  assert.deepEqual(votes(page.rows[0]), [1, 0, 0, 1, 0, 'single']);
  assert.match(page.rows[0].summary, /其他窗口受订正影响/u);
  const linked = value => ({...project(''), title: '修改定向调控任务: 93(定向)',
    changes: ['修改 出价: 414.00 -> ' + value, '修改 出价增幅: 15% -> 5%']});
  const valid = session(t, 1, {logs: [[linked('378.00')], []]});
  const invalid = session(t, 2, {logs: [[linked('378.01')], []]});
  assert.deepEqual(result(invalid.episodes[0]), ['control', 'observed', 'neutral']);
  const [pair] = cards([valid, invalid]);
  assert.deepEqual(votes(pair), [1, 0, 1, 1, 0, 'single']);
  assert.match(pair.title, /降价并下调溢价/u);
  assert.match(pair.summary, /溢价 15% → 5%/u);
});

test('长操作路径保留首末笔和整组计数，输出符合归纳文本长度上限', t => {
  const actions = Array.from({length: 128}, (_, i) => ({...log(i % 2 ? pause : enable), at: at(0, 40) + i * 1000}));
  const room = session(t, 0, {logs: [actions, []], samples: [[29, 100, 0], [39, 2100, 2], [43, 2500, 3], [53, 4000, 6]]});
  const [row] = cards([room]);
  assert.partialDeepStrictEqual(row, {episodes: 1, actions: 128});
  assert.match(row.summary, /首笔标准版单元开启.*末笔标准版单元暂停/u);
  for (const [key, limit] of [['title', 100], ['summary', 1024], ['nextCheck', 256], ['caution', 1024]]) {
    assert.ok(row[key].length > 0 && row[key].length <= limit);
    assert.doesNotMatch(row[key], /合成|NaN|Infinity|undefined/u);
  }
});

test('同对象短时同向出价和预算联调合并归纳，异向综合操作保留信号不投票', t => {
  const cut = '日预算: 600 -> 500';
  const pair = (index, first, second, spend) => session(t, index, {
    logs: [[log(first), {...log(second), at: at(index, 40) + 5000}], []], samples: readings(spend, 3),
  });
  const good = pair(0, down, cut, 1500), poor = pair(1, cut, down, 3400), mixed = pair(2, up, cut, 1500);
  const rows = cards([good, poor, mixed]);
  assert.equal(rows.length, 2);
  const [observed, control] = rows;
  assert.equal(observed.strategy, 'mixed');
  assert.deepEqual(votes(observed), [0, 0, 1, 1, 0, 'observation']);
  assert.equal(control.strategy, 'control');
  assert.deepEqual(votes(control), [1, 1, 0, 1, 1, 'disputed']);
  assert.deepEqual(control.evidence.map(item => item.outcome), ['against', 'support']);
});
