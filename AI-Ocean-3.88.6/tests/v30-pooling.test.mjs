// 回放场次均使用合成数据。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {beijingDay} from '../orgbravo/src/simple/today-live-rooms-time.mjs';
import {episodeSession} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {decisionEvidence as orgbravo} from '../orgbravo/src/orgbravo/decision-evidence.mjs';
import {buildOperatorStrategies} from '../orgbravo/src/orgbravo/operator-strategies.mjs';
import {applyClosing} from '../orgbravo/src/orgbravo/operator-closing.mjs';
import {buildOperatorSequences as tdSequences} from '../orgbravo/src/orgbravo/operator-sequences.mjs';
import {decisionEvidence as orgalpha} from '../orgalpha/src/orgalpha/decision-evidence.mjs';
import {buildOperatorSequences as ddSequences} from '../orgalpha/src/orgalpha/operator-sequences.mjs';
import {createActivityStore} from '../orgalpha/src/orgalpha/center-activity-store.mjs';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {createKnowledgeActivity} from '../orgalpha/src/orgalpha/knowledge-activity.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const minute = 60_000, day = 1440 * minute;
const start = Date.parse('2026-12-01T08:00:00+08:00');
const up = '出价: 360 -> 380', budget = '日预算: 500 -> 600';
const latest = rows => Math.max(...rows.map(r => r.room.evidenceAt));

async function sampler(company) {
  const url = new URL('../' + company + '/src/' + company + '/operator-strategies.mjs', import.meta.url);
  const source = readFileSync(url, 'utf8').replace(/from '(\.[^']+)'/gu, (_, path) => "from '" + new URL(path, url) + "'");
  const module = await import('data:text/javascript;base64,' + Buffer.from(source + '\nexport {sample as makeSample};').toString('base64'));
  return module.makeSample;
}
const tdSample = await sampler('orgbravo'), ddSample = await sampler('orgalpha');

function session(t, index, {anchor = 1, change = up, positive = true, ...options} = {}) {
  const input = episodeSession(t, {startedAt: start + day * index, roomId: String(9173000 + index),
    anchorId: String(9210000 + anchor), awemeId: 'pool_' + anchor, logs: [[{changes: [change]}], []],
    samples: [[29, 100, 0], [39, 2100, 2], [41, 2500, 3], [51, 4000, positive ? 6 : 3]], ...options});
  const {sequences} = applyClosing({...input, sequences: tdSequences(input)});
  assert.equal(sequences.length, 1);
  const room = {...input.room, episodes: sequences};
  return tdSample(room, sequences[0], beijingDay(room.startedAt));
}

test('企业乙两场模拟的操作路径及主窗读数，跨主播仅提示团队早期风险，原精确卡仍各一票', t => {
  const project = {objectType: '项目', objectId: '92', title: '修改项目出价'};
  const task = {...project, title: '修改定向调控任务: 93(定向)'};
  const a = session(t, 1, {anchor: 1, startedAt: Date.parse('2024-04-02T08:00:00+08:00'),
    logs: [[{...task, changes: ['修改 出价: 189.00 -> 216.00', '修改 出价增幅: 5% -> 20%']}], []],
    samples: [[29, 30000, 3], [39, 40000, 4], [41, 42000, 4], [51, 60000, 4]], finalSpendFen: 120000});
  const startedAt = 1711929600000;
  const b = session(t, 2, {anchor: 2, startedAt, endedMinutes: 180, finalSpendFen: 240000, logs: [[
    {...task, at: 1711932060000, changes: ['状态: 暂停 -> 正常']},
    {...task, at: 1711932480000, changes: ['修改 出价: 220 -> 260', '修改 出价增幅: 10% -> 30%']},
    {...project, at: 1711932960000, changes: ['修改 项目出价: 200 -> 210']},
    {...project, at: 1711933500000, changes: ['修改 项目出价: 210 -> 230']},
    {...task, at: 1711933980000, changes: ['修改 出价: 299 -> 333.50', '修改 出价增幅: 30% -> 45%']},
  ], []], samples: [[1711931400000, 35000, 1], [1711932000000, 50000, 2], [1711932400000, 65000, 3],
    [1711932950000, 90000, 4], [1711933470000, 100000, 5], [1711933950000, 118000, 5],
    [1711934040000, 120000, 6], [1711934640000, 162000, 6]].map(([at, x, y]) => [(at - startedAt) / minute, x, y])});
  const rows = [a, b], at = latest(rows);
  assert.notEqual(a.rule, b.rule);
  assert.deepEqual(rows.map(r => [r.window.before.orders, r.window.during.orders, r.window.after.orders,
    r.window.after.spendFen, r.outcome]), [[1, 0, 0, 18000, 'against'], [1, 4, 0, 42000, 'against']]);
  const original = structuredClone(rows);
  for (const focus of rows) {
    const evidence = orgbravo(rows, focus, 'personal', at);
    assert.partialDeepStrictEqual(evidence.personal, {independent: 1, against: 1, level: 'none'});
    assert.partialDeepStrictEqual(evidence.team, {independent: 2, anchors: 2, paths: 2, against: 2, support: 0,
      direction: 'against', level: 'early'});
    assert.match(evidence.text, /中段已有实单时放量.*2种操作路径.*团队2位主播共2场.*含本主播1场.*走弱2场.*早期警示.*末笔后主窗口均有消耗但无实单/u);
    assert.ok(evidence.text.length <= 125);
    assert.doesNotMatch(JSON.stringify(evidence), /\d{7}|合成|pool_|anchorId|roomId|稳定/u);
    assert.deepEqual(JSON.parse(JSON.stringify(evidence)), evidence);
    assert.deepEqual(orgbravo([b, a, b], focus, 'personal', at), evidence);
  }
  const team = orgbravo(rows, a, 'team', at);
  assert.equal(team.personal, null);
  assert.doesNotMatch(team.text, /本主播/u);
  assert.deepEqual(rows, original);
  const cards = buildOperatorStrategies({sessions: rows.map(r => r.room), reference: null, at});
  assert.deepEqual(cards.map(c => [c.scope, c.tier, c.against]), [['personal', 'single', 1], ['personal', 'single', 1]]);
});

