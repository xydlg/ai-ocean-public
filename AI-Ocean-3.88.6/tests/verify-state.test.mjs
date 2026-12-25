import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {episodeLedger} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {createDecisionCapture} from '../orgbravo/src/orgbravo/decision-capture.mjs';
import {createOperatorCatalog} from '../orgbravo/src/orgbravo/operator-catalog.mjs';
import {knowledgeRechecks} from '../orgbravo/src/orgbravo/knowledge-recheck.mjs';
import {createAdArchive} from '../orgalpha/src/orgalpha/ad-archive.mjs';
import {createActivityStore} from '../orgalpha/src/orgalpha/center-activity-store.mjs';
import {createCenterStore} from '../orgalpha/src/orgalpha/center-store.mjs';
import {resolveOrderAnalysis} from '../orgalpha/src/orgalpha/order-analysis.mjs';
import {createRoster} from '../orgalpha/src/orgalpha/roster.mjs';
import {createSessionArchive} from '../orgalpha/src/orgalpha/archive.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const startedAt = Date.parse('2025-12-01T09:00:00+08:00');
const minute = 60_000;

function orgbravo(t) {
  const samples = Array.from({length: 515}, (_, i) => [(i + 1) / 60, i, 0]);
  samples.push([29, 1200, 1], [39, 1900, 2], [41, 2100, 3], [51, 3200, 4]);
  const ledger = episodeLedger(t, {startedAt, samples});
  const {db, roster} = ledger;
  const catalog = createOperatorCatalog(ledger);
  const first = ledger.read();
  catalog.record([first.room], first.at);
  const next = ledger.settle(16, 21000, 211);
  catalog.record([next.room], next.at);
  const row = db.prepare('SELECT * FROM td_settlement').get();
  const {roomId, seal, stamp, endedAt, ordersAt, orderCount, sessionSpendFen} = row;
  const orders = [1, 2].map(n => ({roomId, stamp, from: startedAt, to: endedAt, count: orderCount, ordersAt: ordersAt + n}));
  const readings = JSON.parse(row.accountIds).map((id, i) => [id, ...[1, 2].map(n =>
    ({at: row.observedAt + n, fen: i === 0 ? sessionSpendFen : 0}))]);
  const checkedAt = next.at + 3;
  const values = [roomId, seal, checkedAt, JSON.stringify({stamp, orders, readings})];
  db.prepare('INSERT INTO td_knowledge_rechecks VALUES (?,?,?,?,?)').run(...values, sha(JSON.stringify(values)));
  assert.equal(knowledgeRechecks(db)(row, checkedAt), checkedAt);
  const capture = createDecisionCapture(db, 'orgbravo');
  assert.equal(capture.expire(checkedAt), false);
  assert.equal(db.prepare('SELECT min(seq) AS first FROM knowledge_decision_capture').get().first, 513);
  return {db, roster, now: () => checkedAt};
}

function orgalpha(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let at = startedAt;
  const now = () => at;
  const accountId = '740001', awemeId = 'backup_test';
  const accounts = [{accountId, name: null, awemes: [{awemeId}]}];
  createCenterStore(db).directory(accounts, at);
  const roster = createRoster({db, now});
  createSessionArchive({db, now, orderBinding: roster.orderBinding});
  const archive = createAdArchive(db);
  const activity = createActivityStore(db);
  const base = {roomId: '740002', anchorId: '740003', awemeId, accountIds: [accountId], startedAt,
    status: 'LIVING', endedAt: null, adEligible: true};
  const objectId = '750001';
  activity.remember(base, accountId, {marketing: [{id: objectId, projectId: '750003', awemeId}]}, at + minute);
  function record(knowledge) {
    for (const n of [2, 3, 4, 116, 117]) {
      at = startedAt + n * minute;
      const room = {...base, observedAt: at, adSamples: [{accountId, at, fen: 150 * n, paid: n}]};
      if (n > 100) {
        room.status = 'END';
        room.endedAt = startedAt + 100 * minute;
        const last = room.endedAt + 5 * minute;
        const log = {objectType: '单元', objectId, objectName: '测试单元', operator: '测试投手', title: '修改',
          at: startedAt + 40 * minute, changes: ['新增 起量预约: 起量方案1：预算：10000元，生效时间：立即生效']};
        activity.save(room, accountId, [log], {through: room.endedAt - 1, reconciled: last, last, status: 'ok', complete: true});
      }
      room.orderAnalysis = resolveOrderAnalysis(room, {mode: 'ad', adScope: 'room', targetCostFen: 200,
        targetCount: 80, ordersEnabled: false}, at);
      archive.record([room], at);
      knowledge.record({company: 'orgalpha', asOf: at, accounts, rooms: [room],
        health: {directoryReady: true, ordersEnabled: false, directoryAt: at}});
    }
    archive.record([], at + 31 * 86_400_000);
  }
  return {db, now, roster, record};
}

