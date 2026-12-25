import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';

const minute = 60_000, day = 1440 * minute, endedAt = Date.parse('2026-11-21T12:00:00+08:00');
const accountIds = ['385701'], awemeId = 'catalog_385', roomId = '385702';
const detail = {grade: 'pending', scene: 'pause', context: ['steady'], facts: [{metric: 'sessions', n: 1}], limits: ['one']};

for (const [company, label] of [['orgbravo', '企业乙'], ['orgalpha', '企业甲']]) {
  const td = company === 'orgbravo';
  const load = name => import(`../${company}/src/${company}/${name}.mjs`);
  const {createCenterStore} = await load('center-store');
  const {controlStore} = await load('control-store');
  const {createRoster} = await load('roster');
  const {createTeam} = await load('team');
  const {normalizeDevices} = await load('server-config');
  const {createSessionArchive} = await load('archive');
  const {createKnowledgeCenter} = await load('knowledge-center');

  function setup(t) {
    const detailDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'catalog-385-')));
    const db = new DatabaseSync(join(detailDirectory, 'archive.sqlite'));
    t.after(() => { db.close(); rmSync(detailDirectory, {recursive: true, force: true}); });
    let at = endedAt + 20 * minute, rooms = [];
    const now = () => at, scope = new Set(accountIds), names = {[awemeId]: '复核测试'};
    const accounts = accountIds.map(accountId => ({company, accountId, name: null, awemes: [{awemeId, name: names[awemeId]}]}));
    const summary = () => ({company, version: '2.0', asOf: at, accounts, rooms, health: {
      directoryReady: true, directoryAt: at, ordersEnabled: td, directory: {accounts: 1, rooms: 1, awemes: 1}}});
    const store = createCenterStore(db);
    const saveDirectory = () => store.directory(accounts, at);
    saveDirectory();
    controlStore(db);
    const roster = createRoster({db, now, ...(td && {orderNames: names, anchorLabels: names})});
    const archive = createSessionArchive({db, now, orderBinding: roster.orderBinding});
    const ads = !td && createAdArchive(db);
    const team = createTeam({db, now, collection: scope, label: roster.label});
    team.configure(normalizeDevices([{id: 'owner', accountIds, tokenHash: randomBytes(32).toString('hex'),
      expiresAt: at + 35 * day}], true), ['owner'], summary(), []);
    const grant = team.byId('owner');
    const open = () => createKnowledgeCenter({db, now, team, roster, collectingLogs: false, detailDirectory});
    const center = open();
    const send = request => center.dispatch({grant, scope, allowedIds: accountIds, request, summary, ready: true});
    function record() {
      if (td) archive.record(summary());
      else ads.record(rooms, at);
      center.record(summary());
    }
    function sample(count, targetCount) {
      at += minute;
      const room = {company, roomId, anchorId: '385703', awemeId, accountIds, startedAt: endedAt - 60 * minute,
        endedAt, observedAt: at, status: 'END', partial: !td, sessionSpendFen: 2000,
        spendByAccount: accountIds.map(accountId => ({accountId, at, fen: 2000}))};
      if (td) Object.assign(room, {ordersAt: at, orderCount: count,
        orderScope: 'anchorRoom', spendScope: 'selectedAccounts', spendCoverage: 'confirmed',
        costBasis: {firstAt: endedAt, through: endedAt, orderCount: count, spendFen: 2000, unmatchedSpendFen: 0}});
      else {
        Object.assign(room, {adEligible: true, dataIssue: 'binding',
          adSamples: accountIds.map(accountId => ({accountId, at, fen: 2000, paid: count}))});
        room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room', targetCostFen: 1000, targetCount}, at);
      }
      rooms = [room];
      record();
    }
    function advance(days) {
      rooms = [];
      at += days * day;
      record();
    }
    function coverage(value, changes) {
      const room = {...initial, spendCoverage: value, ...changes};
      if (value === undefined) {
        delete room.orderScope;
        delete room.spendScope;
        delete room.spendCoverage;
      }
      rooms = [room];
      archive.record(summary());
    }
    function publish() {
      const entries = ['check', 'risk'].map(level => {
        const event = {id: randomUUID(), kind: 'experience', action: 'observe', roomId, accountIds, at,
          model: '离线复核', reason: '复核历史场次的归档状态'};
        assert.equal(send({action: 'agentSubmit', event}).accepted, true);
        return {id: event.id, checks: ['cost'], stage: 'any', condition: 'any', level};
      });
      const {version} = send({action: 'expertPublish', base: '', entries});
      writeFileSync(join(detailDirectory, 'expert-details.json'), JSON.stringify({schema: 1, company, version,
        entries: entries.map(row => ({...row, detail}))}), {mode: 0o600});
      assert.deepEqual(read().catalog.map(row => [row.level, row.background]), [['risk', undefined], ['check', undefined]]);
    }
    const read = () => center.describe(grant, scope, accountIds).expert;
    const reopen = () => open().describe(grant, scope, accountIds).expert;
    sample(2, 20);
    const initial = rooms[0];
    return {db, sample, advance, publish, read, reopen, saveDirectory, coverage, send,
      tick() { at += minute; return at; }, refresh() { center.record(summary()); }};
  }

  test(label + ' 当前发布的原场次转为长期留存后只下发背景，撤掉风险项', t => {
    const {advance, publish, read, reopen} = setup(t);
    advance(29);
    publish();
    advance(2);
    const snapshot = read();
    assert.deepEqual(snapshot.catalog.map(row => [row.level, row.background]), [['check', true]]);
    assert.deepEqual(reopen(), snapshot);
  });

  if (td) {
    test('企业乙原场量额和采样时间不变时，覆盖降级或旧协议缺证撤销引用，补齐后恢复同版', t => {
      const {db, publish, coverage, read, reopen, send} = setup(t);
      publish();
      const initial = read(), release = send({action: 'expertStatus'});
      const receipt = db.prepare('SELECT * FROM td_session_archive WHERE active=1');
      const before = receipt.get();
      for (const value of ['incomplete', 'unknown', undefined]) {
        coverage(value);
        assert.deepEqual(receipt.get(), before);
        assert.equal(read(), undefined);
        assert.equal(reopen(), undefined);
        for (const entry of release.entries) {
          assert.throws(() => send({action: 'expertPublish', base: release.version, entries: [entry]}), {status: 409});
        }
        assert.deepEqual(send({action: 'expertStatus'}), release);
      }
      coverage('confirmed');
      assert.deepEqual(read(), initial);
      assert.deepEqual(reopen(), initial);
    });

    test('企业乙长期留存的消耗覆盖凭据缺失后，同连接和重启均撤销背景引用，回滚后恢复', t => {
      const {db, advance, publish, read, reopen} = setup(t);
      advance(29);
      publish();
      advance(2);
      const initial = read();
      assert.deepEqual(initial.catalog.map(row => [row.level, row.background]), [['check', true]]);
      db.exec('BEGIN IMMEDIATE');
      assert.equal(db.prepare('DELETE FROM td_knowledge_measurement').run().changes, 1);
      assert.equal(read(), undefined);
      assert.equal(reopen(), undefined);
      db.exec('ROLLBACK');
      assert.deepEqual(read(), initial);
    });

    test('企业乙原场缺户且不再配对时只撤销覆盖，旧帧和其他主体不能改写，补齐后才恢复', t => {
      const {db, publish, coverage, tick, refresh, read, reopen} = setup(t);
      publish();
      const initial = read();
      const receipt = db.prepare('SELECT * FROM td_session_archive WHERE active=1');
      const before = receipt.get(), at = tick();
      const gap = {partial: true, dataIssue: 'coverage', costBasis: null, ordersAt: null, orderCount: null};
      for (const change of [
        {anchorId: '385999'}, {awemeId: 'another_host'}, {startedAt: before.startedAt - 1},
        {accountIds: ['385704']}, {observedAt: before.observedAt - 1}, {ordersAt: before.ordersAt - 1},
        {observedAt: at + 1}, {[Symbol.for('orgbravo.orderBinding')]: 'a'.repeat(64)}
      ]) {
        coverage('incomplete', {...gap, ...change});
        assert.deepEqual(read(), initial);
      }
      coverage('incomplete', {...gap, observedAt: at});
      assert.deepEqual(receipt.get(), before);
      assert.equal(read(), undefined);
      assert.equal(reopen(), undefined);
      coverage('confirmed');
      assert.equal(read(), undefined);
      coverage('confirmed', {observedAt: at, ordersAt: at, spendByAccount: [{accountId: accountIds[0], at, fen: 2000}]});
      refresh();
      assert.deepEqual(read(), initial);
      assert.deepEqual(reopen(), initial);
    });

    test('企业乙覆盖凭据损坏后立即失效，再次收到相同采样可修复凭据且不改原始归档', t => {
      const {db, publish, coverage, read, reopen} = setup(t);
      publish();
      const initial = read(), receipt = db.prepare('SELECT * FROM td_session_archive');
      const before = receipt.get();
      using writer = new DatabaseSync(db.location());
      assert.equal(writer.prepare("UPDATE td_session_measurement SET digest='invalid'").run().changes, 1);
      assert.equal(read(), undefined);
      assert.equal(reopen(), undefined);
      coverage('confirmed');
      assert.deepEqual(receipt.get(), before);
      assert.deepEqual(read(), initial);
      assert.deepEqual(reopen(), initial);
    });

    test('企业乙原始凭据撤回后不能用知识库旧副本继续下发', t => {
      const {db, publish, read, reopen} = setup(t);
      publish();
      using writer = new DatabaseSync(db.location());
      writer.exec('UPDATE td_session_archive SET active=0');
      assert.equal(read(), undefined);
      assert.equal(reopen(), undefined);
    });
  } else {
    test('企业甲同值采样保持首版，订正后不能通过重新启用旧修订恢复风险项', t => {
      const {db, publish, sample, read, reopen} = setup(t);
      publish();
      const initial = read();
      sample(2, 20);
      assert.deepEqual(read(), initial);
      sample(3, 20);
      assert.deepEqual(read().catalog.map(row => [row.level, row.background]), [['check', true]]);
      using writer = new DatabaseSync(db.location());
      writer.exec('UPDATE dd_ad_archive SET active=0 WHERE revision=1; UPDATE dd_ad_archive SET active=1 WHERE revision=0');
      assert.equal(read(), undefined);
      assert.equal(reopen(), undefined);
    });

    test('企业甲目标变化后旧事件与归档绑定不再一致，不再展示旧场次经验', t => {
      const {publish, sample, read, reopen} = setup(t);
      publish();
      sample(2, 21);
      assert.equal(read(), undefined);
      assert.equal(reopen(), undefined);
    });
  }

  test(label + ' 其他连接写入后立即核对原事件，同版缓存不能绕过绑定检查', t => {
    const {db, publish, read, reopen} = setup(t);
    publish();
    const initial = read();
    assert.equal(read(), initial);
    using writer = new DatabaseSync(db.location());
    writer.prepare('UPDATE td_knowledge_agent_events SET binding=?').run('a'.repeat(64));
    assert.equal(read(), undefined);
    assert.equal(reopen(), undefined);
  });

  test(label + ' 同一连接重复保存账户目录不会重建已核对的专家目录', t => {
    const {db, publish, read, saveDirectory} = setup(t);
    publish();
    const initial = read(), changes = db.prepare('SELECT total_changes() AS n');
    const before = changes.get().n;
    for (let i = 0; i < 64; i++) {
      saveDirectory();
      assert.equal(read(), initial);
    }
    assert.ok(changes.get().n >= before + 64);
  });
}
