import {readTransaction, transaction} from '../runtime/transaction.mjs';
import {recent} from './center-reports.mjs';
import {handle} from './ocean-data.mjs';
import {activeRoomLeases} from './safety-room.mjs';
import {hasFields, isAccountList} from './server-config.mjs';

export const awemeVerificationMs = 60_000;
const reject = (status, publicMessage) => Object.assign(new Error(publicMessage), {status, publicMessage});
const invalid = () => reject(400, '请核对抖音号、采集开关和广告户列表');
const denied = () => reject(403, '抖音号或广告户不在当前有效授权范围内，请刷新后核对');
const activity = new Map([
  ['td_managed_lease', `SELECT accountId,roomId,json_extract(scope,'$.awemeId') AS awemeId
    FROM td_managed_lease WHERE leaseUntil>$at AND expiresAt>$at AND json_extract(scope,'$.roomLeaseId') IS NULL`],
  ['td_control_receipt', `SELECT accountId,json_extract(plan,'$.identity.roomId') AS roomId,
    json_extract(plan,'$.identity.awemeId') AS awemeId FROM td_control_receipt
    WHERE state IN ('granted','checking','pending') AND (state<>'granted' OR expiresAt>$at AND revokedAt IS NULL)`],
  ['td_safety_policy', `SELECT accountId,roomId,json_extract(sample,'$.identity.awemeId') AS awemeId,
    json_extract(sample,'$.identity.ids') AS linked FROM td_safety_policy WHERE expiresAt>$at`],
  ['td_safety_grant', `SELECT accountId,roomId,json_extract(plan,'$.identity.awemeId') AS awemeId
    FROM td_safety_grant WHERE status IN ('armed','checking','pending') AND (status<>'armed' OR expiresAt>$at)`],
]);

function* activityRows(db, at) {
  for (const {accountId, roomId, awemeId} of activeRoomLeases(db, at)) {
    yield {accountId, roomId, awemeId, linked: []};
  }
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  for (const [table, sql] of activity) {
    if (!exists.get(table)) continue;
    for (const row of db.prepare(sql).iterate({at})) {
      yield {...row, linked: row.linked ? JSON.parse(row.linked) : []};
    }
  }
}

function requireIdle(db, rooms, awemeId, affected, at) {
  const roomIds = new Set(), accountIds = new Set(affected);
  for (const room of rooms) {
    if (room.awemeId !== awemeId && !room.accountIds.some(id => affected.has(id))) continue;
    roomIds.add(room.roomId);
    for (const id of room.accountIds) accountIds.add(id);
  }
  for (const row of activityRows(db, at)) {
    if (row.awemeId === awemeId || roomIds.has(row.roomId) || accountIds.has(row.accountId) ||
        row.linked.some(id => affected.has(id))) {
      throw reject(409, '相关抖音号、场次或广告户仍有托管、风控授权或未决操作，请先处理后再修改采集范围');
    }
  }
}

function authorizations(db, ids) {
  const query = db.prepare(`SELECT accountId,json_extract(data,'$.awemes') AS value FROM td_center_account
    WHERE accountId IN (SELECT value FROM json_each(?))`);
  const result = new Map();
  for (const {accountId, value} of query.iterate(JSON.stringify(ids))) result.set(accountId, JSON.parse(value));
  if (result.size !== ids.length) throw reject(503, '授权目录已变化，请重新加载');
  return result;
}

function officialLink(row, id) {
  return row.valid !== false && (row.company == null || row.company === 'orgalpha') &&
    (row.accountId == null || row.accountId === id);
}

function catalog(db, accounts, center, discovery) {
  const history = authorizations(db, accounts.map(row => row.accountId));
  return accounts.map(({accountId, name, awemes}) => {
    const valid = new Set(awemes.filter(row => officialLink(row, accountId)).map(row => row.awemeId));
    const {at, rows, checkedAt, failures, limited, failedAt} = history.get(accountId);
    const batchAt = center.awemeBatchAt(accountId, at);
    const row = {accountId, name, verifiedAt: at ?? null, ...(batchAt > at && {batchAt}),
      awemes: rows.map(({awemeId, name}) => ({awemeId, name, valid: !failures && !limited && valid.has(awemeId)}))};
    if (discovery) {
      row.failed = !!(failures || limited);
      row.verification = {source: 'center', attemptedAt: Math.max(at ?? 0, checkedAt ?? 0) || null,
        succeededAt: row.verifiedAt, failedAt: row.failed ? checkedAt ?? null : failedAt ?? null};
    }
    return row;
  });
}

