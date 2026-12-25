import {traced} from './request-trace.mjs';
import {releaseBuild, releaseProtocol, releaseVersion} from './center-version.mjs';
import {createHash, createHmac} from 'node:crypto';
import {once} from 'node:events';
import {realpathSync} from 'node:fs';
import {basename} from 'node:path';
import {lastRestore, loadProject, projectFilename, sameIds} from './project-policy.mjs';
import {applyProject, operationCounts, startOperationMonitor} from './project-runtime.mjs';
import {createServer} from 'node:http';
import {isDeepStrictEqual} from 'node:util';
import {fileURLToPath} from 'node:url';
import {openPrivateDb, privateDirectory} from '../runtime/private-db.mjs';
import {transaction} from '../runtime/transaction.mjs';
import {beijingDay, beijingMidnight} from '../simple/today-live-rooms-time.mjs';
import {createCenterActivity} from './center-activity.mjs';
import {dayMs} from './center-store.mjs';
import {managedCapacity} from './center-capacity.mjs';
import {controlCapacityMessage, controlFits} from './control-capacity.mjs';
import {ControlCapacityError} from './control-evidence.mjs';
import {OceanAccessError} from './ocean-data.mjs';
import {createManagedSettings} from './managed-settings.mjs';
import {managedAmounts, ManagedLimitError} from './managed-amounts.mjs';
import {checkLeaseRequest} from './operations-leases.mjs';
import {createOperationObservations} from './operations-observation.mjs';
import {retireUnusedSteps} from './receipt-state.mjs';
import {createSelection} from './selection.mjs';
import {businessDirectory} from './business-directory.mjs';
import {selectedControls} from './selection-control.mjs';
import {checkOrderCredential, hasFields, isAccountId, isAccountList, isCollectionAccountList,
  isFingerprint, isInterval, isPort, isPrivatePath, isRecord, isTemplateId,
  normalizeAdminDevices, normalizeAdminManagedGrants, normalizeCreationGrants, normalizeDevices, normalizeOrderNames,
  normalizeSpiTasks, normalizeStopLossAccounts,
  parseServerJson, readServerConfig} from './server-config.mjs';
import {accounting, createOrderDiagnostics, createServerOrders} from './server-orders.mjs';
import {spiPath, orgalphaAppId} from './spi-protocol.mjs';
import {createKnowledgeCenter} from './knowledge-center.mjs';
import {createGrowthExperiment} from './experiment-center.mjs';
import {createTeam} from './team.mjs';
import {dispatchWorkspace, WorkspaceError} from './workspace.mjs';

const verifyQuery = /^(?:event=verify_webhook&challenge=-?[0-9]{1,32}|challenge=-?[0-9]{1,32}&event=verify_webhook)$/u;
const maxBodyBytes = 64 * 1024;
const maxStateBytes = 16 * 1024 * 1024;
const requestIdleMs = 12_000;
const directoryWaitMs = 10_000;
const publicationWaitMs = 3_000;
const detailHeader = 'x-orgalpha-detail';
const archiveFields = ['roomId', 'awemeId', 'anchorName', 'accountIds', 'startedAt', 'endedAt', 'observedAt',
  'ordersAt', 'sessionSpendFen', 'orderCount'];
const apiRoutes = new Map([
  ['/api/state', 'GET'],
  ['/api/watch', 'POST'],
  ['/api/refresh', 'POST'],
  ['/api/control', 'POST'],
]);
const forbiddenHeaders = ['cookie', 'origin', 'x-device-id', 'x-account-id', 'x-company', 'x-orgalpha-device-id',
  'x-orgalpha-company', 'x-user-id', 'x-forwarded-user', 'x-original-url', 'x-rewrite-url'];
const errors = new Map([
  [400, '请求参数无效'],
  [401, '设备授权无效或已过期'],
  [403, '请求超出企业甲设备授权范围'],
  [404, '企业甲接口不存在'],
  [405, '请求方法不受支持'],
  [409, '操作与中心当前状态冲突'],
  [413, '请求正文超过大小上限'],
  [415, '请求正文必须使用 UTF-8 JSON'],
  [417, '请求头 Expect 不受支持'],
  [422, '中心无法处理当前请求'],
  [429, '中心请求过多，请稍后重试'],
  [431, '请求头超过大小上限'],
  [500, '企业甲中心处理请求失败'],
  [503, '企业甲中心暂不可用'],
]);
const address = host => host === '::1' ? '[::1]' : host;
const active = (grant, at) => grant && !grant.suspended && (grant.expiresAt === null || grant.expiresAt > at);
const invalidAccount = () => new Error('广告户超出当前企业甲采集范围');

class RequestError extends Error {
  constructor(status) {
    super(errors.get(status));
    this.status = status;
  }
}

