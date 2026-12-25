import {createHmac, randomBytes} from 'node:crypto';
import {transaction} from '../runtime/transaction.mjs';
import {hasFields, isAccountList, isCollectionAccountList, isFingerprint} from './server-config.mjs';
import {teamError} from './team-policy.mjs';

const invalid = () => teamError(400, '请核对知识库授权设备和完整广告户号');
const denied = () => teamError(403, '当前设备或广告户超出知识库授权范围');
const changed = () => teamError(409, '设备或知识库权限已变化，请刷新后重新核对');
const unavailable = () => teamError(503, '知识库授权目录暂不可用');
const active = (grant, at) => !grant.suspended && (grant.expiresAt === null || grant.expiresAt > at);

function readList(value) {
  let list;
  try {
    list = JSON.parse(value);
  } catch {
    throw unavailable();
  }
  if (!Array.isArray(list)) throw unavailable();
  return list;
}

export function createKnowledgeAccess({db, now, team}) {
  return createAccess({db, now, team, table: 'td_knowledge_access', index: 'td_knowledge_device'});
}

export function createContributionAccess({db, now, team}) {
  return createAccess({db, now, team, table: 'td_knowledge_contribution_access', index: 'td_knowledge_contribution_device'});
}

function createAccess({db, now, team, table, index}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${table} (
      version INTEGER PRIMARY KEY, at INTEGER NOT NULL, actorId TEXT NOT NULL, actorPrincipal TEXT NOT NULL,
      deviceId TEXT NOT NULL, principal TEXT NOT NULL, accountIds TEXT NOT NULL,
      teamVersion INTEGER NOT NULL, restoredAt INTEGER, expiresAt INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ${index} ON ${table}(deviceId,version DESC);
  `);
  const restoredAt = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='td_maintenance_restore'").get()
    ? db.prepare('SELECT max(at) AS at FROM td_maintenance_restore').get().at : null;
  const revision = db.prepare(`SELECT coalesce(max(version),0) AS version FROM ${table}`);
  const latest = db.prepare(`SELECT * FROM ${table} WHERE deviceId=? ORDER BY version DESC LIMIT 1`);
  const save = db.prepare(`INSERT INTO ${table} VALUES(?,?,?,?,?,?,?,?,?,?)`);
  const policy = db.prepare('SELECT version FROM td_team_operator WHERE deviceId=?');
  const changes = db.prepare(`SELECT version,at,action,changes FROM td_team_audit
    WHERE version>? AND version<=? AND (deviceId=? OR toDeviceId=?) ORDER BY version`);
  const key = randomBytes(32);
  const sign = (...fields) => createHmac('sha256', key).update(JSON.stringify([table, ...fields])).digest('hex');

  function assigned(grant, row, teamVersion, at) {
    if (!row || row.principal !== grant.principal || row.restoredAt !== restoredAt || row.teamVersion > teamVersion) return [];
    if (row.expiresAt !== null && row.expiresAt <= at && active(grant, at)) return [];
    let ids = readList(row.accountIds);
    if (!isAccountList(ids)) throw unavailable();
    if (!ids.length || row.teamVersion === teamVersion) return ids;
    // 仅取历次查看范围的交集，防止收回的户在扩大查看范围后重新获得权限。
    let version = row.teamVersion;
    for (const item of changes.iterate(row.teamVersion, teamVersion, grant.id, grant.id)) {
      version = item.version;
      if (item.action === 'suspend') continue;
      if (item.action !== 'save') return [];
      const change = readList(item.changes).find(row => row?.after?.deviceId === grant.id);
      if (!change || !change.before || !active(change.before, item.at) || change.before.principal !== grant.principal) return [];
      const {after} = change;
      if (after.principal !== grant.principal || !isAccountList(after.viewIds)) return [];
      const visible = new Set(after.viewIds);
      ids = ids.filter(id => visible.has(id));
    }
    return version === teamVersion ? ids : [];
  }

  function scope(grant, full, allowedIds) {
    const at = now();
    const none = {admin: false, accountIds: [], revision: sign('denied')};
    if (!grant || team.byId(grant.id) !== grant || !active(grant, at) || !team.validBindings(grant) ||
        !(full instanceof Set) || !full.size || !isAccountList(allowedIds)) return none;
    const admin = team.admin(grant, full);
    if (grant.administrator && !admin) return none;
    const teamVersion = policy.get(grant.id)?.version ?? 0;
    const row = admin ? null : latest.get(grant.id);
    const visible = new Set(team.viewIds(grant));
    const allowed = new Set(allowedIds);
    const ids = admin ? grant.accountIds : assigned(grant, row, teamVersion, at);
    const accountIds = ids.filter(id => visible.has(id) && allowed.has(id) && full.has(id)).sort();
    return {admin, accountIds, revision: sign('read', grant.principal, grant.expiresAt, admin, teamVersion, row?.version, accountIds)};
  }

  function permissions(actor, full, summary) {
    const {version} = revision.get();
    const members = team.dispatch(actor, {action: 'list'}, summary);
    const operators = [];
    for (const {deviceId, name, status, admin, viewIds: views} of members.operators) {
      if (admin) continue;
      const grant = team.byId(deviceId);
      const viewIds = views.filter(id => full.has(id)).sort();
      const visible = new Set(viewIds);
      const teamVersion = policy.get(deviceId)?.version ?? 0;
      const accountIds = assigned(grant, latest.get(deviceId), teamVersion, members.asOf).filter(id => visible.has(id));
      const confirmation = sign('grant', actor.principal, version, teamVersion, grant.principal, grant.expiresAt,
        name, status, viewIds, accountIds);
      operators.push({deviceId, name, status, viewIds, accountIds, confirmation});
    }
    return {version, operators};
  }

  function dispatch(actor, full, request, summary) {
    if (!actor || !team.registeredAdmin(actor)) throw denied();
    if (!(full instanceof Set) || !full.size || !summary?.health?.directoryReady || !Array.isArray(summary.accounts) ||
        !isCollectionAccountList(summary.accounts.map(row => row?.accountId)) ||
        summary.accounts.some(row => !full.has(row.accountId) || !Array.isArray(row.awemes))) throw unavailable();
    const business = team.businessIds();
    if (summary.accounts.length !== full.size && (!business || summary.accounts.length !== business.size ||
        summary.accounts.some(row => !business.has(row.accountId)))) throw unavailable();
    if (!team.admin(actor, full)) throw denied();
    if (request?.action === 'permissions' && hasFields(request, ['action'], [])) return permissions(actor, full, summary);
    if (request?.action !== 'grant' || !hasFields(request, ['action', 'deviceId', 'accountIds', 'version', 'confirmation'], []) ||
        typeof request.deviceId !== 'string' || !isAccountList(request.accountIds) || !isFingerprint(request.confirmation) ||
        !Number.isSafeInteger(request.version) || request.version < 0) throw invalid();
    return transaction(db, () => {
      const {version, operators} = permissions(actor, full, summary);
      const {deviceId, accountIds, confirmation} = request;
      if (version !== request.version) throw changed();
      const target = operators.find(item => item.deviceId === deviceId);
      if (!target) throw denied();
      if (target.confirmation !== confirmation) throw changed();
      const grant = team.byId(deviceId);
      const at = now();
      if (!team.admin(actor, full) || accountIds.length && (!active(grant, at) || !team.validBindings(grant) ||
          accountIds.some(id => !target.viewIds.includes(id)))) throw denied();
      const teamVersion = policy.get(deviceId)?.version ?? 0;
      const hidden = business ? assigned(grant, latest.get(deviceId), teamVersion, at)
        .filter(id => grant.accountIds.includes(id) && !business.has(id)) : [];
      save.run(version + 1, at, actor.id, actor.principal, deviceId, grant.principal, JSON.stringify([...accountIds, ...hidden].sort()),
        teamVersion, restoredAt, grant.expiresAt);
      return permissions(actor, full, summary);
    });
  }

  return {scope, dispatch};
}
