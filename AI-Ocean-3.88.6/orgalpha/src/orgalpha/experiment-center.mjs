import {randomInt, randomUUID} from 'node:crypto';
import {readTransaction} from '../runtime/transaction.mjs';
import {experimentBatch, experimentStats} from './experiment-stats.mjs';
import {countsAsAttributable, countsAsInterference} from './receipt-state.mjs';
import {fail, invalid, positive} from './safety-common.mjs';
import {isAccountId, isAccountList, isCollectionAccountList, isFingerprint} from './server-config.mjs';

const conflict = () => fail(409, '本场或关联广告户已有不同的实验分配，请保留原分组。');
const blocked = () => fail(409, '请先完成同版本的分组检验，核对样本量、成熟结果和执行记录后再申请对照实验。');
const company = 'orgalpha';
const order = ids => JSON.stringify(ids.toSorted());
const key = ({roomId, startedAt}) => JSON.stringify([roomId, startedAt]);
const tables = db => new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
const increasing = plan => Number.isSafeInteger(plan.before?.budgetFen) && plan.target?.budgetFen > plan.before.budgetFen;

function matchesAssignment(row, trial, growth) {
  return trial?.phase === row.phase && trial.group === row.group &&
    trial.allowIncrease === (row.phase === 'ab' && row.group === 'assisted') &&
    growth?.policyVersion === row.policyVersion && growth.trial === row.phase;
}

const asOf = (row, at) => Math.min(at, (row.cutoffAt ?? Infinity) - 1);

function exposures(db, entries, at) {
  const schema = tables(db);
  const ledger = schema.has('td_control_receipt');
  const cutoff = entries.reduce((min, row) => Math.min(min, row.startedAt), at);
  const ids = JSON.stringify(entries.map(row => row.roomId));
  const byRoom = new Map(entries.map(row => [row.roomId, row]));
  if (ledger) {
    const receipts = db.prepare(`SELECT plan,accountId,sentAt,observedAt,state,
      ${schema.has('td_control_attribution') ? countsAsAttributable : '0'} AS attributable FROM td_control_receipt
      WHERE sentAt BETWEEN ? AND ? AND json_extract(plan,'$.target.roomId') IN (SELECT value FROM json_each(?))
      ${schema.has('td_control_step') ? 'AND (' + countsAsInterference + ')' : ''}`);
    for (const row of entries) row.executed = false;
    for (const receipt of receipts.iterate(cutoff, at, ids)) {
      const plan = JSON.parse(receipt.plan);
      const row = byRoom.get(plan.target.roomId);
      if (!row || !row.accountIds.includes(receipt.accountId) || receipt.sentAt < row.startedAt || receipt.sentAt > asOf(row, at) ||
          plan.identity?.startedAt != null && plan.identity.startedAt !== row.startedAt) continue;
      if (plan.source === 'manual' || plan.growthApproval) row.manual = true;
      const observed = receipt.observedAt >= receipt.sentAt && receipt.observedAt <= asOf(row, at);
      const verified = observed && receipt.attributable;
      const unresolved = !verified && !(observed && receipt.state === 'unchanged');
      if (unresolved) row.unresolved = true;
      if (plan.source !== 'managed' || !increasing(plan) || receipt.sentAt < row.assignedAt) continue;
      row.adopted = true;
      if (row.phase && !matchesAssignment(row, plan.growthTrial, plan.growthAuthorization)) row.deviation = true;
      if (verified) row.executed = true;
      else if (unresolved && !row.executed) row.executed = undefined;
    }
  }
  if (schema.has('td_activity_record') && schema.has('td_activity_session')) {
    const operations = db.prepare(`SELECT DISTINCT s.roomId,s.accountId,s.startedAt,r.at FROM td_activity_record r
      JOIN td_activity_session s ON s.id=r.session
      WHERE s.roomId IN (SELECT value FROM json_each(?)) AND r.at BETWEEN s.startedAt AND min(coalesce(s.endedAt,?),?)
        AND json_extract(r.value,'$.source')='operator' AND json_extract(r.value,'$.scope')='room'`);
    for (const item of operations.iterate(ids, at, at)) {
      const row = byRoom.get(item.roomId);
      if (row?.startedAt === item.startedAt && item.at <= asOf(row, at) && row.accountIds.includes(item.accountId)) row.manual = true;
    }
  }
  if (schema.has('td_safety_event')) {
    const intervention = db.prepare(`SELECT roomId,accountId,at,action,evidence FROM td_safety_event
      WHERE action IN ('takeover','emergency','startRoom') AND roomId IN (SELECT value FROM json_each(?)) AND at BETWEEN ? AND ?`);
    for (const event of intervention.iterate(ids, cutoff, at)) {
      const row = byRoom.get(event.roomId);
      if (!row || event.at < row.startedAt || event.at > asOf(row, at) || !row.accountIds.includes(event.accountId)) continue;
      if (event.action !== 'startRoom') {
        row.manual = true;
        continue;
      }
      if (!row.phase || event.at < row.assignedAt) continue;
      const evidence = JSON.parse(event.evidence);
      if (matchesAssignment(row, evidence?.growthTrial, evidence?.growth)) row.exposed = true;
      else row.deviation = true;
    }
  }
}

