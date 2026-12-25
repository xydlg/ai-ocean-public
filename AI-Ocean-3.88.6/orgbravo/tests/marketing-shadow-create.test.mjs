import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { applyShadowAction } from '../src/delivery/shadow.mjs';
import { applyMarketingShadowCreate } from '../src/marketing/shadow-create.mjs';
import { createSession, openStore } from '../src/runtime/store.mjs';
import { requestClose } from '../src/runtime/worker.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const scope = { sessionId: 'mock-show', accountId: '10001' };
const secondScope = { ...scope, accountId: '10002' };
const goal = 'lead:demo-event';
const materialId = '90071992547409931';
const sessionConfig = {
  id: scope.sessionId, roomId: 'mock-room', anchor: '演示主播', mode: 'shadow', timeZone: 'Asia/Shanghai', startedAtMs: 0,
  budgetLimitFen: 11000, accounts: [
    { accountId: scope.accountId, edition: 'legacy' },
    { accountId: secondScope.accountId, edition: 'legacy' },
    { accountId: '10003', edition: 'zhiqing' },
  ],
};
const sample = {
  ...scope, action: 'create', key: 'lead-plan', template: { id: 'lead-template', revision: 1 },
  project: { name: '表单获客项目', optimizationGoal: goal, budgetFen: 5000, bidFen: 350 },
  unit: { name: '获客单元', optimizationGoal: goal, materialIds: [materialId] },
};
const material = { ...scope, action: 'authorize-material', materialId, optimizationGoal: goal, validFromMs: 10, expiresAtMs: 50 };
const revoke = { ...scope, action: 'revoke-material', materialId };
const createUnder = ({ project, ...request }, projectId, changes = {}) => ({ ...request, projectId, ...changes });
const runAt = (db, input, nowMs = 20) => applyMarketingShadowCreate(db, input, { clock: () => nowMs });
const countUnits = db => db.prepare('SELECT count(unit_id) AS total FROM shadow_marketing_creates').get().total;
const countProjects = db => db.prepare('SELECT count(*) AS total FROM shadow_marketing_projects').get().total;
const allocation = db => db.prepare('SELECT allocated_fen FROM shadow_allocations WHERE session_id=?').get(scope.sessionId)?.allocated_fen;

function database(t, path = ':memory:') {
  const db = openStore(path);
  t.after(() => { if (db.isOpen) db.close(); });
  createSession(db, sessionConfig);
  return db;
}

