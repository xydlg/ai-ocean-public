import {createHash} from 'node:crypto';
import {closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync} from 'node:fs';
import {join} from 'node:path';
import {readTransaction, transaction} from '../runtime/transaction.mjs';
import {expertAudience, expertOrigin, validExpertDetail, validExpertFields} from './expert-scope.mjs';
import {hasFields, isAccountId, isAccountList, parseServerJson} from './server-config.mjs';
import {isDeepStrictEqual} from 'node:util';
import {decodeAdArchive} from './ad-archive.mjs';
import {adBasis, createArchiveIdentity} from './ad-history.mjs';
import {adBinding} from './ad-management.mjs';
import {releaseBuild} from './center-version.mjs';
import {gradeDecision} from './decision-grade.mjs';
import {operatorKind, operatorStage, validOperatorChange} from './operator-reader.mjs';
import {operatorTrends} from './operator-strategies.mjs';
import {operatorToleranceMs} from './operator-window-ad.mjs';

const company = 'orgalpha';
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

function revisionHistory(prior,record,room,binding,anchorId) {
  if (record.revision>128) return;
  const final=room.orderAnalysis;
  let first, previous, index=0, recordedAt=0, observedAt=0, changes=0;
  const intact=(row,stamp)=>row.anchorId===anchorId && row.corrected===false && row.historyOnly===false &&
    row.sessionSpendFen===row.orderAnalysis.spendFen && stamp>recordedAt && row.observedAt>observedAt;
  let clean=true;
  for (const item of prior.iterate(room.roomId,record.revision)) {
    const saved=decodeAdArchive(item);
    if (!saved || item.revision!==index++ || item.active || item.recordedAt<recordedAt ||
        saved.observedAt<observedAt || saved.startedAt!==room.startedAt || saved.endedAt!==room.endedAt ||
        saved.anchorId!=null && saved.anchorId!==anchorId || adBinding(saved)!==binding ||
        !adBasis(saved,item.recordedAt) || saved.orderAnalysis.mode!==final.mode) return;
    const a=saved.orderAnalysis;
    if (previous && (a.count<previous.count || a.spendFen<previous.spendFen)) return;
    if (previous && a.count!==previous.count) changes++;
    first??=a;
    previous=a;
    clean &&= intact(saved,item.recordedAt);
    recordedAt=item.recordedAt;
    observedAt=saved.observedAt;
  }
  if (!first || index!==record.revision || recordedAt>record.recordedAt || observedAt>room.observedAt ||
      final.count<previous.count || final.spendFen<previous.spendFen) return;
  if (final.count!==previous.count) changes++;
  if (changes>1 || changes && final.count>=2*first.count ||
      final.spendFen>first.spendFen && final.spendFen>=2*first.spendFen) return;
  const delta=final.spendFen-first.spendFen;
  return {first,minor:clean && intact(room,record.recordedAt) && !changes && delta>0 &&
    100n*BigInt(delta)<BigInt(first.spendFen)};
}

const scenes={bidUp:'raise',bidDown:'cut',budgetUp:'budget',pause:'pause',enable:'enable'};

function matchingFact(fact,window) {
  const {before,after}=window;
  if (fact.before!==before.payments || fact.after!==after.payments) return false;
  if (!fact.change) return true;
  const {cost,pace,burn}=operatorTrends(window);
  const changes={cheaper:cost<0n,dearer:cost>0n,costFlat:cost===0n,paceUp:pace>0n,paceDown:pace<0n,
    steady:pace===0n,faster:burn>0n,slower:burn<0n,paid:after.payments>0,noPaid:after.payments===0};
  return changes[fact.change]===true;
}

