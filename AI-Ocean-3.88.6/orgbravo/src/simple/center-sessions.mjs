import {evidenceLifetimeMs} from '../dashboard/analysis-evidence.mjs';
import {isId} from '../dashboard/managed-action-policy.mjs';
import {verifiedLiveEvent} from './live-session.mjs';
import {isOfficialLiveEvent, parseOfficialAnchorIdentity} from './official-live-rooms.mjs';
import {withinStandardScope} from './switch-observation.mjs';

export const accountKey = ({company, accountId}) => company + '/' + accountId;
const calendar = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Shanghai'});
const time = value => Number.isSafeInteger(value) && value >= 0;
const recent = (readAt, at) => readAt <= at && at - readAt <= evidenceLifetimeMs;

function inventorySwitches(frame) {
  const inventory = frame.inventory;
  const {listReadAt, rows} = inventory?.projectSwitches ?? {};
  const list = inventory?.evidence?.projectList;
  const {accountId, sampledAt, completedAt, statDate} = frame;
  if (inventory?.source !== 'oceanengine-browser' || inventory.edition !== 'zhiqing' || inventory.timeZone !== 'Asia/Shanghai' ||
      inventory.accountId !== accountId || inventory.statDate !== statDate || !withinStandardScope(frame, inventory) ||
      inventory.projectComplete !== true || list?.complete !== true || list.issue || list.total !== inventory.projectCount ||
      !Array.isArray(inventory.projects) || !Array.isArray(rows) || rows.length !== inventory.projectCount || rows.length !== inventory.projects.length ||
      ![sampledAt, inventory.startedAt, inventory.readAt, listReadAt].every(time) ||
      sampledAt > inventory.startedAt || inventory.startedAt > listReadAt || listReadAt > inventory.readAt || inventory.readAt > completedAt ||
      calendar.format(inventory.startedAt) !== statDate) return null;
  const ids = new Set(), switches = [];
  for (const [i, row] of rows.entries()) {
    const {id, enabled, readAt} = row ?? {};
    const project = inventory.projects[i];
    if (!isId(id) || id !== project?.id || ids.has(id) || !withinStandardScope(frame, row) || !withinStandardScope(frame, project) ||
        !time(readAt) || readAt < inventory.startedAt || readAt > listReadAt ||
        (enabled !== null && typeof enabled !== 'boolean')) return null;
    switches.push({id, enabled, readAt});
    ids.add(id);
  }
  return {readAt: listReadAt, rows: switches};
}

function performanceSwitches(frame) {
  const group = frame.browserEditions?.standard;
  if (!['ok', 'partial', 'empty'].includes(group?.status) || !Array.isArray(group.projects) ||
      !withinStandardScope(frame, group)) return null;
  const readAt = group.capturedAt ?? frame.completedAt;
  if (![readAt, group.platformAt].every(time) || group.platformAt > readAt ||
      (time(frame.sampledAt) && readAt < frame.sampledAt) || readAt > frame.completedAt || calendar.format(readAt) !== frame.statDate) return null;
  return {readAt, platformAt: group.platformAt, rows: group.projects.filter(p => isId(p?.id) && withinStandardScope(frame, p))
    .map(({id, enabled}) => ({id, enabled: typeof enabled === 'boolean' ? enabled : null, readAt}))};
}

function enabledProjects(points, at) {
  const inventory = points.map(p => p.inventory).filter(p => p && recent(p.readAt, at));
  const performance = points.map(p => p.performance).filter(p => p && recent(p.readAt, at) && recent(p.platformAt, at));
  const listAt = Math.max(...inventory.map(p => p.readAt));
  const latestLists = inventory.filter(p => p.readAt === listAt);
  const performanceAt = Math.max(...performance.map(p => p.readAt));
  // The most recent complete list establishes which IDs still exist. Use each
  // retained row's own read time to reconcile switches within that scope.
  const membership = new Map();
  for (const {rows} of latestLists) for (const {id} of rows) membership.set(id, (membership.get(id) ?? 0) + 1);
  const latest = new Map();
  function record(row) {
    if (!recent(row.readAt, at)) return;
    const previous = latest.get(row.id);
    if (!previous || previous.readAt < row.readAt) latest.set(row.id, row);
    else if (previous.readAt === row.readAt && previous.enabled !== row.enabled) latest.set(row.id, {...row, enabled: null});
  }
  for (const {rows} of inventory) for (const row of rows) {
    if (membership.get(row.id) === latestLists.length) record(row);
  }
  for (const {readAt, rows} of performance) for (const row of rows) {
    // A filtered list can omit an inactive project. Preserve its recent explicit
    // off reading even after a later filtered read omits that project.
    if (row.enabled === true && readAt < performanceAt) continue;
    if (readAt > listAt || membership.get(row.id) === latestLists.length) record(row);
  }
  return [...latest.values()].filter(row => row.enabled === true).map(row => row.id);
}

