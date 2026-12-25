import {transaction} from '../runtime/store.mjs';
import {getPlan} from './plans.mjs';

function count(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(label + '须为非负安全整数');
  return value;
}

// Keep the historical targeting-task column and its revisions intact. Old databases
// imported after initialization remain readable through the same fallback query.
export function migrateLiveUnitInventory(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS plan_unit_inventory (
    plan_id TEXT NOT NULL REFERENCES delivery_plans(id), account_id TEXT NOT NULL,
    edition TEXT NOT NULL CHECK(edition IN ('legacy','zhiqing')),
    base_count INTEGER NOT NULL CHECK(base_count >= 0), premium_material_count INTEGER,
    revision INTEGER NOT NULL CHECK(revision > 0), PRIMARY KEY(plan_id, account_id, edition),
    CHECK(premium_material_count IS NULL OR (edition='zhiqing' AND premium_material_count >= 0
      AND (base_count > 0 OR premium_material_count=0)))
  ) STRICT`);
}

function asRecord(row, historicalTasks=row.premium_count) {
  const {account_id:accountId, edition, revision, base_count:base} = row;
  if (edition === 'legacy') return {accountId, edition, revision, unitCount:base};
  // Manual records contain a project census and, optionally, premium materials.
  // Only an empty census proves the current number of child targeting tasks.
  const targetTaskCount = base === 0 ? 0 : null;
  return {accountId, edition, revision, projectCount:base, premiumMaterialCount:row.premium_material_count ?? null,
    targetTaskCount, unitCount:targetTaskCount === null ? null : base + targetTaskCount,
    ...(historicalTasks != null && {historicalTargetTaskCount:historicalTasks})};
}

export function listUnitCountsForPlans(db, planIds) {
  const byPlan = new Map(planIds.map(id => [id, []]));
  if (!byPlan.size) return byPlan;
  const rows = db.prepare(`WITH plans AS (SELECT value FROM json_each(?))
    SELECT n.plan_id, n.account_id, n.edition, n.base_count, n.premium_material_count, n.revision, h.premium_count
      FROM plan_unit_inventory n LEFT JOIN plan_unit_counts h USING(plan_id,account_id,edition) WHERE n.plan_id IN plans
    UNION ALL
    SELECT h.plan_id, h.account_id, h.edition, h.base_count, NULL, h.revision, h.premium_count
      FROM plan_unit_counts h WHERE h.plan_id IN plans AND NOT EXISTS (
        SELECT 1 FROM plan_unit_inventory n WHERE (n.plan_id,n.account_id,n.edition)=(h.plan_id,h.account_id,h.edition)
      ) ORDER BY plan_id, account_id, edition DESC`).all(JSON.stringify(planIds));
  for (const row of rows) byPlan.get(row.plan_id).push(asRecord(row));
  return byPlan;
}

export function listUnitCounts(db, planId) {
  const id = planId.toLowerCase();
  return listUnitCountsForPlans(db, [id]).get(id);
}

export function saveUnitCounts(db, planId, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('投放单元盘点格式无效');
  const {accountId, edition, revision = 0} = data;
  if (typeof accountId !== 'string' || !/^\d{1,64}$/u.test(accountId)) throw new Error('投放户号格式无效');
  count(revision, '盘点版本');
  let base, premium = null;
  if (edition === 'legacy') {
    base = count(data.unitCount, '标准版单元数');
  } else if (edition === 'zhiqing') {
    base = count(data.projectCount, '智擎版项目数');
    if (Object.hasOwn(data,'premiumCount')) throw new Error('请刷新盘点表，核实项目内的溢价素材数');
    if (data.targetTaskCount != null && !(base === 0 && data.targetTaskCount === 0)) {
      throw new Error('定向溢价任务数由浏览器盘点，本表只保存项目数和溢价素材数');
    }
    premium = data.premiumMaterialCount === null ? null : count(data.premiumMaterialCount, '溢价素材数');
    if (base === 0 && premium > 0) throw new Error('没有项目的账户不能包含溢价素材');
  } else throw new Error('请选择标准版或智擎版');

  return transaction(db, () => {
    const plan = getPlan(db, planId);
    if (!plan) throw Object.assign(new Error('直播场次不存在'), {status:404});
    if (!plan.accountIds.includes(accountId)) throw new Error('投放户未关联到本场直播');
    const existing = db.prepare('SELECT * FROM plan_unit_inventory WHERE plan_id=? AND account_id=? AND edition=?')
      .get(plan.id, accountId, edition);
    const history = db.prepare('SELECT * FROM plan_unit_counts WHERE plan_id=? AND account_id=? AND edition=?')
      .get(plan.id, accountId, edition);
    if (existing && existing.base_count === base && existing.premium_material_count === premium) return asRecord(existing,history?.premium_count);
    if (!existing && history && edition==='legacy' && history.base_count===base) return asRecord(history);
    if (revision !== (existing?.revision ?? history?.revision ?? 0)) {
      throw Object.assign(new Error('单元盘点已更新，请刷新后再保存'), {status:409});
    }
    const row = db.prepare(`INSERT INTO plan_unit_inventory(plan_id,account_id,edition,base_count,premium_material_count,revision)
      VALUES (?,?,?,?,?,?) ON CONFLICT(plan_id,account_id,edition) DO UPDATE SET
      base_count=excluded.base_count,premium_material_count=excluded.premium_material_count,revision=excluded.revision
      RETURNING *`).get(plan.id, accountId, edition, base, premium, count(revision + 1,'盘点版本'));
    return asRecord(row,history?.premium_count);
  });
}
