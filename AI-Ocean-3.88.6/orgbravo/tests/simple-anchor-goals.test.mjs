import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Worker} from 'node:worker_threads';
import {createAnchorGoals} from '../src/simple/anchor-goals.mjs';

const anchor = '00000000-0000-4000-8000-000000007018';
const otherAnchor = '00000000-0000-4000-8000-000000007019';
const empty = {revision: 0, targetCostFen: null, spendAlertFen: null};

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'anchor-goals-'));
  const filename = join(directory, 'selection.sqlite3');
  const connections = new Set();
  t.after(() => {
    for (const db of connections) db.close();
    rmSync(directory, {recursive: true, force: true});
  });
  return {
    filename,
    open() {
      const db = new DatabaseSync(filename, {timeout: 3000});
      connections.add(db);
      return db;
    },
    close(db) {
      db.close();
      connections.delete(db);
    },
  };
}

test('按主播分别保存、修改和清空两项经营目标', t => {
  const {open} = fixture(t);
  const goals = createAnchorGoals(open());
  assert.deepEqual(goals.get(anchor), empty);
  assert.deepEqual(goals.save(anchor, empty), empty);
  const costOnly = {revision: 0, targetCostFen: 1, spendAlertFen: null};
  assert.deepEqual(goals.save(anchor, costOnly), {...costOnly, revision: 1});
  assert.deepEqual(goals.get(otherAnchor), empty);

  const alertOnly = {revision: 0, targetCostFen: null, spendAlertFen: Number.MAX_SAFE_INTEGER};
  assert.deepEqual(goals.save(otherAnchor, alertOnly), {...alertOnly, revision: 1});
  const both = {revision: 1, targetCostFen: Number.MAX_SAFE_INTEGER, spendAlertFen: 20_000};
  assert.deepEqual(goals.save(anchor, both), {...both, revision: 2});
  assert.deepEqual(goals.get(anchor), {...both, revision: 2});
  assert.deepEqual(goals.save(anchor, {...both, revision: 2, spendAlertFen: null}),
    {revision: 3, targetCostFen: Number.MAX_SAFE_INTEGER, spendAlertFen: null});
  assert.deepEqual(goals.save(anchor, {...empty, revision: 3}), {...empty, revision: 4});
  assert.deepEqual(goals.get(anchor), {...empty, revision: 4});
  assert.deepEqual(goals.get(otherAnchor), {...alertOnly, revision: 1});
});

test('旧选户库自动初始化，重开后保留选户、金额和清空后的版本', t => {
  const {open, close} = fixture(t);
  const legacy = open();
  legacy.exec('CREATE TABLE selection (id INTEGER PRIMARY KEY CHECK(id=1), company TEXT NOT NULL, accountId TEXT NOT NULL) STRICT');
  const account = {company: 'orgalpha', accountId: '123456789123456789'};
  legacy.prepare('INSERT INTO selection VALUES (1, ?, ?)').run(account.company, account.accountId);
  close(legacy);

  const db = open();
  const goals = createAnchorGoals(db);
  assert.deepEqual(goals.get(anchor), empty);
  const amount = {revision: 0, targetCostFen: 1_500, spendAlertFen: 75_000};
  goals.save(anchor, amount);
  goals.save(otherAnchor, amount);
  const clear = {...empty, revision: 1};
  goals.save(anchor, clear);
  close(db);

  const reopened = open();
  const afterRestart = createAnchorGoals(reopened);
  assert.deepEqual(afterRestart.get(otherAnchor), {...amount, revision: 1});
  assert.deepEqual(afterRestart.get(anchor), {...empty, revision: 2});
  assert.deepEqual(afterRestart.save(anchor, clear), {...empty, revision: 2});
  assert.throws(() => afterRestart.save(anchor, amount), {status: 409});
  assert.deepEqual({...reopened.prepare('SELECT company, accountId FROM selection WHERE id=1').get()}, account);
});

