import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {detailLimit, detailRows, onlyMaterialsMissing, recordDetail, roomSpend, selectedDetail}
  from '../src/orgbravo/center-reports.mjs';
import {roomRows} from '../src/orgbravo/center-rooms.mjs';
import {createCenterStore, freshMs} from '../src/orgbravo/center-store.mjs';
import {switches} from '../src/orgbravo/control-evidence.mjs';
import {matches, operationPlan, readEvidence} from '../src/orgbravo/operations-evidence.mjs';

const day = '2026-12-14', now = Date.parse(day + 'T12:00:00+08:00'), startedAt = now - 60_000;
const accountId = '9200000000000000001';
const authorized = ['A', 'B', 'C'].map(awemeId => ({awemeId}));
const metrics = {enabled: true, shows: 1000, clicks: 20, paid: 1};

function report(delta) {
  return {
    partial: true, settingsAt: startedAt, materialsAt: startedAt, issues: ['materialsMarketing'],
    standard: [
      {...metrics, id: '11', projectId: '11', awemeId: 'A', spendFen: 100 + delta},
      {...metrics, id: '12', projectId: '12', awemeId: 'B', spendFen: 700 + delta * 3},
      {...metrics, id: '13', projectId: '13', awemeId: 'C', spendFen: 400 + delta * 4},
    ],
    marketing: [{...metrics, id: '21', projectId: '31', awemeId: 'A', parentEnabled: true, spendFen: 50 + delta}],
    tasks: [{...metrics, id: '41', projectId: '11', spendFen: 70 + delta},
      {id: '42', projectId: '11', enabled: false, spendFen: null, shows: null, clicks: null, paid: null}],
    materials: [{...metrics, id: '51', edition: 'standard', projectId: '11', adId: '11', spendFen: 60 + delta},
      {...metrics, id: '51', edition: 'standard', projectId: '13', adId: '13', spendFen: 90 + delta}],
  };
}

function database(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createCenterStore(db);
  store.directory([{accountId, name: null}], startedAt);
  const [account] = store.accounts();
  account.selectedAwemes = new Set(['A', 'B']);
  account.liveAwemes = new Set(account.selectedAwemes);
  account.data.awemes = {day, at: now, rows: authorized};
  const rooms = [...account.liveAwemes].map((awemeId, index) => ({
    roomId: String(101 + index), anchorId: String(201 + index), awemeId, status: 'LIVING', startedAt, endedAt: null,
  }));
  account.data.rooms = {day, at: now, rows: roomRows(rooms, account, now)};
  function save(body, at) {
    const detail = selectedDetail(detailRows(body, accountId, at), account.liveAwemes, authorized, at);
    const size = recordDetail(store, account, day, at, detail);
    const {partial, issues, settingsAt, materialsAt} = detail;
    account.data.detail = {day, at, ...size, partial, issues, settingsAt, materialsAt};
    store.save(account, 0);
    return store.detail(accountId);
  }
  const closing = id => store.window(accountId, id, day, startedAt, now).closing;
  return {store, account, save, closing};
}

test('中心筛选与数据库往返保留三类对象的金额、模式、父项目投放类型和出价依据', t => {
  const {save} = database(t);
  const body = {...report(0), partial: false, issues: []};
  const fields = {
    standard: {budgetMode: 'BUDGET_MODE_DAY', budgetFen: 55090, bidField: 'cpa_bid', bidFen: 1222},
    marketing: {parentDeliveryType: 'DURATION', budgetMode: 'BUDGET_MODE_TOTAL', budgetFen: 61001, bidField: 'bid', bidFen: 335},
    tasks: {settingType: 'ABSOLUTE', cpaRateOnly: false, budgetMode: 'BUDGET_MODE_SET',
      budgetFen: 20159, bidField: 'cpa_bid', bidFen: 1801},
  };
  for (const [kind, row] of Object.entries(fields)) Object.assign(body[kind][0], row);
  const detail = save(body, now);
  assert.equal(detail.partial, false);
  for (const [kind, row] of Object.entries(fields)) {
    for (const [key, expected] of Object.entries(row)) assert.equal(detail[kind][0][key], expected, kind + '.' + key);
  }
});

