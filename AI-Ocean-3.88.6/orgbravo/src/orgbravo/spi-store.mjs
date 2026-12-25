import {createHash} from 'node:crypto';
import {transaction} from '../runtime/transaction.mjs';
import {replayWindowMs, SpiRequestError} from './spi-protocol.mjs';

export const inboxRetentionMs = 7 * 24 * 60 * 60_000;
const batchSize = 128;
const maxScopeIds = 4096;

export function createSpiStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS orgbravo_spi_inbox (
      subscribe_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      service TEXT NOT NULL,
      account_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      project_ids TEXT NOT NULL,
      task_ids TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      next_attempt_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      completed_at INTEGER,
      PRIMARY KEY (subscribe_id, message_id)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS orgbravo_spi_inbox_ready
      ON orgbravo_spi_inbox (next_attempt_at, received_at) WHERE completed_at IS NULL;
    CREATE INDEX IF NOT EXISTS orgbravo_spi_inbox_expiry ON orgbravo_spi_inbox (expires_at);
    CREATE TABLE IF NOT EXISTS orgbravo_spi_nonces (
      subscribe_id TEXT NOT NULL,
      sent_at INTEGER NOT NULL,
      nonce TEXT NOT NULL,
      message_id TEXT NOT NULL,
      PRIMARY KEY (subscribe_id, sent_at, nonce)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS orgbravo_spi_nonces_expiry ON orgbravo_spi_nonces (sent_at);
  `);

  const findMessage = db.prepare(`
    SELECT fingerprint FROM orgbravo_spi_inbox WHERE subscribe_id = ? AND message_id = ?
  `);
  const append = db.prepare(`
    INSERT INTO orgbravo_spi_inbox
      (subscribe_id, message_id, service, account_id, kind, project_ids, task_ids, fingerprint,
       received_at, expires_at, next_attempt_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const findNonce = db.prepare(`
    SELECT message_id FROM orgbravo_spi_nonces WHERE subscribe_id = ? AND sent_at = ? AND nonce = ?
  `);
  const recordNonce = db.prepare(`
    INSERT INTO orgbravo_spi_nonces (subscribe_id, sent_at, nonce, message_id) VALUES (?, ?, ?, ?)
  `);
  const expireEvents = db.prepare('DELETE FROM orgbravo_spi_inbox WHERE expires_at <= ?');
  const expireNonces = db.prepare('DELETE FROM orgbravo_spi_nonces WHERE sent_at < ?');
  const ready = db.prepare(`
    SELECT subscribe_id, message_id, service, account_id, project_ids, task_ids, attempts
    FROM orgbravo_spi_inbox
    WHERE completed_at IS NULL AND next_attempt_at <= ? AND expires_at > ?
      AND (attempts = 0 OR next_attempt_at <= ?)
    ORDER BY next_attempt_at, received_at LIMIT ?
  `);
  const complete = db.prepare(`
    UPDATE orgbravo_spi_inbox SET completed_at = ?, project_ids = '[]', task_ids = '[]'
    WHERE subscribe_id = ? AND message_id = ?
  `);
  const retry = db.prepare(`
    UPDATE orgbravo_spi_inbox SET attempts = attempts + 1, next_attempt_at = ?
    WHERE subscribe_id = ? AND message_id = ?
  `);
  const stats = db.prepare(`
    SELECT COUNT(*) FILTER (WHERE completed_at IS NULL) AS pending,
           COUNT(*) FILTER (WHERE completed_at IS NULL AND attempts > 0) AS retrying,
           MAX(received_at) AS lastReceivedAt,
           MAX(completed_at) AS lastCompletedAt
    FROM orgbravo_spi_inbox WHERE expires_at > ?
  `);
  const next = db.prepare(`
    SELECT MIN(next_attempt_at) AS at FROM orgbravo_spi_inbox WHERE completed_at IS NULL AND expires_at > ?
  `);

  function accept(event, at, debounceMs) {
    if (db.isTransaction) throw new Error('订阅消息需要独立提交');
    const {subscribeId, service, accountId, kind, messageId, timestamp, nonce, publishedAt, projectIds, taskIds, ids} = event;
    if (publishedAt < at - inboxRetentionMs) throw new SpiRequestError(400, '订阅消息已超过保留期限');
    const fingerprint = createHash('sha256').update(JSON.stringify([
      service, accountId, publishedAt, [...projectIds].sort(), [...taskIds].sort(), [...ids].sort(),
    ])).digest('hex');
    return transaction(db, () => {
      const previous = findMessage.get(subscribeId, messageId);
      const seenNonce = findNonce.get(subscribeId, timestamp, nonce);
      if ((seenNonce && seenNonce.message_id !== messageId) || (previous && previous.fingerprint !== fingerprint)) {
        throw new SpiRequestError(409, '订阅消息标识冲突');
      }
      if (!seenNonce) recordNonce.run(subscribeId, timestamp, nonce, messageId);
      if (previous) return false;
      append.run(subscribeId, messageId, service, accountId, kind, JSON.stringify(projectIds), JSON.stringify(taskIds),
        fingerprint, at, Math.max(at, publishedAt) + inboxRetentionMs + replayWindowMs, at + debounceMs);
      return true;
    });
  }

  function dispatch(at, tasks, invalidate, includeFresh, debounceMs, clean) {
    if (db.isTransaction) throw new Error('订阅队列需要独立提交');
    return transaction(db, () => {
      if (clean) {
        expireEvents.run(at);
        expireNonces.run(at - replayWindowMs);
      }
      const groups = new Map();
      const dueAt = includeFresh ? at + debounceMs : at;
      for (const row of ready.all(dueAt, at, at, batchSize)) {
        const task = tasks.get(row.subscribe_id);
        if (task?.service !== row.service || !task.accounts.has(row.account_id)) {
          complete.run(at, row.subscribe_id, row.message_id);
          continue;
        }
        const key = JSON.stringify([row.account_id, task.kind]);
        let group = groups.get(key);
        if (!group) {
          group = {
            accountId: row.account_id, kind: task.kind, projectIds: new Set(), taskIds: new Set(),
            allProjects: false, allTasks: false, rows: [],
          };
          groups.set(key, group);
        }
        const projectIds = JSON.parse(row.project_ids);
        const taskIds = JSON.parse(row.task_ids);
        group.allProjects ||= projectIds.length === 0;
        group.allTasks ||= taskIds.length === 0;
        for (const projectId of projectIds) group.projectIds.add(projectId);
        for (const taskId of taskIds) group.taskIds.add(taskId);
        group.rows.push(row);
      }
      let failed = 0;
      let processed = 0;
      for (const {accountId, kind, projectIds, taskIds, allProjects, allTasks, rows} of groups.values()) {
        try {
          transaction(db, () => {
            const result = invalidate({
              accountId, kind,
              projectIds: allProjects || projectIds.size > maxScopeIds ? [] : [...projectIds],
              taskIds: allTasks || taskIds.size > maxScopeIds ? [] : [...taskIds],
            });
            if (typeof result?.then === 'function') {
              Promise.resolve(result).catch(() => {});
              throw new TypeError('订阅失效操作须同步入列');
            }
            for (const row of rows) complete.run(at, row.subscribe_id, row.message_id);
          });
          processed += rows.length;
        } catch {
          failed += rows.length;
          for (const row of rows) {
            const delay = Math.min(300_000, 1000 * 2 ** Math.min(9, row.attempts));
            retry.run(at + delay, row.subscribe_id, row.message_id);
          }
        }
      }
      return {processed, failed};
    });
  }

  return {accept, dispatch, health: at => stats.get(at), nextAt: at => next.get(at).at};
}
