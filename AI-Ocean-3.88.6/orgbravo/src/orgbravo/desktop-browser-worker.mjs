import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {hasFields, isAccountId} from './server-config.mjs';
import {projectListAddress} from './desktop-address.mjs';
import {beijingDay} from '../simple/today-live-rooms-time.mjs';
import {blankWorkspaceTab, createAgentWorkspace} from '../../support/oceanengine-ad-monitor-egolite/scripts/workspace-name.mjs';
import {inventoryLoginTransfer} from '../../support/oceanengine-ad-monitor-egolite/scripts/inventory-project-list.mjs';
import {rememberCreatedWorkspace, retireCreatedWorkspaces, retirementReceipt} from '../../support/oceanengine-ad-monitor-egolite/scripts/workspace-retirement.mjs';
import {matchesProjectList, validProjectQuery} from '../../support/oceanengine-ad-monitor-egolite/scripts/zhiqing-controls.mjs';
import {projectRoot} from '../../support/oceanengine-ad-monitor-egolite/scripts/zhiqing-ego.mjs';

const protectedSpace = () => new Error('本次临时工作区的控制权、配置或标签已变化，已保留现场。');
const explicitProfile = id => typeof id === 'string' && id.length > 0 && id.length <= 180 &&
  id.trim() === id && !/[\p{C}\p{Zl}\p{Zp}]/u.test(id);

function permittedPage(address, scope) {
  const {accountId, day, projectId} = scope;
  if (matchesProjectList(address, accountId, true, day)) return true;
  if (scope.inspection !== true || scope.edition !== 'task' || !isAccountId(projectId) ||
      !isAccountId(scope.id) || scope.id === projectId) return false;
  const url = URL.parse(address);
  if (!url || url.origin !== 'https://ad.oceanengine.com' || url.username || url.password || url.hash ||
      url.searchParams.getAll('aadvid').length !== 1 || url.searchParams.get('aadvid') !== accountId ||
      !validProjectQuery(url, true, day)) return false;
  return /^\/ad\/web\/std\/manage\/std-drawer\/[^/]+\/(\d+)(?:\/[^/]+)*\/?$/u.exec(url.pathname)?.[1] === projectId;
}

function addressIssue(address, accountId) {
  const url = URL.parse(address);
  if (inventoryLoginTransfer(address) || url && ['https://ad.oceanengine.com', 'https://business.oceanengine.com',
    'https://passport.oceanengine.com', 'https://sso.oceanengine.com'].includes(url.origin) &&
    /\/(?:login|signin|passport)(?:\/|$)/iu.test(url.pathname)) return '登录失效';
  const ids = url?.searchParams.getAll('aadvid');
  if (url?.origin === 'https://ad.oceanengine.com' && ids.length === 1 && isAccountId(ids[0]) &&
      ids[0] !== accountId) return '账号不符';
  return '页面地址';
}

