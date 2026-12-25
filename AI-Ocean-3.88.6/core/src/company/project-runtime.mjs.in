import {once} from 'node:events';
import {chmod, lstat, realpath} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {transaction} from '../runtime/transaction.mjs';
import {checkRestore} from './project-policy.mjs';
import {restrictSelection} from './selection.mjs';
import {isAccountId, isPrivatePath} from './server-config.mjs';

export function operationCounts(db, at) {
  function count(name, predicate, ...args) {
    const schema = name === 'td_safety_room_lease' ? 'sqlite_temp_schema' : 'sqlite_schema';
    if (!db.prepare("SELECT 1 FROM " + schema + " WHERE name=? AND type='table'").get(name)) return 0;
    return db.prepare('SELECT count(*) AS n FROM ' + name + ' WHERE ' + predicate).get(...args).n;
  }
  const busy = "state IN ('checking','pending') OR state='granted' AND expiresAt>? AND revokedAt IS NULL";
  return {
    singleLeases: count('td_managed_lease','leaseUntil>? AND expiresAt>?',at,at),
    roomLeases: count('td_safety_room_lease','leaseUntil>?',at),
    unresolved: count('td_control_receipt',busy,at),
    twoStep: count('td_control_receipt',"(" + busy + ") AND (step=2 OR json_extract(plan,'$.parentRequired')=1)",at),
    armed: count('td_safety_grant',"status IN ('checking','pending') OR status='armed' AND expiresAt>?",at) +
      count('td_cold_trial',"state IN ('opening','running','stopping','pending')"),
    policies: count('td_safety_policy','expiresAt>?',at),
    flights: count('td_safety_flight','untilMs>?',at),
  };
}

function restrictAssignments(db, selected, controls) {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='td_team_operator'").get()) return 0;
  const update = db.prepare('UPDATE td_team_operator SET policy=? WHERE deviceId=?');
  let changes = 0;
  for (const {deviceId,policy} of db.prepare('SELECT deviceId,policy FROM td_team_operator').all()) {
    const source = JSON.parse(policy);
    const retain = (field,ids) => {
      if (!Array.isArray(source[field]) || !source[field].every(isAccountId)) throw new Error('投手授权记录无效');
      return source[field].filter(id => ids.has(id));
    };
    const viewIds = retain('viewIds',selected);
    const controlIds = retain('controlIds',controls);
    const managedIds = retain('managedIds',controls);
    const bindings = source.bindings.filter(({accountId,role}) => (role === 'view' ? selected : controls).has(accountId));
    if (viewIds.length === source.viewIds.length && controlIds.length === source.controlIds.length &&
        managedIds.length === source.managedIds.length && bindings.length === source.bindings.length) continue;
    update.run(JSON.stringify({...source,viewIds,controlIds,managedIds,bindings}),deviceId);
    changes++;
  }
  return changes;
}

export function applyProject(db, policy, adminManagedGrants, at) {
  return transaction(db, () => {
    if (!policy.current()) throw new Error('选户配置已改变');
    checkRestore(db,{adminManagedGrants});
    db.exec(`CREATE TABLE IF NOT EXISTS td_project_publication (
      version TEXT PRIMARY KEY, previous TEXT, at INTEGER NOT NULL, actor TEXT NOT NULL, accounts INTEGER NOT NULL,
      controls INTEGER NOT NULL, paused INTEGER NOT NULL, assignments INTEGER NOT NULL, selections INTEGER NOT NULL
    ) STRICT`);
    const last = db.prepare('SELECT version FROM td_project_publication ORDER BY rowid DESC LIMIT 1').get();
    if (last?.version === policy.policyVersion) return;
    const {previousPolicyVersion,actor} = policy.publication;
    if ((last?.version ?? null) !== previousPolicyVersion) throw new Error('项目发布历史不连续');
    if (Object.values(operationCounts(db,at)).some(Boolean)) throw new Error('尚有托管、风控授权或未决请求，推迟切换');
    const selected = new Set(policy.collectionAccountIds), controls = new Set(policy.controlAccountIds);
    const assignments = last ? restrictAssignments(db,selected,controls) : 0;
    const selections = last ? restrictSelection(db,selected,at) : 0;
    db.prepare('INSERT INTO td_project_publication VALUES(?,?,?,?,?,?,?,?,?)').run(policy.policyVersion,
      previousPolicyVersion,at,actor,selected.size,controls.size,Number(policy.collectionPaused),assignments,selections);
  });
}

export async function startOperationMonitor({directory, policy, inspect, drain, resume}) {
  if (!isPrivatePath(directory) || await realpath(directory) !== directory) throw new Error('管理套接字路径无效');
  const folder = await lstat(directory);
  if (!folder.isDirectory() || folder.uid !== process.getuid() || (folder.mode & 0o7777) !== 0o700) {
    throw new Error('管理目录必须为中心服务用户独占');
  }
  const path = join(directory,'operations.sock');
  const server = createServer({maxHeaderSize:2048,headersTimeout:2000,requestTimeout:2000},(req,res) => {
    let state, code = 200;
    try {
      const allowed = !req.headers['transfer-encoding'] && !Number(req.headers['content-length']);
      if (allowed && req.method === 'GET' && req.url === '/status') state = inspect();
      else if (allowed && req.method === 'POST' && req.headers['if-match'] === '"' + policy.policyVersion + '"') {
        if (req.url === '/drain') state = drain();
        else if (req.url === '/resume') state = resume();
      }
      if (!state) code = 403;
    } catch { code = 409; }
    res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store',Connection:'close'});
    res.end(JSON.stringify(state ?? {ok:false}));
  });
  server.maxConnections = 4;
  server.setTimeout(2500,socket => socket.destroy());
  try {
    server.listen(path);
    await once(server,'listening');
    await chmod(path,0o600);
  } catch (error) {
    if (server.listening) server.close();
    throw error;
  }
  return {close() { return new Promise(resolve => server.close(resolve)); }};
}
