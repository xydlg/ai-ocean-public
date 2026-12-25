import {transaction} from '../runtime/transaction.mjs';

export function initDirectoryContinuity(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS plan_directory_gaps (
    slot_id INTEGER PRIMARY KEY REFERENCES plan_account_slots(slot_id) ON DELETE CASCADE,
    missing INTEGER NOT NULL CHECK(missing IN (0,1)), changed_at INTEGER NOT NULL,
    generation INTEGER NOT NULL DEFAULT 1
  ) STRICT`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('plan_directory_gaps') WHERE name='generation'").get())
    db.exec('ALTER TABLE plan_directory_gaps ADD COLUMN generation INTEGER NOT NULL DEFAULT 1');
  db.exec(`CREATE TABLE IF NOT EXISTS plan_directory_conflicts (
    account_id TEXT PRIMARY KEY
  ) STRICT`);
}

// The company client already read this directory. Record a loss of continuity
// once per active plan member, even when the read was requested by another account.
export function trackDirectoryContinuity(db,client) {
  if (!client?.observeDirectory && !client?.observeSharedConflicts) return ()=>{};
  const members=db.prepare(`SELECT s.slot_id,s.plan_id,s.account_id,m.id AS sid,g.missing FROM shows m
    JOIN plan_account_slots s ON s.plan_id=json_extract(m.config,'$.planId')
      AND s.account_id=json_extract(m.config,'$.accountId')
    LEFT JOIN plan_directory_gaps g ON g.slot_id=s.slot_id
    WHERE m.status='running' AND json_extract(m.config,'$.planAiMember')=1 AND s.ends_at>?`);
  // A wall-clock rollback must not make already accepted samples look as if
  // they came from after a new grant. Each lookup uses the plan/slot/member key.
  const latestRead=db.prepare(`SELECT max(:at,
    coalesce((SELECT attempted_at FROM plan_capture_jobs WHERE plan_id=:plan AND account_id=:account),-1),
    coalesce((SELECT received_at FROM plan_api_rounds WHERE slot_id=:slot),-1),
    coalesce((SELECT at FROM samples WHERE sid=:sid ORDER BY at DESC LIMIT 1),-1),
    coalesce((SELECT checked_at FROM plan_ad_checks WHERE slot_id=:slot),-1),
    coalesce((SELECT read_at FROM plan_ad_candidates WHERE slot_id=:slot),-1),
    coalesce((SELECT max(attempted_at,coalesce(completed_at,-1)) FROM plan_browser_receipts
      WHERE plan_id=:plan AND account_id=:account),-1)) AS cutoff`);
  const note=db.prepare(`INSERT INTO plan_directory_gaps(slot_id,missing,changed_at) VALUES(?,?,?)
    ON CONFLICT(slot_id) DO UPDATE SET missing=excluded.missing,changed_at=max(changed_at,excluded.changed_at),
    generation=generation+1 RETURNING changed_at`);
  const cutoff=db.prepare(`UPDATE plan_capture_jobs SET auth_after=max(coalesce(auth_after,-1),?)
    WHERE plan_id=? AND account_id=?`);
  const advance=db.prepare(`INSERT INTO plan_sharing_epochs(plan_id,epoch) VALUES(?,1)
    ON CONFLICT(plan_id) DO UPDATE SET epoch=epoch+1`);
  const activeConflicts=db.prepare('SELECT account_id FROM plan_directory_conflicts');
  const addConflict=db.prepare('INSERT INTO plan_directory_conflicts(account_id) VALUES(?)');
  const clearConflict=db.prepare('DELETE FROM plan_directory_conflicts WHERE account_id=?');
  function membership(hasAccount,at) {
    const changes=[];
    for (const member of members.all(at)) {
      const missing=hasAccount(member.account_id)?0:1;
      if (missing!==(member.missing??0)) changes.push({...member,missing});
    }
    if (!changes.length) return;
    transaction(db,()=>{
      for (const m of changes) {
        const time=latestRead.get({at,slot:m.slot_id,plan:m.plan_id,account:m.account_id,sid:m.sid}).cutoff;
        const gap=note.get(m.slot_id,m.missing,time);
        cutoff.run(gap.changed_at,m.plan_id,m.account_id);
      }
      for (const id of new Set(changes.map(m=>m.plan_id))) advance.run(id);
    });
  }
  function conflicts(conflictFor,at) {
    const active=members.all(at),previous=new Set(activeConflicts.all().map(r=>r.account_id));
    const changes=new Map();
    for (const id of new Set([...previous,...active.map(r=>r.account_id)])) {
      const conflict=conflictFor(id);
      if (typeof conflict==='boolean' && conflict!==previous.has(id)) changes.set(id,conflict);
    }
    // An overlap cancels shared authority while both independent read grants
    // still exist. Keep the account's own spend baseline across this transition.
    if (!changes.size) return;
    transaction(db,()=>{
      for (const [id,conflict] of changes) (conflict?addConflict:clearConflict).run(id);
      for (const id of new Set(active.filter(m=>changes.has(m.account_id)).map(m=>m.plan_id))) advance.run(id);
    });
  }
  const stopMembers=client.observeDirectory?.(membership);
  let stopConflicts;
  try {stopConflicts=client.observeSharedConflicts?.(conflicts);}
  catch (error) {stopMembers?.();throw error;}
  return ()=>{stopConflicts?.();stopMembers?.();};
}

const scopeReaders=new WeakMap();
export function storedDirectoryScope(db,planId) {
  let read=scopeReaders.get(db);
  if (!read) {
    read=db.prepare(`SELECT s.account_id,g.missing,g.changed_at,x.account_id IS NOT NULL AS conflicted FROM plan_account_slots s
      LEFT JOIN plan_directory_gaps g ON g.slot_id=s.slot_id LEFT JOIN plan_directory_conflicts x ON x.account_id=s.account_id
      WHERE s.plan_id=? AND (g.slot_id IS NOT NULL OR x.account_id IS NOT NULL)`);
    scopeReaders.set(db,read);
  }
  const restoredAt=new Map();
  for (const row of read.all(planId)) {
    if (row.missing || row.conflicted) return {blocked:true,restoredAt:null};
    restoredAt.set(row.account_id,row.changed_at);
  }
  return {blocked:false,restoredAt};
}

export function directoryEvidenceAfter(view,restoredAt) {
  if (!restoredAt?.size) return true;
  const accounts=new Map(view.accounts.map(a=>[a.accountId,a]));
  for (const [id,after] of restoredAt) {
    const account=accounts.get(id);
    if (!(view.commonWindow?.from>after && account?.from>after && account?.window?.from>after)) return false;
  }
  return true;
}
