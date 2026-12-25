import { createHash } from 'node:crypto';
import { transaction } from '../runtime/transaction.mjs';

// 所有 ID 均为本地业务标识。模拟计划不会获得平台 ID。
export const shadowSchema = `
  CREATE TABLE IF NOT EXISTS shadow_templates (
    session_id TEXT NOT NULL REFERENCES sessions(id), account_id TEXT NOT NULL, edition TEXT NOT NULL,
    template_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK (revision > 0), content TEXT NOT NULL,
    PRIMARY KEY (session_id, account_id, edition, template_id, revision),
    FOREIGN KEY (session_id, account_id, edition) REFERENCES session_accounts(session_id, account_id, edition)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS shadow_plans (
    session_id TEXT NOT NULL, account_id TEXT NOT NULL, edition TEXT NOT NULL, plan_key TEXT NOT NULL,
    template_id TEXT NOT NULL, revision INTEGER NOT NULL,
    budget_fen INTEGER NOT NULL CHECK (budget_fen BETWEEN 1 AND 9007199254740991),
    bid_fen INTEGER NOT NULL CHECK (bid_fen BETWEEN 1 AND 9007199254740991),
    enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
    activation_generation INTEGER NOT NULL DEFAULT 0 CHECK (activation_generation BETWEEN 0 AND 9007199254740991),
    enabled_at_ms INTEGER CHECK (enabled_at_ms BETWEEN 0 AND 9007199254740991),
    CHECK ((activation_generation=0 AND enabled=0 AND enabled_at_ms IS NULL)
      OR (activation_generation>0 AND enabled_at_ms IS NOT NULL)),
    PRIMARY KEY (session_id, account_id, edition, plan_key),
    FOREIGN KEY (session_id, account_id, edition, template_id, revision)
      REFERENCES shadow_templates(session_id, account_id, edition, template_id, revision)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS shadow_open_idx
    ON shadow_plans (session_id, account_id, edition, plan_key) WHERE enabled = 1;
  CREATE TABLE IF NOT EXISTS shadow_allocations (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id), allocated_fen INTEGER NOT NULL
      CHECK (allocated_fen BETWEEN 0 AND 9007199254740991)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS shadow_receipts (
    session_id TEXT NOT NULL, action_key TEXT NOT NULL, account_id TEXT NOT NULL, edition TEXT NOT NULL,
    plan_key TEXT NOT NULL, recorded_at_ms INTEGER NOT NULL, fingerprint TEXT NOT NULL,
    request TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY (session_id, action_key),
    FOREIGN KEY (session_id, account_id, edition) REFERENCES session_accounts(session_id, account_id, edition)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS shadow_receipts_by_time ON shadow_receipts(session_id, recorded_at_ms, action_key);
`;

const planSelect = `
  SELECT p.plan_key, p.budget_fen, p.bid_fen, p.enabled, t.content
  FROM shadow_plans p JOIN shadow_templates t
    USING (session_id, account_id, edition, template_id, revision)
  WHERE p.session_id=? AND p.account_id=? AND p.edition=?`;

function textId(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || value !== value.trim()) {
    throw new TypeError(label + '须为非空标识，最长 256 字符');
  }
  return value;
}

function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(label + '须为正安全整数');
  return value;
}

function accountScope(input) {
  const sessionId = textId(input.sessionId, '场次');
  if (!/^\d{1,64}$/u.test(typeof input.accountId === 'string' ? input.accountId : '')) throw new TypeError('户号须为完整数字字符串');
  if (!['legacy', 'zhiqing'].includes(input.edition)) throw new TypeError('投放版本不明确');
  return [sessionId, input.accountId, input.edition];
}

function templateRecord(template) {
  if (!template || Array.isArray(template) || typeof template !== 'object') throw new TypeError('缺少建投模板');
  const { id, revision, name, materialIds = [] } = template;
  if (Object.keys(template).some(k => !['id','revision','name','materialIds'].includes(k))) throw new TypeError('模拟模板含未支持的字段');
  textId(id, '模板标识');
  positiveInteger(revision, '模板修订');
  textId(name, '模板名称');
  if (!Array.isArray(materialIds) || materialIds.length > 1000 ||
      materialIds.some(v => typeof v !== 'string' || !/^\d{1,64}$/u.test(v)) ||
      new Set(materialIds).size !== materialIds.length) throw new TypeError('模板素材须为去重的完整数字 ID');
  return { id, revision, name, materialIds: [...materialIds] };
}

