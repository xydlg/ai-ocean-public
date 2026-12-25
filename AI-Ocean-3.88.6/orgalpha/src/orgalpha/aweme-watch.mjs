import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { openPrivateDb, privateDirectory } from '../runtime/private-db.mjs';
import { clientError } from './client-analysis.mjs';
import { handle, label } from './client-validation.mjs';
import { hasFields, isAccountId, isAccountList, isFingerprint, maxAccounts } from './client-validation.mjs';

const filename = 'aweme-watch.sqlite';
const unavailable = () => clientError(503, '本机抖音号关注设置不可用，请检查数据目录。');
const stale = () => clientError(409, '抖音号关注设置已变化，请刷新后重新选择。');

export function monitoredAwemes(state, configuredIds) {
  const visible = new Map(), byId = new Map();
  function add(row) {
    const { awemeId } = row;
    const item = byId.get(awemeId) ?? { awemeId };
    item.name ??= label(row.name);
    const anchorName = label(row.anchorName);
    if (anchorName) item.anchorName ??= anchorName;
    byId.set(awemeId, item);
  }
  for (const account of state.accounts) {
    if (!isAccountId(account?.accountId) || account.company !== undefined && account.company !== 'orgalpha') continue;
    const invalid = new Set();
    visible.set(account.accountId, invalid);
    if (!Array.isArray(account.awemes)) continue;
    for (const row of account.awemes) {
      if (!handle(row?.awemeId)) continue;
      if (row.valid === false) invalid.add(row.awemeId);
      else add(row);
    }
  }
  for (const room of state.rooms) {
    if (!handle(room?.awemeId) || room.company !== undefined && room.company !== 'orgalpha' ||
        !isAccountList(room.accountIds) || !room.accountIds.length ||
        room.accountIds.some(id => !visible.has(id) || visible.get(id).has(room.awemeId))) continue;
    add(room);
  }
  let monitored = state.monitoredAwemeIds ?? configuredIds;
  if (monitored === undefined && state.accounts.some(account => account?.collectionStatus !== undefined)) {
    monitored = state.rooms.map(room => room.awemeId);
  }
  const ids = monitored === undefined ? byId.keys() : new Set(monitored);
  const rows = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (row) rows.push({ ...row, name: row.name ?? id });
  }
  return rows;
}

function authorized(scope, monitoredAwemes) {
  if (!isFingerprint(scope) || !Array.isArray(monitoredAwemes)) throw unavailable();
  const ids = new Set();
  for (const row of monitoredAwemes) {
    if (!handle(row?.awemeId)) throw clientError(503, '当前抖音号清单不可用，请刷新后重试。');
    ids.add(row.awemeId);
  }
  return ids;
}

function validIds(ids) {
  return Array.isArray(ids) && Array.from(ids).every(handle) && new Set(ids).size === ids.length;
}

function load(db, scope) {
  const row = db?.prepare('SELECT version, selected, retained FROM aweme_watch WHERE scope=?').get(scope);
  if (!row) return { version: 0, selected: [], ids: [] };
  const selected = JSON.parse(row.selected);
  const retained = JSON.parse(row.retained);
  if (!Number.isSafeInteger(row.version) || row.version < 1 || !Array.isArray(selected) ||
      selected.length > maxAccounts || !Array.isArray(retained)) throw unavailable();
  const ids = [...selected, ...retained];
  if (!validIds(ids)) throw unavailable();
  return { version: row.version, selected, ids };
}

function withStore(directory, readOnly, run) {
  let db;
  try {
    if (!privateDirectory(directory)) throw unavailable();
    const create = !readOnly && !lstatSync(join(directory, filename), { throwIfNoEntry: false });
    db = openPrivateDb(directory, filename, { readOnly });
    if (create) db.exec(`CREATE TABLE IF NOT EXISTS aweme_watch (
      scope TEXT PRIMARY KEY, version INTEGER NOT NULL, selected TEXT NOT NULL, retained TEXT NOT NULL
    ) STRICT`);
    if (!readOnly) db.exec('BEGIN IMMEDIATE');
    const result = run(db);
    if (!readOnly) db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db?.isTransaction) db.exec('ROLLBACK');
    if (error.errcode === 5) throw clientError(409, '其他窗口正在设置关注，请稍后重试。');
    if (error.status) throw error;
    throw unavailable();
  } finally { db?.close(); }
}

export function readAwemeWatch({ directory, scope, monitoredAwemes }) {
  const allowed = authorized(scope, monitoredAwemes);
  return withStore(directory, true, db => {
    const { version, ids } = load(db, scope);
    return { watchAwemeIds: ids.filter(id => allowed.has(id)), watchRevision: version };
  });
}

export function saveAwemeWatch({ directory, scope, monitoredAwemes, body }) {
  if (!hasFields(body, ['awemeIds', 'version'], []) || !Number.isSafeInteger(body.version) || body.version < 0 ||
      !Array.isArray(body.awemeIds) || body.awemeIds.length > maxAccounts || !validIds(body.awemeIds)) {
    throw clientError(400, '请核对关注的抖音号列表和版本。');
  }
  const allowed = authorized(scope, monitoredAwemes);
  const { awemeIds, version } = body;
  if (awemeIds.some(id => !allowed.has(id))) throw clientError(403, '抖音号不在当前可关注范围内。');
  return withStore(directory, false, db => {
    const current = load(db, scope);
    const selected = JSON.stringify(awemeIds);
    if (current.version === version + 1 && JSON.stringify(current.selected) === selected) return { ok: true };
    if (current.version !== version) throw stale();
    if (!Number.isSafeInteger(version + 1)) throw unavailable();
    const retained = current.ids.filter(id => !allowed.has(id));
    db.prepare(`INSERT INTO aweme_watch (scope, version, selected, retained) VALUES (?, ?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET version=excluded.version, selected=excluded.selected, retained=excluded.retained`)
      .run(scope, version + 1, selected, JSON.stringify(retained));
    return { ok: true };
  });
}
