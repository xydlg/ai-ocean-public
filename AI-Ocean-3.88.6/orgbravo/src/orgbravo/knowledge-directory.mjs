export function historicalAccountIds(db, allowed) {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  const table = 'td_knowledge_rooms';
  const query = 'SELECT DISTINCT j.value AS id FROM td_knowledge_rooms r, json_each(r.accountIds) j WHERE json_valid(r.accountIds)';
  let last = -Infinity, ids = [], scan;
  return at => {
    if (!allowed || last <= at && at - last < 30_000 || !exists.get(table)) return ids;
    scan ??= db.prepare(query);
    ids = scan.all().map(item => item.id).filter(id => allowed.has(id));
    last = at;
    return ids;
  };
}
