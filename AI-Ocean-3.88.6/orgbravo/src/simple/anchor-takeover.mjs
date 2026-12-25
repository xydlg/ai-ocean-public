import {createHash} from 'node:crypto';
import {evidenceLifetimeMs} from '../dashboard/analysis-evidence.mjs';
import {openPrivateDb} from '../runtime/private-db.mjs';
import {browserGroup, browserProjects} from './anchor-ai-input.mjs';
import {digits, sameAccount} from './modes.mjs';
import {withinStandardScope} from './switch-observation.mjs';

const day = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});
const time = value => Number.isSafeInteger(value) && value >= 0;
const fresh = (value, at) => time(value) && value <= at && at - value < evidenceLifetimeMs;
export const sameEdition = (a, b) => sameAccount(a, b) && a.edition === b.edition;
export const sameCreated = (a, b) => sameEdition(a, b) && a.requestId === b.requestId && a.projectId === b.projectId &&
  a.promotionId === b.promotionId;
export const createdControlScope = selection => JSON.stringify([selection.company, selection.accountId, selection.edition, selection.projectId]);

const scoped = (frame, value) => withinStandardScope(frame, value) && value.unitId == null;

// Verified by the unfiltered inventory reader. The performance list can refute
// a state with a newer row, but an omitted row never confirms a switch.
export function takeoverSwitchObservation(target, projectId, at) {
  const frame = target.browser, inventory = frame?.inventory;
  if (!sameAccount(target, frame) || frame.source !== 'oceanengine-browser' || frame.error ||
      frame.statDate !== day.format(at) || !inventory || inventory.accountId !== frame.accountId ||
      inventory.source !== frame.source || inventory.edition !== 'zhiqing' || inventory.timeZone !== 'Asia/Shanghai' ||
      inventory.statDate !== frame.statDate || !scoped(frame, inventory) || inventory.projectComplete !== true) return null;
  const {sampledAt, completedAt, statDate} = frame;
  const {startedAt, readAt, projectCount, projects} = inventory;
  const {listReadAt, rows} = inventory.projectSwitches ?? {};
  const list = inventory.evidence?.projectList;
  if (!fresh(sampledAt, at) || ![startedAt, readAt, listReadAt, completedAt].every(time) ||
      sampledAt > startedAt || startedAt > listReadAt || listReadAt > readAt || readAt > completedAt || completedAt > at ||
      day.format(startedAt) !== statDate || day.format(completedAt) !== statDate ||
      list?.complete !== true || list.issue || list.total !== projectCount ||
      !Array.isArray(rows) || !Array.isArray(projects) || rows.length !== projects.length || rows.length !== projectCount ||
      rows.length > 5000) return null;
  const ids = new Set();
  let observed;
  for (const [index, row] of rows.entries()) {
    const project = projects[index];
    if (!digits(row?.id) || row.id !== project?.id || ids.has(row.id) || !scoped(frame, row) || !scoped(frame, project) ||
        !time(row.readAt) || row.readAt < startedAt || row.readAt > listReadAt ||
        (row.enabled !== null && typeof row.enabled !== 'boolean')) return null;
    ids.add(row.id);
    if (row.id === projectId) observed = row;
  }
  if (observed?.enabled !== false || !fresh(observed.readAt, at)) return null;
  const group = browserGroup(frame, 'standard');
  if (time(group?.capturedAt) && group.capturedAt >= observed.readAt && group.capturedAt <= completedAt) {
    const matches = browserProjects(frame, 'standard', group).filter(row => row.id === projectId);
    if (matches.length && (matches.length !== 1 || matches[0].enabled !== false)) return null;
  }
  return {statDate, startedAt, readAt: observed.readAt, enabled: false};
}

export function takeoverApproval(view, selection, from, at, created) {
  const matches = Array.isArray(view.takeoverEvidence) ? view.takeoverEvidence.filter(row => sameEdition(row, selection) &&
    row.projectId === selection.projectId && row.sessionId === view.activeSession.id &&
    (created ? sameCreated(row, created) : selection.edition === 'standard' || sameCreated(row, selection))) : created ? [created] : [];
  const [approved] = matches;
  const verifiedAt = approved?.verifiedAt;
  const freshAtApproval = selection.edition === 'marketing' && !created ? from : at;
  const verifiedInTime = selection.edition === 'marketing' && created ? time(verifiedAt) && verifiedAt <= at : fresh(verifiedAt, freshAtApproval);
  if (matches.length !== 1 || approved.enabled !== false || !verifiedInTime ||
      verifiedAt < view.activeSession.startedAt || !created && verifiedAt > from) {
    return {issue: '本场缺少已核实的关闭回执'};
  }
  if (approved.testing !== false) return {issue: '测试广告或测试状态待核，暂缓开启'};
  if (approved.budgetFen !== selection.budgetFen) return {issue: '项目核实的日预算与本场授权不符'};
  return {approved};
}

export function takeoverEvidence(view, target, selection, from, at, created) {
  const {approved, issue} = takeoverApproval(view, selection, from, at, created);
  if (issue) return {issue};
  const current = takeoverSwitchObservation(target, selection.projectId, at);
  if (!current || current.startedAt < from || current.startedAt <= approved.verifiedAt) {
    return {issue: '等待授权后独立全量清单回读确认项目仍关闭'};
  }
  return {proof: {...current, verifiedAt: approved.verifiedAt, expiresAt: approved.verifiedAt + evidenceLifetimeMs}};
}