function send(res, status, result, {now, ...extra}) {
  if (res.destroyed || res.writableEnded) return;
  let body = Buffer.from(JSON.stringify(result));
  if (body.length > maxStateBytes && result?.platformActivity) {
    result.platformActivity.records = [];
    for (const item of result.platformActivity.accounts) if (item.status === 'ok') item.status = 'partial';
    body = Buffer.from(JSON.stringify(result));
    if (body.length > maxStateBytes) {
      delete result.platformActivity;
      body = Buffer.from(JSON.stringify(result));
    }
  }
  if (body.length > maxStateBytes) throw new RequestError(503);
  if (status === 200) {
    const at = now();
    if (!Number.isSafeInteger(at) || at < 0 || at > 8_640_000_000_000_000) throw new RequestError(503);
    extra['X-Orgalpha-Time'] = String(at);
  }
  res.writeHead(status, {'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra});
  res.end(body);
}

function sendError(res, status, extra, publicMessage) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  send(res, status, {error: publicMessage || errors.get(status)}, {
    Connection: 'close',
    ...(status === 401 ? {'WWW-Authenticate': 'Bearer realm="orgalpha-v2"'} : {}),
    ...extra,
  });
}

async function readBody(req) {
  const {headers, headersDistinct} = req;
  if (headersDistinct['content-type']?.length !== 1 || headers['content-encoding'] !== undefined ||
      !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/iu.test(headers['content-type'])) {
    throw new RequestError(415);
  }
  if (Number(headers['content-length']) > maxBodyBytes) throw new RequestError(413);
  const parts = [];
  let size = 0;
  for await (const part of req.iterator({destroyOnReturn: false})) {
    size += part.length;
    if (size > maxBodyBytes) throw new RequestError(413);
    parts.push(part);
  }
  let body;
  try {
    body = parseServerJson(Buffer.concat(parts, size));
  } catch {
    throw new RequestError(400);
  }
  if (!isRecord(body)) throw new RequestError(400);
  return body;
}

function stateSelection(req, allowedIds, now) {
  const values = req.headersDistinct[detailHeader];
  if (values === undefined) return {};
  if (values.length !== 1) throw new RequestError(400);
  const [value] = values;
  const day = /^archive\.([0-9]{4}-[0-9]{2}-[0-9]{2})$/u.exec(value)?.[1];
  if (day) {
    const at = now(), start = beijingMidnight(day);
    if (!Number.isFinite(start) || beijingDay(start) !== day || day > beijingDay(at) ||
        day < beijingDay(at - 29 * dayMs)) throw new RequestError(400);
    return {day};
  }
  if (value !== 'summary' && !isAccountId(value)) throw new RequestError(400);
  if (value !== 'summary' && !allowedIds.includes(value)) throw new RequestError(403);
  return {scope: value};
}

function publicAnchors(state, roster) {
  function display(row, accountId) {
    const name = roster.label(accountId ? {...row, accountIds: [accountId]} : row);
    if (name) return {...row, anchorName: name};
    if (!Object.hasOwn(row, 'anchorName')) return row;
    const visible = {...row};
    delete visible.anchorName;
    return visible;
  }
  return {rooms: state.rooms.map(row => display(row, null)),
    accounts: state.accounts.map(account => ({...account,
      awemes: account.awemes.map(row => display(row, account.accountId))}))};
}

function bindOcean(ocean, accountScope, signal, currentPolicy, canRecheck, scopeChanged, business) {
  const independent = typeof ocean.controlDetail === 'function';
  let directoryIds = new Set();
  let verifiedScope = null;
  let controlIds = new Set();
  let directoryVersion = 0;
  let inspection;
  function checkPolicy() {
    if (!currentPolicy()) throw new OceanAccessError('企业甲采集策略已变更，等待重新核验');
  }
  function confirmed(accountIds) {
    if (signal.aborted || !currentPolicy()) return [];
    const allowed = accountScope();
    const selected = business.ids();
    return accountIds.filter(id => selected.has(id) && allowed.has(id) && directoryIds.has(id));
  }
  const canCollect = accountId => !signal.aborted && verifiedScope?.has(accountId) && business.ids().has(accountId);
  const canControl = accountId => controlIds.has(accountId) && business.ids().has(accountId);
  const inspecting = () => inspection && !inspection.received;
  const checking = id => inspecting() && inspection.previous.has(id);

  function waitInspection(signal, purpose) {
    const publication = purpose === 'published';
    if (!inspection || !publication && inspection.received || signal.aborted) return null;
    const current = inspection;
    const cancellation = publication ? AbortSignal.any([signal]) : signal;
    const version = directoryVersion;
    const limit = publication ? publicationWaitMs : directoryWaitMs;
    const deadline = performance.now() + limit;
    const {promise, resolve} = Promise.withResolvers();
    const timer = setTimeout(finish, limit);
    timer.unref();
    function finish() {
      current.waiters.delete(finish);
      clearTimeout(timer);
      cancellation.removeEventListener('abort', finish);
      resolve();
    }
    cancellation.addEventListener('abort', finish, {once: true});
    current.waiters.add(finish);
    return {promise, cancel: finish,
      applied: () => current.published && !inspection && version === directoryVersion && performance.now() < deadline};
  }

  function isolate() {
    verifiedScope = null;
    directoryIds = new Set();
    controlIds.clear();
    inspection?.previous.clear();
  }

  function finishDirectory(applied) {
    if (!inspection) return;
    const current = inspection;
    if (!applied || !inspection.received) {
      directoryVersion++;
      isolate();
    }
    for (const finish of inspection.waiters) finish();
    inspection = undefined;
    if (applied && current.received) return current;
  }

  function acceptsInvalidation(accountId) {
    signal.throwIfAborted();
    if (!accountScope().has(accountId)) return false;
    if (!verifiedScope?.has(accountId)) throw new Error('企业甲账户目录等待核验');
    return directoryIds.has(accountId);
  }

  function canReadOrders() {
    const allowed = accountScope();
    return !signal.aborted && verifiedScope !== null && directoryIds.size > 0 &&
      [...directoryIds].every(id => allowed.has(id));
  }

  function fullScope() {
    if (signal.aborted || !verifiedScope || directoryIds.size !== controlIds.size || !currentPolicy()) return null;
    const allowed = accountScope();
    for (const id of allowed) if (!verifiedScope.has(id)) return null;
    for (const id of directoryIds) if (!allowed.has(id)) return null;
    return directoryIds;
  }

  async function checkedRead(read) {
    const version = directoryVersion;
    try {
      checkPolicy();
      const result = await read();
      if (signal.aborted || version !== directoryVersion || !verifiedScope) throw invalidAccount();
      checkPolicy();
      return result;
    } catch (error) {
      const refused = error instanceof OceanAccessError && ['http', 'authorization'].includes(error.kind) &&
        [401, 403].includes(error.code);
      if (signal.aborted || version !== directoryVersion && !refused) throw error;
      if (!(error instanceof OceanAccessError) && ![401, 403].includes(error?.statusCode ?? error?.status)) throw error;
      isolate();
      scopeChanged(error);
      throw error;
    }
  }

  async function forAccount(kind, accountId, args) {
    if (!canCollect(accountId)) throw invalidAccount();
    const result = await checkedRead(() => ocean[kind](accountId, ...args));
    if (!canCollect(accountId)) throw invalidAccount();
    return result;
  }

  const reads = {
    readStats: ocean.readStats,
    scopeVersion: business.version,
    async refreshAwemes(accountId) {
      if (!verifiedScope?.has(accountId) || signal.aborted) throw invalidAccount();
      checkPolicy();
      const version = directoryVersion, revision = business.version();
      const result = ocean.candidateAwemes ? await ocean.candidateAwemes(accountId, signal) : await ocean.awemes(accountId);
      checkPolicy();
      if (signal.aborted || version !== directoryVersion || !verifiedScope?.has(accountId) ||
          revision !== business.version()) throw invalidAccount();
      const name = ocean.candidateName?.(accountId);
      if (name) business.saveName(accountId, name);
      return result;
    },
    async directory() {
      const version = ++directoryVersion;
      const requested = new Set(accountScope());
      verifiedScope = null;
      inspection = {version, requested, previous: controlIds, received: false, published: false, waiters: new Set()};
      controlIds = new Set();
      if (signal.aborted || !requested.size) throw invalidAccount();
      checkPolicy();
      const revision = business.version();
      const rows = await ocean.directory();
      if (signal.aborted || version !== directoryVersion || revision !== business.version()) throw invalidAccount();
      if (ocean.candidateDirectory && revision != null) return business.withCandidates(rows);
      return rows.filter(row => requested.has(row?.accountId));
    },
    directoryScope() {
      if (signal.aborted || inspection?.version !== directoryVersion ||
          !isDeepStrictEqual(inspection.requested, accountScope())) throw invalidAccount();
      checkPolicy();
      return inspection.requested;
    },
    publishDirectory() {
      directoryIds = new Set(inspection.requested);
      controlIds = new Set(directoryIds);
      verifiedScope = inspection.requested;
      inspection.received = true;
      scopeChanged();
    },
    async costs(accountIds, day, readSignal) {
      if (signal.aborted) return [];
      const allowed = business.ids();
      const ids = new Set(accountIds);
      if (!verifiedScope || !ids.isSubsetOf(allowed) || !ids.isSubsetOf(verifiedScope)) throw invalidAccount();
      if (!ids.size) return [];
      const rows = await checkedRead(() => readSignal ? ocean.costs([...ids], day, readSignal) : ocean.costs([...ids], day));
      if (!ids.isSubsetOf(business.ids())) throw invalidAccount();
      return rows;
    },
    awemes: (accountId) => forAccount('awemes', accountId, []),
    rooms: (accountId, awemeIds, day, readSignal, verifyBoundary, manualAwemeIds) => {
      if (manualAwemeIds?.size) return forAccount('rooms', accountId, [awemeIds, day, readSignal, verifyBoundary, manualAwemeIds]);
      const args = readSignal ? [awemeIds, day, readSignal] : [awemeIds, day];
      return forAccount('rooms', accountId, verifyBoundary ? [awemeIds, day, readSignal, true] : args);
    },
    detail(accountId, day, claimMaterialRecheck, readSignal, liveAwemeIds, policy) {
      if (typeof claimMaterialRecheck !== 'function') {
        return forAccount('detail', accountId, readSignal ? [day, undefined, readSignal, liveAwemeIds, policy] : [day]);
      }
      const version = directoryVersion;
      let active = true;
      function claim() {
        if (!active || readSignal?.aborted) return false;
        active = false;
        if (version !== directoryVersion || !verifiedScope?.has(accountId) ||
            !canCollect(accountId) || !canControl(accountId) || !canRecheck(accountId)) return false;
        return claimMaterialRecheck() === true;
      }
      const args = readSignal ? [day, claim, readSignal, liveAwemeIds, policy] : [day, claim];
      return forAccount('detail', accountId, args).finally(() => { active = false; });
    },
    async controlDetail(accountId, day, identity, readSignal) {
      if (!canControl(accountId)) throw invalidAccount();
      if (!independent) return forAccount('detail', accountId, [day]);
      if (identity?.accountId !== accountId || identity.company !== 'orgalpha' ||
          !(readSignal instanceof AbortSignal)) throw invalidAccount();
      readSignal.throwIfAborted();
      const result = await forAccount('controlDetail', accountId, [day, identity, readSignal]);
      readSignal.throwIfAborted();
      if (!canControl(accountId)) throw invalidAccount();
      return result;
    },
  };
  return {reads, confirmed, acceptsInvalidation, canReadOrders, canControl, checking, inspecting,
    waitInspection, finishDirectory, fullScope};
}

async function bindTimeline({db, now, core, scopedOcean, roster, team, collectingLogs, business, detailDirectory}) {
  const adArchive = accounting.adArchive?.(db);
  let knowledgeScope;
  let timeline, recordedScope, archive, archiveScope;
  const unavailable = '场次趋势暂不可用';
  let error;
  const {orderBinding} = roster;
  db.exec(`CREATE TABLE IF NOT EXISTS td_learning_secret (
    id INTEGER PRIMARY KEY CHECK(id=1), secret BLOB NOT NULL CHECK(length(secret)=32)
  ) STRICT;
  INSERT OR IGNORE INTO td_learning_secret VALUES(1,randomblob(32));`);
  const {secret} = db.prepare('SELECT secret FROM td_learning_secret WHERE id=1').get();
  function learningKey(principal, room) {
    const identity = accounting.learningIdentity({principal, room, orderBinding, at: now()});
    return identity ? createHmac('sha256', secret).update(JSON.stringify(identity)).digest('hex') : null;
  }
  try {
    const {createTimeline} = await import('./timeline.mjs');
    timeline = createTimeline({db, now, orderBinding});
  } catch {
    error = unavailable;
  }
  try {
    const {createSessionArchive} = await import('./archive.mjs');
    archive = createSessionArchive({db, now, orderBinding});
  } catch {
    archive = null;
  }

  let knowledge;
  try {
    knowledge = transaction(db, () => createKnowledgeCenter({db, now, team, roster, learningKey, collectingLogs, detailDirectory}));
  } catch { knowledge = null; }

  function readSummary(scope, sampleAds = false, decisionCapture = false) {
    if (!scope || !core.health().directoryReady) return null;
    const summary = core.snapshot('orgalpha:timeline', [...scope], 'summary', {sampleAds, decisionCapture});
    const {health, accounts} = summary;
    if (!health.directoryReady || health.directory?.accounts !== scope.size || accounts.length !== scope.size ||
        accounts.some(row => !scope.has(row.accountId))) return null;
    return summary;
  }

  function businessSummary(scope, sampleAds, decisionCapture) {
    if (!scope) return null;
    return business.filter(readSummary(scope.intersection(business.ids()), sampleAds, decisionCapture));
  }

  function sample(kind, accountId, collectOwners) {
    const scope = scopedOcean.fullScope();
    if (!scope || accountId && !scope.has(accountId)) return;
    const summary = businessSummary(scope, false, true);
    if (!summary || scope !== scopedOcean.fullScope()) return;
    if (kind === 'detail') collectOwners(summary, accountId);
    else knowledge?.sample(summary);
  }

  function record() {
    knowledgeScope = null;
    recordedScope = null;
    archiveScope = null;
    let scope, summary;
    try {
      scope = scopedOcean.fullScope();
      summary = businessSummary(scope, true);
      if (!summary || scope !== scopedOcean.fullScope()) return;
    } catch (cause) {
      reportFailure('采集摘要', cause);
      error = unavailable;
      return;
    }
    if (timeline) {
      try {
        timeline.record(summary);
        recordedScope = scope;
        error = null;
      } catch {
        error = unavailable;
      }
    }
    if (archive) {
      try {
        adArchive?.record(summary.rooms, now());
        if (!adArchive || summary.health.ordersEnabled) archive.record(summary);
        archiveScope = scope;
      } catch (cause) {
        reportFailure('场次归档', cause);
        archiveScope = null;
      }
    }
    if (knowledge && archiveScope && archiveScope === scopedOcean.fullScope()) {
      try {
        knowledge.record(summary);
        knowledgeScope = archiveScope;
      } catch (cause) { reportFailure('团队经验', cause); knowledgeScope = null; }
    }
    return summary;
  }

  function readArchive({day, allowedIds, labels, principal, activityRoom, measurements}) {
    const scope = archiveScope;
    try {
      if (!scope || scope !== scopedOcean.fullScope()) throw new RequestError(503);
      const full = businessSummary(scope);
      if (!full) throw new RequestError(503);
      if (adArchive && (!full.health.ordersEnabled || core.settings.read().mode !== 'crm')) {
        const result = adArchive.read(day, allowedIds, now());
        const allowed = new Set(allowedIds);
        if (result.rows.some(row => !row.accountIds.length || row.accountIds.some(id => !allowed.has(id)))) throw new RequestError(503);
        result.rows = result.rows.filter(business.room);
        const match = activityRoom && full.rooms.find(r => r.roomId === activityRoom &&
          result.rows.some(row => row.roomId === r.roomId && isDeepStrictEqual(row.accountIds,r.accountIds)));
        if (principal && !activityRoom) {
          result.learningKeys = result.rows.map(row => learningKey(principal, {...row, status: 'END'}));
        }
        return {archive: result, match};
      }
      if (!full.health.ordersEnabled) throw new RequestError(503);
      const keys = [];
      let match;
      const identify = (principal || activityRoom) && (room => {
        if (principal) keys.push(learningKey(principal, room));
        if (room.roomId !== activityRoom) return;
        if (match) throw new RequestError(503);
        match = room;
      });
      const result = archive.read({day, full, allowedIds, labels, identify, measurements});
      const {asOf, truncated, rows} = result;
      const allowed = new Set(allowedIds);
      if (result.day !== day || !Number.isSafeInteger(asOf) || typeof truncated !== 'boolean' ||
          !Array.isArray(rows) || rows.length > 512 || scope !== scopedOcean.fullScope() ||
          rows.some(row => !hasFields(row, archiveFields, []) || !isAccountList(row.accountIds) ||
            !row.accountIds.length || row.accountIds.some(id => !allowed.has(id) || !scope.has(id)) ||
            row.anchorName !== roster.label(row))) throw new RequestError(503);
      const visible = rows.filter(business.room);
      if (match && !business.room(match)) match = undefined;
      return {archive: {day, asOf, truncated, rows: visible,
        ...(principal && {learningKeys: keys.filter((_, i) => business.room(rows[i]))})}, match};
    } catch (cause) {
      if (cause?.status !== 400) reportFailure('归档读取', cause);
      throw new RequestError(cause?.status === 400 ? 400 : 503);
    }
  }

  function attach(state) {
    if (error) state.health.timelineError = error;
    if (state.health.collectorError || !state.health.directoryReady) return;
    const scope = scopedOcean.fullScope();
    if (!scope || scope !== recordedScope && scope !== archiveScope) return;
    let full;
    function currentSummary() {
      if (full !== undefined) return full;
      full = null;
      if (state.health.directory?.accounts !== state.accounts.length ||
          state.accounts.some(row => !scope.has(row.accountId))) return null;
      const summary = businessSummary(scope);
      if (!summary || summary.health.directoryAt !== state.health.directoryAt ||
          summary.health.ordersEnabled !== state.health.ordersEnabled || summary.asOf < state.asOf ||
          scope !== scopedOcean.fullScope()) return null;
      full = summary;
      return full;
    }
    if (recordedScope === scope) {
      try { timeline.attach(state, currentSummary); }
      catch {
        for (const room of state.rooms) {
          delete room.trend;
          delete room.chartTrend;
        }
        state.health.timelineError = unavailable;
      }
    }
    if (archiveScope !== scope || !state.health.ordersEnabled) return;
    const candidates = state.rooms.filter(room => room.dataIssue === 'closedMismatch');
    if (!candidates.length) return;
    try {
      const allowed = new Set(state.accounts.map(row => row.accountId));
      const previous = archive.previousSettlements(currentSummary(), allowed);
      for (const room of candidates) {
        if (previous.has(room.roomId)) room.previousSettlement = previous.get(room.roomId);
      }
    } catch {
      state.health.archiveError = '原场结算暂不可用';
    }
  }

  roster.archiveScope(() => archiveScope && archiveScope === scopedOcean.fullScope() ? businessSummary(archiveScope) : null);
  function describe(grant, scope, allowedIds) {
    try { return knowledge?.describe(grant, scope, allowedIds); }
    catch { return null; }
  }
  function experimentRooms(accountIds) {
    const scope = scopedOcean.fullScope();
    const full = knowledge && knowledgeScope && knowledgeScope === scope && businessSummary(scope);
    if (!full || full.demo || full.health.collectorError) throw new RequestError(503);
    return knowledge.experimentRooms(full, accountIds);
  }
  const experiments = createGrowthExperiment(db, experimentRooms);
  function dispatchKnowledge(context) {
    const {grant, scope, allowedIds, controlAccountIds, request} = context;
    const ready = !!knowledgeScope && knowledgeScope === scope;
    if (request.action !== 'growthTrialSummary') return knowledge.dispatch({...context, summary: businessSummary, ready});
    if (!hasFields(request, ['action', 'revision'], []) || !isFingerprint(request.revision)) throw new RequestError(400);
    const role = knowledge.describe(grant, scope, allowedIds);
    if (!role.read || role.revision !== request.revision) throw new RequestError(403);
    const control = new Set(controlAccountIds);
    const accountIds = role.knowledgeAccountIds.filter(id => role.admin || control.has(id));
    const asOf = now();
    return {company: 'orgalpha', revision: role.revision, asOf, reports: experiments.report({at: asOf, accountIds})};
  }
  return {record, sample, attach, readArchive, readSummary, learningKey, describe, experimentRooms,
    knowledge: knowledge && dispatchKnowledge};
}

const reportedFailures = new Map();
function reportFailure(stage, cause) {
  const frames = Array.from((cause?.stack ?? '').matchAll(/\/([a-z-]+\.mjs:\d+:\d+)\)?$/gmu), row => row[1]).slice(0,4);
  const failure = JSON.stringify({stage, frames});
  if (Date.now() - (reportedFailures.get(failure) ?? 0) < 60_000) return;
  if (reportedFailures.size > 128) reportedFailures.clear();
  reportedFailures.set(failure, Date.now());
  console.error(failure);
}

