import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {historicalGateway} from './control-history.mjs';
import {managedSettingsFixture} from './managed-settings-fixture.mjs';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createSessionArchive} from '../orgbravo/src/orgbravo/archive.mjs';
import {createKnowledgeRooms} from '../orgbravo/src/orgbravo/knowledge-rooms.mjs';

const minute = 60_000, day = 1440 * minute;
const start = Date.parse('2026-09-01T08:00:00+08:00');
const ids = ['975351140000000001', '975351140000000002'];
const empty = {defaults: {}, samples: {budgetFen: {rooms: 0, changes: 0}, bidFen: {rooms: 0, changes: 0}}};
const pair = [[40, '日预算: 500 -> 550'], [41, '出价: 40.00 -> 42.50'],
  [42, '日预算: 550 -> 600'], [43, '出价: 42.50 -> 45.00']];
const budgetFen = {maxValueFen: 60000, maxIncreaseBps: 909, maxIncreaseFen: 5000,
  maxRoomIncreaseFen: 10000, maxAccountIncreaseFen: 10000};
const bidFen = {maxValueFen: 4500, maxIncreaseBps: 588, maxIncreaseFen: 250,
  maxRoomIncreaseFen: 500, maxAccountIncreaseFen: 500};
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function database(t) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  t.after(() => db.close());
  return db;
}