export function checkedCreatedObservation(selection, observation, from, at) {
  if (!sameCreated(selection, observation) || observation.source !== 'oceanengine-browser' || observation.complete !== true ||
      !fresh(observation.startedAt, at) || observation.startedAt < from || !fresh(observation.readAt, at) ||
      observation.readAt < observation.startedAt || day.format(observation.startedAt) !== day.format(at) ||
      observation.childrenComplete !== true || !Array.isArray(observation.childIds) ||
      observation.childIds.length !== 1 || observation.childIds[0] !== selection.promotionId ||
      typeof observation.projectEnabled !== 'boolean' || typeof observation.promotionEnabled !== 'boolean' ||
      observation.budgetFen !== selection.budgetFen) return null;
  const {projectEnabled, promotionEnabled, partialReceipt} = observation;
  const enabled = projectEnabled === promotionEnabled ? projectEnabled : null;
  const partial = projectEnabled === false && promotionEnabled === true && partialReceipt?.secondLayerSent === false &&
    typeof partialReceipt.decisionKey === 'string' && /^takeover-[a-f0-9]{64}$/u.test(partialReceipt.decisionKey) &&
    ['enable', 'pause'].includes(partialReceipt.action) ? {decisionKey: partialReceipt.decisionKey, action: partialReceipt.action,
      secondLayerSent: false} : null;
  return {readAt: observation.readAt, enabled, projectEnabled, promotionEnabled, expiresAt: observation.startedAt + evidenceLifetimeMs,
    ...(partial && {partialReceipt: partial})};
}

export function verifiedCreation(request, reply, at) {
  if (reply?.status !== 'verified' || !sameEdition(request, reply) || reply.requestId !== request.requestId ||
      reply.testing === true || (reply.purpose !== undefined && reply.purpose !== 'production') ||
      (reply.sessionId !== undefined && reply.sessionId !== request.sessionId) ||
      (reply.anchorId !== undefined && reply.anchorId !== request.anchorId) ||
      (reply.templateId !== undefined && reply.templateId !== request.templateId) ||
      (reply.templateRevision !== undefined && reply.templateRevision !== request.templateRevision) ||
      !time(reply.verifiedAt) || reply.verifiedAt < request.requestedAt || reply.verifiedAt > at) return null;
  const projectId = reply.projectId ?? (request.edition === 'standard' ? reply.objectId : null);
  const promotionId = reply.promotionId ?? (request.edition === 'marketing' ? reply.objectId : null);
  if (!digits(projectId) || (request.edition === 'marketing' ? !digits(promotionId) || promotionId === projectId : promotionId != null)) return null;
  if (reply.objectId != null && reply.objectId !== (promotionId ?? projectId)) return null;
  const layers = reply.layers;
  const closed = layers === undefined ? reply.enabled === false : reply.enabled !== true && Array.isArray(layers) &&
    layers.length === (promotionId ? 2 : 1) && layers.some(layer => layer?.layer === 'project' && layer.id === projectId && layer.enabled === false) &&
    (!promotionId || layers.some(layer => layer?.layer === 'promotion' && layer.id === promotionId && layer.enabled === false));
  if (!closed) return null;
  return {status: 'verified', projectId, ...(promotionId && {promotionId}), verifiedAt: reply.verifiedAt,
    budgetFen: time(reply.budgetFen) && reply.budgetFen > 0 ? reply.budgetFen : null};
}

export function takeoverRequestId(anchorId, sessionId, action, project, readAt) {
  const identity = project ? [project.company, project.accountId, project.edition, project.projectId, project.promotionId, project.requestId, readAt] : [];
  return 'takeover-' + createHash('sha256').update(JSON.stringify([anchorId, sessionId, action, ...identity])).digest('hex');
}

export function openTakeoverReceipts(directory) {
  const db = openPrivateDb(directory, 'simple-takeover.sqlite3');
  try {
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS takeover_receipts (
      request_id TEXT PRIMARY KEY, request TEXT NOT NULL, status TEXT NOT NULL, result TEXT
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS pending_created_control ON takeover_receipts (json_extract(request, '$.objectScope'))
      WHERE status='uncertain' AND json_extract(request, '$.objectScope') IS NOT NULL`);
    const get = db.prepare('SELECT status, request, result FROM takeover_receipts WHERE request_id=?');
    const pending = db.prepare(`SELECT status, request, result FROM takeover_receipts WHERE status='uncertain'
      AND json_extract(request, '$.objectScope')=?`);
    const insert = db.prepare(`INSERT INTO takeover_receipts(request_id, request, status) VALUES(?, ?, 'uncertain')
      ON CONFLICT DO NOTHING`);
    const update = db.prepare("UPDATE takeover_receipts SET status=?, result=? WHERE request_id=? AND status='uncertain'");
    const read = row => row ? {status: row.status, request: JSON.parse(row.request), result: JSON.parse(row.result)} : null;
    return {get: id => read(get.get(id)), pending: scope => read(pending.get(scope)),
      claim: request => insert.run(request.requestId, JSON.stringify(request)).changes === 1,
    settle: (id, result) => update.run(result.status, JSON.stringify(result), id), close: () => db.close()};
  } catch (cause) {
    db.close();
    throw cause;
  }
}
