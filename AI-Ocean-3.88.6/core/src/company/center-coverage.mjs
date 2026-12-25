export function createSpendCoverage(accounts, at, hasAwemes, scope) {
  const requested = accounts[0]?.requestedAccountsByAweme;
  const verified = new Set(), linked = new Map(), changes = [];
  for (const {accountId, data} of accounts) {
    if (hasAwemes(data, at) && !data.awemes.limited) verified.add(accountId);
    if (data.awemes.scopeChangedAt > 0) changes.push([accountId, data.awemes.scopeChangedAt]);
    // 已知关联可以证明漏选，过期目录不能证明没有其他关联户。
    for (const {awemeId} of data.awemes.rows) {
      if (requested && !requested.has(awemeId)) continue;
      if (!linked.has(awemeId)) linked.set(awemeId, new Set());
      linked.get(awemeId).add(accountId);
    }
  }
  const wholeDirectory = verified.size === accounts.length && (scope === undefined ?
    accounts[0]?.selectedAwemes === undefined : scope.size === verified.size && scope.isSubsetOf(verified));

  return function spendCoverage(group, view, validReports) {
    const {awemeId, accountIds} = view;
    const selected = new Set(accountIds);
    const known = linked.get(awemeId);
    const expected = requested?.get(awemeId);
    const {assignment} = group;
    const assigned = assignment?.source === 'admin' && assignment.awemeIds.length === 1 &&
      assignment.awemeIds[0] === awemeId ? assignment.accountIds : null;
    if (known && !known.isSubsetOf(selected) || assigned?.some(id => !selected.has(id)) ||
        expected && (expected.size !== selected.size || !selected.isSubsetOf(expected)) ||
        selected.size !== group.entries.length || group.incomplete || group.mixed || group.conflict ||
        group.issue === 'coverage' || view.reportRegressed) return 'incomplete';
    if (!view.anchorId || !view.startedAt || view.status === 'PREPARING' ||
        view.status === 'END' && !view.endedAt) return 'unknown';
    if (!validReports || group.entries.some(({room}) => room.endedAt !== view.endedAt)) return 'incomplete';
    if (!known || !selected.isSubsetOf(known) || !selected.isSubsetOf(verified)) return 'unknown';
    if (assigned?.length === selected.size) return 'confirmed';
    // 未选户中途撤换授权后，最新目录无法排除它曾在本场投放。
    if (!wholeDirectory || changes.some(([id, stamp]) => stamp > view.startedAt && !selected.has(id))) return 'unknown';
    return 'confirmed';
  };
}
