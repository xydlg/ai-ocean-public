import {closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';

function verify(stat) {
  if (stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('上传目录权限异常');
}

function conflict() {
  throw Object.assign(new Error('回执与请求冲突'), {status: 409});
}

export function openReceipts(stateDir) {
  const dir = join(stateDir, 'uploads');
  mkdirSync(dir, {recursive: true, mode: 0o700});
  const stat = lstatSync(dir);
  verify(stat);
  if (!stat.isDirectory()) throw new Error('上传目录异常');
  const path = join(dir, 'receipts.sqlite');
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const file = fstatSync(fd);
    verify(file);
    if (!file.isFile() || file.nlink !== 1) throw new Error('上传回执异常');
  } finally {
    closeSync(fd);
  }

  const db = new DatabaseSync(path, {timeout: 5000});
  try {
    // 旧版本按列位置写入 uploads。单独记录已确认的写入，保留旧表及唯一约束，便于回滚。
    db.exec(`PRAGMA synchronous=EXTRA;
      PRAGMA fullfsync=ON;
      CREATE TABLE IF NOT EXISTS uploads (
        requestId TEXT PRIMARY KEY,
        jobId TEXT NOT NULL UNIQUE,
        advertiserId TEXT NOT NULL,
        md5 TEXT NOT NULL,
        size INTEGER NOT NULL,
        createdAt INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('UNCERTAIN','SUCCEEDED')),
        material_id TEXT,
        video_id TEXT,
        UNIQUE(advertiserId,md5),
        UNIQUE(advertiserId,material_id)
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS upload_confirmations (
        requestId TEXT PRIMARY KEY REFERENCES uploads(requestId),
        confirmed_at TEXT NOT NULL
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS upload_bindings (
        requestId TEXT PRIMARY KEY REFERENCES uploads(requestId),
        mediaId TEXT NOT NULL,
        mediaVersion TEXT NOT NULL,
        approvalSha256 TEXT NOT NULL,
        approvalExpiresAt INTEGER NOT NULL,
        contentSha256 TEXT NOT NULL
      ) STRICT, WITHOUT ROWID;`);
    const select = 'SELECT uploads.*, confirmed_at FROM uploads LEFT JOIN upload_confirmations USING(requestId)';
    const get = db.prepare(select + ' WHERE requestId=?');
    const bound = db.prepare(select + ' WHERE requestId=? OR jobId=? OR (advertiserId=? AND md5=?)');
    const insert = db.prepare(`INSERT INTO uploads VALUES(?,?,?,?,?,?,'UNCERTAIN',NULL,NULL) ON CONFLICT DO NOTHING`);
    const update = db.prepare(`UPDATE uploads SET status='SUCCEEDED', material_id=?, video_id=?
      WHERE requestId=? AND status='UNCERTAIN'`);
    const confirmWrite = db.prepare('INSERT INTO upload_confirmations VALUES(?,?) ON CONFLICT DO NOTHING');
    const binding = db.prepare('SELECT * FROM upload_bindings WHERE requestId=?');
    const bind = db.prepare('INSERT INTO upload_bindings VALUES(?,?,?,?,?,?)');

    function existing({requestId, jobId, advertiserId, md5, size, proof}) {
      const row = bound.get(requestId, jobId, advertiserId, md5);
      if (row && (row.requestId !== requestId || row.jobId !== jobId || row.advertiserId !== advertiserId ||
        row.md5 !== md5 || row.size !== size)) conflict();
      if (row) {
        const saved = binding.get(requestId);
        if (Boolean(saved) !== Boolean(proof) || saved && (saved.mediaId !== proof.mediaId ||
          saved.mediaVersion !== proof.mediaVersion || saved.approvalSha256 !== proof.approvalSha256 ||
          saved.approvalExpiresAt !== proof.approvalExpiresAt || saved.contentSha256 !== proof.contentSha256)) conflict();
      }
      return row;
    }

    function commit(run) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = run();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }

    return {
      dir, close: () => db.close(), find: id => get.get(id), existing,
      reserve({requestId, jobId, advertiserId, md5, size, createdAt, proof}) {
        return commit(() => {
          const fresh = insert.run(requestId, jobId, advertiserId, md5, size, createdAt).changes === 1;
          if (fresh && proof) bind.run(requestId, proof.mediaId, proof.mediaVersion, proof.approvalSha256,
            proof.approvalExpiresAt, proof.contentSha256);
          return fresh;
        });
      },
      confirm(requestId, {material_id, video_id, confirmed_at = null}) {
        // 并发查询可能先命中。只有相同素材的直接写入响应可以补充确认时间。
        return commit(() => {
          update.run(material_id, video_id, requestId);
          if (confirmed_at !== null) confirmWrite.run(requestId, confirmed_at);
          const row = get.get(requestId);
          if (row.material_id !== material_id || row.video_id !== video_id) conflict();
          return row;
        });
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