test('同父单元分属不同主播时，调控比对全组开关，快照和消耗只含在播单元', t => {
  const {account, save, closing} = database(t);
  account.liveAwemes.delete('B');
  const body = {...report(0), partial: false, issues: []};
  const [unit] = body.marketing;
  const sibling = {...unit, id: '91000123', awemeId: 'B', name: '未在播单元', spendFen: 71234};
  body.marketing.push(sibling, {...sibling, id: '91000124', projectId: '32'});
  const target = {accountId, roomId: '101', edition: 'marketing', id: unit.id, enabled: false};
  const plan = enabled => {
    const stored = save(body, now);
    const detail = selectedDetail(stored, account.liveAwemes, authorized, now);
    assert.deepEqual(detail.marketing.map(row => row.id), [unit.id]);
    assert.doesNotMatch(JSON.stringify(detail), /9100012|未在播单元|71234/u);
    assert.doesNotMatch(JSON.stringify(selectedDetail(stored, undefined, authorized, now)), /9100012/u);
    assert.throws(() => switches(detail, {...target, id: sibling.id, awemeId: 'B'}), /唯一的调控对象/u);
    const view = {company: 'orgbravo', version: '2.0', asOf: now,
      accounts: [{accountId, awemes: authorized, detail, detailAt: now, stale: false}],
      rooms: [{...account.data.rooms.rows[0], accountIds: [accountId], observedAt: now}]};
    return operationPlan(view, {...target, enabled}, 'manual', now);
  };
  const pause = plan(false);
  assert.equal(closing('A').fen, 150);
  assert.equal(closing('B'), undefined);
  assert.deepEqual(pause.before.related, [[sibling.id, true]]);
  const compare = (step, ...marketing) => matches(pause, step, readEvidence({...body, marketing}, pause.identity));
  assert.equal(compare(0, unit, sibling), true);
  const paused = {...unit, enabled: false};
  assert.equal(compare(1, paused, sibling), true);
  assert.equal(compare(1, paused, {...sibling, enabled: false}), false);
  assert.equal(compare(0, unit), false);
  assert.equal(compare(0, unit, sibling, {...sibling, id: '23'}), false);
  sibling.enabled = null;
  assert.throws(() => plan(false), /开关未知/u);
  sibling.enabled = true;
  unit.parentEnabled = false;
  assert.throws(() => plan(true), /父项目开关/u);
  sibling.parentEnabled = false;
  assert.throws(() => plan(true), /兄弟单元/u);
  sibling.enabled = false;
  assert.deepEqual(plan(true).layers, ['project']);
});

test('素材缺报时按抖音号只累加项目和单元，任务未报行保持未知，调控仍拒绝', t => {
  const {store, account, save, closing} = database(t);
  save(report(0), startedAt);
  const next = report(20);
  next.materialsAt = now - 15_000;
  const detail = selectedDetail(save(next, now), account.liveAwemes, authorized, now);
  assert.deepEqual([detail.partial, detail.settingsAt, detail.materialsAt, detail.issues],
    [true, startedAt, now - 15_000, ['materialsMarketing']]);
  assert.equal(onlyMaterialsMissing(detail, now), true);
  assert.deepEqual(detail.standard.map(row => row.awemeId), ['A', 'B']);
  assert.deepEqual(detail.materials.map(row => row.adId), ['11']);
  assert.deepEqual(['spendFen', 'shows', 'clicks', 'paid'].map(key => detail.tasks[1][key]), [null, null, null, null]);
  assert.throws(() => switches(detail, {accountId, edition: 'standard', id: '11', awemeId: 'A'}), /不完整/u);
  assert.equal(closing('C'), undefined);
  assert.equal(closing(''), undefined);
  account.data = store.data(accountId);
  const [first, second] = account.data.rooms.rows;
  assert.deepEqual(roomSpend(store, account, first, now), {fen: 40, partial: false});
  assert.deepEqual(roomSpend(store, account, second, now), {fen: 60, partial: false});
  assert.equal(roomSpend(store, account, first, startedAt + freshMs).partial, true);
  account.data.detail.failures = 1;
  assert.equal(roomSpend(store, account, first, now).partial, true);
});

test('仅素材缺失的明细未覆盖某号时，不能沿用该号的上一笔消耗证明当前完整', t => {
  const {store, account, save} = database(t);
  const first = report(0);
  first.partial = false;
  first.issues = [];
  assert.equal(save(first, startedAt).partial, false);
  const body = report(5);
  body.standard.splice(1, 1);
  const detail = save(body, now);
  assert.equal(onlyMaterialsMissing(detail, now), true);
  const [one, two] = account.data.rooms.rows;
  assert.deepEqual(roomSpend(store, account, one, now), {fen: 10, partial: false});
  assert.equal(roomSpend(store, account, two, now).partial, true);
});

test('多号户完整明细的设置满五分钟时差分失效，新指标不能延长设置有效期', t => {
  const {store, account, save} = database(t);
  save({...report(0), partial: false, issues: []}, startedAt);
  save({...report(10), partial: false, issues: [], materialsAt: now}, now);
  account.data = store.data(accountId);
  const [room] = account.data.rooms.rows;
  const expiry = startedAt + freshMs;
  assert.deepEqual(roomSpend(store, account, room, expiry - 1), {fen: 20, partial: false});
  assert.deepEqual(roomSpend(store, account, room, expiry), {fen: 20, partial: true});
  save({...report(20), partial: false, issues: [], materialsAt: expiry}, expiry);
  assert.equal(store.window(accountId, 'A', day, startedAt, expiry).closing.lastAt, now);
});