test('同场和北京开播日各自去重，跨午夜仍归开播日，同日分歧不会产生一票反例', t => {
  const a = session(t, 0, {startedAt: start + 12 * 60 * minute});
  const b = session(t, 1, {startedAt: start + 15 * 60 * minute, positive: false, change: budget});
  const c = session(t, 2), d = session(t, 3);
  const at = latest([d]);
  const read = rows => orgbravo(rows, a, 'personal', at);
  assert.equal(a.day, b.day);
  assert.notEqual(beijingDay(b.room.endedAt), b.day);
  assert.equal(read([a, a]).text, '');
  assert.equal(read([a, session(t, 4, {startedAt: b.room.startedAt})]).text, '');
  assert.equal(read([a, session(t, 2, {roomId: a.room.roomId})]).text, '');
  const result = read([a, b, c]);
  assert.equal(result.text, '');
  assert.partialDeepStrictEqual(result.personal, {independent: 1, conflicts: 1, support: 1, against: 0});
  assert.match(read([a, b, c, d]).text, /冲突.*分歧/u);
  const other = session(t, 5, {anchor: 2, startedAt: a.room.startedAt});
  assert.equal(read([a, other]).team.level, 'early');
  assert.equal(orgbravo([a, c, d], a, 'team', at).text, '');
});

test('两场同向仅为线索，三场起按七成分层，近期、主播和路径反转均拦截强结论', t => {
  const good = Array.from({length: 10}, (_, i) => session(t, i));
  const bad = [10, 11, 12].map(i => session(t, i, {positive: false}));
  const score = rows => orgbravo(rows, rows[0], 'personal', latest(rows));
  assert.match(score(good.slice(0, 2)).text, /本主播2场.*同向线索/u);
  assert.equal(score(good.slice(0, 3)).personal.level, 'strong');
  assert.equal(score(bad).personal.direction, 'against');
  assert.match(score(bad).text, /走弱证据较强/u);
  assert.equal(score([good[0], good[1], bad[0]]).personal.level, 'disputed');
  const newest = session(t, 13);
  const boundary = score([...good.slice(0, 6), ...bad, newest]);
  assert.partialDeepStrictEqual(boundary.personal, {support: 7, against: 3, level: 'strong'});
  assert.equal(score([...good.slice(0, 5), ...bad, newest]).personal.level, 'disputed');
  const reverse = score([...good, ...bad.slice(0, 2)]);
  assert.partialDeepStrictEqual(reverse.personal, {reversed: true, level: 'disputed'});
  const other = session(t, 14, {positive: false, anchor: 2});
  const split = orgbravo([...good, other], other, 'team', latest([other]));
  assert.partialDeepStrictEqual(split.team, {anchors: 2, reversed: true, level: 'disputed'});
  const path = score([...good, session(t, 15, {positive: false, change: budget})]);
  assert.equal(path.personal.reversed, true);
  for (const item of [reverse, split, path]) assert.doesNotMatch(item.text, /较强|同向线索|早期警示/u);
});

test('同一主播更换抖音号不能形成多人证据，个人与团队同时满足门槛时分别列出，主窗结论只写一次', t => {
  const a = session(t, 0, {positive: false}), b = session(t, 1, {positive: false, change: budget});
  const alias = session(t, 2, {positive: false, awemeId: 'pool_other'});
  const c = session(t, 3, {positive: false, anchor: 2});
  const at = latest([c]);
  assert.equal(orgbravo([a, alias], a, 'personal', at).text, '');
  const evidence = orgbravo([c, b, a], b, 'personal', at);
  assert.partialDeepStrictEqual(evidence.personal, {independent: 2, level: 'early'});
  assert.partialDeepStrictEqual(evidence.team, {independent: 3, anchors: 2, level: 'strong'});
  assert.match(evidence.text, /本主播2场.*早期警示.*团队2位主播共3场.*含本主播2场.*走弱证据较强/u);
  assert.equal(evidence.text.match(/末笔后主窗口/gu).length, 1);
  assert.ok(evidence.text.length <= 125);
});

