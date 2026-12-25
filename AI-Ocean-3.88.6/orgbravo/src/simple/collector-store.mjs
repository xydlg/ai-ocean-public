import {randomUUID} from 'node:crypto';
import {openPrivateDb} from '../runtime/private-db.mjs';
import {transaction} from '../runtime/transaction.mjs';
import {accountKey, checkApiFrame, failure, frameSizeIssue, maxFrameBytes, maxReplayBytes, maxReplayFrames} from './collector-protocol.mjs';

export class FrameSizeError extends Error {
  constructor(limit) {
    super(frameSizeIssue(limit));
  }
}

export function bindingState({authEpoch, ...binding}) {
  return binding;
}

export function openCollectorStore(directory, {retentionMs, maxBytes}) {
  const db = openPrivateDb(directory, 'collector.sqlite3');
  try {
    db.exec(`
      PRAGMA auto_vacuum=INCREMENTAL;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS meta (
        id INTEGER PRIMARY KEY CHECK(id=1), storeId TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0, totalBytes INTEGER NOT NULL DEFAULT 0, ownerId TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS bindings (
        company TEXT NOT NULL, accountId TEXT NOT NULL UNIQUE, bindingId TEXT PRIMARY KEY,
        authEpoch INTEGER NOT NULL DEFAULT 0, access TEXT NOT NULL DEFAULT 'pending',
        latestSequence INTEGER NOT NULL DEFAULT 0, prunedThrough INTEGER NOT NULL DEFAULT 0,
        revokedThrough INTEGER NOT NULL DEFAULT 0, lastSampleAt INTEGER, error TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS frames (
        serial INTEGER PRIMARY KEY, bindingId TEXT NOT NULL REFERENCES bindings ON DELETE CASCADE,
        sequence INTEGER NOT NULL, storedAt INTEGER NOT NULL, bytes INTEGER NOT NULL, payload TEXT NOT NULL,
        UNIQUE(bindingId, sequence)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS frames_by_age ON frames(storedAt);
      CREATE TRIGGER IF NOT EXISTS added_frame AFTER INSERT ON frames
        BEGIN UPDATE meta SET totalBytes=totalBytes+NEW.bytes WHERE id=1; END;
      CREATE TRIGGER IF NOT EXISTS removed_frame AFTER DELETE ON frames
        BEGIN UPDATE meta SET totalBytes=totalBytes-OLD.bytes WHERE id=1; END;
    `);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('meta') WHERE name='ownerId'").get()) {
      db.exec('ALTER TABLE meta ADD COLUMN ownerId TEXT');
    }
    db.prepare('INSERT OR IGNORE INTO meta(id,storeId) VALUES(1,?)').run(randomUUID());
    const meta = db.prepare('SELECT storeId,revision,totalBytes,ownerId FROM meta WHERE id=1');
    const {storeId} = meta.get();
    const bindings = db.prepare('SELECT * FROM bindings ORDER BY company,accountId');
    const getBinding = db.prepare('SELECT * FROM bindings WHERE bindingId=?');
    const removeBinding = db.prepare('DELETE FROM bindings WHERE bindingId=?');
    const addBinding = db.prepare('INSERT INTO bindings(company,accountId,bindingId) VALUES(?,?,?)');
    const advanceRevision = db.prepare('UPDATE meta SET revision=revision+1,ownerId=? WHERE id=1');
    const anyBinding = db.prepare('SELECT 1 FROM bindings LIMIT 1');
    const addFrame = db.prepare('INSERT INTO frames(bindingId,sequence,storedAt,bytes,payload) VALUES(?,?,?,?,?)');
    const advanceSequence = db.prepare(`UPDATE bindings SET latestSequence=?,lastSampleAt=max(coalesce(lastSampleAt,?),?),
      access='authorized',error=? WHERE bindingId=?`);
    const accessUpdate = db.prepare('UPDATE bindings SET access=?,error=? WHERE bindingId=?');
    const revoke = db.prepare(`UPDATE bindings SET access='revoked',error=?,authEpoch=authEpoch+1,
      revokedThrough=latestSequence WHERE bindingId=?`);
    const forgetExpired = db.prepare('UPDATE bindings SET prunedThrough=max(prunedThrough,?) WHERE bindingId=?');
    const deletePrefix = db.prepare('DELETE FROM frames WHERE bindingId=? AND sequence<=?');
    // Each sample normally expires only a few frames. Group those rows rather
    // than scanning the full per-binding history to avoid the GROUP BY sort.
    const expired = db.prepare(`SELECT e.*,max(b.prunedThrough,b.revokedThrough) AS discardedThrough FROM (
      SELECT bindingId,max(sequence) AS sequence,count(*) AS expiredCount FROM frames INDEXED BY frames_by_age
      WHERE storedAt<=? GROUP BY bindingId
    ) e JOIN bindings b USING(bindingId)`);
    const firstUnexpired = db.prepare(`SELECT sequence FROM frames WHERE bindingId=? AND sequence<? AND storedAt>?
      ORDER BY sequence LIMIT 1`);
    const oldest = db.prepare('SELECT bindingId,sequence,bytes FROM frames ORDER BY serial LIMIT 128');
    const replay = db.prepare(`WITH candidates AS (
      SELECT sequence,bytes FROM frames WHERE bindingId=? AND sequence>? ORDER BY sequence LIMIT ${maxReplayFrames}
    ), page AS (SELECT sequence,sum(bytes) OVER (ORDER BY sequence) AS pageBytes FROM candidates)
    SELECT frames.sequence,payload FROM page JOIN frames USING(sequence)
      WHERE frames.bindingId=? AND pageBytes<=${maxReplayBytes} ORDER BY frames.sequence`);

    function list() { return bindings.all(); }
    function get(bindingId) { return getBinding.get(bindingId); }
    function current(binding) {
      const row = get(binding.bindingId);
      return row?.authEpoch === binding.authEpoch ? row : undefined;
    }
    function requireOwner(clientId) {
      const value = meta.get();
      if (value.ownerId ? value.ownerId !== clientId : anyBinding.get()) {
        throw failure(423, '远端采集器已有其他 Mac 的绑定记录');
      }
      return value;
    }
    function state(clientId) {
      const {revision, ownerId} = requireOwner(clientId);
      return {storeId, revision, claimed: ownerId !== null, accounts: list().map(bindingState)};
    }
    function replace(clientId, {storeId: requestedStore, revision, accounts}) {
      return transaction(db, () => {
        const old = requireOwner(clientId);
        if (requestedStore !== storeId || revision !== old.revision) throw failure(409, '采集绑定已变动，请重新同步');
        if (!old.ownerId && !accounts.length) return state(clientId);
        const declared = new Set(accounts.map(accountKey));
        const existing = new Set();
        for (const binding of list()) {
          const key = accountKey(binding);
          if (declared.has(key)) existing.add(key);
          else removeBinding.run(binding.bindingId);
        }
        for (const account of accounts) {
          if (!existing.has(accountKey(account))) addBinding.run(account.company, account.accountId, randomUUID());
        }
        advanceRevision.run(clientId);
        return state(clientId);
      });
    }
    function discard(bindingId, sequence) {
      forgetExpired.run(sequence, bindingId);
      deletePrefix.run(bindingId, sequence);
    }
    function trim(now) {
      const cutoff = now - retentionMs;
      for (const {bindingId, sequence, expiredCount, discardedThrough} of expired.all(cutoff)) {
        let through = sequence;
        // Wall time can go backwards. Keep the replay suffix contiguous until
        // its oldest unexpired frame reaches the cutoff or the byte cap trims it.
        if (expiredCount !== sequence - discardedThrough) {
          const keep = firstUnexpired.get(bindingId, sequence, cutoff);
          if (keep) through = keep.sequence - 1;
        }
        if (through > discardedThrough) discard(bindingId, through);
      }
      let overage = meta.get().totalBytes - maxBytes;
      while (overage > 0) {
        const cutoffs = new Map();
        for (const {bindingId, sequence, bytes} of oldest.all()) {
          cutoffs.set(bindingId, sequence);
          overage -= bytes;
          if (overage <= 0) break;
        }
        if (!cutoffs.size) throw new Error('采集历史大小记录不一致');
        for (const [bindingId, sequence] of cutoffs) discard(bindingId, sequence);
      }
    }
    function save(binding, frame, now) {
      checkApiFrame(frame, binding);
      const payload = JSON.stringify(frame);
      const bytes = Buffer.byteLength(payload);
      if (bytes > maxFrameBytes || bytes > maxBytes) throw new FrameSizeError(Math.min(maxFrameBytes, maxBytes));
      transaction(db, () => {
        const active = current(binding);
        if (!active) return;
        const sequence = active.latestSequence + 1;
        const error = frame.collectionStatus === 'error' ? '本轮 API 报表读取失败' : null;
        addFrame.run(active.bindingId, sequence, now, bytes, payload);
        advanceSequence.run(sequence, frame.sampledAt, frame.sampledAt, error, active.bindingId);
        trim(now);
      });
    }
    function setAccess(binding, access, error) {
      transaction(db, () => {
        const active = current(binding);
        if (!active) return;
        if (access === 'revoked' && active.access !== 'revoked') {
          revoke.run(error, active.bindingId);
          deletePrefix.run(active.bindingId, active.latestSequence);
        } else {
          accessUpdate.run(access, error, active.bindingId);
        }
      });
    }
    function expire(now) {
      transaction(db, () => trim(now));
      db.exec('PRAGMA incremental_vacuum(64)');
    }
    function page(bindingId, after) {
      return replay.all(bindingId, after, bindingId).map(({sequence, payload}) => ({sequence, frame: JSON.parse(payload)}));
    }
    return {storeId, list, get, current, state, requireOwner, replace, save, setAccess, expire, page, close: () => db.close()};
  } catch (error) {
    db.close();
    throw error;
  }
}