test('旧格式完整明细只按原始采样时间判断分户消耗有效期', t => {
  const {store, account, save} = database(t);
  for (const [at, delta] of [[startedAt, 0], [now, 10]]) {
    const {standard, marketing, tasks, materials} = report(delta);
    save({standard, marketing, tasks, materials, partial: false}, at);
  }
  account.data = store.data(accountId);
  const [room] = account.data.rooms.rows;
  assert.deepEqual(roomSpend(store, account, room, startedAt + freshMs), {fen: 20, partial: false});
  assert.deepEqual(roomSpend(store, account, room, now + freshMs), {fen: 20, partial: true});
});

test('两版素材全缺时不生成素材时刻，零消耗无归属项目不进入分析', t => {
  const {save, closing} = database(t);
  const body = report(0);
  body.standard.push({...metrics, id: '14', projectId: '14', spendFen: 0});
  body.materials = [];
  body.materialsAt = null;
  body.issues = ['materialsStandard', 'materialsMarketing', 'materialsLimit'];
  const detail = save(body, startedAt);
  assert.equal(detail.materialsAt, null);
  assert.equal(onlyMaterialsMissing(detail, startedAt), true);
  assert.deepEqual(detail.standard.map(row => row.id), ['11', '12']);
  assert.equal(closing('A').fen, 150);
});

test('来源时间、缺项枚举或完整标记异常时不按纯素材缺失分摊', t => {
  const {save, closing} = database(t);
  for (const override of [
    {settingsAt: 0}, {settingsAt: null}, {settingsAt: now + 1}, {settingsAt: now - 86_400_000},
    {materialsAt: now + 1}, {materialsAt: null}, {materialsAt: '0'}, {materialsAt: undefined},
    {issues: ['materialsOther']}, {issues: ['materialsDuplicate']}, {issues: ['materialsLimit', 'materialsLimit']},
    {issues: undefined}, {issues: []}, {issues: ['materialsLimit', 'tasksTools']}, {issues: 'materialsStandard'},
    {partial: false}, {partial: null}, {truncated: true},
  ]) {
    const detail = save({...report(10), ...override}, now);
    assert.equal(detail.partial, true);
    assert.equal(onlyMaterialsMissing(detail, now), false, JSON.stringify(override));
    assert.ok(detail.issues.some(code => !code.startsWith('materials')));
    assert.equal(closing('A'), undefined);
  }
});

test('核查广告、溢价任务、素材的父级、重号、身份、开关和核心报表', t => {
  const {save, closing} = database(t);
  for (const [kind, change, reason] of [
    ['standard', {awemeId: null}, 'standardOwner'], ['standard', {projectId: '12'}, 'standardOwner'],
    ['marketing', {awemeId: 'unknown'}, 'marketingOwner'], ['marketing', {parentEnabled: null}, 'marketingParents'],
    ['marketing', {paid: null}, 'marketingReport'], ['standard', {spendFen: -1}, 'standardReport'],
    ['standard', {enabled: null}, 'standardList'], ['tasks', {awemeId: 'B'}, 'tasksOwner'],
    ['tasks', {projectId: '99'}, 'tasksOwner'], ['tasks', {clicks: null}, 'tasksReport'],
    ['tasks', {spendFen: -1, shows: null, clicks: null, paid: null}, 'tasksReport'],
    ['materials', {adId: '12'}, 'standardOwner'], ['materials', {awemeId: 'B'}, 'standardOwner'],
  ]) {
    const body = report(10);
    Object.assign(body[kind][0], change);
    const detail = save(body, now);
    assert.ok(detail.issues.includes(reason), reason);
    assert.equal(onlyMaterialsMissing(detail, now), false);
  }
  for (const kind of ['standard', 'marketing', 'tasks', 'materials']) {
    const body = report(10);
    body[kind].push({...body[kind][0]});
    assert.equal(onlyMaterialsMissing(save(body, now), now), false, kind);
    body[kind][0].accountId = '100';
    assert.throws(() => save(body, now), /采集数据无效/u);
  }
  assert.equal(closing('A'), undefined);
  assert.equal(closing('B'), undefined);
});

test('超过明细存储上限时，保留截断原因且不写入各抖音号的消耗', t => {
  const {account, save, closing} = database(t);
  const body = report(1);
  body.tasks[0].reasons = Array(4100).fill('测'.repeat(1024));
  const stored = save(body, now);
  assert.equal(account.data.detail.truncated, true);
  assert.ok(account.data.detail.bytes <= detailLimit);
  assert.ok(stored.issues.includes('truncated'));
  assert.equal(onlyMaterialsMissing(stored, now), false);
  assert.equal(closing('A'), undefined);
});

test('旧明细不补写时间和原因，无法证明纯素材缺失时沿用原有严格核算', t => {
  const {save, closing} = database(t);
  const {standard, marketing, tasks, materials} = report(1);
  const stored = save({standard, marketing, tasks, materials, partial: true}, startedAt);
  assert.deepEqual(Object.keys(stored).sort(), ['marketing', 'materials', 'partial', 'standard', 'tasks']);
  assert.equal(onlyMaterialsMissing(stored, startedAt), false);
  assert.equal(closing('A'), undefined);
  save({...stored, partial: false}, now);
  assert.equal(closing('A').fen, 152);
});