function reviewedWindow(room,episode,entry,detail,point) {
  if (episode.stage!==entry.stage || episode.stage!==operatorStage(episode.at,room.startedAt) ||
      episode.changes?.length!==1 || !validOperatorChange(episode.changes[0]) || episode.changes[0].compound ||
      scenes[operatorKind(episode)]!==detail.scene || episode.corrected!==false ||
      episode.quality!=='comparable' || episode.primary!==10) return false;
  const {level,signals}=gradeDecision(room,episode);
  if (!['positive','negative','neutral','watch'].includes(level) || signals.windows.length<3 ||
      signals.longReversal || signals.shortReversal) return false;
  const ready=episode.windows.filter(w=>w.status==='ready' && w.minutes>=10);
  if (ready.length!==3 || ready.some(w=>w.after.through>=room.endedAt)) return false;
  const windows=new Map(ready.map(w=>['m'+w.minutes,w]));
  const before=windows.get('m10').before;
  const condition=before.payments ? 'positive' : 'zero';
  if (condition!==entry.condition || !detail.context.every(key=>[entry.stage,condition,'single','pure'].includes(key)) ||
      !detail.facts.every(fact=>windows.has(fact.window) && matchingFact(fact,windows.get(fact.window)))) return false;
  const prior=point(before.through);
  if (!prior || prior.evidenceAt>episode.at || entry.condition!==(prior.payments ? 'positive' : 'zero')) return false;
  function measured(segment) {
    const a=point(segment.from), b=point(segment.through);
    return a && b && a.evidenceAt<b.evidenceAt && b.spendFen-a.spendFen===segment.spendFen &&
      b.payments-a.payments===segment.payments;
  }
  return ready.every(w=>measured(w.before) && measured(w.during) && measured(w.after));
}

function reviewReader(db) {
  const sessions=db.prepare('SELECT * FROM dd_operator_sessions WHERE identity=?');
  const episodes=db.prepare('SELECT * FROM dd_operator_episodes WHERE identity=?');
  const notes=db.prepare('SELECT 1 FROM dd_operator_notes WHERE id=?');
  const journal=db.prepare('SELECT * FROM knowledge_decision_history WHERE roomId=?');
  const tail=db.prepare('SELECT * FROM dd_operator_points WHERE identity=? ORDER BY through DESC LIMIT 1');
  const sample=db.prepare('SELECT * FROM dd_operator_points WHERE identity=? AND through=?');
  return function review(room,binding,first,recordedAt,at) {
    const {roomId,startedAt,endedAt,anchorId,awemeId,accountIds,orderAnalysis:a}=room;
    const id=digest(['orgalpha-ad:1',roomId,startedAt,anchorId,binding]);
    const last=tail.get(id);
    if (!last || last.corrected || last.through<endedAt-operatorToleranceMs || last.evidenceAt<last.through ||
        last.evidenceAt>=endedAt || last.payments!==a.count || last.spendFen>first.spendFen) return;
    const seal=digest([id,endedAt,false,a.count,a.spendFen]);
    const history=journal.get(roomId);
    if (!history || history.status!=='analyzed' || history.availableAt<recordedAt ||
        history.recordedAt<history.availableAt || history.recordedAt>at ||
        history.seal!==digest([company,roomId,startedAt,endedAt,anchorId,awemeId,accountIds.toSorted(),binding,
          null,false,true,[a.count,a.spendFen,a.targetCostFen,a.targetCount]]) ||
        history.digest!==digest([company,roomId,history.seal,history.status,history.source,
          history.availableAt,history.recordedAt,history.payload])) return;
    const data=JSON.parse(history.payload);
    if (data.version!==releaseBuild || !Array.isArray(data.records)) return;
    const long=sessions.get(id), short=episodes.get(id);
    for (const row of [long,short]) {
      if (!row || row.endedAt!==endedAt || row.seal!==seal || row.availableAt<recordedAt ||
          row.availableAt>history.recordedAt || row.digest!==digest([id,seal,row.availableAt,row.payload])) return;
    }
    const sequences=JSON.parse(long.payload), cases=JSON.parse(short.payload);
    if (!Array.isArray(sequences) || !Array.isArray(cases) || sequences.length>128 || cases.length>128 ||
        !isDeepStrictEqual(data.records.map(row=>row.episode),sequences)) return;
    const verified={...room,binding,mature:true,settled:true}, points=new Map();
    function point(through) {
      if (points.has(through)) return points.get(through);
      const p=sample.get(id,through);
      if (!p || p.corrected || p.evidenceAt<through || p.evidenceAt>=endedAt ||
          p.spendFen<0 || p.spendFen>first.spendFen || p.payments<0 || p.payments>a.count) return;
      points.set(through,p);
      return p;
    }
    const checkedAt=history.recordedAt;
    return (entry,detail,reviewedAt)=>{
      if (reviewedAt<checkedAt) return false;
      const matched=sequences.filter(s=>reviewedWindow(verified,s,entry,detail,point));
      if (matched.length!==1) return false;
      const [row]=matched;
      const pairs=cases.filter(c=>c.at===row.at && c.until===row.until && isDeepStrictEqual(c.changes,row.changes));
      if (pairs.length!==1) return false;
      const [pair]=pairs;
      return pair.complete===true && pair.corrected===false && !pair.closing && !pair.ambiguousPause &&
        !pair.ownerEvidence && pair.stage===row.stage && pair.quality==='comparable' && !notes.get(pair.id) &&
        isDeepStrictEqual(pair.windows,row.windows.map(({during,...w})=>w));
    };
  };
}

