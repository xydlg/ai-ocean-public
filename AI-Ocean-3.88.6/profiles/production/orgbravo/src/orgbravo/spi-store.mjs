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

  const stats = db.prepare(`
    SELECT COUNT(*) FILTER (WHERE completed_at IS NULL) AS pending,
           COUNT(*) FILTER (WHERE completed_at IS NULL AND attempts > 0) AS retrying,
           MAX(received_at) AS lastReceivedAt,
           MAX(completed_at) AS lastCompletedAt
    FROM orgbravo_spi_inbox WHERE expires_at > ?
  `);
  return {health: at => ({...stats.get(at), configuredTasks: 0, closed: false, lastErrorAt: null})};
}
