export function selectedControls(selection, policy) {
  const maximum = policy && new Set(policy.collectionAccountIds);
  const enabled = selection.cached(() => {
    const active = selection.controlPairs();
    if (maximum) for (const id of active.keys()) if (!maximum.has(id)) active.delete(id);
    return active;
  });
  function read() {
    if (policy?.collectionPaused || policy?.tenant != null && policy.tenant !== 'orgbravo' ||
        policy?.current && !policy.current()) return new Map();
    return enabled();
  }
  const allowsPair = (id, handle) => read().get(id)?.has(handle) === true;
  const snapshot = () => new Map(Array.from(read(), ([id, handles]) => [id, new Set(handles)]));
  return {version: selection.version, pairs: snapshot, allowsPair};
}
