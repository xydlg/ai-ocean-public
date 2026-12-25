import {createHmac} from 'node:crypto';
import {transaction} from '../runtime/transaction.mjs';
import {adviceStorage} from './advice.mjs';
import {clientError} from './client-analysis.mjs';
import {normalizeEvent} from './agent-event.mjs';
import {isFingerprint} from './client-validation.mjs';

const transient = new Set([408, 423, 425, 429]);
const corrupt = -1, invalidReply = -2, timeout = -3, disconnected = -4;
const permanent = code => code === corrupt || code >= 400 && code < 500 && !transient.has(code);

function errorCode(error, fallback) {
  const code = error?.status ?? error?.statusCode;
  if (Number.isInteger(code) && code >= 400 && code < 600) return code;
  if (error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT') return timeout;
  return fallback;
}

function message(code) {
  if (code === null) return null;
  if (code === corrupt) return '本机事件未通过完整性核验，已停止上传。';
  if (code === invalidReply) return '中心未返回有效的接收回执，稍后重试。';
  if (code === timeout) return '上传超时，稍后重试。';
  if (code === disconnected) return '未能连接中心，稍后重试。';
  return permanent(code) ? `中心拒绝接收事件（HTTP ${code}），已停止重试。` :
    `中心暂时无法接收事件（HTTP ${code}），稍后重试。`;
}

export function createAgentOutbox({db, scope, now}) {
  if (!isFingerprint(scope) || typeof now !== 'function') throw clientError(503, '本机事件队列的设备范围或时钟无效。');
  const key = createHmac('sha256', Buffer.from(scope, 'hex')).update('orgalpha/agent-outbox/v1').digest();
  const digest = (...parts) => createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex');
  const owner = digest('owner');
  const vault = adviceStorage(digest('vault'));
  const reference = event => event.referenceId ? digest('id', event.referenceId) : '';
  db.exec(`
    PRAGMA busy_timeout=3000;
    PRAGMA secure_delete=ON;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS agent_outbox_ids (
      token TEXT PRIMARY KEY, fingerprint TEXT NOT NULL
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS agent_outbox (
      seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, token TEXT NOT NULL, payload BLOB NOT NULL,
      failures INTEGER NOT NULL DEFAULT 0, retryAt INTEGER DEFAULT 0, failedAt INTEGER, code INTEGER, referenceToken TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS agent_outbox_order ON agent_outbox(owner,seq);
    CREATE INDEX IF NOT EXISTS agent_outbox_token ON agent_outbox(owner,token);
  `);
  const prior = db.prepare('SELECT fingerprint FROM agent_outbox_ids WHERE token=?');
  transaction(db, () => {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('agent_outbox') WHERE name='referenceToken'").get()) {
      db.exec('ALTER TABLE agent_outbox ADD COLUMN referenceToken TEXT');
    }
    db.exec('CREATE INDEX IF NOT EXISTS agent_outbox_reference ON agent_outbox(referenceToken,owner)');
    // 仅旧版记录的引用摘要为 NULL。补齐时给可能早于前序送达的 409 复盘一次重新核验机会。
    const legacy = db.prepare('SELECT seq,token,payload,code FROM agent_outbox WHERE owner=? AND referenceToken IS NULL LIMIT 1');
    const link = db.prepare('UPDATE agent_outbox SET referenceToken=? WHERE seq=?');
    const resume = db.prepare('UPDATE agent_outbox SET retryAt=0,failedAt=NULL,code=NULL WHERE seq=? AND retryAt IS NULL');
    for (let row = legacy.get(owner); row; row = legacy.get(owner)) {
      let event;
      try { event = vault.open(row.token, 1, row.payload); }
      catch { link.run('', row.seq); continue; }
      const token = reference(event);
      link.run(token, row.seq);
      if (row.code === 409 && event.kind === 'review' && token && token !== row.token && prior.get(token)) {
        resume.run(row.seq);
      }
    }
  });
  const remember = db.prepare('INSERT INTO agent_outbox_ids VALUES(?,?)');
  const append = db.prepare('INSERT INTO agent_outbox(owner,token,payload,referenceToken) VALUES(?,?,?,?)');
  const next = db.prepare(`SELECT seq,token,payload,failures FROM agent_outbox e
    WHERE e.owner=? AND e.seq>? AND e.retryAt<=? AND NOT EXISTS (
      SELECT 1 FROM agent_outbox p WHERE p.owner=e.owner AND p.token=e.referenceToken AND p.seq<e.seq
    ) ORDER BY e.seq LIMIT 1`);
  const blocked = db.prepare('SELECT code FROM agent_outbox WHERE owner=? AND token=? AND retryAt IS NULL');
  const retry = db.prepare('UPDATE agent_outbox SET retryAt=0 WHERE owner=? AND token=? AND code=403 AND retryAt IS NULL');
  const remove = db.prepare('DELETE FROM agent_outbox WHERE owner=? AND seq=? AND token=?');
  const fail = db.prepare(`UPDATE agent_outbox SET failures=failures+1,retryAt=?,failedAt=?,code=?
    WHERE owner=? AND seq=? AND token=? AND retryAt IS NOT NULL AND (failures=? OR ? IS NULL)`);
  const summary = db.prepare(`WITH RECURSIVE stopped AS (
      SELECT seq,token FROM agent_outbox WHERE owner=$owner AND retryAt IS NULL
      UNION ALL
      SELECT e.seq,e.token FROM stopped p CROSS JOIN agent_outbox e
      WHERE e.owner=$owner AND e.referenceToken=p.token AND e.seq>p.seq AND e.retryAt IS NOT NULL
    )
    SELECT count(*) AS total, (SELECT count(*) FROM stopped) AS blocked,
      (SELECT code FROM agent_outbox WHERE owner=$owner AND failedAt IS NOT NULL ORDER BY failedAt DESC,seq DESC LIMIT 1) AS code
    FROM agent_outbox WHERE owner=$owner`);

  function enqueue(event) {
    if (db.isTransaction) throw clientError(503, '本机事件需要独立提交。');
    const fingerprint = digest('content', JSON.stringify(normalizeEvent(event)));
    const token = digest('id', event.id);
    return transaction(db, () => {
      const saved = prior.get(token);
      if (saved) {
        if (saved.fingerprint !== fingerprint) throw clientError(409, '同一事件编号对应的内容不一致。');
        return {duplicate: true};
      }
      remember.run(token, fingerprint);
      append.run(owner, token, vault.seal(token, 1, event), reference(event));
      return {duplicate: false};
    });
  }

  function status() {
    const {total, blocked, code} = summary.get({owner});
    return {pending: total - blocked, blocked, lastError: message(code)};
  }

  async function flush(send, signal, limit = 20) {
    if (typeof send !== 'function' || !Number.isSafeInteger(limit) || limit < 0) throw new TypeError('事件上传参数无效。');
    if (db.isTransaction) throw clientError(503, '本机事件上传需要独立提交。');
    const stats = {accepted: 0, duplicates: 0, deferred: 0, blocked: 0};
    function record(row, code) {
      const at = now();
      const blocked = permanent(code);
      const retryAt = blocked ? null : at + Math.min(300_000, 5000 * 2 ** row.failures);
      const result = fail.run(retryAt, at, code, owner, row.seq, row.token, row.failures, retryAt);
      if (result.changes) stats[blocked ? 'blocked' : 'deferred']++;
    }

    let cursor = 0;
    for (let i = 0; i < limit && !signal?.aborted; i++) {
      const row = next.get(owner, cursor, now());
      if (!row) break;
      cursor = row.seq;
      let event, receipt;
      try { event = vault.open(row.token, 1, row.payload); }
      catch { record(row, corrupt); continue; }
      try { receipt = await send(event, signal); }
      catch (error) { record(row, errorCode(error, disconnected)); continue; }
      const error = errorCode(receipt, null);
      if (error || receipt?.accepted !== true || typeof receipt.duplicate !== 'boolean') {
        record(row, error ?? invalidReply);
        continue;
      }
      remove.run(owner, row.seq, row.token);
      stats.accepted++;
      if (receipt.duplicate) stats.duplicates++;
    }
    return stats;
  }

  function retryDenied(id) {
    const token = digest('id', id);
    const code = blocked.get(owner, token)?.code;
    if (code === 403) retry.run(owner, token);
    else if (code) throw clientError(code > 0 ? code : 503, message(code));
  }
  return {enqueue, flush, status, retryDenied};
}
