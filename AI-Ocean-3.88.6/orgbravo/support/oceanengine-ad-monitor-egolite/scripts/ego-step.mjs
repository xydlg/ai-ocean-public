import { readFile, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { matchesAccount } from './zhiqing-controls.mjs';
import { blankWorkspaceTab, createAgentWorkspace, workspaceNameChoices } from './workspace-name.mjs';
import { writeWorkspaceRecord } from './workspace-store.mjs';
import { rememberCreatedWorkspace } from './workspace-retirement.mjs';

// 此模块在 ego-browser nodejs 中运行，文件只写入宿主为本次调用创建的私有目录。
export const spacePrefix = '巨量投放监控 0.11 · ';

function problem(code, message) {
  return Object.assign(new Error(message), { code });
}

function legacySpaceName(name, accountId, allowLegacy) {
  if (typeof name !== 'string' || !name.startsWith(spacePrefix)) return false;
  const suffix = name.slice(spacePrefix.length);
  return new RegExp('^' + accountId + ' · [a-f0-9]{8}$', 'u').test(suffix)
    || (allowLegacy && /^[a-f0-9]{8}$/u.test(suffix));
}

async function pendingName(path) {
  if (!path) return undefined;
  let contents;
  try { contents = await readFile(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  try {
    const name = JSON.parse(contents);
    if (typeof name === 'string' && name.trim()) return name;
  } catch { /* A damaged receipt cannot be used as workspace identity. */ }
  throw problem('EGO_SPACE_STATE_INVALID', '建立工作区时的本机记录无效，请核对原空间。');
}

function requireOriginalAbsent(entries, previous, createdId) {
  if (previous && entries.some(({id,name}) => id===previous.id || name===previous.name && id!==createdId)) {
    throw problem('EGO_SPACE_REBIND_REQUIRED', '原工作区编号或名称重新出现，请核对后再取数。');
  }
}

async function selectSpace(api, request, accountId, identity) {
  const { spaceId, spaceName, preferredName } = request;
  const entries = await api.listTaskSpaces();
  requireOriginalAbsent(entries, request.missingSpace);
  const names = workspaceNameChoices(preferredName, accountId);
  let entry = spaceId == null ? undefined : entries.find(item => item.id === spaceId);
  const rebind = request.rebindFrom != null || request.confirmCreation === true;
  if (request.rebindFrom != null && (request.action !== 'read' || !request.retained || !entry || entry.name !== spaceName
      || entries.some(item => item.id === request.rebindFrom) || entries.filter(item => item.name === spaceName).length !== 1)) {
    throw problem('EGO_SPACE_MISMATCH', '候选编号没有唯一对应原空间名，或原编号仍然存在。已保留原绑定。');
  }
  if (request.confirmCreation && (request.action !== 'read' || !entry || !preferredName
      || !names.includes(entry.name)
      || entries.filter(item => item.name === entry.name).length !== 1)) {
    throw problem('EGO_SPACE_MISMATCH', '候选编号没有唯一对应首建时选定的空间名。已保留原记录。');
  }
  const privateName = legacySpaceName(spaceName, accountId, false);
  // 旧版名称含本户号和专用随机指纹。编号变化时只用这种旧名定位，之后仍须验证原标签的本户地址。
  if (!entry && privateName && (spaceId == null || request.recoverMissing)) {
    const matches = entries.filter(item => item.name === spaceName);
    if (matches.length > 1) throw problem('EGO_SPACE_MISMATCH', '同一旧工作区指纹命中了多个空间。');
    entry = matches[0];
  }
  if (!entry && spaceId != null) {
    if (request.registered && entries.some(item => item.name === spaceName)) {
      throw problem('EGO_SPACE_REBIND_REQUIRED', '已登记的空间编号已变化，请在浏览器核对原空间和投放标签，再用 --space-id 指定核实的新编号。');
    }
    throw problem('EGO_SPACE_GONE', '上次的 ego lite 工作区已关闭。');
  }
  const target = names.slice(request.qualifyName ? 1 : 0)
    .find(name => !entries.some(item => item.id !== entry?.id && item.name === name));
  if (!entry) {
    if (request.action !== 'read') throw problem('EGO_SPACE_GONE', '上次的 ego lite 工作区已关闭。');
    if (!preferredName) throw problem('EGO_SELECTION_REQUIRED', '建立本户工作区前请先选定主播和投放版本，或传入 --anchor。');
    const pending = await pendingName(request.creationPath);
    const interrupted = pending ? [pending] : request.interrupted ? names : [];
    if (entries.some(item => interrupted.includes(item.name))) {
      // A display name cannot establish ownership after an interrupted creation.
      throw problem('EGO_SPACE_REBIND_REQUIRED', '上次建空间时中断，请在浏览器核对同名空间及本户投放标签，再用 --space-id 指定其编号。');
    }
    if (!target) throw problem('EGO_SPACE_NAME_CONFLICT', '主播和版本的空间名及带户号的名称都已被占用，请先核对已有空间。');
    if (request.creationPath) await writeWorkspaceRecord(request.creationPath, target);
    const {task,entry:created,spaces} = await createAgentWorkspace(api, entries, target);
    requireOriginalAbsent(spaces, request.missingSpace, task.spaceId);
    Object.assign(identity, { spaceId: task.spaceId, spaceName: target, spaceUse: 'created' });
    return { task, created };
  }

  const recoveredId = entry.id !== spaceId;
  const registered = (request.registered && !recoveredId) || rebind;
  const originalName = entry.name === spaceName || request.confirmCreation === true;
  const earlierName = workspaceNameChoices(request.priorPreferredName, accountId).includes(entry.name);
  const renamed = registered && !originalName && (entry.name === target || earlierName) &&
    entries.filter(item => item.name === entry.name).length === 1;
  const verifiedLegacy = legacySpaceName(entry.name, accountId, !recoveredId) && (spaceName == null || originalName);
  if (!(registered && originalName) && !renamed && !verifiedLegacy) {
    throw problem('EGO_SPACE_MISMATCH', '这个工作区与本账户登记的投放监控工作区不相符。');
  }
  const requireAccountTab = !!(recoveredId || renamed || rebind);
  const known = registered || (originalName && privateName);
  Object.assign(identity, { spaceId: entry.id, spaceName: entry.name, spaceUse: recoveredId || rebind ? 'recovered' : 'reused' });
  if (target && target !== entry.name) identity.requestedName = target;
  if (entry.ownership === 'agent') return { task: await api.taskSpace(entry.id), known, requireAccountTab };
  const retainedHere = !request.scheduledRead && request.retained && known;
  const explicitReturn = request.resumeControl && spaceId === entry.id && (known || verifiedLegacy);
  if (entry.ownership === 'user' && request.action === 'read' && (retainedHere || explicitReturn || (!request.scheduledRead && request.confirmCreation))) {
    if (!retainedHere) identity.spaceUse = 'recovered';
    return { task: await api.claimTaskSpace(entry.id), known, requireAccountTab, claimed: true };
  }
  if (entry.ownership === 'agentDelegatedToUser' && explicitReturn && request.action === 'read') {
    identity.spaceUse = 'recovered';
    return { task: await api.takeOverTaskSpace(entry.id), known, requireAccountTab, tookOver: true };
  }
  throw problem('EGO_USER_CONTROL', 'ego lite 工作区目前由用户控制，需由用户确认交回后再继续。');
}

function loginPage(url, accountId) {
  let current;
  try { current = new URL(url); } catch { return false; }
  const ids = current.searchParams.getAll('aadvid');
  return current.protocol === 'https:' && !current.username && !current.password
    && ['sso.oceanengine.com', 'passport.oceanengine.com', 'ad.oceanengine.com'].includes(current.host)
    && (ids.length === 0 || (ids.length === 1 && ids[0] === accountId))
    && /(?:^|[./_-])(?:sso|passport|login|signin|verify|captcha)(?:$|[./_-])/iu.test(current.hostname + current.pathname);
}

async function selectPage({ task, created, known, requireAccountTab, claimed, tookOver }, request, accountId, identity) {
  const tabs = await task.tabs();
  if (identity.spaceUse === 'created') {
    // taskSpace(name) 也能返回已有空间。防止列表检查与创建之间出现的同名空间把其广告页交给本户。
    const first = tabs[0];
    if (tabs.length !== 1 || first.label !== 'p1' || first.openedBy !== 'agent' || !blankWorkspaceTab(first.url)) {
      throw problem('EGO_SPACE_NAME_CONFLICT', '按名称取得的空间已有标签，请核对该名称的归属后重试。');
    }
    await rememberCreatedWorkspace(request.workspaceReceiptPath, task, created, first);
    return task.page(first.label);
  }
  const owned = tabs.filter(tab => tab.openedBy === 'agent');
  const matching = owned.filter(tab => matchesAccount(tab.url, accountId));
  if (request.rebindFrom != null || request.confirmCreation) {
    const accountTabs = tabs.filter(tab => matchesAccount(tab.url, accountId));
    if (accountTabs.length !== 1 || !['agent', 'unknown'].includes(accountTabs[0].openedBy)
        || owned.some(tab => tab !== accountTabs[0] && !blankWorkspaceTab(tab.url))) {
      throw problem('EGO_SPACE_MISMATCH', '候选空间没有可唯一确认的本户原投放标签。已保留原绑定。');
    }
  }
  // 重启后原保留页可能标成 unknown。仅在已确认的空间按完整户号找回唯一原页，或按上轮的已接管标签交回。
  const restored = known && (request.retained || request.pageLabel || request.hadAccountPage || request.confirmCreation)
    ? tabs.filter(tab => tab.openedBy === 'unknown' && matchesAccount(tab.url, accountId)) : [];
  if (restored.length > 1 && !matching.length) throw problem('EGO_PAGE_AMBIGUOUS', '工作区中有多个来源未标记的本户投放页。');
  const candidates = matching.length ? matching : restored;
  const labeled = !claimed && request.pageLabel ? candidates.find(tab => tab.label === request.pageLabel) : undefined;
  let tab = labeled;
  if (request.action === 'finish') {
    if (!tab) throw problem('EGO_PAGE_GONE', '刚读取的本户投放标签已关闭或已切换，请核对后重试。');
    if (owned.some(other => other !== tab && !blankWorkspaceTab(other.url))) {
      throw problem('EGO_PAGE_AMBIGUOUS', '工作区还有其他由助手打开的页面，请先确认要保留的页面。');
    }
  } else if (!tab) {
    if (candidates.length > 1) throw problem('EGO_PAGE_AMBIGUOUS', '工作区中有多个本户投放页，无法唯一确定上次的标签。');
    tab = candidates[0];
  }
  if (!tab && requireAccountTab) throw problem('EGO_PAGE_GONE', '空间编号或名称已变化，未找到唯一可确认归属的原户号投放标签。');
  if (!tab && (known || legacySpaceName(identity.spaceName, accountId, false))) {
    const first = owned.find(item => item.label === (request.pageLabel ?? 'p1'));
    if (!request.retained && first && blankWorkspaceTab(first.url)) tab = first;
    if (!tab && tookOver) {
      const returned = task.userPage();
      const handedBack = owned.filter(item => returned?.targetId && item.targetId
        ? item.targetId === returned.targetId : !!returned?.label && item.label === returned.label);
      if (handedBack.length === 1 && loginPage(handedBack[0].url, accountId)) tab = handedBack[0];
    }
  }
  if (tab) {
    identity.tabReuse = true;
    return tab.label ? task.page(tab.label) : await task.adopt(tab.page);
  }
  if (request.action === 'read' && request.retained && !owned.length
      && !tabs.some(item => item.openedBy === 'unknown' && !blankWorkspaceTab(item.url))) {
    return await task.newPage();
  }
  throw problem('EGO_PAGE_GONE', '未能确认上次的本户专用投放标签，请在原工作区核对。');
}

export async function executeStep(api, request) {
  const activity = join(request.directory, 'activity');
  const result = join(request.directory, 'result.json');
  const identity = { spaceId: request.spaceId, spaceName: request.spaceName, pageLabel: request.pageLabel, tabReuse: false };
  let packet;
  try {
    const accountId = request.accountId ?? request.readOptions?.accountId;
    if (typeof accountId !== 'string' || !/^\d+$/u.test(accountId)
        || (request.readOptions?.accountId != null && request.readOptions.accountId !== accountId)) {
      throw problem('EGO_ACCOUNT_MISMATCH', '需要本轮选定的完整投放户号。');
    }
    const selected = await selectSpace(api, request, accountId, identity);
    const { task } = selected;
    if (task.spaceId !== identity.spaceId || (task.name != null && task.name !== identity.spaceName)) {
      throw problem('EGO_SPACE_MISMATCH', '浏览器返回的工作区与本户绑定不符。');
    }
    identity.acquired = true;
    let page;
    try { page = await selectPage(selected, request, accountId, identity); }
    catch (error) {
      // 显式核对候选编号时需要先取得控制才能读标签。归属不匹配就交回，保留所有页。
      if ((request.rebindFrom != null || request.confirmCreation) && selected.claimed) {
        try { await task.handOff(); }
        catch { error.message += ' 未确认候选空间已交回，请在浏览器核对控制权。'; }
      }
      throw error;
    }
    identity.pageLabel = page.label;
    identity.verifiedPage = true;
    await writeFile(activity, JSON.stringify({ spaceId: identity.spaceId, spaceName: identity.spaceName, verifiedPage: true }),
      { flag: 'wx', mode: 0o600 });
    if (request.action === 'finish') {
      await task.finish({ keep: [page.label] });
      packet = { ok: true, ...identity };
    } else {
      // 多广告账户可能连续翻很多页。宿主按距离上次已核对的页面的时间判断停滞。
      let touched = Date.now();
      const onProgress = async () => {
        const now = Date.now();
        if (now - touched < 1000) return;
        touched = now;
        const time = new Date(now);
        await utimes(activity, time, time);
      };
      const { collect } = await import('./zhiqing-ego.mjs');
      const report = await collect(task, page, { ...request.readOptions, onProgress });
      packet = { ok: true, ...identity, report };
    }
  } catch (error) {
    packet = { ok: false, ...identity, code: error.code || 'EGO_READ_FAILED', error: String(error.message || error).split('\n')[0] };
  }
  // CLI 可能把控制台文字写到任一输出流。单独传送结果，避免明细随诊断文字被截断。
  await writeFile(result, JSON.stringify(packet), { flag: 'wx', mode: 0o600 });
}
