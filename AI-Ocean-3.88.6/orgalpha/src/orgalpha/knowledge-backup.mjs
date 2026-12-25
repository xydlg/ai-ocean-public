import {createHash} from 'node:crypto';
import {createHmac} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {adviceStorage} from './advice.mjs';
import {clientError} from './client-analysis.mjs';
import {createLearningStore} from './learning-store.mjs';
import {hasFields, isFingerprint} from './client-validation.mjs';

const packetBytes = 45 * 1024;
const maxBatchBytes = 516 * 1024;
const maxPackets = 16;
const positive = n => Number.isSafeInteger(n) && n > 0;
const hash = data => createHash('sha256').update(data).digest('hex');
const damaged = () => Object.assign(clientError(503, '知识库备份未通过完整性核验，请核对原设备和中心地址。'),
  {code: 'MIRROR_INTEGRITY'});
const conflict = () => clientError(409, '本机与中心的知识库备份版本不一致，已停止写入。');
const incomplete = () => Object.assign(clientError(409, '中心知识库尚未确认备份完整，请在原设备完成备份后重试。'),
  {code: 'MIRROR_INCOMPLETE'});
const result = ({version, rows, updatedAt}, pending) => ({version, rows, updatedAt, pending});

function legacyDigest(scope) {
  const key = Buffer.from(scope, 'hex');
  return (...values) => createHmac('sha256', key).update(JSON.stringify(values)).digest('hex');
}

function roomSender(send, legacy) {
  return (request, signal) => send({...request, branch: 'ad-room', legacy}, signal);
}

async function status(send, signal, legacyDirectory) {
  signal.throwIfAborted();
  let head;
  if (!legacyDirectory) {
    try {
      head = await send({action: 'mirrorStatus', branch: 'ad-room'}, signal);
      if (!hasFields(head, ['version', 'hash', 'rows', 'updatedAt', 'upload', 'legacy'], [])) throw damaged();
      const {legacy} = head;
      if (legacy !== null && (!hasFields(legacy, ['version', 'hash', 'rows', 'updatedAt'], []) ||
          !positive(legacy.version) || !isFingerprint(legacy.hash) || legacy.rows !== 1 ||
          !positive(legacy.updatedAt) || !head.version && !head.upload)) throw damaged();
    } catch (error) {
      if (error.status !== 400) throw error;
      signal.throwIfAborted();
    }
  }
  if (!head) head = await send({action: 'mirrorStatus'}, signal);
  signal.throwIfAborted();
  if (!hasFields(head, ['version', 'hash', 'rows', 'updatedAt', 'upload'], ['legacy'])) throw damaged();
  const {version, hash, rows, updatedAt, upload} = head;
  if (version === 0 ? hash !== '' || rows !== 0 || updatedAt !== null :
    !positive(version) || !isFingerprint(hash) || !positive(rows) || !positive(updatedAt)) throw damaged();
  if (upload !== null && (!isFingerprint(upload?.hash) || !positive(upload.offset) ||
      upload.offset >= maxBatchBytes || upload.offset % packetBytes !== 0)) throw damaged();
  return head;
}

