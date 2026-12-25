import {access} from 'node:fs/promises';
import {writeWorkspaceRecord} from './workspace-store.mjs';
import {blankWorkspaceTab} from './workspace-name.mjs';
import {matchesAccount} from './zhiqing-controls.mjs';

export function retirementReceipt(value) {
  if (!Number.isSafeInteger(value?.spaceId) || value.spaceId < 1 || value.label !== 'p1' ||
      ![value.spaceName, value.profileId, value.targetId].every(part =>
        typeof part === 'string' && part.length > 0 && part.length <= 512 && !/\p{Cc}/u.test(part))) return null;
  const {spaceId, spaceName, profileId, label, targetId} = value;
  return {spaceId, spaceName, profileId, label, targetId};
}

export async function rememberCreatedWorkspace(path, task, entry, tab) {
  if (!path || entry?.ownership !== 'agent' || entry.createdBy !== 'agent' || entry.pinned ||
      tab?.openedBy !== 'agent' || !blankWorkspaceTab(tab.url)) return;
  const proof = retirementReceipt({spaceId: task.spaceId, spaceName: entry.name, profileId: entry.profileId,
    label: tab.label, targetId: tab.targetId});
  if (proof) await writeWorkspaceRecord(path, proof);
}

function compatible(entry, proof) {
  return entry?.id === proof.spaceId && entry.name === proof.spaceName && entry.profileId === proof.profileId &&
    entry.ownership === 'agent' && entry.createdBy === 'agent' && !entry.pinned;
}

function dedicatedTab(tabs, proof) {
  const [tab] = tabs;
  return tabs.length === 1 && tab.label === proof.label && tab.targetId === proof.targetId &&
    tab.openedBy === 'agent' ? tab : null;
}

function accountPage(address, accountId, role) {
  if (role === 'zhiqing') return matchesAccount(address, accountId);
  let url;
  try { url = new URL(address); }
  catch { return false; }
  if (url.origin !== 'https://ad.oceanengine.com' || url.username || url.password || url.hash ||
      url.searchParams.getAll('aadvid').length !== 1 || url.searchParams.get('aadvid') !== accountId) return false;
  return role === 'legacy' ? /^\/promotion\/promote-manage\/(?:ad|project)\/?$/u.test(url.pathname) :
    /^\/ad\/web\/std\/manage(?:\/std-drawer\/[^/]+\/\d+(?:\/[^/]+)*)?\/?$/u.test(url.pathname);
}

function cleanPage({url, listOnly = false}) {
  if (location.href !== url || window.onbeforeunload) return false;
  const visible = element => element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0;
  const editors = 'input[type="password"],.ovui-modal,[role="dialog"],[aria-modal="true"],[data-dirty="true"],' +
    '[data-unsaved="true"],.oriented-control,.edit-budget,.edit-bid,[contenteditable="true"],textarea:not([readonly]),' +
    '.ovui-popover input,.ovui-popover button,tr td input:not([readonly]):is([type="text"],[type="number"],:not([type]))';
  if ([...document.querySelectorAll(editors)].some(visible)) return false;
  if (listOnly && [...document.querySelectorAll('.ovui-drawer,.info-drawer')].some(visible)) return false;
  return ![...document.querySelectorAll('.ovui-drawer button,.info-drawer button')].some(el =>
    visible(el) && /^(?:保存|确定|提交|发布)$/u.test(el.innerText.trim()));
}

async function cleanReadOnlyProof(api, task, entry, tab, accountId, role) {
  const proof = retirementReceipt({spaceId: task.spaceId, spaceName: entry.name, profileId: entry.profileId,
    label: tab.label, targetId: tab.targetId});
  if (!proof || task.ownership !== 'agent' || task.name !== proof.spaceName || !accountPage(tab.url, accountId, role)) return null;
  if (role === 'inventory' && !/^\/ad\/web\/std\/manage\/?$/u.test(new URL(tab.url).pathname)) return null;
  const matches = (await api.listTaskSpaces()).filter(item => item.id === proof.spaceId || item.name === proof.spaceName);
  if (matches.length !== 1 || !compatible(matches[0], proof) ||
      dedicatedTab(await task.tabs(), proof)?.url !== tab.url ||
      !await task.page(tab.label).evaluate(cleanPage, {url: tab.url, listOnly: true})) return null;
  return proof;
}

// Enrollment is supplementary to the read. A failed check cannot block the reader
// or replace an existing creation receipt.
export async function beginReadOnlyEnrollment(api, {path, task, entry, tab, accountId, role}) {
  if (!path || !['inventory', 'legacy'].includes(role)) return;
  try {
    await access(path);
    return;
  } catch (error) {
    if (error.code !== 'ENOENT') return;
  }
  let before;
  try { before = await cleanReadOnlyProof(api, task, entry, tab, accountId, role); }
  catch { return; }
  if (!before) return;
  return async () => {
    try {
      const after = dedicatedTab(await task.tabs(), before);
      if (after && await cleanReadOnlyProof(api, task, entry, after, accountId, role)) {
        await writeWorkspaceRecord(path, before);
      }
    } catch { /* The saved browser reading can still be used without enrollment. */ }
  };
}

export async function retireCreatedWorkspaces(api, accountId, receipts) {
  const result = [];
  for (const {role, proof} of receipts) {
    const lookup = async () => (await api.listTaskSpaces()).find(entry => entry.id === proof.spaceId);
    const entry = await lookup();
    if (!entry) {
      result.push({role, status: 'gone'});
      continue;
    }
    let status = 'protected';
    if (compatible(entry, proof)) {
      const task = await api.taskSpace(proof.spaceId);
      if (task.spaceId === proof.spaceId && task.name === proof.spaceName && task.ownership === 'agent') {
        const tab = dedicatedTab(await task.tabs(), proof);
        const safe = tab && (blankWorkspaceTab(tab.url) || accountPage(tab.url, accountId, role) &&
          await task.page(tab.label).evaluate(cleanPage, {url: tab.url}));
        if (safe && compatible(await lookup(), proof) && dedicatedTab(await task.tabs(), proof)?.url === tab.url) {
          await task.finish({keep: []});
          status = 'finished';
        }
      }
    }
    result.push({role, status});
  }
  return result;
}
