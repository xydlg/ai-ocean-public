import {createHash} from 'node:crypto';
import {closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync} from 'node:fs';
import {join} from 'node:path';
import {readTransaction, transaction} from '../runtime/transaction.mjs';
import {expertAudience, expertOrigin, validExpertDetail, validExpertFields} from './expert-scope.mjs';
import {hasFields, isAccountId, isAccountList, parseServerJson} from './server-config.mjs';
import {createArchiveMeasurementReader} from './archive.mjs';
import {comparableScope} from './directory-coverage.mjs';

const company = 'orgbravo';
const maturityMs = 15 * 60_000;
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const deny = status => { throw Object.assign(new Error('经验发布范围、版本或来源未通过核对'),{status}); };
const valid = entry => hasFields(entry,['id','checks','stage','condition','level'],[]) &&
  typeof entry.id==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(entry.id) &&
  validExpertFields(entry);

export function validExpertFile(value) {
  return hasFields(value,['schema','company','version','entries'],[]) && value.schema===1 && value.company===company &&
    typeof value.version==='string' && /^[0-9a-f]{64}$/u.test(value.version) && Array.isArray(value.entries) &&
    value.entries.length<=128 && value.entries.every(row=>{
      if (!row || !Object.hasOwn(row,'detail')) return false;
      const {detail,...entry}=row;
      return valid(entry) && validExpertDetail(detail);
    }) && new Set(value.entries.map(row=>row.id)).size===value.entries.length;
}