test('隔离阶段、策略、前态、收尾、短窗和长窗反转，排除过期或在读取时尚不可见的场次', t => {
  const focus = session(t, 0);
  const closing = session(t, 4, {endedMinutes: 50});
  const observed = session(t, 5, {samples: [[34, 100, 0], [39, 2100, 2], [41, 2500, 3], [46, 4000, 6]]});
  const reversal = session(t, 6, {samples: [[19, 0, 0], [29, 100, 0], [39, 2100, 2], [41, 2500, 3],
    [51, 4000, 6], [61, 11000, 6]]});
  const rows = [focus, session(t, 1, {change: '出价: 380 -> 360'}),
    session(t, 2, {samples: [[29, 100, 0], [39, 2100, 0], [41, 2500, 0], [51, 4000, 3]]}),
    session(t, 3, {logs: [[{at: start + 3 * day + 20 * minute, changes: [up]}], []],
      samples: [[9, 100, 0], [19, 2100, 2], [21, 2500, 3], [31, 4000, 6]]}), closing, observed, reversal];
  assert.deepEqual(rows.map(r => r.outcome), ['support', 'support', 'support', 'support', 'observed', 'observed', 'observed']);
  assert.equal(closing.episode.strategy, 'closing');
  const at = latest(rows);
  const result = orgbravo(rows, focus, 'personal', at);
  assert.equal(result.personal.independent, 1);
  assert.equal(result.text, '');
  const second = session(t, 7);
  assert.equal(orgbravo([...rows, second], closing, 'personal', latest([second])).text, '');
  assert.equal(orgbravo([...rows, second], focus, 'personal', latest([second]) - 1).text, '');
  assert.equal(orgbravo([...rows, second], focus, 'personal', at + 70 * day).text, '');
});

function adSession(t, index, targetCostFen, targetCount) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const accountId = '71021', awemeId = 'pool_dd', accountIds = [accountId], startedAt = start + index * day;
  const endedAt = startedAt + 100 * minute, at = endedAt + 15 * minute;
  const base = {company: 'orgalpha', anchorId: '9210001', roomId: String(9910000 + index), awemeId,
    accountIds, binding: JSON.stringify([accountIds, targetCostFen, targetCount]), startedAt, adEligible: true};
  createCenterStore(db).directory([{accountId, name: null, awemes: [{awemeId}]}], startedAt);
  const store = createActivityStore(db);
  store.remember({...base, status: 'LIVING', endedAt: null}, accountId,
    {marketing: [{id: '91', projectId: '90', awemeId}], standard: [], tasks: []}, startedAt + minute);
  function report(m, observedAt) {
    const room = {...base, status: m === 100 ? 'END' : 'LIVING', endedAt: m === 100 ? endedAt : null, observedAt,
      adSamples: [{accountId, at: observedAt, paid: m + Math.max(0, m - 41), fen: 150 * m}]};
    return {...room, orderAnalysis: resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room', targetCostFen, targetCount}, observedAt)};
  }
  const room = {...report(100, at), mature: true, evidenceAt: at};
  const last = endedAt + 5 * minute;
  store.save(room, accountId, [{at: startedAt + 40 * minute, operator: '测试操作人', objectType: '单元',
    objectId: '91', objectName: '测试对象', title: '修改', changes: [index % 2 ? up : budget]}],
  {through: endedAt - 1, reconciled: last, last, status: 'ok'});
  db.exec('PRAGMA query_only=ON');
  const source = createKnowledgeActivity({db}).decisions(room, new Set(accountIds), at);
  const facts = Array.from({length: 85}, (_, i) => {
    const {through, count, spendFen} = report(i + 1, startedAt + (i + 1) * minute).orderAnalysis;
    return {through, evidenceAt: through + 5000, spendFen, payments: count};
  });
  const [episode] = ddSequences({room, source, facts, at});
  const sample = ddSample(room, episode, beijingDay(startedAt));
  assert.equal(sample.outcome, 'support');
  return sample;
}

test('企业甲只合并同一目标成本和次数，隔离空目标和企业乙实单', t => {
  const rows = [adSession(t, 1, 200, 80), adSession(t, 2, 200, 80), adSession(t, 3, 210, 80),
    adSession(t, 4, 200, 90), adSession(t, 5, null, null), adSession(t, 6, null, null), session(t, 7)];
  const at = latest(rows);
  for (const focus of [rows[0], rows[4]]) {
    const result = orgalpha(rows, focus, 'personal', at);
    assert.partialDeepStrictEqual(result.personal, {support: 2, against: 0, paths: 2, level: 'early'});
    assert.match(result.text, /广告归因付费.*同向线索/u);
    assert.doesNotMatch(result.text, /实单|测试|\d{7}/u);
  }
  for (const focus of [rows[2], rows[3]]) assert.equal(orgalpha(rows, focus, 'personal', at).text, '');
  assert.equal(orgbravo(rows, rows.at(-1), 'personal', at).text, '');
});
