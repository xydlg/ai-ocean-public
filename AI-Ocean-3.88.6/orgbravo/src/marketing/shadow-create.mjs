import { randomUUID } from 'node:crypto';
import { accountScope, reserveBudget, sessionForAccount } from '../delivery/shadow.mjs';
import { transaction } from '../runtime/transaction.mjs';

const edition = 'legacy';
const scopeFields = ['action', 'sessionId', 'accountId', 'edition'];
// 带 unit_id 的完成收据同时保存子单元的固定配置，父项目可被后续意图按 ID 引用。
const schema = `
  CREATE TABLE IF NOT EXISTS shadow_marketing_materials (
    session_id TEXT NOT NULL, account_id TEXT NOT NULL, edition TEXT NOT NULL CHECK(edition='legacy'),
    material_id TEXT NOT NULL, optimization_goal TEXT NOT NULL,
    valid_from_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL CHECK(expires_at_ms > valid_from_ms),
    revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1)),
    PRIMARY KEY (session_id,account_id,edition,material_id),
    FOREIGN KEY (session_id,account_id,edition) REFERENCES session_accounts(session_id,account_id,edition)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS shadow_marketing_projects (
    session_id TEXT NOT NULL, account_id TEXT NOT NULL, edition TEXT NOT NULL CHECK(edition='legacy'),
    project_id TEXT NOT NULL, name TEXT NOT NULL, optimization_goal TEXT NOT NULL,
    budget_fen INTEGER NOT NULL CHECK(budget_fen > 0), bid_fen INTEGER NOT NULL CHECK(bid_fen > 0),
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY (session_id,account_id,edition,project_id),
    FOREIGN KEY (session_id,account_id,edition) REFERENCES session_accounts(session_id,account_id,edition)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS shadow_marketing_creates (
    session_id TEXT NOT NULL, account_id TEXT NOT NULL, edition TEXT NOT NULL CHECK(edition='legacy'),
    intent_key TEXT NOT NULL, request TEXT NOT NULL CHECK(json_valid(request)),
    project_id TEXT, unit_id TEXT UNIQUE, result TEXT NOT NULL CHECK(json_valid(result)), recorded_at_ms INTEGER NOT NULL,
    CHECK(unit_id IS NULL OR project_id IS NOT NULL),
    PRIMARY KEY (session_id,intent_key),
    FOREIGN KEY (session_id,account_id,edition) REFERENCES session_accounts(session_id,account_id,edition),
    FOREIGN KEY (session_id,account_id,edition,project_id)
      REFERENCES shadow_marketing_projects(session_id,account_id,edition,project_id)
  ) STRICT;
`;

function requireValue(condition, message) {
  if (!condition) throw new TypeError(message);
}

function exact(input, keys, label) {
  requireValue(input && typeof input === 'object' && !Array.isArray(input) &&
    Object.keys(input).every(key => keys.includes(key)), `${label}须为仅含支持字段的 JSON 对象`);
}

function text(value, label) {
  requireValue(typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    value === value.trim() && !value.includes('\0'), `${label}须为非空文本，最长 256 字符`);
  return value;
}

function integer(value, minimum, label) {
  requireValue(Number.isSafeInteger(value) && value >= minimum, `${label}须为不小于 ${minimum} 的安全整数`);
  return value;
}

const isMaterialId = value => typeof value === 'string' && /^\d{1,64}$/u.test(value);
const isProjectId = value => typeof value === 'string' && /^sim-project-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value);
const canCreate = status => status === 'preparing' || status === 'running';

function localScope(input) {
  requireValue(input && typeof input === 'object' && !Array.isArray(input), '标准版模拟需要 JSON 对象');
  requireValue(input.edition === undefined || input.edition === edition, '标准版模拟仅适用于 legacy 账户绑定');
  return accountScope({ sessionId: text(input.sessionId, '场次'), accountId: input.accountId, edition });
}

export function checkMarketingShadowScope(db, input) {
  sessionForAccount(db, localScope(input));
}

function localResult([sessionId, accountId, edition], result) {
  return { mode: 'shadow', simulated: true, platformVerified: false, sessionId, accountId, edition, ...result };
}

