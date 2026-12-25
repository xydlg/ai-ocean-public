import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {episodeLedger} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {buildOperatorEpisodes} from '../orgbravo/src/orgbravo/operator-episodes.mjs';
import {buildOperatorSequences} from '../orgbravo/src/orgbravo/operator-sequences.mjs';
import {createActivityStore} from '../orgalpha/src/orgalpha/center-activity-store.mjs';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {createKnowledgeActivity} from '../orgalpha/src/orgalpha/knowledge-activity.mjs';
import {createOperatorCatalog} from '../orgalpha/src/orgalpha/operator-catalog.mjs';
import {createRoster} from '../orgalpha/src/orgalpha/roster.mjs';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {buildSessionReview} from '../orgalpha/src/orgalpha/experience-review.mjs';
import {validOperatorLessons} from '../orgalpha/src/orgalpha/operator-reader.mjs';

const startedAt = Date.parse('2026-12-07T08:00:00+08:00');
const stamp = minute => startedAt + minute * 60_000;
const project = {objectType: '项目', objectId: '92', objectName: '核对项目', operator: '甲投手'};
const bid = {...project, at: stamp(40), title: '修改项目出价', changes: ['修改 项目出价: 360 -> 380']};
const budget = {...project, at: stamp(40.5), title: '修改项目预算', changes: ['修改前 500', '修改后 600']};
const linked = {...project, at: stamp(40) + 1000, title: '修改定向调控任务(系统联动修改): 93(定向)',
  changes: ['修改 出价: 414 -> 437']};
const statuses = row => row.windows.map(w => w.status);

function orgalpha(t, logs, {correction, skip = [], pause, revised = false} = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const accountId = '7121', awemeId = 'window_case', accountIds = [accountId];
  const accounts = [{accountId, name: null, awemes: [{awemeId}]}];
  const base = {company: 'orgalpha', roomId: '71234', anchorId: '7100000000000000123',
    awemeId, accountIds, startedAt, status: 'LIVING', endedAt: null, adEligible: true};
  let at = startedAt;
  const now = () => at;
  createCenterStore(db).directory(accounts, at);
  const store = createActivityStore(db), archive = createAdArchive(db);
  const catalog = createOperatorCatalog({db, now, roster: createRoster({db, now}), activity: createKnowledgeActivity({db})});
  store.remember(base, accountId, {standard: [{id: '92', projectId: '92', awemeId}],
    marketing: [{id: '94', projectId: '95', awemeId}], tasks: [{id: '93', projectId: '92'}]}, stamp(1));
  function record(m, extra, end) {
    const observedAt = end ? stamp(115 + extra) : stamp(m);
    at = observedAt + 5000;
    const room = {...base, observedAt, adSamples: [{accountId, at: observedAt,
      fen: 150 * m + extra, paid: m + Math.max(0, m - 41)}]};
    if (pause === m) room.status = 'PAUSE';
    if (end) Object.assign(room, {status: 'END', endedAt: stamp(m)});
    room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room',
      targetCostFen: 200, targetCount: 80}, observedAt);
    const full = {company: 'orgalpha', version: '2.0', asOf: at, accounts, rooms: [room],
      health: {directoryReady: true, directoryAt: at, ordersEnabled: false,
        knowledge: {admin: true, read: true, local: true, revision: 'a'.repeat(64)}}};
    if (end) archive.record([room], at);
    catalog.record(full);
    return full;
  }
  for (let m = 1; m < 100; m++) {
    if (skip.includes(m)) continue;
    record(m, 0, false);
    if (m === correction) record(m, 1, false);
  }
  const endedAt = stamp(100), last = stamp(105);
  store.save({...base, status: 'END', endedAt}, accountId, logs,
    {through: endedAt - 1, reconciled: last, last, status: 'ok'});
  const original = record(100, 0, true);
  const full = revised ? record(100, 1, true) : original;
  if (correction) assert.equal(db.prepare('SELECT through FROM dd_operator_points WHERE corrected=1').get().through, stamp(correction));
  db.exec('PRAGMA query_only=ON');
  return view => {
    if (view === 'review') {
      const request = {action: 'sessionReviews'};
      const {visible} = catalog.history(full, accountIds, at, request, true);
      const [room] = visible;
      return buildSessionReview({room, decisions: [], at}).operatorSummary;
    }
    const request = {action: 'operatorLessons', view};
    const page = JSON.parse(JSON.stringify(catalog.read({full, accountIds, request, admin: true})));
    assert.equal(validOperatorLessons(page, request, full, at), true, view);
    assert.doesNotMatch(JSON.stringify(page), /甲投手|核对项目|sequenceMeta|correctionFrom|requestHash/u);
    return page.rows;
  };
}

test('两家均只豁免唯一归属本组的跨秒联动，保留提价和加预算及关联证据', t => {
  for (const [extra, expected] of [[linked, 'ready'], [{...linked, operator: '乙投手'}, 'interference'],
    [{...linked, at: linked.at + 1000}, 'interference']]) {
    const logs = [bid, extra, budget];
    const data = episodeLedger(t, {startedAt, logs: [logs, []]}).read();
    const read = orgalpha(t, logs);
    assert.equal(data.source.interference.length, 1);
    for (const rows of [buildOperatorEpisodes(data), buildOperatorSequences(data), read('episodes'), read('sequences')]) {
      assert.equal(rows.length, 1);
      assert.deepEqual(rows[0].changes.map(c => c.action), ['bid', 'budget']);
      assert.equal(rows[0].windows[2].status, expected);
      if ('linked' in rows[0]) assert.equal(rows[0].linked, Number(expected === 'ready'));
    }
  }
});