function pageIssue({accountId, address, projectRoot}) {
  if (location.href !== address) return '页面地址';
  const visible = selector => [...document.querySelectorAll(selector)].filter(el =>
    el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden' && !el.closest('[hidden],[aria-hidden="true"]'));
  const login = /请(?:重新|先)?登录|登录(?:状态)?(?:已)?(?:过期|失效)|扫码登录|安全验证/u;
  const notices = visible('[role="alert"],[role="dialog"],[aria-live="assertive"],.ovui-message,.ovui-notification');
  if (/登录|安全验证/u.test(document.title) || visible('input[type="password"]').length ||
      notices.some(el => login.test(el.innerText))) return '登录失效';
  const headers = visible('.navigator-ocean-navigator-user-account-info-description-default');
  const ids = headers.flatMap(el => [...el.innerText.matchAll(/(?:^|\s)ID\s*[:：]\s*(\d+)(?=\s|$)/giu)].map(match => match[1]));
  if (ids.some(id => id !== accountId)) return '账号不符';
  if (!headers.length && login.test(document.body?.innerText ?? '')) return '登录失效';
  if (headers.length !== 1 || ids.length !== 1 || visible(projectRoot).length !== 1 ||
      visible('.oc-promotion-tool-bar').length !== 1) return '页面结构变化';
  return null;
}

export function checkWorkspace(spaces, tabs, proof, scope, blank, note) {
  const matches = spaces.filter(space => space.id === proof.spaceId || space.name === proof.spaceName);
  const [space] = matches, [tab] = tabs;
  if (matches.length !== 1 || space.id !== proof.spaceId || space.name !== proof.spaceName ||
      space.ownership !== 'agent' || space.createdBy !== 'agent' || space.pinned || space.profileId !== proof.profileId) {
    note?.('工作区归属');
    throw protectedSpace();
  }
  if (tabs.length !== 1 || tab.openedBy !== 'agent' || tab.label !== proof.label || tab.targetId !== proof.targetId) {
    note?.('标签归属');
    throw protectedSpace();
  }
  if (!(blank ? blankWorkspaceTab(tab.url) : permittedPage(tab.url, scope))) {
    note?.(blank ? '初始标签' : blankWorkspaceTab(tab.url) ? '页面仍为空白' : addressIssue(tab.url, scope.accountId));
    throw protectedSpace();
  }
}

function checkActive(path, day) {
  if (beijingDay(Date.now()) !== day || existsSync(path + '.stop')) throw protectedSpace();
}

function inspectionStep(method, args, scope, blank, address) {
  if (method === 'goto') return '打开项目列表';
  if (method === 'url') {
    if (blank) return '初始标签';
    return scope.edition === 'task' && new URL(address).pathname.includes('/std-drawer/') ? '任务抽屉地址' : '项目列表地址';
  }
  if (method === 'click') return '项目翻页';
  const [fn, fields] = args;
  if (fields?.mode === 'read') return '任务设置';
  if (fields?.operation) return fields.operation === 'inspect' ? '任务清单' : '任务抽屉';
  if (fn?.name === 'documentState') return '首屏校验';
  if (fn?.name === 'tableSnapshot') return '项目表格';
  if (fn?.name === 'projectSurface') return '项目清单';
  return scope.edition === 'task' ? '任务核对' : '项目核对';
}

function guardedPage(api, task, proof, scope, path, note, track) {
  note?.('打开专用标签');
  const page = task.page(proof.label);
  let blank = true;
  const checked = method => async (...args) => {
    note?.('工作区归属');
    const spaces = await api.listTaskSpaces();
    note?.('标签归属');
    const tabs = await task.tabs();
    checkWorkspace(spaces, tabs, proof, scope, blank, note);
    track?.(tabs[0].url);
    const options = args[1];
    const cleanup = scope.edition === 'task' && method === 'evaluate' && (options?.operation === 'leave' ||
      options?.mode === 'read' && options.pricingOnly && ['cancel', 'afterCancel'].includes(options.op));
    note?.('统计日期');
    if (!cleanup) checkActive(path, scope.day);
    if (method === 'goto') {
      if (args[0] !== projectListAddress(scope.accountId, scope.day)) throw protectedSpace();
      blank = false;
    }
    note?.(inspectionStep(method, args, scope, blank, tabs[0].url));
    return page[method](...args);
  };
  return Object.fromEntries(['url', 'goto', 'reload', 'evaluate', 'click', 'waitForFunction'].map(key => [key, checked(key)]));
}

function originalProof({proof, spaceName, profileId}) {
  const record = retirementReceipt(proof);
  if (!record || record.spaceName !== spaceName || !explicitProfile(profileId) || record.profileId !== profileId) throw protectedSpace();
  return record;
}

export async function retire(api, request, note, tracking) {
  const {accountId, path, inspection, edition} = request;
  note?.('读取回收记录');
  const proof = originalProof(request);
  const recovery = tracking && await import('./desktop-recovery.mjs');
  const saved = recovery ? recovery.readPrivateRecord(path) : JSON.parse(await readFile(path, 'utf8'));
  if (!isDeepStrictEqual(proof, saved)) throw protectedSpace();
  note?.('回收归属');
  const spaces = await api.listTaskSpaces();
  if (workspaceGone(spaces, proof)) throw protectedSpace();
  const task = await api.taskSpace(proof.spaceId);
  if (task.spaceId !== proof.spaceId || task.name !== proof.spaceName || task.ownership !== 'agent' ||
      task.profileId != null && task.profileId !== proof.profileId) throw protectedSpace();
  const tabs = await task.tabs();
  checkWorkspace(spaces, tabs, proof, request, blankWorkspaceTab(tabs[0]?.url), note);
  const address = tabs[0].url;
  recovery?.checkRetirement(path, proof, tracking, address);
  if (!blankWorkspaceTab(address)) {
    const issue = await task.page(proof.label).evaluate(pageIssue, {accountId, address, projectRoot});
    if (issue !== null) {
      note?.(issue);
      throw protectedSpace();
    }
  }
  const verified = {
    async listTaskSpaces() {
      const current = await api.listTaskSpaces();
      if (workspaceGone(current, proof)) throw protectedSpace();
      return current;
    },
    taskSpace(id) {
      if (id !== proof.spaceId) throw protectedSpace();
      return {
        spaceId: task.spaceId, name: task.name, ownership: task.ownership,
        async tabs() {
          const current = await task.tabs();
          if (current[0]?.url !== address) throw protectedSpace();
          return current;
        },
        page: label => task.page(label),
        finish(options) {
          recovery?.checkRetirement(path, proof, tracking, address);
          return task.finish(options);
        },
      };
    },
  };
  const role = inspection === true && edition === 'task' ? 'inventory' : 'zhiqing';
  note?.('关闭工作区');
  const [result] = await retireCreatedWorkspaces(verified, accountId, [{role, proof}]);
  if (result.status !== 'finished') {
    note?.('保留现场');
    throw protectedSpace();
  }
  return result.status;
}

export function workspaceGone(spaces, proof) {
  // Ego 的系统目录编号为零，创建凭据仍只接受正整数编号。
  if (!retirementReceipt(proof) || !Array.isArray(spaces) || spaces.some(entry =>
    !Number.isSafeInteger(entry?.id) || entry.id < 0 || typeof entry.name !== 'string') ||
    new Set(spaces.map(entry => entry.id)).size !== spaces.length) throw protectedSpace();
  const matches = spaces.filter(entry => entry.id === proof.spaceId || entry.name === proof.spaceName);
  if (!matches.length) return true;
  const [entry] = matches;
  if (matches.length !== 1 || entry.id !== proof.spaceId || entry.name !== proof.spaceName ||
      entry.profileId !== proof.profileId || entry.ownership !== 'agent' || entry.createdBy !== 'agent' || entry.pinned) {
    throw protectedSpace();
  }
  return false;
}

export async function confirmRetired({listTaskSpaces}, request, note) {
  note?.('确认回收归属');
  const proof = originalProof(request);
  for (const wait of [0, 120, 350]) {
    if (wait) await delay(wait);
    if (workspaceGone(await listTaskSpaces(), proof)) return true;
  }
  note?.('回收后仍存在');
  throw protectedSpace();
}

async function inWorkspace(api, request, scope, runInspectionPage, note, binding) {
  const {spaceName, profileId, path} = request;
  note?.('工作区目录');
  const spaces = await api.listTaskSpaces();
  note?.('工作区重名');
  if (spaces.some(entry => entry.name === spaceName)) throw protectedSpace();
  note?.('统计日期');
  checkActive(path, scope.day);
  note?.('创建工作区');
  const {task, entry} = await createAgentWorkspace(api, spaces, spaceName, profileId);
  note?.('新建标签');
  const tabs = await task.tabs();
  if (tabs.length !== 1 || task.name !== spaceName || task.ownership !== 'agent') throw protectedSpace();
  note?.('写入创建记录');
  await rememberCreatedWorkspace(path, task, entry, tabs[0]);
  note?.('读取创建记录');
  const recovery = binding && await import('./desktop-recovery.mjs');
  const proof = retirementReceipt(recovery ? recovery.readPrivateRecord(path) : JSON.parse(await readFile(path, 'utf8')));
  if (!proof || proof.spaceId !== task.spaceId || proof.spaceName !== spaceName || proof.profileId !== entry.profileId ||
      proof.label !== tabs[0].label || proof.targetId !== tabs[0].targetId) {
    note?.('创建记录不符');
    throw protectedSpace();
  }
  const guard = {...scope, inspection: true};
  const track = recovery?.trackWorkspace(path, proof, binding);
  track?.(tabs[0].url);
  let result;
  try {
    result = await runInspectionPage(guardedPage(api, task, proof, guard, path, note, track), scope);
  } catch (error) {
    const current = await api.listTaskSpaces();
    if (workspaceGone(current, proof)) throw protectedSpace();
    const latest = await task.tabs();
    checkWorkspace(current, latest, proof, guard, false, note);
    const issue = await task.page(proof.label).evaluate(pageIssue, {accountId: scope.accountId, address: latest[0].url, projectRoot});
    if (issue) note?.(issue);
    throw error;
  }
  note?.('最终归属');
  checkWorkspace(await api.listTaskSpaces(), await task.tabs(), proof, guard, false);
  return result;
}

const workspaceFields = ['spaceName', 'profileId', 'path', 'accountId', 'projectId', 'day'];

export async function inspect(api, request, note, binding) {
  note?.('输入参数');
  if (!hasFields(request, [...workspaceFields, 'edition', 'id'], [])) throw protectedSpace();
  const {accountId, edition, id, projectId, day, profileId} = request;
  if (!explicitProfile(profileId) || ![accountId, id, projectId].every(isAccountId) ||
      !['standard', 'task'].includes(edition) || (edition === 'standard') !== (id === projectId)) throw protectedSpace();
  note?.('统计日期');
  if (day !== beijingDay(Date.now())) throw protectedSpace();
  note?.('加载读取模块');
  const {runInspectionPage} = await import('./desktop-inspection.mjs');
  return inWorkspace(api, request, {accountId, edition, id, projectId, day}, runInspectionPage, note, binding);
}