function updateMaterial(db, scope, input) {
  const grant = input.action === 'authorize-material';
  exact(input, [...scopeFields, 'materialId', ...(grant ? ['optimizationGoal', 'validFromMs', 'expiresAtMs'] : [])], '素材授权');
  const { materialId, optimizationGoal, validFromMs, expiresAtMs } = input;
  requireValue(isMaterialId(materialId), '素材 ID 须为完整数字字符串');
  if (grant) {
    text(optimizationGoal, '优化目标');
    integer(validFromMs, 0, '使用期起点（毫秒）');
    integer(expiresAtMs, 1, '使用期终点（毫秒）');
    requireValue(expiresAtMs > validFromMs, '素材使用期终点须晚于起点');
  }
  return transaction(db, () => {
    const session = sessionForAccount(db, scope);
    if (grant && !canCreate(session.status)) return localResult(scope, { status: 'blocked', reason: 'session_stage' });
    db.exec(schema);
    if (grant) {
      db.prepare(`INSERT INTO shadow_marketing_materials
        (session_id,account_id,edition,material_id,optimization_goal,valid_from_ms,expires_at_ms) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(session_id,account_id,edition,material_id) DO UPDATE SET optimization_goal=excluded.optimization_goal,
          valid_from_ms=excluded.valid_from_ms, expires_at_ms=excluded.expires_at_ms, revoked=0`)
        .run(...scope, materialId, optimizationGoal, validFromMs, expiresAtMs);
      return localResult(scope, { status: 'material_authorized', materialId });
    }
    const { changes } = db.prepare(`UPDATE shadow_marketing_materials SET revoked=1
      WHERE session_id=? AND account_id=? AND edition=? AND material_id=? AND revoked=0`).run(...scope, materialId);
    return localResult(scope, { status: 'material_revoked', materialId, changed: changes > 0 });
  });
}

function normalizeCreate(input) {
  exact(input, [...scopeFields, 'key', 'template', 'project', 'projectId', 'unit', 'simulateUnitFailure'], '创建意图');
  const { template, project, projectId = null, unit, simulateUnitFailure = false } = input;
  const key = text(input.key, '动作键');
  requireValue(Object.hasOwn(input, 'project') !== Object.hasOwn(input, 'projectId'), '须指定新父项目配置或已有模拟父项目 ID');
  requireValue(typeof simulateUnitFailure === 'boolean', 'simulateUnitFailure 须为布尔值');
  exact(template, ['id', 'revision'], '模板版本');
  exact(unit, ['name', 'optimizationGoal', 'materialIds'], '子单元');
  const { materialIds } = unit;
  requireValue(Array.isArray(materialIds) && materialIds.length > 0 && materialIds.length <= 1000 &&
    Array.from(materialIds).every(isMaterialId) && new Set(materialIds).size === materialIds.length,
    '子单元需要 1 至 1000 个不重复的完整素材 ID');
  let projectSpec = null;
  if (Object.hasOwn(input, 'project')) {
    exact(project, ['name', 'optimizationGoal', 'budgetFen', 'bidFen'], '父项目');
    projectSpec = {
      name: text(project.name, '父项目名称'),
      optimizationGoal: text(project.optimizationGoal, '父项目优化目标'),
      budgetFen: integer(project.budgetFen, 1, '父项目预算（分）'),
      bidFen: integer(project.bidFen, 1, '父项目出价（分）'),
    };
  } else {
    requireValue(isProjectId(projectId), '已有父项目须用完整模拟项目 ID');
  }
  const intent = {
    accountId: input.accountId,
    template: { id: text(template.id, '模板 ID'), revision: integer(template.revision, 1, '模板修订') },
    project: projectSpec, projectId,
    unit: {
      name: text(unit.name, '子单元名称'),
      optimizationGoal: text(unit.optimizationGoal, '子单元优化目标'),
      materialIds: [...materialIds],
    },
  };
  return { key, intent, request: JSON.stringify(intent), simulateUnitFailure };
}

function readReceipt(db, [sessionId], cmd) {
  const row = db.prepare('SELECT * FROM shadow_marketing_creates WHERE session_id=? AND intent_key=?').get(sessionId, cmd.key);
  if (row && row.request !== cmd.request) throw new Error('同一场次动作键已绑定其他创建意图');
  return row;
}

function presentReceipt(scope, row, replayed = false) {
  return localResult(scope, {
    key: row.intent_key, projectId: row.project_id, unitId: row.unit_id, recordedAtMs: row.recorded_at_ms,
    ...JSON.parse(row.result), replayed,
  });
}

function saveReceipt(db, scope, cmd, { projectId = null, unitId = null, ...result }, nowMs) {
  const row = db.prepare(`INSERT INTO shadow_marketing_creates
    (session_id,account_id,edition,intent_key,request,project_id,unit_id,result,recorded_at_ms) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(session_id,intent_key) DO UPDATE SET project_id=excluded.project_id, unit_id=excluded.unit_id,
      result=excluded.result, recorded_at_ms=excluded.recorded_at_ms RETURNING intent_key,project_id,unit_id,result,recorded_at_ms`)
    .get(...scope, cmd.key, cmd.request, projectId, unitId, JSON.stringify(result), nowMs);
  return presentReceipt(scope, row);
}