function localStore(db, scope, legacyDirectory) {
  const {digest: current, transaction} = createLearningStore({db, scope});
  const digest = legacyDirectory ? legacyDigest(scope) : current;
  const owner = digest('owner');
  const records = adviceStorage(digest('knowledge', 1));
  const headers = adviceStorage(digest('mirror', 1));
  db.exec(`
    CREATE INDEX IF NOT EXISTS learning_backup_sequence ON learning_log(owner,seq);
    CREATE TABLE IF NOT EXISTS learning_backup (
      owner TEXT PRIMARY KEY, version INTEGER NOT NULL, hash TEXT NOT NULL, rows INTEGER NOT NULL,
      through INTEGER NOT NULL, pending BLOB
    ) STRICT;
    CREATE TABLE IF NOT EXISTS learning_backup_changes (
      owner TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(owner,seq)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS learning_backup_proof (
      owner TEXT PRIMARY KEY, stamp TEXT NOT NULL
    ) STRICT, WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS learning_backup_checkpoint AFTER UPDATE ON learning_log
      WHEN EXISTS(SELECT 1 FROM learning_backup WHERE owner=NEW.owner AND through>=NEW.seq)
      BEGIN
        INSERT OR IGNORE INTO learning_backup_changes VALUES(NEW.owner,NEW.seq);
      END;
  `);
  db.prepare("INSERT OR IGNORE INTO learning_backup VALUES(?,0,'',0,0,NULL)").run(owner);
  const cursor = db.prepare('SELECT * FROM learning_backup WHERE owner=?');
  let checked = 0;
  const queued = db.prepare('SELECT 1 FROM learning_backup_changes WHERE owner=? LIMIT 1');
  const changed = db.prepare(`SELECT l.* FROM learning_backup_changes c CROSS JOIN learning_log l
    WHERE c.owner=? AND c.seq>? AND l.seq=c.seq AND l.owner=c.owner ORDER BY c.seq LIMIT 128`);
  const added = db.prepare('SELECT * FROM learning_log WHERE owner=? AND seq>? ORDER BY seq LIMIT 128');
  const more = db.prepare('SELECT 1 FROM learning_log WHERE owner=? AND seq>? LIMIT 1');
  const last = db.prepare('SELECT * FROM learning_log WHERE owner=? AND seq=?');
  const matches = db.prepare(`SELECT 1 FROM learning_log l WHERE seq=? AND owner=? AND kind=? AND subject=?
    AND binding=? AND room=? AND ((at=? AND payload=?) OR EXISTS (
      SELECT 1 FROM learning_backup_changes c WHERE c.owner=l.owner AND c.seq=l.seq))`);
  const remove = db.prepare('DELETE FROM learning_backup_changes WHERE owner=? AND seq=?');
  const stage = db.prepare('UPDATE learning_backup SET rows=?,through=?,pending=? WHERE owner=?');
  const finish = db.prepare('UPDATE learning_backup SET version=?,hash=?,rows=?,through=?,pending=NULL WHERE owner=?');
  const known = db.prepare('SELECT 1 FROM learning_backup_proof WHERE owner=? AND stamp=?');
  const mark = db.prepare('INSERT OR REPLACE INTO learning_backup_proof VALUES(?,?)');
  const stamp = ({version, hash, rows}, through) => digest('mirror', 2, version, hash, rows, through);
  const initialStamp = (legacy, state) => digest('mirror', 3, legacy.version, legacy.hash, legacy.updatedAt,
    hash(state.pending), state.rows, state.through);

  function verify({kind, subject, binding, room, at, payload}) {
    try {
      const value = records.open(JSON.stringify([owner, kind, subject, binding, room]), at, payload);
      if (legacyDirectory && (kind !== 'directory' || subject !== digest('directory', 'current') ||
          binding !== '' || room !== '' || !hasFields(value, ['asOf'], []) || !positive(value.asOf))) throw damaged();
    } catch { throw damaged(); }
  }

  function seal(state, renew) {
    const entries = [], parts = [];
    let bytes = 4 + 28 + 2 + Buffer.byteLength(',false');
    function collect(source) {
      for (const row of source) {
        const {seq, kind, subject, binding, room, at, payload} = row;
        const entry = [seq, kind, subject, binding, room, at, payload.length];
        bytes += Buffer.byteLength(JSON.stringify(entry)) + payload.length + Number(entries.length > 0);
        if (entries.length && (bytes > packetBytes || entries.length === 128)) return false;
        if (bytes > maxBatchBytes || !positive(seq) || !positive(at) || payload.length > 512 * 1024) throw damaged();
        verify(row);
        parts.push(payload);
        entries.push(entry);
      }
      return true;
    }
    const checkpoints = () => collect(changed.iterate(owner, checked));
    const additions = () => collect(added.iterate(owner, state.through));
    // 任一队列都可能持续超过分片额度，按已提交版本轮换优先级。
    if (state.version % 2) {
      if (checkpoints()) additions();
    } else if (additions()) checkpoints();
    if (!entries.length && renew) {
      const row = last.get(owner, state.through);
      if (!row) throw damaged();
      collect([row]);
    }
    if (!entries.length) return;
    for (const [seq] of entries) {
      if (seq <= state.through) {
        remove.run(owner, seq);
        checked = seq;
      } else {
        state.through = seq;
        state.rows++;
      }
    }
    // 在同一事务中核对两个队列。末行附加字段仍可由旧版按原七项读取。
    entries.at(-1).push(!queued.get(owner) && !more.get(owner, state.through));
    const body = Buffer.concat(parts);
    const header = headers.seal([state.hash, state.rows, hash(body)], state.version + 1, entries);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(header.length);
    state.pending = Buffer.concat([size, header, body]);
    stage.run(state.rows, state.through, state.pending, owner);
  }

  function next(head, verified) {
    return transaction(() => {
      const state = cursor.get(owner);
      const starting = head.legacy && !state.version;
      if (starting && head.upload && !state.pending) throw conflict();
      if (!state.version && state.pending) {
        const proof = starting ? initialStamp(head.legacy, state) :
          stamp({version: 1, hash: hash(state.pending), rows: state.rows}, state.through);
        if (!known.get(owner, proof)) throw conflict();
      }
      if (state.pending && state.version + 1 === head.version &&
          state.rows === head.rows && hash(state.pending) === head.hash) {
        finish.run(head.version, head.hash, head.rows, state.through, owner);
        if (starting) mark.run(owner, stamp(head, state.through));
        state.version = head.version;
        state.hash = head.hash;
        state.pending = null;
      }
      if (state.version !== head.version || state.hash !== head.hash ||
          !state.pending && state.rows !== head.rows) throw conflict();
      const resume = !!state.pending;
      if (!resume) {
        const unknown = state.version > 0 && !known.get(owner, stamp(state, state.through));
        if (unknown) {
          if (verified?.hash !== state.hash) return {verify: true};
          if (verified.complete === false) throw incomplete();
          if (verified.complete) mark.run(owner, stamp(state, state.through));
        }
        seal(state, unknown && verified.complete === undefined);
      }
      if (!state.pending) return null;
      const data = Buffer.from(state.pending);
      const batch = {version: state.version + 1, previous: state.hash, rows: state.rows, hash: hash(data), size: data.length, data};
      if (resume) open(batch, state.hash, null);
      else if (head.legacy && !state.version) mark.run(owner, initialStamp(head.legacy, state));
      else mark.run(owner, stamp(batch, state.through));
      return batch;
    });
  }

  function open({data, rows, version}, previous, save) {
    try {
      const offset = 4 + data.readUInt32BE();
      const body = data.subarray(offset);
      const entries = headers.open([previous, rows, hash(body)], version, data.subarray(4, offset));
      if (!Array.isArray(entries) || !entries.length || entries.length > 128) throw damaged();
      if (legacyDirectory && (rows !== 1 || entries.length !== 1 || entries[0][0] !== 1)) throw damaged();
      const tail = entries.at(-1);
      if (tail.length !== 7 && (tail.length !== 8 || typeof tail[7] !== 'boolean')) throw damaged();
      let start = 0;
      for (const [seq, kind, subject, binding, room, at, length] of entries) {
        if (!positive(seq) || !positive(at) || !positive(length) || length > 512 * 1024) throw damaged();
        const payload = body.subarray(start, start + length);
        verify({kind, subject, binding, room, at, payload});
        const fields = [seq, owner, kind, subject, binding, room, at, payload];
        if (save) save.run(...fields);
        else if (!matches.get(...fields)) throw damaged();
        start += length;
      }
      if (start !== body.length) throw damaged();
      return tail[7];
    } catch { throw damaged(); }
  }

  return {next, open, transaction, queued: () => !!queued.get(owner),
    work() {
      const state = cursor.get(owner);
      const total = db.prepare('SELECT count(*) AS n FROM learning_log WHERE owner=?').get(owner).n;
      const changes = db.prepare('SELECT count(*) AS n FROM learning_backup_changes WHERE owner=?').get(owner).n;
      return {total, changes, resuming: !!state.pending, pending: !!state.pending || !!changes || !!more.get(owner, state.through)};
    },
    canMigrate(head) {
      if (head.legacy !== null || !head.version || head.rows !== 1 || head.upload) return false;
      const state = cursor.get(owner);
      if (state.version || state.hash || !more.get(owner, 1) ||
          !state.pending && (state.rows || state.through || queued.get(owner))) return false;
      if (state.pending && !known.get(owner, initialStamp(head, state))) return false;
      const legacy = legacyDigest(scope)('owner');
      const original = cursor.get(legacy);
      return original?.version === head.version && original.hash === head.hash && original.rows === 1 &&
        original.through === 1 && original.pending === null && !queued.get(legacy) &&
        !!last.get(legacy, 1) && !more.get(legacy, 1);
    },
    archive(version, headVersion, uploadVersion) {
      db.prepare('DELETE FROM learning_backup WHERE owner=?').run(owner);
      db.exec(`CREATE TABLE learning_backup_archive (
        version INTEGER NOT NULL, headVersion INTEGER NOT NULL, uploadVersion INTEGER
      ) STRICT`);
      db.prepare('INSERT INTO learning_backup_archive VALUES(?,?,?)').run(version, headVersion, uploadVersion);
    },
    finish(head, through) {
      finish.run(head.version, head.hash, head.rows, through, owner);
      mark.run(owner, stamp(head, through));
    }};
}

