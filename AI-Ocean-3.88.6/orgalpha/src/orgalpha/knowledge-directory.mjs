export function historicalAccountIds(db, allowed) {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  const table = 'dd_knowledge_retained';
  const query = `SELECT DISTINCT j.value AS id FROM dd_ad_archive r, json_each(r.payload,'$.accountIds') j
    WHERE r.active=1 AND json_valid(r.payload)
    UNION SELECT DISTINCT j.value AS id FROM dd_knowledge_retained r, json_each(r.payload,'$.accountIds') j
    WHERE json_valid(r.payload)`;
  let last = -Infinity, ids = [], scan;
  return at => {
    if (!allowed || last <= at && at - last < 30_000 || !exists.get(table)) return ids;
    scan ??= db.prepare(query);
    ids = scan.all().map(item => item.id).filter(id => allowed.has(id));
    last = at;
    return ids;
  };
}