function sourceArchive({db,now}) {
  const identify=createArchiveIdentity(db);
  let saved,retained,prior,review;
  return function read(roomId) {
    saved??=db.prepare('SELECT * FROM dd_ad_archive WHERE roomId=? ORDER BY revision DESC LIMIT 1');
    retained??=db.prepare('SELECT * FROM dd_knowledge_retained WHERE roomId=?');
    const active=saved.get(roomId), kept=retained.get(roomId);
    if (active && kept) return;
    const record=active ?? kept;
    const room=record?.active===1 && decodeAdArchive(record);
    if (!room || record.recordedAt>now() || !adBasis(room,record.recordedAt)) return;
    const anchorId=identify(room), binding=adBinding(room);
    if (!anchorId || !binding) return;
    const mature=room.observedAt>=room.endedAt+maturityMs;
    const revised=!!(record.revision || room.corrected!==false || room.historyOnly!==false || !mature);
    const source={anchorId,awemeId:room.awemeId,accountIds:room.accountIds,binding,
      marker:kept || revised ? undefined : 0,revised};
    if (kept && record.revision) return;
    if (!record.revision) return source;
    prior??=db.prepare('SELECT * FROM dd_ad_archive WHERE roomId=? AND revision<? ORDER BY revision LIMIT 129');
    const history=revisionHistory(prior,record,room,binding,anchorId);
    if (!history) return;
    if (!history.minor || !mature || room.accountIds.length>1 && room.observedAt<room.endedAt+maturityMs+60_000) return source;
    let proof;
    source.review=(entry,detail,reviewedAt)=>{
      if (entry.level!=='check' || entry.stage==='any' || entry.condition==='any' || detail.grade==='background' ||
          record.recordedAt>reviewedAt || detail.facts.length!==3 ||
          !['m10','m20','m30'].every(key=>detail.facts.some(f=>f.window===key && f.before!==undefined))) return false;
      try {
        review??=reviewReader(db);
        proof??=review(room,binding,history.first,record.recordedAt,now()) ?? false;
        return proof && proof(entry,detail,reviewedAt);
      } catch {
        return false;
      }
    };
    return source;
  };
}

function watchSources(db) {
  // data_version 只反映其他连接的提交。当前连接只跟踪会改变已发布依据的表。
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS td_expert_stamp (id INTEGER PRIMARY KEY, value TEXT NOT NULL) STRICT;
    INSERT OR IGNORE INTO td_expert_stamp VALUES(1,'')`);
  const exists=db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  const tables=['td_knowledge_agent_events',
    'dd_ad_archive','dd_knowledge_retained','dd_experience_anchors','td_activity_session','knowledge_decision_history'
  ];
  const other=['td_expert_release'];
  other.push('dd_operator_points','dd_operator_sessions','dd_operator_episodes','dd_operator_notes');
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
      else if (table==='dd_operator_points') when='WHEN EXISTS(SELECT 1 FROM dd_operator_sessions WHERE identity IN ('+
        rows.map(r=>r+'.identity').join()+'))';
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