async function fixture(t, company) {
  const root = mkdtempSync(fileURLToPath(new URL('./verify-state-', import.meta.url)));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const directory = join(root, 'state'), config = join(root, 'config.json');
  mkdirSync(directory, {mode: 0o700});
  const verifier = join(root, 'verify-state.py');
  copyFileSync(new URL('../' + company + '/deploy/' + company + '-v2/ops/verify-state.py', import.meta.url), verifier);
  const load = name => import('../' + company + '/src/' + company + '/' + name + '.mjs');
  const {db, now, roster, record} = company === 'orgbravo' ? orgbravo(t) : orgalpha(t);
  const collectionAccountIds = db.prepare('SELECT accountId FROM td_center_account').all().map(row => row.accountId);
  writeFileSync(config, JSON.stringify({devices: [], collectionAccountIds}), {mode: 0o600});
  (await load('maintenance')).createMaintenance({db, now, directory, signal: new AbortController().signal});
  (await load('control-store')).controlStore(db);
  (await load('spi-store')).createSpiStore(db);
  (await load('timeline')).createTimeline({db, now, orderBinding: roster.orderBinding});
  const team = (await load('team')).createTeam({db, now, collection: new Set(collectionAccountIds), label: roster.label});
  const knowledge = (await load('knowledge-center')).createKnowledgeCenter({db, now, roster, team});
  record?.(knowledge);
  const baseline = join(root, 'baseline.sqlite');
  db.prepare('VACUUM INTO ?').run(baseline);

  function inspect(sql, error, quarantined = 0) {
    const file = join(directory, company + '-v2.sqlite');
    copyFileSync(baseline, file);
    chmodSync(file, 0o600);
    if (sql) {
      const copy = new DatabaseSync(file);
      try {
        copy.function('checksum', {varargs: true}, (...values) => sha(JSON.stringify(values)));
        copy.exec(sql);
      } finally { copy.close(); }
    }
    const bytes = readFileSync(file);
    const snapshot = join(root, company + '-' + Date.now() + '-' + sha(bytes) + '.sqlite');
    writeFileSync(snapshot, bytes, {mode: 0o600});
    let tables;
    for (const [flag, path] of [['--snapshot', snapshot], ['--directory', directory]]) {
      const proc = spawnSync('python3', ['-IB', verifier, '--config', config, flag, path],
        {encoding: 'utf8', timeout: 10000});
      assert.equal(proc.status, error ? 1 : 0, sql + ' ' + proc.stdout + proc.stderr);
      const report = JSON.parse(proc.stdout);
      assert.equal(report.ok, !error);
      assert.equal(report.safeToSwitch, false);
      if (!error && company === 'orgbravo') assert.equal(report.quarantinedRechecks, quarantined);
      assert.equal(report.error, error, sql + ' ' + proc.stdout);
      if (tables) assert.deepEqual(report.tables, tables);
      tables = report.tables;
      assert.doesNotMatch(proc.stdout, /测试投手|合成投手|起量预约|测试单元/);
    }
    assert.deepEqual(readFileSync(file), bytes);
    assert.deepEqual(readFileSync(snapshot), bytes);
    return tables;
  }
  return inspect;
}