test('拒绝无效 ID、版本和分单位金额，保留已保存的目标', t => {
  const {open} = fixture(t);
  const goals = createAnchorGoals(open());
  const input = {revision: 0, targetCostFen: 1_200, spendAlertFen: 20_000};
  const saved = goals.save(anchor, input);
  for (const id of [undefined, null, 123, '', ' ', ` ${anchor}`, 'anchor\u0000', '\uD800']) {
    assert.throws(() => goals.get(id), {status: 400});
    assert.throws(() => goals.save(id, {...input, revision: 1}), {status: 400});
  }
  for (const payload of [undefined, null, [], '', 1, {}]) {
    assert.throws(() => goals.save(anchor, payload), {status: 400});
  }
  for (const revision of [undefined, null, -1, 1.5, '1', Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => goals.save(anchor, {...saved, revision}), {status: 400});
  }
  for (const field of ['targetCostFen', 'spendAlertFen']) {
    for (const amount of [undefined, 0, -1, 0.5, '1', true, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => goals.save(anchor, {...saved, [field]: amount}), {status: 400});
    }
  }
  assert.deepEqual(goals.get(anchor), saved);
  assert.deepEqual(goals.get(otherAnchor), empty);
});

async function concurrentSaves(filename, values) {
  const moduleUrl = new URL('../src/simple/anchor-goals.mjs', import.meta.url).href;
  const workers = [];
  try {
    for (const amounts of values) {
      workers.push(new Worker(`
        const {DatabaseSync} = require('node:sqlite');
        const {parentPort, workerData} = require('node:worker_threads');
        import(workerData.moduleUrl).then(({createAnchorGoals}) => {
          const db = new DatabaseSync(workerData.filename, {timeout: 3000});
          const goals = createAnchorGoals(db);
          const revision = goals.get(workerData.anchor).revision;
          parentPort.once('message', () => {
            let result;
            try {
              result = {saved: goals.save(workerData.anchor, {revision, ...workerData.amounts})};
            } catch (error) {
              if (error.status !== 409) throw error;
              result = {status: error.status};
            } finally {
              db.close();
            }
            parentPort.postMessage(result);
          });
          parentPort.postMessage(revision);
        });
      `, {eval: true, workerData: {filename, moduleUrl, anchor, amounts}}));
    }
    const revisions = await Promise.all(workers.map(worker => once(worker, 'message')));
    const received = workers.map(worker => once(worker, 'message'));
    for (const worker of workers) worker.postMessage('save');
    const results = await Promise.all(received);
    return {revisions: revisions.flat(), results: results.flat()};
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}

test('同版本并发提交不同金额只保存一笔，相同金额只增加一次版本', {timeout: 10_000}, async t => {
  const {filename, open} = fixture(t);
  const goals = createAnchorGoals(open());
  const inputs = [{targetCostFen: 300, spendAlertFen: null}, {targetCostFen: null, spendAlertFen: 12_000}];
  const race = await concurrentSaves(filename, inputs);
  assert.deepEqual(race.revisions, [0, 0]);
  const winner = race.results.findIndex(result => result.saved);
  assert.notEqual(winner, -1);
  const winning = {...inputs[winner], revision: 1};
  assert.deepEqual(race.results[winner], {saved: winning});
  assert.deepEqual(race.results[1 - winner], {status: 409});
  assert.deepEqual(goals.get(anchor), winning);
  assert.deepEqual(goals.save(anchor, winning), winning);

  const both = {targetCostFen: 2_000, spendAlertFen: 50_000};
  const replay = await concurrentSaves(filename, [both, both]);
  const saved = {...both, revision: 2};
  assert.deepEqual(replay.revisions, [1, 1]);
  assert.deepEqual(replay.results, [{saved}, {saved}]);
  assert.deepEqual(goals.get(anchor), saved);
  assert.throws(() => goals.save(anchor, {...both, revision: 0}), {status: 409});
  assert.throws(() => goals.save(anchor, {...both, revision: 3}), {status: 409});
});