function temporaryPath(t) {
  const dir = mkdtempSync(join(tmpdir(), 'marketing-shadow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'local.sqlite');
}

function invoke(path, message, { command = 'marketing-shadow-create', code = 0 } = {}) {
  const child = spawnSync(process.execPath, [cli, command, path], { encoding: 'utf8', input: JSON.stringify(message), timeout: 15000 });
  assert.ifError(child.error);
  assert.equal(child.status, code, child.stderr);
  return child.stdout ? JSON.parse(child.stdout) : child.stderr;
}

test('CLI 在新进程按原键续办子单元，也能按完整模拟 ID 选择已有父项目', t => {
  const path = temporaryPath(t);
  invoke(path, sessionConfig, { command: 'session' });
  assert.equal(invoke(path, { ...material, validFromMs: 0, expiresAtMs: 4102444800000 }).status, 'material_authorized');
  const failed = invoke(path, { ...sample, simulateUnitFailure: true }, { code: 1 });
  assert.equal(failed.status, 'unit_failed');
  assert.equal(failed.reason, 'simulated_unit_failure');
  assert.equal(failed.unitId, null);
  assert.match(failed.projectId, /^sim-project-/u);

  const completed = invoke(path, sample);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.projectId, failed.projectId);
  assert.match(completed.unitId, /^sim-unit-/u);
  assert.equal(completed.mode, 'shadow');
  assert.equal(completed.edition, 'legacy');
  assert.equal(completed.simulated, true);
  assert.equal(completed.platformVerified, false);
  assert.equal(completed.replayed, false);
  const { name, optimizationGoal, materialIds } = sample.unit;
  assert.deepEqual(invoke(path, { ...sample, unit: { materialIds, optimizationGoal, name } }), { ...completed, replayed: true });
  assert.match(invoke(path, { ...sample, template: { ...sample.template, revision: 2 } }, { code: 1 }), /动作键已绑定/u);

  const sibling = invoke(path, createUnder(sample, completed.projectId, { key: 'sibling' }));
  assert.equal(sibling.projectId, completed.projectId);
  assert.notEqual(sibling.unitId, completed.unitId);
  assert.match(invoke(path, createUnder(sample, '90071992547409931'), { code: 1 }), /完整模拟项目 ID/u);
  const db = database(t, path);
  assert.equal(countProjects(db), 1);
  assert.equal(countUnits(db), 2);
  assert.equal(allocation(db), sample.project.budgetFen);
  assert.equal(db.prepare('SELECT count(*) AS total FROM jobs').get().total, 0);
  assert.deepEqual(invoke(path, { ...scope, edition: 'legacy' }, { command: 'plans' }), []);
});

test('首次创建先阻断缺权、尚未生效、过期和优化目标不符的素材', t => {
  const db = database(t);
  assert.equal(runAt(db, sample).reason, 'material_not_authorized');
  runAt(db, material);
  assert.equal(runAt(db, sample, 9).reason, 'material_not_yet_valid');
  assert.equal(runAt(db, sample, 50).reason, 'material_expired');
  const badUnit = { ...sample.unit, optimizationGoal: 'lead:different-event' };
  assert.throws(() => runAt(db, { ...sample, unit: badUnit }), /动作键已绑定/u);
  assert.equal(runAt(db, { ...sample, key: 'wrong-project-goal', unit: badUnit }).reason, 'project_goal_mismatch');
  assert.equal(runAt(db, { ...sample, key: 'missing-second-asset', unit: { ...sample.unit, materialIds: [materialId, '42'] } }).materialId, '42');
  runAt(db, { ...material, optimizationGoal: badUnit.optimizationGoal });
  assert.equal(runAt(db, sample).reason, 'material_goal_mismatch');
  assert.equal(countProjects(db), 0);
  assert.equal(countUnits(db), 0);
  assert.equal(allocation(db), undefined);
});

test('重开 SQLite 后，续办重新检查素材撤回、过期与收场状态', t => {
  const path = temporaryPath(t);
  let db = database(t, path);
  runAt(db, material);
  const initial = runAt(db, { ...sample, simulateUnitFailure: true }, 49);
  db.close();
  db = database(t, path);

  assert.equal(runAt(db, revoke).changed, true);
  const revoked = runAt(db, sample, 49);
  assert.equal(revoked.reason, 'material_revoked');
  assert.equal(revoked.stage, 'unit');
  assert.equal(revoked.projectId, initial.projectId);
  assert.equal(revoked.unitId, null);
  runAt(db, material);
  const expired = runAt(db, sample, material.expiresAtMs);
  assert.equal(expired.reason, 'material_expired');
  assert.equal(expired.projectId, initial.projectId);
  assert.equal(countUnits(db), 0);

  runAt(db, { ...material, validFromMs: 50, expiresAtMs: 100 });
  const resumed = runAt(db, sample, 50);
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.projectId, initial.projectId);
  assert.equal(allocation(db), sample.project.budgetFen);
  assert.equal(countProjects(db), 1);
  assert.equal(countUnits(db), 1);

  const pending = createUnder(sample, initial.projectId, { key: 'closing', simulateUnitFailure: true });
  assert.equal(runAt(db, pending, 50).status, 'unit_failed');
  requestClose(db, { sessionId: scope.sessionId, key: 'close', requestedAtMs: 55 }, { clock: () => 55 });
  assert.equal(runAt(db, { ...pending, simulateUnitFailure: false }, 56).reason, 'session_stage');
  assert.deepEqual(runAt(db, sample, 100), { ...resumed, replayed: true });
  assert.equal(countUnits(db), 1);
});

test('子单元写入事务回滚时，父项目和检查点已独立提交', t => {
  const path = temporaryPath(t);
  let db = database(t, path);
  runAt(db, material);
  db.exec(`CREATE TRIGGER fail_unit BEFORE UPDATE OF unit_id ON shadow_marketing_creates
    WHEN NEW.unit_id IS NOT NULL BEGIN SELECT RAISE(ABORT,'测试中断子单元写入'); END`);
  assert.throws(() => runAt(db, sample), /测试中断子单元写入/u);
  db.close();

  db = database(t, path);
  const checkpoint = db.prepare('SELECT project_id, unit_id, result FROM shadow_marketing_creates').get();
  assert.match(checkpoint.project_id, /^sim-project-/u);
  assert.equal(checkpoint.unit_id, null);
  assert.equal(JSON.parse(checkpoint.result).status, 'project_ready');
  db.exec('DROP TRIGGER fail_unit');
  const result = runAt(db, sample);
  assert.equal(result.status, 'completed');
  assert.equal(result.projectId, checkpoint.project_id);
  assert.equal(countProjects(db), 1);
  assert.equal(allocation(db), sample.project.budgetFen);
});