function normalizeAction(input) {
  const [sessionId, accountId, edition] = accountScope(input);
  const action = input.action;
  const common = { sessionId, accountId, edition, key:textId(input.key,'动作键'), action, planKey:textId(input.planKey,'模拟计划键') };
  const argumentKeys = action === 'create' ? ['template','budgetFen','bidFen'] : ['expected','value'];
  if (Object.keys(input).some(k => !Object.hasOwn(common,k) && !argumentKeys.includes(k))) throw new TypeError('模拟动作含未支持的字段');
  if (action === 'create') return { ...common, template:templateRecord(input.template),
    budgetFen:positiveInteger(input.budgetFen,'预算（分）'), bidFen:positiveInteger(input.bidFen,'出价（分）') };
  if (!['set_enabled','set_budget','set_bid'].includes(action)) throw new TypeError('不支持的模拟操作');
  if (action === 'set_enabled') {
    if (typeof input.expected !== 'boolean' || typeof input.value !== 'boolean') throw new TypeError('开关值须为布尔值');
  } else {
    positiveInteger(input.expected,'预期金额（分）');
    positiveInteger(input.value,'目标金额（分）');
  }
  return { ...common, expected:input.expected, value:input.value };
}

function sessionForAccount(db, scope) {
  const session = db.prepare(`SELECT s.mode, s.status, s.budget_limit_fen
    FROM sessions s JOIN session_accounts a ON s.id=a.session_id
    WHERE s.id=? AND a.account_id=? AND a.edition=?`).get(...scope);
  if (!session) throw new Error('场次、户号与版本不匹配');
  if (session.mode !== 'shadow') throw new Error('仅模拟场次可调用影子执行器');
  return session;
}

function presentPlan(row) {
  return { planKey:row.plan_key, template:JSON.parse(row.content), budgetFen:row.budget_fen,
    bidFen:row.bid_fen, enabled:row.enabled === 1 };
}

function allowed(status, cmd) {
  return status === 'running' || (status === 'preparing' && cmd.action === 'create') ||
    (status === 'closing' && cmd.action === 'set_enabled' && cmd.value === false);
}

// 关闭的计划保留原分配。只按本次差额计入场次总量，多个账户共用一行额度。
function reserveBudget(db, sessionId, cap, delta) {
  if (delta === 0) return true;
  const allocated = db.prepare('SELECT allocated_fen FROM shadow_allocations WHERE session_id=?').get(sessionId)?.allocated_fen ?? 0;
  if (delta > 0 && (!Number.isSafeInteger(cap) || delta > cap - allocated)) return false;
  db.prepare(`INSERT INTO shadow_allocations(session_id,allocated_fen) VALUES (?,?)
    ON CONFLICT(session_id) DO UPDATE SET allocated_fen=excluded.allocated_fen`).run(sessionId, allocated + delta);
  return true;
}

const fields = {
  set_enabled: ['enabled','enabled'], set_budget: ['budgetFen','budget_fen'], set_bid: ['bidFen','bid_fen'],
};