const historyOnly = 'DROP TABLE knowledge_decision_versions; DROP TABLE knowledge_decision_capture;';
const legacy = historyOnly + 'DROP TABLE knowledge_decision_history;';
for (const company of ['orgbravo', 'orgalpha']) {
  test(company + ' 独立核验真实决策归档与历史快照，拒绝缺表、串企、结构错误和内容损坏', async t => {
    const check = await fixture(t, company);
    const current = check('');
    assert.ok(current.knowledge_decision_capture >= 3);
    assert.equal(current.knowledge_decision_history, 1);
    assert.equal(current.knowledge_decision_versions, 1);
    assert.equal(check(historyOnly).knowledge_decision_history, 1);
    check('CREATE TABLE unexpected(id INTEGER)', 'unknown_or_incomplete_schema');
    check('DROP TABLE knowledge_decision_history', 'incomplete_decision_tables');
    check('ALTER TABLE knowledge_decision_capture ADD COLUMN extra INTEGER', 'invalid_capture_schema');
    check('DELETE FROM knowledge_decision_capture WHERE seq=(SELECT min(seq)+1 FROM knowledge_decision_capture)',
      'invalid_capture_sequence');
    check("UPDATE knowledge_decision_capture SET payload='{}'", 'invalid_capture_seal');
    check("UPDATE knowledge_decision_capture SET payload='{}',seal=checksum(company,identity,seq,evidenceAt,'{}')",
      'invalid_capture_payload');
    check("UPDATE knowledge_decision_capture SET company='other'", 'invalid_capture_company');
    check("UPDATE knowledge_decision_history SET payload='{}'", 'invalid_decision_digest');
    check(`UPDATE knowledge_decision_history SET payload='{}',
      digest=checksum('${company}',roomId,seal,status,source,availableAt,recordedAt,'{}')`, 'invalid_decision_payload');
    const versionless = `UPDATE knowledge_decision_versions SET payload=json_remove(payload,'$.version','$.boosts');
      UPDATE knowledge_decision_versions SET digest=checksum('${company}',roomId,seal,status,source,availableAt,recordedAt,payload)`;
    if (company === 'orgbravo') check(versionless);
    else check(versionless, 'invalid_decision_payload');
    check(`UPDATE knowledge_decision_history SET payload=json_remove(payload,'$.version','$.boosts');
      UPDATE knowledge_decision_history SET digest=checksum('${company}',roomId,seal,status,source,availableAt,recordedAt,payload)`);
    check("UPDATE knowledge_decision_versions SET source=''", 'invalid_decision_digest');
    check('ALTER TABLE knowledge_decision_versions RENAME COLUMN digest TO checksum', 'invalid_decision_schema');
    if (company === 'orgbravo') {
      assert.equal(check(legacy).td_knowledge_rechecks, 1);
      check(legacy + 'DROP TABLE td_knowledge_rechecks');
      check(`UPDATE td_knowledge_rechecks SET payload=json_set(payload,'$.readings[0][1].fen',1,'$.readings[0][2].fen',1);
        UPDATE td_knowledge_rechecks SET digest=checksum(roomId,seal,checkedAt,payload)`, undefined, 1);
      check(`UPDATE td_knowledge_rechecks SET payload=json_set(payload,'$.orders[0].from',1,'$.orders[1].from',1);
        UPDATE td_knowledge_rechecks SET digest=checksum(roomId,seal,checkedAt,payload)`, 'invalid_recheck_evidence');
      check('DELETE FROM td_session_archive; DELETE FROM td_settlement');
      check(`UPDATE td_knowledge_rechecks SET payload=json_set(payload,'$.readings[0][2].fen',1);
        UPDATE td_knowledge_rechecks SET digest=checksum(roomId,seal,checkedAt,payload)`, 'invalid_recheck_readings');
      check('CREATE TABLE dd_knowledge_identity(id INTEGER)', 'unknown_or_incomplete_schema');
      check('UPDATE td_knowledge_rechecks SET checkedAt=checkedAt+1', 'invalid_recheck_digest');
      check('ALTER TABLE td_knowledge_rechecks DROP COLUMN payload', 'invalid_recheck_schema');
    } else {
      assert.equal(current.dd_knowledge_retained, 1);
      assert.equal(current.dd_knowledge_identity, 1);
      assert.equal(current.dd_operator_reservations, 1);
      check(legacy + 'DROP TABLE dd_knowledge_retained; DROP TABLE dd_knowledge_identity; DROP TABLE dd_operator_reservations');
      check('CREATE TABLE td_knowledge_rechecks(id INTEGER)', 'unknown_or_incomplete_schema');
      check('UPDATE dd_knowledge_retained SET revision=revision+1', 'invalid_retained_digest');
      check("UPDATE dd_knowledge_identity SET identity='broken'", 'invalid_knowledge_identity');
      check("UPDATE dd_operator_reservations SET payload='[]'", 'invalid_operator_catalog_digest');
      check("UPDATE dd_operator_reservations SET endedAt=endedAt-1", 'invalid_operator_reservations');
      check("UPDATE dd_operator_reservations SET payload='[]',digest=checksum(identity,seal,availableAt,'[]')",
        'invalid_operator_reservations');
      check('ALTER TABLE dd_knowledge_identity ADD COLUMN extra INTEGER', 'invalid_operator_catalog_schema');
      check('ALTER TABLE dd_operator_reservations DROP COLUMN payload', 'invalid_operator_catalog_schema');
      check('ALTER TABLE dd_knowledge_retained DROP COLUMN revision', 'invalid_retained_schema');
    }
  });
}