function periodic(operation, intervalMs, intervalFrom, name) {
  let timer, pending, stopped = false;
  let samples = 0, maxDelay = 0;
  let error = null;
  function schedule(dueAt) {
    const at = performance.now(), wait = Math.max(1, Math.ceil(dueAt - at));
    timer = setTimeout(run, wait, dueAt, at + wait);
  }
  function run(dueAt, expected) {
    if (stopped) return;
    const startedAt = performance.now();
    if (startedAt < dueAt) return schedule(dueAt);
    if (expected !== undefined) {
      samples++;
      maxDelay = Math.max(maxDelay, startedAt - expected);
    }
    pending = Promise.resolve().then(() => !stopped && operation()).then(
      () => { error = null; },
      cause => { error = name; reportFailure(name, cause); },
    ).finally(() => {
      if (stopped) return;
      if (intervalFrom === 'start') schedule(startedAt + intervalMs);
      else timer = setTimeout(run, intervalMs, 0);
    });
  }
  run(0);
  return {
    get error() { return error; },
    takeDelays() {
      const measured = {eventLoopDelaySamples: samples, eventLoopDelayMaxMs: samples ? Math.ceil(maxDelay) : null};
      samples = maxDelay = 0;
      return measured;
    },
    close() {
      stopped = true;
      clearTimeout(timer);
      return pending;
    },
  };
}

function recoverOperations(db, at) {
  transaction(db, () => {
    db.exec('UPDATE td_managed_lease SET leaseUntil=NULL WHERE leaseUntil IS NOT NULL');
    db.prepare(`UPDATE td_control_receipt SET revokedAt=COALESCE(revokedAt,?),
      state=CASE WHEN state='pending' THEN state ELSE 'revoked' END
      WHERE (owner GLOB 'operations:*' OR owner GLOB 'creation:*')
        AND state IN ('granted','checking','pending') AND revokedAt IS NULL`).run(at);
    retireUnusedSteps(db);
  });
}

