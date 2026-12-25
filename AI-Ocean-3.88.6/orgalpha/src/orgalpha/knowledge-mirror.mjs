import {createHash} from 'node:crypto';
import {readTransaction, transaction} from '../runtime/transaction.mjs';
import {hasFields, isFingerprint} from './server-config.mjs';
import {teamError} from './team-policy.mjs';

const packetBytes = 45 * 1024;
const maxBatchBytes = 516 * 1024;
const uploadIdleMs = 30 * 60_000;
const empty = {version: 0, hash: '', rows: 0, updatedAt: null};
const fields = ['action', 'version', 'previous', 'hash', 'rows', 'size', 'offset', 'data'];
const invalid = () => teamError(400, '知识库备份分片无效。');
const conflict = () => teamError(409, '中心知识库备份版本已变化，请核对本机数据。');
const positive = n => Number.isSafeInteger(n) && n > 0;
const offsetValid = n => Number.isSafeInteger(n) && n >= 0 && n < maxBatchBytes && n % packetBytes === 0;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const roomMirror = principal => digest(JSON.stringify(['td_knowledge_mirror', 'orgalpha', 'ad', 'room', principal]));
const branchFields = ['branch', 'legacy'];
const anchorFields = ['version', 'hash', 'rows', 'updatedAt'];

function decode(packet, branch) {
  if (!hasFields(packet, fields, branch ? branchFields : []) || !positive(packet.version) || !positive(packet.rows) ||
      !isFingerprint(packet.hash) || !(packet.version === 1 ? packet.previous === '' : isFingerprint(packet.previous)) ||
      !positive(packet.size) || packet.size > maxBatchBytes || !offsetValid(packet.offset) || packet.offset >= packet.size ||
      typeof packet.data !== 'string' || packet.data.length > packetBytes * 4 / 3) throw invalid();
  const data = Buffer.from(packet.data, 'base64');
  if (data.length !== Math.min(packetBytes, packet.size - packet.offset) || data.toString('base64') !== packet.data) {
    throw invalid();
  }
  return data;
}

