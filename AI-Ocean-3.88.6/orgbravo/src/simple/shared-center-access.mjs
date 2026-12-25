import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {fstatSync, writeSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {openPrivateDb, privateDirectory} from '../runtime/private-db.mjs';
import {transaction} from '../runtime/transaction.mjs';

const day = 24 * 60 * 60 * 1000;
const invitationLifetime = day;
const sessionLifetime = 30 * day;
const permanentExpiry = Number.MAX_SAFE_INTEGER;
const credential = () => randomBytes(32).toString('base64url');
const digest = (kind, value) => createHash('sha256').update(kind + ':').update(value).digest();
const validCredential = value => typeof value === 'string' && value.length === 43 &&
  Buffer.from(value, 'base64url').toString('base64url') === value;
const validId = value => typeof value === 'string' && value.length === 36 &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);

function operatorLabel(label) {
  const trimmed = typeof label === 'string' && label.length <= 160 ? label.trim() : '';
  if (!trimmed || [...trimmed].length > 80 || /[\p{Cc}\p{Cs}\u2028-\u202e\u2066-\u2069]/u.test(label)) {
    throw new Error('操作员标签须为 1 至 80 个字符，且不能包含控制字符');
  }
  return trimmed;
}

export function openSharedAccess(directory, {now = Date.now} = {}) {
  if (typeof directory !== 'string' || !directory.trim() || directory.includes('\0')) {
    throw new Error('请指定共享访问数据目录');
  }
  if (typeof now !== 'function') throw new TypeError('共享访问时钟必须是函数');
  const path = resolve(directory);
  privateDirectory(path, {create: true});
  const db = openPrivateDb(path, 'shared-center-access.sqlite3');

  function currentTime() {
    const time = now();
    if (!Number.isSafeInteger(time) || time < 0 || time > Number.MAX_SAFE_INTEGER - sessionLifetime) {
      throw new RangeError('共享访问时钟返回了无效时间');
    }
    return time;
  }

  try {
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS operator_access (
        id TEXT PRIMARY KEY NOT NULL, label TEXT NOT NULL, issued_at INTEGER NOT NULL,
        invite_digest BLOB UNIQUE, invite_expires_at INTEGER NOT NULL, redeemed_at INTEGER,
        session_digest BLOB UNIQUE, session_expires_at INTEGER, revoked_at INTEGER
      ) STRICT;`);
    const insert = db.prepare(`INSERT INTO operator_access (id, label, issued_at, invite_digest, invite_expires_at)
      VALUES (?, ?, ?, ?, ?)`);
    const exchange = db.prepare(`UPDATE operator_access
      SET invite_digest=NULL, redeemed_at=?, session_digest=?,
          session_expires_at=CASE WHEN invite_expires_at=? THEN invite_expires_at ELSE ? END
      WHERE invite_digest=? AND redeemed_at IS NULL AND revoked_at IS NULL AND invite_expires_at>?
      RETURNING session_expires_at AS expiresAt`);
    const active = db.prepare(`SELECT id, label, session_expires_at AS expiresAt FROM operator_access
      WHERE session_digest=? AND revoked_at IS NULL`);
    const cancel = db.prepare(`UPDATE operator_access SET revoked_at=?, invite_digest=NULL, session_digest=NULL
      WHERE id=? AND revoked_at IS NULL`);
    const entries = db.prepare(`SELECT id, label, issued_at AS issuedAt, invite_expires_at AS expiresAt,
      redeemed_at AS redeemedAt, session_expires_at AS sessionExpiresAt, revoked_at AS revokedAt
      FROM operator_access ORDER BY issued_at DESC, id`);

    return {
      issue(label, options = {}) {
        const name = operatorLabel(label);
        if (options === null || typeof options !== 'object' || Array.isArray(options)) {
          throw new TypeError('签发选项必须是对象');
        }
        const {permanent = false} = options;
        if (typeof permanent !== 'boolean') throw new TypeError('永久签发选项必须是布尔值');
        const id = randomUUID();
        const token = credential();
        const issuedAt = currentTime();
        const expiresAt = permanent ? permanentExpiry : issuedAt + invitationLifetime;
        insert.run(id, name, issuedAt, digest('invite', token), expiresAt);
        return {id, token, expiresAt};
      },
      redeem(token) {
        if (!validCredential(token)) return null;
        const session = credential();
        const inviteDigest = digest('invite', token);
        const sessionDigest = digest('session', session);
        // Take the write lock before reading the clock so waiting cannot extend an invitation.
        return transaction(db, () => {
          const time = currentTime();
          const row = exchange.get(time, sessionDigest, permanentExpiry, time + sessionLifetime, inviteDigest, time);
          return row ? {session, expiresAt: row.expiresAt} : null;
        });
      },
      authorize(session) {
        if (!validCredential(session)) return null;
        const access = active.get(digest('session', session));
        return access && access.expiresAt > currentTime() ? {id: access.id, label: access.label} : null;
      },
      revoke(id) {
        return validId(id) && cancel.run(currentTime(), id).changes === 1;
      },
      list() {
        return entries.all().map(entry => ({...entry}));
      },
      close() {
        if (db.isOpen) db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

const directoryOption = {type: 'string'};
const commands = {
  issue: {directory: directoryOption, label: {type: 'string'}, 'confirm-full-workspace': {type: 'boolean'}},
  list: {directory: directoryOption},
  revoke: {directory: directoryOption, id: {type: 'string'}},
};
const usage = `用法
  issue --directory DIR --label LABEL --confirm-full-workspace
  list --directory DIR
  revoke --directory DIR --id ID`;

function cliArguments(args) {
  const [command, ...options] = args;
  if (!Object.hasOwn(commands, command)) throw new Error(usage);
  let parsed;
  try {
    parsed = parseArgs({args: options, options: commands[command], tokens: true});
  } catch {
    throw new Error(usage);
  }
  const {tokens, values} = parsed;
  if (!values.directory?.trim() || tokens.some(token => token.kind !== 'option') ||
      new Set(tokens.map(token => token.name)).size !== tokens.length) throw new Error(usage);
  return {command, values};
}

function cli(args) {
  const {command, values} = cliArguments(args);
  if (command === 'issue') {
    if (!values['confirm-full-workspace']) throw new Error('签发邀请须明确确认授予整个工作台的访问和账户操作权限');
    operatorLabel(values.label);
    if (process.stdout.isTTY || !fstatSync(1).isFIFO()) throw new Error('请通过非终端管道接收邀请凭据');
  }
  if (command === 'revoke' && !validId(values.id)) throw new Error('请指定有效的操作员 ID');

  process.umask(0o077);
  const access = openSharedAccess(values.directory);
  try {
    if (command === 'list') console.log(JSON.stringify(access.list()));
    if (command === 'revoke') console.log(JSON.stringify({revoked: access.revoke(values.id)}));
    if (command === 'issue') {
      const invitation = access.issue(values.label);
      const output = JSON.stringify(invitation) + '\n';
      try {
        if (writeSync(1, output) !== Buffer.byteLength(output)) throw new Error('邀请输出不完整');
      } catch {
        try {
          access.revoke(invitation.id);
        } catch (error) {
          throw new Error(`邀请输出失败，未能自动撤销操作员 ${invitation.id}`, {cause: error});
        }
        throw new Error('邀请输出失败，已撤销本次邀请');
      }
    }
  } finally {
    access.close();
  }
}

if (import.meta.main) {
  try {
    cli(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
