import {createHash, randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {mkdir, readFile, rm} from 'node:fs/promises';
import {homedir} from 'node:os';
import {basename, dirname, isAbsolute, join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {companies} from '../dashboard/company-accounts.mjs';
import {isId} from '../dashboard/managed-action-policy.mjs';
import {legacyDrawerUnitId, matchesLegacyList} from '../../support/oceanengine-ad-monitor-egolite-03e/scripts/legacy-scope.mjs';
import {anchorWorkspaceName, blankWorkspaceTab, createAgentWorkspace} from '../../support/oceanengine-ad-monitor-egolite/scripts/workspace-name.mjs';
import {openAccountSpace, writeWorkspaceRecord} from '../../support/oceanengine-ad-monitor-egolite/scripts/workspace-store.mjs';
import {matchesProjectList, projectUuidPattern} from '../../support/oceanengine-ad-monitor-egolite/scripts/zhiqing-controls.mjs';

const roles = {smart: 'p1', legacy: 'p2'};
const worker = import.meta.url;
const id = value => Number.isSafeInteger(value) && value > 0;
const sameAddress = (left, right) => left === right || blankWorkspaceTab(left) && blankWorkspaceTab(right);
const text = (value, limit = 512) => typeof value === 'string' && value === value.trim() &&
  value.length > 0 && value.length <= limit && !/\p{Cc}/u.test(value);
const problem = (code, message) => Object.assign(new Error(message), {code});
const invalid = () => problem('EGO_ROOM_STATE_INVALID', '本机直播间工作区登记无法核实。');
const protectedSpace = stage => Object.assign(problem('EGO_ROOM_PROTECTED', `直播间工作区保护中（${stage}）。`), {stage});
const profileMismatch = () => problem('EGO_ROOM_PROFILE_MISMATCH', '直播间登记的浏览器配置与本次户号的配置不兼容。');
const uncertainCreation = () => problem('EGO_ROOM_CREATION_UNCERTAIN', '直播间创建回执待核，请检查已登记的空间和标签。');

function checkedScope(input) {
  const {anchorId, anchor, company, accountId, profileId} = input ?? {};
  if (!text(anchorId, 180) || !text(anchor, 180) || !companies.includes(company) || !isId(accountId) ||
      (profileId !== undefined && !text(profileId, 180))) {
    throw new TypeError('直播间浏览器需要已登记的主播、企业、完整户号及有效浏览器配置。');
  }
  return {anchorId, anchor, company, accountId, ...(profileId !== undefined && {profileId})};
}

const roomKey = anchorId => createHash('sha256').update(anchorId).digest('hex');

export function roomBrowserBindingPath({anchorId}) {
  if (!text(anchorId, 180)) throw new TypeError('直播间登记需要稳定的主播 ID。');
  return resolve(process.env.CODEX_HOME || join(homedir(), '.codex'), 'oceanengine-ad-monitor-public', 'ego-spaces',
    `room-${roomKey(anchorId)}.json`);
}

export function resolveRoomBrowserProfile({profileId, write = false}, {read, managed} = {}) {
  if (write && read !== undefined && managed !== read) {
    throw problem('EGO_ROOM_PROFILE_MISMATCH', '本户只读登录与托管登录未绑定为同一个浏览器配置。');
  }
  const configured = read ?? managed;
  if (profileId !== undefined && configured !== undefined && profileId !== configured) throw profileMismatch();
  return configured ?? profileId;
}

async function profileForRoom(scope, write) {
  if (!process.env.AI_OCEAN_READ_PROFILE_BINDINGS && !process.env.AI_OCEAN_MANAGED_PROFILE_BINDINGS) return scope.profileId;
  const {readProfileForAccount, managedProfileForAccount} = await import('../dashboard/platform.mjs');
  return resolveRoomBrowserProfile({...scope, write}, {
    read: readProfileForAccount(scope.accountId), managed: managedProfileForAccount(scope.accountId)
  });
}

function addressOf(address) {
  if (blankWorkspaceTab(address)) return {route: 'blank', accountId: null};
  let url;
  try { url = new URL(address); } catch { return null; }
  const ids = url.searchParams.getAll('aadvid');
  if (url.origin !== 'https://ad.oceanengine.com' || url.username || url.password ||
      ids.length !== 1 || !isId(ids[0])) return null;
  const path = url.pathname.replace(/\/$/u, '');
  let route;
  if (url.hash) {
    if (path === '/promotion/promote-manage/ad' && legacyDrawerUnitId(url.hash)) route = 'legacyDrawer';
  } else if (path === '/ad/web/std/manage') route = 'smartList';
  else if (/^\/ad\/web\/std\/manage\/std-drawer\/[a-z0-9_-]+\/\d{1,64}(?:\/[a-z0-9_-]+)*$/iu.test(path)) route = 'smartDrawer';
  else if (path === '/promotion/promote-manage/ad') route = 'legacyList';
  else if (path === '/promotion/promote-manage/project') route = 'legacyProject';
  return route ? {route, accountId: ids[0]} : null;
}

const listFor = (role, route) => role === 'smart' ? route === 'smartList' : ['legacyList', 'legacyProject'].includes(route);
const accountKey = item => `${item.company}:${item.accountId}`;
const isRoomAccount = item => companies.includes(item?.company) && isId(item.accountId);

function validListUrl(role, accountId, value) {
  if (!text(value, 8192)) return false;
  const address = addressOf(value);
  if (address?.accountId !== accountId || !listFor(role, address.route)) return false;
  const url = new URL(value);
  if (role === 'smart') {
    const day = /^%22(\d{4}-\d{2}-\d{2})%22$/u.exec(url.searchParams.get('st'))?.[1];
    return matchesProjectList(value, accountId, false, day);
  }
  return matchesLegacyList(url, accountId, true) && [...url.searchParams.keys()].every(key =>
    /^(?:aadvid|uuid|filter_[a-z_]+)$/u.test(key) && url.searchParams.getAll(key).length === 1);
}

export function sameRoomSmartList(current, expected, accountId) {
  return sameListAddress('smart', current, expected, accountId);
}

function sameListAddress(role, current, expected, accountId) {
  if (![current, expected].every(url => validListUrl(role, accountId, url))) return false;
  if (current === expected) return true;
  function withoutTracking(address) {
    const url = new URL(address);
    const tracking = url.searchParams.get('uuid');
    if (tracking !== null && !new RegExp(projectUuidPattern, 'iu').test(tracking)) return null;
    url.pathname = url.pathname.replace(/\/$/u, '');
    url.searchParams.delete('uuid');
    url.searchParams.sort();
    return url.href;
  }
  const normalized = withoutTracking(current);
  return normalized !== null && normalized === withoutTracking(expected);
}

function checkedRecord(record, anchorId) {
  if (record?.version !== 1 || record.anchorId !== anchorId || !text(record.spaceName) ||
      !(record.spaceId === null || id(record.spaceId)) || !(record.previousSpaceId === null || id(record.previousSpaceId)) ||
      !(record.requestedProfileId === null || text(record.requestedProfileId, 180)) ||
      (record.spaceId === null ? record.profileId !== null : !text(record.profileId, 180)) ||
      (record.spaceId !== null && record.spaceId === record.previousSpaceId) ||
      (record.spaceId !== null && record.requestedProfileId !== null && record.requestedProfileId !== record.profileId) ||
      typeof record.addingLegacy !== 'boolean' || !record.pages) throw invalid();
  for (const role of Object.keys(roles)) {
    const page = record.pages[role];
    if (page === null) continue;
    if (!id(record.spaceId) || page?.label !== roles[role] || !Array.isArray(page.verified) || page.verified.length > 128 ||
        !page.verified.every(item => isRoomAccount(item) &&
          (item.listUrl === null || validListUrl(role, item.accountId, item.listUrl))) ||
        new Set(page.verified.map(accountKey)).size !== page.verified.length ||
        !(page.pending === null || isRoomAccount(page.pending))) throw invalid();
  }
  const {smart, legacy} = record.pages;
  if ((legacy && !smart) || (record.addingLegacy && (!smart || legacy))) throw invalid();
  if (record.temporary !== null) {
    const {temporary} = record;
    if (!isRoomAccount(temporary) || !validListUrl('smart', temporary.accountId, temporary.restoreUrl) ||
        !smart || !legacy || smart.pending || legacy.pending || !smart.verified.length || !legacy.verified.length ||
        [smart, legacy].some(page => accountKey(page.verified.at(-1)) !== accountKey(temporary))) throw invalid();
  }
  return record;
}

async function readRecord(path, anchorId) {
  let source;
  try { source = await readFile(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try { return checkedRecord(JSON.parse(source), anchorId); }
  catch (error) { if (error.code === 'EGO_ROOM_STATE_INVALID') throw error; throw invalid(); }
}

export function readRoomBrowserBinding(scope) {
  return readRecord(roomBrowserBindingPath(scope), scope.anchorId);
}

// All room entry points acquire the real account lock before the separate room
// lock. The display-name lock only covers allocation of the preferred name.
export async function withRoomBrowser(input, run, {
  create = !input?.existingOnly, write = input?.write === true, retiring = false, openSpace = openAccountSpace,
  allowIndependentRead = false
} = {}) {
  const scope = checkedScope(input);
  const {signal} = input;
  signal?.throwIfAborted();
  if (allowIndependentRead && (write || retiring)) throw invalid();
  const profileId = retiring ? scope.profileId : await profileForRoom(scope, write);
  const path = roomBrowserBindingPath(scope), stampPath = `${path}.lease`;
  await mkdir(dirname(path), {recursive: true, mode: 0o700});
  const accountLease = await openSpace(scope.accountId);
  let roomLease, nameLease, binding, roomError;
  try {
    signal?.throwIfAborted();
    try {
      roomLease = await accountLease.reserveName(`@ocean-room:${roomKey(scope.anchorId)}`);
      if (!roomLease) throw problem('EGO_ROOM_BUSY', '这个直播间已有一轮浏览器操作。');
      const saved = await readRecord(path, scope.anchorId);
      if (!retiring && saved) checkProfile(saved, profileId);
      const name = saved?.spaceName ?? anchorWorkspaceName(scope.anchor, '直播间');
      if (create && !write) nameLease = await accountLease.reserveName(name);
      binding = {...scope, profileId, path, stampPath, token: randomUUID(), pid: process.pid,
        create: create && !write, write, nameAvailable: Boolean(nameLease)};
      await writeWorkspaceRecord(stampPath, leaseStamp(binding), roomLease.check);
    } catch (error) {
      if (!allowIndependentRead || !roomLease) throw error;
      roomError = error;
    }
    signal?.throwIfAborted();
    const checkRoomLease = () => roomLease.check();
    checkRoomLease();
    const result = await run(roomError ? undefined : binding, accountLease, {profileId, roomError, checkRoomLease});
    signal?.throwIfAborted();
    checkRoomLease();
    return result;
  } finally {
    try { if (binding && sameLeaseStamp(binding)) await rm(stampPath, {force: true}); }
    finally {
      try { await nameLease?.release(); }
      finally {
        try { await roomLease?.release(); }
        finally { await accountLease.release(); }
      }
    }
  }
}

function leaseStamp({token, pid, anchorId, accountId, company, profileId, create, write, nameAvailable}) {
  return {token, pid, anchorId, accountId, company, profileId, create, write, nameAvailable};
}

function sameLeaseStamp(binding) {
  try {
    const stamp = JSON.parse(readFileSync(binding.stampPath, 'utf8'));
    return Object.entries(leaseStamp(binding)).every(([key, value]) => stamp[key] === value);
  } catch { return false; }
}

function bindingCheck(binding) {
  checkedScope(binding);
  if (!text(binding.token) || !id(binding.pid) || !isAbsolute(binding.path) || binding.stampPath !== `${binding.path}.lease` ||
      typeof binding.create !== 'boolean' || typeof binding.write !== 'boolean' ||
      typeof binding.nameAvailable !== 'boolean') throw invalid();
  return () => {
    try {
      if (sameLeaseStamp(binding)) {
        process.kill(binding.pid, 0);
        return;
      }
    } catch { /* A cancelled or stale worker cannot use the room. */ }
    throw problem('EGO_ROOM_LOCK_LOST', '本轮直播间浏览器操作已结束。');
  };
}

function checkProfile(record, requested) {
  if (requested === undefined) {
    if (record.requestedProfileId === null) return;
  } else if (requested === (record.profileId ?? record.requestedProfileId)) return;
  throw profileMismatch();
}

function roomDirectory(spaces, record) {
  const matches = spaces.filter(item => item.id === record.spaceId || item.name === record.spaceName);
  if (!matches.length) return null;
  const [entry] = matches;
  if (matches.length !== 1 || entry.id !== record.spaceId || entry.name !== record.spaceName) throw protectedSpace('目录编号或名称');
  if (entry.profileId !== record.profileId) throw protectedSpace('目录浏览器配置');
  if (entry.createdBy !== 'agent' || entry.ownership !== 'agent' || entry.pinned) throw protectedSpace('目录控制权或保留状态');
  return entry;
}

function checkTask(task, record) {
  if (task?.spaceId !== record.spaceId || task.name !== record.spaceName || task.ownership !== 'agent' ||
      (task.profileId != null && task.profileId !== record.profileId)) throw protectedSpace('工作区句柄');
}

function checkTabs(tabs, record, expected, observed = {}) {
  if (!Array.isArray(tabs) || tabs.length !== expected.length) throw protectedSpace('标签数量');
  const result = {};
  for (const role of expected) {
    const matches = tabs.filter(tab => tab.label === roles[role]);
    const [tab] = matches;
    const registered = record.pages[role];
    if (matches.length !== 1 || tab.openedBy !== 'agent' || !text(tab.targetId) || typeof tab.url !== 'string') {
      throw protectedSpace(`专用标签 ${roles[role]}`);
    }
    if (observed[role] != null && tab.targetId !== observed[role]) throw protectedSpace(`同轮标签目标 ${roles[role]}`);
    if (!tab.page || typeof tab.page.url !== 'function' || (tab.page.label != null && tab.page.label !== tab.label) ||
        (tab.page.openedBy != null && tab.page.openedBy !== 'agent') ||
        (tab.page.spaceId != null && tab.page.spaceId !== record.spaceId) ||
        (tab.page.targetId != null && tab.page.targetId !== tab.targetId)) throw protectedSpace(`标签页面句柄 ${roles[role]}`);
    if (registered ? tab.label !== registered.label : !blankWorkspaceTab(tab.url)) throw protectedSpace(`标签登记 ${roles[role]}`);
    result[role] = tab;
  }
  if (result.smart?.targetId === result.legacy?.targetId && expected.length === 2) throw protectedSpace('双页目标重复');
  return result;
}

function cleanDocument({url}) {
  if (location.href !== url || document.readyState === 'loading') return null;
  if (window.onbeforeunload) return false;
  const visible = element => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && !element.closest('[hidden],[aria-hidden="true"]') &&
      getComputedStyle(element).visibility === 'visible';
  };
  const blocked = 'input[type="password"],.ovui-modal,[role="dialog"],[aria-modal="true"],[data-dirty="true"],' +
    '[data-unsaved="true"],.oriented-control,.edit-budget,.edit-bid,[contenteditable="true"],textarea:not([readonly]),' +
    '.ovui-popover input,.ovui-popover button,.ovui-drawer,.info-drawer,' +
    'tr td input:not([readonly]):is([type="text"],[type="number"],:not([type]))';
  return ![...document.querySelectorAll(blocked)].some(visible);
}

function observation(role, record, tab, scope, allowLegacyProject) {
  const page = record.pages[role], address = addressOf(tab.url);
  const previous = page.verified.at(-1), pending = page.pending;
  const temporary = role === 'smart' ? record.temporary : null;
  const target = page.verified.find(item => accountKey(item) === accountKey(scope));
  const addressAllowed = address && (address.route === 'blank' || listFor(role, address.route) ||
    (role === 'legacy' && address.route === 'legacyDrawer') ||
    (role === 'smart' && (address.route === 'smartDrawer' || allowLegacyProject && address.route === 'legacyProject' &&
      temporary?.accountId === address.accountId)));
  if (!addressAllowed || (address.accountId !== null && address.accountId !== previous?.accountId &&
      address.accountId !== pending?.accountId)) {
    throw problem('EGO_ROOM_PAGE_SCOPE', '直播间专用标签的投放版本或户号与登记不符。');
  }
  return {tab, page: tab.page, ...address, previousAccountId: previous?.accountId ?? null,
    pendingAccountId: pending?.accountId ?? null, targetPreviouslyVerified: Boolean(target), currentTargetVerified: Boolean(target && previous === target),
    lastListUrl: target?.listUrl ?? null, previousListUrl: previous?.listUrl ?? null,
    freshBlank: address.route === 'blank' && !previous, temporary};
}

// Ego's tab inventory can lag the Page while Chromium finishes a refresh.
// Retry observation within this same agent-owned tab and registered scope.
async function stableObservation(role, liveTabs, currentRecord, binding, {clean, allowLegacyProject}) {
  const observe = tab => observation(role, currentRecord(), tab, binding, allowLegacyProject);
  let stage;
  for (let attempt = 0; attempt < 4; attempt++) {
    const seen = observe((await liveTabs())[role]);
    const address = await seen.page.url();
    if (!sameAddress(address, seen.tab.url)) {
      observe({...seen.tab, url: address});
      stage = '标签目录与页面地址尚未一致';
    } else if (!clean) return seen;
    else {
      const isDrawer = ['smartDrawer', 'legacyDrawer'].includes(seen.route);
      const usable = isDrawer ? false : seen.route === 'blank' || await seen.page.evaluate(cleanDocument, {url: seen.tab.url});
      if (usable === false) throw problem('EGO_ROOM_PAGE_DIRTY', '直播间标签有尚未核实的抽屉、编辑或确认状态。');
      if (usable === null) stage = '核实页面清洁时仍在加载';
      else if (usable !== true) throw protectedSpace(`清洁检查回执 ${roles[role]}`);
      else {
        const latest = observe((await liveTabs())[role]);
        if (sameAddress(latest.tab.url, seen.tab.url)) return latest;
        stage = '清洁检查前后地址变化';
      }
    }
    if (attempt < 3) await delay(120);
  }
  throw protectedSpace(`${stage} ${roles[role]}`);
}

const emptyPage = role => ({label: roles[role], verified: [], pending: null});

// The creating record is published before the potentially ambiguous SDK call.
// A failed creation can be audited, but never retried by name without an ID.
async function createRoom(api, entries, binding, previous, save, check) {
  const name = previous?.spaceName ?? anchorWorkspaceName(binding.anchor, '直播间');
  const available = candidate => !entries.some(entry => entry.name === candidate);
  let spaceName;
  if (binding.nameAvailable && available(name)) spaceName = name;
  else if (!previous) {
    const fallback = `${name}（${binding.token.slice(0, 8)}）`;
    if (available(fallback)) spaceName = fallback;
  }
  if (!spaceName) throw protectedSpace('待分配名称已被占用');
  const record = {version: 1, anchorId: binding.anchorId, previousSpaceId: previous?.spaceId ?? null,
    spaceId: null, spaceName, profileId: null, requestedProfileId: previous ? previous.requestedProfileId : binding.profileId ?? null,
    addingLegacy: false, temporary: null, pages: {smart: null, legacy: null}};
  await save(record);
  const latest = await api.listTaskSpaces();
  if (latest.some(item => item.name === spaceName || (previous && (item.id === previous.spaceId || item.name === previous.spaceName)))) {
    throw protectedSpace('创建前目录有变化');
  }
  check();
  const {task, entry} = await createAgentWorkspace(api, latest, spaceName, previous?.profileId ?? binding.profileId);
  const created = {...record, spaceId: entry.id, profileId: entry.profileId};
  roomDirectory([entry], created);
  checkTask(task, created);
  await save(created);
  return task;
}

// Parallel readers hold the outer room lease in the host. Only the short
// read/merge/publish of the record needs an additional cross-process lock.
async function updateParallelRoomRecord(binding, check, work) {
  const {openPrivateDb} = await import('../runtime/private-db.mjs');
  const db = openPrivateDb(dirname(binding.path), `${basename(binding.path)}.state.lock`);
  try {
    const deadline = performance.now() + 5_000;
    while (true) {
      check();
      try { db.exec('BEGIN IMMEDIATE'); break; }
      catch (error) {
        if (![5, 6].includes(error.errcode)) throw error;
        if (performance.now() >= deadline) throw problem('EGO_ROOM_STATE_BUSY', '暂未取得直播间标签登记更新锁。');
      }
      await delay(25);
    }
    return await work();
  } finally {
    // No database rows are needed. Exiting a killed worker also releases the lock.
    db.close();
  }
}

export async function openRoomBrowser(api, binding, {readRole, prepareOnly = false, prepared} = {}) {
  const check = bindingCheck(binding);
  check();
  if (readRole !== undefined && (binding.write || !Object.hasOwn(roles, readRole))) throw invalid();
  if (prepareOnly && (binding.write || readRole !== undefined || prepared !== undefined)) throw invalid();
  if (prepared !== undefined && (readRole === undefined || !id(prepared?.spaceId) || !text(prepared.profileId, 180) ||
      !Object.keys(roles).every(role => text(prepared.pageTargets?.[role])) ||
      prepared.pageTargets.smart === prepared.pageTargets.legacy)) throw invalid();
  const readCurrent = async () => {
    const current = await readRecord(binding.path, binding.anchorId);
    if (prepared && (current?.spaceId !== prepared.spaceId || current.profileId !== prepared.profileId || current.addingLegacy ||
        !current.pages.smart || !current.pages.legacy)) throw protectedSpace('同轮双页登记');
    if (current) checkProfile(current, binding.profileId);
    return current;
  };
  let record = await readCurrent();
  const save = async value => {
    await writeWorkspaceRecord(binding.path, checkedRecord(value, binding.anchorId), check);
    record = value;
  };
  if (record?.spaceId === null) throw uncertainCreation();
  const entries = await api.listTaskSpaces();
  let entry = record && roomDirectory(entries, record), task;
  if (entry) {
    check();
    task = await api.taskSpace(record.spaceId);
  } else {
    if (prepared) throw protectedSpace('同轮登记空间离开目录');
    if (!binding.create) throw problem('EGO_ROOM_NOT_READY', '直播间尚无已核实的双页工作区。');
    const current = await api.listTaskSpaces();
    if (record && roomDirectory(current, record)) throw protectedSpace('原空间目录重新出现');
    task = await createRoom(api, current, binding, record, save, check);
  }
  // Labels persist across rounds. All workers in one round also require the
  // same renderer targets that were observed during setup.
  const observed = prepared ? {...prepared.pageTargets} : {};
  const liveTabs = async (expected = Object.keys(roles)) => {
    check();
    if (prepared) record = await readCurrent();
    entry = roomDirectory(await api.listTaskSpaces(), record);
    if (!entry) throw protectedSpace('登记空间离开目录');
    checkTask(task, record);
    const tabs = checkTabs(await task.tabs(), record, expected, observed);
    for (const role of expected) observed[role] ??= tabs[role].targetId;
    check();
    return tabs;
  };
  if (!record.pages.legacy) {
    if (record.addingLegacy) {
      // The first request is the only one ever sent for p2. A known workspace
      // with its original blank p1 and a new agent-owned blank p2 is conclusive.
      let live;
      try { live = await liveTabs(); }
      catch (error) { if (error.code === 'EGO_ROOM_PROTECTED') throw uncertainCreation(); throw error; }
      if (!blankWorkspaceTab(live.smart.url) || !blankWorkspaceTab(await live.smart.page.url()) ||
          !blankWorkspaceTab(await live.legacy.page.url())) throw uncertainCreation();
      const confirmed = await liveTabs();
      if (!sameAddress(confirmed.smart.url, live.smart.url) || !sameAddress(confirmed.legacy.url, live.legacy.url)) {
        throw uncertainCreation();
      }
    } else {
      if (!binding.create) throw problem('EGO_ROOM_NOT_READY', '直播间尚未核实两个专用标签。');
      const {smart} = await liveTabs(['smart']);
      if (!blankWorkspaceTab(await smart.page.url())) throw protectedSpace('起始页已有文档');
      await save({...record, addingLegacy: true, pages: {smart: emptyPage('smart'), legacy: null}});
      const again = await liveTabs(['smart']);
      if (!sameAddress(smart.url, again.smart.url)) throw protectedSpace('开旧版页前起始页变化');
      check();
      const second = await task.newPage();
      const next = await liveTabs();
      if (second?.label !== roles.legacy || (second.targetId != null && second.targetId !== next.legacy.targetId) ||
          !sameAddress(next.smart.url, smart.url) || !blankWorkspaceTab(await next.legacy.page.url())) throw protectedSpace('旧版页创建回执');
    }
    await save({...record, addingLegacy: false, pages: {...record.pages, legacy: emptyPage('legacy')}});
  }
  const tabs = await liveTabs();
  if (prepareOnly) return {spaceId: entry.id, profileId: entry.profileId, pageTargets: observed,
    // A control recovery must restore the old account's borrowed page before
    // either reader can record a pending navigation to a different account.
    restoreBeforeLegacy: Boolean(record.temporary && accountKey(record.temporary) !== accountKey(binding))};
  // Read-only jobs use one edition. Both tab identities remain protected, but
  // a platform redirect on the unused tab must not hide the healthy edition.
  for (const role of readRole ? [readRole] : Object.keys(roles)) observation(role, record, tabs[role], binding, true);

  async function checkPage(role, {clean = false, allowLegacyProject = false} = {}) {
    if (!Object.hasOwn(roles, role)) throw new TypeError('直播间专用标签角色无效。');
    if (prepared && role !== readRole) throw protectedSpace('采集访问另一版标签');
    const stable = await stableObservation(role, liveTabs, () => record, binding, {clean, allowLegacyProject});
    check();
    return stable;
  }

  // Serialize operations within one reader. Parallel readers also merge into
  // the latest durable record, so one page cannot overwrite the other.
  let pending = Promise.resolve();
  const change = operation => {
    const next = pending.then(operation);
    pending = next.catch(() => {});
    return next;
  };
  const saveChange = derive => prepared ? updateParallelRoomRecord(binding, check, async () => {
    await save(derive(await readCurrent()));
  }) : save(derive(record));
  const savePage = (role, value) => saveChange(current => ({...current, pages: {...current.pages, [role]: value}}));
  const {company, accountId} = binding;
  const target = {company, accountId};

  function beginAccountNavigation(role) {
    return change(async () => {
      const current = await checkPage(role, {clean: true});
      const page = record.pages[role];
      if (record.temporary || (page.pending && accountKey(page.pending) !== accountKey(target) &&
          current.accountId !== current.previousAccountId)) {
        throw problem('EGO_ROOM_NAVIGATION_PENDING', '直播间标签已有待核实的导航。');
      }
      await savePage(role, {...page, pending: target});
      const next = await checkPage(role);
      if (!sameAddress(next.tab.url, current.tab.url) &&
          !sameListAddress(role, next.tab.url, current.tab.url, current.accountId)) throw protectedSpace(`导航前地址变化 ${roles[role]}`);
      return next;
    });
  }

  // The caller proves the platform's visible account and current list before
  // committing. Recheck the fixed tab and address before publishing that proof.
  function commitPageAccount(role, {listUrl} = {}) {
    return change(async () => {
      const current = await checkPage(role);
      const page = record.pages[role];
      const known = page.verified.find(item => accountKey(item) === accountKey(target));
      const key = accountKey(target);
      const pendingTarget = page.pending && accountKey(page.pending) === key;
      const previousTarget = known && accountKey(page.verified.at(-1)) === key;
      if (current.accountId !== accountId || (!pendingTarget && !previousTarget) || record.temporary && role === 'smart') {
        throw problem('EGO_ROOM_PAGE_SCOPE', '尚未核实本次户号的直播间专用标签。');
      }
      if (page.pending && !pendingTarget) {
        const settled = await checkPage(role, {clean: true});
        if (!sameListAddress(role, settled.tab.url, current.tab.url, accountId)) throw protectedSpace(`原户回读地址变化 ${roles[role]}`);
      }
      if (listUrl !== undefined && !sameListAddress(role, listUrl, current.tab.url, accountId)) {
        throw problem('EGO_ROOM_PAGE_SCOPE', '待登记的列表地址与本次核实的直播间标签不符。');
      }
      const verified = [...page.verified.filter(item => accountKey(item) !== key).slice(-127),
        {...target, listUrl: listUrl === undefined ? known?.listUrl ?? null : current.tab.url}];
      await savePage(role, {...page, pending: null, verified});
      return checkPage(role);
    });
  }

  function beginLegacyProject() {
    return change(async () => {
      const smart = await checkPage('smart', {clean: true}), legacy = await checkPage('legacy', {clean: true});
      if (record.temporary || ![smart, legacy].every(page => page.targetPreviouslyVerified &&
          page.accountId === accountId && page.previousAccountId === accountId && page.pendingAccountId === null) ||
          smart.route !== 'smartList' || legacy.route !== 'legacyList') throw protectedSpace('借位前双页账户或版本');
      const temporary = {...target, restoreUrl: smart.tab.url};
      await save({...record, temporary});
      const after = await checkPage('smart', {clean: true});
      if (!sameRoomSmartList(after.tab.url, temporary.restoreUrl, accountId)) throw protectedSpace('借位前智擎原列表变化');
      return temporary;
    });
  }

  function endLegacyProject() {
    return change(async () => {
      const {temporary} = record;
      const current = await checkPage('smart', {clean: true, allowLegacyProject: true});
      if (!temporary || current.route !== 'smartList' || current.accountId !== temporary.accountId ||
          !sameRoomSmartList(current.tab.url, temporary.restoreUrl, temporary.accountId)) throw protectedSpace('借位后智擎原列表未恢复');
      await saveChange(latest => ({...latest, temporary: null}));
      return checkPage('smart');
    });
  }

  return {entry, task, tabs, pages: {smart: tabs.smart.page, legacy: tabs.legacy.page},
    previousAccountIds: {smart: record.pages.smart.verified.at(-1)?.accountId ?? null,
      legacy: record.pages.legacy.verified.at(-1)?.accountId ?? null},
    checkPage, beginAccountNavigation, commitPageAccount, beginLegacyProject, endLegacyProject};
}

export async function retireRoomBrowser(api, binding) {
  const check = bindingCheck(binding);
  check();
  const record = await readRecord(binding.path, binding.anchorId);
  if (!record) return {status: 'absent'};
  if (record.spaceId === null) return {status: 'protected', reason: 'EGO_ROOM_CREATION_UNCERTAIN'};
  const spaceId = record.spaceId;
  const directory = async () => roomDirectory(await api.listTaskSpaces(), record);
  let stage = '回收前';
  let finishAcknowledged = false;
  try {
    if (!await directory()) return {status: 'gone', spaceId};
    if (record.addingLegacy || !record.pages.smart || !record.pages.legacy ||
        (binding.profileId !== undefined && binding.profileId !== record.profileId)) throw protectedSpace('回收所需的双页或配置登记');
    check();
    const task = await api.taskSpace(spaceId);
    checkTask(task, record);
    const tabs = checkTabs(await task.tabs(), record, Object.keys(roles));
    for (const role of Object.keys(roles)) {
      const {tab, page, route} = observation(role, record, tabs[role], binding, true);
      if (!sameAddress(await page.url(), tab.url) || ['smartDrawer', 'legacyDrawer'].includes(route) ||
          (route !== 'blank' && await page.evaluate(cleanDocument, {url: tab.url}) !== true)) throw protectedSpace(`回收前页面未稳定或有编辑 ${roles[role]}`);
    }
    if (!await directory()) return {status: 'gone', spaceId};
    checkTask(task, record);
    const observed = Object.fromEntries(Object.entries(tabs).map(([role, tab]) => [role, tab.targetId]));
    const latest = checkTabs(await task.tabs(), record, Object.keys(roles), observed);
    if (Object.keys(roles).some(role => !sameAddress(latest[role].url, tabs[role].url))) throw protectedSpace('回收前页面地址变化');
    check();
    stage = '回收后目录复查';
    try {
      await task.finish({keep: []});
      finishAcknowledged = true;
    } catch { /* A lost close receipt is reconciled only through directory reads. */ }
    // Ego may report changed ownership before it removes a closed space.
    // The close has been dispatched. From here the directory is read-only.
    const deadline = performance.now() + 1000;
    let changed;
    while (true) {
      check();
      const spaces = await api.listTaskSpaces();
      check();
      if (!spaces.some(entry => entry.id === spaceId)) return {status: finishAcknowledged && !changed ? 'finished' : 'gone', spaceId};
      try { roomDirectory(spaces, record); }
      catch (error) {
        if (!error.stage) throw error;
        changed ??= `回收后${error.stage}`;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw protectedSpace(changed ?? (finishAcknowledged ? '回收后原编号仍在目录' : '回收提交回执待核'));
      await delay(Math.min(120, remaining));
    }
  } catch (error) {
    if (error.code === 'EGO_ROOM_LOCK_LOST') throw error;
    return {status: 'protected', spaceId, reason: error.code ?? 'EGO_ROOM_RETIRE_FAILED', stage: error.stage ?? stage,
      ...(finishAcknowledged && {finishAcknowledged})};
  }
}

async function invokeRetirement(binding, signal) {
  const {runBrowserModule} = await import('../dashboard/platform.mjs');
  return runBrowserModule(worker, 'retireRoomBrowser', [binding], signal,
    {label: '回收直播间工作区', timeout: 20_000, maxBuffer: 64 * 1024});
}

export async function confirmRoomRetirement({listTaskSpaces}, binding, spaceId) {
  const check = bindingCheck(binding);
  check();
  const record = await readRecord(binding.path, binding.anchorId);
  if (!id(spaceId) || record?.spaceId !== spaceId) throw invalid();
  const gone = !(await listTaskSpaces()).some(entry => entry.id === spaceId);
  check();
  return gone;
}

async function verifyRetirement(binding, spaceId, signal) {
  const {runBrowserModule} = await import('../dashboard/platform.mjs');
  return runBrowserModule(worker, 'confirmRoomRetirement', [binding, spaceId], signal,
    {api: ['listTaskSpaces'], label: '复查原直播间工作区编号', timeout: 4_000, maxBuffer: 64 * 1024});
}

export async function releaseRoomBrowser(scope, {
  invoke = invokeRetirement, verify = invoke === invokeRetirement ? verifyRetirement : undefined, canRelease = () => true, openSpace
} = {}) {
  return withRoomBrowser(scope, async binding => {
    if (!await canRelease(scope)) return {status: 'protected', reason: 'EGO_ROOM_STILL_REQUIRED'};
    const record = await readRecord(binding.path, binding.anchorId);
    if (!record) return {status: 'absent'};
    if (record.spaceId === null) return {status: 'protected', reason: 'EGO_ROOM_CREATION_UNCERTAIN'};
    const result = await invoke(binding, scope.signal);
    if (!['gone', 'finished', 'protected'].includes(result?.status) || result.spaceId !== record.spaceId) {
      throw problem('EGO_ROOM_RETIRE_FAILED', '直播间工作区回收回执与登记编号不符。');
    }
    const {finishAcknowledged, ...outcome} = result;
    if (outcome.status === 'protected' && finishAcknowledged === true && verify) {
      // The Ego runtime can release the closed space only when its round ends.
      // A fresh runtime observes the original ID under the same room lease.
      try {
        if (await verify(binding, record.spaceId, scope.signal) === true) return {status: 'gone', spaceId: record.spaceId};
      } catch { scope.signal?.throwIfAborted(); }
    }
    return outcome;
  }, {create: false, retiring: true, openSpace});
}