function bindOperations({db, now, center, scopedOcean, signal, currentGrant, createOperations, safetyFor, canWrite, projectPolicy, reconciliation, allowsPair}) {
  const sessions = new Map();
  const closing = new Set();

  function controlIds(grant) {
    if (signal.aborted || !grant.controlAccountIds.length || currentGrant(grant.id) !== grant ||
        !active(grant, now()) || !center.health().directoryReady) return [];
    return grant.controlAccountIds.filter(scopedOcean.canControl);
  }

  function managedAccounts(at) {
    const ids = new Set();
    if (!sessions.size || signal.aborted || !center.health().directoryReady) return ids;
    for (const [grant, session] of sessions) {
      if (currentGrant(grant.id) !== grant || !active(grant, at)) continue;
      for (const id of session.managedAccounts(at)) {
        if (session.accounts.has(id) && grant.managedAccountIds.includes(id) && scopedOcean.canControl(id)) ids.add(id);
      }
    }
    return ids;
  }

  function waitDirectory(grant, scope, body, res) {
    const session = sessions.get(grant);
    if (!session || !scopedOcean.inspecting() || !center.health().directoryReady) return;
    if (scope === 'summary' && (body || !grant.managedOnly)) return;
    const at = now();
    const accountId = scope === 'summary' ? session.leasedAccount(at) : scope;
    if (!session.accounts.has(accountId) || !scopedOcean.checking(accountId) ||
        !grant.managedAccountIds.includes(accountId)) return;
    const lease = session.waitingLease(accountId, body, at);
    if (!lease) return;
    const limit = Math.min(directoryWaitMs, lease.until - at, (grant.expiresAt ?? Infinity) - at);
    if (limit <= 0 || signal.aborted || res.destroyed) throw new RequestError(403);
    const deadline = performance.now() + limit;
    const {promise, resolve} = Promise.withResolvers();
    const stop = () => finish(false);
    const timer = setTimeout(stop, limit);
    timer.unref();
    function finish(ready) {
      clearTimeout(timer);
      res.off('close', stop);
      session.waiters.delete(finish);
      resolve(ready);
    }
    session.waiters.add(finish);
    res.once('close', stop);
    function verify(ready) {
      const time = now();
      if (signal.aborted || res.destroyed) throw new RequestError(503);
      if (currentGrant(grant.id) !== grant || !active(grant, time)) throw new RequestError(401);
      if (time < at || time >= lease.until) throw new RequestError(409);
      if (sessions.get(grant) !== session) throw new RequestError(403);
      if (session.waitingLease(accountId, body, time)?.leaseId !== lease.leaseId) throw new RequestError(409);
      if (!ready || time - at >= directoryWaitMs || performance.now() >= deadline) {
        if (canWrite && body?.action === 'renewManaged' && (scopedOcean.checking(accountId) ||
            controlIds(grant).includes(accountId))) throw new RequestError(503);
        throw new RequestError(403);
      }
      if (!controlIds(grant).includes(accountId)) throw new RequestError(403);
    }
    return {promise, verify};
  }

  function finishDirectory(applied) {
    for (const session of sessions.values()) {
      for (const finish of session.waiters) finish(applied);
    }
  }

  function open(grant, write) {
    // 设备编号可复用，替换令牌后不得继承旧凭据的票据或确认权。
    const deviceId = grant.principal;
    const lifetime = new AbortController();
    const controlIdsFor = id => id === deviceId && !lifetime.signal.aborted ? controlIds(grant) : [];
    function guardedWrite(input, receipt) {
      if (!controlIdsFor(deviceId).includes(input.accountId) ||
          allowsPair && !allowsPair(input.accountId, receipt?.evidence?.awemeId)) throw new RequestError(403);
      const signals = [input.signal, lifetime.signal, signal];
      if (grant.expiresAt !== null) {
        const remaining = grant.expiresAt - now();
        if (remaining <= 0) throw new RequestError(401);
        if (remaining <= 2_147_483_647) signals.push(AbortSignal.timeout(remaining));
      }
      const combined = AbortSignal.any(signals);
      combined.throwIfAborted();
      return write({...input, signal: combined}, receipt);
    }
    const operations = createOperations({db, now, safety: safetyFor(), snapshot: center.snapshot, refresh: center.refresh,
      controlIdsFor, canWrite, projectPolicy, reconciliation, allowsPair, deviceExpiresAt: grant.expiresAt,
      managedOnly: grant.managedOnly, readDetail: scopedOcean.reads.controlDetail, write: write && guardedWrite});
    const session = {write, accounts: new Set(), waiters: new Set(), dispatch: body => operations.dispatch(deviceId, body),
      managedAccounts: at => operations.managedAccounts(deviceId, at),
      leasedAccount: at => operations.leasedAccount(deviceId, at),
      waitingLease: (accountId, body, at) => operations.waitingLease(deviceId, accountId, body, at),
      close() {
        lifetime.abort();
        for (const finish of session.waiters) finish(false);
        return operations.close();
      }};
    sessions.set(grant, session);
    return session;
  }

  function track(promise) {
    const done = Promise.allSettled([promise]).finally(() => closing.delete(done));
    closing.add(done);
  }

  function retire(grant, session) {
    sessions.delete(grant);
    track(session.close());
  }

  function synchronize(write) {
    for (const [grant, session] of sessions) {
      if (signal.aborted || currentGrant(grant.id) !== grant || !active(grant, now()) || write !== session.write ||
          !center.health().directoryReady ||
          [...session.accounts].some(id => !scopedOcean.canControl(id) && !scopedOcean.checking(id))) {
        retire(grant, session);
      }
    }
  }

  async function dispatch(grant, body, write, res) {
    if (res.destroyed) throw new RequestError(503);
    const ids = controlIds(grant);
    if (!ids.length) throw new RequestError(403);
    synchronize(write);
    if (!sessions.has(grant) && (body.action === 'renewManaged' || body.action === 'releaseManaged')) {
      checkLeaseRequest(body);
      throw new RequestError(ids.includes(body.accountId) ? 409 : 403);
    }
    const session = sessions.get(grant) ?? open(grant, write);
    for (const id of ids) session.accounts.add(id);
    function disconnect() {
      if (sessions.get(grant) !== session) return;
      track(session.dispatch({action: 'cancel', requestId: body.requestId}));
    }
    const confirming = body.action === 'commit';
    if (confirming) res.once('close', disconnect);
    let result, extend;
    try {
      const pending = session.dispatch(body);
      if (confirming || body.action === 'review') {
        // 字段、票据和权限检查在本轮同步完成，只有等待独立回读的请求需要延长连接。
        extend = setImmediate(() => {
          if (!res.destroyed) res.setTimeout(confirming ? 100_000 : 30_000);
        });
      }
      result = await pending;
    } catch (error) {
      if (currentGrant(grant.id) !== grant || !active(grant, now())) throw new RequestError(401);
      throw error;
    } finally {
      clearImmediate(extend);
      if (extend && !res.destroyed) res.setTimeout(requestIdleMs);
      res.off('close', disconnect);
    }
    if (signal.aborted) throw new RequestError(503);
    if (currentGrant(grant.id) !== grant || !active(grant, now())) throw new RequestError(401);
    if (sessions.get(grant) !== session || !controlIds(grant).includes(result.target?.accountId ?? body.accountId)) {
      throw new RequestError(403);
    }
    if (result.leaseUntil && grant.expiresAt !== null) {
      return {...result, leaseUntil: Math.min(result.leaseUntil, grant.expiresAt)};
    }
    return result;
  }

  async function close() {
    for (const [grant, session] of sessions) retire(grant, session);
    await Promise.allSettled(closing);
  }

  return {controlIds, managedAccounts, waitDirectory, finishDirectory, dispatch, synchronize, close};
}