function unresolvedFailures(db, authorized, failures, at) {
  const pending = new Set();
  if (!failures?.size) return pending;
  for (const id of failures.keys()) if (authorized.has(id)) pending.add(id);
  if (!pending.size) return pending;
  const query = db.prepare(`SELECT accountId,json_extract(data,'$.awemes.at') AS verifiedAt FROM td_center_account
    WHERE accountId IN (SELECT value FROM json_each(?))`);
  for (const {accountId, verifiedAt} of query.iterate(JSON.stringify([...pending]))) {
    if (Number.isSafeInteger(verifiedAt) && verifiedAt <= at && verifiedAt > failures.get(accountId)) pending.delete(accountId);
  }
  return pending;
}

function verificationDue(db, ids, awemeId, at, center) {
  if (!ids.length) return [];
  if (!center && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='td_center_account'").get()) {
    throw reject(503, '授权目录尚未就绪');
  }
  const history = authorizations(db, ids);
  return ids.filter(id => {
    const source = history.get(id);
    if (!source.rows.some(row => row.awemeId === awemeId && officialLink(row, id))) throw denied();
    const verifiedAt = center?.awemeBatchAt(id, source.at) ?? source.at;
    return source.failures || source.limited || !recent(verifiedAt, at, awemeVerificationMs);
  });
}

function refreshIds(request, accounts) {
  if (request.all === true && hasFields(request, ['action', 'all'], [])) {
    if (!accounts.length) throw denied();
    return accounts.map(row => row.accountId);
  }
  if (!hasFields(request, ['action', 'accountIds'], []) || !isAccountList(request.accountIds) ||
      !request.accountIds.length) throw invalid();
  const allowed = new Set(accounts.map(row => row.accountId));
  if (request.accountIds.some(id => !allowed.has(id))) throw denied();
  return request.accountIds;
}

function validSubset(subset, ids) {
  if (!isAccountList(subset)) return false;
  const selected = new Set(ids);
  return subset.every(id => selected.has(id));
}

function entry({awemeId, enabled, accountIds, current}) {
  const ids = JSON.parse(accountIds);
  if (!handle(awemeId) || ![0, 1].includes(enabled) || !isAccountList(ids) || !ids.length) {
    throw new Error('中心保存的采集范围无效');
  }
  const result = {awemeId, enabled: enabled === 1, accountIds: ids};
  const audit = JSON.parse(current);
  if (audit?.awemeId !== awemeId || audit.enabled !== result.enabled ||
      JSON.stringify(audit.accountIds) !== JSON.stringify(ids) ||
      audit.manualAccountIds !== undefined && !validSubset(audit.manualAccountIds, ids)) {
    throw new Error('中心保存的手动选户与采集范围不一致');
  }
  if (audit.manualAccountIds?.length) result.manualAccountIds = audit.manualAccountIds;
  return result;
}

function installed(db) {
  const {count} = db.prepare(`SELECT count(*) AS count FROM sqlite_schema WHERE type='table' AND
    name IN ('td_selection','td_selection_account','td_selection_audit')`).get();
  if (count !== 0 && count !== 3) throw new Error('采集范围数据表不完整');
  return count === 3;
}

function affectedAccounts(before, after) {
  if (before?.enabled && after?.enabled &&
      JSON.stringify(before.accountIds) === JSON.stringify(after.accountIds) &&
      JSON.stringify(before.manualAccountIds ?? []) === JSON.stringify(after.manualAccountIds ?? [])) return new Set();
  return new Set([...(before?.enabled ? before.accountIds : []), ...(after?.enabled ? after.accountIds : [])]);
}

function selectionHistory(db) {
  const changes = db.prepare(`SELECT version,at,awemeId,previous,current FROM td_selection_audit
    WHERE version>? ORDER BY version`);
  let version = 0;
  const accounts = new Map();
  function refresh(accountId) {
    const save = !db.isTransaction;
    const history = save ? accounts : new Map();
    if (!save && accounts.has(accountId)) history.set(accountId, structuredClone(accounts.get(accountId)));
    // 旧回执只有整户时间戳。按写入顺序还原同毫秒内的连续改选，避免把停采重选当成未变。
    for (const row of changes.iterate(version)) {
      const affected = affectedAccounts(JSON.parse(row.previous), JSON.parse(row.current));
      for (const id of affected) {
        if (!save && id !== accountId) continue;
        const account = history.get(id) ?? {at: -Infinity, since: new Map()};
        account.at = Math.max(account.at + 1, row.at);
        account.since.set(row.awemeId, account.at);
        history.set(id, account);
      }
      if (save) version = row.version;
    }
    return history.get(accountId);
  }
  return (accountId, previousAt, selectedAt, handles) => {
    let account = accounts.get(accountId);
    if (account?.at !== selectedAt) account = refresh(accountId);
    if (account?.at !== selectedAt) return new Set();
    return new Set([...handles].filter(id => account.since.get(id) <= previousAt));
  };
}