test('企业乙不同投手相隔三十秒也不能共用同一组干净窗口', t => {
  const input = episodeLedger(t, {startedAt, logs: [[bid, {...budget, operator: '乙投手'}], []]}).read();
  for (const build of [buildOperatorEpisodes, buildOperatorSequences]) {
    const rows = build(input);
    assert.equal(rows.length, 2);
    assert.ok(rows.every(row => row.windows[2].status === 'interference'));
  }
});

test('企业甲单点订正以实测截止为界，长窗受影响时保留较早的主窗和决策采样', t => {
  const read = orgalpha(t, [bid, budget, {...budget, at: stamp(45), changes: ['修改前 600', '修改后 700']}], {correction: 66});
  for (const view of ['episodes', 'sequences']) {
    const [row] = read(view);
    assert.deepEqual(statuses(row), ['ready', 'ready', 'ready', 'corrected', 'corrected']);
    assert.deepEqual([row.corrected, row.primary, row.quality], [true, 10, 'comparable']);
    assert.equal(row.windows[3].after.through, stamp(66));
    if (view === 'sequences') {
      assert.equal(row.checkpoints.at(-1).through, stamp(44));
      assert.equal(row.outcome, 'support');
    }
  }
  read('lessons');
  read('strategies');
  const revised = orgalpha(t, [bid], {correction: 66, revised: true});
  assert.deepEqual(statuses(revised('sequences')[0]), Array(5).fill('corrected'));
});

test('企业甲只保留未触及缺口的实测窗，直播暂停和其他动作仍阻断', t => {
  const gap = orgalpha(t, [budget], {skip: [56, 57, 58, 59]});
  const interrupted = orgalpha(t, [budget], {pause: 48});
  for (const view of ['episodes', 'sequences']) {
    assert.deepEqual(statuses(gap(view)[0]), ['ready', 'ready', 'ready', 'uncertain', 'uncertain']);
    assert.equal(interrupted(view)[0].windows[2].status, 'interference');
  }
});

test('已核实联动落入前后采样时仍隔离，不能把该样本归入干净对照', t => {
  const samples = Array.from({length: 90}, (_, i) => [i + 1, 100 * (i + 1), i + 1]);
  for (const [delta, sample] of [[1000, [40 + 1 / 60, 4001, 40]], [-1000, [40 - 1 / 6, 4000, 40]]]) {
    const input = episodeLedger(t, {startedAt, logs: [[bid, {...linked, at: bid.at + delta}], []],
      samples: [...samples.filter(([m]) => m !== 40), sample]}).read();
    assert.equal(input.source.sequenceMeta.blocks[0].type, 'linked');
    for (const build of [buildOperatorEpisodes, buildOperatorSequences]) {
      const [row] = build(input);
      assert.equal(row.windows[2].status, 'interference');
    }
  }
});

test('企业甲订正不影响更早的整组，后续关停不得借用早期的干净窗口', t => {
  const close = {...project, at: stamp(95), title: '修改', changes: ['状态: 正常 -> 暂停']};
  const read = orgalpha(t, [budget, close], {correction: 80});
  for (const view of ['episodes', 'sequences']) {
    const [ending, early] = read(view);
    assert.equal(early.corrected, false);
    assert.equal(early.quality, 'comparable');
    assert.equal(ending.corrected, true);
    assert.ok(ending.windows.every(row => row.status !== 'ready'));
    if (view === 'sequences') assert.deepEqual([ending.strategy, ending.outcome], ['closing', 'observed']);
  }
});

test('企业甲即时起量预约保留独立金额与同期读数，不冒充预算变更，也不豁免与其相邻的操作', t => {
  const row = {objectType: '单元', objectId: '94', objectName: '核对单元', operator: '甲投手',
    at: stamp(40.5), title: '修改', changes: ['新增 起量预约: 起量方案1：预算：10000元，生效时间：立即生效']};
  const single = orgalpha(t, [row]);
  assert.deepEqual(single('sequences'), []);
  assert.match(single('review'), /起量预约 1 笔.*10000\.00 元.*第 1 笔前.*15\.00 元.*归因付费 10 次.*归因付费 20 次/u);
  const overlapping = orgalpha(t, [row, bid]);
  assert.match(overlapping('review'), /起量预约 1 笔.*仅记录预约/u);
  const [group] = overlapping('sequences');
  assert.deepEqual(group.changes.map(c => c.action), ['bid']);
  assert.equal(group.windows[2].status, 'interference');
  assert.match(orgalpha(t, [row], {correction: 36})('review'), /起量预约 1 笔.*仅记录预约/u);
  for (const patch of [{objectId: '96'}, {operator: '系统自动'}, {changes: ['新增 起量预约: 起量方案1：预算：100元，生效时间：明天']}]) {
    assert.doesNotMatch(orgalpha(t, [{...row, ...patch}])('review'), /起量预约/u);
  }
});