const detailKey = ({id,checks,stage,condition,level}) => JSON.stringify([id,checks,stage,condition,level]);
const identity = stat => [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join('/');

function detailReader(directory) {
  let cached;
  function read() {
    const dir=lstatSync(directory);
    if (!dir.isDirectory() || dir.mode & 0o022 || ![0,process.getuid()].includes(dir.uid) ||
        realpathSync(directory)!==directory) return;
    const fd=openSync(join(directory,'expert-details.json'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const stat=fstatSync(fd,{bigint:true});
      if (!stat.isFile() || stat.nlink!==1n || ![0n,BigInt(process.getuid())].includes(stat.uid) ||
          stat.mode & 0o040n && stat.gid!==BigInt(dir.gid) ||
          ![0o600n,0o640n].includes(stat.mode & 0o7777n) || !stat.size || stat.size>128n*1024n) return;
      const key=identity(stat);
      if (cached?.key===key) return cached;
      const buffer=Buffer.alloc(Number(stat.size));
      let offset=0;
      while (offset<buffer.length) {
        const n=readSync(fd,buffer,offset,buffer.length-offset,offset);
        if (!n) return;
        offset+=n;
      }
      if (identity(fstatSync(fd,{bigint:true}))!==key) return;
      const file=parseServerJson(buffer);
      if (!validExpertFile(file)) return;
      cached={key,version:file.version,details:new Map(file.entries.map(row=>[detailKey(row),row.detail]))};
      return cached;
    } finally { closeSync(fd); }
  }
  return function load(version) {
    try {
      const result=read();
      if (result?.version===version) return result;
    } catch {
      // 补充资料缺失或损坏时仍读取原发布，禁止沿用上次的详情。
    }
  };
}

function compact(items) {
  if (items.length<=32) return items;
  const index=new Map();
  for (const {code,level,stage,condition,origins} of items) {
    const key=code+'.'+level;
    if (!index.has(key)) index.set(key,{code,level,slots:{}});
    const slot=['any','opening','steady','late'].indexOf(stage)*3+['any','zero','positive'].indexOf(condition);
    index.get(key).slots[slot]=origins;
  }
  return [...index.values()];
}

function readOnlyDetail(entry,detail) {
  return {grade:detail && detail.grade!=='background' ? 'pending' : 'background',scene:'baseline',
    context:[entry.stage==='any' ? 'sameGroup' : entry.stage],facts:[{window:'total',change:'unknown'}],
    limits:['partial','noProof']};
}

function sourceArchive({db,orderBinding,now}) {
  const measurement=createArchiveMeasurementReader(db);
  const saved=db.prepare(`SELECT k.*,
      EXISTS(SELECT 1 FROM td_knowledge_pairs p WHERE p.roomId=k.roomId AND p.corrected=1) AS pairCorrected
    FROM td_knowledge_rooms k LEFT JOIN td_session_archive a ON a.roomId=k.roomId AND a.active=1
    WHERE k.roomId=? AND ((k.archived=1 AND a.roomId IS NULL) OR
      (a.marker=k.marker AND a.seal=k.seal AND a.accountIds=k.accountIds AND a.anchorId=k.anchorId
       AND a.awemeId=k.awemeId AND a.startedAt=k.startedAt AND a.endedAt=k.endedAt AND a.observedAt=k.observedAt
       AND a.ordersAt=k.ordersAt AND a.sessionSpendFen=k.sessionSpendFen AND a.orderCount=k.orderCount))`);
  return function read(roomId) {
    const row=saved.get(roomId);
    if (!row || row.evidenceAt>now() || row.evidenceAt<Math.max(row.observedAt,row.ordersAt) ||
        Math.min(row.observedAt,row.ordersAt)<row.endedAt ||
        digest([row.marker,row.observedAt,row.ordersAt,row.sessionSpendFen,row.orderCount])!==row.seal ||
        !comparableScope(measurement(row.marker,row.seal,row.orderCount))) return;
    if (!(row.archived && row.settled) && orderBinding.verified?.(row)===false) return;
    let accountIds;
    try { accountIds=JSON.parse(row.accountIds); } catch { return; }
    if (!isAccountList(accountIds)) return;
    const {anchorId,awemeId,startedAt,endedAt}=row;
    const stamp=orderBinding({...row,accountIds});
    if (!stamp || digest(['td-session-archive-v1',roomId,awemeId,anchorId,startedAt,endedAt,accountIds,stamp])!==row.marker) return;
    const binding=digest(['td-knowledge-v1',anchorId,awemeId,accountIds,stamp]);
    const revised=!!(row.corrected || row.pairCorrected || row.ordersAt<endedAt+maturityMs);
    const marker=row.archived || revised ? undefined :
      [row.marker,row.sessionSpendFen,row.orderCount].join(':');
    return {anchorId,awemeId,accountIds,binding,marker,revised};
  };
}

function watchSources(db) {
  // data_version 只反映其他连接的提交。当前连接只跟踪会改变已发布依据的表。
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS td_expert_stamp (id INTEGER PRIMARY KEY, value TEXT NOT NULL) STRICT;
    INSERT OR IGNORE INTO td_expert_stamp VALUES(1,'')`);
  const exists=db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  const tables=['td_knowledge_agent_events',
    'td_session_archive','td_knowledge_rooms','td_knowledge_pairs','td_settlement','td_settlement_overlap','td_settlement_report'
  ];
  const other=['td_expert_release'];
  other.push('td_session_measurement','td_knowledge_measurement');
  let complete=true;
  for (const table of tables.concat(other)) {
    if (!exists.get(table)) {
      complete=false;
      continue;
    }
    for (const op of ['INSERT','DELETE','UPDATE']) {
      const rows=op==='UPDATE' ? ['old','new'] : [op==='INSERT' ? 'new' : 'old'];
      let when='';
      if (table==='td_knowledge_agent_events') when='WHEN '+rows.map(r=>r+".kind='experience'").join(' OR ');
      else if (tables.includes(table)) {
        when='WHEN EXISTS(SELECT 1 FROM td_knowledge_agent_events INDEXED BY td_knowledge_agent_room WHERE roomId IN ('+
          rows.map(r=>r+'.roomId').join()+") AND kind='experience')";
      }
      db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS ${table}_expert_${op} AFTER ${op} ON main.${table}
        ${when} BEGIN UPDATE td_expert_stamp SET value=hex(randomblob(16)) WHERE id=1; END`);
    }
  }
  return complete;
}

