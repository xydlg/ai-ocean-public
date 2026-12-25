import test from 'node:test';
import assert from 'node:assert/strict';
import {episodeLedger} from '../orgbravo/tests/orgbravo-operator-episodes-fixture.mjs';
import {createOperatorCatalog} from '../orgbravo/src/orgbravo/operator-catalog.mjs';
import {decisionSteps} from '../orgbravo/src/orgbravo/decision-steps.mjs';

test('同一采样段内先到的读数进入正式复盘，订正后保留原版，反复扫描不重复入库', t => {
  const startedAt = Date.parse('2026-12-02T09:00:00+08:00');
  const ledger = episodeLedger(t, {startedAt, samples: [[29, 100, 0], [39, 1200, 1],
    [40, 1500, 2, 'LIVING', 2000], [40.25, 2000, 3], [42, 2800, 4], [52, 4200, 8]],
    logs: [[{at: startedAt + 40 * 60000 + 9000}], []]});
  const catalog = createOperatorCatalog(ledger);
  const {db} = ledger;
  const query = db.prepare('SELECT * FROM knowledge_decision_history');
  const first = ledger.read();
  catalog.record([first.room], first.at);
  const before = query.get();
  const payload = JSON.parse(before.payload);
  assert.equal(payload.version, '3.88.6');
  const [{steps, episode, grade, effects}] = payload.records;
  assert.equal(decisionSteps({...first, episode})[0].cumulative.orders, 1);
  assert.equal(steps[0].cumulative.orders, 2);
  assert.equal(steps[0].cumulative.evidenceAt, startedAt + 40 * 60000 + 2000);
  assert.ok(effects.text && grade.reason);
  const next = ledger.settle(16, 21000, 211);
  catalog.record([next.room], next.at);
  const changed = query.get();
  assert.notEqual(before.digest, changed.digest);
  const saved = JSON.parse(changed.payload).records[0];
  assert.equal(saved.steps[0].recovered, true);
  assert.equal(saved.steps[0].cumulative.orders, 2);
  assert.equal(saved.grade.level, 'path');
  assert.equal(saved.effects.kind, 'uncertain');
  catalog.record([next.room], next.at + 1);
  assert.deepEqual(query.get(), changed);
  assert.deepEqual(db.prepare('SELECT * FROM knowledge_decision_versions').all(), [before]);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});