async function verifyTip(head, local, send, signal) {
  const ahead = [];
  const previous = head.version === 1 ? '' : (await readBatch(send, signal, head.version - 1, ahead)).hash;
  const tip = await readBatch(send, signal, head.version, ahead);
  if (tip.hash !== head.hash || tip.rows !== head.rows) throw damaged();
  return {hash: tip.hash, complete: local.open(tip, previous, null)};
}

export async function backupKnowledge({db, scope, send, signal, onProgress, onWait}) {
  signal.throwIfAborted();
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='learning_backup_archive'").get()) {
    throw clientError(409, '封存的知识库副本只供查阅，不能上传。');
  }
  const local = localStore(db, scope, false);
  const work = local.work();
  onProgress?.(work);
  let head = await status(send, signal, false);
  if (local.canMigrate(head)) {
    const original = localStore(db, scope, true);
    if ((await verifyTip(head, original, send, signal)).complete !== true) throw incomplete();
    if (!local.canMigrate(head)) throw conflict();
    const {version, hash, rows, updatedAt} = head;
    head = {version: 0, hash: '', rows: 0, updatedAt: null, upload: null, legacy: {version, hash, rows, updatedAt}};
  }
  if (head.legacy) {
    send = roomSender(send, head.legacy);
    onProgress?.({...work, previousVersion: head.legacy.version});
  }
  const backlog = work.total - head.rows + work.changes;
  const paced = head.legacy ? backlog > 128 || work.resuming : onWait && backlog > 1024;
  let remaining = maxPackets, verified;
  while (true) {
    const batch = local.next(head, verified);
    if (batch?.verify) {
      verified = await verifyTip(head, local, send, signal);
      continue;
    }
    if (!batch && remaining === maxPackets && local.queued()) throw damaged();
    if (!batch || !remaining) return result(head, !!batch || local.queued());
    const {data, ...fields} = batch;
    let offset = head.upload?.hash === batch.hash ? head.upload.offset : 0;
    if (offset >= batch.size) throw conflict();
    while (offset < batch.size && remaining) {
      if (paced && (head.version || offset)) {
        onWait?.(true);
        try { await delay(1200, undefined, {signal, ref: !onWait}); }
        finally { onWait?.(false); }
      }
      signal.throwIfAborted();
      const part = data.subarray(offset, offset + packetBytes);
      const ack = await send({action: 'mirrorPut', ...fields, offset, data: part.toString('base64')}, signal);
      signal.throwIfAborted();
      offset += part.length;
      if (ack?.hash !== batch.hash || ack.offset !== offset || !positive(ack.updatedAt)) throw damaged();
      if (offset === batch.size) head = {...fields, updatedAt: ack.updatedAt, upload: null, legacy: head.legacy};
      onProgress?.({...result(head, true), total: Math.max(work.total, head.rows), advanced: true});
      signal.throwIfAborted();
      remaining--;
    }
    if (offset < batch.size) return result(head, true);
  }
}

