import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {transaction} from '../runtime/transaction.mjs';
import {hasAwemes} from './center-rooms.mjs';
import {retireUnusedSteps} from './receipt-state.mjs';
import {activeRoomLeases} from './safety-room.mjs';
import {hasFields} from './server-config.mjs';
import {anchorDirectory, checkLimit, coverage, deviceLimit, handoverPolicy, initialPolicy, operator,
  proposedPolicy, scopeOf, selectedLimit, teamError} from './team-policy.mjs';

const invalid = () => teamError(400, '投手管理参数无效');
const conflict = () => teamError(409, '投手权限已变化，请刷新后核对');
const inaccessible = () => teamError(403, '当前设备无权执行该操作');
const current = (grant, at) => grant && !grant.suspended && (grant.expiresAt === null || grant.expiresAt > at);
const simpleFields = ['action', 'version', 'deviceId'];
const previewLifetime = 5 * 60_000;
const freshPreview = (preview, at, revision) => preview?.directory === revision &&
  preview.at <= at && at - preview.at < previewLifetime && performance.now() < preview.until;
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

function hiddenCount(policy, visible) {
  const hidden = new Set();
  for (const key of ['viewIds', 'controlIds', 'managedIds']) {
    const shown = new Set(visible[key]);
    for (const id of policy[key]) if (!shown.has(id)) hidden.add(id);
  }
  return hidden.size;
}

function directoryDigest(summary, directory) {
  const accounts = summary.accounts.filter(row => directory.accounts.has(row.accountId)).map(({accountId, name}) => [accountId, name]);
  return digest([accounts, directory.complete, [...directory.anchors.values()]]);
}

function teamStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS td_team_operator (
    deviceId TEXT PRIMARY KEY, policy TEXT NOT NULL, version INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS td_team_administrator (
    deviceId TEXT PRIMARY KEY, version INTEGER NOT NULL, viewer TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS td_team_audit (
    version INTEGER PRIMARY KEY, at INTEGER NOT NULL, actorId TEXT NOT NULL, action TEXT NOT NULL,
    deviceId TEXT NOT NULL, toDeviceId TEXT, changes TEXT NOT NULL
  ) STRICT;`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('td_team_administrator') WHERE name='viewer'").get()) {
    db.exec('ALTER TABLE td_team_administrator ADD COLUMN viewer TEXT');
  }
  const restoredAt = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='td_maintenance_restore'").get()
    ? db.prepare('SELECT max(at) AS at FROM td_maintenance_restore').get().at ?? undefined : undefined;
  const restored = restoredAt !== undefined;
  const lastRestore = restored ? db.prepare("SELECT max(version) AS n FROM td_team_audit WHERE action='restore'").get().n : null;
  const record = db.prepare('SELECT policy,version FROM td_team_operator WHERE deviceId=?');
  const version = db.prepare('SELECT COALESCE(max(version),0) AS value FROM td_team_audit');
  const administrator = db.prepare('SELECT version,viewer FROM td_team_administrator WHERE deviceId=?');
  const revokeViewer = db.prepare('UPDATE td_team_administrator SET viewer=NULL WHERE deviceId=?');
  const register = db.prepare(`INSERT INTO td_team_administrator(deviceId,version,viewer)
    SELECT value->>'$.id',?,value->>'$.viewer' FROM json_each(?) WHERE true
    ON CONFLICT(deviceId) DO UPDATE SET version=excluded.version,
      viewer=CASE WHEN viewer=excluded.viewer THEN viewer END
    WHERE version<excluded.version OR viewer IS NOT NULL AND viewer IS NOT excluded.viewer`);
  const update = db.prepare(`INSERT INTO td_team_operator(deviceId,policy,version) VALUES(?,?,?)
    ON CONFLICT(deviceId) DO UPDATE SET policy=excluded.policy, version=excluded.version`);
  const add = db.prepare(`INSERT INTO td_team_audit(version,at,actorId,action,deviceId,toDeviceId,changes)
    VALUES(?,?,?,?,?,?,?)`);
  const audit = db.prepare(`SELECT version,at,actorId,action,deviceId,toDeviceId,
    json_extract(changes,'$[0].hiddenCount') AS hiddenCount,
    json_extract(changes,'$[0].retainedHiddenCount') AS retainedHiddenCount FROM td_team_audit
    ORDER BY version DESC LIMIT 100`);

  function read(id) {
    const row = record.get(id);
    const boundary = Math.max(lastRestore ?? 0, administrator.get(id)?.version ?? 0);
    return row && row.version > boundary ? JSON.parse(row.policy) : null;
  }

  function registerAdmins(rows) {
    if (rows.length) register.run(version.get().value, JSON.stringify(rows));
  }

  function needsApproval(id, viewer) {
    if (restored) return true;
    const admin = administrator.get(id);
    if (!admin) return false;
    if (admin.viewer && admin.viewer !== viewer) revokeViewer.run(id);
    return !viewer || admin.viewer !== viewer || !!record.get(id);
  }

  function apply(request, at, actorId, changes) {
    const {action, deviceId, toDeviceId} = request;
    transaction(db, () => {
      if (version.get().value !== request.version) throw conflict();
      const next = request.version + 1;
      const cancel = db.prepare(`UPDATE td_control_receipt SET revokedAt=?,
        state=CASE WHEN state='pending' THEN state ELSE 'revoked' END
        WHERE deviceId=? AND (owner GLOB 'operations:*' OR ? AND owner GLOB 'creation:*')
        AND state IN ('granted','checking','pending')
        AND revokedAt IS NULL`);
      const release = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='td_managed_lease'").get() &&
        db.prepare('UPDATE td_managed_lease SET leaseUntil=NULL WHERE deviceId=? AND leaseUntil IS NOT NULL');
      for (const {before, after} of changes) {
        update.run(after.deviceId, JSON.stringify(after), next);
        if (!isDeepStrictEqual(read(after.deviceId), after)) throw conflict();
        for (const principal of new Set([before.principal, after.principal])) {
          cancel.run(at, principal, Number(request.revokeAll === true));
          release?.run(principal);
        }
      }
      retireUnusedSteps(db);
      add.run(next, at, actorId, request.revokeAll ? 'revokeAll' : action, deviceId, toDeviceId ?? null, JSON.stringify(changes));
    });
  }
  return {read, apply, restored, restoredAt, registerAdmins, needsApproval,
    version: () => version.get().value, audit: () => audit.all()};
}

function activity(db, identities, scope, at, business) {
  const authorized = JSON.stringify([...scope]);
  const visible = 'accountId IN (SELECT value FROM json_each(?))';
  const receipt = db.prepare(`SELECT deviceId,accountId,requestId,state,createdAt,sentAt,observedAt,
    json_extract(plan,'$.identity.awemeId') AS awemeId,
    json_extract(plan,'$.source') AS source, json_extract(plan,'$.identity.roomId') AS roomId,
    json_extract(plan,'$.target.edition') AS edition, json_extract(plan,'$.target.id') AS id
    FROM td_control_receipt WHERE (owner GLOB 'operations:*' OR owner GLOB 'safety:*') AND ${visible}
    ORDER BY createdAt DESC,rowid DESC LIMIT 100`);
  const selected = ({accountId, awemeId}) => !business || business.get(accountId)?.has(awemeId);
  const expose = ({awemeId, ...row}) => ({...row, deviceId: identities.get(row.deviceId)?.id ?? null});
  const history = receipt.all(authorized).filter(selected).map(expose);
  // 匹配 td_control_active 的部分索引，每个授权户至多有一笔未决请求。
  const handoverPending = db.prepare(`SELECT deviceId,accountId,requestId,json_extract(plan,'$.identity.roomId') AS roomId,
    json_extract(plan,'$.identity.awemeId') AS awemeId
    FROM td_control_receipt WHERE state IN ('granted','checking','pending') AND state='pending' AND ${visible}
    ORDER BY sentAt,requestId`).all(authorized).filter(selected).map(expose);
  const hasLeases = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='td_managed_lease'").get();
  if (!hasLeases) return {history, handoverPending, leases: []};
  const leases = [];
  const active = db.prepare(`SELECT deviceId,accountId,roomId,leaseUntil,json_extract(scope,'$.awemeId') AS awemeId FROM td_managed_lease
    WHERE leaseUntil>? AND expiresAt>? AND renewedAt<=? AND json_extract(scope,'$.roomLeaseId') IS NULL AND ${visible}`);
  const rows = [...active.all(at, at, at, authorized), ...activeRoomLeases(db, at)];
  for (const {deviceId, accountId, roomId, leaseUntil} of rows.filter(selected)) {
    const grant = identities.get(deviceId);
    if (scope.has(accountId) && current(grant, at) && grant.managedAccountIds.includes(accountId)) {
      leases.push({deviceId: grant.id, accountId, roomId, leaseUntil: Math.min(leaseUntil, grant.expiresAt ?? Infinity)});
    }
  }
  leases.sort((a, b) => a.leaseUntil - b.leaseUntil);
  return {history, handoverPending, leases};
}

export function createTeam({db, now, collection, label, requireManagedPolicy, changed, controlPairs, businessPairs}) {
  const store = teamStore(db);
  const assignments = new Map(), devices = new Map(), identities = new Map();
  const bound = new Map(), previews = new Map(), listedAt = new WeakMap();
  let loadOwners, pairs, business;
  let selectionRevision = 0;
  let admins = new Map();
  const manualAdmins = new Set();

  function viewer(device, limit) {
    if (device.controlAccountIds.length) return null;
    return digest([limit.principal, limit.maxViewIds.toSorted()]);
  }

  function controls(assignment) {
    const {limit, policy, scope} = assignment;
    assignment.effective = selectedLimit(limit, policy, pairs, business);
    const visible = new Set(assignment.effective.maxViewIds);
    assignment.visible = scope.accountIds.filter(id => visible.has(id));
    const allowed = new Set(assignment.effective.maxControlIds);
    const controlAccountIds = scope.controlAccountIds.filter(id => allowed.has(id));
    const managedAccountIds = scope.managedAccountIds.filter(id => allowed.has(id));
    const bindings = policy.bindings.filter(({role, accountId}) => {
      if (role === 'view') return assignment.visible.includes(accountId);
      if (role === 'control') return controlAccountIds.includes(accountId);
      return managedAccountIds.includes(accountId);
    });
    return {controlAccountIds, managedAccountIds, bindings};
  }

  function viewIds(grant) {
    return devices.get(grant.id) === grant ? [...assignments.get(grant.id).visible] : [];
  }

  function readSelection() {
    business = businessPairs && (businessPairs() ?? new Map());
    pairs = controlPairs && (controlPairs() ?? new Map());
  }

  function refreshControls() {
    if (!controlPairs && !businessPairs) return;
    readSelection();
    selectionRevision++;
    for (const [id, assignment] of assignments) {
      const grant = devices.get(id);
      const next = controls(assignment);
      if (Object.keys(next).every(key => isDeepStrictEqual(grant[key], next[key]))) continue;
      // 选户不更换设备凭据，保留其他场次的会话和租约。
      Object.assign(grant, next);
    }
    changed();
  }

  function resolve(assignment, owners) {
    const {limit, policy, configured} = assignment;
    assignment.scope = scopeOf(limit, policy, owners);
    const administrator = admins.has(limit.deviceId);
    const managedOnly = administrator && limit.maxControlIds.length > 0 && !manualAdmins.has(limit.deviceId);
    const grant = {...assignment.scope, ...controls(assignment), administrator, managedOnly,
      requiresPolicy: managedOnly || configured || requireManagedPolicy || store.restored};
    const previous = devices.get(grant.id);
    if (isDeepStrictEqual(previous, grant)) return false;
    if (previous) identities.delete(previous.principal);
    devices.set(grant.id, grant);
    identities.set(grant.principal, grant);
    return true;
  }

  function load(device, owners) {
    const limit = deviceLimit(device, collection, admins.get(device.id));
    const administrator = admins.has(device.id);
    const stored = administrator ? null : store.read(device.id);
    const pending = !administrator && !stored && store.needsApproval(device.id, viewer(device, limit));
    const policy = stored ?? initialPolicy(limit, requireManagedPolicy || pending || administrator);
    if (administrator) policy.managedIds = limit.maxControlIds;
    if (pending) {
      policy.controlIds = [];
      policy.viewIds = [];
      policy.suspended = true;
    }
    const assignment = {limit, policy, device, configured: !!stored, pending};
    assignments.set(device.id, assignment);
    bound.delete(device.id);
    if (policy.bindings.length) {
      const views = new Set(limit.maxViewIds), controls = new Set(limit.maxControlIds);
      const ids = new Set();
      for (const {accountId, role} of policy.bindings) {
        if ((role === 'view' ? views : controls).has(accountId)) ids.add(accountId);
      }
      if (ids.size) bound.set(device.id, ids);
    }
    resolve(assignment, owners);
  }

  function configure(grants, adminDeviceIds, summary, adminManagedGrants) {
    readSelection();
    store.registerAdmins(adminDeviceIds.map(id => {
      const device = grants.byId.get(id);
      return {id, viewer: viewer(device, deviceLimit(device, collection, []))};
    }));
    previews.clear();
    admins = new Map(adminDeviceIds.map(id => [id, []]));
    manualAdmins.clear();
    for (const {deviceId, accountIds, restoredAt, manualAccountIds} of adminManagedGrants) {
      if (!admins.has(deviceId) || restoredAt !== store.restoredAt) continue;
      admins.set(deviceId, accountIds);
      if (manualAccountIds?.length && isDeepStrictEqual(manualAccountIds.toSorted(), accountIds.toSorted())) {
        manualAdmins.add(deviceId);
      }
    }
    const owners = summary ? anchorDirectory(summary, label).owners : new Map();
    for (const [id, grant] of devices) {
      if (grants.byId.has(id)) continue;
      assignments.delete(id);
      bound.delete(id);
      identities.delete(grant.principal);
      devices.delete(id);
    }
    for (const device of grants.byId.values()) load(device, owners);
  }

  function refresh(summary) {
    if (!summary) previews.clear();
    if (!bound.size && !previews.size) return;
    const directory = summary && anchorDirectory(summary, label, business);
    if (previews.size) {
      const at = now(), revision = directoryDigest(summary, directory);
      for (const [principal, preview] of previews) {
        if (!freshPreview(preview, at, revision)) previews.delete(principal);
      }
    }
    const owners = directory?.owners ?? new Map();
    let updated = false;
    for (const id of bound.keys()) if (resolve(assignments.get(id), owners)) updated = true;
    if (updated) changed();
  }

  function requiredAccountIds(at = now()) {
    const ids = new Set();
    // 暂时失联时有效范围已收缩，恢复核验要依据原始绑定及当前设备上限。
    for (const [id, accounts] of bound) {
      if (!current(devices.get(id), at)) continue;
      for (const accountId of accounts) if (!business || business.has(accountId)) ids.add(accountId);
    }
    return ids;
  }

  function validBindings(grant) {
    if (!grant?.bindings.length) return true;
    loadOwners ??= db.prepare(`SELECT accountId,json_extract(data,'$.awemes') AS value FROM td_center_account
      WHERE accountId IN (SELECT value FROM json_each(?))`);
    const owners = new Map(grant.bindings.map(row => [row.accountId, row.awemeId]));
    const at = now();
    for (const {accountId, value} of loadOwners.iterate(JSON.stringify([...owners.keys()]))) {
      const awemes = JSON.parse(value);
      if (!awemes || awemes.limited || !hasAwemes({awemes}, at) || awemes.rows.length !== 1 ||
          owners.get(accountId) !== awemes.rows[0].awemeId) {
        return false;
      }
      owners.delete(accountId);
    }
    return owners.size === 0;
  }

  function registeredAdmin(grant) {
    return grant.administrator && devices.get(grant.id) === grant && admins.has(grant.id) && current(grant, now());
  }

  function admin(grant, scope) {
    if (!registeredAdmin(grant) || !scope?.size) return false;
    const view = new Set(grant.accountIds);
    return [...scope].every(id => view.has(id));
  }

  function overview(grant, scope, allowedIds) {
    const at = now();
    const own = operator({...grant, accountIds: viewIds(grant)}, at);
    if (assignments.get(grant.id).policy.principal !== grant.principal) own.name = grant.id;
    const allowed = new Set(current(grant, at) ? allowedIds : []);
    for (const key of ['viewIds', 'controlIds', 'managedIds']) own[key] = own[key].filter(id => allowed.has(id));
    return {release: '2.1', asOf: at, admin: admin(grant, scope), operator: own};
  }

  function list(actor, summary, directory) {
    const asOf = now();
    const scope = directory.accounts;
    const accounts = summary.accounts.filter(row => scope.has(row.accountId)).map(({accountId, name}) => ({accountId, name}));
    const operators = Array.from(devices.values(), grant => {
      const {effective, pending, policy} = assignments.get(grant.id);
      const {maxViewIds, maxControlIds, deviceExpiresAt} = effective;
      const admin = admins.has(grant.id);
      const needsApproval = !admin && (pending || policy.principal !== grant.principal);
      const row = {...operator({...grant, accountIds: viewIds(grant)}, asOf), maxViewIds, maxControlIds, deviceExpiresAt, admin, needsApproval,
        bindings: grant.bindings};
      row.hiddenCount = hiddenCount(policy, row);
      if (!grant.managedOnly) return row;
      if (!current(grant, asOf)) return {...row, maxControlIds: [], controlIds: [], managedIds: []};
      return {...row, managedOnly: true};
    });
    if (controlPairs || businessPairs) listedAt.set(actor, selectionRevision);
    return {version: store.version(), asOf, operators, accounts, anchors: [...directory.anchors.values()],
      audit: store.audit(), ...activity(db, identities, scope, asOf, business)};
  }

  function editable(id) {
    if (admins.has(id) || !assignments.has(id)) throw inaccessible();
    return assignments.get(id);
  }

  function savedPolicy({configured, policy: before, scope, limit}, after) {
    if (business && configured && before.principal === after.principal) {
      const grant = devices.get(after.deviceId);
      // 编辑器仅回传可见的权限。按层保留原资格，显式撤回上层权限时同步撤回下层。
      let parent;
      for (const [role, current] of [['view', viewIds(grant)], ['control', grant.controlAccountIds], ['managed', grant.managedAccountIds]]) {
        const key = role + 'Ids', assigned = new Set(after[key]), visible = new Set(current);
        const maximum = new Set(role === 'view' ? limit.maxViewIds : limit.maxControlIds);
        const hidden = new Set(before[key].filter(id => maximum.has(id) && !visible.has(id) && !assigned.has(id) &&
          (!parent || parent.has(id))));
        after[key].push(...hidden);
        after.bindings.push(...before.bindings.filter(row => row.role === role && hidden.has(row.accountId)));
        parent = new Set(after[key]);
      }
      return after;
    }
    if (!pairs || !configured || scope.suspended || !after.viewIds.length ||
        before.name === after.name && before.expiresAt === after.expiresAt ||
        before.controlIds.length !== scope.controlAccountIds.length ||
        before.managedIds.length !== scope.managedAccountIds.length) return after;
    const grant = devices.get(after.deviceId);
    const unchanged = (a, b) => isDeepStrictEqual(new Set(a), new Set(b));
    // 旧版编辑器仅回传当前可用的户。只改名称或期限时保留原始授权。
    if (!unchanged(before.viewIds, after.viewIds) || !unchanged(grant.bindings, after.bindings) ||
        !unchanged(grant.controlAccountIds, after.controlIds) || !unchanged(grant.managedAccountIds, after.managedIds)) {
      return after;
    }
    return {...after, controlIds: before.controlIds, managedIds: before.managedIds, bindings: before.bindings};
  }

  function review(principal, request, summary, directory, assignment, at) {
    const {limit, policy: before} = assignment;
    const proposed = proposedPolicy(request, assignment.effective, directory, before, at, pairs, business);
    const empty = !proposed.viewIds.length;
    const after = request.revokeAll ? proposed : savedPolicy(assignment, proposed);
    const explicit = Object.hasOwn(request, 'revokeAll');
    if (!explicit && empty && after.viewIds.length &&
        (assignment.visible.length || before.name === after.name && before.expiresAt === after.expiresAt)) {
      throw teamError(409, '存在隐藏户，请更新工作台后明确选择是否收回全部权限');
    }
    const grant = devices.get(request.deviceId);
    const previous = operator({...grant, accountIds: assignment.visible}, at);
    const next = {limit, policy: after, scope: scopeOf(limit, after, directory.owners)};
    const assigned = controls(next);
    const candidate = operator({...next.scope, ...assigned, accountIds: next.visible, requiresPolicy: true}, at);
    const counts = {hiddenCount: hiddenCount(before, previous), retainedHiddenCount: hiddenCount(after, candidate)};
    const change = {before, after, ...counts};
    const linked = Object.keys(request).some(key => key.endsWith('AwemeIds') && request[key].length);
    const mustConfirm = explicit || linked || before.principal !== limit.principal;
    if (!mustConfirm && request.action === 'save' && !previews.has(principal)) return change;
    const missing = coverage(summary.rooms, candidate, business);
    const result = {ok: !missing.length, missing, operator: candidate, revokeAll: request.revokeAll === true, ...counts};
    if (!mustConfirm && !controlPairs && !businessPairs && request.action === 'preflight') return result;
    const fields = Object.keys(request).sort().filter(key => key !== 'action').map(key => [key, request[key]]);
    const approved = digest([fields, change, candidate, missing, selectionRevision]);
    const revision = directoryDigest(summary, directory);
    if (request.action === 'preflight') {
      previews.set(principal, {at, until: performance.now() + previewLifetime, directory: revision, approved});
      return result;
    }
    const preview = previews.get(principal);
    if (!freshPreview(preview, at, revision)) {
      previews.delete(principal);
      throw conflict();
    }
    if (preview.approved !== approved) throw conflict();
    return change;
  }

  function handover(request, source, at) {
    const {deviceId, toDeviceId} = request;
    if (!hasFields(request, [...simpleFields, 'toDeviceId'], []) || deviceId === toDeviceId) throw invalid();
    const target = editable(toDeviceId);
    const grant = devices.get(deviceId);
    if (!current(grant, at) || source.principal !== grant.principal ||
        target.policy.principal !== target.limit.principal || target.pending) throw conflict();
    const pending = db.prepare(`SELECT 1 FROM td_control_receipt WHERE state='pending' AND
      (deviceId IN (?,?) OR accountId IN (SELECT value FROM json_each(?))) LIMIT 1`);
    if (pending.get(grant.principal, target.limit.principal, JSON.stringify(source.controlIds))) {
      throw teamError(409, '交接前请先按原请求核对未决回执');
    }
    const scope = {...source, expiresAt: grant.expiresAt, bindings: grant.bindings,
      viewIds: viewIds(grant), controlIds: grant.controlAccountIds, managedIds: grant.managedAccountIds};
    const after = handoverPolicy(scope, target.policy, target.effective, at);
    return [{before: source, after: {...source, suspended: true}}, {before: target.policy, after}];
  }

  function dispatch(actor, request, summary) {
    const {action, deviceId} = request;
    const directory = anchorDirectory(summary, label, business);
    if (action === 'list') {
      if (!hasFields(request, ['action'], [])) throw invalid();
      return list(actor, summary, directory);
    }
    if (!['preflight', 'save', 'suspend', 'resume', 'handover'].includes(action) ||
        !Number.isSafeInteger(request.version) || typeof deviceId !== 'string') throw invalid();
    if (action === 'preflight') previews.delete(actor.principal);
    if (request.version !== store.version()) throw conflict();
    const assignment = editable(deviceId);
    const {limit, policy: before, pending} = assignment;
    const at = now();
    let changes;
    if (action === 'preflight' || action === 'save') {
      const result = review(actor.principal, request, summary, directory, assignment, at);
      if (action === 'preflight') return result;
      changes = [result];
    } else if (action === 'handover') {
      if (listedAt.has(actor) && listedAt.get(actor) !== selectionRevision) throw conflict();
      changes = handover(request, before, at);
    } else {
      if (!hasFields(request, simpleFields, [])) throw invalid();
      const suspended = action === 'suspend';
      if (before.suspended === suspended || before.principal !== limit.principal || pending) throw conflict();
      if (!suspended) checkLimit(limit, before, at);
      changes = [{before, after: {...before, suspended}}];
    }
    store.apply(request, at, actor.id, changes);
    previews.clear();
    for (const {after} of changes) {
      identities.delete(devices.get(after.deviceId).principal);
      devices.delete(after.deviceId);
      load(assignments.get(after.deviceId).device, directory.owners);
    }
    changed();
    return list(actor, summary, directory);
  }

  return {configure, refresh, refreshControls, requiredAccountIds, validBindings, registeredAdmin, admin, overview, dispatch, viewIds,
    businessIds: () => business && new Set(business.keys()),
    byId: id => devices.get(id), byPrincipal: id => identities.get(id), hasBindings: () => bound.size > 0};
}