export function createKnowledgeMirror({db, now}) {
  db.exec(`CREATE TABLE IF NOT EXISTS td_knowledge_mirror (
    principal TEXT NOT NULL, version INTEGER NOT NULL, previous TEXT NOT NULL, hash TEXT NOT NULL,
    rows INTEGER NOT NULL, updatedAt INTEGER NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL,
    PRIMARY KEY(principal,version)
  ) STRICT, WITHOUT ROWID`);
  const latest = db.prepare(`SELECT version,hash,rows,updatedAt FROM td_knowledge_mirror
    WHERE principal=? AND length(data)=size ORDER BY version DESC LIMIT 1`);
  const progress = db.prepare(`SELECT hash,length(data) AS offset FROM td_knowledge_mirror
    WHERE principal=? AND version=? AND length(data)<size`);
  const batch = db.prepare('SELECT * FROM td_knowledge_mirror WHERE principal=? AND version=?');
  const exists = db.prepare('SELECT 1 FROM td_knowledge_mirror WHERE principal=? LIMIT 1');
  const history = db.prepare('SELECT * FROM td_knowledge_mirror WHERE principal=? ORDER BY version');
  const insert = db.prepare('INSERT INTO td_knowledge_mirror VALUES(?,?,?,?,?,?,?,?)');
  const extend = db.prepare(`UPDATE td_knowledge_mirror SET data=?,updatedAt=?
    WHERE principal=? AND version=? AND length(data)<size`);
  const expire = db.prepare(`DELETE FROM td_knowledge_mirror
    WHERE principal=? AND version=? AND length(data)<size AND updatedAt<=?`);
  const read = db.prepare(`SELECT version,hash,rows,size,substr(data,CASE WHEN version=? THEN ?+1 ELSE 1 END,?) AS data
    FROM td_knowledge_mirror WHERE principal=? AND version>=? AND length(data)=size ORDER BY version LIMIT 128`);

  function status(principal) {
    const head = latest.get(principal) ?? empty;
    return {...head, upload: progress.get(principal, head.version + 1) ?? null};
  }

  function anchor(principal) {
    const head = latest.get(principal);
    if (head?.rows !== 1 || progress.get(principal, head.version + 1)) throw conflict();
    return head;
  }

  function select(principal, request, branch) {
    const target = roomMirror(principal);
    const started = exists.get(target);
    if (!branch) {
      if (started && request.action === 'mirrorPut') throw conflict();
      return principal;
    }
    if (!hasFields(request.legacy, anchorFields, [])) throw invalid();
    const head = anchor(principal);
    if (anchorFields.some(field => request.legacy[field] !== head[field])) throw conflict();
    if (started) return target;
    if (request.action !== 'mirrorPut' || request.version !== 1 || request.offset !== 0) throw conflict();
    // 首次分支在写事务中核对旧链。后续分片只比较冻结的旧链头。
    let version = 0, previous = '';
    for (const row of history.iterate(principal)) {
      if (row.version !== ++version || row.previous !== previous || row.rows !== 1 || row.size > packetBytes ||
          row.size !== row.data.length || digest(row.data) !== row.hash) throw conflict();
      previous = row.hash;
    }
    if (version !== head.version || previous !== head.hash) throw conflict();
    return target;
  }

  function put(principal, packet, part) {
    const {version, previous, hash, rows, size, offset} = packet;
    const at = now();
    let existing = batch.get(principal, version);
    if (existing && !packet.branch && existing.hash !== hash && offset === 0 &&
        expire.run(principal, version, at - uploadIdleMs).changes) existing = null;
    if (existing && (existing.hash !== hash || existing.previous !== previous ||
        existing.size !== size || existing.rows !== rows)) throw conflict();
    const start = existing?.data.length ?? 0;
    if (offset < start && part.equals(existing.data.subarray(offset, offset + part.length))) {
      return {hash, offset: offset + part.length, updatedAt: existing.updatedAt};
    }
    const head = latest.get(principal) ?? empty;
    if (version !== head.version + 1 || previous !== head.hash || offset !== start ||
        rows < head.rows || rows > head.rows + 128) throw conflict();
    const data = existing ? Buffer.concat([existing.data, part]) : part;
    if (data.length === size && createHash('sha256').update(data).digest('hex') !== hash) throw invalid();
    if (existing) extend.run(data, at, principal, version);
    else insert.run(principal, version, previous, hash, rows, at, size, data);
    return {hash, offset: data.length, updatedAt: at};
  }

  return (grant, request) => {
    const principal = grant?.principal;
    if (!isFingerprint(principal) || grant.administrator !== true) throw teamError(403, '本机没有知识库备份权限。');
    const branch = Object.hasOwn(request ?? {}, 'branch');
    if (branch && request.branch !== 'ad-room') throw invalid();
    if (request?.action === 'mirrorStatus' && hasFields(request, ['action'], branch ? ['branch'] : [])) {
      return readTransaction(db, () => {
        if (!branch) return status(principal);
        const target = roomMirror(principal);
        if (!exists.get(target)) return {...status(principal), legacy: null};
        return {...status(target), legacy: anchor(principal)};
      });
    }
    if (request?.action === 'mirrorPut') {
      const part = decode(request, branch);
      return transaction(db, () => put(select(principal, request, branch), request, part));
    }
    if (request?.action === 'mirrorRead' && hasFields(request, ['action', 'version', 'offset'], branch ? branchFields : []) &&
        positive(request.version) && offsetValid(request.offset)) {
      return readTransaction(db, () => readPage(select(principal, request, branch), request));
    }
    function readPage(principal, request) {
      const {version, offset} = request;
      const pieces = [];
      let bytes = 0;
      for (const row of read.iterate(version, offset, packetBytes, principal, version)) {
        if (row.version !== version + pieces.length || !row.data.length) throw conflict();
        const piece = {...row, data: Buffer.from(row.data).toString('base64')};
        bytes += Buffer.byteLength(JSON.stringify(piece)) + 1;
        if (bytes > 62 * 1024) break;
        pieces.push(piece);
        if (row.data.length + (row.version === version ? offset : 0) < row.size) break;
      }
      if (!pieces.length) throw conflict();
      return {pieces};
    }
    throw invalid();
  };
}