export async function startCenter({directory, port = 0, host = '127.0.0.1', devices = [], ocean, orders = null,
  detailDirectory = '/var/lib/ai-ocean-discovery-orgalpha', discoveryDirectory,
  nextOrderScanAt, spiTasks = [], now = Date.now, intervalMs = 1_000, orderNames, orderAnchorIds, anchorLabels,
  collectionAccountIds, write = null, adminDeviceIds = [], adminManagedGrants = [], stopLossAccountIds = [], creationGrants = [],
  archiveActivity = false, maintenanceEnabled = false, requireManagedPolicy = false, readOceanExpiry = null, liveSelection = false,
  projectPolicy = null, reconciliation = null, monitorDirectory = null, bindBusiness = null,
  adScope = 'unknown', creationHistoryOnly = false, canWrite = null} = {}) {
  if (!isPrivatePath(directory) || !isPort(port) || !['127.0.0.1', '::1'].includes(host) || !isInterval(intervalMs) ||
      typeof now !== 'function' || orders !== null && typeof orders !== 'function' ||
      nextOrderScanAt !== undefined && typeof nextOrderScanAt !== 'function' ||
      write !== null && typeof write !== 'function' || canWrite !== null && typeof canWrite !== 'function' ||
      typeof creationHistoryOnly !== 'boolean' ||
      readOceanExpiry !== null && typeof readOceanExpiry !== 'function' ||
      typeof archiveActivity !== 'boolean' || typeof maintenanceEnabled !== 'boolean' || typeof requireManagedPolicy !== 'boolean' || typeof liveSelection !== 'boolean' ||
      !isCollectionAccountList(collectionAccountIds) || !collectionAccountIds.length ||
      projectPolicy && (!sameIds(projectPolicy.collectionAccountIds, collectionAccountIds) ||
        !sameIds(projectPolicy.stopLossAccountIds ?? [], stopLossAccountIds) || !projectPolicy.current()) ||
      ocean?.controlDetail !== undefined && typeof ocean.controlDetail !== 'function' ||
      !ocean || ['directory', 'costs', 'awemes', 'rooms', 'detail'].some(key => typeof ocean[key] !== 'function')) {
    throw new Error('企业甲中心启动参数无效');
  }
  let grants = normalizeDevices(devices, false);
  let admins = normalizeAdminDevices(adminDeviceIds, grants, collectionAccountIds);
  let adminManaged = normalizeAdminManagedGrants(adminManagedGrants, grants, admins, collectionAccountIds, now());
  let stopLoss = new Set(normalizeStopLossAccounts(stopLossAccountIds, grants, collectionAccountIds, adminManaged));
  let creationAccess = normalizeCreationGrants(creationGrants);
  const tasks = normalizeSpiTasks(spiTasks);
  const orderConfig = {orderNames: normalizeOrderNames(orderNames), orderAnchorIds: normalizeOrderNames(orderAnchorIds)};
  const labels = normalizeOrderNames(anchorLabels);
  const fixedScope = new Set(collectionAccountIds);
  const paused = projectPolicy?.collectionPaused === true;
  const projectControls = !liveSelection && projectPolicy && new Set(projectPolicy.controlAccountIds);
  const currentPolicy = () => !projectPolicy || projectPolicy.current();
  if (projectPolicy && monitorDirectory && (!liveSelection || !bindBusiness || !ocean.candidateDirectory)) {
    throw new Error('正式中心须启用主播选户');
  }
  let monitor, controls, patrol, managedProject = projectPolicy, draining = false, changing = 0;
  if (paused) write = null;
  const [{createCenter}, {createSpi}, {createControl}, {createOperations}, {createRoster}, {createSafety}] = await Promise.all([
    import('./center.mjs'), import('./spi.mjs'), import('./control.mjs'), import('./operations.mjs'),
    import('./roster.mjs'), import('./safety.mjs'),
  ]);
  const lifetime = new AbortController();
  const requests = new Set();
  let db, center, spi, control, operations, observations, timeline, server, collection, notifications, closing, limits;
  let team, roster, safety, maintenance, maintenanceError, creation, selection, activity, amounts;
  let synchronizedGrants, checkedGrantsAt, nextGrantExpiry;

  function checkAdmission(grant, ids) {
    if (!selection || !ocean.readStats || !isAccountList(ids) || !ids.length ||
        !ids.every(id => grant.managedAccountIds.includes(id))) return;
    const stats = ocean.readStats(), load = center.managedLoad(ids, stats), at = now();
    if (ids.some(id => !controlFits(load.readPlans.get(id)))) throw new WorkspaceError(422, controlCapacityMessage);
    const limit = managedCapacity(load, stats, at, ids);
    if (!limit.accepted) {
      if (limit.notice) throw new WorkspaceError(422, limit.notice);
      throw new WorkspaceError(422, '本场含关联户需新增采集' + limit.requested + '户，当前预计可新增' + limit.available + '户，请减少接管户数或稍后重试。');
    }
  }

  function synchronizeGrants() {
    const at = now();
    if (synchronizedGrants === grants && checkedGrantsAt <= at && at < nextGrantExpiry) return;
    operations.synchronize(write);
    if (!center.health().directoryReady || !scopedOcean.fullScope()) {
      synchronizedGrants = null;
      return;
    }
    const effective = [];
    let expiresAt = Infinity;
    for (const id of grants.byId.keys()) {
      const grant = team.byId(id);
      if (!active(grant, at)) continue;
      const accountIds = team.viewIds(grant).filter(id => fixedScope.has(id));
      effective.push({id: grant.id, accountIds});
      if (grant.expiresAt !== null) expiresAt = Math.min(expiresAt, grant.expiresAt);
    }
    center.replaceGrants(effective);
    synchronizedGrants = grants;
    checkedGrantsAt = at;
    nextGrantExpiry = expiresAt;
  }

  const accountScope = () => fixedScope;
  const business = businessDirectory(fixedScope, () => selection, () => db);
  const permittedIds = grant => scopedOcean.confirmed(team.viewIds(grant));

  function inspect() {
    const at = now();
    const counts = {...operationCounts(db,at), changing};
    const healthy = !lifetime.signal.aborted && currentPolicy();
    const directoryReady = !paused && healthy && center.health().directoryReady && !!scopedOcean.fullScope();
    const pairs = controls?.pairs();
    const controlAccounts = pairs?.size ?? 0;
    const controlPairs = pairs ? [...pairs.values()].reduce((n, handles) => n + handles.size, 0) : 0;
    const writable = directoryReady && !draining && write ?
      [...(pairs?.keys() ?? fixedScope)].filter(id => canWrite?.(id)).length : 0;
    return {at, pid:process.pid, tenant:'orgalpha', policyVersion:projectPolicy?.policyVersion, healthy, paused,
      directoryReady, writable, controlAccounts, controlPairs, draining, restoredAt:lastRestore(db), ...healthIdentities(),
      configured: fixedScope.size, selected: business.ids().size, ...counts,
      idle: !Object.values(counts).some(Boolean)};
  }

  function drain() {
    const state = inspect();
    if (!state.idle || !state.healthy) throw new RequestError(409);
    draining = true;
    return inspect();
  }

  function resume() {
    if (!currentPolicy() || !inspect().idle || lifetime.signal.aborted) throw new RequestError(409);
    draining = false;
    return inspect();
  }

  function canRecheck(accountId) {
    if (!currentPolicy()) return false;
    const at = now();
    for (const id of grants.byId.keys()) {
      const grant = team.byId(id);
      if (active(grant, at) && grant.accountIds.includes(accountId) && team.validBindings(grant)) return true;
    }
    return false;
  }

  let verifiedControls;
  const scopedOcean = bindOcean(ocean, accountScope, lifetime.signal, currentPolicy, canRecheck, error => {
    if (error) {
      if (!scopedOcean.inspecting()) center.rejectDirectory(error);
    } else if (canWrite) verifiedControls = new Set([...business.ids()].filter(id => canWrite(id)));
    operations.synchronize(write);
    if (error) safety?.tick();
  }, business);

  function collectActivity(summary, detailId) {
    if (!archiveActivity || !summary || !ocean.operationLogs || lifetime.signal.aborted) return;
    const principals = new Map();
    const scope = scopedOcean.fullScope();
    const at = now();
    for (const id of grants.byId.keys()) {
      const grant = team.byId(id);
      if (!active(grant, at) || !team.validBindings(grant)) continue;
      const permitted = team.admin(grant, scope) ? permittedIds(grant) : operations.controlIds(grant);
      for (const accountId of permitted) principals.set(accountId, grant.principal);
    }
    if (detailId) activity.observe(summary, principals, detailId);
    else activity.collect(summary, principals);
  }

  function permissionsChanged() {
    synchronizedGrants = null;
    synchronizeGrants();
    safety?.tick();
  }

  function safetyFor() {
    safety ??= createSafety({db, now, snapshot: center.snapshot, readDetail: scopedOcean.reads.controlDetail,
      monitoringSnapshot: (deviceId, ids) => center.snapshot(deviceId, ids, 'summary', {monitoringBatch: true}),
      scopeFor, write: pause, trialWrite: openTrial, projectPolicy: managedProject,
      amounts: () => amounts, experimentRooms: timeline.experimentRooms, reconciliation, allowsPair: controls?.allowsPair});
    return safety;
  }

  function scopeFor(principal) {
    const grant = team.byPrincipal(principal);
    if (!active(grant, now()) || lifetime.signal.aborted || !team.validBindings(grant)) return null;
    const accountIds = permittedIds(grant);
    const canControl = id => !paused && currentPolicy() && (!projectControls || projectControls.has(id)) &&
      (scopedOcean.canControl(id) || scopedOcean.checking(id));
    const controlAccountIds = grant.controlAccountIds.filter(canControl);
    const expired = canWrite && readOceanExpiry && (oceanExpiry() ?? 0) <= now();
    const managedAccountIds = expired ? [] : grant.managedAccountIds.filter(id =>
      canControl(id) && (!verifiedControls || verifiedControls.has(id)));
    const adminAccountIds = team.admin(grant, scopedOcean.fullScope()) ? accountIds : [];
    const stopLossAccountIds = write && (!projectPolicy || canWrite) && !grant.managedOnly ?
      controlAccountIds.filter(id => stopLoss.has(id)) : [];
    return {accountIds, controlAccountIds, managedAccountIds, adminAccountIds, stopLossAccountIds, managedOnly: grant.managedOnly,
      operatorId: grant.id, name: grant.name, requiresPolicy: grant.requiresPolicy, expiresAt: grant.expiresAt};
  }

  function pause(input, principal, receipt) {
    return independentSwitch(input, principal, receipt, false);
  }

  function openTrial(input, principal, receipt) {
    return independentSwitch(input, principal, receipt, true);
  }

  function independentSwitch(input, principal, receipt, enable) {
    const grant = team.byPrincipal(principal);
    const layer = {standard: 'project', marketing: 'promotion', task: 'task'};
    if (!write || draining || !currentPolicy() || grant?.managedOnly ||
        !hasFields(input, ['accountId', 'edition', 'id', 'projectId', 'layer', 'enabled', 'signal'], []) ||
        input.enabled !== enable || receipt?.evidence?.source !== (enable ? 'trial' : 'safety') ||
        enable && !projectPolicy?.coldTrial?.accountIds.includes(input.accountId) ||
        !stopLoss.has(input.accountId) || !Object.hasOwn(layer, input.edition) ||
        layer[input.edition] !== input.layer || (input.edition === 'standard') !== (input.id === input.projectId) ||
        !grant?.managedAccountIds.includes(input.accountId) ||
        controls && !controls.allowsPair(input.accountId, receipt?.evidence?.awemeId) ||
        !operations.controlIds(grant).includes(input.accountId)) throw new RequestError(403);
    const signals = [input.signal, lifetime.signal];
    if (projectPolicy) {
      const guard = receipt.evidence.guard;
      const at = now();
      if (!reconciliation || !projectPolicy.stopLossAccountIds?.includes(input.accountId) ||
          !projectPolicy.actions.includes(enable ? 'enable' : 'disable') || receipt.policyVersion !== projectPolicy.policyVersion ||
          !guard || !(guard.createdAt <= at && at < receipt.deadlineAt && receipt.deadlineAt <= guard.expiresAt) ||
          !canWrite?.(input.accountId, input)) throw new RequestError(403);
      signals.push(AbortSignal.timeout(receipt.deadlineAt - at));
    }
    if (grant.expiresAt !== null) {
      const remaining = grant.expiresAt - now();
      if (remaining <= 0) throw new RequestError(403);
      if (remaining <= 2_147_483_647) signals.push(AbortSignal.timeout(remaining));
    }
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    return write({...input, signal}, receipt);
  }

  function oceanExpiry() {
    const expiry = readOceanExpiry?.();
    return Number.isSafeInteger(expiry) && expiry > 0 && expiry <= 8_640_000_000_000_000 ? expiry : null;
  }

  function serviceIssue(scope, available) {
    if (scope?.size && available) return null;
    const expiry = oceanExpiry();
    if (expiry !== null && expiry <= now()) return 'expired';
    return expiry === null || collection.error ? 'collector' : 'directory';
  }

  function healthIdentities() {
    const scope = accountScope(), at = now();
    const adminLimits = new Map(adminManaged.map(grant => [grant.deviceId, grant.accountIds]));
    let devices = 0, administrators = 0, scopeErrors = 0;
    for (const [id, limit] of grants.byId) {
      const grant = team.byId(id);
      if (!active(grant, at)) continue;
      const visible = new Set(grant.accountIds), controls = new Set(grant.controlAccountIds);
      const allowed = new Set(grant.administrator ? adminLimits.get(id) : limit.controlAccountIds);
      if (grant.id !== id || !team.validBindings(grant) || !visible.isSubsetOf(scope) || !visible.isSubsetOf(new Set(limit.accountIds)) ||
          !controls.isSubsetOf(visible) || !controls.isSubsetOf(allowed) ||
          !new Set(grant.managedAccountIds).isSubsetOf(controls)) scopeErrors++;
      if (visible.size) devices++;
      if (team.admin(grant, scope)) administrators++;
    }
    return {configured: business.ids().size, devices, administrators, adminRequired: admins.length > 0, scopeErrors,
      ...(projectPolicy && {policyVersion:projectPolicy.policyVersion, candidates:scope.size, paused, policyCurrent:currentPolicy()})};
  }

  function maintain(summary) {
    if (!maintenance || lifetime.signal.aborted) return;
    const health = {...(summary?.health ?? center.health()), spi: spi.health()};
    if (!summary) health.collectorError = '采集快照暂不可用';
    if (notifications?.error) health.spi = {...health.spi, error: notifications.error};
    const context = {health, paused, policyCurrent: currentPolicy(), accounts: summary?.accounts ?? [], rooms: summary?.rooms ?? [], oceanExpiresAt: oceanExpiry()};
    void Promise.resolve().then(() => maintenance.tick(context)).then(
      () => { maintenanceError = null; },
      () => { maintenanceError = '中心维护检查失败'; },
    );
  }

  function authenticate(req) {
    if (forbiddenHeaders.some(name => Object.hasOwn(req.headersDistinct, name))) throw new RequestError(403);
    const authorization = req.headersDistinct.authorization;
    const match = authorization?.length === 1 && /^Bearer ([A-Za-z0-9._~+/-]+=*)$/iu.exec(authorization[0]);
    if (!match || match[1].length > 4096) throw new RequestError(401);
    const grant = grants.byTokenHash.get(createHash('sha256').update(match[1]).digest('hex'));
    if (grant && (now() >= nextGrantExpiry || now() < checkedGrantsAt)) {
      synchronizeGrants();
      safety?.tick();
    }
    if (!active(grant, now())) throw new RequestError(401);
    if (!team.validBindings(team.byId(grant.id))) team.refresh(timeline.readSummary(scopedOcean.fullScope()));
    return team.byId(grant.id);
  }

  async function workspaceRequest(req, res, grant, body) {
    const session = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, session.signal]);
    const abort = () => session.abort();
    const extended = body.domain === 'safety' && ['inspect', 'resolve'].includes(body.request?.action) ? 40_000
      : body.domain === 'roster' && body.request?.action === 'sync' ? 90_000 : 0;
    if (res.destroyed) throw new RequestError(503);
    res.once('close', abort);
    if (extended) res.setTimeout(extended);
    try {
      const overview = body.domain === 'overview' && body.request?.action === 'read' && team.registeredAdmin(grant);
      const selecting = body.domain === 'selection';
      const room = body.domain === 'safety' && ['startRoom', 'renewRoom', 'stopRoom'].includes(body.request?.action);
      const listing = body.request?.action === 'list' &&
        ['maintenance', 'team', 'roster', 'settlement', 'safety'].includes(body.domain);
      const manualSafety = body.domain === 'safety' && ['takeover', 'resume', 'emergency'].includes(body.request?.action) &&
        team.registeredAdmin(grant);
      const published = room || listing || manualSafety;
      const waiting = published ? scopedOcean.waitInspection(signal, 'published') :
        (overview || selecting && team.registeredAdmin(grant)) && scopedOcean.waitInspection(signal, 'overview');
      if (waiting) {
        await waiting.promise;
        if (signal.aborted || published && !waiting.applied()) throw new RequestError(503);
        if (authenticate(req) !== grant) throw new RequestError(401);
      }
      if ((projectPolicy || canWrite) && room && body.request.action !== 'stopRoom') {
        const {action, accountIds} = body.request;
        if (!isAccountList(accountIds)) throw new RequestError(400);
        if (accountIds.some(id => !canWrite?.(id))) {
          const held = action === 'renewRoom' && safety?.roomAccounts(now(), grant.principal);
          if (action === 'renewRoom' && accountIds.some(id => !held?.has(id))) throw new RequestError(409);
          throw new RequestError(503);
        }
      }
      const allowedIds = permittedIds(grant);
      const scope = scopedOcean.fullScope();
      const authorize = () => !signal.aborted && team.byId(grant.id) === grant && team.admin(grant, scope) &&
        scopedOcean.fullScope() === scope && !collection.error && center.health().directoryReady &&
        (!selecting || !readOceanExpiry || oceanExpiry() > now());
      const available = !collection.error && center.health().directoryReady &&
        (!selecting || !readOceanExpiry || oceanExpiry() !== null);
      if (center.settings && body.domain === 'orderSettings') {
        if (!active(grant, now()) || !available || !scope || !isRecord(body.request)) throw new RequestError(503);
        const data = center.settings.dispatch(body.request, grant, authorize(), now());
        return send(res, 200, {ok:true, data}, {now});
      }
      const revision = business.version();
      if (room && body.request.action === 'startRoom') checkAdmission(grant, body.request.accountIds);
      const data = await dispatchWorkspace({grant, body, allowedIds, scope, summary: timeline.readSummary, discoveryDirectory,
        team, roster, center, selection, limits, knowledge: timeline.knowledge, safetyFor, maintenance, active: active(grant, now()), authorize, signal,
        prepareCatalog: ocean.candidateDirectory && (() => business.ensureNames(ocean,
          AbortSignal.any([signal, AbortSignal.timeout(1_500)]), authorize)),
        available, controlAccountIds: operations.controlIds(grant)});
      if (authenticate(req) !== grant) throw new RequestError(401);
      if (!selecting && revision !== business.version()) throw new RequestError(409);
      if (overview && team.registeredAdmin(grant)) {
        const issue = serviceIssue(scope, available);
        if (issue) data.serviceIssue = issue;
      }
      if (body.domain !== 'overview' && (!active(grant, now()) || scopedOcean.fullScope() !== scope)) {
        throw new RequestError(403);
      }
      if (selecting && body.request.action === 'catalog' && req.headers['x-orgalpha-room-capacity'] === '1') {
        data.roomTiming = center.roomTiming(new Set(data.accounts.map(row => row.accountId)), ocean.readStats?.(), now());
      }
      send(res, 200, {ok: true, data}, {now});
    } finally {
      res.off('close', abort);
      if (extended && !res.destroyed) res.setTimeout(requestIdleMs);
    }
  }

  function creationAllowed(grant, {accountId, operation}) {
    if (creationHistoryOnly && !['list', 'status'].includes(operation)) return false;
    if (collection.error || !center.health().directoryReady || !permittedIds(grant).includes(accountId)) return false;
    if (grant.administrator) {
      const scope = scopedOcean.fullScope();
      return !['create', 'reconcile'].includes(operation) && team.admin(grant, scope) && scope.has(accountId);
    }
    return grant.managedAccountIds.includes(accountId) && operations.controlIds(grant).includes(accountId) &&
      (operation !== 'create' || !readOceanExpiry || oceanExpiry() > now());
  }

  async function creationRequest(grant, body, res) {
    const {operation, accountId, roomId, edition, requestId} = body;
    const required = ['action', 'operation', 'roomId', 'accountId', 'edition'];
    if (operation !== 'list') required.push('requestId');
    const withTemplate = operation === 'create' || operation === 'reconcile';
    if (withTemplate) required.push('templateId', 'fingerprint');
    if (operation === 'reconcile') required.push('approvedAt');
    const optional = operation === 'list' || operation === 'create' ? ['roomLeaseId'] : [];
    if (!hasFields(body, required, optional) || !['list', 'create', 'review', 'status', 'reconcile'].includes(operation) ||
        Object.hasOwn(body, 'roomLeaseId') && !isAccountId(body.roomLeaseId) ||
        ![accountId, roomId].every(isAccountId) || !['standard', 'marketing'].includes(edition) ||
        operation !== 'list' && !isAccountId(requestId) ||
        withTemplate && (!isTemplateId(body.templateId) || !isFingerprint(body.fingerprint)) ||
        operation === 'reconcile' && (!Number.isSafeInteger(body.approvedAt) || body.approvedAt <= 0)) {
      throw new RequestError(400);
    }
    if (!creationAllowed(grant, body)) throw new RequestError(403);
    if (operation !== 'reconcile' && !creation && !creationAccess.length &&
        !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='td_creation_grant'").get()) {
      if (operation === 'list') return {ok: true, templates: [], rows: []};
      throw new RequestError(403);
    }
    if (res.destroyed) throw new RequestError(503);
    const disconnected = new AbortController();
    const abort = () => disconnected.abort();
    const signal = AbortSignal.any([lifetime.signal, disconnected.signal]);
    res.once('close', abort);
    res.setTimeout(100_000);
    try {
      if (!creation) {
        const {createCreationCenter} = await import('./creation-center.mjs');
        signal.throwIfAborted();
        creation ??= createCreationCenter({db, directory, now, safety: safetyFor(), allowed: creationAllowed,
          grants: () => creationAccess});
      }
      const answer = await creation.dispatch(grant, body, signal);
      if (!creationAllowed(grant, body)) throw new RequestError(403);
      return answer;
    } finally {
      res.off('close', abort);
      if (!res.destroyed) res.setTimeout(requestIdleMs);
    }
  }

  async function serve(req, res) {
    if (lifetime.signal.aborted) throw new RequestError(503);
    if (req.url === spiPath || req.url.startsWith(spiPath + '?')) {
      if (req.url.length > spiPath.length && (!verifyQuery.test(req.url.slice(spiPath.length + 1)) ||
          Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'] !== undefined)) {
        throw new RequestError(400);
      }
      if (req.headers['content-encoding'] !== undefined) throw new RequestError(415);
      await spi.handle(req, res);
      return;
    }
    const method = apiRoutes.get(req.url);
    if (!method) throw new RequestError(404);
    if (req.method !== method) {
      sendError(res, 405, {Allow: method});
      return;
    }
    const grant = authenticate(req);
    if (!currentPolicy()) throw new RequestError(req.url === '/api/control' ? 403 : 503);
    if (method === 'GET') {
      if (!active(grant, now())) throw new RequestError(403);
      if (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'] !== undefined) {
        throw new RequestError(400);
      }
      let allowedIds = permittedIds(grant);
      const principal = req.headers['x-orgalpha-learning'] === '1' ? grant.principal : null;
      const {day, scope} = stateSelection(req, allowedIds, now);
      const requested = req.headersDistinct['x-orgalpha-activity'];
      if (requested && (requested.length !== 1 || !isAccountId(requested[0]))) throw new RequestError(400);
      const lease = scope && operations.waitDirectory(grant, scope, null, res);
      const desktop = !lease && grant.controlAccountIds.length > 0 && (req.headers['x-orgalpha-wait-directory'] === '1' ||
        scopedOcean.inspecting() && safety?.roomAccounts(now(), grant.principal).size);
      if (day || desktop) {
        if (res.destroyed) throw new RequestError(503);
        const waiting = scopedOcean.waitInspection(lifetime.signal, 'published');
        if (waiting) {
          res.once('close', waiting.cancel);
          try { await waiting.promise; }
          finally { res.off('close', waiting.cancel); }
          if (lifetime.signal.aborted || res.destroyed) throw new RequestError(503);
          if (authenticate(req) !== grant || !active(grant, now())) throw new RequestError(401);
          if (waiting.applied()) allowedIds = permittedIds(grant);
          else {
            if (day) throw new RequestError(503);
            if (scopedOcean.confirmed(allowedIds).length !== allowedIds.length) throw new RequestError(403);
            if (center.health().directoryReady) throw new RequestError(503);
            allowedIds = [];
          }
          stateSelection(req, allowedIds, now);
        }
      }
      if (day) {
        if (collection.error) throw new RequestError(503);
        const {archive, match} = timeline.readArchive({day, allowedIds, labels,
          principal: requested ? null : principal, activityRoom: requested?.[0]});
        const view = {company: 'orgalpha', version: '2.0', archive};
        if (requested) {
          if (!match || !team.validBindings(grant)) throw new RequestError(403);
          const permitted = new Set(team.admin(grant, scopedOcean.fullScope()) ? allowedIds : operations.controlIds(grant));
          try { view.platformActivity = activity.archive({...match, status: 'END'}, permitted); }
          catch { throw new RequestError(503); }
          if (!view.platformActivity) throw new RequestError(503);
        }
        if (authenticate(req) !== grant || !active(grant, now())) throw new RequestError(401);
        send(res, 200, view, {now});
        return;
      }
      if (lease) {
        lease.verify(await lease.promise);
        if (authenticate(req) !== grant || !active(grant, now())) throw new RequestError(401);
        allowedIds = permittedIds(grant);
        stateSelection(req, allowedIds, now);
      }
      const state = business.filter(center.snapshot(grant.id, allowedIds, scope));
      const health = {...state.health, spi: spi.health()};
      if (selection && team.admin(grant, scopedOcean.fullScope())) health.selectedAccountCount = business.ids().size;
      if (grant.requiresPolicy) health.safetyEnabled = true;
      if (grant.managedOnly) health.managedOnly = true;
      if (maintenanceError) health.maintenanceError = maintenanceError;
      if (collection.error) health.collectorError = collection.error;
      if (notifications.error) health.spi = {...health.spi, error: notifications.error};
      if (center.adClosure && (!scope || scope === 'summary') && health.directoryReady && !health.collectorError) {
        const handles = new Map(state.accounts.filter(row => row.valid !== false).map(row => [
          row.accountId, new Set(row.awemes.filter(item => item.valid !== false).map(item => item.awemeId)),
        ]));
        health.measurement = center.adClosure.stats(new Set(handles.keys()), now(), handles);
      }
      const controlled = new Set(operations.controlIds(grant));
      const controlAccountIds = state.demo || !controlled.size ? [] :
        state.accounts.map(row => row.accountId).filter(id => controlled.has(id) && (!canWrite || canWrite(id)));
      const managedIds = new Set(controlAccountIds.length ? scopeFor(grant.principal)?.managedAccountIds : []);
      health.managedAccountIds = controlAccountIds.filter(id => managedIds.has(id));
      if (!state.demo && grant.managedAccountIds.length !== health.managedAccountIds.length) {
        const authorized = new Set(grant.managedAccountIds);
        health.managedAuthorizations = state.accounts.map(row => row.accountId).filter(id => authorized.has(id));
      }
      const view = {...state, ...publicAnchors(state, roster), controlAccountIds, health};
      if (amounts && controlAccountIds.length) health.managedPolicy = amounts.project(view, grant.principal, controls?.allowsPair);
      if (controlAccountIds.length && scope !== 'summary') {
        observations.attach(view, managedIds, controls?.allowsPair, now());
      }
      if (principal) {
        view.learningKeys = view.rooms.map(room => timeline.learningKey(principal, room));
        if (!state.demo && health.directoryReady && !health.collectorError) {
          const access = timeline.describe(grant, scopedOcean.fullScope(), allowedIds);
          if (access) {
            const {agentContribution, knowledgeAccountIds, expert, ...role} = access;
            if (expert) health.expert=expert;
            health.knowledge = {...role, local: role.admin || !admins.length || controlled.size > 0};
            health.knowledgeAccountIds = knowledgeAccountIds;
            if (agentContribution.length) health.agentContribution = agentContribution;
          }
        }
      }
      timeline.attach(view);
      if (requested && !state.demo && health.directoryReady && !health.collectorError && team.validBindings(grant)) {
        const permitted = team.admin(grant, scopedOcean.fullScope()) ? new Set(allowedIds) : controlled;
        try {
          view.platformActivity = activity.snapshot(view, requested[0], permitted, grant.principal);
        } catch { delete view.platformActivity; }
      }
      if (!active(grant, now())) throw new RequestError(403);
      send(res, 200, view, {now});
      return;
    }
    if (req.headersDistinct[detailHeader] !== undefined) throw new RequestError(400);
    const body = await readBody(req);
    if (lifetime.signal.aborted) throw new RequestError(503);
    const current = authenticate(req);
    if (current !== grant) throw new RequestError(401);
    const allowedIds = permittedIds(current);
    const workspace = req.url === '/api/control' && body.action === 'workspace';
    const overview = workspace && body.domain === 'overview' && body.request?.action === 'read';
    if (!currentPolicy()) throw new RequestError(req.url === '/api/control' ? 403 : 503);
    if ((paused || draining) && !overview) throw new RequestError(503);
    if (!workspace && !active(current, now())) throw new RequestError(403);
    if (req.url === '/api/control') {
      const preview = body.action === 'preview' || typeof body.action !== 'string';
      if (!preview && ['sec-fetch-site', 'sec-fetch-dest', 'sec-fetch-user'].some(key => key in req.headersDistinct)) {
        throw new RequestError(403);
      }
      if (workspace) return workspaceRequest(req, res, current, body);
      if (Object.hasOwn(body, 'domain') || Object.hasOwn(body, 'request')) throw new RequestError(400);
      const roomAction = body.action === 'commit' || body.action === 'prepare' && body.source === 'managed';
      if (body.roomLeaseId || roomAction && scopedOcean.inspecting() && safety?.roomAccounts(now(), current.principal).size) {
        const waiting = scopedOcean.waitInspection(lifetime.signal, 'published');
        if (waiting) {
          res.once('close', waiting.cancel);
          try { await waiting.promise; }
          finally { res.off('close', waiting.cancel); }
          if (res.destroyed || !waiting.applied()) throw new RequestError(503);
          if (authenticate(req) !== current || !active(current, now())) throw new RequestError(401);
        }
      }
      if (body.action === 'renewManaged' || body.action === 'releaseManaged') {
        const waiting = operations.waitDirectory(current, body.accountId, body, res);
        if (waiting) {
          waiting.verify(await waiting.promise);
          if (authenticate(req) !== current) throw new RequestError(401);
        }
      }
      if (body.action === 'claimManaged') checkAdmission(current, [body.accountId]);
      const result = preview ? await control.dispatch(current.id, allowedIds, body)
        : body.action === 'creation' ? await creationRequest(current, body, res)
        : await operations.dispatch(current, body, write, res);
      if (authenticate(req) !== current || !active(current, now())) throw new RequestError(401);
      send(res, 200, result, {now});
      return;
    }
    if (!hasFields(body, ['accountIds'], []) || !isAccountList(body.accountIds)) throw new RequestError(400);
    const allowed = new Set(allowedIds);
    if (body.accountIds.some(id => !allowed.has(id))) throw new RequestError(403);
    if (req.url === '/api/watch') center.watch(current.id, allowedIds, body.accountIds);
    else center.refresh(current.id, allowedIds, body.accountIds, {coalesce: true});
    send(res, 200, {ok: true}, {now});
  }

  function replaceDevices(next, nextWrite = write, options) {
    if (lifetime.signal.aborted) throw new Error('企业甲中心已停止');
    if (nextWrite !== null && typeof nextWrite !== 'function') throw new Error('企业甲调控接口无效');
    if (projectPolicy) throw new Error('项目设备权限须随同选户配置发布');
    const updated = normalizeDevices(next, false);
    const requestedAdmins = options ? options.adminDeviceIds
      : admins.filter(id => grants.byId.get(id)?.tokenHash === updated.byId.get(id)?.tokenHash);
    const nextAdmins = normalizeAdminDevices(requestedAdmins, updated, collectionAccountIds);
    const at = now();
    const {adminManagedGrants = []} = options ?? {};
    const nextAdminManaged = options
      ? normalizeAdminManagedGrants(adminManagedGrants, updated, nextAdmins, collectionAccountIds, at)
      : adminManaged.filter(({deviceId, accountIds}) => {
        const device = updated.byId.get(deviceId);
        if (!nextAdmins.includes(deviceId) || !(device.expiresAt > at)) return false;
        const visible = new Set(device.accountIds);
        return accountIds.every(id => visible.has(id));
      });
    const nextStopLoss = options ? normalizeStopLossAccounts(options.stopLossAccountIds, updated, collectionAccountIds, nextAdminManaged)
      : [...stopLoss];
    const nextCreation = options ? normalizeCreationGrants(options.creationGrants ?? [])
      : creationAccess.filter(({deviceId, accountId}) => grants.byId.get(deviceId)?.tokenHash ===
        updated.byId.get(deviceId)?.tokenHash && updated.byId.get(deviceId)?.controlAccountIds.includes(accountId));
    const summary = team.hasBindings() && timeline.readSummary(scopedOcean.fullScope());
    team.configure(updated, nextAdmins, summary, nextAdminManaged);
    grants = updated;
    admins = nextAdmins;
    adminManaged = nextAdminManaged;
    stopLoss = new Set(nextStopLoss);
    creationAccess = nextCreation;
    write = nextWrite;
    permissionsChanged();
  }

  function close() {
    closing ??= (async () => {
      lifetime.abort();
      const loops = [collection?.close(), notifications?.close(), operations?.close(), safety?.close(), maintenance?.close(), activity?.close()];
      loops.push(patrol?.close(), monitor?.close(), Promise.resolve().then(() => center?.close()));
      let forceClose;
      try {
        if (server?.listening) {
          forceClose = setTimeout(() => server.closeAllConnections(), 5_000);
          forceClose.unref();
          await new Promise(resolve => server.close(resolve));
        }
        await Promise.allSettled([...loops, ...requests]);
      } finally {
        clearTimeout(forceClose);
        try {
          await Promise.allSettled([control, spi].map(module => Promise.resolve().then(() => module?.close())));
        } finally {
          db?.close();
        }
      }
    })();
    return closing;
  }

  try {
    privateDirectory(directory, {create: true});
    db = openPrivateDb(directory, 'orgalpha-v2.sqlite');
    db.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
    if (projectPolicy) applyProject(db,projectPolicy,adminManagedGrants,now());
    roster = createRoster({db, now, ...orderConfig, anchorLabels: labels});
    if (liveSelection) {
      selection = createSelection({db, now, collectionAccountIds, changed() {
        center.selectionChanged();
        team.refreshControls();
      }});
      controls = selectedControls(selection, projectPolicy);
      bindBusiness?.(business);
    }
    team = createTeam({db, now, collection: fixedScope, label: roster.label, requireManagedPolicy, controlPairs: controls?.pairs,
      businessPairs: selection && business.pairs,
      changed: permissionsChanged});
    team.configure(grants, admins, null, adminManaged);
    const readOrders = orders && (async (queries, signal, cutoffs, roster, operation) => {
      if (!currentPolicy() || paused || !scopedOcean.canReadOrders()) throw new Error('订单查询范围等待核验');
      const result = await orders(queries, signal, cutoffs, roster, operation);
      if (!currentPolicy() || paused || !scopedOcean.canReadOrders()) throw new Error('订单查询授权已变化');
      return result;
    });
    const core = createCenter({db, adScope, ocean: scopedOcean.reads, orders: readOrders, nextOrderScanAt, now, roster, selection, ...orderConfig,
      directoryLeadMs: canWrite ? directoryWaitMs : 0,
      onOrderFailure: maintenanceEnabled ? createOrderDiagnostics(now) : undefined,
      onReading(kind, accountId) {
        if (lifetime.signal.aborted || kind === 'detail' && (!archiveActivity || !ocean.operationLogs)) return;
        try { timeline.sample(kind, accountId, collectActivity); }
        catch (cause) { reportFailure('播中采样', cause); }
      },
      managedAccounts: at => new Set([...operations.managedAccounts(at), ...(safety?.roomAccounts(at) ?? [])]),
      monitoredAccounts: at => safety?.monitoredAccounts(at) ?? []});
    activity = createCenterActivity({db, ocean, now, signal: lifetime.signal, canRead(principal, accountId, awemeId) {
      if (selection && !selection.pairs().get(accountId)?.has(awemeId)) return false;
      if (collection?.error || !center.health().directoryReady || !scopedOcean.canControl(accountId)) return false;
      const scope = scopeFor(principal);
      return scope && (scope.adminAccountIds.includes(accountId) || scope.controlAccountIds.includes(accountId));
    }});
    timeline = await bindTimeline({db, now, core, scopedOcean, roster, team, business, detailDirectory,
      collectingLogs: archiveActivity && typeof ocean.operationLogs === 'function'});
    center = {...core, async tick() {
      if (paused || !currentPolicy()) {
        maintain(null);
        if (!currentPolicy()) {
          center.rejectDirectory(new OceanAccessError('项目版本已改变，等待重启'));
          operations.synchronize(write);
          safety?.tick();
          throw new Error('项目版本已改变，等待重启');
        }
        return;
      }
      if (!lifetime.signal.aborted) synchronizeGrants();
      let applied = false;
      let summary, inspected;
      try {
        await core.tick();
        applied = core.health().directoryReady;
        summary = timeline.record();
      } finally {
        inspected = scopedOcean.finishDirectory(applied);
        if (!lifetime.signal.aborted) {
          team.refresh(team.hasBindings() ? timeline.readSummary(scopedOcean.fullScope()) : summary);
          if (summary && !synchronizedGrants) synchronizeGrants();
        }
        operations.synchronize(write);
        operations.finishDirectory(applied);
        maintain(summary);
        if (!lifetime.signal.aborted) safety?.tick();
      }
      // 权限更新失败时，已唤醒的请求也不能读取本轮数据。
      if (inspected) inspected.published = true;
      try { observations.capture(summary, core.snapshot, now()); }
      catch (cause) { reportFailure('调控后观察', cause); }
      try { collectActivity(summary); }
      catch { activity.failed(); }
    }};
    control = createControl({db, now, snapshot: center.snapshot, refresh: center.refresh});
    if (projectPolicy) {
      limits = createManagedSettings({db, now, project: projectPolicy,
        accounts: () => selection ? selection.pairs().keys() : scopedOcean.fullScope() ?? [],
        busy: at => {
          const {singleLeases, roomLeases, unresolved, flights} = operationCounts(db, at);
          return Boolean(singleLeases || roomLeases || unresolved || flights);
        }});
      managedProject = Object.freeze({...projectPolicy, fundingSnapshot: limits.fundingSnapshot,
        get managedLimits() { return limits.effective(); },
        get settingsVersion() { return limits.version(); }});
      amounts = managedAmounts(db, managedProject, canWrite);
    }
    observations = createOperationObservations(db);
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('td_safety_policy','td_managed_lease')").get()) {
      safetyFor().recoverStartup();
      recoverOperations(db, now());
    }
    if (maintenanceEnabled) {
      const {createMaintenance} = await import('./maintenance.mjs');
      maintenance = await createMaintenance({db, now, directory, signal: lifetime.signal,
        reportDirectory: process.env.AI_OCEAN_ORGALPHA_HEALTH_DIRECTORY, healthIdentities, readStats: ocean.readStats,
        readResources: () => ({...center.resources(), ...collection?.takeDelays()})});
    }
    operations = bindOperations({db, now, center, scopedOcean, signal: lifetime.signal,
      currentGrant(id) {
        const grant = team.byId(id);
        return team.validBindings(grant) ? grant : null;
      }, createOperations, safetyFor, canWrite, projectPolicy: managedProject, reconciliation, allowsPair: controls?.allowsPair});
    synchronizeGrants();
    spi = createSpi({db, appId: orgalphaAppId, tasks, now, invalidate(event) {
      if (scopedOcean.acceptsInvalidation(event.accountId)) center.invalidate(event);
    }});
    server = createServer({maxHeaderSize: 8192, headersTimeout: 5_000, requestTimeout: 10_000,
      connectionsCheckingInterval: 1_000}, traced('center', 'orgalpha', releaseBuild, (req, res) => {
      const mutable = req.method === 'POST';
      if (mutable) changing++;
      const request = serve(req, res).catch(cause => {
        const status = errors.has(cause?.status) ? cause.status : 500;
        const visible = cause instanceof WorkspaceError || cause instanceof ManagedLimitError || cause instanceof ControlCapacityError;
        sendError(res, status, undefined, visible && status < 500 ? cause.message : '');
      }).finally(() => {
        if (mutable) changing--;
        requests.delete(request);
      });
      requests.add(request);
    }));
    server.on('checkContinue', (_req, res) => sendError(res, 417));
    server.on('checkExpectation', (_req, res) => sendError(res, 417));
    server.setTimeout(requestIdleMs, socket => socket.destroy());
    server.maxConnections = 128;
    server.listen({host, port, exclusive: true});
    await once(server, 'listening');
    if (projectPolicy && monitorDirectory) {
      monitor = await startOperationMonitor({directory:monitorDirectory, policy:projectPolicy, inspect, drain, resume});
    }
    collection = periodic(() => center.tick(), intervalMs, 'start', '采集任务执行失败');
    if (projectPolicy?.stopLossAccountIds?.length && !paused) {
      patrol = periodic(() => safety?.patrol(), 5_000, 'start', '独立止损与试投巡检失败');
    }
    notifications = periodic(() => spi.drain(), Math.min(intervalMs, 1_000), 'finish', '消息任务执行失败');
    return {url: `http://${address(host)}:${server.address().port}`, close, center, db, replaceDevices};
  } catch (cause) {
    await close();
    throw cause;
  }
}

