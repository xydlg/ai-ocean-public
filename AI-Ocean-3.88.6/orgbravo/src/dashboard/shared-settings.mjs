import {join,resolve} from 'node:path';
import {transaction} from '../runtime/transaction.mjs';
import {shareScope} from './chatgpt-protocol.mjs';
import {companies} from './company-accounts.mjs';
import {openPrivateDb,privateDirectory} from '../runtime/private-db.mjs';

function oldPreference(directory) {
  const db=openPrivateDb(directory,'dashboard.sqlite3',{readOnly:true});
  if (!db) return null;
  try {
    if (![0,1095320644].includes(db.prepare('PRAGMA application_id').get().application_id)) {
      throw new Error('原库不属于 AI-Ocean');
    }
    const columns=db.prepare("SELECT name FROM pragma_table_info('settings')").all().map(row=>row.name);
    if (!columns.includes('model')) return null;
    const effort=columns.includes('reasoning_effort')?'reasoning_effort':"''";
    return db.prepare("SELECT model,"+effort+" AS reasoningEffort FROM settings WHERE id=1 AND model<>''").get();
  } finally { db.close(); }
}

function connectedRegistration(directory,now) {
  const folder=join(directory,'chatgpt');
  if (!privateDirectory(folder)) return null;
  const db=openPrivateDb(folder,'session.sqlite',{readOnly:true});
  if (!db) return null;
  try {
    const tables=db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('local_host','registrations')").get();
    if (tables.n!==2) return null;
    // Compare only the selected subject and its grant. Tokens stay in the original database.
    return db.prepare(`SELECT subject, (json_extract(session,'$.admissionIssue') IS NULL AND
        EXISTS (SELECT 1 FROM json_each(session,'$.scopes') WHERE value=?)) AS sharing
      FROM registrations JOIN local_host ON selected=client
      WHERE local_host.id=1 AND subject<>'' AND session IS NOT NULL AND
        (CAST(json_extract(session,'$.expires') AS INTEGER)>? OR (length(json_extract(session,'$.refresh'))>0
          AND coalesce(CAST(json_extract(session,'$.refreshExpires') AS INTEGER)>?,1)))`).get(shareScope,now,now);
  } finally { db.close(); }
}

function initialSettings(directory) {
  const parent=join(directory,'companies');
  const workspaces=privateDirectory(parent)?companies.filter(company=>privateDirectory(join(parent,company))):[];
  // Once company workspaces exist, a pre-split login may belong to an earlier operator.
  const sources=workspaces.length?workspaces:['original'];
  const now=Date.now();
  const candidates=sources.map(source=>{
    const path=source==='original'?directory:join(parent,source);
    return {source,connection:connectedRegistration(path,now),settings:oldPreference(path)};
  });
  const connected=candidates.filter(item=>item.connection);
  const subjects=new Set(connected.map(item=>item.connection.subject));
  const account=subjects.size===1 ? connected.find(item=>item.connection.sharing) ?? connected[0] : null;
  const preferences=(connected.length?connected:candidates).map(item=>item.settings).filter(Boolean);
  const first=preferences[0];
  const model=first && preferences.every(item=>item.model===first.model)?first.model:'';
  const effort=model && preferences.every(item=>item.reasoningEffort===first.reasoningEffort)?first.reasoningEffort:'';
  return {source:account?.source ?? 'shared',model,effort};
}

export function openSharedSettings(directory) {
  directory=resolve(directory);
  privateDirectory(directory,{create:true});
  const shared=join(directory,'shared');
  privateDirectory(shared,{create:true});
  const db=openPrivateDb(shared,'settings.sqlite3');
  try {
    db.exec('PRAGMA busy_timeout=3000');
    const source=transaction(db,()=>{
      db.exec(`CREATE TABLE IF NOT EXISTS settings (
        id INTEGER PRIMARY KEY CHECK(id=1), model TEXT NOT NULL, reasoning_effort TEXT NOT NULL,
        credential_source TEXT NOT NULL CHECK(credential_source IN ('shared','original','orgalpha','orgbravo'))
      ) STRICT`);
      const existing=db.prepare('SELECT credential_source FROM settings WHERE id=1').get();
      if (existing) return existing.credential_source;
      const initial=initialSettings(directory);
      db.prepare('INSERT INTO settings(id,model,reasoning_effort,credential_source) VALUES(1,?,?,?)')
        .run(initial.model,initial.effort,initial.source);
      return initial.source;
    });
    let credentialDirectory=shared;
    if (source==='original') credentialDirectory=directory;
    if (companies.includes(source)) {
      const parent=join(directory,'companies');
      privateDirectory(parent);
      credentialDirectory=join(parent,source);
      privateDirectory(credentialDirectory);
    }
    const read=db.prepare('SELECT model,reasoning_effort AS reasoningEffort FROM settings WHERE id=1');
    const write=db.prepare('UPDATE settings SET model=?,reasoning_effort=? WHERE id=1 AND (model<>? OR reasoning_effort<>?)');
    return {credentialDirectory,read:()=>({...read.get()}),
      save(model,reasoningEffort='') { return write.run(model,reasoningEffort,model,reasoningEffort).changes!==0; },
      close:()=>db.close()};
  } catch (error) { db.close(); throw error; }
}
