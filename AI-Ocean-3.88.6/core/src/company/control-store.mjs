import {isDeepStrictEqual} from 'node:util';
import {transaction} from '../runtime/transaction.mjs';
import {ControlError} from './control-evidence.mjs';
import {receiptState, retireUnusedSteps} from './receipt-state.mjs';

export function controlStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS td_control_receipt (
    requestId TEXT PRIMARY KEY, deviceId TEXT NOT NULL, accountId TEXT NOT NULL,
    owner TEXT NOT NULL, plan TEXT NOT NULL, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('granted','checking','pending','verified','unchanged','skipped','partial','revoked','expired')),
    step INTEGER NOT NULL DEFAULT 0, sentAt INTEGER, reviewAfter INTEGER, revokedAt INTEGER,
    observedAt INTEGER, observed TEXT, recheck TEXT
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS td_control_active ON td_control_receipt(accountId)
    WHERE state IN ('granted','checking','pending');
  CREATE INDEX IF NOT EXISTS td_control_expiry ON td_control_receipt(expiresAt)
    WHERE state IN ('granted','checking');
  CREATE INDEX IF NOT EXISTS td_control_sent_by_account ON td_control_receipt(accountId,sentAt)
    WHERE sentAt IS NOT NULL;
  CREATE INDEX IF NOT EXISTS td_control_owner ON td_control_receipt(owner)
    WHERE state IN ('granted','checking','pending');`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('td_control_receipt') WHERE name='recheck'").get()) {
    db.exec('ALTER TABLE td_control_receipt ADD COLUMN recheck TEXT');
  }
  const steps = receiptState(db);
  const byKey = db.prepare('SELECT * FROM td_control_receipt WHERE requestId=?');
  const active = db.prepare(`SELECT * FROM td_control_receipt
    WHERE accountId=? AND state IN ('granted','checking','pending')`);
  const expire = db.prepare(`UPDATE td_control_receipt SET state='expired'
    WHERE state IN ('granted','checking') AND expiresAt<=?`);
  const insert = db.prepare(`INSERT INTO td_control_receipt(requestId,deviceId,accountId,owner,plan,createdAt,expiresAt,state)
    VALUES(?,?,?,?,?,?,?,'granted')`);
  const claim = db.prepare(`UPDATE td_control_receipt SET state='checking'
    WHERE requestId=? AND owner=? AND state='granted' AND expiresAt>?`);
  const mark = db.prepare(`UPDATE td_control_receipt SET state='pending',step=step+1,sentAt=?,reviewAfter=?
    WHERE requestId=? AND owner=? AND step=? AND state=? AND revokedAt IS NULL AND expiresAt>?`);
  const finish = db.prepare(`UPDATE td_control_receipt SET state=?,observedAt=?,observed=?,recheck=?
    WHERE requestId=? AND step=? AND state=?`);
  const cancel = `UPDATE td_control_receipt SET revokedAt=?,state=CASE WHEN state='pending' THEN state ELSE 'revoked' END
    WHERE state IN ('granted','checking','pending') AND revokedAt IS NULL AND `;
  const cancelOne = db.prepare(cancel + 'deviceId=? AND requestId=?');
  const cancelAll = db.prepare(cancel + 'owner=?');

  function retire(statement, ...args) {
    return transaction(db, () => {
      const result = statement.run(...args);
      if (result.changes) retireUnusedSteps(db);
      return result;
    });
  }

  function reserve(requestId, deviceId, owner, plan, at, expiresAt) {
    return transaction(db, () => {
      const {accountId} = plan.identity;
      if (expire.run(at).changes) retireUnusedSteps(db);
      if (byKey.get(requestId)) throw new ControlError('该请求号已有记录，请按原请求号查询。');
      if (active.get(accountId)) throw new ControlError('本户已有授权或未决回执，请先核实原请求。');
      insert.run(requestId, deviceId, accountId, owner, JSON.stringify(plan), at, expiresAt);
      steps.reserve(byKey.get(requestId));
    });
  }

  function send(key, owner, step, at, deadline, check, beforeCommit, previousGateway) {
    // 发送记录必须先独立提交，外层事务回滚会丢失已经发出的许可。
    if (db.isTransaction) throw new ControlError('调控许可需要独立提交。');
    return transaction(db, () => {
      const bound = check?.();
      if (bound !== undefined) deadline = Math.min(deadline, bound);
      if (!Number.isSafeInteger(deadline) || deadline <= at) return false;
      const previous = previousGateway && byKey.get(key);
      if (!mark.run(at, deadline, key, owner, step, step === 0 ? 'checking' : 'pending', at).changes) return false;
      steps.send(byKey.get(key), previous, previousGateway);
      beforeCommit?.();
      return true;
    });
  }

  function settle(key, step, state, observed, proof, gateway) {
    // 原回执的核实时间决定调控归因窗口，后续现值另存。
    const evidence = proof ?? observed;
    const recheck = proof ? JSON.stringify({proof, observedAt: observed.observedAt, value: observed.value}) : null;
    return transaction(db, () => {
      const saved = finish.run(state, evidence?.observedAt ?? null, evidence ? JSON.stringify(evidence.value) : null,
        recheck, key, step, step === 0 ? 'checking' : 'pending');
      if (!saved.changes) return false;
      steps.settle(byKey.get(key), gateway);
      retireUnusedSteps(db);
      return true;
    });
  }

  function canRestore(row) {
    return steps.canRestore(row) && isDeepStrictEqual(byKey.get(row.requestId), row);
  }

  function restore(row, gateway) {
    return transaction(db, () => {
      if (!canRestore(row)) return false;
      steps.settle(row, gateway);
      return true;
    });
  }

  return {
    active: id => active.get(id),
    get: key => byKey.get(key),
    expire: at => retire(expire, at),
    reserve, send, settle, canRestore, restore,
    claim: (key, owner, at) => claim.run(key, owner, at).changes === 1,
    revoke: (at, deviceId, key) => retire(cancelOne, at, deviceId, key).changes === 1,
    stop: (at, owner) => retire(cancelAll, at, owner),
  };
}