function execute(db, scope, session, cmd, nowMs) {
  const row = db.prepare(planSelect + ' AND p.plan_key=?').get(...scope, cmd.planKey);
  const before = row ? presentPlan(row) : null;
  const result = (outcome, reason, after = before) => ({
    action:cmd.action, planKey:cmd.planKey, outcome, reason, before, after,
  });
  if (!allowed(session.status,cmd)) return result('blocked','session_stage');

  if (cmd.action === 'create') {
    if (before) return result('conflict','plan_exists');
    const {template, budgetFen, bidFen} = cmd;
    const identity = [...scope, template.id, template.revision];
    const content = JSON.stringify(template);
    const saved = db.prepare(`SELECT content FROM shadow_templates
      WHERE session_id=? AND account_id=? AND edition=? AND template_id=? AND revision=?`).get(...identity);
    if (saved && saved.content !== content) return result('conflict','template_revision_changed');
    if (!reserveBudget(db, cmd.sessionId, session.budget_limit_fen, budgetFen)) return result('blocked','session_budget');
    if (!saved) db.prepare('INSERT INTO shadow_templates VALUES (?,?,?,?,?,?)').run(...identity, content);
    db.prepare(`INSERT INTO shadow_plans
      (session_id,account_id,edition,plan_key,template_id,revision,budget_fen,bid_fen,enabled)
      VALUES (?,?,?,?,?,?,?,?,0)`).run(...scope, cmd.planKey, template.id, template.revision, budgetFen, bidFen);
    return result('simulated','created', {planKey:cmd.planKey,template,budgetFen,bidFen,enabled:false});
  }

  if (!before) return result('conflict','unknown_local_plan');
  const [property,column] = fields[cmd.action];
  if (before[property] !== cmd.expected) return result('conflict','expected_value_changed');
  if (cmd.value === cmd.expected) return result('unchanged','already_target');
  if (cmd.action === 'set_budget' && !reserveBudget(db, cmd.sessionId, session.budget_limit_fen, cmd.value-cmd.expected)) {
    return result('blocked','session_budget');
  }
  const target = 'WHERE session_id=? AND account_id=? AND edition=? AND plan_key=?';
  if (cmd.action === 'set_enabled' && cmd.value) {
    db.prepare(`UPDATE shadow_plans SET enabled=1, activation_generation=activation_generation+1,
      enabled_at_ms=? ${target}`).run(nowMs, ...scope, cmd.planKey);
  } else {
    // column 只取自固定的字段映射。停用保留上次启用代数与时间供回看。
    db.prepare(`UPDATE shadow_plans SET ${column}=? ${target}`).run(Number(cmd.value), ...scope, cmd.planKey);
  }
  return result('simulated','changed', {...before, [property]:cmd.value});
}

/** 一次本地模拟动作与收据原子提交。若调用方已开事务，保存点随其一并提交或回滚。 */
export function applyShadowAction(db, input, {nowMs = Date.now()} = {}) {
  const cmd = normalizeAction(input);
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new TypeError('收据时刻须为 UTC 整数毫秒');
  const scope = [cmd.sessionId, cmd.accountId, cmd.edition];
  const request = JSON.stringify(cmd);
  const fingerprint = createHash('sha256').update(request).digest('hex');
  return transaction(db, () => {
    const session = sessionForAccount(db, scope);
    const receipt = db.prepare('SELECT fingerprint,result FROM shadow_receipts WHERE session_id=? AND action_key=?').get(cmd.sessionId, cmd.key);
    if (receipt) {
      if (receipt.fingerprint !== fingerprint) throw new Error('同一场次动作键已绑定其他输入');
      return {...JSON.parse(receipt.result), replayed:true};
    }
    const outcome = execute(db, scope, session, cmd, nowMs);
    db.prepare(`INSERT INTO shadow_receipts(session_id,action_key,account_id,edition,plan_key,recorded_at_ms,fingerprint,request,result)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(cmd.sessionId, cmd.key, cmd.accountId, cmd.edition, cmd.planKey,
        nowMs, fingerprint, request, JSON.stringify(outcome));
    return {...outcome, replayed:false};
  });
}

function pageSize(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new TypeError('查询上限须在 1 至 500 之间');
  return limit;
}

export function listShadowPlans(db, {sessionId, accountId, edition, afterKey = '', limit = 100}) {
  const scope = accountScope({sessionId,accountId,edition});
  sessionForAccount(db,scope);
  if (typeof afterKey !== 'string') throw new TypeError('分页游标须为文本');
  return db.prepare(planSelect+' AND p.plan_key>? ORDER BY p.plan_key LIMIT ?')
    .all(...scope, afterKey, pageSize(limit)).map(presentPlan);
}

export function listOpenShadowPlans(db, {sessionId, limit = 50}) {
  return db.prepare(`SELECT account_id AS accountId, edition, plan_key AS planKey FROM shadow_plans
    WHERE session_id=? AND enabled=1 ORDER BY account_id, edition, plan_key LIMIT ?`)
    .all(textId(sessionId,'场次'), pageSize(limit)).map(row => ({...row}));
}

export { accountScope, reserveBudget, sessionForAccount };