function selectionStore(db) {
  const revision = db.prepare('SELECT coalesce(max(version),0) AS version FROM td_selection_audit');
  const query = `SELECT s.*, (SELECT current FROM td_selection_audit WHERE awemeId=s.awemeId
    ORDER BY version DESC LIMIT 1) AS current FROM td_selection AS s`;
  const rows = db.prepare(query + ' ORDER BY awemeId');
  const active = db.prepare(query + ' WHERE enabled=1 ORDER BY awemeId');
  const saved = db.prepare(query + ' WHERE awemeId=?');
  const write = db.prepare(`INSERT INTO td_selection VALUES(?,?,?) ON CONFLICT(awemeId) DO UPDATE SET
    enabled=excluded.enabled, accountIds=excluded.accountIds`);
  const remove = db.prepare('DELETE FROM td_selection WHERE awemeId=?');
  const audit = db.prepare('INSERT INTO td_selection_audit VALUES(?,?,?,?,?,?)');
  const stamp = db.prepare(`INSERT INTO td_selection_account VALUES(?,?) ON CONFLICT(accountId) DO UPDATE SET
    changedAt=max(changedAt+1,excluded.changedAt)`);
  const changedAt = db.prepare('SELECT changedAt FROM td_selection_account WHERE accountId=?');
  const version = () => revision.get().version;
  const entries = () => rows.all().map(entry);
  const list = () => ({version: version(), entries: entries()});

  function replace(actorId, at, before, after, affected) {
    const awemeId = after?.awemeId ?? before.awemeId;
    if (after) write.run(awemeId, Number(after.enabled), JSON.stringify(after.accountIds));
    else remove.run(awemeId);
    for (const id of affected) stamp.run(id, at);
    audit.run(version() + 1, at, actorId, awemeId, before && JSON.stringify(before), after && JSON.stringify(after));
  }

  function collect(ids) {
    const result = new Map();
    for (const row of active.iterate()) {
      const selection = entry(row);
      for (const id of ids(selection)) {
        if (!result.has(id)) result.set(id, new Set());
        result.get(id).add(selection.awemeId);
      }
    }
    return result;
  }

  function previous(awemeId) {
    const row = saved.get(awemeId);
    return row ? entry(row) : null;
  }

  const pairs = () => collect(row => row.accountIds);
  const manualPairs = () => collect(row => row.manualAccountIds ?? []);
  function controlPairs() {
    return collect(({accountIds, manualAccountIds}) => {
      if (!manualAccountIds) return accountIds;
      const manual = new Set(manualAccountIds);
      return accountIds.filter(id => !manual.has(id));
    });
  }

  return {version, entries, list, replace, previous, since: accountId => changedAt.get(accountId)?.changedAt ?? 0,
    pairs, manualPairs, controlPairs,
    active: () => active.all().map(entry)};
}

export function restrictSelection(db, selected, at) {
  if (!installed(db)) return 0;
  const store = selectionStore(db);
  let changed = 0;
  for (const before of store.entries()) {
    const accountIds = before.accountIds.filter(id => selected.has(id));
    if (accountIds.length === before.accountIds.length) continue;
    const after = {...before, accountIds};
    if (after.manualAccountIds) after.manualAccountIds = after.manualAccountIds.filter(id => selected.has(id));
    store.replace('orgalpha-policy', at, before, accountIds.length ? after : null, affectedAccounts(before, after));
    changed++;
  }
  return changed;
}

export function suspendSelection(db, at) {
  return transaction(db, () => {
    if (!installed(db)) return 0;
    const store = selectionStore(db);
    const rows = store.active();
    for (const before of rows) {
      store.replace('orgalpha-restore', at, before, {...before, enabled: false}, before.accountIds);
    }
    return rows.length;
  });
}