async function readBatch(send, signal, version, ahead) {
  const parts = [];
  let offset = 0, batch;
  do {
    if (!ahead.length) {
      const page = await send({action: 'mirrorRead', version, offset}, signal);
      if (!Array.isArray(page?.pieces) || !page.pieces.length || page.pieces.length > 128) throw damaged();
      ahead.push(...page.pieces);
    }
    signal.throwIfAborted();
    const piece = ahead.shift();
    if (piece?.version !== version || !isFingerprint(piece.hash) || !positive(piece.rows) ||
        !positive(piece.size) || piece.size > maxBatchBytes ||
        typeof piece.data !== 'string' || piece.data.length > packetBytes * 4 / 3) throw damaged();
    batch ??= {hash: piece.hash, rows: piece.rows, size: piece.size, version};
    const part = Buffer.from(piece.data, 'base64');
    if (piece.hash !== batch.hash || piece.rows !== batch.rows || piece.size !== batch.size ||
        part.length !== Math.min(batch.size - offset, packetBytes) || part.toString('base64') !== piece.data) throw damaged();
    parts.push(part);
    offset += part.length;
  } while (offset < batch.size);
  const data = Buffer.concat(parts);
  if (hash(data) !== batch.hash) throw damaged();
  return {...batch, data};
}

