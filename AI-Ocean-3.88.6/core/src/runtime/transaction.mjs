function runTransaction(db, work, begin, commit = 'COMMIT', rollback = 'ROLLBACK') {
  db.exec(begin);
  try {
    const result = work();
    db.exec(commit);
    return result;
  } catch (error) {
    if (db.isTransaction !== false) db.exec(rollback);
    throw error;
  }
}

// All work is synchronous. A nested operation can roll back without undoing its caller's writes.
export function transaction(db, work) {
  if (!db.isTransaction) return runTransaction(db, work, 'BEGIN IMMEDIATE');
  return runTransaction(db, work, 'SAVEPOINT local_write', 'RELEASE local_write', 'ROLLBACK TO local_write; RELEASE local_write');
}

// Join the caller's snapshot or open a deferred transaction without a writer lock.
export function readTransaction(db, work) {
  return db.isTransaction ? work() : runTransaction(db, work, 'BEGIN');
}