for (const company of ['orgbravo', 'orgalpha']) {
  const td = company === 'orgbravo';
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {managedExperience, managedExperienceReport} = await load('managed-experience');
  const settings = await managedSettingsFixture(company);
  const gateway = await historicalGateway(company);
  const {createCenterStore} = await load('center-store');
  const {createRoster} = await load('roster');
  const {createActivityStore} = await load('center-activity-store');
  const {createKnowledgeActivity} = await load('knowledge-activity');
  const {createOperatorCatalog} = await load('operator-catalog');
  const {operationPlan, readEvidence} = await load('operations-evidence');
  const {operationsStore} = await load('operations-receipts');

  function ledger(t, accountIds = ids.slice(0, 1)) {
    const db = database(t);
    const awemeId = 'experience_14';
    const accounts = accountIds.map(accountId => ({accountId, name: null, awemes: [{awemeId, name: '合成主播'}]}));
    let at = start, index = 0, latestRoom;
    const now = () => at;
    createCenterStore(db).directory(accounts, at);
    const roster = createRoster({db, now, orderNames: {[awemeId]: '合成业务员'}, orderAnchorIds: {'781401': '合成业务员'}});
    const logs = createActivityStore(db);
    const archive = td ? createSessionArchive({db, now, orderBinding: roster.orderBinding}) : createAdArchive(db);
    const library = td && createKnowledgeRooms({db, now, orderBinding: roster.orderBinding, label: roster.label});
    const catalog = createOperatorCatalog({db, now, roster, library, activity: createKnowledgeActivity({db})});
    const size = accounts.length;
    const view = rooms => ({company, version: '2.0', asOf: at, accounts, rooms, health: {directoryReady: true,
      directoryAt: at, ordersEnabled: td, directory: {accounts: size, rooms: size, awemes: size}}});

    function report(room, m, at, count) {
      const through = room.startedAt + m * minute;
      const fen = 137 * m;
      if (td) return {...room, observedAt: at, ordersAt: at, partial: false, orderCount: count, sessionSpendFen: fen,
        orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
        spendByAccount: accountIds.map((accountId, i) => ({accountId, at, fen: i ? 0 : fen})),
        costBasis: {firstAt: through, through, spendFen: fen, orderCount: count, unmatchedSpendFen: 0}};
      const adSamples = accountIds.map((accountId, i) =>
        ({accountId, at: room.endedAt ? at : through, fen: i ? 0 : fen, paid: i ? 0 : count}));
      const reading = {...room, adEligible: true, observedAt: at, adSamples};
      const settings = {mode: 'ad', adScope: 'account', targetCostFen: 200, targetCount: 80};
      return {...reading, orderAnalysis: resolveOrderAnalysis(reading, settings, at)};
    }

    function close(startedAt, moves, conversions = m => m) {
      const roomId = String(73511400 + ++index);
      const stamp = m => startedAt + m * minute;
      const live = {company, roomId, anchorId: '761401', awemeId, accountIds, startedAt, endedAt: null, status: 'LIVING'};
      const end = {...live, endedAt: stamp(100), status: 'END'};
      for (const [i, accountId] of accountIds.entries()) {
        logs.remember(live, accountId, {marketing: [{id: '91', projectId: '90', awemeId}]}, stamp(1));
        const records = moves.filter(([, , index = 0]) => i === index).map(([m, change, , operator = '合成投手', objectType = '单元']) =>
          ({at: stamp(m), operator, objectType, objectId: objectType === '项目' ? '90' : '91',
            objectName: '合成广告', title: '修改', changes: [change]}));
        logs.save(end, accountId, records, {through: stamp(100) - 1, reconciled: stamp(105), last: stamp(105), status: 'ok'});
      }
      for (let m = 8; m <= 92; m++) {
        at = stamp(m) + 5000;
        const full = view([report(live, m, at, conversions(m))]);
        if (td) library.sample(full);
        else catalog.sample(full);
      }
      at = stamp(115);
      const full = view([report(end, 100, at, conversions(100))]);
      if (td) {
        latestRoom = full.rooms[0];
        archive.record(full);
        library.record(full);
        const room = library.reviewSessions(full, accountIds).sessions.find(r => r.roomId === roomId);
        assert.ok(room);
        catalog.record([room], at);
      } else {
        archive.record(full.rooms, at);
        catalog.record(full);
      }
      const row = db.prepare('SELECT * FROM knowledge_decision_history WHERE roomId=?').get(roomId);
      assert.equal(row.status, 'analyzed');
      return row;
    }

    function coverage(spendCoverage) {
      const full = view([{...latestRoom, spendCoverage}]);
      archive.record(full);
      library.record(full);
    }

    function expire(when) {
      at = when;
      if (td) {
        archive.record(view([]));
        db.exec('DELETE FROM td_settlement');
      } else archive.record([], at);
      logs.expire(at);
    }

    function receipt(roomId, m, source = 'managed', policyVersion) {
      const sent = start + m * minute;
      const accountId = accountIds[0];
      const live = {company, roomId, anchorId: '761401', awemeId, accountIds, startedAt: start, endedAt: null, status: 'LIVING'};
      const room = report(live, m, sent, m);
      if (td) room[Symbol.for('orgbravo.orderBinding')] = roster.orderBinding(live);
      else room.spendByAccount = [{accountId, at: sent, fen: room.orderAnalysis.spendFen}];
      const promotion = {id: '91', projectId: '90', awemeId, enabled: true, parentEnabled: true,
        spendFen: td ? room.sessionSpendFen : room.orderAnalysis.spendFen, paid: m,
        bidField: 'cpa_bid', bidFen: 4000, budgetMode: 'BUDGET_MODE_DAY', budgetFen: 55000};
      const detail = {partial: false, standard: [], materials: [], tasks: [], marketing: [promotion]};
      const full = view([room]);
      full.asOf = full.health.directoryAt = sent;
      full.accounts = [{...accounts[0], detail, detailAt: sent, stale: false}];
      const target = {roomId, accountId, edition: 'marketing', id: '91', bidFen: 4250};
      const plan = operationPlan(full, target, source, sent);
      if (source === 'managed') plan.leaseId = '735114';
      if (policyVersion) plan.policyVersion = policyVersion;
      const store = operationsStore(db);
      const id = roomId + m;
      store.reserve(id, '合成设备', store.owner, plan, sent, sent + 10000);
      assert.ok(store.claim(id, store.owner, sent + 50));
      assert.ok(store.send(id, store.owner, 0, sent + 100, sent + 10000));
      const value = readEvidence({...detail, marketing: [{...promotion, bidFen: 4250}]}, plan.identity);
      const observed = {observedAt: sent + 900, value};
      const proof = policyVersion ? gateway(store.get(id), observed) : undefined;
      assert.ok(store.settle(id, 1, 'verified', observed, undefined, proof));
    }

    return {db, close, coverage, expire, receipt, now, accountIds, read: () => managedExperience(db, at, accountIds),
      report: () => managedExperienceReport(db, at, accountIds)};
  }

  test(company + ' 空库、空选户、异常输入不产生样本，读取不建表', t => {
    const db = database(t);
    db.exec('PRAGMA query_only=ON');
    assert.deepEqual(managedExperience(db, start, ids), empty);
    assert.equal(db.prepare('SELECT count(*) n FROM sqlite_schema').get().n, 0);
  });

  test(company + ' 三、五分钟观察恰好五场十次只显示排除原因，混入长窗也不能补足门槛', t => {
    const f = ledger(t);
    for (let i = 0; i < 5; i++) {
      const m = i % 2 ? 14 : 12;
      const row = f.close(start + i * day, [[m, '日预算: 5000 -> 5500'], [m + 1, '日预算: 5500 -> 6000']]);
      const [{episode, grade}] = JSON.parse(row.payload).records;
      assert.equal(episode.primary, i % 2 ? 5 : 3);
      assert.equal(episode.quality, 'observed');
      assert.equal(grade.level, 'watch');
    }
    assert.deepEqual(f.read(), empty);
    const first = f.report().evidence.budgetFen;
    assert.equal(first.excluded.short, 10);
    assert.equal(first.platform, 0);
    assert.equal(first.accountDays, 0);
    for (let i = 5; i < 9; i++) f.close(start + i * day, pair);
    assert.deepEqual(f.read().samples.budgetFen, {rooms: 4, changes: 8});
    assert.deepEqual(f.read().defaults, {});
    f.close(start + 9 * day, pair);
    const report = f.report();
    assert.deepEqual(report.defaults, {budgetFen, bidFen});
    assert.deepEqual(report.samples.budgetFen, {rooms: 5, changes: 10});
    const source = report.evidence.budgetFen;
    assert.equal(source.excluded.short, 10);
    assert.equal(source.accountDays, 5);
    assert.equal(source.neutral, 10);
    assert.equal(source.platform, 10);
    assert.notEqual(source.version, first.version);
    assert.deepEqual(report, f.report());
    assert.deepEqual(managedExperienceReport(f.db, f.now(), [ids[1]]), empty);
  });

  test(company + ' 长窗也须有可比成本和非负面结论，分开统计改善、观察及走弱', t => {
    const f = ledger(t);
    const close = (i, conversions) => JSON.parse(f.close(start + i * day, pair, conversions).payload).records[0];
    const better = close(0, m => m + Math.max(0, m - 44));
    const noBaseline = close(1, m => Math.max(0, m - 44));
    const worse = close(2, m => Math.min(m, 44));
    const unknown = close(3, () => 0);
    assert.equal(better.grade.level, 'positive');
    assert.equal(noBaseline.grade.level, 'positive');
    assert.equal(worse.grade.level, 'negative');
    assert.equal(unknown.grade.level, 'watch');
    for (const {episode} of [better, noBaseline, worse, unknown]) assert.equal(episode.quality, 'comparable');
    const {samples, evidence} = f.report();
    for (const kind of ['budgetFen', 'bidFen']) {
      assert.deepEqual(samples[kind], {rooms: 1, changes: 2});
      assert.equal(evidence[kind].positive, 2);
      assert.equal(evidence[kind].excluded.watch, 4);
      assert.equal(evidence[kind].excluded.adverse, 2);
    }
  });

  for (const fixed of [false, true]) test(company + (fixed ? ' 固定上限和手工值逐项取小' : ' 缺固定项目额度，手工值和历史均不授权') +
    '，历史补齐、撤回、干扰不改变授权版本', t => {
    const f = ledger(t);
    const caps = {budgetFen: {...budgetFen, maxValueFen: 120000, maxIncreaseBps: 1200},
      bidFen: {...bidFen, maxValueFen: 6000, maxIncreaseFen: 200}};
    const limits = settings(t, f, {actions: ['budgetFen', 'bidFen'], maxBudgetFen: 300000, maxBidFen: 5000,
      ...(fixed && {managedLimits: caps})});
    const initial = limits.read();
    assert.deepEqual(initial.defaults, {});
    assert.equal(initial.evidence, undefined);
    const manual = {budgetFen: {...budgetFen, maxIncreaseFen: 8000, maxIncreaseBps: 700},
      bidFen: {...bidFen, maxValueFen: 5500, maxAccountIncreaseFen: 400}};
    const expected = fixed ? {budgetFen: {...budgetFen, maxIncreaseBps: 700},
      bidFen: {...bidFen, maxValueFen: 5000, maxIncreaseFen: 200, maxAccountIncreaseFen: 400}} : {};
    const saved = limits.save(initial.version, manual);
    assert.deepEqual(saved.manual, manual);
    assert.deepEqual(saved.effective, expected);
    const rows = Array.from({length: 5}, (_, i) => f.close(start + i * day, pair));
    function read() {
      const reply = limits.read();
      assert.deepEqual(reply.manual, manual);
      assert.deepEqual(reply.effective, expected);
      assert.equal(reply.version, saved.version);
      return reply;
    }
    const full = read();
    assert.deepEqual(full.defaults, {budgetFen, bidFen});
    const prior = rows.at(-1);
    f.db.prepare('DELETE FROM knowledge_decision_history WHERE roomId=?').run(prior.roomId);
    const reduced = read();
    assert.deepEqual(reduced.defaults, {});
    assert.deepEqual(reduced.samples.budgetFen, {rooms: 4, changes: 8});
    assert.notEqual(reduced.evidence.budgetFen.version, full.evidence.budgetFen.version);
    f.db.prepare('INSERT INTO knowledge_decision_history VALUES(?,?,?,?,?,?,?,?)').run(...Object.values(prior));
    assert.deepEqual(read(), full);
    f.receipt(rows[0].roomId, 41);
    const interfered = read();
    assert.deepEqual(interfered.defaults, {});
    assert.equal(interfered.evidence.budgetFen.excluded.interference, 2);
    const reset = limits.save(saved.version, {});
    assert.deepEqual(reset.effective, fixed ? {...caps, bidFen: {...caps.bidFen, maxValueFen: 5000}} : {});
  });

  test(company + ' 预算与出价分别满足五场十笔才给五项限额，调整按分计、比例向下取整', t => {
    const f = ledger(t);
    for (let i = 0; i < 4; i++) f.close(start + i * day, [...pair, [44, '日预算: 600 -> 650']]);
    assert.deepEqual(f.read(), {defaults: {}, samples: {budgetFen: {rooms: 4, changes: 12}, bidFen: {rooms: 4, changes: 8}}});
    f.close(start + 4 * day, pair.slice(0, -1));
    assert.deepEqual(f.read(), {defaults: {budgetFen: {...budgetFen, maxValueFen: 65000, maxRoomIncreaseFen: 15000,
      maxAccountIncreaseFen: 15000}}, samples: {budgetFen: {rooms: 5, changes: 14}, bidFen: {rooms: 5, changes: 9}}});
    const last = f.close(start + 5 * day, [pair[1]]);
    f.db.exec('PRAGMA query_only=ON; BEGIN');
    const value = f.read();
    assert.equal(f.db.isTransaction, true);
    assert.deepEqual(value.defaults.bidFen, bidFen);
    assert.deepEqual(value.samples.bidFen, {rooms: 6, changes: 10});
    assert.deepEqual(f.read(), value);
    assert.deepEqual(f.db.prepare('SELECT * FROM knowledge_decision_history WHERE roomId=?').get(last.roomId), last);
    f.db.exec('ROLLBACK');
    for (const denied of [[], [ids[1]], [ids[0], ids[0]], [''], [1], undefined, null]) {
      assert.deepEqual(managedExperience(f.db, f.now(), denied), empty);
    }
    assert.deepEqual(managedExperience(f.db, NaN, ids), empty);
  });

  test(company + ' 同户同日跨场相加，多户按日志归属分开统计，任一未选户使整场失效', t => {
    const f = ledger(t, ids);
    for (let i = 0; i < 5; i++) f.close(start + i * 130 * minute,
      [[20, '日预算: 500 -> 550', 0], [70, '日预算: 600 -> 650', 1]]);
    assert.deepEqual(f.read(), {defaults: {budgetFen: {...budgetFen, maxValueFen: 65000,
      maxIncreaseBps: 833, maxAccountIncreaseFen: 25000}},
    samples: {budgetFen: {rooms: 5, changes: 10}, bidFen: {rooms: 0, changes: 0}}});
    for (const id of ids) assert.deepEqual(managedExperience(f.db, f.now(), [id]), empty);
    const later = f.now() + minute;
    f.db.prepare("UPDATE td_activity_session SET checkpoint=json_set(checkpoint,'$.last',?),touched=?").run(later, later);
    assert.deepEqual(managedExperience(f.db, later, ids).samples.budgetFen, {rooms: 5, changes: 10});
    f.db.exec('DELETE FROM td_activity_record');
    assert.deepEqual(f.read(), empty);
    assert.deepEqual(managedExperience(f.db, later, ids), empty);
    assert.equal(managedExperienceReport(f.db, later, ids).evidence.budgetFen.excluded.invalid, 10);
    assert.deepEqual(managedExperienceReport(f.db, later, [ids[0]]), empty);
  });

  test(company + ' 多户历史保留原始日志时可回溯四十五天，日志过期后不推断所属户', t => {
    const f = ledger(t, ids);
    f.close(start, pair);
    const later = start + 45 * day;
    assert.deepEqual(managedExperience(f.db, later, ids).samples.budgetFen, {rooms: 1, changes: 2});
    f.expire(later);
    assert.deepEqual(f.read(), empty);
  });

  test(company + ' 跨北京时间零点按每笔发生日拆分，房间整场累计保持不变', t => {
    const f = ledger(t);
    const evening = Date.parse('2026-09-01T23:18:00+08:00');
    for (let i = 0; i < 5; i++) f.close(evening + 2 * i * day, pair);
    assert.deepEqual(f.read(), {defaults: {budgetFen: {...budgetFen, maxAccountIncreaseFen: 5000},
      bidFen: {...bidFen, maxAccountIncreaseFen: 250}},
    samples: {budgetFen: {rooms: 5, changes: 10}, bidFen: {rooms: 5, changes: 10}}});
  });

  test(company + ' 归档超过三十天仍可核实，六十天边界按实际调整时点收窄', t => {
    const f = ledger(t);
    f.close(start, pair);
    f.expire(start + 45 * day);
    const table = td ? 'td_session_archive' : 'dd_ad_archive';
    assert.equal(f.db.prepare('SELECT count(*) n FROM ' + table).get().n, 0);
    assert.deepEqual(f.read().samples, {budgetFen: {rooms: 1, changes: 2}, bidFen: {rooms: 1, changes: 2}});
    const cutoff = start + 60 * day + 42 * minute;
    assert.deepEqual(managedExperience(f.db, cutoff, ids).samples, {budgetFen: {rooms: 1, changes: 1}, bidFen: {rooms: 1, changes: 1}});
    assert.deepEqual(managedExperience(f.db, cutoff + 1, ids).samples.budgetFen, {rooms: 0, changes: 0});
    assert.deepEqual(managedExperience(f.db, start + 61 * day, ids), empty);
  });

  test(company + ' 当前摘要、企业、可见时刻与场次封存必须同时吻合，不从旧版本补样本', t => {
    const f = ledger(t);
    const row = f.close(start, pair);
    const other = td ? 'orgalpha' : 'orgbravo';
    f.db.exec('INSERT INTO knowledge_decision_versions SELECT * FROM knowledge_decision_history');
    const save = f.db.prepare('INSERT OR REPLACE INTO knowledge_decision_history VALUES(?,?,?,?,?,?,?,?)');
    function replace(changes, tenant = company) {
      const {roomId, seal, status, source, availableAt, recordedAt, payload} = {...row, ...changes};
      const fields = [roomId, seal, status, source, availableAt, recordedAt, payload];
      save.run(...fields, changes.digest ?? hash([tenant, ...fields]));
    }
    for (const patch of [{status: 'pending'}, {status: 'empty'}, {status: 'quarantine'}, {seal: 'a'.repeat(64)},
      {digest: 'b'.repeat(64)}, {payload: '['}, {source: ''}, {recordedAt: row.recordedAt + 1},
      {availableAt: row.recordedAt + 1}, {availableAt: start}, {recordedAt: row.availableAt - 1}]) {
      replace(patch);
      assert.deepEqual(f.read(), empty);
    }
    replace({}, other);
    assert.deepEqual(f.read(), empty);
    replace({});
    assert.deepEqual(f.read().samples.budgetFen, {rooms: 1, changes: 2});
    f.db.exec(td ? "UPDATE td_settlement SET status='checking'" : 'UPDATE dd_ad_archive SET active=0');
    assert.deepEqual(f.read(), empty);
  });

  if (td) test('企业乙结算回执的时点、金额与归档不符或分户峰值超出整场，撤下当前样本', t => {
    const f = ledger(t);
    const {roomId} = f.close(start, pair);
    f.db.exec('UPDATE td_settlement SET ordersAt=ordersAt-1');
    assert.deepEqual(f.read(), empty);
    f.db.exec('UPDATE td_settlement SET ordersAt=ordersAt+1,sessionSpendFen=sessionSpendFen+1');
    assert.deepEqual(f.read(), empty);
    f.db.exec('UPDATE td_settlement SET sessionSpendFen=sessionSpendFen-1');
    assert.deepEqual(f.read().samples.budgetFen, {rooms: 1, changes: 2});
    f.db.prepare('INSERT INTO td_settlement_report VALUES(?,?,?)').run(roomId, ids[0], 13701);
    assert.deepEqual(f.read(), empty);
  });

  if (td) test('企业乙实时撤回覆盖不足的参考值，补齐后恢复，历史保留的覆盖凭证失效时不再采信', t => {
    const f = ledger(t);
    for (let i = 0; i < 5; i++) f.close(start + i * day, pair);
    const complete = f.report();
    assert.deepEqual(complete.defaults, {budgetFen, bidFen});
    for (const coverage of ['incomplete', 'unknown', undefined]) {
      f.coverage(coverage);
      const current = f.report();
      assert.deepEqual(current.defaults, {});
      assert.deepEqual(current.samples.budgetFen, {rooms: 4, changes: 8});
      assert.equal(current.evidence.budgetFen.excluded.coverage, 2);
      assert.notEqual(current.evidence.budgetFen.version, complete.evidence.budgetFen.version);
    }
    f.coverage('confirmed');
    assert.deepEqual(f.report(), complete);
    f.expire(start + 45 * day);
    assert.deepEqual(f.report(), complete);
    f.db.exec("UPDATE td_knowledge_measurement SET digest='invalid'");
    assert.deepEqual(f.read(), empty);
    assert.equal(f.report().evidence.budgetFen.excluded.coverage, 10);
  });

  test(company + ' 营销项目的版别与归属已核实，项目原始日志折分后参与统计', t => {
    const f = ledger(t);
    const row = f.close(start, [[40, '修改 项目出价: 100 -> 120', 0, '合成投手', '项目']]);
    const {episode} = JSON.parse(row.payload).records[0];
    assert.equal(episode.changes[0].edition, 'marketingProject');
    assert.equal(episode.changes[0].next, 12000);
    assert.deepEqual(f.read().samples.bidFen, {rooms: 1, changes: 1});
  });

  test(company + ' 按组排除托管、订正、归属不明和无效金额，同场重复记录只计一次', t => {
    const f = ledger(t);
    const row = f.close(start, pair);
    const mutate = fn => {
      const data = JSON.parse(row.payload);
      fn(data.records[0].episode, data);
      const payload = JSON.stringify(data);
      const digest = hash([company, row.roomId, row.seal, row.status, row.source, row.availableAt, row.recordedAt, payload]);
      f.db.prepare('UPDATE knowledge_decision_history SET payload=?,digest=?').run(payload, digest);
    };
    for (const patch of [{strategy: 'managed'}, {closing: true}, {complete: false}, {corrected: true},
      {ambiguousPause: true}, {ownerEvidence: 'historical'}, {roomId: '99'}, {company: td ? 'orgalpha' : 'orgbravo'}]) {
      mutate(e => Object.assign(e, patch));
      assert.deepEqual(f.read(), empty);
    }
    for (const patch of [{source: 'managed'}, {source: 'automatic'}, {edition: 'project'}, {previous: 0}, {at: start - 1},
      {previous: 12.34}, {next: Number.MAX_SAFE_INTEGER + 1}, {next: '60000'}, {next: 50000}]) {
      mutate(e => Object.assign(e.changes[0], patch));
      assert.deepEqual(f.read(), empty);
    }
    mutate(e => { e.windows[0] = null; });
    assert.deepEqual(f.read(), empty);
    mutate(e => { e.windows.pop(); });
    assert.deepEqual(f.read(), empty);
    mutate(e => { e.quality = 'observed'; });
    assert.deepEqual(f.read(), empty);
    mutate((e, data) => { data.records[0].grade.level = 'positive'; });
    assert.deepEqual(f.read(), empty);
    for (const status of ['corrected', 'interrupted', 'missing', 'stale', 'undefined']) {
      mutate((e, data) => { data.records[0].steps[0].status = status; });
      assert.deepEqual(f.read(), empty);
    }
    mutate((e, data) => { data.records = Array(10).fill(data.records[0]); });
    assert.deepEqual(f.read(), {defaults: {}, samples: {budgetFen: {rooms: 1, changes: 2}, bidFen: {rooms: 1, changes: 2}}});
  });

  test(company + ' 操作日志同期干扰、下播收尾和事后标记均不进入上调经验', t => {
    const f = ledger(t);
    const blocked = f.close(start, [...pair, [41, '出价: 80 -> 90', 0, 'API']]);
    const [record] = JSON.parse(blocked.payload).records;
    assert.equal(record.episode.windows.find(w => w.minutes === record.episode.primary).status, 'interference');
    f.close(start + day, [[92, '日预算: 500 -> 550']]);
    assert.deepEqual(f.read(), empty);
    const last = f.close(start + day * 2, pair);
    assert.deepEqual(f.read().samples.budgetFen, {rooms: 1, changes: 2});
    const table = td ? 'td_knowledge_operator_notes' : 'dd_operator_notes';
    const rows = td ? f.db.prepare('SELECT payload FROM td_knowledge_operator').all().map(r => JSON.parse(r.payload))
      .find(r => r.roomId === last.roomId).episodes :
      JSON.parse(f.db.prepare('SELECT payload FROM dd_operator_episodes ORDER BY endedAt DESC LIMIT 1').get().payload);
    const {id} = rows[0], updatedAt = f.now() + 1;
    const payload = JSON.stringify({id, roomId: last.roomId, code: 'closing'});
    f.db.prepare('INSERT INTO ' + table + ' VALUES(?,?,?,?)').run(id, updatedAt, payload, hash([id, updatedAt, payload]));
    assert.deepEqual(f.read().samples.budgetFen, {rooms: 1, changes: 2});
    assert.deepEqual(managedExperience(f.db, updatedAt, ids), empty);
  });

  test(company + ' 平台日志与托管回执重叠的主窗不参与学习，其他场次和窗外回执不干扰', t => {
    const f = ledger(t);
    const {roomId} = f.close(start, pair);
    f.receipt('73511499', 41);
    f.receipt(roomId, 75);
    assert.deepEqual(f.read().samples.bidFen, {rooms: 1, changes: 2});
    f.receipt(roomId, 41);
    assert.deepEqual(f.read(), empty);
  });

  test(company + ' 人工目标值核实但原请求归因未知，重叠的操作仍计作干扰', t => {
    const f = ledger(t);
    const {roomId} = f.close(start, pair);
    f.receipt(roomId, 41, 'manual');
    assert.equal(f.db.prepare('SELECT attribution FROM td_control_attribution').get().attribution, 'unknown');
    assert.deepEqual(f.read(), empty);
    assert.equal(f.report().evidence.bidFen.excluded.interference, 2);
    f.db.exec("UPDATE td_control_receipt SET plan='{}'");
    assert.equal(f.report().evidence.bidFen.excluded.interference, 2);
  });

  test(company + ' 人工操作须有原请求凭证，撤回凭证后原有参考样本立即失效', t => {
    const f = ledger(t);
    const {project} = settings(t, f, {actions: ['bidFen'], maxBudgetFen: 0, maxBidFen: 5000, managedLimits: {bidFen}});
    const {roomId} = f.close(start, pair);
    f.receipt(roomId, 41, 'manual', project.policyVersion);
    assert.equal(f.db.prepare('SELECT attribution FROM td_control_attribution').get().attribution, 'official');
    assert.deepEqual(f.read().samples.bidFen, {rooms: 1, changes: 2});
    f.db.exec('DELETE FROM td_control_attribution');
    assert.deepEqual(f.read(), empty);
    assert.equal(f.report().evidence.bidFen.excluded.interference, 2);
  });

  test(company + ' 单场密集极端上调不会主导分位数，重复刷新不放大默认值', t => {
    const f = ledger(t);
    for (let i = 0; i < 5; i++) f.close(start + i * day, pair);
    const base = f.read().defaults;
    assert.deepEqual(base, {budgetFen, bidFen});
    const burst = Array.from({length: 24}, (_, i) => [35 + i,
      '日预算: ' + (i + 1) * 10000 + ' -> ' + (i + 2) * 10000]);
    const alone = ledger(t);
    alone.close(start, burst);
    assert.deepEqual(alone.report().samples.budgetFen, {rooms: 1, changes: 24});
    assert.deepEqual(alone.report().defaults, {});
    f.close(start + 5 * day, burst);
    assert.deepEqual(f.read().samples.budgetFen, {rooms: 6, changes: 34});
    assert.deepEqual(f.read().defaults, base);
    assert.deepEqual(f.read().defaults, base);
  });

  test(company + ' 五场中两场异常高值达到上四分位时，绝对额与累计值回到常规水平', t => {
    const f = ledger(t);
    for (let i = 0; i < 3; i++) f.close(start + i * day, pair);
    for (let i = 3; i < 5; i++) f.close(start + i * day,
      [[40, '日预算: 50000 -> 55000'], [41, '日预算: 55000 -> 60000']]);
    assert.deepEqual(f.read().samples.budgetFen, {rooms: 5, changes: 10});
    assert.deepEqual(f.read().defaults.budgetFen, budgetFen);
  });

  test(company + ' 下调不冲减跨笔上调，微小出价差额和超过一倍的调幅仍返回正整数基点', t => {
    const f = ledger(t);
    const moves = [[40, '日预算: 100 -> 300'], [41, '日预算: 300 -> 100'], [42, '日预算: 100 -> 300'],
      [43, '出价: 101.00 -> 101.01'], [44, '出价: 101.01 -> 101.02']];
    for (let i = 0; i < 5; i++) f.close(start + i * day, moves);
    assert.deepEqual(f.read(), {defaults: {
      budgetFen: {maxValueFen: 30000, maxIncreaseBps: 10000, maxIncreaseFen: 20000,
        maxRoomIncreaseFen: 40000, maxAccountIncreaseFen: 40000},
      bidFen: {maxValueFen: 10102, maxIncreaseBps: 1, maxIncreaseFen: 1,
        maxRoomIncreaseFen: 2, maxAccountIncreaseFen: 2}},
    samples: {budgetFen: {rooms: 5, changes: 10}, bidFen: {rooms: 5, changes: 10}}});
  });
}