async function readProductionConfig(configPath) {
  const release = basename(configPath) === projectFilename ? loadProject(configPath) : null;
  const config = release ? {...release.parsed, projectPolicy: release.projectPolicy} : await readServerConfig(configPath);
  if (config.creationGrants.length) throw new Error('企业甲中心未启用广告创建，请移除创建授权');
  if (!release && config.stopLossAccountIds.length) throw new Error('未发布项目策略的配置暂不支持独立暂停。');
  if (!config.collectionAccountIds?.length) throw new Error('未配置明确的项目采集名单');
  return config;
}

async function main(args) {
  const [option, configPath] = args;
  if (option === '--version' && args.length === 1) {
    console.log(JSON.stringify({version: releaseVersion, build: releaseBuild, protocol: releaseProtocol}));
    return;
  }
  if (args.length !== 2 || !['--config', '--check-config'].includes(option)) {
    throw new Error('用法为 node src/orgalpha/server.mjs --config /绝对路径/配置.json，也可使用 --check-config 检查配置或 --version 查看版本');
  }
  const config = await readProductionConfig(configPath);
  privateDirectory(config.directory, {create: false});
  await accounting.check(config.orderTokenFile);
  if (option === '--check-config') {
    console.log('企业甲中心配置校验通过');
    return;
  }
  const {devices, orderTokenFile, orderAnchorIds, adminDeviceIds, adminManagedGrants, stopLossAccountIds,
    creationGrants, ...settings} = config;
  const {createOcean} = await import('./ocean.mjs');
  const {createOrgalphaCore} = await import('./ocean-core.mjs');
  let business;
  const scope = settings.projectPolicy ? {businessAccountIds: () => [...business.ids()], scopeVersion: () => business.version()} : {};
  const core = createOrgalphaCore({oceanReadQuotas: settings.oceanReadQuotas, projectPolicy: settings.projectPolicy, ...scope});
  let service, orderSource;
  function writerFor(devices, adminManagedGrants) {
    if (settings.projectPolicy?.collectionPaused || !adminManagedGrants.length &&
        !devices.some(device => device.controlAccountIds?.length)) return null;
    return core.write;
  }
  try {
    orderSource = orderTokenFile && createServerOrders({tokenFile: orderTokenFile, now: Date.now,
      fetchImpl: globalThis.fetch, orderAnchorIds});
    const ocean = createOcean({get: core.get, readAccounts: core.readAccounts, ...scope,
      readCandidateAccounts: core.readCandidateAccounts,
      collectionAccountIds: settings.collectionAccountIds});
    service = await startCenter({...settings, devices, ocean, orderNames: settings.orderNames ?? {}, orderAnchorIds,
      adminDeviceIds, adminManagedGrants, stopLossAccountIds, creationGrants, requireManagedPolicy: true,
      archiveActivity: true, maintenanceEnabled: true, liveSelection: accounting.liveSelection(), creationHistoryOnly: true,
      adScope: accounting.adScope?.(),
      bindBusiness: value => { business = value; },
      reconciliation: core.reconciliation, monitorDirectory:process.env.AI_OCEAN_ORGALPHA_HEALTH_DIRECTORY,
      readOceanExpiry: core.readOceanExpiry, canWrite: core.canWrite, orders: orderSource?.read ?? null,
      nextOrderScanAt: orderSource?.nextScanAt, write: writerFor(devices, adminManagedGrants)});
  } catch {
    await orderSource?.close();
    throw new Error('企业甲中心启动失败，请检查独立数据目录、监听端口及服务权限');
  }
  let stopped = false, reload = Promise.resolve();
  process.on('SIGHUP', () => {
    reload = reload.then(async () => {
      if (stopped) return;
      try {
        const {devices: next, adminDeviceIds, adminManagedGrants, stopLossAccountIds, creationGrants,
          ...options} = await readProductionConfig(configPath);
        if (stopped) return;
        if (settings.projectPolicy) {
          if (!settings.projectPolicy.current() || options.projectPolicy?.policyVersion !== settings.projectPolicy.policyVersion) {
            throw new Error();
          }
          if (orderAnchorIds !== undefined) await checkOrderCredential(orderTokenFile);
          console.log('企业甲项目版本已复核');
          return;
        }
        if (!isDeepStrictEqual(options, {...settings, orderTokenFile, orderAnchorIds})) throw new Error();
        if (orderAnchorIds !== undefined) await checkOrderCredential(orderTokenFile);
        const write = writerFor(next, adminManagedGrants);
        if (stopped) return;
        service.replaceDevices(next, write, {adminDeviceIds, adminManagedGrants, stopLossAccountIds, creationGrants});
        console.log('企业甲设备授权已重载');
      } catch {
        if (stopped) return;
        console.error('企业甲配置重载失败，保留最近有效配置。项目版本改变时须排空后重启');
      }
    });
  });
  async function stop() {
    if (stopped) return;
    stopped = true;
    try {
      await Promise.all([service.close(), orderSource?.close(), reload]);
    } catch {
      process.exitCode = 1;
      console.error('企业甲中心关闭失败');
    }
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  console.log('企业甲中心已启动');
}

function launchedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (launchedDirectly()) {
  await main(process.argv.slice(2)).catch(cause => {
    console.error(cause.message);
    process.exitCode = 1;
  });
}
