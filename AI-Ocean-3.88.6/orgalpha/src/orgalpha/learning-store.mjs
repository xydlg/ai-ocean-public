import {createHmac} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {adviceStorage} from './advice.mjs';
import {clientError} from './client-analysis.mjs';

const unavailable = () => clientError(503, '本机知识库未通过完整性核验，请检查私有数据目录。');

function learningCodec(scope) {
  if (!/^[a-f0-9]{64}$/u.test(scope)) throw unavailable();
  const key = Buffer.from(scope, 'hex');
  const digest = (...values) => createHmac('sha256', key).update(JSON.stringify(['orgalpha', 'ad', 'room', ...values])).digest('hex');
  const owner = digest('owner');
  const vault = adviceStorage(digest('knowledge', 1));
  const roomKey = roomId => roomId ? digest('room', roomId) : '';
  const label = ({kind, subject, binding, room}) => JSON.stringify([owner, kind, subject, binding, room]);

  function open(row) {
    if (!row) return null;
    try {
      if (row.owner !== owner) throw unavailable();
      const value = vault.open(label(row), row.at, row.payload);
      if (row.kind === 'withdrawal' || row.kind === 'confirmed') value.asOf ??= row.at;
      return value;
    } catch { throw unavailable(); }
  }

  return {key, digest, owner, vault, roomKey, label, open};
}

export function* readLearningLog({db, scope, at, kinds}) {
  if (!Number.isSafeInteger(at) || at <= 0) throw unavailable();
  const {owner, open} = learningCodec(scope);
  const read = db.prepare('SELECT * FROM learning_log WHERE owner=? AND kind=? AND at<=? ORDER BY seq');
  for (const kind of kinds) {
    for (const row of read.iterate(owner, kind, at)) yield {kind, seq: row.seq, recordedAt: row.at, value: open(row)};
  }
}

export function createLearningStore({db, scope}) {
  const {key, digest, owner, vault, roomKey, label, open} = learningCodec(scope);
  db.exec(`
    PRAGMA busy_timeout=750;
    PRAGMA secure_delete=ON;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS learning_log (
      seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL,
      binding TEXT NOT NULL, room TEXT NOT NULL, at INTEGER NOT NULL, payload BLOB NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS learning_subject ON learning_log(owner,kind,subject,seq DESC);
    CREATE INDEX IF NOT EXISTS learning_room ON learning_log(owner,kind,room,seq DESC);
    CREATE INDEX IF NOT EXISTS learning_binding ON learning_log(owner,kind,binding,seq DESC);
    CREATE TABLE IF NOT EXISTS learning_latest (
      owner TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL, binding TEXT NOT NULL, room TEXT NOT NULL,
      seq INTEGER NOT NULL REFERENCES learning_log(seq), PRIMARY KEY(owner,kind,subject)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS learning_latest_room ON learning_latest(owner,kind,room,seq DESC);
    CREATE INDEX IF NOT EXISTS learning_latest_binding ON learning_latest(owner,kind,binding,seq DESC);
  `);
  const byId = db.prepare('SELECT * FROM learning_log WHERE owner=? AND kind=? AND subject=? ORDER BY seq DESC LIMIT 1');
  const refresh = db.prepare('UPDATE learning_log SET at=?,payload=? WHERE seq=?');
  const add = db.prepare('INSERT INTO learning_log(owner,kind,subject,binding,room,at,payload) VALUES(?,?,?,?,?,?,?)');
  const index = db.prepare(`INSERT INTO learning_latest VALUES(?,?,?,?,?,?)
    ON CONFLICT(owner,kind,subject) DO UPDATE SET binding=excluded.binding, room=excluded.room, seq=excluded.seq`);
  const sequence = db.prepare('SELECT coalesce(max(seq),0) AS n FROM learning_log WHERE owner=?');
  const evidenceHead = db.prepare(`SELECT seq,at FROM learning_log
    WHERE owner=? AND kind=? AND binding=? AND room<>? ORDER BY seq DESC LIMIT 1`);
  const queries = new Map();
  function evidenceRevision(binding, roomId) {
    const room = roomKey(roomId);
    const sample = evidenceHead.get(owner, 'sample', binding, room);
    const card = evidenceHead.get(owner, 'card', binding, room);
    return {seq: Math.max(sample?.seq ?? 0, card?.seq ?? 0), at: Math.max(sample?.at ?? 0, card?.at ?? 0)};
  }

  function get(kind, id) {
    const row = byId.get(owner, kind, digest(kind, id));
    if (row || kind !== 'account') return open(row);
    const legacy = (...values) => createHmac('sha256', key).update(JSON.stringify(values)).digest('hex');
    const old = byId.get(legacy('owner'), kind, legacy(kind, id));
    if (!old) return null;
    const name = JSON.stringify([old.owner, kind, old.subject, old.binding, old.room]);
    try {
      const value = adviceStorage(legacy('knowledge', 1)).open(name, old.at, old.payload);
      return value.accountId === id && value.source === 'ad' && value.scope === 'room' ? value : null;
    } catch { throw unavailable(); }
  }

  function list(kind, {binding, roomId, versions = false, id, limit = -1} = {}) {
    const conditions = ['l.owner=?', 'l.kind=?'];
    const args = [owner, kind];
    for (const [field, value] of [['binding', binding], ['room', roomId && roomKey(roomId)], ['subject', id && digest(kind, id)]]) {
      if (value === undefined) continue;
      conditions.push('l.' + field + '=?');
      args.push(value);
    }
    const source = versions ? 'learning_log l' : 'learning_latest l JOIN learning_log e ON e.seq=l.seq';
    const sql = 'SELECT ' + (versions ? 'l' : 'e') + '.* FROM ' + source + ' WHERE ' +
      conditions.join(' AND ') + ' ORDER BY l.seq DESC LIMIT ?';
    if (!queries.has(sql)) queries.set(sql, db.prepare(sql));
    return queries.get(sql).all(...args, limit).map(open);
  }

  function write(kind, id, record, at, replace) {
    if (!db.isTransaction || !id || !Number.isSafeInteger(at) || at <= 0) throw unavailable();
    const subject = digest(kind, id);
    const binding = record.binding ?? record.condition?.binding ?? '';
    const room = roomKey(record.roomId ?? record.sourceRoomId);
    const previous = replace && byId.get(owner, kind, subject);
    const update = previous?.binding === binding && previous.room === room;
    if (update && previous.at === at && isDeepStrictEqual(open(previous), record)) return record;
    const bytes = vault.seal(label({kind, subject, binding, room}), at, record);
    if (bytes.length > 512 * 1024) throw unavailable();
    if (update) {
      refresh.run(at, bytes, previous.seq);
      return record;
    }
    const seq = add.run(owner, kind, subject, binding, room, at, bytes).lastInsertRowid;
    index.run(owner, kind, subject, binding, room, seq);
    return record;
  }

  function transaction(change) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = change();
      if (typeof value?.then === 'function') throw unavailable();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  function withoutLockWait(work) {
    // SQLite 在编译 PRAGMA 时取值，复用语句会还原成旧的等待时间。
    const {timeout} = db.prepare('PRAGMA busy_timeout').get();
    db.exec('PRAGMA busy_timeout=0');
    try { return work(); }
    finally { db.exec('PRAGMA busy_timeout=' + timeout); }
  }

  const append = (kind, id, record, at) => write(kind, id, record, at, false);
  const checkpoint = (kind, id, record, at) => write(kind, id, record, at, true);
  return {get, list, append, checkpoint, transaction, withoutLockWait, digest, evidenceRevision, sequence: () => sequence.get(owner).n};
}
