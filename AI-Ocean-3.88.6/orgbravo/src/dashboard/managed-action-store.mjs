import {createHash} from 'node:crypto';
import {projectBudgetCaps,fail,isCount} from './managed-action-policy.mjs';
export const pending="('queued','running','uncertain')";
export const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const note=e=>String(e?.message??e??'待人工核实').slice(0,600);
export function initManagedActions(db) {
  // Opening the database is never evidence that another worker has stopped. Expired claims
  // enter read-only recovery in the worker; the Python receipt remains the dispatch authority.
  db.exec(`CREATE TABLE IF NOT EXISTS managed_action_proposals(
    id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES delivery_plans(id),sid TEXT NOT NULL REFERENCES shows(id),
    account_id TEXT NOT NULL,project_id TEXT NOT NULL,kind TEXT NOT NULL,direction TEXT NOT NULL,
    round_id TEXT NOT NULL REFERENCES samples(id),rev INTEGER NOT NULL,generation INTEGER,at INTEGER NOT NULL,expires_at INTEGER NOT NULL,
    expected_revision TEXT NOT NULL,digest TEXT NOT NULL,action TEXT NOT NULL CHECK(json_valid(action)),
    evidence TEXT NOT NULL CHECK(json_valid(evidence)),issue TEXT) STRICT;
    CREATE INDEX IF NOT EXISTS managed_proposals_recent ON managed_action_proposals(plan_id,at DESC,id DESC);
    CREATE TRIGGER IF NOT EXISTS managed_proposal_fixed BEFORE UPDATE ON managed_action_proposals
      BEGIN SELECT RAISE(ABORT,'已冻结的动作提案不可覆盖'); END;
    CREATE TABLE IF NOT EXISTS managed_actions(
      id TEXT PRIMARY KEY,plan_id TEXT NOT NULL REFERENCES delivery_plans(id),sid TEXT NOT NULL REFERENCES shows(id),
      account_id TEXT NOT NULL,project_id TEXT NOT NULL,kind TEXT NOT NULL,direction TEXT NOT NULL,child_id TEXT NOT NULL,
      proposal_id TEXT NOT NULL UNIQUE REFERENCES managed_action_proposals(id),request_key TEXT NOT NULL,
      request_digest TEXT NOT NULL,source TEXT NOT NULL CHECK(source IN ('confirmed','auto')),at INTEGER NOT NULL,updated_at INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('queued','running','uncertain','verified','unchanged','skipped','cancelled')),
      book TEXT NOT NULL CHECK(json_valid(book)),hold TEXT CHECK(json_valid(hold)),delta_fen INTEGER NOT NULL,
      last_material INTEGER NOT NULL DEFAULT 0,dispatched_at INTEGER,clicked INTEGER CHECK(clicked IN (0,1)),
      observed TEXT CHECK(json_valid(observed)),note TEXT,revoked INTEGER NOT NULL DEFAULT 0,recovery INTEGER NOT NULL DEFAULT 0,
      owner TEXT,lease_until INTEGER,delivery_us INTEGER,cancel_book INTEGER NOT NULL DEFAULT 0,
      recheck_at INTEGER,read_retry INTEGER NOT NULL DEFAULT 0,cancel_attempt INTEGER NOT NULL DEFAULT 0,cancel_after INTEGER NOT NULL DEFAULT 0,
      UNIQUE(plan_id,request_key)) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS managed_open_account ON managed_actions(account_id) WHERE status IN ${pending};
    CREATE INDEX IF NOT EXISTS managed_due ON managed_actions(status,recovery,lease_until,at) WHERE status IN ${pending};
    CREATE INDEX IF NOT EXISTS managed_cancel_book ON managed_actions(at) WHERE cancel_book=1;
    CREATE INDEX IF NOT EXISTS managed_delivery_window ON managed_actions(delivery_us) WHERE delivery_us IS NOT NULL;
    CREATE INDEX IF NOT EXISTS managed_actions_recent ON managed_actions(plan_id,at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS managed_amount_usage ON managed_actions(plan_id,account_id,project_id,kind,child_id);
    CREATE TABLE IF NOT EXISTS managed_action_events(
      sequence INTEGER PRIMARY KEY,action_id TEXT NOT NULL REFERENCES managed_actions(id),at INTEGER NOT NULL,
      phase TEXT NOT NULL,note TEXT) STRICT;
    CREATE INDEX IF NOT EXISTS managed_event_by_action ON managed_action_events(action_id,sequence);
    `);
  const columns=new Set(db.prepare('PRAGMA table_info(managed_actions)').all().map(r=>r.name));
  for (const [field,type] of [['recheck_at','INTEGER'],['read_retry','INTEGER NOT NULL DEFAULT 0'],['cancel_attempt','INTEGER NOT NULL DEFAULT 0'],['cancel_after','INTEGER NOT NULL DEFAULT 0']])
    if (!columns.has(field)) db.exec('ALTER TABLE managed_actions ADD COLUMN '+field+' '+type);
  db.exec(`CREATE INDEX IF NOT EXISTS managed_deferred_budget ON managed_actions(recheck_at) WHERE status='uncertain' AND recheck_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS managed_cancel_due ON managed_actions(cancel_after,cancel_attempt,at) WHERE cancel_book=1;`);
}
export function accountHold(policy,accountId) {
  const limits=policy?.budgetAllocation?.accounts?.find(row=>row.accountId===accountId);
  if (!limits) return null;
  return {accountId,limitFen:limits.limitFen,caps:Object.fromEntries(
    [...projectBudgetCaps(policy.extraGrants)].filter(([key])=>key.startsWith(accountId+'/')).map(([key,n])=>[key.split('/')[1],n]))};
}
function heldAllocation(db,planId,policy) {
  const accounts=new Map(policy.budgetAllocation.accounts.map(({accountId,limitFen})=>[accountId,limitFen]));
  const caps=projectBudgetCaps(policy.extraGrants);
  let reserved=0n;
  const holding=db.prepare(`SELECT direction,delta_fen,hold FROM managed_actions WHERE plan_id=?
    AND kind='budget' AND status IN ${pending}`).all(planId);
  for (const {hold,direction,delta_fen} of holding) {
    if (direction==='increase') reserved+=BigInt(delta_fen);
    const held=JSON.parse(hold),nowLimit=accounts.get(held.accountId)??0;
    accounts.set(held.accountId,Math.max(held.limitFen,nowLimit));
    for (const [pid,fen] of Object.entries(held.caps)) {
      const key=held.accountId+'/'+pid;
      caps.set(key,Math.max(caps.get(key)??0,fen));
    }
  }
  return {accounts,caps,reserved,heldTotal:[...accounts.values()].reduce((n,v)=>n+BigInt(v),0n)};
}
export function checkHeldAllocation(db,planId,policy) {
  if (!policy?.budgetAllocation) return;
  const {accounts,caps,heldTotal}=heldAllocation(db,planId,policy);
  if (heldTotal>BigInt(policy.budgetAllocation.totalFen)) fail('未决预算仍预占原户额度，不能将其重新分配给其他户',409);
  const available=new Map([...accounts].map(([aid,limit])=>[aid,BigInt(limit)]));
  for (const [key,fen] of caps) {
    const [aid]=key.split('/'),left=(available.get(aid)??0n)-BigInt(fen);
    if (left<0n) fail('项目上限和原键未决预占超出本户分配',409);
    available.set(aid,left);
  }
}
export function budgetAvailability(db,planId,policy) {
  const cap=policy?.budgetAllocation?.totalFen;
  if (!isCount(cap)) return {authorizedFen:null,allocatedFen:null,unallocatedFen:null,reservedDeltaFen:null};
  const {caps,reserved,heldTotal}=heldAllocation(db,planId,policy);
  const allocated=[...caps.values()].reduce((n,x)=>n+BigInt(x),0n);
  return {authorizedFen:cap,allocatedFen:allocated<=BigInt(Number.MAX_SAFE_INTEGER)?Number(allocated):null,
    unallocatedFen:heldTotal>=BigInt(cap)?0:cap-Number(heldTotal),reservedDeltaFen:reserved<=BigInt(Number.MAX_SAFE_INTEGER)?Number(reserved):null};
}
export function actionView(row) {
  return {id:row.id,requestKey:row.request_key,proposalId:row.proposal_id,planId:row.plan_id,sessionId:row.sid,
    kind:row.kind,direction:row.direction,accountId:row.account_id,projectId:row.project_id,source:row.source,status:row.status,
    at:row.at,updatedAt:row.updated_at,dispatchedAt:row.dispatched_at,recheckAt:row.recheck_at??null,clicked:row.clicked==null?null:!!row.clicked,
    observed:JSON.parse(row.observed),revoked:!!row.revoked,note:row.note,...(row.kind==='createPremium' && row.status==='verified' && {createdId:JSON.parse(row.observed)})};
}