function checkUnit(db, scope, unit, project, nowMs) {
  if (!project) return { reason: 'project_not_in_scope' };
  if (unit.optimizationGoal !== project.optimizationGoal) return { reason: 'project_goal_mismatch' };
  const findMaterial = db.prepare(`SELECT optimization_goal,valid_from_ms,expires_at_ms,revoked FROM shadow_marketing_materials
    WHERE session_id=? AND account_id=? AND edition=? AND material_id=?`);
  for (const materialId of unit.materialIds) {
    const material = findMaterial.get(...scope, materialId);
    if (!material) return { materialId, reason: 'material_not_authorized' };
    if (material.revoked) return { materialId, reason: 'material_revoked' };
    if (nowMs < material.valid_from_ms) return { materialId, reason: 'material_not_yet_valid' };
    if (nowMs >= material.expires_at_ms) return { materialId, reason: 'material_expired' };
    if (material.optimization_goal !== unit.optimizationGoal) return { materialId, reason: 'material_goal_mismatch' };
  }
  return null;
}

function readProject(db, scope, id) {
  return db.prepare(`SELECT optimization_goal AS optimizationGoal FROM shadow_marketing_projects
    WHERE session_id=? AND account_id=? AND edition=? AND project_id=?`).get(...scope, id);
}

function prepareProject(db, scope, cmd, clock) {
  return transaction(db, () => {
    const session = sessionForAccount(db, scope);
    db.exec(schema);
    const saved = readReceipt(db, scope, cmd);
    if (saved?.unit_id) return presentReceipt(scope, saved, true);
    if (saved?.project_id) return null;

    const nowMs = integer(clock(), 0, '模拟时刻（毫秒）');
    const { project, unit } = cmd.intent;
    let { projectId } = cmd.intent;
    const blocked = !canCreate(session.status) ? { reason: 'session_stage' }
      : checkUnit(db, scope, unit, project ?? readProject(db, scope, projectId), nowMs);
    if (blocked) return saveReceipt(db, scope, cmd, { status: 'blocked', stage: 'preflight', ...blocked }, nowMs);

    if (!projectId) {
      if (!reserveBudget(db, scope[0], session.budget_limit_fen, project.budgetFen)) {
        return saveReceipt(db, scope, cmd, { status: 'blocked', stage: 'project', reason: 'session_budget' }, nowMs);
      }
      projectId = 'sim-project-' + randomUUID();
      db.prepare(`INSERT INTO shadow_marketing_projects
        (session_id,account_id,edition,project_id,name,optimization_goal,budget_fen,bid_fen,created_at_ms) VALUES (?,?,?,?,?,?,?,?,?)`)
        .run(...scope, projectId, project.name, project.optimizationGoal, project.budgetFen, project.bidFen, nowMs);
    }
    saveReceipt(db, scope, cmd, { status: 'project_ready', projectId }, nowMs);
    return null;
  });
}

function finishUnit(db, scope, cmd, clock) {
  return transaction(db, () => {
    const session = sessionForAccount(db, scope);
    const saved = readReceipt(db, scope, cmd);
    if (saved.unit_id) return presentReceipt(scope, saved, true);

    const nowMs = integer(clock(), 0, '模拟时刻（毫秒）');
    const projectId = saved.project_id;
    const blocked = !canCreate(session.status) ? { reason: 'session_stage' }
      : checkUnit(db, scope, cmd.intent.unit, readProject(db, scope, projectId), nowMs);
    if (blocked) return saveReceipt(db, scope, cmd, { status: 'blocked', projectId, stage: 'unit', ...blocked }, nowMs);
    if (cmd.simulateUnitFailure) {
      return saveReceipt(db, scope, cmd, { status: 'unit_failed', projectId, stage: 'unit', reason: 'simulated_unit_failure' }, nowMs);
    }
    const unitId = 'sim-unit-' + randomUUID();
    return saveReceipt(db, scope, cmd, { status: 'completed', projectId, unitId }, nowMs);
  });
}

export function applyMarketingShadowCreate(db, input, { clock = Date.now } = {}) {
  const scope = localScope(input);
  if (input.action === 'authorize-material' || input.action === 'revoke-material') return updateMaterial(db, scope, input);
  requireValue(input.action === 'create', '支持的模拟操作为 create、authorize-material、revoke-material');
  const cmd = normalizeCreate(input);
  if (db.isTransaction) throw new Error('父项目检查点需要独立提交，请从事务外调用');
  // 先提交父项目和原键，子阶段在新的写事务中重核授权并按同一检查点继续。
  return prepareProject(db, scope, cmd, clock) ?? finishUnit(db, scope, cmd, clock);
}