function observations(assignments, rooms, at) {
  const byRoom = Map.groupBy(rooms, key);
  const sessions = [];
  for (const row of assignments) {
    const rows = byRoom.get(key(row));
    const room = rows?.length === 1 && rows[0];
    if (!room) {
      if (!rows && !row.closed && at - row.assignedAt < 900_000) sessions.push({roomId: row.roomId, startedAt: row.startedAt, mature: false});
      continue;
    }
    if (order(room.accountIds) !== order(row.accountIds) || room.endedAt != null && room.endedAt < row.assignedAt ||
        Math.max(room.evidenceAt ?? 0, room.observedAt ?? 0, room.ordersAt ?? 0) > asOf(row, at) ||
        room.mature && room.endedAt + 900_000 > asOf(row, at)) continue;
    const basis = room.orderAnalysis;
    if (room.corrected || basis?.source !== 'ad' || basis.scope !== 'room' ||
        basis.targetCostFen !== row.goal.targetCostFen || basis.targetCount !== row.goal.targetOrders) continue;
    const {spendFen, count: orderCount, through} = basis;
    sessions.push({company, sourceMetric: 'ad', scope: 'room', roomId: room.roomId, status: room.status, mature: room.mature,
      startedAt: room.startedAt, endedAt: room.endedAt, orderCount, sessionSpendFen: spendFen, complete: true,
      paired: {through, orderCount, spendFen, unmatchedSpendFen: 0}});
  }
  return sessions;
}