export async function restoreKnowledge({db, scope, send, signal, lastComplete = false, legacyDirectory = false}) {
  signal.throwIfAborted();
  if (typeof lastComplete !== 'boolean') throw clientError(400, '知识库恢复方式无效。');
  if (typeof legacyDirectory !== 'boolean' || legacyDirectory && !lastComplete) {
    throw clientError(400, '旧目录只允许封存到只读副本。');
  }
  const local = localStore(db, scope, legacyDirectory);
  function requireEmpty() {
    if (db.prepare('SELECT 1 FROM learning_log LIMIT 1').get() || db.prepare('SELECT 1 FROM learning_latest LIMIT 1').get() ||
        db.prepare('SELECT 1 FROM learning_backup WHERE version>0 OR pending IS NOT NULL LIMIT 1').get()) {
      throw clientError(409, '只能恢复到空的本机知识库。');
    }
  }
  requireEmpty();
  const head = await status(send, signal, legacyDirectory);
  let read = send;
  if (head.legacy) {
    if (head.upload && !lastComplete) throw incomplete();
    read = roomSender(send, head.legacy);
  }
  if (legacyDirectory && (head.rows !== 1 || head.upload)) throw incomplete();
  if (!head.version && (head.upload || lastComplete)) throw incomplete();
  if (!head.version) return result(head, false);
  const uploadVersion = head.upload ? head.version + 1 : null;
  let snapshot;
  db.exec('CREATE TEMP TABLE learning_restore AS SELECT * FROM learning_log WHERE 0');
  try {
    db.exec('CREATE UNIQUE INDEX temp.learning_restore_seq ON learning_restore(seq)');
    // 未确认的增量可以改写已封存的检查点，先单独暂存，直到下一份完整快照。
    if (lastComplete) db.exec(`CREATE TEMP TABLE learning_restore_pending AS SELECT * FROM learning_log WHERE 0;
      CREATE UNIQUE INDEX temp.learning_restore_pending_seq ON learning_restore_pending(seq)`);
    const target = lastComplete ? 'learning_restore_pending' : 'learning_restore';
    const upsert = 'ON CONFLICT(seq) DO UPDATE SET at=excluded.at,payload=excluded.payload';
    const save = db.prepare(`INSERT INTO temp.${target} VALUES(?,?,?,?,?,?,?,?) ${upsert}`);
    const commit = lastComplete && db.prepare(`INSERT INTO temp.learning_restore
      SELECT * FROM temp.learning_restore_pending WHERE 1 ${upsert}`);
    const ahead = [];
    let previous = '';
    for (let version = 1; version <= head.version; version++) {
      const batch = await readBatch(read, signal, version, ahead);
      if (local.open(batch, previous, save) === true) {
        if (lastComplete) {
          commit.run();
          db.exec('DELETE FROM temp.learning_restore_pending');
        }
        snapshot = {version, rows: batch.rows};
      }
      previous = batch.hash;
    }
    const {rows, through} = db.prepare('SELECT count(*) AS rows,max(seq) AS through FROM temp.learning_restore').get();
    const added = lastComplete ? db.prepare(`SELECT count(*) AS n FROM temp.learning_restore_pending p
      WHERE NOT EXISTS (SELECT 1 FROM temp.learning_restore r WHERE r.seq=p.seq)`).get().n : 0;
    if (previous !== head.hash || rows + added !== head.rows) throw damaged();
    if (!snapshot || !lastComplete && snapshot.version !== head.version) throw incomplete();
    if (rows !== snapshot.rows) throw damaged();
    const latest = await status(send, signal, legacyDirectory);
    if (latest.version !== head.version || latest.hash !== head.hash || latest.legacy?.hash !== head.legacy?.hash ||
        (lastComplete || head.legacy) &&
        (latest.rows !== head.rows || latest.updatedAt !== head.updatedAt ||
         latest.upload?.hash !== head.upload?.hash || latest.upload?.offset !== head.upload?.offset)) throw conflict();
    local.transaction(() => {
      requireEmpty();
      db.exec(`INSERT INTO learning_log SELECT * FROM temp.learning_restore;
        INSERT INTO learning_latest SELECT owner,kind,subject,binding,room,seq FROM learning_log
          WHERE seq IN (SELECT max(seq) FROM learning_log GROUP BY owner,kind,subject)`);
      if (lastComplete) local.archive(snapshot.version, head.version, uploadVersion);
      else local.finish(head, through);
    });
  } finally {
    if (lastComplete) db.exec('DROP TABLE IF EXISTS temp.learning_restore_pending');
    db.exec('DROP TABLE temp.learning_restore');
  }
  if (!lastComplete) return result(head, false);
  db.exec('PRAGMA query_only=ON');
  return {...snapshot, updatedAt: snapshot.version === head.version ? head.updatedAt : null, pending: false,
    headVersion: head.version, headRows: head.rows, headUpdatedAt: head.updatedAt, uploadVersion, readOnly: true};
}