// Only retain switch evidence. Full browser frames contain heavy material tables and runtime handles.
export function createSessionObserver({ledger, clock, endMode}) {
  const beforeOpening = new Map();
  const notices = new Map();
  const officialRevision = new Map();

  function observeProjects(frame) {
    const capturedAt = frame.completedAt;
    const now = clock();
    if (!isId(frame.accountId) || !time(capturedAt) || capturedAt > now || frame.statDate !== calendar.format(capturedAt)) return;
    const inventory = inventorySwitches(frame);
    const performance = performanceSwitches(frame);
    if (!inventory && !performance) return;
    const key = accountKey(frame);
    const cutoff = now - 2 * evidenceLifetimeMs;
    const points = (beforeOpening.get(key) ?? []).filter(p => p.capturedAt >= cutoff);
    points.push({capturedAt, day: frame.statDate, inventory, performance});
    beforeOpening.set(key, points.sort((a, b) => a.capturedAt - b.capturedAt).slice(-75));
  }

  function opening(accounts, at) {
    const day = calendar.format(at);
    return accounts.map(({company, accountId}) => {
      const points = beforeOpening.get(accountKey({company, accountId})) ?? [];
      return {company, accountId, projectIds: enabledProjects(points.filter(p => p.day === day), at)};
    });
  }

  function endGrant(id) {
    const pending = () => notices.set(id, '已下播，上一笔广告操作的交接仍待核');
    try { void Promise.resolve(endMode(id)).catch(pending); }
    catch { pending(); }
  }

  function applyPlatformEvent(event, anchor) {
    const {platformSessionId, startedAt, endedAt} = event;
    const {id, revision, activeSession} = anchor;
    let updated;
    try {
      if (activeSession) {
        if (activeSession.platformSessionId === null && ledger.confirmPlatformSession({
          id, revision, sessionId: activeSession.id, ...event, openingProjects: opening(anchor.accounts, startedAt),
        })) {
          notices.delete(id);
          if (endedAt !== null) endGrant(id);
          return true;
        }
        if (activeSession.platformSessionId !== platformSessionId || activeSession.startedAt !== startedAt) {
          if (endedAt !== null && platformSessionId !== activeSession.platformSessionId && endedAt <= activeSession.startedAt) {
            updated = ledger.recordEndedSession?.({id, revision, platformSessionId, startedAt, endedAt});
          } else if (endedAt !== null || startedAt >= activeSession.startedAt) {
            notices.set(id, '平台场次与当前场次不同，请核实开下播');
          }
          return Boolean(updated && updated.revision !== revision);
        }
        if (endedAt !== null) {
          updated = ledger.end({id, revision, sessionId: activeSession.id, platformSessionId, endedAt});
          notices.delete(id);
          if (!updated || (updated.revision === revision + 1 && !updated.activeSession)) endGrant(id);
          return Boolean(updated && updated.revision !== revision);
        }
      } else if (endedAt === null) {
        updated = ledger.start({id, revision, openingProjects: opening(anchor.accounts, startedAt), platformSessionId, startedAt});
      } else {
        // Never open an already-ended session as a live grant. Record an explicitly
        // timestamped historical session only when the ledger can admit both boundaries.
        updated = ledger.recordEndedSession?.({id, revision, platformSessionId, startedAt, endedAt});
      }
      notices.delete(id);
      return Boolean(updated && updated.revision !== revision);
    } catch (error) {
      notices.set(id, String(error.message).slice(0, 240));
      return false;
    }
  }

  function observe(frame, anchor) {
    if (frame.source !== 'oceanengine-browser') return;
    observeProjects(frame);
    if (!anchor?.platformAnchorId || parseOfficialAnchorIdentity(anchor.platformAnchorId)) return;
    const event = verifiedLiveEvent(frame, {now: clock()});
    if (event?.anchorIdentity === anchor.platformAnchorId) applyPlatformEvent(event, anchor);
  }

  // The center passes a current roster entry after each write in a decision.
  function applyOfficialEvent(event, anchor) {
    if (!isOfficialLiveEvent(event, anchor, clock()) || anchor.revision < (officialRevision.get(anchor.id) ?? 0)) return false;
    const changed = applyPlatformEvent(event, anchor);
    if (changed) officialRevision.set(anchor.id, anchor.revision + 1);
    return changed;
  }

  return {opening, observe, applyOfficialEvent, notice: id => notices.get(id) ?? null,
    forgetAccount: account => beforeOpening.delete(accountKey(account)),
    forgetAnchor(id) { notices.delete(id); officialRevision.delete(id); }};
}
