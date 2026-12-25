import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

function checkKey(requestId, step) {
  if (typeof requestId !== 'string' || !/^[1-9][0-9]{0,31}$/u.test(requestId) || ![1, 2].includes(step)) {
    throw new TypeError('调控请求号或步骤无效');
  }
}

function fingerprint(command) {
  if (!command || typeof command !== 'object' || Array.isArray(command)) throw new TypeError('调控命令无效');
  const fields = Object.keys(command).sort();
  if (!fields.length || fields.some(key => {
    const value = command[key];
    return typeof value !== 'string' && typeof value !== 'boolean' && !Number.isSafeInteger(value);
  })) throw new TypeError('调控命令须为不含运行时对象的标量字段');
  return createHash('sha256').update(JSON.stringify(command, fields)).digest('hex');
}

function conflict() {
  throw Object.assign(new Error('调控请求与原操作或当前回执状态不符'), {status: 409});
}

export function openControlLedger(path) {
  const db = new DatabaseSync(path, {timeout: 5_000});
  try {
    if (!db.location()) throw new TypeError('调控账本必须使用持久化文件');
    db.exec(`
      PRAGMA synchronous=EXTRA;
      PRAGMA fullfsync=ON;
      CREATE TABLE IF NOT EXISTS control_receipt (
        requestId TEXT NOT NULL,
        step INTEGER NOT NULL CHECK(step IN (1, 2)),
        commandHash TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending', 'accepted', 'rejected', 'uncertain', 'verified')),
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL,
        PRIMARY KEY(requestId, step)
      ) STRICT, WITHOUT ROWID;
    `);
    const read = db.prepare('SELECT * FROM control_receipt WHERE requestId=? AND step=?');
    const insert = db.prepare(`INSERT INTO control_receipt VALUES(?, ?, ?, 'pending', ?, ?)
      ON CONFLICT(requestId, step) DO NOTHING`);
    const update = db.prepare(`UPDATE control_receipt SET state=?, updatedAt=?
      WHERE requestId=? AND step=? AND commandHash=? AND updatedAt<=?
      AND (state='pending' OR (state IN ('accepted', 'uncertain') AND ?='verified'))`);

    function lookup({requestId, step}) {
      checkKey(requestId, step);
      const row = read.get(requestId, step);
      if (!row) return null;
      const {state, createdAt, updatedAt} = row;
      return {state, createdAt, updatedAt};
    }

    function reserve({requestId, step, command, now}) {
      checkKey(requestId, step);
      if (!Number.isSafeInteger(now) || now < 0) throw new TypeError('调控时间无效');
      const hash = fingerprint(command);
      if (step === 2) {
        const first = read.get(requestId, 1);
        if (first?.state !== 'verified' || first.updatedAt > now || now - first.createdAt > 60_000 ||
            command.edition !== 'marketing' ||
            command.layer !== 'project' || command.enabled !== true ||
            first.commandHash !== fingerprint({...command, layer: 'promotion'})) conflict();
      }
      // 独立连接上的单条插入先提交，只有插入成功的调用方可以发送。
      if (insert.run(requestId, step, hash, now, now).changes === 1) return {fresh: true, state: 'pending'};
      const row = read.get(requestId, step);
      if (row?.commandHash !== hash) conflict();
      return {fresh: false, state: row.state};
    }

    function settle({requestId, step, command, now, state}) {
      checkKey(requestId, step);
      if (!Number.isSafeInteger(now) || now < 0) throw new TypeError('调控时间无效');
      if (!['accepted', 'rejected', 'uncertain', 'verified'].includes(state)) throw new TypeError('回执状态无效');
      const hash = fingerprint(command);
      if (!update.run(state, now, requestId, step, hash, now, state).changes) {
        const row = read.get(requestId, step);
        if (row?.commandHash !== hash || row.state !== state) conflict();
      }
      return {state};
    }

    return {reserve, settle, lookup, close() { if (db.isOpen) db.close(); }};
  } catch (error) {
    db.close();
    throw error;
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

export function bindEvidence(command, evidence) {
  const evidenceHash = createHash('sha256').update(JSON.stringify(canonical(evidence))).digest('hex');
  return {...command, evidenceHash};
}