export function createGrowthExperiment(db, experimentRooms) {
  db.exec(`CREATE TABLE IF NOT EXISTS td_growth_cluster (
    company TEXT NOT NULL, accountId TEXT NOT NULL, clusterId TEXT NOT NULL,
    arm TEXT NOT NULL CHECK(arm IN ('control','assisted')), PRIMARY KEY(company,accountId)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS td_growth_assignment (
    company TEXT NOT NULL, roomId TEXT NOT NULL, startedAt INTEGER NOT NULL, assignedAt INTEGER NOT NULL,
    accountIds TEXT NOT NULL, targetCostFen INTEGER NOT NULL, targetOrders INTEGER NOT NULL,
    policyVersion TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('aa','ab')),
    arm TEXT NOT NULL CHECK(arm IN ('control','assisted')), PRIMARY KEY(company,roomId)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS td_growth_design (
    company TEXT NOT NULL, roomId TEXT NOT NULL, batchId TEXT NOT NULL, cutoffAt INTEGER NOT NULL, clusterId TEXT NOT NULL,
    PRIMARY KEY(company,roomId), FOREIGN KEY(company,roomId) REFERENCES td_growth_assignment(company,roomId)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS td_growth_batch ON td_growth_design(company,batchId,clusterId);
  CREATE INDEX IF NOT EXISTS td_growth_phase ON td_growth_assignment(company,policyVersion,phase);`);
  const prior = db.prepare('SELECT * FROM td_growth_assignment WHERE company=? AND roomId=?');
  const member = db.prepare('SELECT clusterId,arm FROM td_growth_cluster WHERE company=? AND accountId=?');
  const join = db.prepare('INSERT OR IGNORE INTO td_growth_cluster VALUES(?,?,?,?)');
  const merge = db.prepare('UPDATE td_growth_cluster SET clusterId=? WHERE company=? AND clusterId=? AND arm=?');
  const add = db.prepare('INSERT INTO td_growth_assignment VALUES(?,?,?,?,?,?,?,?,?,?)');
  const design = db.prepare('INSERT INTO td_growth_design VALUES(?,?,?,?,?)');
  const combine = db.prepare(`UPDATE td_growth_design SET clusterId=?
    WHERE company=? AND clusterId=? AND cutoffAt>?`);
  const active = db.prepare(`SELECT 1 FROM td_growth_assignment a JOIN td_growth_design d USING(company,roomId)
    WHERE a.company=? AND a.policyVersion=? AND a.phase='ab' AND d.batchId=?`);
  const latest = db.prepare(`SELECT batchId,cutoffAt FROM td_growth_assignment a JOIN td_growth_design d USING(company,roomId)
    WHERE a.company=? AND a.policyVersion=? AND a.phase='aa' AND a.assignedAt<=? ORDER BY a.assignedAt DESC LIMIT 1`);
  const list = db.prepare(`SELECT a.*,d.clusterId,d.batchId,d.cutoffAt FROM td_growth_assignment a
    LEFT JOIN td_growth_design d USING(company,roomId)
    WHERE a.company=? AND a.assignedAt<=? AND (a.policyVersion=? AND a.phase='aa' AND d.batchId=? OR ? IS NULL)
    ORDER BY a.assignedAt,a.roomId`);

  function measure({at, allowed, version, batch}) {
    const entries = [];
    const ids = new Set();
    for (const row of list.iterate(company, at, version, batch ?? null, version)) {
      const accountIds = JSON.parse(row.accountIds);
      if (allowed && !accountIds.every(id => allowed.has(id))) continue;
      const {roomId, startedAt, assignedAt, targetCostFen, targetOrders, phase, arm: group, clusterId, policyVersion} = row;
      for (const id of accountIds) ids.add(id);
      entries.push({id: key(row), experiment: 'budget', phase, group, policyVersion, clusterId, roomId, startedAt,
        batchId: row.batchId, cutoffAt: row.cutoffAt, closed: at >= row.cutoffAt, legacy: !row.batchId,
        assignedAt, accountIds, goal: {targetCostFen, targetOrders}, stratum: [targetCostFen, targetOrders]});
    }
    if (!entries.length) return [];
    if (!experimentRooms) fail(503, '中心实验的成熟结果暂不可用。');
    const sessions = observations(entries, experimentRooms([...ids], at), at);
    exposures(db, entries, at);
    return experimentStats({assignments: entries, sessions, actions: new Map(), minimumEffect: 1});
  }

  function enroll({roomId, accountIds, startedAt, at, targetCostFen, targetOrders, growth}) {
    const existing = prior.get(company, roomId);
    const phase = growth?.trial;
    if (!existing && phase === undefined) return null;
    if (!db.isTransaction || !isAccountId(roomId) || !isAccountList(accountIds) || !accountIds.length ||
        ![startedAt, at, targetCostFen, targetOrders, targetCostFen * targetOrders].every(positive) ||
        startedAt > at || phase !== undefined && (growth.mode !== 'first' || !['aa','ab'].includes(phase) ||
          !isFingerprint(growth.policyVersion))) invalid();
    const members = order(accountIds);
    const known = accountIds.map(id => member.get(company, id)).filter(Boolean);
    if (existing) {
      if (existing.startedAt !== startedAt || existing.accountIds !== members || existing.assignedAt > at ||
          known.length !== accountIds.length || known.some(x => x.arm !== existing.arm || x.clusterId !== known[0].clusterId) ||
          phase !== undefined && (phase !== existing.phase || growth.policyVersion !== existing.policyVersion ||
            targetCostFen !== existing.targetCostFen || targetOrders !== existing.targetOrders)) conflict();
      return {phase: existing.phase, group: existing.arm, allowIncrease: phase === 'ab' && existing.arm === 'assisted'};
    }
    const {policyVersion} = growth;
    const {batchId, cutoffAt} = experimentBatch(at);
    if (phase === 'aa' && active.get(company, policyVersion, batchId)) conflict();
    const history = {roomId, accountIds, startedAt, assignedAt: startedAt, executed: false};
    exposures(db, [history], at);
    if (history.executed !== false) fail(409, '本场已有自动上调预算或待核实的上调记录，不能再加入首次上调实验。');
    const group = known[0]?.arm ?? (randomInt(2) ? 'assisted' : 'control');
    if (known.some(row => row.arm !== group)) conflict();
    const clusters = [...new Set(known.map(row => row.clusterId))].sort();
    const cluster = clusters[0] ?? randomUUID();
    for (const id of clusters.slice(1)) {
      merge.run(cluster, company, id, group);
      combine.run(cluster, company, id, at);
    }
    if (phase === 'ab') {
      const candidate = latest.get(company, policyVersion, at);
      if (!candidate || candidate.batchId !== batchId &&
          (candidate.cutoffAt > at || candidate.batchId !== experimentBatch(at - 7 * 86_400_000).batchId)) blocked();
      const [aa] = measure({at, allowed: null, version: policyVersion, batch: candidate.batchId});
      if (aa?.comparison.recommendation !== 'aa_pass') blocked();
    }
    for (const id of accountIds) join.run(company, id, cluster, group);
    add.run(company, roomId, startedAt, at, members, targetCostFen, targetOrders, policyVersion, phase, group);
    design.run(company, roomId, batchId, cutoffAt, cluster);
    return {phase, group, allowIncrease: phase === 'ab' && group === 'assisted'};
  }

  function report({at, accountIds}) {
    if (!positive(at) || !isCollectionAccountList(accountIds)) invalid();
    return readTransaction(db, () => measure({at, allowed: new Set(accountIds), version: null}));
  }

  return {enroll, report};
}