export function createExpertCatalog(options) {
  const {db,now,team,agents}=options;
  const readDetails=options.detailDirectory ? detailReader(options.detailDirectory) : null;
  db.exec(`CREATE TABLE IF NOT EXISTS td_expert_release (
    seq INTEGER PRIMARY KEY, owner TEXT NOT NULL, version TEXT NOT NULL UNIQUE, published INTEGER NOT NULL, entries TEXT NOT NULL
  ) STRICT`);
  const watched=watchSources(db);
  const select=db.prepare('SELECT * FROM td_expert_release ORDER BY seq DESC LIMIT 1');
  const previous=db.prepare('SELECT version FROM td_expert_release WHERE seq<? ORDER BY seq DESC LIMIT 1');
  const latest=db.prepare(`SELECT version,published,owner,(SELECT data_version FROM pragma_data_version) AS revision,
      (SELECT value FROM td_expert_stamp WHERE id=1) AS stamp
    FROM td_expert_release ORDER BY seq DESC LIMIT 1`);
  const archive=sourceArchive(options);
  const event=db.prepare(`SELECT roomId,binding,receivedAt,event->>'$.at' AS at,event->'$.accountIds' AS ids
    FROM td_knowledge_agent_events
    WHERE principal=? AND id=? AND kind='experience' AND event->>'$.action'='observe'`);
  function loadRelease({owner,version,revision,stamp,published}) {
    const rows=[];
    const current=head();
    if (current.version!==version || current.owner!==owner) return;
    const entries=JSON.parse(current.entries);
    const base=previous.get(current.seq)?.version ?? '';
    if (!Array.isArray(entries) || entries.length>128 || digest([company,base,owner,published,entries])!==version) return;
    for (const {entry,ids,roomId,marker} of entries) {
      if (!valid(entry) || !isAccountList(ids) || !ids.length) continue;
      const source=event.get(owner,entry.id);
      if (!source || roomId!==undefined && roomId!==source.roomId || source.ids!==JSON.stringify(ids) ||
          !Number.isSafeInteger(source.receivedAt) || source.receivedAt<=0 || source.receivedAt>published ||
          !Number.isSafeInteger(source.at) || source.at<=0) continue;
      rows.push({entry,ids,roomId:source.roomId,binding:source.binding,marker,
        reviewedAt:source.at>published ? 0 : Math.min(source.at,source.receivedAt)});
    }
    return {version,revision,stamp,rows,rooms:new Map()};
  }
  const save=db.prepare('INSERT INTO td_expert_release(owner,version,published,entries) VALUES(?,?,?,?)');
  const head=()=>select.get() ?? {version:'',entries:'[]'};
  let cache, release;
  function snapshot(scope,accountIds) {
    if (!accountIds.length) return;
    return readTransaction(db,()=>readSnapshot(scope,accountIds));
  }
  function readSnapshot(scope,accountIds) {
    const current=latest.get();
    const at=now();
    if (!current?.version || !Number.isSafeInteger(current.published) || current.published<=0 ||
        current.published>at || at-current.published>7*86400000) return;
    const owner=team.byPrincipal(current.owner);
    if (!owner || !team.admin(owner,scope)) return;
    if (release?.version!==current.version || release.revision!==current.revision ||
        release.stamp!==current.stamp || release.at>at) {
      cache=undefined;
      release=loadRelease(current);
      if (!release) return;
    }
    release.at=at;
    const file=readDetails?.(current.version);
    const key=digest([current.version,file?.key,accountIds,team.viewIds(owner),accountIds.map(id=>scope.has(id))]);
    if (cache?.key===key) return cache.value;
    const visible = new Set(accountIds);
    const original = new Set(team.viewIds(owner));
    const matches=new Map(), catalog=[];
    for (const {entry,ids,roomId,binding,marker,reviewedAt} of release.rows.toReversed()) {
      if (!ids.every(id=>visible.has(id) && original.has(id) && scope.has(id))) continue;
      if (!release.rooms.has(roomId)) {
        const room=archive(roomId);
        const source=isAccountId(room?.anchorId) && room.awemeId && isAccountList(room.accountIds) ?
          {origin:expertOrigin(company,current.version,room),group:room.accountIds.toSorted().join(),
            binding:room.binding,marker:room.marker,revised:room.revised,review:room.review} : null;
        release.rooms.set(roomId,source);
      }
      const source=release.rooms.get(roomId);
      if (!source || source.group!==ids.join() || source.binding!==binding ||
          entry.level==='risk' && (marker===undefined || marker!==source.marker)) continue;
      const {origin}=source;
      const {stage,condition,level}=entry;
      let detail=file?.details.get(detailKey(entry));
      const limited=source.marker===undefined;
      if (limited && readDetails && !detail) continue;
      const reviewed=limited && detail && source.review?.(entry,detail,reviewedAt);
      if (limited && !reviewed && (source.revised || !detail)) detail=readOnlyDetail(entry,detail);
      const background=limited && !reviewed && detail.grade!=='background';
      const ref=(readDetails || detail) && digest([company,entry.id,detail,background]).slice(0,16);
      if (ref) {
        catalog.push({ref,checks:entry.checks,stage,condition,level,...(detail && {detail}),
          ...(background && {background})});
      }
      for (const code of entry.checks) {
        const name=[code,stage,condition,level].join('.');
        if (!matches.has(name)) matches.set(name,{code,stage,condition,level,origins:[]});
        const {origins}=matches.get(name);
        if (ref || !origins.some(item=>item.origin===origin)) {
          origins.push({origin,token:digest([company,entry.id,name]).slice(0,16),...(ref && {ref})});
        }
      }
    }
    const value=matches.size ? {company,version:current.version,audience:expertAudience(company,current.version,accountIds),
      items:compact([...matches.values()]),...(catalog.length && {published:current.published,catalog})} : undefined;
    cache={key,value};
    return value;
  }

  function publish(context,permission) {
    const {grant,request,ready}=context;
    if (!permission.admin || !permission.accountIds.length) deny(403);
    const current=head();
    const status=()=>({company,version:current.version,entries:JSON.parse(current.entries)
      .filter(row=>row.ids.every(id=>permission.accountIds.includes(id))).map(row=>row.entry)});
    if (request.action==='expertStatus' && hasFields(request,['action'],[])) return status();
    if (request.action!=='expertPublish' || !hasFields(request,['action','base','entries'],[]) ||
        !Array.isArray(request.entries) || request.entries.length>128 || !request.entries.every(valid) ||
        new Set(request.entries.map(r=>r.id)).size!==request.entries.length) deny(400);
    if (current.version!==request.base) deny(409);
    if (request.entries.length && !ready) deny(503);
    const verified=new Map();
    if (request.entries.length) {
      const rows=agents.expertSources(context);
      for (const row of rows) if (row.kind==='experience' && row.action==='observe' && row.principal===grant.principal &&
        row.accountIds.every(id=>permission.accountIds.includes(id))) verified.set(row.id,row);
    }
    const rows=request.entries.map(entry=>{
      const row=verified.get(entry.id);
      if (!row || (entry.level==='risk' && !row.eligible)) deny(409);
      const {roomId}=row;
      if (entry.level==='check' && !archive(roomId)) deny(409);
      const marker=entry.level==='risk'?archive(roomId)?.marker:undefined;
      if (entry.level==='risk' && marker===undefined) deny(409);
      return {entry,ids:row.accountIds,...(marker!==undefined && {roomId,marker})};
    });
    const payload=JSON.stringify(rows);
    if (Buffer.byteLength(payload)>65536) deny(413);
    if (current.owner===grant.principal && current.entries===payload && now()-current.published<86400000) return status();
    const at=now(),version=digest([company,current.version,grant.principal,at,rows]);
    transaction(db,()=>{
      if (head().version!==request.base) deny(409);
      save.run(grant.principal,version,at,payload);
    });
    cache=undefined;
    return {company,version,entries:request.entries};
  }
  function refresh() {
    if (watched && !options.orderBinding) return;
    release?.rooms.clear();
    cache=undefined;
  }
  return {publish,snapshot,refresh};
}