test('父子阶段分别读取当前时间，刚到期的素材只留下父项目检查点', t => {
  const db = database(t);
  runAt(db, material);
  const times = [49, 50];
  const result = applyMarketingShadowCreate(db, sample, { clock: () => times.shift() });
  assert.equal(result.stage, 'unit');
  assert.equal(result.reason, 'material_expired');
  assert.match(result.projectId, /^sim-project-/u);
  assert.equal(countUnits(db), 0);
});

test('同场跨户同名对象独立，既有父项目须按场次、户号和优化目标定位', t => {
  const db = database(t);
  runAt(db, material);
  const first = runAt(db, sample);
  assert.equal(first.status, 'completed');
  assert.throws(() => runAt(db, { ...sample, ...secondScope }), /动作键已绑定/u);
  const second = { ...sample, ...secondScope, key: 'same-names-other-account' };
  assert.equal(runAt(db, second).reason, 'material_not_authorized');
  runAt(db, { ...material, ...secondScope });
  const sameNames = runAt(db, second);
  assert.equal(sameNames.status, 'completed');
  assert.notEqual(first.projectId, sameNames.projectId);
  assert.notEqual(first.unitId, sameNames.unitId);
  const foreign = createUnder(second, first.projectId, { key: 'foreign-parent' });
  assert.equal(runAt(db, foreign).reason, 'project_not_in_scope');
  const incompatible = createUnder(sample, first.projectId, {
    key: 'existing-with-wrong-goal', unit: { ...sample.unit, optimizationGoal: 'lead:different-event' },
  });
  assert.equal(runAt(db, incompatible).reason, 'project_goal_mismatch');

  const otherShow = { sessionId: 'other-show' };
  createSession(db, { ...sessionConfig, id: otherShow.sessionId });
  runAt(db, { ...material, ...otherShow });
  assert.equal(runAt(db, createUnder(sample, first.projectId, { ...otherShow, key: 'foreign-show-parent' })).reason, 'project_not_in_scope');
  assert.equal(runAt(db, { ...sample, ...otherShow }).status, 'completed');
});

test('仅本场标准版 shadow 绑定可操作，预算沿用既有影子计划的场次额度', t => {
  const path = temporaryPath(t);
  const db = database(t, path);
  const readonly = { sessionId: 'readonly-show' };
  createSession(db, { ...sessionConfig, id: readonly.sessionId, mode: 'readonly' });
  assert.match(invoke(path, { ...sample, ...readonly }, { code: 1 }), /模拟场次/u);
  assert.match(invoke(path, { ...sample, accountId: '10003' }, { code: 1 }), /不匹配/u);
  assert.match(invoke(path, { ...sample, edition: 'zhiqing' }, { code: 1 }), /legacy/u);
  assert.equal(db.prepare("SELECT count(*) AS total FROM sqlite_schema WHERE name GLOB 'shadow_marketing_*'").get().total, 0);
  assert.throws(() => runAt(db, { ...sample, submit: true }), /支持字段/u);
  const existing = applyShadowAction(db, {
    ...scope, edition: 'legacy', key: 'existing-flat-plan', action: 'create', planKey: 'old-plan',
    template: { id: 'old-template', revision: 1, name: '旧影子计划' }, budgetFen: 6500, bidFen: 300,
  });
  assert.equal(existing.outcome, 'simulated');
  runAt(db, material);
  assert.equal(runAt(db, sample).reason, 'session_budget');
  assert.equal(allocation(db), 6500);
  assert.equal(countProjects(db), 0);
});

test('并发重放同一意图时，两次调用只落一个父项目和一个子单元', async t => {
  const path = temporaryPath(t);
  const db = database(t, path);
  runAt(db, { ...material, validFromMs: 0, expiresAtMs: 4102444800000 });
  const run = promisify(execFile);
  const launch = () => {
    const pending = run(process.execPath, [cli, 'marketing-shadow-create', path], { timeout: 15000 });
    pending.child.stdin.end(JSON.stringify(sample));
    return pending;
  };
  const [left, right] = (await Promise.all([launch(), launch()])).map(({ stdout }) => JSON.parse(stdout));
  assert.equal(left.status, 'completed');
  assert.equal(right.status, 'completed');
  assert.equal(left.projectId, right.projectId);
  assert.equal(left.unitId, right.unitId);
  assert.notEqual(left.replayed, right.replayed);
  assert.equal(countProjects(db), 1);
  assert.equal(countUnits(db), 1);
  assert.equal(allocation(db), sample.project.budgetFen);
});
