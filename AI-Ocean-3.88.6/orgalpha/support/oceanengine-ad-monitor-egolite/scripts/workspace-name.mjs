export function anchorWorkspaceName(anchor, version) {
  if (anchor == null) return undefined;
  if ([anchor, version].some(part => typeof part !== 'string' || !part.trim() || /\p{Cc}/u.test(part))) {
    throw new TypeError('主播名称和投放版本须为非空的单行文字。');
  }
  return `${anchor.trim()}-${version.trim()}`;
}

export function workspaceNameChoices(name, accountId, fingerprint) {
  if (!name) return [];
  return [name, `${name}（${accountId}）`, ...(fingerprint ? [`${name}（${accountId} · ${fingerprint}）`] : [])];
}

export const blankWorkspaceTab = url => url === 'about:blank' || url === 'chrome://new-tab-page/' ||
  /^(?:chrome|ego):\/\/newtab\/?$/u.test(url);

// taskSpace(name) may return an existing space. Check the directory and the
// new handle before granting any access to its pages.
export async function createAgentWorkspace(api, entries, name, profileId) {
  const task = profileId === undefined ? await api.taskSpace(name) : await api.taskSpace(name, {profileId});
  const spaces = await api.listTaskSpaces();
  const matches = spaces.filter(entry => entry.name === name);
  const [entry] = matches;
  if (matches.length !== 1 || !Number.isSafeInteger(task.spaceId) || task.spaceId < 1 || entry.id !== task.spaceId ||
      entries.some(previous => previous.id === task.spaceId) || entry.ownership !== 'agent' ||
      (task.name != null && task.name !== name) || (task.ownership != null && task.ownership !== 'agent') ||
      (profileId !== undefined && entry.profileId !== profileId) ||
      (task.profileId != null && entry.profileId != null && task.profileId !== entry.profileId)) {
    throw Object.assign(new Error('未能核实新工作区的编号、名称、浏览器配置或控制权。'), {code: 'EGO_SPACE_NAME_CONFLICT'});
  }
  return {task, entry, spaces};
}
