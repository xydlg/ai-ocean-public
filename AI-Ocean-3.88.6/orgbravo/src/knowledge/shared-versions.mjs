import {sharingDocument} from './business-privacy.mjs';

// Raw revisions remain addressable for local accounting. Cross-show references
// identify the first raw revision of each distinct *shareable* document.
const tables=`CREATE TABLE IF NOT EXISTS knowledge_shared_versions (
  session_id TEXT NOT NULL,revision INTEGER NOT NULL,recorded_at_ms INTEGER NOT NULL,document TEXT NOT NULL,
  PRIMARY KEY(session_id,revision),FOREIGN KEY(session_id,revision) REFERENCES session_reviews(session_id,revision)
) STRICT;
CREATE TABLE IF NOT EXISTS knowledge_shared_watermark (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id),through_revision INTEGER NOT NULL
) STRICT;`;
function core(raw) {return JSON.stringify(sharingDocument(JSON.parse(raw.document)));}
const installed=db=>!!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='knowledge_shared_watermark'").get();
export function indexSharedVersions(db,sid) {
  if (!installed(db)) db.exec(tables);
  const through=db.prepare('SELECT through_revision AS rev FROM knowledge_shared_watermark WHERE session_id=?').get(sid)?.rev??0;
  let last=db.prepare('SELECT document FROM knowledge_shared_versions WHERE session_id=? ORDER BY revision DESC LIMIT 1').get(sid)?.document,rev=through;
  const put=db.prepare('INSERT INTO knowledge_shared_versions VALUES(?,?,?,?)');
  for (const r of db.prepare('SELECT revision,recorded_at_ms,document FROM session_reviews WHERE session_id=? AND revision>? ORDER BY revision').iterate(sid,through)) {
    const doc=core(r);rev=r.revision;
    if (doc!==last) {put.run(sid,rev,r.recorded_at_ms,doc);last=doc;}
  }
  if (rev!==through) db.prepare('INSERT INTO knowledge_shared_watermark VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET through_revision=excluded.through_revision').run(sid,rev);
}
export function sharedReviewAt(db,sid,rev,{includeEmpty=false}={}) {
  if (!Number.isSafeInteger(rev) || rev<1) return null;
  let r;
  if (installed(db) && db.prepare('SELECT 1 FROM knowledge_shared_watermark WHERE session_id=? AND through_revision>=?').get(sid,rev)) {
    r=db.prepare('SELECT revision,recorded_at_ms,document FROM knowledge_shared_versions WHERE session_id=? AND revision<=? ORDER BY revision DESC LIMIT 1').get(sid,rev);
  } else {
    // Existing read-only stores need no migration to apply the same projection.
    for (const row of db.prepare('SELECT revision,recorded_at_ms,document FROM session_reviews WHERE session_id=? AND revision<=? ORDER BY revision DESC').iterate(sid,rev)) {
      const doc=core(row);
      if (r && r.document!==doc) break;
      r={...row,document:doc};
    }
  }
  if (!r) return null;
  const doc=JSON.parse(r.document);
  return doc && (includeEmpty || doc.lessons.length)?{sessionId:sid,revision:r.revision,recordedAtMs:r.recorded_at_ms,...doc}:null;
}