export function createSelection({db, now, beforeChange, changed}) {
  if (!installed(db)) transaction(db, () => db.exec(`CREATE TABLE td_selection (
    awemeId TEXT PRIMARY KEY, enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), accountIds TEXT NOT NULL
  ) STRICT;
  CREATE TABLE td_selection_account (
    accountId TEXT PRIMARY KEY, changedAt INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE td_selection_audit (
    version INTEGER PRIMARY KEY, at INTEGER NOT NULL, actorId TEXT NOT NULL, awemeId TEXT NOT NULL,
    previous TEXT, current TEXT
  ) STRICT;`));
  db.exec('CREATE INDEX IF NOT EXISTS td_selection_audit_aweme ON td_selection_audit(awemeId,version)');
  const {version, list, previous, pairs, manualPairs, controlPairs, since, replace, active: activeEntries} = selectionStore(db);

  function cached(read) {
    let saved;
    return () => {
      if (saved && saved.version === version()) return saved.value;
      // 外层回滚后，下次提交可以复用同一版本号。
      const current = readTransaction(db, () => ({version: version(), value: read()}));
      if (!db.isTransaction) saved = current;
      return current.value;
    };
  }

  function activeAccountIds(at) {
    const ids = new Set();
    for (const {accountId, linked} of activityRows(db, at)) {
      ids.add(accountId);
      for (const id of linked) ids.add(id);
    }
    return ids;
  }

  function save({deviceId, request, summary, authorize, center, discoveryFailures}) {
    if (version() !== request.version) throw reject(409, '采集范围版本已变化，请刷新后重新核对');
    const {awemeId, enabled} = request;
    const accountIds = request.accountIds.toSorted();
    const before = previous(awemeId);
    const prior = new Set(before?.accountIds);
    const priorManual = new Set(before?.manualAccountIds);
    const manual = new Set(request.manualAccountIds ?? accountIds.filter(id => priorManual.has(id)));
    if (request.controlAccountIds?.some(id => !enabled || manual.has(id))) throw invalid();
    const authorized = new Set(summary.accounts.map(account => account.accountId));
    const linked = new Set(summary.accounts.filter(({accountId, awemes}) =>
      awemes.some(link => link.awemeId === awemeId && officialLink(link, accountId))).map(row => row.accountId));
    if (!linked.size && !before) throw denied();
    const unchanged = id => prior.has(id) && manual.has(id) === priorManual.has(id);
    const added = id => !unchanged(id) || enabled && !before?.enabled;
    const at = now();
    const failed = unresolvedFailures(db, authorized, discoveryFailures, at);
    const confirmed = [...linked].some(id => !failed.has(id));
    for (const id of accountIds) {
      if (!enabled && unchanged(id)) continue;
      if (added(id) && failed.has(id)) throw reject(409, '最近一次核验失败，请重新核验此户后再保存');
      if (manual.has(id)) {
        if (!linked.size || added(id) && !confirmed || !authorized.has(id) || linked.has(id) && !priorManual.has(id)) throw denied();
      } else if (!linked.has(id)) throw denied();
    }
    if (enabled === (before?.enabled ?? false) && prior.size === accountIds.length && accountIds.every(unchanged)) {
      return list();
    }
    const after = {awemeId, enabled, accountIds};
    if (manual.size) after.manualAccountIds = [...manual].sort();
    const affected = affectedAccounts(before, after);
    if (affected.size) requireIdle(db, summary.rooms, awemeId, affected, at);
    const pending = verificationDue(db, accountIds.filter(id => !manual.has(id) && added(id)), awemeId, at, center);
    if (pending.length) return {pending};
    if (!authorize()) throw denied();
    beforeChange?.();
    replace(deviceId, at, before, accountIds.length ? after : null, affected);
    return list();
  }

  function dispatch(input) {
    const {request, authorize, summary, center} = input;
    if (!authorize()) throw denied();
    if (hasFields(request, ['action'], [])) {
      if (request.action === 'list') return list();
      if (request.action === 'status') return {refresh: center.awemeRefreshStatus()};
      if (request.action === 'catalog') return readTransaction(db, () =>
        ({...list(), accounts: catalog(db, summary.accounts, center, input.discovery), refresh: center.awemeRefreshStatus()}));
    }
    if (request.action === 'refresh') {
      const ids = refreshIds(request, summary.accounts);
      if (!authorize()) throw denied();
      return {refresh: center.requestAwemeRefresh(ids, {verifyTogether: request.all !== true,
        discoveryFailures: input.discoveryFailures})};
    }
    if (request.action !== 'save' ||
        !hasFields(request, ['action', 'version', 'awemeId', 'enabled', 'accountIds'], ['manualAccountIds', 'controlAccountIds']) ||
        !Number.isSafeInteger(request.version) || request.version < 0 || !handle(request.awemeId) ||
        typeof request.enabled !== 'boolean' || !isAccountList(request.accountIds) ||
        Object.hasOwn(request, 'manualAccountIds') && !validSubset(request.manualAccountIds, request.accountIds) ||
        Object.hasOwn(request, 'controlAccountIds') && !validSubset(request.controlAccountIds, request.accountIds) ||
        request.enabled && !request.accountIds.length) throw invalid();
    const result = transaction(db, () => save(input));
    if (result.pending) {
      if (!authorize()) throw denied();
      if (!center) throw reject(409, '关联需重新核验授权，请刷新后保存');
      center.requestAwemeRefresh(result.pending, {verifyTogether: true});
      throw reject(409, '新增或重新启用的关联正在核验授权，请稍后重新加载并保存');
    }
    if (result.version !== request.version) changed?.();
    return result;
  }

  return {version, cached, pairs, manualPairs, controlPairs, since, continuous: selectionHistory(db), activeEntries, activeAccountIds, dispatch};
}
